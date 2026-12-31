package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	wexec "github.com/rossoctl/moca/remote-worker/internal/exec"
	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// fakeAfter is an injected AfterFunc: it records each timer and fires one only when the test
// says so.
type fakeAfter struct {
	mu     sync.Mutex
	timers []*fakeTimer
	armed  chan struct{} // nil, or told of each timer created
}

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

func (a *fakeAfter) after(d time.Duration, f func()) selffence.Timer {
	a.mu.Lock()
	defer a.mu.Unlock()
	t := &fakeTimer{d: d, f: f}
	a.timers = append(a.timers, t)
	if a.armed != nil {
		a.armed <- struct{}{}
	}
	return t
}

func (a *fakeAfter) count() int { a.mu.Lock(); defer a.mu.Unlock(); return len(a.timers) }

func (a *fakeAfter) timer(i int) *fakeTimer { a.mu.Lock(); defer a.mu.Unlock(); return a.timers[i] }

// fire runs timer i's callback whether or not it was stopped: a real timer's Stop can lose the
// race with its expiry, so a callback must be safe to run late.
func (a *fakeAfter) fire(i int) { a.mu.Lock(); t := a.timers[i]; a.mu.Unlock(); t.f() }

// fakePool records the calls the shared wiring makes. The embedded nil Pool panics on any
// other method, which no test here reaches.
type fakePool struct {
	vmpool.Pool
	mu        sync.Mutex
	calls     []string
	adopts    int
	adoptErr  error
	adoptIn   chan struct{} // nil, or told when Adopt is entered
	adoptHold chan struct{} // nil: Adopt returns at once
	closeHold chan struct{} // nil: Close returns at once
}

func (p *fakePool) record(c string) { p.mu.Lock(); p.calls = append(p.calls, c); p.mu.Unlock() }

func (p *fakePool) Adopt() error {
	if p.adoptIn != nil {
		p.adoptIn <- struct{}{}
	}
	if p.adoptHold != nil {
		<-p.adoptHold // a slow Adopt, on storage that is slow to answer
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.adopts++
	return p.adoptErr
}

func (p *fakePool) Kill() int { p.record("kill"); return 1 }

func (p *fakePool) Close() error {
	p.record("close")
	if p.closeHold != nil {
		<-p.closeHold
	}
	return nil
}

func (p *fakePool) adoptCount() int { p.mu.Lock(); defer p.mu.Unlock(); return p.adopts }

func (p *fakePool) callList() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.calls...)
}

// fenceCalls is calls with a cut recorded after the request moved to just before it. The fence
// waits only until the cut's goroutine has started before it files the request, so the fake cut
// may record its call after the request does: the two are not ordered with each other, while
// everything before the cut (the kill, the close, the gate's unlink) is.
func fenceCalls(calls []string) []string {
	got := append([]string(nil), calls...)
	r := slices.Index(got, "request")
	c := slices.IndexFunc(got, func(s string) bool { return strings.HasPrefix(s, "cut ") })
	if r >= 0 && c > r {
		cut := got[c]
		got = slices.Delete(got, c, c+1)
		got = slices.Insert(got, r, cut)
	}
	return got
}

// guardOn is a Guard on fake timers whose fence records its reasons.
func guardOn(a *fakeAfter) (*selffence.Guard, func() []string) {
	var mu sync.Mutex
	var reasons []string
	g := selffence.New(selffence.Config{AfterFunc: a.after}, func(tr selffence.Trigger) {
		mu.Lock()
		reasons = append(reasons, tr.Detail)
		mu.Unlock()
	})
	return g, func() []string { mu.Lock(); defer mu.Unlock(); return append([]string(nil), reasons...) }
}

func TestWelcomeWithoutEpochCheckIsNotAdopted(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	p := &fakePool{}
	if err := onWelcome(p, g, true, false)(session.Welcome{EpochChecked: false}); !errors.Is(err, errRelayUnchecked) {
		t.Fatalf("onWelcome(unchecked) = %v, want errRelayUnchecked", err)
	}
	if n := p.adoptCount(); n != 0 {
		t.Fatalf("Adopt called %d time(s) for a relay that does not check epochs", n)
	}
	g.Detached()
	if n := a.count(); n != 0 {
		t.Fatalf("Detached armed %d timer(s): the guard was attached by a refused welcome", n)
	}
}

func TestWelcomeWithEpochCheckAdopts(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	p := &fakePool{}
	if err := onWelcome(p, g, true, false)(session.Welcome{EpochChecked: true}); err != nil {
		t.Fatalf("onWelcome(checked) = %v", err)
	}
	if n := p.adoptCount(); n != 1 {
		t.Fatalf("Adopt called %d times, want 1", n)
	}
	g.Detached()
	if n := a.count(); n != 1 {
		t.Fatalf("Detached armed %d timers, want 1: the guard was not attached", n)
	}
}

func TestAdoptFailureFences(t *testing.T) {
	a := &fakeAfter{}
	g, reasons := guardOn(a)
	p := &fakePool{adoptErr: errors.New("boot marker: EIO")}
	if err := onWelcome(p, g, true, false)(session.Welcome{EpochChecked: true}); err == nil {
		t.Fatal("onWelcome = nil after a failed Adopt")
	}
	r := reasons()
	if len(r) != 1 || !strings.Contains(r[0], "adopt") {
		t.Fatalf("fence reasons = %q, want one naming adopt", r)
	}
	if g.Healthy() {
		t.Fatal("a failed Adopt left the storage reported healthy")
	}
}

func TestUnsharedWelcomeAlwaysAccepted(t *testing.T) {
	g, _ := guardOn(&fakeAfter{})
	if err := onWelcome(&fakePool{}, g, false, false)(session.Welcome{EpochChecked: false}); err != nil {
		t.Fatalf("unshared onWelcome(unchecked) = %v, want nil", err)
	}
}

// attachFake is a dial whose stream lives as long as the context it was opened on, as a gRPC
// stream does, and a serve that runs until that stream ends or the test ends it.
type attachFake struct {
	mu      sync.Mutex
	streams []context.Context
	opened  chan struct{}
}

func (f *attachFake) dial(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
	f.mu.Lock()
	f.streams = append(f.streams, ctx)
	f.mu.Unlock()
	f.opened <- struct{}{}
	return nil, nil
}

