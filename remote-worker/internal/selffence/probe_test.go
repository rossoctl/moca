package selffence

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// runProbes starts RunProbes and returns a channel closed when it returns.
func runProbes(ctx context.Context, g *Guard) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		g.RunProbes(ctx)
	}()
	return done
}

// nextTimer waits for the guard's next AfterFunc.
func nextTimer(t *testing.T, clk *fakeClock, what string) *fakeTimer {
	t.Helper()
	return testwait.Recv(t, clk.armed, what)
}

func TestProbeErrorIsStorageLost(t *testing.T) {
	g, _, fs := newTestGuard(t, func(string) error { return errors.New("EIO") })
	done := runProbes(context.Background(), g)
	testwait.Recv(t, fs.called, "the fence")
	testwait.Recv(t, done, "RunProbes to return after the loss")
	if g.Healthy() {
		t.Fatal("Healthy after a failed probe")
	}
	got := fs.got()
	if len(got) != 1 || !strings.Contains(got[0], "storage probe") || !strings.Contains(got[0], "EIO") {
		t.Fatalf("fence calls = %q, want one naming the storage probe and its error", got)
	}
}

// blockingProbe blocks until released, closing entered on its first call.
type blockingProbe struct {
	entered chan struct{}
	release chan error
	once    sync.Once
}

func newBlockingProbe() *blockingProbe {
	return &blockingProbe{entered: make(chan struct{}), release: make(chan error)}
}

func (p *blockingProbe) probe(string) error {
	p.once.Do(func() { close(p.entered) })
	return <-p.release
}

func TestProbeTimeoutIsStorageLost(t *testing.T) {
	p := newBlockingProbe()
	g, clk, fs := newTestGuard(t, p.probe)
	done := runProbes(context.Background(), g)
	bound := nextTimer(t, clk, "the probe's bound")
	if bound.d != DefaultProbeEvery {
		t.Fatalf("probe bound = %v, want %v", bound.d, DefaultProbeEvery)
	}
	testwait.Recv(t, p.entered, "the probe to start")
	bound.fire()
	testwait.Recv(t, fs.called, "the fence")
	testwait.Recv(t, done, "RunProbes to return after the loss")
	if g.Healthy() {
		t.Fatal("Healthy after a probe timed out")
	}

	// The hung probe answers after all: it must neither un-latch Healthy nor fence again.
	p.release <- nil
	testwait.PollUntil(t, "the late probe goroutine to exit", func() bool {
		return testwait.GoroutinesIn("(*Guard).runProbe") == 0
	})
	if g.Healthy() {
		t.Fatal("a late probe answer un-latched Healthy")
	}
	got := fs.got()
	if len(got) != 1 || !strings.Contains(got[0], "storage probe") {
		t.Fatalf("fence calls = %q, want one naming the storage probe", got)
	}
}

func TestRunProbesProbesEveryProbeEvery(t *testing.T) {
	var calls atomic.Int32
	g, clk, fs := newTestGuard(t, func(string) error { calls.Add(1); return nil })
	ctx, cancel := context.WithCancel(context.Background())
	done := runProbes(ctx, g)

	for i := 1; i <= 3; i++ {
		bound := nextTimer(t, clk, "a probe's bound")
		interval := nextTimer(t, clk, "the wait before the next probe")
		if !bound.isStopped() {
			t.Fatalf("probe %d answered but its bound was not stopped", i)
		}
		if interval.d != DefaultProbeEvery {
			t.Fatalf("interval = %v, want %v", interval.d, DefaultProbeEvery)
		}
		if n := calls.Load(); n != int32(i) {
			t.Fatalf("probes = %d before interval %d fired, want %d", n, i, i)
		}
		interval.fire()
	}
	nextTimer(t, clk, "the fourth probe's bound")
	cancel()
	testwait.Recv(t, done, "RunProbes to return on cancel")
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("healthy probes fenced: %q", got)
	}
	if !g.Healthy() {
		t.Fatal("healthy probes marked storage lost")
	}
}

// Cancelling while a probe hangs ends RunProbes without calling it a loss.
func TestRunProbesCancelDuringAProbeDoesNotFence(t *testing.T) {
	p := newBlockingProbe()
	g, _, fs := newTestGuard(t, p.probe)
	ctx, cancel := context.WithCancel(context.Background())
	done := runProbes(ctx, g)
	testwait.Recv(t, p.entered, "the probe to start")
	cancel()
	testwait.Recv(t, done, "RunProbes to return on cancel")
	close(p.release)
	if got := fs.got(); len(got) != 0 || !g.Healthy() {
		t.Fatalf("a cancelled probe fenced: %q, healthy %v", got, g.Healthy())
	}
}

func TestNoProbePathProbesNothing(t *testing.T) {
	fs := newFences()
	clk := newFakeClock()
	g := New(Config{AfterFunc: clk.AfterFunc, Probe: func(string) error {
		t.Error("probed with no ProbePath")
		return nil
	}}, fs.fence)
	g.RunProbes(context.Background())
	if err := g.WaitHealthy(context.Background()); err != nil {
		t.Fatalf("WaitHealthy = %v, want nil", err)
	}
	if clk.count() != 0 || len(fs.got()) != 0 {
		t.Fatal("no ProbePath armed a timer or fenced")
	}
}

