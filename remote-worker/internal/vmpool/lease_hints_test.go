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

// sessionKeepalive is session id's keepalive, with the lease-wide keepalive the worker's
// session pairs it with (internal/session/lease.go).
func sessionKeepalive(t *testing.T, p *pool, id, agent string) {
	t.Helper()
	if err := p.Keepalive("k"); err != nil {
		t.Fatalf("Keepalive: %v", err)
	}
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
	// A newer client's field (99, varint 1) is skipped, not malformed.
	b = append(mustMarshal(t, &pb.LeaseHintRequest{SessionId: "s2", Kind: turnEnd, Seq: 1}), 0x98, 0x06, 0x01)
	if got := p.LeaseHint("k", b); got != HintApplied {
		t.Fatalf("hint with an unknown field = %s, want %s", got, HintApplied)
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

// Shadow mode, and on mode with SH_LEASE_TIMING unset, never change when a lease ends: after
// a turn start before the last Exec, turn ends, a wait, a session end and the last Exec's
// session's keepalive loss, the lease ends at the idle timeout from the last Exec. off is the
// control.
func TestHintsWithoutTimingNeverEndALeaseEarlier(t *testing.T) {
	idle := 300 * time.Second
	for _, mode := range []LeaseHintsMode{LeaseHintsOff, LeaseHintsShadow, LeaseHintsOn} {
		t.Run(mode.String(), func(t *testing.T) {
			p, lc, clk := leasePool(t, func(c *Config) { c.LeaseHints = mode })
			mustSetMode(t, p, "k", ModeLease, 1)
			mustExec(t, p, "k", idleSessionExec("one", "s1"))
			hint(t, p, "s2", turnStart, 1)
			clk.Advance(100 * time.Second)
			mustExec(t, p, "k", idleSessionExec("two", "s1"))
			sessionKeepalive(t, p, "s1", "claude-code")
			hint(t, p, "s1", turnEnd, 1)
			hint(t, p, "s1", waiting, 2)
			clk.Advance(time.Second)
			hint(t, p, "s1", leaving, 3)
			hint(t, p, "s1", turnEnd, 4)
			for range 2 { // s1 goes gone; the relay's lease-wide keepalive runs on
				clk.Advance(100 * time.Second)
				if err := p.Keepalive("k"); err != nil {
					t.Fatalf("Keepalive: %v", err)
				}
			}
			clk.Advance(idle - 2*time.Second - 200*time.Second)
			leaseAlive(t, p, "a second before the idle end")
			clk.Advance(time.Second)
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
	// The untagged Exec is the anonymous session, unknown: it has sent no hint.
	if got := stateOf(t, p, ""); got != sessionUnknown {
		t.Fatalf("anonymous session state %s, want unknown", got)
	}
	// An Exec whose session_id the relay would refuse is not recorded.
	lc.setRunFn(nil)
	mustExec(t, p, "k", sessionExec("three", "s\x00x"))
	if _, ok := record(p, "s\x00x"); ok {
		t.Fatal("an invalid Exec session_id opened a record")
	}
}

// A session that sent keepalives and then none for LeaseKeepaliveLoss is marked gone once,
// unless an Exec of its own is running; the lease, with that Exec running, runs on. A later
// hint brings it back, and says so.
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
	if got := stateOf(t, p, "s2"); got != sessionUnknown {
		t.Fatalf("s2, with its Exec running: %s, want unknown", got)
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

// A kept record carries only its seq, labels and hinted into a later lease: its first event there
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
	if err := p.Keepalive("k"); err != nil { // the lease's other clients still beat
		t.Fatalf("Keepalive: %v", err)
	}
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
	if s, ok := record(p, "mcp-1"); !ok || s.lease == 0 {
		t.Fatalf("session after a Runner Exec: %+v %v, want a record on the lease", s, ok)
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

// onPool is a pool with hints on and SH_LEASE_TIMING timing, its lease started by session s1's
// Exec with a 300 s idle timeout.
func onPool(t *testing.T, timing string, tweak func(*Config)) (*pool, *leaseLauncher, *fakeClock) {
	t.Helper()
	lt, err := ParseLeaseTiming(timing)
	if err != nil {
		t.Fatalf("ParseLeaseTiming(%q): %v", timing, err)
	}
	p, lc, clk := leasePool(t, func(c *Config) {
		c.LeaseHints, c.LeaseTiming = LeaseHintsOn, lt
		if tweak != nil {
			tweak(c)
		}
	})
	mustSetMode(t, p, "k", ModeLease, 1)
	mustExec(t, p, "k", idleSessionExec("one", "s1"))
	return p, lc, clk
}

func idleSessionExec(cmd, id string) Exec {
	e := leaseExecIdle(cmd, 300*time.Second)
	e.SessionID = id
	return e
}

func hintWith(t *testing.T, p *pool, r *pb.LeaseHintRequest) HintOutcome {
	t.Helper()
	return p.LeaseHint("k", mustMarshal(t, r))
}

func TestParseLeaseTiming(t *testing.T) {
	for v, want := range map[string]LeaseTiming{
		"after_turn:60":                        {AfterTurn: time.Minute},
		"after_turn:off,waiting:120":           {AfterTurn: LeaseTimingOff, Waiting: 2 * time.Minute},
		"waiting:5,in_turn:86400,after_turn:1": {InTurn: 24 * time.Hour, AfterTurn: time.Second, Waiting: 5 * time.Second},
	} {
		got, err := ParseLeaseTiming(v)
		if err != nil || got != want {
			t.Errorf("ParseLeaseTiming(%q) = %+v, %v; want %+v", v, got, err, want)
		}
	}
	if got := (LeaseTiming{InTurn: time.Minute, AfterTurn: LeaseTimingOff}).String(); got != "in_turn:60,after_turn:off" {
		t.Errorf("String = %q", got)
	}
	for v, want := range map[string]string{
		"after_turn:60,":              `"" is not in_turn`,
		"after:60":                    `"after:60" is not`,
		"after_turn":                  `"after_turn" is not in_turn`,
		"after_turn:60,after_turn:61": "after_turn is set twice",
		"after_turn:0":                "whole seconds from 1 to 86400, or off",
		"after_turn:060":              "whole seconds",
		"after_turn:86401":            "whole seconds",
		"after_turn: 60":              "whole seconds",
		"after_turn:60,in_turn:off":   "in_turn:off must be whole seconds from 1 to 86400",
		"waiting:120":                 "after_turn is required",
	} {
		if _, err := ParseLeaseTiming(v); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("ParseLeaseTiming(%q) = %v, want an error with %q", v, err, want)
		}
	}
}

// A session after its turn ends the lease at its after-turn deadline, from the hint's arrival,
// with turn_end_hint; the end line logs the timing and each session's state.
func TestTurnEndHintEndsTheLease(t *testing.T) {
	logs := captureLog(t)
	p, lc, clk := onPool(t, "after_turn:60", nil)
	clk.Advance(10 * time.Second)
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(59 * time.Second)
	leaseAlive(t, p, "a second before the after-turn deadline")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
	if !strings.Contains(logs.String(), `reason=turn_end_hint`) ||
		!strings.Contains(logs.String(), ` timing=in_turn:unset,after_turn:60,waiting:unset sessions=["s1":after_turn/60s]`) {
		t.Fatalf("end line: %s", logs.String())
	}
	if p.Stats().LeaseEnds[LeaseEndTurnEndHint] != 1 {
		t.Fatalf("LeaseEnds %v", p.Stats().LeaseEnds)
	}
}

// Every session on the lease, of at least one, must be past its deadline: one with no hint
// (unknown) holds it until it goes gone, which holds nothing, while the others beat on. With
// none left, today's ends apply.
func TestEverySessionMustBePastItsDeadline(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", nil)
	sessionKeepalive(t, p, "s1", "claude-code")
	sessionKeepalive(t, p, "s2", "codex")
	hint(t, p, "s1", turnEnd, 1)
	beat := p.cfg.LeaseKeepaliveLoss / 4
	for range 3 { // s1 beats; s2 is silent
		clk.Advance(beat)
		sessionKeepalive(t, p, "s1", "claude-code")
	}
	clk.Advance(beat - time.Second)
	leaseAlive(t, p, "with s2 unknown")
	clk.Advance(time.Second)
	if got := stateOf(t, p, "s2"); got != sessionGone {
		t.Fatalf("s2 %s, want gone", got)
	}
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)

	// s1 goes gone while the relay's lease-wide keepalive runs on.
	p, lc, clk = onPool(t, "after_turn:60", nil)
	sessionKeepalive(t, p, "s1", "claude-code")
	for range 2 {
		clk.Advance(100 * time.Second)
		if err := p.Keepalive("k"); err != nil {
			t.Fatalf("Keepalive: %v", err)
		}
	}
	if got := stateOf(t, p, "s1"); got != sessionGone {
		t.Fatalf("s1 %s, want gone", got)
	}
	clk.Advance(99 * time.Second)
	leaseAlive(t, p, "with every session gone")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndIdle)
}

// An Exec puts only a session that has sent a hint in turn: untagged Execs (the anonymous
// session), and a tagged session with no hint, stay unknown and hold the lease to today's
// ends whatever in_turn says.
func TestExecsWithoutAHintHoldTheLease(t *testing.T) {
	for _, id := range []string{"", "s1"} {
		t.Run(fmt.Sprintf("session %q", id), func(t *testing.T) {
			p, lc, clk := leasePool(t, func(c *Config) {
				c.LeaseHints, c.LeaseTiming = LeaseHintsOn, LeaseTiming{InTurn: time.Minute, AfterTurn: time.Minute}
			})
			mustSetMode(t, p, "k", ModeLease, 1)
			mustExec(t, p, "k", idleSessionExec("one", id))
			clk.Advance(100 * time.Second)
			mustExec(t, p, "k", idleSessionExec("two", id))
			if got := stateOf(t, p, id); got != sessionUnknown {
				t.Fatalf("state %s, want unknown", got)
			}
			clk.Advance(299 * time.Second)
			leaseAlive(t, p, "a second before the idle end")
			clk.Advance(time.Second)
			leaseEnded(t, p, lc, LeaseEndIdle)
		})
	}
}

// Each session's own deadline counts: the lease ends at the later one.
func TestTheLeaseEndsAtTheLastDeadline(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", nil)
	mustExec(t, p, "k", idleSessionExec("two", "s2"))
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(30 * time.Second)
	hint(t, p, "s2", turnEnd, 1)
	clk.Advance(59 * time.Second)
	leaseAlive(t, p, "past s1's deadline, before s2's")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// A repeat, and any change of state but back to in turn or to leaving, never moves a deadline
// later; waiting only ever brings it earlier.
func TestDeadlinesNeverMoveLater(t *testing.T) {
	for _, c := range []struct {
		name, timing string
		steps        []pb.HintKind // one every 20 s after the first turn end at 0
		alive, end   time.Duration
	}{
		{"waiting later than after_turn", "after_turn:60,waiting:120", []pb.HintKind{waiting}, 59 * time.Second, 60 * time.Second},
		{"waiting earlier", "after_turn:120,waiting:30", []pb.HintKind{waiting}, 49 * time.Second, 50 * time.Second},
		{"after_turn after waiting", "after_turn:120,waiting:30", []pb.HintKind{waiting, turnEnd}, 49 * time.Second, 50 * time.Second},
		{"back to in turn", "in_turn:200,after_turn:60", []pb.HintKind{turnStart}, 219 * time.Second, 220 * time.Second},
		{"in turn repeat", "in_turn:200,after_turn:60", []pb.HintKind{turnStart, turnStart}, 219 * time.Second, 220 * time.Second},
		{"in turn, then after it", "in_turn:200,after_turn:60", []pb.HintKind{turnStart, turnEnd}, 99 * time.Second, 100 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			p, lc, clk := onPool(t, c.timing, nil)
			hint(t, p, "s1", turnEnd, 1)
			for i, k := range c.steps {
				clk.Advance(20 * time.Second)
				hint(t, p, "s1", k, uint64(i+2))
			}
			clk.Advance(c.alive - time.Duration(len(c.steps))*20*time.Second)
			leaseAlive(t, p, "before the deadline")
			clk.Advance(c.end - c.alive)
			leaseEnded(t, p, lc, LeaseEndTurnEndHint)
		})
	}
}

// A session that leaves holds the lease until it goes gone, its after-turn deadline cleared;
// one back from gone takes its new state's deadline from then, not its old one.
func TestLeavingAndAReturnFromGoneTakeTheirOwnDeadline(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", nil)
	sessionKeepalive(t, p, "s1", "claude-code")
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(20 * time.Second)
	hint(t, p, "s1", leaving, 2)
	clk.Advance(p.cfg.LeaseKeepaliveLoss - 21*time.Second)
	leaseAlive(t, p, "leaving, past its after-turn deadline")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndKeepaliveLost)

	p, lc, clk = onPool(t, "after_turn:60", nil)
	sessionKeepalive(t, p, "s1", "claude-code")
	hintWith(t, p, &pb.LeaseHintRequest{SessionId: "s1", Kind: turnEnd, Seq: 1, BackgroundTasks: 1})
	clk.Advance(60 * time.Second) // past its deadline, held by its background task
	if err := p.Keepalive("k"); err != nil {
		t.Fatalf("Keepalive: %v", err)
	}
	clk.Advance(90 * time.Second)
	if got := stateOf(t, p, "s1"); got != sessionGone {
		t.Fatalf("s1 %s, want gone", got)
	}
	sessionKeepalive(t, p, "s1", "claude-code")
	hint(t, p, "s1", turnEnd, 2)
	clk.Advance(59 * time.Second)
	leaseAlive(t, p, "back from gone, before its new after-turn deadline")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// waiting unset changes nothing; after_turn off keeps the in-turn value.
func TestUnsetWaitingAndAfterTurnOff(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", nil)
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(20 * time.Second)
	hint(t, p, "s1", waiting, 2)
	clk.Advance(39 * time.Second)
	leaseAlive(t, p, "waiting unset, before the after-turn deadline")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)

	// s2's first event is its turn end: off gives it in_turn from then.
	p, lc, clk = onPool(t, "in_turn:100,after_turn:off", nil)
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(50 * time.Second)
	hint(t, p, "s2", turnEnd, 1)
	clk.Advance(99 * time.Second)
	leaseAlive(t, p, "after_turn off with in_turn 100")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// An Exec in flight holds the lease past its session's after-turn deadline, and an Exec,
// waiting included, returns its session to in turn, its deadline restarting at the Exec's end.
func TestExecsHoldAndReturnToInTurn(t *testing.T) {
	p, lc, clk := onPool(t, "in_turn:120,after_turn:60,waiting:60", nil)
	hint(t, p, "s1", turnEnd, 1)
	hint(t, p, "s1", waiting, 2)
	entered, release := blockRuns(lc)
	long := idleSessionExec("long", "s1")
	long.TimeoutS = 3600
	done := execAsync(p, "k", long)
	<-entered
	if got := stateOf(t, p, "s1"); got != sessionInTurn {
		t.Fatalf("an Exec in waiting: %s, want in_turn", got)
	}
	clk.Advance(150 * time.Second)
	leaseAlive(t, p, "an Exec in flight past every deadline")
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("Exec: %v", err)
	}
	clk.Advance(119 * time.Second)
	leaseAlive(t, p, "in turn before in_turn from the Exec's end")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// A turn end during an Exec counts from its arrival; past it when the Exec ends, the session
// takes after_turn's value from then, so the lease does not end at the next tick.
func TestTurnEndDuringAnExec(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", nil)
	entered, release := blockRuns(lc)
	long := idleSessionExec("long", "s1")
	long.TimeoutS = 3600
	done := execAsync(p, "k", long)
	<-entered
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(90 * time.Second)
	leaseAlive(t, p, "an Exec in flight")
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("Exec: %v", err)
	}
	clk.Advance(59 * time.Second)
	leaseAlive(t, p, "before after_turn from the Exec's end")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// Running work holds a session after its turn or waiting until today's idle end: its
// background_tasks, or a tracked process on the lease.
func TestRunningWorkSuspendsAfterTurn(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60,waiting:60", nil)
	hintWith(t, p, &pb.LeaseHintRequest{SessionId: "s1", Kind: turnEnd, Seq: 1, BackgroundTasks: 1})
	clk.Advance(100 * time.Second)
	leaseAlive(t, p, "with background tasks")
	hintWith(t, p, &pb.LeaseHintRequest{SessionId: "s1", Kind: turnEnd, Seq: 2}) // a repeat: none now
	leaseEndedAtNextTick(t, p, lc, clk, LeaseEndTurnEndHint)

	p, lc, clk = onPool(t, "after_turn:60,waiting:60", nil)
	p.mu.Lock()
	p.runs["k"].lease.tracked = []TrackedProcess{{ID: "1", State: "running"}}
	p.mu.Unlock()
	hint(t, p, "s1", waiting, 1)
	clk.Advance(299 * time.Second)
	leaseAlive(t, p, "with a tracked process running")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndIdle)
}

// leaseEndedAtNextTick advances the clock one lease scan and checks the lease ended for reason.
func leaseEndedAtNextTick(t *testing.T, p *pool, lc *leaseLauncher, clk *fakeClock, reason LeaseEndReason) {
	t.Helper()
	clk.Advance(p.cfg.LeaseScanInterval)
	leaseEnded(t, p, lc, reason)
}

// A hint deadline on an expiring lease ends it as max_duration.
func TestHintEndOnAnExpiringLeaseIsMaxDuration(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", func(c *Config) { c.LeaseMaxDuration = 30 * time.Second })
	hint(t, p, "s1", turnEnd, 1)
	clk.Advance(59 * time.Second)
	leaseAlive(t, p, "expiring, before the deadline")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndMaxDuration)
}

// A lease with an Exec no session recorded never ends on hints.
func TestUnrecordedExecBlindsTheLease(t *testing.T) {
	for _, tc := range []struct {
		name, id string
		sessions int // s1 to sN after their turns, all on the live lease
	}{{"invalid id", "s\x00x", 1}, {"records full", "late", MaxHintSessions}} {
		t.Run(tc.name, func(t *testing.T) {
			p, lc, clk := onPool(t, "after_turn:60", nil)
			for i := 1; i <= tc.sessions; i++ {
				hint(t, p, fmt.Sprintf("s%d", i), turnEnd, 1)
			}
			mustExec(t, p, "k", idleSessionExec("unrecorded", tc.id))
			clk.Advance(299 * time.Second)
			leaseAlive(t, p, "after an unrecorded Exec")
			clk.Advance(time.Second)
			leaseEnded(t, p, lc, LeaseEndIdle)
		})
	}
}

// A record kept from an earlier lease holds nothing on a later one until its next event, which
// computes its deadline then.
func TestKeptRecordDeadlineOnALaterLease(t *testing.T) {
	p, lc, clk := onPool(t, "after_turn:60", nil)
	hint(t, p, "s1", turnEnd, 1)
	if err := p.EndLease("k", LeaseEndReset); err != nil {
		t.Fatalf("EndLease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndReset)
	mustExec(t, p, "k", idleSessionExec("two", "s2"))
	hint(t, p, "s2", turnEnd, 1)
	clk.Advance(10 * time.Second)
	hint(t, p, "s1", turnEnd, 2) // joins, after its turn from now
	clk.Advance(59 * time.Second)
	leaseAlive(t, p, "past s2's deadline, before s1's")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// A record that hinted on an earlier lease enters in turn at its first Exec on a later one: its
// turn-start came before that lease.
func TestKeptHintedRecordEntersInTurn(t *testing.T) {
	p, lc, clk := onPool(t, "in_turn:120,after_turn:60", nil)
	hint(t, p, "s1", turnEnd, 1)
	if err := p.EndLease("k", LeaseEndReset); err != nil {
		t.Fatalf("EndLease: %v", err)
	}
	leaseEnded(t, p, lc, LeaseEndReset)
	mustExec(t, p, "k", idleSessionExec("two", "s1"))
	if got := stateOf(t, p, "s1"); got != sessionInTurn {
		t.Fatalf("state %s, want in_turn", got)
	}
	clk.Advance(119 * time.Second)
	leaseAlive(t, p, "a second before the in-turn deadline")
	clk.Advance(time.Second)
	leaseEnded(t, p, lc, LeaseEndTurnEndHint)
}

// LeaseStatus lists the live lease's sessions in on mode, with each resolved value and its
// source, clamped to [LeaseIdleMin, the lease's idle timeout]; none in shadow mode.
func TestLeaseStatusSessions(t *testing.T) {
	p, _, _ := onPool(t, "in_turn:10,after_turn:off", nil)
	hint(t, p, "s1", turnEnd, 1)
	sessionKeepalive(t, p, "s2", "codex")
	st := leaseStatusProto(p.LeaseStatus("k"))
	want := []*pb.LeaseSession{
		{SessionId: "s1", State: "after_turn", InTurnS: 30, AfterTurnS: 0, WaitingS: 300,
			Source: map[string]string{"in_turn": "default", "after_turn": "default", "waiting": "lease_idle"}},
		{SessionId: "s2", State: "unknown", InTurnS: 30, AfterTurnS: 0, WaitingS: 300,
			Source: map[string]string{"in_turn": "default", "after_turn": "default", "waiting": "lease_idle"}},
	}
	if len(st.Sessions) != len(want) {
		t.Fatalf("sessions %v, want %v", st.Sessions, want)
	}
	for i := range want {
		if !proto.Equal(st.Sessions[i], want[i]) {
			t.Fatalf("session %d = %v, want %v", i, st.Sessions[i], want[i])
		}
	}
	if got := (LeaseTiming{AfterTurn: 600 * time.Second}); (Config{LeaseIdleMin: 30 * time.Second, LeaseTiming: got}).
		sessionTiming(300*time.Second).AfterTurn != 300*time.Second {
		t.Fatal("after_turn above the lease's idle timeout is not clamped to it")
	}

	sp, _, _ := shadowPool(t)
	mustSetMode(t, sp, "k", ModeLease, 1)
	mustExec(t, sp, "k", sessionExec("one", "s1"))
	if ss := sp.LeaseStatus("k").Sessions; ss != nil {
		t.Fatalf("shadow mode listed sessions %v", ss)
	}
}
