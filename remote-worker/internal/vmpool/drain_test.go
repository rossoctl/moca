package vmpool

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// countRuns makes every Run count itself and succeed, so a test can assert that a refused Exec
// started no command.
func countRuns(lc *fakeLauncher) *atomic.Int32 {
	var n atomic.Int32
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { n.Add(1); return Result{}, nil })
	return &n
}

func TestDrainIfIdleDrainsAnIdlePoolWithStandbys(t *testing.T) {
	p, _, clk := budgetPool(t, 8, 4)
	primed(t, p, clk, "k")
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: true}) {
		t.Fatalf("DrainIfIdle = %+v, want drained (standbys do not count)", got)
	}
	// The standbys are left for the stop: a drain destroys nothing.
	if s := p.Stats(); s.StandbysResident == 0 {
		t.Errorf("StandbysResident = 0 after a drain, want the standbys kept")
	}
}

func TestDrainIfIdleRefusesWithAnExecInFlight(t *testing.T) {
	p, lc, _ := budgetPool(t, 8, 4)
	release, entered := hold(lc)
	done := make(chan error, 1)
	go func() {
		_, err := p.Exec(context.Background(), "k", Exec{Command: "sleep"}, &capturingSink{})
		done <- err
	}()
	<-entered
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: false, InFlight: 1}) {
		t.Fatalf("DrainIfIdle = %+v, want {Drained:false InFlight:1}", got)
	}
	release()
	if err := <-done; err != nil {
		t.Fatalf("the in-flight Exec: %v", err)
	}
	// Nothing changed: a new Exec still runs.
	if _, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{}); err != nil {
		t.Fatalf("an Exec after a refused drain: %v", err)
	}
}

// Review Focus 2: a lease-path Exec is pinned, not in rp.inFlight, and still counts.
func TestDrainIfIdleCountsALeasePathExec(t *testing.T) {
	p, lc, _ := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("first", 1))
	release, entered := hold(lc.fakeLauncher)
	done := make(chan error, 1)
	go func() {
		_, err := p.Exec(context.Background(), "k", leaseExec("second", 1), &capturingSink{})
		done <- err
	}()
	<-entered
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: false, InFlight: 1, LeaseVMs: 1}) {
		t.Fatalf("DrainIfIdle = %+v, want {Drained:false InFlight:1 LeaseVMs:1}", got)
	}
	release()
	if err := <-done; err != nil {
		t.Fatalf("the lease Exec: %v", err)
	}
}

func TestDrainIfIdleRefusesWithALeaseVMHeld(t *testing.T) {
	p, _, _ := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: false, LeaseVMs: 1}) {
		t.Fatalf("DrainIfIdle = %+v, want {Drained:false LeaseVMs:1}", got)
	}
	// Nothing changed: the lease keeps serving.
	mustExec(t, p, "k", leaseExec("two", 1))
}

func assertDrainRefusal(t *testing.T, err error) {
	t.Helper()
	if ReasonOf(err) != RefuseDraining {
		t.Fatalf("err = %v, want a %s refusal", err, RefuseDraining)
	}
	if w := wireError(err); w == nil || !strings.HasPrefix(w.Error(), "worker_stopping: ") {
		t.Fatalf("wireError = %v, want the worker_stopping: prefix", w)
	}
	if w := wireError(err).Error(); w != "worker_stopping: this worker is stopping; retry" {
		t.Errorf("wire text = %q", w)
	}
}

