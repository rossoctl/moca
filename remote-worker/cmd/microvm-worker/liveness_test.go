package main

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"github.com/rossoctl/moca/remote-worker/internal/session"
)

// framesWelcome is a checked welcome from a relay that sends liveness frames every 5 s.
var framesWelcome = session.Welcome{EpochChecked: true, LivenessInterval: 5 * time.Second}

func livenessFrame() *pb.ServerFrame {
	return &pb.ServerFrame{Msg: &pb.ServerFrame_Liveness{Liveness: &pb.RelayLiveness{}}}
}

// liveSession is a session wired as main wires it in shared mode, on the liveness watch alone
// (the welcome watch is not under test), and one attach of it through serveOnce.
func liveSession(t *testing.T, w *livenessWatch, hook func(session.Welcome) error) (*frameStream, <-chan error) {
	t.Helper()
	sess := session.New(session.Config{
		SandboxID: "sbx-1", OnWelcome: w.hook(hook), Liveness: true, OnFrame: w.frame,
	}, &countRunner{})
	f := &attachFake{opened: make(chan struct{}, 1)}
	st := newFrameStream()
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), func() (string, error) { return "t", nil }, w.attach(f.dial),
			w.serve(func(ctx context.Context, _ pb.SandboxWorker_AttachClient) error {
				st.ctx = f.stream(0)
				return sess.Serve(ctx, st)
			}))
		done <- err
	}()
	<-f.opened
	return st, done
}

// After an accepted welcome with frames, every frame read, of any kind, re-arms the deadline;
// a timer replaced by a re-arm does nothing when it fires late; and the deadline passing with
// no frame ends the attach as errLivenessLost.
func TestLivenessFramesRearmTheWatch(t *testing.T) {
	a := &fakeAfter{armed: make(chan struct{}, 4)}
	w := newLivenessWatch(a.after)
	st, done := liveSession(t, w, func(session.Welcome) error { return nil })

	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true, LivenessIntervalMs: 5000}}}
	<-a.armed
	if d := a.timer(0).d; d != session.LivenessDeadline {
		t.Fatalf("the watch armed %v, want session.LivenessDeadline", d)
	}
	st.in <- livenessFrame()
	<-a.armed
	// Any frame is the relay's: an Exec re-arms it too.
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: 1, Command: "true"}}}
	<-a.armed
	if !a.timer(0).stoppedNow() || !a.timer(1).stoppedNow() || a.timer(2).stoppedNow() {
		t.Fatal("a frame did not replace the armed deadline with a fresh one")
	}
	a.fire(0) // a replaced timer whose Stop lost the race
	a.fire(1)
	if err := st.ctx.Err(); err != nil {
		t.Fatalf("a replaced liveness timer ended the attach: %v", err)
	}
	a.fire(2)
	if err := <-done; !errors.Is(err, errLivenessLost) {
		t.Fatalf("attach ended with %v, want errLivenessLost", err)
	}
	if n := a.count(); n != 3 {
		t.Fatalf("timers armed = %d, want 3: the welcome's and one per frame", n)
	}
}

// The deadline is armed only once the welcome hook returns: the hook runs Adopt inline on the
// receive loop, where no frame is read, so a deadline armed earlier would end every slow Adopt.
func TestNoLivenessDeadlineWhileTheWelcomeHookRuns(t *testing.T) {
	g, _ := guardOn(&fakeAfter{})
	p := &fakePool{adoptIn: make(chan struct{}, 1), adoptHold: make(chan struct{})}
	a := &fakeAfter{}
	w := newLivenessWatch(a.after)
	ended := make(chan struct{})
	w.attach(func(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
		context.AfterFunc(ctx, func() { close(ended) })
		return nil, nil
	})(context.Background())
	hook := w.hook(onWelcome(p, g, true, true))
	returned := make(chan error, 1)
	go func() { returned <- hook(framesWelcome) }()
	<-p.adoptIn
	w.frame() // nothing is armed yet, so nothing is re-armed
	if n := a.count(); n != 0 {
		t.Fatalf("%d liveness timer(s) armed while the welcome hook's Adopt runs, want none", n)
	}
	close(p.adoptHold)
	if err := <-returned; err != nil {
		t.Fatalf("welcome hook = %v", err)
	}
	if n := a.count(); n != 1 {
		t.Fatalf("liveness timers after the hook returned = %d, want 1", n)
	}
	a.fire(0)
	<-ended
}

