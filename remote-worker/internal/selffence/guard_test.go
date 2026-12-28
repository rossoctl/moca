package selffence

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

func TestDetachedBeforeAnyAttachDoesNotFence(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Detached()
	if n := clk.count(); n != 0 {
		t.Fatalf("Detached before any Attached armed %d timers, want 0", n)
	}
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("fence called: %q", got)
	}
}

func TestFiredIsSetWhenATriggerWins(t *testing.T) {
	g, clk, _ := newTestGuard(t, nil)
	if g.Fired() {
		t.Fatal("Fired before any trigger")
	}
	g.Attached()
	g.Detached()
	if g.Fired() {
		t.Fatal("Fired with the relay timer only armed")
	}
	clk.timers[0].fire()
	if !g.Fired() {
		t.Fatal("not Fired after the relay timer fenced")
	}
}

func TestRelayLossFencesAfterSelfFenceAfter(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Attached()
	g.Detached()
	if n := clk.count(); n != 1 {
		t.Fatalf("armed %d timers, want 1", n)
	}
	tm := clk.timers[0]
	if tm.d != 60*time.Second {
		t.Fatalf("relay timer is %v, want 60s", tm.d)
	}
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("fence called before the timer fired: %q", got)
	}
	tm.fire()
	got := fs.got()
	if len(got) != 1 || got[0] != "relay lost for 1m0s" {
		t.Fatalf("fence calls = %q, want one %q", got, "relay lost for 1m0s")
	}
	if !g.Healthy() {
		t.Fatal("relay loss marked storage unhealthy")
	}
}

func TestReattachCancelsTheRelayTimer(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Attached()
	g.Detached()
	g.Attached()
	tm := clk.timers[0]
	if !tm.isStopped() {
		t.Fatal("re-attach did not stop the relay timer")
	}
	// A Stop that lost the race with the expiry: the callback still runs, and must not fence.
	tm.fire()
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("a stopped relay timer fenced: %q", got)
	}
}

// A second detach while one relay timer is pending keeps that timer: the relay has been gone
// since the first, and re-arming would push the fence out.
func TestSecondDetachKeepsThePendingTimer(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Attached()
	g.Detached()
	g.Detached()
	if n := clk.count(); n != 1 {
		t.Fatalf("armed %d timers, want 1", n)
	}
	clk.timers[0].fire()
	if got := fs.got(); len(got) != 1 {
		t.Fatalf("fence calls = %q, want one", got)
	}
}

// After a re-attach and a second loss, only the new timer fences: the old one's late callback
// does not, though the guard is detached again.
func TestOldRelayTimerDoesNotFenceASecondLoss(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Attached()
	g.Detached()
	g.Attached()
	g.Detached()
	if n := clk.count(); n != 2 {
		t.Fatalf("armed %d timers, want 2", n)
	}
	clk.timers[0].fire()
	if got := fs.got(); len(got) != 0 {
		t.Fatalf("the first loss's timer fenced the second: %q", got)
	}
	clk.timers[1].fire()
	if got := fs.got(); len(got) != 1 {
		t.Fatalf("fence calls = %q, want one", got)
	}
}

func TestFenceRunsOnce(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Attached()
	g.Detached()
	g.StorageLost("a")
	clk.timers[0].fire()
	g.StorageLost("b")
	got := fs.got()
	if len(got) != 1 || got[0] != "a" {
		t.Fatalf("fence calls = %q, want one %q", got, "a")
	}
	if g.Healthy() {
		t.Fatal("Healthy after StorageLost")
	}
}

func TestStorageLostLatchesHealthy(t *testing.T) {
	g, _, _ := newTestGuard(t, nil)
	if !g.Healthy() {
		t.Fatal("a new guard is not healthy")
	}
	g.StorageLost("x")
	g.Attached()
	if g.Healthy() {
		t.Fatal("Healthy came back after StorageLost")
	}
}

func TestDefaultsApplyToZeroConfig(t *testing.T) {
	g := New(Config{}, func(Trigger) {})
	if g.cfg.SelfFenceAfter != 60*time.Second || g.cfg.ProbeEvery != 10*time.Second {
		t.Fatalf("defaults = %v, %v; want 1m0s, 10s", g.cfg.SelfFenceAfter, g.cfg.ProbeEvery)
	}
	if g.cfg.AfterFunc == nil || g.cfg.Probe == nil {
		t.Fatal("nil AfterFunc or Probe not defaulted")
	}
	if !strings.Contains(relayLostReason(g.cfg.SelfFenceAfter), "1m0s") {
		t.Fatal("relay reason does not name the bound")
	}
}

// fakeTimer is one AfterFunc call: the test fires it, and sees whether the guard stopped it.
type fakeTimer struct {
	d       time.Duration
	f       func()
	mu      sync.Mutex
	stopped bool
}

func (t *fakeTimer) Stop() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	was := !t.stopped
	t.stopped = true
	return was
}

func (t *fakeTimer) isStopped() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.stopped
}

// fire runs the callback as a real timer's goroutine would, whether or not it was stopped: a
// stopped real timer cannot fire, but a Stop that loses the race with the expiry can.
func (t *fakeTimer) fire() { t.f() }

