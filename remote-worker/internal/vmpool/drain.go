package vmpool

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"
)

// DrainUndoAfter: a drain with no stop after it ends by itself (template auto-install spec
// §13), so a host agent that asked and then died leaves a worker that serves again.
const DrainUndoAfter = 30 * time.Second

// DrainAnswer is DrainIfIdle's answer. No JSON tags: the wire shape is cmd/microvm-worker's
// control socket's, as diagStats is for Stats.
//
// InFlight is Σ rp.inFlight + Σ rp.pinned: Execs running per Exec, plus every holder of a run
// pin. Most pins are lease-path Execs (routeExec), but not all: the lease sweep and a reclaim
// pin a run until the VM they ended is destroyed, and a lease-control wait (EndLease, SetMode's
// downgrade, waitLeaseGate) pins it while it waits for the gate. So InFlight can read 1 with no
// client Exec running and no lease VM. That is conservative by design: the drain refuses, and
// the host agent asks again later, rather than stopping a worker mid-teardown.
type DrainAnswer struct {
	Drained  bool
	InFlight int // Σ rp.inFlight + Σ rp.pinned (see above: a pin is not always a client Exec)
	LeaseVMs int // runs with rp.lease != nil
}

const drainingDetail = "this worker is stopping; retry"

// drainingRefusal is the counted refusal of an Exec that arrived while draining.
func (p *pool) drainingRefusal() error {
	return p.countRefusal(refusal(RefuseDraining, drainingDetail))
}

// DrainIfIdle implements Pool. The counts and the mark are one critical section under mu, the
// lock every Exec admission takes, so no Exec is admitted between the check and the mark. A
// cold acquire still restoring is in neither count: acquire refuses it at its hand-off. A
// repeat while draining is idle by construction (nothing new is admitted) and re-arms the
// timer (spec §7.3).
func (p *pool) DrainIfIdle() DrainAnswer {
	p.mu.Lock()
	defer p.mu.Unlock()
	var a DrainAnswer
	for _, rp := range p.runs {
		a.InFlight += rp.inFlight + rp.pinned
		if rp.lease != nil {
			a.LeaseVMs++
		}
	}
	if a.InFlight > 0 || a.LeaseVMs > 0 {
		return a
	}
	if p.closed || p.maint != nil {
		// Nothing to admit after Close anyway, and a maintenance drain refuses until its stop
		// (or its undo): no timer to arm.
		return DrainAnswer{Drained: true}
	}
	p.draining = true
	if p.drainTimer != nil {
		p.drainTimer.Stop()
	}
	p.drainSeq++
	seq := p.drainSeq
	p.drainTimer = p.clk.AfterFunc(DrainUndoAfter, func() { p.undoDrain(seq) })
	log.Printf("vmpool: draining: refusing new Execs (drain-if-idle)")
	return DrainAnswer{Drained: true}
}

// undoDrain clears the drain armed as seq, unless a later drain has re-armed it.
func (p *pool) undoDrain(seq uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.draining || seq != p.drainSeq {
		return // re-armed
	}
	if m := p.maint; m != nil {
		// The maintenance drain holds the mark, with no undo timer; but an undo of that drain
		// finds this mark already expired, and does not restore it.
		m.idleMarkExpired = true
		return
	}
	p.draining = false
	p.drainTimer = nil
	log.Printf("vmpool: drain undone: no stop followed within 30s")
}

// destroyUncharged destroys a VM that holds no charge and no inFlight count: a cold acquire's
// VM refused at its hand-off. pool.destroy would decrement another Exec's inFlight.
func (p *pool) destroyUncharged(key string, vm VM) {
	if err := vm.Destroy(); err != nil {
		p.counters.destroyFailed()
		log.Printf("vmpool: destroy VM for %q: %v", key, err)
	}
}

// The maintenance drain (host failover §6.5, plan 4c D4): the host agent's word, over the
// worker's control socket, that this worker's builds are moving to another host. Unlike
// DrainIfIdle it waits for the work in flight, within a grace, cuts what is still running at
// it, and ends every lease itself, host_drained, so the client's notice can say every file is
// kept. The pool's part ends there; the worker's control route then kills, closes the pool and
// syncs the shared root (cmd/microvm-worker), and only then answers drained.

// DrainState is a maintenance drain's state: draining until the pool's part is done, then
// drained.
type DrainState string

const (
	DrainStateDraining DrainState = "draining"
	DrainStateDrained  DrainState = "drained"
)

// DrainStatus is Drain's answer. InFlight and LeaseVMs are DrainAnswer's counts, read now. The
// last three are final once State is drained: the leases the drain ended host_drained, those it
// left open (a guest sync or a host fsync that did not return cleanly within its bound, so the
// next worker ends them host_moved or worker_restart, whose notices promise only the last end),
// and the Execs running at the grace, every one of which fails.
type DrainStatus struct {
	State                                 DrainState
	Since                                 time.Time
	InFlight, LeaseVMs                    int
	LeasesEnded, LeasesLeftOpen, ExecsCut int
}

