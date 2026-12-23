//go:build unix

package vmpool

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/shortdir"
)

// mountSeams swaps bindMount, unmountFile, detachMount and mountPointsUnder for recorders, so the
// bind-mode paths run on any host: nothing here needs root or Linux. Every call is appended to
// calls in order, as "bind <src> <dst>", "unmount <path>" or "detach <path>". The restore paths
// also call the seams through cleanup(), which is why the tests below assert on order and counts
// rather than on the whole log.
type mountSeams struct {
	calls []string
	// onBind and onUnmount, when set, run after the call is recorded and decide its result.
	onBind    func(src, dst string) error
	onUnmount func(path string) error
	mounts    []string
}

func swapMountSeams(t *testing.T) *mountSeams {
	t.Helper()
	s := &mountSeams{}
	prevBind, prevUnmount, prevDetach, prevPoints := bindMount, unmountFile, detachMount, mountPointsUnder
	bindMount = func(src, dst string) error {
		s.calls = append(s.calls, "bind "+src+" "+dst)
		if s.onBind != nil {
			return s.onBind(src, dst)
		}
		return nil
	}
	unmountFile = func(path string) error {
		s.calls = append(s.calls, "unmount "+path)
		if s.onUnmount != nil {
			return s.onUnmount(path)
		}
		return nil
	}
	detachMount = func(path string) error {
		s.calls = append(s.calls, "detach "+path)
		return nil
	}
	mountPointsUnder = func(string) ([]string, error) { return s.mounts, nil }
	t.Cleanup(func() {
		bindMount, unmountFile, detachMount, mountPointsUnder = prevBind, prevUnmount, prevDetach, prevPoints
	})
	return s
}

