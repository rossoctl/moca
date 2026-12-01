package vmpool

import "sync"

// stateChanged, when set, is called after each notifyMutex Unlock. Tests set it to wake a
// wait on the state the lock guards; it is nil in production.
var stateChanged func()

// notifyMutex is a sync.Mutex whose Unlock calls stateChanged. unlockQuiet releases it
// without the call; the reads a test's wait condition makes (Stats, snapshot) use it, so
// that check does not wake its own wait.
type notifyMutex struct{ sync.Mutex }

func (m *notifyMutex) Unlock() {
	m.Mutex.Unlock()
	notifyChanged()
}

func notifyChanged() {
	if stateChanged != nil {
		stateChanged()
	}
}

func (m *notifyMutex) unlockQuiet() { m.Mutex.Unlock() }
