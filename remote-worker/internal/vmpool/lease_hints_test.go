package vmpool

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	"google.golang.org/protobuf/proto"
)

func shadowPool(t *testing.T) (*pool, *leaseLauncher, *fakeClock) {
	t.Helper()
	return leasePool(t, func(c *Config) { c.LeaseHints = LeaseHintsShadow })
}

func mustMarshal(t *testing.T, m proto.Message) []byte {
	t.Helper()
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

func hint(t *testing.T, p *pool, id string, k pb.HintKind, seq uint64) HintOutcome {
	t.Helper()
	return p.LeaseHint("k", mustMarshal(t, &pb.LeaseHintRequest{SessionId: id, Kind: k, Seq: seq}))
}

func sessionKeepalive(t *testing.T, p *pool, id, agent string) {
	t.Helper()
	p.SessionKeepalive("k", mustMarshal(t, &pb.LeaseKeepaliveRequest{SessionId: id, Agent: agent}))
}

// record is a copy of key "k"'s record for id, and whether there is one.
func record(p *pool, id string) (hintSession, bool) {
	p.mu.Lock()
	defer p.mu.unlockQuiet()
	rp := p.runs["k"]
	if rp == nil || rp.hintSessions[id] == nil {
		return hintSession{}, false
	}
	return *rp.hintSessions[id], true
}

func stateOf(t *testing.T, p *pool, id string) sessionState {
	t.Helper()
	s, ok := record(p, id)
	if !ok {
		t.Fatalf("no record for session %q", id)
	}
	return s.state
}

func sessionExec(cmd, id string) Exec {
	e := leaseExec(cmd, 1)
	e.SessionID = id
	return e
}

// captureHintLines collects the hint and session lines for the test.
func captureHintLines(t *testing.T) func() []string {
	t.Helper()
	var mu sync.Mutex
	var lines []string
	prev := hintLogf
	hintLogf = func(format string, a ...any) {
		mu.Lock()
		lines = append(lines, fmt.Sprintf(format, a...))
		mu.Unlock()
	}
	t.Cleanup(func() { hintLogf = prev })
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), lines...)
	}
}

func linesWith(lines []string, parts ...string) int {
	n := 0
	for _, l := range lines {
		all := true
		for _, p := range parts {
			all = all && strings.Contains(l, p)
		}
		if all {
			n++
		}
	}
	return n
}

const (
	turnEnd   = pb.HintKind_HINT_KIND_TURN_END
	turnStart = pb.HintKind_HINT_KIND_TURN_START
	waiting   = pb.HintKind_HINT_KIND_WAITING_ON_USER
	leaving   = pb.HintKind_HINT_KIND_SESSION_END
)

func TestLeaseHintOutcomes(t *testing.T) {
	p, _, _ := shadowPool(t)
	if got := hint(t, p, "s1", turnEnd, 1); got != HintNoWorkspace {
		t.Fatalf("hint before any run = %s, want %s", got, HintNoWorkspace)
	}
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))

	steps := []struct {
		kind pb.HintKind
		seq  uint64
		want HintOutcome
		st   sessionState
	}{
		{turnEnd, 10, HintApplied, sessionAfterTurn},
		{turnEnd, 11, HintRepeat, sessionAfterTurn},
		{turnStart, 11, HintStale, sessionAfterTurn}, // equal seq
		{turnStart, 5, HintStale, sessionAfterTurn},  // older seq
		{waiting, 12, HintApplied, sessionWaiting},
		{turnStart, 13, HintApplied, sessionInTurn},
		{leaving, 14, HintApplied, sessionLeaving},
	}
	for i, s := range steps {
		if got := hint(t, p, "s1", s.kind, s.seq); got != s.want {
			t.Fatalf("step %d (%s seq=%d) = %s, want %s", i, s.kind, s.seq, got, s.want)
		}
		if got := stateOf(t, p, "s1"); got != s.st {
			t.Fatalf("step %d: state %s, want %s", i, got, s.st)
		}
	}
	st := p.Stats()
	if st.LeaseHints[HintApplied] != 4 || st.LeaseHints[HintStale] != 2 || st.LeaseHints[HintRepeat] != 1 ||
		st.LeaseHints[HintNoWorkspace] != 1 || st.LeaseHintsNoLease != 0 {
		t.Fatalf("Stats: hints %v, no lease %d", st.LeaseHints, st.LeaseHintsNoLease)
	}
	// The anonymous session (the untagged Exec) and s1.
	if st.LeaseHintSessions != 2 {
		t.Fatalf("LeaseHintSessions = %d, want 2", st.LeaseHintSessions)
	}
}

