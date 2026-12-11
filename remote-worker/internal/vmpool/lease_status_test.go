package vmpool

import (
	"testing"
	"time"
)

// #1254: a live lease's status reports the resolved idle timeout and page-cache drop the
// worker applies, so a client can show real seconds instead of "worker default".
func TestLeaseStatusProtoEffectiveLimits(t *testing.T) {
	st := leaseStatusProto(LeaseInfo{
		State:       LeaseActive,
		IdleTimeout: 300 * time.Second, // timing: a payload value for the pure status mapper, not a wait
		CacheDrop:   30 * time.Second,
	})
	if st.IdleTimeoutS != 300 {
		t.Fatalf("IdleTimeoutS = %d, want 300", st.IdleTimeoutS)
	}
	if st.EffectiveCacheDropS != 30 {
		t.Fatalf("EffectiveCacheDropS = %d, want 30", st.EffectiveCacheDropS)
	}

	// The worker's drop off is a negative delay: report 0, never a wrapped uint32.
	off := leaseStatusProto(LeaseInfo{State: LeaseActive, CacheDrop: -time.Second})
	if off.EffectiveCacheDropS != 0 {
		t.Fatalf("EffectiveCacheDropS (off) = %d, want 0", off.EffectiveCacheDropS)
	}

	// A sub-second delay rounds up, matching the whole seconds the guest is given.
	sub := leaseStatusProto(LeaseInfo{State: LeaseActive, CacheDrop: 500 * time.Millisecond})
	if sub.EffectiveCacheDropS != 1 {
		t.Fatalf("EffectiveCacheDropS (sub-second) = %d, want 1", sub.EffectiveCacheDropS)
	}

	// No live lease: both are zero.
	none := leaseStatusProto(LeaseInfo{State: LeaseNone})
	if none.EffectiveCacheDropS != 0 || none.IdleTimeoutS != 0 {
		t.Fatalf("no lease: idle=%d drop=%d, want 0/0", none.IdleTimeoutS, none.EffectiveCacheDropS)
	}
}
