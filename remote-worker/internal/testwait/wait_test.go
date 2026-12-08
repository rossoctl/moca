package testwait

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeT is a test whose Fatalf records the failure and ends the calling goroutine, as
// testing.T's does, and whose deadline is already past, so BeforeTimeout closes at once.
type fakeT struct {
	mu       sync.Mutex
	failed   string
	cleanups []func()
}

func (*fakeT) Deadline() (time.Time, bool) { return time.Now(), true }
func (f *fakeT) Cleanup(fn func())         { f.mu.Lock(); f.cleanups = append(f.cleanups, fn); f.mu.Unlock() }
func (*fakeT) Helper()                     {}
func (f *fakeT) Fatalf(format string, args ...any) {
	f.mu.Lock()
	f.failed = fmt.Sprintf(format, args...)
	f.mu.Unlock()
	panic(fatal{})
}

type fatal struct{}

// run calls body with a fakeT whose wait has nowhere to go, and answers what it failed with.
func run(body func(*fakeT)) string {
	f := &fakeT{}
	func() {
		defer func() {
			if r := recover(); r != nil {
				if _, ok := r.(fatal); !ok {
					panic(r)
				}
			}
		}()
		body(f)
	}()
	for _, c := range f.cleanups {
		c()
	}
	return f.failed
}

func TestRecvReturnsAValueOrNamesWhatNeverCame(t *testing.T) {
	c := make(chan int, 1)
	c <- 7
	if got := Recv(t, c, "seven"); got != 7 {
		t.Fatalf("Recv = %d, want 7", got)
	}
	if msg := run(func(f *fakeT) { Recv(f, make(chan int), "the answer") }); msg != "timed out waiting for the answer" {
		t.Fatalf("Recv on a silent channel failed with %q", msg)
	}
}

func TestPollUntilWaitsForAConditionAndReportsWhatItLastSaw(t *testing.T) {
	n := 0
	PollUntil(t, "three checks", func() bool { n++; return n >= 3 })
	if n != 3 {
		t.Fatalf("cond checked %d times, want 3", n)
	}
	msg := run(func(f *fakeT) {
		PollUntil(f, "the file", func() bool { return false }, func() string { return "nothing yet" })
	})
	if msg != "the file did not happen; last seen: nothing yet" {
		t.Fatalf("PollUntil failed with %q", msg)
	}
	if msg := run(func(f *fakeT) { PollUntil(f, "the file", func() bool { return false }) }); msg != "the file did not happen" {
		t.Fatalf("PollUntil without a describer failed with %q", msg)
	}
}

// A long poll paces itself after its first checks rather than spinning a core.
func TestPollForPacesALongWait(t *testing.T) {
	checks := 0
	start := time.Now()
	PollFor(t, func() bool { checks++; return checks > 110 })
	// timing: 10 paced checks take at least 10 ms; an unpaced loop takes microseconds
	if d := time.Since(start); d < 10*time.Millisecond {
		t.Fatalf("111 checks took %v: the checks past the 100th are not paced", d)
	}
}

func TestChangesWakesAWaitOnEachNotify(t *testing.T) {
	var c Changes
	var mu sync.Mutex
	v := 0
	go func() {
		for range 3 {
			mu.Lock()
			v++
			mu.Unlock()
			c.Notify()
		}
	}()
	c.WaitFor(t, "v to reach 3", func() bool { mu.Lock(); defer mu.Unlock(); return v == 3 })
	if msg := run(func(f *fakeT) { new(Changes).WaitFor(f, "a change", func() bool { return false }) }); msg != "timed out waiting for a change" {
		t.Fatalf("WaitFor with no change failed with %q", msg)
	}
	msg := run(func(f *fakeT) {
		new(Changes).WaitFor(f, "v", func() bool { return false }, func() string { return "2" })
	})
	if msg != "timed out waiting for v; last seen: 2" {
		t.Fatalf("WaitFor with a describer failed with %q", msg)
	}
}