// A sender that never stamps seq gets arrival order: a late, older hint still applies. Once a
// stamped hint arrives, a zero seq is at or below it, so stale.
func TestZeroSeqIsUnordered(t *testing.T) {
	p, _, _ := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))

	steps := []struct {
		kind pb.HintKind
		seq  uint64
		want HintOutcome
		st   sessionState
	}{
		{turnEnd, 0, HintApplied, sessionAfterTurn},
		{turnStart, 0, HintApplied, sessionInTurn}, // sent before the turn-end, delivered after
		{turnEnd, 0, HintApplied, sessionAfterTurn},
		{turnStart, 5, HintApplied, sessionInTurn},
		{turnEnd, 0, HintStale, sessionInTurn},
	}
	for i, s := range steps {
		if got := hint(t, p, "s1", s.kind, s.seq); got != s.want {
			t.Fatalf("step %d (%s seq=%d) = %s, want %s", i, s.kind, s.seq, got, s.want)
		}
		if got := stateOf(t, p, "s1"); got != s.st {
			t.Fatalf("step %d: state %s, want %s", i, got, s.st)
		}
	}
}

func TestLeaseHintMalformedAndUnknownKind(t *testing.T) {
	p, _, _ := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	long := strings.Repeat("a", maxHintSessionID+1)
	for name, raw := range map[string][]byte{
		"undecodable":      {0xff, 0xff, 0xff},
		"oversized":        mustMarshal(t, &pb.LeaseHintRequest{SessionId: "s1", Kind: turnEnd, Seq: 1, Agent: strings.Repeat("x", maxHintBytes)}),
		"no session":       mustMarshal(t, &pb.LeaseHintRequest{Kind: turnEnd, Seq: 1}),
		"NUL in session":   mustMarshal(t, &pb.LeaseHintRequest{SessionId: "s\x001", Kind: turnEnd, Seq: 1}),
		"session too long": mustMarshal(t, &pb.LeaseHintRequest{SessionId: long, Kind: turnEnd, Seq: 1}),
	} {
		if got := p.LeaseHint("k", raw); got != HintMalformed {
			t.Errorf("%s: %s, want %s", name, got, HintMalformed)
		}
	}
	// A kind this worker does not know is ignored, not malformed: a later kind's rollout.
	for name, k := range map[string]pb.HintKind{"unspecified": 0, "a later kind": 99} {
		if got := hint(t, p, "s1", k, 1); got != HintUnknownKind {
			t.Errorf("%s: %s, want %s", name, got, HintUnknownKind)
		}
	}
	if _, ok := record(p, "s1"); ok {
		t.Fatal("a malformed or unknown hint opened a record")
	}
	if got := p.LeaseHint("../k", mustMarshal(t, &pb.LeaseHintRequest{SessionId: "s1", Kind: turnEnd, Seq: 1})); got != HintNoWorkspace {
		t.Fatalf("hint on an invalid key = %s, want %s", got, HintNoWorkspace)
	}
	// The workspace is the frame's: a sandbox_id in the request is not read.
	b := mustMarshal(t, &pb.LeaseHintRequest{SandboxId: "other", SessionId: "s1", Kind: turnEnd, Seq: 1})
	if got := p.LeaseHint("k", b); got != HintApplied {
		t.Fatalf("hint with a foreign sandbox_id = %s, want %s on the frame's workspace", got, HintApplied)
	}
}

