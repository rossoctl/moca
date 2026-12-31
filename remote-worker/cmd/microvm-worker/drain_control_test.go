package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/testwait"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// The maintenance drain's control route (host failover §6.5, plan 4c D4): POST and DELETE
// /drain, and the close step that alone may answer drained.

// drainFake is the pool's side of the drain: Drain answers st, and Kill and Close are recorded.
type drainFake struct {
	mu        sync.Mutex
	st        vmpool.DrainStatus
	graces    []time.Duration
	undo      bool
	undos     int
	calls     []string
	closeErr  error
	closeHold chan struct{} // nil: Close returns at once
}

func (f *drainFake) Drain(grace time.Duration) vmpool.DrainStatus {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.graces = append(f.graces, grace)
	return f.st
}

func (f *drainFake) UndoDrain() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.undos++
	return f.undo
}

func (f *drainFake) Kill() int { f.record("kill"); return 1 }

func (f *drainFake) Close() error {
	f.record("close")
	if f.closeHold != nil {
		<-f.closeHold
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closeErr
}

func (f *drainFake) record(c string) { f.mu.Lock(); f.calls = append(f.calls, c); f.mu.Unlock() }

func (f *drainFake) callList() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

var drainedStatus = vmpool.DrainStatus{State: vmpool.DrainStateDrained, LeasesEnded: 2, LeasesLeftOpen: 1, ExecsCut: 3}

const drainedBody = `{"state":"drained","leasesEnded":2,"leasesLeftOpen":1,"execsCut":3}` + "\n"

// drainRig is a drainer over a drainFake with every check passing, on fake timers, its doubt
// recorded in lost.
type drainRig struct {
	p       *drainFake
	a       *fakeAfter
	lost    chan string
	healthy atomic.Bool
	gate    atomic.Bool
	fenced  atomic.Bool
	frozen  chan struct{}
	synced  chan string
	d       *maintDrainer
}

func newDrainRig(t *testing.T, st vmpool.DrainStatus) *drainRig {
	r := &drainRig{p: &drainFake{st: st}, a: &fakeAfter{armed: make(chan struct{}, 16)},
		lost: make(chan string, 4), frozen: make(chan struct{}), synced: make(chan string, 4)}
	r.healthy.Store(true)
	r.gate.Store(true)
	prev := syncfs
	syncfs = func(root string) error { r.synced <- root; return nil }
	t.Cleanup(func() { syncfs = prev })
	r.d = newMaintDrainer(r.p, drainOps{
		root:     "/srv/cx/workspaces/w1",
		lost:     func(reason string) { r.lost <- reason },
		healthy:  r.healthy.Load,
		gateOpen: r.gate.Load,
		fenced:   r.fenced.Load,
		frozen:   r.frozen,
		after:    r.a.after,
	})
	return r
}

func (r *drainRig) mux() http.Handler {
	return controlMux(func() vmpool.DrainAnswer { return vmpool.DrainAnswer{Drained: true} }, r.d)
}

func drainReq(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, "http://localhost"+path, strings.NewReader(body)))
	return rec
}

func TestDrainRouteAnswersDrainingWithItsCounts(t *testing.T) {
	since := time.Unix(1_790_000_000, 0)
	r := newDrainRig(t, vmpool.DrainStatus{State: vmpool.DrainStateDraining, Since: since, InFlight: 2, LeaseVMs: 1})
	rec := drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":300}`)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status %d, Content-Type %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	want := `{"state":"draining","since":` + strconv.FormatInt(since.Unix(), 10) + `,"inFlight":2,"leaseVMs":1}` + "\n"
	if got := rec.Body.String(); got != want {
		t.Fatalf("body = %q, want %q", got, want)
	}
	if !slices.Equal(r.p.graces, []time.Duration{300 * time.Second}) {
		t.Fatalf("graces = %v, want 300s", r.p.graces)
	}
	if got := r.p.callList(); len(got) != 0 {
		t.Fatalf("calls = %q while the pool drains, want none", got)
	}
}

