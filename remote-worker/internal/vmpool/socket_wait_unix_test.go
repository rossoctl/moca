//go:build unix

package vmpool

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/shortdir"
)

// A base with room for "/fc.sock", not t.TempDir(): sun_path caps at 104 bytes on darwin (108 on
// linux), and t.TempDir() on darwin is already ~70 before any suffix -- the same reason
// launcher_firecracker_collision_unix_test.go's collisionLauncher does this. shortdir picks TMPDIR
// when a directory under it leaves that room, and falls back to /tmp when it does not.
func sockBase(t *testing.T) string {
	t.Helper()
	base := shortdir.New(t, "sockwait", len("/fc.sock"))
	return base
}

// Issue #304. waitForUnixSocket retried on a FIXED 20 ms sleep, so every restore paid at
// least one full quantum however fast Firecracker actually bound its socket.
//
// Measured on srv-r16b14s16 over 1,625 restores on an idle box: sockwait 24.92 ms of a
// 27.73 ms restore -- 89.9% -- over 2.80 ms of real work (prep 0.22 + wsimg 0.05 + jailer
// 0.39 + loadsnap 2.14). The distribution was quantized with no tail below the quantum:
// min 20.06 ms, ZERO of 1,625 under 20 ms, 78.2% in [20,40), 21.8% in [40,60).
//
// The quantum was a measurement FLOOR, and removing it was worth ~11% on the mean (24.92 ->
// 22.24 ms), NOT the ~5x #304 predicted: the socket genuinely takes ~10-40 ms to bind on that
// host, so most of sockwait was never our sleep. TestWaitForUnixSocketBackoffGrowsAndIsCapped pins
// that the floor is gone; this test is the end-to-end half, that a real bind on a real filesystem
// is noticed at all.
func TestWaitForUnixSocketNoticesARealBind(t *testing.T) {
	path := filepath.Join(sockBase(t), "fc.sock")

	// Stands in for Firecracker binding its API socket after the wait's first probe has
	// missed it: observe runs before each probe, so the bind lands on the second. The bind
	// error is reported as the fixture's: a failed bind (an unwritable /tmp, a sun_path
	// overflow -- the hazard sockBase exists to avoid) would otherwise read as "the
	// production poll is broken", which is exactly the wrong diagnosis.
	polls := 0
	var bindErr error
	err := waitForUnixSocketObserved(context.Background(), path, time.Hour, func() {
		if polls++; polls != 2 {
			return
		}
		l, err := net.Listen("unix", path)
		if bindErr = err; err == nil {
			t.Cleanup(func() { _ = l.Close() })
		}
	})
	if bindErr != nil {
		t.Fatalf("FIXTURE failed to bind %s: %v (not a failure of waitForUnixSocket)", path, bindErr)
	}
	if err != nil {
		t.Fatalf("waitForUnixSocket: %v", err)
	}
	if polls != 2 {
		t.Fatalf("polls = %d, want 2: the first probe misses the socket, the second finds it", polls)
	}
}

// The overall timeout is a refusal path and must not be loosened by finer polling. It is
// also reachable in practice: the c=64 rung behind #255 took 396 of these. The wait runs on
// fakeSocketClock.
func TestWaitForUnixSocketStillHonoursItsOverallTimeout(t *testing.T) {
	path := filepath.Join(sockBase(t), "never.sock")
	const budget = 80 * time.Millisecond
	clk := fakeSocketClock(t)
	start := clk.Now()
	err := waitForUnixSocket(context.Background(), path, budget)
	if err == nil {
		t.Fatal("waitForUnixSocket succeeded against a socket that never appeared")
	}
	// Names the budget and the path, so a run log says what was waited for.
	for _, want := range []string{"80ms", path} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("timeout error omits %q: %v", want, err)
		}
	}
	// It gives up on the first probe past its budget.
	if elapsed := clk.Now().Sub(start); elapsed <= budget || elapsed > budget+socketPollMax {
		t.Fatalf("gave up after %v, want past its %v budget by at most one %v poll", elapsed, budget, socketPollMax)
	}
}

