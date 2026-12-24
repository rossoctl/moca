package main

// Shared-workspace mode (SH_WORKSPACE_SHARED=1, spec §6.3): SH_WORKSPACE_ROOT is on storage
// other hosts can mount, and a host cut off from the relay may have its workspaces taken over.
// So the worker writes shared state only while attached to a relay that checks ownership
// epochs, and stops writing -- kills every VM, closes the pool, syncs the root, exits 75 --
// before another host can take over. selffence decides when; this file is what it does, and
// the wiring main needs around it.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	pb "github.com/rossoctl/moca/gen/go/sandbox/v1"
	"github.com/rossoctl/moca/remote-worker/internal/selffence"
	"github.com/rossoctl/moca/remote-worker/internal/session"
	"github.com/rossoctl/moca/remote-worker/internal/vmpool"
)

const (
	// fenceExitCode is the self-fence's exit status: EX_TEMPFAIL, so a unit restart is told
	// apart from a crash.
	fenceExitCode = 75
	// fenceCloseBound bounds each of the fence's steps that can wait on storage (the pool's
	// Close, the root's syncfs): the fence proceeds to exit when it passes.
	fenceCloseBound = 30 * time.Second
	// defaultWelcomeBound is SH_WELCOME_SECONDS' default.
	defaultWelcomeBound = 10 * time.Second
)

var errRelayUnchecked = errors.New("relay does not check ownership epochs; refusing to serve shared workspaces through it")

// errNoWelcome ends an attach that brought no accepted welcome within SH_WELCOME_SECONDS. The
// loop re-dials with its usual backoff; it is never an exit (spec §10 item 4).
var errNoWelcome = errors.New("no welcome from the relay")

// goos is runtime.GOOS, a variable so a test can read the shared settings as on Linux.
var goos = runtime.GOOS

// sharedSettings is what the worker reads for shared mode beyond vmpool.Config.
type sharedSettings struct {
	Shared         bool          // SH_WORKSPACE_SHARED=1
	SelfFenceAfter time.Duration // SH_WORKER_SELF_FENCE_SECONDS
	ProbeEvery     time.Duration // SH_STORAGE_PROBE_SECONDS
	WelcomeBound   time.Duration // SH_WELCOME_SECONDS
	// RequireLiveness (SH_RELAY_LIVENESS=1): a relay whose welcome offers no liveness frames is
	// refused (onWelcome), so the worker always detects a silent relay in session.LivenessDeadline.
	RequireLiveness bool
}

// sharedConfig reads the shared-mode settings and sets cfg.SharedWorkspaces. The durations are
// read, and a malformed one refused, whether or not shared mode is on, as leaseConfig does.
// Shared mode is refused off Linux, where the jail's bind mount of workspace.img does not
// exist (every restore would fail and keep its jail), and on a VMM other than Firecracker,
// whose one workspace image is what the worker fsyncs; vmpool.New refuses the latter too.
func sharedConfig(get func(string) string, cfg *vmpool.Config) (sharedSettings, error) {
	sh := sharedSettings{
		SelfFenceAfter: selffence.DefaultSelfFenceAfter,
		ProbeEvery:     selffence.DefaultProbeEvery,
		WelcomeBound:   defaultWelcomeBound,
	}
	var err error
	seconds := func(k string, dst *time.Duration) {
		if e := envSeconds(get, k, dst); e != nil && err == nil {
			err = e
		}
	}
	seconds("SH_WORKER_SELF_FENCE_SECONDS", &sh.SelfFenceAfter)
	seconds("SH_STORAGE_PROBE_SECONDS", &sh.ProbeEvery)
	seconds("SH_WELCOME_SECONDS", &sh.WelcomeBound)
	req, e := relayLiveness(get)
	if e != nil && err == nil {
		err = e
	}
	sh.RequireLiveness = req
	switch v := get("SH_WORKSPACE_SHARED"); v {
	case "", "0":
	case "1":
		sh.Shared = true
	default:
		if err == nil {
			err = fmt.Errorf("SH_WORKSPACE_SHARED=%q must be 1 or unset", v)
		}
	}
	if err != nil || !sh.Shared {
		return sh, err
	}
	if goos != "linux" {
		return sh, fmt.Errorf("SH_WORKSPACE_SHARED=1 needs Linux: the jail bind-mounts workspace.img, "+
			"and %s has no bind mounts", goos)
	}
	if cfg.VMM != vmpool.Firecracker {
		return sh, fmt.Errorf("SH_WORKSPACE_SHARED=1 needs SH_VMM=%s, whose workspace is one image the worker fsyncs; "+
			"SH_VMM is %q", vmpool.Firecracker, cfg.VMM)
	}
	cfg.SharedWorkspaces = true
	return sh, nil
}

