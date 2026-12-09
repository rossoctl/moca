package vmpool

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	ga "github.com/rossoctl/moca/remote-worker/internal/guestagent"
)

// #1117: an Exec's memory outcome on every path, compatible both ways. A new host asks
// for an End on errors (error_end) and reads both answers; an old agent ignores the key
// and keeps sending KindError; an old host never asks, and a new agent keeps KindError
// for it (guestagent's TestAgentKeepsKindErrorForAnOldHost).

func int64p(n int64) *int64 { return &n }

// The host asks for an End on errors in every request, commands and process kinds alike.
func TestGuestRequestAsksForAnEndOnErrors(t *testing.T) {
	for _, c := range []Command{
		{Command: "true"},
		{Command: "true", Lease: true},
		{Command: "npm run dev", Lease: true, Kind: ExecKindProcessStart, Process: ProcessArgs{Name: "web"}},
	} {
		if req := guestRequest(c, OutputCapBytes, time.Now()); !req.ErrorEnd {
			t.Errorf("request for %+v does not set ErrorEnd", c)
		}
	}
}

// A new agent's error End is the same error a KindError makes -- same text, same
// guestTimedOut -- plus the figures, and none of an End's success-only fields.
func TestRunOverConnReadsAnErrorEndAsTheSameGuestError(t *testing.T) {
	var gotReq ga.Request
	conn := fakeGuest(t, func(rw io.ReadWriteCloser, req ga.Request) {
		gotReq = req
		_ = ga.WriteJSON(rw, ga.KindEnd, ga.End{Error: ga.TimeoutMessage(7), GuestPeakKB: 401408,
			OOMKills: int64p(2), DroppedStdout: 5, ExitCode: 9, TeardownFailed: true, Aborted: true,
			Tracked: []ga.TrackedProcess{{ID: "1", State: ga.TrackedRunning}}})
	})
	res, err := runOverConn(context.Background(), conn, Command{Command: "sleep 30", TimeoutS: 7, CapBytes: OutputCapBytes}, &capturingSink{}, time.Now())
	if !gotReq.ErrorEnd {
		t.Fatal("the request did not ask for an End on errors")
	}
	if !errors.Is(err, ErrGuest) || !guestTimedOut(err) {
		t.Fatalf("err = %v, want a guest error that guestTimedOut reads as the guest's timeout", err)
	}
	if want := ErrGuest.Error() + ": timeout:7"; err.Error() != want {
		t.Fatalf("err = %q, want %q, the text a KindError gives", err, want)
	}
	if res.GuestPeakKB != 401408 || res.OOMKills == nil || *res.OOMKills != 2 || res.DroppedStdout != 5 {
		t.Fatalf("res = %+v, want the error End's figures", res)
	}
	if res.ExitCode != 0 || res.TeardownFailed || res.Aborted || res.Tracked != nil {
		t.Fatalf("res = %+v carries an error End's success-only fields", res)
	}
}

// A new host with an old agent: KindError, as always, and nothing measured. The same
// error as the error End above, so no caller can tell the two agents apart but by figures.
func TestRunOverConnStillReadsAnOldAgentsKindError(t *testing.T) {
	conn := fakeGuest(t, func(rw io.ReadWriteCloser, req ga.Request) {
		_ = ga.WriteFrame(rw, ga.KindError, []byte(ga.TimeoutMessage(7)))
	})
	res, err := runOverConn(context.Background(), conn, Command{Command: "sleep 30", TimeoutS: 7, CapBytes: OutputCapBytes}, &capturingSink{}, time.Now())
	if want := ErrGuest.Error() + ": timeout:7"; err == nil || err.Error() != want || !guestTimedOut(err) {
		t.Fatalf("err = %v, want %q read as the guest's timeout", err, want)
	}
	if res.GuestPeakKB != 0 || res.OOMKills != nil {
		t.Fatalf("res = %+v, want nothing measured", res)
	}

	// An old agent's success End has no oom_kills: not measured, never 0.
	conn = fakeGuest(t, func(rw io.ReadWriteCloser, req ga.Request) {
		_ = ga.WriteFrame(rw, ga.KindEnd, []byte(`{"exit_code":0,"dropped_stdout":0,"dropped_stderr":0,"guest_peak_kb":1000}`))
	})
	res, err = runOverConn(context.Background(), conn, Command{Command: "true", CapBytes: OutputCapBytes}, &capturingSink{}, time.Now())
	if err != nil || res.OOMKills != nil || res.GuestPeakKB != 1000 {
		t.Fatalf("res = %+v, err %v; want no OOM count from an old agent's End", res, err)
	}
}

