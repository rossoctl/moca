package control

import (
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// changes is woken on every change a test can wait on (a notifyMutex Unlock, a fake handler's
// call, a log line), so a wait that took its channel before checking its condition wakes on any
// change after that check.
var changes testwait.Changes

func init() { stateChanged = changes.Notify }

// waitFor blocks until cond holds, rechecking it after each change. cond must read
// notifyMutex-guarded state through unlockQuiet. It fails naming what just before the
// test binary's timeout.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	changes.WaitFor(t, what, cond)
}
