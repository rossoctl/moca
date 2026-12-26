package session_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// fakeStream is a Stream whose Recv is scripted and whose Sends are recorded.
type fakeStream struct {
	in  chan *pb.ServerFrame
	mu  sync.Mutex
	out []*pb.WorkerFrame
	// closed once Recv should report the stream is gone.
	done chan struct{}
	// closeOnce makes close() idempotent. serve's cleanup always closes the
	// stream, so a test that also closes it mid-run (to observe a reconnect, or
	// Serve's return value) must not panic on the second close.
	closeOnce sync.Once
	// recvCalls counts entries into Recv — see recvEntries.
	recvCalls int
	// failAfter, when > 0, makes Send fail once sendCalls exceeds it.
	failAfter int
	sendCalls int
	// gateAfter, when > 0, makes Send BLOCK once sendCalls exceeds it, until
	// releaseGate. This is a different fault from failAfter and not a variation on
	// it: a FAILING Send lets the sender goroutine keep draining outbound, whereas
	// a BLOCKING one stops the drain dead. Only the latter fills outbound, which is
	// the precondition for a dropped terminal frame (#173 item 1) — and for the
	// teardown wedge that a blocked producer causes.
	gateAfter int
	gate      chan struct{}
	gateOnce  sync.Once
	// parked counts Sends that have blocked on the gate, so a test knows the sender is
	// inside Send.
	parked int
}

func newFakeStream() *fakeStream {
	return &fakeStream{in: make(chan *pb.ServerFrame, 16), done: make(chan struct{})}
}

func (f *fakeStream) Send(fr *pb.WorkerFrame) error {
	f.mu.Lock()
	f.sendCalls++
	if f.failAfter > 0 && f.sendCalls > f.failAfter {
		f.mu.Unlock()
		session.Changed()
		return errors.New("stream gone")
	}
	// Keyed on the gate's existence, not on gateAfter > 0: gateAfter == 0 is the
	// useful case ("park every Send from here on"), and a > 0 guard would silently
	// disable exactly that, leaving a test green because it never gated anything.
	gate, gated := f.gate, f.gate != nil && f.sendCalls > f.gateAfter
	f.mu.Unlock()
	session.Changed()

	if gated {
		// Deliberately NOT holding mu across the block: sent() takes it, and a test
		// has to be able to inspect the wire while a Send is parked here.
		f.mu.Lock()
		f.parked++
		f.mu.Unlock()
		session.Changed()
		<-gate
	}

	f.mu.Lock()
	f.out = append(f.out, fr)
	f.mu.Unlock()
	session.Changed()
	return nil
}

// gateSendAfter makes Send succeed n times and then block until releaseGate, so a
// test can hold the drain still and let outbound fill behind it.
func (f *fakeStream) gateSendAfter(n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gateAfter = n
	f.gate = make(chan struct{})
	f.sendCalls = 0
}

// releaseGate lets every parked and future Send through. Idempotent, so it is safe
// both as a t.Cleanup and as an explicit step mid-test.
func (f *fakeStream) releaseGate() {
	f.mu.Lock()
	g := f.gate
	f.mu.Unlock()
	if g != nil {
		f.gateOnce.Do(func() { close(g) })
	}
}

func (f *fakeStream) Recv() (*pb.ServerFrame, error) {
	f.mu.Lock()
	f.recvCalls++
	f.mu.Unlock()
	session.Changed()
	select {
	case fr := <-f.in:
		session.Changed() // pending fell
		return fr, nil
	case <-f.done:
		return nil, errors.New("stream closed")
	}
}

// parkedSends reports how many Sends have blocked on the gate.
func (f *fakeStream) parkedSends() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.parked
}

// recvEntries reports how many times recvLoop has ENTERED Recv. That count is a
// synchronisation primitive, not a statistic: recvLoop is a single goroutine
// running Recv -> dispatch -> Recv, so entering Recv for the (N+1)th time proves
// dispatch of the Nth frame RETURNED. It turns "has accept finished with the frame
// I just pushed?" — otherwise only answerable with a sleep — into an observable
// condition, with no test-only hook in the session itself.
func (f *fakeStream) recvEntries() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.recvCalls
}

func (f *fakeStream) exec(e *pb.Exec) { f.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: e}} }
func (f *fakeStream) close()          { f.closeOnce.Do(func() { close(f.done) }) }
func (f *fakeStream) sent() []*pb.WorkerFrame {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]*pb.WorkerFrame(nil), f.out...)
}

// serveResult is a running Serve. err is valid only once done is closed — the
// close is what publishes it, so reading it after a receive on done is race-free.
type serveResult struct {
	done chan struct{}
	err  error
}

// joinBound bounds how long a test waits for Serve to return once its stream has
// closed: shortly before the test binary's -timeout, so a wedged teardown fails with a
// clear message instead of hanging the binary until go test's global
// timeout.
func joinBound(t *testing.T) <-chan struct{} { return testwait.BeforeTimeout(t) }

// serve starts Serve on its own goroutine and — the part that matters — registers
// the cleanup that JOINS it.
//
// EVERY test in this package that starts Serve must go through this, and the
// reason is not tidiness (#173 item 5). Before it, tests launched Serve and
// simply ended: a teardown deadlock, or a WaitGroup that never reached zero, left
// a goroutine wedged forever while `go test` still printed PASS. That is not
// hypothetical — deleting the cancelConn() call that precedes close(queue) in
// Serve (so the heartbeat producer never returns) leaves 14 of this file's 15
// tests passing. Joining here converts every one of them into a witness.
//
// It also subsumes the trailing st.close() those tests used to end with, so a test
// body now closes the stream only when the CLOSE ITSELF is the thing under test.
func serve(t *testing.T, s *session.Session, st *fakeStream) *serveResult {
	t.Helper()
	sv := &serveResult{done: make(chan struct{})}
	joined := joinBound(t)
	go func() {
		defer close(sv.done)
		sv.err = s.Serve(context.Background(), st)
	}()
	t.Cleanup(func() {
		st.close()
		select {
		case <-sv.done:
		case <-joined:
			// Errorf, not Fatalf: FailNow from a cleanup function would skip the
			// remaining cleanups, and the leaked goroutine is worth reporting
			// alongside whatever else the test found, not instead of it.
			t.Errorf("Serve did not return once the stream closed: teardown is wedged " +
				"(a producer still enqueuing, or a WaitGroup that never reaches zero) and its " +
				"goroutine has leaked")
		}
	})
	return sv
}

// wait blocks until Serve returns and yields its error. why names what the test
// expected to end the session, so a timeout message says which teardown wedged.
func (sv *serveResult) wait(t *testing.T, why string) error {
	t.Helper()
	select {
	case <-sv.done:
		return sv.err
	case <-joinBound(t):
		t.Fatalf("Serve did not return %s", why)
		return nil
	}
}

// waitFor blocks until cond holds, rechecking it after each change to the session's
// watched state or a fake's (session.Changed). cond must only read.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	session.WaitFor(t, what, cond)
}