// Both ends real: this host and this agent, over a pipe. The guest's own timeout comes
// back as the same guest timeout, now on an End.
func TestRunOverConnAgainstTheAgentGetsTheTimeoutOnAnEnd(t *testing.T) {
	a, err := ga.NewAgent(ga.AgentOptions{WorkDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewAgent: %v", err)
	}
	defer a.Close()
	host, guest := net.Pipe()
	go func() { _ = a.ServeConn(guest) }()
	_, err = runOverConn(context.Background(), host, Command{Command: "sleep 30", TimeoutS: 1, CapBytes: OutputCapBytes}, &capturingSink{}, time.Now())
	if want := ErrGuest.Error() + ": timeout:1"; err == nil || err.Error() != want || !guestTimedOut(err) {
		t.Fatalf("err = %v, want %q read as the guest's timeout", err, want)
	}
}

// The exec line carries the OOM count, the build, and the figures of a failed Exec.
func TestRunnerExecLogCarriesTheOOMCountAndTheBuild(t *testing.T) {
	p, lc, _ := testPool(t)
	var lines []string
	prev := execLog
	execLog = func(format string, a ...any) { lines = append(lines, fmt.Sprintf(format, a...)) }
	t.Cleanup(func() { execLog = prev })
	r := Runner{Pool: p, Template: "swe-lite", Manifest: "sha256:abc123"}

	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		return Result{GuestPeakKB: 2048000, OOMKills: int64p(1)}, &guestError{msg: "parked shell ended before its sentinel: EOF"}
	})
	if _, err := r.Run(context.Background(), wexec.Spec{ReqID: 3, Command: "true", WorkspaceKey: "sess-oom"}, newFrameSink()); err == nil {
		t.Fatal("Run succeeded; want the guest's error")
	}
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{OOMKills: int64p(0)}, nil })
	_, _ = r.Run(context.Background(), wexec.Spec{ReqID: 4, Command: "true", WorkspaceKey: "sess-oom"}, newFrameSink())
	lc.setRunFn(nil) // an old agent: no count
	_, _ = Runner{Pool: p}.Run(context.Background(), wexec.Spec{ReqID: 5, Command: "true", WorkspaceKey: "sess-oom"}, newFrameSink())

	if len(lines) != 3 {
		t.Fatalf("got %d exec lines, want 3: %q", len(lines), lines)
	}
	for i, want := range []string{
		` guest_peak_kb=2048000 `,
		` oom_kills=1 template="swe-lite" manifest="sha256:abc123"`,
	} {
		if !strings.Contains(lines[0], want) {
			t.Errorf("failed Exec's line %q lacks %q (%d)", lines[0], want, i)
		}
	}
	if !strings.Contains(lines[1], ` oom_kills=0 template="swe-lite"`) {
		t.Errorf("line %q lacks a measured oom_kills=0", lines[1])
	}
	if !strings.Contains(lines[2], ` oom_kills=-1 template="" manifest=""`) {
		t.Errorf("line %q lacks oom_kills=-1 (not measured) and the empty build", lines[2])
	}
}

// /stats: the OOM kills over the build's Execs, a failed Exec's and a lease's included,
// and an unmeasured Exec is not a sample.
func TestStatsCountsTheOOMKills(t *testing.T) {
	p, lc, _ := testPool(t)
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		return Result{OOMKills: int64p(2)}, &guestError{msg: "timeout:5"}
	})
	_, _ = p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{})
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{OOMKills: int64p(0)}, nil })
	_, _ = p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{})
	lc.setRunFn(nil)
	_, _ = p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{})
	if st := p.Stats(); st.OOMKills != 2 || st.OOMKillSamples != 2 {
		t.Fatalf("OOM kills = %d over %d samples, want 2 over 2", st.OOMKills, st.OOMKillSamples)
	}

	lp, llc, _ := leasePool(t, nil)
	llc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{OOMKills: int64p(1)}, nil })
	mustSetMode(t, lp, "k", ModeLease, 1)
	mustExec(t, lp, "k", leaseExec("work", 1))
	if st := lp.Stats(); st.OOMKills != 1 || st.OOMKillSamples != 1 {
		t.Fatalf("lease OOM kills = %d over %d samples, want 1 over 1", st.OOMKills, st.OOMKillSamples)
	}
}

// The lease's guest timeout keeps the lease when it arrives as an error End, as it does
// as a KindError (TestLeaseGuestTimeoutKeepsTheLease), and its figures are recorded.
func TestLeaseGuestTimeoutOnAnErrorEndKeepsTheLease(t *testing.T) {
	p, lc, _ := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	before := liveLease(p, "k")
	lc.setRunFn(func(_ *fakeVM, c Command, _ Sink) (Result, error) {
		conn := fakeGuest(t, func(rw io.ReadWriteCloser, req ga.Request) {
			_ = ga.WriteJSON(rw, ga.KindEnd, ga.End{Error: ga.TimeoutMessage(req.TimeoutS), GuestPeakKB: 50000, OOMKills: int64p(1)})
		})
		return runOverConn(context.Background(), conn, c, &capturingSink{}, time.Now())
	})
	_, err := p.Exec(t.Context(), "k", Exec{Command: "sleep", TimeoutS: 5, Mode: ModeLease, ModeEpoch: 1}, &capturingSink{})
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("err = %v, want ErrTimeout", err)
	}
	if l := liveLease(p, "k"); l == nil || l != before {
		t.Fatalf("the lease after the guest's own timeout = %p, want the same lease %p", l, before)
	}
	st := p.Stats()
	if st.GuestPeakMaxKB != 50000 || st.OOMKills != 1 {
		t.Fatalf("stats: guest peak max %d, OOM kills %d; want the timed-out Exec's 50000 and 1", st.GuestPeakMaxKB, st.OOMKills)
	}
	if n := st.LeaseEnds[LeaseEndAgentDead]; n != 0 {
		t.Fatalf("LeaseEnds[agent_dead] = %d, want 0", n)
	}
}