func TestADrainedPoolRefusesNewExecsBeforeTheyStart(t *testing.T) {
	t.Run("per-Exec", func(t *testing.T) {
		p, lc, clk := budgetPool(t, 8, 4)
		primed(t, p, clk, "k")
		runs := countRuns(lc)
		if !p.DrainIfIdle().Drained {
			t.Fatal("an idle pool did not drain")
		}
		_, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{})
		assertDrainRefusal(t, err)
		if n := runs.Load(); n != 0 {
			t.Errorf("a refused Exec ran %d command(s)", n)
		}
		if got := p.Stats().Refusals[RefuseDraining]; got != 1 {
			t.Errorf(`Refusals["draining"] = %d, want 1`, got)
		}
	})
	t.Run("lease pool", func(t *testing.T) {
		p, lc, _ := leasePool(t, nil)
		mustSetMode(t, p, "k", ModeLease, 1)
		runs := countRuns(lc.fakeLauncher)
		if !p.DrainIfIdle().Drained {
			t.Fatal("an idle pool did not drain")
		}
		_, err := p.Exec(context.Background(), "k", leaseExec("lease", 1), &capturingSink{})
		assertDrainRefusal(t, err)
		_, err = p.Exec(context.Background(), "j", Exec{Command: "per-exec"}, &capturingSink{})
		assertDrainRefusal(t, err)
		if n := runs.Load(); n != 0 {
			t.Errorf("refused Execs ran %d command(s)", n)
		}
		if n := lc.count("restore "); n != 0 {
			t.Errorf("refused Execs restored %d VM(s)", n)
		}
		if got := p.Stats().Refusals[RefuseDraining]; got != 2 {
			t.Errorf(`Refusals["draining"] = %d, want 2`, got)
		}
	})
}

// Review Focus 1: a cold acquire still restoring is neither in flight nor a lease VM, so the
// drain lands; the Exec is refused at its hand-off, its VM destroyed, nothing left charged.
func TestDrainRefusesAColdAcquireAtItsHandOff(t *testing.T) {
	p, lc, clk := budgetPool(t, 8, 4)
	primed(t, p, clk, "other")
	standbyCharge := p.Stats().CommittedBytes
	runs := countRuns(lc)

	restoring, unblock := make(chan struct{}), make(chan struct{})
	lc.setBeforeRestore(func(req RestoreRequest) {
		if req.Key == "k" {
			close(restoring)
			<-unblock
		}
	})
	done := make(chan error, 1)
	go func() {
		_, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{})
		done <- err
	}()
	<-restoring
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: true}) {
		t.Fatalf("DrainIfIdle during a cold restore = %+v, want drained", got)
	}
	close(unblock)
	assertDrainRefusal(t, <-done)
	if n := runs.Load(); n != 0 {
		t.Errorf("the refused cold Exec ran %d command(s)", n)
	}
	if n := lc.destroyedFor("k"); n != 1 {
		t.Errorf("destroyed VMs for k = %d, want the restored one", n)
	}
	s := p.Stats()
	if s.CommittedBytes != standbyCharge {
		t.Errorf("CommittedBytes = %d, want the standbys' %d only", s.CommittedBytes, standbyCharge)
	}
	if s.InFlight != 0 {
		t.Errorf("InFlight = %d, want 0", s.InFlight)
	}
	if got := s.Refusals[RefuseDraining]; got != 1 {
		t.Errorf(`Refusals["draining"] = %d, want 1`, got)
	}
}

// An Exec is either counted before the drain or refused after it, never both admitted and
// drained around: the command is held in Run until the drain has answered, so an admitted Exec
// is in flight at the drain.
func TestDrainNeverRacesAnAdmittedExec(t *testing.T) {
	p, lc, clk := budgetPool(t, 8, 4)
	var ran atomic.Bool
	var drainAnswered chan struct{}
	var mu sync.Mutex
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		mu.Lock()
		ch := drainAnswered
		mu.Unlock()
		<-ch
		ran.Store(true)
		return Result{}, nil
	})
	for i := range 200 {
		ran.Store(false)
		mu.Lock()
		drainAnswered = make(chan struct{})
		ch := drainAnswered
		mu.Unlock()

		start := make(chan struct{})
		execErr := make(chan error, 1)
		go func() {
			<-start
			_, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{})
			execErr <- err
		}()
		var answer DrainAnswer
		drained := make(chan struct{})
		go func() {
			<-start
			// Staggered by a few yields, so both orders occur: the Exec admitted first, and
			// the drain first (an Exec does more work before its admission than a drain).
			for range i % 16 {
				runtime.Gosched() // timing: staggers the start so both orders occur; each is asserted
			}
			answer = p.DrainIfIdle()
			close(ch)
			close(drained)
		}()
		close(start)
		<-drained
		err := <-execErr

		switch {
		case !answer.Drained:
			if err != nil || !ran.Load() {
				t.Fatalf("iteration %d: drain answered %+v but the Exec did not run (err=%v)", i, answer, err)
			}
		default:
			if ReasonOf(err) != RefuseDraining || ran.Load() {
				t.Fatalf("iteration %d: drained, yet the Exec ran=%v err=%v", i, ran.Load(), err)
			}
		}
		// Undo any drain (and let replenishment run, so both warm and cold acquires race).
		clk.Advance(DrainUndoAfter)
	}
}

