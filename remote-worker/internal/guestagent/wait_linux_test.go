//go:build linux

package guestagent

import (
	"errors"
	"testing"

	"golang.org/x/sys/unix"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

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
