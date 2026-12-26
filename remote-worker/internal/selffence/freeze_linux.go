package selffence

import (
	"log"
	"math"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// clockGettime is clock_gettime(2), a variable so a test can tell the clocks apart.
var clockGettime = unix.ClockGettime

// platformBoottime is CLOCK_BOOTTIME: unlike CLOCK_MONOTONIC, on which Go's own timers run, it
// counts a suspend, so a worker suspended with its host sees the gap. It cannot fail on a kernel
// this worker runs on (2.6.39 added it). If it did, the watch could measure nothing, so the read
// is the latest time there is: a gap above any bound, read as a freeze, whose fence cuts the mount.
// It never panics: Healthy reads it on an fsync's goroutine, and a panic there would exit 2 with
// no cut.
func platformBoottime() time.Duration {
	var ts unix.Timespec
	if err := clockGettime(unix.CLOCK_BOOTTIME, &ts); err != nil {
		clockFailed.Do(func() {
			log.Printf("selffence: clock_gettime(CLOCK_BOOTTIME): %v; reading it as a freeze", err)
		})
		return math.MaxInt64
	}
	return time.Duration(ts.Nano())
}

var clockFailed sync.Once
