package vmpool

// The per-build half of #1064: one worker serves exactly one template build, so the max and
// p95 of its Execs' memory peaks over the worker's life ARE that build's figures, and its
// /stats is already per build. The per-Exec figures themselves are vmmmem.go (host side) and
// the guest's own reply (Result.GuestPeakKB); this only accumulates them.
//
// WHY A HISTOGRAM. The max is trivially O(1); a p95 is not. Keeping every sample would grow
// without bound on a worker that serves millions of Execs over a deployment's life, and a ring
// of the last N samples would quietly answer a different question -- the last N Execs, not the
// build. A fixed-granularity histogram answers the asked question at constant memory, at the
// cost of rounding the p95 up to a bucket bound.

const (
	// 16 MiB buckets up to 8 GiB: 512 buckets, 2 KiB per figure. These figures size a
	// 2048-4096 MiB guest (#1064's measurements), so a p95 rounded up to the next 16 MiB is
	// precision to spare. Anything above the last bound lands in it and reads as ">= 8 GiB",
	// which no guest this tier runs reaches.
	memBucketKB = 16 * 1024
	memBuckets  = 8 * 1024 * 1024 / memBucketKB
)

// memPeaks is one figure's per-build accumulator. Not safe for concurrent use: it lives
// inside counters, under its mutex.
type memPeaks struct {
	n      uint64
	max    int64
	bucket [memBuckets]uint32
}

// add records one Exec's peak. A kb of 0 or less is NOT a sample: it is this tier's "not
// measured" -- a launcher without the vmmMemReporter seam, or a guest reply without the
// figure -- and counting it as a zero-byte Exec would drag every percentile down and make a
// worker that measures nothing indistinguishable from one whose Execs use no memory.
func (m *memPeaks) add(kb int64) {
	if kb <= 0 {
		return
	}
	m.n++
	if kb > m.max {
		m.max = kb
	}
	i := (kb - 1) / memBucketKB
	if i >= memBuckets {
		i = memBuckets - 1
	}
	m.bucket[i]++
}

// p95 is the upper bound of the bucket the 95th sample falls in, clamped to the observed max.
// Nearest-rank (rank ceil(0.95n)) and rounded UP rather than interpolated: a figure an
// operator sizes a template from must never understate what the build needed. Not the same
// number as vmpoolctl's pct, which rounds an index instead (round(0.95*(n-1))) and so can
// land one rank lower. 0 if nothing was measured, which is the same "not measured" as max.
func (m *memPeaks) p95() int64 {
	if m.n == 0 {
		return 0
	}
	want := (m.n*95 + 99) / 100 // ceil(n * 0.95), and at least 1
	var seen uint64
	for i, c := range m.bucket {
		seen += uint64(c)
		if seen >= want {
			// The max is the honest answer whenever the bucket's bound would exceed it (which
			// also makes small sample counts exact), and for the LAST bucket, which has no
			// bound: its samples are only known to be above its floor, so its bound would
			// understate a figure above 8 GiB.
			if ub := int64(i+1) * memBucketKB; ub < m.max && i < memBuckets-1 {
				return ub
			}
			return m.max
		}
	}
	return m.max
}
