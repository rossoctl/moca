//go:build unix

package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/shortdir"
)

// dirInfo is a 0700 directory's FileInfo owned by uid: a test cannot chown to another user.
type dirInfo struct{ uid uint32 }

func (dirInfo) Name() string       { return "w1" }
func (dirInfo) Size() int64        { return 0 }
func (dirInfo) Mode() fs.FileMode  { return fs.ModeDir | 0o700 }
func (dirInfo) ModTime() time.Time { return time.Time{} }
func (dirInfo) IsDir() bool        { return true }
func (d dirInfo) Sys() any         { return &syscall.Stat_t{Uid: d.uid} }

// Review #1: a 0700 parent is not enough; it must be root's or the worker's own.
func TestControlDirRefusesAnotherOwner(t *testing.T) {
	const euid = 1000
	err := checkControlDir("/run/sbx/workers/w1", dirInfo{uid: 1001}, euid)
	if err == nil || !strings.Contains(err.Error(), "owned by uid 1001") {
		t.Fatalf("err = %v, want a refusal naming owner uid 1001", err)
	}
	for _, uid := range []uint32{0, euid} {
		if err := checkControlDir("/run/sbx/workers/w1", dirInfo{uid: uid}, euid); err != nil {
			t.Errorf("owner uid %d: %v, want accepted", uid, err)
		}
	}
}

func TestListenControlRefusesASymlinkedParent(t *testing.T) {
	dir := shortdir.New(t, "ctl", len("/link/control.sock"))
	real := filepath.Join(dir, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	_, err := listenControl(filepath.Join(link, "control.sock"))
	if err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("err = %v, want a refusal of the symlinked parent", err)
	}
	if _, err := os.Lstat(filepath.Join(real, "control.sock")); err == nil {
		t.Error("a socket was bound through the symlink")
	}
}