// Once the pool's part is done, the close step kills, closes, syncs the root and reads the checks;
// only then is drained answered, with the pool's counts. A repeat answers the same, closing once.
func TestDrainRouteAnswersDrainedOnlyAfterTheClose(t *testing.T) {
	r := newDrainRig(t, drainedStatus)
	if got := drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String(); got != drainedBody {
		t.Fatalf("body = %q, want %q", got, drainedBody)
	}
	if root := testwait.Recv(t, r.synced, "the syncfs"); root != "/srv/cx/workspaces/w1" {
		t.Fatalf("syncfs(%q), want the shared root", root)
	}
	if got := drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":60}`).Body.String(); got != drainedBody {
		t.Fatalf("a repeat: body = %q, want %q", got, drainedBody)
	}
	if got := r.p.callList(); !slices.Equal(got, []string{"kill", "close"}) {
		t.Fatalf("calls = %q, want one kill then one close", got)
	}
	select {
	case reason := <-r.lost:
		t.Fatalf("a clean drain called StorageLost(%q)", reason)
	default:
	}
}

func TestDrainRouteRefusesABadBody(t *testing.T) {
	r := newDrainRig(t, drainedStatus)
	for _, body := range []string{"", "{}", `{"graceSeconds":-1}`, `{"graceSeconds":3601}`, `{"graceSeconds":1.5}`,
		`{"graceSeconds":"300"}`, "x"} {
		if rec := drainReq(r.mux(), http.MethodPost, "/drain", body); rec.Code != http.StatusBadRequest {
			t.Errorf("body %q: status %d, want 400", body, rec.Code)
		}
	}
	if len(r.p.graces) != 0 {
		t.Fatalf("Drain called %d time(s) for refused bodies", len(r.p.graces))
	}
	if rec := drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":3600}`); rec.Code != http.StatusOK {
		t.Fatalf("graceSeconds 3600: status %d, want 200", rec.Code)
	}
}

func TestDrainRouteMethodsAndPaths(t *testing.T) {
	r := newDrainRig(t, drainedStatus)
	rec := drainReq(r.mux(), http.MethodGet, "/drain", "")
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != "POST, DELETE" {
		t.Fatalf("GET /drain: status %d Allow %q, want 405 Allow: POST, DELETE", rec.Code, rec.Header().Get("Allow"))
	}
	for _, p := range []string{"/drain/x", "/drains", "/"} {
		if rec := drainReq(r.mux(), http.MethodPost, p, `{"graceSeconds":1}`); rec.Code != http.StatusNotFound {
			t.Errorf("POST %s: status %d, want 404", p, rec.Code)
		}
	}
	if rec := drainReq(r.mux(), http.MethodPost, "/drain-if-idle", ""); rec.Body.String() != `{"drained":true}`+"\n" {
		t.Fatalf("drain-if-idle beside it: %q", rec.Body.String())
	}
	if len(r.p.graces) != 0 {
		t.Fatalf("Drain called for refused requests: %v", r.p.graces)
	}
}

// DELETE /drain on a worker whose fence has fired answers `fencing` and asks the pool nothing: the
// agent's lost-drain sweep must not read a fence's closed pool as a drain with no drain file and
// stop the worker mid-fence (rossoctl/moca#1471).
func TestDrainRouteUndoFencing(t *testing.T) {
	r := newDrainRig(t, vmpool.DrainStatus{State: vmpool.DrainStateDraining})
	r.fenced.Store(true)
	if got := drainReq(r.mux(), http.MethodDelete, "/drain", "").Body.String(); got != `{"undone":false,"state":"fencing"}`+"\n" {
		t.Fatalf("undo during a fence: %q", got)
	}
	if r.p.undos != 0 {
		t.Fatal("undo during a fence asked the pool")
	}
}

// DELETE /drain undoes the drain while the close has not begun, answering what the pool did; after
// the close it answers false with the state, and asks the pool nothing.
func TestDrainRouteUndo(t *testing.T) {
	r := newDrainRig(t, vmpool.DrainStatus{State: vmpool.DrainStateDraining})
	r.p.undo = true
	if got := drainReq(r.mux(), http.MethodDelete, "/drain", "").Body.String(); got != `{"undone":true}`+"\n" {
		t.Fatalf("undo before the close: %q", got)
	}
	r.p.undo = false // the pool's lease ends have begun
	if got := drainReq(r.mux(), http.MethodDelete, "/drain", "").Body.String(); got != `{"undone":false,"state":"draining"}`+"\n" {
		t.Fatalf("undo once the lease ends began: %q", got)
	}
	r.p.st = drainedStatus
	drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":0}`)
	undos := r.p.undos
	if got := drainReq(r.mux(), http.MethodDelete, "/drain", "").Body.String(); got != `{"undone":false,"state":"drained"}`+"\n" {
		t.Fatalf("undo after the close: %q", got)
	}
	if r.p.undos != undos {
		t.Fatal("undo after the close asked the pool")
	}
}

