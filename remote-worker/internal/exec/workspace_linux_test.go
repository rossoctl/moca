//go:build linux

package exec_test

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// A background child keeps an empty workspace, end to end with the real /proc scan
// (#551): an Exec backgrounds a child in a still-empty workspace and returns. Past EmptyIdle the directory stays while the
// child runs, and goes once it has exited.
func TestSweepKeepsAnEmptyWorkspaceWithABackgroundChild(t *testing.T) {
	wexec.SkipIfAProcessHidesItsCwd(t)
	w, clock := newWorkspaceRunner(t, wexec.BashRunner{})
	pid, err := strconv.Atoi(runIn(t, w, "bg", "nohup sleep 60 >/dev/null 2>&1 & echo $!"))
	if err != nil {
		t.Fatal(err)
	}
	child, _ := os.FindProcess(pid)
	t.Cleanup(func() { _ = child.Kill() })

	clock.t = clock.t.Add(2 * wexec.DefaultWorkspaceEmptyIdle)
	if got := w.Sweep(); len(got) != 0 {
		t.Fatalf("Sweep reclaimed %v while a background child is in the workspace", got)
	}
	if _, err := os.Stat(filepath.Join(w.Root, "bg")); err != nil {
		t.Fatalf("workspace removed under a background child: %v", err)
	}

	// The child is bash's, not ours, so it cannot be waited for. Its pidfd becomes readable
	// once it has exited, by when it has no cwd (reaped by init, or a zombie); a host without
	// pidfd_open (a kernel before 5.3, or a seccomp profile without it) re-reads /proc instead.
	pidfd, err := unix.PidfdOpen(pid, 0)
	noPidfd := errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM)
	if err != nil && !noPidfd {
		t.Fatalf("pidfd_open(%d): %v", pid, err)
	}
	if !noPidfd {
		defer unix.Close(pidfd)
	}
	_ = child.Signal(syscall.SIGKILL)
	stop := testwait.BeforeTimeout(t)
	reclaimed := func(got []wexec.Reclaimed) bool {
		return len(got) == 1 && got[0] == (wexec.Reclaimed{Key: "bg", Empty: true})
	}
	if noPidfd {
		for !reclaimed(w.Sweep()) {
			select {
			case <-stop:
				t.Fatalf("Sweep never reclaimed the workspace after its child (pid %d) was killed", pid)
			case <-time.After(50 * time.Millisecond): // timing: no pidfd, so /proc has no event to wait on
			}
		}
		return
	}
	for exited := false; !exited; {
		// timing: re-checks the bound; the pidfd's readiness ends the wait
		n, err := unix.Poll([]unix.PollFd{{Fd: int32(pidfd), Events: unix.POLLIN}}, 100)
		switch {
		case err == unix.EINTR:
		case err != nil:
			t.Fatalf("poll pidfd: %v", err)
		default:
			exited = n > 0
		}
		select {
		case <-stop:
			t.Fatalf("the child (pid %d) did not exit after SIGKILL", pid)
		default:
		}
	}
	if got := w.Sweep(); !reclaimed(got) {
		t.Fatalf("Sweep reclaimed %v after the child exited, want [{bg true}]", got)
	}
}
