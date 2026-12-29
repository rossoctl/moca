package vmpool

import (
	"fmt"
	"log"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"google.golang.org/protobuf/proto"
)

// Lease hints (lease hints spec §3.1, §5). In shadow and on modes the worker keeps a record
// per client session on each workspace, moved by hints, keepalives and lease Execs, and logs
// every hint and every session event. Shadow mode never changes a lease: what a hint would
// have done is scored afterwards from these lines, the Exec lines (which carry session=,
// start_ms and dur_ms) and the lease start and end lines. On mode also gives each session on
// the live lease a deadline from SH_LEASE_TIMING, and the lease sweep ends a lease once every
// session on it is past its deadline (turn_end_hint).

// LeaseHintsMode is SH_LEASE_HINTS.
type LeaseHintsMode int

const (
	LeaseHintsOff LeaseHintsMode = iota
	LeaseHintsShadow
	LeaseHintsOn
)

func (m LeaseHintsMode) String() string {
	switch m {
	case LeaseHintsOff:
		return "off"
	case LeaseHintsShadow:
		return "shadow"
	case LeaseHintsOn:
		return "on"
	}
	return fmt.Sprintf("unknown(%d)", int(m))
}

// LeaseTiming is SH_LEASE_TIMING: the worker default of every session's timing record (spec
// §3.2), the only layer so far. Zero is unset; AfterTurn may be LeaseTimingOff. Each value is
// clamped to [LeaseIdleMin, the lease's idle timeout] where it is used.
type LeaseTiming struct {
	InTurn, AfterTurn, Waiting time.Duration
}

// LeaseTimingOff is after_turn's off: a session after its turn keeps its in-turn value.
const LeaseTimingOff time.Duration = -1

// maxLeaseTiming bounds a SH_LEASE_TIMING value; any value is clamped to the lease's idle
// timeout anyway.
const maxLeaseTiming = 24 * time.Hour

var leaseTimingSecondsRE = regexp.MustCompile(`^[1-9][0-9]*$`)

// ParseLeaseTiming reads SH_LEASE_TIMING, the worker default's record (parseTimingRecord),
// which must set after_turn.
func ParseLeaseTiming(v string) (LeaseTiming, error) {
	t, seen, err := parseTimingRecord(v)
	if err == nil && !seen["after_turn"] {
		err = fmt.Errorf("after_turn is required")
	}
	if err != nil {
		return LeaseTiming{}, err
	}
	return t, nil
}

// parseTimingRecord reads a timing record: comma-separated key:seconds pairs, each of in_turn,
// after_turn and waiting at most once (after_turn:60,waiting:120); after_turn may be off. An
// unknown or repeated key, an empty part, or a value that is not whole seconds from 1 to 86400
// is refused. It returns the keys set.
func parseTimingRecord(v string) (LeaseTiming, map[string]bool, error) {
	var t LeaseTiming
	seen := map[string]bool{}
	for part := range strings.SplitSeq(v, ",") {
		key, val, ok := strings.Cut(part, ":")
		var dst *time.Duration
		switch key {
		case "in_turn":
			dst = &t.InTurn
		case "after_turn":
			dst = &t.AfterTurn
		case "waiting":
			dst = &t.Waiting
		}
		switch {
		case !ok || dst == nil:
			return LeaseTiming{}, nil, fmt.Errorf("%q is not in_turn:<s>, after_turn:<s> or waiting:<s>", part)
		case seen[key]:
			return LeaseTiming{}, nil, fmt.Errorf("%s is set twice", key)
		}
		seen[key] = true
		if key == "after_turn" && val == "off" {
			*dst = LeaseTimingOff
			continue
		}
		n, err := strconv.ParseUint(val, 10, 32)
		if !leaseTimingSecondsRE.MatchString(val) || err != nil || time.Duration(n)*time.Second > maxLeaseTiming {
			off := ""
			if key == "after_turn" {
				off = ", or off"
			}
			return LeaseTiming{}, nil, fmt.Errorf("%s:%s must be whole seconds from 1 to %d%s", key, val,
				int64(maxLeaseTiming/time.Second), off)
		}
		*dst = time.Duration(n) * time.Second
	}
	return t, seen, nil
}

