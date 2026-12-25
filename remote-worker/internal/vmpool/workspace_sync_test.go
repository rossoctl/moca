package vmpool

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// imagerLauncher is the fake launcher with the Firecracker arm's workspaceImager, so the
// pool fsyncs its runs' workspace.img. The shared fake stays without it: a launcher that
// lacks the method gets no fsync, which is what every other suite expects.
type imagerLauncher struct{ *fakeLauncher }

func (imagerLauncher) WorkspaceImage(dir string) string { return filepath.Join(dir, "workspace.img") }

// imagerLeaseLauncher is leaseLauncher with the same method.
type imagerLeaseLauncher struct{ *leaseLauncher }

func (imagerLeaseLauncher) WorkspaceImage(dir string) string {
	return filepath.Join(dir, "workspace.img")
}

// syncSpy is a Config.syncImage that records every path and answers with fn (nil = success).
type syncSpy struct {
	mu    sync.Mutex
	paths []string
	fn    func(path string) error
}

func (s *syncSpy) sync(path string) error {
	s.mu.Lock()
	s.paths = append(s.paths, path)
	fn := s.fn
	s.mu.Unlock()
	if fn != nil {
		return fn(path)
	}
	return nil
}

func (s *syncSpy) calls() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.paths)
}

// lostSpy is Config.OnStorageLost, recording every reason.
type lostSpy struct {
	mu      sync.Mutex
	reasons []string
}

func (l *lostSpy) lost(reason string) {
	l.mu.Lock()
	l.reasons = append(l.reasons, reason)
	l.mu.Unlock()
}

func (l *lostSpy) got() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.reasons)
}

// syncPool is testPoolWith with a Config tweak, for the fsync's seams.
func syncPool(t *testing.T, lc Launcher, tweak func(*Config)) (*pool, *fakeClock) {
	t.Helper()
	clk := newFakeClock()
	cfg := Config{
		VMM:               lc.Kind(),
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     t.TempDir(),
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
	}
	if tweak != nil {
		tweak(&cfg)
	}
	p, err := New(cfg, lc, clk)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	// A shared-mode pool serves nothing before Adopt (adopt.go).
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	return p.(*pool), clk
}

func syncExec(cmd string) Exec { return Exec{Command: cmd, TimeoutS: 600} }

// blockingSync is a syncImage that closes entered on its first call and then returns what
// release sends.
func blockingSync() (fn func(string) error, entered chan struct{}, release chan error) {
	entered, release = make(chan struct{}), make(chan error)
	var once sync.Once
	return func(string) error {
		once.Do(func() { close(entered) })
		return <-release
	}, entered, release
}

type execOutcome struct {
	res Result
	err error
}

func syncExecAsync(p *pool, key string, e Exec) <-chan execOutcome {
	done := make(chan execOutcome, 1)
	go func() {
		res, err := p.Exec(context.Background(), key, e, &capturingSink{})
		done <- execOutcome{res, err}
	}()
	return done
}

func TestExecFsyncsWorkspaceBeforeReturning(t *testing.T) {
	spy := &syncSpy{}
	p, _ := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) { c.syncImage = spy.sync })
	if _, err := p.Exec(t.Context(), "run-a", syncExec("echo hi"), &capturingSink{}); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	want := []string{filepath.Join(p.cfg.WorkspaceRoot, "run-a", "workspace.img")}
	if got := spy.calls(); !slices.Equal(got, want) {
		t.Fatalf("syncImage calls = %v, want %v", got, want)
	}
}

func TestExecFsyncErrorFailsTheExec(t *testing.T) {
	spy := &syncSpy{fn: func(string) error { return syscall.EIO }}
	p, _ := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) { c.syncImage = spy.sync })
	_, err := p.Exec(t.Context(), "run-a", syncExec("echo hi"), &capturingSink{})
	if !errors.Is(err, ErrWorkspaceSync) || !strings.Contains(err.Error(), "input/output error") {
		t.Fatalf("err = %v, want ErrWorkspaceSync naming the EIO", err)
	}
}

