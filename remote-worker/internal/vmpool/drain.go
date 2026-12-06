package vmpool

import (
	"log"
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
	if p.closed {
		// Nothing to admit after Close anyway; no timer to arm.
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