// Review Focus 3: a repeat restarts the 30 s; the first drain's timer must not undo the second.
func TestDrainUndoesItselfAfter30sAndARepeatRestartsIt(t *testing.T) {
	p, _, clk := budgetPool(t, 8, 4)
	exec := func() error {
		_, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{})
		return err
	}
	if !p.DrainIfIdle().Drained {
		t.Fatal("drain at 0 s")
	}
	clk.Advance(20 * time.Second)
	if !p.DrainIfIdle().Drained {
		t.Fatal("a repeat drain at 20 s")
	}
	clk.Advance(15 * time.Second) // 35 s: the first drain's 30 s has passed
	if err := exec(); ReasonOf(err) != RefuseDraining {
		t.Fatalf("at 35 s: err = %v, want still draining (the second drain's timer runs to 50 s)", err)
	}
	clk.Advance(15 * time.Second) // 50 s
	if err := exec(); err != nil {
		t.Fatalf("at 50 s: %v, want the drain undone", err)
	}
}

// clockAt is a fake clock reading t: the startup sweep compares the clock with real file mtimes,
// so a test of its age rule needs the clock on the wall's timeline, not newFakeClock's fixed date.
func clockAt(t time.Time) *fakeClock {
	c := newFakeClock()
	c.now = t
	return c
}