// String is t as SH_LEASE_TIMING spells it, its set values in record order, or "unset".
func (t LeaseTiming) String() string {
	var parts []string
	for _, f := range []struct {
		key string
		d   time.Duration
	}{{"in_turn", t.InTurn}, {"after_turn", t.AfterTurn}, {"waiting", t.Waiting}} {
		switch {
		case f.d == LeaseTimingOff:
			parts = append(parts, f.key+":off")
		case f.d > 0:
			parts = append(parts, fmt.Sprintf("%s:%d", f.key, int64(f.d/time.Second)))
		}
	}
	if len(parts) == 0 {
		return "unset"
	}
	return strings.Join(parts, ",")
}

// validate refuses a negative value other than after_turn's off.
func (t LeaseTiming) validate() error {
	if t.InTurn < 0 || t.Waiting < 0 || t.AfterTurn < 0 && t.AfterTurn != LeaseTimingOff {
		return fmt.Errorf("vmpool: LeaseTiming %+v: a value is negative (only AfterTurn may be LeaseTimingOff)", t)
	}
	return nil
}

// Timing sources, as LeaseSession.source spells them: a value from SH_LEASE_TIMING, or the
// lease's idle timeout for an unset one.
const (
	timingSourceDefault   = "default"
	timingSourceLeaseIdle = "lease_idle"
)

// SessionTiming is a session's timing record resolved on a lease: each value clamped to
// [LeaseIdleMin, idle], or idle when unset, and where each came from. AfterTurn is 0 when off.
type SessionTiming struct {
	InTurn, AfterTurn, Waiting time.Duration
	Source                     map[string]string // "in_turn", "after_turn", "waiting" → a source
}

// timingValue is one setting resolved on a lease with idle timeout idle, and whether it is set.
func (c Config) timingValue(v, idle time.Duration) (time.Duration, bool) {
	if v <= 0 {
		return idle, false
	}
	return min(max(v, c.LeaseIdleMin), idle), true
}

// sessionTiming resolves the worker default on a lease with idle timeout idle.
func (c Config) sessionTiming(idle time.Duration) SessionTiming {
	t := SessionTiming{Source: map[string]string{}}
	for _, f := range []struct {
		key string
		v   time.Duration
		dst *time.Duration
	}{{"in_turn", c.LeaseTiming.InTurn, &t.InTurn}, {"after_turn", c.LeaseTiming.AfterTurn, &t.AfterTurn},
		{"waiting", c.LeaseTiming.Waiting, &t.Waiting}} {
		d, set := c.timingValue(f.v, idle)
		if f.v == LeaseTimingOff {
			d, set = 0, true
		}
		*f.dst = d
		t.Source[f.key] = timingSourceLeaseIdle
		if set {
			t.Source[f.key] = timingSourceDefault
		}
	}
	return t
}

// stateTerm is when a session that entered st at now passes its state's idle value, on a lease
// with idle timeout idle; zero when the value is unset, or st has none (unknown, leaving): such a
// session holds the lease until today's ends.
func (c Config) stateTerm(st sessionState, now time.Time, idle time.Duration) time.Time {
	var v time.Duration
	switch st {
	case sessionInTurn:
		v = c.LeaseTiming.InTurn
	case sessionAfterTurn:
		if v = c.LeaseTiming.AfterTurn; v == LeaseTimingOff {
			v = c.LeaseTiming.InTurn
		}
	case sessionWaiting:
		v = c.LeaseTiming.Waiting
	}
	d, set := c.timingValue(v, idle)
	if !set {
		return time.Time{}
	}
	return now.Add(d)
}

// earlierDeadline is the earlier of a and b, where zero is none.
func earlierDeadline(a, b time.Time) time.Time {
	if a.IsZero() || !b.IsZero() && b.Before(a) {
		return b
	}
	return a
}

// CapabilityLeaseHintsV1 is the reserved Hello capability of a worker that reads lease
// hints. The relay sends LeaseHint frames only to a worker that advertises it
// (packages/sandbox-relay, LEASE_HINTS_CAPABILITY); keepalive request bytes go to every worker.
const CapabilityLeaseHintsV1 = "sbx:lease-hints-v1"

