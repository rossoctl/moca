package vmpool

import (
	"fmt"
	"reflect"
	"runtime"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// changes is woken on every notifyMutex Unlock, so a wait that took its channel before checking
// its condition wakes on any change after that check.
var changes testwait.Changes

func init() { stateChanged = changes.Notify }

// waitFor blocks until cond holds, rechecking it after each change to a notifyMutex-guarded
// state. cond must read that state through unlockQuiet: one that releases a notifyMutex with
// Unlock wakes its own wait, which then gives up (testwait.Changes.WaitFor's wake guard).
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	changes.WaitFor(t, what, cond)
}

// waitForValue blocks until get returns want, as waitFor does, naming what it last saw.
func waitForValue[T comparable](t *testing.T, what string, get func() T, want T) {
	t.Helper()
	var got T
	changes.WaitFor(t, fmt.Sprintf("%s to reach %v", what, want), func() bool {
		got = get()
		return got == want
	}, func() string { return fmt.Sprint(got) })
}

// waitParked blocks until at least want goroutines are parked in fn (testwait.ParkedIn), as
// waitGoroutines does.
func waitParked(t *testing.T, fn string, want int, past ...any) {
	t.Helper()
	waitGoroutines(t, "parked in "+fn, func() int { return testwait.ParkedIn(fn) }, want, past...)
}

// waitGoroutines blocks until count, a count of goroutines blocked at some point, reaches
// want: a baseline taken before the goroutine started, plus it. A goroutine blocking changes
// no pool state, so this yields and rechecks. past are the channels the goroutine sends on,
// or closes, once it has gone past the point it should block at; one becoming ready fails
// the wait rather than leaving it spinning, as does the test binary's timeout drawing near.
func waitGoroutines(t *testing.T, what string, count func() int, want int, past ...any) {
	t.Helper()
	cases := make([]reflect.SelectCase, 0, len(past)+1)
	for _, ch := range past {
		cases = append(cases, reflect.SelectCase{Dir: reflect.SelectRecv, Chan: reflect.ValueOf(ch)})
	}
	giveUp := testwait.BeforeTimeout(t)
	cases = append(cases, reflect.SelectCase{Dir: reflect.SelectDefault})
	for count() < want {
		select {
		case <-giveUp:
			t.Fatalf("%s: %d goroutines blocked, want %d", what, count(), want)
		default:
		}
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
