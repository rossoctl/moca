package selffence

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// The freeze watch (plan 4b D4). A process that was stopped -- SIGSTOP, a cgroup freeze, a kernel
// stall, a suspend -- may thaw after its build moved, into a partition its Ceph session survived;
// none of its own timers can tell, since a timer that fires late looks like one on time. So a
// ticker every FreezeTick reads the boottime clock, and a tick more than FreezeTick + FreezeBound
// after the last means the process was frozen: it fences at once (Frozen), and a trigger that fires
// first in the same gap is made a frozen fence too (fenceOnce).
//
// Why 5 s tells a freeze from a slow schedule: the tick's goroutine needs only a P for a moment.
// Go preempts a running goroutine every 10 ms, a stop-the-world GC pause is well under one, and
// Linux's CFS gives a runnable thread the CPU within its scheduling period (a few ms, stretched by
// the run queue's length: thousands of runnable threads per CPU before it nears a second). A
// goroutine blocked in a syscall holds no P, and the watch blocks on nothing but its tick, never
// on the shared root. So a 5 s silence is the process not running at all, or a host so starved
// (swap thrash, a stall the kernel itself warns of at 20 s) that its storage is in doubt anyway;
// fencing then costs availability, never safety. The bound costs safety only up to itself: a
// freeze of at most FreezeBound goes unseen and delays the worker's timers by that much, which
// the takeover's margin carries (D7).
//
// Known limit (plan 4b S3): it sees only this process frozen. A worker alone stopped (SIGSTOP, a
// debugger) leaves its VMs writing through the host's live Ceph session; never stop or attach to a
// shared worker. Detecting that from the agent is plan 4c's.
const (
	FreezeTick  = time.Second
	FreezeBound = 5 * time.Second
	// freezeLimit is the gap above which a tick means a freeze, and -fence-times' freezeS: the
	// most a thaw can precede the worker's notice.
	freezeLimit = FreezeTick + FreezeBound
)

// freezeState is the watch's, under mu: the last tick's boottime, and the freeze once found.
type freezeState struct {
	mu       sync.Mutex
	watching bool          // RunFreezeWatch has read its first clock
	last     time.Duration // the boottime of the last tick
	found    bool          // a freeze was found (latched)
	at       time.Duration // the boottime of the latest finding
	gap      time.Duration // the gap found then
	from     time.Duration // the last tick of the gap found at at, so one gap is noted once
	frozen   chan struct{} // closed when the first freeze is found
	close    sync.Once
}

// RunFreezeWatch ticks every FreezeTick (Config.Ticks) until ctx ends, fencing Frozen on a tick
// more than FreezeTick + FreezeBound after the last. A ticker that missed ticks delivers one as
// soon as the process runs again, so the first tick after a thaw is at most FreezeTick late.
func (g *Guard) RunFreezeWatch(ctx context.Context) {
	ticks := g.cfg.Ticks
	var real <-chan time.Time
	if ticks == nil {
		t := time.NewTicker(FreezeTick)
		defer t.Stop()
		real = t.C
	}
	g.fz.mu.Lock()
	g.fz.watching, g.fz.last = true, g.cfg.Boottime()
	g.fz.mu.Unlock()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticks:
		case <-real:
		}
		if gap, frozen := g.tick(); frozen {
			if g.beforeFrozenFence != nil {
				g.beforeFrozenFence()
			}
			g.fenceOnce(Trigger{Kind: Frozen, Detail: frozenDetail(gap)})
		}
		if g.ticked != nil {
			g.ticked()
		}
	}
}

// tick reads the clock, notes a freeze if the gap since the last tick is above the limit (before
// moving last on, so no Healthy in between misses it), and moves last on.
func (g *Guard) tick() (time.Duration, bool) {
	g.fz.mu.Lock()
	defer g.fz.mu.Unlock()
	now := g.cfg.Boottime()
	gap, frozen := g.pendingGap(now)
	g.fz.last = now
	return gap, frozen
}

// pendingGap reports the gap from the last tick to now, and whether it is a freeze, which it
// notes: it latches the loss and closes Frozen(). It moves nothing on, so the watch's next tick
// still sees the gap and fences. With fz.mu held; with no watch running, never a freeze.
func (g *Guard) pendingGap(now time.Duration) (time.Duration, bool) {
	if !g.fz.watching {
		return 0, false
	}
	gap := now - g.fz.last
	if gap <= freezeLimit {
		return gap, false
	}
	if !g.fz.found || g.fz.from != g.fz.last {
		g.lost.Store(true)
		g.fz.found, g.fz.at, g.fz.gap, g.fz.from = true, now, gap, g.fz.last
		g.fz.close.Do(func() { close(g.fz.frozen) })
	}
	return gap, true
}

// FrozenSince reports whether a freeze was found at or after mark (a Trigger's At), counting a
// gap the clock shows now that no tick has seen yet. A relay-loss fence reads it before it chooses
// exit 75: a freeze while it flushed puts the storage in doubt (Review Focus 1).
func (g *Guard) FrozenSince(mark time.Duration) bool {
	g.fz.mu.Lock()
	defer g.fz.mu.Unlock()
	g.pendingGap(g.cfg.Boottime())
	return g.fz.found && g.fz.at >= mark
}

// Frozen is closed once a freeze is found, by a tick or a read of the clock: a fence still waiting
// on storage then stops waiting and cuts (plan 4b D7: no storage wait after a thaw).
func (g *Guard) Frozen() <-chan struct{} { return g.fz.frozen }

func frozenDetail(gap time.Duration) string {
	return fmt.Sprintf("no tick for %v, above the %v bound", gap, freezeLimit)
}