// settle waits for s to free every exec slot, after a terminal frame has been observed on
// the wire. runOne enqueues that frame on the buffered outbound channel BEFORE it returns,
// and only then does finish() delete the slot -- so seeing the frame does not by itself
// prove the slot is gone. accept deliberately consults in-flight AHEAD of the cache (that
// ordering is what stops a duplicate arriving mid-send from being answered twice), which
// means a redelivery sent the instant the frame appears could be coalesced instead of
// reaching the cache.
func settle(t *testing.T, s *session.Session) {
	t.Helper()
	waitFor(t, "every exec slot to be freed", func() bool { return session.SlotsHeld(s) == 0 })
}

// scriptedRunner returns a fixed outcome and records the specs it received.
type scriptedRunner struct {
	mu    sync.Mutex
	specs []wexec.Spec
	code  int32
	err   error
	// block, when non-nil, holds Run until closed.
	block chan struct{}
	// chunks, when > 0, makes Run emit that many stdout chunks via sink before
	// any block/ctx handling — used to drive more Sends than outbound can buffer.
	chunks int
	// chunkGate, when non-nil, holds each chunk until it is closed (or ctx ends).
	chunkGate chan struct{}
	// dropBytes, when > 0, makes Run report that many dropped bytes to the sink,
	// standing in for the real runner hitting BufferCap (#189). dropStream picks the
	// stream to report them against; the zero value means stdout, matching the
	// proto's reading of STREAM_UNSPECIFIED.
	dropBytes  int
	dropStream pb.Stream
	// delivered counts Chunk calls that RETURNED. With the sender parked, it stops
	// advancing at exactly the point outbound is full and the next enqueue blocks,
	// which is how a test proves saturation instead of sleeping and hoping.
	delivered int
	// finished counts Run calls that RETURNED, which is the only way to observe that
	// a pool goroutine escaped a blocked enqueue.
	finished int
}

func (r *scriptedRunner) Run(ctx context.Context, s wexec.Spec, sink wexec.Sink) (int32, error) {
	r.mu.Lock()
	r.specs = append(r.specs, s)
	r.mu.Unlock()
	session.Changed()
	defer func() {
		r.mu.Lock()
		r.finished++
		r.mu.Unlock()
		session.Changed()
	}()
	for i := 0; i < r.chunks; i++ {
		if r.chunkGate != nil {
			select {
			case <-r.chunkGate:
			case <-ctx.Done():
				return -1, wexec.ErrAborted
			}
		}
		if err := sink.Chunk(pb.Stream_STREAM_STDOUT, []byte("x")); err != nil {
			return -1, err
		}
		r.mu.Lock()
		r.delivered++
		r.mu.Unlock()
		session.Changed()
	}
	if r.dropBytes > 0 {
		which := r.dropStream
		if which == pb.Stream_STREAM_UNSPECIFIED {
			which = pb.Stream_STREAM_STDOUT
		}
		sink.Dropped(which, r.dropBytes)
	}
	if r.block != nil {
		select {
		case <-r.block:
		case <-ctx.Done():
			return -1, wexec.ErrAborted
		}
	}
	return r.code, r.err
}

func (r *scriptedRunner) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.specs)
}

func (r *scriptedRunner) chunksDelivered() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.delivered
}

func (r *scriptedRunner) runsFinished() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.finished
}

// waitParked waits for a producer to park inside frameSink.Chunk, waiting for room, and for
// ready to hold.
func waitParked(t *testing.T, what string, ready func() bool) {
	t.Helper()
	testwait.PollUntil(t, what, func() bool { return parkedInChunk() > 0 && ready() })
}

// waitSaturated waits for outbound to be full of chunks behind the parked sender: r's
// producer parked (waitParked) once at least QueueCap+1 chunks were accepted (the parked
// sender holds one). It can park on the way, on a chunk slot the sender is about to give
// back, so the count is part of the wait.
func waitSaturated(t *testing.T, r *scriptedRunner, what string) {
	t.Helper()
	waitParked(t, what, func() bool { return r.chunksDelivered() >= session.QueueCap+1 })
}

// parkedInChunk counts goroutines blocked in a select or a channel send with frameSink.Chunk
// anywhere on their stack (it parks in what Chunk calls, not in Chunk itself).
func parkedInChunk() int {
	return testwait.Goroutines(func(header, frames string) bool {
		return (strings.Contains(header, "[select") || strings.Contains(header, "[chan send")) &&
			strings.Contains(frames, "session.(*frameSink).Chunk(")
	})
}

func testConfig() session.Config {
	return session.Config{
		SandboxID:     "sbx-test-1",
		Image:         "img:dev",
		Trust:         "untrusted",
		Capabilities:  []string{"bash"},
		MaxConcurrent: 2,
		Heartbeat:     20 * time.Millisecond, // fast, so the test does not wait 15s
	}
}

// terminalFor finds the End/ExecError frame for reqID among what was sent.
func terminalFor(frames []*pb.WorkerFrame, reqID uint64) *pb.WorkerFrame {
	for _, f := range frames {
		if e := f.GetEnd(); e != nil && e.GetReqId() == reqID {
			return f
		}
		if e := f.GetError(); e != nil && e.GetReqId() == reqID {
			return f
		}
	}
	return nil
}

func TestHelloIsFirstFrameAndHonest(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{})
	serve(t, s, st)

	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
	first := st.sent()[0]
	h := first.GetHello()
	if h == nil {
		t.Fatalf("first frame = %+v, want Hello", first)
	}
	if h.GetSandboxId() != "sbx-test-1" || h.GetTrust() != "untrusted" || h.GetImage() != "img:dev" {
		t.Errorf("hello = %+v, want the config's values", h)
	}
	if h.GetCapacityMax() != 2 {
		t.Errorf("capacity_max = %d, want 2 (the real pool size)", h.GetCapacityMax())
	}
	if len(h.GetCapabilities()) != 1 || h.GetCapabilities()[0] != "bash" {
		t.Errorf("capabilities = %v, want [bash]", h.GetCapabilities())
	}
}

func TestHelloCarriesLabels(t *testing.T) {
	st := newFakeStream()
	cfg := testConfig()
	cfg.Labels = map[string]string{session.TierLabelKey: "microvm"}
	s := session.New(cfg, &scriptedRunner{})
	serve(t, s, st)

	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
	h := st.sent()[0].GetHello()
	if h == nil {
		t.Fatal("first frame is not Hello")
	}
	if got := h.GetLabels()[session.TierLabelKey]; got != "microvm" {
		t.Errorf("hello labels = %v, want moca.dev/tier=microvm", h.GetLabels())
	}
}

func TestHeartbeatsAreSent(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{})
	serve(t, s, st)

	waitFor(t, "a heartbeat", func() bool {
		for _, f := range st.sent() {
			if f.GetHeartbeat() != nil {
				return true
			}
		}
		return false
	})
}

func TestExecEmitsEndWithExitCode(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{code: 7})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 1, Command: "exit 7", Streaming: true})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 1) != nil })

	got := terminalFor(st.sent(), 1)
	if got.GetEnd() == nil || got.GetEnd().GetExitCode() != 7 {
		t.Errorf("terminal = %+v, want End{exit_code:7}", got)
	}
}

