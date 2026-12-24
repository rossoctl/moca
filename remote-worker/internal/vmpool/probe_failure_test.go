package vmpool

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// Probe marks each failure by what it says (ErrProbeSnapshot, ErrProbeDeadline), so that
// -probe-restore bars a copied build from a host only for a failure the snapshot is to blame
// for. A restore's setup on the host (its cgroup, jail, workspace image, jailer, API socket)
// says nothing about the snapshot, nor does a load or resume the VMM never answers; Firecracker's
// refusal of the load or the resume, and the guest's `true`, do.

func probeErr(t *testing.T, p Pool) error {
	t.Helper()
	err := p.Probe(context.Background())
	if err == nil {
		t.Fatal("Probe passed; want it to fail")
	}
	return err
}

func TestProbeMarksTheSnapshotsOwnFailures(t *testing.T) {
	t.Run("load", func(t *testing.T) {
		p, lc, _ := testPool(t)
		lc.setRestoreErr(MarkSnapshotLoad(errors.New("Load snapshot error: bad vmstate")))
		err := probeErr(t, p)
		if !errors.Is(err, ErrProbeSnapshot) || !errors.Is(err, ErrSnapshotLoad) {
			t.Fatalf("err = %v, want ErrProbeSnapshot over ErrSnapshotLoad", err)
		}
		if !strings.Contains(err.Error(), "bad vmstate") || strings.Contains(err.Error(), ErrSnapshotLoad.Error()) {
			t.Errorf("err = %q, want the load's own message, unchanged by the mark", err)
		}
	})
	t.Run("resume", func(t *testing.T) {
		p, lc, _ := testPool(t)
		lc.setResumeFn(func(*fakeVM, context.Context) error {
			return MarkSnapshotResume(errors.New("fcapi: PATCH /vm: Failed to resume vCPUs (status 400)"))
		})
		if err := probeErr(t, p); !errors.Is(err, ErrProbeSnapshot) {
			t.Fatalf("err = %v, want ErrProbeSnapshot", err)
		}
	})
	t.Run("true exits non-zero", func(t *testing.T) {
		p, lc, _ := testPool(t)
		lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{ExitCode: 7}, nil })
		if err := probeErr(t, p); !errors.Is(err, ErrProbeSnapshot) || !strings.Contains(err.Error(), "exited 7") {
			t.Fatalf("err = %v, want ErrProbeSnapshot naming exit 7", err)
		}
	})
	t.Run("the guest does not answer", func(t *testing.T) {
		p, lc, _ := testPool(t)
		lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{}, ErrShortResponse })
		if err := probeErr(t, p); !errors.Is(err, ErrProbeSnapshot) {
			t.Fatalf("err = %v, want ErrProbeSnapshot", err)
		}
	})
}

func TestProbeLeavesTheHostsFailuresUnmarked(t *testing.T) {
	t.Run("restore setup", func(t *testing.T) {
		p, lc, _ := testPool(t)
		lc.setRestoreErr(errors.New("firecracker: restore vm-1: workspace image: mkfs.ext4: No space left on device"))
		err := probeErr(t, p)
		if errors.Is(err, ErrProbeSnapshot) || errors.Is(err, ErrProbeDeadline) {
			t.Fatalf("err = %v: a setup failure is marked", err)
		}
	})
	t.Run("a resume the VMM never answers", func(t *testing.T) {
		// A VMM the host killed after the load (a cgroup or OOM kill): twice in a row must not
		// bar the build from this host.
		p, lc, _ := testPool(t)
		lc.setResumeFn(func(*fakeVM, context.Context) error {
			return errors.New("firecracker: resume vm-1: fcapi: PATCH /vm: EOF")
		})
		err := probeErr(t, p)
		if errors.Is(err, ErrProbeSnapshot) || errors.Is(err, ErrProbeDeadline) {
			t.Fatalf("err = %v: a resume with no answer is marked", err)
		}
	})
	t.Run("closed", func(t *testing.T) {
		p, _, _ := testPool(t)
		_ = p.Close()
		if err := probeErr(t, p); errors.Is(err, ErrProbeSnapshot) {
			t.Fatalf("err = %v: a closed pool is marked the snapshot's", err)
		}
	})
	t.Run("the caller cancels", func(t *testing.T) {
		p, lc, _ := testPool(t)
		ctx, cancel := context.WithCancel(context.Background())
		lc.setRunFn(func(_ *fakeVM, c Command, _ Sink) (Result, error) {
			cancel()
			<-c.ctxDone
			return Result{}, context.Canceled
		})
		err := p.Probe(ctx)
		if err == nil || errors.Is(err, ErrProbeSnapshot) || errors.Is(err, ErrProbeDeadline) {
			t.Fatalf("err = %v, want an unmarked failure", err)
		}
	})
}

// The deadline is the host's, whatever the probe was doing when it ran out: here the guest's
// `true`, which on a busy host is as likely as a wedged guest.
func TestProbeMarksItsDeadlineNotTheSnapshot(t *testing.T) {
	p, lc, clk := testPool(t)
	seen := blockUntilCancelled(lc)
	done := make(chan error, 1)
	go func() { done <- p.Probe(context.Background()) }()
	<-seen
	clk.Advance(probeTimeout + time.Second)
	err := <-done
	if !errors.Is(err, ErrProbeDeadline) || errors.Is(err, ErrProbeSnapshot) {
		t.Fatalf("err = %v, want ErrProbeDeadline and not ErrProbeSnapshot", err)
	}
	if !strings.Contains(err.Error(), probeTimeout.String()) {
		t.Errorf("err = %q, want the deadline named", err)
	}
}
