package selffence

import (
	"context"
	"errors"
	"fmt"
	"os"
)

// RunProbes probes the shared root every ProbeEvery until ctx ends or a probe fails. A probe
// that errors, or does not answer within ProbeEvery, is a storage loss. With no ProbePath it
// returns at once.
func (g *Guard) RunProbes(ctx context.Context) {
	if g.cfg.ProbePath == "" {
		return
	}
	var pending chan error
	for {
		err := g.probe(ctx, &pending)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			g.StorageLost("storage probe: " + err.Error())
			return
		}
		if !g.wait(ctx) {
			return
		}
	}
}

// WaitHealthy probes until one succeeds, ProbeEvery between attempts, and returns nil, or
// ctx.Err() if ctx ends first. It is the start-up gate before the worker attaches: a failure
// there is logged and retried, not fenced, and a success does not clear a latched loss.
func (g *Guard) WaitHealthy(ctx context.Context) error {
	if g.cfg.ProbePath == "" {
		return nil
	}
	var pending chan error
	for {
		err := g.probe(ctx, &pending)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err == nil {
			return nil
		}
		logf("selffence: storage probe of %s failed, retrying in %v: %v", g.cfg.ProbePath, g.cfg.ProbeEvery, err)
		if !g.wait(ctx) {
			return ctx.Err()
		}
	}
}

// probe waits, up to ProbeEvery, for the answer of the probe outstanding on *pending, starting
// one first if none is. A probe hung on a dead mount (D state on CephFS) cannot be interrupted,
// so on the bound it is left outstanding: the next call waits on the same answer rather than
// start another goroutine, so retries under a hung outage leak one goroutine, not one each.
// The answer channel is buffered, so a late answer nobody waits for still lets the goroutine
// exit; it can neither clear a loss nor fence again.
func (g *Guard) probe(ctx context.Context, pending *chan error) error {
	if *pending == nil {
		*pending = make(chan error, 1)
		go g.runProbe(*pending)
	}
	expired := make(chan struct{})
	bound := g.cfg.AfterFunc(g.cfg.ProbeEvery, func() { close(expired) })
	defer bound.Stop()
	select {
	case err := <-*pending:
		*pending = nil
		return err
	case <-expired:
		return fmt.Errorf("no answer within %v", g.cfg.ProbeEvery)
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (g *Guard) runProbe(res chan<- error) { res <- g.cfg.Probe(g.cfg.ProbePath) }

// wait blocks for ProbeEvery, reporting false if ctx ended first.
func (g *Guard) wait(ctx context.Context) bool {
	fired := make(chan struct{})
	t := g.cfg.AfterFunc(g.cfg.ProbeEvery, func() { close(fired) })
	select {
	case <-fired:
		return true
	case <-ctx.Done():
		t.Stop()
		return false
	}
}

// probeBytes is what each probe writes: always 8 bytes, over the same ones.
var probeBytes = []byte("selffenc")

// writeProbe writes 8 bytes at the start of path, fsyncs and closes it. It overwrites the one
// file each time, creating it only the first time, so probing leaves nothing behind but it.
func writeProbe(path string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.WriteAt(probeBytes, 0)
	serr := f.Sync()
	return errors.Join(werr, serr, f.Close())
}