// A condition that notifies a change itself wakes its own wait for ever: the wait gives up
// after maxWakes and says why rather than spinning.
func TestChangesWaitForStopsAConditionThatWakesItself(t *testing.T) {
	var c Changes
	msg := run(func(f *fakeT) {
		// No deadline, so only the wake guard can end it.
		c.WaitFor(farT{f}, "a self-waking check", func() bool { c.Notify(); return false })
	})
	if !strings.Contains(msg, "does the condition itself notify a change?") {
		t.Fatalf("WaitFor on a self-waking condition failed with %q", msg)
	}
}

// farT is f with no deadline, so BeforeTimeout never closes.
type farT struct{ *fakeT }

func (farT) Deadline() (time.Time, bool) { return time.Time{}, false }

// Two cases, so it parks in a select. parkedOnRecv's one-case select compiles to a plain receive.
func parkedOnRecv(ready chan<- struct{}, block <-chan struct{}) {
	close(ready)
	select {
	case <-block:
	}
}

func parkedHere(ready chan<- struct{}, block <-chan struct{}) {
	never := make(chan struct{})
	close(ready)
	select {
	case <-block:
	case <-never:
	}
}

func TestParkedInCountsAGoroutineParkedInThatFunction(t *testing.T) {
	before := ParkedIn("parkedHere")
	ready, block := make(chan struct{}), make(chan struct{})
	go parkedHere(ready, block)
	<-ready
	PollUntil(t, "one goroutine parked in parkedHere", func() bool { return ParkedIn("parkedHere") == before+1 })
	if n := GoroutinesIn("parkedHere"); n != before+1 {
		t.Fatalf("GoroutinesIn = %d, want %d", n, before+1)
	}
	if n := ParkedIn("parkedElsewhere"); n != 0 {
		t.Fatalf("ParkedIn of another function = %d, want 0", n)
	}
	close(block)
	PollUntil(t, "parkedHere to return", func() bool { return GoroutinesIn("parkedHere") == before })
}

func TestParkedInCountsAGoroutineParkedOnAChannelReceive(t *testing.T) {
	before := ParkedIn("parkedOnRecv")
	ready, block := make(chan struct{}), make(chan struct{})
	go parkedOnRecv(ready, block)
	<-ready
	PollUntil(t, "one goroutine parked in parkedOnRecv", func() bool { return ParkedIn("parkedOnRecv") == before+1 })
	close(block)
	PollUntil(t, "parkedOnRecv to return", func() bool { return GoroutinesIn("parkedOnRecv") == before })
}

func waitsHere(wg *sync.WaitGroup) { wg.Wait() }
func locksHere(mu *sync.Mutex)     { mu.Lock(); mu.Unlock() }

func TestWaitingInAndLockingInCountWhatTheyName(t *testing.T) {
	var wg sync.WaitGroup
	wg.Add(1)
	go waitsHere(&wg)
	PollUntil(t, "a goroutine in WaitGroup.Wait from waitsHere", func() bool { return WaitingIn("waitsHere") == 1 })
	var mu sync.Mutex
	mu.Lock()
	go locksHere(&mu)
	PollUntil(t, "a goroutine waiting for the lock in locksHere", func() bool { return LockingIn("locksHere") == 1 })
	if BlockedIn("locksHere") != 1 || BlockedIn("waitsHere") != 1 {
		t.Fatalf("BlockedIn = %d, %d, want 1, 1", BlockedIn("locksHere"), BlockedIn("waitsHere"))
	}
	mu.Unlock()
	wg.Done()
	PollUntil(t, "both to return", func() bool { return GoroutinesIn("locksHere")+GoroutinesIn("waitsHere") == 0 })
}

func TestGoroutinesReadsOnlyTheStacksWritten(t *testing.T) {
	if n := Goroutines(func(header, frames string) bool { return strings.ContainsRune(header+frames, 0) }); n != 0 {
		t.Fatalf("%d goroutines' stacks hold the buffer's unwritten bytes", n)
	}
}
