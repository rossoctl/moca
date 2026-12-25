package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

var frozen = selffence.Trigger{Kind: selffence.Frozen, Detail: "no tick for 1m0s, above the 6s bound"}

// The frozen fence (plan 4b D6) does not flush: kill, then Task 5's storage-in-doubt end -- the
// gate closed, the cut entered, the request filed, exit 76 -- with no Close and no syncfs, so the
// cut is entered with no storage wait before it (D7).
func TestFenceFrozenCutsWithoutFlush(t *testing.T) {
	r := newFenceRig(t)
	var synced atomic.Bool
	syncfs = func(string) error { synced.Store(true); return nil }
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(frozen)
	if c := testwait.Recv(t, r.exited, "the frozen fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Equal(fenceCalls(got), []string{"kill", "unlink ok", "cut /srv/cx", "request"}) {
		t.Fatalf("calls = %q, want kill, the gate closed, the cut, the request, and no close", got)
	}
	if synced.Load() {
		t.Fatal("the frozen fence ran syncfs")
	}
	for i := range r.a.count() {
		if d := r.a.timer(i).d; d != fenceCutWait {
			t.Fatalf("the frozen fence armed a %v bound: it waited on storage", d)
		}
	}
	if reason := <-r.reasons; reason != "frozen: no tick for 1m0s, above the 6s bound" {
		t.Fatalf("request reason %q", reason)
	}
}

// Review Focus 1: a relay-loss fence in its bounded syncfs when the host freezes. On the thaw the
// syncfs returns OK, before any tick has seen the gap; the fence reads FrozenSince(its trigger's
// At) before it chooses, so it cuts and exits 76, never 75.
func TestFenceRelayLossFrozenDuringSyncfsExits76(t *testing.T) {
	r := newFenceRig(t)
	hold, inSync := make(chan struct{}), make(chan struct{})
	syncfs = func(string) error { close(inSync); <-hold; return nil }
	var thawed atomic.Bool
	var asked atomic.Int64
	o := r.ops("/srv/cx/workspaces/w1", true)
	o.frozenSince = func(mark time.Duration) bool { asked.Store(int64(mark)); return thawed.Load() }
	tr := relayLost
	tr.At = 4242 * time.Second
	fence(r.p, o)(tr)
	testwait.Recv(t, inSync, "the fence's syncfs")
	thawed.Store(true) // frozen and thawed while syncfs ran; no tick yet
	close(hold)        // syncfs returns OK
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d) after a freeze during syncfs, want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Contains(got, "cut /srv/cx") || !slices.Contains(got, "request") {
		t.Fatalf("calls = %q, want the cut and the request", got)
	}
	if time.Duration(asked.Load()) != tr.At {
		t.Fatalf("FrozenSince(%v), want the trigger's At %v", time.Duration(asked.Load()), tr.At)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "frozen while the fence ran") {
		t.Fatalf("request reason %q", reason)
	}
}

// A freeze found while a fence waits on storage (Close held, here) ends the wait: the fence cuts
// at once, as a frozen fence does, without waiting out fenceCloseBound (D7: no storage wait after
// a thaw). The freeze's own trigger lost the race (the guard fences once): this fence is the one
// exit, and it files the request.
func TestFenceWaitingOnStorageStopsAtAFreeze(t *testing.T) {
	for _, tr := range []selffence.Trigger{relayLost, storageLost} {
		r := newFenceRig(t)
		r.p.closeHold = make(chan struct{})
		fr := make(chan struct{})
		o := r.ops("/srv/cx/workspaces/w1", true)
		o.frozen = fr
		fence(r.p, o)(tr)
		<-r.a.armed // Close's bound: the fence is waiting on Close
		close(fr)
		if c := testwait.Recv(t, r.exited, "the fence's exit at the freeze"); c != fenceRecoverExitCode {
			t.Fatalf("%v: exit(%d), want %d", tr.Kind, c, fenceRecoverExitCode)
		}
		// Close is still held; whether its goroutine has recorded its call yet is not ordered.
		got := slices.DeleteFunc(r.p.callList(), func(c string) bool { return c == "close" })
		if !slices.Equal(fenceCalls(got), []string{"kill", "unlink ok", "cut /srv/cx", "request"}) {
			t.Fatalf("%v: calls = %q besides the held close, want kill, the gate closed, the cut, the request", tr.Kind, got)
		}
		if reason := <-r.reasons; !strings.Contains(reason, "frozen while the fence ran (closing the pool)") || !strings.Contains(reason, tr.Detail) {
			t.Fatalf("%v: request reason %q", tr.Kind, reason)
		}
		close(r.p.closeHold)
	}
}