// waitBound waits for the nth fenceCloseBound timer (0-based) to be armed, and returns its index.
func waitBound(t *testing.T, a *fakeAfter, n int) int {
	t.Helper()
	for {
		a.mu.Lock()
		seen := 0
		for i, tm := range a.timers {
			if tm.d == fenceCloseBound {
				if seen == n {
					a.mu.Unlock()
					return i
				}
				seen++
			}
		}
		a.mu.Unlock()
		testwait.Recv(t, a.armed, "a timer")
	}
}

// Every storage doubt in the close step is the guard's StorageLost, never a drained answer: the
// Close or the syncfs past fenceCloseBound, a Close or syncfs error, a freeze, a storage loss
// latched, the fence fired, or the host's gate closed after the flush.
func TestDrainCloseStepDoubtIsAFenceNeverDrained(t *testing.T) {
	for _, tc := range []struct {
		name string
		set  func(*testing.T, *drainRig) (hold chan struct{})
		fire int // the bound to fire, -1 none
		want string
	}{
		{"Close past its bound", func(_ *testing.T, r *drainRig) chan struct{} {
			r.p.closeHold = make(chan struct{})
			return r.p.closeHold
		}, 0, "closing the pool did not finish"},
		{"Close errs", func(_ *testing.T, r *drainRig) chan struct{} {
			r.p.closeErr = errors.New("destroy failed")
			return nil
		}, -1, "closing the pool: destroy failed"},
		{"syncfs past its bound", func(_ *testing.T, r *drainRig) chan struct{} {
			hold := make(chan struct{})
			syncfs = func(string) error { <-hold; return nil }
			return hold
		}, 1, "syncfs of /srv/cx/workspaces/w1 did not finish"},
		{"syncfs errs", func(_ *testing.T, r *drainRig) chan struct{} {
			syncfs = func(string) error { return errors.New("EIO") }
			return nil
		}, -1, "syncfs of /srv/cx/workspaces/w1: EIO"},
		{"frozen", func(_ *testing.T, r *drainRig) chan struct{} { close(r.frozen); return nil }, -1, "frozen"},
		{"storage lost meanwhile", func(_ *testing.T, r *drainRig) chan struct{} { r.healthy.Store(false); return nil }, -1,
			"storage was lost"},
		{"fenced meanwhile", func(_ *testing.T, r *drainRig) chan struct{} { r.fenced.Store(true); return nil }, -1,
			"self-fence began"},
		{"the gate closed after the flush", func(_ *testing.T, r *drainRig) chan struct{} {
			syncfs = func(string) error { r.gate.Store(false); return nil } // a peer's cut during the flush
			return nil
		}, -1, "gate closed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newDrainRig(t, drainedStatus)
			if hold := tc.set(t, r); hold != nil {
				defer close(hold)
			}
			answer := make(chan string, 1)
			go func() { answer <- drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String() }()
			if tc.fire >= 0 {
				r.a.fire(waitBound(t, r.a, tc.fire))
			}
			reason := testwait.Recv(t, r.lost, "StorageLost")
			if !strings.HasPrefix(reason, "maintenance drain: ") || !strings.Contains(reason, tc.want) {
				t.Fatalf("StorageLost(%q), want the drain's %q", reason, tc.want)
			}
			if got := testwait.Recv(t, answer, "the answer"); !strings.HasPrefix(got, `{"state":"draining"`) {
				t.Fatalf("answer = %q, want draining, never drained", got)
			}
			if got := drainReq(r.mux(), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String(); !strings.HasPrefix(got, `{"state":"draining"`) {
				t.Fatalf("a repeat after the doubt = %q, want draining", got)
			}
		})
	}
}