// The wire's workspace_key must reach the Runner, because that is the only thing
// vmpool can key a per-run workspace on (spec §3.4). BashRunner ignores it; a
// Runner that needs it must be able to see it. scriptedRunner already records
// every Spec it's handed, so no parallel recording-runner type is needed here.
func TestRunnerReceivesTheWorkspaceKey(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{}
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 1, Command: "true", Streaming: true, WorkspaceKey: "leaf-abc123"})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 1) != nil })

	if r.count() != 1 {
		t.Fatalf("runner ran %d times, want 1", r.count())
	}
	if got := r.specs[0].WorkspaceKey; got != "leaf-abc123" {
		t.Fatalf("Spec.WorkspaceKey = %q, want %q", got, "leaf-abc123")
	}
}

// #189: output the runner dropped at BufferCap must reach the harness as
// End.truncated. Nothing else can tell it — the harness's cap is the same 8 MiB
// and trips on strictly-greater, so exactly-cap output reads as complete.
func TestDroppedOutputMarksEndTruncated(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{code: 0, dropBytes: 1000})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 40, Command: "cat huge", Streaming: false})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 40) != nil })

	end := terminalFor(st.sent(), 40).GetEnd()
	if end == nil {
		t.Fatalf("terminal = %+v, want an End frame", terminalFor(st.sent(), 40))
	}
	if !end.GetTruncated() {
		t.Errorf("End.truncated = false, want true: %d dropped bytes went unreported", 1000)
	}
	// The REAL exit code survives. The worker reports what the command did; mapping
	// truncation to a null status is the harness seam's job (spec §8), and throwing
	// the code away here would lose information no other frame carries.
	if end.GetExitCode() != 0 {
		t.Errorf("End.exit_code = %d, want 0 — truncation must not rewrite the status", end.GetExitCode())
	}
}

// The two buffers are capped separately, but `truncated` is about the STDOUT the
// harness returns: grpc-relay-transport.ts excludes stderr from both its buffer and
// its byte count, and the flag makes it append the marker to stdout and null the exit
// code. So a cut stderr with whole stdout must NOT set it — otherwise this fix trades
// under-reporting for over-reporting, discarding a valid exit status and telling Pi
// that complete stdout was cut (#189 review).
func TestDroppedStderrDoesNotMarkEndTruncated(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{
		code: 0, dropBytes: 1000, dropStream: pb.Stream_STREAM_STDERR,
	})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 42, Command: "noisy 2>&1", Streaming: false})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 42) != nil })

	end := terminalFor(st.sent(), 42).GetEnd()
	if end == nil {
		t.Fatalf("terminal = %+v, want an End frame", terminalFor(st.sent(), 42))
	}
	if end.GetTruncated() {
		t.Errorf("End.truncated = true for a stderr-only cut: the harness would null a " +
			"valid exit code and glue the marker onto stdout that was never truncated")
	}
	if end.GetExitCode() != 0 {
		t.Errorf("End.exit_code = %d, want 0", end.GetExitCode())
	}
}

// An abort still delivers whatever was buffered: emitBuffered runs BEFORE the
// exit-status switch in runner.go, so an aborted non-streaming exec that hit
// BufferCap sends exactly BufferCap bytes of Chunks and then its End. Declaring that
// untruncated is a false answer to the one question the flag exists to answer — and
// the signalled case right beside it already reports honestly, so the polarity has to
// match (#189 review).
func TestAbortedExecStillReportsTruncation(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{dropBytes: 1000, err: wexec.ErrAborted})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 43, Command: "cat huge", Streaming: false})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 43) != nil })

	end := terminalFor(st.sent(), 43).GetEnd()
	if end == nil {
		t.Fatalf("terminal = %+v, want an End frame", terminalFor(st.sent(), 43))
	}
	if end.GetExitCode() != -1 {
		t.Errorf("End.exit_code = %d, want -1 for an abort", end.GetExitCode())
	}
	if !end.GetTruncated() {
		t.Errorf("End.truncated = false: an aborted exec that dropped output still dropped it")
	}
}

// The flag carries information only if an untruncated exec clears it. A
// wrong-polarity or always-set implementation passes the test above and fails here.
func TestUndroppedOutputLeavesEndUntruncated(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{code: 0})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 41, Command: "echo hi", Streaming: false})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 41) != nil })

	if end := terminalFor(st.sent(), 41).GetEnd(); end == nil || end.GetTruncated() {
		t.Errorf("terminal = %+v, want End{truncated:false}", terminalFor(st.sent(), 41))
	}
}

func TestTimeoutBecomesExecError(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{err: wexec.ErrTimeout})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 2, Command: "sleep 30", TimeoutS: 30, Streaming: true})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 2) != nil })

	got := terminalFor(st.sent(), 2).GetError()
	if got == nil {
		t.Fatalf("want ExecError, got %+v", terminalFor(st.sent(), 2))
	}
	// The exact string every other harness transport rejects with (spec §4 D2).
	if got.GetMessage() != "timeout:30" {
		t.Errorf("message = %q, want %q", got.GetMessage(), "timeout:30")
	}
}

func TestErrAbortedMapsToSignalledEnd(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{err: wexec.ErrAborted})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 3, Command: "sleep 30", Streaming: true})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 3) != nil })

	if got := terminalFor(st.sent(), 3).GetEnd(); got == nil || got.GetExitCode() != -1 {
		t.Errorf("terminal = %+v, want End{exit_code:-1}", terminalFor(st.sent(), 3))
	}
}

func TestRunnerErrorBecomesExecError(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{err: errors.New("start bash: no such file")})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 4, Command: "whatever", Streaming: true})
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 4) != nil })

	got := terminalFor(st.sent(), 4).GetError()
	if got == nil || got.GetMessage() != "start bash: no such file" {
		t.Errorf("terminal = %+v, want ExecError carrying the runner error", terminalFor(st.sent(), 4))
	}
}

// A redelivered req_id with the same command re-emits the cached frame and the
// runner is NOT invoked a second time.
func TestRedeliveredReqIDReEmitsWithoutRerunning(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{code: 0}
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	e := &pb.Exec{ReqId: 9, Command: "echo x >> log", Streaming: true}
	st.exec(e)
	waitFor(t, "first terminal", func() bool { return terminalFor(st.sent(), 9) != nil })
	if r.count() != 1 {
		t.Fatalf("runner calls = %d, want 1", r.count())
	}
	settle(t, s) // the redelivery must reach the cache, not the in-flight slot

	st.exec(&pb.Exec{ReqId: 9, Command: "echo x >> log", Streaming: true})
	waitFor(t, "second terminal", func() bool {
		n := 0
		for _, f := range st.sent() {
			if e := f.GetEnd(); e != nil && e.GetReqId() == 9 {
				n++
			}
		}
		return n >= 2
	})
	if r.count() != 1 {
		t.Errorf("runner calls = %d, want 1: the redelivery re-ran the command", r.count())
	}
}

