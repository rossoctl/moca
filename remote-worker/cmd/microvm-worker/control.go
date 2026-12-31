package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

// The control socket is the template host agent's one call into the worker (template
// auto-install spec §7.3): before it stops the worker to install a template, it asks
// POST /drain-if-idle over the unix socket SH_CONTROL_SOCKET names
// (/run/sbx/workers/<id>/control.sock, mode 0600, under a RuntimeDirectory only root can open).
// Unset -- every install until the host agent's step sets it -- there is no listener at all.
//
// The wire, which the agent parses from bash:
//
//	curl -fsS --max-time 5 --unix-socket "/run/sbx/workers/$w/control.sock" \
//	  -X POST http://localhost/drain-if-idle
//
// answers 200, application/json, one line: {"drained":true}, or
// {"drained":false,"inFlight":<int>,"leaseVMs":<int>} with both counts always present. No
// answer at all is treated as busy by the agent.
//
// The maintenance drain (host failover §6.5, plan 4c D4) is the agent's second call, for a build
// the control plane is moving to another host:
//
//	curl -fsS --max-time 5 --unix-socket "/run/sbx/workers/$w/control.sock" \
//	  -X POST -d '{"graceSeconds":N}' http://localhost/drain
//
// starts it (N a whole number, 0 to 3600) or reports it, and answers 200 with one of
// {"state":"draining","since":<epoch s>,"inFlight":<int>,"leaseVMs":<int>} or
// {"state":"drained","leasesEnded":<int>,"leasesLeftOpen":<int>,"execsCut":<int>}. A repeat never
// restarts the grace. drained means the pool closed with every VM destroyed and the shared root
// synced, with storage healthy throughout: any doubt is a fence (exit 76), and never drained.
// -X DELETE undoes it while the close has not begun: {"undone":true}; after,
// {"undone":false,"state":"draining"|"drained"}, and once a self-fence has fired
// {"undone":false,"state":"fencing"}. A body that is not that JSON is 400.

// controlSocketEnv names the control socket. Opt-in: not derived from SANDBOX_ID.
const controlSocketEnv = "SH_CONTROL_SOCKET"

// controlSocketPath is SH_CONTROL_SOCKET: "" when unset; an error for a value that is not an
// absolute path ending in .sock (the worker's posture for RELAY_TLS: a value the operator meant
// and that cannot be honoured stops the unit).
func controlSocketPath(get func(string) string) (string, error) {
	v := get(controlSocketEnv)
	if v == "" {
		return "", nil
	}
	if !filepath.IsAbs(v) || !strings.HasSuffix(v, ".sock") {
		return "", fmt.Errorf("%s=%q must be an absolute path ending in .sock", controlSocketEnv, v)
	}
	return filepath.Clean(v), nil
}

