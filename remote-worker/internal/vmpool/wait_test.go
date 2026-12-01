package vmpool

import (
	"fmt"
	"reflect"
	"runtime"
	"sync"
	"testing"
	"time"
)

// changeCh is closed and replaced on every notifyMutex Unlock, so a wait that took it
// before checking its condition wakes on any change after that check.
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

// maxWakes bounds a wait's wake-ups. A condition that releases a notifyMutex with Unlock
// rather than unlockQuiet wakes its own wait, which then spins through this many checks.
const maxWakes = 1 << 20

// waitFor blocks until cond holds, rechecking it after each change to a notifyMutex-guarded
// state. cond must read that state through unlockQuiet. what names the condition in the
// failure.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for range maxWakes {
		changed := nextChange()
		if cond() {
			return
		}
		<-changed
	}
	t.Fatalf("%s: woken %d times without holding; does the condition release a notifyMutex with Unlock?", what, maxWakes)
}

// waitForValue blocks until get returns want, as waitFor does.
func waitForValue[T comparable](t *testing.T, what string, get func() T, want T) {
	t.Helper()
	var got T
	for range maxWakes {
		changed := nextChange()
		if got = get(); got == want {
			return
		}
		<-changed
	}
	t.Fatalf("%s: woken %d times without reaching %v (last saw %v)", what, maxWakes, want, got)
}

// beforeTimeout is closed shortly before the test binary's -timeout, and never without one. A
// wait that only a defect leaves blocked, with no event for that defect, selects on it to
// report the defect rather than the timeout's panic.
func beforeTimeout(t *testing.T) <-chan struct{} {
	c := make(chan struct{})
	if d, ok := t.Deadline(); ok {
		tm := time.AfterFunc(time.Until(d)-10*time.Second, func() { close(c) }) // timing: a failing run's report, just inside the package timeout
		t.Cleanup(func() { tm.Stop() })
	}
	return c
}

// waitParked blocks until at least want goroutines are parked in fn (parkedIn), as
// waitGoroutines does.
func waitParked(t *testing.T, fn string, want int, past ...any) {
	t.Helper()
	waitGoroutines(t, "parked in "+fn, func() int { return parkedIn(fn) }, want, past...)
}

// waitGoroutines blocks until count, a count of goroutines blocked at some point, reaches
// want: a baseline taken before the goroutine started, plus it. A goroutine blocking changes
// no pool state, so this yields and rechecks. past are the channels the goroutine sends on,
// or closes, once it has gone past the point it should block at; one becoming ready fails
// the wait rather than leaving it spinning.
func waitGoroutines(t *testing.T, what string, count func() int, want int, past ...any) {
	t.Helper()
	cases := make([]reflect.SelectCase, 0, len(past)+1)
	for _, ch := range past {
		cases = append(cases, reflect.SelectCase{Dir: reflect.SelectRecv, Chan: reflect.ValueOf(ch)})
	}
	cases = append(cases, reflect.SelectCase{Dir: reflect.SelectDefault})
	for count() < want {
		if i, v, ok := reflect.Select(cases); i < len(past) {
			got := "closed"
			if ok {
				got = fmt.Sprintf("%+v", v.Interface())
			}
			t.Fatalf("%s: channel %d became ready (%s) before %d goroutines blocked", what, i, got, want)
		}
		runtime.Gosched() // timing: blocking has no event to wait on; yields, with no duration
	}
}
