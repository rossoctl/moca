package vmpool

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func sharedProbePool(t *testing.T, probeDir string) (Pool, *fakeLauncher, string, *[]string) {
	t.Helper()
	lc := newFakeLauncher()
	var mu sync.Mutex
	var dirs []string
	lc.setBeforeRestore(func(r RestoreRequest) { mu.Lock(); dirs = append(dirs, r.WorkspaceDir); mu.Unlock() })
	root := t.TempDir()
	p, err := New(Config{
		VMM: lc.Kind(), SnapshotDir: t.TempDir(), WorkspaceRoot: root, ProbeDir: probeDir,
		MaxRuns: 16, MaxCommittedBytes: 32 << 30, SharedWorkspaces: true,
	}, lc, newFakeClock())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p, lc, root, &dirs
}

// TestSharedProbeWritesNothingUnderTheSharedRoot: Probe runs before Adopt, and a fixed
// <root>/_probe on a shared root is one workspace.img two hosts starting together would both
// mount read-write, and one's removal would pull the directory from under the other. In
// shared mode the probe's workspace is under the host-local ProbeDir.
func TestSharedProbeWritesNothingUnderTheSharedRoot(t *testing.T) {
	local := t.TempDir()
	p, _, root, dirs := sharedProbePool(t, local)
	if err := p.Probe(context.Background()); err != nil {
		t.Fatalf("Probe: %v", err)
	}
	if ents, err := os.ReadDir(root); err != nil || len(ents) != 0 {
		t.Fatalf("shared root after Probe: %v entries (err %v), want none", len(ents), err)
	}
	if len(*dirs) != 1 || filepath.Dir((*dirs)[0]) != local {
		t.Fatalf("probe workspace dirs = %q, want one under %s", *dirs, local)
	}
}

// TestSharedProbeNeedsAProbeDir: with no ProbeDir a shared Probe refuses rather than write
// the shared root.
func TestSharedProbeNeedsAProbeDir(t *testing.T) {
	p, lc, root, _ := sharedProbePool(t, "")
	err := p.Probe(context.Background())
	if err == nil || !strings.Contains(err.Error(), "ProbeDir") {
		t.Fatalf("Probe = %v, want a refusal naming ProbeDir", err)
	}
	if lc.createdCount() != 0 {
		t.Fatal("a refused Probe restored a VM")
	}
	if ents, _ := os.ReadDir(root); len(ents) != 0 {
		t.Fatalf("a refused Probe wrote %d entries under the shared root", len(ents))
	}
}

// TestFirecrackerBindWorkspaceDropsTheWorkspaceRootDeviceCheck: a bind mount crosses devices,
// so with BindWorkspace a WorkspaceRoot on another filesystem (the shared one) is accepted;
// the snapshot and the jail, still hardlinked, must still match.
func TestFirecrackerBindWorkspaceDropsTheWorkspaceRootDeviceCheck(t *testing.T) {
	withFakeDevices(t, map[string]uint64{"/snap": 1, "/work": 2, "/jail": 1, "/jail2": 3})
	lc := &firecrackerLauncher{opts: FirecrackerOptions{SnapshotDir: "/snap", ChrootBase: "/jail", BindWorkspace: true}}
	if err := lc.checkDeviceSharing(Config{WorkspaceRoot: "/work"}); err != nil {
		t.Fatalf("BindWorkspace with WorkspaceRoot on another device: %v", err)
	}
	lc.opts.ChrootBase = "/jail2"
	if err := lc.checkDeviceSharing(Config{WorkspaceRoot: "/work"}); err == nil {
		t.Fatal("BindWorkspace: snapshot and jail on different devices accepted")
	}
}
