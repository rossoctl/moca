package selffence

import (
	"fmt"
	"time"

	"golang.org/x/sys/unix"
)

// clockGettime is clock_gettime(2), a variable so a test can tell the clocks apart.
var clockGettime = unix.ClockGettime

// platformBoottime is CLOCK_BOOTTIME: unlike CLOCK_MONOTONIC, on which Go's own timers run, it
// counts a suspend, so a worker suspended with its host sees the gap. It cannot fail on a kernel
// this worker runs on (2.6.39 added it); if it did, the watch could measure nothing, so it panics
// rather than read no freeze.
func platformBoottime() time.Duration {
	var ts unix.Timespec
	if err := clockGettime(unix.CLOCK_BOOTTIME, &ts); err != nil {
		panic(fmt.Sprintf("selffence: clock_gettime(CLOCK_BOOTTIME): %v", err))
	}
	return time.Duration(ts.Nano())
}
