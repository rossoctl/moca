package main

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// fakeAfter is an injected AfterFunc: it records each timer and fires one only when the test
// says so.
type fakeAfter struct {
	mu     sync.Mutex
	timers []*fakeTimer
	armed  chan struct{} // nil, or told of each timer created
}

type fakeTimer struct {
	d       time.Duration
	f       func()
	mu      sync.Mutex
	stopped bool
}

func (t *fakeTimer) Stop() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	was := !t.stopped
	t.stopped = true
	return was
}

func (a *fakeAfter) after(d time.Duration, f func()) selffence.Timer {
	a.mu.Lock()
	defer a.mu.Unlock()
	t := &fakeTimer{d: d, f: f}
	a.timers = append(a.timers, t)
	if a.armed != nil {
		a.armed <- struct{}{}
	}
	return t
}

func (a *fakeAfter) count() int { a.mu.Lock(); defer a.mu.Unlock(); return len(a.timers) }

func (a *fakeAfter) timer(i int) *fakeTimer { a.mu.Lock(); defer a.mu.Unlock(); return a.timers[i] }

// fire runs timer i's callback whether or not it was stopped: a real timer's Stop can lose the
// race with its expiry, so a callback must be safe to run late.
func (a *fakeAfter) fire(i int) { a.mu.Lock(); t := a.timers[i]; a.mu.Unlock(); t.f() }

// fakePool records the calls the shared wiring makes. The embedded nil Pool panics on any
// other method, which no test here reaches.
type fakePool struct {
	vmpool.Pool
	mu        sync.Mutex
	calls     []string
	adopts    int
	adoptErr  error
	adoptIn   chan struct{} // nil, or told when Adopt is entered
	adoptHold chan struct{} // nil: Adopt returns at once
	closeHold chan struct{} // nil: Close returns at once
}

func (p *fakePool) record(c string) { p.mu.Lock(); p.calls = append(p.calls, c); p.mu.Unlock() }

func (p *fakePool) Adopt() error {
	if p.adoptIn != nil {
		p.adoptIn <- struct{}{}
	}
	if p.adoptHold != nil {
		<-p.adoptHold // a slow Adopt, on storage that is slow to answer
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.adopts++
	return p.adoptErr
}

func (p *fakePool) Kill() int { p.record("kill"); return 1 }

func (p *fakePool) Close() error {
	p.record("close")
	if p.closeHold != nil {
		<-p.closeHold
	}
	return nil
}

func (p *fakePool) adoptCount() int { p.mu.Lock(); defer p.mu.Unlock(); return p.adopts }

func (p *fakePool) callList() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.calls...)
}

// guardOn is a Guard on fake timers whose fence records its reasons.
func guardOn(a *fakeAfter) (*selffence.Guard, func() []string) {
	var mu sync.Mutex
	var reasons []string
	g := selffence.New(selffence.Config{AfterFunc: a.after}, func(r string) {
		mu.Lock()
		reasons = append(reasons, r)
		mu.Unlock()
	})
	return g, func() []string { mu.Lock(); defer mu.Unlock(); return append([]string(nil), reasons...) }
}

func TestWelcomeWithoutEpochCheckIsNotAdopted(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	p := &fakePool{}
	if err := onWelcome(p, g, true, false)(session.Welcome{EpochChecked: false}); !errors.Is(err, errRelayUnchecked) {
		t.Fatalf("onWelcome(unchecked) = %v, want errRelayUnchecked", err)
	}
	if n := p.adoptCount(); n != 0 {
		t.Fatalf("Adopt called %d time(s) for a relay that does not check epochs", n)
	}
	g.Detached()
	if n := a.count(); n != 0 {
		t.Fatalf("Detached armed %d timer(s): the guard was attached by a refused welcome", n)
	}
}

