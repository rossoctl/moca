//go:build unix

package vmpool

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/shortdir"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// TestKillAllKillsAJailerMidRestore pins the self-fence's kill on the real launcher: a jailer
// Restore has started is SIGKILLed by KillAll while Restore still waits on it, and a Restore
// after KillAll is refused. The fake jailer holds a FIFO open; the test's read of it ends when
// the process exits, which is the event the kill must cause. It then blocks opening another
// FIFO that the test never opens for writing, so only a kill ends it: no lifetime to outlast.
func TestKillAllKillsAJailerMidRestore(t *testing.T) {
	base := shortdir.New(t, "fckl", len("/firecracker/vm-99999999999999999999/root/run/firecracker.socket"))
	started, held, block := filepath.Join(base, "started"), filepath.Join(base, "held"), filepath.Join(base, "block")
	for _, f := range []string{started, held, block} {
		if err := syscall.Mkfifo(f, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	jailer := filepath.Join(base, "jailer")
	script := "#!/bin/sh\nexec 3>" + held + "\necho >" + started + "\nread _ <" + block + "\n"
	if err := os.WriteFile(jailer, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake jailer: %v", err)
	}
	snap := filepath.Join(base, "snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{fileVMState, fileMemory, fileKernel, fileRootfs, fileAgent} {
		if err := os.WriteFile(filepath.Join(snap, name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	lc, err := NewFirecrackerLauncher(FirecrackerOptions{
		JailerBin: jailer, FirecrackerBin: filepath.Join(base, "firecracker"), ChrootBase: base,
		SnapshotDir: snap, UID: os.Getuid(), GID: os.Getgid(),
	})
	if err != nil {
		t.Fatalf("NewFirecrackerLauncher: %v", err)
	}
	// A test that fails before its own KillAll must not leave the fake jailer blocked behind;
	// after it, this kills nothing.
	t.Cleanup(func() { lc.(groupKiller).KillAll() })
	prevMkfs := mkfsExt4
	var mkfsCalls atomic.Int32
	mkfsExt4 = func(context.Context, string) error { mkfsCalls.Add(1); return nil }
	t.Cleanup(func() { mkfsExt4 = prevMkfs })
	prevWait := apiSocketWait
	apiSocketWait = time.Hour // never fires: the kill, then the cancel, end the wait
	t.Cleanup(func() { apiSocketWait = prevWait })

	// The read end, opened before the jailer opens its write end, so the open below cannot
	// miss it; it reads EOF once every writer, the jailer's fd 3, is closed.
	heldR := make(chan *os.File, 1)
	go func() {
		f, err := os.Open(held)
		if err == nil {
			heldR <- f
		}
		close(heldR)
	}()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	restored := make(chan error, 1)
	go func() {
		_, err := lc.Restore(ctx, RestoreRequest{ID: "vm-1", Key: "k", WorkspaceDir: t.TempDir(), GuestRAMBytes: 256 << 20})
		restored <- err
	}()
	if _, err := os.ReadFile(started); err != nil {
		t.Fatalf("the fake jailer never started: %v", err)
	}
	f := <-heldR
	if f == nil {
		t.Fatal("could not open the jailer's held FIFO")
	}
	defer func() { _ = f.Close() }()
	// The jailer can write `started` before Restore, back from cmd.Start, records its group:
	// a KillAll in that gap finds nothing to kill (Restore's add then refuses and kills it
	// itself). Nothing announces the add, so this waits on the record.
	live := lc.(*firecrackerLauncher).live
	testwait.PollUntil(t, "Restore to record the jailer's group for KillAll", func() bool {
		live.mu.Lock()
		defer live.mu.Unlock()
		return len(live.pids) == 1
	})

	if n := lc.(groupKiller).KillAll(); n != 1 {
		t.Fatalf("KillAll = %d, want the one jailer mid-restore", n)
	}
	// EOF: the jailer has exited. A KillAll that did not signal it hangs here, and the test
	// timeout ends it.
	if _, err := io.ReadAll(f); err != nil {
		t.Fatalf("read held FIFO: %v", err)
	}
	cancel()
	<-restored

	// A Restore after the fence is refused before it makes a workspace image (final review
	// T7 m4): in shared mode that would be a new write to the shared root.
	before := mkfsCalls.Load()
	ws := t.TempDir()
	_, err = lc.Restore(context.Background(), RestoreRequest{ID: "vm-2", Key: "k", WorkspaceDir: ws, GuestRAMBytes: 256 << 20})
	if !errors.Is(err, errLauncherKilled) {
		t.Fatalf("Restore after KillAll = %v, want errLauncherKilled", err)
	}
	if n := mkfsCalls.Load() - before; n != 0 {
		t.Fatalf("Restore after KillAll ran mkfs %d time(s), want none", n)
	}
	if _, err := os.Stat(lc.(interface{ WorkspaceImage(string) string }).WorkspaceImage(ws)); !os.IsNotExist(err) {
		t.Fatalf("Restore after KillAll left a workspace image (stat err %v), want none", err)
	}
}

// TestDestroyedVMLeavesTheLiveGroups: the VM's own kill removes its group, so a later KillAll
// cannot signal a pid the kernel has since reused for an unrelated process group.
func TestDestroyedVMLeavesTheLiveGroups(t *testing.T) {
	// Blocks opening a FIFO the test never opens for writing: only Destroy's kill ends it.
	block := filepath.Join(t.TempDir(), "block")
	if err := syscall.Mkfifo(block, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", `read _ <"$1"`, "sh", block)
	fcIsolateProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	// Not left running if the test fails before Destroy reaps it.
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})
	var killed []int
	g := newLiveGroups(func(pid int) error { killed = append(killed, pid); return fcKillProcessGroup(pid) })
	g.add(cmd.Process.Pid)
	vm := &firecrackerVM{id: "vm-1", cmd: cmd, live: g, jailRoot: filepath.Join(t.TempDir(), "jail")}
	if err := vm.Destroy(); err != nil && !strings.Contains(err.Error(), "jail") {
		t.Fatalf("Destroy: %v", err)
	}
	if n := g.killAll(); n != 0 {
		t.Fatalf("killAll after Destroy signalled %d group(s) (%v), want none", n, killed)
	}
}
