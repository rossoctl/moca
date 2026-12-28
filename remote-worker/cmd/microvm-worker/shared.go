package main

// Shared-workspace mode (SH_WORKSPACE_SHARED=1, spec §6.3): SH_WORKSPACE_ROOT is on storage
// other hosts can mount, and a host cut off from the relay may have its workspaces taken over.
// So the worker writes shared state only while attached to a relay that checks ownership
// epochs, and stops writing -- kills every VM, closes the pool, syncs the root, and exits 75,
// or on storage in doubt cuts the shared mount, asks the host to recover it and exits 76 --
// before another host can take over. selffence decides when; this file is what it does, and
// the wiring main needs around it.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

const (
	// fenceExitCode is the self-fence's exit status: EX_TEMPFAIL, so a unit restart is told
	// apart from a crash.
	fenceExitCode = 75
	// fenceRecoverExitCode is the fence's exit on storage in doubt, once the cut was entered and
	// the recovery request filed. Nothing else exits 76: the unit's shared.conf drop-in
	// (RestartPreventExitStatus=76) keeps systemd from restarting it, and the gate
	// (ExecCondition on /run/sbx/shared/ok) keeps every other start out until recovery reopens it.
	fenceRecoverExitCode = 76
	// fenceCloseBound bounds each of the fence's steps that can wait on storage (the pool's
	// Close, the root's syncfs): the fence proceeds to exit when it passes.
	fenceCloseBound = 30 * time.Second
	// defaultWelcomeBound is SH_WELCOME_SECONDS' default.
	defaultWelcomeBound = 10 * time.Second
	// sharedStateDir is the host's shared-root state, the gate (ok) and the recovery requests, on
	// tmpfs: sbx-shared-root.sh's default SBX_SHARED_STATE, and the directory sbx-shared-recover.path
	// watches. It is not a setting: a request filed anywhere else would fire no recovery. Tests
	// inject their own through fenceOps and newGate.
	sharedStateDir = "/run/sbx/shared"
	// fenceCutWait bounds the fence's wait, after the request, for its cut to return.
	fenceCutWait = time.Second
	// defaultSandboxID is SANDBOX_ID's default.
	defaultSandboxID = "sbx-microvm-1"
)

var errRelayUnchecked = errors.New("relay does not check ownership epochs; refusing to serve shared workspaces through it")

// errNoWelcome ends an attach that brought no accepted welcome within SH_WELCOME_SECONDS. The
// loop re-dials with its usual backoff; it is never an exit (spec §10 item 4).
var errNoWelcome = errors.New("no welcome from the relay")

// goos is runtime.GOOS, a variable so a test can read the shared settings as on Linux.
var goos = runtime.GOOS

// sharedSettings is what the worker reads for shared mode beyond vmpool.Config.
type sharedSettings struct {
	Shared         bool          // SH_WORKSPACE_SHARED=1
	SelfFenceAfter time.Duration // SH_WORKER_SELF_FENCE_SECONDS
	ProbeEvery     time.Duration // SH_STORAGE_PROBE_SECONDS
	WelcomeBound   time.Duration // SH_WELCOME_SECONDS
	// RequireLiveness (SH_RELAY_LIVENESS=1): a relay whose welcome offers no liveness frames is
	// refused (onWelcome), so the worker always detects a silent relay in session.LivenessDeadline.
	RequireLiveness bool
	// StateDir is sharedStateDir: where the gate (ok) is read and closed, and where a fence with
	// storage in doubt files recover-<WorkerID> for the host's sbx-shared-root.sh.
	StateDir string
	// WorkerID is SANDBOX_ID (main's default too), the request file's name.
	WorkerID string
	// boottime and freezeTicks are the freeze watch's clock and tick (selffence.Config), test seams:
	// zero in production, the platform's CLOCK_BOOTTIME and a FreezeTick ticker.
	boottime    func() time.Duration
	freezeTicks <-chan struct{}
	// freezeCtx ends the freeze watch, nil = never (production: it runs until the process exits);
	// exit is the fence's exit, nil = os.Exit. Test seams.
	freezeCtx context.Context
	exit      func(int)
}

