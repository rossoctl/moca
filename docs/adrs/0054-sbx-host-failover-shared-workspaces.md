# ADR-0054: Sandboxes fail over between microVM hosts: shared workspaces, templates copied to every host, fencing by waiting

- **Status:** Accepted <!-- Proposed → Accepted → Superseded by ADR-NNNN / Deprecated -->
- **Date:** 2026-12-22
- **Deciders:** MOCA team
- **Spec:** [`../specs/2026-12-22-sbx-host-failover-design.md`](../specs/2026-12-22-sbx-host-failover-design.md)
- **Refines:** the [self-serve templates design](../specs/2026-12-04-self-serve-templates-without-an-operator-design.md)
  §3.1 (the worker token gains an `epoch` claim), §3.2 (a worker token is issued only to the
  building host) and §3.3 (a build's sandboxes don't move); and
  [ADR-0051](0051-template-workers-installed-by-host-agent.md)'s "issued only to the host that built
  the build". The token is still keyed to the control plane's own record (the hosts it told to copy
  the build), never to a host's self-reported inventory alone (spec §5).
- **Issues:** rossoctl/moca#1438.

## Context

When a microVM host goes away, through maintenance or a crash, every sandbox whose worker ran there
stops until the host comes back, and a lost disk loses its workspaces. A deployment can already
put the whole sandbox root on a distributed filesystem such as CephFS, but only with nothing shared
between hosts.

Facts that shape the choice:

- Restore hardlinks the golden snapshot's files and the sandbox's `workspace.img` into each VM's
  jail. Hardlinks can't cross filesystems, so snapshots, workspaces and jails must share one. It's
  all shared or nothing shared.
- Sharing everything would mix host-local state: jails and VM ids would collide, and lock files, the
  verify cache and the egress cursor are facts about one host.
- A sandbox is bound to a worker id, and the relay routes by it. That doesn't depend on the host. A
  build's worker id comes from the build, but its worker token is issued only to the host that built
  it.
- Workspace exclusion is in-process only. CephFS keeps two writers of one file coherent but doesn't
  stop them.
- In per-Exec mode nothing of a sandbox runs between commands. Its state is `workspace.img` plus its
  Redis record.
- Each command ends with a guest `sync`, but the drive runs Firecracker's `Unsafe` cache mode, so
  `workspace.img` is never fsynced on the host.
- Moca should not hold Ceph administrator credentials.

## Decision

1. **Share only workspaces.** `workspace.img` and its lease state live on the distributed
   filesystem at a path that doesn't depend on the host (`$SBX_SHARED/workspaces/<worker>/<key>`).
   Snapshots, jails, VM ids and other host-local state stay on local disk. The workspace image is
   bind-mounted into the jail instead of hardlinked. With `SBX_SHARED` unset, nothing changes.
2. **Build once, copy everywhere.** A build is sealed on one host and published to a distribution
   copy. Every eligible host copies it to local disk, checks the manifest hash and proves it with a
   probe restore. The build id and worker id are the same on every host. A worker token is issued to
   any host that holds the build.
3. **Single-host ownership per build, with an epoch.** The ownership record is part of placement.
   The epoch goes up when the owning host changes. The relay refuses an attach with a lower epoch,
   and an ownership move and an attach can't interleave: both serialize on the per-build ownership
   record, which carries a bounded `live` marker the relay refreshes, so a dead host's marker
   expires instead of blocking the move. The check fails closed: an unreadable or missing record, or a signed token with no
   epoch, is refused. It covers signed worker tokens only; static-token workers (declared
   templates not migrated to store builds, amendment v0.16) stay pinned to their host. The
   relay is upgraded first, and the worker enforces it: a relay with the check acknowledges an
   accepted attach, and a worker on shared storage serves nothing without that acknowledgement, so
   an old relay fails closed.
4. **Fence by waiting, not by Ceph eviction.** A crashed or unreachable host's build moves only
   after `T_fence`, which exceeds the time Ceph takes to evict and blocklist the client. The
   timeouts are filesystem-wide and read with moca's own Ceph credential; the control plane keeps
   each host's last report and uses the largest, including the failed host's. Measured:
   about 60 s (`session_timeout`) with another client waiting for its caps, within 1–3 s of a
   contending open after that, and 109 s with no contention. The target is about 220 s, counting the worker's lag in noticing
   the detach, its in-flight Execs' fsync bound (the self-fence timer starts only after it) and the
   fence's own flush bound; the default stays 330 s (`session_autoclose`) until a frozen-client run confirms it. Workers fence themselves
   on losing the relay or their shared storage, and fail an exec whose fsync exceeds a bound below
   `session_timeout`, because an fsync that spans an eviction can report success for lost data. A
   worker writes no shared state before it has attached with a current epoch. A planned drain
   releases ownership and switches over at once.