func (f *attachFake) stream(i int) context.Context {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.streams[i]
}

func TestNoWelcomeWithinBoundEndsTheAttach(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	p := &fakePool{}
	// The watch's own timers, told of each arm: the timer is armed after dial returns, so the
	// stream opening is not yet the arm.
	a := &fakeAfter{armed: make(chan struct{}, 2)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(onWelcome(p, g, true, false))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }

	// First attach: the stream opens and no welcome comes.
	type result struct{ err error }
	done := make(chan result, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			<-f.stream(0).Done()
			return f.stream(0).Err()
		}))
		done <- result{err}
	}()
	<-f.opened
	<-a.armed
	if n := a.count(); n != 1 || a.timer(0).d != 7*time.Second {
		t.Fatalf("timers after the stream opened = %d, want one of 7s", n)
	}
	a.fire(0)
	if r := <-done; !errors.Is(r.err, errNoWelcome) {
		t.Fatalf("attach ended with %v, want errNoWelcome", r.err)
	}
	if n := p.adoptCount(); n != 0 || len(reasons()) != 0 {
		t.Fatalf("no-welcome bound: Adopt=%d fences=%q, want neither", n, reasons())
	}

	// Second attach: an accepted welcome stops its timer, and a late fire does nothing.
	end, welcomed := make(chan struct{}), make(chan struct{})
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			if err := hook(session.Welcome{EpochChecked: true}); err != nil {
				return err
			}
			close(welcomed)
			select {
			case <-end:
				return nil
			case <-f.stream(1).Done():
				return f.stream(1).Err()
			}
		}))
		done <- result{err}
	}()
	<-f.opened
	<-a.armed
	<-welcomed
	if n := p.adoptCount(); n != 1 {
		t.Fatalf("Adopt called %d times on the accepted welcome, want 1", n)
	}
	if !a.timer(1).stoppedNow() {
		t.Fatal("an accepted welcome did not stop the attach's timer")
	}
	a.fire(1)
	if err := f.stream(1).Err(); err != nil {
		t.Fatalf("a late welcome timer ended an accepted attach: %v", err)
	}
	close(end)
	if r := <-done; r.err != nil {
		t.Fatalf("accepted attach ended with %v, want nil", r.err)
	}
	// Firing the first attach's timer again, long after, does nothing either.
	a.fire(0)
}

func (t *fakeTimer) stoppedNow() bool { t.mu.Lock(); defer t.mu.Unlock(); return t.stopped }

// The welcome bound is on the relay's welcome, not on Adopt: a welcome with the epoch checked
// stops the timer before Adopt runs, so a slow Adopt (CephFS) does not end the attach when the
// bound passes; the attach is served only once Adopt returns nil.
func TestSlowAdoptIsNotCutByTheWelcomeBound(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	p := &fakePool{adoptIn: make(chan struct{}, 1), adoptHold: make(chan struct{})}
	a := &fakeAfter{armed: make(chan struct{}, 1)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(onWelcome(p, g, true, false))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	end, welcomed := make(chan struct{}), make(chan error, 1)
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			err := hook(session.Welcome{EpochChecked: true})
			welcomed <- err
			if err != nil {
				return err
			}
			select {
			case <-end:
				return nil
			case <-f.stream(0).Done():
				return f.stream(0).Err()
			}
		}))
		done <- err
	}()
	<-f.opened
	<-a.armed
	<-p.adoptIn // the welcome came, and Adopt is blocked on storage
	a.fire(0)   // the bound passes while Adopt runs
	if err := f.stream(0).Err(); err != nil {
		t.Fatalf("the welcome bound ended an attach whose Adopt was still running: %v", err)
	}
	if w.serving() {
		t.Fatal("the attach is served before its Adopt returned")
	}
	close(p.adoptHold)
	if err := <-welcomed; err != nil {
		t.Fatalf("welcome hook = %v, want nil", err)
	}
	if !w.serving() {
		t.Fatal("the attach is not served after its Adopt returned nil")
	}
	close(end)
	if err := <-done; err != nil {
		t.Fatalf("attach ended with %v, want nil", err)
	}
	if len(reasons()) != 0 {
		t.Fatalf("fences = %q, want none", reasons())
	}
}

// The bound is on the welcome arriving: one the hook accepts without the epoch check stops the
// timer too, so a late fire does not end an attach being served.
func TestAcceptedUncheckedWelcomeStopsTheBound(t *testing.T) {
	a := &fakeAfter{armed: make(chan struct{}, 1)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(func(session.Welcome) error { return nil })
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	end, welcomed := make(chan struct{}), make(chan error, 1)
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
			welcomed <- hook(session.Welcome{EpochChecked: false})
			select {
			case <-end:
				return nil
			case <-f.stream(0).Done():
				return f.stream(0).Err()
			}
		}))
		done <- err
	}()
	<-f.opened
	<-a.armed
	if err := <-welcomed; err != nil {
		t.Fatalf("welcome hook = %v, want nil", err)
	}
	if a.timer(0).Stop() { // true: it was still armed
		t.Fatal("an accepted welcome without the epoch check left the bound armed")
	}
	a.fire(0) // a real timer's Stop can lose the race with its expiry
	if err := f.stream(0).Err(); err != nil {
		t.Fatalf("the welcome bound ended an attach being served: %v", err)
	}
	if !w.serving() {
		t.Fatal("the attach is not served after an accepted welcome")
	}
	close(end)
	if err := <-done; err != nil {
		t.Fatalf("attach ended with %v, want nil", err)
	}
}

// An Adopt that fails through the welcome watch still fences, and its attach is never served.
func TestAdoptFailureThroughTheWatchFences(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	p := &fakePool{adoptErr: errors.New("boot marker: EIO")}
	a := &fakeAfter{armed: make(chan struct{}, 1)}
	w := newWelcomeWatch(7*time.Second, a.after)
	hook := w.hook(onWelcome(p, g, true, false))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(context.Context, pb.SandboxWorker_AttachClient) error {
		return hook(session.Welcome{EpochChecked: true})
	}))
	<-f.opened
	<-a.armed
	if err == nil || !strings.Contains(err.Error(), "adopt") {
		t.Fatalf("attach ended with %v, want the adopt error", err)
	}
	if r := reasons(); len(r) != 1 || !strings.Contains(r[0], "adopt") {
		t.Fatalf("fence reasons = %q, want one naming adopt", r)
	}
	if w.serving() {
		t.Fatal("an attach whose Adopt failed is served")
	}
}

