package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// Exit codes of -probe-restore. The host agent turns probeIncompatible into a build that is
// never placed on this host again, so it is kept for one meaning only: this snapshot was
// asked to restore here, and Firecracker refused its load or its resume, or its `true` failed
// (vmpool's ErrProbeSnapshot). Anything that says nothing about the snapshot (the host's own
// setup before the load, a load or resume the VMM never answered, the probe's deadline, an
// interrupted probe) is probeHostFailed, which the agent retries.
const (
	probeOK           = 0
	probeUnusable     = 2 // usage, or a snapshot that fails verification or its own workspace check
	probeOtherType    = 3 // the manifest's instance_type is not this host's, read from a metadata service
	probeIncompatible = 4 // Firecracker refused the snapshot's load or resume, or its `true` failed
	probeHostFailed   = 5 // the probe could not run on this host
	// probeTypeUnproven: another instance type, but this host's read from the DMI fallback, which a
	// cloud host with a slow metadata service also reads. Not proven, so never a bar (3), and not a
	// failure of this run (5) either: the host agent reports it `refused`, which no host's pending
	// disk counts while it waits to be retried.
	probeTypeUnproven = 6
)

// kvmDevice is the device a Firecracker restore opens; a variable so a test can point the
// preflight elsewhere.
var kvmDevice = "/dev/kvm"

// probeChrootDir is the subdirectory of SH_CHROOT_BASE the probe works under. Each run has its
// own directory there (run-*), holding its jails and its workspace root, so a probe never
// builds, inventories or removes a jail of a worker's, nor reuses another probe's vm-1 path.
const probeChrootDir = "probe"

// probeRunPrefix names one run's directory under probe/ and its cgroup under the probe slice.
const probeRunPrefix = "run-"

// probePool is what the probe uses of a vmpool.Pool: its start-up probe and its Close.
type probePool interface {
	Probe(ctx context.Context) error
	Close() error
}

// probeHost is what probeRestore takes from the host: seams, all of them, so the tests need
// neither KVM, cgroupfs, IMDS nor signals. productionProbeHost fills them for runCLI.
type probeHost struct {
	newLauncher func(get func(string) string, snapDir string, perVMBytes int64) (vmpool.Launcher, error)
	newPool     func(cfg vmpool.Config, lc vmpool.Launcher) (probePool, error)
	// detect is this host's instance type, and whether a metadata service gave it
	// (hostInstanceType).
	detect func(context.Context) (string, bool)
	// preflight checks the host has what a restore runs (probeTools); nil checks nothing.
	preflight  func(get func(string) string) error
	cgroupRoot string           // the cgroup2 mount; "" = vmpool.Cgroup2Root
	signals    <-chan os.Signal // a receive cancels the probe; nil = SIGINT and SIGTERM
	stderr     io.Writer
}

func productionProbeHost(stderr io.Writer) probeHost {
	return probeHost{
		newLauncher: func(get func(string) string, snapDir string, perVMBytes int64) (vmpool.Launcher, error) {
			return launcherFor(vmpool.VMMKind(env(get, "SH_VMM", string(vmpool.Firecracker))), get, snapDir, perVMBytes)
		},
		newPool: func(cfg vmpool.Config, lc vmpool.Launcher) (probePool, error) {
			p, err := vmpool.New(cfg, lc, vmpool.RealClock())
			if err != nil {
				return nil, err
			}
			return p, nil
		},
		detect:    hostInstanceType,
		preflight: probeTools,
		stderr:    stderr,
	}
}

