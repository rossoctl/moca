package vmpool

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// The maintenance drain (host failover §6.5, plan 4c D4): Drain refuses new work at once, lets
// what is in flight finish within the grace, cuts what is still running at it, and ends every
// lease host_drained once its guest's sync and the host's fsync have both returned.

// maintPool is a lease-enabled pool on the Firecracker arm's workspaceImager, so lease ends fsync
// workspace.img through spy, on host "host-a".
func maintPool(t *testing.T, tweak func(*Config)) (*pool, *leaseLauncher, *fakeClock, *syncSpy) {
	t.Helper()
	plentyOfHostMemory(t)
	lc := newLeaseLauncher()
	spy := &syncSpy{}
	clk := newFakeClock()
	cfg := Config{
		VMM:               lc.Kind(),
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     t.TempDir(),
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
		ManifestFeatures:  []string{FeatureLeaseV1},
		Hostname:          "host-a",
		syncImage:         spy.sync,
	}
	if tweak != nil {
		tweak(&cfg)
	}
	p, err := New(cfg, imagerLeaseLauncher{lc}, clk)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p.(*pool), lc, clk, spy
}

// drainStatusQuiet is the drain's status without waking a wait on the pool's state.
func drainStatusQuiet(p *pool) DrainStatus {
	p.mu.Lock()
	defer p.mu.unlockQuiet()
	if p.maint == nil {
		return DrainStatus{}
	}
	return p.drainStatusLocked()
}

func waitDrained(t *testing.T, p *pool) DrainStatus {
	t.Helper()
	waitForValue(t, "the drain's state", func() DrainState { return drainStatusQuiet(p).State }, DrainStateDrained)
	return drainStatusQuiet(p)
}

// holdRuns makes every Run block until its context ends (a cut cancels it), then answer with
// err; entered is told of each Run.
func holdRuns(lc *fakeLauncher, err error) <-chan struct{} {
	entered := make(chan struct{}, 8)
	lc.setRunFn(func(_ *fakeVM, c Command, _ Sink) (Result, error) {
		entered <- struct{}{}
		<-c.ctxDone
		return Result{}, err
	})
	return entered
}

// After Drain every new Exec, lease start and set_mode upgrade is refused worker_stopping:, and
// an Exec admitted before it runs to its end, reported done; with nothing left in flight the
// drain ends, cutting nothing.
func TestMaintDrainRefusesNewWorkAndLetsAnAdmittedExecFinish(t *testing.T) {
	p, lc, _, _ := maintPool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	release, entered := hold(lc.fakeLauncher)
	admitted := execAsync(p, "a", Exec{Command: "per-exec"})
	<-entered

	st := p.Drain(time.Hour)
	if st.State != DrainStateDraining || st.InFlight != 1 || !st.Since.Equal(p.clk.Now()) {
		t.Fatalf("Drain = %+v, want draining since now with the one Exec in flight", st)
	}
	_, err := p.Exec(context.Background(), "b", Exec{Command: "per-exec"}, &capturingSink{})
	assertDrainRefusal(t, err)
	_, err = p.Exec(context.Background(), "k", leaseExec("lease start", 1), &capturingSink{})
	assertDrainRefusal(t, err)
	for _, up := range []struct {
		key   string
		m     Mode
		epoch uint64
	}{{"fresh", ModeLease, 1}, {"k", ModeLeaseProcesses, 2}} {
		err := setModeErr(p, up.key, up.m, up.epoch)
		if ReasonOf(err) != RefuseDraining || !strings.HasPrefix(wireError(err).Error(), "worker_stopping: ") {
			t.Fatalf("set_mode %s on %q while draining: %v, want worker_stopping:", up.m, up.key, err)
		}
	}
	// A downgrade only takes work away: still served.
	if err := setModeErr(p, "k", ModePerExec, 3); err != nil {
		t.Fatalf("a set_mode downgrade while draining: %v", err)
	}

	release()
	if err := <-admitted; err != nil {
		t.Fatalf("the Exec admitted before the drain: %v, want it served", err)
	}
	if st := waitDrained(t, p); st.ExecsCut != 0 || st.LeasesEnded != 0 || st.LeasesLeftOpen != 0 {
		t.Fatalf("drained = %+v, want nothing cut, no lease", st)
	}
	_, err = p.Exec(context.Background(), "b", Exec{Command: "per-exec"}, &capturingSink{})
	assertDrainRefusal(t, err)
}

