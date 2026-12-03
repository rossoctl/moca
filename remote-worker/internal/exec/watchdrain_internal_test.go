package exec

// Internal (package exec, not exec_test) so watchDrain can be driven directly.
// The end-to-end behaviour lives in TestSlowDrainKeepsTrailingOutput and
// TestRunReturnsWhenPipeHolderEscapesGroup; both need a real child holding a real
// pipe, which makes them seconds long and, for the escaped-holder case, dependent
// on what the platform provides. These cover the decision logic on fake timers
// instead -- above all the ceiling, which an end-to-end test would have to wait 30
// real seconds to reach.

import (
	"context"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// Distinct, so armed can tell the timers apart; the tests fire them.
const (
	testGrace   = 50 * time.Millisecond
	testCeiling = 500 * time.Millisecond
)

// spyCloser records that it was closed. Close is safe to call twice, since
// watchDrain closes every closer it was given and a test may also be inspecting.
type spyCloser struct {
	mu     sync.Mutex
	closed bool
}

func (c *spyCloser) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	return nil
}

func (c *spyCloser) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

// fakeTimer fires when the test calls fire, which returns once watchDrain has taken
// the expiry, and reports each Reset on resets and counts each Stop.
type fakeTimer struct {
	d      time.Duration // as made
	c      chan time.Time
	resets chan time.Duration
	stops  atomic.Int32
}

func (f *fakeTimer) C() <-chan time.Time { return f.c }

func (f *fakeTimer) Reset(d time.Duration) bool { f.resets <- d; return true }

func (f *fakeTimer) Stop() bool { f.stops.Add(1); return true }

// drainTimers makes watchDrain's timers and hands each to the test on made.
type drainTimers struct{ made chan *fakeTimer }

func newDrainTimers() *drainTimers { return &drainTimers{made: make(chan *fakeTimer, 2)} }

func (d *drainTimers) new(dur time.Duration) drainTimer {
	t := &fakeTimer{d: dur, c: make(chan time.Time), resets: make(chan time.Duration, 16)}
	d.made <- t
	return t
}

// beforeTimeout is testwait.BeforeTimeout: a wait that only a defect leaves blocked selects on
// it to name the defect.
func beforeTimeout(t *testing.T) <-chan struct{} {
	return testwait.BeforeTimeout(t)
}

// await receives from c, or fails naming what did not happen.
func await[T any](t *testing.T, c <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-beforeTimeout(t):
		t.Fatalf("%s did not happen", what)
		var zero T
		return zero
	}
}

// armed returns watchDrain's ceiling and quiet timers once it has made both, which it
// does only after runCtx ends.
func (d *drainTimers) armed(t *testing.T) (hard, quiet *fakeTimer) {
	t.Helper()
	for range 2 {
		f := await(t, d.made, "watchDrain arming its timers")
		switch f.d {
		case testCeiling:
			hard = f
		case testGrace:
			quiet = f
		default:
			t.Fatalf("a timer of %v, want the %v grace or the %v ceiling", f.d, testGrace, testCeiling)
		}
	}
	if hard == nil || quiet == nil {
		t.Fatal("watchDrain did not arm both the ceiling and the quiet timer")
	}
	return hard, quiet
}

// fire expires f, returning once watchDrain has taken it.
func (f *fakeTimer) fire(t *testing.T) {
	t.Helper()
	select {
	case f.c <- time.Time{}:
	case <-beforeTimeout(t):
		t.Fatalf("watchDrain never waited on its %v timer", f.d)
	}
}

// rearmed returns the grace the quiet timer was re-armed with after an expiry that found
// progress, failing at once if watchDrain closed the pipes and returned instead.
func (f *fakeTimer) rearmed(t *testing.T, returned <-chan struct{}) time.Duration {
	t.Helper()
	select {
	case d := <-f.resets:
		return d
	case <-returned:
		t.Fatal("watchDrain force-closed the pipes and returned at an expiry that found progress: trailing output is lost")
	case <-beforeTimeout(t):
		t.Fatal("the quiet timer re-arming after progress did not happen")
	}
	return 0
}

// startDrain runs watchDrain, returning a channel closed when it returns.
func startDrain(ctx context.Context, done <-chan struct{}, reads *atomic.Uint64, timers *drainTimers, closers ...*spyCloser) <-chan struct{} {
	returned := make(chan struct{})
	cs := make([]io.Closer, 0, len(closers))
	for _, c := range closers {
		cs = append(cs, c)
	}
	go func() {
		defer close(returned)
		watchDrain(ctx, done, reads, testGrace, testCeiling, timers.new, cs...)
	}()
	return returned
}

// The wedged case: runCtx has ended and no read has returned bytes since. Only a
// force-close can unblock a pump parked in Read on a pipe nothing will ever write
// to again.
func TestWatchDrainClosesWhenPumpsGoQuiet(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var reads atomic.Uint64
	out, errp := &spyCloser{}, &spyCloser{}
	done := make(chan struct{})
	defer close(done)
	timers := newDrainTimers()

	returned := startDrain(ctx, done, &reads, timers, out, errp)
	cancel()
	_, quiet := timers.armed(t)
	quiet.fire(t) // a grace with no read
	await(t, returned, "watchDrain returning after a quiet grace")

	if !out.isClosed() {
		t.Error("stdout pipe was never force-closed: a wedged pump would block Run forever")
	}
	if !errp.isClosed() {
		t.Error("stderr pipe was not closed: both pumps must be released, not just one")
	}
}