// fenceRig is a fence's fakes. The cut and the request record into the pool's call list, so the
// order of kill, close, cut and request is one list; syncfs is the package variable, swapped.
type fenceRig struct {
	a       *fakeAfter
	p       *fakePool
	exited  chan int
	cutIn   chan string   // told of each cut entered, with its point
	cutHold chan struct{} // nil: the cut returns at once
	cutErr  error
	t       *testing.T
	reasons chan string // each request's reason
	reqErr  error
	healthy atomic.Bool
	gate    atomic.Bool // the host's ok file: closeGate clears it, a test may as a peer would
	armed   atomic.Bool // the host's recovery marker (gateArmed), true unless a test clears it
}

func newFenceRig(t *testing.T) *fenceRig {
	r := &fenceRig{
		a: &fakeAfter{armed: make(chan struct{}, 8)}, p: &fakePool{}, exited: make(chan int, 1),
		cutIn: make(chan string, 1), reasons: make(chan string, 1),
	}
	r.healthy.Store(true)
	r.gate.Store(true)
	r.armed.Store(true)
	r.t = t
	prev := syncfs
	syncfs = func(string) error { return nil }
	t.Cleanup(func() { syncfs = prev })
	return r
}

func (r *fenceRig) ops(root string, cuttable bool) fenceOps {
	return fenceOps{
		root:  root,
		mount: sharedMount{Point: "/srv/cx", FSType: "ceph", Cuttable: cuttable},
		cut: func(point string) error {
			r.p.record("cut " + point)
			r.cutIn <- point
			if r.cutHold != nil {
				<-r.cutHold
			}
			return r.cutErr
		},
		request: func(reason string) error {
			r.p.record("request")
			r.reasons <- reason
			return r.reqErr
		},
		closeGate: func() error {
			r.p.record("unlink ok")
			r.gate.Store(false)
			return nil
		},
		gateOpen:  r.gate.Load,
		gateArmed: r.armed.Load,
		healthy:   r.healthy.Load,
		after:     r.a.after,
		exit: func(c int) {
			// An exit 76 comes after the gate closed and the request was filed (or tried): neither may
			// be left to a goroutine the exit could outrun.
			if c == fenceRecoverExitCode {
				got := r.p.callList()
				if !slices.Contains(got, "unlink ok") || !slices.Contains(got, "request") {
					r.t.Errorf("exit 76 with calls %q: the gate's unlink and the request must come first", got)
				}
			}
			r.exited <- c
		},
	}
}

var (
	relayLost   = selffence.Trigger{Kind: selffence.RelayLost, Detail: "relay lost for 1m0s"}
	storageLost = selffence.Trigger{Kind: selffence.StorageLost, Detail: "storage probe: EIO"}
)

// A relay loss whose two bounded steps both return is a clean flush: exit 75, as before, with
// no cut and no request (one worker's relay loss never takes the host's mount down).
func TestFenceRelayLossFlushedExits75(t *testing.T) {
	r := newFenceRig(t)
	synced := make(chan string, 1)
	syncfs = func(root string) error { synced <- root; return nil }
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(relayLost)
	if c := <-r.exited; c != fenceExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceExitCode)
	}
	if root := <-synced; root != "/srv/cx/workspaces/w1" {
		t.Fatalf("syncfs(%q), want the shared root", root)
	}
	if got := r.p.callList(); !slices.Equal(got, []string{"kill", "close"}) {
		t.Fatalf("calls = %q, want kill then close, and no gate change, cut or request", got)
	}
	if !r.gate.Load() {
		t.Fatal("a clean relay loss closed the host's gate")
	}
}

// Close blocking: the fence returns at once (the trigger is never held), Close's bound is
// fenceCloseBound, and its expiry is storage in doubt: cut, request, exit 76.
func TestFenceCloseBoundExits76(t *testing.T) {
	r := newFenceRig(t)
	r.p.closeHold = make(chan struct{})
	defer close(r.p.closeHold)
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(relayLost)
	<-r.a.armed
	if d := r.a.timer(0).d; d != fenceCloseBound {
		t.Fatalf("bound = %v, want fenceCloseBound", d)
	}
	select {
	case c := <-r.exited:
		t.Fatalf("exit(%d) before the bound, with Close still running", c)
	default:
	}
	r.a.fire(0)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "relay lost for 1m0s") || !strings.Contains(reason, "closing the pool did not finish") {
		t.Fatalf("request reason %q, want the trigger and the step that timed out", reason)
	}
}

// A relay loss whose syncfs passes its bound leaves the kernel writing back (spec §6.4's first
// open risk): the fence enters the cut before it exits, files the request and exits 76.
func TestFenceSyncfsBoundCutsAndExits76(t *testing.T) {
	r := newFenceRig(t)
	hold := make(chan struct{})
	defer close(hold)
	syncfs = func(string) error { <-hold; return nil }
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(relayLost)
	<-r.a.armed // Close's bound
	<-r.a.armed // syncfs's
	r.a.fire(1)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Equal(fenceCalls(got), []string{"kill", "close", "unlink ok", "cut /srv/cx", "request"}) {
		t.Fatalf("calls = %q, want kill, close, the gate closed, the cut entered, then the request", got)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "syncfs of /srv/cx/workspaces/w1 did not finish") {
		t.Fatalf("request reason %q, want the syncfs that timed out", reason)
	}
}