func TestWelcomeWithEpochCheckAdopts(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	p := &fakePool{}
	if err := onWelcome(p, g, true, false)(session.Welcome{EpochChecked: true}); err != nil {
		t.Fatalf("onWelcome(checked) = %v", err)
	}
	if n := p.adoptCount(); n != 1 {
		t.Fatalf("Adopt called %d times, want 1", n)
	}
	g.Detached()
	if n := a.count(); n != 1 {
		t.Fatalf("Detached armed %d timers, want 1: the guard was not attached", n)
	}
}

func TestAdoptFailureFences(t *testing.T) {
	a := &fakeAfter{}
	g, reasons := guardOn(a)
	p := &fakePool{adoptErr: errors.New("boot marker: EIO")}
	if err := onWelcome(p, g, true, false)(session.Welcome{EpochChecked: true}); err == nil {
		t.Fatal("onWelcome = nil after a failed Adopt")
	}
	r := reasons()
	if len(r) != 1 || !strings.Contains(r[0], "adopt") {
		t.Fatalf("fence reasons = %q, want one naming adopt", r)
	}
	if g.Healthy() {
		t.Fatal("a failed Adopt left the storage reported healthy")
	}
}

func TestUnsharedWelcomeAlwaysAccepted(t *testing.T) {
	g, _ := guardOn(&fakeAfter{})
	if err := onWelcome(&fakePool{}, g, false, false)(session.Welcome{EpochChecked: false}); err != nil {
		t.Fatalf("unshared onWelcome(unchecked) = %v, want nil", err)
	}
}

// attachFake is a dial whose stream lives as long as the context it was opened on, as a gRPC
// stream does, and a serve that runs until that stream ends or the test ends it.
type attachFake struct {
	mu      sync.Mutex
	streams []context.Context
	opened  chan struct{}
}

func (f *attachFake) dial(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
	f.mu.Lock()
	f.streams = append(f.streams, ctx)
	f.mu.Unlock()
	f.opened <- struct{}{}
	return nil, nil
}

func (f *attachFake) stream(i int) context.Context {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.streams[i]
}

func TestNoWelcomeWithinBoundEndsTheAttach(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	p := &fakePool{}
	// The watch's own timers, told of each arm: the timer is armed after dial returns, so the
	// stream opening is not yet the arm.
	a := &fakeAfter{armed: make(chan struct{}, 2)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(onWelcome(p, g, true, false))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }

	// First attach: the stream opens and no welcome comes.
	type result struct{ err error }
	done := make(chan result, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			<-f.stream(0).Done()
			return f.stream(0).Err()
		}))
		done <- result{err}
	}()
	<-f.opened
	<-a.armed
	if n := a.count(); n != 1 || a.timer(0).d != 7*time.Second {
		t.Fatalf("timers after the stream opened = %d, want one of 7s", n)
	}
	a.fire(0)
	if r := <-done; !errors.Is(r.err, errNoWelcome) {
		t.Fatalf("attach ended with %v, want errNoWelcome", r.err)
	}
	if n := p.adoptCount(); n != 0 || len(reasons()) != 0 {
		t.Fatalf("no-welcome bound: Adopt=%d fences=%q, want neither", n, reasons())
	}

	// Second attach: an accepted welcome stops its timer, and a late fire does nothing.
	end, welcomed := make(chan struct{}), make(chan struct{})
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			if err := hook(session.Welcome{EpochChecked: true}); err != nil {
				return err
			}
			close(welcomed)
			select {
			case <-end:
				return nil
			case <-f.stream(1).Done():
				return f.stream(1).Err()
			}
		}))
		done <- result{err}
	}()
	<-f.opened
	<-a.armed
	<-welcomed
	if n := p.adoptCount(); n != 1 {
		t.Fatalf("Adopt called %d times on the accepted welcome, want 1", n)
	}
	if !a.timer(1).stoppedNow() {
		t.Fatal("an accepted welcome did not stop the attach's timer")
	}
	a.fire(1)
	if err := f.stream(1).Err(); err != nil {
		t.Fatalf("a late welcome timer ended an accepted attach: %v", err)
	}
	close(end)
	if r := <-done; r.err != nil {
		t.Fatalf("accepted attach ended with %v, want nil", r.err)
	}
	// Firing the first attach's timer again, long after, does nothing either.
	a.fire(0)
}

