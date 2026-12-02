package vmpool

import (
	"context"
	"fmt"
	"testing"
)

func TestMemPeaksMaxAndP95AreExactForSmallSamples(t *testing.T) {
	var m memPeaks
	for _, kb := range []int64{1000, 60000, 2000} {
		m.add(kb)
	}
	if m.n != 3 || m.max != 60000 {
		t.Fatalf("n/max = %d/%d, want 3/60000", m.n, m.max)
	}
	// The 95th-percentile sample of three IS the largest, and the clamp to the observed max
	// makes it the exact figure rather than its bucket's 65536 KiB bound.
	if got := m.p95(); got != 60000 {
		t.Fatalf("p95 = %d, want the exact 60000 the clamp gives", got)
	}
}

// Nothing measured must read as nothing measured, which is what the zero sample count is
// for: a worker whose launcher has no vmmMemReporter seam reports no host figure, and
// reporting 0 KiB would read as "this build used no memory".
func TestMemPeaksReportsNothingWithoutASample(t *testing.T) {
	var m memPeaks
	for _, kb := range []int64{0, -1, -262144} {
		m.add(kb)
	}
	if m.n != 0 || m.max != 0 || m.p95() != 0 {
		t.Fatalf("n/max/p95 = %d/%d/%d, want all zero: 0 and below are not samples", m.n, m.max, m.p95())
	}
}

// The p95 rounds UP to its bucket's bound rather than interpolating down: an operator sizes
// a template from it, so understating what the build needed is the one wrong answer.
func TestMemPeaksP95RoundsUpToItsBucketBound(t *testing.T) {
	var m memPeaks
	for range 19 {
		m.add(20000) // bucket 1: (16384, 32768]
	}
	m.add(2000000) // one outlier, far above
	if got, want := m.p95(), int64(2*memBucketKB); got != want {
		t.Fatalf("p95 = %d, want %d -- bucket 1's upper bound, not the 20000 inside it", got, want)
	}
	if m.max != 2000000 {
		t.Fatalf("max = %d, want the 2000000 outlier: the max is exact, the p95 is bucketed", m.max)
	}
}

// A figure above the last bucket's bound still has to be reported honestly. It lands in the
// last bucket, so the p95 reads as ">= 8 GiB", while the max -- the figure a budget is set
// from -- stays exact.
func TestMemPeaksKeepsASampleAboveTheLastBucketExactInTheMax(t *testing.T) {
	var m memPeaks
	m.add(9 * 1024 * 1024)
	if m.max != 9*1024*1024 {
		t.Fatalf("max = %d, want the 9 GiB sample exactly", m.max)
	}
	if got := m.p95(); got != 9*1024*1024 {
		t.Fatalf("p95 = %d, want the max: one sample's p95 is that sample", got)
	}
	if m.bucket[memBuckets-1] != 1 {
		t.Fatalf("an over-range sample landed outside the last bucket: %v", m.bucket[memBuckets-1])
	}
}

// Many identical samples: the p95's rank arithmetic must not fall off either end of the
// histogram, and the clamp keeps the answer exact.
func TestMemPeaksP95OverManySamples(t *testing.T) {
	var m memPeaks
	for range 1000 {
		m.add(50000)
	}
	if m.n != 1000 || m.p95() != 50000 {
		t.Fatalf("n/p95 = %d/%d, want 1000/50000", m.n, m.p95())
	}
}

// End to end: a per-Exec Exec contributes one sample of each figure to the worker's Stats,
// which is per build because a worker serves one build (#1064 item 3).
func TestStatsReportsThePerBuildMemoryPeaks(t *testing.T) {
	p, lc, _ := testPool(t)
	peaks := []int64{1000, 60000, 2000}
	var i int
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		kb := peaks[i]
		i++
		return Result{GuestPeakKB: kb}, nil
	})
	for n := range peaks {
		if _, err := p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err != nil {
			t.Fatalf("Exec %d: %v", n, err)
		}
	}
	st := p.Stats()
	if st.GuestPeakSamples != 3 || st.GuestPeakMaxKB != 60000 || st.GuestPeakP95KB != 60000 {
		t.Errorf("guest peaks = %d samples, max %d, p95 %d; want 3, 60000, 60000",
			st.GuestPeakSamples, st.GuestPeakMaxKB, st.GuestPeakP95KB)
	}
	// Every fakeVM reports the same host figure, so three Execs give three samples of it.
	if st.PrivDirtySamples != 3 || st.PrivDirtyPeakMaxKB != fakeVMPrivDirtyKB || st.PrivDirtyPeakP95KB != fakeVMPrivDirtyKB {
		t.Errorf("host peaks = %d samples, max %d, p95 %d; want 3 and %d twice",
			st.PrivDirtySamples, st.PrivDirtyPeakMaxKB, st.PrivDirtyPeakP95KB, fakeVMPrivDirtyKB)
	}
}