const (
	// MaxHintSessions caps a workspace's session records. A new session past it drops a gone
	// record, else the oldest not on the live lease with no Exec in flight; with none, it
	// is not recorded (HintFull).
	MaxHintSessions = 64
	// The relay's limits, checked again here: LEASE_SESSION_ID_MAX_BYTES and the 4 KiB
	// request cap. Free-text fields are clipped to maxHintLabel for records and logs.
	maxHintSessionID = 128
	maxHintBytes     = 4096
	maxHintLabel     = 128
	// hintLogBudget is the hint and session lines one workspace may write per
	// hintLogWindow; the rest are counted (Stats.LeaseHintLinesSuppressed) and reported in
	// one line when the next window opens. A session's normal traffic is a few lines a turn.
	hintLogBudget = 120
	hintLogWindow = time.Minute
	// hintCountEvery is the most often the pool logs its hint count line.
	hintCountEvery = time.Minute
)

// HintOutcome is what the worker did with one hint's record, counted in Stats.LeaseHints.
// Whether the workspace had a live lease is separate (the line's lease=,
// Stats.LeaseHintsNoLease).
type HintOutcome string

const (
	HintApplied     HintOutcome = "applied"      // the session moved to the hint's state
	HintRepeat      HintOutcome = "repeat"       // the session was already in that state
	HintStale       HintOutcome = "stale"        // its seq is not above the session's last
	HintUnknownKind HintOutcome = "unknown_kind" // a kind this worker does not know: ignored
	HintNoWorkspace HintOutcome = "no_workspace" // the worker holds nothing for the key
	HintFull        HintOutcome = "full"         // no record could be dropped for it
	HintMalformed   HintOutcome = "malformed"    // undecodable, oversized, or no valid session
	HintOff         HintOutcome = "off"          // SH_LEASE_HINTS=off
)

// hintOutcomes is every HintOutcome, in the count line's order.
var hintOutcomes = []HintOutcome{HintApplied, HintRepeat, HintStale, HintUnknownKind, HintNoWorkspace, HintFull,
	HintMalformed, HintOff}

type sessionState uint8

const (
	sessionUnknown sessionState = iota // joined by a keepalive or Exec, before any hint
	sessionInTurn
	sessionAfterTurn
	sessionWaiting
	sessionLeaving
	sessionGone // silent for LeaseKeepaliveLoss; the record stays for its seq
)

// String is the state as LeaseSession.state spells it; "gone" is a removed session.
func (s sessionState) String() string {
	switch s {
	case sessionUnknown:
		return "unknown"
	case sessionInTurn:
		return "in_turn"
	case sessionAfterTurn:
		return "after_turn"
	case sessionWaiting:
		return "waiting"
	case sessionLeaving:
		return "leaving"
	case sessionGone:
		return "gone"
	}
	return fmt.Sprintf("unknown(%d)", uint8(s))
}

// hintState is the state a hint kind moves its session to; false for a kind this worker
// does not know.
func hintState(k pb.HintKind) (sessionState, bool) {
	switch k {
	case pb.HintKind_HINT_KIND_TURN_END:
		return sessionAfterTurn, true
	case pb.HintKind_HINT_KIND_TURN_START:
		return sessionInTurn, true
	case pb.HintKind_HINT_KIND_WAITING_ON_USER:
		return sessionWaiting, true
	case pb.HintKind_HINT_KIND_SESSION_END:
		return sessionLeaving, true
	}
	return 0, false
}

// hintSession is one client session's record on a workspace. "" is the anonymous session:
// untagged Execs and keepalives.
type hintSession struct {
	state         sessionState
	entered       time.Time // when it entered state, logged as state_age_ms; an in-turn Exec's end restarts it
	lease         uint64    // the serial of the lease it last joined; 0 for none
	seq           uint64    // the last applied hint's; 0 until a stamped one, so hints apply in arrival order
	agent, kind   string
	lastKeepalive time.Time // zero until it sends one
	execs         int       // lease Execs in flight
	touched       time.Time // last hint, keepalive or Exec, for the cap
	// deadline is when the session's state's idle value passes on the lease it joined
	// (Config.stateTerm, kept by enterLocked's rules); zero for none: the session holds the
	// lease until today's ends. background is the latest hint's background_tasks.
	deadline   time.Time
	background uint32
	hinted     bool // it has sent an accepted hint: only then does an Exec put it in turn
}

