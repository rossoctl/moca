//go:build unix

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// probeLauncher is the host fake (vmpool.FakeLauncher) with its restores and destroys
// counted, a restore that can be made to fail, a command that can be made to exit non-zero,
// and a command that can be made to block until the probe is cancelled.
type probeLauncher struct {
	*vmpool.FakeLauncher
	restoreErr error
	resumeErr  error         // when set, every VM's Resume fails with it
	runExit    int32         // when non-zero, every VM's command exits with it
	running    chan struct{} // when set, Run closes it and then waits for its context

	mu                  sync.Mutex
	restores, destroyed int
}

func newProbeLauncher() *probeLauncher { return &probeLauncher{FakeLauncher: vmpool.NewFakeLauncher()} }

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

func (v *probeVM) Resume(ctx context.Context) error {
	if v.lc.resumeErr != nil {
		return v.lc.resumeErr
	}
	return v.VM.Resume(ctx)
}

func (v *probeVM) Run(ctx context.Context, c vmpool.Command, out vmpool.Sink) (vmpool.Result, error) {
	if v.lc.running != nil {
		close(v.lc.running)
		<-ctx.Done()
		return vmpool.Result{}, ctx.Err()
	}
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

// fakeProbePool stands in for vmpool's pool where the test needs Probe or Close to fail.
type fakeProbePool struct{ probeErr, closeErr error }

func (p fakeProbePool) Probe(context.Context) error { return p.probeErr }
func (p fakeProbePool) Close() error                { return p.closeErr }

// probeCase is one probeRestore run's inputs. Zero values give the happy path: a fresh
// snapshot built on example.metal, a host that reports example.metal, the counting fake.
type probeCase struct {
	hostType string
	fromDMI  bool // the host type came from the DMI fallback, not a metadata service
	lc       *probeLauncher
	env      map[string]string // over SH_CHROOT_BASE and SH_PARENT_CGROUP
	man      func(*vmpool.Manifest)
	tamper   func(snap string)
	before   func(r *probeRun) // after the directories exist, before the probe
	signals  <-chan os.Signal
	pool     probePool // when set, newPool returns it instead of vmpool's pool
	launcher error     // when set, newLauncher fails with it
	poolErr  error     // when set, newPool fails with it
	tools    error     // when set, the host's preflight fails with it
}

type probeRun struct {
	code     int
	stderr   string
	snap     string
	base     string // SH_CHROOT_BASE
	cgRoot   string // the cgroup2 mount
	lc       *probeLauncher
	gotEnv   func(string) string // the environment newLauncher was given
	gotPerVM int64
	// cgroup.subtree_control of the probe slice and of the run, read when the launcher is built
	sliceCtl, runCtl string
}

// writeProbeSnapshot is writeCLISnapshot (example.metal, a 4096 MiB guest, no workspace_mb)
// with the manifest edited by edit before it is sealed.
func writeProbeSnapshot(t *testing.T, edit func(*vmpool.Manifest)) string {
	t.Helper()
	img := writeCLISnapshot(t)
	if edit == nil {
		return img
	}
	man, err := vmpool.LoadManifest(img)
	if err != nil {
		t.Fatal(err)
	}
	edit(&man)
	if err := man.Fill(img); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(man)
	p := filepath.Join(img, "manifest.json")
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0o444); err != nil {
		t.Fatal(err)
	}
	return img
}