// A FAILED Exec's peaks are recorded too: they are real readings of what this build asked
// for, and dropping them would hide exactly the Exec that ran the host out of memory. This
// pins the recording above ExecPhased's `if runErr != nil` return, where moving it below
// would otherwise be a silent regression.
func TestStatsRecordsTheMemoryPeaksOfAFailedExec(t *testing.T) {
	p, lc, _ := testPool(t)
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) {
		return Result{GuestPeakKB: 50000}, fmt.Errorf("guest: EOF")
	})
	if _, err := p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err == nil {
		t.Fatal("Exec succeeded; want the guest's error")
	}
	st := p.Stats()
	if st.GuestPeakSamples != 1 || st.GuestPeakMaxKB != 50000 {
		t.Errorf("guest peaks = %d samples, max %d; want 1, 50000 from the failed Exec",
			st.GuestPeakSamples, st.GuestPeakMaxKB)
	}
	if st.PrivDirtySamples != 1 || st.PrivDirtyPeakMaxKB != fakeVMPrivDirtyKB {
		t.Errorf("host peaks = %d samples, max %d; want 1, %d", st.PrivDirtySamples, st.PrivDirtyPeakMaxKB, fakeVMPrivDirtyKB)
	}
}

// The two sample counts are independent on purpose: a guest that does not report its peak
// (an older guest agent) must not make the host figure read as unmeasured, and the counts
// are how a reader tells which of the two is missing.
func TestStatsCountsTheTwoFiguresSeparately(t *testing.T) {
	p, _, _ := testPool(t) // fakeVM's Run returns no GuestPeakKB
	if _, err := p.Exec(context.Background(), "k1", Exec{Command: "true", TimeoutS: 5}, &capturingSink{}); err != nil {
		t.Fatalf("Exec: %v", err)
	}
	st := p.Stats()
	if st.GuestPeakSamples != 0 || st.GuestPeakMaxKB != 0 {
		t.Errorf("guest peaks = %d samples, max %d; want 0, 0 from a guest that reports none",
			st.GuestPeakSamples, st.GuestPeakMaxKB)
	}
	if st.PrivDirtySamples != 1 || st.PrivDirtyPeakMaxKB != fakeVMPrivDirtyKB {
		t.Errorf("host peaks = %d samples, max %d; want 1, %d", st.PrivDirtySamples, st.PrivDirtyPeakMaxKB, fakeVMPrivDirtyKB)
	}
}

// A lease Exec is the second recording site (lease.go), and a lease's Execs each contribute
// one sample -- not one for the VM's whole life.
func TestStatsReportsTheMemoryPeaksOfLeaseExecs(t *testing.T) {
	p, lc, _ := leasePool(t, nil)
	lc.setRunFn(func(*fakeVM, Command, Sink) (Result, error) { return Result{GuestPeakKB: 40000}, nil })
	mustSetMode(t, p, "k", ModeLease, 1)
	for n := range 2 {
		if _, err := p.Exec(t.Context(), "k", leaseExec("work", 1), &capturingSink{}); err != nil {
			t.Fatalf("lease Exec %d: %v", n, err)
		}
	}
	st := p.Stats()
	if st.GuestPeakSamples != 2 || st.GuestPeakMaxKB != 40000 {
		t.Errorf("guest peaks = %d samples, max %d; want 2, 40000 from the lease's Execs",
			st.GuestPeakSamples, st.GuestPeakMaxKB)
	}
	if st.PrivDirtySamples != 2 || st.PrivDirtyPeakMaxKB != fakeVMPrivDirtyKB {
		t.Errorf("host peaks = %d samples, max %d; want 2, %d", st.PrivDirtySamples, st.PrivDirtyPeakMaxKB, fakeVMPrivDirtyKB)
	}
}
