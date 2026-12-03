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

// watchedInt64 is an atomic int64 whose Add calls stateChanged. It has only Load and Add,
// so no change a test waits on can bypass the call.
type watchedInt64 struct{ v atomic.Int64 }

func (w *watchedInt64) Load() int64 { return w.v.Load() }

func (w *watchedInt64) Add(d int64) int64 {
	n := w.v.Add(d)
	notifyChanged()
	return n
}

// watchedUint64 is watchedInt64 for a uint64.
type watchedUint64 struct{ v atomic.Uint64 }

func (w *watchedUint64) Load() uint64 { return w.v.Load() }

func (w *watchedUint64) Add(d uint64) uint64 {
	n := w.v.Add(d)
	notifyChanged()
	return n
}
