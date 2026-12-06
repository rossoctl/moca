package vmpool

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// startupPool builds a pool over the fake launcher on a WorkspaceRoot the test filled
// first, so New's startup sweep sees what a previous process left there.
func startupPool(t *testing.T, root string) (Pool, *fakeClock) {
	t.Helper()
	clk := newFakeClock()
	lc := newFakeLauncher()
	cfg := Config{
		VMM:               lc.Kind(),
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     root,
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
	}
	p, err := New(cfg, lc, clk)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p, clk
}

// startupClockNow is newFakeClock's start: the mtimes below are set relative to it.
var startupClockNow = newFakeClock().Now()

// leftWorkspace makes root/key the way a previous process left it: a directory holding a
// workspace.img, both with mtime at.
func leftWorkspace(t *testing.T, root, key string, at time.Time) string {
	t.Helper()
	dir := filepath.Join(root, key)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	img := filepath.Join(dir, "workspace.img")
	if err := os.WriteFile(img, []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{img, dir} {
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func requireExists(t *testing.T, path, why string) {
	t.Helper()
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("%s: %s: %v", why, path, err)
	}
}

// waitNoTombstones waits until no .reclaiming-* entry is left under root: the startup
// sweep's deletes run on the reclaim goroutine.
func waitNoTombstones(t *testing.T, root string) {
	t.Helper()
	waitForValue(t, "tombstones removed", func() bool {
		ents, err := os.ReadDir(root)
		if err != nil {
			return false
		}
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), tombstonePrefix) {
				return false
			}
		}
		return true
	}, true)
}

// #338: an unknown workspace a previous process left, idle past WorkspaceIdle (30 min by
// default), is freed at startup; before this, a restarted worker never reached it.
func TestStartupSweepFreesAnOldUnknownWorkspace(t *testing.T) {
	root := t.TempDir()
	dir := leftWorkspace(t, root, "sess-old", startupClockNow.Add(-2*time.Hour))
	startupPool(t, root)
	waitGone(t, dir)
	waitNoTombstones(t, root)
}

// A younger one may belong to a session between turns: kept. Its age is the newer of the
// directory's and its workspace.img's mtime, so an old directory whose image the guest
// wrote recently is young.
func TestStartupSweepKeepsAYoungWorkspace(t *testing.T) {
	root := t.TempDir()
	young := leftWorkspace(t, root, "sess-young", startupClockNow.Add(-5*time.Minute))
	recent := leftWorkspace(t, root, "sess-recent-img", startupClockNow.Add(-2*time.Hour))
	at := startupClockNow.Add(-1 * time.Minute)
	if err := os.Chtimes(filepath.Join(recent, "workspace.img"), at, at); err != nil {
		t.Fatal(err)
	}
	// New's sweep detaches a workspace by renaming it before New returns, so a wrong removal
	// has already moved it by now.
	startupPool(t, root)
	requireExists(t, filepath.Join(young, "workspace.img"), "a young workspace was removed")
	requireExists(t, filepath.Join(recent, "workspace.img"), "a workspace whose image is recent was removed")
}

