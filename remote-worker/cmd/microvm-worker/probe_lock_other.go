//go:build !unix

package main

import "errors"

// lockProbeFile has no flock to stand on here; Firecracker and jailer run on Linux only.
func lockProbeFile(string, bool) (func(), bool, error) {
	return nil, false, errors.New("-probe-restore needs flock(2), which this platform does not have")
}