func validHintSessionID(id string) bool {
	return len(id) <= maxHintSessionID && !strings.ContainsRune(id, 0)
}

// clipLabel cuts s to at most maxHintLabel bytes at a rune boundary.
func clipLabel(s string) string {
	if len(s) > maxHintLabel {
		return strings.ToValidUTF8(s[:maxHintLabel], "")
	}
	return s
}

// leaseLiveLocked reports whether rp has a lease past its start.
func leaseLiveLocked(rp *runPool) bool {
	return rp.lease != nil && !rp.lease.started.IsZero()
}

// onLiveLeaseLocked reports whether s takes part in rp's live lease: joined it and not gone.
func onLiveLeaseLocked(rp *runPool, s *hintSession) bool {
	return leaseLiveLocked(rp) && s.lease == rp.lease.serial && s.state != sessionGone
}

// hintLogf writes one hint or session line. A variable, so a test can read the lines.
var hintLogf = log.Printf

// hintLines holds the lines a locked step wrote, for flush after p.mu is released.
type hintLines []string

func (h *hintLines) flush() {
	for _, l := range *h {
		hintLogf("%s", l)
	}
	*h = nil
}

// hintCountLog is the pool's hint count line: the LeaseHints totals since the pool started,
// at most every hintCountEvery and only after a hint, and once more at Close. Outside every
// workspace's hintLogBudget. Its mu is taken without p.mu held, and before counters.mu.
type hintCountLog struct {
	mu      sync.Mutex
	started time.Time
	timer   Timer // armed by a hint since the last line
	closed  bool
}

// hinted counts a hint's outcome, and arms the count line's timer if it is not armed.
func (p *pool) hinted(o HintOutcome) {
	h := &p.hintCounts
	h.mu.Lock()
	defer h.mu.Unlock()
	p.counters.hinted(o)
	if h.timer == nil && !h.closed {
		h.timer = p.clk.AfterFunc(hintCountEvery, p.logHintCounts)
	}
}

// logHintCounts writes the count line if a hint arrived since the last one.
func (p *pool) logHintCounts() {
	h := &p.hintCounts
	h.mu.Lock()
	if h.timer == nil {
		h.mu.Unlock()
		return
	}
	h.timer.Stop()
	h.timer = nil
	var b strings.Builder
	fmt.Fprintf(&b, "vmpool: lease hint counts: started_ms=%d now_ms=%d", h.started.UnixMilli(), p.clk.Now().UnixMilli())
	p.counters.mu.Lock()
	for _, o := range hintOutcomes {
		fmt.Fprintf(&b, " %s=%d", o, p.counters.hints[o])
	}
	p.counters.mu.unlockQuiet()
	h.mu.Unlock()
	hintLogf("%s", b.String())
}

// closeHintCounts writes the count line a hint since the last one is owed, and arms no more.
func (p *pool) closeHintCounts() {
	p.hintCounts.mu.Lock()
	p.hintCounts.closed = true
	p.hintCounts.mu.Unlock()
	p.logHintCounts()
}

// hintLogLocked queues one line for rp's workspace, within its hintLogBudget. Caller holds
// p.mu.
func (p *pool) hintLogLocked(rp *runPool, now time.Time, out *hintLines, format string, a ...any) {
	if !now.Before(rp.hintLogStart.Add(hintLogWindow)) {
		if rp.hintLogDropped > 0 {
			*out = append(*out, fmt.Sprintf("vmpool: lease hint lines suppressed workspace_key=%q lines=%d",
				rp.key, rp.hintLogDropped))
		}
		rp.hintLogStart, rp.hintLogCount, rp.hintLogDropped = now, 0, 0
	}
	if rp.hintLogCount >= hintLogBudget {
		rp.hintLogDropped++
		p.counters.hintLineSuppressed()
		return
	}
	rp.hintLogCount++
	*out = append(*out, fmt.Sprintf(format, a...))
}

