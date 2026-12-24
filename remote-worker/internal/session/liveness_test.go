package session_test

import (
	"slices"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"github.com/rossoctl/moca/remote-worker/internal/session"
)

// Config.OnFrame is called for every ServerFrame read, whatever its kind, and before it is
// dispatched: the liveness watch re-arms on any frame, not only on RelayLiveness.
func TestOnFrameIsCalledForEveryFrameKind(t *testing.T) {
	st := newFakeStream()
	var frames atomic.Int32
	cfg := testConfig()
	cfg.OnFrame = func() { frames.Add(1); session.Changed() }
	cfg.OnWelcome = func(session.Welcome) error { return nil }
	s := session.New(cfg, &gatedRunner{})
	serve(t, s, st)

	push := []func(){
		func() { st.in <- welcomeFrame(true) },
		func() { st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Liveness{Liveness: &pb.RelayLiveness{}}} },
		func() { st.exec(&pb.Exec{ReqId: 1, Command: "true"}) },
		func() { st.abort(1) },
		func() {
			st.leaseControl(&pb.LeaseControlFrame{CtlId: 2, WorkspaceKey: "leaf-a", Op: pb.LeaseOp_LEASE_OP_STATUS})
		},
		func() { st.keepalive("leaf-a") },
		func() { st.hint("leaf-a", nil) },
		func() { st.release(&pb.ReleaseFrame{CtlId: 3, WorkspaceKey: "leaf-a"}) },
		// A frame of a kind this worker does not know is still a frame from the relay.
		func() { st.in <- &pb.ServerFrame{} },
	}
	for i, p := range push {
		p()
		want := int32(i + 1)
		waitFor(t, "OnFrame for the frame just pushed", func() bool { return frames.Load() == want })
	}
}

// The welcome hook gets the relay's interval, 0 when it sends none.
func TestWelcomeHookGetsTheLivenessInterval(t *testing.T) {
	st := newFakeStream()
	got := make(chan session.Welcome, 2)
	cfg := testConfig()
	cfg.OnWelcome = func(w session.Welcome) error { got <- w; return nil }
	s := session.New(cfg, &scriptedRunner{})
	serve(t, s, st)

	st.in <- &pb.ServerFrame{Msg: &pb.ServerFrame_Welcome{Welcome: &pb.Welcome{EpochChecked: true, LivenessIntervalMs: 5000}}}
	if w := <-got; w != (session.Welcome{EpochChecked: true, LivenessInterval: 5 * time.Second}) {
		t.Fatalf("OnWelcome(%+v), want epoch checked and a 5s interval", w)
	}
	st.in <- welcomeFrame(false)
	if w := <-got; w != (session.Welcome{}) {
		t.Fatalf("OnWelcome(%+v), want the zero Welcome for an unchecked welcome with no interval", w)
	}
}

// sbx:relay-liveness-v1 is advertised only with Config.Liveness, once, and with the welcome
// capability the relay requires beside it; without Liveness the Hello is unchanged.
func TestHelloAdvertisesLivenessOnlyWhenAsked(t *testing.T) {
	hello := func(t *testing.T, cfg session.Config) []string {
		st := newFakeStream()
		serve(t, session.New(cfg, &scriptedRunner{}), st)
		waitFor(t, "hello", func() bool { return len(st.sent()) >= 1 })
		return st.sent()[0].GetHello().GetCapabilities()
	}
	count := func(caps []string, c string) int {
		n := 0
		for _, x := range caps {
			if x == c {
				n++
			}
		}
		return n
	}

	cfg := testConfig()
	cfg.OnWelcome = func(session.Welcome) error { return nil }
	if caps := hello(t, cfg); slices.Contains(caps, session.LivenessCapability) {
		t.Errorf("capabilities without Config.Liveness = %v, want no %s", caps, session.LivenessCapability)
	}

	cfg.Liveness = true
	caps := hello(t, cfg)
	if count(caps, session.LivenessCapability) != 1 || count(caps, session.WelcomeCapability) != 1 {
		t.Errorf("capabilities with Config.Liveness = %v, want %s and %s once each",
			caps, session.LivenessCapability, session.WelcomeCapability)
	}
	// Listed by the caller too: advertised once, and the caller's slice is left alone.
	cfg.Capabilities = []string{"bash", session.LivenessCapability}
	if caps := hello(t, cfg); count(caps, session.LivenessCapability) != 1 {
		t.Errorf("capabilities with Config.Liveness and the caller's own = %v, want %s once", caps, session.LivenessCapability)
	}
	if len(cfg.Capabilities) != 2 || cfg.Capabilities[0] != "bash" {
		t.Errorf("caller's Capabilities changed to %v", cfg.Capabilities)
	}
	if session.LivenessCapability != "sbx:relay-liveness-v1" {
		t.Errorf("LivenessCapability = %q, want the relay's sbx:relay-liveness-v1", session.LivenessCapability)
	}
}
