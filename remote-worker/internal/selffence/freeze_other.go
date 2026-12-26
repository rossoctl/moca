//go:build !linux

package selffence

import "time"

// start is platformBoottime's origin.
var start = time.Now()

// platformBoottime off Linux is Go's monotonic clock, which a suspend may stop; shared mode, the
// only user of the freeze watch, runs on Linux alone.
func platformBoottime() time.Duration { return time.Since(start) }
