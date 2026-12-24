package vmpool

import (
	"strings"
	"testing"
	"time"
)

// leasePoolOnHost is leasePoolOn with Hostname and SharedWorkspaces set: shared, the pool
// ends the leases open at start only at Adopt, as a takeover worker does.
func leasePoolOnHost(t *testing.T, root string, clk *fakeClock, hostname string, shared bool) *pool {
	t.Helper()
	plentyOfHostMemory(t)
	lc := newLeaseLauncher()
	p, err := New(Config{
		VMM:               lc.Kind(),
		SnapshotDir:       t.TempDir(),
		WorkspaceRoot:     root,
		MaxRuns:           16,
		MaxCommittedBytes: 32 << 30,
		ManifestFeatures:  []string{FeatureLeaseV1},
		SharedWorkspaces:  shared,
		Hostname:          hostname,
	}, lc, clk)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = p.Close() })
	return p.(*pool)
}

// openLeaseOnHost opens a lease for key on a worker on host, and stops that worker with the
// lease open, as a lost host leaves it.
func openLeaseOnHost(t *testing.T, root string, clk *fakeClock, host string) {
	t.Helper()
	p := leasePoolOnHost(t, root, clk, host, false)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	if s := loadLeaseState(root, "k"); s.Open == nil || s.Open.Host != host {
		t.Fatalf("state after the lease opened = %+v, want the open record to name host %q", s, host)
	}
	if err := p.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

// Host failover §7: a lease open on host A that a worker on host B adopts ends host_moved,
// is counted and audited as such, and is reported once.
func TestAdoptOnAnotherHostEndsHostMoved(t *testing.T) {
	logs := captureLog(t)
	root := t.TempDir()
	clk := newFakeClock()
	openLeaseOnHost(t, root, clk, "host-a")

	p := leasePoolOnHost(t, root, clk, "host-b", true)
	if err := p.Adopt(); err != nil {
		t.Fatalf("Adopt: %v", err)
	}
	ev := p.LeaseStatus("k").Pending
	if ev == nil || ev.State != "end" || ev.Reason != LeaseEndHostMoved || ev.Mode != ModeLease {
		t.Fatalf("pending after the takeover = %+v, want end host_moved in mode lease", ev)
	}
	if s := loadLeaseState(root, "k"); s.Open != nil {
		t.Fatalf("file after the takeover = %+v, want no open lease", s)
	}
	st := p.Stats().LeaseEnds
	if st[LeaseEndHostMoved] != 1 || st[LeaseEndWorkerRestart] != 0 {
		t.Fatalf("LeaseEnds = %v, want host_moved 1 and worker_restart 0", st)
	}
	if n := strings.Count(logs.String(), "reason=host_moved"); n != 1 {
		t.Fatalf("host_moved audit lines = %d, want 1 in:\n%s", n, logs.String())
	}
}

// The same host restarting, a pool with no hostname, and a state file written before the
// open record had a host (Review Focus 5) all end worker_restart.
func TestLeaseOpenAtStartEndsWorkerRestartUnlessMoved(t *testing.T) {
	for _, tc := range []struct {
		name, opener, adopter string
	}{
		{name: "same host", opener: "host-a", adopter: "host-a"},
		{name: "adopter hostname unknown", opener: "host-a", adopter: ""},
		{name: "no host in the state file", opener: "", adopter: "host-b"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			clk := newFakeClock()
			if tc.opener == "" {
				leftOpenLease(t, root, "k")
			} else {
				openLeaseOnHost(t, root, clk, tc.opener)
			}
			p := leasePoolOnHost(t, root, clk, tc.adopter, true)
			if err := p.Adopt(); err != nil {
				t.Fatalf("Adopt: %v", err)
			}
			requireWorkerRestartEnd(t, root, "k")
			if n := p.Stats().LeaseEnds[LeaseEndHostMoved]; n != 0 {
				t.Fatalf("LeaseEnds[host_moved] = %d, want 0", n)
			}
		})
	}
}

// Unshared, New ends the open leases: a state file from another host still reads as moved.
func TestUnsharedStartOnAnotherHostEndsHostMoved(t *testing.T) {
	root := t.TempDir()
	clk := newFakeClock()
	openLeaseOnHost(t, root, clk, "host-a")
	clk.Advance(time.Second)
	p := leasePoolOnHost(t, root, clk, "host-b", false)
	if ev := p.LeaseStatus("k").Pending; ev == nil || ev.Reason != LeaseEndHostMoved {
		t.Fatalf("pending after an unshared start on another host = %+v, want end host_moved", ev)
	}
}
