// Command microvm-worker serves the SAME Attach wire contract as remote-worker, but
// runs every Exec in a microVM created for it and destroyed after it.
//
// It is a SIBLING of cmd/worker, not a replacement: remote-worker is untouched, which
// is what makes "the container arm cannot regress" a structural fact rather than a
// test result, and what makes E11's A/B an image swap (spec §10).
//
// PRIVILEGE. Unlike remote-worker this process needs /dev/kvm and the right to spawn
// VMMs. That is acceptable only because nothing agent-influenced ever executes outside
// a VM: this process parses a frame, writes bytes to a vsock, and spawns a VMM with
// fixed argv (spec §3.5). There is deliberately no host-execution fallback — see
// launcherFor.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand/v2"
	"net/http"
	_ "net/http/pprof"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

const (
	backoffMin = 500 * time.Millisecond
	backoffMax = 30 * time.Second
)

func env(get func(string) string, k, def string) string {
	if v := get(k); v != "" {
		return v
	}
	return def
}

func envInt64(get func(string) string, k string, def int64) (int64, error) {
	v := get(k)
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("%s=%q must be a positive integer", k, v)
	}
	return n, nil
}

// maxEnvSeconds is the largest whole-seconds value whose Duration does not overflow.
const maxEnvSeconds = math.MaxInt64 / int64(time.Second)

// errTooLarge is wrapped by envSeconds' refusal of a value above maxEnvSeconds, so a caller
// can add its own wording (leaseConfig names the limit).
var errTooLarge = errors.New("too large")

// envSeconds reads k as a positive whole number of seconds into *dst; unset leaves *dst as it
// is. A malformed value is envInt64's refusal, and one whose Duration would overflow is
// refused too, rather than wrapped negative into whatever default the caller falls back to.
func envSeconds(get func(string) string, k string, dst *time.Duration) error {
	if get(k) == "" {
		return nil
	}
	n, err := envInt64(get, k, 0)
	if err != nil {
		return err
	}
	if n > maxEnvSeconds {
		return fmt.Errorf("%s=%q is %w", k, get(k), errTooLarge)
	}
	*dst = time.Duration(n) * time.Second
	return nil
}

// microvmDefaultConcurrency is THIS TIER's default concurrency-slot count, deliberately not
// session.DefaultConcurrency (4).
//
// MaxConcurrent sizes a fixed pool of goroutines, one per slot, so a worker left at 4 serves
// 4 Execs at once however many are dispatched -- and e11-density.sh never set it, so every
// microVM rung ever recorded measured a 4-slot cap while its ladder swept concurrency to 64
// (issue #305).
//
// Why the default belongs PER TIER rather than in the shared constant: the per-slot cost that
// makes slots expensive is 2 x exec.BufferCap (8 MiB) of stream buffer, and it is the
// container worker that pays it against a hard pod limit. worker-deployment.yaml allows 256Mi
// for 4 slots' 64 MiB worst case; at 16 slots that worst case IS 256 MiB, which would restore
// exactly the OOMKill-a-relay-can-trigger the manifest records fixing. This tier has no pod
// limit, its memory is gated by the mandatory SH_MAX_COMMITTED_MB over 256 MiB guests, and
// 256 MiB of worst-case buffers is negligible beside that budget.
//
// Why 16 and not higher: 16 is the largest slot count actually measured -- 172.88 Exec/s
// against 62.99 at 4 slots on the same 72-core host, 2.74x. Beyond it is extrapolation, and
// where slots stop paying is its own sweep. The default must not wander past the evidence.
const microvmDefaultConcurrency = 16

// launcherVMBytes is the per-VM bound the launcher writes as each VM cgroup's memory.max
// (CgroupMemoryMaxBytes): PerVMBytes of a normalized COPY, the figure admission charges.
// poolConfig never sets VMOverheadBytes, and only Normalize fills its default, which
// vmpool.New does on its own copy; so PerVMBytes of main's cfg is the bare guest size,
// and the bound sat one overhead below the charge (#1052).
func launcherVMBytes(cfg vmpool.Config) (int64, error) {
	c := cfg
	if err := c.Normalize(); err != nil {
		return 0, err
	}
	return vmpool.PerVMBytes(c), nil
}

// slotBudgetWarning returns a warning when the slot count can commit more RUNNING VM
// memory than the admission budget allows, or "" when it fits.
//
// #644 split the admission charge by VM state: running (and warming) VMs at full
// PerVMBytes, paused standbys at their measured dirty-page cost. That makes the
// slot count's arithmetic the RUNNING component alone — N slots can commit
// N x PerVMBytes — and it is a hard ceiling now rather than a worst case: the pool
// re-prices a standby at full cost at pop time (admitPromotionAtLocked), so a host
// whose slots x PerVMBytes outrun the budget will refuse warm acquires — failed
// execs — as the slot count fills. Paused standbys over the budget are no longer
// this warning's subject: they evict (evictForBudgetLocked) rather than fail, and
// their booking is bounded by dirty pages rather than by slots.
//
// STILL WARNS rather than refusing, deliberately. Full slot occupancy is itself a
// worst case that needs N concurrent Execs; a single session holds one VM however
// many slots exist. Failing the unit would stop deployments whose worst case never
// materialises — the same reasoning the pre-#644 version of this warning recorded,
// now applying to a figure that bites as refusals rather than as evictions. The
// runtime gate (admitPromotionAtLocked) still protects the host, so the risk is
// degraded service rather than silent corruption -- but the operator is told at
// startup, which is the whole point of #305: a slot count nobody chose must not be
// invisible.
func slotBudgetWarning(cfg vmpool.Config, maxConcurrent int) string {
	// Normalize a COPY: it is what fills VMOverheadBytes and StandbyHeadroom, and it
	// runs inside vmpool.New on New's own copy, so main's cfg can still carry a zero
	// here and PerVMBytes would understate the commitment.
	c := cfg
	if err := c.Normalize(); err != nil {
		return ""
	}
	budget := c.MaxCommittedBytes - c.MemoryReserveBytes
	if budget <= 0 {
		return ""
	}
	running := int64(maxConcurrent) * vmpool.PerVMBytes(c)
	if running <= budget {
		return ""
	}
	return fmt.Sprintf(
		"WARNING: %d concurrency slots x %d MiB per VM = %d MiB of RUNNING VMs against an "+
			"admission budget of %d MiB (SH_MAX_COMMITTED_MB minus SH_MEMORY_RESERVE_MB). Since #644 a "+
			"warm acquire is re-priced at full cost when it is popped, so a full slot load will refuse "+
			"Execs with memory-budget rather than run past the budget. Raise SH_MAX_COMMITTED_MB, lower "+
			"WORKER_MAX_CONCURRENT, or lower SH_GUEST_RAM_MB.",
		maxConcurrent, vmpool.PerVMBytes(c)>>20, running>>20, budget>>20)
}

// workerMaxConcurrent resolves the worker's concurrency-slot count.
//
// It REFUSES a malformed WORKER_MAX_CONCURRENT rather than falling back to the default. The
// inline form this replaced discarded the error --
// `if v, e := envInt64(...); e == nil { maxConcurrent = int(v) }` -- so a typo ran silently at
// the default slot count, which is the single number that set every throughput figure this
// project has published. A run whose slots came from a typo must not look like a run that
// chose them.
func workerMaxConcurrent(get func(string) string) (int, error) {
	v, err := envInt64(get, "WORKER_MAX_CONCURRENT", int64(microvmDefaultConcurrency))
	if err != nil {
		return 0, err
	}
	return int(v), nil
}