// A reused req_id carrying a DIFFERENT command must run, not return the cached
// result (spec §3.1).
func TestCollidingReqIDRunsFresh(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{code: 0}
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 5, Command: "rm -rf /b", Streaming: true})
	waitFor(t, "first terminal", func() bool { return terminalFor(st.sent(), 5) != nil })
	settle(t, s) // the colliding id must reach the cache, not the in-flight slot

	st.exec(&pb.Exec{ReqId: 5, Command: "cat /a", Streaming: true})
	waitFor(t, "second run", func() bool { return r.count() >= 2 })

	r.mu.Lock()
	second := r.specs[1].Command
	r.mu.Unlock()
	if second != "cat /a" {
		t.Errorf("second run command = %q, want %q", second, "cat /a")
	}
}

// sendAttempts reports how many times Send has been called, including calls that
// failed — the only way a test can prove the sender's failure path was entered.
func (f *fakeStream) sendAttempts() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sendCalls
}

// pending reports how many frames the session has not yet received. Used to order
// a queued abort ahead of the pool being unblocked.
func (f *fakeStream) pending() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.in)
}

// failSendAfter makes Send succeed n times and fail afterwards, so Hello can get
// through and the failure lands on the dedicated sender goroutine rather than on
// Serve's synchronous Hello send.
func (f *fakeStream) failSendAfter(n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failAfter = n
	f.sendCalls = 0
}

func (f *fakeStream) abort(reqID uint64) {
	f.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Abort{Abort: &pb.Abort{ReqId: reqID}}}
}

// Abort must reach a RUNNING exec: the runner's ctx is cancelled, and the
// terminal frame is a signalled End.
func TestAbortCancelsRunningExec(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{})} // blocks until ctx is cancelled
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 1, Command: "sleep 30", Streaming: true})
	waitFor(t, "the runner to start", func() bool { return r.count() == 1 })

	st.abort(1)
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 1) != nil })
	if got := terminalFor(st.sent(), 1).GetEnd(); got == nil || got.GetExitCode() != -1 {
		t.Errorf("terminal = %+v, want End{exit_code:-1}", terminalFor(st.sent(), 1))
	}
}

// Abort while an exec is still QUEUED must still produce a terminal frame, and
// must not spawn bash. This is the path that silently vanishes if the abort
// handler removes the slot instead of only cancelling it.
func TestAbortWhileQueuedStillEmitsTerminal(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{})}
	cfg := testConfig()
	cfg.MaxConcurrent = 1 // one slot, so the second exec is forced to queue
	s := session.New(cfg, r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 1, Command: "sleep 30", Streaming: true})
	waitFor(t, "the first exec to occupy the pool", func() bool { return r.count() == 1 })
	st.exec(&pb.Exec{ReqId: 2, Command: "echo queued", Streaming: true})

	st.abort(2) // abort the queued one

	// Establish the ordering before unblocking the pool. st.abort only BUFFERS the
	// frame, so releasing the worker straight away lets it dequeue exec 2 and pass
	// runOne's ctx.Err() check before recvLoop has processed the abort at all —
	// after which both <-r.block and <-ctx.Done() are ready inside the runner and
	// select picks at random. That is a defect in this test's sequencing, not in the
	// session: in production an abort landing as an exec starts legitimately yields
	// "started, then killed" (End{-1} via ErrAborted), which the wire contract
	// permits. "Never spawned" is only guaranteed when the abort provably precedes
	// the dequeue, which is what the wait below establishes.
	// Recv entered a fourth time (after exec 1, exec 2 and the abort): the abort's dispatch,
	// reg.abort included, returned before the pool frees up.
	waitFor(t, "recvLoop to dispatch the abort", func() bool { return st.recvEntries() >= 4 })
	close(r.block)

	waitFor(t, "a terminal frame for the queued exec", func() bool {
		return terminalFor(st.sent(), 2) != nil
	})
	if got := terminalFor(st.sent(), 2).GetEnd(); got == nil || got.GetExitCode() != -1 {
		t.Errorf("terminal for req_id 2 = %+v, want End{exit_code:-1}", terminalFor(st.sent(), 2))
	}
	// It must never have run: only the first exec should have reached the runner.
	r.mu.Lock()
	ran := len(r.specs)
	r.mu.Unlock()
	if ran != 1 {
		t.Errorf("runner saw %d execs, want 1: the aborted-while-queued exec was spawned", ran)
	}
}

// Abort for a req_id the worker never saw is a no-op — no frame at all (spec §8).
func TestAbortUnknownReqIDIsNoOp(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{})
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.abort(999)
	// A marker Exec after it: anything the abort (incorrectly) emitted is queued ahead of
	// the marker's terminal frame, as outbound is FIFO.
	st.exec(&pb.Exec{ReqId: 1000, Command: "true", Streaming: true})
	waitFor(t, "the marker's terminal frame", func() bool { return terminalFor(st.sent(), 1000) != nil })
	if got := terminalFor(st.sent(), 999); got != nil {
		t.Errorf("sent %+v for an unknown req_id, want nothing", got)
	}
}

// Overflow must be refused immediately rather than blocking the recv loop: a
// blocked dispatch would deadlock, since the Abort that frees the queue sits
// behind it in the same stream.
func TestQueueOverflowIsRefusedNotBlocking(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{})}
	cfg := testConfig()
	cfg.MaxConcurrent = 1
	s := session.New(cfg, r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	// 1 running + QueueCap queued + 1 too many.
	total := uint64(session.QueueCap + 2)
	for i := uint64(1); i <= total; i++ {
		st.exec(&pb.Exec{ReqId: i, Command: "sleep 30", Streaming: true})
	}

	waitFor(t, "a busy refusal", func() bool {
		for _, f := range st.sent() {
			if e := f.GetError(); e != nil && e.GetMessage() == "busy: queue full" {
				return true
			}
		}
		return false
	})

	// The recv loop must still be alive: an abort for the running exec lands.
	st.abort(1)
	waitFor(t, "the aborted exec's terminal frame", func() bool {
		return terminalFor(st.sent(), 1) != nil
	})
	close(r.block)
}

// countBusyRefusals reports how many "busy: queue full" refusals reached the wire.
func countBusyRefusals(frames []*pb.WorkerFrame) int {
	n := 0
	for _, f := range frames {
		if e := f.GetError(); e != nil && e.GetMessage() == "busy: queue full" {
			n++
		}
	}
	return n
}