// listenControl binds path. The parent must exist, be a real directory (not a symlink), be
// owned by root or the worker's euid, and have no group/other bits, so nothing but its owner
// can reach the socket in the instant between bind and chmod. A socket already there is a
// crashed run's and is removed first -- unless something still answers on it; anything else
// there is refused, never deleted. The socket is chmod 0600.
func listenControl(path string) (net.Listener, error) {
	parent := filepath.Dir(path)
	fi, err := os.Lstat(parent)
	if err != nil {
		return nil, fmt.Errorf("control socket directory: %w", err)
	}
	if err := checkControlDir(parent, fi, os.Geteuid()); err != nil {
		return nil, err
	}
	switch old, err := os.Lstat(path); {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return nil, fmt.Errorf("control socket %s: %w", path, err)
	case old.Mode()&os.ModeSocket == 0:
		return nil, fmt.Errorf("control socket %s exists and is not a socket (%v); refusing to replace it", path, old.Mode().Type())
	default:
		if c, dErr := net.DialTimeout("unix", path, time.Second); dErr == nil {
			_ = c.Close()
			return nil, fmt.Errorf("control socket %s is served by another process", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, fmt.Errorf("remove stale control socket %s: %w", path, err)
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, fmt.Errorf("control socket: %w", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		_ = l.Close()
		return nil, fmt.Errorf("control socket %s: %w", path, err)
	}
	return l, nil
}

// drainWire is the busy answer's wire shape: both counts, no omitempty, so the agent always
// finds them. The drained answer is drainedWire, with no counts at all.
type drainWire struct {
	Drained  bool `json:"drained"`
	InFlight int  `json:"inFlight"`
	LeaseVMs int  `json:"leaseVMs"`
}

type drainedWire struct {
	Drained bool `json:"drained"`
}

// controlMux serves POST /drain-if-idle and, with md set, POST and DELETE /drain: any other
// method is 405 with Allow, any other path 404.
func controlMux(drain func() vmpool.DrainAnswer, md *maintDrainer) *http.ServeMux {
	mux := http.NewServeMux()
	if md != nil {
		mux.HandleFunc("/drain", md.serveHTTP)
	}
	mux.HandleFunc("/drain-if-idle", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		a := drain()
		var out any = drainWire{Drained: false, InFlight: a.InFlight, LeaseVMs: a.LeaseVMs}
		if a.Drained {
			out = drainedWire{Drained: true}
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(out); err != nil {
			log.Printf("microvm-worker: control socket: encode failed: %v", err)
		}
	})
	return mux
}

// checkControlDir is listenControl's check of the socket's parent, fi from Lstat: a directory,
// not a symlink, owned by root or euid, mode with no group/other bits.
func checkControlDir(parent string, fi fs.FileInfo, euid int) error {
	if fi.Mode()&fs.ModeSymlink != 0 {
		return fmt.Errorf("control socket directory %s is a symlink; refusing it", parent)
	}
	if !fi.IsDir() {
		return fmt.Errorf("control socket directory %s is not a directory", parent)
	}
	uid, ok := fileOwner(fi)
	if !ok {
		return fmt.Errorf("control socket directory %s: owner unknown on this platform", parent)
	}
	if uid != 0 && uid != euid {
		return fmt.Errorf("control socket directory %s is owned by uid %d; it must be root's or this worker's (uid %d)", parent, uid, euid)
	}
	if perm := fi.Mode().Perm(); perm&0o077 != 0 {
		return fmt.Errorf("control socket directory %s has mode %04o; it must be open to its owner only (0700)", parent, perm)
	}
	return nil
}

// controlServer is the control socket's server. Every phase has a deadline, so a client that
// connects and stalls (or never reads its answer) cannot pin a connection: the one caller,
// curl --max-time 5, needs well under these.
func controlServer(drain func() vmpool.DrainAnswer, md *maintDrainer) *http.Server {
	return &http.Server{
		Handler:           controlMux(drain, md),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       5 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       10 * time.Second,
	}
}

// serveControl listens on path and serves controlMux over it until the returned stop is called,
// which closes the server and removes the socket file.
func serveControl(path string, drain func() vmpool.DrainAnswer, md *maintDrainer) (stop func(), err error) {
	l, err := listenControl(path)
	if err != nil {
		return nil, err
	}
	srv := controlServer(drain, md)
	go func() {
		if err := srv.Serve(l); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("microvm-worker: control socket %s: %v", path, err)
		}
	}()
	log.Printf("microvm-worker: control socket listening on %s", path)
	return func() {
		_ = srv.Close()
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			log.Printf("microvm-worker: remove control socket %s: %v", path, err)
		}
	}, nil
}

// drainGraceMax is the largest graceSeconds POST /drain takes: the control plane's
// DRAIN_GRACE_MAX_S.
const drainGraceMax = 3600

// drainAnswerWait is how long POST /drain waits for a close step under way to end before it
// answers draining, so an idle worker answers drained to the agent's first ask. Below the agent's
// curl --max-time 5, and the server's WriteTimeout.
const drainAnswerWait = 3 * time.Second

// maintPool is the part of the pool the maintenance drain drives.
type maintPool interface {
	Drain(grace time.Duration) vmpool.DrainStatus
	UndoDrain() bool
	Kill() int
	Close() error
}

// drainOps is what the drain's close step acts on besides the pool: seams for the tests.
type drainOps struct {
	root string // the shared root, synced; "" (unshared) skips the syncfs
	// lost is the guard's StorageLost, called directly: a drain runs before any signal, so its
	// doubt is never shutdownGate's to log away, and it ends in the fence's exit 76.
	lost func(reason string)
	// healthy (the guard's Healthy: no storage loss latched, no freeze), gateOpen (the host's
	// gate) and fenced (the fence has fired) are read after the flush, nil = true, true, false.
	healthy, gateOpen, fenced func() bool
	frozen                    <-chan struct{} // the freeze watch's, nil = never
	after                     func(time.Duration, func()) selffence.Timer
	answerWait                time.Duration
}

// maintDrainer serves /drain. The pool's Drain refuses, waits, cuts and ends the leases; once it
// reports its part drained, the close step kills what still runs, closes the pool and syncs the
// shared root, each under fenceCloseBound, then reads the guard and the gate. Only when every
// step returned cleanly and nothing is in doubt is drained answered.
type maintDrainer struct {
	pool maintPool
	o    drainOps

	mu      sync.Mutex
	closing bool          // the close step has begun: no undo
	closed  chan struct{} // closed when it has ended
	ok      bool          // it ended with nothing in doubt
	final   vmpool.DrainStatus
}

func newMaintDrainer(pool maintPool, o drainOps) *maintDrainer {
	if o.answerWait == 0 {
		o.answerWait = drainAnswerWait
	}
	return &maintDrainer{pool: pool, o: o}
}

// maintDrainerFor is the drainer as main wires it: unshared, the pool's close alone (the guard
// never fences there); shared, the root's syncfs, the guard's StorageLost for any doubt, and the
// fence's own checks (lateFence.drainChecks).
func maintDrainerFor(pool maintPool, g *selffence.Guard, lf *lateFence, root string,
	after func(time.Duration, func()) selffence.Timer) *maintDrainer {
	o := drainOps{lost: g.StorageLost, healthy: g.Healthy, after: after}
	if lf != nil {
		o.root = root
		o.healthy, o.gateOpen, o.fenced, o.frozen = lf.drainChecks()
	}
	return newMaintDrainer(pool, o)
}

type drainingWire struct {
	State    string `json:"state"`
	Since    int64  `json:"since"`
	InFlight int    `json:"inFlight"`
	LeaseVMs int    `json:"leaseVMs"`
}

type maintDrainedWire struct {
	State          string `json:"state"`
	LeasesEnded    int    `json:"leasesEnded"`
	LeasesLeftOpen int    `json:"leasesLeftOpen"`
	ExecsCut       int    `json:"execsCut"`
}

type undoWire struct {
	Undone bool   `json:"undone"`
	State  string `json:"state,omitempty"`
}

func (d *maintDrainer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	var out any
	switch r.Method {
	case http.MethodPost:
		grace, err := drainGrace(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		out = d.drain(grace)
	case http.MethodDelete:
		out = d.undo()
	default:
		w.Header().Set("Allow", "POST, DELETE")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(out); err != nil {
		log.Printf("microvm-worker: control socket: encode failed: %v", err)
	}
}

// drainGrace reads POST /drain's {"graceSeconds":N}.
func drainGrace(body io.Reader) (time.Duration, error) {
	var req struct {
		GraceSeconds *int64 `json:"graceSeconds"`
	}
	if err := json.NewDecoder(io.LimitReader(body, 4096)).Decode(&req); err != nil {
		return 0, fmt.Errorf(`want {"graceSeconds":<0-%d>}: %v`, drainGraceMax, err)
	}
	if req.GraceSeconds == nil || *req.GraceSeconds < 0 || *req.GraceSeconds > drainGraceMax {
		return 0, fmt.Errorf(`want {"graceSeconds":<0-%d>}`, drainGraceMax)
	}
	return time.Duration(*req.GraceSeconds) * time.Second, nil
}

// drain is POST /drain: the pool's drain, started or reported, and once its part is done the
// close step, started once; the answer waits for a close step under way, at most answerWait.
func (d *maintDrainer) drain(grace time.Duration) any {
	d.mu.Lock()
	st := d.pool.Drain(grace)
	if st.State == vmpool.DrainStateDrained && !d.closing {
		d.closing, d.final, d.closed = true, st, make(chan struct{})
		go d.closeStep(d.closed)
	}
	closed := d.closed
	d.mu.Unlock()
	if closed != nil {
		expired := make(chan struct{})
		t := d.o.after(d.o.answerWait, func() { close(expired) })
		select {
		case <-closed:
		case <-expired:
		}
		t.Stop()
		d.mu.Lock()
		ok, final := d.ok, d.final
		d.mu.Unlock()
		if ok {
			return maintDrainedWire{State: string(vmpool.DrainStateDrained),
				LeasesEnded: final.LeasesEnded, LeasesLeftOpen: final.LeasesLeftOpen, ExecsCut: final.ExecsCut}
		}
	}
	return drainingWire{State: string(vmpool.DrainStateDraining), Since: st.Since.Unix(),
		InFlight: st.InFlight, LeaseVMs: st.LeaseVMs}
}

// undo is DELETE /drain.
func (d *maintDrainer) undo() any {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.o.fenced != nil && d.o.fenced() {
		// A fence's closed pool is no drain to undo: `fencing` tells the agent's lost-drain sweep
		// to leave the worker to its fence's exit (rossoctl/moca#1471).
		return undoWire{Undone: false, State: "fencing"}
	}
	if d.closing {
		state := vmpool.DrainStateDraining
		if d.ok {
			state = vmpool.DrainStateDrained
		}
		return undoWire{Undone: false, State: string(state)}
	}
	if d.pool.UndoDrain() {
		return undoWire{Undone: true}
	}
	return undoWire{Undone: false, State: string(vmpool.DrainStateDraining)}
}

// closeStep is the drain's end on the worker's side (plan 4c D4 steps 4 to 6): kill whatever
// still runs (the per-Exec commands past the grace, which fail), close the pool, syncfs the shared
// root, each under fenceCloseBound, then read the guard (a storage loss or a freeze meanwhile),
// the fence and the host's gate after the flush, as the fence does. The first doubt is the
// guard's StorageLost, which fences (exit 76): a drained answer must mean every byte the builds
// wrote is on the shared root.
func (d *maintDrainer) closeStep(closed chan struct{}) {
	defer close(closed)
	doubt := d.flush()
	if doubt == "" {
		switch {
		case d.o.fenced != nil && d.o.fenced():
			doubt = "a self-fence began during the drain"
		case d.o.healthy != nil && !d.o.healthy():
			doubt = "storage was lost, or the process frozen, during the drain"
		case d.o.gateOpen != nil && !d.o.gateOpen():
			doubt = "the host's shared-root gate closed during the drain (another fence or a recovery)"
		}
	}
	if doubt != "" {
		log.Printf("microvm-worker: maintenance drain: storage in doubt: %s; fencing", doubt)
		d.o.lost("maintenance drain: " + doubt)
		return
	}
	d.mu.Lock()
	d.ok = true
	d.mu.Unlock()
	log.Printf("microvm-worker: maintenance drain: drained; pool closed and the shared root synced")
}

// flush is the close step's kill, Close and syncfs: the first doubt, or "".
func (d *maintDrainer) flush() string {
	log.Printf("microvm-worker: maintenance drain: killed %d VM process group(s)", d.pool.Kill())
	var cerr error
	switch bounded(d.o.after, d.o.frozen, "maintenance drain", "closing the pool", func() { cerr = d.pool.Close() }) {
	case stepFrozen:
		return "the process was frozen while closing the pool"
	case stepExpired:
		return fmt.Sprintf("closing the pool did not finish within %v", fenceCloseBound)
	}
	if cerr != nil {
		return fmt.Sprintf("closing the pool: %v", cerr)
	}
	if d.o.root == "" {
		return ""
	}
	var serr error
	doSync := syncfs
	switch bounded(d.o.after, d.o.frozen, "maintenance drain", "syncfs of "+d.o.root, func() { serr = doSync(d.o.root) }) {
	case stepFrozen:
		return "the process was frozen during the syncfs of " + d.o.root
	case stepExpired:
		return fmt.Sprintf("syncfs of %s did not finish within %v", d.o.root, fenceCloseBound)
	}
	if serr != nil {
		return fmt.Sprintf("syncfs of %s: %v", d.o.root, serr)
	}
	return ""
}