// A per-Exec Exec still running at the grace is cut: counted in ExecsCut, and failed, never
// reported done, even when its command then returns cleanly.
func TestMaintDrainCutsAPerExecExecRunningAtTheGrace(t *testing.T) {
	p, lc, clk, _ := maintPool(t, nil)
	release, entered := hold(lc.fakeLauncher)
	running := execAsync(p, "a", Exec{Command: "per-exec"})
	<-entered
	p.Drain(10 * time.Second)
	clk.Advance(10 * time.Second)
	if st := drainStatusQuiet(p); st.ExecsCut != 1 {
		t.Fatalf("at the grace: %+v, want the running Exec counted cut", st)
	}
	release() // the command returns exit 0: the cut still fails it
	err := <-running
	if !errors.Is(err, ErrDrainCut) {
		t.Fatalf("an Exec running at the grace: %v, want ErrDrainCut", err)
	}
	if st := waitDrained(t, p); st.ExecsCut != 1 {
		t.Fatalf("drained = %+v, want ExecsCut 1", st)
	}
}

// One that ends a millisecond before the grace is not cut.
func TestMaintDrainDoesNotCutAnExecEndingBeforeTheGrace(t *testing.T) {
	p, lc, clk, _ := maintPool(t, nil)
	release, entered := hold(lc.fakeLauncher)
	running := execAsync(p, "a", Exec{Command: "per-exec"})
	<-entered
	p.Drain(10 * time.Second)
	clk.Advance(10*time.Second - time.Millisecond)
	release()
	if err := <-running; err != nil {
		t.Fatalf("an Exec ending before the grace: %v, want it served", err)
	}
	waitDrained(t, p)
	clk.Advance(time.Millisecond)
	if st := drainStatusQuiet(p); st.ExecsCut != 0 {
		t.Fatalf("drained = %+v, want nothing cut", st)
	}
}

// A lease Exec still running at the grace is cut (counted), fails lease_ended(host_drained)
// even when its Run then returns cleanly, and its lease ends host_drained once synced.
func TestMaintDrainCutsALeaseExecRunningAtTheGrace(t *testing.T) {
	for _, tc := range []struct {
		name   string
		runErr error
	}{{"the cancelled Run errs", context.Canceled}, {"the Run returns cleanly despite the cut", nil}} {
		t.Run(tc.name, func(t *testing.T) {
			p, lc, clk, _ := maintPool(t, nil)
			mustSetMode(t, p, "k", ModeLease, 1)
			mustExec(t, p, "k", leaseExec("first", 1))
			entered := holdRuns(lc.fakeLauncher, tc.runErr)
			running := execAsync(p, "k", leaseExec("second", 1))
			<-entered
			if st := p.Drain(10 * time.Second); st.InFlight != 1 || st.LeaseVMs != 1 {
				t.Fatalf("Drain = %+v, want InFlight 1 and LeaseVMs 1", st)
			}
			clk.Advance(10 * time.Second)
			err := <-running
			var le *LeaseEndedError
			if !errors.As(err, &le) || le.Reason != LeaseEndHostDrained {
				t.Fatalf("the lease Exec running at the grace: %v, want lease_ended(host_drained)", err)
			}
			st := waitDrained(t, p)
			if st.ExecsCut != 1 || st.LeasesEnded != 1 || st.LeasesLeftOpen != 0 {
				t.Fatalf("drained = %+v, want one Exec cut and its lease ended", st)
			}
			if s := loadLeaseState(p.cfg.WorkspaceRoot, "k"); s.Open != nil || s.Pending == nil || s.Pending.Reason != LeaseEndHostDrained {
				t.Fatalf("state file = %+v, want Pending host_drained and Open nil", s)
			}
		})
	}
}