// SH_RELAY_LIVENESS=1: a welcome without a usable interval (none, or fewer than three frames
// per deadline) is refused before Adopt, as an unchecked one is, and the stream ends; the loop
// re-dials. One with frames is adopted.
func TestRequiredLivenessRefusesARelayWithoutFrames(t *testing.T) {
	for _, iv := range []time.Duration{0, session.LivenessDeadline/3 + time.Millisecond} {
		g, _ := guardOn(&fakeAfter{})
		p := &fakePool{}
		err := onWelcome(p, g, true, true)(session.Welcome{EpochChecked: true, LivenessInterval: iv})
		if !errors.Is(err, errRelayNoLiveness) {
			t.Fatalf("required, interval %v: onWelcome = %v, want errRelayNoLiveness", iv, err)
		}
		if n := p.adoptCount(); n != 0 {
			t.Fatalf("required, interval %v: Adopt called %d time(s)", iv, n)
		}
	}
	g, _ := guardOn(&fakeAfter{})
	p := &fakePool{}
	if err := onWelcome(p, g, true, true)(session.Welcome{EpochChecked: true, LivenessInterval: session.LivenessDeadline / 3}); err != nil {
		t.Fatalf("required, interval deadline/3: onWelcome = %v, want nil", err)
	}
	if n := p.adoptCount(); n != 1 {
		t.Fatalf("required, with frames: Adopt called %d times, want 1", n)
	}

}

// The stream behind an older relay (a welcome with no interval) ends with errRelayNoLiveness
// when frames are required, and no deadline is armed.
func TestRequiredLivenessEndsTheStreamBehindAnOlderRelay(t *testing.T) {
	g, _ := guardOn(&fakeAfter{})
	p := &fakePool{}
	a := &fakeAfter{}
	st, done := liveSession(t, newLivenessWatch(a.after), onWelcome(p, g, true, true))
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true}}}
	if err := <-done; !errors.Is(err, errRelayNoLiveness) {
		t.Fatalf("attach ended with %v, want errRelayNoLiveness", err)
	}
	if n, adopts := a.count(), p.adoptCount(); n != 0 || adopts != 0 {
		t.Fatalf("behind an older relay: %d liveness timer(s), %d Adopt(s); want neither", n, adopts)
	}
}

// Frames not required: a welcome with no interval is served on the keepalive alone, and no
// deadline is armed, not even by later frames.
func TestUnrequiredLivenessServesWithoutFrames(t *testing.T) {
	g, _ := guardOn(&fakeAfter{})
	p := &fakePool{}
	a := &fakeAfter{}
	w := newLivenessWatch(a.after)
	st, done := liveSession(t, w, onWelcome(p, g, true, false))
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true}}}
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: 1, Command: "true"}}}
	if fr := terminal(st.out, 1); fr.GetEnd() == nil {
		t.Fatalf("exec on the welcomed attach = %v, want an End", fr)
	}
	if n, adopts := a.count(), p.adoptCount(); n != 0 || adopts != 1 {
		t.Fatalf("not required, no frames: %d liveness timer(s), %d Adopt(s); want 0 and 1", n, adopts)
	}
	close(st.gone)
	if err := <-done; errors.Is(err, errLivenessLost) {
		t.Fatalf("attach ended with %v, not by the liveness watch", err)
	}
}

func TestSharedConfigReadsRelayLiveness(t *testing.T) {
	for v, want := range map[string]bool{"": false, "0": false, "1": true} {
		cfg, err := poolConfig(baseEnv(map[string]string{"SH_RELAY_LIVENESS": v}))
		if err != nil {
			t.Fatal(err)
		}
		sh, err := sharedConfig(baseEnv(map[string]string{"SH_RELAY_LIVENESS": v}), &cfg)
		if err != nil || sh.RequireLiveness != want {
			t.Fatalf("SH_RELAY_LIVENESS=%q: RequireLiveness %v, err %v; want %v", v, sh.RequireLiveness, err, want)
		}
	}
	for _, bad := range []string{"2", "true", "yes", " 1"} {
		cfg, err := poolConfig(baseEnv(nil))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sharedConfig(baseEnv(map[string]string{"SH_RELAY_LIVENESS": bad}), &cfg); err == nil {
			t.Fatalf("SH_RELAY_LIVENESS=%q was accepted", bad)
		}
	}
}