// probeTools checks, before the probe touches anything, that this host has the programs a
// Firecracker restore runs: the jailer and Firecracker binaries the launcher would pick
// (SH_JAILER_BIN and SH_FIRECRACKER_BIN, else on PATH, else /usr/bin, the launcher's own
// order), and mkfs.ext4 for the workspace image; and that /dev/kvm opens read-write.
// Firecracker opens /dev/kvm only when it loads the snapshot, so without this a host whose
// /dev/kvm is gone or refused (the kvm module not loaded, a permission change) would fail
// the load, which reads as the snapshot's own failure (exit 4, twice: incompatible for good).
// A missing program or device says nothing about the snapshot: it is this host's, exit 5,
// and the copy is retried once the host is fixed.
func probeTools(get func(string) string) error {
	for _, b := range []struct{ env, name, fallback string }{
		{"SH_JAILER_BIN", "jailer", "/usr/bin/jailer"},
		{"SH_FIRECRACKER_BIN", "firecracker", "/usr/bin/firecracker"},
	} {
		path := get(b.env)
		if path == "" {
			if p, err := exec.LookPath(b.name); err == nil {
				path = p
			} else {
				path = b.fallback
			}
		}
		st, err := os.Stat(path)
		if err != nil {
			return fmt.Errorf("no %s at %s (%s): %v", b.name, path, b.env, err)
		}
		if !st.Mode().IsRegular() || st.Mode().Perm()&0o111 == 0 {
			return fmt.Errorf("%s at %s (%s) is not an executable file", b.name, path, b.env)
		}
	}
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		return fmt.Errorf("no mkfs.ext4 on PATH, which the workspace image needs: %v", err)
	}
	f, err := os.OpenFile(kvmDevice, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("cannot open %s read-write, which the restore needs: %v", kvmDevice, err)
	}
	_ = f.Close()
	return nil
}

// overlay is get with the keys of set answered from set instead.
func overlay(get func(string) string, set map[string]string) func(string) string {
	return func(k string) string {
		if v, ok := set[k]; ok {
			return v
		}
		return get(k)
	}
}

// probeSliceFor is the cgroup the probe's runs go under, given the workers' SH_PARENT_CGROUP:
// a sibling slice named after their common parent, sbx.slice/sbx-<id>.slice giving
// sbx.slice/sbx-probe.slice and microvm.slice/microvm-vms.slice giving
// microvm.slice/microvm-probe.slice. A sibling because SH_PARENT_CGROUP is slice-relative and
// systemd spells a dashed slice under the slice its prefix names, and because the parent is
// where the memory controller is delegated to the workers' slices (startProbeRun delegates it
// there itself when no worker slice has yet, as on a copy-only host). A one-segment
// parent (sbx.slice) gets the probe slice as its child. Never the worker's own slice: there a
// fresh cgroup pool mints pool-0, which a live worker can hold, and would rewrite its
// memory.max and move a second guest into it.
func probeSliceFor(parent string) string {
	dir := filepath.Dir(parent)
	if dir == "." {
		dir = parent
	}
	return filepath.Join(dir, strings.TrimSuffix(filepath.Base(dir), ".slice")+"-probe.slice")
}

