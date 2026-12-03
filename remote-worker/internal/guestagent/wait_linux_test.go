//go:build linux

package guestagent

import (
	"errors"
	"runtime"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// pollUntil re-checks cond until it holds: for an OS change with no event a test can wait on
// (a /proc entry, a cgroup emptying, the reaper, the agent's own log). It fails naming what
// did not happen just before the package timeout, with what last describes, if given, as
// last seen.
func pollUntil(t *testing.T, what string, cond func() bool, last ...func() string) {
	t.Helper()
	if !pollFor(t, cond) {
		if len(last) > 0 {
			t.Fatalf("%s did not happen; last seen: %s", what, last[0]())
		}
		t.Fatalf("%s did not happen", what)
	}
}

// pollFor is pollUntil for a caller that reports the failure itself (a cleanup, say):
// false if cond still did not hold just before the package timeout.
func pollFor(t *testing.T, cond func() bool) bool {
	t.Helper()
	giveUp := testwait.BeforeTimeout(t)
	for i := 0; !cond(); i++ {
		select {
		case <-giveUp:
			return false
		default:
		}
		if i < 100 {
			runtime.Gosched() // timing: an OS change with no event to wait on; yields first
		} else {
			time.Sleep(time.Millisecond) // timing: then paces the checks, some of which cost a request
		}
	}
	return true
}

// waitPidsGone waits until none of pids is alive. Each pid's pidfd becomes readable once
// it has exited (a zombie counts as gone, as pidAlive has it); one already gone has none.
func waitPidsGone(t *testing.T, what string, pids ...int) {
	t.Helper()
	giveUp := testwait.BeforeTimeout(t)
	for _, pid := range pids {
		fd, err := unix.PidfdOpen(pid, 0)
		if errors.Is(err, unix.ESRCH) {
			continue
		}
		if err != nil {
			t.Fatalf("%s: pidfd_open(%d): %v", what, pid, err)
		}
		for exited := false; !exited; {
			// timing: re-checks the bound; the pidfd's readiness ends the wait
			n, err := unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}, 100)
			switch {
			case errors.Is(err, unix.EINTR):
			case err != nil:
				_ = unix.Close(fd)
				t.Fatalf("%s: poll pidfd %d: %v", what, pid, err)
			default:
				exited = n > 0
			}
			select {
			case <-giveUp:
				_ = unix.Close(fd)
				t.Fatalf("%s: pid %d still alive", what, pid)
			default:
			}
		}
		_ = unix.Close(fd)
	}
}
