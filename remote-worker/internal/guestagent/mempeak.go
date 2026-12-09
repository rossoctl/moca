package guestagent

import (
	"bytes"
	"math"
	"os"
	"strconv"
	"time"
)

// What a command actually needed of the guest (#1064). Templates build 4096 MiB guests
// because that is the benchmark profile's size, and nothing reported what a sandbox used,
// so there was no basis for a smaller one. `MemTotal - MemAvailable` is the guest's own
// need, and the one figure the balloon cannot lower after the fact: free-page reporting
// hands pages back to the host, so a host-side figure read later is what is left, not the
// peak. It rides home on the Exec's End, so no new channel is needed.
//
// memInfoPath is a package variable so tests can point it at a scratch file (the lease
// ones do, via fakeMemInfo), and lives here rather than beside the lease paths because
// this file is built everywhere: off Linux the read simply fails and the peak stays 0,
// which End omits.
var memInfoPath = "/proc/meminfo"

// memPeakInterval is how often a running command's memory is sampled. 0.2 s is what the
// external sampler used for the figures in #1064, so the peaks stay comparable; one
// /proc/meminfo read per tick in the guest is far cheaper than that sampler was.
const memPeakInterval = 200 * time.Millisecond

// parseMemUsedKB returns MemTotal - MemAvailable from /proc/meminfo, in KiB. ok is false
// unless both lines were there and well formed: a missing MemAvailable must not read as a
// guest using all of its memory.
func parseMemUsedKB(meminfo []byte) (kb int64, ok bool) {
	var total, avail int64
	var gotT, gotA bool
	for line := range bytes.Lines(meminfo) {
		f := bytes.Fields(line)
		if len(f) != 3 || string(f[2]) != "kB" {
			continue
		}
		key := string(f[0])
		if key != "MemTotal:" && key != "MemAvailable:" {
			continue
		}
		n, err := strconv.ParseInt(string(f[1]), 10, 64)
		if err != nil || n < 0 || n > math.MaxInt64>>10 {
			continue
		}
		if key == "MemTotal:" {
			total, gotT = n, true
		} else {
			avail, gotA = n, true
		}
	}
	if !gotT || !gotA || avail > total {
		return 0, false
	}
	return total - avail, true
}

func readMemUsedKB() (int64, bool) {
	b, err := os.ReadFile(memInfoPath)
	if err != nil {
		return 0, false
	}
	return parseMemUsedKB(b)
}

// memUsed is what memPeak samples: readMemUsedKB, or a test's feed.
var memUsed = readMemUsedKB

// memPeak samples the guest's used memory while a command runs and keeps the maximum.
type memPeak struct {
	stop chan struct{}
	done chan int64
}

// startMemPeak begins sampling. It takes one sample straight away and one more at stop,
// so even a command that ends between two ticks reports a figure rather than 0.
func startMemPeak(every time.Duration) *memPeak {
	p := &memPeak{stop: make(chan struct{}), done: make(chan int64, 1)}
	go func() {
		peak, _ := memUsed()
		sample := func() {
			if kb, ok := memUsed(); ok && kb > peak {
				peak = kb
			}
		}
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-p.stop:
				sample()
				p.done <- peak
				return
			case <-t.C:
				sample()
			}
		}
	}()
	return p
}

// stopAndPeak ends the sampling and returns the peak in KiB, 0 when nothing could be
// read. Called exactly once per memPeak.
func (p *memPeak) stopAndPeak() int64 {
	close(p.stop)
	return <-p.done
}

// vmstatPath is the guest's /proc/vmstat, whose oom_kill line (Linux 4.13 and later)
// counts every OOM kill since boot. A package variable so a test can point it at a
// scratch file, as memInfoPath is; off Linux the read fails, and the count is "not
// measured".
var vmstatPath = "/proc/vmstat"

// readVMStatOOMKill returns /proc/vmstat's oom_kill count. Its line has memory.events'
// shape, `oom_kill <n>`, so the one parser serves both.
func readVMStatOOMKill() (int64, bool) {
	b, err := os.ReadFile(vmstatPath)
	if err != nil {
		return 0, false
	}
	n, err := parseMemoryEventsOOMKill(b)
	return n, err == nil
}

// vmOOMKills counts a per-Exec VM's OOM kills over one Exec (#1117): the VM serves one
// Exec in its life, so the guest-wide /proc/vmstat delta between the Exec's start and
// its end is that Exec's. Two reads, no sampling.
type vmOOMKills struct {
	start int64
	ok    bool
}

func startVMOOMKills() vmOOMKills {
	n, ok := readVMStatOOMKill()
	return vmOOMKills{start: n, ok: ok}
}

// stop returns the delta, or nil ("not measured") when either read failed or the
// counter went backwards.
func (v vmOOMKills) stop() *int64 {
	if !v.ok {
		return nil
	}
	n, ok := readVMStatOOMKill()
	if !ok || n < v.start {
		return nil
	}
	d := n - v.start
	return &d
}