func TestLeaseHintsOffRecordsNothing(t *testing.T) {
	p, _, _ := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", sessionExec("one", "s1"))
	if got := hint(t, p, "s1", turnEnd, 1); got != HintOff {
		t.Fatalf("hint with hints off = %s, want %s", got, HintOff)
	}
	sessionKeepalive(t, p, "s1", "claude-code")
	if _, ok := record(p, "s1"); ok {
		t.Fatal("hints off kept a session record")
	}
}

// Shadow mode never changes when a lease ends: after a turn end and a session end, the
// lease ends at the idle timeout. off is the control.
func TestShadowHintsNeverEndALease(t *testing.T) {
	idle := 300 * time.Second
	for _, mode := range []LeaseHintsMode{LeaseHintsOff, LeaseHintsShadow} {
		t.Run(mode.String(), func(t *testing.T) {
			p, lc, clk := leasePool(t, func(c *Config) { c.LeaseHints = mode })
			mustSetMode(t, p, "k", ModeLease, 1)
			e := leaseExecIdle("one", idle)
			e.SessionID = "s1"
			mustExec(t, p, "k", e)
			hint(t, p, "s1", turnEnd, 1)
			hint(t, p, "s1", leaving, 2)
			clk.Advance(idle - time.Second)
			leaseAlive(t, p, "a second before the idle end, after a turn end and a session end")
			clk.Advance(2 * time.Second)
			leaseEnded(t, p, lc, LeaseEndIdle)
		})
	}
}

// A lease Exec puts its session in turn and counts while it runs; a hint during it moves
// the record, and the Exec's end does not move it back.
func TestLeaseExecMovesItsSession(t *testing.T) {
	p, lc, _ := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("warm", 1))
	if got := hint(t, p, "s1", turnEnd, 1); got != HintApplied {
		t.Fatalf("turn end = %s", got)
	}

	entered, release := blockRuns(lc)
	done := execAsync(p, "k", sessionExec("two", "s1"))
	<-entered
	if s, _ := record(p, "s1"); s.state != sessionInTurn || s.execs != 1 {
		t.Fatalf("during the Exec: state %s execs %d, want in_turn 1", s.state, s.execs)
	}
	if got := hint(t, p, "s1", turnEnd, 2); got != HintApplied {
		t.Fatalf("turn end during the Exec = %s", got)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("Exec: %v", err)
	}
	if s, _ := record(p, "s1"); s.state != sessionAfterTurn || s.execs != 0 {
		t.Fatalf("after the Exec: state %s execs %d, want after_turn 0", s.state, s.execs)
	}
	// The untagged Exec is the anonymous session.
	if got := stateOf(t, p, ""); got != sessionInTurn {
		t.Fatalf("anonymous session state %s, want in_turn", got)
	}
	// An Exec whose session_id the relay would refuse is not recorded.
	lc.setRunFn(nil)
	mustExec(t, p, "k", sessionExec("three", "s\x00x"))
	if _, ok := record(p, "s\x00x"); ok {
		t.Fatal("an invalid Exec session_id opened a record")
	}
}