// fakeSocketClock runs waitForUnixSocket on a fake clock, which each poll's sleep advances.
func fakeSocketClock(t *testing.T) *fakeClock {
	t.Helper()
	clk := newFakeClock()
	prevNow, prevSleep := socketNow, socketSleep
	socketNow = clk.Now
	socketSleep = func(_ context.Context, d time.Duration) error { clk.Advance(d); return nil }
	t.Cleanup(func() { socketNow, socketSleep = prevNow, prevSleep })
	return clk
}

// ctx cancellation is the other refusal path: Restore's cleanup() depends on it to unwind
// promptly rather than sitting out the full timeout. The cancel comes on the third poll, so
// the wait has also kept polling while it had budget left.
func TestWaitForUnixSocketStillHonoursContextCancellation(t *testing.T) {
	path := filepath.Join(sockBase(t), "never.sock")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	polls := 0
	// A wait that ignored ctx would sit out the hour, which hangs the test.
	err := waitForUnixSocketObserved(ctx, path, time.Hour, func() {
		if polls++; polls == 3 {
			cancel()
		}
	})
	if err == nil {
		t.Fatal("waitForUnixSocket succeeded despite a cancelled context")
	}
	if !strings.Contains(err.Error(), context.Canceled.Error()) {
		t.Fatalf("want a context error, got: %v", err)
	}
}

