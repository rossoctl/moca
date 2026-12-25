package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFindMount(t *testing.T) {
	base := `22 1 253:0 / / rw,relatime shared:1 - xfs /dev/mapper/root rw
30 22 0:947 / /srv/cx rw,relatime shared:2 - ceph 10.0.0.1:6789:/vol rw,name=moca,secret=<hidden>
31 22 0:50 / /srv/nfs rw - nfs4 nfs:/export rw
32 22 253:1 / /srv/sbx rw - ext4 /dev/vdb rw
33 30 0:60 / /srv/cx/workspaces/w9 rw - tmpfs tmpfs rw
34 22 0:947 /workspaces /mnt/bind\040dir rw - ceph 10.0.0.1:6789:/vol rw
35 22 0:61 / /srv/cxa rw - tmpfs tmpfs rw
`
	for _, c := range []struct {
		name, root string
		want       sharedMount
	}{
		{"ceph", "/srv/cx/workspaces/w1", sharedMount{"/srv/cx", "ceph", true}},
		{"the mount point itself", "/srv/cx", sharedMount{"/srv/cx", "ceph", true}},
		{"nfs4", "/srv/nfs/w1", sharedMount{"/srv/nfs", "nfs4", true}},
		{"a nested mount wins over its parent", "/srv/cx/workspaces/w9/x", sharedMount{"/srv/cx/workspaces/w9", "tmpfs", false}},
		{"a bind mount, its escaped point decoded", "/mnt/bind dir/w1", sharedMount{"/mnt/bind dir", "ceph", true}},
		{"ext4 is not cut", "/srv/sbx/workspaces/w1", sharedMount{"/srv/sbx", "ext4", false}},
		{"/ is never cut", "/var/lib/w1", sharedMount{"/", "xfs", false}},
		{"a prefix that is not a path prefix", "/srv/cxa/w1", sharedMount{"/srv/cxa", "tmpfs", false}},
		{"a string prefix alone is no mount of it", "/srv/cxb/w1", sharedMount{"/", "xfs", false}},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := findMountIn(strings.NewReader(base), c.root)
			if err != nil || got != c.want {
				t.Fatalf("findMountIn(%q) = %+v, %v; want %+v", c.root, got, err, c.want)
			}
		})
	}

	// / itself on a network filesystem is still not cut: the cut would take the host's root.
	got, err := findMountIn(strings.NewReader("1 0 0:5 / / rw - nfs srv:/ rw\n"), "/w")
	if err != nil || got.Cuttable || got.Point != "/" {
		t.Fatalf("an nfs / = %+v, %v; want it found and not cuttable", got, err)
	}
	// The longest point wins whatever the order of the lines (a parent listed after its child).
	got, err = findMountIn(strings.NewReader("1 0 0:5 / / rw - xfs /dev/root rw\n33 30 0:60 / /srv/cx/ws rw - nfs4 n:/e rw\n30 1 0:947 / /srv/cx rw - ceph mon:/vol rw\n"), "/srv/cx/ws/w1")
	if err != nil || got != (sharedMount{"/srv/cx/ws", "nfs4", true}) {
		t.Fatalf("child before parent = %+v, %v; want the child", got, err)
	}
	// The later of two mounts on one point is the one on top.
	got, err = findMountIn(strings.NewReader(base+"40 30 0:70 / /srv/cx rw - ceph mon:/other rw\n41 30 0:71 / /srv/cx rw - tmpfs tmpfs rw\n"), "/srv/cx/w")
	if err != nil || got != (sharedMount{"/srv/cx", "tmpfs", false}) {
		t.Fatalf("over-mounted point = %+v, %v; want the top (tmpfs)", got, err)
	}
	// An unparsable line is an error, never a guess.
	for _, bad := range []string{
		"30 22 0:947 / /srv/cx rw,relatime shared:2 ceph mon:/vol rw\n", // no separator
		"30 22 0:947\n",
		"30 22 0:947 / /srv/cx rw - \n", // no type
	} {
		if got, err := findMountIn(strings.NewReader(base+bad), "/srv/cx/w"); err == nil {
			t.Errorf("unparsable %q = %+v, want an error", bad, got)
		}
	}
	// No mount holds a relative root.
	if _, err := findMountIn(strings.NewReader(base), "rel/w"); err == nil {
		t.Error("a relative root was placed on a mount")
	}
}

// TestFindMountResolvesSymlinks: the root is placed by its resolved path, as the kernel sees it.
func TestFindMountResolvesSymlinks(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	real := filepath.Join(dir, "mnt", "workspaces", "w1")
	if err := os.MkdirAll(real, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(filepath.Join(dir, "mnt"), link); err != nil {
		t.Fatal(err)
	}
	mi := "22 1 253:0 / / rw - xfs /dev/root rw\n30 22 0:947 / " + filepath.Join(dir, "mnt") + " rw - ceph mon:/vol rw\n"
	got, err := findMount(strings.NewReader(mi), filepath.Join(link, "workspaces", "w1"))
	if err != nil || got != (sharedMount{filepath.Join(dir, "mnt"), "ceph", true}) {
		t.Fatalf("findMount through a symlink = %+v, %v; want the ceph mount", got, err)
	}
	if _, err := findMount(strings.NewReader(mi), filepath.Join(dir, "missing")); err == nil {
		t.Fatal("a root that does not exist was placed on a mount")
	}
}

func TestSharedMountLine(t *testing.T) {
	if got := (sharedMount{"/srv/cx", "ceph", true}).describe("/srv/cx/w/w1"); got != "shared root /srv/cx/w/w1 on /srv/cx (ceph); forced unmount on storage doubt: yes" {
		t.Fatalf("line = %q", got)
	}
	if got := (sharedMount{"/", "xfs", false}).describe("/w"); got != "shared root /w on / (xfs); forced unmount on storage doubt: no" {
		t.Fatalf("line = %q", got)
	}
}
