package main

// The liveness watch (host failover §6.4): a shared worker asks the relay for a RelayLiveness
// frame on an interval (session.LivenessCapability), and ends an attach that goes
// session.LivenessDeadline without any frame, so it notices a relay gone silent in 15 s rather
// than in the gRPC keepalive's 30 + 10. The stream ending is what arms the self-fence timer
// (detach). SH_RELAY_LIVENESS=1 makes the frames required: a relay that offers none is refused,
// and -fence-times reports the deadline as T_detect.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
)

// errLivenessLost ends an attach whose relay sent no frame for session.LivenessDeadline. The
// loop re-dials with its usual backoff, and the guard's relay-loss timer runs meanwhile.
var errLivenessLost = errors.New("no frame from the relay within the liveness deadline")

// errRelayNoLiveness refuses, with SH_RELAY_LIVENESS=1, a relay whose welcome offers no usable
// liveness interval (an older relay sends none): the stream ends and the loop re-dials.
var errRelayNoLiveness = errors.New("relay sends no liveness frames (SH_RELAY_LIVENESS=1 requires them); refusing to serve shared workspaces through it")

// relayLiveness reads SH_RELAY_LIVENESS: "1" requires the relay's frames; unset or "0" uses
// them when offered.
func relayLiveness(get func(string) string) (bool, error) {
	switch v := get("SH_RELAY_LIVENESS"); v {
	case "", "0":
		return false, nil
	case "1":
		return true, nil
	default:
		return false, fmt.Errorf("SH_RELAY_LIVENESS=%q must be 0, 1 or unset", v)
	}
}

// livenessUsable is whether a relay's interval lets the deadline hold at least three frames, so
// one lost or late frame never ends an attach.
func livenessUsable(interval time.Duration) bool {
	return interval > 0 && interval <= session.LivenessDeadline/3
}

// livenessWatch ends an attach whose relay goes quiet. It is armed for session.LivenessDeadline
// when the welcome hook accepts a welcome with a usable interval, never before: the hook runs
// Adopt inline on the receive loop, where no frame is read. Every frame read re-arms it (frame,
// session.Config.OnFrame), and its expiry cancels the stream's context, as welcomeWatch's does.
// seq names the current timer, so one replaced by a re-arm, or from an earlier attach, does
// nothing when it fires late.
type livenessWatch struct {
	after func(time.Duration, func()) selffence.Timer

	mu     sync.Mutex
	seq    uint64
	cancel context.CancelFunc // the current attach's stream context
	timer  selffence.Timer    // nil when not armed
	ended  bool               // the current attach was ended by the watch
}

func newLivenessWatch(after func(time.Duration, func()) selffence.Timer) *livenessWatch {
	return &livenessWatch{after: after}
}

// attach wraps serveOnce's dial: the stream is opened on a context the watch can cancel.
func (w *livenessWatch) attach(dial func(context.Context) (pb.SandboxWorker_AttachClient, error)) func(context.Context) (pb.SandboxWorker_AttachClient, error) {
	return func(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
		ctx, cancel := context.WithCancel(ctx)
		st, err := dial(ctx)
		if err != nil {
			cancel()
			return nil, err
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		w.stopLocked()
		w.cancel, w.ended = cancel, false
		return st, nil
	}
}

// hook wraps the welcome hook: once h accepts a welcome whose interval is usable, the deadline
// is armed. A welcome without one leaves it unarmed (h refuses it when frames are required).
func (w *livenessWatch) hook(h func(session.Welcome) error) func(session.Welcome) error {
	return func(wl session.Welcome) error {
		if err := h(wl); err != nil {
			return err
		}
		if livenessUsable(wl.LivenessInterval) {
			w.mu.Lock()
			w.armLocked()
			w.mu.Unlock()
		}
		return nil
	}
}

// frame is session.Config.OnFrame: a frame from the relay re-arms an armed deadline.
func (w *livenessWatch) frame() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.timer != nil {
		w.armLocked()
	}
}

func (w *livenessWatch) armLocked() {
	w.stopLocked()
	w.seq++
	seq, cancel := w.seq, w.cancel
	w.timer = w.after(session.LivenessDeadline, func() { w.expired(seq, cancel) })
}

func (w *livenessWatch) stopLocked() {
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
}

func (w *livenessWatch) expired(seq uint64, cancel context.CancelFunc) {
	w.mu.Lock()
	if seq != w.seq || w.timer == nil {
		w.mu.Unlock()
		return
	}
	w.timer, w.ended = nil, true
	w.mu.Unlock()
	log.Printf("microvm-worker: no frame from the relay within %v; ending the attach", session.LivenessDeadline)
	cancel()
}

// serve wraps serveOnce's serve: it stops the deadline when the stream ends, and reports an
// attach the watch ended as errLivenessLost.
func (w *livenessWatch) serve(serve func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
	return func(ctx context.Context, st pb.SandboxWorker_AttachClient) error {
		err := serve(ctx, st)
		w.mu.Lock()
		ended := w.ended
		w.stopLocked()
		w.mu.Unlock()
		if ended {
			return fmt.Errorf("%w (%v)", errLivenessLost, err)
		}
		return err
	}
}