// A syncfs that answers with an error, or storage lost while the fence ran (a lease's fsync in
// Close passing its bound latches the guard), is storage in doubt too: never a clean 75.
func TestFenceRelayLossWithStorageDoubtExits76(t *testing.T) {
	r := newFenceRig(t)
	syncfs = func(string) error { return errors.New("EIO") }
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(relayLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("syncfs error: exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "syncfs of /srv/cx/workspaces/w1: EIO") {
		t.Fatalf("request reason %q", reason)
	}

	r = newFenceRig(t)
	r.healthy.Store(false)
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(relayLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("storage lost during the fence: exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "storage lost while the fence ran") {
		t.Fatalf("request reason %q", reason)
	}
}

// A storage loss runs the same bounded steps (a lease's data may still land), then always cuts,
// requests and exits 76.
func TestFenceStorageLossCutsAndExits76(t *testing.T) {
	r := newFenceRig(t)
	r.healthy.Store(false) // the guard latched it before fencing
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(storageLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Equal(fenceCalls(got), []string{"kill", "close", "unlink ok", "cut /srv/cx", "request"}) {
		t.Fatalf("calls = %q, want kill, close, the gate closed, cut, request", got)
	}
	if p := <-r.cutIn; p != "/srv/cx" {
		t.Fatalf("cut(%q), want the mount point", p)
	}
	if reason := <-r.reasons; reason != "storage lost: storage probe: EIO" {
		t.Fatalf("request reason %q", reason)
	}
}

// After the request the fence waits for the cut to return, at most fenceCutWait: an umount2
// stuck in D state would hold exit_group anyway, and the request has fired by then. A held cut
// does not hold the exit past that bound; one that returns ends the wait at once. Whatever the cut
// answers -- EBUSY (the worker's own VMs and files hold the mount: Task 8) is the abort sent --
// changes nothing.
func TestFenceWaitsForTheCutWithinItsBound(t *testing.T) {
	r := newFenceRig(t)
	r.cutHold = make(chan struct{})
	defer close(r.cutHold)
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(storageLost)
	<-r.cutIn
	for range 3 { // Close's bound, syncfs's, the cut wait
		<-r.a.armed
	}
	if d := r.a.timer(2).d; d != fenceCutWait {
		t.Fatalf("the cut wait is %v, want fenceCutWait", d)
	}
	select {
	case c := <-r.exited:
		t.Fatalf("exit(%d) while the cut runs and before its wait's bound", c)
	default:
	}
	r.a.fire(2)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d) at the cut wait's bound, want %d", c, fenceRecoverExitCode)
	}

	for _, cerr := range []error{nil, syscall.EBUSY, errors.New("EINVAL")} {
		r = newFenceRig(t)
		r.cutErr = cerr
		fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(storageLost)
		if c := <-r.exited; c != fenceRecoverExitCode { // no timer fired: the cut's return ended the wait
			t.Fatalf("cut answering %v: exit(%d), want %d", cerr, c, fenceRecoverExitCode)
		}
	}
}

// The 75 decision reads the gate after the flush: a peer's fence (or recovery) that closed it
// meanwhile has cut, or is about to cut, the mount this flush wrote to, so the flush proves nothing.
func TestFenceRelayLossWithTheGateClosedExits76(t *testing.T) {
	r := newFenceRig(t)
	synced := make(chan struct{})
	syncfs = func(string) error { r.gate.Store(false); close(synced); return nil } // a peer's unlink during the syncfs
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(relayLost)
	<-synced
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "the host's shared-root gate closed") {
		t.Fatalf("request reason %q", reason)
	}
}

