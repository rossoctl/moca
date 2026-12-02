package vmpool

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// vmmMemReporter is the seam a VM implements to report what its VMM process costs the
// host right now, in KiB. Optional like cpuReporter (diag.go): a fake, or a launcher
// whose VM is not one host process, simply does not measure, and false reads as "not
// measured" rather than as "cost nothing".
//
// Private_Dirty rather than RSS. The guest's RAM is an anonymous mapping the VMM writes
// into, so its dirty private pages ARE the host's bill for the VM, while RSS also counts
// the kernel image and the snapshot file's shared, reclaimable pages (#1064). It is also
// the figure the guest's own peak cannot give: the balloon's free-page reporting means a
// guest that has handed pages back still costs the host whatever it touched.
type vmmMemReporter interface {
	VMMPrivateDirtyKB() (int64, bool)
}

// vmmMemInterval is the sampling rate while an Exec runs. One second, not the guest
// sampler's 200 ms (guestagent/mempeak.go): this figure is for sizing a template's host
// footprint, which moves over a command's whole run, and the read walks the VMM's page
// tables -- a cost the hot path should pay once a second at most.
const vmmMemInterval = time.Second

// procRoot is a package variable so a test can point it at a directory holding a fake
// VMM process (<root>/<pid>/smaps_rollup), the same seam-by-variable as memAvailable in
// hostmem.go.
var procRoot = "/proc"

// parsePrivateDirtyKB sums the Private_Dirty lines of a smaps_rollup. A rollup has one,
// but summing costs nothing and makes the parse correct against a plain smaps too.
// Reports false when there is no such line at all, so a kernel without smaps_rollup reads
// as "not measured" instead of as a VM costing nothing.
func parsePrivateDirtyKB(rollup []byte) (int64, bool) {
	var kb int64
	var found bool
	for line := range bytes.Lines(rollup) {
		f := bytes.Fields(line)
		if len(f) != 3 || string(f[0]) != "Private_Dirty:" || string(f[2]) != "kB" {
			continue
		}
		n, err := strconv.ParseInt(string(f[1]), 10, 64)
		if err != nil || n < 0 {
			continue
		}
		kb, found = kb+n, true
	}
	return kb, found
}

// readPrivateDirtyKB reads /proc/<pid>/smaps_rollup. Not measured once the process is
// gone, which is the normal answer for a VMM that has been killed.
func readPrivateDirtyKB(pid int) (int64, bool) {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "smaps_rollup"))
	if err != nil {
		return 0, false
	}
	return parsePrivateDirtyKB(b)
}

// vmmPeak samples a VM's VMM memory while one Exec runs, keeping the peak -- what a
// template's host size has to cover -- and the last reading, taken as the Exec ends and
// so, on the per-Exec path, just before the VMM is killed. Per Exec for a lease VM too,
// as the guest's own peak is (guestagent/mempeak.go): a lease's figure is the maximum
// over its Execs rather than one number for the VM's whole life.
type vmmPeak struct {
	stop chan struct{}
	done chan struct{}
	// Written by the sampler and read after done closes, which orders them.
	peak, last int64
}

// startVMMPeak begins sampling, taking one reading straight away so an Exec shorter than
// a tick still reports a figure. It returns nil for a VM without the seam, and the nil
// receiver below is the whole "not measured" path -- no flag to carry and no goroutine.
func startVMMPeak(vm VM, every time.Duration) *vmmPeak {
	r, ok := vm.(vmmMemReporter)
	if !ok {
		return nil
	}
	p := &vmmPeak{stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(p.done)
		sample := func() {
			kb, ok := r.VMMPrivateDirtyKB()
			if !ok {
				return
			}
			p.last = kb
			if kb > p.peak {
				p.peak = kb
			}
		}
		sample()
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-p.stop:
				sample()
				return
			case <-t.C:
				sample()
			}
		}
	}()
	return p
}

// stampAndStop ends the sampling, writes the two figures into ph, and returns the peak for
// the per-build accumulator (mempeaks.go), which needs it whether or not the caller wanted
// phases. Nil-safe both ways: a VM without the seam, and a caller that wants no phases,
// leave them 0 -- and 0 is "not measured" there too.
func (p *vmmPeak) stampAndStop(ph *Phases) int64 {
	if p == nil {
		return 0
	}
	close(p.stop)
	<-p.done
	if ph != nil {
		ph.PrivDirtyPeakKB, ph.PrivDirtyEndKB = p.peak, p.last
	}
	return p.peak
}
