package main

// -fence-times (host failover §6.4): the worker's own terms in the takeover bound, printed for
// the host agent, which reports them in its inventory's `fence` beside the host's Ceph session
// settings. The control plane checks the bound from what hosts report, so each term is read here
// from the setting or the constant the worker itself runs with, never from a copy of its value.
//
// freezeS is the freeze watch's bound, on the Ceph side of the bound: T_ceph + freezeS (plan 4b D7).
//
// The worker's side of the bound is detect + fsync + self + flush, not detect + self + flush: the
// self-fence timer starts (detach, main.go) only once Serve has returned, and Serve first waits for
// the Execs in flight, whose end-of-Exec workspace fsync is bounded by T_fsync. So the control
// plane adds fsyncS to the worker's term as well as checking it against the Ceph session timeout.

import (
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// fenceTimes is -fence-times' line, in whole seconds.
type fenceTimes struct {
	SelfFenceS int64 `json:"selfFenceS"` // T_self: SH_WORKER_SELF_FENCE_SECONDS, as sharedConfig reads it
	FsyncS     int64 `json:"fsyncS"`     // T_fsync: SH_EXEC_FSYNC_SECONDS, as poolConfig reads it
	DetectS    int64 `json:"detectS"`    // T_detect: the liveness deadline with SH_RELAY_LIVENESS=1, else the keepalive's ping and answer
	FlushS     int64 `json:"flushS"`     // T_flush: the fence's bounded steps
	FreezeS    int64 `json:"freezeS"`    // the freeze watch's FreezeTick + FreezeBound, added to T_ceph
}

// readFenceTimes reads the terms from the worker's environment, through envSeconds as the worker
// does, with the worker's defaults; a value the worker would refuse is its error.
func readFenceTimes(get func(string) string) (fenceTimes, error) {
	selfFence, fsync := selffence.DefaultSelfFenceAfter, vmpool.DefaultExecFsyncTimeout
	if err := envSeconds(get, "SH_WORKER_SELF_FENCE_SECONDS", &selfFence); err != nil {
		return fenceTimes{}, err
	}
	if err := envSeconds(get, "SH_EXEC_FSYNC_SECONDS", &fsync); err != nil {
		return fenceTimes{}, err
	}
	// What the worker enforces, not what its relay last offered (host failover §6.4): only a
	// worker that requires the relay's frames is sure to end a silent attach within the liveness
	// deadline; one that does not may sit behind a relay that sends none, on the keepalive alone.
	// SH_WORKSPACE_SHARED is not read: the host agent runs this with only the term lines of a
	// worker's env (fence_env), so it could not tell. An unshared worker with SH_RELAY_LIVENESS=1
	// so reports 15 and enforces nothing, which is harmless: it writes no shared root, so no
	// takeover waits on it.
	requireLiveness, err := relayLiveness(get)
	if err != nil {
		return fenceTimes{}, err
	}
	detect := session.KeepaliveTime + session.KeepaliveTimeout
	if requireLiveness {
		detect = session.LivenessDeadline
	}
	s := func(d time.Duration) int64 { return int64(d / time.Second) }
	return fenceTimes{
		SelfFenceS: s(selfFence),
		FsyncS:     s(fsync),
		DetectS:    s(detect),
		// The fence waits on storage in two steps, the pool's Close and the root's syncfs, each
		// bounded by fenceCloseBound (fence, shared.go): the longest it takes to exit.
		FlushS: s(2 * fenceCloseBound),
		// A worker frozen for under T_ceph thaws with its Ceph session alive; the watch fences it
		// at most FreezeTick + FreezeBound after the thaw (plan 4b D7), so its last write precedes
		// T_ceph + freezeS from the freeze.
		FreezeS: s(selffence.FreezeTick + selffence.FreezeBound),
	}, nil
}

// printFenceTimes is -fence-times: the terms as one JSON line on stdout, exit 0; a setting the
// worker would refuse is logged on stderr, exit 2.
func printFenceTimes(get func(string) string, stdout, stderr io.Writer) int {
	ft, err := readFenceTimes(get)
	if err != nil {
		fmt.Fprintf(stderr, "microvm-worker: -fence-times: %v\n", err)
		return 2
	}
	b, err := json.Marshal(ft)
	if err != nil {
		fmt.Fprintf(stderr, "microvm-worker: -fence-times: %v\n", err)
		return 2
	}
	fmt.Fprintf(stdout, "%s\n", b)
	return 0
}