// #173 item 1. The sibling test above refuses an overflow with an EMPTY outbound,
// which is the easy half. This is the half that mattered: the refusal has to
// survive a chunk backlog.
//
// Why it was dropped. accept runs on the recv goroutine, which must never block —
// an Abort queued behind a stalled dispatch is exactly what would free the pool —
// so it sends through the non-blocking trySend. But every frame accept sends is
// TERMINAL, refusals are never cached, and outbound is shared with the chunk
// stream of every running exec. So the drop correlated with the overload that
// produced it, and the caller then waited out its own deadline: since #182 made
// DEFAULT_EXEC_TIMEOUT_S 30 minutes, up to half an hour of nothing.
//
// The gate is what makes this reproducible rather than probabilistic. A blocking
// Send parks the sender, the pool goroutine fills outbound behind it, and
// chunksDelivered stops advancing at exactly the point the next enqueue blocks —
// so saturation is OBSERVED, not slept for. Only then is the queue overflowed.
func TestBusyRefusalSurvivesAChunkBacklog(t *testing.T) {
	st := newFakeStream()
	// Far more chunks than any buffer here can hold, so the backlog is not a
	// near-miss; block keeps the worker occupied if it ever drains.
	r := &scriptedRunner{chunks: 8 * session.QueueCap, block: make(chan struct{})}
	cfg := testConfig()
	cfg.MaxConcurrent = 1     // one worker, so every later exec has to queue
	cfg.Heartbeat = time.Hour // heartbeats must not compete for the buffer
	s := session.New(cfg, r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.gateSendAfter(0) // Hello is already out; from here nothing drains
	t.Cleanup(st.releaseGate)
	defer close(r.block)

	// Occupy the only worker with an exec whose output floods outbound.
	st.exec(&pb.Exec{ReqId: 1, Command: "yes", Streaming: true})
	waitSaturated(t, r, "outbound to saturate (chunk delivery to stall at a full buffer)")

	// 1 running + QueueCap queued + 2 too many, so at least one exec is refused.
	pushed := 1 // the chunk-flooding exec above
	for i := uint64(2); i <= uint64(session.QueueCap+3); i++ {
		st.exec(&pb.Exec{ReqId: i, Command: "sleep 30", Streaming: true})
		pushed++
	}

	// The refusal must be ATTEMPTED while outbound is still full — that IS the
	// scenario, and this is the only thing standing between this test and vacuity.
	// st.exec merely buffers into the fake's Recv channel, so returning from the loop
	// above proves nothing about what accept has done; release the gate too early and
	// the sender drains first, the refusal sails into a buffer with room, and the test
	// passes against the unfixed code. The FIFO assertion below does not backstop that
	// — in the racy ordering the sender has already drained >= QueueCap chunks, so it
	// passes too.
	//
	// So this is an observed condition rather than a sleep: entering Recv for the
	// (pushed+1)th time proves dispatch of the last pushed frame returned, because
	// recvLoop is one goroutine alternating Recv and dispatch.
	// A timeout here has one other cause worth naming, since the message is what a
	// future maintainer will read: if TerminalReserve is ever lowered below the
	// couple of refusals this test provokes, accept escalates instead, recvLoop
	// returns, and Recv is never entered again.
	waitFor(t, "accept to finish with every pushed exec (the last one refused) — or, if this "+
		"timed out, the reserve was too small to absorb them and the session escalated instead",
		func() bool { return st.recvEntries() >= pushed+1 })

	// Only now let the wire drain. The refusal must be ON it, not dropped.
	st.releaseGate()
	waitFor(t, "a busy refusal on the wire despite the chunk backlog", func() bool {
		return countBusyRefusals(st.sent()) >= 1
	})

	// And it must not have jumped the queue to get there. Reserved capacity is not
	// a priority lane: spec §8 requires Chunk* then End per req_id, so a terminal
	// frame overtaking buffered chunks would let the harness settle an exec and
	// then discard the real output that followed.
	frames := st.sent()
	firstRefusal := -1
	for i, f := range frames {
		if e := f.GetError(); e != nil && e.GetMessage() == "busy: queue full" {
			firstRefusal = i
			break
		}
	}
	chunksBefore := 0
	for _, f := range frames[:firstRefusal] {
		if f.GetChunk() != nil {
			chunksBefore++
		}
	}
	if chunksBefore < session.QueueCap {
		t.Errorf("refusal arrived after only %d chunks, want >= %d: it overtook frames enqueued "+
			"before it, so egress is no longer FIFO", chunksBefore, session.QueueCap)
	}
}

// A producer parked on a full outbound must be released when the connection dies,
// even though Send is still blocked. This hazard PREDATES the reserve and nothing
// covered it: TestSendFailureDoesNotWedgeTeardown uses a Send that FAILS, and a
// failing Send lets the sender keep draining, so producers never park. A Send that
// BLOCKS stops the drain, and a producer waiting for room then waits forever —
// wg.Wait() in Serve's teardown never reaches zero.
//
// Scope, stated plainly: this pins that PRODUCERS are released. Serve itself still
// cannot return here, because teardown ends with wgSender.Wait() and the sender is
// parked inside Send — in production that is bounded by gRPC's keepalive killing
// the stream, not by anything this package does. Releasing the producers is what
// makes the escalation path reachable at all, so it is worth its own guard.
func TestBlockedSendDoesNotWedgeProducers(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{chunks: 8 * session.QueueCap, block: make(chan struct{})}
	cfg := testConfig()
	cfg.MaxConcurrent = 1
	cfg.Heartbeat = time.Hour
	s := session.New(cfg, r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.gateSendAfter(0)
	t.Cleanup(st.releaseGate)
	defer close(r.block)

	st.exec(&pb.Exec{ReqId: 1, Command: "yes", Streaming: true})
	waitSaturated(t, r, "the producer to park on a full outbound")
	if r.runsFinished() != 0 {
		t.Fatalf("runner already returned (%d): it never parked, so this proves nothing", r.runsFinished())
	}

	// Kill the connection. Send stays blocked throughout — the gate is untouched.
	st.close()

	waitFor(t, "the parked producer to be released by the dying connection", func() bool {
		return r.runsFinished() == 1
	})
}

// A producer holding a chunk slot can still find outbound full: refusals are bounded only by
// its capacity, so a burst of them fills it while few chunks are resident. That producer, and
// the drainer holding a deferred refusal, both wait on outbound; when the connection ends
// each must give up and hand back what it counted, or Idle stays false and the worker never
// rotates its token. Nor may an Exec still queued then start: its ctx is cancelled after the
// connection's own, so it checks both.
func TestWaitersOnAFullOutboundAreReleasedWhenTheConnectionEnds(t *testing.T) {
	st := newFakeStream()
	chunk := make(chan struct{})
	r := &scriptedRunner{chunks: 1, chunkGate: chunk, block: make(chan struct{})}
	cfg := testConfig()
	cfg.MaxConcurrent = 1
	cfg.Heartbeat = time.Hour
	cfg.WedgeAfter = time.Hour // only the connection's end may release them
	s := session.New(cfg, r)
	sv := serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.gateSendAfter(0)
	t.Cleanup(st.releaseGate)
	defer close(r.block)

	st.exec(&pb.Exec{ReqId: 1, Command: "yes", Streaming: true}) // held before its one chunk
	waitFor(t, "the running exec to start", func() bool { return r.count() == 1 })
	// QueueCap queued, then refusals: the parked sender holds one, outbound takes the next
	// QueueCap+TerminalReserve, and the one after is deferred -- so outbound is full.
	last := uint64(1 + session.QueueCap + 1 + session.QueueCap + session.TerminalReserve + 1)
	pushExecs(st, 2, last)
	waitFor(t, "a refusal deferred behind the full outbound", func() bool { return s.Stats().DeferredNow > 0 })

	close(chunk) // the chunk takes a free chunk slot and waits on the full outbound
	waitParked(t, "the producer to wait on the full outbound", func() bool { return true })
	st.close() // the connection ends; Send stays parked
	waitFor(t, "the waiting producer to be released by the connection's end", func() bool {
		return r.runsFinished() >= 1
	})
	st.releaseGate() // let teardown join the parked sender
	sv.wait(t, "of the stream closing")
	if n := r.count(); n != 1 {
		t.Errorf("%d Execs ran, want 1: a queued Exec started after the connection ended", n)
	}
	if !s.Idle() {
		t.Errorf("Idle() = false once the connection ended: a frame the waiters dropped is still counted as unsent")
	}
}

// The reserve is a probability argument, not a proof — a burst larger than
// terminalReserve still exhausts it, and since #705 that alone is no reason to end
// the connection: the overflow is deferred (TestRefusalBurstBeyondTheReserveKeeps
// TheConnection). What must NOT happen is the older behaviour either: log the loss
// and carry on serving a connection that cannot answer. A sender that is not
// draining at all — one Send blocked for WedgeAfter while refusals wait — is a
// different condition from "busy", so the session gives up and lets main.go
// re-dial; the dedup cache is what makes that safe (spec §5, §6.2).
//
// On promptness, honestly: Serve can only return once teardown joins the sender, so
// a Send blocked FOREVER delays this until gRPC's own keepalive kills the stream.
// The gate is released below for exactly that reason. Escalation earns its keep in
// the reachable case — a sender that is slow rather than dead, where the reserve was
// emptied by a burst and Send does return.
func TestExhaustedReserveEndsTheSession(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{chunks: 8 * session.QueueCap, block: make(chan struct{})}
	cfg := testConfig()
	cfg.MaxConcurrent = 1
	cfg.Heartbeat = time.Hour
	cfg.WedgeAfter = 100 * time.Millisecond // the parked Send outlasts this, on clock
	s := session.New(cfg, r)
	var clock atomic.Int64 // UnixNano; WedgeAfter is measured on it
	clock.Store(time.Unix(1_700_000_000, 0).UnixNano())
	session.SetNow(s, func() time.Time { return time.Unix(0, clock.Load()) })
	sv := serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.gateSendAfter(0)
	t.Cleanup(st.releaseGate)
	defer close(r.block)

	st.exec(&pb.Exec{ReqId: 1, Command: "yes", Streaming: true})
	waitSaturated(t, r, "outbound to saturate")
	// Inside Send, the sender has stamped sendingSince; advanced before that, the stamp would
	// take the advanced clock and the Send would never have lasted WedgeAfter.
	waitFor(t, "the sender to park inside Send", func() bool { return st.parkedSends() >= 1 })
	clock.Add(int64(cfg.WedgeAfter)) // the parked Send has now been blocked for WedgeAfter

	// 1 running + QueueCap queued, then comfortably more refusals than the reserve
	// can hold, so exhaustion is reached rather than approached.
	//
	// Pushed from a goroutine, and that is required rather than tidy: escalation
	// makes recvLoop RETURN, so nothing drains the fake's Recv channel afterwards
	// and the tail of this flood blocks forever. Driving it from the test goroutine
	// deadlocked the test against its own fix — it never reached releaseGate, so the
	// parked sender was never freed and teardown could not join it.
	//
	// The refusals past the reserve are deferred now (#705); one that arrives once the parked
	// Send has outlasted WedgeAfter ends the connection, which the clock above makes all of them.
	go func() {
		last := uint64(session.QueueCap + 2*session.TerminalReserve + 4)
		for i := uint64(2); i <= last; i++ {
			select {
			case st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{
				ReqId: i, Command: "sleep 30", Streaming: true,
			}}}:
			case <-st.done:
				return // the stream is gone; stop pushing
			}
		}
	}()

	// Wait for escalation, observed rather than slept for. Once accept returns
	// ErrEgressWedged, recvLoop returns and Serve cancels connCtx — which makes
	// every remaining enqueue give up immediately, so the runner's whole chunk
	// budget drains in an instant. Nothing else in this test cancels connCtx: there
	// are no Send failures and the stream is never closed.
	waitFor(t, "the session to give up on the connection", func() bool {
		return r.chunksDelivered() >= 8*session.QueueCap
	})

	st.releaseGate() // let teardown join the parked sender

	// Note what is NOT done here: the stream is never closed. Serve must end on its
	// own initiative, which is the whole point — before this, it went on serving a
	// connection whose callers would each wait out a 30-minute deadline.
	err := sv.wait(t, "of the terminal-frame reserve being exhausted")
	if !errors.Is(err, session.ErrEgressWedged) {
		t.Errorf("Serve returned %v, want ErrEgressWedged: an unanswerable connection must end, "+
			"not keep accepting work", err)
	}
}