// drainAndStop runs one Exec for key k on a pool over cfg, writes <root>/k/marker, drains the
// pool and closes it: the worker's side of a template install. It returns the marker's path.
func drainAndStop(t *testing.T, cfg Config) string {
	t.Helper()
	lc := newFakeLauncher()
	p, err := New(cfg, lc, clockAt(time.Now()))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{}); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	marker := filepath.Join(cfg.WorkspaceRoot, "k", "marker")
	if err := os.WriteFile(marker, []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	// The workspace image a Firecracker run leaves (the fake launcher writes none): it makes the
	// key's directory workspace-shaped, the only kind the startup sweep removes (#1125).
	if err := os.WriteFile(filepath.Join(cfg.WorkspaceRoot, "k", "workspace.img"), []byte("img"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !p.DrainIfIdle().Drained {
		t.Fatal("an idle pool did not drain")
	}
	if err := p.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	return marker
}

// Decision 10: a drain, a stop and a fresh pool on the same root keep a key's workspace, because
// Close never removes workspaces and the startup sweep keeps one younger than WorkspaceIdle. The
// negative control restarts with the clock past WorkspaceIdle and sees it swept, so the first
// case is the age rule holding, not the sweep never looking.
func TestWorkspaceSurvivesADrainAndRestart(t *testing.T) {
	const idle = time.Hour
	config := func(t *testing.T) Config {
		return Config{
			VMM:               Firecracker,
			SnapshotDir:       t.TempDir(),
			WorkspaceRoot:     t.TempDir(),
			MaxRuns:           4,
			MaxCommittedBytes: 8 << 30,
			WorkspaceIdle:     idle,
		}
	}

	t.Run("younger than WorkspaceIdle is kept", func(t *testing.T) {
		cfg := config(t)
		marker := drainAndStop(t, cfg)

		lc2 := newFakeLauncher()
		var dirs []string
		var dirMu sync.Mutex
		lc2.setBeforeRestore(func(req RestoreRequest) {
			dirMu.Lock()
			dirs = append(dirs, req.WorkspaceDir)
			dirMu.Unlock()
		})
		// Restarted a minute later: well inside WorkspaceIdle.
		p2, err := New(cfg, lc2, clockAt(time.Now().Add(time.Minute)))
		if err != nil {
			t.Fatalf("New after restart: %v", err)
		}
		t.Cleanup(func() { _ = p2.Close() })
		if b, err := os.ReadFile(marker); err != nil || string(b) != "kept" {
			t.Fatalf("marker after restart: %q, %v", b, err)
		}
		if _, err := p2.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{}); err != nil {
			t.Fatalf("Exec after restart: %v", err)
		}
		dirMu.Lock()
		defer dirMu.Unlock()
		if want := filepath.Join(cfg.WorkspaceRoot, "k"); len(dirs) == 0 || dirs[0] != want {
			t.Fatalf("restore workspace dirs = %v, want %s", dirs, want)
		}
		if _, err := os.Stat(marker); err != nil {
			t.Errorf("marker after the Exec: %v", err)
		}
	})

	t.Run("older than WorkspaceIdle is swept", func(t *testing.T) {
		cfg := config(t)
		marker := drainAndStop(t, cfg)
		// Restarted past WorkspaceIdle: the startup sweep detaches the workspace in New.
		p2, err := New(cfg, newFakeLauncher(), clockAt(time.Now().Add(idle+time.Minute)))
		if err != nil {
			t.Fatalf("New after restart: %v", err)
		}
		t.Cleanup(func() { _ = p2.Close() })
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("marker after a restart past WorkspaceIdle: %v, want it swept", err)
		}
	})
}

// Review #5: the lease path's race. routeExec pins the run and acquire(lease=true) restores
// the lease VM; a drain racing them either counts the Exec (drained:false, and the lease
// command runs) or lands first (drained:true, and the Exec is refused with no restore and no
// command). The command is held until the drain answers, as in TestDrainNeverRacesAnAdmittedExec.
func TestDrainNeverRacesALeaseExec(t *testing.T) {
	p, lc, clk := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	var ran atomic.Bool
	var drainAnswered chan struct{}
	var mu sync.Mutex
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		mu.Lock()
		ch := drainAnswered
		mu.Unlock()
		<-ch
		ran.Store(true)
		return Result{}, nil
	})
	for i := range 200 {
		ran.Store(false)
		mu.Lock()
		drainAnswered = make(chan struct{})
		ch := drainAnswered
		mu.Unlock()
		restoresBefore := lc.count("restore ")

		start := make(chan struct{})
		execErr := make(chan error, 1)
		go func() {
			<-start
			_, err := p.Exec(context.Background(), "k", leaseExec("lease", 1), &capturingSink{})
			execErr <- err
		}()
		var answer DrainAnswer
		drained := make(chan struct{})
		go func() {
			<-start
			for range i % 16 {
				runtime.Gosched() // timing: staggers the start so both orders occur; each is asserted
			}
			answer = p.DrainIfIdle()
			close(ch)
			close(drained)
		}()
		close(start)
		<-drained
		err := <-execErr

		if !answer.Drained {
			if err != nil || !ran.Load() {
				t.Fatalf("iteration %d: drain answered %+v but the lease Exec did not run (err=%v)", i, answer, err)
			}
			// End the lease the Exec started, so the next iteration starts from no lease VM.
			if err := p.EndLease("k", LeaseEndReset); err != nil {
				t.Fatalf("iteration %d: EndLease: %v", i, err)
			}
		} else {
			if ReasonOf(err) != RefuseDraining || ran.Load() {
				t.Fatalf("iteration %d: drained, yet the lease Exec ran=%v err=%v", i, ran.Load(), err)
			}
			if n := lc.count("restore ") - restoresBefore; n != 0 {
				t.Fatalf("iteration %d: drained, yet the lease Exec restored %d VM(s)", i, n)
			}
		}
		clk.Advance(DrainUndoAfter)
	}
}