// onWelcome is session.Config.OnWelcome. Shared, it adopts the root only for a relay that
// checks epochs and, with requireLiveness (SH_RELAY_LIVENESS=1), sends liveness frames on a
// usable interval, and refuses any other (the stream ends and the loop re-dials); a failed
// Adopt is storage lost. Unshared, every welcome is accepted (main sets the hook only in
// shared mode, so an unshared Hello is unchanged).
func onWelcome(pool vmpool.Pool, g *selffence.Guard, shared, requireLiveness bool) func(session.Welcome) error {
	return func(w session.Welcome) error {
		if shared && !w.EpochChecked {
			log.Printf("microvm-worker: %v", errRelayUnchecked)
			return errRelayUnchecked
		}
		if shared && requireLiveness && !livenessUsable(w.LivenessInterval) {
			log.Printf("microvm-worker: %v (interval %v; at most %v needed)", errRelayNoLiveness, w.LivenessInterval, session.LivenessDeadline/3)
			return errRelayNoLiveness
		}
		if err := pool.Adopt(); err != nil {
			g.StorageLost("adopt: " + err.Error())
			return fmt.Errorf("adopt: %w", err)
		}
		g.Attached()
		return nil
	}
}

// fence is the guard's fence. It kills every VM first, on the trigger's goroutine, since
// that waits for nothing; then, on its own goroutine so the trigger (an Exec's fsync, the
// probe, a relay timer, the welcome hook) is never held, closes the pool and syncs the root,
// each bounded by fenceCloseBound, and exits 75. Close is never called on the trigger's
// goroutine: it waits for Execs in flight and for a running Adopt, either of which may be the
// trigger, or hung on the storage that was lost. pool nil (a fence before vmpool.New) skips
// the pool's steps; sharedRoot "" skips the syncfs.
func fence(pool vmpool.Pool, sharedRoot string, after func(time.Duration, func()) selffence.Timer, exit func(int)) func(reason string) {
	return func(reason string) {
		log.Printf("microvm-worker: self-fence: %s", reason)
		if pool != nil {
			log.Printf("microvm-worker: self-fence: killed %d VM process group(s)", pool.Kill())
		}
		go func() {
			if pool != nil {
				bounded(after, "closing the pool", func() {
					if err := pool.Close(); err != nil {
						log.Printf("microvm-worker: self-fence: close: %v", err)
					}
				})
			}
			if sharedRoot != "" {
				bounded(after, "syncfs of "+sharedRoot, func() {
					if err := syncfs(sharedRoot); err != nil {
						log.Printf("microvm-worker: self-fence: syncfs %s: %v", sharedRoot, err)
					}
				})
			}
			log.Printf("microvm-worker: self-fence: exiting %d", fenceExitCode)
			exit(fenceExitCode)
		}()
	}
}

// bounded runs step on its own goroutine and returns when it does, or when fenceCloseBound
// passes, leaving it running: a step hung on dead storage cannot be interrupted.
func bounded(after func(time.Duration, func()) selffence.Timer, what string, step func()) {
	done, expired := make(chan struct{}), make(chan struct{})
	go func() { defer close(done); step() }()
	t := after(fenceCloseBound, func() { close(expired) })
	defer t.Stop()
	select {
	case <-done:
	case <-expired:
		log.Printf("microvm-worker: self-fence: %s did not finish within %v; going on without it", what, fenceCloseBound)
	}
}