// sessionEventLocked queues a session line, with the record's labels and the worker's clock.
func (p *pool) sessionEventLocked(rp *runPool, id string, s *hintSession, now time.Time, out *hintLines, event, by string) {
	p.hintLogLocked(rp, now, out, "vmpool: lease session workspace_key=%q session=%q event=%s by=%s agent=%q session_kind=%q"+
		" state=%s state_age_ms=%d lease=%t now_ms=%d", rp.key, id, event, by, s.agent, s.kind, s.state,
		now.Sub(s.entered).Milliseconds(), leaseLiveLocked(rp), now.UnixMilli())
}

// touchSessionLocked returns rp's record for id at a hint, keepalive or Exec (by), opening
// one if there is none, and joining it to the live lease if it has not joined it: a kept
// record carries only its seq, labels and hinted into a later lease, so its state restarts
// (hinted lets the Exec that opens a lease restore the turn a turn-start sent before it). The
// caller then sets the state its event enters. nil when the records are at MaxHintSessions
// and none can be dropped. Caller holds p.mu.
func (p *pool) touchSessionLocked(rp *runPool, id string, now time.Time, by string, out *hintLines) *hintSession {
	s := rp.hintSessions[id]
	if s == nil {
		if len(rp.hintSessions) >= MaxHintSessions && !p.evictHintSessionLocked(rp, now, out) {
			return nil
		}
		if rp.hintSessions == nil {
			rp.hintSessions = map[string]*hintSession{}
		}
		s = &hintSession{state: sessionUnknown, entered: now}
		rp.hintSessions[id] = s
	}
	if leaseLiveLocked(rp) && s.lease != rp.lease.serial {
		s.lease = rp.lease.serial
		s.state, s.entered, s.deadline, s.background = sessionUnknown, now, time.Time{}, 0
	}
	s.touched = now
	return s
}

// evictHintSessionLocked drops one record to make room: a gone one first, else the oldest
// not on the live lease, never one with an Exec in flight. Caller holds p.mu.
func (p *pool) evictHintSessionLocked(rp *runPool, now time.Time, out *hintLines) bool {
	var victim string
	var vs *hintSession
	for id, s := range rp.hintSessions {
		if s.execs > 0 || onLiveLeaseLocked(rp, s) {
			continue
		}
		better := vs == nil ||
			(s.state == sessionGone) != (vs.state == sessionGone) && s.state == sessionGone ||
			(s.state == sessionGone) == (vs.state == sessionGone) && s.touched.Before(vs.touched)
		if better {
			victim, vs = id, s
		}
	}
	if vs == nil {
		return false
	}
	delete(rp.hintSessions, victim)
	p.counters.hintSessionEvicted()
	p.sessionEventLocked(rp, victim, vs, now, out, "evicted", "cap")
	return true
}

// enterLocked moves s to st at now and logs how the session arrived: opened (a new record),
// joined (its first event on this lease) or rejoined (back from gone). On the live lease a
// change of state sets its deadline (spec §3.1): in turn, leaving and a return from gone take
// their own; any other state only ever brings it earlier (a new or joining record has none).
// A repeat moves nothing.
func (p *pool) enterLocked(rp *runPool, id string, s *hintSession, st sessionState, now time.Time, by string,
	opened, joined bool, out *hintLines) {
	was := s.state
	if was != st {
		s.state, s.entered = st, now
		if onLiveLeaseLocked(rp, s) {
			term := p.cfg.stateTerm(st, now, rp.lease.idle)
			if was == sessionGone || st == sessionInTurn || st == sessionLeaving {
				s.deadline = term
			} else {
				s.deadline = earlierDeadline(s.deadline, term)
			}
		}
	}
	switch {
	case opened:
		p.sessionEventLocked(rp, id, s, now, out, "opened", by)
	case joined:
		p.sessionEventLocked(rp, id, s, now, out, "joined", by)
	case was == sessionGone && st != sessionGone:
		p.sessionEventLocked(rp, id, s, now, out, "rejoined", by)
	}
}