// It must DIAL, not stat. Firecracker creates the socket file before it accept()s, and
// fcJailOccupied's id-collision guard rests on the same distinction -- so a path that
// exists but answers nothing must NOT read as ready, or a restore proceeds against a
// socket no VMM is serving.
func TestWaitForUnixSocketDialsRatherThanStats(t *testing.T) {
	path := filepath.Join(sockBase(t), "plain-file.sock")
	if err := os.WriteFile(path, []byte("not a socket"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Non-vacuousness: stat must succeed, or this proves nothing about dial-vs-stat.
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("fixture: the path must exist for stat: %v", err)
	}
	fakeSocketClock(t)
	if err := waitForUnixSocket(context.Background(), path, 60*time.Millisecond); err == nil {
		t.Fatal("a plain file at the socket path was accepted as ready -- this stats instead of dialling")
	}
}

// The backoff schedule itself, pinned from the SLEEP REQUESTS rather than by wall clock
// or probe count. Both alternatives provably cannot do this on CI's shared runners:
// deleting the growth and the cap outright (a flat 250 us poll) left every other test
// in this file green at -count=2, and setting socketPollMax to 2s left the timeout test
// green at -count=3; meanwhile CI recorded 97 probes over a nominal ~197 with the
// schedule INTACT, because time.Sleep on a loaded runner overshoots by more than the
// intervals being pinned. The requested durations are the only deterministic signal:
// the loop must ask for socketPollMin first, grow it by Num/Den, and never exceed
// socketPollMax -- which is exactly the property the pacing rationale says the growth
// exists to prevent (a flat fine poll burns ~4,000 probes/s per waiter).
func TestWaitForUnixSocketBackoffGrowsAndIsCapped(t *testing.T) {
	path := filepath.Join(sockBase(t), "never.sock")

	// 64 samples is ample — the growth phase is 9 requests before the cap first
	// applies -- and bounded, because a stubbed sleep makes the loop spin as fast
	// as probing allows: an unbounded run would collect millions of samples in one
	// budget. Ending the sleep early returns an error from the wait, which ends
	// this test's business; the error's value is the cancellation path's own test.
	var asked []time.Duration
	restore := socketSleep
	socketSleep = func(_ context.Context, d time.Duration) error {
		asked = append(asked, d)
		if len(asked) < 64 {
			return nil
		}
		return context.Canceled
	}
	t.Cleanup(func() { socketSleep = restore })

	// The probe never answers, which is what drives the loop to keep sleeping.
	restoreProbe := socketProbe
	socketProbe = func(string) bool { return false }
	t.Cleanup(func() { socketProbe = restoreProbe })

	// The sleep stub ends the wait, not the budget.
	if err := waitForUnixSocket(context.Background(), path, time.Hour); err == nil {
		t.Fatal("waitForUnixSocket succeeded against a probe that never answers")
	}
	if len(asked) < 10 {
		t.Fatalf("only %d sleep requests collected; the loop exited before the schedule could be pinned", len(asked))
	}

	// The FIRST retry must stay fine, which is the property the measured distribution
	// actually cares about: a socket binding inside the first millisecond must not wait
	// a coarse interval for its second look.
	if asked[0] != socketPollMin {
		t.Fatalf("first sleep request = %v, want socketPollMin = %v", asked[0], socketPollMin)
	}
	if socketPollMin > 500*time.Microsecond {
		t.Fatalf("socketPollMin = %v: the first retry is no longer fine-grained", socketPollMin)
	}
	if socketPollMax > 2*time.Millisecond {
		t.Fatalf("socketPollMax = %v: coarser than this re-inflates every sockwait measurement "+
			"by up to the cap, which is what made the 5 ms version read as a continuous distribution",
			socketPollMax)
	}
	// Every request below the plateau is the previous grown by Num/Den, or the cap
	// itself — the same integer arithmetic the loop uses. A flat fine poll (growth
	// removed) fails on the second request; a runaway growth fails the bound below.
	capped := false
	for i, d := range asked {
		if d > socketPollMax {
			t.Fatalf("sleep request %d = %v, above the socketPollMax = %v cap", i, d, socketPollMax)
		}
		if d == socketPollMax {
			capped = true
		}
		if i == 0 {
			continue
		}
		if d == socketPollMax && asked[i-1] == socketPollMax {
			break // the plateau; nothing further to pin
		}
		if want := min(asked[i-1]*socketPollGrowthNum/socketPollGrowthDen, socketPollMax); d != want {
			t.Fatalf("sleep request %d = %v, want %v (previous %v grown %d/%d, capped at %v)",
				i, d, want, asked[i-1], socketPollGrowthNum, socketPollGrowthDen, socketPollMax)
		}
	}
	// And the cap must actually be reached, not merely obeyed: a growth that stalls
	// below it would leave the loop fine-polling forever.
	if !capped {
		t.Fatalf("the schedule never reached socketPollMax = %v; requests were %v",
			socketPollMax, asked)
	}
}

// #1006. A restore whose jailer is throttled by the slice's memory.high binds its API
// socket later than the fixed budget -- E17c saw the 5 s wait miss while the slice sat
// at memory.high with PSI up to 69%. The wait must extend while the slice reports NEW
// throttle events, and notice the socket when it finally binds. Without the extension
// this fails at the base budget, as the pre-fix repro did.
func TestWaitForUnixSocketExtendsWhileTheSliceIsThrottled(t *testing.T) {
	path := filepath.Join(sockBase(t), "late.sock")
	clk := fakeSocketClock(t)
	start := clk.Now()
	// The socket binds at 300 ms; throttling is reported for as long as the socket is
	// missing, which is the state the squeeze point was in.
	const bindAt = 300 * time.Millisecond
	restoreProbe := socketProbe
	socketProbe = func(string) bool { return clk.Now().Sub(start) >= bindAt }
	t.Cleanup(func() { socketProbe = restoreProbe })

	budget := 80 * time.Millisecond
	throttled := func() bool { return clk.Now().Sub(start) < bindAt }
	if err := waitForUnixSocketPressured(context.Background(), path, budget, time.Second, throttled, nil); err != nil {
		t.Fatalf("restore failed on a socket that bound at %v under slice throttling: %v", bindAt, err)
	}
	if elapsed := clk.Now().Sub(start); elapsed < bindAt {
		t.Fatalf("wait returned after %v, before the fixture bound the socket at %v", elapsed, bindAt)
	}
}

// The extension is BOUNDED. A slice that stays throttled forever must produce a failure
// at the ceiling, not a wait that never ends -- that would turn a failed restore into a
// hung warm or lease start.
func TestWaitForUnixSocketPressureExtensionStopsAtTheCeiling(t *testing.T) {
	path := filepath.Join(sockBase(t), "never.sock")
	clk := fakeSocketClock(t)
	start := clk.Now()
	restoreProbe := socketProbe
	socketProbe = func(string) bool { return false }
	t.Cleanup(func() { socketProbe = restoreProbe })

	budget := 80 * time.Millisecond
	ceiling := 400 * time.Millisecond
	err := waitForUnixSocketPressured(context.Background(), path, budget, ceiling, func() bool { return true }, nil)
	if err == nil {
		t.Fatal("the wait succeeded against a socket that never appeared")
	}
	elapsed := clk.Now().Sub(start)
	// The deadline is only noticed once it is PASSED, so the failure lands within one poll
	// of the ceiling; it must not land earlier, which would mean an extension was skipped.
	if elapsed < ceiling || elapsed > ceiling+socketPollMax {
		t.Fatalf("gave up after %v against a %v ceiling, want [%v, %v]", elapsed, ceiling, ceiling, ceiling+socketPollMax)
	}
	// The error has to say the extension happened, or an operator reads a 5 s timeout on a
	// host that actually waited a minute.
	for _, want := range []string{"memory.high/max", "timed out after 80ms", path} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("timeout error omits %q: %v", want, err)
		}
	}
}

