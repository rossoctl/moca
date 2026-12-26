package selffence

import (
	"context"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// suspendClocks stands in for clock_gettime: CLOCK_BOOTTIME at boot, CLOCK_MONOTONIC at mono,
// any other clock an error. A suspend is boot moving while mono does not.
type suspendClocks struct{ boot, mono time.Duration }

func (c *suspendClocks) gettime(id int32, ts *unix.Timespec) error {
	switch id {
	case unix.CLOCK_BOOTTIME:
		*ts = unix.NsecToTimespec(int64(c.boot))
	case unix.CLOCK_MONOTONIC:
		*ts = unix.NsecToTimespec(int64(c.mono))
	default:
		return unix.EINVAL
	}
	return nil
}

// The platform clock is CLOCK_BOOTTIME, never Go's monotonic one: a suspend stops CLOCK_MONOTONIC,
// and a watch on it would see no gap. With the platform clock (no Config.Boottime), a suspend of
// a minute -- boottime moved, monotonic not -- fences Frozen at the next tick.
func TestPlatformClockSeesASuspend(t *testing.T) {
	c := &suspendClocks{boot: 5000 * time.Second, mono: 4000 * time.Second}
	prev := clockGettime
	clockGettime = c.gettime
	t.Cleanup(func() { clockGettime = prev })
	if got := platformBoottime(); got != c.boot {
		t.Fatalf("platformBoottime() = %v, want CLOCK_BOOTTIME's %v", got, c.boot)
	}

	fs := newFences()
	ticks, handled := make(chan struct{}), make(chan struct{})
	g := New(Config{AfterFunc: newFakeClock().AfterFunc, Ticks: ticks}, fs.fence)
	g.ticked = func() { handled <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); g.RunFreezeWatch(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	ticks <- struct{}{}
	<-handled
	c.boot += time.Minute // suspended: CLOCK_MONOTONIC stood still
	ticks <- struct{}{}
	<-handled
	if k := fs.kinds(); len(k) != 1 || k[0] != Frozen {
		t.Fatalf("a suspend of a minute on the platform clock: kinds %v, want [Frozen]", k)
	}
}

// N3: clock_gettime failing (it cannot on a kernel this runs on) must not panic an fsync's
// Healthy, which would exit 2 with no cut: the unreadable clock reads as a freeze.
func TestUnreadableClockReadsAsAFreeze(t *testing.T) {
	prev := clockGettime
	fail := false
	clockGettime = func(id int32, ts *unix.Timespec) error {
		if fail {
			return unix.EINVAL
		}
		*ts = unix.NsecToTimespec(int64(5000 * time.Second))
		return nil
	}
	t.Cleanup(func() { clockGettime = prev })
	fs := newFences()
	ticks, handled := make(chan struct{}), make(chan struct{})
	g := New(Config{AfterFunc: newFakeClock().AfterFunc, Ticks: ticks}, fs.fence)
	g.ticked = func() { handled <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); g.RunFreezeWatch(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	ticks <- struct{}{}
	<-handled
	fail = true
	if g.Healthy() {
		t.Fatal("Healthy with an unreadable clock")
	}
	ticks <- struct{}{}
	<-handled
	if k := fs.kinds(); len(k) != 1 || k[0] != Frozen {
		t.Fatalf("an unreadable clock: kinds %v, want [Frozen]", k)
	}
}