// poolConfig reads vmpool.Config from the environment and refuses rather than
// guessing. Every required value below is one whose wrong default is a security or
// capacity bug, so there is no "sensible default" to fall back on: spec §6's posture
// is "fail the unit at start", not "degrade".
func poolConfig(get func(string) string) (vmpool.Config, error) {
	var cfg vmpool.Config
	cfg.VMM = vmpool.VMMKind(env(get, "SH_VMM", string(vmpool.Firecracker)))
	cfg.SnapshotDir = get("SH_SNAPSHOT_DIR")
	if cfg.SnapshotDir == "" {
		return cfg, fmt.Errorf("SH_SNAPSHOT_DIR is required")
	}
	cfg.WorkspaceRoot = get("SH_WORKSPACE_ROOT")
	if cfg.WorkspaceRoot == "" {
		return cfg, fmt.Errorf("SH_WORKSPACE_ROOT is required")
	}
	if get("SH_MAX_COMMITTED_MB") == "" {
		return cfg, fmt.Errorf("SH_MAX_COMMITTED_MB is required: without the memory gate, " +
			"pressure goes straight to the OOM killer, whose size-ranked favourites include " +
			"this process and every run on the host (spec §6)")
	}
	var err error
	if v, e := envInt64(get, "SH_STANDBY_DEPTH", vmpool.DefaultStandbyDepth); e != nil {
		err = e
	} else {
		cfg.StandbyDepth = int(v)
	}
	if v, e := envInt64(get, "SH_GUEST_RAM_MB", vmpool.DefaultGuestRAMBytes>>20); e != nil && err == nil {
		err = e
	} else if e == nil {
		cfg.GuestRAMBytes = v << 20
	}
	if v, e := envInt64(get, "SH_MAX_RUNS", 64); e != nil && err == nil {
		err = e
	} else if e == nil {
		cfg.MaxRuns = int(v)
	}
	if v, e := envInt64(get, "SH_MAX_COMMITTED_MB", 0); e != nil && err == nil {
		err = e
	} else if e == nil {
		cfg.MaxCommittedBytes = v << 20
	}
	if get("SH_MEMORY_RESERVE_MB") != "" {
		if v, e := envInt64(get, "SH_MEMORY_RESERVE_MB", 0); e != nil && err == nil {
			err = e
		} else if e == nil {
			cfg.MemoryReserveBytes = v << 20
		}
	}
	// SH_STANDBY_HEADROOM (#644): the multiplier on a paused standby's measured
	// dirty-page footprint. "full" restores the pre-#644 full-RAM charge on the same
	// binary; a number must be >= 1 (vmpool's Normalize re-checks, but refusing HERE
	// keeps the message with the other env errors). Unset leaves the field 0, which
	// Normalize fills with vmpool.DefaultStandbyHeadroom — so the rung record is the
	// banner, which prints the resolved value either way.
	if v := get("SH_STANDBY_HEADROOM"); v != "" {
		if v == "full" {
			cfg.StandbyHeadroom = math.Inf(1)
		} else {
			h, e := strconv.ParseFloat(v, 64)
			if (e != nil || h < 1) && err == nil {
				err = fmt.Errorf("SH_STANDBY_HEADROOM=%q must be \"full\" or a number >= 1", v)
			} else if e == nil {
				cfg.StandbyHeadroom = h
			}
		}
	}
	// SH_HOST_MEM_FLOOR_MB (#644): opt-in host backstop — refuse admission when the
	// host's MemAvailable drops below this, so dirty-page accounting is never the
	// only OOM protection. Unset = off; vmpool fails closed if it is set but
	// /proc/meminfo cannot be read.
	if get("SH_HOST_MEM_FLOOR_MB") != "" {
		if v, e := envInt64(get, "SH_HOST_MEM_FLOOR_MB", 0); e != nil && err == nil {
			err = e
		} else if e == nil {
			cfg.HostMemFloorBytes = v << 20
		}
	}
	// SH_WORKSPACE_IDLE is the ONLY trigger that deletes a session's workspace (#338), and the
	// 30-minute default reclaims a human-in-the-loop session that is merely waiting on a person.
	// A deployment that serves interactive sessions sets it longer. It is not free: workspace disk
	// is not admission-controlled (only VM memory is), so this timer is also the sole backstop
	// against filling SH_WORKSPACE_ROOT. Unset keeps the default; Normalize still enforces
	// StandbyIdle < WorkspaceIdle.
	if v := get("SH_WORKSPACE_IDLE"); v != "" {
		d, e := time.ParseDuration(v)
		if (e != nil || d <= 0) && err == nil {
			err = fmt.Errorf("SH_WORKSPACE_IDLE=%q must be a positive Go duration such as 8h or 90m", v)
		} else if e == nil && d > 0 {
			cfg.WorkspaceIdle = d
		}
	}
	// SH_EXEC_FSYNC_SECONDS bounds the workspace.img fsync that ends every Exec (spec §6.7):
	// an Exec whose fsync has not returned by then is reported failed. Whole seconds, as the
	// SH_LEASE_*_S knobs; unset leaves vmpool.DefaultExecFsyncTimeout, and a value whose
	// Duration would overflow is refused rather than wrapped negative into the default.
	if e := envSeconds(get, "SH_EXEC_FSYNC_SECONDS", &cfg.ExecFsyncTimeout); e != nil && err == nil {
		err = e
	}
	if e := leaseConfig(get, &cfg); e != nil && err == nil {
		err = e
	}
	return cfg, err
}

// maxLeaseGraceS is the largest SH_LEASE_GRACE_S a worker boots with (plan 4, M6): the
// relay's LeaseControl timeout for reset and set_mode is 31 min, the default grace plus
// 60 s, and a reset or a set_mode downgrade blocks for up to the grace limit plus the cut
// Exec's unwind. A longer grace would let the relay fail a call the worker is still
// running, and the client would then report an op that later lands.
//
// Linked to LEASE_MUTATE_TIMEOUT_MS in packages/sandbox-relay/src/sandbox-caller.ts: raise one
// only with the other (TestMaxLeaseGraceFitsTheRelayMutateTimeout and the relay's twin read
// the other side's literal).
const maxLeaseGraceS = 1800

// leaseConfig reads the SH_LEASE_* knobs (spec §4, §6). Unset leaves a field zero for
// vmpool's Normalize to default; a malformed value is refused, never defaulted -- the
// WORKER_MAX_CONCURRENT posture, since a lease's lifetime or reclaim target that came
// from a typo must not look like one that was chosen. Read on every worker, lease-capable
// or not, so a bad value fails at start rather than when the snapshot gains lease-v1.
//
// A value whose conversion would overflow is refused too: a wrapped Duration is negative,
// and Normalize would then put the default back in its place. SH_LEASE_GRACE_S has a
// tighter bound, maxLeaseGraceS.
func leaseConfig(get func(string) string, cfg *vmpool.Config) error {
	var err error
	// read is envInt64 bounded above by limit, recording the first refusal in err.
	read := func(k string, limit int64) (int64, bool) {
		v, e := envInt64(get, k, 0)
		if e == nil && v > limit {
			e = fmt.Errorf("%s=%q is too large (at most %d)", k, get(k), limit)
		}
		if e != nil {
			if err == nil {
				err = e
			}
			return 0, false
		}
		return v, true
	}
	seconds := func(k string, dst *time.Duration) {
		e := envSeconds(get, k, dst)
		if errors.Is(e, errTooLarge) {
			e = fmt.Errorf("%w (at most %d)", e, maxEnvSeconds)
		}
		if e != nil && err == nil {
			err = e
		}
	}
	mib := func(k string, dst *int64) {
		if get(k) == "" {
			return
		}
		if v, ok := read(k, math.MaxInt64>>20); ok {
			*dst = v << 20
		}
	}
	seconds("SH_LEASE_IDLE_DEFAULT_S", &cfg.LeaseIdleDefault)
	seconds("SH_LEASE_IDLE_CEILING_S", &cfg.LeaseIdleCeiling)
	seconds("SH_LEASE_CACHE_DROP_CEILING_S", &cfg.LeaseCacheDropCeiling)
	seconds("SH_LEASE_MAX_DURATION_S", &cfg.LeaseMaxDuration)
	seconds("SH_LEASE_MAX_DURATION_L2_S", &cfg.LeaseMaxDurationProcesses)
	seconds("SH_LEASE_GRACE_S", &cfg.LeaseGraceLimit)
	if v := get("SH_LEASE_GRACE_S"); v != "" && cfg.LeaseGraceLimit > maxLeaseGraceS*time.Second && err == nil {
		err = fmt.Errorf("SH_LEASE_GRACE_S=%q is above %d: the relay times reset and set_mode out at 31 min, "+
			"and both wait up to the grace limit, so a longer grace fails them while the worker still runs them",
			v, maxLeaseGraceS)
	}
	seconds("SH_LEASE_KEEPALIVE_LOSS_S", &cfg.LeaseKeepaliveLoss)
	mib("SH_LEASE_START_MB", &cfg.LeaseStartBytes)
	mib("SH_LEASE_PAGECACHE_MB", &cfg.LeasePageCacheBytes)
	mib("SH_LEASE_RECLAIM_FREE_MB", &cfg.LeaseReclaimFreeBytes)
	if v := get("SH_LEASE_CACHE_DROP_S"); v != "" {
		// 0 is accepted here, unlike the other _S knobs: it turns the idle drop off.
		n, e := strconv.ParseUint(v, 10, 32)
		switch {
		case e != nil || time.Duration(n)*time.Second > vmpool.MaxLeaseCacheDrop:
			if err == nil {
				err = fmt.Errorf("SH_LEASE_CACHE_DROP_S=%q must be whole seconds from 0 (off) to %d",
					v, int64(vmpool.MaxLeaseCacheDrop/time.Second))
			}
		case n == 0:
			cfg.LeaseCacheDropAfter = -1
		default:
			cfg.LeaseCacheDropAfter = time.Duration(n) * time.Second
		}
	}
	if v := get("SH_LEASE_FPR_ORDER"); v != "" {
		// A page order (#1314), 0 included, or "kernel" to leave the guest kernel's.
		n, e := strconv.ParseUint(v, 10, 32)
		switch {
		case v == "kernel":
			cfg.LeaseFPROrder = new(vmpool.LeaseFPROrderKernel)
		case e != nil || n > vmpool.MaxLeaseFPROrder:
			if err == nil {
				err = fmt.Errorf("SH_LEASE_FPR_ORDER=%q must be a page order from 0 to %d, or kernel", v, vmpool.MaxLeaseFPROrder)
			}
		default:
			cfg.LeaseFPROrder = new(int(n))
		}
	}
	if v := get("SH_LEASE_HINTS"); v != "" {
		switch v {
		case "off":
			cfg.LeaseHints = vmpool.LeaseHintsOff
		case "shadow":
			cfg.LeaseHints = vmpool.LeaseHintsShadow
		case "on":
			cfg.LeaseHints = vmpool.LeaseHintsOn
		default:
			if err == nil {
				err = fmt.Errorf("SH_LEASE_HINTS=%q must be off, shadow or on", v)
			}
		}
	}
	if v := get("SH_LEASE_TIMING"); v != "" {
		t, e := vmpool.ParseLeaseTiming(v)
		if e != nil && err == nil {
			err = fmt.Errorf("SH_LEASE_TIMING=%q: %v (e.g. after_turn:60,waiting:120)", v, e)
		}
		cfg.LeaseTiming = t
	}
	if get("SH_LEASE_MAX_PROCESSES") != "" {
		// Level 2's cap on running tracked processes (spec §7), at most the tracked uids
		// a level-2 image has.
		if v, ok := read("SH_LEASE_MAX_PROCESSES", vmpool.MaxLeaseProcesses); ok {
			cfg.LeaseMaxProcesses = int(v)
		}
	}
	if v := get("SH_LEASE_HEADROOM"); v != "" {
		h, e := strconv.ParseFloat(v, 64)
		// !(h >= 1) rather than h < 1: it also refuses NaN, which compares false to everything.
		if e != nil || !(h >= 1) || math.IsInf(h, 0) {
			if err == nil {
				err = fmt.Errorf("SH_LEASE_HEADROOM=%q must be a finite number >= 1", v)
			}
		} else {
			cfg.LeaseHeadroom = h
		}
	}
	return err
}

