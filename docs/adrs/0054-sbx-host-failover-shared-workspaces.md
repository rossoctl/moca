# ADR-0054: Sandboxes fail over between microVM hosts: shared workspaces, templates copied to every host, fencing by waiting

- **Status:** Proposed <!-- Proposed → Accepted → Superseded by ADR-NNNN / Deprecated -->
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
   templates, and the default template until it is copied builds) stay pinned to their host. The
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
- Two open risks, until plan 4b, in one partition: a host that keeps CephFS but loses both the
  relay and the control plane. Its kernel can keep writing back dirty pages after a `syncfs` that
  timed out, and a host that froze and thaws into that partition before its Ceph session is
  auto-closed self-fences only after the thaw, past the move. Either can write to a workspace
  another host now serves, so a deployment where that partition is possible should not rely on
  `SH_FAILOVER` (spec §6.4).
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
  only for the relay to declare the worker dead (about 30 s, its keepalive) instead of about 220 s (330 s at the default),
  but moca would need Ceph administrator credentials.
- **Accept losing the page-cache window** (up to about 30 s of finished commands' writes on a
  crash). The measured fsync cost made durability cheap enough to take for per-Exec execs. For
  lease Execs this trade is taken: a per-command sync would cost every lease command, against what
  lease mode is for (spec §6.6).
