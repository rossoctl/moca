package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// firecrackerKind is the host-bash fake reporting the Firecracker kind, the one VMM a shared
// pool accepts.
type firecrackerKind struct{ *vmpool.FakeLauncher }

func (firecrackerKind) Kind() vmpool.VMMKind { return vmpool.Firecracker }

type nopSink struct{}

func (nopSink) Stdout([]byte) {}
func (nopSink) Stderr([]byte) {}

// TestSharedPoolIsAdoptedAtOnce: -shared has no relay to attach to, so newPool adopts the
// root right after New; without it every Exec would be refused not-attached.
func TestSharedPoolIsAdoptedAtOnce(t *testing.T) {
	dir := t.TempDir()
	cfg := vmpool.Config{
		VMM: vmpool.Firecracker, SnapshotDir: dir, WorkspaceRoot: dir,
		MaxRuns: 4, MaxCommittedBytes: 8 << 30, SharedWorkspaces: true,
	}
	p, err := newPool(cfg, firecrackerKind{vmpool.NewFakeLauncher()})
	if err != nil {
		t.Fatalf("newPool: %v", err)
	}
	defer func() { _ = p.Close() }()
	_, err = p.Exec(context.Background(), "k", vmpool.Exec{ReqID: 1, Command: "true", TimeoutS: 5}, nopSink{})
	var r *vmpool.RefusalError
	if errors.As(err, &r) {
		t.Fatalf("Exec on a -shared pool refused: %v", err)
	}
}

// TestSharedGetForcesTheWorkerKey: the launcher reads SH_WORKSPACE_SHARED for BindWorkspace,
// as the worker does; -shared decides it here, whatever the environment says.
func TestSharedGetForcesTheWorkerKey(t *testing.T) {
	t.Setenv("SH_WORKSPACE_SHARED", "1")
	t.Setenv("SH_CHROOT_BASE", "/x")
	if v := sharedGet(false)("SH_WORKSPACE_SHARED"); v != "" {
		t.Fatalf("without -shared, SH_WORKSPACE_SHARED reads %q, want empty", v)
	}
	if v := sharedGet(true)("SH_WORKSPACE_SHARED"); v != "1" {
		t.Fatalf("with -shared, SH_WORKSPACE_SHARED reads %q, want 1", v)
	}
	if v := sharedGet(true)("SH_CHROOT_BASE"); v != "/x" {
		t.Fatalf("other keys read %q, want the environment's", v)
	}
}

// TestSharedIsRefusedOffLinux (C1): bind mounts are Linux-only.
func TestSharedIsRefusedOffLinux(t *testing.T) {
	prev := goos
	goos = "darwin"
	t.Cleanup(func() { goos = prev })
	dir := t.TempDir()
	_, err := run(t, "--vmm=fake", "--snapshot-dir="+dir, "--workspace-root="+dir, "--key=k", "-shared", "--", "true")
	if err == nil || !strings.Contains(err.Error(), "-shared") || !strings.Contains(err.Error(), "SH_WORKSPACE_SHARED") {
		t.Fatalf("-shared off Linux: err = %v, want a refusal naming -shared and SH_WORKSPACE_SHARED", err)
	}
}