// Wired as main wires it: a freeze mid-drain, found when the close step reads the guard, is the
// guard's frozen fence (exit 76 with a frozen reason), and the answer is never drained.
func TestDrainFreezeMidDrainIsTheFrozenFence(t *testing.T) {
	r, g, lf, clk, _ := freezeWired(t)
	p := &drainFake{st: drainedStatus}
	d := maintDrainerFor(p, g, lf, "/srv/cx/workspaces/w1", r.a.after)
	clk.advance(time.Minute) // frozen and thawed since the watch's last tick
	got := drainReq(controlMux(nil, d), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String()
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.HasPrefix(reason, "frozen: ") || !strings.Contains(reason, "maintenance drain") {
		t.Fatalf("request reason %q, want a frozen fence found at the drain's check", reason)
	}
	if !strings.HasPrefix(got, `{"state":"draining"`) {
		t.Fatalf("answer = %q, want draining", got)
	}
}

// Wired as main wires it, the drain's doubt is the guard's StorageLost itself (never shutdownGate's,
// which logs a loss away once a SIGTERM's shutdown has begun): a failed syncfs fences, exit 76.
func TestDrainDoubtIsTheGuardsFence(t *testing.T) {
	r := newFenceRig(t)
	lf := newLateFence(r.ops("/srv/cx/workspaces/w1", true))
	lf.setPool(r.p)
	g := selffence.New(selffence.Config{AfterFunc: r.a.after}, lf.fence)
	armGuard(lf, g)
	syncfs = func(string) error { return errors.New("EIO") }
	d := maintDrainerFor(&drainFake{st: drainedStatus}, g, lf, "/srv/cx/workspaces/w1", r.a.after)
	if got := drainReq(controlMux(nil, d), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String(); !strings.HasPrefix(got, `{"state":"draining"`) {
		t.Fatalf("answer = %q, want draining", got)
	}
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "maintenance drain: syncfs of /srv/cx/workspaces/w1: EIO") {
		t.Fatalf("request reason %q, want the drain's syncfs", reason)
	}
}

// wiredDrain is a drainer wired as main wires it, on a fence rig's lateFence and guard.
func wiredDrain(t *testing.T) (*fenceRig, *selffence.Guard, *maintDrainer) {
	r := newFenceRig(t)
	lf := newLateFence(r.ops("/srv/cx/workspaces/w1", true))
	lf.setPool(r.p)
	g := selffence.New(selffence.Config{AfterFunc: r.a.after}, lf.fence)
	armGuard(lf, g)
	return r, g, maintDrainerFor(&drainFake{st: drainedStatus}, g, lf, "/srv/cx/workspaces/w1", r.a.after)
}

// Wired: the host's gate closed during the syncfs (a peer's cut) is read after the flush, as the
// fence does: never drained, and the fence's exit 76.
func TestDrainGateClosedDuringTheSyncfsIsAFence(t *testing.T) {
	r, _, d := wiredDrain(t)
	syncfs = func(string) error { r.gate.Store(false); return nil }
	if got := drainReq(controlMux(nil, d), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String(); !strings.HasPrefix(got, `{"state":"draining"`) {
		t.Fatalf("answer = %q, want draining, never drained", got)
	}
	if c := testwait.Recv(t, r.exited, "the fence's exit"); c != fenceRecoverExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceRecoverExitCode)
	}
	if reason := <-r.reasons; !strings.Contains(reason, "maintenance drain: the host's shared-root gate closed") {
		t.Fatalf("request reason %q, want the drain's gate check", reason)
	}
}

// Wired: a relay-loss fence (exit 75) that fired during the drain leaves it never drained.
func TestDrainAfterARelayLossFenceIsNeverDrained(t *testing.T) {
	r, g, d := wiredDrain(t)
	g.Attached()
	g.Detached() // arms the relay-loss timer, the rig's first
	r.a.fire(0)
	if c := testwait.Recv(t, r.exited, "the relay-loss fence's exit"); c != fenceExitCode {
		t.Fatalf("exit(%d), want %d", c, fenceExitCode)
	}
	if got := drainReq(controlMux(nil, d), http.MethodPost, "/drain", `{"graceSeconds":0}`).Body.String(); !strings.HasPrefix(got, `{"state":"draining"`) {
		t.Fatalf("answer after a relay-loss fence = %q, want draining, never drained", got)
	}
}
