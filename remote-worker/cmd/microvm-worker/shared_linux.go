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
