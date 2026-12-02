//go:build linux

package exec_test

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"

	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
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

	// The child is bash's, not ours, so it cannot be waited for; its pidfd becomes readable
	// once it has exited, by when it has no cwd (reaped by init, or a zombie).
	pidfd, err := unix.PidfdOpen(pid, 0)
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM) {
		t.Skipf("no pidfd_open here (%v): a kernel before 5.3, or a seccomp profile without it", err)
	}
	if err != nil {
		t.Fatalf("pidfd_open(%d): %v", pid, err)
	}
	defer unix.Close(pidfd)
	_ = child.Signal(syscall.SIGKILL)
	for {
		if _, err := unix.Poll([]unix.PollFd{{Fd: int32(pidfd), Events: unix.POLLIN}}, -1); err != unix.EINTR {
			if err != nil {
				t.Fatalf("poll pidfd: %v", err)
			}
			break
		}
	}
	if got := w.Sweep(); len(got) != 1 || got[0] != (wexec.Reclaimed{Key: "bg", Empty: true}) {
		t.Fatalf("Sweep reclaimed %v after the child exited, want [{bg true}]", got)
	}
}
