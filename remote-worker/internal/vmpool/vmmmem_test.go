package vmpool

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/rossoctl/moca/remote-worker/internal/testwait"
)

// fakeVMPrivDirtyKB is what every fakeVM reports: a fixed figure, so an Exec's peak and
// end are the same known value however many samples its run happened to take. The
// sampler's own max-keeping is pinned against a changing file below instead.
const fakeVMPrivDirtyKB = 262144

// VMMPrivateDirtyKB makes every fakeVM a vmmMemReporter, the way CgroupCPU makes it a
// cpuReporter (exec_timing_test.go).
func (v *fakeVM) VMMPrivateDirtyKB() (int64, bool) { return fakeVMPrivDirtyKB, true }

// fakeVMMProcess writes a smaps_rollup for pid under a fake /proc and points procRoot at
// it, restored on return. Returns the path so a test can rewrite it between samples.
func fakeVMMProcess(t *testing.T, pid int, privDirtyKB int64) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, strconv.Itoa(pid))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir fake proc: %v", err)
	}
	p := filepath.Join(dir, "smaps_rollup")
	writeRollup(t, p, privDirtyKB)
	prev := procRoot
	procRoot = root
	t.Cleanup(func() { procRoot = prev })
	return p
}

func writeRollup(t *testing.T, path string, privDirtyKB int64) {
	t.Helper()
	body := fmt.Sprintf("55a0d4e00000-7ffd0a1f0000 ---p 00000000 00:00 0 [rollup]\nRss: %d kB\nPss: %d kB\nShared_Clean: 128 kB\nPrivate_Dirty: %d kB\nSwap: 0 kB\n",
		privDirtyKB+256, privDirtyKB, privDirtyKB)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write smaps_rollup: %v", err)
	}
}

func TestParsePrivateDirtyKB(t *testing.T) {
	kb, ok := parsePrivateDirtyKB([]byte("Rss: 999 kB\nPrivate_Dirty:   262144 kB\nSwap: 0 kB\n"))
	if !ok || kb != 262144 {
		t.Fatalf("parsePrivateDirtyKB = %d, %v; want 262144, true", kb, ok)
	}
	// A plain smaps: every mapping's line, summed.
	kb, ok = parsePrivateDirtyKB([]byte("Private_Dirty:   100 kB\nRss: 1 kB\nPrivate_Dirty:   23 kB\n"))
	if !ok || kb != 123 {
		t.Fatalf("parsePrivateDirtyKB over two mappings = %d, %v; want 123, true", kb, ok)
	}
	// Each of these must report "not measured" rather than a figure: a kernel without
	// smaps_rollup, or a line this parse does not understand, is not a VM costing nothing.
	for name, body := range map[string]string{
		"no Private_Dirty": "Rss: 999 kB\nPss: 500 kB\n",
		"empty":            "",
		"not kB":           "Private_Dirty: 262144\n",
		"unparsable":       "Private_Dirty: x kB\n",
		"negative":         "Private_Dirty: -8 kB\n",
	} {
		if kb, ok := parsePrivateDirtyKB([]byte(body)); ok || kb != 0 {
			t.Errorf("%s: parsePrivateDirtyKB = %d, %v; want 0, false", name, kb, ok)
		}
	}
}

func TestReadPrivateDirtyKBReadsTheVMMsRollup(t *testing.T) {
	fakeVMMProcess(t, 4242, 131072)
	if kb, ok := readPrivateDirtyKB(4242); !ok || kb != 131072 {
		t.Fatalf("readPrivateDirtyKB = %d, %v; want 131072, true", kb, ok)
	}
	// A killed VMM: the read fails, which is "not measured", not 0 KiB used.
	if kb, ok := readPrivateDirtyKB(4243); ok || kb != 0 {
		t.Fatalf("readPrivateDirtyKB of an absent pid = %d, %v; want 0, false", kb, ok)
	}
}

// procVM is a VM reporting what a fake VMM process's rollup says -- firecrackerVM's own
// implementation, without a Firecracker.
type procVM struct {
	fakeVM
	pid int
}

func (v *procVM) VMMPrivateDirtyKB() (int64, bool) { return readPrivateDirtyKB(v.pid) }

// feedVM reports the readings sent on kb, one per sample, and the last one again once kb
// is closed: a send returns only once a sample has taken it.
type feedVM struct {
	fakeVM
	kb   chan int64
	last int64
}

func (v *feedVM) VMMPrivateDirtyKB() (int64, bool) {
	if kb, ok := <-v.kb; ok {
		v.last = kb
	}
	return v.last, true
}