func runProbeCase(t *testing.T, c probeCase) probeRun {
	t.Helper()
	if c.hostType == "" {
		c.hostType = "example.metal"
	}
	if c.lc == nil {
		c.lc = newProbeLauncher()
	}
	r := probeRun{snap: writeProbeSnapshot(t, c.man), base: t.TempDir(), cgRoot: t.TempDir(), lc: c.lc}
	seedCgroupTree(t, r.cgRoot, map[string]string{"sbx.slice": allControllers})
	if c.tamper != nil {
		c.tamper(r.snap)
	}
	if c.before != nil {
		c.before(&r)
	}
	kv := map[string]string{"SH_CHROOT_BASE": r.base, "SH_PARENT_CGROUP": "sbx.slice/sbx-w1.slice"}
	for k, v := range c.env {
		kv[k] = v
	}
	var stderr bytes.Buffer
	h := probeHost{
		newLauncher: func(get func(string) string, snapDir string, perVM int64) (vmpool.Launcher, error) {
			r.gotEnv, r.gotPerVM = get, perVM
			if snapDir != r.snap {
				t.Errorf("the launcher was built for %q, want the probed snapshot %q", snapDir, r.snap)
			}
			cg := filepath.Join(r.cgRoot, get("SH_PARENT_CGROUP"))
			s, _ := os.ReadFile(filepath.Join(filepath.Dir(cg), "cgroup.subtree_control"))
			rc, _ := os.ReadFile(filepath.Join(cg, "cgroup.subtree_control"))
			r.sliceCtl, r.runCtl = string(s), string(rc)
			if c.launcher != nil {
				return nil, c.launcher
			}
			return r.lc, nil
		},
		newPool: func(cfg vmpool.Config, lc vmpool.Launcher) (probePool, error) {
			if c.poolErr != nil {
				return nil, c.poolErr
			}
			if c.pool != nil {
				return c.pool, nil
			}
			p, err := vmpool.New(cfg, lc, vmpool.RealClock())
			if err != nil {
				return nil, err
			}
			return p, nil
		},
		detect:     func(context.Context) (string, bool) { return c.hostType, !c.fromDMI },
		preflight:  func(func(string) string) error { return c.tools },
		cgroupRoot: r.cgRoot,
		signals:    c.signals,
		stderr:     &stderr,
	}
	if h.signals == nil {
		h.signals = make(chan os.Signal) // never sent: no real signal handler in tests
	}
	r.code = probeRestore(r.snap, envOf(kv), h)
	r.stderr = stderr.String()
	return r
}

// allControllers is what a cgroup2 root lists in cgroup.controllers.
const allControllers = "cpuset cpu io memory hugetlb pids"

// seedCgroupTree lays out a scratch cgroup2 tree under root: the root lists and delegates every
// controller, and each rel in levels lists the controllers given and delegates none (an empty
// cgroup.subtree_control), as a slice systemd made before any of its children asked for one.
func seedCgroupTree(t *testing.T, root string, levels map[string]string) {
	t.Helper()
	files := map[string]string{
		filepath.Join(root, "cgroup.controllers"):     allControllers + "\n",
		filepath.Join(root, "cgroup.subtree_control"): allControllers + "\n",
	}
	for rel, ctl := range levels {
		files[filepath.Join(root, rel, "cgroup.controllers")] = ctl + "\n"
		files[filepath.Join(root, rel, "cgroup.subtree_control")] = ""
	}
	for p, b := range files {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(b), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// lastLine is the last non-empty stderr line: the one the host agent reports.
func lastLine(s string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	return lines[len(lines)-1]
}

// runsLeft lists the run-* entries under dir.
func runsLeft(t *testing.T, dir string) []string {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var names []string
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), probeRunPrefix) {
			names = append(names, e.Name())
		}
	}
	return names
}

func wantCode(t *testing.T, r probeRun, code int, lastHas string) {
	t.Helper()
	if r.code != code {
		t.Fatalf("exit %d, want %d; stderr:\n%s", r.code, code, r.stderr)
	}
	if l := lastLine(r.stderr); !strings.Contains(l, lastHas) {
		t.Errorf("last stderr line %q does not contain %q", l, lastHas)
	}
}

func TestProbeRestoreRunsOneExecAndDestroys(t *testing.T) {
	r := runProbeCase(t, probeCase{})
	wantCode(t, r, probeOK, "restored and ran `true`")
	if r.lc.restores != 1 || r.lc.destroyed != 1 || r.lc.LiveCount() != 0 {
		t.Errorf("restores=%d destroys=%d live=%d, want one restore, one destroy, none live",
			r.lc.restores, r.lc.destroyed, r.lc.LiveCount())
	}
	// The run's jails go in its own directory under <SH_CHROOT_BASE>/probe.
	if got := r.gotEnv("SH_CHROOT_BASE"); filepath.Dir(got) != filepath.Join(r.base, "probe") ||
		!strings.HasPrefix(filepath.Base(got), probeRunPrefix) {
		t.Errorf("launcher SH_CHROOT_BASE = %q, want a run-* directory in %s/probe", got, r.base)
	}
}