// fakeClock records every AfterFunc and announces each on armed, so a test can wait for the
// guard to reach the timer it is about to fire.
type fakeClock struct {
	mu     sync.Mutex
	timers []*fakeTimer
	armed  chan *fakeTimer
}

func newFakeClock() *fakeClock { return &fakeClock{armed: make(chan *fakeTimer, 64)} }

func (c *fakeClock) AfterFunc(d time.Duration, f func()) Timer {
	t := &fakeTimer{d: d, f: f}
	c.mu.Lock()
	c.timers = append(c.timers, t)
	c.mu.Unlock()
	c.armed <- t
	return t
}

func (c *fakeClock) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.timers)
}

// fences records the fence calls.
type fences struct {
	mu       sync.Mutex
	triggers []Trigger
	called   chan struct{} // closed by the first call
}

func newFences() *fences { return &fences{called: make(chan struct{})} }

func (f *fences) fence(tr Trigger) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.triggers = append(f.triggers, tr)
	if len(f.triggers) == 1 {
		close(f.called)
	}
}

// got is the calls' details.
func (f *fences) got() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var r []string
	for _, tr := range f.triggers {
		r = append(r, tr.Detail)
	}
	return r
}

// kinds is the calls' kinds.
func (f *fences) kinds() []Kind {
	f.mu.Lock()
	defer f.mu.Unlock()
	var r []Kind
	for _, tr := range f.triggers {
		r = append(r, tr.Kind)
	}
	return r
}

func newTestGuard(t *testing.T, probe func(string) error) (*Guard, *fakeClock, *fences) {
	t.Helper()
	clk, fs := newFakeClock(), newFences()
	g := New(Config{
		SelfFenceAfter: DefaultSelfFenceAfter,
		ProbeEvery:     DefaultProbeEvery,
		ProbePath:      "/shared/.probe-test",
		AfterFunc:      clk.AfterFunc,
		Probe:          probe,
	}, fs.fence)
	return g, clk, fs
}

// A later trigger returns while the first fence is still running: the fence ends in exit, and a
// trigger that waited for it (an exec settling after the loss) would never get to clean up.
func TestLaterTriggerDoesNotWaitForARunningFence(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	g := New(Config{AfterFunc: newFakeClock().AfterFunc}, func(Trigger) {
		calls.Add(1)
		close(entered)
		<-release
	})
	first := make(chan struct{})
	go func() {
		defer close(first)
		g.StorageLost("a")
	}()
	testwait.Recv(t, entered, "the first fence to start")
	second := make(chan struct{})
	go func() {
		defer close(second)
		g.StorageLost("b")
	}()
	testwait.Recv(t, second, "the second trigger to return while the first fence runs")
	if n := calls.Load(); n != 1 {
		t.Fatalf("fence called %d times, want 1", n)
	}
	if g.Healthy() {
		t.Fatal("Healthy during the fence")
	}
	close(release)
	testwait.Recv(t, first, "the first trigger to return")
}

// TestTriggerKinds: the fence is told what fired it, since the worker ends a relay loss and a
// storage loss differently (exit 75 or 76): the relay-loss timer (a stream ended by the liveness
// watch, the gRPC keepalive or the relay) is RelayLost; StorageLost (a failed or timed-out
// end-of-Exec fsync, a failed Adopt) and a failed probe are StorageLost.
func TestTriggerKinds(t *testing.T) {
	g, clk, fs := newTestGuard(t, nil)
	g.Attached()
	g.Detached()
	clk.timers[0].fire()
	if k := fs.kinds(); len(k) != 1 || k[0] != RelayLost {
		t.Fatalf("relay timer: kinds %v, want [RelayLost]", k)
	}

	g, _, fs = newTestGuard(t, nil)
	g.StorageLost("fsync /w/workspace.img: timeout after 30s")
	if k := fs.kinds(); len(k) != 1 || k[0] != StorageLost {
		t.Fatalf("StorageLost: kinds %v, want [StorageLost]", k)
	}
	if got := fs.got(); got[0] != "fsync /w/workspace.img: timeout after 30s" {
		t.Fatalf("StorageLost detail %q", got[0])
	}

	g, _, fs = newTestGuard(t, func(string) error { return errors.New("EIO") })
	done := make(chan struct{})
	go func() { defer close(done); g.RunProbes(context.Background()) }()
	<-done
	if k := fs.kinds(); len(k) != 1 || k[0] != StorageLost {
		t.Fatalf("failed probe: kinds %v, want [StorageLost]", k)
	}
}

func TestTriggerString(t *testing.T) {
	for _, c := range []struct {
		tr   Trigger
		want string
	}{
		{Trigger{Kind: RelayLost, Detail: "relay lost for 1m0s"}, "relay lost: relay lost for 1m0s"},
		{Trigger{Kind: StorageLost, Detail: "storage probe: EIO"}, "storage lost: storage probe: EIO"},
	} {
		if got := c.tr.String(); got != c.want {
			t.Errorf("%#v.String() = %q, want %q", c.tr, got, c.want)
		}
	}
}
