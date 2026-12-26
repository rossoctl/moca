package main

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// syncfs is the fence's sync of the shared root's filesystem. A variable, so a test can hold it.
var syncfs = func(root string) error {
	f, err := os.Open(root)
	if err != nil {
		return err
	}
	return errors.Join(unix.Syncfs(int(f.Fd())), f.Close())
}

// cutMount is the fence's cut: umount2(point, MNT_FORCE). On CephFS the force aborts every
// request in flight and fails every later writeback before the busy check, so EBUSY (files
// still open) is the abort sent (plan 4b Task 8).
func cutMount(point string) error { return unix.Unmount(point, unix.MNT_FORCE) }