// sharedConfig reads the shared-mode settings and sets cfg.SharedWorkspaces. The durations are
// read, and a malformed one refused, whether or not shared mode is on, as leaseConfig does.
// Shared mode is refused off Linux, where the jail's bind mount of workspace.img does not
// exist (every restore would fail and keep its jail), and on a VMM other than Firecracker,
// whose one workspace image is what the worker fsyncs; vmpool.New refuses the latter too.
func sharedConfig(get func(string) string, cfg *vmpool.Config) (sharedSettings, error) {
	sh := sharedSettings{
		SelfFenceAfter: selffence.DefaultSelfFenceAfter,
		ProbeEvery:     selffence.DefaultProbeEvery,
		WelcomeBound:   defaultWelcomeBound,
	}
	var err error
	seconds := func(k string, dst *time.Duration) {
		if e := envSeconds(get, k, dst); e != nil && err == nil {
			err = e
		}
	}
	seconds("SH_WORKER_SELF_FENCE_SECONDS", &sh.SelfFenceAfter)
	seconds("SH_STORAGE_PROBE_SECONDS", &sh.ProbeEvery)
	seconds("SH_WELCOME_SECONDS", &sh.WelcomeBound)
	req, e := relayLiveness(get)
	if e != nil && err == nil {
		err = e
	}
	sh.RequireLiveness = req
	sh.StateDir = sharedStateDir
	sh.WorkerID = env(get, "SANDBOX_ID", defaultSandboxID)
	switch v := get("SH_WORKSPACE_SHARED"); v {
	case "", "0":
	case "1":
		sh.Shared = true
	default:
		if err == nil {
			err = fmt.Errorf("SH_WORKSPACE_SHARED=%q must be 1 or unset", v)
		}
	}
	if err != nil || !sh.Shared {
		return sh, err
	}
	// The request file is named by it, under StateDir.
	if strings.ContainsAny(sh.WorkerID, "/\x00") || sh.WorkerID == "." || sh.WorkerID == ".." {
		return sh, fmt.Errorf("SANDBOX_ID=%q cannot name a file (shared mode files recover-<SANDBOX_ID>)", sh.WorkerID)
	}
	if goos != "linux" {
		return sh, fmt.Errorf("SH_WORKSPACE_SHARED=1 needs Linux: the jail bind-mounts workspace.img, "+
			"and %s has no bind mounts", goos)
	}
	if cfg.VMM != vmpool.Firecracker {
		return sh, fmt.Errorf("SH_WORKSPACE_SHARED=1 needs SH_VMM=%s, whose workspace is one image the worker fsyncs; "+
			"SH_VMM is %q", vmpool.Firecracker, cfg.VMM)
	}
	cfg.SharedWorkspaces = true
	return sh, nil
}

// onWelcome is session.Config.OnWelcome. Shared, it adopts the root only for a relay that
// checks epochs and, with requireLiveness (SH_RELAY_LIVENESS=1), sends liveness frames on a
// usable interval, and refuses any other (the stream ends and the loop re-dials); a failed
// Adopt is storage lost. Unshared, every welcome is accepted (main sets the hook only in
// shared mode, so an unshared Hello is unchanged).
func onWelcome(pool vmpool.Pool, g *selffence.Guard, shared, requireLiveness bool) func(session.Welcome) error {
	return func(w session.Welcome) error {
		if shared && !w.EpochChecked {
			log.Printf("microvm-worker: %v", errRelayUnchecked)
			return errRelayUnchecked
		}
		if shared && requireLiveness && !livenessUsable(w.LivenessInterval) {
			log.Printf("microvm-worker: %v (interval %v; at most %v needed)", errRelayNoLiveness, w.LivenessInterval, session.LivenessDeadline/3)
			return errRelayNoLiveness
		}
		if err := pool.Adopt(); err != nil {
			g.StorageLost("adopt: " + err.Error())
			return fmt.Errorf("adopt: %w", err)
		}
		g.Attached()
		return nil
	}
}

// fenceOps is what a fence acts on besides the pool: seams for the tests.
type fenceOps struct {
	root  string      // the shared root, synced; "" skips the syncfs
	mount sharedMount // cut on storage doubt when Cuttable
	// cut is the forced unmount of a mount point (cutMount). It is entered and never waited on.
	cut func(point string) error
	// request files the recovery request (recoverRequest) with the fence's reason.
	request func(reason string) error
	// healthy is the guard's Healthy, nil = healthy: a storage loss latched while a relay-loss
	// fence ran (a lease fsync in Close past its bound) makes it storage in doubt too.
	healthy func() bool
	// frozen and frozenSince are the guard's Frozen and FrozenSince, nil = never frozen. A fence
	// waiting on storage stops waiting when frozen closes and cuts at once (plan 4b D7: no storage
	// wait after a thaw), and a relay-loss fence reads frozenSince(its trigger's At) before it
	// chooses 75, since a syncfs that spanned a freeze can return OK before any tick saw the gap
	// (Review Focus 1).
	frozen      <-chan struct{}
	frozenSince func(mark time.Duration) bool
	// gateOpen and closeGate are the host's gate (startGate), nil = none. Storage in doubt closes it
	// before the cut, so every fsync on this host that returns after the cut is read as failed
	// (StorageHealthy), and no start passes the unit's ExecCondition until recovery reopens it. A
	// relay-loss fence that finds it closed after its flush (another worker's fence) is in doubt.
	gateOpen  func() bool
	closeGate func() error
	// gateArmed is the gate's arming read at fence time (startGate.armedNow), nil = unarmed. Only
	// an armed host cuts (final review I1): there every shared worker reads ok after each fsync, so
	// a peer's fsync that spans the abort fails its Exec, and recovery remounts. An unarmed host has
	// no recovery and its peers read no gate, so a cut would let a peer report done an Exec whose
	// data the abort dropped: there the fence does not cut, as before plan 4b. (A pre-4b peer on an
	// armed host reads no gate either: the upgrade order stops all of a host's shared workers
	// together, so the two binaries never run side by side.)
	gateArmed func() bool
	after     func(time.Duration, func()) selffence.Timer
	exit      func(int)
}