func TestProbeSliceFor(t *testing.T) {
	for parent, want := range map[string]string{
		"sbx.slice/sbx-w1.slice":                              "sbx.slice/sbx-probe.slice",
		"microvm.slice/microvm-vms.slice":                     "microvm.slice/microvm-probe.slice",
		"microvm.slice/microvm-tpl.slice/microvm-tpl-3.slice": "microvm.slice/microvm-tpl.slice/microvm-tpl-probe.slice",
		"sbx.slice": "sbx.slice/sbx-probe.slice",
	} {
		if got := probeSliceFor(parent); got != want {
			t.Errorf("probeSliceFor(%q) = %q, want %q", parent, got, want)
		}
	}
}

// C1: the probe's VM cgroups never go in a worker's slice, where a fresh cgroup pool's pool-0
// can be a live worker's: they go in a run cgroup of the probe slice, with memory delegated.
func TestProbeRestoreUsesACgroupOfItsOwn(t *testing.T) {
	r := runProbeCase(t, probeCase{})
	wantCode(t, r, probeOK, "restored")
	got := r.gotEnv("SH_PARENT_CGROUP")
	if filepath.Dir(got) != "sbx.slice/sbx-probe.slice" || !strings.HasPrefix(filepath.Base(got), probeRunPrefix) {
		t.Errorf("launcher SH_PARENT_CGROUP = %q, want a run-* cgroup in sbx.slice/sbx-probe.slice", got)
	}
	if filepath.Base(got) != filepath.Base(r.gotEnv("SH_CHROOT_BASE")) {
		t.Errorf("run cgroup %q and run directory %q are not named alike", got, r.gotEnv("SH_CHROOT_BASE"))
	}
	if r.sliceCtl != "+memory" || r.runCtl != "+memory" {
		t.Errorf("subtree_control: slice %q, run %q; want +memory on both", r.sliceCtl, r.runCtl)
	}
	if left := runsLeft(t, filepath.Join(r.cgRoot, "sbx.slice/sbx-probe.slice")); len(left) != 0 {
		t.Errorf("run cgroup(s) %v left after the probe", left)
	}
}

