package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// probeLauncher is the host fake (vmpool.FakeLauncher) with its restores and destroys
// counted, and a restore that can be made to fail.
type probeLauncher struct {
	*vmpool.FakeLauncher
	restoreErr error
	runExit    int32 // when non-zero, every VM's command exits with it

	mu                  sync.Mutex
	restores, destroyed int
}

func (l *probeLauncher) Restore(ctx context.Context, req vmpool.RestoreRequest) (vmpool.VM, error) {
	l.mu.Lock()
	l.restores++
	l.mu.Unlock()
	if l.restoreErr != nil {
		return nil, l.restoreErr
	}
	vm, err := l.FakeLauncher.Restore(ctx, req)
	if err != nil {
		return nil, err
	}
	return &probeVM{VM: vm, lc: l}, nil
}

type probeVM struct {
	vmpool.VM
	lc *probeLauncher
}

func (v *probeVM) Run(ctx context.Context, c vmpool.Command, out vmpool.Sink) (vmpool.Result, error) {
	res, err := v.VM.Run(ctx, c, out)
	if err == nil && v.lc.runExit != 0 {
		res.ExitCode = v.lc.runExit
	}
	return res, err
}

func (v *probeVM) Destroy() error {
	v.lc.mu.Lock()
	v.lc.destroyed++
	v.lc.mu.Unlock()
	return v.VM.Destroy()
}

type probeRun struct {
	code    int
	stderr  string
	base    string // SH_CHROOT_BASE
	lc      *probeLauncher
	gotEnv  func(string) string // the environment newLauncher was given
	gotSnap string
}

// runProbe runs probeRestore over a fresh snapshot (writeCLISnapshot's, built on
// example.metal) on a host that reports hostType. tamper, when set, changes the
// snapshot before the probe.
func runProbe(t *testing.T, hostType string, restoreErr error, tamper func(dir string)) probeRun {
	t.Helper()
	return runProbeWith(t, hostType, &probeLauncher{FakeLauncher: vmpool.NewFakeLauncher(), restoreErr: restoreErr}, tamper)
}

func runProbeWith(t *testing.T, hostType string, lc *probeLauncher, tamper func(dir string)) probeRun {
	t.Helper()
	snap := writeCLISnapshot(t)
	if tamper != nil {
		tamper(snap)
	}
	r := probeRun{base: t.TempDir(), lc: lc}
	get := envOf(map[string]string{"SH_CHROOT_BASE": r.base, "SH_VERIFY_CACHE": "0"})
	var stderr bytes.Buffer
	r.code = probeRestore(snap, get, func(get func(string) string, snapDir string, _ int64) (vmpool.Launcher, error) {
		r.gotEnv, r.gotSnap = get, snapDir
		return r.lc, nil
	}, func(context.Context) string { return hostType }, &stderr)
	r.stderr = stderr.String()
	if r.gotSnap != "" && r.gotSnap != snap {
		t.Errorf("the launcher was built for %q, want the probed snapshot %q", r.gotSnap, snap)
	}
	return r
}

// lastLine is the last non-empty stderr line: the one the host agent reports.
func lastLine(s string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	return lines[len(lines)-1]
}

func TestProbeRestoreRunsOneExecAndDestroys(t *testing.T) {
	r := runProbe(t, "example.metal", nil, nil)
	if r.code != 0 {
		t.Fatalf("exit %d, want 0; stderr:\n%s", r.code, r.stderr)
	}
	if r.lc.restores != 1 || r.lc.destroyed != 1 {
		t.Errorf("restores=%d destroys=%d, want one of each", r.lc.restores, r.lc.destroyed)
	}
	if n := r.lc.LiveCount(); n != 0 {
		t.Errorf("%d VM(s) still live after the probe", n)
	}
	// The probe's jails go under <SH_CHROOT_BASE>/probe, never beside the worker's own.
	if got, want := r.gotEnv("SH_CHROOT_BASE"), filepath.Join(r.base, "probe"); got != want {
		t.Errorf("launcher SH_CHROOT_BASE = %q, want %q", got, want)
	}
	if fi, err := os.Stat(filepath.Join(r.base, "probe")); err != nil || !fi.IsDir() {
		t.Errorf("probe/ was not created under SH_CHROOT_BASE: %v", err)
	}
	if r.gotEnv("SH_VERIFY_CACHE") != "0" {
		t.Errorf("the launcher did not see the rest of the worker's environment")
	}
}

func TestProbeRestoreRefusesOtherInstanceType(t *testing.T) {
	r := runProbe(t, "other.metal", nil, nil)
	if r.code != 3 {
		t.Fatalf("exit %d, want 3; stderr:\n%s", r.code, r.stderr)
	}
	if r.lc.restores != 0 {
		t.Errorf("%d restore(s) on a host of another instance type", r.lc.restores)
	}
	if l := lastLine(r.stderr); !strings.Contains(l, "example.metal") || !strings.Contains(l, "other.metal") {
		t.Errorf("last stderr line does not name both instance types: %q", l)
	}
}