// LeaseHint applies a LeaseHintRequest, as the relay forwarded its bytes, to key's session
// records, logs it, and returns the outcome. The workspace is key, from the relay's frame;
// the request's sandbox_id is not read. It never ends a lease itself: in on mode the lease
// sweep acts on the deadlines it sets.
func (p *pool) LeaseHint(key string, raw []byte) HintOutcome {
	if p.cfg.LeaseHints == LeaseHintsOff {
		p.hinted(HintOff)
		return HintOff
	}
	if checkKey(key) != nil {
		p.hinted(HintNoWorkspace)
		return HintNoWorkspace
	}
	var h pb.LeaseHintRequest
	if len(raw) > maxHintBytes || proto.Unmarshal(raw, &h) != nil || h.GetSessionId() == "" ||
		!validHintSessionID(h.GetSessionId()) {
		p.hinted(HintMalformed)
		var out hintLines
		p.mu.Lock()
		if rp := p.runs[key]; rp != nil {
			p.hintLogLocked(rp, p.clk.Now(), &out, "vmpool: lease hint workspace_key=%q outcome=%s bytes=%d", key, HintMalformed, len(raw))
		}
		p.mu.unlockQuiet()
		out.flush()
		return HintMalformed
	}
	id := h.GetSessionId()
	st, known := hintState(h.GetKind())

	var out hintLines
	p.mu.Lock()
	now := p.clk.Now()
	rp := p.runs[key]
	if rp == nil || p.closed {
		p.mu.unlockQuiet()
		p.hinted(HintNoWorkspace)
		return HintNoWorkspace
	}
	live := leaseLiveLocked(rp)
	outcome, state, agent, kind := HintUnknownKind, "", clipLabel(h.GetAgent()), clipLabel(h.GetSessionKind())
	var stateAge int64
	if known {
		s := rp.hintSessions[id]
		opened := s == nil
		joined := s != nil && live && s.lease != rp.lease.serial
		switch {
		// A zero seq is unordered: until a session's first stamped hint, every hint applies in
		// arrival order, so a sender that never stamps seq gets no protection from a late, older
		// hint. Refusing a zero seq instead would drop all of that sender's hints. After a
		// stamped hint, one at or below it, a zero seq included, is stale.
		case s != nil && s.seq != 0 && h.GetSeq() <= s.seq:
			outcome = HintStale
		default:
			if s = p.touchSessionLocked(rp, id, now, "hint", &out); s == nil {
				outcome = HintFull
				break
			}
			s.seq, s.background, s.hinted = h.GetSeq(), h.GetBackgroundTasks(), true
			if agent != "" {
				s.agent = agent
			}
			if kind != "" {
				s.kind = kind
			}
			outcome = HintRepeat
			if s.state != st || opened {
				outcome = HintApplied
			}
			p.enterLocked(rp, id, s, st, now, "hint", opened, joined, &out)
		}
		if s != nil {
			state, agent, kind = s.state.String(), s.agent, s.kind
			stateAge = now.Sub(s.entered).Milliseconds()
		}
	}
	p.hintLogLocked(rp, now, &out, "vmpool: lease hint workspace_key=%q session=%q kind=%s seq=%d agent=%q session_kind=%q"+
		" conversation=%q background_tasks=%d ends_with_question=%t at_ms=%d now_ms=%d lease=%t outcome=%s state=%s state_age_ms=%d",
		key, id, hintKindName(h.GetKind()), h.GetSeq(), agent, kind, clipLabel(h.GetConversationId()),
		h.GetBackgroundTasks(), h.GetEndsWithQuestion(), h.GetAtUnixMs(), now.UnixMilli(), live, outcome, state, stateAge)
	p.mu.unlockQuiet()
	out.flush()
	p.hinted(outcome)
	if !live && (outcome == HintApplied || outcome == HintRepeat) {
		p.counters.hintNoLease()
	}
	return outcome
}

// hintKindName is the kind as the log spells it: turn_end, …, or the number of one this
// worker does not know.
func hintKindName(k pb.HintKind) string {
	if _, ok := hintState(k); !ok {
		return fmt.Sprintf("%d", int32(k))
	}
	return strings.ToLower(strings.TrimPrefix(k.String(), "HINT_KIND_"))
}