// readCtl is rel's cgroup.subtree_control in the scratch tree root ("" for the root's own).
func readCtl(t *testing.T, root, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, rel, "cgroup.subtree_control"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Review 5041694980: on a host where the probe slice's parent does not yet delegate memory (a
// copy-only host, whose first copy runs before any worker slice exists), the probe walks up to
// the first ancestor that has the memory controller and enables it on each level down to the
// probe slice's parent. It stops at that ancestor and never writes the cgroup root's.
func TestProbeRestoreDelegatesMemoryDownTheParentChain(t *testing.T) {
	const tpl = "microvm.slice/microvm-tpl.slice"
	for _, tc := range []struct {
		name   string
		parent string            // SH_PARENT_CGROUP
		levels map[string]string // over the default tree's sbx.slice
		want   map[string]string // rel -> its cgroup.subtree_control after the probe
	}{
		{
			name:   "sbx.slice not pre-delegated",
			parent: "sbx.slice/sbx-w1.slice",
			want:   map[string]string{"sbx.slice": "+memory"},
		},
		{
			name:   "one-segment parent",
			parent: "sbx.slice",
			want:   map[string]string{"sbx.slice": "+memory"},
		},
		{
			name:   "two levels without memory",
			parent: tpl + "/microvm-tpl-3.slice",
			levels: map[string]string{"microvm.slice": allControllers, tpl: "cpu pids"},
			want:   map[string]string{"microvm.slice": "+memory", tpl: "+memory"},
		},
		{
			name:   "stops at the first ancestor with memory",
			parent: tpl + "/microvm-tpl-3.slice",
			levels: map[string]string{"microvm.slice": allControllers, tpl: allControllers},
			want:   map[string]string{"microvm.slice": "", tpl: "+memory"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := runProbeCase(t, probeCase{
				env:    map[string]string{"SH_PARENT_CGROUP": tc.parent},
				before: func(r *probeRun) { seedCgroupTree(t, r.cgRoot, tc.levels) },
			})
			wantCode(t, r, probeOK, "restored")
			for rel, want := range tc.want {
				if got := readCtl(t, r.cgRoot, rel); got != want {
					t.Errorf("%s/cgroup.subtree_control = %q, want %q", rel, got, want)
				}
			}
			if got := readCtl(t, r.cgRoot, ""); got != allControllers+"\n" {
				t.Errorf("the cgroup root's subtree_control was written: %q", got)
			}
			if r.sliceCtl != "+memory" || r.runCtl != "+memory" {
				t.Errorf("subtree_control: slice %q, run %q; want +memory on both", r.sliceCtl, r.runCtl)
			}
		})
	}
}

// When no ancestor below the root has the memory controller, the probe would have to write the
// root's subtree_control: it refuses, as a host failure, and leaves the root alone.
func TestProbeRestoreNeverDelegatesFromTheCgroupRoot(t *testing.T) {
	r := runProbeCase(t, probeCase{before: func(r *probeRun) {
		seedCgroupTree(t, r.cgRoot, map[string]string{"sbx.slice": "cpu pids"})
	}})
	wantCode(t, r, probeHostFailed, "memory")
	if got := readCtl(t, r.cgRoot, ""); got != allControllers+"\n" {
		t.Errorf("the cgroup root's subtree_control was written: %q", got)
	}
	if got := readCtl(t, r.cgRoot, "sbx.slice"); got != "" {
		t.Errorf("sbx.slice/cgroup.subtree_control = %q, want it untouched", got)
	}
	if r.lc.restores != 0 {
		t.Errorf("restores=%d, want none", r.lc.restores)
	}
}

// I4, I5, M4, M6: nothing in the worker's environment reaches a live worker through the probe,
// and the copy is always hashed in full.
func TestProbeRestoreIgnoresWorkerSharedSettings(t *testing.T) {
	cache := filepath.Join(t.TempDir(), "cache.json")
	r := runProbeCase(t, probeCase{env: map[string]string{
		"MOCA_EGRESS_CONTROL_SOCK": "/run/moca-egress/control.sock",
		"SH_WORKSPACE_SHARED":      "1",
		"SH_VERIFY_CACHE":          "1",
		"SH_VERIFY_CACHE_PATH":     cache,
	}})
	wantCode(t, r, probeOK, "restored")
	for _, k := range []string{"MOCA_EGRESS_CONTROL_SOCK", "SH_WORKSPACE_SHARED", "SH_VERIFY_CACHE_PATH"} {
		if v := r.gotEnv(k); v != "" {
			t.Errorf("launcher saw %s=%q, want it blank", k, v)
		}
	}
	if r.gotEnv("SH_VERIFY_CACHE") != "0" {
		t.Errorf("launcher saw SH_VERIFY_CACHE=%q, want 0", r.gotEnv("SH_VERIFY_CACHE"))
	}
	if _, err := os.Stat(cache); !os.IsNotExist(err) {
		t.Errorf("the probe wrote the verify cache %s (err %v): a copy must be hashed in full", cache, err)
	}
}

// I1: the guest's RAM and workspace drive come from the manifest, not the environment.
func TestProbeRestoreSizesTheGuestFromTheManifest(t *testing.T) {
	env := map[string]string{"SH_GUEST_RAM_MB": "256", "SH_WORKSPACE_IMAGE_MB": "99999"}
	r := runProbeCase(t, probeCase{env: env, man: func(m *vmpool.Manifest) { m.WorkspaceMB = 512 }})
	wantCode(t, r, probeOK, "restored")
	if r.gotEnv("SH_GUEST_RAM_MB") != "4096" || r.gotEnv("SH_WORKSPACE_IMAGE_MB") != "512" {
		t.Errorf("launcher SH_GUEST_RAM_MB=%q SH_WORKSPACE_IMAGE_MB=%q, want the manifest's 4096 and 512",
			r.gotEnv("SH_GUEST_RAM_MB"), r.gotEnv("SH_WORKSPACE_IMAGE_MB"))
	}
	want, err := launcherVMBytes(vmpool.Config{VMM: vmpool.Firecracker, SnapshotDir: "/s", WorkspaceRoot: "/w",
		GuestRAMBytes: 4096 << 20, MaxRuns: 1, MaxCommittedBytes: 1})
	if err != nil || r.gotPerVM != want {
		t.Errorf("per-VM bound %d, want %d for the manifest's 4096 MiB guest (%v)", r.gotPerVM, want, err)
	}
	// A manifest from before workspace_mb: the legacy 2 GiB drive, whatever the env says.
	r = runProbeCase(t, probeCase{env: env})
	wantCode(t, r, probeOK, "restored")
	if r.gotEnv("SH_WORKSPACE_IMAGE_MB") != strconv.FormatInt(vmpool.LegacyWorkspaceImageMB, 10) {
		t.Errorf("legacy manifest: SH_WORKSPACE_IMAGE_MB=%q", r.gotEnv("SH_WORKSPACE_IMAGE_MB"))
	}
}

func TestProbeRestoreRefusesOtherInstanceType(t *testing.T) {
	r := runProbeCase(t, probeCase{hostType: "other.metal"})
	wantCode(t, r, probeOtherType, "other.metal")
	if !strings.Contains(lastLine(r.stderr), "example.metal") || r.lc.restores != 0 {
		t.Errorf("restores=%d, last line %q; want none and both types named", r.lc.restores, lastLine(r.stderr))
	}
	r = runProbeCase(t, probeCase{hostType: "other.metal", env: map[string]string{instanceTypeCheckOverrideEnv: "true"}})
	wantCode(t, r, probeOK, "restored")
}

// A type read from the DMI fallback is what a cloud host reads when its metadata service is
// slower than metadataTimeout: a mismatch on it is exit 6 (refused, retried), never 3 (barred for
// good).
func TestProbeRestoreDoesNotBarABuildOnTheDMIFallback(t *testing.T) {
	r := runProbeCase(t, probeCase{hostType: "Google Compute Engine", fromDMI: true})
	wantCode(t, r, probeTypeUnproven, "DMI product name")
	if !strings.Contains(lastLine(r.stderr), "example.metal") || r.lc.restores != 0 {
		t.Errorf("restores=%d, last line %q; want none and both types named", r.lc.restores, lastLine(r.stderr))
	}
	// A match read from the fallback (a bare-metal host, built on its like) restores as before.
	r = runProbeCase(t, probeCase{hostType: "example.metal", fromDMI: true})
	wantCode(t, r, probeOK, "restored")
}

// A failed load of the snapshot (the launcher marks it, vmpool.ErrSnapshotLoad) is the
// snapshot's: exit 4. Any other failed restore is the host's setup before the load (its cgroup,
// jail, workspace image, jailer or API socket) and says nothing about the snapshot: exit 5.
func TestProbeRestoreReportsAFailedRestore(t *testing.T) {
	lc := newProbeLauncher()
	lc.restoreErr = vmpool.MarkSnapshotLoad(errors.New("load snapshot: bad vmstate"))
	wantCode(t, runProbeCase(t, probeCase{lc: lc}), probeIncompatible, "bad vmstate")
	for _, setup := range []string{
		"firecracker: restore vm-1: workspace image: mkfs.ext4: No space left on device",
		"firecracker: restore vm-1: create jail: permission denied",
		"firecracker: restore vm-1: cgroup pool: cannot create pool-0",
		"firecracker: restore vm-1: start jailer: exec format error",
		"firecracker: restore vm-1: API socket never appeared: timed out",
	} {
		lc := newProbeLauncher()
		lc.restoreErr = errors.New(setup)
		r := runProbeCase(t, probeCase{lc: lc})
		wantCode(t, r, probeHostFailed, setup)
	}
}

// A failed resume follows the load's rule: Firecracker refusing it (the launcher marks it,
// vmpool.ErrSnapshotResume) is exit 4; a resume the VMM never answered (a VMM the host killed
// after the load) is exit 5, as a load with no answer is.
func TestProbeRestoreReportsAFailedResume(t *testing.T) {
	lc := newProbeLauncher()
	lc.resumeErr = vmpool.MarkSnapshotResume(errors.New("fcapi: PATCH /vm: Failed to resume vCPUs (status 400)"))
	wantCode(t, runProbeCase(t, probeCase{lc: lc}), probeIncompatible, "Failed to resume vCPUs")
	lc = newProbeLauncher()
	lc.resumeErr = errors.New("firecracker: resume vm-1: fcapi: PATCH /vm: EOF")
	wantCode(t, runProbeCase(t, probeCase{lc: lc}), probeHostFailed, "PATCH /vm: EOF")
}

func TestProbeRestoreReportsAFailedCommand(t *testing.T) {
	lc := newProbeLauncher()
	lc.runExit = 7
	r := runProbeCase(t, probeCase{lc: lc})
	wantCode(t, r, probeIncompatible, "exited 7")
	if r.lc.destroyed != 1 || r.lc.LiveCount() != 0 {
		t.Errorf("destroys=%d live=%d after a failed command, want the VM destroyed", r.lc.destroyed, r.lc.LiveCount())
	}
}

// Ruling A: what says nothing about the snapshot is 5, never 4.
func TestProbeRestoreHostFailuresAreNotIncompatible(t *testing.T) {
	t.Run("launcher", func(t *testing.T) {
		wantCode(t, runProbeCase(t, probeCase{launcher: errors.New("jailer binary not found")}),
			probeHostFailed, "jailer binary not found")
	})
	t.Run("jail base", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "not-a-dir")
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		wantCode(t, runProbeCase(t, probeCase{env: map[string]string{"SH_CHROOT_BASE": file}}), probeHostFailed, "probe base")
	})
	t.Run("pool", func(t *testing.T) {
		wantCode(t, runProbeCase(t, probeCase{poolErr: errors.New("hardlink across devices: EXDEV")}),
			probeHostFailed, "EXDEV")
	})
	t.Run("close after a passing probe", func(t *testing.T) {
		wantCode(t, runProbeCase(t, probeCase{pool: fakeProbePool{closeErr: errors.New("destroy: EBUSY")}}),
			probeHostFailed, "EBUSY")
	})
	t.Run("the snapshot's failure through the pool", func(t *testing.T) {
		err := fmt.Errorf("startup probe: guest did not answer: %w", vmpool.ErrProbeSnapshot)
		wantCode(t, runProbeCase(t, probeCase{pool: fakeProbePool{probeErr: err}}),
			probeIncompatible, "guest did not answer")
	})
	t.Run("an unmarked failure through the pool", func(t *testing.T) {
		wantCode(t, runProbeCase(t, probeCase{pool: fakeProbePool{probeErr: errors.New("startup probe: could not restore a VM: EIO")}}),
			probeHostFailed, "EIO")
	})
	t.Run("the probe's deadline", func(t *testing.T) {
		// A busy host's as much as a wedged guest's, so never the snapshot's.
		err := fmt.Errorf("startup probe: guest did not answer: context canceled (its deadline of 1m30s ran out): %w", vmpool.ErrProbeDeadline)
		wantCode(t, runProbeCase(t, probeCase{pool: fakeProbePool{probeErr: err}}),
			probeHostFailed, "deadline")
	})
	t.Run("cloud-hypervisor", func(t *testing.T) {
		wantCode(t, runProbeCase(t, probeCase{env: map[string]string{"SH_VMM": "cloud-hypervisor"}}),
			probeHostFailed, "firecracker VMM only")
	})
}

