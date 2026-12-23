package vmpool

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// sharedStartupPool is startupPool with SharedWorkspaces set as given: New then sees what
// a previous process (or another host) left under root.
func sharedStartupPool(t *testing.T, root string, shared bool) Pool {
	t.Helper()
	lc := newFakeLauncher()
	cfg := Config{
		VMM:               lc.Kind(),
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     root,
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
		SharedWorkspaces:  shared,
	}
	p, err := New(cfg, lc, newFakeClock())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p
}

// leftOpenLease writes key's state file with a lease open, as a worker that died with it
// left it, and returns the file's bytes.
func leftOpenLease(t *testing.T, root, key string) []byte {
	t.Helper()
	s := leaseState{Mode: ModeLease, Epoch: 1, Known: true,
		Open: &openLease{VMID: "vm-prev", Mode: ModeLease, Started: startupClockNow.Add(-time.Minute)}}
	if err := saveLeaseState(root, key, s); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(leaseStatePath(root, key))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func bootMarkerPath(root string) string { return filepath.Join(root, leaseStateDir, leaseBootMarker) }

func requireAbsent(t *testing.T, path, why string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s: %s: Lstat err = %v, want not-exist", why, path, err)
	}
}

func requireWorkerRestartEnd(t *testing.T, root, key string) {
	t.Helper()
	s := loadLeaseState(root, key)
	if s.Open != nil || s.Pending == nil || s.Pending.Reason != LeaseEndWorkerRestart {
		t.Fatalf("state for %q = %+v, want the open lease ended worker_restart", key, s)
	}
}

// Spec §6.3: a shared-mode worker writes nothing under the shared root before it has
// attached. New leaves the open lease, the old workspace and the boot marker as it found
// them.
func TestSharedPoolWritesNothingBeforeAdopt(t *testing.T) {
	root := t.TempDir()
	state := leftOpenLease(t, root, "k")
	dir := leftWorkspace(t, root, "sess-old", startupClockNow.Add(-2*time.Hour))
	sharedStartupPool(t, root, true)
	got, err := os.ReadFile(leaseStatePath(root, "k"))
	if err != nil || !bytes.Equal(got, state) {
		t.Fatalf("state file after New = %q (err %v), want it unchanged: %q", got, err, state)
	}
	requireExists(t, filepath.Join(dir, "workspace.img"), "New swept a workspace before Adopt")
	requireAbsent(t, bootMarkerPath(root), "New wrote the boot marker before Adopt")
}

// Before Adopt, an Exec and a Release are refused not-attached; the Exec is counted as a
// refusal, as every Exec refusal is. After Adopt the same Exec runs.
func TestSharedPoolRefusesExecBeforeAdopt(t *testing.T) {
	root := t.TempDir()
	p := sharedStartupPool(t, root, true)
	e := Exec{ReqID: 1, Command: "echo hi", TimeoutS: 5}
	_, err := p.Exec(context.Background(), "sess-a", e, &capturingSink{})
	if ReasonOf(err) != RefuseNotAttached || !strings.Contains(err.Error(), "not-attached") {
		t.Fatalf("Exec before Adopt: err = %v, want a not-attached refusal", err)
	}
	if n := p.Stats().Refusals[RefuseNotAttached]; n != 1 {
		t.Fatalf("Refusals[not-attached] = %d, want 1", n)
	}
	if _, err := p.Release(context.Background(), "sess-a"); ReasonOf(err) != RefuseNotAttached {
		t.Fatalf("Release before Adopt: err = %v, want a not-attached refusal", err)
	}
	requireAbsent(t, filepath.Join(root, "sess-a"), "a refused Exec created its workspace")
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	if _, err := p.Exec(context.Background(), "sess-a", e, &capturingSink{}); err != nil {
		t.Fatalf("Exec after Adopt: %v", err)
	}
	if _, err := p.Release(context.Background(), "sess-a"); err != nil {
		t.Fatalf("Release after Adopt: %v", err)
	}
}