// probeRestore is -probe-restore DIR (host failover spec §5): it proves a copied snapshot
// restores on this host before the host agent reports the copy held. DIR is verified as
// -verify-snapshot verifies it, its instance type is checked as the worker checks it at start
// (verifyInstanceType), and then one VM is restored from it, runs `true` and is destroyed:
// the worker's own start-up probe (vmpool's Pool.Probe), in a one-VM pool of its own.
//
// It reads the environment a worker reads (SH_VMM, the jailer and Firecracker binaries,
// SH_CHROOT_BASE, SH_PARENT_CGROUP), so the host agent can run it with its worker defaults.
// It trusts that environment for nothing that could touch a live worker or the result:
//
//   - jails and the workspace root go in a run directory of its own under
//     <SH_CHROOT_BASE>/probe, and VM cgroups under a run cgroup of its own in the probe slice
//     (probeSliceFor), both removed on return;
//   - no egress registration (MOCA_EGRESS_CONTROL_SOCK), whose VM ids would supersede a live
//     worker's binding of the same id;
//   - no verify cache: every file of the copy is hashed in full;
//   - unshared workspaces (SH_WORKSPACE_SHARED);
//   - guest RAM and the workspace drive come from the snapshot's manifest, and the
//     workspace is checked against it as the worker checks it (checkWorkspaceImage).
//
// At start it sweeps the runs of probes that died (a run whose lock it can take): their VM
// processes killed (vmpool.SweepOrphans), their cgroups and directories removed. SIGINT and
// SIGTERM cancel the probe, whose VM is then destroyed and its run removed before exit.
//
// Exit 0 (probeOK): verified, restored, `true` ran and the VM was destroyed. 2: usage, or a
// snapshot that fails verification. 3: another instance type, this host's read from a
// metadata service. 4: the snapshot's load or resume (Firecracker refusing it) or its
// `true` failed, within the probe's deadline (vmpool.ErrProbeSnapshot). 5: the probe could not
// run on this host (a missing jailer, Firecracker or mkfs.ext4, a /dev/kvm that does not open
// read-write, the restore's setup before the load: its cgroup, jail, workspace image, jailer
// or API socket; a load or resume Firecracker never answers, or the workspace mount after the
// resume; the probe's deadline, the launcher, the pool, a failed close, a signal). 6: another instance type read from the DMI fallback
// (hostInstanceType), which a cloud host with a slow metadata service also reads. The last
// stderr line names the outcome. Firecracker only: the Cloud Hypervisor arm's systemd scopes and
// run directory are not per-run, so it exits 5.
func probeRestore(dir string, get func(string) string, h probeHost) int {
	logger := log.New(h.stderr, "", log.LstdFlags)
	var cleanups []func()
	code, msg := runProbe(dir, get, h, logger, func(f func()) { cleanups = append(cleanups, f) })
	for i := len(cleanups) - 1; i >= 0; i-- {
		cleanups[i]()
	}
	logger.Printf("microvm-worker: -probe-restore %s: %s", dir, msg)
	return code
}