// The production launcher refuses what the worker refuses, the host fake above all (spec
// §3.5), and refuses it as a usage error: it says nothing about the snapshot.
func TestProbeRestoreRefusesAVMMTheWorkerRefuses(t *testing.T) {
	for _, vmm := range []string{"fake", "qemu"} {
		r := runProbeCase(t, probeCase{env: map[string]string{"SH_VMM": vmm}})
		wantCode(t, r, probeUnusable, "no host-execution fallback")
		if r.gotEnv != nil {
			t.Errorf("SH_VMM=%s: a launcher was built", vmm)
		}
	}
}

func TestProbeRestoreRefusesAnUnverifiedSnapshot(t *testing.T) {
	r := runProbeCase(t, probeCase{tamper: func(dir string) {
		p := filepath.Join(dir, "kernel")
		if err := os.Chmod(p, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("tampered-kernel"), 0o444); err != nil {
			t.Fatal(err)
		}
	}})
	wantCode(t, r, probeUnusable, "did not verify")
	if r.lc.restores != 0 || !strings.Contains(r.stderr, "kernel") {
		t.Errorf("restores=%d; stderr must name the drifted kernel:\n%s", r.lc.restores, r.stderr)
	}
}

func TestProbeRestoreRefusesAMissingManifest(t *testing.T) {
	r := runProbeCase(t, probeCase{tamper: func(dir string) {
		if err := os.Remove(filepath.Join(dir, "manifest.json")); err != nil {
			t.Fatal(err)
		}
	}})
	if r.code != probeUnusable || r.lc.restores != 0 {
		t.Errorf("exit %d with %d restore(s), want 2 and none", r.code, r.lc.restores)
	}
}