// When the stream dies, Serve returns the recv error and stops cleanly rather
// than leaking its pool or heartbeat goroutines.
func TestServeReturnsOnStreamError(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{})}
	s := session.New(testConfig(), r)
	sv := serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 1, Command: "sleep 30", Streaming: true})
	waitFor(t, "the runner to start", func() bool { return r.count() == 1 })

	st.close() // the stream is gone
	if err := sv.wait(t, "of the stream dying: an in-flight exec was not cancelled on disconnect"); err == nil {
		t.Error("Serve returned nil, want the recv error")
	}
}

// The cache outlives a connection, which is what makes reconnect → dedup work
// at all (spec §5, §6.2).
func TestCacheSurvivesReconnect(t *testing.T) {
	r := &scriptedRunner{code: 0}
	s := session.New(testConfig(), r)

	first := newFakeStream()
	firstServe := serve(t, s, first)
	waitFor(t, "hello", func() bool { return len(first.sent()) >= 1 })
	st1exec := &pb.Exec{ReqId: 4, Command: "echo x >> log", Streaming: true}
	first.exec(st1exec)
	waitFor(t, "first terminal", func() bool { return terminalFor(first.sent(), 4) != nil })
	// Join the first connection before opening the second: the point of the test is
	// that the CACHE outlives a connection, which only means anything if the first
	// Serve has actually finished rather than still running alongside the second.
	first.close()
	firstServe.wait(t, "of the first connection closing, before the reconnect")

	second := newFakeStream()
	serve(t, s, second)
	waitFor(t, "second hello", func() bool { return len(second.sent()) >= 1 })
	second.exec(&pb.Exec{ReqId: 4, Command: "echo x >> log", Streaming: true})
	waitFor(t, "re-emitted terminal", func() bool { return terminalFor(second.sent(), 4) != nil })

	if r.count() != 1 {
		t.Errorf("runner calls = %d across both connections, want 1", r.count())
	}
}