// fence is the guard's fence. It kills every VM first, on the trigger's goroutine, since that
// waits for nothing; then, on its own goroutine so the trigger (an Exec's fsync, the probe, a
// relay timer, the welcome hook) is never held, closes the pool and syncs the root, each bounded
// by fenceCloseBound, and ends one of two ways (host failover §6.4, §6.7; plan 4b D5):
//   - exit 75: a relay loss whose Close and syncfs both returned, the syncfs without an error, and
//     no storage loss and no freeze meanwhile. The storage was never in doubt; systemd restarts
//     the worker.
//   - exit 76: storage in doubt -- a storage loss (always: a probe, an fsync, Adopt), a freeze
//     (always), or a relay loss whose Close or syncfs passed its bound, or whose syncfs failed. The
//     worker cuts the shared mount (on an armed host only: gateArmed), files the recovery request,
//     and exits; the unit's drop-in
//     (RestartPreventExitStatus=76) and the gate keep it down until the host has recovered the
//     mount.
//
// A frozen fence (plan 4b D6) does not flush: it goes straight from the kill to the cut, since
// whatever it could still flush was promised to no one (every reported Exec was fsynced first, and
// a lease promises files only as of its last end), and a flush would only hold the cut. A freeze
// found while a fence waits on storage ends that wait the same way. The guard fences once, so a
// freeze during a fence is this fence's to act on (frozen, frozenSince): never a second exit.
//
// Close is never called on the trigger's goroutine: it waits for Execs in flight and for a
// running Adopt, either of which may be the trigger, or hung on the storage that was lost.
// pool nil (a fence before vmpool.New) skips the pool's steps.
func fence(pool vmpool.Pool, o fenceOps) func(selffence.Trigger) {
	return func(tr selffence.Trigger) {
		log.Printf("microvm-worker: self-fence: %v", tr)
		if pool != nil {
			log.Printf("microvm-worker: self-fence: killed %d VM process group(s)", pool.Kill())
		}
		go func() {
			if tr.Kind == selffence.Frozen {
				storageInDoubt(o, tr.String())
				return
			}
			var doubt []string
			if tr.Kind != selffence.RelayLost {
				doubt = append(doubt, tr.String())
			}
			// frozenAt ends the fence at a freeze found while it waits on storage.
			frozenAt := func(what string) {
				doubt = append(doubt, "the process was frozen while the fence ran ("+what+")")
				reason := strings.Join(doubt, "; ")
				if tr.Kind == selffence.RelayLost {
					reason = tr.String() + "; " + reason
				}
				storageInDoubt(o, reason)
			}
			if pool != nil {
				switch bounded(o.after, o.frozen, "self-fence", "closing the pool", func() {
					if err := pool.Close(); err != nil {
						log.Printf("microvm-worker: self-fence: close: %v", err)
					}
				}) {
				case stepFrozen:
					frozenAt("closing the pool")
					return
				case stepExpired:
					doubt = append(doubt, fmt.Sprintf("closing the pool did not finish within %v", fenceCloseBound))
				}
			}
			if o.root != "" {
				var serr error
				// serr is read only once the step has returned (bounded's done); syncfs is read
				// here, not by a step that may outlive the fence.
				doSync := syncfs
				switch bounded(o.after, o.frozen, "self-fence", "syncfs of "+o.root, func() { serr = doSync(o.root) }) {
				case stepFrozen:
					frozenAt("syncfs of " + o.root)
					return
				case stepExpired:
					doubt = append(doubt, fmt.Sprintf("syncfs of %s did not finish within %v", o.root, fenceCloseBound))
				default:
					if serr != nil {
						log.Printf("microvm-worker: self-fence: syncfs %s: %v", o.root, serr)
						doubt = append(doubt, fmt.Sprintf("syncfs of %s: %v", o.root, serr))
					}
				}
			}
			if o.healthy != nil && !o.healthy() && tr.Kind == selffence.RelayLost {
				doubt = append(doubt, "storage lost while the fence ran")
			}
			// Read after the flush: a syncfs that spanned a freeze can return OK at the thaw before
			// the watch's tick has seen the gap; FrozenSince reads the clock itself.
			if o.frozenSince != nil && o.frozenSince(tr.At) {
				doubt = append(doubt, "the process was frozen while the fence ran")
			}
			// Read after the flush, so a peer's cut that began meanwhile is seen.
			if o.gateOpen != nil && !o.gateOpen() {
				doubt = append(doubt, "the host's shared-root gate closed while the fence ran (another fence or a recovery)")
			}
			if len(doubt) == 0 {
				log.Printf("microvm-worker: self-fence: flushed; exiting %d", fenceExitCode)
				o.exit(fenceExitCode)
				return
			}
			reason := strings.Join(doubt, "; ")
			if tr.Kind == selffence.RelayLost {
				reason = tr.String() + "; " + reason
			}
			storageInDoubt(o, reason)
		}()
	}
}