// readClock is an injected boottime that tells the test of each read, so it can advance the clock
// only once the watch has read it for a tick (the gap is computed in the same critical section).
type readClock struct {
	ns    atomic.Int64
	reads chan struct{}
}

func newReadClock() *readClock {
	c := &readClock{reads: make(chan struct{}, 64)}
	c.ns.Store(int64(1000 * time.Second))
	return c
}

func (c *readClock) now() time.Duration {
	select {
	case c.reads <- struct{}{}:
	default:
	}
	return time.Duration(c.ns.Load())
}

func (c *readClock) advance(d time.Duration) { c.ns.Add(int64(d)) }

// freezeWired is the guard and the late fence as startShared wires them, on an injected boottime
// and tick channel, the watch running and its first clock read.
func freezeWired(t *testing.T) (*fenceRig, *selffence.Guard, *lateFence, *readClock, chan struct{}) {
	r := newFenceRig(t)
	lf := newLateFence(r.ops("/srv/cx/workspaces/w1", true))
	lf.setPool(r.p)
	clk, ticks := newReadClock(), make(chan struct{})
	g := selffence.New(selffence.Config{AfterFunc: r.a.after, Boottime: clk.now, Ticks: ticks}, lf.fence)
	armGuard(lf, g)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); g.RunFreezeWatch(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	testwait.Recv(t, clk.reads, "the watch's first clock read")
	return r, g, lf, clk, ticks
}

// A thaw while an Exec's fsync is in flight: the fsync returns OK, and its result is read with
// StorageHealthy after it returns (vmpool's settleSync). Before the watch's tick, the guard's own
// read of the clock finds the gap; after it, the frozen fence has latched the loss and unlinked
// the host's ok first. Either way the Exec is not reported done.
func TestThawDuringAnExecFsyncIsNotReportedDone(t *testing.T) {
	t.Run("the fsync returns before the tick", func(t *testing.T) {
		_, _, lf, clk, _ := freezeWired(t)
		release, result := make(chan struct{}), make(chan bool)
		go func() { <-release; result <- lf.storageHealthy() }() // the fsync in flight
		clk.advance(time.Minute)                                 // frozen and thawed
		close(release)
		if testwait.Recv(t, result, "the fsync's StorageHealthy") {
			t.Fatal("an fsync that spanned a freeze reads healthy before the watch's tick")
		}
	})
	t.Run("the fsync returns after the frozen fence", func(t *testing.T) {
		r, _, lf, clk, ticks := freezeWired(t)
		release, result := make(chan struct{}), make(chan bool)
		go func() { <-release; result <- lf.storageHealthy() }()
		clk.advance(time.Minute)
		ticks <- struct{}{}
		if c := testwait.Recv(t, r.exited, "the frozen fence's exit"); c != fenceRecoverExitCode {
			t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
		}
		if r.gate.Load() {
			t.Fatal("the frozen fence left the host's ok")
		}
		close(release)
		if testwait.Recv(t, result, "the fsync's StorageHealthy") {
			t.Fatal("an fsync that returned after the frozen fence reads healthy")
		}
	})
}

