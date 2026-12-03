// Package testwait bounds a test's waits that only a defect leaves blocked, so the test
// reports that defect rather than the test binary's timeout panic. Only tests import it.
package testwait

import (
	"context"
	"time"
)

// T is the part of a *testing.T these use.
type T interface {
	Deadline() (time.Time, bool)
	Cleanup(func())
}

// margin is how long before the test binary's -timeout BeforeTimeout fires: ten seconds, or a
// tenth of what remains when that is less, so a short -timeout does not fire it at once.
func margin(remaining time.Duration) time.Duration { return min(10*time.Second, remaining/10) }

// BeforeTimeout is closed shortly before the test binary's -timeout, and never without one.
func BeforeTimeout(t T) <-chan struct{} {
	c := make(chan struct{})
	if d, ok := t.Deadline(); ok {
		left := time.Until(d)                                        // timing: how long the test binary has left, not an elapsed-time assert
		tm := time.AfterFunc(left-margin(left), func() { close(c) }) // timing: a failing run's report, just inside the package timeout
		t.Cleanup(func() { tm.Stop() })
	}
	return c
}

// Context ends when BeforeTimeout closes: a Run that only a defect leaves running is aborted
// by it.
func Context(t T) context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c := BeforeTimeout(t)
	go func() {
		select {
		case <-c:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx
}