// storageInDoubt is the fence's end on storage doubt, in this order:
//  1. close the host's gate (unlink ok). Before the cut: an fsync anywhere on the host that spans
//     the cut can return success for data the abort dropped (plan 4b Task 8), and each fsync's
//     result is read with StorageHealthy after it returns, so one that returns after this unlink
//     fails its Exec. And no start passes the unit's ExecCondition from here on.
//  2. on an armed host only (gateArmed), enter the cut, umount2(MNT_FORCE) of the mount holding
//     the root, on its own goroutine. Unarmed, no cut, as before plan 4b (see gateArmed). EBUSY,
//     the usual answer while this worker's VMs and files hold the mount, still sent the MNT_FORCE
//     abort; whatever it answers changes nothing (the agent's recovery cuts again).
//  3. file the recovery request (a failure is logged: the gate is closed all the same, and the
//     agent's check asks for a recovery of a mount that no longer probes).
//  4. wait for the cut to return, at most fenceCutWait. An umount2 stuck in D state would hold the
//     process's exit_group anyway, so the wait costs nothing then, and it is safe: the request has
//     fired. A cut that returns lets the exit go at once.
//  5. exit 76.
func storageInDoubt(o fenceOps, reason string) {
	log.Printf("microvm-worker: self-fence: storage in doubt: %s", reason)
	if o.closeGate != nil {
		if err := o.closeGate(); err != nil {
			log.Printf("microvm-worker: self-fence: closing the host's gate: %v", err)
		}
	}
	var cutDone chan struct{}
	armed := o.gateArmed != nil && o.gateArmed()
	switch {
	case !armed:
		log.Printf("microvm-worker: self-fence: %s is not cut: the host's shared-root gate is not armed (no recovery marker), so its peers would not read the cut", o.mount.Point)
	case o.mount.Cuttable:
		entered := make(chan struct{})
		cutDone = make(chan struct{})
		go func() {
			defer close(cutDone)
			close(entered)
			switch err := o.cut(o.mount.Point); {
			case err == nil:
				log.Printf("microvm-worker: self-fence: forced unmount of %s: unmounted", o.mount.Point)
			case errors.Is(err, syscall.EBUSY):
				log.Printf("microvm-worker: self-fence: forced unmount of %s: busy; the abort was sent", o.mount.Point)
			default:
				log.Printf("microvm-worker: self-fence: forced unmount of %s: %v", o.mount.Point, err)
			}
		}()
		<-entered
	default:
		log.Printf("microvm-worker: self-fence: %s (%s) is not cut here; the host's recovery cuts it", o.mount.Point, o.mount.FSType)
	}
	if err := o.request(reason); err != nil {
		log.Printf("microvm-worker: self-fence: recovery request not filed: %v (the gate is closed and the restart prevented)", err)
	}
	if cutDone != nil {
		expired := make(chan struct{})
		t := o.after(fenceCutWait, func() { close(expired) })
		select {
		case <-cutDone:
		case <-expired:
			log.Printf("microvm-worker: self-fence: the forced unmount of %s has not returned within %v; exiting without it", o.mount.Point, fenceCutWait)
		}
		t.Stop()
	}
	log.Printf("microvm-worker: self-fence: exiting %d", fenceRecoverExitCode)
	o.exit(fenceRecoverExitCode)
}

// startGate is the host's shared-root gate as this worker reads it: dir/ok, armed by the recovery
// marker dir/armed. sbx-shared-root.sh writes the marker on every run before it ever writes ok,
// and nothing removes it (a reboot clears /run), so once recovery has run on this host, every
// shared worker requires ok from its next check on -- one started before the marker (the
// --host-agent backfill leaves running workers running), or one whose ok was unlinked between its
// unit's ExecCondition and its first probe, included. The marker is read at each check and latched
// once seen. With no marker (a host without recovery) the gate reads open, and the probe alone
// judges storage, as before. The worker never creates either file or the directory.
type startGate struct {
	ok, marker string
	armed      atomic.Bool
}

func newGate(dir string) *startGate {
	return &startGate{ok: filepath.Join(dir, "ok"), marker: filepath.Join(dir, "armed")}
}

// open reports whether storage may be trusted as far as the gate goes: unarmed, yes; armed, only
// while ok exists. Stats on tmpfs, cheap enough for every fsync's end; an error on ok reads closed.
func (s *startGate) open() bool {
	if s == nil {
		return true
	}
	if !s.armedNow() {
		return true
	}
	_, err := os.Lstat(s.ok)
	return err == nil
}

// armedNow reports whether the marker has been seen, reading it now if not (and latching it).
func (s *startGate) armedNow() bool {
	if s == nil {
		return false
	}
	if s.armed.Load() {
		return true
	}
	if _, err := os.Lstat(s.marker); err != nil {
		return false
	}
	s.armed.Store(true)
	return true
}