5. **A finished per-Exec exec is durable.** The worker fsyncs `workspace.img` before it reports an
   exec done. A lease keeps files as of its last end: its Execs get no per-command sync.
   On CephFS this was measured at a few milliseconds for typical writes, and about 0.1 s for 128 MiB.
6. **Lease and process mode fall back to per-Exec on a move**, through the existing
   `worker_restart` end with a new reason, `host_moved`. A drain keeps every file; a crash keeps
   files as of the lease's last end.

### Amended (spec v0.14, 2026-12-25): host failover plan 4b

Plan 4b closes the two safety gaps crash takeover left open, in the partition where a host keeps
CephFS but loses both the relay and the control plane. What it decided, and why:

- **A fence with storage in doubt force-unmounts the shared root.** A fence whose bounded flush
  finished exits 75 and restarts as before. Any other (storage lost, a flush step that timed out, a
  freeze) closes the host's start gate, calls `umount2(MNT_FORCE)` on the shared mount, files a
  recovery request and exits 76, which systemd does not restart. The worker cuts, not the host
  agent: the chain from a worker's exit to an agent's unmount has a latency nobody bounds, and a
  worker stuck in D state never exits. A forced unmount aborts the client's requests and discards
  its dirty pages, so a timed-out `syncfs` no longer leaves the kernel writing back after the move.
  A live run (spec §9.4) showed it frees calls stuck in D state, even when it answers `EBUSY`.
