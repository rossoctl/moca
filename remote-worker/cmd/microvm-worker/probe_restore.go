package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"

	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// probeChrootDir is the subdirectory of SH_CHROOT_BASE the probe's jails go under, so a probe
// run beside live workers never builds, inventories or removes a jail of theirs.
const probeChrootDir = "probe"

// probeUsageError is an environment the probe refuses before trying a restore: exit 2, not
// the 4 that would mark the snapshot as unrestorable on this host.
type probeUsageError struct{ error }

// probeLauncherFor is -probe-restore's launcher: launcherFor, so the probe restores with the
// same arms and the same refusal of anything else (no host fallback, spec §3.5) as the
// worker. An SH_VMM the worker would refuse is a usage error.
func probeLauncherFor(get func(string) string, snapDir string, perVMBytes int64) (vmpool.Launcher, error) {
	kind := vmpool.VMMKind(env(get, "SH_VMM", string(vmpool.Firecracker)))
	if kind != vmpool.Firecracker && kind != vmpool.CloudHypervisor {
		_, err := launcherFor(kind, get, snapDir, perVMBytes)
		return nil, probeUsageError{err}
	}
	return launcherFor(kind, get, snapDir, perVMBytes)
}

// probeRestore is -probe-restore DIR (host failover spec §5): it proves a copied snapshot
// restores on this host before the host agent reports the copy held. DIR is verified as
// -verify-snapshot verifies it, its instance type is checked as the worker checks it at start
// (verifyInstanceType), and then one VM is restored from it, runs `true` and is destroyed:
// the worker's own start-up probe (vmpool's Pool.Probe), in a one-VM pool of its own.
//
// It reads the environment a worker reads (SH_VMM, SH_GUEST_RAM_MB, the jailer, Firecracker
// and cgroup settings), so the host agent runs it with its worker defaults. Two settings are
// its own: the jails go under <SH_CHROOT_BASE>/probe (created if absent), and the workspace
// root is a temporary directory there, on the jail's filesystem as the Firecracker arm's
// hardlinked workspace needs, removed on return.
//
// Exit 0: verified, restored, `true` ran and the VM was destroyed. 2: usage, or a snapshot
// that fails verification. 3: the manifest's instance_type is not this host's. 4: the restore
// or the command failed. The last stderr line names the failure. newLauncher and detect are
// seams: probeLauncherFor and detectHostInstanceType outside tests.
func probeRestore(
	dir string,
	get func(string) string,
	newLauncher func(get func(string) string, snapDir string, perVMBytes int64) (vmpool.Launcher, error),
	detect func(context.Context) string,
	stderr io.Writer,
) int {
	logger := log.New(stderr, "", log.LstdFlags)
	fail := func(code int, format string, args ...any) int {
		logger.Printf("microvm-worker: -probe-restore %s: "+format, append([]any{dir}, args...)...)
		return code
	}
	man, _, code := verifySnapshot(dir, get, "-probe-restore "+dir, logger)
	if code != 0 {
		return 2
	}
	if err := verifyInstanceType(get, man.InstanceType, detect); err != nil {
		return fail(3, "%v", err)
	}

	ramMB, err := envInt64(get, "SH_GUEST_RAM_MB", vmpool.DefaultGuestRAMBytes>>20)
	if err != nil {
		return fail(2, "%v", err)
	}
	base := filepath.Join(env(get, "SH_CHROOT_BASE", vmpool.DefaultChrootBase), probeChrootDir)
	if err := os.MkdirAll(base, 0o755); err != nil {
		return fail(4, "jail base: %v", err)
	}
	root, err := os.MkdirTemp(base, "workspaces-")
	if err != nil {
		return fail(4, "workspace root: %v", err)
	}
	defer func() { _ = os.RemoveAll(root) }()
	cfg := vmpool.Config{
		VMM:               vmpool.VMMKind(env(get, "SH_VMM", string(vmpool.Firecracker))),
		SnapshotDir:       filepath.Dir(dir),
		WorkspaceRoot:     root,
		GuestRAMBytes:     ramMB << 20,
		MaxRuns:           1,
		MaxCommittedBytes: 1, // replaced below: valid until PerVMBytes is known
		ManifestFeatures:  man.Features,
	}
	perVM, err := launcherVMBytes(cfg)
	if err != nil {
		return fail(2, "%v", err)
	}
	// One VM, and Probe takes no admission: the budget only has to make the config valid.
	cfg.MaxCommittedBytes = perVM
	probeGet := func(k string) string {
		if k == "SH_CHROOT_BASE" {
			return base
		}
		return get(k)
	}

	lc, err := newLauncher(probeGet, dir, perVM)
	if err != nil {
		if errors.As(err, new(probeUsageError)) {
			return fail(2, "%v", err)
		}
		return fail(4, "launcher: %v", err)
	}
	cfg.VMM = lc.Kind() // the launcher's: SH_VMM's outside tests, where launcherFor refuses any other
	pool, err := vmpool.New(cfg, lc, vmpool.RealClock())
	if err != nil {
		return fail(4, "%v", err)
	}
	err = pool.Probe(context.Background())
	if cerr := pool.Close(); err == nil && cerr != nil {
		err = fmt.Errorf("close: %w", cerr)
	}
	if err != nil {
		return fail(4, "%v", err)
	}
	logger.Printf("microvm-worker: -probe-restore %s: restored and ran `true` (manifest %s, %s)", dir, man.Hash, lc.Kind())
	return 0
}