// The sender goroutine's failure path. Two things make this test real rather than
// an accidental duplicate of TestServeReturnsOnStreamError:
//
//   - Heartbeats are pushed out of the way and the close is gated on an observed
//     second Send attempt, so the test cannot pass without the sender having
//     actually failed. (Gated on the attempt count, since a failing Send still
//     counts as an attempt.)
//   - The runner emits far more frames than outbound can buffer. A sender that
//     returned on its first error instead of continuing to drain would block the
//     producer forever, so Serve would never return and this test would time out
//     rather than quietly pass.
//
// What it does NOT witness, despite the name: teardown in general. A failing Send
// makes the sender call cancelConn() itself, which ends the heartbeat producer as
// a side effect — so this test passes even with Serve's own cancelConn() before
// close(queue) deleted, the very deadlock it looks like it would catch. Its
// coverage is the sender's drain-after-failure behaviour specifically, and the
// join that serve() now registers is what covers the rest (#173 item 5).
func TestSendFailureDoesNotWedgeTeardown(t *testing.T) {
	st := newFakeStream()
	st.failSendAfter(1) // Hello succeeds; every later frame fails inside the sender
	r := &scriptedRunner{chunks: 3 * session.QueueCap}
	cfg := testConfig()
	cfg.Heartbeat = time.Hour // the chunks drive the failure, not a heartbeat race
	s := session.New(cfg, r)
	sv := serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 1, Command: "echo hi", Streaming: true})
	waitFor(t, "the sender to attempt a post-Hello frame (and fail it)", func() bool {
		return st.sendAttempts() >= 2
	})

	st.close() // the stream dies; teardown must finish despite a failing sender
	sv.wait(t, "of the stream dying: the sender stopped draining and a producer wedged")
}

// A duplicate delivery of a req_id whose original is still RUNNING must be
// silently coalesced: exactly one terminal frame for that id, carrying the real
// result. A refusal frame here would race the original's own terminal frame, and
// a caller keyed on req_id would settle it as failed and then discard the result
// of a command that actually ran.
func TestDuplicateInFlightIsCoalesced(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{}), code: 3}
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 5, Command: "sleep 1", Streaming: true})
	waitFor(t, "the runner to start", func() bool { return r.count() == 1 })
	st.exec(&pb.Exec{ReqId: 5, Command: "sleep 1", Streaming: true}) // duplicate, still in flight

	// Recv entered a third time: accept has dispatched the duplicate, and any refusal it
	// (incorrectly) sent is already queued.
	waitFor(t, "accept to dispatch the duplicate", func() bool { return st.recvEntries() >= 3 })
	close(r.block)

	waitFor(t, "the original's terminal frame", func() bool { return terminalFor(st.sent(), 5) != nil })
	n := 0
	for _, f := range st.sent() {
		if e := f.GetEnd(); e != nil && e.GetReqId() == 5 {
			n++
		}
		if e := f.GetError(); e != nil && e.GetReqId() == 5 {
			n++
		}
	}
	if n != 1 {
		t.Errorf("terminal frames for req_id 5 = %d, want exactly 1", n)
	}
	if got := terminalFor(st.sent(), 5).GetEnd(); got == nil || got.GetExitCode() != 3 {
		t.Errorf("terminal = %+v, want End{exit_code:3} from the original run", terminalFor(st.sent(), 5))
	}
	if r.count() != 1 {
		t.Errorf("runner calls = %d, want 1: the duplicate re-ran the command", r.count())
	}
}

// A req_id already IN FLIGHT, redelivered with a DIFFERENT command, is a collision
// rather than a redelivery: req_id is only probabilistically unique across harness
// replicas — two replicas collide on drawing the same salt (spec §3.1) — and while
// the original is incomplete the cache cannot catch it, so the in-flight slot's
// fingerprint is the only guard. Coalescing it would swallow the
// other replica's command outright — it would never run and never get a frame.
// Refusing it cannot be a second terminal frame for the same logical exec,
// precisely because it is a different one.
func TestCollidingDuplicateWhileInFlightIsRefused(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{}), code: 0}
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	st.exec(&pb.Exec{ReqId: 5, Command: "cat /a", Streaming: true})
	waitFor(t, "the runner to start", func() bool { return r.count() == 1 })

	// Same id, different command, original still running.
	st.exec(&pb.Exec{ReqId: 5, Command: "rm -rf /b", Streaming: true})
	waitFor(t, "the collision refusal", func() bool {
		f := terminalFor(st.sent(), 5)
		return f != nil && f.GetError() != nil
	})
	if got := terminalFor(st.sent(), 5).GetError().GetMessage(); !strings.Contains(got, "collision") {
		t.Errorf("refusal message = %q, want it to name the req_id collision", got)
	}
	// The colliding command must not have been run behind the original, and the
	// original must not have been disturbed.
	if n := r.count(); n != 1 {
		t.Errorf("runner calls = %d, want 1: the refused command must not run", n)
	}
	r.mu.Lock()
	firstCmd := r.specs[0].Command
	r.mu.Unlock()
	if firstCmd != "cat /a" {
		t.Errorf("running exec = %q, want the original %q", firstCmd, "cat /a")
	}

	close(r.block)
}

// A signalled exit — End{-1} with NO error, which is what the runner reports when
// the child is SIGKILLed while the run context is still live (an OOM-kill, or an
// external kill) — must be emitted but never cached. Caching it would poison the
// req_id: every later redelivery would answer -1 without re-running a command whose
// real outcome was never determined.
func TestSignalledExitIsNotCached(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{code: -1} // signalled: code < 0, err == nil
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })

	oomed := func() *pb.Exec { return &pb.Exec{ReqId: 11, Command: "big-alloc", Streaming: true} }
	st.exec(oomed())
	waitFor(t, "first terminal", func() bool { return terminalFor(st.sent(), 11) != nil })
	if got := terminalFor(st.sent(), 11).GetEnd(); got == nil || got.GetExitCode() != -1 {
		t.Fatalf("terminal = %+v, want End{exit_code:-1}", terminalFor(st.sent(), 11))
	}
	settle(t, s) // the redelivery must reach the cache lookup, not the in-flight slot

	st.exec(oomed())
	waitFor(t, "the redelivery to re-run", func() bool { return r.count() >= 2 })
	if n := r.count(); n != 2 {
		t.Errorf("runner calls = %d, want 2: the signalled exit was cached", n)
	}
}

// Idle is what main.go's token rotation waits for (workload sandboxes spec §3.1): false from an
// Exec's admission until its terminal frame, true again after.
func TestIdleTracksExecsInFlight(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{block: make(chan struct{})}
	s := session.New(testConfig(), r)
	if !s.Idle() {
		t.Fatal("a new session is not idle")
	}
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
	st.exec(&pb.Exec{ReqId: 1, Command: "sleep", Streaming: true})
	waitFor(t, "the exec to start", func() bool { return r.count() == 1 })
	if s.Idle() {
		t.Error("idle with an Exec running")
	}
	close(r.block)
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 1) != nil })
	waitFor(t, "idle after the terminal frame", s.Idle)
}