func TestProbeRestoreLeavesNoWorkspace(t *testing.T) {
	for _, tc := range []struct {
		name       string
		restoreErr error
	}{{"after a restore", nil}, {"after a failed restore", errors.New("restore failed")}} {
		t.Run(tc.name, func(t *testing.T) {
			lc := newProbeLauncher()
			lc.restoreErr = tc.restoreErr
			r := runProbeCase(t, probeCase{lc: lc})
			if r.lc.restores != 1 {
				t.Fatalf("restores=%d, want 1 (exit %d; stderr:\n%s)", r.lc.restores, r.code, r.stderr)
			}
			if left := runsLeft(t, filepath.Join(r.base, "probe")); len(left) != 0 {
				t.Errorf("the probe left %v under probe/", left)
			}
		})
	}
}

// I3: each run has its own directory, so two probes never share a vm-1 jail path.
func TestProbeRestoreRunsInADirectoryOfItsOwn(t *testing.T) {
	var dirs []string
	r := runProbeCase(t, probeCase{before: func(r *probeRun) {
		// A live probe's run: its lock is held, so the sweep must leave it alone.
		live := filepath.Join(r.base, "probe", "run-live")
		if err := os.MkdirAll(live, 0o755); err != nil {
			t.Fatal(err)
		}
		unlock, ok, err := lockProbeFile(filepath.Join(live, ".lock"), false)
		if err != nil || !ok {
			t.Fatalf("lock: %v %v", ok, err)
		}
		t.Cleanup(unlock)
	}})
	wantCode(t, r, probeOK, "restored")
	dirs = append(dirs, r.gotEnv("SH_CHROOT_BASE"))
	// A second probe on the same base gets a directory of its own, not the first one's again.
	again := runProbeCase(t, probeCase{before: func(r2 *probeRun) { r2.base = r.base }})
	wantCode(t, again, probeOK, "restored")
	if again.gotEnv("SH_CHROOT_BASE") == dirs[0] {
		t.Errorf("two probes ran in the same directory %s", dirs[0])
	}
	if got := runsLeft(t, filepath.Join(r.base, "probe")); len(got) != 1 || got[0] != "run-live" {
		t.Errorf("runs left %v, want the live run-live only", got)
	}
	if dirs[0] == filepath.Join(r.base, "probe", "run-live") {
		t.Errorf("the probe ran in a live probe's directory")
	}
}

