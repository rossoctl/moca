package testwait

import (
	"runtime"
	"strings"
)

// Goroutines counts the goroutines whose stack header (such as "goroutine 7 [select]:") and
// frames match. It reads every goroutine's stack, so it is for a wait on a state with no event
// to wait on: a goroutine parking, blocking or exiting.
func Goroutines(match func(header, frames string) bool) int {
	buf := make([]byte, 1<<20)
	n := runtime.Stack(buf, true)
	for n == len(buf) {
		buf = make([]byte, 2*len(buf))
		n = runtime.Stack(buf, true)
	}
	count := 0
	for _, g := range strings.Split(string(buf[:n]), "\n\n") {
		if header, frames, _ := strings.Cut(g, "\n"); match(header, frames) {
			count++
		}
	}
	return count
}

// onStack reports whether frames hold fn, named as a stack frame names it without its package:
// "(*pool).Exec" matches "vmpool.(*pool).Exec(...)".
func onStack(frames, fn string) bool { return strings.Contains(frames, "."+fn+"(") }

// ParkedIn counts the goroutines parked in a select or a channel send or receive in fn, fn their
// top frame.
func ParkedIn(fn string) int {
	return Goroutines(func(header, frames string) bool {
		top, _, _ := strings.Cut(frames, "\n")
		return (strings.Contains(header, "[select") || strings.Contains(header, "[chan ")) && onStack(top, fn)
	})
}

// GoroutinesIn counts the goroutines, in any state, with fn anywhere on their stack: zero once
// every call of fn has returned.
func GoroutinesIn(fn string) int {
	return Goroutines(func(_, frames string) bool { return onStack(frames, fn) })
}

// BlockedIn counts the goroutines blocked, on anything, with fn on their stack.
func BlockedIn(fn string) int {
	return Goroutines(func(header, frames string) bool {
		return !strings.Contains(header, "[running") && !strings.Contains(header, "[runnable") && onStack(frames, fn)
	})
}

// WaitingIn counts the goroutines blocked in a sync.WaitGroup.Wait that fn called.
func WaitingIn(fn string) int {
	return Goroutines(func(header, frames string) bool {
		return strings.Contains(header, "[sync.WaitGroup.Wait") && onStack(frames, fn)
	})
}

// LockingIn counts the goroutines waiting for a sync.Mutex with fn on their stack.
func LockingIn(fn string) int {
	return Goroutines(func(header, frames string) bool {
		return strings.Contains(header, "[sync.Mutex.Lock") && onStack(frames, fn)
	})
}