// A session that sent keepalives and then none for LeaseKeepaliveLoss is marked gone once,
// unless an Exec of its own is running; the lease, which never opted into the keepalive
// rule, runs on. A later hint brings it back, and says so.
func TestSessionKeepaliveLoss(t *testing.T) {
	lines := captureHintLines(t)
	p, lc, clk := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	e := leaseExecIdle("one", 3600*time.Second)
	mustExec(t, p, "k", e)
	sessionKeepalive(t, p, "s1", "claude-code")
	sessionKeepalive(t, p, "s2", "codex")
	if s, _ := record(p, "s1"); s.state != sessionUnknown || s.agent != "claude-code" {
		t.Fatalf("after a keepalive: %+v, want unknown with its agent", s)
	}
	if linesWith(lines(), `session="s1"`, "event=opened", "by=keepalive", `agent="claude-code"`, "now_ms=") != 1 {
		t.Fatalf("no opened line naming the agent: %q", lines())
	}

	// s2 has an Exec running through the loss window.
	entered, release := blockRuns(lc)
	long := leaseExecIdle("long", 3600*time.Second)
	long.SessionID, long.TimeoutS = "s2", 3600
	done := execAsync(p, "k", long)
	<-entered

	clk.Advance(p.cfg.LeaseKeepaliveLoss - time.Second)
	p.sweepLeases(clk.Now())
	if got := stateOf(t, p, "s1"); got == sessionGone {
		t.Fatal("gone before LeaseKeepaliveLoss")
	}
	clk.Advance(time.Second)
	p.sweepLeases(clk.Now())
	p.sweepLeases(clk.Now())
	if got := stateOf(t, p, "s1"); got != sessionGone {
		t.Fatalf("state %s at LeaseKeepaliveLoss, want gone", got)
	}
	if got := stateOf(t, p, "s2"); got != sessionInTurn {
		t.Fatalf("s2, with its Exec running: %s, want in_turn", got)
	}
	if linesWith(lines(), `session="s1"`, "event=keepalive_lost") != 1 {
		t.Fatalf("keepalive loss not logged exactly once: %q", lines())
	}
	st := p.Stats()
	if st.LeaseHintSessionsLost != 1 || st.LeaseHintSessions != 2 { // the anonymous session and s2 remain
		t.Fatalf("lost %d held %d, want 1 and 2", st.LeaseHintSessionsLost, st.LeaseHintSessions)
	}
	leaseAlive(t, p, "after a session's keepalive loss")
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("Exec: %v", err)
	}

	if got := hint(t, p, "s1", turnEnd, 1); got != HintApplied || stateOf(t, p, "s1") != sessionAfterTurn {
		t.Fatalf("a hint for a gone session: %s, state %s", got, stateOf(t, p, "s1"))
	}
	if linesWith(lines(), `session="s1"`, "event=rejoined", "by=hint") != 1 {
		t.Fatalf("a gone session's hint logged no rejoined line: %q", lines())
	}
}

// Keepalives with no session (an older relay or client) are the anonymous session's; a
// changed agent is logged once; bad bytes or an unknown workspace record nothing.
func TestSessionKeepaliveRecords(t *testing.T) {
	lines := captureHintLines(t)
	p, _, _ := shadowPool(t)
	p.SessionKeepalive("k", nil)
	if _, ok := record(p, ""); ok {
		t.Fatal("a keepalive with no workspace opened a record")
	}
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", sessionExec("one", "s1"))
	p.SessionKeepalive("k", nil)
	if s, ok := record(p, ""); !ok || s.lastKeepalive.IsZero() {
		t.Fatalf("an untagged keepalive: %+v %v, want the anonymous session with a keepalive", s, ok)
	}
	sessionKeepalive(t, p, "s1", "claude-code")
	sessionKeepalive(t, p, "s1", "claude-code")
	if n := linesWith(lines(), `session="s1"`, "event=labelled", `agent="claude-code"`); n != 1 {
		t.Fatalf("%d labelled lines for one agent change, want 1: %q", n, lines())
	}
	// A long label is clipped at a rune boundary.
	sessionKeepalive(t, p, "s1", "x"+strings.Repeat("é", maxHintLabel/2))
	if s, _ := record(p, "s1"); len(s.agent) > maxHintLabel || !utf8.ValidString(s.agent) {
		t.Fatalf("clipped agent %q: %d bytes, valid UTF-8 %v", s.agent, len(s.agent), utf8.ValidString(s.agent))
	}
	for name, raw := range map[string][]byte{
		"undecodable": {0xff, 0xff},
		"oversized":   mustMarshal(t, &pb.LeaseKeepaliveRequest{SessionId: "s9", Agent: strings.Repeat("x", maxHintBytes)}),
	} {
		p.SessionKeepalive("k", raw)
		if p.Stats().LeaseHintSessions != 2 {
			t.Fatalf("%s keepalive changed the records", name)
		}
	}
}