// livenessTimers is the indices of a's timers armed for the liveness deadline.
func livenessTimers(a *fakeAfter) []int {
	var out []int
	for i := 0; i < a.count(); i++ {
		if a.timer(i).d == session.LivenessDeadline {
			out = append(out, i)
		}
	}
	return out
}

// served reads out in the background and says when the Exec reqID has ended: the attach served it.
func served(out <-chan *pb.WorkerFrame, reqID uint64) <-chan struct{} {
	c := make(chan struct{})
	go func() {
		if fr := terminal(out, reqID); fr.GetEnd() != nil {
			close(c)
		}
	}()
	return c
}

// wiredAttach is one attach through wireAttach, as main builds it for shared mode, on fakes.
func wiredAttach(t *testing.T, sh sharedSettings, p *fakePool, a *fakeAfter) (*frameStream, <-chan error) {
	t.Helper()
	g, _ := guardOn(&fakeAfter{})
	f := &attachFake{opened: make(chan struct{}, 1)}
	w := wireAttach(sh, p, g, newLateFence(fenceOps{after: a.after, exit: func(int) {}}), a.after, f.dial)
	sess := session.New(session.Config{
		SandboxID: "sbx-1", OnWelcome: w.onWelcome, Liveness: w.liveness, OnFrame: w.onFrame, Serving: w.serving,
	}, &countRunner{})
	st := newFrameStream()
	done := make(chan error, 1)
	go func() {
		_, err, _ := serveOnce(context.Background(), func() (string, error) { return "t", nil }, w.attach,
			w.serve(func(ctx context.Context, _ pb.SandboxWorker_AttachClient) error {
				st.ctx = f.stream(0)
				return sess.Serve(ctx, st)
			}))
		done <- err
	}()
	<-f.opened
	return st, done
}

func requiredShared() sharedSettings {
	return sharedSettings{Shared: true, WelcomeBound: defaultWelcomeBound, RequireLiveness: true}
}

// main's shared wiring, required: the Hello asks for frames, and a relay whose welcome offers
// none (an older relay) ends the stream with errRelayNoLiveness before Adopt and is never served.
func TestSharedWiringRequiredRefusesARelayWithoutFrames(t *testing.T) {
	p, a := &fakePool{}, &fakeAfter{}
	st, done := wiredAttach(t, requiredShared(), p, a)
	caps := (<-st.out).GetHello().GetCapabilities()
	if !slices.Contains(caps, session.LivenessCapability) || !slices.Contains(caps, session.WelcomeCapability) {
		t.Fatalf("shared Hello capabilities %v, want %s and %s", caps, session.LivenessCapability, session.WelcomeCapability)
	}
	ran := served(st.out, 1)
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true}}}
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: 1, Command: "true"}}}
	select {
	case err := <-done:
		if !errors.Is(err, errRelayNoLiveness) {
			t.Fatalf("attach behind a relay without frames ended with %v, want errRelayNoLiveness", err)
		}
	case <-ran:
		t.Fatal("a worker that requires frames served behind a relay that sends none")
	}
	if n := p.adoptCount(); n != 0 {
		t.Fatalf("Adopt called %d time(s) behind a relay without frames", n)
	}
}

// main's shared wiring, required, behind a relay with frames: the attach is served, the deadline
// is armed, and its expiry ends the attach as errLivenessLost.
func TestSharedWiringDetectsASilentRelay(t *testing.T) {
	p, a := &fakePool{}, &fakeAfter{}
	st, done := wiredAttach(t, requiredShared(), p, a)
	<-st.out // the Hello
	ran := served(st.out, 1)
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true, LivenessIntervalMs: 5000}}}
	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: 1, Command: "true"}}}
	<-ran
	live := livenessTimers(a)
	if len(live) == 0 {
		t.Fatal("no liveness deadline armed after a welcome with frames was accepted")
	}
	// The Exec after the welcome is a frame: it replaced the welcome's deadline with a fresh one.
	if len(live) != 2 || !a.timer(live[0]).stoppedNow() {
		t.Fatalf("liveness timers %v after the welcome and one frame, want two, the first stopped", live)
	}
	a.fire(live[1])
	if err := <-done; !errors.Is(err, errLivenessLost) {
		t.Fatalf("attach ended with %v, want errLivenessLost", err)
	}
}