// The pressure signal is a DELTA: an old, quiet throttle count must not extend a wait,
// and a counter that is rising must. This is the half that keeps the extension from
// firing on every restore after one bad minute on the host.
func TestSliceThrottleProbeReportsOnlyNewEvents(t *testing.T) {
	counts := []int64{10, 10, 14, 14}
	i := 0
	restore := memoryThrottleEvents
	memoryThrottleEvents = func(string) (int64, error) {
		n := counts[len(counts)-1]
		if i < len(counts) {
			n = counts[i]
			i++
		}
		return n, nil
	}
	t.Cleanup(func() { memoryThrottleEvents = restore })

	probe := sliceThrottleProbe([]string{"/one"})
	for _, want := range []bool{false, true, false} {
		if got := probe(); got != want {
			t.Fatalf("probe = %v, want %v (counts %v)", got, want, counts)
		}
	}
}

// The wiring the first cut got wrong (PR #1298 review): E17c lowers e15.slice, the PARENT
// of the worker's e15.slice/e15-vms.slice, and memory.events aggregates downward only. The
// chain must run leaf -> ancestors -> mount root, or the probe watches a file that cannot
// ever see the documented squeeze.
func TestSliceThrottleDirsWatchesTheAncestorChain(t *testing.T) {
	root := filepath.Join(t.TempDir(), "cgroup")
	leaf := filepath.Join(root, "microvm.slice", "microvm-vms.slice")
	want := []string{leaf, filepath.Dir(leaf), root}
	if got := sliceThrottleDirs(leaf, root); !slices.Equal(got, want) {
		t.Fatalf("sliceThrottleDirs = %v, want %v (leaf first, then ancestors through root)", got, want)
	}
	// A dir that IS the root is its own chain, not an unbounded walk to "/".
	if got := sliceThrottleDirs(root, root); !slices.Equal(got, []string{root}) {
		t.Fatalf("sliceThrottleDirs(root, root) = %v, want [%s]", got, root)
	}
}

// The E17c shape: only an ANCESTOR's counters move, the leaf's file stays quiet. A probe
// over the chain must fire; the pre-review probe (leaf alone) stayed false here.
func TestSliceThrottleProbeFiresOnAnAncestorBound(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "cgroup")
	leaf := filepath.Join(root, "e15.slice", "e15-vms.slice")
	parent := filepath.Join(root, "e15.slice")

	counts := map[string]int64{leaf: 0, parent: 0, root: 0}
	restore := memoryThrottleEvents
	memoryThrottleEvents = func(dir string) (int64, error) { return counts[dir], nil }
	t.Cleanup(func() { memoryThrottleEvents = restore })

	probe := sliceThrottleProbe(sliceThrottleDirs(leaf, root))
	if probe() {
		t.Fatal("probe reported pressure before anything was throttled")
	}
	counts[parent] = 7
	if !probe() {
		t.Fatal("probe missed the parent slice's throttle events: it is watching only the leaf, " +
			"whose memory.events cannot record an ancestor's bound")
	}
	if probe() {
		t.Fatal("probe reported pressure again with no new events")
	}
}

// An unreadable memory.events makes the probe inert, which is the pre-#1006 behaviour: a
// host with no cgroupfs, or one without the counters, keeps the fixed budget.
func TestSliceThrottleProbeIsInertWithoutMemoryEvents(t *testing.T) {
	restore := memoryThrottleEvents
	memoryThrottleEvents = func(string) (int64, error) { return 0, errors.New("no cgroupfs") }
	t.Cleanup(func() { memoryThrottleEvents = restore })

	if sliceThrottleProbe([]string{"/one"})() {
		t.Fatal("the probe reported pressure from an unreadable memory.events")
	}
}