// lateFence is the guard's fence before the pool exists: the guard probes from before
// vmpool.New (spec order: WaitHealthy, RunProbes, then New). A fence with no pool yet only
// syncs and exits, and the pool setPool hands over afterwards is killed at once.
type lateFence struct {
	root  string
	after func(time.Duration, func()) selffence.Timer
	exit  func(int)

	mu    sync.Mutex
	pool  vmpool.Pool
	fired bool

	// fenced ends when the fence fires: gate ends the attach and refuses every later dial.
	fenced    context.Context
	endFenced context.CancelFunc
}

func newLateFence(root string, after func(time.Duration, func()) selffence.Timer, exit func(int)) *lateFence {
	l := &lateFence{root: root, after: after, exit: exit}
	l.fenced, l.endFenced = context.WithCancel(context.Background())
	return l
}

// errFenced is gate's refusal to dial once the fence has fired.
var errFenced = errors.New("self-fence in progress; not attaching")

// gate wraps serveOnce's dial so a fenced worker is not attached (final review M4): during
// the fence's up to 2 x fenceCloseBound before exit 75, a re-attach would have the relay write
// presence and route work to a worker that is killing its VMs and will not serve it. The
// stream open when the fence fires is ended, as the welcome bound ends one: by cancelling the
// stream's own context.
func (l *lateFence) gate(dial func(context.Context) (pb.SandboxWorker_AttachClient, error)) func(context.Context) (pb.SandboxWorker_AttachClient, error) {
	return func(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
		if l.fenced.Err() != nil {
			return nil, errFenced
		}
		ctx, cancel := context.WithCancel(ctx)
		stop := context.AfterFunc(l.fenced, cancel)
		// Once the stream's context ends (serveOnce cancels it on return), drop the
		// registration, so re-dials do not pile them up on fenced.
		context.AfterFunc(ctx, func() { stop() })
		st, err := dial(ctx)
		if err != nil {
			cancel()
			return nil, err
		}
		return st, nil
	}
}

func (l *lateFence) setPool(p vmpool.Pool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pool = p
	if l.fired {
		log.Printf("microvm-worker: self-fence ran before the pool existed: killed %d VM process group(s)", p.Kill())
	}
}

// fatalf and blockForever are log.Fatalf and a block that never returns, variables so a
// test can see which one lateFence.fatalf chose.
var (
	fatalf       = log.Fatalf
	blockForever = func() { select {} }
)

// fatalf is log.Fatalf for a start-up step after the guard exists, until the pool has been
// probed. Once the fence has fired it logs and blocks instead: the fence has killed the
// launcher, so the step (Probe's restore, say) fails because of it, and exiting 1 here would
// race the fence's exit 75 and usually win. Nil-safe: unshared there is no fence.
func (l *lateFence) fatalf(format string, args ...any) {
	if l != nil {
		l.mu.Lock()
		fired := l.fired
		l.mu.Unlock()
		if fired {
			log.Printf(format+" (self-fence in progress; waiting for its exit %d)", append(args, fenceExitCode)...)
			blockForever()
			return
		}
	}
	fatalf(format, args...)
}

func (l *lateFence) fence(reason string) {
	l.mu.Lock()
	l.fired = true
	p := l.pool
	l.mu.Unlock()
	l.endFenced()
	fence(p, l.root, l.after, l.exit)(reason)
}

// shutdownGate is vmpool's OnStorageLost once graceful shutdown may have begun. Close's
// shutdown bound can cut a healthy fsync, which vmpool reports as storage lost; after a
// SIGTERM the process is exiting anyway, so that is logged rather than turned into a fence
// and exit 75. A fence already running is unaffected.
type shutdownGate struct {
	lost func(reason string)
	down atomic.Bool
}

func (s *shutdownGate) shutdown() { s.down.Store(true) }

func (s *shutdownGate) storageLost(reason string) {
	if s.down.Load() {
		log.Printf("microvm-worker: storage lost during graceful shutdown, not fencing: %s", reason)
		return
	}
	s.lost(reason)
}