// leaseBanner is the banner's lease fields: whether this worker serves lease mode, and
// the resolved values it would serve it with. It normalizes a COPY, as slotBudgetWarning
// does, because vmpool.New normalizes its own.
func leaseBanner(cfg vmpool.Config) string {
	if !vmpool.LeaseSupported(cfg) {
		if cfg.LeaseHints != vmpool.LeaseHintsOff {
			// Hints need lease mode: the capability is not advertised.
			return "lease=off lease_hints=" + cfg.LeaseHints.String() + "(not_advertised)"
		}
		return "lease=off"
	}
	c := cfg
	if err := c.Normalize(); err != nil {
		return "lease=on"
	}
	drop := "off"
	if c.LeaseCacheDropAfter > 0 {
		drop = c.LeaseCacheDropAfter.String()
	}
	fpr := "kernel"
	if *c.LeaseFPROrder != vmpool.LeaseFPROrderKernel {
		fpr = strconv.Itoa(*c.LeaseFPROrder)
	}
	return fmt.Sprintf("lease=on lease_idle=%s/%s lease_max=%s/%s lease_grace=%s lease_start=%dMiB "+
		"lease_headroom=%s lease_pagecache=%dMiB lease_reclaim_free=%dMiB lease_cache_drop=%s/%s lease_fpr_order=%s lease_hints=%s"+
		" lease_timing=%s",
		c.LeaseIdleDefault, c.LeaseIdleCeiling, c.LeaseMaxDuration, c.LeaseMaxDurationProcesses,
		c.LeaseGraceLimit, c.LeaseStartBytes>>20, strconv.FormatFloat(c.LeaseHeadroom, 'g', -1, 64),
		c.LeasePageCacheBytes>>20, c.LeaseReclaimFreeBytes>>20, drop, c.LeaseCacheDropCeiling, fpr, c.LeaseHints,
		c.LeaseTiming)
}

// leaseTimingWarning is the start-up warning for SH_LEASE_TIMING set with hints not on: it is
// accepted, so a setting can be staged, but nothing reads it.
func leaseTimingWarning(cfg vmpool.Config) string {
	if cfg.LeaseTiming == (vmpool.LeaseTiming{}) || cfg.LeaseHints == vmpool.LeaseHintsOn {
		return ""
	}
	return "WARNING: SH_LEASE_TIMING has no effect unless SH_LEASE_HINTS=on"
}

// balloonWarning is the start-up warning for a lease-v1 snapshot built without the
// reporting balloon (balloon-fpr-v1): lease mode still works, but the guest never returns
// the pages it frees, so a lease's measured charge follows its peak, not its working set
// (spec §6). Rebuilding the snapshot with the current build-snapshot.sh adds the balloon.
func balloonWarning(features []string) string {
	if !slices.Contains(features, vmpool.FeatureLeaseV1) || slices.Contains(features, vmpool.FeatureBalloonFPRV1) {
		return ""
	}
	return fmt.Sprintf("WARNING: the snapshot advertises %s without %s: lease mode works, but "+
		"guests never report freed pages, so measured lease charge follows each lease's peak, not "+
		"its working set (spec §6). Rebuild the snapshot with build-snapshot.sh to add the balloon.",
		vmpool.FeatureLeaseV1, vmpool.FeatureBalloonFPRV1)
}

// effectiveWorkspaceIdle is what the pool will use: poolConfig leaves the field zero when unset,
// and Normalize fills the default on its own copy, so the banner reports the resolved value.
func effectiveWorkspaceIdle(cfg vmpool.Config) time.Duration {
	if cfg.WorkspaceIdle > 0 {
		return cfg.WorkspaceIdle
	}
	return vmpool.DefaultWorkspaceIdle
}

// standbyHeadroomLabel is what the banner prints for the resolved headroom: the
// number, or "full" for +Inf (the pre-#644 charge). The banner is the rung record
// for this knob — a density ladder is not readable without knowing which charge
// model priced its standbys (#644), the same reason it prints slots and D.
func standbyHeadroomLabel(cfg vmpool.Config) string {
	h := cfg.StandbyHeadroom
	if h == 0 {
		h = vmpool.DefaultStandbyHeadroom
	}
	if math.IsInf(h, 1) {
		return "full"
	}
	return strconv.FormatFloat(h, 'g', -1, 64)
}

// launcherFor maps a VMMKind to a Launcher.
//
// NO HOST-EXECUTION FALLBACK, deliberately and permanently. vmpool.FakeLauncher runs
// commands with host bash and is reachable only from vmpoolctl; wiring it here would
// put agent-authored code inside the privileged process, which is strictly worse than
// today's container (spec §3.3, §3.5). Spec §6's "KVM unavailable at startup" row
// says fail the unit at start — and the strongest form of that is having no code path
// that could do otherwise. §8's "nothing executes outside a VM" gate pins it.
//
// get and snapDir are threaded through (rather than read from the environment
// inline) so this function stays a pure mapping from already-resolved config to a
// Launcher — the same shape poolConfig above already uses. perVMBytes is
// vmpool.PerVMBytes(cfg) (Task 17, hardware-corrections D1): the SAME figure
// admission control charges per VM, threaded into both arms' CgroupMemoryMaxBytes
// below so jailer's --cgroup memory.max= (Firecracker) and systemd-run --scope's
// -p MemoryMax= (Cloud Hypervisor) can never drift from a second, independently
// maintained constant — there must be exactly one number, computed once in main(),
// not re-derived per arm.
func launcherFor(kind vmpool.VMMKind, get func(string) string, snapDir string, perVMBytes int64) (vmpool.Launcher, error) {
	switch kind {
	case vmpool.Firecracker, vmpool.CloudHypervisor:
		// Fix round 9: the actual Firecracker/CloudHypervisor option construction
		// used to be hand-rolled here AND, separately, in cmd/vmpoolctl/main.go's
		// launcher() — two copies that already drifted once (round 3's CloudHypervisor
		// fix landed here but not there). vmpool.LauncherFromEnv is now the one place
		// that builds either arm's options; this function's own job shrinks to what
		// only it should decide — that "fake" and anything else are refused, so
		// microvm-worker structurally has no host-execution fallback (spec §3.5), the
		// one thing this file must NOT delegate to a helper vmpoolctl also calls.
		//
		// "microvm-worker" (last argument) is CloudHypervisor's chvRunDirName, not a
		// path: fix round 10 stopped hardcoding a fixed /run/... RunDir default in
		// favor of a same-device sibling of snapshotDir (chvDefaultRunDir, in
		// launcher_env.go — see its doc comment and LauncherFromEnv's CloudHypervisor
		// case for why /run could never actually work here once Restore started
		// hardlinking snapshot files into it). This name only has to differ from
		// vmpoolctl's own ("vmpoolctl") so the two never derive the identical default
		// directory when pointed at the same snapshotDir.
		return vmpool.LauncherFromEnv(kind, get, snapDir, perVMBytes, "microvm-worker")
	default:
		return nil, fmt.Errorf("SH_VMM=%q must be %q or %q; there is no host-execution fallback (spec §3.5)",
			kind, vmpool.Firecracker, vmpool.CloudHypervisor)
	}
}