func (t *fakeTimer) stoppedNow() bool { t.mu.Lock(); defer t.mu.Unlock(); return t.stopped }

// The welcome bound is on the relay's welcome, not on Adopt: a welcome with the epoch checked
// stops the timer before Adopt runs, so a slow Adopt (CephFS) does not end the attach when the
// bound passes; the attach is served only once Adopt returns nil.
func TestSlowAdoptIsNotCutByTheWelcomeBound(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	p := &fakePool{adoptIn: make(chan struct{}, 1), adoptHold: make(chan struct{})}
	a := &fakeAfter{armed: make(chan struct{}, 1)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(onWelcome(p, g, true, false))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	end, welcomed := make(chan struct{}), make(chan error, 1)
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			err := hook(session.Welcome{EpochChecked: true})
			welcomed <- err
			if err != nil {
				return err
			}
			select {
			case <-end:
				return nil
			case <-f.stream(0).Done():
				return f.stream(0).Err()
			}
		}))
		done <- err
	}()
	<-f.opened
	<-a.armed
	<-p.adoptIn // the welcome came, and Adopt is blocked on storage
	a.fire(0)   // the bound passes while Adopt runs
	if err := f.stream(0).Err(); err != nil {
		t.Fatalf("the welcome bound ended an attach whose Adopt was still running: %v", err)
	}
	if w.serving() {
		t.Fatal("the attach is served before its Adopt returned")
	}
	close(p.adoptHold)
	if err := <-welcomed; err != nil {
		t.Fatalf("welcome hook = %v, want nil", err)
	}
	if !w.serving() {
		t.Fatal("the attach is not served after its Adopt returned nil")
	}
	close(end)
	if err := <-done; err != nil {
		t.Fatalf("attach ended with %v, want nil", err)
	}
	if len(reasons()) != 0 {
		t.Fatalf("fences = %q, want none", reasons())
	}
}

// The bound is on the welcome arriving: one the hook accepts without the epoch check stops the
// timer too, so a late fire does not end an attach being served.
func TestAcceptedUncheckedWelcomeStopsTheBound(t *testing.T) {
	a := &fakeAfter{armed: make(chan struct{}, 1)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(func(session.Welcome) error { return nil })
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	end, welcomed := make(chan struct{}), make(chan error, 1)
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			welcomed <- hook(session.Welcome{EpochChecked: false})
			select {
			case <-end:
				return nil
			case <-f.stream(0).Done():
				return f.stream(0).Err()
			}
		}))
		done <- err
	}()
	<-f.opened
	<-a.armed
	if err := <-welcomed; err != nil {
		t.Fatalf("welcome hook = %v, want nil", err)
	}
	if a.timer(0).Stop() { // true: it was still armed
		t.Fatal("an accepted welcome without the epoch check left the bound armed")
	}
	a.fire(0) // a real timer's Stop can lose the race with its expiry
	if err := f.stream(0).Err(); err != nil {
		t.Fatalf("the welcome bound ended an attach being served: %v", err)
	}
	if !w.serving() {
		t.Fatal("the attach is not served after an accepted welcome")
	}
	close(end)
	if err := <-done; err != nil {
		t.Fatalf("attach ended with %v, want nil", err)
	}
}

// An Adopt that fails through the welcome watch still fences, and its attach is never served.
func TestAdoptFailureThroughTheWatchFences(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	p := &fakePool{adoptErr: errors.New("boot marker: EIO")}
	a := &fakeAfter{armed: make(chan struct{}, 1)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(onWelcome(p, g, true, false))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
		return hook(session.Welcome{EpochChecked: true})
	}))
	<-f.opened
	<-a.armed
	if err == nil || !strings.Contains(err.Error(), "adopt") {
		t.Fatalf("attach ended with %v, want the adopt error", err)
	}
	if r := reasons(); len(r) != 1 || !strings.Contains(r[0], "adopt") {
		t.Fatalf("fence reasons = %q, want one naming adopt", r)
	}
	if w.serving() {
		t.Fatal("an attach whose Adopt failed is served")
	}
}