// close unlinks ok; a missing ok is no error.
func (s *startGate) close() error {
	if s == nil {
		return nil
	}
	if err := os.Remove(s.ok); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// recoverRequest is the fence's request writer: dir/recover-<worker>, JSON {worker, reason, at}
// (at in epoch seconds), the form sbx-shared-root.sh recover reads and sbx-shared-recover.path
// fires on. dir is tmpfs (/run), so the write never blocks on the shared root. dir is the host's
// (sbx-shared-root.sh makes it): a missing one is an error, never created here.
func recoverRequest(dir, worker string, now func() time.Time) func(reason string) error {
	return func(reason string) error {
		b, err := json.Marshal(struct {
			Worker string `json:"worker"`
			Reason string `json:"reason"`
			At     int64  `json:"at"`
		}{worker, reason, now().Unix()})
		if err != nil {
			return err
		}
		// The directory is the host's: no directory, no recovery on this host (and no ok either).
		if _, err := os.Stat(dir); err != nil {
			return fmt.Errorf("no shared-root state directory (no recovery on this host): %w", err)
		}
		// Written whole under a name recover-* does not match, then renamed: the path unit, and the
		// recovery that reads it, never see a partial request.
		tmp := filepath.Join(dir, ".recover-"+worker+".tmp")
		f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
		if err != nil {
			return err
		}
		_, werr := f.Write(append(b, '\n'))
		if err := errors.Join(werr, f.Close()); err != nil {
			_ = os.Remove(tmp)
			return err
		}
		return os.Rename(tmp, filepath.Join(dir, "recover-"+worker))
	}
}

// stepEnd is how a bounded step ended.
type stepEnd int

const (
	stepDone    stepEnd = iota // it returned
	stepExpired                // fenceCloseBound passed first
	stepFrozen                 // a freeze was found first (frozen closed)
)

// bounded runs step on its own goroutine and reports whether it returned before fenceCloseBound
// passed, or before frozen closed (nil: never); otherwise it is left running: a step hung on dead
// storage cannot be interrupted. who names the caller in its log lines (the self-fence, or the
// maintenance drain's close).
func bounded(after func(time.Duration, func()) selffence.Timer, frozen <-chan struct{}, who, what string, step func()) stepEnd {
	select {
	case <-frozen: // known already: begin no flush
		log.Printf("microvm-worker: %s: the process was frozen; not %s", who, what)
		return stepFrozen
	default:
	}
	done, expired := make(chan struct{}), make(chan struct{})
	go func() { defer close(done); step() }()
	t := after(fenceCloseBound, func() { close(expired) })
	defer t.Stop()
	select {
	case <-done:
		return stepDone
	case <-expired:
		log.Printf("microvm-worker: %s: %s did not finish within %v; going on without it", who, what, fenceCloseBound)
		return stepExpired
	case <-frozen:
		log.Printf("microvm-worker: %s: the process was frozen while %s; not waiting for it", who, what)
		return stepFrozen
	}
}

// lateFence is the guard's fence before the pool exists: the guard probes from before
// vmpool.New (spec order: WaitHealthy, RunProbes, then New). A fence with no pool yet only
// syncs and exits, and the pool setPool hands over afterwards is killed at once.
type lateFence struct {
	mu    sync.Mutex
	ops   fenceOps // its mount and healthy are set after the storage wait (setMount, setHealthy)
	pool  vmpool.Pool
	fired bool

	// fenced ends when the fence fires: gate ends the attach and refuses every later dial.
	fenced    context.Context
	endFenced context.CancelFunc
}

func newLateFence(o fenceOps) *lateFence {
	l := &lateFence{ops: o}
	l.fenced, l.endFenced = context.WithCancel(context.Background())
	return l
}

// setMount is the shared root's mount, found after the storage wait (before RunProbes, so before
// any fence can fire).
func (l *lateFence) setMount(m sharedMount) { l.mu.Lock(); l.ops.mount = m; l.mu.Unlock() }

// setHealthy is the guard's Healthy, which exists only once the guard (built on l.fence) does.
func (l *lateFence) setHealthy(h func() bool) { l.mu.Lock(); l.ops.healthy = h; l.mu.Unlock() }

// armGuard hands the fence what it reads of the guard built on it: Healthy, and the freeze
// watch's Frozen and FrozenSince.
func armGuard(l *lateFence, g *selffence.Guard) {
	l.setHealthy(g.Healthy)
	l.mu.Lock()
	l.ops.frozen, l.ops.frozenSince = g.Frozen(), g.FrozenSince
	l.mu.Unlock()
}

// setGate is the host's gate, armed after the storage wait (before RunProbes).
func (l *lateFence) setGate(g *startGate) {
	l.mu.Lock()
	l.ops.gateOpen, l.ops.closeGate, l.ops.gateArmed = g.open, g.close, g.armedNow
	l.mu.Unlock()
}

// storageHealthy is vmpool's StorageHealthy in shared mode, asked after each fsync returns: the
// guard has latched no loss, and the host's gate is open (no fence on this host has begun its cut,
// and no recovery is under way). Nil-safe: unshared there is no lateFence (main uses g.Healthy).
func (l *lateFence) storageHealthy() bool {
	l.mu.Lock()
	h, open := l.ops.healthy, l.ops.gateOpen
	l.mu.Unlock()
	return (h == nil || h()) && (open == nil || open())
}

// drainChecks is what the maintenance drain's close step reads of the fence after its flush, read
// at the call (they are set during start-up): the guard's Healthy, the host's gate, whether the
// fence has fired, and the freeze watch's Frozen.
func (l *lateFence) drainChecks() (healthy, gateOpen func() bool, fenced func() bool, frozen <-chan struct{}) {
	l.mu.Lock()
	defer l.mu.Unlock()
	healthy, gateOpen, frozen = l.ops.healthy, l.ops.gateOpen, l.ops.frozen
	return healthy, gateOpen, func() bool { return l.fenced.Err() != nil }, frozen
}

// errFenced is gate's refusal to dial once the fence has fired.
var errFenced = errors.New("self-fence in progress; not attaching")

// gate wraps serveOnce's dial so a fenced worker is not attached (final review M4): during
// the fence's up to 2 x fenceCloseBound before its exit, a re-attach would have the relay write
// presence and route work to a worker that is killing its VMs and will not serve it. The
// stream open when the fence fires is ended, as the welcome bound ends one: by cancelling the
// stream's own context.
func (l *lateFence) gate(dial func(context.Context) (pb.SandboxWorker_AttachClient, error)) func(context.Context) (pb.SandboxWorker_AttachClient, error) {
	return func(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
		if l.fenced.Err() != nil {
			return nil, errFenced
		}
		ctx, cancel := context.WithCancel(ctx)
		stop := context.AfterFunc(l.fenced, cancel)
		// Once the stream's context ends (serveOnce cancels it on return), drop the
		// registration, so re-dials do not pile them up on fenced.
		context.AfterFunc(ctx, func() { stop() })
		st, err := dial(ctx)
		if err != nil {
			cancel()
			return nil, err
		}
		return st, nil
	}
}

func (l *lateFence) setPool(p vmpool.Pool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pool = p
	if l.fired {
		log.Printf("microvm-worker: self-fence ran before the pool existed: killed %d VM process group(s)", p.Kill())
	}
}

// fatalf and blockForever are log.Fatalf and a block that never returns, variables so a
// test can see which one lateFence.fatalf chose.
var (
	fatalf       = log.Fatalf
	blockForever = func() { select {} }
)

// fatalf is log.Fatalf for a start-up step after the guard exists, until the pool has been
// probed. Once the fence has fired it logs and blocks instead: the fence has killed the
// launcher, so the step (Probe's restore, say) fails because of it, and exiting 1 here would
// race the fence's exit 75 or 76 and usually win. Nil-safe: unshared there is no fence.
func (l *lateFence) fatalf(format string, args ...any) {
	if l != nil {
		l.mu.Lock()
		fired := l.fired
		l.mu.Unlock()
		if fired {
			log.Printf(format+" (self-fence in progress; waiting for its exit)", args...)
			blockForever()
			return
		}
	}
	fatalf(format, args...)
}

// awaitFence is the end of main's dial loop: when a self-fence has fired, it logs and blocks, the
// fence's exit (75 or 76) being the process's. A SIGTERM that ends the loop while a fence runs (the
// agent's drain sweep stops a worker whose drain answer says it is closing) would otherwise return
// from main before the fence closes the gate, files its request and cuts the mount, leaving a host
// whose storage is lost reading healthy (release gate 2026-12-28). guardFired is the guard's own
// record, set the moment a trigger wins its fence, before lateFence.fence takes the lock and sets
// fired: either says a fence has begun (PR #1461 review). Nil-safe: unshared, no fence.
func (l *lateFence) awaitFence(guardFired func() bool) {
	if l == nil {
		return
	}
	l.mu.Lock()
	fired := l.fired
	l.mu.Unlock()
	if fired || (guardFired != nil && guardFired()) {
		log.Println("microvm-worker: stopped during a self-fence; waiting for the fence's exit")
		blockForever()
	}
}

func (l *lateFence) fence(tr selffence.Trigger) {
	l.mu.Lock()
	l.fired = true
	p, o := l.pool, l.ops
	l.mu.Unlock()
	l.endFenced()
	fence(p, o)(tr)
}

// shutdownGate is vmpool's OnStorageLost once graceful shutdown may have begun. Close's
// shutdown bound can cut a healthy fsync, which vmpool reports as storage lost; after a
// SIGTERM the process is exiting anyway, so that is logged rather than turned into a fence
// and exit 76. A fence already running is unaffected.
type shutdownGate struct {
	lost func(reason string)
	down atomic.Bool
}

func (s *shutdownGate) shutdown() { s.down.Store(true) }

func (s *shutdownGate) storageLost(reason string) {
	if s.down.Load() {
		log.Printf("microvm-worker: storage lost during graceful shutdown, not fencing: %s", reason)
		return
	}
	s.lost(reason)
}

// welcomeWatch ends an attach whose relay sends no accepted welcome within bound: the timer
// is armed when the stream opens, stopped by a welcome with the epoch checked, and on expiry it cancels
// the stream's context. gen names the current attach, so a timer that lost its Stop race, or
// one from an earlier attach, does nothing when it fires.
//
// It is also session.Config.Serving: the current attach is served only once its own welcome
// has been accepted. Adopt is once per process, so without this an attach after the first
// would serve a relay that never checked epochs (an old one, or one with SH_FAILOVER off)
// for the bound's whole window, and on every re-dial (spec §10 item 4).
type welcomeWatch struct {
	bound time.Duration
	after func(time.Duration, func()) selffence.Timer

	mu       sync.Mutex
	gen      uint64
	timer    selffence.Timer // the current attach's, nil once stopped or fired
	ended    bool            // the current attach was ended by its timer
	accepted bool            // the current attach's welcome was accepted
}

// serving is session.Config.Serving.
func (w *welcomeWatch) serving() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.accepted
}

