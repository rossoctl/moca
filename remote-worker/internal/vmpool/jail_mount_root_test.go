//go:build linux

package vmpool

import (
	"os"
	"path/filepath"
	"testing"
)

// The real seams, against the real kernel: a bind mount of one file over another is the SAME
// inode, so a write through the jail's path is the run's image, and once unmounted the target
// is an ordinary empty file again that can be unlinked without touching the source. Root only;
// runs on the rig.
func TestRealBindMountSharesTheInode(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "workspace.img")
	dst := filepath.Join(dir, "jail-workspace.img")
	if err := os.WriteFile(src, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := bindMount(src, dst); err != nil {
		t.Fatalf("bindMount: %v", err)
	}
	mounted := true
	t.Cleanup(func() {
		if mounted {
			_ = unmountFile(dst)
		}
	})
	if err := os.WriteFile(dst, []byte("through the jail"), 0o600); err != nil {
		t.Fatalf("write through the mount: %v", err)
	}
	got, err := os.ReadFile(src)
	if err != nil || string(got) != "through the jail" {
		t.Fatalf("read through the source = %q, %v; want the bytes written through the mount", got, err)
	}
	if err := unmountFile(dst); err != nil {
		t.Fatalf("unmountFile: %v", err)
	}
	mounted = false
	// Not mounted any more: a second unmount is EINVAL, which unmountFile reads as nil.
	if err := unmountFile(dst); err != nil {
		t.Fatalf("unmountFile on an unmounted file: %v", err)
	}
	if err := os.Remove(dst); err != nil {
		t.Fatalf("remove the unmounted target: %v", err)
	}
	if got, err := os.ReadFile(src); err != nil || string(got) != "through the jail" {
		t.Fatalf("source after removing the target = %q, %v", got, err)
	}
}