// An idle lease ends host_drained, its state written only after the guest's sync (run even for a
// level-1 lease) and then the host's fsync of workspace.img have both returned.
func TestMaintDrainEndsALeaseHostDrainedAfterBothSyncs(t *testing.T) {
	p, lc, _, spy := maintPool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	id := vmID(liveLease(p, "k").vm)
	before := len(spy.calls())
	var atFsync leaseState
	var eventsAtFsync []string
	spy.mu.Lock()
	spy.fn = func(string) error {
		atFsync = loadLeaseState(p.cfg.WorkspaceRoot, "k")
		eventsAtFsync = lc.eventLog()
		return nil
	}
	spy.mu.Unlock()

	p.Drain(time.Hour)
	st := waitDrained(t, p)
	if st.LeasesEnded != 1 || st.LeasesLeftOpen != 0 || st.ExecsCut != 0 {
		t.Fatalf("drained = %+v, want the one lease ended", st)
	}
	if n := len(lc.syncCommands()); n != 1 {
		t.Fatalf("guest syncs = %d, want the drain's one", n)
	}
	if n := len(spy.calls()) - before; n != 1 {
		t.Fatalf("host fsyncs = %d, want one", n)
	}
	if atFsync.Open == nil || (atFsync.Pending != nil && atFsync.Pending.Reason == LeaseEndHostDrained) {
		t.Fatalf("state at the fsync = %+v, want the lease still open: the end is written only after it", atFsync)
	}
	sync, destroyed := indexOf(eventsAtFsync, "sync "+id), indexOf(eventsAtFsync, "destroyed "+id)
	if sync < 0 || destroyed < sync {
		t.Fatalf("events at the fsync = %q, want the guest's sync, then the destroy, before it", eventsAtFsync)
	}
	s := loadLeaseState(p.cfg.WorkspaceRoot, "k")
	if s.Open != nil || s.Pending == nil || s.Pending.Reason != LeaseEndHostDrained || s.Pending.State != leaseEventEnd {
		t.Fatalf("state file = %+v, want Pending end host_drained and Open nil", s)
	}
	if got := p.Stats().LeaseEnds[LeaseEndHostDrained]; got != 1 {
		t.Fatalf("LeaseEnds[host_drained] = %d, want 1", got)
	}
}

func indexOf(s []string, v string) int {
	for i, x := range s {
		if x == v {
			return i
		}
	}
	return -1
}

// adoptedOn is a fresh unshared pool on host over p's root: New ends the leases left open.
func adoptedOn(t *testing.T, p *pool, clk *fakeClock, host string) *pool {
	t.Helper()
	cfg := p.cfg
	cfg.Hostname = host
	p2, err := New(cfg, newLeaseLauncher(), clk)
	if err != nil {
		t.Fatalf("New on %s: %v", host, err)
	}
	t.Cleanup(func() { _ = p2.Close() })
	return p2.(*pool)
}

// A lease whose host fsync fails is not ended host_drained: it is left open, and a worker on
// another host ends it host_moved, whose notice promises only the last end.
func TestMaintDrainLeavesALeaseOpenWhenItsFsyncFails(t *testing.T) {
	p, _, clk, spy := maintPool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	spy.mu.Lock()
	spy.fn = func(string) error { return errors.New("EIO") }
	spy.mu.Unlock()
	p.Drain(time.Hour)
	if st := waitDrained(t, p); st.LeasesEnded != 0 || st.LeasesLeftOpen != 1 {
		t.Fatalf("drained = %+v, want the lease left open", st)
	}
	if s := loadLeaseState(p.cfg.WorkspaceRoot, "k"); s.Open == nil || (s.Pending != nil && s.Pending.Reason == LeaseEndHostDrained) {
		t.Fatalf("state file = %+v, want the lease open and no host_drained", s)
	}
	_ = p.Close()
	p2 := adoptedOn(t, p, clk, "host-b")
	if ev := p2.LeaseStatus("k").Pending; ev == nil || ev.Reason != LeaseEndHostMoved {
		t.Fatalf("pending on host-b = %+v, want host_moved", ev)
	}
}

// A lease whose guest sync is held past LeaseCloseSyncTimeout keeps Open, the host's fsync
// notwithstanding; a new pool on another hostname ends it host_moved.
func TestMaintDrainLeavesALeaseOpenWhenItsGuestSyncIsHeld(t *testing.T) {
	p, lc, clk, _ := maintPool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	syncing := make(chan struct{}, 1)
	lc.setSyncFn(func(c Command) (Result, error) {
		syncing <- struct{}{}
		<-c.ctxDone
		return Result{}, context.DeadlineExceeded
	})
	p.Drain(time.Hour)
	testwait.Recv(t, syncing, "the drain's guest sync")
	clk.Advance(LeaseCloseSyncTimeout)
	if st := waitDrained(t, p); st.LeasesEnded != 0 || st.LeasesLeftOpen != 1 {
		t.Fatalf("drained = %+v, want the lease left open", st)
	}
	if s := loadLeaseState(p.cfg.WorkspaceRoot, "k"); s.Open == nil || s.Pending != nil && s.Pending.Reason == LeaseEndHostDrained {
		t.Fatalf("state file = %+v, want the lease still open", s)
	}
	_ = p.Close()
	p2 := adoptedOn(t, p, clk, "host-b")
	if ev := p2.LeaseStatus("k").Pending; ev == nil || ev.Reason != LeaseEndHostMoved {
		t.Fatalf("pending on host-b = %+v, want host_moved", ev)
	}
}