func newWelcomeWatch(bound time.Duration, after func(time.Duration, func()) selffence.Timer) *welcomeWatch {
	return &welcomeWatch{bound: bound, after: after}
}

// attach wraps serveOnce's dial: the stream is opened on a context the watch can cancel,
// since cancelling the stream's context is what ends Serve (session.Serve's precondition).
func (w *welcomeWatch) attach(dial func(context.Context) (pb.SandboxWorker_AttachClient, error)) func(context.Context) (pb.SandboxWorker_AttachClient, error) {
	return func(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
		ctx, cancel := context.WithCancel(ctx)
		st, err := dial(ctx)
		if err != nil {
			cancel()
			return nil, err
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		w.gen++
		gen := w.gen
		w.ended, w.accepted = false, false
		w.timer = w.after(w.bound, func() { w.expired(gen, cancel) })
		return st, nil
	}
}

func (w *welcomeWatch) expired(gen uint64, cancel context.CancelFunc) {
	w.mu.Lock()
	if gen != w.gen || w.timer == nil {
		w.mu.Unlock()
		return
	}
	w.timer, w.ended = nil, true
	w.mu.Unlock()
	log.Printf("microvm-worker: no accepted welcome from the relay within %v; ending the attach", w.bound)
	cancel()
}

// hook wraps the welcome hook. Every welcome stops the current attach's timer before h runs:
// the bound is on the relay's welcome arriving, not on what it says, and h runs Adopt, which
// can be slow on shared storage, so a slow Adopt must not end an attach whose relay did answer
// in time. The attach is served (accepted) only once h returns nil; an error from h (a refused
// relay, a failed Adopt, which fences) ends the stream as before. w.mu is not held across h, so
// expired never blocks the timer goroutine behind storage; a timer that fires before the Stop
// takes effect finds w.timer nil and does nothing.
func (w *welcomeWatch) hook(h func(session.Welcome) error) func(session.Welcome) error {
	return func(wl session.Welcome) error {
		w.mu.Lock()
		if w.timer != nil {
			w.timer.Stop()
			w.timer = nil
		}
		w.mu.Unlock()
		if err := h(wl); err != nil {
			return err
		}
		w.mu.Lock()
		w.accepted = true
		w.mu.Unlock()
		return nil
	}
}

// serve wraps serveOnce's serve: it stops a timer still pending when the stream ends, and
// reports an attach its timer ended as errNoWelcome.
func (w *welcomeWatch) serve(serve func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
	return func(ctx context.Context, st pb.SandboxWorker_AttachClient) error {
		err := serve(ctx, st)
		w.mu.Lock()
		ended := w.ended
		if w.timer != nil {
			w.timer.Stop()
			w.timer = nil
		}
		w.mu.Unlock()
		if ended {
			return fmt.Errorf("%w within %v (%v)", errNoWelcome, w.bound, err)
		}
		return err
	}
}

// attachWiring is the attach side of the worker as main builds it: the session.Config hooks and
// the wrapped dial and serve that serveOnce runs.
type attachWiring struct {
	onWelcome func(session.Welcome) error
	liveness  bool
	onFrame   func()
	serving   func() bool
	attach    func(context.Context) (pb.SandboxWorker_AttachClient, error)
	serve     func(func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error
}

// wireAttach builds the attach side. Unshared it is dial and serve as they are and no hooks, so
// an unshared Hello is unchanged. Shared: the welcome hook advertises sbx:welcome-v1 and gates
// serving per attach (welcomeWatch: nothing is dispatched until this attach's welcome has been
// accepted, and an attach with none within SH_WELCOME_SECONDS is ended); Liveness asks for the
// relay's frames (sbx:relay-liveness-v1), and after a welcome that offers them an attach with no
// frame for session.LivenessDeadline is ended (livenessWatch); SH_RELAY_LIVENESS=1 refuses a
// relay that offers none; and a fenced worker does not attach (lateFence.gate).
func wireAttach(sh sharedSettings, pool vmpool.Pool, g *selffence.Guard, lf *lateFence,
	after func(time.Duration, func()) selffence.Timer,
	dial func(context.Context) (pb.SandboxWorker_AttachClient, error),
) attachWiring {
	if !sh.Shared {
		return attachWiring{
			attach: dial,
			serve: func(s func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
				return s
			},
		}
	}
	watch := newWelcomeWatch(sh.WelcomeBound, after)
	live := newLivenessWatch(after)
	return attachWiring{
		onWelcome: live.hook(watch.hook(onWelcome(pool, g, true, sh.RequireLiveness))),
		liveness:  true,
		onFrame:   live.frame,
		serving:   watch.serving,
		attach:    lf.gate(watch.attach(live.attach(dial))),
		serve: func(s func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
			return live.serve(watch.serve(s))
		},
	}
}

// detach is g.Detached after a stream ended, unless the worker is stopping: then the stream
// ended because ctx did, and arming the relay-loss timer would let a long Close turn the
// SIGTERM into a fence and exit 75.
func detach(ctx context.Context, g *selffence.Guard) {
	if ctx.Err() == nil {
		g.Detached()
	}
}

// errNoSharedMount: the shared root is on no mount the worker can read from /proc/self/mountinfo.
var errNoSharedMount = errors.New("cannot find the shared root's mount")

// procMountinfo is the mount table findMount reads; a variable for a test.
var procMountinfo = "/proc/self/mountinfo"

// sharedMountOf is the mount that holds root, from procMountinfo.
func sharedMountOf(root string) (sharedMount, error) {
	f, err := os.Open(procMountinfo)
	if err != nil {
		return sharedMount{}, err
	}
	defer func() { _ = f.Close() }()
	return findMount(f, root)
}

// realAfter is time.AfterFunc as a selffence.Timer.
func realAfter(d time.Duration, f func()) selffence.Timer { return time.AfterFunc(d, f) }

// startShared is main's shared-mode start-up, before vmpool.New and in this order: detach
// the jail mounts a previous process left, so no bind mount of it still reaches the shared
// root; wait until the root answers a probe; find the mount that holds it (what a fence cuts);
// then probe it for the life of ctx. It returns the guard and the fence the pool is handed to
// once New returns, or ctx.Err() when ctx ends during the wait, or a mount it cannot place the
// root on. The freeze watch starts with the probes and runs until the process exits: from then
// on a freeze fences (plan 4b D4).
func startShared(ctx context.Context, sh sharedSettings, root, chrootBase, hostname string) (*selffence.Guard, *lateFence, error) {
	n, err := vmpool.SweepJailMounts(chrootBase)
	switch {
	case err != nil:
		// The mounts it could not detach keep their jails; a restore into one fails rather
		// than writing through it.
		log.Printf("microvm-worker: jail mount sweep under %s: detached %d; %v", chrootBase, n, err)
	case n > 0:
		log.Printf("microvm-worker: jail mount sweep under %s: detached %d left by a previous process", chrootBase, n)
	}
	exit := sh.exit
	if exit == nil {
		exit = os.Exit
	}
	lf := newLateFence(fenceOps{
		root:    root,
		cut:     cutMount,
		request: recoverRequest(sh.StateDir, sh.WorkerID, time.Now),
		after:   realAfter,
		exit:    exit,
	})
	g := selffence.New(selffence.Config{
		SelfFenceAfter: sh.SelfFenceAfter,
		ProbeEvery:     sh.ProbeEvery,
		// The probe file is the one write shared mode makes before Adopt: it is per host and at a
		// fixed name, so it races with no other host.
		ProbePath: filepath.Join(root, ".probe-"+hostname),
		Boottime:  sh.boottime,
		Ticks:     sh.freezeTicks,
	}, lf.fence)
	armGuard(lf, g)
	log.Printf("microvm-worker: shared workspace root %s: waiting for a storage probe to succeed", root)
	if err := g.WaitHealthy(ctx); err != nil {
		return nil, nil, err
	}
	// After the wait: the root has just answered, so resolving it does not hang on it.
	mnt, err := sharedMountOf(root)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %w", errNoSharedMount, err)
	}
	log.Printf("microvm-worker: %s", mnt.describe(root))
	lf.setMount(mnt)
	gate := newGate(sh.StateDir)
	if _, err := os.Lstat(gate.marker); err != nil {
		log.Printf("microvm-worker: no shared-root recovery marker at %s yet: until one appears the gate reads open, storage is judged by the probe alone, and a fence does not cut the mount", gate.marker)
	}
	lf.setGate(gate)
	go g.RunProbes(ctx)
	// Not ctx: the watch runs until the process exits, through a graceful drain (a SIGTERM's Close),
	// whose fsyncs read Healthy. A watch stopped at ctx would leave its last tick to age past the
	// bound and fail every one of them, and would leave a freeze during the drain unfenced.
	watchCtx := sh.freezeCtx
	if watchCtx == nil {
		watchCtx = context.Background()
	}
	go g.RunFreezeWatch(watchCtx)
	return g, lf, nil
}
