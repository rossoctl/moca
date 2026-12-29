// Package selffence stops a worker writing to a shared workspace root before another host may
// take its workspaces over (spec §6.3). Once a cut-off host is evicted, its sandboxes may move,
// so this host must have stopped by then. Three things trigger that: the relay gone, after it was
// once attached, for SelfFenceAfter; the shared root failing a probe, or not answering one within
// its bound; and the process found to have been frozen (freeze.go). Each calls the fence, once,
// told which (Trigger); what the fence does (close the pool, syncfs, cut the mount, exit 75 or 76)
// is the caller's.
package selffence

import (
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// Defaults for a zero Config: SH_WORKER_SELF_FENCE_SECONDS and SH_STORAGE_PROBE_SECONDS.
const (
	DefaultSelfFenceAfter = 60 * time.Second
	DefaultProbeEvery     = 10 * time.Second
)

// Timer is the part of a *time.Timer the guard uses.
type Timer interface{ Stop() bool }

// Config sets a Guard's bounds. Zero values take the defaults.
type Config struct {
	SelfFenceAfter time.Duration                     // T_self; DefaultSelfFenceAfter = 60 * time.Second
	ProbeEvery     time.Duration                     // interval and bound; DefaultProbeEvery = 10 * time.Second
	ProbePath      string                            // "" = no probe
	AfterFunc      func(time.Duration, func()) Timer // nil = time.AfterFunc
	Probe          func(path string) error           // nil = write 8 bytes, fsync, close
	// Boottime is the freeze watch's clock (freeze.go), nil = the platform's: CLOCK_BOOTTIME on
	// Linux, which runs on through a SIGSTOP, a cgroup freeze and a suspend.
	Boottime func() time.Duration
	// Ticks is the freeze watch's tick, nil = a FreezeTick ticker.
	Ticks <-chan struct{}
}

// Kind is what fired a fence.
type Kind int

const (
	// RelayLost: the relay was gone for SelfFenceAfter after an attach. Every way a stream ends
	// (the liveness watch, the gRPC keepalive, the relay closing it) reaches the fence only so,
	// through Detached; it says nothing of the storage.
	RelayLost Kind = iota + 1
	// StorageLost: the shared root failed or did not answer a probe, an fsync (an Exec's end, a
	// lease's) failed or passed its bound, or Adopt failed (StorageLost). The storage is in doubt.
	StorageLost
	// Frozen: the process was stopped for more than FreezeBound past a tick (freeze.go), or a
	// trigger found the clock showing such a gap. The storage is in doubt, and the fence does not
	// flush (plan 4b D6). It takes precedence over every other kind.
	Frozen
)

func (k Kind) String() string {
	switch k {
	case RelayLost:
		return "relay lost"
	case StorageLost:
		return "storage lost"
	case Frozen:
		return "frozen"
	}
	return fmt.Sprintf("Kind(%d)", int(k))
}

// Trigger is what the fence is told: the kind, the trigger's own words, and the boottime it fired
// at, the mark a running fence reads FrozenSince with.
type Trigger struct {
	Kind   Kind
	Detail string
	At     time.Duration
}

func (t Trigger) String() string { return t.Kind.String() + ": " + t.Detail }

// logf writes the guard's log lines. A variable, so a test can read them.
var logf = log.Printf

// Guard watches the relay and the shared root and calls fence, at most once, when either is
// lost. Its methods are safe for concurrent use.
type Guard struct {
	cfg   Config
	fence func(Trigger)
	// fired is won by the first trigger, which runs fence. Not a sync.Once: Once holds its lock
	// across fence, and the fence ends in exit, so every later trigger (an exec settling after
	// the loss, say) would block until exit instead of returning to clean up.
	fired atomic.Bool

	// lost latches: once storage was lost, or the process was frozen, it stays lost for the life
	// of the process, so an exec that finished after the loss is not reported done (vmpool's
	// StorageHealthy).
	lost atomic.Bool

	fz freezeState // the freeze watch's (freeze.go)
	// ticked, nil outside tests, is called once each tick has been handled (its fence included).
	ticked func()
	// beforeFrozenFence, nil outside tests, runs after a tick found a freeze and moved last on,
	// before its fenceOnce: where another trigger can win the fence.
	beforeFrozenFence func()

	mu       sync.Mutex
	attached bool   // Attached was called since start
	relay    Timer  // the pending relay-loss timer, nil when none
	gen      uint64 // bumped by each Attached, so a timer it stopped does nothing if it fires
}

// New returns a Guard that calls fence on the first loss.
func New(cfg Config, fence func(Trigger)) *Guard {
	if cfg.SelfFenceAfter <= 0 {
		cfg.SelfFenceAfter = DefaultSelfFenceAfter
	}
	if cfg.ProbeEvery <= 0 {
		cfg.ProbeEvery = DefaultProbeEvery
	}
	if cfg.AfterFunc == nil {
		cfg.AfterFunc = func(d time.Duration, f func()) Timer { return time.AfterFunc(d, f) }
	}
	if cfg.Probe == nil {
		cfg.Probe = writeProbe
	}
	if cfg.Boottime == nil {
		cfg.Boottime = platformBoottime
	}
	return &Guard{cfg: cfg, fence: fence, fz: freezeState{frozen: make(chan struct{})}}
}

// Attached records a welcome with epoch_checked: the relay is back, so a pending relay-loss
// timer is stopped.
func (g *Guard) Attached() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.attached = true
	g.gen++
	if g.relay != nil {
		g.relay.Stop()
		g.relay = nil
	}
}

