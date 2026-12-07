package testwait

import (
	"fmt"
	"runtime"
	"sync"
	"time"
)

// F is the part of a *testing.T the waits that fail a test use.
type F interface {
	T
	Helper()
	Fatalf(format string, args ...any)
}

// Recv receives from c, or fails naming what did not happen just before the test binary's
// timeout.
func Recv[V any](t F, c <-chan V, what string) V {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-BeforeTimeout(t):
		t.Fatalf("timed out waiting for %s", what)
		var zero V
		return zero
	}
}

// PollFor rechecks cond until it holds, and reports false if it still does not just before the
// test binary's timeout. It is for a change with no event to wait on (an OS change, a goroutine
// parking or exiting): it yields between the first checks, then paces them, since a check can
// cost a request or a stack scan.
func PollFor(t T, cond func() bool) bool {
	giveUp := BeforeTimeout(t)
	for i := 0; !cond(); i++ {
		select {
		case <-giveUp:
			return false
		default:
		}
		if i < 100 {
			runtime.Gosched() // timing: no event to wait on; yields first
		} else {
			time.Sleep(time.Millisecond) // timing: then paces the checks
		}
	}
	return true
}

// PollUntil is PollFor failing the test: naming what did not happen, with what last
// describes, if given, as last seen.
func PollUntil(t F, what string, cond func() bool, last ...func() string) {
	t.Helper()
	if PollFor(t, cond) {
		return
	}
	if len(last) > 0 {
		t.Fatalf("%s did not happen; last seen: %s", what, last[0]())
	}
	t.Fatalf("%s did not happen", what)
}

// maxWakes bounds WaitFor's wake-ups. A condition that itself notifies a change wakes its own
// wait, which then spins through this many checks before it fails.
const maxWakes = 1 << 20

// Changes wakes a wait when the state it reads changes: a package's change hook calls Notify,
// and WaitFor rechecks its condition after each. The zero value is ready to use.
type Changes struct {
	mu sync.Mutex
	ch chan struct{}
}

// Notify wakes every wait that took the change channel before now.
func (c *Changes) Notify() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ch != nil {
		close(c.ch)
	}
	c.ch = make(chan struct{})
}

// Next is closed by the next Notify.
func (c *Changes) Next() <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ch == nil {
		c.ch = make(chan struct{})
	}
	return c.ch
}

// WaitFor blocks until cond holds, rechecking it after each Notify. It takes the change channel
// before each check, so a change between the check and the wait still wakes it. cond must not
// notify a change itself. It fails naming what just before the test binary's timeout, with what
// last describes, if given, as last seen.
func (c *Changes) WaitFor(t F, what string, cond func() bool, last ...func() string) {
	t.Helper()
	seen := func() string {
		if len(last) == 0 {
			return ""
		}
		return "; last seen: " + last[0]()
	}
	giveUp := BeforeTimeout(t)
	for range maxWakes {
		changed := c.Next()
		if cond() {
			return
		}
		select {
		case <-changed:
		case <-giveUp:
			t.Fatalf("timed out waiting for %s%s", what, seen())
			return
		}
	}
	t.Fatalf("%s: woken %s times without holding; does the condition itself notify a change?%s", what, fmt.Sprint(maxWakes), seen())
}