// sweptJailWait bounds settleSweep's wait for VMMs the orphan sweep killed to stop answering
// on their API sockets. The same few seconds as the sweep's own wait for them to exit
// (vmpool's sweepExitWait), for the same teardown.
const sweptJailWait = 5 * time.Second

// settleSweep decides whether the worker may go on to Probe after an orphan sweep (#797).
//
// A cgroup the sweep reports as stuck still holds a process SIGKILL has not ended, so the
// start fails naming it: going on would place the probe's VM in a pooled cgroup name the
// stuck one still holds. Otherwise, when the sweep removed anything, it waits (bounded) for
// every jail's API socket to have no listener — heldJails is vmpool.WaitForHeldJails in
// production — because a killed VMM can still be answering there while the kernel tears it
// down, and Probe's first Restore would then be refused by the launcher's collision guard,
// failing a start that a short wait would have let through. A socket still held when
// the wait ends fails the start too, naming the VM ids.
func settleSweep(res vmpool.SweepResult, heldJails func(time.Duration) []string) error {
	if len(res.Stuck) > 0 {
		return fmt.Errorf("orphan sweep: VM cgroup(s) %v still hold a process that has not exited after SIGKILL; "+
			"refusing to start beside it", res.Stuck)
	}
	if res.Swept == 0 {
		return nil
	}
	if held := heldJails(sweptJailWait); len(held) > 0 {
		return fmt.Errorf("orphan sweep: a live VMM still answers on the API socket of VM id(s) %v %s after the sweep; "+
			"refusing to probe into a collision", held, sweptJailWait)
	}
	return nil
}

// --- Item 5 (fix round): verify the manifest's recorded InstanceType against the
// running host. This is ADDITIVE to the existing verify+pin+probe block in main():
// man.Verify above only checks the snapshot's own internal hashes, never the host
// it is about to be restored onto, and spec §2.4 requires identical hardware for a
// restore to be safe at all (device/BAR/CPU-feature assumptions baked into the
// paused VM state). None of vmpool's existing exported API is touched.

// instanceTypeCheckOverrideEnv opts a host OUT of this check for deliberate
// cross-host use (e.g. local dev, or a documented compatible substitute type). Off
// by default: silence here would mean every worker on the fleet restoring onto the
// wrong hardware and finding out only when a guest first misbehaves.
const instanceTypeCheckOverrideEnv = "SH_ALLOW_INSTANCE_TYPE_MISMATCH"

// metadataTimeout bounds each individual cloud metadata probe. These services only
// answer on the host's own link-local address and either respond in single-digit
// milliseconds or not at all (wrong cloud, or no metadata service present) --
// generous enough to tolerate a slow VM, short enough that probing three clouds in
// turn on a bare-metal box costs a human-imperceptible fraction of a second.
const metadataTimeout = 300 * time.Millisecond

// detectHostInstanceType identifies the machine microvm-worker is running on, in
// the same vocabulary build-snapshot.sh's manifest records for instance_type.
//
// Fix-round-2 item C: build-snapshot.sh's detect_host_instance_type (deploy/
// microvm/build-snapshot.sh) auto-detects the build host using THIS EXACT
// precedence -- EC2 IMDSv2, then GCP metadata, then Azure IMDS, then DMI
// product_name -- and only lets --instance-type override that when explicitly
// passed. That pairing is deliberate: if you change the order (or add/remove a
// probe) here, change it there too, or a manifest and the worker verifying it
// will silently drift onto different hardware identities again.
//
// It tries each cloud provider's metadata service in turn -- generalized beyond EC2
// deliberately, since nothing here should assume the fleet is EC2-only -- and falls
// back to a stable, non-cloud host identity when none answer, so bare-metal and
// other-hypervisor hosts still get a real check instead of none.
func detectHostInstanceType(ctx context.Context) string {
	t, _ := hostInstanceType(ctx)
	return t
}

// hostInstanceType is detectHostInstanceType, and whether the answer came from a cloud
// metadata service (false: the DMI fallback, stableHostIdentity). The fallback is also what a
// cloud host reads when its metadata service is slower than metadataTimeout, so a mismatch
// read from it may be no mismatch at all; -probe-restore does not bar a build on one.
func hostInstanceType(ctx context.Context) (string, bool) {
	if t := ec2InstanceType(ctx); t != "" {
		return t, true
	}
	if t := gcpMachineType(ctx); t != "" {
		return t, true
	}
	if t := azureVMSize(ctx); t != "" {
		return t, true
	}
	return stableHostIdentity(), false
}

func metadataGET(ctx context.Context, url string, headers map[string]string) string {
	ctx, cancel := context.WithTimeout(ctx, metadataTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return ""
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return ""
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(body))
}

// ec2InstanceType speaks IMDSv2: a token must be minted (PUT /latest/api/token)
// before EC2's metadata service will answer any meta-data GET.
func ec2InstanceType(ctx context.Context) string {
	tctx, cancel := context.WithTimeout(ctx, metadataTimeout)
	defer cancel()
	treq, err := http.NewRequestWithContext(tctx, http.MethodPut, "http://169.254.169.254/latest/api/token", nil)
	if err != nil {
		return ""
	}
	treq.Header.Set("X-aws-ec2-metadata-token-ttl-seconds", "60")
	tresp, err := http.DefaultClient.Do(treq)
	if err != nil {
		return ""
	}
	defer func() { _ = tresp.Body.Close() }()
	if tresp.StatusCode != http.StatusOK {
		return ""
	}
	tokBytes, err := io.ReadAll(io.LimitReader(tresp.Body, 256))
	if err != nil {
		return ""
	}
	token := strings.TrimSpace(string(tokBytes))
	return metadataGET(ctx, "http://169.254.169.254/latest/meta-data/instance-type",
		map[string]string{"X-aws-ec2-metadata-token": token})
}

// gcpMachineType asks GCE's metadata server, which answers any request carrying the
// Metadata-Flavor header without further auth.
func gcpMachineType(ctx context.Context) string {
	raw := metadataGET(ctx, "http://metadata.google.internal/computeMetadata/v1/instance/machine-type",
		map[string]string{"Metadata-Flavor": "Google"})
	// GCE returns "projects/<num>/machineTypes/<type>"; take the trailing segment so
	// this is comparable to what build-snapshot.sh recorded.
	if idx := strings.LastIndex(raw, "/"); idx >= 0 {
		return raw[idx+1:]
	}
	return raw
}

// azureVMSize asks Azure IMDS, which (like GCE) answers any request carrying its
// required header without further auth.
func azureVMSize(ctx context.Context) string {
	return metadataGET(ctx,
		"http://169.254.169.254/metadata/instance/compute/vmSize?api-version=2021-02-01",
		map[string]string{"Metadata": "true"})
}

// stableHostIdentity is the non-cloud fallback, used when no metadata service
// answered. /sys/class/dmi/id/product_name is set by firmware/the hypervisor and
// stable across reboots on real hardware and most non-cloud hypervisors alike;
// runtime.GOOS/GOARCH is the last resort so this always returns SOMETHING rather
// than an empty string a caller might mistake for "no host identity exists".
func stableHostIdentity() string {
	if b, err := os.ReadFile("/sys/class/dmi/id/product_name"); err == nil {
		if s := strings.TrimSpace(string(b)); s != "" {
			return s
		}
	}
	return runtime.GOOS + "/" + runtime.GOARCH
}