// ErrDrainCut is the failure of a per-Exec Exec still running at a maintenance drain's grace. It
// is not a refusal: the command may have run, so it must not be retried as one that never
// started.
var ErrDrainCut = errors.New("vmpool: exec cut: the worker's host is being drained for maintenance and the drain's grace passed")

// maintDrain is a maintenance drain's state, all guarded by pool.mu.
type maintDrain struct {
	since time.Time
	grace Timer
	// closing is set once the lease ends begin, at the first of nothing in flight and the grace;
	// from then on UndoDrain refuses. cut is set if that was the grace with work still in flight:
	// a per-Exec Exec still counted then fails at its destroy (ErrDrainCut).
	closing, cut bool
	// idleMark is a drain-if-idle mark set when the drain began, which UndoDrain restores unless
	// its own undo timer fired meanwhile (idleMarkExpired, undoDrain).
	idleMark, idleMarkExpired bool
	start                     chan struct{} // closed with closing
	quit                      chan struct{} // closed by UndoDrain or Close
	done                      bool
	// pending counts the host_drained victims whose syncs have not settled (drainEndVictim).
	pending                   sync.WaitGroup
	ended, leftOpen, execsCut int
}

// Drain implements Pool: it starts the maintenance drain, or reports the one under way (a
// repeat never restarts the grace, whatever grace it names).
func (p *pool) Drain(grace time.Duration) DrainStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.maint != nil {
		return p.drainStatusLocked()
	}
	if p.closed {
		return DrainStatus{State: DrainStateDrained, Since: p.clk.Now()}
	}
	m := &maintDrain{since: p.clk.Now(), start: make(chan struct{}), quit: make(chan struct{}), idleMark: p.draining}
	p.maint = m
	// No undo timer: a drain-if-idle undo armed earlier finds p.maint set and does nothing.
	p.draining = true
	m.grace = p.clk.AfterFunc(grace, func() { p.drainGraceOver(m) })
	log.Printf("vmpool: maintenance drain: refusing new Execs; grace %v", grace)
	p.drainCheckLocked()
	go p.runDrain(m)
	return p.drainStatusLocked()
}

// UndoDrain implements Pool: it ends a maintenance drain whose lease ends have not begun, and
// reports whether the pool now serves. A drain-if-idle mark is not its to clear: one set before
// the drain and not yet expired is restored, with its own undo timer, and then UndoDrain answers
// false, as it does with no maintenance drain while such a mark refuses.
func (p *pool) UndoDrain() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := p.maint
	if m == nil {
		return !p.closed && !p.draining
	}
	if m.closing {
		return false
	}
	m.grace.Stop()
	close(m.quit)
	p.maint = nil
	p.draining = m.idleMark && !m.idleMarkExpired
	if p.draining {
		log.Printf("vmpool: maintenance drain undone; the drain-if-idle mark set before it still refuses")
		return false
	}
	log.Printf("vmpool: maintenance drain undone: serving again")
	return true
}

// drainStatusLocked is the drain's status. Caller holds p.mu, with p.maint set.
func (p *pool) drainStatusLocked() DrainStatus {
	m := p.maint
	st := DrainStatus{State: DrainStateDraining, Since: m.since,
		LeasesEnded: m.ended, LeasesLeftOpen: m.leftOpen, ExecsCut: m.execsCut}
	if m.done {
		st.State = DrainStateDrained
	}
	for _, rp := range p.runs {
		st.InFlight += rp.inFlight + rp.pinned
		if rp.lease != nil {
			st.LeaseVMs++
		}
	}
	return st
}

// drainCheckLocked begins the lease ends once nothing is in flight. It is called wherever a
// count falls (destroy, unpin) and at the drain's start. Caller holds p.mu.
func (p *pool) drainCheckLocked() {
	m := p.maint
	if m == nil || m.closing {
		return
	}
	for _, rp := range p.runs {
		if rp.inFlight+rp.pinned > 0 {
			return
		}
	}
	m.closing = true
	m.grace.Stop()
	close(m.start)
}