// SessionKeepalive records a keepalive for the session a LeaseKeepaliveRequest names, as the
// relay forwarded its bytes: its last keepalive, agent and session kind. Empty bytes or no
// session_id (an older relay or client) are the anonymous session. Keepalive does the
// lease-wide part either way. A changed agent or session kind is logged once.
func (p *pool) SessionKeepalive(key string, raw []byte) {
	if p.cfg.LeaseHints == LeaseHintsOff || checkKey(key) != nil {
		return
	}
	var k pb.LeaseKeepaliveRequest
	if len(raw) > maxHintBytes || proto.Unmarshal(raw, &k) != nil || !validHintSessionID(k.GetSessionId()) {
		return
	}
	id := k.GetSessionId()
	var out hintLines
	p.mu.Lock()
	rp := p.runs[key]
	if rp == nil || p.closed {
		p.mu.unlockQuiet()
		return
	}
	now := p.clk.Now()
	s := rp.hintSessions[id]
	opened := s == nil
	joined := s != nil && leaseLiveLocked(rp) && s.lease != rp.lease.serial
	if s = p.touchSessionLocked(rp, id, now, "keepalive", &out); s != nil {
		labelled := false
		if a := clipLabel(k.GetAgent()); a != "" && a != s.agent {
			s.agent, labelled = a, true
		}
		if sk := clipLabel(k.GetSessionKind()); sk != "" && sk != s.kind {
			s.kind, labelled = sk, true
		}
		s.lastKeepalive = now
		st := s.state
		if st == sessionGone {
			st = sessionUnknown
		}
		p.enterLocked(rp, id, s, st, now, "keepalive", opened, joined, &out)
		if labelled && !opened && !joined {
			p.sessionEventLocked(rp, id, s, now, &out, "labelled", "keepalive")
		}
	}
	p.mu.unlockQuiet()
	out.flush()
}

// hintExecStartLocked records a lease Exec's start on its session: one more Exec in flight,
// and in turn if the session has sent an accepted hint (one that has not stays unknown, back
// from gone included: an untagged Exec, an older relay or client). It reports whether it counted the Exec, for hintExecEndLocked. An Exec
// whose session_id is not a valid one, or that finds the records full, is not recorded, and
// its lease then never ends on hints (vmLease.hintsBlind). Caller holds p.mu.
func (p *pool) hintExecStartLocked(rp *runPool, id string, now time.Time, out *hintLines) bool {
	if p.cfg.LeaseHints == LeaseHintsOff {
		return false
	}
	var s *hintSession
	opened, joined := false, false
	if validHintSessionID(id) {
		s = rp.hintSessions[id]
		opened = s == nil
		joined = s != nil && leaseLiveLocked(rp) && s.lease != rp.lease.serial
		s = p.touchSessionLocked(rp, id, now, "exec", out)
	}
	if s == nil {
		if rp.lease != nil {
			rp.lease.hintsBlind = true
		}
		return false
	}
	s.execs++
	st := sessionInTurn
	if !s.hinted {
		st = sessionUnknown
	}
	p.enterLocked(rp, id, s, st, now, "exec", opened, joined, out)
	return true
}

// hintExecEndLocked records the end of an Exec hintExecStartLocked counted: in turn
// restarts at now, its deadline with it. A session a hint moved after its turn or waiting
// during the Exec, and past its deadline now, takes that state's value from now, so the lease
// never ends at the tick an Exec returns. Caller holds p.mu.
func (p *pool) hintExecEndLocked(rp *runPool, id string, now time.Time, counted bool) {
	if !counted {
		return
	}
	s := rp.hintSessions[id]
	if s == nil {
		return
	}
	s.execs--
	s.touched = now
	if s.state == sessionInTurn {
		s.entered = now
	}
	if !onLiveLeaseLocked(rp, s) {
		return
	}
	switch {
	case s.state == sessionInTurn:
		s.deadline = p.cfg.stateTerm(sessionInTurn, now, rp.lease.idle)
	case (s.state == sessionAfterTurn || s.state == sessionWaiting) && !s.deadline.IsZero() && !s.deadline.After(now):
		s.deadline = p.cfg.stateTerm(s.state, now, rp.lease.idle)
	}
}