// Across re-attaches: an attach ended by the deadline does not make the next one's normal end
// errLivenessLost; a normal end stops the armed deadline; and that stopped timer firing late,
// while the next attach's Adopt is held, neither arms anything nor marks the next attach ended.
func TestLivenessWatchAcrossReattaches(t *testing.T) {
	a := &fakeAfter{}
	g, _ := guardOn(&fakeAfter{})
	p := &fakePool{}
	w := newLivenessWatch(a.after)
	hook := w.hook(onWelcome(p, g, true, true))
	f := &attachFake{opened: make(chan struct{}, 1)}
	attach := func(i int) (*frameStream, <-chan error) {
		sess := session.New(session.Config{SandboxID: "sbx-1", OnWelcome: hook, Liveness: true, OnFrame: w.frame}, &countRunner{})
		st := newFrameStream()
		done := make(chan error, 1)
		go func() {
			_, err, _ := serveOnce(context.Background(), func() (string, error) { return "t", nil }, w.attach(f.dial),
				w.serve(func(ctx context.Context, _ pb.SandboxWorker_AttachClient) error {
					st.ctx = f.stream(i)
					return sess.Serve(ctx, st)
				}))
			done <- err
		}()
		<-f.opened
		<-st.out // the Hello
		return st, done
	}
	welcome := &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true, LivenessIntervalMs: 5000}}}
	exec := func(st *frameStream, id uint64) {
		ran := served(st.out, id)
		st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Exec{Exec: &pb.Exec{ReqId: id, Command: "true"}}}
		<-ran
	}

	// 1: ended by the deadline.
	st, done := attach(0)
	st.in <- welcome
	exec(st, 1)
	a.fire(a.count() - 1)
	if err := <-done; !errors.Is(err, errLivenessLost) {
		t.Fatalf("attach 1 ended with %v, want errLivenessLost", err)
	}

	// 2: armed, then a normal end.
	st, done = attach(1)
	st.in <- welcome
	exec(st, 2)
	last := a.count() - 1
	close(st.gone)
	if err := <-done; errors.Is(err, errLivenessLost) {
		t.Fatalf("attach 2's normal end reported %v", err)
	}
	if !a.timer(last).stoppedNow() {
		t.Fatal("attach 2's deadline is still armed after its stream ended")
	}

	// 3: attach 2's stopped timer fires late while attach 3's Adopt is held.
	p.adoptIn, p.adoptHold = make(chan struct{}, 1), make(chan struct{})
	st, done = attach(2)
	n := a.count()
	st.in <- welcome
	<-p.adoptIn
	a.fire(last)
	if got := a.count(); got != n {
		t.Fatalf("%d timer(s) armed while attach 3's welcome hook runs, want none", got-n)
	}
	close(p.adoptHold)
	exec(st, 3)
	close(st.gone)
	if err := <-done; errors.Is(err, errLivenessLost) {
		t.Fatalf("attach 3's normal end reported %v after the previous attach's stopped timer fired", err)
	}
}

// A re-attach drops the previous attach's deadline even if nothing stopped it, so a frame on the
// new stream re-arms nothing until its own welcome is accepted.
func TestReattachDropsThePreviousDeadline(t *testing.T) {
	a := &fakeAfter{}
	w := newLivenessWatch(a.after)
	dial := func(context.Context) (pb.SandboxWorker_AttachClient, error) { return nil, nil }
	if _, err := w.attach(dial)(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := w.hook(func(session.Welcome) error { return nil })(framesWelcome); err != nil {
		t.Fatal(err)
	}
	if _, err := w.attach(dial)(context.Background()); err != nil {
		t.Fatal(err)
	}
	w.frame()
	if !a.timer(0).stoppedNow() || a.count() != 1 {
		t.Fatalf("after a re-attach: first deadline stopped %v, timers %d; want stopped and no re-arm",
			a.timer(0).stoppedNow(), a.count())
	}
}