// Wired: a T_self expiry at the thaw, before the watch's tick, fences Frozen: no Close, no
// syncfs, exit 76 with the cut; the watch's tick then fences nothing more (one exit).
func TestWiredTSelfAtAThawIsAFrozenFence(t *testing.T) {
	r, g, _, clk, ticks := freezeWired(t)
	var synced atomic.Bool
	syncfs = func(string) error { synced.Store(true); return nil }
	g.Attached()
	detach(context.Background(), g)
	<-r.a.armed
	clk.advance(time.Minute)
	r.a.fire(0) // T_self, overdue at the thaw
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Equal(fenceCalls(got), []string{"kill", "unlink ok", "cut /srv/cx", "request"}) || synced.Load() {
		t.Fatalf("calls = %q (syncfs %v), want the frozen fence's: no close, no syncfs", got, synced.Load())
	}
	if reason := <-r.reasons; !strings.HasPrefix(reason, "frozen: ") || !strings.Contains(reason, "relay lost") {
		t.Fatalf("request reason %q, want a frozen fence naming the relay loss that fired first", reason)
	}
	// The cut's buffer drained, so a second fence cannot block in the cut. It would run on the
	// watch's goroutine, its kill first: recorded before the second tick is taken.
	<-r.cutIn
	ticks <- struct{}{} // the watch's tick sees the same gap
	ticks <- struct{}{} // the first was handled
	if got := r.p.callList(); len(slices.DeleteFunc(slices.Clone(got), func(c string) bool { return c != "kill" })) != 1 {
		t.Fatalf("calls = %q after the watch's tick, want the one fence's single kill", got)
	}
	select {
	case c := <-r.exited:
		t.Fatalf("a second exit(%d)", c)
	default:
	}
}