func TestFenceClosesThenExits75(t *testing.T) {
	a := &fakeAfter{}
	p := &fakePool{}
	exited := make(chan int, 1)
	fence(p, "", a.after, func(c int) { exited <- c })("x")
	if c := <-exited; c != 75 {
		t.Fatalf("exit(%d), want 75", c)
	}
	if got := p.callList(); len(got) != 2 || got[0] != "kill" || got[1] != "close" {
		t.Fatalf("pool calls = %q, want kill then close", got)
	}

	// Close blocking: the call returns at once, and firing the bound still reaches exit(75).
	a2 := &fakeAfter{armed: make(chan struct{}, 4)}
	p2 := &fakePool{closeHold: make(chan struct{})}
	defer close(p2.closeHold)
	exited2 := make(chan int, 1)
	fence(p2, "", a2.after, func(c int) { exited2 <- c })("relay lost")
	// fence has returned, with Close still running; its bound is armed on the fence's own
	// goroutine.
	<-a2.armed
	if a2.timers[0].d != fenceCloseBound {
		t.Fatalf("bound = %v, want fenceCloseBound", a2.timers[0].d)
	}
	select {
	case c := <-exited2:
		t.Fatalf("exit(%d) before the bound, with Close still running", c)
	default:
	}
	a2.fire(0)
	if c := <-exited2; c != 75 {
		t.Fatalf("exit(%d), want 75", c)
	}
	if got := p2.callList(); len(got) == 0 || got[0] != "kill" {
		t.Fatalf("pool calls = %q, want kill first", got)
	}
}

// TestFenceSyncsTheRootWithinItsBound: after Close, syncfs runs on the shared root, and a
// syncfs hung on dead storage is cut by the same bound.
func TestFenceSyncsTheRootWithinItsBound(t *testing.T) {
	synced, hold := make(chan string, 1), make(chan struct{})
	defer close(hold)
	prev := syncfs
	syncfs = func(root string) error { synced <- root; <-hold; return nil }
	t.Cleanup(func() { syncfs = prev })

	a := &fakeAfter{armed: make(chan struct{}, 4)}
	p := &fakePool{}
	exited := make(chan int, 1)
	fence(p, "/srv/shared", a.after, func(c int) { exited <- c })("storage probe: EIO")
	<-a.armed // Close's bound
	<-a.armed // syncfs's bound, armed once Close returned
	if root := <-synced; root != "/srv/shared" {
		t.Fatalf("syncfs(%q), want the shared root", root)
	}
	a.fire(1)
	if c := <-exited; c != 75 {
		t.Fatalf("exit(%d), want 75", c)
	}
}

// TestFenceBeforeThePoolExistsKillsItOnArrival: the guard probes from before vmpool.New, so a
// fence can run with no pool. It exits without one, and a pool that New hands over afterwards
// is killed at once.
func TestFenceBeforeThePoolExistsKillsItOnArrival(t *testing.T) {
	a := &fakeAfter{}
	exited := make(chan int, 1)
	lf := newLateFence("", a.after, func(c int) { exited <- c })
	lf.fence("storage probe: EIO")
	if c := <-exited; c != 75 {
		t.Fatalf("exit(%d), want 75", c)
	}
	p := &fakePool{}
	lf.setPool(p)
	if got := p.callList(); len(got) != 1 || got[0] != "kill" {
		t.Fatalf("pool calls after a fence that ran first = %q, want kill", got)
	}

	// The ordinary order: the pool is set first, and the fence uses it.
	lf2 := newLateFence("", a.after, func(c int) { exited <- c })
	p2 := &fakePool{}
	lf2.setPool(p2)
	if got := p2.callList(); len(got) != 0 {
		t.Fatalf("setPool before any fence called %q", got)
	}
	lf2.fence("relay lost")
	<-exited
	if got := p2.callList(); len(got) != 2 || got[0] != "kill" || got[1] != "close" {
		t.Fatalf("pool calls = %q, want kill then close", got)
	}
}

