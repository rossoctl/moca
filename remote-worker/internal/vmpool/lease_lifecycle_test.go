package vmpool

import (
	"context"
	"errors"
	"regexp"
	"testing"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
)

// coldAfter runs one lease Exec on "k" and returns its cold cause.
func coldAfter(t *testing.T, p *pool, at string) ColdCause {
	t.Helper()
	var ph Phases
	if _, err := p.ExecPhased(context.Background(), "k", leaseExec("next", 1), &capturingSink{}, &ph); err != nil {
		t.Fatalf("%s: Exec: %v", at, err)
	}
	return ph.Cold
}

// The Exec after a lease ends is cold because the lease ended: a leased run keeps no
// standbys, so its cause is lease-ended, not exhausted (inside StandbyIdle) or parked
// (after it). Past WorkspaceIdle the run is gone, and it is a first Exec again.
func TestColdCauseAfterALeaseEnds(t *testing.T) {
	cases := []struct {
		name  string
		after func(t *testing.T, p *pool, clk *fakeClock)
		want  ColdCause
	}{
		{"inside StandbyIdle", func(t *testing.T, p *pool, clk *fakeClock) {}, ColdLeaseEnded},
		{"after StandbyIdle", func(t *testing.T, p *pool, clk *fakeClock) {
			clk.Advance(p.cfg.StandbyIdle + p.cfg.ReclaimScanInterval) // a sweep lands past the threshold
			waitFor(t, "the run is parked", func() bool {
				p.mu.Lock()
				defer p.mu.unlockQuiet()
				rp := p.runs["k"]
				return rp != nil && rp.parked
			})
		}, ColdLeaseEnded},
		{"after WorkspaceIdle", func(t *testing.T, p *pool, clk *fakeClock) {
			clk.Advance(p.cfg.WorkspaceIdle + p.cfg.ReclaimScanInterval)
			waitFor(t, "the run is dropped", func() bool {
				p.mu.Lock()
				defer p.mu.unlockQuiet()
				return p.runs["k"] == nil
			})
		}, ColdFirstExec},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p, lc, clk := leasePool(t, nil)
			mustSetMode(t, p, "k", ModeLease, 1)
			mustExec(t, p, "k", leaseExecIdle("one", 30*time.Second))
			clk.Advance(31 * time.Second)
			leaseEnded(t, p, lc, LeaseEndIdle)
			tc.after(t, p, clk)
			before := p.Stats().ColdAcquires[tc.want]
			if got := coldAfter(t, p, tc.name); got != tc.want {
				t.Fatalf("cold cause = %q, want %q", got, tc.want)
			}
			if got := p.Stats().ColdAcquires[tc.want] - before; got != 1 {
				t.Fatalf("ColdAcquires[%q] grew by %d, want 1", tc.want, got)
			}
		})
	}
}

// The cause is spent by the Exec it explains: the next Exec, on the live lease, is warm,
// with no cause.
func TestLeaseEndedCauseIsClearedByTheNextAcquire(t *testing.T) {
	p, lc, clk := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 30*time.Second))
	clk.Advance(31 * time.Second)
	leaseEnded(t, p, lc, LeaseEndIdle)
	if got := coldAfter(t, p, "after the idle end"); got != ColdLeaseEnded {
		t.Fatalf("first Exec after the end: cold cause = %q, want %q", got, ColdLeaseEnded)
	}
	if got := coldAfter(t, p, "on the new lease"); got != "" {
		t.Fatalf("Exec on the live lease: cold cause = %q, want warm", got)
	}
	p.mu.Lock()
	ended := p.runs["k"].leaseEnded
	p.mu.unlockQuiet()
	if ended {
		t.Fatalf("leaseEnded still set while a lease is live")
	}
}