// verifyInstanceType refuses loudly, naming both values, when the manifest's
// recorded InstanceType does not match what detect reports for the running host --
// unless the operator has explicitly opted out via instanceTypeCheckOverrideEnv.
// detect is injected (rather than called directly) so tests exercise this without
// touching the network. An empty manifestType (an old manifest predating this
// field) or an undetectable host both fail OPEN, not closed: this check is meant to
// catch a real, recorded mismatch, not to block startup when there is nothing to
// compare.
func verifyInstanceType(get func(string) string, manifestType string, detect func(context.Context) string) error {
	if manifestType == "" {
		return nil
	}
	if skip, err := strconv.ParseBool(get(instanceTypeCheckOverrideEnv)); err == nil && skip {
		log.Printf("microvm-worker: %s=true, skipping instance-type verification (snapshot recorded %q)",
			instanceTypeCheckOverrideEnv, manifestType)
		return nil
	}
	host := detect(context.Background())
	if host == "" || host == manifestType {
		return nil
	}
	return fmt.Errorf("snapshot was built on instance type %q but this host reports %q "+
		"(spec §2.4: restore requires identical hardware; set %s=true to override deliberately)",
		manifestType, host, instanceTypeCheckOverrideEnv)
}

// checkWorkspaceImage refuses a Firecracker worker whose SH_WORKSPACE_IMAGE_MB is larger
// than the snapshot's workspace drive, naming both sizes, before the attach stream opens
// (#907). Without it a misconfigured worker fails its startup probe with only
// `mount /workspace exited 32`, which does not say why. Cloud Hypervisor's /workspace is a
// virtio-fs directory with no drive to size, so the check does not apply there.
func checkWorkspaceImage(vmm vmpool.VMMKind, get func(string) string, man vmpool.Manifest) error {
	if vmm != vmpool.Firecracker {
		return nil
	}
	imageMB, err := envInt64(get, "SH_WORKSPACE_IMAGE_MB", vmpool.LegacyWorkspaceImageMB)
	if err != nil {
		return err
	}
	return vmpool.CheckWorkspaceImage(man, env(get, "SH_SNAPSHOT_IMAGE", "default"), imageMB)
}

// serveOnce is one pass of the reconnect loop: read the token, attach, then serve until the
// session ends. It returns the token error and the stream error apart, and how long the session
// lasted (zero when none started). A failed token read never reaches attach: no dial is made with
// any other credential (template auto-install spec §4.2). The attempt's context is cancelled on
// return, so the stream is torn down before the re-dial even when Serve ended it on its own
// (ErrEgressWedged); left open, the relay refuses the re-dial as a duplicate sandbox_id.
func serveOnce(
	ctx context.Context,
	token func() (string, error),
	attach func(context.Context) (pb.SandboxWorker_AttachClient, error),
	serve func(context.Context, pb.SandboxWorker_AttachClient) error,
) (tokenErr, err error, lasted time.Duration) {
	// Re-read before every dial, so a renewed token file is used at the next reconnect. There is
	// no idle-time rotation here (unlike cmd/worker): the relay never closes a worker-token
	// stream at its token's expiry (spec §3.4), so a renewal costs no reattach.
	bearer, tokenErr := token()
	if tokenErr != nil {
		return tokenErr, nil, 0
	}
	attemptCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	attachCtx := metadata.AppendToOutgoingContext(attemptCtx, "authorization", "Bearer "+bearer)
	stream, err := attach(attachCtx)
	if err != nil {
		return nil, err, 0
	}
	log.Printf("microvm-worker: attached, serving execs")
	start := time.Now()
	err = serve(attachCtx, stream)
	return nil, err, time.Since(start)
}

// tokenSettingsProblem is the start-up check that at most one of SANDBOX_TOKEN and
// SANDBOX_TOKEN_FILE is set. cmd/worker lets the file win; here that would be wrong: a worker with
// a static token is admitted only by it (spec §3.4), so preferring the file's signed token would
// make every attach fail. install-host.sh writes exactly one, so both means a hand edit.
func tokenSettingsProblem(get func(string) string) error {
	if get("SANDBOX_TOKEN") != "" && get("SANDBOX_TOKEN_FILE") != "" {
		return errors.New("set SANDBOX_TOKEN or SANDBOX_TOKEN_FILE, not both (a worker with a static token is admitted only by it)")
	}
	return nil
}

func nextBackoff(d time.Duration) time.Duration { return min(d*2, backoffMax) }

func jitter(d time.Duration) time.Duration {
	return d + time.Duration(rand.Int64N(int64(d/2)+1))
}

// diagStats is the wire shape of SH_DIAG_STATS_ADDR's /stats, kept separate from
// vmpool.Stats on purpose: this is a contract something outside the process parses, and it
// should not change silently because an internal field was renamed. Field-for-field
// otherwise, and the two maps are stringified the way vmpoolctl already does it.
type diagStats struct {
	InFlight             int   `json:"inFlight"`
	ActiveRuns           int   `json:"activeRuns"`
	ParkedRuns           int   `json:"parkedRuns"`
	StandbysResident     int   `json:"standbysResident"`
	IdleStandbyResidency int   `json:"idleStandbyResidency"`
	CommittedBytes       int64 `json:"committedBytes"`
	// The PAUSED component of committedBytes (#644), beside the total for the same
	// reason BudgetEvictions sits beside Refusals["memory-budget"]: only the pair
	// tells a density ladder whether the ceiling it stopped on was running VMs (a
	// real memory bound) or the standby booking (bookkeeping). Field-for-field with
	// vmpool.Stats otherwise.
	StandbyCommittedBytes int64  `json:"standbyCommittedBytes"`
	WarmAcquires          uint64 `json:"warmAcquires"`
	// Reported by the worker rather than recorded by the driver from what it believes it
	// set. Every E11 microVM rung ever recorded swept c to 64 against a 4-slot cap the
	// driver never set and never wrote down, and at every point measured so far it was
	// this -- not the pool -- that set throughput (#305). A rung record must not be
	// readable without its slot count.
	MaxConcurrent int `json:"maxConcurrent"`
	// Keyed by cause. "exhausted" is the one that means replenishment is behind the Exec
	// rate; "first-exec" is a session's unavoidable first restore. A bare total conflates
	// them, and a density knee can only be attributed to the former.
	ColdAcquires      map[string]uint64 `json:"coldAcquires"`
	Refusals          map[string]uint64 `json:"refusals"`
	Replenishments    uint64            `json:"replenishments"`
	ReplenishFailures uint64            `json:"replenishFailures"`
	DestroyFailures   uint64            `json:"destroyFailures"`
	// Both "the deferral did not apply" reasons, each with its own number: a saturated reaper
	// and an unreadable barrier are different problems and the first thing to check when a
	// deferral arm measures flat.
	ReapsInline       uint64 `json:"reapsInline"`
	BarrierUnobserved uint64 `json:"barrierUnobserved"`
	TimeoutsClamped   uint64 `json:"timeoutsClamped"`
	// Only meaningful NEXT TO refusals["memory-budget"], which is why it is exposed here
	// rather than left as an internal counter: this number alone cannot distinguish
	// "eviction is absorbing the pressure" from "eviction has run out of idle standbys
	// and the budget is genuinely too small" (#452). Stats.BudgetEvictions has the
	// reading instructions.
	BudgetEvictions uint64 `json:"budgetEvictions"`
	// Lease mode (vmpool.Stats' lease fields). omitempty, so a worker that never served a
	// lease -- every per-Exec worker -- serves exactly the /stats it served before.
	LeaseVMs            int               `json:"leaseVMs,omitempty"`
	LeaseExecuting      int               `json:"leaseExecuting,omitempty"`
	LeaseCommittedBytes int64             `json:"leaseCommittedBytes,omitempty"`
	LeaseEnds           map[string]uint64 `json:"leaseEnds,omitempty"`
	// Lease hints (vmpool.Stats' LeaseHint fields), omitempty: a worker with SH_LEASE_HINTS
	// off serves the /stats it served before.
	LeaseHints               map[string]uint64 `json:"leaseHints,omitempty"`
	LeaseHintSessions        int               `json:"leaseHintSessions,omitempty"`
	LeaseHintSessionsEvicted uint64            `json:"leaseHintSessionsEvicted,omitempty"`
	LeaseHintSessionsLost    uint64            `json:"leaseHintSessionsLost,omitempty"`
	LeaseHintsNoLease        uint64            `json:"leaseHintsNoLease,omitempty"`
	LeaseHintLinesSuppressed uint64            `json:"leaseHintLinesSuppressed,omitempty"`
	// Per-build memory peaks (#1064), omitempty for the same reason as the lease fields: a
	// worker whose launcher measures neither figure serves exactly the /stats it served
	// before. A worker serves one template build, so these ARE that build's figures.
	// The sample counts are part of the reading, not decoration -- a p95 over 3 Execs and
	// one over 30,000 are different claims, and 0 samples means not measured.
	GuestPeakMaxKB     int64  `json:"guestPeakMaxKB,omitempty"`
	GuestPeakP95KB     int64  `json:"guestPeakP95KB,omitempty"`
	GuestPeakSamples   uint64 `json:"guestPeakSamples,omitempty"`
	PrivDirtyPeakMaxKB int64  `json:"privDirtyPeakMaxKB,omitempty"`
	PrivDirtyPeakP95KB int64  `json:"privDirtyPeakP95KB,omitempty"`
	PrivDirtySamples   uint64 `json:"privDirtySamples,omitempty"`
	// OOM kills over the build's Execs (#1117), omitempty likewise: the total, and the Execs
	// that reported a count; read the total against the count, absent meaning not measured.
	OOMKills       uint64 `json:"oomKills,omitempty"`
	OOMKillSamples uint64 `json:"oomKillSamples,omitempty"`
	// The relay session's own counters (#705), apart from the pool's: refusals at the
	// connection's admission limit (MaxConcurrent running + session.QueueCap queued) left no
	// trace before, so a density run could hit that cap without any figure naming it.
	Session diagSessionStats `json:"session"`
}

