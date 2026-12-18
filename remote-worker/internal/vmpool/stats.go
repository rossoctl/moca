package vmpool

// Stats is spec §7.1's vocabulary, kept apart on purpose. The dishonest number
// available here is "we ran 5,000 microVMs on one host": standbys are paused and
// CoW-shared, so that count inflates almost arbitrarily. StandbysResident is a
// memory-and-process statement, NOT a throughput claim; only InFlight is the
// resource-consuming quantity a knee applies to.
type Stats struct {
	InFlight             int   // VMs actually running a command
	ActiveRuns           int   // distinct workspace_keys with a live pool
	ParkedRuns           int   // RunParked keys: a workspace with zero standbys
	StandbysResident     int   // total paused VMs
	IdleStandbyResidency int   // standbys of runs idle > StandbyIdle/2 (spec §7.1)
	CommittedBytes       int64 // what the memory gate is holding against MaxCommittedBytes
	// StandbyCommittedBytes is the PAUSED component of CommittedBytes (#644): the
	// dirty-page charge of every ready standby. Reported beside CommittedBytes —
	// and never instead of it — because only the pair answers the question a
	// density ladder stops on: was the ceiling the running VMs (a real memory
	// bound) or the standby booking (bookkeeping)? Running VMs make up the
	// difference, CommittedBytes - StandbyCommittedBytes, each at full PerVMBytes.
	StandbyCommittedBytes int64

	WarmAcquires uint64
	ColdAcquires map[ColdCause]uint64
	Refusals     map[RefusalReason]uint64
	// Releases counts the relay's Release calls by outcome (#338): released, kept_busy,
	// unknown_key. A refused one (an invalid key, a closed pool) is not counted here.
	Releases          map[ReleaseOutcome]uint64
	Replenishments    uint64
	ReplenishFailures uint64
	DestroyFailures   uint64
	// ReapsInline counts deferred reaps that ran on the caller's goroutine because the
	// reaper's queue was full -- i.e. teardowns that paid today's synchronous cost anyway.
	// Nonzero means the reaper is saturated, which is the first thing to check when a
	// deferral arm measures flat: the arm was partly not applied.
	ReapsInline uint64
	// BarrierUnobserved counts teardowns whose descriptor barrier could not be read, each of
	// which fell back to reaping synchronously under execGate. A SEPARATE reason from
	// ReapsInline, and separate from DestroyFailures: the destroy succeeded, it just did not
	// get to be deferred. Folding it into DestroyFailures made one VM contribute twice when
	// its barrier was unreadable AND its reap then failed, which over-reports against the VM
	// count -- the ratio you would use to decide whether the fallback is firing.
	BarrierUnobserved uint64
	// TimeoutsClamped counts Execs whose timeout_s this package had to bound
	// (clampTimeoutS): absent/zero, or above MaxExecTimeoutS. A nonzero and growing
	// figure is a caller-side fact, not a pool fault — most likely a relay that omits
	// the field — and it is the only visibility on it after the first log line.
	TimeoutsClamped uint64
	// BudgetEvictions counts standbys shed by evictForBudgetLocked: user-visible memory
	// refusals (#452) that were turned into somebody else's cold acquire instead. The
	// lease ticker sheds standbys the same way, and counts them here, when measured lease
	// charges have grown past the budget (sweepLeases).
	//
	// READ IT AGAINST Refusals[RefuseMemoryBudget], because only the pair distinguishes
	// the two states. Evictions rising while that stays flat is the mechanism absorbing
	// the pressure. BOTH rising together means eviction has run out of idle standbys to
	// take, and MICROVM_MAX_COMMITTED_MB is genuinely too small for the number of
	// distinct sessions this host sees — the sizing question #452 is about, which no
	// amount of eviction answers.
	//
	// It is also the cost line for the trade, stated honestly: each eviction is a cold
	// acquire a quiet session pays on its next turn. Large here against a small
	// ColdAcquires[ColdParked] means this is churning standbys rather than relieving
	// anything.
	BudgetEvictions uint64

	// Lease mode (lease.go), all zero on a worker that never served a lease. LeaseVMs
	// counts live lease VMs, idle or not; LeaseExecuting those inside an Exec's Run
	// (InFlight counts per-Exec VMs only). LeaseCommittedBytes is the lease component
	// of CommittedBytes (spec §6's third accounting class). LeaseEnds counts ended
	// leases by spec §4.1 reason, worker_restart included (counted by the process that
	// reports it).
	LeaseVMs            int
	LeaseExecuting      int
	LeaseCommittedBytes int64
	LeaseEnds           map[LeaseEndReason]uint64

	// Lease hints (lease_hints.go). LeaseHints counts hints by outcome, and NoLease the
	// applied or repeated ones on a workspace with no live lease. LeaseHintSessions is the
	// session records held now, gone ones excluded; Evicted counts records dropped at
	// MaxHintSessions, Lost the sessions marked gone at keepalive loss, and
	// LinesSuppressed the hint and session lines over a workspace's log budget.
	LeaseHints               map[HintOutcome]uint64
	LeaseHintsNoLease        uint64
	LeaseHintSessions        int
	LeaseHintSessionsEvicted uint64
	LeaseHintSessionsLost    uint64
	LeaseHintLinesSuppressed uint64

	// Memory peaks over this worker's Execs (#1064 item 3), which is PER BUILD: a worker
	// serves exactly one template build, so its whole life is that build and these reset
	// when it restarts. Guest* is the guest's own MemTotal-MemAvailable peak, the figure a
	// guest size is set from; PrivDirty* is the VMM's Private_Dirty peak, the figure the
	// per-VM budget is set from. Both p95s are nearest-rank and rounded up to a 16 MiB
	// bucket (mempeaks.go), never interpolated.
	//
	// READ EACH AGAINST ITS SAMPLE COUNT, which is why the counts are reported: a p95 over
	// 3 Execs is not the same claim as one over 30,000. The two counts can differ legitimately
	// -- a launcher without the vmmMemReporter seam measures no host figure while the guest
	// figure is real -- and 0 samples means NOT MEASURED, not "no memory used".
	GuestPeakMaxKB     int64
	GuestPeakP95KB     int64
	GuestPeakSamples   uint64
	PrivDirtyPeakMaxKB int64
	PrivDirtyPeakP95KB int64
	PrivDirtySamples   uint64

	// OOM kills over this worker's Execs (#1117), per build for the same reason: OOMKills is
	// the total the guests reported (Result.OOMKills), OOMKillSamples the Execs that reported
	// one. 0 samples means not measured (older guest agents), not "no kills".
	OOMKills       uint64
	OOMKillSamples uint64
}