// The lease end line carries how long the lease sat idle (from its last Exec's end, not its
// start), the timeout that applied and its charge. The lease ticker ends it on the tick at
// its 30 s deadline.
func TestLeaseEndLineCarriesTheIdleFacts(t *testing.T) {
	logs := captureLog(t)
	p, lc, clk := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 30*time.Second))
	clk.Advance(10 * time.Second)
	mustExec(t, p, "k", leaseExecIdle("two", 30*time.Second))
	clk.Advance(31 * time.Second)
	leaseEnded(t, p, lc, LeaseEndIdle)
	re := regexp.MustCompile(`vmpool: lease end workspace_key="k" .* reason=idle age=40s idle=30s idle_timeout=30s charge_mib=[1-9][0-9]*`)
	if !re.MatchString(logs.String()) {
		t.Fatalf("no lease end line matching %s in:\n%s", re, logs.String())
	}
}

// A lease its own Exec ends (here cut at the grace limit) was never idle: idle=0s, however
// long the Exec ran.
func TestLeaseEndedByItsExecLogsNoIdle(t *testing.T) {
	logs := captureLog(t)
	p, lc, clk := leasePool(t, func(c *Config) { c.LeaseMaxDuration, c.LeaseGraceLimit = time.Minute, time.Minute })
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	entered, _ := blockRuns(lc)
	errc := execAsync(p, "k", Exec{Command: "long", TimeoutS: MaxExecTimeoutS, Mode: ModeLease, ModeEpoch: 1})
	<-entered
	clk.Advance(2*time.Minute + 5*time.Second)
	if err := <-errc; !errors.Is(err, ErrLeaseEnded) {
		t.Fatalf("err = %v, want ErrLeaseEnded", err)
	}
	leaseEnded(t, p, lc, LeaseEndGraceLimit)
	re := regexp.MustCompile(`vmpool: lease end workspace_key="k" .* reason=grace_limit age=\S+ idle=0s idle_timeout=`)
	if !re.MatchString(logs.String()) {
		t.Fatalf("no lease end line matching %s in:\n%s", re, logs.String())
	}
}

// A lease a set_mode downgrade ends (its stop-all failed) was idle since its last command:
// the end line says how long, not 0s.
func TestLeaseEndedByADowngradeLogsItsIdle(t *testing.T) {
	logs := captureLog(t)
	p, lc, clk := processPool(t)
	lc.setRunFn(func(_ *fakeVM, c Command, _ Sink) (Result, error) {
		if c.Kind == execKindProcessStopAll {
			return Result{TeardownFailed: true}, nil
		}
		return Result{}, nil
	})
	mustSetMode(t, p, "k", ModeLeaseProcesses, 1)
	mustExec(t, p, "k", level2Exec("one", 1))
	clk.Advance(2 * time.Minute)
	if _, err := (Runner{Pool: p}).LeaseControl(t.Context(), "k", pb.LeaseOp_LEASE_OP_SET_MODE, pb.SandboxMode_SANDBOX_MODE_LEASE, 2); err != nil {
		t.Fatalf("LeaseControl set_mode lease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndTeardownFailed)
	re := regexp.MustCompile(`vmpool: lease end workspace_key="k" .* reason=teardown_failed age=2m0s idle=2m0s idle_timeout=`)
	if !re.MatchString(logs.String()) {
		t.Fatalf("no lease end line matching %s in:\n%s", re, logs.String())
	}
}

// A refused acquire runs nothing, so it does not spend the cause: after a memory-budget
// refusal, the retry is still lease-ended, not exhausted.
func TestLeaseEndedCauseSurvivesARefusedAcquire(t *testing.T) {
	p, lc, clk := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 30*time.Second))
	clk.Advance(31 * time.Second)
	leaseEnded(t, p, lc, LeaseEndIdle)

	p.mu.Lock()
	budget := p.cfg.MaxCommittedBytes
	p.cfg.MaxCommittedBytes = 1 << 20
	p.mu.Unlock()
	_, err := p.Exec(t.Context(), "k", leaseExec("refused", 1), &capturingSink{})
	if ReasonOf(err) != RefuseMemoryBudget {
		t.Fatalf("Exec on a 1 MiB budget: err = %v, want %s", err, RefuseMemoryBudget)
	}
	p.mu.Lock()
	p.cfg.MaxCommittedBytes = budget
	p.mu.Unlock()

	if got := coldAfter(t, p, "the retry"); got != ColdLeaseEnded {
		t.Fatalf("retry after the refusal: cold cause = %q, want %q", got, ColdLeaseEnded)
	}
}