// Adopt performs New's three start-up writes, once: a second Adopt changes nothing, so a
// lease opened since is not reported as a restart.
func TestAdoptRunsStartupWritesOnce(t *testing.T) {
	root := t.TempDir()
	leftOpenLease(t, root, "k")
	dir := leftWorkspace(t, root, "sess-old", startupClockNow.Add(-2*time.Hour))
	p := sharedStartupPool(t, root, true)
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	requireWorkerRestartEnd(t, root, "k")
	requireAbsent(t, dir, "Adopt did not detach the old workspace")
	requireExists(t, bootMarkerPath(root), "Adopt did not write the boot marker")
	if n := p.Stats().LeaseEnds[LeaseEndWorkerRestart]; n != 1 {
		t.Fatalf("LeaseEnds[worker_restart] = %d, want 1", n)
	}

	fresh := leftOpenLease(t, root, "k2")
	if err := p.Adopt(); err != nil {
		t.Fatalf("second Adopt: %v", err)
	}
	got, err := os.ReadFile(leaseStatePath(root, "k2"))
	if err != nil || !bytes.Equal(got, fresh) {
		t.Fatalf("a lease opened after the first Adopt was rewritten by the second: %q (err %v), want %q", got, err, fresh)
	}
	if n := p.Stats().LeaseEnds[LeaseEndWorkerRestart]; n != 1 {
		t.Fatalf("LeaseEnds[worker_restart] after a second Adopt = %d, want 1", n)
	}
}

// Shared mode is Firecracker's: its workspace is one image file the worker fsyncs. Cloud
// Hypervisor shares the directory itself, so the start fails, naming the setting.
func TestSharedModeRefusesCloudHypervisor(t *testing.T) {
	lc := &chvShapeLauncher{fakeLauncher: newFakeLauncher(), uid: 1000, gid: 1000}
	cfg := Config{
		VMM:               CloudHypervisor,
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     t.TempDir(),
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
		SharedWorkspaces:  true,
	}
	p, err := New(cfg, lc, newFakeClock())
	if err == nil {
		_ = p.Close()
		t.Fatal("New: nil error, want a refusal of shared mode on Cloud Hypervisor")
	}
	if !strings.Contains(err.Error(), "SH_WORKSPACE_SHARED") {
		t.Fatalf("New: err = %v, want it to name SH_WORKSPACE_SHARED", err)
	}
}

// Without the flag nothing changes: New performs the three writes, an Exec runs without
// Adopt, and Adopt is a no-op.
func TestUnsharedPoolUnchanged(t *testing.T) {
	root := t.TempDir()
	leftOpenLease(t, root, "k")
	dir := leftWorkspace(t, root, "sess-old", startupClockNow.Add(-2*time.Hour))
	p := sharedStartupPool(t, root, false)
	requireWorkerRestartEnd(t, root, "k")
	requireAbsent(t, dir, "New did not detach the old workspace")
	requireExists(t, bootMarkerPath(root), "New did not write the boot marker")
	if _, err := p.Exec(context.Background(), "sess-a", Exec{ReqID: 1, Command: "echo hi", TimeoutS: 5}, &capturingSink{}); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	fresh := leftOpenLease(t, root, "k2")
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	if got, _ := os.ReadFile(leaseStatePath(root, "k2")); !bytes.Equal(got, fresh) {
		t.Fatalf("Adopt without shared mode rewrote a state file: %q, want %q", got, fresh)
	}
}

