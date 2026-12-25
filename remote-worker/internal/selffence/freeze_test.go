package selffence

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// fakeBoottime is an injected CLOCK_BOOTTIME: it moves only when the test advances it.
type fakeBoottime struct{ ns atomic.Int64 }

func (c *fakeBoottime) now() time.Duration      { return time.Duration(c.ns.Load()) }
func (c *fakeBoottime) advance(d time.Duration) { c.ns.Add(int64(d)) }

// freezeRig is a guard on an injected boottime and tick channel, its freeze watch running. tick
// hands the watch a tick and returns once the watch has handled it, its fence included.
type freezeRig struct {
	g       *Guard
	clk     *fakeBoottime
	timer   *fakeClock
	fs      *fences
	ticks   chan struct{}
	handled chan struct{}
	t       *testing.T
}

func newFreezeRig(t *testing.T) *freezeRig {
	t.Helper()
	r := &freezeRig{clk: &fakeBoottime{}, timer: newFakeClock(), fs: newFences(), ticks: make(chan struct{}), handled: make(chan struct{}), t: t}
	r.clk.advance(1000 * time.Second) // boottime is never near 0 on a running host
	r.g = New(Config{AfterFunc: r.timer.AfterFunc, Boottime: r.clk.now, Ticks: r.ticks}, r.fs.fence)
	r.g.ticked = func() { r.handled <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); r.g.RunFreezeWatch(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	r.tick() // the watch has read its first clock
	return r
}

func (r *freezeRig) tick() {
	r.ticks <- struct{}{}
	testwait.Recv(r.t, r.handled, "the watch to handle its tick")
}

func TestFreezeConstants(t *testing.T) {
	if FreezeTick != time.Second || FreezeBound != 5*time.Second {
		t.Fatalf("FreezeTick, FreezeBound = %v, %v; want 1s, 5s (plan 4b D4: freezeS 6)", FreezeTick, FreezeBound)
	}
}

// A tick that comes more than FreezeTick + FreezeBound after the last one means the process was
// stopped (SIGSTOP, a cgroup freeze, a stall, a suspend): the watch fences Frozen at once.
func TestFreezeWatchFencesAGapAboveTheBound(t *testing.T) {
	r := newFreezeRig(t)
	for range 3 { // ticks on time
		r.clk.advance(FreezeTick)
		r.tick()
	}
	if got := r.fs.got(); len(got) != 0 {
		t.Fatalf("ticks on time fenced: %q", got)
	}
	if !r.g.Healthy() {
		t.Fatal("ticks on time: unhealthy")
	}
	r.clk.advance(FreezeTick + FreezeBound + time.Millisecond)
	r.tick()
	testwait.Recv(t, r.fs.called, "the frozen fence")
	if k := r.fs.kinds(); len(k) != 1 || k[0] != Frozen {
		t.Fatalf("kinds %v, want [Frozen]", k)
	}
	if d := r.fs.got()[0]; !strings.Contains(d, "6.001s") {
		t.Fatalf("detail %q does not name the gap", d)
	}
	if r.g.Healthy() {
		t.Fatal("Healthy after a freeze: an Exec whose fsync spanned it would be reported done")
	}
}

// FreezeTick + FreezeBound exactly is not a freeze: the bound is "above".
func TestFreezeWatchAtTheBoundDoesNotFence(t *testing.T) {
	r := newFreezeRig(t)
	r.clk.advance(FreezeTick + FreezeBound)
	r.tick()
	if got := r.fs.got(); len(got) != 0 {
		t.Fatalf("a gap of exactly the bound fenced: %q", got)
	}
	if !r.g.Healthy() || r.g.FrozenSince(0) {
		t.Fatal("a gap of exactly the bound reads as a freeze")
	}
}

// Each gap is measured from the tick before it, not from the watch's start: many ticks on time
// add up to no freeze.
func TestFreezeWatchMeasuresFromTheLastTick(t *testing.T) {
	r := newFreezeRig(t)
	for range 20 {
		r.clk.advance(FreezeTick + FreezeBound)
		r.tick()
	}
	if got := r.fs.got(); len(got) != 0 {
		t.Fatalf("ticks each within the bound fenced: %q", got)
	}
}

// Precedence (plan 4b D4): at a thaw an overdue T_self timer can fire before the watch's next
// tick. The trigger first reads the clock against the last tick, and a gap makes it a frozen
// fence, never a relay loss that would flush and exit 75.
func TestPrecedenceTSelfDuringAGapFencesFrozen(t *testing.T) {
	r := newFreezeRig(t)
	r.g.Attached()
	r.g.Detached()
	tm := <-r.timer.armed
	r.clk.advance(FreezeTick + FreezeBound + time.Millisecond) // frozen; no tick yet
	tm.fire()
	if k := r.fs.kinds(); len(k) != 1 || k[0] != Frozen {
		t.Fatalf("T_self in a gap: kinds %v, want [Frozen]", k)
	}
	if d := r.fs.got()[0]; !strings.Contains(d, "relay lost") {
		t.Fatalf("detail %q does not say what fired first", d)
	}
	if r.g.Healthy() {
		t.Fatal("Healthy after a freeze found by a trigger")
	}
	// The watch's tick, when it comes, sees the same gap; the fence has run, so nothing more.
	r.tick()
	if n := len(r.fs.got()); n != 1 {
		t.Fatalf("fence called %d times, want 1", n)
	}
}

// The same for a storage loss: a frozen fence does not flush, so it wins over StorageLost too.
func TestPrecedenceStorageLostDuringAGapFencesFrozen(t *testing.T) {
	r := newFreezeRig(t)
	r.clk.advance(time.Minute)
	r.g.StorageLost("fsync /w/workspace.img: timeout after 30s")
	if k := r.fs.kinds(); len(k) != 1 || k[0] != Frozen {
		t.Fatalf("StorageLost in a gap: kinds %v, want [Frozen]", k)
	}
}

// Healthy reads the clock too: an Exec's fsync that returns at a thaw, before the watch's next
// tick, is not reported done (§6.7; the fsync's own result is not trusted across a freeze).
func TestHealthyFalseInAGapBeforeTheTick(t *testing.T) {
	r := newFreezeRig(t)
	r.clk.advance(FreezeTick + FreezeBound + time.Millisecond)
	if r.g.Healthy() {
		t.Fatal("Healthy in an unticked gap")
	}
	r.clk.advance(-time.Hour) // a clock that could go back would not undo the latch
	if r.g.Healthy() {
		t.Fatal("the freeze did not latch")
	}
	// The tick then fences: Healthy latches, it does not fence itself.
	r.clk.advance(time.Hour)
	r.tick()
	testwait.Recv(t, r.fs.called, "the frozen fence after Healthy found the gap")
	if k := r.fs.kinds(); len(k) != 1 || k[0] != Frozen {
		t.Fatalf("kinds %v, want [Frozen]", k)
	}
}

// FrozenSince(mark): a gap found at or after mark, whether a tick or a read found it, or one the
// clock shows now that no tick has seen yet. A fence reads it with its trigger's At before it
// chooses 75 (Review Focus 1).
func TestFrozenSince(t *testing.T) {
	r := newFreezeRig(t)
	mark := r.clk.now()
	if r.g.FrozenSince(mark) {
		t.Fatal("FrozenSince with no gap")
	}
	r.clk.advance(FreezeTick + FreezeBound + time.Millisecond)
	if !r.g.FrozenSince(mark) {
		t.Fatal("FrozenSince misses a gap no tick has seen yet")
	}
	if r.g.FrozenSince(r.clk.now() + time.Second) {
		t.Fatal("FrozenSince of a mark after the freeze was found")
	}
	select {
	case <-r.g.Frozen():
	default:
		t.Fatal("Frozen() not closed once a freeze was found")
	}
}

// A trigger's At is the boottime it fired at: the fence's mark for FrozenSince.
func TestTriggerAtIsTheBoottime(t *testing.T) {
	r := newFreezeRig(t)
	want := r.clk.now()
	r.g.StorageLost("x")
	if r.fs.triggers[0].At != want {
		t.Fatalf("At = %v, want %v", r.fs.triggers[0].At, want)
	}
}

// Without the watch running there is no last tick, so nothing reads as a gap: an unshared guard,
// or one before startShared starts the watch.
func TestNoWatchNoFreeze(t *testing.T) {
	clk := &fakeBoottime{}
	fs := newFences()
	g := New(Config{AfterFunc: newFakeClock().AfterFunc, Boottime: clk.now}, fs.fence)
	clk.advance(time.Hour)
	if !g.Healthy() || g.FrozenSince(0) {
		t.Fatal("a guard with no watch read a freeze")
	}
	g.StorageLost("x")
	if k := fs.kinds(); len(k) != 1 || k[0] != StorageLost {
		t.Fatalf("kinds %v, want [StorageLost]", k)
	}
}

// A freeze during a fence already running (the first trigger won) does not fence again: the
// running fence reads Frozen() and FrozenSince, and is the one exit.
func TestFreezeDuringARunningFenceDoesNotFenceAgain(t *testing.T) {
	r := newFreezeRig(t)
	r.g.StorageLost("probe: EIO")
	r.clk.advance(time.Minute)
	r.tick()
	if k := r.fs.kinds(); len(k) != 1 || k[0] != StorageLost {
		t.Fatalf("kinds %v, want the one StorageLost", k)
	}
	select {
	case <-r.g.Frozen():
	default:
		t.Fatal("the freeze during the fence was not signalled on Frozen()")
	}
	if !r.g.FrozenSince(r.fs.triggers[0].At) {
		t.Fatal("FrozenSince(the running fence's At) misses the freeze")
	}
}

func TestFrozenKindString(t *testing.T) {
	if s := (Trigger{Kind: Frozen, Detail: "no tick for 12s"}).String(); s != "frozen: no tick for 12s" {
		t.Fatalf("String() = %q", s)
	}
}

// S1: the watch's tick has found a gap and moved last on, and before its fenceOnce runs, an
// overdue trigger wins the fence. The clock shows no gap any more, but the freeze was found: the
// fence is still Frozen (no flush), naming the freeze.
func TestTickRacingATriggerKeepsTheFrozenKind(t *testing.T) {
	for _, name := range []string{"T_self", "storage lost"} {
		r := newFreezeRig(t)
		r.g.Attached()
		r.g.Detached()
		tm := <-r.timer.armed
		r.g.beforeFrozenFence = func() {
			if name == "T_self" {
				tm.fire()
			} else {
				r.g.StorageLost("fsync /w/workspace.img: timeout after 30s")
			}
		}
		r.clk.advance(time.Minute)
		r.tick()
		if k := r.fs.kinds(); len(k) != 1 || k[0] != Frozen {
			t.Fatalf("%s winning the race with the tick's fence: kinds %v, want [Frozen]", name, k)
		}
		if d := r.fs.got()[0]; !strings.Contains(d, "1m0s") {
			t.Fatalf("%s: detail %q does not name the freeze", name, d)
		}
	}
}
