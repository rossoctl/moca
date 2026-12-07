package session

import (
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// changes is the broadcast a test's wait blocks on: woken on every stateChanged call and every
// Changed a test's fake makes, so a wait that took its channel before checking its condition
// wakes on any change after that check.
var changes testwait.Changes

func init() { stateChanged = changes.Notify }

// Changed wakes every wait on the state that changed. A fake calls it after each write.
func Changed() { changes.Notify() }

// WaitFor blocks until cond holds, rechecking it after each change (testwait.Changes.WaitFor).
func WaitFor(t testwait.F, what string, cond func() bool) {
	t.Helper()
	changes.WaitFor(t, what, cond)
}

// SlotsHeld reports the exec slots s's connections hold: a slot is freed once its terminal
// frame is queued, after the cache has it, so at zero a redelivery reaches the cache rather
// than the slot.
func SlotsHeld(s *Session) int64 { return s.slotsHeld.Load() }

// InFlight reports s's admitted Execs whose runOne has not returned: at zero every terminal
// frame has been queued, if not yet sent.
func InFlight(s *Session) int64 { return s.inflight.Load() }

// SetNow gives s its own clock, before Serve: what WedgeAfter is measured against.
func SetNow(s *Session, now func() time.Time) { s.now = now }

// LeaseCallsInFlight reports how many mutating LeaseControl calls hold a leaseControlCap
// slot, and LeaseStatusCallsInFlight how many status calls hold a leaseStatusCap one. A slot
// is freed only after its call's reply was queued or dropped, so both at zero proves every
// lease goroutine has finished: the synchronisation point the lease tests wait on instead of
// sleeping.
func LeaseCallsInFlight(s *Session) int { return len(s.leaseSlots) }

func LeaseStatusCallsInFlight(s *Session) int { return len(s.leaseStatusSlots) }

// ErrLeaseNotQueued is frameSink.Lease's answer once the connection has ended.
var ErrLeaseNotQueued = errLeaseNotQueued