// diagSessionStats is session.Stats on the wire; see diagStats on why it is a separate shape.
type diagSessionStats struct {
	QueueFullRefusals uint64 `json:"queueFullRefusals"`
	DeferredFrames    uint64 `json:"deferredFrames"`
	DeferredNow       int64  `json:"deferredNow"`
	WedgedConnections uint64 `json:"wedgedConnections"`
}

func toDiagSessionStats(st session.Stats) diagSessionStats {
	return diagSessionStats{
		QueueFullRefusals: st.QueueFullRefusals,
		DeferredFrames:    st.DeferredFrames,
		DeferredNow:       st.DeferredNow,
		WedgedConnections: st.WedgedConnections,
	}
}

func toDiagStats(st vmpool.Stats, maxConcurrent int) diagStats {
	out := diagStats{
		MaxConcurrent:         maxConcurrent,
		InFlight:              st.InFlight,
		ActiveRuns:            st.ActiveRuns,
		ParkedRuns:            st.ParkedRuns,
		StandbysResident:      st.StandbysResident,
		IdleStandbyResidency:  st.IdleStandbyResidency,
		CommittedBytes:        st.CommittedBytes,
		StandbyCommittedBytes: st.StandbyCommittedBytes,
		WarmAcquires:          st.WarmAcquires,
		ColdAcquires:          map[string]uint64{},
		Refusals:              map[string]uint64{},
		Replenishments:        st.Replenishments,
		ReplenishFailures:     st.ReplenishFailures,
		DestroyFailures:       st.DestroyFailures,
		ReapsInline:           st.ReapsInline,
		BarrierUnobserved:     st.BarrierUnobserved,
		TimeoutsClamped:       st.TimeoutsClamped,
		BudgetEvictions:       st.BudgetEvictions,
		LeaseVMs:              st.LeaseVMs,
		LeaseExecuting:        st.LeaseExecuting,
		LeaseCommittedBytes:   st.LeaseCommittedBytes,
		GuestPeakMaxKB:        st.GuestPeakMaxKB,
		GuestPeakP95KB:        st.GuestPeakP95KB,
		GuestPeakSamples:      st.GuestPeakSamples,
		PrivDirtyPeakMaxKB:    st.PrivDirtyPeakMaxKB,
		PrivDirtyPeakP95KB:    st.PrivDirtyPeakP95KB,
		PrivDirtySamples:      st.PrivDirtySamples,
		OOMKills:              st.OOMKills,
		OOMKillSamples:        st.OOMKillSamples,
	}
	if len(st.LeaseEnds) > 0 {
		out.LeaseEnds = make(map[string]uint64, len(st.LeaseEnds))
		for k, v := range st.LeaseEnds {
			out.LeaseEnds[string(k)] = v
		}
	}
	if len(st.LeaseHints) > 0 {
		out.LeaseHints = make(map[string]uint64, len(st.LeaseHints))
		for k, v := range st.LeaseHints {
			out.LeaseHints[string(k)] = v
		}
	}
	out.LeaseHintSessions = st.LeaseHintSessions
	out.LeaseHintSessionsEvicted = st.LeaseHintSessionsEvicted
	out.LeaseHintSessionsLost = st.LeaseHintSessionsLost
	out.LeaseHintsNoLease = st.LeaseHintsNoLease
	out.LeaseHintLinesSuppressed = st.LeaseHintLinesSuppressed
	for k, v := range st.ColdAcquires {
		out.ColdAcquires[string(k)] = v
	}
	for k, v := range st.Refusals {
		out.Refusals[string(k)] = v
	}
	return out
}

// diagStatsMux serves the pool's real acquire counters for SH_DIAG_STATS_ADDR.
//
// This exists because e11-density.sh's coldAcquireRate is a latency-classification proxy
// (Execs slower than SH_E11_COLD_LATENCY_MS), which measured 13x off at c=8 and ~250x off
// at c=16 against the true rate, and cannot be fixed by tuning that threshold: Acquire is
// 0.3% of an Exec, so no end-to-end latency threshold separates warm from cold. vmpool has
// always maintained the real figures; until now only vmpoolctl could read them (#306).
//
// Deliberately its OWN mux, never http.DefaultServeMux: this package imports
// _ "net/http/pprof", whose handlers register on the default mux at import time, so
// serving /stats there would mean enabling counters also exposed heap contents, goroutine
// dumps and command lines. That exposure is SH_DIAG_PPROF's documented, opt-in bargain
// (#308) and must not arrive behind a different variable.
func diagStatsMux(statsFn func() vmpool.Stats, sessionStatsFn func() session.Stats, maxConcurrent int) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/stats", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		out := toDiagStats(statsFn(), maxConcurrent)
		out.Session = toDiagSessionStats(sessionStatsFn())
		if err := json.NewEncoder(w).Encode(out); err != nil {
			log.Printf("microvm-worker: SH_DIAG_STATS_ADDR encode failed: %v", err)
		}
	})
	return mux
}