// runProbe is probeRestore's body. It returns the exit code and the last line, and registers
// its clean-up with defer, which probeRestore runs before printing that line.
func runProbe(dir string, get func(string) string, h probeHost, logger *log.Logger, deferFn func(func())) (int, string) {
	iso := overlay(get, map[string]string{
		"SH_VERIFY_CACHE":          "0",
		"SH_VERIFY_CACHE_PATH":     "",
		"SH_VERIFY_CACHE_DIR":      "",
		"MOCA_EGRESS_CONTROL_SOCK": "",
		"SH_WORKSPACE_SHARED":      "",
	})
	man, _, code := verifySnapshot(dir, iso, "-probe-restore "+dir, logger)
	if code != 0 {
		return probeUnusable, "the snapshot did not verify (above)"
	}
	// Exit 3 bars the build from this host for good, so only a type a metadata service gave: the
	// DMI fallback is also what a cloud host reads when its metadata service is slow, a mismatch
	// that the next probe may not see. A mismatch read from the fallback is exit 6 (refused), retried.
	fromMetadata := false
	if err := verifyInstanceType(iso, man.InstanceType, func(ctx context.Context) string {
		t, m := h.detect(ctx)
		fromMetadata = m
		return t
	}); err != nil {
		if !fromMetadata {
			return probeTypeUnproven, err.Error() + "; this host's type is its DMI product name, read when no metadata service answered, so the build is not barred on it"
		}
		return probeOtherType, err.Error()
	}
	switch kind := vmpool.VMMKind(env(iso, "SH_VMM", string(vmpool.Firecracker))); kind {
	case vmpool.Firecracker:
	case vmpool.CloudHypervisor:
		return probeHostFailed, "SH_VMM=cloud-hypervisor: the probe runs on the firecracker VMM only"
	default:
		// The worker's refusal, and its words: no host fallback (spec §3.5).
		_, err := launcherFor(kind, iso, dir, 0)
		return probeUnusable, err.Error()
	}

	if h.preflight != nil {
		if err := h.preflight(iso); err != nil {
			return probeHostFailed, err.Error()
		}
	}

	// The snapshot decides the guest's size, never the environment (install-host.sh's rule).
	ramMB := man.GuestRAMMB
	if ramMB <= 0 {
		v, err := envInt64(iso, "SH_GUEST_RAM_MB", vmpool.DefaultGuestRAMBytes>>20)
		if err != nil {
			return probeUnusable, err.Error()
		}
		ramMB = v
	}
	wsMB := man.WorkspaceMB
	if wsMB <= 0 {
		wsMB = vmpool.LegacyWorkspaceImageMB
	}
	parent := env(iso, "SH_PARENT_CGROUP", vmpool.DefaultParentCgroup)
	if err := vmpool.ValidateParentCgroup(parent); err != nil {
		return probeUnusable, err.Error()
	}
	slice := probeSliceFor(parent)
	cgRoot := h.cgroupRoot
	if cgRoot == "" {
		cgRoot = vmpool.Cgroup2Root
	}

	base := filepath.Join(env(iso, "SH_CHROOT_BASE", vmpool.DefaultChrootBase), probeChrootDir)
	runDir, runCgroup, err := startProbeRun(base, cgRoot, slice, logger, deferFn)
	if err != nil {
		return probeHostFailed, err.Error()
	}
	workspaces := filepath.Join(runDir, "workspaces")
	if err := os.Mkdir(workspaces, 0o700); err != nil {
		return probeHostFailed, fmt.Sprintf("workspace root: %v", err)
	}

	probeGet := overlay(iso, map[string]string{
		"SH_CHROOT_BASE":        runDir,
		"SH_PARENT_CGROUP":      runCgroup,
		"SH_GUEST_RAM_MB":       strconv.FormatInt(ramMB, 10),
		"SH_WORKSPACE_IMAGE_MB": strconv.FormatInt(wsMB, 10),
	})
	if err := checkWorkspaceImage(vmpool.Firecracker, probeGet, man); err != nil {
		return probeUnusable, err.Error()
	}
	cfg := vmpool.Config{
		VMM:               vmpool.Firecracker,
		SnapshotDir:       filepath.Dir(dir),
		WorkspaceRoot:     workspaces,
		GuestRAMBytes:     ramMB << 20,
		MaxRuns:           1,
		MaxCommittedBytes: 1, // replaced below: valid until PerVMBytes is known
		ManifestFeatures:  man.Features,
	}
	perVM, err := launcherVMBytes(cfg)
	if err != nil {
		return probeUnusable, err.Error()
	}
	// One VM, and Probe takes no admission: the budget only has to make the config valid.
	cfg.MaxCommittedBytes = perVM

	lc, err := h.newLauncher(probeGet, dir, perVM)
	if err != nil {
		return probeHostFailed, fmt.Sprintf("launcher: %v", err)
	}
	cfg.VMM = lc.Kind() // firecracker outside tests: launcherFor builds that arm only
	pool, err := h.newPool(cfg, lc)
	if err != nil {
		return probeHostFailed, fmt.Sprintf("pool: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sigs := h.signals
	if sigs == nil {
		ch := make(chan os.Signal, 1)
		signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
		defer signal.Stop(ch)
		sigs = ch
	}
	var got os.Signal
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		select {
		case got = <-sigs:
			cancel()
		case <-stop:
		}
	}()
	probeErr := pool.Probe(ctx)
	close(stop)
	<-done
	closeErr := pool.Close()
	switch {
	case got != nil:
		return probeHostFailed, fmt.Sprintf("interrupted by %v; the VM was destroyed", got)
	case errors.Is(probeErr, vmpool.ErrProbeSnapshot):
		return probeIncompatible, probeErr.Error()
	case probeErr != nil:
		// The host's setup, or the probe's deadline: nothing said about the snapshot.
		return probeHostFailed, fmt.Sprintf("the probe could not restore on this host: %v", probeErr)
	case closeErr != nil:
		return probeHostFailed, fmt.Sprintf("the probe passed, but closing its pool failed: %v", closeErr)
	}
	return probeOK, fmt.Sprintf("restored and ran `true` (manifest %s, %s)", man.Hash, lc.Kind())
}

// startProbeRun creates this run's directory and cgroup, after sweeping the runs of dead
// probes. Both are created under base's lock, so a sweep never takes a run another probe has
// made but not yet locked. The run's own lock is held until probeRestore returns, and the
// run is removed then (deferFn), as a dead one is.
func startProbeRun(base, cgRoot, slice string, logger *log.Logger, deferFn func(func())) (runDir, runCgroup string, err error) {
	if err := os.MkdirAll(base, 0o755); err != nil {
		return "", "", fmt.Errorf("probe base: %w", err)
	}
	unlockBase, _, err := lockProbeFile(filepath.Join(base, ".lock"), true)
	if err != nil {
		return "", "", fmt.Errorf("probe base lock: %w", err)
	}
	defer unlockBase()
	sweepDeadProbeRuns(base, cgRoot, slice, logger)

	runDir, err = os.MkdirTemp(base, probeRunPrefix)
	if err != nil {
		return "", "", fmt.Errorf("run directory: %w", err)
	}
	unlockRun, ok, err := lockProbeFile(filepath.Join(runDir, ".lock"), false)
	if err != nil || !ok {
		_ = os.RemoveAll(runDir)
		return "", "", fmt.Errorf("run lock: held=%v, %v", !ok, err)
	}
	runCgroup = filepath.Join(slice, filepath.Base(runDir))
	deferFn(func() {
		removeProbeRun(runDir, filepath.Join(cgRoot, runCgroup), logger)
		unlockRun()
	})
	// The VM cgroups below the run need the memory controller for their memory.max: delegated
	// down to the probe slice's parent (on a copy-only host no worker slice has asked for it
	// yet), then enabled on the probe slice and on the run.
	if err := delegateMemoryTo(cgRoot, filepath.Dir(slice)); err != nil {
		return "", "", fmt.Errorf("probe cgroup: %w", err)
	}
	for _, d := range []string{filepath.Join(cgRoot, slice), filepath.Join(cgRoot, runCgroup)} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return "", "", fmt.Errorf("probe cgroup: %w", err)
		}
		if err := os.WriteFile(filepath.Join(d, "cgroup.subtree_control"), []byte("+memory"), 0o644); err != nil {
			return "", "", fmt.Errorf("probe cgroup: enable memory in %s: %w", d, err)
		}
	}
	return runDir, runCgroup, nil
}