- **The host recovers the mount.** A path-activated unit in the host's mount namespace stops the
  shared workers, waits for them, detaches the old mount, remounts it (from the operator's 0600
  fstab file with `noshare`, so the key is in no argv, or from an outside provisioner's script) and
  probes it before it opens the gate. Shared workers start only behind that gate. A fresh mount is
  accepted by a write-and-fsync probe, not by a new device number: the run saw a freed number
  reused at once.
- **A worker that finds it was frozen fences at once, with no flush.** A 1 s ticker on
  `CLOCK_BOOTTIME` that fires more than 5 s late means the process was stopped. `T_fence` adds that
  6 s to the Ceph side, which takes the default from 330 s to 336 s; the target stays 220 s.
- **A host's own `stale` or `unreachable` report starts a takeover.** Such a host can no longer write,
  so its builds are orphaned though its agent keeps reporting. The report starts the full wait; it
  does not shorten it. A move target must report its shared root `ok`.
- **The relay sends a liveness frame to a worker that asks**, so a worker notices a dead relay in
  15 s instead of 40. It is claimed in the takeover wait only by a worker that requires it
  (`SH_RELAY_LIVENESS=1`), since what a worker enforces bounds the wait, not what it last saw. It is
  off by default: at the default the Ceph side dominates, so it shortens no wait yet.

What remains: bytes already handed to TCP before the cut, on an OSD path that stalled while the
MDS path held, are a narrowed runbook warning rather than a term in `T_fence`; and a freeze of the
worker process alone (a `SIGSTOP` or a debugger) leaves its VMs writing, so operators must never
stop or trace a shared worker, and detecting it from the host is plan 4c's, with the maintenance
drain. Status stays Proposed (superseded by the 2026-12-29 amendment below: Accepted).

### Amended (spec v0.15, 2026-12-26): host failover plan 4c

Plan 4c builds the operations half: the maintenance drain, an operator view, the client's waits at
create and activation, and the host's watch for a stopped worker. What it decided, and why:

- **A drain releases ownership with an epoch-checked move on the host's attested stop, with no
  fence wait.** The drain is a host setting, kept with the host's narrowing in the template store
  (any admin sets it; only an admin named in the settings clears it, since a drain only takes
  capacity away). For each build it can move, the control plane lists it in the draining host's
  wanted state; the host agent asks the worker to drain over its control socket, stops it, checks
  that the process exited cleanly and its cgroups are empty, and reports the release. The control
  plane checks every condition again and moves the record to the target at the next epoch in one
  script, refused while any relay holds a live session. One step, with no intermediate mark: a mark
  followed by a later move would leave a window for an attach through a relay that does not read
  it. The worker's drained answer means its pool was closed and the shared root synced with storage
  healthy; storage in doubt during the drain is a fence (exit 76), never a drained answer. Only a
  drain releases ownership; idle stops, displacement and preemption keep it.
- **A drain never stops a worker it cannot move.** A build with no target, on a host whose agent or
  shared root cannot drain, or one no relay of this release has epoch-checked yet, is held running
  with its reason, shown in the operator view. Stopping it would make its sandboxes unavailable
  until someone acts.
- **The relay does not change.** The worker refuses new work once asked, and the mint, the create
  and the activation answer `503 host_unavailable` with `draining: true` from the first wanted
  answer that lists the build, so no new token points at the draining worker. A per-Exec relay flag
  would need the drain state on the Exec path and would still race an Exec already forwarded; the
  pool's lock is the one place where "admitted before the drain or refused after" is decidable.
- **A drained lease ends `host_drained`, and its notice says every file is kept,** only after the
  guest's sync and the host's fsync both returned; one whose sync did not return is left open and
  ends `host_moved`, whose notice promises only the last end.
- **The host watches for a stopped shared worker and cuts under it, so the v0.14 known limit is
  closed.** A host-namespace loop that never touches the mount kills a shared worker that stays
  stopped (`SIGSTOP`, a debugger, a frozen cgroup) for 10 s by default, with its VMs, and cuts the
  shared mount in the worker fence's order. Its bound is the setting plus twice its heartbeat's
  5 s window, 20 s by default, and joins the takeover wait as the larger of it and the fence's flush
  bound, not a sum: no number changes (336 s default, 220 s target, 195 s with the frame). A shared
  host whose agent does not report the bound, with a fresh heartbeat, keeps failover off for the
  whole deployment. A legitimate trace of a shared worker (a debugger, a core dump, a checkpoint)
  is killed after the bound, and a false stop cuts the mount for every shared worker on the host.

**One replica per template store.** The template store has one writer, so a deployment with it runs
one control-plane replica (its Deployment recreates the pod rather than rolling it), and the drain
is decided there. A second replica would first need a store all replicas share, and it would then
meet this: the draining 503 comes from each replica's own memory, and a replica that has not heard the draining host's inventory sets no drain state (it cannot
tell a release from a hold without the host's view and its drain failures), so its mints rely on
the worker's `worker_stopping:` refusal and the client's re-mint until the move lands. A
control-plane restart forgets a host's drain failures (each failed build is listed again, and the
agent re-sends its failure) and counts the move's due time again from its own first release.

What remains: the two-host live run of a drain is deferred to the failover release gate, with the
crash acceptance; the default template stays on its hosts until it is copied builds. Status stays
Proposed (superseded by the 2026-12-29 amendment below: Accepted).

### Amended (spec v0.16, 2026-12-27): host failover plan 5

Plan 5 is the last rollout item: the default template as store builds that fail over, and the
move of its sandboxes off the per-host static-token workers. What it decided, and why:

- **The default template is a replica set of one template, not one build and not N templates.** A
  deployment that spread its default over hosts declared one template per host, one worker each,
  and nothing chose among them. An admin now makes N store builds of the template `default` (N 1 to
  8, the admin's, one per old per-host worker), each with its own handle, worker, build id and
  ownership record, so the ownership, copies, tokens and holds of plans 2 to 4c apply to each
  unchanged. One build would put every default VM on one host, halving the capacity; one build id
  with N owners would rewrite every record keyed by build id.
- **Each replica is built on its own host, and a create chooses a member.** The claim gives a
  replica to its build host while that host is heard, and the builder becomes the owner, so the
  spread is made where the build is made, with no change to placement. A tagged or staged set is
  always wanted, with no lease, as the old workers always ran. A bare `default` resolves to a
  member a create would not refuse, by a hash of the sandbox id.
- **Replicas are kept apart by a preference on every move, never a hold.** A move's target ranks
  hosts by how many of the unit's siblings they own before their running count. A hold would leave
  a two-host drain unable to move any replica, the opposite of what a drain is for. So a drain or a
  crash can leave two replicas on one host; an admin's one-build move (a drain of one worker, with
  every drain hold) restores the spread. Automatic rebalance is not built: each would end a
  replica's leases with nobody asking.
- **The migration moves files first and records second, one old worker at a time.** The control
  plane decides and answers `503 host_unavailable` with `migrating` for the old worker's sandboxes;
  the host agent drains, stops, disables and attests the old worker, then moves each workspace and
  its lease state into the replica's shared root (a rename, or a copy verified by size, mode, mtime
  and sha256, journaled and reversible), and reports; only then does the control plane rewrite each
  record that names the old worker, conditionally. A record therefore never names a worker whose
  root lacks its workspace. Any failure before the report moves the files back and starts the old
  worker; once the agent has reported, it follows the control plane's answer, never its own guess.
  A done migration has an undo until its old build is retired, the point of no return. Keeping the
  old worker id on the new build, or rewriting lazily at mint, was rejected: every reader of a
  record's worker would need the mapping for good.