// The storage probe (Task 6) writes .probe-<host> under the shared root; Adopt's startup
// sweep must leave it, however old.
func TestStartupSweepLeavesProbeFile(t *testing.T) {
	root := t.TempDir()
	probe := filepath.Join(root, ".probe-host1")
	if err := os.WriteFile(probe, []byte("probe"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := startupClockNow.Add(-2 * time.Hour)
	if err := os.Chtimes(probe, old, old); err != nil {
		t.Fatal(err)
	}
	p := sharedStartupPool(t, root, true)
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	requireExists(t, probe, "Adopt's startup sweep removed the probe file")
}

// sharedLeasePool is leasePoolOn in shared mode: a lease-capable pool over root, not yet
// adopted.
func sharedLeasePool(t *testing.T, root string) *pool {
	t.Helper()
	plentyOfHostMemory(t)
	lc := newLeaseLauncher()
	p, err := New(Config{
		VMM:               lc.Kind(),
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     root,
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
		ManifestFeatures:  []string{FeatureLeaseV1},
		SharedWorkspaces:  true,
	}, lc, newFakeClock())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p.(*pool)
}

// leftPendingEvent writes key's state file holding an unacknowledged lease end, as the
// host that owns the root may have left it, and returns the event and the file's bytes.
func leftPendingEvent(t *testing.T, root, key string) (LeaseEvent, []byte) {
	t.Helper()
	ev := LeaseEvent{State: leaseEventEnd, Reason: LeaseEndIdle, At: leaseEventAt(startupClockNow.Add(-time.Minute)), Mode: ModeLease}
	if err := saveLeaseState(root, key, leaseState{Mode: ModeLease, Epoch: 1, Known: true, Pending: &ev}); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(leaseStatePath(root, key))
	if err != nil {
		t.Fatal(err)
	}
	return ev, b
}

func requireFileBytes(t *testing.T, path string, want []byte, why string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("%s: %s = %q (err %v), want %q", why, path, got, err, want)
	}
}

// A relay's SET_MODE before Adopt (an old relay sends no welcome, so frames can come in
// the welcome window) would save the key's state file on the shared root: refused
// not-attached, the file untouched.
func TestSharedPoolRefusesSetModeBeforeAdopt(t *testing.T) {
	root := t.TempDir()
	state := leftOpenLease(t, root, "k")
	p := sharedLeasePool(t, root)
	if _, err := p.SetMode("k", ModeLease, 2); ReasonOf(err) != RefuseNotAttached {
		t.Fatalf("SetMode before Adopt: err = %v, want a not-attached refusal", err)
	}
	requireFileBytes(t, leaseStatePath(root, "k"), state, "SetMode before Adopt wrote the state file")
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	if _, err := p.SetMode("k", ModeLease, 2); err != nil {
		t.Fatalf("SetMode after Adopt: %v", err)
	}
}

// AckLeaseEvent before Adopt would save (or remove) the state file of a key another host
// may own: it does nothing.
func TestSharedPoolIgnoresAckBeforeAdopt(t *testing.T) {
	root := t.TempDir()
	ev, state := leftPendingEvent(t, root, "k")
	p := sharedLeasePool(t, root)
	p.AckLeaseEvent("k", ev.At)
	requireFileBytes(t, leaseStatePath(root, "k"), state, "AckLeaseEvent before Adopt wrote the state file")
}

// A lease-mode Exec refused not-attached delivers no lease event: the pending one is
// another host's until this worker has adopted the root, and delivering it would
// acknowledge it there.
func TestRunnerDeliversNoLeaseEventBeforeAdopt(t *testing.T) {
	root := t.TempDir()
	_, state := leftPendingEvent(t, root, "k")
	p := sharedLeasePool(t, root)
	sink := newLeaseSink()
	_, err := Runner{Pool: p}.Run(t.Context(), wexec.Spec{ReqID: 1, Command: "true", TimeoutS: 30, WorkspaceKey: "k",
		Mode: ModeLease.String(), ModeEpoch: 1}, sink)
	if err == nil || !strings.HasPrefix(err.Error(), "worker_starting: ") {
		t.Fatalf("Run before Adopt: err = %v, want a not-attached refusal (worker_starting: on the wire)", err)
	}
	if got := sink.got(); len(got) != 0 {
		t.Fatalf("lease events delivered before Adopt = %v, want none", got)
	}
	requireFileBytes(t, leaseStatePath(root, "k"), state, "a refused lease Exec wrote the state file")
}

// A Close that starts while Adopt is between its closed check and its writes does not
// return before those writes are done: nothing is written under the root after Close.
func TestCloseWaitsForAnAdoptInProgress(t *testing.T) {
	root := t.TempDir()
	p := sharedStartupPool(t, root, true).(*pool)
	closed := make(chan error, 1)
	afterAdoptCheck = func() {
		afterAdoptCheck = nil
		go func() { closed <- p.Close() }()
		testwait.PollUntil(t, "Close to wait for Adopt, or return", func() bool {
			return testwait.LockingIn("(*pool).lockOutAdopt") == 1 || len(closed) == 1
		})
		if len(closed) == 1 {
			t.Error("Close returned while Adopt had its writes still to do")
		}
	}
	t.Cleanup(func() { afterAdoptCheck = nil })
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	if err := testwait.Recv(t, closed, "Close to return"); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := p.Adopt(); !errors.Is(err, ErrClosed) {
		t.Fatalf("Adopt after Close: err = %v, want ErrClosed", err)
	}
}