// delegateMemoryTo makes the memory controller available in the children of rel, a
// cgroup-root-relative path: it creates rel, walks from rel up to the first level whose
// cgroup.controllers lists memory, and writes +memory into the cgroup.subtree_control of each
// level from that one back down to rel. The cgroup root's own subtree_control is never written:
// when no level below the root has memory, the host has not delegated it, and that is an error.
//
// On a Moca Sandbox host rel is sbx.slice, a systemd slice that is not delegated, which
// install-host.sh's install_units otherwise keeps systemd's alone: the probe enables memory on
// the chain down to sbx.slice/sbx-probe.slice, and then on that slice and the run (startProbeRun).
// The write holds: while sbx-probe.slice keeps +memory in its own subtree_control (the slice
// outlives each run), the kernel refuses a later daemon-reload's removal of memory from sbx.slice
// with EBUSY. It is safe: it sets no limit and changes no accounting, and only makes memory
// available in the slice's children, as systemd itself does for a worker's slice with memory
// accounting. A reload that lands between these writes fails the probe at its next write (exit 5,
// retried), never a worker.
func delegateMemoryTo(cgRoot, rel string) error {
	if rel == "." || rel == "" {
		return fmt.Errorf("the probe slice is a child of the cgroup root, whose subtree_control the probe never writes")
	}
	if err := os.MkdirAll(filepath.Join(cgRoot, rel), 0o755); err != nil {
		return err
	}
	var chain []string // rel first, up to the first level that has memory
	for lvl := rel; ; lvl = filepath.Dir(lvl) {
		if lvl == "." {
			return fmt.Errorf("no cgroup from %s up to the root's child has the memory controller "+
				"(the cgroup root does not delegate it, and the probe never writes the root's subtree_control)", rel)
		}
		chain = append(chain, lvl)
		has, err := listsController(filepath.Join(cgRoot, lvl), "memory")
		if err != nil {
			return err
		}
		if has {
			break
		}
	}
	for i := len(chain) - 1; i >= 0; i-- {
		d := filepath.Join(cgRoot, chain[i])
		if err := os.WriteFile(filepath.Join(d, "cgroup.subtree_control"), []byte("+memory"), 0o644); err != nil {
			return fmt.Errorf("enable memory in %s: %w", d, err)
		}
	}
	return nil
}