// counters is the mutable half. A mutex over two small maps rather than atomics
// per key: this is read once per scrape and written once per Exec.
type counters struct {
	mu                notifyMutex
	warm              uint64
	cold              map[ColdCause]uint64
	refusals          map[RefusalReason]uint64
	replenishments    uint64
	replenishFailures uint64
	destroyFailures   uint64
	barrierUnobs      uint64
	timeoutsClamped   uint64
	budgetEvictions   uint64
	leaseEnds         map[LeaseEndReason]uint64
	releases          map[ReleaseOutcome]uint64
	hints             map[HintOutcome]uint64
	hintEvicted       uint64
	hintLost          uint64
	hintNoLeases      uint64
	hintSuppressed    uint64
	guestPeak         memPeaks
	privDirtyPeak     memPeaks
	oomKills          uint64
	oomKillSamples    uint64
}

func newCounters() *counters {
	return &counters{cold: map[ColdCause]uint64{}, refusals: map[RefusalReason]uint64{}, leaseEnds: map[LeaseEndReason]uint64{},
		releases: map[ReleaseOutcome]uint64{}, hints: map[HintOutcome]uint64{}}
}

func (c *counters) warmAcquire() { c.mu.Lock(); c.warm++; c.mu.Unlock() }

func (c *counters) coldAcquire(cause ColdCause) { c.mu.Lock(); c.cold[cause]++; c.mu.Unlock() }

func (c *counters) refuse(r RefusalReason) { c.mu.Lock(); c.refusals[r]++; c.mu.Unlock() }

func (c *counters) released(o ReleaseOutcome) { c.mu.Lock(); c.releases[o]++; c.mu.Unlock() }

func (c *counters) replenished() { c.mu.Lock(); c.replenishments++; c.mu.Unlock() }

func (c *counters) replenishFailed() { c.mu.Lock(); c.replenishFailures++; c.mu.Unlock() }

func (c *counters) destroyFailed() { c.mu.Lock(); c.destroyFailures++; c.mu.Unlock() }