// A DrainUndoAfter timer an earlier drain-if-idle armed fires during the drain and does not
// clear it; a drain-if-idle during the drain arms none.
func TestMaintDrainIsNotUndoneByADrainIfIdleTimer(t *testing.T) {
	p, _, clk, _ := maintPool(t, nil)
	if !p.DrainIfIdle().Drained {
		t.Fatal("an idle pool did not drain-if-idle")
	}
	clk.Advance(DrainUndoAfter / 2)
	p.Drain(time.Hour)
	if !p.DrainIfIdle().Drained {
		t.Fatal("drain-if-idle during the drain: want it answered drained (idle)")
	}
	clk.Advance(DrainUndoAfter) // both drain-if-idle undo timers have fired
	_, err := p.Exec(context.Background(), "a", Exec{Command: "per-exec"}, &capturingSink{})
	assertDrainRefusal(t, err)
}

// UndoDrain before the close began serves Execs again and answers true.
func TestUndoDrainBeforeTheCloseServesAgain(t *testing.T) {
	p, lc, clk, _ := maintPool(t, nil)
	release, entered := hold(lc.fakeLauncher)
	running := execAsync(p, "a", Exec{Command: "per-exec"})
	<-entered
	p.Drain(10 * time.Second)
	if !p.UndoDrain() {
		t.Fatal("UndoDrain before the close = false, want true")
	}
	release()
	if err := <-running; err != nil {
		t.Fatalf("the Exec in flight across the undo: %v", err)
	}
	clk.Advance(10 * time.Second) // the undone drain's grace: nothing to cut
	lc.setRunFn(nil)
	if _, err := p.Exec(context.Background(), "b", Exec{Command: "per-exec"}, &capturingSink{}); err != nil {
		t.Fatalf("an Exec after the undo: %v, want it served", err)
	}
	if st := drainStatusQuiet(p); st != (DrainStatus{}) {
		t.Fatalf("status after the undo = %+v, want no drain", st)
	}
	// A new drain starts afresh.
	if st := p.Drain(time.Hour); st.State != DrainStateDraining || !st.Since.Equal(clk.Now()) {
		t.Fatalf("a drain after the undo = %+v, want draining since now", st)
	}
}

// After the close began, UndoDrain answers false and the pool keeps refusing.
func TestUndoDrainAfterTheCloseAnswersFalse(t *testing.T) {
	p, _, _, _ := maintPool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	p.Drain(time.Hour)
	waitDrained(t, p)
	if p.UndoDrain() {
		t.Fatal("UndoDrain after the close = true, want false")
	}
	_, err := p.Exec(context.Background(), "a", Exec{Command: "per-exec"}, &capturingSink{})
	assertDrainRefusal(t, err)
}

// A repeat Drain with another grace reports the first drain and keeps its grace.
func TestARepeatDrainKeepsTheFirstGrace(t *testing.T) {
	p, lc, clk, _ := maintPool(t, nil)
	release, entered := hold(lc.fakeLauncher)
	running := execAsync(p, "a", Exec{Command: "per-exec"})
	<-entered
	first := p.Drain(10 * time.Second)
	clk.Advance(5 * time.Second)
	if st := p.Drain(time.Hour); !st.Since.Equal(first.Since) || st.State != DrainStateDraining {
		t.Fatalf("a repeat Drain = %+v, want the first's since %v", st, first.Since)
	}
	clk.Advance(5 * time.Second) // the first grace
	if st := drainStatusQuiet(p); st.ExecsCut != 1 {
		t.Fatalf("at the first drain's grace: %+v, want the Exec cut", st)
	}
	release()
	<-running
}