// TestStorageLostDuringShutdownDoesNotFence (C4): once graceful shutdown has begun, Close's
// shutdown bound can cut a healthy fsync, which vmpool reports as storage lost. That must not
// turn a SIGTERM into a fence and exit 75; before shutdown the same report fences.
func TestStorageLostDuringShutdownDoesNotFence(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	s := &shutdownGate{lost: g.StorageLost}
	s.shutdown()
	s.storageLost("fsync /w/workspace.img: shutdown bound passed")
	if r := reasons(); len(r) != 0 {
		t.Fatalf("storage lost during shutdown fenced: %q", r)
	}

	g2, reasons2 := guardOn(&fakeAfter{})
	s2 := &shutdownGate{lost: g2.StorageLost}
	s2.storageLost("fsync /w/workspace.img: EIO")
	if r := reasons2(); len(r) != 1 {
		t.Fatalf("storage lost before shutdown: fences = %q, want one", r)
	}
}

func TestSharedEnvReadsSettings(t *testing.T) {
	prev := goos
	goos = "linux"
	t.Cleanup(func() { goos = prev })

	read := func(extra map[string]string) (vmpool.Config, sharedSettings, error) {
		cfg, err := poolConfig(baseEnv(extra))
		if err != nil {
			return cfg, sharedSettings{}, err
		}
		sh, err := sharedConfig(baseEnv(extra), &cfg)
		return cfg, sh, err
	}
	cfg, sh, err := read(map[string]string{
		"SH_WORKSPACE_SHARED":          "1",
		"SH_WORKER_SELF_FENCE_SECONDS": "45",
		"SH_STORAGE_PROBE_SECONDS":     "5",
		"SH_EXEC_FSYNC_SECONDS":        "20",
		"SH_WELCOME_SECONDS":           "7",
	})
	if err != nil {
		t.Fatalf("shared settings: %v", err)
	}
	if !sh.Shared || !cfg.SharedWorkspaces {
		t.Fatalf("SH_WORKSPACE_SHARED=1: settings %+v, cfg.SharedWorkspaces=%v", sh, cfg.SharedWorkspaces)
	}
	if sh.SelfFenceAfter != 45*time.Second || sh.ProbeEvery != 5*time.Second || sh.WelcomeBound != 7*time.Second ||
		cfg.ExecFsyncTimeout != 20*time.Second {
		t.Fatalf("settings %+v, exec fsync %v; want 45s/5s/7s and 20s", sh, cfg.ExecFsyncTimeout)
	}

	cfg, sh, err = read(nil)
	if err != nil {
		t.Fatalf("defaults: %v", err)
	}
	if sh.Shared || cfg.SharedWorkspaces {
		t.Fatalf("unset SH_WORKSPACE_SHARED read as shared")
	}
	n := cfg
	if err := n.Normalize(); err != nil {
		t.Fatal(err)
	}
	if sh.SelfFenceAfter != 60*time.Second || sh.ProbeEvery != 10*time.Second || n.ExecFsyncTimeout != 30*time.Second ||
		sh.WelcomeBound != 10*time.Second {
		t.Fatalf("defaults %+v, exec fsync %v; want 60s/10s/30s/10s", sh, n.ExecFsyncTimeout)
	}

	if _, _, err := read(map[string]string{"SH_WORKSPACE_SHARED": "1", "SH_VMM": "cloud-hypervisor"}); err == nil {
		t.Fatal("SH_WORKSPACE_SHARED=1 with SH_VMM=cloud-hypervisor was accepted")
	}
	for _, bad := range []map[string]string{
		{"SH_WORKSPACE_SHARED": "yes"},
		{"SH_WORKER_SELF_FENCE_SECONDS": "0"},
		{"SH_STORAGE_PROBE_SECONDS": "x"},
		{"SH_WELCOME_SECONDS": "-1"},
		{"SH_WELCOME_SECONDS": "9223372037"},
	} {
		if _, _, err := read(bad); err == nil {
			t.Fatalf("%v was accepted", bad)
		}
	}

	// C1: bind mounts are Linux-only, so shared mode is refused anywhere else.
	goos = "darwin"
	if _, _, err := read(map[string]string{"SH_WORKSPACE_SHARED": "1"}); err == nil ||
		!strings.Contains(err.Error(), "SH_WORKSPACE_SHARED") {
		t.Fatalf("SH_WORKSPACE_SHARED=1 off Linux: err = %v, want a refusal naming it", err)
	}
	if _, _, err := read(nil); err != nil {
		t.Fatalf("unshared off Linux: %v", err)
	}
}