func (c *counters) barrierUnobserved() { c.mu.Lock(); c.barrierUnobs++; c.mu.Unlock() }

func (c *counters) timeoutClamped() { c.mu.Lock(); c.timeoutsClamped++; c.mu.Unlock() }

// leaseEnded is called with pool.mu held (endLeaseLocked), safe for evicted's reason.
func (c *counters) leaseEnded(r LeaseEndReason) { c.mu.Lock(); c.leaseEnds[r]++; c.mu.Unlock() }

func (c *counters) hinted(o HintOutcome) { c.mu.Lock(); c.hints[o]++; c.mu.Unlock() }
func (c *counters) hintSessionEvicted()  { c.mu.Lock(); c.hintEvicted++; c.mu.Unlock() }
func (c *counters) hintSessionLost()     { c.mu.Lock(); c.hintLost++; c.mu.Unlock() }
func (c *counters) hintNoLease()         { c.mu.Lock(); c.hintNoLeases++; c.mu.Unlock() }
func (c *counters) hintLineSuppressed()  { c.mu.Lock(); c.hintSuppressed++; c.mu.Unlock() }

// memPeaked records one Exec's two memory peaks, in KiB. Called once per Exec, from the
// site that already stamps them onto the Exec's phases. Either figure may be 0, which
// mempeaks.go drops rather than counting as a sample.
func (c *counters) memPeaked(guestKB, privDirtyKB int64) {
	c.mu.Lock()
	c.guestPeak.add(guestKB)
	c.privDirtyPeak.add(privDirtyKB)
	c.mu.Unlock()
}

// oomKilled records one Exec's OOM-kill count, from the same site as memPeaked. nil is
// "not measured", and not a sample.
func (c *counters) oomKilled(n *int64) {
	if n == nil || *n < 0 {
		return
	}
	c.mu.Lock()
	c.oomKills += uint64(*n)
	c.oomKillSamples++
	c.mu.Unlock()
}

// evicted is called with pool.mu HELD (evictForBudgetLocked). Safe, and the only
// counter that is: counters has its own mutex and never reaches back into the pool, so
// the two locks are always taken in this order and never the other.
func (c *counters) evicted() { c.mu.Lock(); c.budgetEvictions++; c.mu.Unlock() }

func (c *counters) snapshot(into *Stats) {
	c.mu.Lock()
	defer c.mu.unlockQuiet()
	into.WarmAcquires = c.warm
	into.Replenishments = c.replenishments
	into.ReplenishFailures = c.replenishFailures
	into.DestroyFailures = c.destroyFailures
	into.BarrierUnobserved = c.barrierUnobs
	into.TimeoutsClamped = c.timeoutsClamped
	into.BudgetEvictions = c.budgetEvictions
	into.GuestPeakMaxKB, into.GuestPeakP95KB, into.GuestPeakSamples = c.guestPeak.max, c.guestPeak.p95(), c.guestPeak.n
	into.PrivDirtyPeakMaxKB, into.PrivDirtyPeakP95KB, into.PrivDirtySamples = c.privDirtyPeak.max, c.privDirtyPeak.p95(), c.privDirtyPeak.n
	into.OOMKills, into.OOMKillSamples = c.oomKills, c.oomKillSamples
	into.ColdAcquires = make(map[ColdCause]uint64, len(c.cold))
	for k, v := range c.cold {
		into.ColdAcquires[k] = v
	}
	into.Refusals = make(map[RefusalReason]uint64, len(c.refusals))
	for k, v := range c.refusals {
		into.Refusals[k] = v
	}
	into.Releases = make(map[ReleaseOutcome]uint64, len(c.releases))
	for k, v := range c.releases {
		into.Releases[k] = v
	}
	into.LeaseEnds = make(map[LeaseEndReason]uint64, len(c.leaseEnds))
	for k, v := range c.leaseEnds {
		into.LeaseEnds[k] = v
	}
	into.LeaseHints = make(map[HintOutcome]uint64, len(c.hints))
	for k, v := range c.hints {
		into.LeaseHints[k] = v
	}
	into.LeaseHintSessionsEvicted = c.hintEvicted
	into.LeaseHintSessionsLost = c.hintLost
	into.LeaseHintsNoLease = c.hintNoLeases
	into.LeaseHintLinesSuppressed = c.hintSuppressed
}