// listsController reports whether dir's cgroup.controllers names ctl. A level the walk created
// itself lists nothing yet, and a missing file is read as listing nothing.
func listsController(dir, ctl string) (bool, error) {
	b, err := os.ReadFile(filepath.Join(dir, "cgroup.controllers"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read %s/cgroup.controllers: %w", dir, err)
	}
	for _, f := range strings.Fields(string(b)) {
		if f == ctl {
			return true, nil
		}
	}
	return false, nil
}

// sweepDeadProbeRuns removes the run of every probe that died without removing its own: one
// whose lock nothing holds. Its VM processes are killed and their cgroups removed by
// vmpool.SweepOrphans (the worker's own start-time sweep), then its run cgroup and directory.
// A run whose VMs could not be swept is kept, and logged. Called with base's lock held.
func sweepDeadProbeRuns(base, cgRoot, slice string, logger *log.Logger) {
	ents, err := os.ReadDir(base)
	if err != nil {
		logger.Printf("microvm-worker: -probe-restore: sweep %s: %v", base, err)
		return
	}
	for _, e := range ents {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), probeRunPrefix) {
			continue
		}
		dir := filepath.Join(base, e.Name())
		unlock, ok, err := lockProbeFile(filepath.Join(dir, ".lock"), false)
		if err != nil {
			logger.Printf("microvm-worker: -probe-restore: sweep %s: %v", dir, err)
			continue
		}
		if !ok {
			continue // a live probe's
		}
		logger.Printf("microvm-worker: -probe-restore: sweeping %s, left by a probe that died", dir)
		removeProbeRun(dir, filepath.Join(cgRoot, slice, e.Name()), logger)
		unlock()
	}
}

// removeProbeRun kills what is left in a run's VM cgroups, removes them and the run cgroup,
// then the run directory. Unshared, the jails hold hardlinks and no mounts, so RemoveAll
// reaches nothing outside the run. A run whose cgroups are not all gone is kept: a VMM may
// still be inside, using its jail.
func removeProbeRun(dir, cgroup string, logger *log.Logger) {
	res, err := vmpool.SweepOrphans(cgroup)
	if err != nil || len(res.Stuck) > 0 {
		logger.Printf("microvm-worker: -probe-restore: keeping %s: its VM cgroups were not swept (stuck %v): %v", dir, res.Stuck, err)
		return
	}
	if res.Killed > 0 {
		logger.Printf("microvm-worker: -probe-restore: killed %d VM(s) left in %s", res.Killed, cgroup)
	}
	if err := removeCgroupLeaf(cgroup); err != nil {
		logger.Printf("microvm-worker: -probe-restore: keeping %s: %v", dir, err)
		return
	}
	if err := os.RemoveAll(dir); err != nil {
		logger.Printf("microvm-worker: -probe-restore: remove %s: %v", dir, err)
	}
}

// removeCgroupLeaf rmdirs a cgroup with no child cgroups left. On cgroupfs the rmdir is the
// whole of it; a test's cgroup-shaped tree holds plain files, which are removed first, as
// vmpool's removeCgroupDir does. Absent is removed.
func removeCgroupLeaf(dir string) error {
	if err := os.Remove(dir); err == nil || os.IsNotExist(err) {
		return nil
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("rmdir %s: %w", dir, err)
	}
	for _, e := range ents {
		if e.IsDir() {
			return fmt.Errorf("rmdir %s: child cgroup %s remains", dir, e.Name())
		}
	}
	for _, e := range ents {
		_ = os.Remove(filepath.Join(dir, e.Name()))
	}
	if err := os.Remove(dir); err != nil {
		return fmt.Errorf("rmdir %s: %w", dir, err)
	}
	return nil
}