// A key this process runs is never an unknown directory, however old its mtime.
func TestStartupSweepKeepsAKnownRunsWorkspace(t *testing.T) {
	root := t.TempDir()
	p, _ := startupPool(t, root)
	var out capturingSink
	if _, err := p.Exec(context.Background(), "sess-known", Exec{ReqID: 1, Command: "echo hi", TimeoutS: 5}, &out); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	dir := filepath.Join(root, "sess-known")
	old := startupClockNow.Add(-2 * time.Hour)
	// Workspace-shaped (#1125), so only the live run keeps it.
	if err := os.WriteFile(filepath.Join(dir, "workspace.img"), []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(dir, "workspace.img"), old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
	pp := p.(*pool)
	pp.mu.Lock()
	_, live := pp.runs["sess-known"]
	pp.mu.Unlock()
	if !live {
		t.Fatalf("the run for sess-known is gone; the test needs it live")
	}
	if swept, _ := pp.startupSweep(); swept != 0 {
		t.Fatalf("swept %d, want 0: a live run's workspace", swept)
	}
	requireExists(t, dir, "a live run's workspace was detached")
}

// A session directory can be a symlink (e.g. to a checkout outside the root). An old one
// whose target is workspace-shaped is removed as the link itself: its target, and what it
// holds, survive.
func TestStartupSweepRemovesAnOldSymlinkNotItsTarget(t *testing.T) {
	root := t.TempDir()
	target := t.TempDir()
	keep := filepath.Join(target, "repo-file")
	if err := os.WriteFile(keep, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "workspace.img"), []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "sess-link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	old := startupClockNow.Add(-2 * time.Hour)
	ts := []unix.Timeval{unix.NsecToTimeval(old.UnixNano()), unix.NsecToTimeval(old.UnixNano())}
	if err := unix.Lutimes(link, ts); err != nil {
		t.Fatal(err)
	}
	startupPool(t, root)
	waitGone(t, link)
	waitNoTombstones(t, root)
	b, err := os.ReadFile(keep)
	if err != nil || string(b) != "keep me" {
		t.Fatalf("the link's target lost %s: %q, %v", keep, b, err)
	}
}

// A plain file named as a key is kept, however old, as the janitor keeps every
// non-directory: no workspace is ever a plain file.
func TestStartupSweepKeepsAnOldPlainFileNamedAsAKey(t *testing.T) {
	root := t.TempDir()
	f := filepath.Join(root, "sess-file")
	if err := os.WriteFile(f, []byte("not a workspace"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := startupClockNow.Add(-2 * time.Hour)
	if err := os.Chtimes(f, old, old); err != nil {
		t.Fatal(err)
	}
	startupPool(t, root)
	waitNoTombstones(t, root)
	requireExists(t, f, "an old plain file named as a key was removed")
}

// Tombstones are a previous process's unfinished deletes: removed at startup, whatever
// their age. Entries no key can name (.lease-state, _probe) are left alone.
func TestStartupSweepRemovesTombstonesAndKeepsNonKeys(t *testing.T) {
	root := t.TempDir()
	tomb := filepath.Join(root, tombstonePrefix+"sess-x-1-1")
	if err := os.MkdirAll(tomb, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tomb, "workspace.img"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	probe := leftWorkspace(t, root, probeKey, startupClockNow.Add(-2*time.Hour))
	startupPool(t, root)
	waitNoTombstones(t, root)
	requireExists(t, filepath.Join(probe, "workspace.img"), "the probe's directory was removed")
	requireExists(t, filepath.Join(root, leaseStateDir), "the lease state directory was removed")
}

// oldDir makes root/name an ordinary directory, no workspace shape, holding one file, both
// with mtime at: what a mistyped or shared root holds (#1125).
func oldDir(t *testing.T, root, name string, at time.Time) string {
	t.Helper()
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(f, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{f, dir} {
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// #1125: a root holding ordinary directories -- named as keys, owned by no run, idle for
// days -- loses none of them, and the ones it leaves are logged once, in one line. A real
// stale workspace beside them is still swept, and its path is logged.
func TestStartupSweepKeepsOrdinaryDirectoriesAndLogsEachSweptPath(t *testing.T) {
	logs := captureLog(t)
	root := t.TempDir()
	old := startupClockNow.Add(-72 * time.Hour)
	var ordinary []string
	for _, n := range []string{"projects", "backup.d", "data", "www", "src", "Documents"} {
		ordinary = append(ordinary, oldDir(t, root, n, old))
	}
	// A directory holding a workspace.img that is not a regular file is no workspace.
	fake := oldDir(t, root, "img-dir", old)
	if err := os.Mkdir(filepath.Join(fake, "workspace.img"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{filepath.Join(fake, "workspace.img"), fake} {
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
	}
	ordinary = append(ordinary, fake)
	// A symlink to an ordinary directory is kept as well.
	outside := oldDir(t, t.TempDir(), "elsewhere", old)
	link := filepath.Join(root, "linked")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	ts := []unix.Timeval{unix.NsecToTimeval(old.UnixNano()), unix.NsecToTimeval(old.UnixNano())}
	if err := unix.Lutimes(link, ts); err != nil {
		t.Fatal(err)
	}
	stale := leftWorkspace(t, root, "sess-stale", old)
	stale2 := leftWorkspace(t, root, "sess-stale-2", old)

	startupPool(t, root)
	waitGone(t, stale)
	waitGone(t, stale2)
	waitNoTombstones(t, root)
	for _, d := range ordinary {
		requireExists(t, filepath.Join(d, "notes.txt"), "an ordinary directory under the root was removed")
	}
	requireExists(t, link, "a symlink to an ordinary directory was removed")
	requireExists(t, filepath.Join(outside, "notes.txt"), "a symlink's ordinary target lost its file")

	out := logs.String()
	for _, d := range []string{stale, stale2} {
		if !strings.Contains(out, "vmpool: startup sweep: detached "+d+" ") {
			t.Errorf("no log line names the swept path %s; log:\n%s", d, out)
		}
	}
	if n := strings.Count(out, "not workspace-shaped"); n != 1 {
		t.Errorf("%d lines report the directories left alone, want 1; log:\n%s", n, out)
	}
	for _, n := range []string{"projects", "Documents", "img-dir", "linked"} {
		if !strings.Contains(out, n) {
			t.Errorf("the skipped line does not name %s; log:\n%s", n, out)
		}
	}
}

// chvShapeLauncher is the fake launcher on the Cloud Hypervisor arm, reporting the
// workspace owner the real one does (VirtiofsdUID:VirtiofsdGID).
type chvShapeLauncher struct {
	*fakeLauncher
	uid, gid int
}

func (l *chvShapeLauncher) Kind() VMMKind                  { return CloudHypervisor }
func (l *chvShapeLauncher) workspaceOwner() (uid, gid int) { return l.uid, l.gid }

func chvStartupPool(t *testing.T, root string, uid, gid int) {
	t.Helper()
	lc := &chvShapeLauncher{fakeLauncher: newFakeLauncher(), uid: uid, gid: gid}
	cfg := Config{
		VMM:               CloudHypervisor,
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     root,
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
	}
	p, err := New(cfg, lc, newFakeClock())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
}

// #1125 on Cloud Hypervisor: the workspace directory is the guest's /workspace, with no
// workspace.img, and Restore chowns it to virtiofsd's uid:gid. A stale directory with that
// owner is swept; the same directory under another owner is left alone.
func TestStartupSweepCHVJudgesTheShapeByOwner(t *testing.T) {
	old := startupClockNow.Add(-72 * time.Hour)

	root := t.TempDir()
	dir := oldDir(t, root, "sess-chv", old)
	// The directory's own owner, not os.Getgid(): on BSD-derived systems a new directory
	// takes its parent's group.
	u, g, _, err := statOwnerMode(dir)
	if err != nil {
		t.Fatal(err)
	}
	uid, gid := int(u), int(g)
	chvStartupPool(t, root, uid, gid)
	waitGone(t, dir)
	waitNoTombstones(t, root)

	root2 := t.TempDir()
	dir2 := oldDir(t, root2, "sess-chv", old)
	chvStartupPool(t, root2, uid+1, gid)
	waitNoTombstones(t, root2)
	requireExists(t, filepath.Join(dir2, "notes.txt"), "a directory not owned by virtiofsd's uid was removed")
}