// A kept record carries only its seq and labels into a later lease: its first event there
// is applied in the state it enters, and logged as joined.
func TestKeptRecordJoinsALaterLease(t *testing.T) {
	lines := captureHintLines(t)
	p, lc, _ := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	hint(t, p, "s1", turnEnd, 1)
	hint(t, p, "s2", turnEnd, 1)
	if err := p.EndLease("k", LeaseEndReset); err != nil {
		t.Fatalf("EndLease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndReset)
	if got := hint(t, p, "s1", turnEnd, 2); got != HintRepeat || p.Stats().LeaseHintsNoLease != 1 {
		t.Fatalf("a repeat with no lease = %s, no lease %d", got, p.Stats().LeaseHintsNoLease)
	}
	mustExec(t, p, "k", leaseExec("two", 1))
	if got := hint(t, p, "s1", turnEnd, 1); got != HintStale {
		t.Fatalf("seq across a lease end: %s, want %s", got, HintStale)
	}
	if got := hint(t, p, "s1", turnEnd, 3); got != HintApplied {
		t.Fatalf("first turn end on the new lease = %s, want %s", got, HintApplied)
	}
	if linesWith(lines(), `session="s1"`, "event=joined", "by=hint") != 1 {
		t.Fatalf("no joined line: %q", lines())
	}
	sessionKeepalive(t, p, "s2", "claude-code")
	if got := stateOf(t, p, "s2"); got != sessionUnknown {
		t.Fatalf("a kept after_turn record joined by a keepalive: %s, want unknown", got)
	}
}

// Records are capped per workspace. A gone record goes first, then the oldest not on the
// live lease; one on the live lease never goes, nor one with an Exec in flight.
func TestHintSessionCap(t *testing.T) {
	p, lc, clk := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1)) // the anonymous session
	for i := 1; i < MaxHintSessions; i++ {
		clk.Advance(time.Millisecond)
		if got := hint(t, p, fmt.Sprintf("s%d", i), turnEnd, 1); got != HintApplied {
			t.Fatalf("s%d = %s", i, got)
		}
	}
	if got := hint(t, p, "late", turnEnd, 1); got != HintFull {
		t.Fatalf("hint past the cap on a live lease = %s, want %s", got, HintFull)
	}

	if err := p.EndLease("k", LeaseEndReset); err != nil {
		t.Fatalf("EndLease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndReset)
	// A second lease: the anonymous session and s1 join it; the other kept records have not.
	clk.Advance(time.Millisecond)
	mustExec(t, p, "k", leaseExec("three", 1))
	if got := hint(t, p, "s1", turnStart, 2); got != HintApplied {
		t.Fatalf("s1 = %s", got)
	}
	if got := hint(t, p, "late", turnEnd, 1); got != HintApplied {
		t.Fatalf("hint past the cap on a new lease = %s, want %s (a kept record makes room)", got, HintApplied)
	}
	for _, id := range []string{"", "s1"} {
		if _, ok := record(p, id); !ok {
			t.Fatalf("evicted %q, on the live lease", id)
		}
	}
	if _, ok := record(p, "s2"); ok {
		t.Fatal("kept s2, the oldest record not on the live lease")
	}
	if p.Stats().LeaseHintSessionsEvicted != 1 {
		t.Fatalf("evicted %d, want 1", p.Stats().LeaseHintSessionsEvicted)
	}
}

// Gone sessions do not hold the cap on a live lease, and go before an older record kept from
// an earlier lease: a long lease serving many short sessions keeps recording new ones.
func TestGoneSessionsMakeRoomOnALiveLease(t *testing.T) {
	p, lc, clk := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	hint(t, p, "old", turnEnd, 1) // kept from this lease into the next
	if err := p.EndLease("k", LeaseEndReset); err != nil {
		t.Fatalf("EndLease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndReset)
	clk.Advance(time.Millisecond)
	mustExec(t, p, "k", leaseExecIdle("two", 3600*time.Second)) // "" joins the new lease
	for i := 2; i < MaxHintSessions; i++ {
		sessionKeepalive(t, p, fmt.Sprintf("s%d", i), "claude-code")
	}
	clk.Advance(p.cfg.LeaseKeepaliveLoss)
	p.sweepLeases(clk.Now())
	leaseAlive(t, p, "after its sessions went gone")
	if got := hint(t, p, "new", turnEnd, 1); got != HintApplied {
		t.Fatalf("a new session with %d gone records = %s, want %s", MaxHintSessions-2, got, HintApplied)
	}
	if _, ok := record(p, "old"); !ok {
		t.Fatal("evicted the kept record before a gone one")
	}
	if _, ok := record(p, ""); !ok {
		t.Fatal("evicted the anonymous session, on the live lease")
	}
}

// One workspace's hint and session lines are capped per window; the rest are counted and
// reported in one line when the next window opens.
func TestHintLinesAreBudgeted(t *testing.T) {
	lines := captureHintLines(t)
	p, _, clk := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 3600*time.Second))
	hint(t, p, "s1", turnEnd, 1)
	for range hintLogBudget + 10 {
		hint(t, p, "s1", turnEnd, 1) // stale
	}
	if n := len(lines()); n != hintLogBudget {
		t.Fatalf("%d lines in one window, want %d", n, hintLogBudget)
	}
	clk.Advance(hintLogWindow)
	hint(t, p, "s1", turnStart, 2)
	if p.Stats().LeaseHintLinesSuppressed == 0 ||
		linesWith(lines(), "lease hint lines suppressed", fmt.Sprintf("lines=%d", p.Stats().LeaseHintLinesSuppressed)) != 1 {
		t.Fatalf("suppressed %d, lines %q", p.Stats().LeaseHintLinesSuppressed, lines()[hintLogBudget:])
	}
}

// Records go with the workspace.
func TestHintSessionsDroppedWithTheWorkspace(t *testing.T) {
	p, lc, _ := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExec("one", 1))
	hint(t, p, "s1", turnEnd, 5)
	if err := p.EndLease("k", LeaseEndReset); err != nil {
		t.Fatalf("EndLease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndReset)
	if err := p.Reclaim(t.Context(), "k"); err != nil {
		t.Fatalf("Reclaim: %v", err)
	}
	if got := hint(t, p, "s1", turnEnd, 1); got != HintNoWorkspace {
		t.Fatalf("hint after the workspace is gone = %s, want %s", got, HintNoWorkspace)
	}
}

// The Runner carries the Exec's session_id to the pool.
func TestRunnerCarriesTheSessionToThePool(t *testing.T) {
	p, _, _ := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	if _, err := (Runner{Pool: p}).Run(t.Context(), wexec.Spec{
		ReqID: 1, Command: "true", WorkspaceKey: "k", Mode: "lease", ModeEpoch: 1, SessionID: "mcp-1",
	}, newFrameSink()); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := stateOf(t, p, "mcp-1"); got != sessionInTurn {
		t.Fatalf("session after a Runner Exec: %s, want in_turn", got)
	}
}

// An Exec that found the records full is not counted, so its end takes nothing from a
// record for its session opened while it ran.
func TestUncountedExecEndLeavesTheRecord(t *testing.T) {
	p, lc, clk := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 3600*time.Second)) // the anonymous session
	sessionKeepalive(t, p, "ka", "claude-code")
	for i := 2; i < MaxHintSessions; i++ {
		hint(t, p, fmt.Sprintf("s%d", i), turnEnd, 1)
	}
	entered, release := blockRuns(lc)
	held := leaseExecIdle("held", 3600*time.Second)
	held.SessionID, held.TimeoutS = "late", 3600
	done := execAsync(p, "k", held)
	<-entered
	if _, ok := record(p, "late"); ok {
		t.Fatal("an Exec past the cap opened a record")
	}
	clk.Advance(p.cfg.LeaseKeepaliveLoss) // ka goes gone and makes room
	p.sweepLeases(clk.Now())
	if got := hint(t, p, "late", turnEnd, 1); got != HintApplied {
		t.Fatalf("late after ka went gone = %s", got)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("Exec: %v", err)
	}
	if s, _ := record(p, "late"); s.execs != 0 || s.state != sessionAfterTurn {
		t.Fatalf("late after the uncounted Exec ended: execs %d state %s, want 0 after_turn", s.execs, s.state)
	}
}

// Hint and session lines carry the state's age, so a later line recovers when the session
// entered its state even if the transition line was suppressed.
func TestHintLinesCarryTheStateAge(t *testing.T) {
	lines := captureHintLines(t)
	p, _, clk := shadowPool(t)
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 3600*time.Second))
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(5 * time.Second)
	hint(t, p, "s1", turnEnd, 2) // a repeat: the state, and its entry time, stay
	sessionKeepalive(t, p, "s1", "claude-code")
	if linesWith(lines(), "lease hint ", "seq=1", "outcome=applied", "state_age_ms=0") != 1 ||
		linesWith(lines(), "lease hint ", "seq=2", "outcome=repeat", "state_age_ms=5000") != 1 ||
		linesWith(lines(), "event=labelled", "state_age_ms=5000") != 1 {
		t.Fatalf("lines %q", lines())
	}
}

