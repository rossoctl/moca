package session

import "sync/atomic"

// stateChanged, when set, is called after each change to the session state a test waits
// on: the watched counters (an exec slot taken or freed among them) and a lease slot taken or
// given back. Tests set it to wake a wait on that state; it is nil in production.
var stateChanged func()

func notifyChanged() {
	if stateChanged != nil {
		stateChanged()
	}
}

// watchedInt64 is an atomic.Int64 whose Add calls stateChanged; only Add does, so a change
// a test waits on goes through it.
type watchedInt64 struct{ atomic.Int64 }

func (w *watchedInt64) Add(d int64) int64 {
	n := w.Int64.Add(d)
	notifyChanged()
	return n
}

// watchedUint64 is an atomic.Uint64 whose Add calls stateChanged; only Add does.
type watchedUint64 struct{ atomic.Uint64 }

func (w *watchedUint64) Add(d uint64) uint64 {
	n := w.Uint64.Add(d)
	notifyChanged()
	return n
}