// I3: a probe that died leaves its VM running and its run on disk; the next probe kills the VM
// and removes the run, its VM cgroups and its run cgroup.
func TestProbeRestoreSweepsADeadRun(t *testing.T) {
	var vmm *exec.Cmd
	var waited chan error
	r := runProbeCase(t, probeCase{before: func(r *probeRun) {
		jail := filepath.Join(r.base, "probe", "run-dead", "firecracker", "vm-1", "root")
		if err := os.MkdirAll(jail, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(r.base, "probe", "run-dead", ".lock"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		// The dead probe's "VMM": a process in its own group that runs until killed.
		vmm = exec.Command("cat")
		stdin, err := vmm.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = stdin.Close() })
		vmm.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := vmm.Start(); err != nil {
			t.Fatal(err)
		}
		waited = make(chan error, 1)
		go func() { waited <- vmm.Wait() }()
		cg := filepath.Join(r.cgRoot, "sbx.slice", "sbx-probe.slice", "run-dead", "pool-0")
		if err := os.MkdirAll(cg, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(cg, "cgroup.procs"), []byte(strconv.Itoa(vmm.Process.Pid)+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(filepath.Dir(cg), "cgroup.subtree_control"), []byte("+memory"), 0o644); err != nil {
			t.Fatal(err)
		}
	}})
	wantCode(t, r, probeOK, "restored")
	err := <-waited
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Errorf("the dead run's VMM ended with %v, want SIGKILL from the sweep", err)
	}
	if left := runsLeft(t, filepath.Join(r.base, "probe")); len(left) != 0 {
		t.Errorf("runs left %v, want the dead run removed", left)
	}
	if left := runsLeft(t, filepath.Join(r.cgRoot, "sbx.slice", "sbx-probe.slice")); len(left) != 0 {
		t.Errorf("run cgroups left %v, want the dead run's removed", left)
	}
	if !strings.Contains(r.stderr, "left by a probe that died") {
		t.Errorf("the sweep was not logged:\n%s", r.stderr)
	}
}