// A mount the worker does not cut (not ceph or nfs, or /): the request is still filed and the
// exit is still 76; recovery's own umount -f is the cut.
func TestFenceUncuttableMountRequestsWithoutCut(t *testing.T) {
	r := newFenceRig(t)
	fence(r.p, r.ops("/srv/cx/workspaces/w1", false))(storageLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Equal(got, []string{"kill", "close", "unlink ok", "request"}) {
		t.Fatalf("calls = %q, want kill, close, the gate closed, request and no cut", got)
	}
}

// A host whose gate is not armed (no recovery marker: no sbx-shared-root.sh, or none run yet) has
// no recovery, and its peers read no gate: a cut there would let a peer's fsync spanning the
// abort return 0 and its Exec be reported done (final review I1). The fence keeps its other steps
// (the unlink is harmless unarmed, the request is filed if it can be, exit 76) and does not cut,
// as before plan 4b.
func TestFenceOnAnUnarmedHostDoesNotCut(t *testing.T) {
	r := newFenceRig(t)
	r.armed.Store(false)
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(storageLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if got := r.p.callList(); !slices.Equal(got, []string{"kill", "close", "unlink ok", "request"}) {
		t.Fatalf("calls = %q, want kill, close, the unlink, the request and no cut", got)
	}

	// No gate at all (a fence before setGate) is unarmed too.
	r = newFenceRig(t)
	o := r.ops("/srv/cx/workspaces/w1", true)
	o.gateArmed = nil
	fence(r.p, o)(storageLost)
	<-r.exited
	if got := r.p.callList(); slices.Contains(got, "cut /srv/cx") {
		t.Fatalf("calls = %q: a fence with no gate cut the mount", got)
	}
}

// The arming is read at fence time, from the marker on disk: a worker whose gate was set before
// the marker appeared (the --host-agent backfill leaves running workers running) cuts once it is
// there, and one on a host that never got it does not.
func TestFenceReadsTheMarkerAtFenceTime(t *testing.T) {
	// A frozen fence goes straight to the cut, reading nothing of the gate before it.
	frozen := selffence.Trigger{Kind: selffence.Frozen, Detail: "frozen for 10s"}
	for _, c := range []struct {
		marker bool
		tr     selffence.Trigger
	}{{false, storageLost}, {true, storageLost}, {false, frozen}, {true, frozen}} {
		marker := c.marker
		dir := t.TempDir()
		r := newFenceRig(t)
		lf := newLateFence(r.ops("", false))
		lf.setPool(r.p)
		lf.setMount(sharedMount{Point: "/srv/cx", FSType: "ceph", Cuttable: true})
		lf.setGate(newGate(dir))                      // no marker yet
		lf.ops.closeGate = r.ops("", false).closeGate // recorded, for the rig's exit check
		if marker {
			if err := os.WriteFile(filepath.Join(dir, "armed"), nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		lf.fence(c.tr)
		if code := <-r.exited; code != fenceRecoverExitCode {
			t.Fatalf("marker %v, %v: exit(%d), want %d", marker, c.tr.Kind, code, fenceRecoverExitCode)
		}
		if cut := slices.Contains(r.p.callList(), "cut /srv/cx"); cut != marker {
			t.Fatalf("marker %v, %v: calls = %q, want a cut only with the marker", marker, c.tr.Kind, r.p.callList())
		}
	}
}

// A request that cannot be written is logged and the exit is still 76, with the gate closed all
// the same: the restart is prevented (RestartPreventExitStatus=76), no start passes ExecCondition,
// and the agent's check, finding no state, no request and no shared worker left, probes the cut
// mount, writes unreachable and files recover-agent-check (shared-root.test.sh: "a mount failing its
// probe is unreachable once no shared worker runs").
func TestFenceRequestFailureStillExits76(t *testing.T) {
	r := newFenceRig(t)
	r.reqErr = errors.New("ENOSPC")
	fence(r.p, r.ops("/srv/cx/workspaces/w1", true))(storageLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if r.gate.Load() {
		t.Fatal("a fence whose request failed left the gate open")
	}
}

// TestStartGate: the host's gate as the worker reads it. It is armed by the recovery marker
// (dir/armed, which sbx-shared-root.sh writes before it ever writes ok and nothing removes), read
// at each check and latched once seen; armed, it is open only while ok exists. With no marker (a
// host without recovery) it reads open and the probe alone judges storage, as before.
func TestStartGate(t *testing.T) {
	write := func(t *testing.T, p string) {
		t.Helper()
		if err := os.WriteFile(p, []byte(`{"since":1}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	gone := func(t *testing.T, p string) {
		t.Helper()
		if err := os.Remove(p); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("(c) no marker: open without ok", func(t *testing.T) {
		dir := t.TempDir()
		g := newGate(dir)
		if !g.open() {
			t.Fatal("no marker, no ok: the gate reads closed (a host without recovery would fence every fsync)")
		}
	})
	t.Run("(a) a running worker arms when the marker appears", func(t *testing.T) {
		dir := t.TempDir()
		g := newGate(dir) // started before any recovery ran: no marker, no ok
		if !g.open() {
			t.Fatal("unarmed gate reads closed")
		}
		write(t, filepath.Join(dir, "armed")) // the backfill's agent ran sbx-shared-root.sh
		write(t, filepath.Join(dir, "ok"))
		if !g.open() {
			t.Fatal("armed with ok present: closed")
		}
		gone(t, filepath.Join(dir, "ok")) // a peer's fence, before its cut
		if g.open() {
			t.Fatal("armed, ok unlinked by a peer: the gate reads open")
		}
		gone(t, filepath.Join(dir, "armed")) // latched: a marker once seen stays
		if g.open() {
			t.Fatal("the arming did not latch")
		}
	})
	t.Run("(b) ok unlinked before the first probe, the marker present", func(t *testing.T) {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "armed"))
		g := newGate(dir) // ok went between the unit's ExecCondition and here
		if g.open() {
			t.Fatal("marker present, no ok: the gate reads open")
		}
	})
	t.Run("close", func(t *testing.T) {
		dir := t.TempDir()
		write(t, filepath.Join(dir, "ok"))
		g := newGate(dir)
		if err := g.close(); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(dir, "ok")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("close left ok: %v", err)
		}
		if err := g.close(); err != nil {
			t.Fatalf("close with ok already gone: %v", err)
		}
	})
	t.Run("(d) the worker never creates the state directory", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "shared")
		g := newGate(dir)
		_ = g.open()
		if err := g.close(); err != nil {
			t.Fatalf("close with no directory: %v", err)
		}
		if err := recoverRequest(dir, "sbx_w1", time.Now)("x"); err == nil {
			t.Fatal("a request with no state directory (no recovery on this host) was filed")
		}
		if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the worker created %s: %v", dir, err)
		}
	})
	var nilGate *startGate
	if !nilGate.open() || nilGate.close() != nil {
		t.Fatal("a nil gate must read open and close as a no-op")
	}
}

// TestStorageHealthyReadsTheGate: vmpool's StorageHealthy, asked after each fsync returns, is the
// guard's Healthy and the gate. Another worker's fence (or recovery) unlinks ok before its cut;
// an fsync of this worker's that spans the cut can return success (Task 8), and is read after the
// unlink, so the Exec is not reported done.
func TestStorageHealthyReadsTheGate(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"armed", "ok"} {
		if err := os.WriteFile(filepath.Join(dir, f), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	r := newFenceRig(t)
	lf := newLateFence(r.ops("", true))
	g := selffence.New(selffence.Config{AfterFunc: r.a.after}, func(selffence.Trigger) {}) // the fence is not under test
	lf.setHealthy(g.Healthy)
	lf.setGate(newGate(dir))
	h := lf.storageHealthy
	if !h() {
		t.Fatal("healthy guard, ok present: unhealthy")
	}
	if err := os.Remove(filepath.Join(dir, "ok")); err != nil { // the peer's unlink, mid-fsync
		t.Fatal(err)
	}
	if h() {
		t.Fatal("storage reads healthy after a peer closed the gate")
	}
	if err := os.WriteFile(filepath.Join(dir, "ok"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if !h() {
		t.Fatal("ok back (recovery done): still unhealthy")
	}
	g.StorageLost("fsync: EIO")
	if h() {
		t.Fatal("storage reads healthy after the guard latched a loss")
	}
}

// TestFenceOutcomeByTrigger: what each way a shared worker learns of trouble ends in, on the guard
// and the fence as startShared wires them.
//   - The stream ended, by the liveness watch (errLivenessLost), the gRPC keepalive (Unavailable)
//     or the relay: main's loop calls detach whatever the error, and T_self ends in RelayLost. With
//     the flush done that is 75: the storage was never in doubt.
//   - A failed storage probe, and an end-of-Exec fsync that failed or passed its bound (vmpool's
//     OnStorageLost, through the shutdown gate; a late success is dropped there, never trusted):
//     StorageLost, 76.
//   - A relay loss whose syncfs passed its bound: 76 (TestFenceSyncfsBoundCutsAndExits76).
func TestFenceOutcomeByTrigger(t *testing.T) {
	wired := func(t *testing.T, probe func(string) error) (*fenceRig, *selffence.Guard) {
		r := newFenceRig(t)
		lf := newLateFence(r.ops("/srv/cx/workspaces/w1", true))
		lf.setPool(r.p)
		g := selffence.New(selffence.Config{AfterFunc: r.a.after, ProbePath: "/srv/cx/workspaces/w1/.probe-h", Probe: probe}, lf.fence)
		lf.setHealthy(g.Healthy)
		return r, g
	}
	t.Run("stream ended (errLivenessLost, keepalive): 75", func(t *testing.T) {
		r, g := wired(t, nil)
		g.Attached()
		detach(context.Background(), g)
		<-r.a.armed
		r.a.fire(0) // T_self
		if c := <-r.exited; c != fenceExitCode {
			t.Fatalf("exit(%d), want %d", c, fenceExitCode)
		}
		if slices.Contains(r.p.callList(), "request") {
			t.Fatal("a clean relay loss filed a recovery request")
		}
	})
	t.Run("failed storage probe: 76", func(t *testing.T) {
		r, g := wired(t, func(string) error { return errors.New("EIO") })
		go g.RunProbes(context.Background())
		if c := <-r.exited; c != fenceRecoverExitCode {
			t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
		}
	})
	t.Run("end-of-Exec fsync past its bound: 76", func(t *testing.T) {
		r, g := wired(t, nil)
		s := &shutdownGate{lost: g.StorageLost}
		s.storageLost("fsync /srv/cx/workspaces/w1/k/workspace.img: timeout after 30s")
		if c := <-r.exited; c != fenceRecoverExitCode {
			t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
		}
		if reason := <-r.reasons; !strings.Contains(reason, "timeout after 30s") {
			t.Fatalf("request reason %q", reason)
		}
	})
}

// TestRecoverRequestFile: SH_SHARED_STATE_DIR/recover-<SANDBOX_ID>, {worker, reason, at} as
// sbx-shared-root.sh reads it, replacing an older request of the same worker.
func TestRecoverRequestFile(t *testing.T) {
	dir := t.TempDir()
	req := recoverRequest(dir, "sbx_w1", func() time.Time { return time.Unix(1766700000, 0) })
	// A temporary file left longer by an earlier attempt is truncated, not appended to.
	if err := os.WriteFile(filepath.Join(dir, ".recover-sbx_w1.tmp"), []byte(strings.Repeat("x", 200)), 0o644); err != nil {
		t.Fatal(err)
	}
	// The final name is never opened for writing: a dangling symlink there would be followed by a
	// direct write (creating the sentinel), while a rename replaces it.
	sentinel := filepath.Join(t.TempDir(), "sentinel")
	if err := os.Symlink(sentinel, filepath.Join(dir, "recover-sbx_w1")); err != nil {
		t.Fatal(err)
	}
	if err := req("storage lost: storage probe: EIO"); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "recover-sbx_w1"))
	if err != nil {
		t.Fatal(err)
	}
	var got struct {
		Worker string `json:"worker"`
		Reason string `json:"reason"`
		At     int64  `json:"at"`
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatalf("request %q does not parse: %v", b, err)
	}
	if got.Worker != "sbx_w1" || got.Reason != "storage lost: storage probe: EIO" || got.At != 1766700000 {
		t.Fatalf("request = %+v", got)
	}
	// Written whole under a name the path unit's recover-* does not match, then renamed: nothing
	// else is left in the directory.
	if m, _ := filepath.Glob(filepath.Join(dir, "*")); len(m) != 1 {
		t.Fatalf("directory holds %q, want only the request", m)
	}
	if m, _ := filepath.Glob(filepath.Join(dir, ".*")); len(m) != 0 {
		t.Fatalf("a temporary file was left: %q", m)
	}
	if _, err := os.Stat(sentinel); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the request was written through its final name, not renamed into place")
	}
	if fi, err := os.Lstat(filepath.Join(dir, "recover-sbx_w1")); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("the request is not a regular file: %v %v", fi, err)
	}
}

// TestFenceBeforeThePoolExistsKillsItOnArrival: the guard probes from before vmpool.New, so a
// fence can run with no pool. It exits without one, and a pool that New hands over afterwards
// is killed at once.
func TestFenceBeforeThePoolExistsKillsItOnArrival(t *testing.T) {
	r := newFenceRig(t)
	lf := newLateFence(r.ops("", true))
	lf.fence(storageLost)
	if c := <-r.exited; c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	p := &fakePool{}
	lf.setPool(p)
	if got := p.callList(); len(got) != 1 || got[0] != "kill" {
		t.Fatalf("pool calls after a fence that ran first = %q, want kill", got)
	}

	// The ordinary order: the pool is set first, and the fence uses it; the mount set after the
	// storage wait is the one cut.
	r2 := newFenceRig(t)
	lf2 := newLateFence(r2.ops("", false))
	lf2.setPool(r2.p)
	lf2.setMount(sharedMount{Point: "/srv/other", FSType: "nfs4", Cuttable: true})
	if got := r2.p.callList(); len(got) != 0 {
		t.Fatalf("setPool before any fence called %q", got)
	}
	lf2.fence(storageLost)
	<-r2.exited
	// The cut runs on its own goroutine beside the request (storageInDoubt steps 2 and 3), so the
	// two land in either order, both after the gate's unlink.
	got := r2.p.callList()
	if len(got) != 5 || !slices.Equal(got[:3], []string{"kill", "close", "unlink ok"}) ||
		!slices.Contains(got[3:], "cut /srv/other") || !slices.Contains(got[3:], "request") {
		t.Fatalf("calls = %q, want kill, close, unlink ok, then the set mount cut and request", got)
	}
}

// TestStorageLostDuringShutdownDoesNotFence (C4): once graceful shutdown has begun, Close's
// shutdown bound can cut a healthy fsync, which vmpool reports as storage lost. That must not
// turn a SIGTERM into a fence and exit 75; before shutdown the same report fences.
func TestStorageLostDuringShutdownDoesNotFence(t *testing.T) {
	g, reasons := guardOn(&fakeAfter{})
	s := &shutdownGate{lost: g.StorageLost}
	s.shutdown()
	s.storageLost("fsync /w/workspace.img: shutdown bound passed")
	if r := reasons(); len(r) != 0 {
		t.Fatalf("storage lost during shutdown fenced: %q", r)
	}

	g2, reasons2 := guardOn(&fakeAfter{})
	s2 := &shutdownGate{lost: g2.StorageLost}
	s2.storageLost("fsync /w/workspace.img: EIO")
	if r := reasons2(); len(r) != 1 {
		t.Fatalf("storage lost before shutdown: fences = %q, want one", r)
	}
}

func TestSharedEnvReadsSettings(t *testing.T) {
	prev := goos
	goos = "linux"
	t.Cleanup(func() { goos = prev })

	read := func(extra map[string]string) (vmpool.Config, sharedSettings, error) {
		cfg, err := poolConfig(baseEnv(extra))
		if err != nil {
			return cfg, sharedSettings{}, err
		}
		sh, err := sharedConfig(baseEnv(extra), &cfg)
		return cfg, sh, err
	}
	cfg, sh, err := read(map[string]string{
		"SH_WORKSPACE_SHARED":          "1",
		"SH_WORKER_SELF_FENCE_SECONDS": "45",
		"SH_STORAGE_PROBE_SECONDS":     "5",
		"SH_EXEC_FSYNC_SECONDS":        "20",
		"SH_WELCOME_SECONDS":           "7",
		"SH_SHARED_STATE_DIR":          "/tmp/sbx-shared", // not a setting: the path unit watches /run/sbx/shared
		"SANDBOX_ID":                   "sbx_w1",
	})
	if err != nil {
		t.Fatalf("shared settings: %v", err)
	}
	if sh.StateDir != "/run/sbx/shared" || sh.WorkerID != "sbx_w1" {
		t.Fatalf("state dir %q, worker %q; want /run/sbx/shared whatever SH_SHARED_STATE_DIR says, and sbx_w1", sh.StateDir, sh.WorkerID)
	}
	if !sh.Shared || !cfg.SharedWorkspaces {
		t.Fatalf("SH_WORKSPACE_SHARED=1: settings %+v, cfg.SharedWorkspaces=%v", sh, cfg.SharedWorkspaces)
	}
	if sh.SelfFenceAfter != 45*time.Second || sh.ProbeEvery != 5*time.Second || sh.WelcomeBound != 7*time.Second ||
		cfg.ExecFsyncTimeout != 20*time.Second {
		t.Fatalf("settings %+v, exec fsync %v; want 45s/5s/7s and 20s", sh, cfg.ExecFsyncTimeout)
	}

	cfg, sh, err = read(nil)
	if err != nil {
		t.Fatalf("defaults: %v", err)
	}
	if sh.Shared || cfg.SharedWorkspaces {
		t.Fatalf("unset SH_WORKSPACE_SHARED read as shared")
	}
	n := cfg
	if err := n.Normalize(); err != nil {
		t.Fatal(err)
	}
	if sh.SelfFenceAfter != 60*time.Second || sh.ProbeEvery != 10*time.Second || n.ExecFsyncTimeout != 30*time.Second ||
		sh.WelcomeBound != 10*time.Second {
		t.Fatalf("defaults %+v, exec fsync %v; want 60s/10s/30s/10s", sh, n.ExecFsyncTimeout)
	}
	if sh.StateDir != "/run/sbx/shared" || sh.WorkerID != "sbx-microvm-1" {
		t.Fatalf("default state dir %q, worker %q; want /run/sbx/shared and main's SANDBOX_ID default", sh.StateDir, sh.WorkerID)
	}

	if _, _, err := read(map[string]string{"SH_WORKSPACE_SHARED": "1", "SH_VMM": "cloud-hypervisor"}); err == nil {
		t.Fatal("SH_WORKSPACE_SHARED=1 with SH_VMM=cloud-hypervisor was accepted")
	}
	for _, bad := range []map[string]string{
		{"SH_WORKSPACE_SHARED": "yes"},
		{"SH_WORKER_SELF_FENCE_SECONDS": "0"},
		{"SH_STORAGE_PROBE_SECONDS": "x"},
		{"SH_WELCOME_SECONDS": "-1"},
		{"SH_WELCOME_SECONDS": "9223372037"},
		{"SH_WORKSPACE_SHARED": "1", "SANDBOX_ID": "../w"},
	} {
		if _, _, err := read(bad); err == nil {
			t.Fatalf("%v was accepted", bad)
		}
	}

	// C1: bind mounts are Linux-only, so shared mode is refused anywhere else.
	goos = "darwin"
	if _, _, err := read(map[string]string{"SH_WORKSPACE_SHARED": "1"}); err == nil ||
		!strings.Contains(err.Error(), "SH_WORKSPACE_SHARED") {
		t.Fatalf("SH_WORKSPACE_SHARED=1 off Linux: err = %v, want a refusal naming it", err)
	}
	if _, _, err := read(nil); err != nil {
		t.Fatalf("unshared off Linux: %v", err)
	}
}

// TestStartupFailureAfterAFenceWaitsForTheFence (m1): once the fence has fired, a start-up
// step it broke (Probe's restore refused by the killed launcher, say) must not exit 1 under
// the fence's exit 75; it waits for the fence. Before any fence it is log.Fatalf.
func TestStartupFailureAfterAFenceWaitsForTheFence(t *testing.T) {
	var fataled, blocked int
	prevFatal, prevBlock := fatalf, blockForever
	fatalf = func(string, ...any) { fataled++ }
	blockForever = func() { blocked++ }
	t.Cleanup(func() { fatalf, blockForever = prevFatal, prevBlock })

	var none *lateFence
	none.fatalf("microvm-worker: %v", errors.New("probe"))
	if fataled != 1 || blocked != 0 {
		t.Fatalf("no shared fence: fatal=%d block=%d, want a fatal", fataled, blocked)
	}
	r := newFenceRig(t)
	lf := newLateFence(r.ops("", true))
	lf.fatalf("microvm-worker: %v", errors.New("probe"))
	if fataled != 2 || blocked != 0 {
		t.Fatalf("unfired fence: fatal=%d block=%d, want a fatal", fataled, blocked)
	}
	lf.fence(storageLost)
	<-r.exited
	lf.fatalf("microvm-worker: %v", errors.New("probe: launcher killed"))
	if fataled != 2 || blocked != 1 {
		t.Fatalf("fired fence: fatal=%d block=%d, want a block", fataled, blocked)
	}
}

// TestShutdownDuringAFenceWaitsForTheFence (release gate 2026-12-28): a SIGTERM that ends the dial
// loop while a self-fence runs must not return from main before the fence's own exit; before any
// fence, and unshared, the loop's end returns as before.
func TestShutdownDuringAFenceWaitsForTheFence(t *testing.T) {
	var blocked int
	prevBlock := blockForever
	blockForever = func() { blocked++ }
	t.Cleanup(func() { blockForever = prevBlock })

	var none *lateFence
	none.awaitFence(func() bool { return true })
	r := newFenceRig(t)
	lf := newLateFence(r.ops("", true))
	lf.awaitFence(func() bool { return false })
	lf.awaitFence(nil)
	if blocked != 0 {
		t.Fatalf("no fence fired: blocked %d times, want a return", blocked)
	}
	// The guard won its fence, but lateFence.fence has not run yet (PR #1461 review): a block.
	lf.awaitFence(func() bool { return true })
	if blocked != 1 {
		t.Fatalf("a fence the guard began: blocked %d times, want one block", blocked)
	}
	lf.fence(storageLost)
	<-r.exited
	lf.awaitFence(func() bool { return false })
	if blocked != 2 {
		t.Fatalf("fired fence: blocked %d times, want two blocks", blocked)
	}
}

// TestNoDetachAfterShutdownBegan (m3): once ctx is cancelled the stream ended because the
// worker is stopping, so the relay-loss timer is not armed; a long Close would otherwise turn
// a SIGTERM into exit 75.
func TestNoDetachAfterShutdownBegan(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	g.Attached()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	detach(ctx, g)
	if n := a.count(); n != 0 {
		t.Fatalf("detach after shutdown armed %d timer(s), want none", n)
	}
	detach(context.Background(), g)
	if n := a.count(); n != 1 {
		t.Fatalf("detach while running armed %d timers, want 1", n)
	}
}

// frameStream is a session.Stream for one attach: Recv reads in until the test closes gone
// (the relay went away) or the attach's context ends, and every frame sent goes to out.
type frameStream struct {
	ctx  context.Context
	in   chan *pb.ServerFrame
	out  chan *pb.WorkerFrame
	gone chan struct{}
}

func newFrameStream() *frameStream {
	return &frameStream{in: make(chan *pb.ServerFrame, 4), out: make(chan *pb.WorkerFrame, 16), gone: make(chan struct{})}
}

func (f *frameStream) Send(fr *pb.WorkerFrame) error { f.out <- fr; return nil }

func (f *frameStream) Recv() (*pb.ServerFrame, error) {
	select {
	case fr := <-f.in:
		return fr, nil
	case <-f.gone:
		return nil, io.EOF
	case <-f.ctx.Done():
		return nil, f.ctx.Err()
	}
}

// terminal reads out until the terminal frame for reqID.
func terminal(out <-chan *pb.WorkerFrame, reqID uint64) *pb.WorkerFrame {
	for fr := range out {
		if fr.GetEnd().GetReqId() == reqID || fr.GetError().GetReqId() == reqID {
			return fr
		}
	}
	return nil
}

// countRunner counts the Execs that reach it.
type countRunner struct{ runs atomic.Int32 }

func (r *countRunner) Run(context.Context, wexec.Spec, wexec.Sink) (int32, error) {
	r.runs.Add(1)
	return 0, nil
}

// I1 (final review): Adopt is once per process, but serving is per attach. After an adopted
// attach ends, a re-attach whose relay sends no welcome (an old relay) gets its Exec refused
// not-attached, and the runner never sees it.
func TestReattachWithoutWelcomeServesNothing(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(a)
	p := &fakePool{}
	w := newWelcomeWatch(7*time.Second, a.after)
	r := &countRunner{}
	sess := session.New(session.Config{
		SandboxID: "sbx-1", OnWelcome: w.hook(onWelcome(p, g, true, false)), Serving: w.serving,
	}, r)
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	attach := func(i int, st *frameStream) <-chan error {
		done := make(chan error, 1)
		go func() {
			_, err, _ := serveOnce(context.Background(), token, w.attach(f.dial), w.serve(func(ctx context.Context, _ pb.SandboxWorker_AttachClient) error {
				st.ctx = f.stream(i)
				return sess.Serve(ctx, st)
			}))
			done <- err
		}()
		<-f.opened
		return done
	}
	execFrame := func(id uint64) *pb.ServerFrame {
		return &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: id, Command: "true"}}}
	}

	// First attach: welcomed, adopted, served.
	st1 := newFrameStream()
	done := attach(0, st1)
	st1.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true}}}
	st1.in <- execFrame(1)
	if fr := terminal(st1.out, 1); fr.GetEnd() == nil {
		t.Fatalf("exec on the welcomed attach = %v, want an End", fr)
	}
	if p.adoptCount() != 1 || r.runs.Load() != 1 {
		t.Fatalf("first attach: Adopt=%d runs=%d, want 1 and 1", p.adoptCount(), r.runs.Load())
	}
	close(st1.gone) // the relay goes away
	<-done

	// Second attach, to a relay that sends no welcome: its Exec is refused.
	st2 := newFrameStream()
	done = attach(1, st2)
	st2.in <- execFrame(2)
	fr := terminal(st2.out, 2)
	if fr.GetError().GetMessage() != session.NotAttachedMsg {
		t.Fatalf("exec on the unwelcomed re-attach = %v, want ExecError %q", fr, session.NotAttachedMsg)
	}
	if n := r.runs.Load(); n != 1 {
		t.Fatalf("runner reached %d times, want 1: the unwelcomed re-attach served an Exec", n)
	}
	close(st2.gone)
	<-done
}

// TestFenceStopsTheDialLoop (final review M4): the fence ends the attach open when it fires,
// and no later pass of the loop dials: a fenced worker never looks live to a relay again.
func TestFenceStopsTheDialLoop(t *testing.T) {
	r := newFenceRig(t)
	lf := newLateFence(r.ops("", true))
	f := &attachFake{opened: make(chan struct{}, 1)}
	token := func() (string, error) { return "t", nil }
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), token, lf.gate(f.dial), func(context.Context, pb.SandboxWorker_AttachClient) error {
			<-f.stream(0).Done()
			return f.stream(0).Err()
		})
		done <- err
	}()
	<-f.opened
	lf.fence(relayLost)
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("attach open at the fence ended with %v, want its context cancelled", err)
	}
	<-r.exited
	_, err, _ := serveOnce(context.Background(), token, lf.gate(f.dial), func(context.Context, pb.SandboxWorker_AttachClient) error {
		t.Fatal("served a stream after the fence")
		return nil
	})
	if !errors.Is(err, errFenced) {
		t.Fatalf("dial after the fence = %v, want errFenced", err)
	}
	f.mu.Lock()
	n := len(f.streams)
	f.mu.Unlock()
	if n != 1 {
		t.Fatalf("dialled %d times, want 1: the loop re-attached after the fence", n)
	}
}