func (s *mountSeams) count(prefix string) int {
	n := 0
	for _, c := range s.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

func (s *mountSeams) index(call string) int {
	for i, c := range s.calls {
		if c == call {
			return i
		}
	}
	return -1
}

// bindRestore drives a REAL Restore as far as waitForUnixSocket, the same way
// TestRestoreCleanupReturnsThePooledCgroupOnAFailedRestore does: a fake jailer that exits 0, an
// empty snapshot, a stubbed mkfs and a zero socket wait. onProbe runs at the one socket probe,
// which is the only moment the populated jail exists: the workspace drive is in place, the
// jailer has been spawned, and cleanup() has not yet run. It returns the jail root and the run's
// workspace directory, and Restore's error, which always names the socket wait.
func bindRestore(t *testing.T, bind bool, prepare func(jailRoot string), onProbe func(jailRoot, run string)) (string, string, error) {
	t.Helper()
	base := shortdir.New(t, "fcbind", len("/firecracker/vm-99999999999999999999/root/run/firecracker.socket"))
	jailer := filepath.Join(base, "jailer")
	if err := os.WriteFile(jailer, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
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
	prevMkfs := mkfsExt4
	mkfsExt4 = func(context.Context, string) error { return nil }
	prevWait, prevProbe := apiSocketWait, socketProbe
	apiSocketWait = 0
	jailRoot := filepath.Join(base, "firecracker", "vm-7", "root")
	run := t.TempDir()
	socketProbe = func(string) bool {
		if onProbe != nil {
			onProbe(jailRoot, run)
		}
		return false
	}
	t.Cleanup(func() { mkfsExt4, apiSocketWait, socketProbe = prevMkfs, prevWait, prevProbe })

	lc, err := NewFirecrackerLauncher(FirecrackerOptions{
		JailerBin:      jailer,
		FirecrackerBin: filepath.Join(base, "firecracker"),
		ChrootBase:     base,
		SnapshotDir:    snap,
		UID:            os.Getuid(),
		GID:            os.Getgid(),
		BindWorkspace:  bind,
	})
	if err != nil {
		t.Fatalf("NewFirecrackerLauncher: %v", err)
	}
	if prepare != nil {
		prepare(jailRoot)
	}
	_, err = lc.Restore(context.Background(), RestoreRequest{
		ID: "vm-7", Key: "run-a", WorkspaceDir: run, GuestRAMBytes: 256 << 20,
	})
	if err == nil || !strings.Contains(err.Error(), "API socket never appeared") {
		t.Fatalf("Restore = %v, want the API socket wait to fail", err)
	}
	return jailRoot, run, err
}

func TestBindWorkspaceMountsInsteadOfLinking(t *testing.T) {
	s := swapMountSeams(t)
	var probed bool
	jailRoot, run, _ := bindRestore(t, true, nil, func(jailRoot, run string) {
		probed = true
		dst := filepath.Join(jailRoot, "workspace.img")
		dstInfo, err := os.Stat(dst)
		if err != nil {
			t.Fatalf("the jail has no workspace.img to mount over: %v", err)
		}
		if !dstInfo.Mode().IsRegular() || dstInfo.Size() != 0 {
			t.Errorf("jail workspace.img is %v of %d bytes, want an empty regular file", dstInfo.Mode(), dstInfo.Size())
		}
		srcInfo, err := os.Stat(filepath.Join(run, "workspace.img"))
		if err != nil {
			t.Fatalf("stat the run's image: %v", err)
		}
		if os.SameFile(srcInfo, dstInfo) {
			t.Error("the jail's workspace.img is a hardlink to the run's image; bind mode must not link")
		}
	})
	if !probed {
		t.Fatal("Restore never reached the socket wait, so the jail was never inspected")
	}
	want := "bind " + filepath.Join(run, "workspace.img") + " " + filepath.Join(jailRoot, "workspace.img")
	if s.count("bind ") != 1 || s.index(want) < 0 {
		t.Fatalf("seam calls = %q, want exactly one %q", s.calls, want)
	}
}

func TestRestoreUnmountsAStaleWorkspaceMountFirst(t *testing.T) {
	s := swapMountSeams(t)
	jailRoot, _, _ := bindRestore(t, true, func(jailRoot string) {
		// What an aborted earlier attempt at this id leaves: the jail, and a workspace.img that
		// may still have a mount on it.
		if err := os.MkdirAll(filepath.Join(jailRoot, "run"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(jailRoot, "workspace.img"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}, nil)
	dst := filepath.Join(jailRoot, "workspace.img")
	u := s.index("unmount " + dst)
	b := -1
	for i, c := range s.calls {
		if strings.HasPrefix(c, "bind ") {
			b = i
			break
		}
	}
	if u < 0 || b < 0 || u > b {
		t.Fatalf("seam calls = %q, want unmount %s before the bind", s.calls, dst)
	}
	if s.count("bind ") != 1 {
		t.Fatalf("bindMount called %d times, want once: %q", s.count("bind "), s.calls)
	}
}

// cleanup() is the other path that removes a jail, on every failed restore after the bind. It
// must keep the jail too when the unmount fails, rather than unlink through the mount.
func TestRestoreCleanupKeepsAJailWhoseUnmountFailed(t *testing.T) {
	s := swapMountSeams(t)
	bound := false
	s.onBind = func(string, string) error { bound = true; return nil }
	s.onUnmount = func(string) error {
		if bound {
			return syscall.EBUSY
		}
		return nil
	}
	jailRoot, _, err := bindRestore(t, true, nil, nil)
	if !errors.Is(err, syscall.EBUSY) {
		t.Errorf("Restore = %v, want cleanup's unmount EBUSY joined in", err)
	}
	if _, err := os.Stat(filepath.Join(jailRoot, "workspace.img")); err != nil {
		t.Fatalf("cleanup removed a jail whose workspace.img is still mounted: %v", err)
	}
}

func TestHardlinkPathUnchangedWithoutBind(t *testing.T) {
	s := swapMountSeams(t)
	var probed bool
	bindRestore(t, false, nil, func(jailRoot, run string) {
		probed = true
		dstInfo, err := os.Stat(filepath.Join(jailRoot, "workspace.img"))
		if err != nil {
			t.Fatalf("stat the jail's workspace.img: %v", err)
		}
		srcInfo, err := os.Stat(filepath.Join(run, "workspace.img"))
		if err != nil {
			t.Fatalf("stat the run's image: %v", err)
		}
		if !os.SameFile(srcInfo, dstInfo) {
			t.Error("without BindWorkspace the jail's workspace.img must be a hardlink to the run's image")
		}
	})
	if !probed {
		t.Fatal("Restore never reached the socket wait, so the jail was never inspected")
	}
	if len(s.calls) != 0 {
		t.Fatalf("without BindWorkspace no mount seam may be called; got %q", s.calls)
	}
}

// bindJail lays out a reaped VM's jail with a workspace.img, and the run's image beside it.
func bindJail(t *testing.T) (jailRoot, img string) {
	t.Helper()
	dir := t.TempDir()
	jailRoot = filepath.Join(dir, "jail", "vm-3", "root")
	if err := os.MkdirAll(jailRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jailRoot, "workspace.img"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	img = filepath.Join(dir, "run", "workspace.img")
	if err := os.MkdirAll(filepath.Dir(img), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(img, []byte("the workspace"), 0o600); err != nil {
		t.Fatal(err)
	}
	return jailRoot, img
}

func TestReapUnmountsBeforeRemovingTheJail(t *testing.T) {
	s := swapMountSeams(t)
	jailRoot, img := bindJail(t)
	jailAtUnmount := false
	s.onUnmount = func(string) error {
		_, err := os.Stat(jailRoot)
		jailAtUnmount = err == nil
		return nil
	}
	vm := &firecrackerVM{id: "vm-3", key: "run-a", jailRoot: jailRoot, bindWorkspace: true}
	if err := vm.Reap(); err != nil {
		t.Fatalf("Reap: %v", err)
	}
	if want := []string{"unmount " + filepath.Join(jailRoot, "workspace.img")}; !reflect.DeepEqual(s.calls, want) {
		t.Fatalf("seam calls = %q, want %q", s.calls, want)
	}
	if !jailAtUnmount {
		t.Error("the jail was already gone when Reap unmounted: removal ran before the unmount")
	}
	if _, err := os.Stat(jailRoot); !os.IsNotExist(err) {
		t.Errorf("jail survived Reap (err=%v)", err)
	}
	got, err := os.ReadFile(img)
	if err != nil || !bytes.Equal(got, []byte("the workspace")) {
		t.Errorf("the run's image after Reap = %q, %v; want its bytes intact", got, err)
	}
}

func TestReapKeepsAJailWhoseUnmountFailed(t *testing.T) {
	s := swapMountSeams(t)
	jailRoot, _ := bindJail(t)
	s.onUnmount = func(string) error { return syscall.EBUSY }
	vm := &firecrackerVM{id: "vm-3", key: "run-a", jailRoot: jailRoot, bindWorkspace: true}
	err := vm.Reap()
	if err == nil || !errors.Is(err, syscall.EBUSY) || !strings.Contains(err.Error(), syscall.EBUSY.Error()) {
		// syscall.EBUSY.Error() is "device or resource busy" on Linux ("resource busy" on darwin).
		t.Fatalf("Reap = %v, want the unmount's EBUSY", err)
	}
	if _, err := os.Stat(filepath.Join(jailRoot, "workspace.img")); err != nil {
		t.Fatalf("Reap removed a jail whose workspace.img is still mounted: %v", err)
	}
}

func TestSweepJailMountsUnmountsOnlyUnderChrootBase(t *testing.T) {
	s := swapMountSeams(t)
	base := "/srv/jail"
	s.mounts = []string{
		"/srv/jail/firecracker/vm-1/root/workspace.img",
		"/srv/jailbreak/workspace.img", // shares the prefix, not the directory
		"/srv/jail",                    // the base itself is not a jail's mount
		"/srv/jail/firecracker/vm-2/root/workspace.img",
		"/mnt/cephfs",
	}
	n, err := SweepJailMounts(base)
	if err != nil {
		t.Fatalf("SweepJailMounts: %v", err)
	}
	if n != 2 {
		t.Errorf("SweepJailMounts = %d, want 2", n)
	}
	if s.count("detach ") != 2 ||
		s.index("detach /srv/jail/firecracker/vm-1/root/workspace.img") < 0 ||
		s.index("detach /srv/jail/firecracker/vm-2/root/workspace.img") < 0 {
		t.Fatalf("seam calls = %q, want only the two jail mounts detached", s.calls)
	}
}

func TestParseMountPointsDecodesEscapesAndFilters(t *testing.T) {
	info := "22 1 0:21 / / rw shared:1 - ext4 /dev/sda1 rw\n" +
		"90 22 0:44 /run/a /srv/jail/firecracker/vm-1/root/workspace.img rw - ceph x rw\n" +
		"91 22 0:44 /run/b /srv/jail/firecracker/vm\\0402/root/workspace.img rw - ceph x rw\n" +
		"92 22 0:45 / /srv/jailbreak rw - tmpfs tmpfs rw\n"
	got, err := parseMountPoints(strings.NewReader(info), "/srv/jail/")
	if err != nil {
		t.Fatalf("parseMountPoints: %v", err)
	}
	want := []string{
		"/srv/jail/firecracker/vm-1/root/workspace.img",
		"/srv/jail/firecracker/vm 2/root/workspace.img",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseMountPoints = %q, want %q", got, want)
	}
}