// I3: SIGTERM cancels the probe; its VM is destroyed and its run removed before it exits 5.
func TestProbeRestoreDestroysTheVMOnSIGTERM(t *testing.T) {
	lc := newProbeLauncher()
	lc.running = make(chan struct{})
	sigs := make(chan os.Signal, 1)
	go func() {
		<-lc.running
		sigs <- syscall.SIGTERM
	}()
	r := runProbeCase(t, probeCase{lc: lc, signals: sigs})
	wantCode(t, r, probeHostFailed, "interrupted by terminated")
	if r.lc.destroyed != 1 || r.lc.LiveCount() != 0 {
		t.Errorf("destroys=%d live=%d after SIGTERM, want the VM destroyed", r.lc.destroyed, r.lc.LiveCount())
	}
	if left := runsLeft(t, filepath.Join(r.base, "probe")); len(left) != 0 {
		t.Errorf("runs left %v after SIGTERM", left)
	}
}

func TestRunCLIProbeRestoreUsage(t *testing.T) {
	for _, args := range [][]string{
		{"-probe-restore"},
		{"-probe-restore", "/a", "extra"},
		{"-probe-restore", "/a", "-verify-snapshot", "/b"},
	} {
		var stderr bytes.Buffer
		if code := runCLI(args, envOf(nil), io.Discard, &stderr); code != 2 {
			t.Errorf("runCLI(%q) = %d, want 2", args, code)
		}
	}
}

// A host without a program the restore runs (found live: a missing jailer or mkfs.ext4 failed
// the restore, exit 4, which the agent would bar the build for) is exit 5, before any run
// directory, cgroup or launcher exists.
func TestProbeRestoreAMissingToolIsAHostFailure(t *testing.T) {
	r := runProbeCase(t, probeCase{tools: errors.New("no jailer at /nonexistent (SH_JAILER_BIN)")})
	if r.code != probeHostFailed {
		t.Fatalf("exit %d, want %d; stderr: %s", r.code, probeHostFailed, r.stderr)
	}
	if !strings.Contains(lastLine(r.stderr), "no jailer at /nonexistent") {
		t.Fatalf("last line %q does not name the missing tool", lastLine(r.stderr))
	}
	if r.gotEnv != nil {
		t.Fatal("the launcher was built after a failed preflight")
	}
	if ents, _ := os.ReadDir(filepath.Join(r.base, probeChrootDir)); len(ents) != 0 {
		t.Fatalf("the probe made %d entries under its base after a failed preflight", len(ents))
	}
}

func TestProbeToolsNamesWhatIsMissing(t *testing.T) {
	dir := t.TempDir()
	exe := func(name string, mode os.FileMode) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), mode); err != nil {
			t.Fatal(err)
		}
		return p
	}
	jailer, fc := exe("jailer", 0o755), exe("firecracker", 0o755)
	exe("mkfs.ext4", 0o755)
	prevKVM := kvmDevice
	kvmDevice = exe("kvm", 0o600)
	t.Cleanup(func() { kvmDevice = prevKVM })
	t.Setenv("PATH", dir)
	ok := envOf(map[string]string{"SH_JAILER_BIN": jailer, "SH_FIRECRACKER_BIN": fc})
	if err := probeTools(ok); err != nil {
		t.Fatalf("all tools present: %v", err)
	}
	for name, get := range map[string]func(string) string{
		"no jailer":            envOf(map[string]string{"SH_JAILER_BIN": filepath.Join(dir, "gone"), "SH_FIRECRACKER_BIN": fc}),
		"firecracker not exec": envOf(map[string]string{"SH_JAILER_BIN": jailer, "SH_FIRECRACKER_BIN": exe("fc-noexec", 0o644)}),
	} {
		if err := probeTools(get); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	// Firecracker opens /dev/kvm only at the load, whose failure would read as the snapshot's.
	kvmDevice = filepath.Join(dir, "no-kvm")
	if err := probeTools(ok); err == nil || !strings.Contains(err.Error(), kvmDevice) || !strings.Contains(err.Error(), "read-write") {
		t.Errorf("no /dev/kvm: err = %v, want one naming it", err)
	}
	kvmDevice = filepath.Join(dir, "kvm")
	t.Setenv("PATH", t.TempDir())
	if err := probeTools(ok); err == nil || !strings.Contains(err.Error(), "mkfs.ext4") {
		t.Errorf("no mkfs.ext4 on PATH: err = %v, want one naming mkfs.ext4", err)
	}
}
