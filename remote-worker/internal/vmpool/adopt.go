package vmpool

import (
	"fmt"
	"log"
)

// Adopt implements Pool. A shared-workspace pool (Config.SharedWorkspaces) writes nothing
// under WorkspaceRoot until a relay that checks ownership has accepted the worker's attach
// (spec §6.3): another host may own the root, and a lease ended or a workspace swept on its
// behalf would corrupt the sandboxes it serves. So New skips its three start-up writes, and
// Adopt, called when the relay's welcome arrives, performs them in New's order: the boot
// marker, the leases the previous process left open, the startup sweep. Until one has
// succeeded, ExecPhased and Release refuse with RefuseNotAttached.
//
// Once per pool: a later call returns nil and changes nothing, so a lease opened since the
// first is not reported as a restart. After Close it returns ErrClosed. A failed
// markLeaseBoot is returned and leaves the pool unadopted (the caller treats it as storage
// lost); nothing after it has run. adoptMu serializes two callers, so the writes run once
// even when two welcomes race, and Close takes it too (lockOutAdopt), so no write lands
// after Close has returned. p.mu is not held across the writes, since the sweep takes it
// itself.
// afterAdoptCheck is a test seam: when set, Adopt calls it after its closed check, before
// the writes, so a test can start a Close there deterministically. Always nil outside
// tests; tests that set it must not use t.Parallel.
var afterAdoptCheck func()

func (p *pool) Adopt() error {
	if !p.cfg.SharedWorkspaces {
		return nil
	}
	p.adoptMu.Lock()
	defer p.adoptMu.Unlock()
	p.mu.Lock()
	adopted, closed := p.adopted, p.closed
	p.mu.Unlock()
	switch {
	case closed:
		return ErrClosed
	case adopted:
		return nil
	}
	if afterAdoptCheck != nil {
		afterAdoptCheck()
	}
	if err := markLeaseBoot(p.cfg.WorkspaceRoot, p.cfg.LeaseEnabled); err != nil {
		return err
	}
	p.endLeasesOpenAtStart()
	p.sweepAtStart()
	p.mu.Lock()
	p.adopted = true
	p.mu.Unlock()
	log.Printf("vmpool: shared workspace root %s adopted; serving", p.cfg.WorkspaceRoot)
	return nil
}

// refuseNotAttached is the gate ExecPhased and Release pass first: in shared mode, nil once
// Adopt has succeeded and a RefusalError before. Without SharedWorkspaces it takes no lock.
func (p *pool) refuseNotAttached(key string) *RefusalError {
	if !p.cfg.SharedWorkspaces {
		return nil
	}
	p.mu.Lock()
	adopted := p.adopted
	p.mu.Unlock()
	if adopted {
		return nil
	}
	return refusal(RefuseNotAttached, "workspace_key %q: this worker has not attached to a relay yet, "+
		"and serves nothing on its shared workspace root until it has", key)
}

// checkSharedVMM is New's refusal of shared mode on a VMM it cannot guard: what makes a
// finished Exec durable on shared storage is the fsync of the run's one workspace.img
// (workspace_sync.go), and Cloud Hypervisor has none -- the workspace directory itself is
// the guest's /workspace.
func checkSharedVMM(cfg Config) error {
	if cfg.SharedWorkspaces && cfg.VMM != Firecracker {
		return fmt.Errorf("vmpool: SH_WORKSPACE_SHARED needs the %q VMM, whose workspace is one image the worker "+
			"fsyncs; Config.VMM is %q", Firecracker, cfg.VMM)
	}
	return nil
}

// lockOutAdopt is Close's exclusion of Adopt in shared mode: it waits for an Adopt already
// past its closed check to finish its writes, and holds adoptMu until Close returns, by
// which time p.closed refuses any later one. The unlock is deferred. On storage that hangs
// mid-Adopt, Close hangs with it; that is the storage-lost case the worker's self-fence
// ends: it kills every VM (Kill), runs Close on its own goroutine, and exits once
// fenceCloseBound (cmd/microvm-worker/shared.go) passes, so a hung Close bounds nothing but
// itself. Without SharedWorkspaces it does nothing.
func (p *pool) lockOutAdopt() (unlock func()) {
	if !p.cfg.SharedWorkspaces {
		return func() {}
	}
	p.adoptMu.Lock()
	return p.adoptMu.Unlock
}
