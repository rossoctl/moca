//go:build linux

package vmpool

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

func sysBindMount(src, dst string) error {
	// MS_BIND ignores the remaining flags and keeps src's own, so read-write is the source
	// mount's read-write: no MS_RDONLY, and no remount.
	return unix.Mount(src, dst, "", unix.MS_BIND, "")
}

func sysUnmountFile(path string) error {
	return ignoreNotMounted(unix.Unmount(path, 0))
}

func sysDetachMount(path string) error {
	return ignoreNotMounted(unix.Unmount(path, unix.MNT_DETACH))
}

func ignoreNotMounted(err error) error {
	if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOENT) {
		return nil
	}
	return err
}

func sysMountPointsUnder(root string) ([]string, error) {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return parseMountPoints(f, root)
}