// The slow case, which a wall-clock grace could not distinguish from the wedged
// one (#173 item 6). A read arrives in every grace, so the watchdog must keep
// waiting -- force-closing here discards output the command legitimately produced.
// Each expiry that finds progress re-arms a full grace. The exec finishing then ends
// the watch without a close.
func TestWatchDrainHoldsOffWhileReadsProgress(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var reads atomic.Uint64
	pipe := &spyCloser{}
	done := make(chan struct{})
	timers := newDrainTimers()

	returned := startDrain(ctx, done, &reads, timers, pipe)
	cancel()
	_, quiet := timers.armed(t)
	for i := range 6 { // six grace periods of steady progress; a wall-clock grace closes after one
		reads.Add(1)
		quiet.fire(t)
		if d := quiet.rearmed(t, returned); d != testGrace {
			t.Fatalf("grace %d: re-armed for %v, want a full %v", i, d, testGrace)
		}
	}
	close(done) // Run reached a return path
	await(t, returned, "watchDrain returning once the exec finished")
	if pipe.isClosed() {
		t.Error("the pipe was force-closed as the exec finished")
	}
}

// Pins the teardown-latency bound drainGrace's doc states. Progress is SAMPLED at
// expiry rather than observed per read, so a single read inside the first window
// re-arms the timer for a second full grace, and the close lands at its end: 2x grace
// after the window opened, not 1x after the read.
func TestWatchDrainClosesAtTwiceGraceAfterTheLastRead(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var reads atomic.Uint64
	pipe := &spyCloser{}
	done := make(chan struct{})
	defer close(done)
	timers := newDrainTimers()

	returned := startDrain(ctx, done, &reads, timers, pipe)
	cancel()
	_, quiet := timers.armed(t)
	// One read, inside the first window -- the last byte this drain ever produces.
	reads.Add(1)
	quiet.fire(t)
	// Closing here instead fails in rearmed: progress inside a window must re-arm the
	// timer for a full further grace.
	if d := quiet.rearmed(t, returned); d != testGrace {
		t.Fatalf("re-armed for %v, want a second full %v", d, testGrace)
	}
	quiet.fire(t) // the second window passes in silence
	await(t, returned, "watchDrain returning after the second, silent grace")
	if !pipe.isClosed() {
		t.Error("never closed after a single read followed by silence: the quiet period does not end")
	}
}

// ...but the hold-off is not unconditional. A holder trickling forever would
// otherwise pin a pool slot and its buffer indefinitely -- a slower version of the
// wedge the watchdog exists to prevent -- so progress buys time only up to the
// ceiling.
func TestWatchDrainClosesAtCeilingDespiteProgress(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	var reads atomic.Uint64
	pipe := &spyCloser{}
	done := make(chan struct{})
	defer close(done)
	timers := newDrainTimers()

	returned := startDrain(ctx, done, &reads, timers, pipe)
	cancel()
	hard, quiet := timers.armed(t)
	for range 3 { // progress defers the close...
		reads.Add(1)
		quiet.fire(t)
		quiet.rearmed(t, returned) // closing here: progress did not defer the close at all
	}
	// Progress re-arms only the quiet timer: the ceiling still counts from when runCtx ended.
	if n, stops := len(hard.resets), hard.stops.Load(); n != 0 || stops != 0 {
		t.Fatalf("progress reset the ceiling %d times and stopped it %d: the activity reset has no ceiling", n, stops)
	}
	hard.fire(t) // ...until the ceiling, progress or not
	await(t, returned, "watchDrain returning at the ceiling")
	if !pipe.isClosed() {
		t.Fatal("the pipe was never force-closed despite reaching the ceiling: the activity reset has no ceiling")
	}
}

// The common case by far: the exec finished on its own. The watchdog must return
// without touching the pipes, or it would close readers Wait is entitled to close
// itself.
func TestWatchDrainLeavesPipesAloneWhenExecFinishes(t *testing.T) {
	var reads atomic.Uint64
	pipe := &spyCloser{}
	done := make(chan struct{})
	timers := newDrainTimers()

	returned := startDrain(context.Background(), done, &reads, timers, pipe)
	close(done) // Run reached a return path
	await(t, returned, "watchDrain returning when the exec finished (its goroutine leaks for every exec)")
	if pipe.isClosed() {
		t.Error("a healthy exec's pipe was force-closed")
	}
}

// watchedCtx is a live context that says when watchDrain first waits on it.
type watchedCtx struct {
	context.Context
	once    sync.Once
	waiting chan struct{}
}

func (c *watchedCtx) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

// A quiet drain must not be force-closed BEFORE runCtx ends, however long it takes: a
// command inside its timeout that simply produces nothing yet is not a candidate for
// teardown. watchDrain waits on runCtx first, and arms nothing until it ends.
func TestWatchDrainWaitsForRunCtxBeforeAnyClose(t *testing.T) {
	var reads atomic.Uint64
	pipe := &spyCloser{}
	done := make(chan struct{})
	timers := newDrainTimers()
	ctx := &watchedCtx{Context: context.Background(), waiting: make(chan struct{})}

	returned := startDrain(ctx, done, &reads, timers, pipe)
	await(t, ctx.waiting, "watchDrain waiting on the run context")
	if n := len(timers.made); n != 0 {
		t.Fatalf("watchDrain armed %d timers while the run context was still live", n)
	}
	close(done)
	await(t, returned, "watchDrain returning when the exec finished")
	if pipe.isClosed() {
		t.Error("the pipe was force-closed while the run context was still live")
	}
}