// startShared starts the freeze watch beside the probes, and hands the fence the guard's freeze
// signals: once the watch has read its clock, a gap reads unhealthy and FrozenSince, and Frozen()
// reaches the fence.
func TestStartSharedRunsTheFreezeWatch(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	state := t.TempDir()
	mi := filepath.Join(t.TempDir(), "mountinfo")
	if err := os.WriteFile(mi, []byte("36 1 0:47 / "+root+" rw - ceph 10.0.0.1:/v rw\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prev := procMountinfo
	procMountinfo = mi
	t.Cleanup(func() { procMountinfo = prev })
	clk := newReadClock()
	watchCtx, stopWatch := context.WithCancel(context.Background())
	sh := sharedSettings{Shared: true, SelfFenceAfter: time.Hour, ProbeEvery: time.Hour, StateDir: state, WorkerID: "w1",
		boottime: clk.now, freezeTicks: make(chan struct{}), freezeCtx: watchCtx}
	ctx, cancel := context.WithCancel(context.Background())
	// Before the temporary directories go: the probe loop writes under root until it has stopped.
	t.Cleanup(func() {
		cancel()
		stopWatch()
		testwait.PollUntil(t, "startShared's probe loop and freeze watch to stop", func() bool {
			return testwait.GoroutinesIn("(*Guard).RunProbes")+testwait.GoroutinesIn("(*Guard).runProbe")+
				testwait.GoroutinesIn("(*Guard).RunFreezeWatch") == 0
		})
	})
	g, lf, err := startShared(ctx, sh, root, t.TempDir(), "h")
	if err != nil {
		t.Fatal(err)
	}
	testwait.Recv(t, clk.reads, "the freeze watch's first clock read")
	if !g.Healthy() {
		t.Fatal("unhealthy before any gap")
	}
	clk.advance(time.Minute)
	if g.Healthy() || lf.storageHealthy() {
		t.Fatal("a gap after startShared reads healthy: no freeze watch runs")
	}
	lf.mu.Lock()
	o := lf.ops
	lf.mu.Unlock()
	if o.frozenSince == nil || !o.frozenSince(0) {
		t.Fatal("the fence does not read the guard's FrozenSince")
	}
	select {
	case <-o.frozen:
	default:
		t.Fatal("the fence does not hold the guard's Frozen()")
	}
}

// N1: a fence that starts once a freeze is known begins no flush: no Close, no syncfs, and no
// fenceCloseBound armed for either; it cuts at once.
func TestFenceBeginsNoFlushOnceFrozen(t *testing.T) {
	r := newFenceRig(t)
	var synced atomic.Bool
	syncfs = func(string) error { synced.Store(true); return nil }
	fr := make(chan struct{})
	close(fr)
	o := r.ops("/srv/cx/workspaces/w1", true)
	o.frozen = fr
	fence(r.p, o)(relayLost)
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	for i := range r.a.count() {
		if d := r.a.timer(i).d; d == fenceCloseBound {
			t.Fatal("a flush step was started (its fenceCloseBound armed) once the freeze was known")
		}
	}
	if got := r.p.callList(); slices.Contains(got, "close") || synced.Load() {
		t.Fatalf("calls = %q (syncfs %v): a flush ran once the freeze was known", got, synced.Load())
	}
}

// N2: wired, a real guard: a relay-loss fence's syncfs held while the host freezes; at the thaw
// syncfs returns OK before any tick. The fence's FrozenSince reads the clock: the loss is latched
// and the fence cuts and exits 76.
func TestWiredFreezeDuringSyncfsLatchesAndExits76(t *testing.T) {
	r, g, _, clk, _ := freezeWired(t)
	hold, inSync := make(chan struct{}), make(chan struct{})
	syncfs = func(string) error { close(inSync); <-hold; return nil }
	g.Attached()
	detach(context.Background(), g)
	<-r.a.armed
	r.a.fire(0) // T_self, on time: a relay loss
	testwait.Recv(t, inSync, "the fence's syncfs")
	clk.advance(time.Minute) // frozen in syncfs, thawed; no tick yet
	close(hold)
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if g.Healthy() {
		t.Fatal("the freeze during syncfs did not latch the loss")
	}
	if got := r.p.callList(); !slices.Contains(got, "cut /srv/cx") {
		t.Fatalf("calls = %q, want the cut", got)
	}
}

// S2: the freeze watch outlives ctx (SIGTERM): a graceful drain that runs past the bound, its
// ticks on time, stays healthy, and a freeze during the drain is still fenced: gate closed, the
// request filed, exit 76.
func TestStartSharedWatchOutlivesTheDrain(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	state := t.TempDir()
	if err := os.WriteFile(filepath.Join(state, "ok"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	mi := filepath.Join(t.TempDir(), "mountinfo")
	// ext4: not cuttable, so the test never unmounts anything.
	if err := os.WriteFile(mi, []byte("36 1 0:47 / "+root+" rw - ext4 /dev/vdb rw\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prev := procMountinfo
	procMountinfo = mi
	t.Cleanup(func() { procMountinfo = prev })
	clk, ticks, exited := newReadClock(), make(chan struct{}), make(chan int, 1)
	watchCtx, stopWatch := context.WithCancel(context.Background())
	sh := sharedSettings{Shared: true, SelfFenceAfter: time.Hour, ProbeEvery: time.Hour, StateDir: state, WorkerID: "w1",
		boottime: clk.now, freezeTicks: ticks, freezeCtx: watchCtx, exit: func(c int) { exited <- c }}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cancel()
		stopWatch()
		testwait.PollUntil(t, "startShared's probe loop and freeze watch to stop", func() bool {
			return testwait.GoroutinesIn("(*Guard).RunProbes")+testwait.GoroutinesIn("(*Guard).runProbe")+
				testwait.GoroutinesIn("(*Guard).RunFreezeWatch") == 0
		})
	})
	g, _, err := startShared(ctx, sh, root, t.TempDir(), "h")
	if err != nil {
		t.Fatal(err)
	}
	testwait.Recv(t, clk.reads, "the freeze watch's first clock read")
	cancel() // SIGTERM: the drain begins
	for range 10 {
		clk.advance(selffence.FreezeTick)
		ticks <- struct{}{}
		testwait.Recv(t, clk.reads, "the tick's clock read")
	}
	if !g.Healthy() {
		t.Fatal("10 s into a drain with its ticks on time, Healthy is false: the watch stopped at ctx")
	}
	clk.advance(time.Minute) // frozen during the drain
	ticks <- struct{}{}
	if c := testwait.Recv(t, exited, "the frozen fence's exit during the drain"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if _, err := os.Stat(filepath.Join(state, "recover-w1")); err != nil {
		t.Fatalf("no recovery request: %v", err)
	}
	if _, err := os.Stat(filepath.Join(state, "ok")); err == nil {
		t.Fatal("the frozen fence left the host's ok")
	}
}
