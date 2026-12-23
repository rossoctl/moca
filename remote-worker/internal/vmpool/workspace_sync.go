package vmpool

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"sync"
)

// workspaceImager is a Launcher whose workspace is one image file the VMM writes without
// fsync: Firecracker's workspace drive has no cache_type, so it runs Unsafe, and a
// finished Exec's writes sit in the host page cache until something fsyncs the file. A
// launcher without it (Cloud Hypervisor, whose virtiofs workspace virtiofsd syncs) gets
// no fsync.
type workspaceImager interface {
	WorkspaceImage(dir string) string
}

// fsyncFile is Config.syncImage's production answer.
func fsyncFile(path string) error {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	err = f.Sync()
	if cErr := f.Close(); err == nil {
		err = cErr
	}
	return err
}

// syncWorkspace fsyncs key's workspace image, bounded by ExecFsyncTimeout (spec §6.6, §6.7).
//
// The bound is on the REPORT, not on the syscall, which cannot be cancelled: the fsync
// runs on its own goroutine, and whichever of its result and the timer comes first
// settles the call. On the timer it returns at once and the fsync's later result is
// dropped, whatever it says -- on a shared filesystem an fsync spanning a client eviction
// can return success for writes that were lost, so a late success is no evidence.
//
// A failure is logged; with SharedWorkspaces it also reaches OnStorageLost, since a shared
// mount that cannot fsync is lost to this host rather than to one Exec.
func (p *pool) syncWorkspace(key string) error {
	return p.syncWorkspaceUntil(context.Background(), key)
}

// syncWorkspaceUntil is syncWorkspace that also settles, as failed, when ctx ends first: a
// lease end's fsync runs under the pool's syncCtx, so at Close it shares Close's one bound
// (LeaseCloseSyncTimeout) with the guest syncs rather than adding an ExecFsyncTimeout after
// them.
func (p *pool) syncWorkspaceUntil(ctx context.Context, key string) error {
	im, ok := p.lc.(workspaceImager)
	if !ok {
		return nil
	}
	dir, err := p.workspaceDir(key)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrWorkspaceSync, err)
	}
	path := im.WorkspaceImage(dir)
	syncImage := p.cfg.syncImage
	if syncImage == nil {
		syncImage = fsyncFile
	}

	// Capacity 1, and only the first settle sends: the loser neither blocks nor counts.
	settled := make(chan error, 1)
	var once sync.Once
	settle := func(cause error) {
		once.Do(func() { settled <- p.settleSync(path, cause) })
	}
	bound := p.cfg.ExecFsyncTimeout
	// Armed before the fsync starts, so a test that sees the fsync entered may fire it.
	t := p.clk.AfterFunc(bound, func() { settle(fmt.Errorf("timeout after %v", bound)) })
	go runImageSync(syncImage, path, func(err error) {
		t.Stop()
		settle(err)
	})
	select {
	case err := <-settled:
		return err
	case <-ctx.Done():
		t.Stop()
		settle(fmt.Errorf("shutdown bound passed: %w", ctx.Err()))
		return <-settled // the first settle's, which may be the fsync's own
	}
}

// syncWorkspaces fsyncs every key's workspace concurrently under ctx (syncWorkspaceUntil),
// returning when all have settled. A failure is logged by settleSync.
func (p *pool) syncWorkspaces(ctx context.Context, keys []string) {
	var wg sync.WaitGroup
	for _, k := range keys {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = p.syncWorkspaceUntil(ctx, k)
		}()
	}
	wg.Wait()
}

// runImageSync is the fsync goroutine, named so a test can wait for an abandoned one to
// exit.
func runImageSync(syncImage func(string) error, path string, done func(error)) {
	done(syncImage(path))
}

// settleSync turns the fsync's outcome into syncWorkspace's error, logging a failure and,
// in shared mode, reporting it to OnStorageLost. A successful fsync is followed by the
// StorageHealthy probe: a host that lost its storage meanwhile must not report the Exec
// done.
func (p *pool) settleSync(path string, cause error) error {
	if cause == nil && p.cfg.StorageHealthy != nil && !p.cfg.StorageHealthy() {
		cause = errors.New("storage unhealthy")
	}
	if cause == nil {
		return nil
	}
	reason := fmt.Sprintf("fsync %s: %v", path, cause)
	log.Printf("vmpool: %s", reason)
	if p.cfg.SharedWorkspaces && p.cfg.OnStorageLost != nil {
		p.cfg.OnStorageLost(reason)
	}
	return fmt.Errorf("%w: fsync %s: %w", ErrWorkspaceSync, path, cause)
}