// drainGraceOver is the grace's end: with work still in flight it cuts it, in one critical
// section with the count, so an Exec is either counted cut and fails, or finished before it.
// Every lease gets the cut, so a lease Exec waiting at its gate fails without running; a running
// one is cancelled and counted. A per-Exec Exec still counted fails at its destroy (m.cut); its
// VM is killed by the worker's close step.
func (p *pool) drainGraceOver(m *maintDrain) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.maint != m || m.closing {
		return
	}
	m.closing, m.cut = true, true
	for _, rp := range p.runs {
		m.execsCut += rp.inFlight
		l := rp.lease
		if l == nil || l.cut != "" {
			continue
		}
		l.cut = LeaseEndHostDrained
		if l.running {
			m.execsCut++
			l.cancel() // a context cancel: it runs no caller code under p.mu
		}
	}
	log.Printf("vmpool: maintenance drain: grace over; cut %d Exec(s) still running", m.execsCut)
	close(m.start)
}

// runDrain is the drain's lease ends, once nothing is in flight or the grace is over: each lease
// is ended host_drained under its gate, or by the cut Exec's own unwind. It ends when every end
// has settled (drainEndVictim).
func (p *pool) runDrain(m *maintDrain) {
	select {
	case <-m.start:
	case <-m.quit:
		return
	}
	type held struct {
		rp *runPool
		l  *vmLease
	}
	var leases []held
	p.mu.Lock()
	if p.maint != m || p.closed {
		p.mu.Unlock()
		return
	}
	for _, rp := range p.runs {
		if rp.lease != nil {
			rp.pinned++ // keeps the entry whose gate this waits on
			leases = append(leases, held{rp, rp.lease})
		}
	}
	p.mu.Unlock()
	var wg sync.WaitGroup
	for _, h := range leases {
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer p.unpin(h.rp)
			p.drainLease(h.rp, h.l)
		}()
	}
	wg.Wait()
	// pending covers the ends a cut Exec's unwind is still syncing: drainLease returned at l.gone,
	// which detachLeaseLocked closes in the same p.mu section as endLeaseLocked's pending.Add, and
	// the deferred unpin takes p.mu again before wg.Done. So every Add happens before this Wait:
	// keep both (the Add under p.mu with the detach, the unpin before Done) if this changes.
	m.pending.Wait()
	p.mu.Lock()
	m.done = true
	log.Printf("vmpool: maintenance drain: done; %d lease(s) ended host_drained, %d left open, %d Exec(s) cut",
		m.ended, m.leftOpen, m.execsCut)
	p.mu.Unlock()
}

// drainLease ends l, rp's lease when the lease ends began, host_drained under rp's gate, unless
// it is gone first: ended by its cut Exec's unwind (host_drained too), the sweep, or Close.
func (p *pool) drainLease(rp *runPool, l *vmLease) {
	select {
	case rp.execGate <- struct{}{}:
	case <-l.gone:
		return
	}
	p.mu.Lock()
	var v *leaseVictim
	if rp.lease == l {
		v = p.endOrDetachLocked(rp, LeaseEndHostDrained)
	}
	p.mu.Unlock()
	if v == nil {
		<-rp.execGate
		return
	}
	p.destroyLeaseVictims([]*leaseVictim{v})
}

// drainEndVictim is destroyLeaseVictim for a host_drained end (endLeaseLocked left it
// unrecorded): the guest's sync, the destroy, the host's fsync of the workspace, each sync
// bounded by LeaseCloseSyncTimeout, and only when both syncs returned cleanly is the end written,
// {Pending: end host_drained, Open: nil}. Otherwise the state file keeps the open lease, and the
// next worker ends it host_moved (another host) or worker_restart: a notice that promises only
// the last end. A failed fsync is also storage lost (settleSync), which fences a shared worker.
func (p *pool) drainEndVictim(v *leaseVictim) error {
	m := v.drain
	defer m.pending.Done()
	synced := p.syncLeaseVictimWithin(v, LeaseCloseSyncTimeout)
	err := p.tearDownLeaseVM(v.key, v.vm)
	ctx, cancel := context.WithCancelCause(p.syncCtx)
	tm := p.clk.AfterFunc(LeaseCloseSyncTimeout, func() { cancel(context.DeadlineExceeded) })
	ferr := p.syncWorkspaceUntil(ctx, v.key)
	tm.Stop()
	cancel(nil)

	p.mu.Lock()
	defer p.mu.Unlock()
	ended := false
	if synced && ferr == nil {
		rp := p.runs[v.key] // pinned by whoever ended it until this returns
		tracked := v.drainLease.tracked
		if s := p.leaseStateLocked(rp); s.Open != nil && s.Open.VMID == vmID(v.vm) {
			tracked = s.Open.Tracked // refreshed by the sync's answer (refreshEndedTracked)
		}
		_, ended = p.recordLeaseEndLocked(rp, v.drainLease, LeaseEndHostDrained, v.sessions, tracked)
	}
	if ended {
		m.ended++
	} else {
		m.leftOpen++
		log.Printf("vmpool: maintenance drain: lease for %q left open (guest sync ok=%t, fsync: %v): the next worker ends it",
			v.key, synced, ferr)
	}
	return err
}