// hintEndDueLocked reports whether rp's live lease l ends on its sessions' hints at now (spec
// §3.1): hints are on, every Exec on it was recorded, and every session on it, of at least one,
// is past its deadline. A session with no deadline holds the lease, and so does one after its
// turn or waiting while work runs (a tracked process, or its background_tasks), until today's
// ends. A gone session holds nothing. An Exec in flight holds the whole lease: the sweep skips a
// running one. Caller holds p.mu.
func (p *pool) hintEndDueLocked(rp *runPool, l *vmLease, now time.Time) bool {
	if p.cfg.LeaseHints != LeaseHintsOn || l.hintsBlind {
		return false
	}
	working := len(runningTracked(l.tracked)) > 0
	some := false
	for _, s := range rp.hintSessions {
		if !onLiveLeaseLocked(rp, s) {
			continue
		}
		held := working || s.background > 0
		if s.deadline.IsZero() || now.Before(s.deadline) ||
			held && (s.state == sessionAfterTurn || s.state == sessionWaiting) {
			return false
		}
		some = true
	}
	return some
}

// LeaseSessionInfo is one session on a live lease, for LeaseStatus (LeaseSession on the wire)
// and the lease end line. StateAge is how long it has been in State.
type LeaseSessionInfo struct {
	ID       string
	State    string
	StateAge time.Duration
	Timing   SessionTiming
}

// leaseSessionsLocked is the sessions on rp's live lease, by id, in on mode; nil otherwise.
// Caller holds p.mu.
func (p *pool) leaseSessionsLocked(rp *runPool) []LeaseSessionInfo {
	if p.cfg.LeaseHints != LeaseHintsOn || !leaseLiveLocked(rp) {
		return nil
	}
	now := p.clk.Now()
	var out []LeaseSessionInfo
	for id, s := range rp.hintSessions {
		if onLiveLeaseLocked(rp, s) {
			out = append(out, LeaseSessionInfo{ID: id, State: s.state.String(), StateAge: now.Sub(s.entered),
				Timing: p.cfg.sessionTiming(rp.lease.idle)})
		}
	}
	slices.SortFunc(out, func(a, b LeaseSessionInfo) int { return strings.Compare(a.ID, b.ID) })
	return out
}

// leaseEndSessions is the lease end line's timing and sessions fields in on mode: the timing,
// one for every session while the worker default is its only layer, each value as applied or
// unset, and each session's state and its age in whole seconds; "" for none.
func leaseEndSessions(ss []LeaseSessionInfo) string {
	if len(ss) == 0 {
		return ""
	}
	t := ss[0].Timing
	var b strings.Builder
	b.WriteString(" timing=")
	for i, f := range []struct {
		key string
		d   time.Duration
	}{{"in_turn", t.InTurn}, {"after_turn", t.AfterTurn}, {"waiting", t.Waiting}} {
		v := strconv.FormatInt(int64(f.d/time.Second), 10)
		switch {
		case t.Source[f.key] != timingSourceDefault:
			v = "unset"
		case f.key == "after_turn" && f.d == 0:
			v = "off"
		}
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "%s:%s", f.key, v)
	}
	b.WriteString(" sessions=[")
	for i, s := range ss {
		if i > 0 {
			b.WriteByte(' ')
		}
		fmt.Fprintf(&b, "%q:%s/%ds", s.ID, s.State, int64(s.StateAge/time.Second))
	}
	b.WriteByte(']')
	return b.String()
}

// sweepHintSessionsLocked marks gone, and logs once, each session that has sent keepalives
// and then none for LeaseKeepaliveLoss, with no Exec in flight. Only the record changes.
// Caller holds p.mu.
func (p *pool) sweepHintSessionsLocked(now time.Time, out *hintLines) {
	for _, rp := range p.runs {
		for id, s := range rp.hintSessions {
			if s.state == sessionGone || s.execs > 0 || s.lastKeepalive.IsZero() ||
				now.Before(s.lastKeepalive.Add(p.cfg.LeaseKeepaliveLoss)) {
				continue
			}
			s.state, s.entered = sessionGone, now
			p.counters.hintSessionLost()
			p.sessionEventLocked(rp, id, s, now, out, "keepalive_lost", "sweep")
		}
	}
}