// TestStartupFailureAfterAFenceWaitsForTheFence (m1): once the fence has fired, a start-up
// step it broke (Probe's restore refused by the killed launcher, say) must not exit 1 under
// the fence's exit 75; it waits for the fence. Before any fence it is log.Fatalf.
func TestStartupFailureAfterAFenceWaitsForTheFence(t *testing.T) {
	var fataled, blocked int
	prevFatal, prevBlock := fatalf, blockForever
	fatalf = func(string, ...any) { fataled++ }
	blockForever = func() { blocked++ }
	t.Cleanup(func() { fatalf, blockForever = prevFatal, prevBlock })

	var none *lateFence
	none.fatalf("microvm-worker: %v", errors.New("probe"))
	if fataled != 1 || blocked != 0 {
		t.Fatalf("no shared fence: fatal=%d block=%d, want a fatal", fataled, blocked)
	}
	exited := make(chan int, 1)
	lf := newLateFence("", (&fakeAfter{}).after, func(c int) { exited <- c })
	lf.fatalf("microvm-worker: %v", errors.New("probe"))
	if fataled != 2 || blocked != 0 {
		t.Fatalf("unfired fence: fatal=%d block=%d, want a fatal", fataled, blocked)
	}
	lf.fence("storage probe: EIO")
	<-exited
	lf.fatalf("microvm-worker: %v", errors.New("probe: launcher killed"))
	if fataled != 2 || blocked != 1 {
		t.Fatalf("fired fence: fatal=%d block=%d, want a block", fataled, blocked)
	}
}

// TestNoDetachAfterShutdownBegan (m3): once ctx is cancelled the stream ended because the
// worker is stopping, so the relay-loss timer is not armed; a long Close would otherwise turn
// a SIGTERM into exit 75.
func TestNoDetachAfterShutdownBegan(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	g.Attached()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	detach(ctx, g)
	if n := a.count(); n != 0 {
		t.Fatalf("detach after shutdown armed %d timer(s), want none", n)
	}
	detach(context.Background(), g)
	if n := a.count(); n != 1 {
		t.Fatalf("detach while running armed %d timers, want 1", n)
	}
}

// frameStream is a session.Stream for one attach: Recv reads in until the test closes gone
// (the relay went away) or the attach's context ends, and every frame sent goes to out.
type frameStream struct {
	ctx  context.Context
	in   chan *pb.ServerFrame
	out  chan *pb.WorkerFrame
	gone chan struct{}
}

func newFrameStream() *frameStream {
	return &frameStream{in: make(chan *pb.ServerFrame, 4), out: make(chan *pb.WorkerFrame, 16), gone: make(chan struct{})}
}

func (f *frameStream) Send(fr *pb.WorkerFrame) error { f.out <- fr; return nil }

func (f *frameStream) Recv() (*pb.ServerFrame, error) {
	select {
	case fr := <-f.in:
		return fr, nil
	case <-f.gone:
		return nil, io.EOF
	case <-f.ctx.Done():
		return nil, f.ctx.Err()
	}
}