- **A moved build's owner gets its egress credentials.** The credential route admitted only the
  host that built a build, so every egress sandbox a crash or a drain moved lost its credentials: a
  defect of plans 4 and 4c, fixed here because the default is the first egress build that moves. It
  now admits the host the ownership record names, and no other; it fails closed on a malformed or
  unreadable record.
- **A worker refuses an Exec for a key an undo moved out of its root**, for a token's longest life,
  since a token minted before the undo still routes to it. It is the plan's one worker change; the
  relay and the proto do not change.

What remained, the migration end to end, ran at the failover release gate with the crash and drain
runs (below).

**Amendment (2026-12-29): the release gate passed; Accepted.** The two-host runs (spec §9.7) passed
every acceptance on two hosts sharing a CephFS, with two fixes the gate found and that merged with
it: a shared host renews an agent-installed worker's token before it starts it, since a worker
stopped by a release, a drain or a takeover kept a token at an epoch the relay refuses once the
build moves back (rossoctl/moca#1459); and a host that loses its shared root is found and taken over
when no worker's fence says so, with `recovering` now counted lost (rossoctl/moca#1461, API 1.69.0).
Acceptance 1 is met at the default `T_fence`: 426 s against the 450 s budget. One condition the gate
added: a host with `SBX_SHARED` on CephFS needs a kernel whose CephFS client does not lose sparse
writes (Ubuntu 24.04's GA 6.8 kernel loses them; its 7.0 HWE kernel does not; spec §9.7).

## Consequences

- Users keep their sandboxes and files across host maintenance and crashes. A crash costs minutes
  of `503 host_unavailable`, and the interrupted exec. After a crash, a lease keeps its files only
  as of its last end (decision 5, spec §6.6).
- Every eligible host stores a local copy of every build, so disk use grows with the number of hosts.
  Memory doesn't, since a held build that isn't running costs no RAM.
- Snapshots must restore across hosts. That requires the same CPU model and VMM version, checked by
  a probe restore per host. A host that fails gets no failover for that build.
- Every per-Exec exec pays one fsync, and a lease pays one at each of its ends, whether or not
  failover is on.
- `T_fence` depends on the cluster's Ceph settings. Failover is off on a host that can't report them,
  or that reports blocklisting off.
- Two open risks until plan 4b, in one partition: a host that keeps CephFS but loses both the
  relay and the control plane. Its kernel could keep writing back dirty pages after a `syncfs` that
  timed out, and a host that froze and thawed into that partition self-fenced only after the thaw,
  past the move. Plan 4b closes both (the amendment above, spec §6.4), leaving the narrowed
  in-flight residual and the worker-only freeze, which plan 4c's watch closes.
- A drain moves only builds another host already holds; one with no target, and every
  static-token worker not migrated, stays on the drained host and keeps running.
- Each replica of the default is copied to every shared host: N snapshots per host.
- The relay must be upgraded before the control plane's failover is turned on: only a relay with
  the 60 s live-lost drop makes a lapsed live marker mean the old worker stopped. Its live writes
  mark the ownership record, and a build without the mark does not move (`relay_too_old`). That
  drop is armed whenever the relay checks epochs, so a Redis stall over 60 s ends checked attaches
  and their in-flight Execs even with the control plane's failover off (the safe direction).
- Not decided here: live migration, shared golden snapshots, running one build on several hosts at
  once, and failover for the container tier.

## Alternatives considered

- **Share the whole sandbox root.** VM ids and jails would collide, host-local lock and cursor
  files would be shared, and nothing would make a workspace exclusive.
- **Rebuild templates on every host.** Each host would get a new build id and worker id, so failover
  would have to rewrite every sandbox record, and the hosts' builds could drift apart.
- **Evict the dead client through Ceph.** The eviction would be immediate, so takeover would wait
  only for the relay to declare the worker dead (about 30 s, its keepalive) instead of about 220 s (336 s at the default),
  but moca would need Ceph administrator credentials.
- **Accept losing the page-cache window** (up to about 30 s of finished commands' writes on a
  crash). The measured fsync cost made durability cheap enough to take for per-Exec execs. For
  lease Execs this trade is taken: a per-command sync would cost every lease command, against what
  lease mode is for (spec §6.6).
