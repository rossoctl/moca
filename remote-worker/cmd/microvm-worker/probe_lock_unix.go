//go:build unix

package main

import (
	"errors"
	"os"
	"syscall"
)

// lockProbeFile takes an exclusive flock on path, creating it. With wait false it returns
// ok false, and no error, when another open file holds the lock. The kernel drops the lock
// when its holder dies, however it dies, so a run directory whose lock can be taken belongs
// to no live probe (sweepDeadProbeRuns).
func lockProbeFile(path string, wait bool) (release func(), ok bool, err error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, false, err
	}
	how := syscall.LOCK_EX
	if !wait {
		how |= syscall.LOCK_NB
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return func() { _ = f.Close() }, true, nil
}