func TestProbeRestoreReportsAFailedRestore(t *testing.T) {
	r := runProbe(t, "example.metal", errors.New("jailer: no /dev/kvm"), nil)
	if r.code != 4 {
		t.Fatalf("exit %d, want 4; stderr:\n%s", r.code, r.stderr)
	}
	if l := lastLine(r.stderr); !strings.Contains(l, "no /dev/kvm") {
		t.Errorf("last stderr line does not name the restore failure: %q", l)
	}
}

func TestProbeRestoreReportsAFailedCommand(t *testing.T) {
	r := runProbeWith(t, "example.metal", &probeLauncher{FakeLauncher: vmpool.NewFakeLauncher(), runExit: 7}, nil)
	if r.code != 4 {
		t.Fatalf("exit %d, want 4; stderr:\n%s", r.code, r.stderr)
	}
	if l := lastLine(r.stderr); !strings.Contains(l, "exited 7") {
		t.Errorf("last stderr line does not name the command's exit: %q", l)
	}
	if r.lc.destroyed != 1 || r.lc.LiveCount() != 0 {
		t.Errorf("destroys=%d live=%d after a failed command, want the VM destroyed", r.lc.destroyed, r.lc.LiveCount())
	}
}

// A launcher that cannot be built on this host (no jailer, say) is a failed restore too.
func TestProbeRestoreReportsALauncherItCannotBuild(t *testing.T) {
	snap := writeCLISnapshot(t)
	var stderr bytes.Buffer
	code := probeRestore(snap, envOf(map[string]string{"SH_CHROOT_BASE": t.TempDir(), "SH_VERIFY_CACHE": "0"}),
		func(func(string) string, string, int64) (vmpool.Launcher, error) {
			return nil, errors.New("jailer binary not found")
		}, func(context.Context) string { return "example.metal" }, &stderr)
	if code != 4 || !strings.Contains(lastLine(stderr.String()), "jailer binary not found") {
		t.Errorf("exit %d, last line %q; want 4 naming the launcher error", code, lastLine(stderr.String()))
	}
}

func TestProbeRestoreRefusesAnUnverifiedSnapshot(t *testing.T) {
	r := runProbe(t, "example.metal", nil, func(dir string) {
		p := filepath.Join(dir, "kernel")
		if err := os.Chmod(p, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("tampered-kernel"), 0o444); err != nil {
			t.Fatal(err)
		}
	})
	if r.code != 2 {
		t.Fatalf("exit %d, want 2; stderr:\n%s", r.code, r.stderr)
	}
	if r.lc.restores != 0 {
		t.Errorf("%d restore(s) from a snapshot that failed verification", r.lc.restores)
	}
	if l := lastLine(r.stderr); !strings.Contains(l, "kernel") {
		t.Errorf("last stderr line does not name the drifted file: %q", l)
	}
}

func TestProbeRestoreRefusesAMissingManifest(t *testing.T) {
	r := runProbe(t, "example.metal", nil, func(dir string) {
		if err := os.Remove(filepath.Join(dir, "manifest.json")); err != nil {
			t.Fatal(err)
		}
	})
	if r.code != 2 || r.lc.restores != 0 {
		t.Errorf("exit %d with %d restore(s), want 2 and none", r.code, r.lc.restores)
	}
}

func TestProbeRestoreLeavesNoWorkspace(t *testing.T) {
	for _, tc := range []struct {
		name       string
		restoreErr error
	}{{"after a restore", nil}, {"after a failed restore", errors.New("restore failed")}} {
		t.Run(tc.name, func(t *testing.T) {
			r := runProbe(t, "example.metal", tc.restoreErr, nil)
			if r.lc.restores != 1 {
				t.Fatalf("restores=%d, want 1 (exit %d; stderr:\n%s)", r.lc.restores, r.code, r.stderr)
			}
			left, err := os.ReadDir(filepath.Join(r.base, "probe"))
			if err != nil {
				t.Fatal(err)
			}
			if len(left) != 0 {
				names := make([]string, len(left))
				for i, e := range left {
					names[i] = e.Name()
				}
				t.Errorf("the probe left %v under probe/", names)
			}
		})
	}
}

func TestRunCLIProbeRestoreUsage(t *testing.T) {
	for _, args := range [][]string{
		{"-probe-restore"},
		{"-probe-restore", "/a", "extra"},
		{"-probe-restore", "/a", "-verify-snapshot", "/b"},
	} {
		var stderr bytes.Buffer
		if code := runCLI(args, envOf(nil), &stderr); code != 2 {
			t.Errorf("runCLI(%q) = %d, want 2", args, code)
		}
	}
}

// The production launcher refuses what the worker refuses, the host fake above all (spec
// §3.5), and refuses it as a usage error: it says nothing about the snapshot.
func TestProbeRestoreRefusesAVMMTheWorkerRefuses(t *testing.T) {
	for _, vmm := range []string{"fake", "qemu"} {
		snap := writeCLISnapshot(t)
		var stderr bytes.Buffer
		code := probeRestore(snap, envOf(map[string]string{"SH_VMM": vmm, "SH_CHROOT_BASE": t.TempDir(), "SH_VERIFY_CACHE": "0"}),
			probeLauncherFor, func(context.Context) string { return "example.metal" }, &stderr)
		if code != 2 {
			t.Errorf("SH_VMM=%s: exit %d, want 2; stderr:\n%s", vmm, code, stderr.String())
		}
	}
}
