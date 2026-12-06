//go:build !unix

package main

import "io/fs"

// fileOwner: no uid on this platform, so listenControl refuses every parent.
func fileOwner(fs.FileInfo) (int, bool) { return 0, false }