func main() {
	// Arguments select a one-shot mode (runCLI: -verify-snapshot DIR, -probe-restore DIR, -fence-times); the worker itself
	// takes none, it is configured by its environment.
	if len(os.Args) > 1 {
		os.Exit(runCLI(os.Args[1:], os.Getenv, os.Stdout, os.Stderr))
	}
	// Opt-in profiling. OFF unless SH_DIAG_PPROF names a bind address, because pprof
	// serves goroutine dumps, heap contents and command lines to anyone who can reach
	// it -- bind loopback (127.0.0.1:6060) and reach it over ssh, never 0.0.0.0.
	//
	// It is here because its absence cost a day: the worker's hot path could only be
	// localised by SIGQUIT-ing it (which kills it) after a block profile turned out to
	// be unavailable. See #305.
	if addr := os.Getenv("SH_DIAG_PPROF"); addr != "" {
		runtime.SetBlockProfileRate(10000) // ~1 sample per 10us blocked
		runtime.SetMutexProfileFraction(5)
		go func() {
			log.Printf("microvm-worker: SH_DIAG_PPROF listening on %s: %v", addr, http.ListenAndServe(addr, nil))
		}()
	}

	get := os.Getenv
	cfg, err := poolConfig(get)
	if err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	sh, err := sharedConfig(get, &cfg)
	if err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	// snapDir must be resolved before launcherFor: the Firecracker arm's
	// FirecrackerOptions.SnapshotDir IS this directory (the golden vmstate/memfile/
	// kernel/rootfs/agent/manifest.json set), not cfg.SnapshotDir itself, which is
	// only the parent directory a specific image lives under.
	snapDir := filepath.Join(cfg.SnapshotDir, env(get, "SH_SNAPSHOT_IMAGE", "default"))
	perVM, err := launcherVMBytes(cfg)
	if err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	lc, err := launcherFor(cfg.VMM, get, snapDir, perVM)
	if err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	// Loaded before New, which decides LeaseEnabled from the manifest's features; it is
	// still verified below, before anything is served.
	man, err := vmpool.LoadManifest(snapDir)
	if err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	// Before New and the attach stream: a workspace image larger than the snapshot's drive
	// would fail only at the startup probe, with `mount /workspace exited 32` (#907).
	if err := checkWorkspaceImage(cfg.VMM, get, man); err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	cfg.ManifestFeatures = man.Features

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// lost is vmpool's OnStorageLost: the guard's, until a signal begins graceful shutdown.
	// The handler is installed here in shared mode, so a signal during the storage wait
	// below ends it cleanly; unshared, where it always was, just before the dial loop.
	lost := &shutdownGate{}
	handleSignals := sync.OnceFunc(func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		go func() {
			<-sig
			log.Println("microvm-worker: signal received, shutting down")
			lost.shutdown()
			cancel()
		}()
	})
	// Unshared, the guard is never attached and vmpool never reports storage lost, so its
	// fence cannot run; it only answers StorageHealthy, true.
	g := selffence.New(selffence.Config{}, func(reason string) {
		log.Printf("microvm-worker: storage lost outside shared mode, not fencing: %s", reason)
	})
	var lf *lateFence
	// The hostname names this host's storage probe (shared mode) and is recorded in each
	// lease's open record, so a lease another host adopts ends host_moved (vmpool.Config.Hostname).
	hostname, herr := os.Hostname()
	if sh.Shared {
		handleSignals()
		if herr != nil {
			log.Fatalf("microvm-worker: hostname for the storage probe: %v", herr)
		}
		chrootBase := env(get, "SH_CHROOT_BASE", vmpool.DefaultChrootBase)
		if g, lf, err = startShared(ctx, sh, cfg.WorkspaceRoot, chrootBase, hostname); err != nil {
			log.Printf("microvm-worker: stopped before the shared root answered a probe: %v", err)
			return
		}
		// Host-local: the startup probe runs before Adopt, so its workspace must not be
		// on the shared root (vmpool.Config.ProbeDir).
		cfg.ProbeDir = filepath.Join(chrootBase, "_probe")
	} else if herr != nil {
		// Unshared, only the lease-end reason needs it: unknown ends every lease worker_restart.
		log.Printf("microvm-worker: hostname: %v; leases open at start end worker_restart", herr)
	}
	if herr == nil {
		cfg.Hostname = hostname
	}
	lost.lost = g.StorageLost
	cfg.OnStorageLost = lost.storageLost
	cfg.StorageHealthy = g.Healthy
	// From here to Probe a failure is lf.fatalf: after a shared-mode fence it waits for the
	// fence's exit 75 rather than exit 1 because of the VMs the fence killed.
	pool, err := vmpool.New(cfg, lc, vmpool.RealClock())
	if err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	defer func() { _ = pool.Close() }()
	if lf != nil {
		lf.setPool(pool)
	}

	// Verify, pin and probe BEFORE the Attach stream opens, because registration IS
	// the live stream (remote-worker/DESIGN.md:29-30): a worker that registers and then
	// discovers it cannot restore has already been given work. Spec §6: fail at start,
	// not on a user's first request.
	// SH_VERIFY_MEMFILE=1 re-hashes the memory file too (a version-2 manifest): a full read
	// of the guest's RAM image, so off by default; the build hashes it.
	// The verify cache (verifyCachePath; SH_VERIFY_CACHE=0 turns it off) spares the
	// re-hash of a file whose identity is unchanged since a full hash on this host matched
	// the manifest; the comparison with the manifest is made either way.
	verifyCache, err := verifyCachePath(get, snapDir)
	if err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	if err := man.VerifyWith(snapDir, vmpool.VerifyOptions{Memfile: get("SH_VERIFY_MEMFILE") == "1", Cache: verifyCache}); err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	if err := verifyInstanceType(get, man.InstanceType, detectHostInstanceType); err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	// SH_TEMPLATE_RECORD: the template record this worker serves (template-build.sh's),
	// checked against the snapshot and the worker's own identity. Unset: no check, as before.
	if rec := get("SH_TEMPLATE_RECORD"); rec != "" {
		if err := verifyTemplateRecord(rec, man, env(get, "SH_SNAPSHOT_IMAGE", "default"),
			get("SANDBOX_ID"), strings.TrimSpace(get("SANDBOX_TEMPLATE"))); err != nil {
			lf.fatalf("microvm-worker: %v", err)
		}
		log.Printf("microvm-worker: template record %s matches the snapshot (manifest %s, image %s)", rec, man.Hash, man.SourceImageDigest)
	}
	unpin, err := vmpool.PinMemoryFile(filepath.Join(snapDir, "memfile"))
	if err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	defer func() { _ = unpin() }()

	// Task 17 (spec §6's #1 practical failure: a worker crash leaks VMs). Both steps
	// below run before Probe, in the same "fail at start, not on a user's first
	// request" posture as everything else in this block.
	soft, hard, err := vmpool.RaiseMemlockLimit()
	if err != nil {
		lf.fatalf("microvm-worker: RLIMIT_MEMLOCK: %v", err)
	}
	// Recorded, per spec §7.5: a kernel limit mistaken for a density ceiling fails at
	// 500 VMs after working at 20, indistinguishably from the real thing.
	log.Printf("microvm-worker: RLIMIT_MEMLOCK soft=%d hard=%d", soft, hard)

	// Orphans from a previous incarnation. Spec §6's #1 practical failure: without this,
	// a crash-restart loop leaks VMs at the crash rate and every density number after it
	// is a fiction. Arm-agnostic (hardware-corrections D3): this walks whatever either
	// VMM's cgroup-creation mechanism left under the slice, keyed on cgroup.procs pids
	// rather than process names (D8: cloud-hypervisor's comm is truncated to 15 chars by
	// the kernel, so a name-based sweep would silently miss that arm's orphans).
	//
	// The sweep is fail-closed (final review H1): it touches only cgroup directories
	// this pool itself named, and never its own. What it declined is logged as well as
	// what it swept, because a filter that has narrowed to nothing and a slice that
	// genuinely has no orphans are otherwise indistinguishable from the outside — and
	// the shipped unit's own Slice=microvm-vms.slice guarantees at least one skip
	// (microvm-worker.service, this process's own cgroup), so an EMPTY skip list on a
	// systemd-started worker is itself the anomaly worth seeing.
	//
	// SH_PARENT_CGROUP is slice-RELATIVE, because jailer refuses an absolute
	// --parent-cgroup outright (verified on hardware; see vmpool.DefaultParentCgroup).
	// Only the sweep needs it absolute, and deriving it here rather than configuring it
	// twice is what stops the sweep and the launcher from pointing at different places --
	// which is exactly what shipped: the sweep at a path that did not exist, so it
	// no-oped silently, and the launcher at a bare slice name, so every VM cgroup landed
	// OUTSIDE the slice systemd accounts.
	parentCgroup := env(get, "SH_PARENT_CGROUP", vmpool.DefaultParentCgroup)
	if err := vmpool.ValidateParentCgroup(parentCgroup); err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	sweepPath := vmpool.ParentCgroupPath(parentCgroup)
	// Under systemd the slice is created before this unit starts, so an absent path is a
	// misconfiguration and the sweep would silently do nothing -- section 6's #1
	// mitigation disabled without a word. Outside systemd (gates, vmpoolctl, a dev box)
	// absence is normal, so it is a warning there. systemd sets INVOCATION_ID for every
	// unit it starts.
	if _, statErr := os.Stat(sweepPath); statErr != nil {
		if get("INVOCATION_ID") != "" {
			lf.fatalf("microvm-worker: SH_PARENT_CGROUP=%q resolves to %s, which does not exist, "+
				"so the orphan sweep would do nothing and crash-leaked VMs from a previous "+
				"incarnation would stay resident against the memory gate. Note systemd expands a "+
				"dashed slice name into a hierarchy, so the unit microvm-vms.slice lives at %q",
				parentCgroup, sweepPath, vmpool.DefaultParentCgroup)
		}
		log.Printf("microvm-worker: orphan sweep skipped: %s does not exist (normal outside systemd)", sweepPath)
	} else if res, err := vmpool.SweepOrphans(sweepPath); err != nil {
		log.Printf("microvm-worker: orphan sweep: %v", err)
	} else {
		log.Printf("microvm-worker: orphan sweep: %s", res.Summary())
		if err := settleSweep(res, func(d time.Duration) []string { return vmpool.WaitForHeldJails(lc, d) }); err != nil {
			lf.fatalf("microvm-worker: %v", err)
		}
	}

	if err := pool.Probe(context.Background()); err != nil {
		lf.fatalf("microvm-worker: %v", err)
	}
	log.Printf("microvm-worker: snapshot %s verified and pinned (%s, built %s on %s)",
		man.Image, man.Hash, man.BuiltAt.Format(time.RFC3339), man.InstanceType)

	// Opt-in by SH_CONTROL_SOCKET: the template host agent's drain-if-idle (control.go). The
	// value is checked here, binding nothing; the socket is bound just before the dial loop,
	// after every start-up check that can log.Fatalf (which skips defers and would leave the
	// socket file behind). A value set and not honourable stops the unit, as RELAY_TLS does.
	controlPath, err := controlSocketPath(get)
	if err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}

	relayAddr := env(get, "RELAY_ADDR", "localhost:8443")
	if err := tokenSettingsProblem(get); err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	// SANDBOX_TOKEN_FILE unset: SANDBOX_TOKEN (default dev-token), read once, exactly as before.
	// Set: the file, re-read before every dial. Unreadable or empty at boot is a misconfiguration
	// (the host agent writes it before it installs, spec §4.1): fail loudly, as for RELAY_TLS.
	token := session.TokenSource(get)
	if _, err := token(); err != nil {
		log.Fatalf("microvm-worker: %v", err)
	}
	useTLS, err := strconv.ParseBool(env(get, "RELAY_TLS", "false"))
	if err != nil {
		// Same posture as cmd/worker: this gates whether the bearer token crosses the
		// wire in cleartext, so the worker refuses to guess.
		log.Fatalf("microvm-worker: RELAY_TLS=%q is not a boolean", get("RELAY_TLS"))
	}
	maxConcurrent, err := workerMaxConcurrent(get)
	if err != nil {
		// Same posture as RELAY_TLS above: a value the operator clearly meant to set, and that
		// the worker cannot honour, stops the unit rather than being silently replaced by a
		// default that would misreport the run's slot count.
		log.Fatalf("microvm-worker: %v", err)
	}

	// Opt-in, and separate from SH_DIAG_PPROF so obtaining the counters does not require
	// exposing heap dumps and command lines. Bind loopback and reach it over ssh. Placed
	// here, after maxConcurrent is resolved, because /stats reports it: the driver should
	// record the slot count the worker is actually using, not the one it believes it set.
	// The session is built below, after the listener starts; until then its counters read zero.
	var sessForStats atomic.Pointer[session.Session]
	sessionStats := func() session.Stats {
		if s := sessForStats.Load(); s != nil {
			return s.Stats()
		}
		return session.Stats{}
	}
	if addr := env(get, "SH_DIAG_STATS_ADDR", ""); addr != "" {
		statsSrv := &http.Server{
			Addr:              addr,
			Handler:           diagStatsMux(pool.Stats, sessionStats, maxConcurrent),
			ReadHeaderTimeout: 5 * time.Second,
		}
		go func() {
			log.Printf("microvm-worker: SH_DIAG_STATS_ADDR listening on %s: %v", addr, statsSrv.ListenAndServe())
		}()
		defer func() { _ = statsSrv.Close() }()
	}

	creds, err := session.TransportCredentials(useTLS, env(get, "RELAY_CA_FILE", ""))
	if err != nil {
		// Same posture as RELAY_TLS: a trust setting the operator clearly meant, and that cannot be
		// honoured, stops the unit rather than dialing with the wrong trust.
		log.Fatalf("microvm-worker: %v", err)
	}
	conn, err := grpc.NewClient(relayAddr, session.DialOptions(creds)...)
	if err != nil {
		log.Fatalf("microvm-worker: dial %s: %v", relayAddr, err)
	}
	defer conn.Close()
	client := pb.NewSandboxWorkerClient(conn)

	handleSignals()

	// Capabilities are NOT probed from the worker's own PATH here: the commands run in
	// a guest, so the worker's PATH says nothing about what an Exec can use. They come
	// from the golden snapshot's manifest loaded above instead, which the build script
	// fills by probing INSIDE the guest before snapshotting; an empty manifest field
	// advertises nothing rather than lying. HelloCapabilities adds the reserved
	// sbx:lease-processes-v1 when this worker serves the process kinds (ruling P5-R37), so
	// the relay never forwards one to a worker that cannot.
	// moca.dev/build: the manifest hash verified above, so a session pinned to a build runs only here
	// (combined control plane spec §3.4).
	labels := session.WithBuild(session.Labels(os.LookupEnv, "microvm"), man.Hash)
	// Shared mode only: the hook is what advertises sbx:welcome-v1, so an unshared Hello is
	// unchanged. An attach with no accepted welcome within SH_WELCOME_SECONDS is ended.
	attach := func(c context.Context) (pb.SandboxWorker_AttachClient, error) { return client.Attach(c) }
	// It also gates serving per attach: nothing is dispatched until this attach's welcome has
	// been accepted (welcomeWatch.serving). The hook also asks for the relay's liveness frames
	// (sbx:relay-liveness-v1): after a welcome that offers them, an attach with no frame for
	// session.LivenessDeadline is ended (livenessWatch), and SH_RELAY_LIVENESS=1 refuses a relay
	// that offers none.
	var welcome func(session.Welcome) error
	var serving func() bool
	var onFrame func()
	var watch *welcomeWatch
	var live *livenessWatch
	if sh.Shared {
		watch = newWelcomeWatch(sh.WelcomeBound, realAfter)
		live = newLivenessWatch(realAfter)
		welcome = live.hook(watch.hook(onWelcome(pool, g, true, sh.RequireLiveness)))
		serving = watch.serving
		onFrame = live.frame
		attach = lf.gate(watch.attach(live.attach(attach)))
	}
	sess := session.New(session.Config{
		OnWelcome:     welcome,
		Liveness:      sh.Shared,
		OnFrame:       onFrame,
		Serving:       serving,
		SandboxID:     env(get, "SANDBOX_ID", "sbx-microvm-1"),
		Image:         env(get, "SANDBOX_IMAGE", ""),
		Trust:         env(get, "SANDBOX_TRUST", "untrusted"),
		Capabilities:  vmpool.HelloCapabilities(cfg, man.Capabilities),
		MaxConcurrent: maxConcurrent,
		Labels:        labels,
	}, vmpool.Runner{Pool: pool,
		// SH_EXEC_TIMING=1: one exec-timing line per Exec, the container worker's format plus the
		// VM phases and CPU, for benchmarks comparing the tiers. Off unless exactly 1.
		Timing: get("SH_EXEC_TIMING") == "1",
		// The exec line's template= and manifest= (#1117): the Hello's template label and
		// the manifest hash verified above, so a line joins to its build without the unit's
		// environment.
		Template: labels[session.TemplateLabelKey], Manifest: man.Hash})
	sessForStats.Store(sess)

	// slots is in the banner because this tier's default is 16 while the shipped unit sets
	// no WORKER_MAX_CONCURRENT: without it an upgrade moves 4 -> 16 dispatch slots with
	// nothing in journalctl naming the number, and /stats is gated behind the opt-in
	// SH_DIAG_STATS_ADDR. cmd/worker logs the same thing as capacity=%d. #305's own thesis
	// is that a run whose slots came from a typo must not look like a run that chose them.
	log.Printf("microvm-worker: relay=%s sandbox_id=%s tls=%v vmm=%s D=%d guest=%dMiB budget=%dMiB slots=%d standby_headroom=%s mem_floor=%dMiB workspace_idle=%s %s labels=%v",
		relayAddr, env(get, "SANDBOX_ID", "sbx-microvm-1"), useTLS, cfg.VMM,
		cfg.StandbyDepth, cfg.GuestRAMBytes>>20, cfg.MaxCommittedBytes>>20, maxConcurrent,
		standbyHeadroomLabel(cfg), cfg.HostMemFloorBytes>>20,
		effectiveWorkspaceIdle(cfg), leaseBanner(cfg), labels)
	if w := slotBudgetWarning(cfg, maxConcurrent); w != "" {
		log.Printf("microvm-worker: %s", w)
	}
	if w := balloonWarning(cfg.ManifestFeatures); w != "" {
		log.Printf("microvm-worker: %s", w)
	}
	if w := leaseTimingWarning(cfg); w != "" {
		log.Printf("microvm-worker: %s", w)
	}

	// The last start-up step that can fail: nothing after it calls log.Fatalf, so the deferred
	// stop always runs and removes the socket file.
	if controlPath != "" {
		stopControl, err := serveControl(controlPath, pool.DrainIfIdle)
		if err != nil {
			log.Fatalf("microvm-worker: %v", err)
		}
		defer stopControl()
	}

	serve := func(c context.Context, st pb.SandboxWorker_AttachClient) error { return sess.Serve(c, st) }
	if watch != nil {
		serve = live.serve(watch.serve(serve))
	}
	backoff := backoffMin
	for ctx.Err() == nil {
		tokenErr, err, lasted := serveOnce(ctx, token, attach, serve)
		detach(ctx, g)
		if lasted > 30*time.Second {
			backoff = backoffMin
		}
		if ctx.Err() != nil {
			break
		}
		wait := jitter(backoff)
		if tokenErr != nil {
			// No stream ended, and the fix is the file, not the relay: retried with the dial's backoff.
			log.Printf("microvm-worker: cannot read %v; retrying in %s", tokenErr, wait.Round(time.Millisecond))
		} else {
			log.Printf("microvm-worker: stream ended (%v); reconnecting in %s", err, wait.Round(time.Millisecond))
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		backoff = nextBackoff(backoff)
	}
	log.Println("microvm-worker: stopped")
}