// terminal reads out until the terminal frame for reqID.
func terminal(out <-chan *pb.WorkerFrame, reqID uint64) *pb.WorkerFrame {
	for fr := range out {
		if fr.GetEnd().GetReqId() == reqID || fr.GetError().GetReqId() == reqID {
			return fr
		}
	}
	return nil
}

// countRunner counts the Execs that reach it.
type countRunner struct{ runs atomic.Int32 }

func (r *countRunner) Run(context.Context, wexec.Spec, wexec.Sink) (int32, error) {
	r.runs.Add(1)
	return 0, nil
}

// I1 (final review): Adopt is once per process, but serving is per attach. After an adopted
// attach ends, a re-attach whose relay sends no welcome (an old relay) gets its Exec refused
// not-attached, and the runner never sees it.
func TestReattachWithoutWelcomeServesNothing(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	p := &fakePool{}
	w := newWelcomeWatch(7*time.Second, a.after)
	r := &countRunner{}
	sess := session.New(session.Config{
		SandboxID: "sbx-1", OnWelcome: w.hook(onWelcome(p, g, true, false)), Serving: w.serving,
	}, r)
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	attach := func(i int, st *frameStream) <-chan error {
		done := make(chan error, 1)
		go func() {
			_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(ctx context.Context, _ pb.SandboxWorker_AttachClient) error {
				st.ctx = f.stream(i)
				return sess.Serve(ctx, st)
			}))
			done <- err
		}()
		<-f.opened
		return done
	}
	execFrame := func(id uint64) *pb.ServerFrame {
		return &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: id, Command: "true"}}}
	}

	// First attach: welcomed, adopted, served.
	st1 := newFrameStream()
	done := attach(0, st1)
	st1.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true}}}
	st1.in <- execFrame(1)
	if fr := terminal(st1.out, 1); fr.GetEnd() == nil {
		t.Fatalf("exec on the welcomed attach = %v, want an End", fr)
	}
	if p.adoptCount() != 1 || r.runs.Load() != 1 {
		t.Fatalf("first attach: Adopt=%d runs=%d, want 1 and 1", p.adoptCount(), r.runs.Load())
	}
	close(st1.gone) // the relay goes away
	<-done

	// Second attach, to a relay that sends no welcome: its Exec is refused.
	st2 := newFrameStream()
	done = attach(1, st2)
	st2.in <- execFrame(2)
	fr := terminal(st2.out, 2)
	if fr.GetError().GetMessage() != session.NotAttachedMsg {
		t.Fatalf("exec on the unwelcomed re-attach = %v, want ExecError %q", fr, session.NotAttachedMsg)
	}
	if n := r.runs.Load(); n != 1 {
		t.Fatalf("runner reached %d times, want 1: the unwelcomed re-attach served an Exec", n)
	}
	close(st2.gone)
	<-done
}

// TestFenceStopsTheDialLoop (final review M4): the fence ends the attach open when it fires,
// and no later pass of the loop dials: a fenced worker never looks live to a relay again.
func TestFenceStopsTheDialLoop(t *testing.T) {
	a := &fakeAfter{}
	exited := make(chan int, 1)
	lf := newLateFence("", a.after, func(c int) { exited <- c })
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, lf.gate(f.dial), func(context.Context, pb.SandboxWorker_AttachClient) error {
			<-f.stream(0).Done()
			return f.stream(0).Err()
		})
		done <- err
	}()
	<-f.opened
	lf.fence("relay lost")
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("attach open at the fence ended with %v, want its context cancelled", err)
	}
	<-exited
	_, err, _ := serveOnce(context.Background(), token, lf.gate(f.dial), func(context.Context, pb.SandboxWorker_AttachClient) error {
		t.Fatal("served a stream after the fence")
		return nil
	})
	if !errors.Is(err, errFenced) {
		t.Fatalf("dial after the fence = %v, want errFenced", err)
	}
	f.mu.Lock()
	n := len(f.streams)
	f.mu.Unlock()
	if n != 1 {
		t.Fatalf("dialled %d times, want 1: the loop re-attached after the fence", n)
	}
}