func TestFsyncBoundFailsTheExecAndFencesInSharedMode(t *testing.T) {
	fn, entered, release := blockingSync()
	lost := &lostSpy{}
	p, clk := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) {
		c.SharedWorkspaces = true
		c.OnStorageLost = lost.lost
		c.syncImage = fn
	})
	t.Cleanup(func() { close(release) })
	done := syncExecAsync(p, "run-a", syncExec("echo hi"))
	testwait.Recv(t, entered, "the fsync to start")
	clk.Advance(DefaultExecFsyncTimeout)
	out := testwait.Recv(t, done, "the Exec to return at the bound")
	if !errors.Is(out.err, ErrWorkspaceSync) || !strings.Contains(out.err.Error(), "timeout") {
		t.Fatalf("err = %v, want ErrWorkspaceSync with a timeout", out.err)
	}
	if got := lost.got(); len(got) != 1 || !strings.Contains(got[0], "fsync") {
		t.Fatalf("OnStorageLost reasons = %q, want one naming the fsync", got)
	}
}

func TestFsyncBoundWithoutSharedModeDoesNotFence(t *testing.T) {
	fn, entered, release := blockingSync()
	lost := &lostSpy{}
	var blocking atomic.Bool
	blocking.Store(true)
	p, clk := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) {
		c.OnStorageLost = lost.lost
		c.syncImage = func(path string) error {
			if blocking.Load() {
				return fn(path)
			}
			return nil
		}
	})
	t.Cleanup(func() { close(release) })
	done := syncExecAsync(p, "run-a", syncExec("echo hi"))
	testwait.Recv(t, entered, "the fsync to start")
	clk.Advance(DefaultExecFsyncTimeout)
	out := testwait.Recv(t, done, "the Exec to return at the bound")
	if !errors.Is(out.err, ErrWorkspaceSync) || !strings.Contains(out.err.Error(), "timeout") {
		t.Fatalf("err = %v, want ErrWorkspaceSync with a timeout", out.err)
	}
	if got := lost.got(); len(got) != 0 {
		t.Fatalf("OnStorageLost reasons = %q, want none without shared mode", got)
	}
	blocking.Store(false)
	if _, err := p.Exec(t.Context(), "run-b", syncExec("echo hi"), &capturingSink{}); err != nil {
		t.Fatalf("second Exec: %v", err)
	}
}

// The fsync's own result, arriving after the bound fired, is dropped: storage that went
// unhealthy meanwhile does not fence a second time, and a success does not undo the failure.
func TestLateFsyncSuccessIsDiscarded(t *testing.T) {
	fn, entered, release := blockingSync()
	lost := &lostSpy{}
	var healthy atomic.Bool
	healthy.Store(true)
	p, clk := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) {
		c.SharedWorkspaces = true
		c.OnStorageLost = lost.lost
		c.StorageHealthy = healthy.Load
		c.syncImage = fn
	})
	done := syncExecAsync(p, "run-a", syncExec("echo hi"))
	testwait.Recv(t, entered, "the fsync to start")
	clk.Advance(DefaultExecFsyncTimeout)
	out := testwait.Recv(t, done, "the Exec to return at the bound")
	if !errors.Is(out.err, ErrWorkspaceSync) {
		t.Fatalf("err = %v, want ErrWorkspaceSync", out.err)
	}
	healthy.Store(false)
	release <- nil
	testwait.PollUntil(t, "the abandoned fsync goroutine to exit", func() bool {
		return testwait.GoroutinesIn("runImageSync") == 0
	})
	if got := lost.got(); len(got) != 1 {
		t.Fatalf("OnStorageLost reasons = %q, want exactly one (the bound's)", got)
	}
}

// StorageHealthy is asked after the fsync returns, not before it starts: a host whose shared root
// went into doubt while the fsync ran (another worker's fence unlinked the gate before its forced
// unmount, and an fsync spanning that abort can return success: plan 4b Task 8) fails the Exec
// although the fsync said nil.
func TestStorageHealthyIsReadAfterTheFsync(t *testing.T) {
	fn, entered, release := blockingSync()
	lost := &lostSpy{}
	var healthy atomic.Bool
	healthy.Store(true)
	p, _ := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) {
		c.SharedWorkspaces = true
		c.OnStorageLost = lost.lost
		c.StorageHealthy = healthy.Load
		c.syncImage = fn
	})
	done := syncExecAsync(p, "run-a", syncExec("echo hi"))
	testwait.Recv(t, entered, "the fsync to start")
	healthy.Store(false) // the peer's unlink, mid-fsync
	release <- nil       // and the fsync's false success
	out := testwait.Recv(t, done, "the Exec to return")
	if !errors.Is(out.err, ErrWorkspaceSync) || !strings.Contains(out.err.Error(), "storage unhealthy") {
		t.Fatalf("err = %v, want ErrWorkspaceSync with storage unhealthy", out.err)
	}
	if got := lost.got(); len(got) != 1 {
		t.Fatalf("OnStorageLost reasons = %q, want one", got)
	}
}