func TestVMMPeakKeepsTheMaximumAndTheLastReading(t *testing.T) {
	vm := &feedVM{kb: make(chan int64)}
	p := startVMMPeak(vm, time.Millisecond) // timing: paces the samples; the feed orders them
	// The VMM's cost rises to 900 and falls back before the Exec ends: the peak is what a
	// template must cover, the last reading is what the VM settled at.
	giveUp := testwait.BeforeTimeout(t)
	for i, kb := range []int64{100, 900, 400} {
		select {
		case vm.kb <- kb:
		case <-giveUp:
			t.Fatalf("the sampler took %d readings while the Exec ran: it does not sample on each tick", i)
		}
	}
	close(vm.kb)
	var ph Phases
	p.stampAndStop(&ph)
	if ph.PrivDirtyPeakKB != 900 {
		t.Errorf("PrivDirtyPeakKB = %d, want the 900 KiB high-water mark", ph.PrivDirtyPeakKB)
	}
	if ph.PrivDirtyEndKB != 400 {
		t.Errorf("PrivDirtyEndKB = %d, want 400, the reading as the Exec ended", ph.PrivDirtyEndKB)
	}
}

// An Exec shorter than one tick must still report both figures, or every fast Exec reads
// as "not measured".
func TestVMMPeakSamplesOnceEvenWithoutATick(t *testing.T) {
	fakeVMMProcess(t, 78, 2048)
	var ph Phases
	startVMMPeak(&procVM{pid: 78}, time.Hour).stampAndStop(&ph)
	if ph.PrivDirtyPeakKB != 2048 || ph.PrivDirtyEndKB != 2048 {
		t.Fatalf("peak/end = %d/%d, want 2048 from the start and stop readings alone",
			ph.PrivDirtyPeakKB, ph.PrivDirtyEndKB)
	}
}

// A VM without the seam: no goroutine, and zeros rather than a wrong figure.
func TestVMMPeakIsZeroWithoutTheSeam(t *testing.T) {
	ph := Phases{PrivDirtyPeakKB: 7, PrivDirtyEndKB: 7}
	p := startVMMPeak(noSeamVM{}, time.Millisecond)
	if p != nil {
		t.Fatal("startVMMPeak returned a sampler for a VM that cannot report")
	}
	p.stampAndStop(&ph) // nil receiver: leaves the caller's Phases alone
	if ph.PrivDirtyPeakKB != 7 || ph.PrivDirtyEndKB != 7 {
		t.Fatalf("peak/end = %d/%d, want the Phases untouched", ph.PrivDirtyPeakKB, ph.PrivDirtyEndKB)
	}
	// Nil Phases: ExecPhased's throwaway-free path (Pool.Exec) must not panic.
	startVMMPeak(&procVM{pid: 1}, time.Hour).stampAndStop(nil)
}

// noSeamVM is a bare VM, not a vmmMemReporter: fakeVM is one (above) and so is
// firecrackerVM, so the "not measured" path needs a type of its own.
type noSeamVM struct{}

func (noSeamVM) Key() string                                        { return "k" }
func (noSeamVM) Resume(context.Context) error                       { return nil }
func (noSeamVM) Run(context.Context, Command, Sink) (Result, error) { return Result{}, nil }
func (noSeamVM) Destroy() error                                     { return nil }

// A per-Exec Exec carries the host figures, so the audit line below has them.
func TestExecPhasedStampsTheHostMemoryFigures(t *testing.T) {
	p, _, _ := testPool(t)
	var ph Phases
	if _, err := p.ExecPhased(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}, &ph); err != nil {
		t.Fatalf("ExecPhased: %v", err)
	}
	if ph.PrivDirtyPeakKB != fakeVMPrivDirtyKB || ph.PrivDirtyEndKB != fakeVMPrivDirtyKB {
		t.Fatalf("peak/end = %d/%d, want %d from the fake VM",
			ph.PrivDirtyPeakKB, ph.PrivDirtyEndKB, fakeVMPrivDirtyKB)
	}
}

// And so does a lease Exec: the figures are per Exec there too, from the lease path's own
// Run (lease.go), which is a second call site and would otherwise report zeros.
func TestLeaseExecStampsTheHostMemoryFigures(t *testing.T) {
	p, _, _ := leasePool(t, nil)
	mustSetMode(t, p, "k", ModeLease, 1)
	var ph Phases
	if _, err := p.ExecPhased(t.Context(), "k", leaseExec("work", 1), &capturingSink{}, &ph); err != nil {
		t.Fatalf("lease Exec: %v", err)
	}
	if ph.PrivDirtyPeakKB != fakeVMPrivDirtyKB || ph.PrivDirtyEndKB != fakeVMPrivDirtyKB {
		t.Fatalf("peak/end = %d/%d, want %d from the lease VM",
			ph.PrivDirtyPeakKB, ph.PrivDirtyEndKB, fakeVMPrivDirtyKB)
	}
}