// countLines is the hint count lines among lines.
func countLines(lines []string) []string {
	var out []string
	for _, l := range lines {
		if strings.HasPrefix(l, "vmpool: lease hint counts:") {
			out = append(out, l)
		}
	}
	return out
}

// The count line carries the pool-wide totals of every outcome, at most once per
// hintCountEvery and only after a hint, and at Close outside the workspace's line budget.
func TestHintCountLine(t *testing.T) {
	lines := captureHintLines(t)
	p, _, clk := shadowPool(t)
	start := clk.Now().UnixMilli()
	// Live timers due when the first window closes: the count line's must be one, however many hints.
	due := func() (n int) {
		clk.mu.Lock()
		defer clk.mu.unlockQuiet()
		for _, tm := range clk.timers {
			if !tm.stopped && tm.at.Equal(time.UnixMilli(start).Add(hintCountEvery)) {
				n++
			}
		}
		return n
	}
	before := due()
	hint(t, p, "s1", turnEnd, 1) // no_workspace
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", leaseExecIdle("one", 3600*time.Second))
	hint(t, p, "s1", turnEnd, 1)
	p.LeaseHint("k", []byte{0xff})
	if got := due() - before; got != 1 {
		t.Fatalf("%d count-line timers armed for three hints, want 1", got)
	}
	clk.Advance(hintCountEvery)
	clk.Advance(hintCountEvery) // no hint since the last line: no line
	want := []string{fmt.Sprintf("vmpool: lease hint counts: started_ms=%d now_ms=%d applied=1 repeat=0 stale=0"+
		" unknown_kind=0 no_workspace=1 full=0 malformed=1 off=0", start, start+hintCountEvery.Milliseconds())}
	if got := countLines(lines()); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("count lines %q, want %q", got, want)
	}
	for range hintLogBudget + 1 {
		hint(t, p, "s1", turnEnd, 1) // stale, past the workspace's budget
	}
	if err := p.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	hint(t, p, "s1", turnEnd, 2) // after Close: counted, arms nothing
	clk.Advance(hintCountEvery)
	got := countLines(lines())
	if len(got) != 2 || !strings.HasSuffix(got[1], fmt.Sprintf(" stale=%d unknown_kind=0 no_workspace=1 full=0 malformed=1 off=0", hintLogBudget+1)) {
		t.Fatalf("count lines %q, want a second at Close with stale=%d", got, hintLogBudget+1)
	}
}

// With hints off, every hint is counted as off, and the count line still reports it.
func TestHintCountLineWithHintsOff(t *testing.T) {
	lines := captureHintLines(t)
	p, _, clk := leasePool(t, nil)
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(hintCountEvery)
	if err := p.Close(); err != nil { // no hint since the line: no line at Close
		t.Fatalf("Close: %v", err)
	}
	if got := countLines(lines()); len(got) != 1 || !strings.HasSuffix(got[0], " malformed=0 off=1") {
		t.Fatalf("count lines %q, want one with off=1", got)
	}
}
