package main

import (
	"bytes"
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

// TestSharedWarnsAndSweepsJailMounts (final review M2): -shared prints that it bypasses the
// attach gate, and detaches the jail mounts a previous run left under SH_CHROOT_BASE, before
// the pool is made.
func TestSharedWarnsAndSweepsJailMounts(t *testing.T) {
	prevOS, prevErr, prevSweep := goos, stderr, sweepJailMounts
	t.Cleanup(func() { goos, stderr, sweepJailMounts = prevOS, prevErr, prevSweep })
	goos = "linux"
	var errOut bytes.Buffer
	stderr = &errOut
	var swept []string
	sweepJailMounts = func(base string) (int, error) { swept = append(swept, base); return 2, nil }
	t.Setenv("SH_CHROOT_BASE", "/tmp/jail-x")
	dir := t.TempDir()
	// The fake arm is not Firecracker, so New refuses the shared pool: after the sweep.
	_, _ = run(t, "--vmm=fake", "--snapshot-dir="+dir, "--workspace-root="+dir, "--key=k", "-shared", "--", "true")
	if len(swept) != 1 || swept[0] != "/tmp/jail-x" {
		t.Fatalf("swept %q, want once under SH_CHROOT_BASE /tmp/jail-x", swept)
	}
	if !strings.Contains(errOut.String(), "bypassing the attach and ownership gate") ||
		!strings.Contains(errOut.String(), "use it only with an SH_CHROOT_BASE (default /srv/jail) that no running "+
			"worker uses, because it detaches every mount under it") ||
		!strings.Contains(errOut.String(), "detached 2 left by a previous run") {
		t.Fatalf("stderr = %q, want the -shared warning and the sweep count", errOut.String())
	}
	swept, errOut = nil, bytes.Buffer{}
	_, _ = run(t, "--vmm=fake", "--snapshot-dir="+dir, "--workspace-root="+dir, "--key=k", "--", "true")
	if len(swept) != 0 || errOut.Len() != 0 {
		t.Fatalf("without -shared: swept %q, stderr %q, want neither", swept, errOut.String())
	}
}

// TestSharedSweepsOnlyAfterTheFlagsPass: the sweep detaches mounts, so a run its flags refuse
// (a bad --mode, a bad --vmm) never reaches it.
func TestSharedSweepsOnlyAfterTheFlagsPass(t *testing.T) {
	prevOS, prevErr, prevSweep := goos, stderr, sweepJailMounts
	t.Cleanup(func() { goos, stderr, sweepJailMounts = prevOS, prevErr, prevSweep })
	goos = "linux"
	var errOut bytes.Buffer
	stderr = &errOut
	swept := 0
	sweepJailMounts = func(string) (int, error) { swept++; return 0, nil }
	dir := t.TempDir()
	for _, bad := range []string{"--mode=bogus", "--vmm=bogus"} {
		_, err := run(t, "--vmm=fake", "--snapshot-dir="+dir, "--workspace-root="+dir, "--key=k", "-shared", bad, "--", "true")
		if err == nil {
			t.Fatalf("%s: run succeeded, want a flag refusal", bad)
		}
		if swept != 0 || errOut.Len() != 0 {
			t.Fatalf("%s: swept %d time(s), stderr %q, want no sweep and no warning before the refusal", bad, swept, errOut.String())
		}
	}
}
