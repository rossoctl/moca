package session

import "time"

// LivenessCapability is the Hello capability that asks the relay for a RelayLiveness frame on
// an interval (host failover §6.4; the relay's RELAY_LIVENESS_CAPABILITY, the same string). The
// relay honours it only beside WelcomeCapability, since the welcome is what says the interval.
const LivenessCapability = "sbx:relay-liveness-v1"

// LivenessDeadline is how long a worker that gets liveness frames goes without any ServerFrame
// before it ends its attach (T_detect with frames, host failover §6.4). A relay interval is
// usable only when at least three frames fit in it, so one lost or late frame never ends an
// attach; packages/sandbox-relay/test/liveness-coupling.test.ts pins the relay's
// RELAY_LIVENESS_MS against it.
const LivenessDeadline = 15 * time.Second

// Welcome is what the relay's Welcome frame says.
type Welcome struct {
	// EpochChecked: the relay enforces the workspace ownership-epoch check for this attach.
	EpochChecked bool
	// LivenessInterval is how often the relay sends a RelayLiveness frame on this stream; 0 when
	// it sends none (the Hello did not ask, or the relay predates the frame).
	LivenessInterval time.Duration
}

// welcomeOf reads a Welcome frame.
func welcomeOf(w interface {
	GetEpochChecked() bool
	GetLivenessIntervalMs() uint32
}) Welcome {
	return Welcome{
		EpochChecked:     w.GetEpochChecked(),
		LivenessInterval: time.Duration(w.GetLivenessIntervalMs()) * time.Millisecond,
	}
}