func TestUnhealthyStorageFailsAFinishedExec(t *testing.T) {
	spy := &syncSpy{}
	lost := &lostSpy{}
	p, _ := syncPool(t, imagerLauncher{newFakeLauncher()}, func(c *Config) {
		c.SharedWorkspaces = true
		c.OnStorageLost = lost.lost
		c.StorageHealthy = func() bool { return false }
		c.syncImage = spy.sync
	})
	_, err := p.Exec(t.Context(), "run-a", syncExec("echo hi"), &capturingSink{})
	if !errors.Is(err, ErrWorkspaceSync) || !strings.Contains(err.Error(), "storage unhealthy") {
		t.Fatalf("err = %v, want ErrWorkspaceSync with storage unhealthy", err)
	}
	if got := lost.got(); len(got) != 1 {
		t.Fatalf("OnStorageLost reasons = %q, want one", got)
	}
}

func TestNoFsyncWithoutWorkspaceImager(t *testing.T) {
	spy := &syncSpy{}
	p, _ := syncPool(t, newFakeLauncher(), func(c *Config) { c.syncImage = spy.sync })
	if _, err := p.Exec(t.Context(), "run-a", syncExec("echo hi"), &capturingSink{}); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	if got := spy.calls(); len(got) != 0 {
		t.Fatalf("syncImage calls = %v, want none for a launcher without WorkspaceImage", got)
	}
}

func TestLeaseEndFsyncsTheWorkspace(t *testing.T) {
	plentyOfHostMemory(t)
	spy := &syncSpy{}
	lc := imagerLeaseLauncher{newLeaseLauncher()}
	p, _ := syncPool(t, lc, func(c *Config) {
		c.ManifestFeatures = []string{FeatureLeaseV1}
		c.syncImage = spy.sync
	})
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("lease", 1))
	if got := spy.calls(); len(got) != 0 {
		t.Fatalf("syncImage calls during the lease = %v, want none before it ends", got)
	}
	mustSetMode(t, p, "k", ModePerExec, 2) // ends the lease (mode_change)
	want := []string{filepath.Join(p.cfg.WorkspaceRoot, "k", "workspace.img")}
	if got := spy.calls(); !slices.Equal(got, want) {
		t.Fatalf("syncImage calls = %v, want %v", got, want)
	}
	if lc.count("destroyed ") != 1 {
		t.Fatalf("events = %v, want the lease VM destroyed", lc.eventLog())
	}
}

// Task 3 review: Close fsyncs its detached leases' workspaces concurrently, under the one
// bound it already gives their guest syncs (LeaseCloseSyncTimeout, below the units'
// TimeoutStopSec=30). Serially, wedged storage would hold Close an ExecFsyncTimeout per lease.
func TestCloseFsyncsLeaseWorkspacesConcurrentlyUnderItsBound(t *testing.T) {
	plentyOfHostMemory(t)
	keys := []string{"a", "b"}
	entered := make(chan string, len(keys))
	release := make(chan struct{})
	t.Cleanup(func() { close(release) }) // runs before syncPool's Close: the fsyncs end first
	lc := imagerLeaseLauncher{newLeaseLauncher()}
	p, clk := syncPool(t, lc, func(c *Config) {
		c.ManifestFeatures = []string{FeatureLeaseV1}
		c.syncImage = func(path string) error {
			entered <- path
			<-release // wedged storage
			return nil
		}
	})
	for _, k := range keys {
		mustSetMode(t, p, k, ModeLease, 1)
		mustExec(t, p, k, leaseExec("lease", 1))
	}
	closed := make(chan error, 1)
	go func() { closed <- p.Close() }()
	var got []string
	for range keys {
		got = append(got, testwait.Recv(t, entered, "every lease's fsync to start with the first one wedged"))
	}
	slices.Sort(got)
	want := []string{
		filepath.Join(p.cfg.WorkspaceRoot, "a", "workspace.img"),
		filepath.Join(p.cfg.WorkspaceRoot, "b", "workspace.img"),
	}
	if !slices.Equal(got, want) {
		t.Fatalf("fsynced %v, want %v", got, want)
	}
	clk.Advance(LeaseCloseSyncTimeout)
	if err := testwait.Recv(t, closed, "Close to return at its bound"); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if lc.liveCount() != 0 {
		t.Fatalf("live VMs after Close = %d, want 0", lc.liveCount())
	}
}