// welcomeWatch ends an attach whose relay sends no accepted welcome within bound: the timer
// is armed when the stream opens, stopped by a welcome with the epoch checked, and on expiry it cancels
// the stream's context. gen names the current attach, so a timer that lost its Stop race, or
// one from an earlier attach, does nothing when it fires.
//
// It is also session.Config.Serving: the current attach is served only once its own welcome
// has been accepted. Adopt is once per process, so without this an attach after the first
// would serve a relay that never checked epochs (an old one, or one with SH_FAILOVER off)
// for the bound's whole window, and on every re-dial (spec §10 item 4).
type welcomeWatch struct {
	bound time.Duration
	after func(time.Duration, func()) selffence.Timer

	mu       sync.Mutex
	gen      uint64
	timer    selffence.Timer // the current attach's, nil once stopped or fired
	ended    bool            // the current attach was ended by its timer
	accepted bool            // the current attach's welcome was accepted
}

// serving is session.Config.Serving.
func (w *welcomeWatch) serving() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.accepted
}

func newWelcomeWatch(bound time.Duration, after func(time.Duration, func()) selffence.Timer) *welcomeWatch {
	return &welcomeWatch{bound: bound, after: after}
}

// attach wraps serveOnce's dial: the stream is opened on a context the watch can cancel,
// since cancelling the stream's context is what ends Serve (session.Serve's precondition).
func (w *welcomeWatch) attach(dial func(context.Context) (pb.SandboxWorker_AttachClient, error)) func(context.Context) (pb.SandboxWorker_AttachClient, error) {
	return func(ctx context.Context) (pb.SandboxWorker_AttachClient, error) {
		ctx, cancel := context.WithCancel(ctx)
		st, err := dial(ctx)
		if err != nil {
			cancel()
			return nil, err
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		w.gen++
		gen := w.gen
		w.ended, w.accepted = false, false
		w.timer = w.after(w.bound, func() { w.expired(gen, cancel) })
		return st, nil
	}
}

func (w *welcomeWatch) expired(gen uint64, cancel context.CancelFunc) {
	w.mu.Lock()
	if gen != w.gen || w.timer == nil {
		w.mu.Unlock()
		return
	}
	w.timer, w.ended = nil, true
	w.mu.Unlock()
	log.Printf("microvm-worker: no accepted welcome from the relay within %v; ending the attach", w.bound)
	cancel()
}

// hook wraps the welcome hook. Every welcome stops the current attach's timer before h runs:
// the bound is on the relay's welcome arriving, not on what it says, and h runs Adopt, which
// can be slow on shared storage, so a slow Adopt must not end an attach whose relay did answer
// in time. The attach is served (accepted) only once h returns nil; an error from h (a refused
// relay, a failed Adopt, which fences) ends the stream as before. w.mu is not held across h, so
// expired never blocks the timer goroutine behind storage; a timer that fires before the Stop
// takes effect finds w.timer nil and does nothing.
func (w *welcomeWatch) hook(h func(session.Welcome) error) func(session.Welcome) error {
	return func(wl session.Welcome) error {
		w.mu.Lock()
		if w.timer != nil {
			w.timer.Stop()
			w.timer = nil
		}
		w.mu.Unlock()
		if err := h(wl); err != nil {
			return err
		}
		w.mu.Lock()
		w.accepted = true
		w.mu.Unlock()
		return nil
	}
}

// serve wraps serveOnce's serve: it stops a timer still pending when the stream ends, and
// reports an attach its timer ended as errNoWelcome.
func (w *welcomeWatch) serve(serve func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
	return func(ctx context.Context, st pb.SandboxWorker_AttachClient) error {
		err := serve(ctx, st)
		w.mu.Lock()
		ended := w.ended
		if w.timer != nil {
			w.timer.Stop()
			w.timer = nil
		}
		w.mu.Unlock()
		if ended {
			return fmt.Errorf("%w within %v (%v)", errNoWelcome, w.bound, err)
		}
		return err
	}
}

// attachWiring is the attach side of the worker as main builds it: the session.Config hooks and
// the wrapped dial and serve that serveOnce runs.
type attachWiring struct {
	onWelcome func(session.Welcome) error
	liveness  bool
	onFrame   func()
	serving   func() bool
	attach    func(context.Context) (pb.SandboxWorker_AttachClient, error)
	serve     func(func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error
}

// wireAttach builds the attach side. Unshared it is dial and serve as they are and no hooks, so
// an unshared Hello is unchanged. Shared: the welcome hook advertises sbx:welcome-v1 and gates
// serving per attach (welcomeWatch: nothing is dispatched until this attach's welcome has been
// accepted, and an attach with none within SH_WELCOME_SECONDS is ended); Liveness asks for the
// relay's frames (sbx:relay-liveness-v1), and after a welcome that offers them an attach with no
// frame for session.LivenessDeadline is ended (livenessWatch); SH_RELAY_LIVENESS=1 refuses a
// relay that offers none; and a fenced worker does not attach (lateFence.gate).
func wireAttach(sh sharedSettings, pool vmpool.Pool, g *selffence.Guard, lf *lateFence,
	after func(time.Duration, func()) selffence.Timer,
	dial func(context.Context) (pb.SandboxWorker_AttachClient, error),
) attachWiring {
	if !sh.Shared {
		return attachWiring{
			attach: dial,
			serve: func(s func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
				return s
			},
		}
	}
	watch := newWelcomeWatch(sh.WelcomeBound, after)
	live := newLivenessWatch(after)
	return attachWiring{
		onWelcome: live.hook(watch.hook(onWelcome(pool, g, true, sh.RequireLiveness))),
		liveness:  true,
		onFrame:   live.frame,
		serving:   watch.serving,
		attach:    lf.gate(watch.attach(live.attach(dial))),
		serve: func(s func(context.Context, pb.SandboxWorker_AttachClient) error) func(context.Context, pb.SandboxWorker_AttachClient) error {
			return live.serve(watch.serve(s))
		},
	}
}

// detach is g.Detached after a stream ended, unless the worker is stopping: then the stream
// ended because ctx did, and arming the relay-loss timer would let a long Close turn the
// SIGTERM into a fence and exit 75.
func detach(ctx context.Context, g *selffence.Guard) {
	if ctx.Err() == nil {
		g.Detached()
	}
}

// realAfter is time.AfterFunc as a selffence.Timer.
func realAfter(d time.Duration, f func()) selffence.Timer { return time.AfterFunc(d, f) }

// startShared is main's shared-mode start-up, before vmpool.New and in this order: detach
// the jail mounts a previous process left, so no bind mount of it still reaches the shared
// root; wait until the root answers a probe; then probe it for the life of ctx. It returns
// the guard and the fence the pool is handed to once New returns, or ctx.Err() when ctx
// ends during the wait.
func startShared(ctx context.Context, sh sharedSettings, root, chrootBase, hostname string) (*selffence.Guard, *lateFence, error) {
	n, err := vmpool.SweepJailMounts(chrootBase)
	switch {
	case err != nil:
		// The mounts it could not detach keep their jails; a restore into one fails rather
		// than writing through it.
		log.Printf("microvm-worker: jail mount sweep under %s: detached %d; %v", chrootBase, n, err)
	case n > 0:
		log.Printf("microvm-worker: jail mount sweep under %s: detached %d left by a previous process", chrootBase, n)
	}
	lf := newLateFence(root, realAfter, os.Exit)
	g := selffence.New(selffence.Config{
		SelfFenceAfter: sh.SelfFenceAfter,
		ProbeEvery:     sh.ProbeEvery,
		// The probe file is the one write shared mode makes before Adopt: it is per host and at a
		// fixed name, so it races with no other host.
		ProbePath: filepath.Join(root, ".probe-"+hostname),
	}, lf.fence)
	log.Printf("microvm-worker: shared workspace root %s: waiting for a storage probe to succeed", root)
	if err := g.WaitHealthy(ctx); err != nil {
		return nil, nil, err
	}
	go g.RunProbes(ctx)
	return g, lf, nil
}