// A rotation must not drop a terminal frame still queued for the relay: Idle stays false after
// the Exec has finished until its End has actually been sent, not merely queued.
func TestIdleWaitsForTheTerminalFrameToBeSent(t *testing.T) {
	st := newFakeStream()
	r := &scriptedRunner{chunks: 3}
	s := session.New(testConfig(), r)
	serve(t, s, st)
	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
	// Park every Send from here on: the Exec's frames queue up behind the drain.
	st.gateSendAfter(0)
	t.Cleanup(st.releaseGate)
	st.exec(&pb.Exec{ReqId: 1, Command: "echo", Streaming: true})
	waitFor(t, "the exec to run", func() bool { return r.count() == 1 })
	waitFor(t, "runOne to return, its terminal frame queued", func() bool { return session.InFlight(s) == 0 })
	if terminalFor(st.sent(), 1) != nil {
		t.Fatal("the terminal frame was sent through a parked Send")
	}
	if s.Idle() {
		t.Fatal("idle while the Exec's terminal frame is still queued: a rotation would drop it")
	}
	st.releaseGate()
	waitFor(t, "terminal frame", func() bool { return terminalFor(st.sent(), 1) != nil })
	waitFor(t, "idle once it is sent", s.Idle)
}

// welcomeFrame is the relay's one-shot answer to a Hello advertising sbx:welcome-v1.
func welcomeFrame(epochChecked bool) *pb.ServerFrame {
	return &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: epochChecked}}}
}

func TestHelloAdvertisesWelcomeWhenHooked(t *testing.T) {
	st := newFakeStream()
	cfg := testConfig()
	// Listed by the caller too: the session must not advertise it twice.
	cfg.Capabilities = []string{"bash", session.WelcomeCapability}
	cfg.OnWelcome = func(session.Welcome) error { return nil }
	s := session.New(cfg, &scriptedRunner{})
	serve(t, s, st)

	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
	caps := st.sent()[0].GetHello().GetCapabilities()
	if len(caps) == 0 || caps[len(caps)-1] != "sbx:welcome-v1" {
		t.Fatalf("capabilities = %v, want them to end with sbx:welcome-v1", caps)
	}
	n := 0
	for _, c := range caps {
		if c == "sbx:welcome-v1" {
			n++
		}
	}
	if n != 1 {
		t.Errorf("capabilities = %v, want sbx:welcome-v1 exactly once", caps)
	}
	if cfg.Capabilities[0] != "bash" || len(cfg.Capabilities) != 2 {
		t.Errorf("caller's Capabilities changed to %v", cfg.Capabilities)
	}
}

func TestHelloUnchangedWithoutWelcomeHook(t *testing.T) {
	st := newFakeStream()
	s := session.New(testConfig(), &scriptedRunner{})
	serve(t, s, st)

	waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
	caps := st.sent()[0].GetHello().GetCapabilities()
	if len(caps) != 1 || caps[0] != "bash" {
		t.Errorf("capabilities = %v, want exactly Config.Capabilities [bash]", caps)
	}
}

func TestWelcomeFrameCallsHook(t *testing.T) {
	st := newFakeStream()
	got := make(chan bool, 4)
	cfg := testConfig()
	cfg.OnWelcome = func(w session.Welcome) error {
		got <- w.EpochChecked
		return nil
	}
	s := session.New(cfg, &scriptedRunner{})
	serve(t, s, st)

	st.in <- welcomeFrame(true)
	select {
	case v := <-got:
		if !v {
			t.Errorf("OnWelcome(%v), want OnWelcome(true)", v)
		}
	case <-joinBound(t):
		t.Fatal("OnWelcome was not called for the welcome frame")
	}
	// The hook runs inline on recvLoop, so its next Recv proves dispatch of the welcome
	// returned: by then any second call would already be in got.
	waitFor(t, "recvLoop back in Recv", func() bool { return st.recvEntries() >= 2 })
	if n := len(got); n != 0 {
		t.Errorf("OnWelcome called %d more time(s), want exactly once", n)
	}
}

func TestWelcomeHookErrorEndsServe(t *testing.T) {
	st := newFakeStream()
	refused := errors.New("refused")
	cfg := testConfig()
	cfg.OnWelcome = func(session.Welcome) error { return refused }
	s := session.New(cfg, &scriptedRunner{})
	sv := serve(t, s, st)

	st.in <- welcomeFrame(false)
	if err := sv.wait(t, "after OnWelcome refused the relay"); !errors.Is(err, refused) {
		t.Errorf("Serve = %v, want an error wrapping %v", err, refused)
	}
}

// gatedRunner serves Exec, LeaseControl and Release, and counts what reached it.
type gatedRunner struct {
	leaseRunner
	releases atomic.Int32
}

func (r *gatedRunner) Release(context.Context, string) (pb.ReleaseOutcome, error) {
	r.releases.Add(1)
	session.Changed()
	return pb.ReleaseOutcome_RELEASE_OUTCOME_RELEASED, nil
}

// I1 (final review): with Config.Serving false, an Exec, a Release and a LeaseControl are each
// refused not-attached (worker_starting: on the wire, as vmpool's refusal before Adopt) and
// never reach the runner; once it is true, the redelivered Exec runs, so the refusal was not
// cached.
func TestNotServingRefusesNotAttached(t *testing.T) {
	st := newFakeStream()
	var serving atomic.Bool
	cfg := testConfig()
	cfg.Serving = serving.Load
	cfg.OnWelcome = func(session.Welcome) error { serving.Store(true); return nil }
	r := &gatedRunner{}
	s := session.New(cfg, r)
	serve(t, s, st)

	st.exec(&pb.Exec{ReqId: 1, Command: "true"})
	st.release(&pb.ReleaseFrame{CtlId: 2, WorkspaceKey: "leaf-a"})
	st.leaseControl(&pb.LeaseControlFrame{CtlId: 3, WorkspaceKey: "leaf-a", Op: pb.LeaseOp_LEASE_OP_STATUS})
	waitFor(t, "three refusals", func() bool {
		f := st.sent()
		return terminalFor(f, 1) != nil && releaseResultFor(f, 2) != nil && leaseResultFor(f, 3) != nil
	})
	f := st.sent()
	if m := terminalFor(f, 1).GetError().GetMessage(); !strings.HasPrefix(m, "worker_starting: ") {
		t.Errorf("exec refusal = %q, want the worker_starting: prefix a client retries", m)
	}
	if e := terminalFor(f, 1).GetError(); e.GetMessage() != session.NotAttachedMsg {
		t.Errorf("exec terminal = %v, want ExecError %q", terminalFor(f, 1), session.NotAttachedMsg)
	}
	if e := releaseResultFor(f, 2).GetError(); e != session.NotAttachedMsg {
		t.Errorf("release error = %q, want %q", e, session.NotAttachedMsg)
	}
	if e := leaseResultFor(f, 3).GetError(); e != session.NotAttachedMsg {
		t.Errorf("lease_control error = %q, want %q", e, session.NotAttachedMsg)
	}
	if n, rel, lc := r.count(), r.releases.Load(), r.callCount(); n != 0 || rel != 0 || lc != 0 {
		t.Fatalf("runner reached before serving: exec=%d release=%d lease_control=%d", n, rel, lc)
	}

	st.in <- welcomeFrame(true)
	st.exec(&pb.Exec{ReqId: 4, Command: "true"})
	waitFor(t, "the exec after the welcome", func() bool { return terminalFor(st.sent(), 4) != nil })
	st.exec(&pb.Exec{ReqId: 1, Command: "true"})
	waitFor(t, "the redelivered exec to run", func() bool { return r.count() == 2 })
}