// Review #5: the counts sum over every key: per-Exec Execs in flight on two keys, an idle lease
// VM on a third, a lease-path Exec running in a fourth's lease VM.
func TestDrainIfIdleCountsEveryKey(t *testing.T) {
	p, lc, _ := leasePool(t, nil)
	for _, k := range []string{"c", "d"} {
		mustSetMode(t, p, k, ModeLease, 1)
		mustExec(t, p, k, leaseExec("first", 1))
	}
	release, entered := hold(lc.fakeLauncher)
	done := make(chan error, 3)
	for _, run := range []struct {
		key string
		e   Exec
	}{{"a", Exec{Command: "per-exec"}}, {"b", Exec{Command: "per-exec"}}, {"d", leaseExec("second", 1)}} {
		go func() {
			_, err := p.Exec(context.Background(), run.key, run.e, &capturingSink{})
			done <- err
		}()
	}
	for range 3 {
		<-entered
	}
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: false, InFlight: 3, LeaseVMs: 2}) {
		t.Fatalf("DrainIfIdle = %+v, want {Drained:false InFlight:3 LeaseVMs:2}", got)
	}
	release()
	for range 3 {
		if err := <-done; err != nil {
			t.Fatalf("an in-flight Exec: %v", err)
		}
	}
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: false, LeaseVMs: 2}) {
		t.Fatalf("DrainIfIdle with only the leases left = %+v, want {Drained:false LeaseVMs:2}", got)
	}
	for _, k := range []string{"c", "d"} {
		if err := p.EndLease(k, LeaseEndReset); err != nil {
			t.Fatalf("EndLease(%s): %v", k, err)
		}
	}
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: true}) {
		t.Fatalf("DrainIfIdle with every key idle = %+v, want drained", got)
	}
}

// Review #5: the 30 s undo fires while an Exec request is in flight -- a cold acquire that was
// restoring when the drain landed (so the drain did not count it). With the drain undone by its
// hand-off, the Exec runs, and the accounting is whole: a fresh drain lands again afterwards.
func TestDrainUndoFiresWhileAColdAcquireRestores(t *testing.T) {
	p, lc, clk := budgetPool(t, 8, 4)
	runs := countRuns(lc)
	restoring, unblock := make(chan struct{}), make(chan struct{})
	var once sync.Once
	lc.setBeforeRestore(func(req RestoreRequest) {
		if req.Key == "k" {
			once.Do(func() {
				close(restoring)
				<-unblock
			})
		}
	})
	done := make(chan error, 1)
	go func() {
		_, err := p.Exec(context.Background(), "k", Exec{Command: "true"}, &capturingSink{})
		done <- err
	}()
	<-restoring
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: true}) {
		t.Fatalf("DrainIfIdle during a cold restore = %+v, want drained", got)
	}
	clk.Advance(DrainUndoAfter) // the undo, with the Exec still restoring
	close(unblock)
	if err := <-done; err != nil {
		t.Fatalf("the Exec whose hand-off came after the undo: %v, want it served", err)
	}
	if n := runs.Load(); n != 1 {
		t.Errorf("runs = %d, want the one command", n)
	}
	if s := p.Stats(); s.InFlight != 0 || s.Refusals[RefuseDraining] != 0 {
		t.Errorf("after the Exec: InFlight %d, draining refusals %d; want 0 and 0", s.InFlight, s.Refusals[RefuseDraining])
	}
	if got := p.DrainIfIdle(); got != (DrainAnswer{Drained: true}) {
		t.Errorf("a drain after the Exec = %+v, want drained", got)
	}
}