// Detached records that a relay stream ended. It arms the relay-loss timer, unless the worker
// never attached (a worker that has served nothing has nothing to fence) or one is pending
// already (the relay has been gone since that one was armed; re-arming would push the fence
// out).
func (g *Guard) Detached() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.attached || g.relay != nil {
		return
	}
	gen := g.gen
	g.relay = g.cfg.AfterFunc(g.cfg.SelfFenceAfter, func() { g.relayExpired(gen) })
}

// relayExpired fences unless an Attached since the timer was armed stopped it: a Stop can lose
// the race with the expiry, and the callback then still runs.
func (g *Guard) relayExpired(gen uint64) {
	g.mu.Lock()
	if gen != g.gen || g.relay == nil {
		g.mu.Unlock()
		return
	}
	g.relay = nil
	g.mu.Unlock()
	g.fenceOnce(Trigger{Kind: RelayLost, Detail: relayLostReason(g.cfg.SelfFenceAfter)})
}

func relayLostReason(d time.Duration) string { return fmt.Sprintf("relay lost for %v", d) }

// StorageLost latches Healthy false and fences now.
func (g *Guard) StorageLost(reason string) {
	g.lost.Store(true)
	g.fenceOnce(Trigger{Kind: StorageLost, Detail: reason})
}

// Healthy reports false once storage was lost or the process was frozen; nothing makes it true
// again. It reads the clock against the freeze watch's last tick as well, so an fsync that
// returns at a thaw, before the watch's next tick, is not reported done: a gap found here latches
// the loss, and the watch's tick, which sees the same gap, fences.
func (g *Guard) Healthy() bool {
	if g.lost.Load() {
		return false
	}
	g.fz.mu.Lock()
	_, gap := g.pendingGap(g.cfg.Boottime())
	g.fz.mu.Unlock()
	return !gap && !g.lost.Load()
}

// Fired reports whether a trigger has won the fence: true from the moment fenceOnce claims it, before
// the fence callback runs, so a shutdown that reads it either sees the fence or ran before it began
// (microvm-worker's awaitFence).
func (g *Guard) Fired() bool { return g.fired.Load() }

// fenceOnce runs the fence for the first trigger. That trigger first reads the clock against the
// freeze watch's last tick (precedence, plan 4b D4): at a thaw an overdue timer (T_self, an
// fsync's bound) can fire before the watch's next tick, and a gap makes the fence a frozen one,
// which does not flush.
func (g *Guard) fenceOnce(tr Trigger) {
	if !g.fired.CompareAndSwap(false, true) {
		return
	}
	g.fz.mu.Lock()
	now := g.cfg.Boottime()
	gap, found := g.pendingGap(now)
	if !found && g.fz.found {
		// Found before, by a tick that has moved last on but not yet reached this fence (it lost the
		// race to this trigger), or by a Healthy read: the freeze still decides the fence.
		gap, found = g.fz.gap, true
	}
	g.fz.mu.Unlock()
	if found && tr.Kind != Frozen {
		tr = Trigger{Kind: Frozen, Detail: frozenDetail(gap) + "; found when " + tr.String() + " fired"}
	}
	tr.At = now
	g.fence(tr)
}