// waitHealthy starts WaitHealthy and returns its result's channel.
func waitHealthy(ctx context.Context, g *Guard) <-chan error {
	res := make(chan error, 1)
	go func() { res <- g.WaitHealthy(ctx) }()
	return res
}

func TestWaitHealthyRetriesUntilAProbeSucceeds(t *testing.T) {
	var calls atomic.Int32
	g, clk, fs := newTestGuard(t, func(string) error {
		if calls.Add(1) <= 2 {
			return errors.New("ENOTCONN")
		}
		return nil
	})
	var logMu sync.Mutex
	var lines []string
	logf = func(format string, args ...any) {
		logMu.Lock()
		defer logMu.Unlock()
		lines = append(lines, fmt.Sprintf(format, args...))
	}
	t.Cleanup(func() { logf = log.Printf })
	res := waitHealthy(context.Background(), g)
	for i := 0; i < 2; i++ {
		nextTimer(t, clk, "a probe's bound")
		interval := nextTimer(t, clk, "the wait before a retry")
		if interval.d != DefaultProbeEvery {
			t.Fatalf("retry interval = %v, want %v", interval.d, DefaultProbeEvery)
		}
		interval.fire()
	}
	if err := testwait.Recv(t, res, "WaitHealthy to return"); err != nil {
		t.Fatalf("WaitHealthy = %v, want nil", err)
	}
	if n := calls.Load(); n != 3 {
		t.Fatalf("probes = %d, want 3", n)
	}
	if got := fs.got(); len(got) != 0 || !g.Healthy() {
		t.Fatalf("WaitHealthy's failures fenced: %q, healthy %v", got, g.Healthy())
	}
	logMu.Lock()
	defer logMu.Unlock()
	if len(lines) != 2 || !strings.Contains(lines[0], "/shared/.probe-test") || !strings.Contains(lines[0], "ENOTCONN") {
		t.Fatalf("retry log = %q, want two lines naming the path and the error", lines)
	}
}

func TestWaitHealthyReturnsCtxErrOnCancel(t *testing.T) {
	g, clk, fs := newTestGuard(t, func(string) error { return errors.New("EIO") })
	ctx, cancel := context.WithCancel(context.Background())
	res := waitHealthy(ctx, g)
	nextTimer(t, clk, "a probe's bound")
	nextTimer(t, clk, "the wait before a retry")
	cancel()
	if err := testwait.Recv(t, res, "WaitHealthy to return"); !errors.Is(err, context.Canceled) {
		t.Fatalf("WaitHealthy = %v, want context.Canceled", err)
	}
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("WaitHealthy fenced: %q", got)
	}
}

// WaitHealthy is a start-up gate, not a reset: a success after a loss leaves Healthy false.
func TestWaitHealthyDoesNotResetALatchedLoss(t *testing.T) {
	g, _, _ := newTestGuard(t, func(string) error { return nil })
	g.StorageLost("x")
	if err := testwait.Recv(t, waitHealthy(context.Background(), g), "WaitHealthy"); err != nil {
		t.Fatalf("WaitHealthy = %v, want nil", err)
	}
	if g.Healthy() {
		t.Fatal("WaitHealthy un-latched a storage loss")
	}
}

func TestDefaultProbeOverwritesOneEightByteFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, ".probe-host")
	for i := 0; i < 3; i++ {
		if err := writeProbe(path); err != nil {
			t.Fatalf("probe %d: %v", i, err)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("probes left %d files, want 1", len(entries))
	}
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() != 8 {
		t.Fatalf("probe file is %d bytes, want 8", fi.Size())
	}
}

func TestDefaultProbeFailsOnAMissingRoot(t *testing.T) {
	if err := writeProbe(filepath.Join(t.TempDir(), "gone", ".probe")); err == nil {
		t.Fatal("probe under a missing directory succeeded")
	}
}

// A hung probe at start-up is a failure to retry, not a loss. Under a hung outage WaitHealthy
// keeps waiting on the one outstanding probe, each bound a failed attempt, instead of starting a
// goroutine per retry.
func TestWaitHealthyWaitsOnTheHungProbeRatherThanStartAnother(t *testing.T) {
	p := newBlockingProbe()
	var calls atomic.Int32
	g, clk, fs := newTestGuard(t, func(path string) error {
		calls.Add(1)
		return p.probe(path)
	})
	res := waitHealthy(context.Background(), g)
	testwait.Recv(t, p.entered, "the probe to start")
	for i := 0; i < 3; i++ {
		nextTimer(t, clk, "a probe's bound").fire()
		nextTimer(t, clk, "the wait before a retry").fire()
	}
	nextTimer(t, clk, "the fourth attempt's bound")
	p.release <- nil // the one hung probe answers at last
	if err := testwait.Recv(t, res, "WaitHealthy to return"); err != nil {
		t.Fatalf("WaitHealthy = %v, want nil", err)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("probes started = %d, want 1", n)
	}
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("WaitHealthy fenced: %q", got)
	}
}
