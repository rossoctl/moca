package egress

import (
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// changeCh is closed and replaced on every change a test can wait on (a notifyMutex Unlock,
// an event a recSink records), so a wait that took it before checking its condition wakes on
// any change after that check.
var (
	changeMu sync.Mutex
	changeCh = make(chan struct{})
)

func init() { stateChanged = broadcastChange }

func broadcastChange() {
	changeMu.Lock()
	close(changeCh)
	changeCh = make(chan struct{})
	changeMu.Unlock()
}

func nextChange() <-chan struct{} {
	changeMu.Lock()
	defer changeMu.Unlock()
	return changeCh
}

// waitFor blocks until cond holds, rechecking it after each change. cond must read
// notifyMutex-guarded state through unlockQuiet. It fails naming what just before the
// test binary's timeout.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	giveUp := testwait.BeforeTimeout(t)
	for {
		changed := nextChange()
		if cond() {
			return
		}
		select {
		case <-changed:
		case <-giveUp:
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// waitParked blocks until at least want goroutines are parked in a select or channel
// operation in fn. Parking is no event, so it rechecks after yielding.
func waitParked(t *testing.T, fn string, want int) {
	t.Helper()
	giveUp := testwait.BeforeTimeout(t)
	for parkedIn(fn) < want {
		select {
		case <-giveUp:
			t.Fatalf("%d goroutines parked in %s, want %d", parkedIn(fn), fn, want)
		default:
		}
		runtime.Gosched() // timing: parking has no event to wait on; yields, with no duration
	}
}

// waitNoneIn blocks until no goroutine has fn on its stack: what fn would still do, such as
// emit an event, is done. A goroutine's exit is no event, so it rechecks after yielding.
func waitNoneIn(t *testing.T, fn string) {
	t.Helper()
	giveUp := testwait.BeforeTimeout(t)
	for goroutinesIn(fn) > 0 {
		select {
		case <-giveUp:
			t.Fatalf("%d goroutines still in %s", goroutinesIn(fn), fn)
		default:
		}
		runtime.Gosched() // timing: a goroutine's exit has no event to wait on; yields, with no duration
	}
}

// parkedIn counts the goroutines parked in a select or channel operation in fn, fn their
// top frame.
func parkedIn(fn string) int {
	return countGoroutines(func(header, frames string) bool {
		top, _, _ := strings.Cut(frames, "\n")
		return (strings.Contains(header, "[select") || strings.Contains(header, "[chan ")) && strings.Contains(top, "."+fn+"(")
	})
}

// goroutinesIn counts the goroutines with fn anywhere on their stack.
func goroutinesIn(fn string) int {
	return countGoroutines(func(_, frames string) bool { return strings.Contains(frames, "."+fn+"(") })
}

// countGoroutines counts the goroutines whose stack header and frames match.
func countGoroutines(match func(header, frames string) bool) int {
	buf := make([]byte, 1<<20)
	for n := runtime.Stack(buf, true); n == len(buf); n = runtime.Stack(buf, true) {
		buf = make([]byte, 2*len(buf))
	}
	count := 0
	for _, g := range strings.Split(string(buf), "\n\n") {
		if header, frames, _ := strings.Cut(g, "\n"); match(header, frames) {
			count++
		}
	}
	return count
}
