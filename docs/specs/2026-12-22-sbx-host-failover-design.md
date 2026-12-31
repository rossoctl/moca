# SBX0 — A sandbox survives the loss of its host — Design

Version: 0.17 — December 28, 2026
Status: Implemented; live acceptance passed at the failover release gate, 2026-12-28 (§9.7);
ADR-0054 Accepted. Plans 1–5, 4b and 4c are built: the worker (plan 1, rossoctl/moca#1443,
measured in §9.3), the ownership record and the relay's epoch check (plan 2, §6.2), the
distribution copy, the probe restore, tokens for assigned holders and placement's pin to the owner
(plan 3, §5, §6.2), crash takeover (plan 4, §6.4, §7), its safety gaps (plan 4b: the
relay-to-worker liveness frame, the freeze fence, the worker's cut of the shared mount, the host's
mount recovery and its stale-root report; §6.3, §6.4, §6.7, §9.4), and its operations half (plan
4c: the maintenance drain and its ownership release, the operator view, `mocactl`'s waits on create
and activate, and the host's stopped-worker watch; §6.2, §6.4, §6.5, §7), and plan 5 (the default
template as a replica set of store builds, its migration from the per-host static workers,
anti-affinity on every move, the one-build move, the egress credentials of a moved build, and the
clear of a sticky `incompatible` copy; §5, §6.4, §6.5, §7, §10 item 6). Every rollout item is built.
Plan 4c's live run of the watch is §9.5 and plan 5's of the move script on CephFS is §9.6; the
two-host runs at the failover release gate (plan 4's crash acceptance, plan 4c's drain, plan 5's
migration end to end) are §9.7: every acceptance passes with its fixes (rossoctl/moca#1459,
rossoctl/moca#1461).
v0.2 records the fencing experiment (§9.1) and the snapshot portability and copy cost experiments
(§9.2): Ceph evicts a partitioned client at `session_timeout`
when another client wants its caps, so the takeover target is about 100 s (§6.4; 190 s at v0.10, 220 s since v0.13); and an fsync that
spans an eviction can report success for lost data, so a bound on it is added (§6.7).
v0.3 answers the design review: the fencing timeouts are filesystem-wide and read with moca's own
credential (§6.4); the epoch check fails closed and failover waits for every relay to carry it
(§6.2, §10); the 16 GiB-memfile portability case stays open (§9, §9.2).
v0.4 answers the re-review: ownership records exist before failover is turned on (§6.2, §10);
static-token workers stay outside failover (§6.2, §11); the exec fsync is part of every deployment's
latency budget (§1.2, §3); `T_fsync` bounds the report, not the syscall (§6.7); references re-derived
at `c3aedcb4`.
v0.5: the signed worker-token path cited correctly (§6.2); missing ownership records heal on the
next wanted-state pass (§6.2); acceptance 1 scoped to store builds; the forced-unmount recovery gets
an experiment and a fallback (§6.7, §9 item 6).
v0.6: fencing repeated (eviction on contention in four runs, uncontended eviction at 109 s) and
mount recovery measured: unmount recovers, `recover_session=clean` doesn't (§6.3, §6.4, §6.7, §9.1).
v0.7: the relay, not the worker, stamps the upgrade-gate marker (§10); tokens for holders stay keyed
to the control plane's copy assignment (§5, ADR-0051); disk in copy eligibility (§5); `T_fsync` gets
a setting and its invariant (§8); acceptance 1's budget (§1.2); the `Writeback` route's cost (§6.6).
v0.8: the worker enforces the relay upgrade through a relay `welcome` on attach, since no record can
show an old or idle relay (§10); a move and an attach can't interleave (§6.2); the detection step in
acceptance 1's budget (§1.2); the disk rule's inputs named (§5, §8); measured eviction stated as
measured (§6.3, §6.4, §6.7).
v0.9: the move/attach guard serializes on the per-build ownership key with a bounded `live`
marker, not on presence (§6.2); `SH_WELCOME_SECONDS` and what a worker does without a welcome
(§10 item 4); the janitor frees nothing on a shared root (§6.3).
v0.10, from building the worker (plan 1): `T_fence` counts the worker's lag in noticing the
detach and the fence's own flush bound, which moves the target from 100 s to 190 s (§6.4, §1.2);
a lease keeps files as of its last end, not every exec's (§6.6, §7, §1.2); the bind-mounted
workspace and the fsync measured in a real VM (§9.3); `T_detect` and `T_flush` in §8; the two writes
before attach named (§6.3).
v0.11, from building the ownership record (plan 2): one hash field per build, every check-and-write
a Lua script instead of a `WATCH` transaction; the relay admits a record epoch at or below the
token's, and clears only the live marker it wrote (`liveEpoch`); the wanted-state pass's heal is the
backfill, with no separate boot step; the worker-token route writes and checks the record (§6.2); a
worker that is not serving yet refuses an Exec as `worker_starting:`, retryable (§6.3); the liveness
frame is plan 4's (§6.4); placement's pin to the owner comes with copies, plan 3 (§10 item 3).
v0.12, from building the distribution copy (plan 3): §5 as built: the distribution route and the
wanted answer's `publish`, `copy` and `unpublish`; `microvm-worker -probe-restore` and its exit
codes, a second probe failure in a row making a host `incompatible`; `COPY_RETRY_S`; the disk rule
counts the copies pending on the host; `unpublish` waits for the inventories' `copying`, for at
most `HOST_STALE_S` (360 s) per host; a token for
the builder or an assigned host holding the build, never after `incompatible`, and the assignee
never writes the ownership record. §6.2: placement pins a build to its owner (with worker tokens
on), else its builder, and preemption follows the pin. §10 item 3 built.
v0.13, from building crash takeover (plan 4): the Ceph settings come from the operator, set per host
(`SBX_CEPH_*`), since a KVM host has no Ceph CLI or keyring (§6.4, §8); hosts' last reports are kept
in Redis (`sbx:host-fence`), so the wait survives a control-plane restart (§6.4); the orphan clock
starts at the first sweep that observes the orphan, `orphanAt`, not at the detach (§6.4, §1.2); a
move lands only on the orphan mark it waited on (`expectOrphanAt`, answer `reset`), and the relay
drops a session whose live writes stop landing for 60 s, below the 90 s live window (§6.2);
`T_fsync` joins the workers' side of `T_fence`, since the self-fence timer starts only after the
in-flight Execs' fsync, which moves the target from 190 s to 220 s and leaves the default at 330 s
(§6.4); `T_ceph` stays `session_autoclose` until a frozen-client run confirms `session_timeout`; the
`503 host_unavailable` answer and the `host_moved` lease end as built (§6.4, §7); an open risk, the
kernel's writeback after a timed-out `syncfs` on a host that keeps CephFS, stated (§6.4); the
drain, the liveness frame and the mount recovery are plan 4b (§10).
v0.14, from building plan 4b: the relay sends a liveness frame every 5 s to a worker that asks, and
`T_detect` is 15 s for a worker that requires it (`SH_RELAY_LIVENESS=1`), else 40; `-fence-times`
reports what the worker enforces, not what it last saw (§6.4, §8). A worker that finds it was frozen
(a 1 s ticker on `CLOCK_BOOTTIME` more than 5 s late) fences at once, with no flush, and
`T_fence` adds `T_freeze` (6 s) to the Ceph side, `T_ceph` meaning the time after which a frozen
client can no longer resume (§6.4, §8). A fence ends in one of two exits: 75 for a relay loss whose
bounded flush finished, 76 for storage in doubt, after the worker has closed the host's start gate,
force-unmounted the shared root and filed a recovery request (§6.3, §6.7). A host-namespace unit
recovers the mount (cut, stop the writers, wait, detach, remount with `noshare`, probe), shared
workers start only behind its gate, and the agent reports `sharedRoot`; the plan's device-number
check was dropped, since §9.4 saw a freed number reused (§6.7). A host that reports its shared root
`stale` or `unreachable` is lost though it keeps reporting; the report starts the wait and does not
shorten it, and a move target must report `ok` (§6.4). Both §6.4 open risks are closed, with one
narrowed residual and one known limit (§6.4). §9 item 6 is done (§9.4): `umount -f` frees calls
stuck in D state. The drain moves to plan 4c (§6.5, §7, §10). The default `T_fence` is 336 s, the
target 220 s, 195 s with the frame required. API 1.66.0.
v0.15, from building plan 4c: the maintenance drain as built (§6.5). It is a host setting, kept
with the host's narrowing in the template store's `hosts.json`, set by any admin and cleared only by
a settings admin (`PUT`/`DELETE /v1/hosts/{host}/drain`); a draining host takes no new unpinned
build and is no move target. The control plane releases each build it can move and holds every
other running, with a reason: a drain never stops a worker it cannot move. The agent asks the worker
to drain over its control socket, and storage in doubt during the drain is a fence (exit 76), never
a drained answer. The release is one epoch-checked step on the host's attested stop, with no
`T_fence` and no `releasedAt` mark, and only a drain releases ownership (§6.2). The relay does not
change: the worker refuses new work and the mint stops issuing. A drained build answers
`503 host_unavailable` with `draining: true` until its move lands; a draining host that keeps
reporting is never orphaned, and a lost one is never released (§6.4). A lease the drain ended after
both its syncs ends `host_drained`, whose notice says every file is kept; one whose sync did not
return ends `host_moved` (§6.6, §7, §1.2). The operator view, `GET /v1/admin/failover`, and
`mocactl`'s waits on create and activate (§10 item 4). The stopped-worker watch closes v0.14's known
limit: the host kills a shared worker stopped from outside for `SBX_SHARED_STOPPED_S` and cuts the
mount under it, and the workers' side of `T_fence` takes `max(T_flush, T_watch)`, which changes no
number (§6.3, §6.4, §8). The upgrade order gains the watch (§6.4). The live run of the watch is
§9.5. API 1.67.0.
v0.16, from building plan 5: §1.1 corrected: a deployment that spreads its default over hosts
declares one template per host, one worker each, a user picks the host by the template id, and
nothing assigns a create among them. The default template becomes a replica set: N store builds of
the one template `default` (N set by an admin, 1 to 8), each with its own handle, worker, build id
and ownership record, each built, so owned, on its own host, kept running while a tag names its set
or it is staged, and a bare `default` at create chooses one member (§5). Every move's target ranks
hosts by how many of the unit's siblings they own, before their running count: a preference, never
a hold (§6.4). An admin moves one build, as a drain of its worker, to restore a spread (§6.5). The
migration from the per-host static workers, one old worker at a time: the agent drains, stops and
disables it, moves its workspaces into the replica's shared root, and only then does the control
plane rewrite the records; any failure moves the files back, and a done migration has an undo
until its old build is retired (§10 item 6, §7). §10 item 6's "one copied build" becomes N. A moved
egress build's sandboxes get their egress credentials from the host that owns it, and no longer from
its builder once it moved, a fix to plans 4 and 4c (§5, §6.4). An admin clears a host's sticky
`incompatible` copy (#1454, §5). Static-token workers stay out of failover only until their
migration, and `install-host.sh` refuses one with `SBX_SHARED` set (§6.2, §6.5, §11). The worker
refuses an Exec, retryably, for a key an undo moved out of its root, for a token's longest life
(§10 item 6): the plan's one Go change. The live run of the move script on CephFS is §9.6; the
migration end to end is deferred to the release gate. API 1.68.0.
v0.17, from the failover release gate (§9.7): the two-host runs, live. Every acceptance passes
with two fixes the gate found: a worker's token renewed before a start on a shared host
(rossoctl/moca#1459), and a lost root found with no fence reporting it, `recovering` counted lost
(rossoctl/moca#1461, API 1.69.0). §1.2's open decision answered: the budget is met at the default
`T_fence`, by 24 s. A kernel CephFS client bug (Ubuntu 24.04's 6.8) that loses sparse writes is
recorded; a shared host needs a kernel without it.
Milestone: **Host failover**, an increment of
[SBX0](2026-10-15-sbx0-internal-sandbox-service-design.md), to be registered in
[the milestone registry](README.md).
Decision record: [ADR-0054](../adrs/0054-sbx-host-failover-shared-workspaces.md).
Issue: rossoctl/moca#1438.

Builds on these, reusing them without redesign:

- [Self-serve templates](2026-12-04-self-serve-templates-without-an-operator-design.md): one
  worker, snapshot and record per build (§3.3), the host agent and its wanted state, worker tokens
  bound to a host and a build (ADR-0051).
- [Lease mode](2026-11-08-sbx-lease-mode-design.md): the worker-side lease state and its
  `worker_restart` end, which is exactly the fallback this design wants (§7).
- [Idle lifetime](2026-11-16-sbx-idle-lifetime-design.md): the sandbox record and its expiry,
  which a move does not touch.

## 1. Problem

A KVM host goes away: planned (maintenance, an OS upgrade) or not (a crash, a hung kernel, a lost
link). Today every sandbox whose worker ran there is dead until the host comes back, and if the
host's disk is lost, so is every workspace on it. Users want to keep working: their next command
should run on another host, against the same files.

### 1.1 Current state (`rossoctl/main` @ `c3aedcb4`, and a two-host deployment on CephFS, 2026-12-22)

- **A sandbox is bound to a worker id, not a host.** The record's `worker` comes from its build at
  create (`worker: template.worker`, `sandbox-handlers.ts:4066`), goes into the exec token as `wrk`
  (the `wrk` claim, `sandbox-token.ts:30`), and the relay routes to whichever live worker attached
  with that id (the `sessions` map, `relay.ts:418`, set at Hello `:592`). A store build's worker id
  is derived from the build (`sbx_<template>_<HEX12>`, `host-handlers.ts:584`), not from the host.
- **A build runs on one host at a time**, chosen by `place()` (`activation.ts:439`;
  `Placement.placed` maps a build to one host, `:202`). The control plane only issues a worker token
  to the host that built the build (self-serve spec §3.2), so a build can't run anywhere else.
- **No failover.** A dead worker answers `no live worker for sandbox` (`relay.ts:718`) or
  `worker disconnected` (`relay.ts:676-685`); nothing reassigns the sandbox.
- **Everything is on one filesystem per worker, by necessity.** Restore hardlinks the golden
  snapshot's files (`vmstate`, `memfile`, kernel, rootfs, agent) into the VM's jail
  (`launcher_firecracker.go:497`; CH: `launcher_chv.go:760`) so every VM shares one page-cache copy
  of `memfile`, and hardlinks the sandbox's `workspace.img` into the jail too (`:528`).
  `SH_SNAPSHOT_DIR`, `SH_WORKSPACE_ROOT` and `SH_CHROOT_BASE` must therefore share a filesystem.
- **Workspace exclusion is in-process only**: `p.mu`, a `runs` map keyed by workspace key and a
  per-run exec gate (`Pool.runs`, `pool.go:230`; `rp.execGate`, `:593`). No file lock. Two workers
  on one workspace would corrupt it.
- **A deployment can already run on a distributed filesystem**: two KVM hosts run all of `SBX_SRV`
  on one CephFS volume, each under its own subtree (`<cephfs>/<worker>`): snapshots, workspaces,
  jails, verify cache. It works (exec 250–550 ms), but nothing is shared: each host's subtree is
  private to it, so a lost host still strands its sandboxes. A deployment that spreads its default
  over hosts declares one template per host, each with one operator-installed worker bound to its
  host (`default` → `sbx_default`, `default-w2` → `sbx_default_w2`): a declared template has exactly
  one worker, so there is no "default with one worker per host". A user picks the host by the
  template id, a bare `default` always lands on the first host, and nothing assigns a create among
  them (corrected in v0.16; this said one default template with per-host workers before).

### 1.2 Acceptance

1. **Crash.** Host A is powered off while a user's per-Exec sandbox of a store build is idle
   (static-token workers of declared templates not migrated, §10 item 6, are out of scope, §11). Within 7 minutes 30 seconds at the default `T_fence`,
   the user's next `exec` runs on host B and sees every file written by the last exec that finished
   on A. The budget: up to 30 s for the relay to declare the worker dead (`RELAY_KEEPALIVE` 20 s +
   10 s, §6.4 step 1), then `T_fence` (336 s since v0.14, §6.4), then the ownership move (up to one wanted-state
   pass, 15 s, `deploy/sbx/sbx-host-agent-wanted.timer`), leaving about 69 s for worker start,
   attach, a cold restore and the exec. At the 190 s target the same steps take 235 s, and the bound
   would be 4 minutes 30 seconds, leaving about 35 s. As built (v0.13) the clock starts later and
   the target is 220 s (§6.4): the orphan is first seen once the owner's agent has been silent for
   60 s and at the next 15 s sweep, so `orphanAt` comes up to about 75 s after the power-off; the
   move lands at the sweep after `orphanAt + T_fence`, up to 15 s later, and the new host's wanted
   pass follows. At the default that is about 441 s before the new host starts the worker, leaving
   about 9 s of the 7 minutes 30 seconds (15 s before v0.14 added `T_freeze`).

   **Open decision (for the operator and the maintainer), answered by the release gate (§9.7): met at the default `T_fence`, 426 s, by 24 s.** As written before the run: acceptance 1 is at risk as built. The
   9 s left at the 336 s default does not count the client: `mocactl` sleeps the Retry-After,
   which is the seconds to `until` plus 30, so its first retry comes about 30 s after the takeover
   is due, and it then waits for a cold restore. So at the default the 7 minutes 30 seconds is more
   likely missed than met. The numbers stand until one of these is chosen:
   - grow the budget to fit the as-built steps and the client's retry;
   - drop the default `T_fence` to the 220 s target once a frozen-client run confirms `T_ceph`
     (§6.4, §9);
   - have `mocactl` retry at `until` rather than at `until` plus 30.

   The live acceptance run measures it.

2. **Crash mid-exec.** As 1, but A dies during an exec that is writing. That exec is reported
   failed. The next exec on B sees a consistent filesystem (ext4 replayed its journal): every exec
   that finished before the crash is there; the interrupted one's writes may be partly there.
   A file the interrupted exec was writing may be torn: the guarantee is a consistent filesystem
   (ext4 ordered mode), not consistent files, the same as a power cut on one machine.
3. **Partition.** Host A loses its link to the control plane and relay but keeps CephFS (and the
   reverse: keeps the relay, loses CephFS). After takeover, A never writes to the workspace again,
   including when its link comes back. As built (v0.14), this rests on the worker's fences and,
   whenever its storage is in doubt, on its cut of the shared mount and the host's start gate
   (§6.3, §6.7): a host whose mount could not be recovered reports itself `stale` and is taken over.
4. **Maintenance.** The operator drains A. Each of A's sandboxes moves to B with no wait beyond a
   cold restore; no exec that started before the drain is lost (it finishes, or the drain waits for
   it up to a bound and then fails it). As built (v0.15, §6.5): the drain releases each build it can
   move with no fence wait. The move lands at the release, within the drain's grace plus its close
   (90 s), and the first exec after it waits only for the target's worker start and a cold restore.
   An exec in flight finishes within the grace or is failed; one sent after the drain began is
   refused before it starts and sent again after the move. A build no other host can take is held
   running on A, not stopped, and the operator view says why. As built (v0.16), the default
   template's sandboxes move too, once migrated to its replica set (§10 item 6). The two-host live
   run of this acceptance passed at the failover release gate (§9.7).
5. **Lease and process mode.** A sandbox in lease mode on A runs per-Exec on B after the move and
   the user is told the session was reset (§7). After a drain every file is kept: as built (v0.15),
   for a lease whose guest sync and host fsync returned within the drain's bound, which ends
   `host_drained`; one whose sync did not return is left open, ends `host_moved` on the new host and
   gets the crash case's promise (§6.6, §7). After a crash, files are kept as of the lease's last
   end, or the guest's own writeback (§6.6).
6. **No regression**: exec latency on a host that never fails is unchanged apart from the exec
   fsync (§6.6), on every deployment, with or without failover: the golden snapshot stays on local
   disk (§4). The fsync's measured cost (§6.6) is the budget, a few milliseconds for a typical exec; §9.3 measures
   it in a real VM on all three layouts.

## 2. Decision summary

| Question                       | Decision                                                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is shared between hosts   | Only workspaces (`workspace.img` and the sandbox's lease state), on CephFS, at host-independent paths                                                            |
| What stays local to each host  | Golden snapshots, jails, VM ids, lock files, verify cache, egress cursor                                                                                         |
| How a template gets to host B  | **Built once, copied everywhere**: same bytes, same build id, same worker id on every host (§5)                                                                  |
| How a crash is fenced          | **No Ceph admin.** Wait out Ceph's session auto-close (it evicts and blocklists the dead client), plus a moca-level ownership epoch and worker self-fencing (§6) |
| Crash takeover time            | About 220 s target (195 s with the liveness frame required), 336 s default until a frozen-client run confirms the target (§6.4)                                  |
| Maintenance takeover time      | One cold restore after the release, which an explicit drain makes within its grace plus 90 s (§6.5)                                                              |
| Lease / process mode on a move | Fall back to per-Exec; the existing `worker_restart` end does it (§7)                                                                                            |
| Live migration of a running VM | Not a goal (§11)                                                                                                                                                 |

The shape follows from the per-Exec model: between execs nothing of a sandbox is running. Its state
is `workspace.img` plus the Redis record. A parked VM is a warm cache and can be thrown away. A
"move" is therefore: the next exec cold-starts on another host, against the same shared image.

## 3. Layout

Two roots per host instead of one:

| Path (example)                    | Filesystem | Holds                                                                                    |
| --------------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| `/srv/sbx` (`SBX_SRV`, local)     | local xfs  | `snapshots/`, `templates/`, `jail/`, `verify-cache/`, lock files, egress cursor, logs    |
| `/srv/shared` (`SBX_SHARED`, new) | CephFS     | `workspaces/<worker>/<workspace key>/workspace.img`, `workspaces/<worker>/.lease-state/` |
| `/srv/shared/dist` (new)          | CephFS     | the distribution copy of each sealed build (§5)                                          |

- `SH_WORKSPACE_ROOT` becomes `$SBX_SHARED/workspaces/<worker>`. The worker id is the same on every
  host (§5), so the path is too. Workspace keys are sandbox ids, globally unique.
- `SH_SNAPSHOT_DIR` and `SH_CHROOT_BASE` stay under the local `SBX_SRV`, so the snapshot-to-jail
  hardlinks keep working and `memfile` stays one local page-cache object (acceptance 6).
- **The `workspace.img` hardlink becomes a bind mount** (`launcher_firecracker.go:528`). A
  hardlink can't cross from CephFS to the local jail (`EXDEV`). A read-write bind mount of the file
  onto the jail's `workspace.img` is the same inode, works across filesystems and needs no change
  to the guest. The launcher already runs as root (it `chown`s jail files). It unmounts on
  `Destroy`. A crashed worker leaves stale mounts; the worker clears its own jail's mounts at start,
  before serving (it already removes stale jail links, `:496`). CH references disks by absolute
  path, unjailed, so its workspace path just points at the shared root.
- With `SBX_SHARED` unset the layout is as today: one root, hardlinks. This is the default and how
  every other deployment keeps running. The one change every deployment gets is the exec fsync
  (§6.6), which also closes a crash window on a single host.

## 4. What does not move to shared storage, and why

- **Snapshots**: restore hardlinks them so VMs share `memfile` pages; a local copy keeps exec
  latency and page sharing exactly as today. Golden files are read-only, so one copy per host is
  only disk.
- **Jails and VM ids**: per host by construction; sharing them is what would make ids collide.
- **Lock files, verify cache, egress cursor/mark, activation state**: host-local facts.

## 5. Templates: built once, copied everywhere

**Rule.** A build is built and sealed on one host, as today. The building host also publishes the
sealed snapshot directory to `$SBX_SHARED/dist/<snapshot name>/`. Every other eligible host's agent
copies it to its local `snapshots/<snapshot name>/`, checks it against the build's manifest hash,
proves it restores (below), and only then reports the build as **held** on that host. Same bytes,
so the same build id and worker id on every host: the sandbox record, the token and the relay don't
change on a move.

**As built (plan 3).** The control plane keeps two internal fields on the build
(`template-catalog.ts`, never on the wire): `dist`, the published copy as its builder reported it
(snapshot name, size, time), and `copies`, host → the copy assignment (when it was assigned, and
that host's last failure). The rules are `packages/control-plane/src/distribution.ts`; the agent's
side is `deploy/sbx/host-agent.sh`'s `distribution()`.

- **A shared host.** The agent reports `limits.shared: true` when its `SBX_SHARED` is set (checked
  as `install-host.sh` checks it: an existing directory, neither `SBX_SRV`, inside it nor
  containing it). `publish` and `copy` go only to such a host; its assignments are kept while it
  says otherwise.
- **The wanted lists.** The wanted answer (`GET /v1/hosts/{host}/wanted`) carries three, each only
  when it has an entry, and each in the long-poll `version` when present:
  - `publish` `{template, buildId, worker}`, to the builder (`claim.host`): its registered,
    host-managed builds that it holds with no `dist` yet. The agent finds the snapshot from its own
    template record of that build and worker, as removal does; the control plane sends no name.
  - `copy` `{template, buildId, worker, snapshot, sizeBytes}`, to a shared host that is not the
    builder, does not hold the build and is fresh (one placement reads): each registered,
    host-managed build with a `dist`. An existing assignment is listed again unless it failed
    `incompatible` (never again) or failed otherwise less than its wait ago: `COPY_RETRY_S` (600 s),
    doubled per failure in a row (the failure's `count`) to at most a day, so a host-side fault does
    not re-read the whole snapshot from shared storage every 600 s. The wanted pass clears a failure
    other than `incompatible` once the host holds the build. A new assignment is written
    (`copies[host] = {at}`) before it is listed, under the activation lock, only if the build read
    again there is still registered, published and unassigned to the host, and only if the disk rule
    below holds. A retired build is never listed.
  - `unpublish` `{buildId, snapshot}`, to the builder: a retired, host-managed build with a `dist`
    that no host holds (every host's last inventory, stale ones included), that no registered
    build shares the build id of (a rebuild of the same bytes, which the copy still serves), and
    that no assigned host may be copying: its inventory's top-level `copying` lists the build and
    is at most `HOST_STALE_S` (360 s) old, or it has not reported since the control plane started,
    less than `HOST_STALE_S` ago; an assignment that ended `incompatible` is not waited for. So a
    dist copy is not deleted under a running copy, and a host gone or renamed does not keep it for
    good. A straggler's copy (a host partitioned past `HOST_STALE_S`) loses its source at worst,
    never its integrity: the agent compares the manifest after the copy, and the probe hashes every
    file.
- **The route.** `POST /v1/hosts/{host}/distribution`, the host's bearer, one event per report:
  `published` (`snapshot`, `sizeBytes`) and `unpublished` from the builder only, `copy_failed`
  (`code`: `incompatible`, `hash_mismatch`, `copy_failed`, `disk` or `refused`; `reason`, cut to
  1024 characters; `inPlace` for a snapshot probed in place) from an assigned host only (`403 forbidden` otherwise; `404 unknown_build` for no such
  build). Each is a catalog update under the activation lock, as the assignment is, so an assignment
  and its failure never cross. The snapshot name is matched against nothing: the copying host
  verifies the copy against the build id, so a wrong name can only fail a copy.
- **Publishing.** The agent copies the sealed directory and, beside its files, the build's template
  record (`template-record.json`) and that record's file name (`template-record.name`) into
  `dist/.tmp/<host id>/`, syncs, and renames it into place, so a dist copy is whole or absent.
  `sizeBytes` is the sum of the local snapshot's regular files and the two record files.
- **Copying, and the probe restore.** One copy per `--once` run, under `$SBX_SRV/.dist.lock`, never
  in the `--wanted-only` unit. A marker, `$SBX_SRV/copying/<hex>`, puts the build in every
  inventory's `copying` from before the copy until its record is written or its failure reported.
  The copy goes to `snapshots/.copy-<snapshot>`; its manifest's hash and its record's
  `manifest_hash` must be the build id and the record's schema, snapshot and worker the entry's, and
  the record name a plain `.json` name, checked before any use of it. Then `microvm-worker
-probe-restore DIR`: it verifies every file in full (no verify cache), checks the instance type as
  the worker does, and restores one VM in a one-VM pool of its own, runs `true` and destroys it,
  isolated from live workers by construction (a run directory under `<SH_CHROOT_BASE>/probe`, a run
  cgroup under a sibling probe slice, `sbx.slice/sbx-probe.slice` for Moca Sandbox, so the worker id
  `probe` is reserved; no egress registration; unshared workspaces). Its exit codes: 0 restored; 2
  unusable (usage, or a snapshot that fails verification), reported `hash_mismatch`; 3 another
  instance type, this host's from a cloud metadata service, `incompatible`; 4 the snapshot's load or
  resume (Firecracker refusing it with a `fault_message`) or its `true` failed within the
  probe's deadline (vmpool's `ErrProbeSnapshot`), `copy_failed` the first time and `incompatible`
  the second time in a row (a marker, `$SBX_SRV/copy-probe-failed/<hex>`, between them); 5 the probe
  could not run on this host (a missing jailer, Firecracker or `mkfs.ext4`, a `/dev/kvm` that does
  not open read-write, the restore's setup before the load: its cgroup, jail, workspace image,
  jailer or API socket; a load or resume Firecracker never answers (a VMM the host killed), or the workspace mount after
  the resume; the probe's 90 s
  deadline, a signal, the Cloud Hypervisor VMM), `copy_failed`; 6 another instance type read from
  the DMI fallback, which a cloud host also reads when its metadata service is slow (not proven),
  `refused`. Only after exit 0 is the directory renamed to its final name (a directory already there
  with the dist copy's manifest and no record is probed in place instead, read-only: a failure
  leaves it as it is, and its copying marker says `in-place`, so the sweep of a dead run's leftovers
  leaves it too), verified there again (`-verify-snapshot`, which seeds the workers' cache; a
  failure is `hash_mismatch`), and the record written last, byte for byte under its own name: only
  then is the build held (a record that cannot be written takes the snapshot with it, `copy_failed`;
  `snapshots/` and `templates/` are created when missing, as on a host that never built). A worker
  binary without `-probe-restore` fails the copy as `refused` before any bytes move, as does a
  snapshot directory or template record name taken on this host. So does a build this host's install
  would refuse (`copy_guard`, before the copy and again on the copied record): the agent's bounds
  (`SBX_AGENT_INSTALL_ONLY`, `SBX_AGENT_EGRESS`, `SBX_AGENT_MAX_GUEST_MB`) and an egress CA it
  cannot read are `refused` (retried, never counted as a pending copy: they recur until the host or
  the build changes), and with egress credentials on, a snapshot whose `egress_ca_sha256` is not
  this host's CA is `incompatible` (`install-host.sh`'s `check_snapshot_ca`, which the probe, run
  with no egress, never meets).
- **Worker tokens**: the control plane issues a build's token to its builder, or to a host in its
  copy assignment whose copy has not failed `incompatible` (a failure of another code does not
  refuse; the wanted pass clears it once the host holds the build), and only while that host's last inventory
  holds it (the builder's `built` report after that inventory also counts; an assignee's does not).
  This changes self-serve spec §3.2's "not the building host" refusal and ADR-0051's "issued only to
  the host that built the build". ADR-0051 keyed the token to the control plane's own claim record,
  not to a host's inventory, so a host can't get a token by claiming a build. That principle stays:
  the assignment is the control plane's own record, like the claim, and the held report alone,
  being self-reported, is necessary but never sufficient. Any other host is refused `403 forbidden`
  "this host did not build this build and was not assigned a copy". The ownership record then
  decides (§6.2): the builder's first issue writes `{host, 0}`; an assignee's never writes one, so
  it is refused "this host does not own this build" until a move names it. The token stays bound to
  one host and one build; the relay still checks it at attach.
- **Placement**: a build still runs on one host at a time, pinned to its owner (§6.2). A copy is a
  standby: held-but-not-running costs disk, not memory, and placement uses it only once a move makes
  its host the owner. Whether a pinned build is held (a create's reuse, a rebuild's supersede, a
  first-use lease, Retry-After) is judged by its pin too, never by a copy elsewhere. A replica of
  the default (below) is pinned like any build: its host is chosen once, at the claim, since the
  builder becomes the owner (v0.16, plan 5 D3).
- **When to copy**: eagerly, when the build is registered (published), to every eligible host
  (calls, §13). Lazy copying would put a multi-GiB copy (the `memfile` is the guest's RAM) inside the
  takeover window.
- **Restore compatibility**: a snapshot restores only on a host with the same CPU model, KVM and
  Firecracker/CH version. The probe restore above proves it on the copying host before the build is
  held there. A host whose probe says `incompatible` is never assigned that build's copy again and
  never issued its token, so placement never moves the build there. Failover for egress builds
  needs one egress CA across the deployment's hosts: each host otherwise has its own
  (`install-host.sh` generates one per host), and every copy of an egress build is `incompatible`.
  A moved egress build's credentials follow its owner (v0.16, §6.4): the host its ownership record
  names is served them, and the host it moved from, its builder included, no longer is.
- **Clearing a sticky `incompatible`** (v0.16, #1454). Before it, an `incompatible` assignment was
  never cleared, so a corrected CA or instance type still needed a rebuild.
  `DELETE /v1/templates/{id}/builds/{build}/copies/{host}/failure` (any admin, or the installer
  bearer; `mocactl sbx admin clear-copy ID --build BUILD --host HOST --yes`) drops that host's whole
  copy assignment, under the activation lock with the build read again. The next wanted pass assigns
  the copy afresh (the disk rule included) and lists it; the host becomes a token holder and a move
  target only once its new probe passes and its inventory lists the build, since both need an
  assignment and an assignment is written only for a host that does not hold the build. A `copy`
  provenance record (a new record kind) on the template's stream; audited `copy_cleared`. Refused
  `409 copy_refused` with `reason`: `not_incompatible` (no assignment, or another failure),
  `build_retired` (retired or rejected), `held` (the host's inventory lists the build, so no copy
  would be assigned: remove that snapshot first).
- **Disk**: a host is assigned a copy only if
  `diskFreeGb − pending − ceil(sizeBytes / 2^30) − SH_COPY_DISK_MARGIN_GB ≥ diskFloorGb`, both
  figures from that host's last inventory (`diskFloorGb` is the agent's `SBX_DISK_FLOOR_GB`).
  `pending` is the GiB of the copies already assigned to the host that have not landed and will
  land once listed, now or after their backoff (no failure, or a `copy_failed` or `hash_mismatch`
  not reported `inPlace`), a `disk` failure once it is listed again (only while the host is
  eligible for it by this rule), plus those assigned earlier in the same pass; never a `refused`
  one (the host's install bounds or egress CA, a name taken there, a worker without
  `-probe-restore`, probe exit 6), which the host refuses again before any bytes move, so counting
  it would starve the host of every other copy, which the reported free disk does not count
  yet, so several copies judged against one reported figure never overcommit it. The size is the
  one the builder measured and sent with `published`: `vmpool.Manifest` has no size field
  (`snapshot.go:46`), and a measured size covers snapshots sealed before this feature too. A host
  that does not fit is not assigned the copy, and the control plane logs
  `copy not assigned: build <id> to host <host>: ...` with the figures, the same line at most
  hourly: that host simply gets no failover for the build. It never evicts another build to make
  room, since a full snapshot disk would stop VMs already running there. The assignment is retried
  on the next wanted-state pass, so a host that frees space picks the copy up. The agent checks its
  own disk again before it copies (free less the copy's size below its floor is `disk`).
- **Removal**: retiring a build removes the distribution copy after every host has removed its local
  copy (existing removal step, per host) and no assigned host may still be copying it (`unpublish`
  above).
- **Default template, as built (plan 5, v0.16): a replica set of store builds of the one template
  `default`.** v0.15 said N builds that create assigns among "as today's operator config does";
  nothing assigned among them (§1.1), so the set and its choice are new.
  - **The set.** An admin makes it with `POST /v1/templates/default/builds` and
    `replicas: {n, hosts?}` (`mocactl sbx templates build default --spec F --replicas N`, with
    `--hosts A,B,...`): `n` from 1 to 8, worker tokens on (without them a store build's worker is
    named from its image, so the n would share one worker), a built-in or system-wide template.
    `POST /v1/templates` takes `replicas` only for an id the caller owns or is creating. It queues,
    in one catalog update, a build of the same inputs per missing index 0..n-1, each with its
    `replica` index in the reuse key, so the n are n builds and a larger `n` queues only the missing
    ones. Each draws a handle whose worker id no build of the template has, in at most 8 draws
    (else `500`, nothing written), so no replica shares a worker or (by T.unique) a build id: each
    is its own crash and drain unit, and 4c's `worker_shared` never applies to one. A replica
    rejected T.unique by another build's manifest hash is queued once more with a new handle. A
    build's set is the template's registered builds with an index and the same inputs; there is no
    set field. N is the admin's, one per old per-host worker of the default, so each migration is a
    same-host move (§10 item 6); N = 1 gives a one-host deployment an always-on default that fails
    over. N does not follow the host count; lowering it is retiring a replica.
  - **Where each is built** (D3): replica k gets a build host, `hosts[k]` (each heard with
    `limits.agentInstall` and `limits.shared`, else `400`), or else the configured template hosts
    heard within 60 s (`HOST_SILENT_S`) with both that own the fewest builds of the template, then by
    id. The claim gives a queued replica only to its build host while that host is heard within
    60 s, by the later of memory and its fence record (and, for 60 s after a control plane starts,
    whether heard yet or not); then to a heard, shared host that installs workers and owns no build
    of the set; then to any host that installs workers. Only such a host (`limits.agentInstall`)
    names its snapshots by the build's handle: named by the image digest, a second replica would
    find the first's snapshot "already built". The builder writes the ownership record at its first
    token (§6.2), so replicas built on distinct hosts run on distinct hosts, with no change to
    placement or the heal.
  - **Kept running** (D5): a set is wanted with no lease when a tag names one of its members, or
    when no tag names a member of a set made after it (a set is staged, so wanted, from its create
    until a tag names a newer one). Such a build is placed first in its class, never displaced by
    the idle grace and never preempted, charges nobody's `quota.active`, and takes no first-use lease
    at a create or a mint: today's default workers always ran, and a create must not wait for an
    activation. Its cost is the hosts' active limit and memory, as for any running worker. A set's
    age is its earliest queued build's, retired and admin-rejected builds aside; a second tag on an
    old set keeps it wanted.
  - **Create's choice** (D6): a bare id or a tag that names a replica resolves to one member of its
    set, at a sandbox create and a combined profile's session create. The members a create would
    refuse are dropped (a sweep state `drain`, `wait` or `stuck`, or an ownership record's
    `orphanAt`, with failover on; a pin host draining, or silent past 60 s; readiness `unavailable`;
    an open migration's target, §10 item 6); `active` ones are preferred; and the member is the
    `fnv1a(sandbox id) mod count`-th of the rest by index. With every member refused, the most
    waitable one answers, as one build would: a member whose only refusal is a draining pin host (a
    held build there keeps serving), then a drain, a takeover wait or `orphanAt`, `stuck` or a
    silent pin host, then `unavailable`; the named build first among equals. The refusals come from
    memory and one read of the readiness facts, which the create then reuses. `id@build` names
    exactly that build, and every later reader follows the record's `buildId` and `worker`, so a
    sandbox stays on its member.
  - **Disk**: each replica is published and copied like any build, so every shared host holds N
    snapshots, N times the default's size.
  - **Rejected** (plan 5 D1): one build (every default VM on one host, half today's capacity); N
    templates (no create spreads, users choose hosts by name, and keeping them apart would need a
    group across templates); N following the host count (an always-on worker and N² snapshots
    nobody asked for); one build id with N owners (every record of plans 2 to 4 is keyed by build
    id). Its migration is the last phase (§10 item 6).

## 6. Ownership and fencing, without Ceph admin

### 6.1 Why moca needs its own guard

CephFS keeps two writers of one file coherent but doesn't stop them. Exclusion has to come from
moca. Fencing a dead or partitioned host has to come from waiting, since moca may not evict a Ceph
client (no Ceph admin credentials, by decision).

### 6.2 Ownership record

One record per build, in the control plane's Redis: `owner = {host, epoch}`. All of them live in
one hash, `sbx:build-owner`: the field is the build id, the value the record as JSON,
`{host, epoch, liveAt?, liveEpoch?, orphanAt?, liveV?, liveVAt?}`
(`packages/control-plane/src/build-owner.ts`; `orphanAt`, the orphan mark, is §6.4's; `liveV` and
`liveVAt`, the relay's version mark, are below). It is part of
placement, not beside it: `place()` keeps a build on its owner while the owner is healthy (today's
stickiness), and the epoch goes up only when the owning host **changes**, not on every stop and
start. Idle-grace stops, displacement, preemption and drains are clean stops reported by the host
agent, and none of them is an orphan (§6.4). As built (v0.15), only a drain releases ownership
(below, and §6.5); every other clean stop keeps it, and the build starts again on its owner.

**Placement's pin, as built (plan 3).** Every placement (the wanted pass, readiness and a lease's
admission; `pinsOf` in `host-handlers.ts`) reads the records and pins each registered, host-managed
build to one host: the owner its record names, else its builder (`claim.host`); a build with
neither is unpinned and placed on any holder, as before. The records are read only with worker
tokens on (`SH_WORKER_TOKENS`): only a token carries the epoch that fences a move, so with tokens off
nothing moves a record, and the heal's `{builder, 0}` would go stale when a rebuild of the same
inputs on another host supersedes its twin under the same build id. With tokens off every build is
pinned to its builder. A pinned build's only candidate is its pin,
when that host holds it, even if another holder runs it: a build whose pin does not hold it (or is
not fresh) is `not_held`. Preemption follows the pin, so room is made only on the pinned host
(`planPreemption`). A failed read of the records pins every build to its builder, logged, and the
next pass reads them again. So a copy (§5) adds a holder that placement does not use until a move
names it.

The epoch goes into the worker token as a new claim, `epoch`, added to the self-serve spec §3.1's
list (`iss, aud, sub, host, bld, iat, exp, jti`). The relay refuses an attach whose epoch is lower
than the record's. A host that comes back after a takeover can't attach its old worker, so it gets
no exec, so it starts no VM.

**A move and an attach can't interleave.** The control plane moves ownership only after the old
worker detached (§6.4), so normally no session is live at the move. The race is an old worker
re-attaching at the moment of the move, possibly through a different relay process (the relay may
run as one process per host, or as a shared deployment), and one relay can't close another's
session. Presence can't be the guard: it is one hash for every sandbox (`sh:sandbox:records`,
`harness/src/pool-records.ts:21`), rewritten by every attached worker on a 30 s refresh
(`PRESENCE_REFRESH_MS`, `relay.ts:272`), and its fields have no expiry, so a dead per-host relay's
fields never clear (`pool-records.ts:142,164`). So both sides serialize on the **one per-build
ownership record**, which carries the attach marker itself: `liveAt`, the epoch ms of the relay's
last live write, and `liveEpoch`, the token epoch that write carried. Each check-and-write on a
record is one Lua script over its hash field, atomic per call: a script reads the record, checks it
and writes it with nothing between, which gives what a `WATCH` transaction on a per-build key would
(whichever lands second sees the other's write) with no retry loop. The relay's live write sets
`liveAt` and `liveEpoch` only when the record's `host` is the token's and the record's epoch is
**at or below** the token's; it answers `stale` otherwise and `missing` with no record. At or
below, not equal: a record rewritten at epoch 0 by the heal below, after a Redis restore, must keep
admitting the worker whose token carries a higher epoch for the same host. The relay writes the
marker when it accepts the attach and again before each presence put, the first included: a
session the attach displaced may have a refresh in flight, and that session's clear would then
delete the marker the attach wrote. `liveAt` counts as live
for `SH_OWNER_LIVE_SECONDS` (90 s, three refreshes; at least 90, above the relay's 60 s drop below). The move takes the epoch it read and moves only
when the record is still at that epoch and `liveAt` is absent or older than that; it writes
`{host: new, epoch + 1}` with no marker. Whichever lands second fails, and the conflict is that
build's alone: a move answered `live` is retried on the next pass (the worker is live again, so the
orphan is cancelled); a refresh answered `stale` closes the attach, since the build moved, and one
answered `missing` (a Redis that lost the record) keeps the attach, logged, until the heal below
rewrites the record. A dead host's marker expires on its own, long before `T_fence`, so the crash
path is never blocked by it. The relay clears the marker when its session ends, and only a marker
its own session wrote: the clear removes `liveAt` and `liveEpoch` only when the record's `host` is
the session's and `liveEpoch` is the session's epoch, exactly, not the live write's at or below.
After a heal to epoch 0, a session displaced at a lower epoch on the same host would otherwise
clear the marker of the session that displaced it.

**As built (plan 4), the move is against the same orphan observation.** The crash path (§6.4) adds
a third field to the race, `orphanAt`, the epoch ms the failover sweep first saw the build orphaned.
Its mark (`markOrphan`) carries the move's live guard in the same script: it sets `orphanAt` only
when the record is at the epoch the sweep read, `liveAt` is absent or at least
`SH_OWNER_LIVE_SECONDS` old, and no `orphanAt` is set yet (the first sighting stands), answering
`live`, `stale`, `missing` or `already` otherwise. So a sweep deciding on a read from before the
owner's live write cannot mark a build its owner just re-attached. A relay's live write removes
`orphanAt`, as does `clearOrphan` (the owner reported again) and the move. The move takes the
`orphanAt` its `T_fence` wait ran from, `expectOrphanAt`, and checks, in order: no record
`missing`; another epoch `stale`; the target is the record's host, an error; `orphanAt` absent or
another value `reset`; a fresh marker `live`; else it writes `{host: new, epoch + 1}` with no
marker and no `orphanAt`. `reset` covers a worker that re-attached (clearing the mark) and then
detached cleanly (clearing its marker) between the sweep's read and the move: the record then
looks orphaned again, but the wait it carries is not the one that ran, so nothing moves and the
next sweep marks it afresh. Nothing is written on any answer but `moved`. As built (plan 4c
final review): the builds one worker carries on one owner are decided and moved as one, as the
drain's release is: stuck together (one's reason for all), waiting until each one's own `T_fence`
wait is over (and while any of them is not orphaned), and moved in one script, each record against
its own epoch and `orphanAt`, to one target that holds all of them (`no_failover_target` when none
does), or none moves. Known limit: a group is the builds on one owner host. A sibling with no ownership
record, or one whose record names another host, is not in it, and the group can move without it;
the atomic release and move never leave one worker's builds split that way. A record that does not
parse costs only its own build: the read of all records names it as malformed, and it is pinned to
its builder and never marked.

**As built (plan 4c): the release.** A drain moves a build with its own script, `release`
(`RELEASE`), on the draining host's report that it stopped the worker (§6.5). It takes the target the
control plane chose and, for every build the stopped worker carries, the host and the epoch to
release it at, and checks each build in turn: no record `missing`; a malformed one an error; another
host or another epoch `stale`; the target is the record's host, an error; a fresh live marker
`live`. Only when every build passes does it write each `{host: to, epoch + 1}` with no marker and
no `orphanAt`, and answer `moved`; otherwise the first build refused names the answer, and nothing
is written. One worker's builds move together, in one script over the one hash, or none does: one
worker id never runs on two hosts. It reads no `orphanAt`: a release needs no orphan mark, and
clears one left over. It is one step, with no `releasedAt` mark: a mark followed by a later move would leave
a window in which an attach through a relay that does not read the mark could be followed by the
move. The agent re-sends its report at each pass instead, checking the stop again each time, so the
attestation is fresh when the move lands. Why no wait is safe:

- the worker answered drained only once its pool was closed, every VM destroyed and the shared root
  synced with storage healthy, and the agent then saw the process exit cleanly and its cgroups
  empty, so no writer of the build is left on the host;
- the live guard refuses while any relay holds a session of the build;
- a worker started on the host after the agent's check and before the script lands writes nothing:
  a shared worker writes no shared state before an accepted attach (§6.3), and once the record names
  the target, the relay refuses that attach;
- after the move, the epoch fences the old host, as after a crash move.

The control plane also releases only a build whose record shows an attach epoch-checked by a relay
of this release since the record was made or moved (`liveV`, below), as the crash path's
`relay_too_old` does; otherwise it holds it, `relay_unchecked` (§6.5).

**The relay drops a session whose live writes stop landing.** The marker must never lapse under a
worker that is still attached: that worker would never self-fence, and the build could be marked
and moved under it. So the relay arms a timer on each checked session, re-armed by every live write
that lands (the store answered `ok` or `missing`), and counted from the issue of that write: 60 s
(`RELAY_LIVE_LOST_MS`, `sandbox-relay/src/relay.ts`) with none, and it tears the session down and
closes the stream at once, not after the teardown's Redis writes, since a hung Redis is what armed
it. A hung write counts as a failed one. A refresh answered `stale` closes the stream the same way.
The worker then sees its stream end and self-fences (§6.3). The 60 s stays below the control
plane's 90 s window: `SH_OWNER_LIVE_SECONDS` is refused below 90 at boot, so the two stay ordered.
A relay with the drop says so on the record: each live write it makes also sets `liveV: 2` and
`liveVAt` to its `liveAt`. A clean detach's clear keeps both (they describe the relay, not the
session), and a move writes a fresh record without them. An older relay's script keeps fields it
does not know, so its live write leaves `liveV` but moves `liveAt` off `liveVAt`. §6.4's sweep
moves a build only when `liveV` is at least 2 and `liveAt`, when set, equals `liveVAt`
(`relay_too_old` otherwise).

Within one relay process, a higher-epoch attach that finds a live session for the same id
(possible only once that session's presence has lapsed) tears the old session down first and
installs the new one under the identity guard the presence retry already uses
(`const live = () => sessions.get(id) === session`, `relay.ts:478`), so the old session's in-flight
teardown and presence remove can't touch the new one. Today's duplicate refusal
(`relay.ts:568-580`) still applies to equal epochs, and to a live session that was never checked
(a static-token one).

**The check fails closed.** The relay reads the ownership record at attach (it already holds a Redis
connection, for presence). **The check applies to signed worker tokens only** (`moca-worker+jwt`, verified through
`deps.verifyWorker` at `relay.ts:540`, `makeWorkerTokenVerifier` at `sandbox-auth.ts:115`, and
`verifyWorkerToken` at `control-plane/src/sandbox-token.ts:319`): those are store builds, the only ones
placement can move. Workers that attach with a static relay token (`makeDefaultValidateToken`,
`main.ts:740`: every declared template's worker that was not migrated) carry no epoch and stay on
today's path, pinned to their host (§11). As built (plan 5, v0.16), the default template's
per-host workers are migrated to a replica set of store builds (§5, §10 item 6), whose sandboxes
then fail over as any store build's; the same route migrates any declared template's worker.

**Where the records come from.** From rollout item 3 on, the control plane maintains the
ownership record for every store build it places, whether or not failover is on. There is no
separate boot-time backfill: the wanted-state pass's heal is the backfill. That pass recomputes
`place()` over every build each time a host agent asks (`wantedAnswer`, `host-handlers.ts`, every
15 s), and it writes `{host, epoch: 0}` for every build it keeps on that host (placed or graced
there) that lacks a record; a store error there is logged and the answer stands. It writes only
for a build that host built (its `claim.host`, the worker-token route's own rule), never for one
another host built or one with no claim. Copies do not widen it (plan 3): a host holding a copy
never writes a record, here or at the token route; only a move (plan 4) names it. So within one pass
of the upgrade every placed build has a record, and by the time anyone turns failover on, all of
them do. The same heal covers a record that goes missing later: a build placed by an older control
plane during the rolling restart, or a Redis restore to a snapshot from before the feature. The
owner comes from the host whose inventory shows the worker running, else placement's choice. Until
then, that build's attaches are refused as retryable, so the gap is a transient 503 of at most one
pass, never a sandbox that can't attach again. A record rewritten at epoch 0 admits nothing extra,
because the token's host must also be the record's owner. The worker-token route writes the record
too: for the builder it writes `{host, epoch: 0}` when the build has none (its first issue); for a
host assigned the build's copy (§5) it only reads it. It puts the record's epoch in the token, and
refuses a host the record does not name, or an assigned host when there is no record,
`403 forbidden` "this host does not own this build".

**How the relay knows failover is on**: from its own `SH_FAILOVER`, not from a record's presence.
Reading "no record, no check" would reopen the fail-open this section closes. With its flag on, the
relay refuses a signed-token attach when:

- **No readable record** (Redis unreachable, a read error, or the key missing): refused, as
  retryable. An attach is never accepted on the strength of the token alone.
- **A token with no epoch** (minted before this feature, or from an older control plane): refused.
- **A token whose host is not the record's owner**: refused, whatever its epoch.
- **A token whose epoch is below the record's**: refused (the build moved away and back, or the
  token predates a move).
- **A record that changed between the read and the live write** (the script answered `stale` or
  `missing`): refused.

Each refusal logs a fixed reason, parks nothing and writes nothing; the worker re-dials. An attach
that passes parks, and its `welcome` says `epoch_checked: true` (§10 item 4).

With its flag off, attaches are checked as today and no epoch is read.

### 6.3 The fences, each covering a failure

| Failure                            | What stops host A writing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A is dead, or lost CephFS          | **Ceph.** A's session becomes **evictable** at `session_timeout` (60 s); that is not a deadline by which it is gone (the MDS still listed it `open` at about 104 s). The MDS evicts A when another client wants caps A holds, and on its own timer otherwise, and with `mds_session_blocklist_on_timeout` (default on) blocklists it. A's later writeback is refused. An idle stale session is auto-closed at `session_autoclose` (300 s) anyway. Measured (§9.1): evicted at about 60 s with B contending from the start, within 1–3 s of B's open when B arrived at about 104 s, and at 109 s with no contention                                                                                                                                                                                                                                                                                                                                                                                           |
| A lost the relay, still has CephFS | **Worker self-fence**: a worker that has had no relay connection for `T_self` kills its VMs and closes its workspace files (flushes), and serves nothing until it re-attaches with a current epoch. Ceph would not stop it: two live clients may write one file at once (§9.1). As built (v0.14): a fence whose pool close and `syncfs` both returned within their bounds, with storage still healthy, exits 75 and systemd restarts the worker. One whose step timed out or failed has storage in doubt: it closes the host's start gate, force-unmounts the shared root (`umount2(MNT_FORCE)`, the cut), files a recovery request and exits 76, which systemd does not restart (§6.7). A worker that finds it was frozen fences the same way at once, with no flush (§6.4). A worker stopped from outside (`SIGSTOP`, a debugger's `ptrace`, a frozen cgroup) can't fence; as built (v0.15), the host's stopped-worker watch kills it and its VMs, and starts the cut, within `T_watch` of the stop (§6.4) |
| A lost CephFS, still has the relay | **Ceph**, as in the first row, plus **worker self-fence on storage loss**: a worker whose shared root fails a probe (a bounded stat or small write under `SBX_SHARED`), or whose fsync exceeds its bound (§6.7), detaches from the relay and stops. Without this the worker stays attached and nothing triggers a takeover. As built (v0.14): storage loss always ends in exit 76, and in the cut on an armed host. The host's recovery unit remounts and probes the root; while it can't, the agent reports `sharedRoot` `unreachable` (or `stale`, a process the cut did not free), its shared workers stay stopped behind the gate, and the control plane counts the host lost though it keeps reporting (§6.4). The detach lets the live marker lapse, and the report starts the orphan clock                                                                                                                                                                                                            |

**A worker never writes shared state before it has attached** (attached meaning accepted with the
relay's `welcome`, §10 item 4). Today a worker ends open leases at
start (the `LeaseEndWorkerRestart` end, `lease_event.go:338-348`), which writes `.lease-state` on the shared root. That step moves to
after a successful attach (with a current epoch). The same holds for the worker's idle workspace
reclaim (`SH_WORKSPACE_IDLE`): it runs only in a worker that has adopted the shared root, so only
for a build this host owns. The host janitor (`deploy/sbx/janitor.sh`) never attaches and so never
sees a `welcome`; on a shared root it frees nothing and leaves reclaim to the owning worker. It
ships with the worker change (§10 item 2).

**After a fence, re-attach is behind the gate** (v0.14). A worker serves again only as a new
process (exit 76 ends the fenced one, and an in-process re-dial is refused once the fence fired),
started while the host's gate is open (`/run/sbx/shared/ok`, written by the host's recovery or check
after a probe of the mount, §6.7), and attached with the relay's epoch check and `welcome`. The gate
is for the mount; the epoch check settles ownership: a build that moved is refused at attach, and
one that did not clears its own orphan mark with its live write.

**What a client sees meanwhile.** An Exec reaching such a worker before then is refused with
`worker_starting: <detail>`. Two gates produce it: the workspace pool, which refuses until its
start-up writes have run (`Adopt`, on the relay's accepted `welcome`;
`remote-worker/internal/vmpool`), and the session layer, which refuses every Exec, Release and lease
control on an attach whose own `welcome` has not been accepted, one accepted on an earlier stream
notwithstanding (`NotAttachedMsg`, `remote-worker/internal/session/loop.go`).
The relay answers it as `UNAVAILABLE`, not `INTERNAL`; the sandbox client classifies it as refused
before the start, and `mocactl` sends the Exec once more after a fresh mint, exactly as for a
draining worker's `worker_stopping:`. The command never started, so the resend is safe.

Two writes come before attach, and both are safe because no other host makes them. The host
bundle creates the worker's empty directory on the shared root at install, if it is absent, and
never changes one that exists. The storage probe (§6.3's third row) writes one small file there
under a fixed per-host name, `.probe-<hostname>`, overwritten in place. Neither touches a
workspace, a lease state or anything another host reads.

### 6.4 Crash takeover

1. The worker's relay stream drops; with no clean close, the relay's keepalive declares it dead
   (`RELAY_KEEPALIVE` 20 s + 10 s, `sandbox-relay/src/main.ts:297`), and its teardown clears the
   live marker it wrote (§6.2).
2. The control plane counts the build **orphaned** when its worker detached without a clean stop and
   its host agent is not reporting. A worker that crashes on a healthy host is restarted there by
   systemd, as today, and is no orphan: a live, healthy agent cancels the clock. As built (plan
   4b), a host whose agent reports its shared root `stale`, `unreachable` or `recovering` (§6.7) is lost too,
   though it keeps reporting: it can no longer write, its gated workers have detached, and its
   builds are orphaned without waiting for its silence.
3. It waits `T_fence` from the moment it first saw the orphan:
   `T_fence ≥ max(T_ceph + T_freeze, T_detect + T_fsync + T_self + max(T_flush, T_watch)) + margin`
   (v0.15 adds `T_watch`).
   `T_ceph` is the time after which a frozen client can no longer resume its Ceph session (v0.14),
   so that nothing it writes after a thaw lands: `session_timeout` (60 s by default) if eviction on
   contention holds, and a frozen client is refused after it (§9 item 2). Measured
   (§9.1): the first experiment evicted at about `session_timeout` with a peer waiting from the
   start, and in three repeat runs a contending open evicted the partitioned client within 1–3 s.
   The latter is the case takeover meets, since B's first access comes at `T_fence`.
   - `T_detect` is how much later than the relay the worker can notice the stream is dead. Without
     frames the worker learns it only from its own gRPC keepalive (30 s + 10 s,
     `remote-worker/internal/session/dial.go`): up to 40 s. As built (v0.14), the relay sends an
     empty liveness frame every 5 s to a worker whose Hello lists `sbx:relay-liveness-v1`, and says
     so in its `welcome` (`liveness_interval_ms`). A shared worker asks for it and, once a welcome
     offers it, ends an attach that reads no frame of any kind for 15 s (`LivenessDeadline`,
     armed after the welcome hook returns). A worker that requires it (`SH_RELAY_LIVENESS=1`)
     refuses a relay that offers none, as it refuses an unchecked one, and reports `detectS` 15;
     otherwise it uses the frames when offered and reports 40, since `-fence-times` reports what
     the worker enforces, not what its last attach saw. `T_self` runs from the worker's notice, not
     the relay's detach.
   - `T_fsync` (v0.13) is in the sum because the self-fence timer starts only once the worker's
     `Serve` has returned, and `Serve` first waits for the Execs in flight, whose end-of-Exec fsync
     is bounded by `T_fsync` (§6.7). A host that keeps CephFS but loses the relay can so write for
     `T_detect + T_fsync` before `T_self` even starts.
   - `T_flush` is how long the fence can still write once it starts: it kills every VM at once,
     then bounds the pool's close and a `syncfs` of the shared root by 30 s each (`fenceCloseBound`),
     so up to 60 s. As built (v0.14), a step that times out or fails ends in the cut (§6.7): after
     it the client sends no write and writes nothing back, so no late writeback outlives `T_flush`.
   - `T_freeze` (v0.14, reported as `freezeS`) is the most a thaw can precede the worker's notice
     that it was frozen: a 1 s ticker (`FreezeTick`) on `CLOCK_BOOTTIME`, which advances through a
     `SIGSTOP`, a cgroup freeze, a kernel stall and a suspend, and a gap above 5 s
     (`FreezeBound`) between ticks: 6 s. It is on the Ceph side, not the workers': see "Why the wait
     is safe on its own" below.
   - `T_watch` (v0.15, reported as `stopWatchS`) is how long after a shared worker is stopped from
     outside (`SIGSTOP`, `ptrace`, a frozen cgroup) the host's stopped-worker watch has killed it and
     its VMs and started the cut: `SBX_SHARED_STOPPED_S` (2–30, default 10) + 2 × 5 s, so 20 s at
     the default and 40 at most. The watch acts once the worker has read stopped for a full
     `SBX_SHARED_STOPPED_S` by `/proc/uptime`; a stop is first seen up to a pass late, and the agent
     reports the bound only while the watch's heartbeat is at most 5 s old, so a pass may take up to
     5 s, which is charged twice. It stands beside `T_flush`, not after it. Let the worker stop at
     `t0`. If it had noticed a dead relay at `n ≤ t0`, it had not fenced yet, so
     `t0 ≤ n + T_fsync + T_self`; if it stopped while serving or before its notice, `t0 ≤ n`. The
     watch ends its writes and enters the cut by `t0 + T_watch`, so the last write is before
     `n + T_fsync + T_self + T_watch`, against `n + T_fsync + T_self + T_flush` for a fence. A stop
     during a fence's flush: the fence killed the VMs first, its bounded `syncfs` can't time out
     while the worker is stopped, and the watch's cut comes by `t0 + T_watch`. The bound has no
     slack beyond the heartbeat's window: a pass slower than 5 s can act past `T_watch`, and is seen
     only as a stale heartbeat at the next inventory, which then turns failover off. The wait still
     holds for a watch that cuts within `T_flush` (60 s) of the stop, since it charges the larger.

   That gives `max(60 + 6, 40 + 30 + 60 + 60) + 30 = 220 s`, the **target** (190 s before v0.13, which
   left `T_fsync` out), and `max(66, 15 + 30 + 60 + 60) + 30 = 195 s` with the frame required. Until
   a frozen client (not only a partitioned one) confirms `T_ceph`, it is `session_autoclose` (300 s),
   giving the **default** `max(300 + 6, 190) + 30 = 336 s` (330 s before v0.14), which is what is
   built (`T_ceph` = the largest reported `session_autoclose`). The 300 s is a loose bound: an
   uncontended partitioned client was evicted at 109 s. Two levers bring the target back toward
   100 s. The relay-to-worker liveness frame is built (plan 4b), but it shortens no wait at the
   default, where `T_ceph`'s 306 s dominates, and a worker that requires it never serves through an
   older relay, so `SH_RELAY_LIVENESS` stays off by default until `T_ceph` drops. Running the fence's
   close and `syncfs` together under a shorter bound (`T_flush`) is for a later plan. `T_watch`
   (v0.15) changes none of these numbers: `max(T_flush, T_watch)` is 60 s at every allowed
   `SBX_SHARED_STOPPED_S`.

4. It moves ownership to another host that holds the build (`epoch + 1`), and that host's agent
   starts the worker (the existing wanted-state install).
5. The worker attaches with the new epoch, ends any open leases on its sandboxes (`host_moved`,
   §7), and serves.

**As built (plan 4): when the clock starts.** The control plane can't see when a worker detached,
since a relay teardown looks the same for every cause. So a sweep (`failover.ts`, every 15 s on each
replica, only with `SH_FAILOVER=1`) marks the build when it first observes the orphan condition,
writing `orphanAt` on the ownership record (`markOrphan`, §6.2). The condition is: the owner's
stored report says `shared` (it runs with `SBX_SHARED`), its last inventory, the later of the stored
time and this replica's in-memory one, is over 60 s old (`HOST_SILENT_S`) or reports its
`sharedRoot` `stale` or `unreachable` (v0.14) or `recovering` (API 1.69.0), and the record's live marker is absent or at least
`SH_OWNER_LIVE_SECONDS` old. That moment is at or after the detach, so the argument below (the clock
starts no earlier than the relay's detach) still holds, at the cost of up to one sweep interval more
and the 60 s of silence. For a host lost by its report, the lapsed live marker shows its workers
detached. Which `sharedRoot` counts is the later report of the stored one and the in-memory one, by
its time, as for the silence; the state is stored with the host's record in `sbx:host-fence`, so a
control-plane restart does not forget a `stale` host. A host lost by its report waits the full
`T_fence` from `orphanAt`: the report starts the clock, it does not shorten it. `recovering` is
lost too (since the release gate, API 1.69.0): a recovery is bounded, but one whose remount keeps
failing is asked again every `SBX_SHARED_RETRY_S`, so a host that lost its storage alternates
`unreachable` and `recovering`, and a mark cleared at each `recovering` never reaches `T_fence`. A
recovery that succeeds ends within its own bounds (at most 300 s at the defaults: the lock 20, the cut 30, the writers' stop 60, the wait for the watch's cuts 30, the detach 30, the remount 120 and the probe 10), inside `T_fence`. `unknown` is not
lost (a value that does not
parse, or none from an agent that reports `freezeS`), which counts only through silence. Every
unknown fails closed:

- an owner with no stored report, or a malformed one, gets no decision: it is never read as silent;
- for 60 s after a control-plane process's sweep starts, no host reads as silent, since after an
  outage every stored time is old because nobody listened; a mark already set is kept, neither
  cleared nor acted on, but its wait or stuck is still recorded (the fence's and the relay's
  refusals below; no target check, since no host has reported to this process yet), so the mint
  and the create answer it from the start;
- a malformed ownership record costs only its own build, which is never marked.

The mark is cleared (`clearOrphan`) when the condition stops holding, and a relay's live write
removes it. Once `orphanAt + T_fence` has passed, the move goes against that same `orphanAt`
(§6.2): a mark cleared and set again meanwhile answers `reset`, and the wait starts over.

**The move target.** A host other than the owner whose in-memory inventory is under 60 s old and
says `shared`, whose stored report is `shared` with a fence block, whose shared root, by the later
report, is `ok` (v0.14; `unknown`, a missing state and a malformed one are no target), and that holds the build
(`heldBy`) and either built it or was assigned its copy without an `incompatible` failure, the
worker-token route's rule (§5), so it can be issued the build's token. Ranked (v0.16, plan 5 D4):
fewest of the unit's siblings owned, then fewest running workers, then the host id. A unit's
siblings are the other replicas of its set (§5), counted once per worker, each at the host its
record names or at the target this pass already decided for it. It is a preference, never a hold: a
host that owns a sibling is still a target, so on two hosts a lost host's replica moves onto the
other. It is computed once per unit, so every build of one worker is ranked alike and 4c's
intersection keeps the order; within one pass (a sweep tick, one wanted answer) the units choose
in id order, those moving this tick before the waiting ones, whose targets count too, so two
replicas lost together go to two hosts when two qualify. A build with no index has no siblings and
is ranked as before. A move is logged with its epoch and the seconds since `orphanAt`, and audited as
`build_moved` (`buildId`, `host`, `fromHost`, `ownerEpoch`).

**A build that can't move** stays orphaned with a reason: the fence's refusal (`no_report`: no host
counts; `incomplete`: a stored report is malformed, or a counted host's lacks its fence block or a
term; `blocklist_off`; `fsync_not_below_timeout`: a host's `T_fsync` is not below its own
`session_timeout`), `relay_too_old`, `target_shared_root_not_ok` (v0.14: every fresh host that
holds a verified copy reports its shared root other than `ok`), or `no_failover_target`. `relay_too_old`: nothing on the
build's record shows that the relay that last attached it has the live-lost drop (§6.2). A relay
at this release writes `liveV: 2`, with `liveVAt` equal to its `liveAt`, at every live write; a
record with no `liveV` (one never attached since the upgrade included), or whose `liveAt` an older
relay rewrote past `liveVAt`, fails closed. A lapsed live marker shows the old worker was dropped
only when its relay drops a session whose live writes fail; an older relay keeps it parked and
serving while its Redis is gone. A host counts when its stored report is `shared` or
carries a fence block; a shared host's report without its block reads as unknown terms, never as
none, so a later inventory that lost the block can't erase a larger term reported before.

**Egress after a move (v0.16, plan 5 D13).** Before v0.16 the egress credential route
(`POST /v1/egress/credential`) admitted a store egress build's sandbox only from the host that built
it (`claim.host`), so every egress sandbox a crash or a drain moved lost its credentials. As built,
it admits the host the build's ownership record names, at any epoch (every move rewrites the host
and the epoch together), and no other: the host it moved from, its builder included, is refused,
and a host that only holds a copy runs nothing of it. With no record (worker tokens off, or none
made yet) the builder, since no move happens without a record. A malformed record admits no host;
records that cannot be read answer `503 redis_unavailable`; each logs one line. It still needs one
egress CA across the hosts (§5).

While a build waits, an activity token mint, a sandbox or session create and a template activation
answer `503 host_unavailable` (`readiness: unavailable`, `reason: host_unavailable`), before every other
answer about the build's worker (a placement failure of the lost host, the presence shortcut, a
first-use lease), and take no lease, which would point placement at the lost host. The body carries
`until` (epoch s: `orphanAt + T_fence`) or `stuck` (the reason above). `Retry-After` is the seconds
to `until` (at least 1) plus 30, or 30 when stuck. The state comes from the sweep's memory. A
build with none that is not attached (another replica marked it within the last tick), and any
build with none until this process's first sweep tick past its 60 s grace has completed (a relay
that died with its host can leave the worker listed by presence), has its record read, and
`orphanAt` with the fence over the stored reports gives the answer. A record or a fence report
that can't be read is `503 redis_unavailable`. Readiness reads `unavailable` with
`readinessReason: host_unavailable` and `takeoverAt` or `takeoverStuck`, from the sweep's memory
only. `mocactl` waits on it as on `409 template_not_active`, within the same 10 minutes, and prints
the takeover time, that it is overdue, or why there is none.

**As built (plan 4c): a drained build's 503.** A build the drain released (§6.5) answers the same
`503 host_unavailable` from the first wanted answer that lists it in `drain` until its move lands,
with `draining: true` and `until`, the move's due time: the drain's `graceSeconds` plus
`DRAIN_CLOSE_S` (90 s: the leases' sync 20, the `syncfs` 30, the unit's stop 30, a pass 10) past
the later of the drain's `since` and this process's first release of the build (a control-plane
restart counts from its own). Retry-After is 5 s: the move usually lands within a pass. It is
answered first, from memory, with no Redis read, so before `redis_unavailable`. Past `until` with
no release it adds `stuck: drain_overdue`, with Retry-After 30. A build the drain holds is never
answered so, and one held again, or whose release is refused for a hold, answers as before at once.
Readiness reads `unavailable`, `host_unavailable`, with `takeoverAt`, `takeoverDraining: true` and,
when overdue, `takeoverStuck: drain_overdue`. A build both orphaned and released (its host gone
silent, or lost by its report) is orphaned: the crash path's wait wins and `draining` is absent.
The code stays `host_unavailable`, so a client that waits on it waits on a drain too. As built
(v0.15), `mocactl` waits on it at the create and the activation as at the mint: within the
create's 10 minutes, and with `activate --wait` within its timeout, each Retry-After honoured;
`activate` without `--wait` fails at once and names the flag. A wait on a stuck reason, one only an
operator can clear included, runs to the end of its budget.

**Why the wait is safe on its own.** Ceph's timeouts run from the MDS's last contact with A. The
control plane's clock runs from its first sighting of the orphan, after the relay detach. Take the
cases in turn. If A stopped as a whole (crash, freeze), the MDS heard from it no later than the
relay did, so a clock that starts at or after the detach ends after Ceph's, and A is blocklisted
before B mounts. B's first access is a second guard: it blocks until A is evicted (§9.1). A frozen
A (v0.14) froze at `t`, so the relay's detach and the first sighting come at or after `t`, and the
move no earlier than `t + T_fence`; it thaws at `t + f`. If `f ≥ T_ceph`, its session was closed and
it is blocklisted, so nothing it writes after the thaw lands. If `f < T_ceph`, its freeze watch
fences at the first tick after the thaw, at most `FreezeTick` later, and the fence is a frozen one
even when an overdue `T_self` or `T_fsync` timer fired first (each trigger reads the clock before
it acts): it kills the VMs and enters the cut with no flush. So A's last write lands before
`t + T_ceph + T_freeze`, inside `T_fence`, whether or not its network came back with it; one that can
reach the relay serves again only as a new process, behind the gate and the epoch check (§6.3). A
freeze of up to `FreezeBound` goes unseen and only delays the worker's timers by as much, which the
margin covers. If A kept CephFS longer than the relay, it self-fences `T_self` after it
notices the detach (at most `T_detect` after it) and once its in-flight Execs' fsync has returned
or timed out (`T_fsync`), and stops writing within `T_flush`: a flush that did not finish ends in
the cut, after which nothing of A's lands (§9.4). All of it before `T_fence`. If A kept the
relay longer than CephFS, it self-fences on the storage probe and detaches, and the MDS's last
contact came before that. The margin covers clock and probe jitter. It is not what the argument
rests on. Failover needs `mds_session_blocklist_on_timeout` on. A host that reports it off turns
failover off for the whole deployment: no build anywhere moves.

**Closed in v0.14: the kernel's writeback after a timed-out `syncfs`,** in the partition where a
host keeps CephFS but loses both the relay and the control plane (v0.13's first open risk: A's agent
is silent, so the takeover proceeds, and Ceph never evicts A, since A still talks to the MDS). Every
fence with storage in doubt, a `syncfs` or pool close that timed out included, ends in the cut
on an armed host, one with the recovery unit installed (§6.7). The cut is entered no later than the fence's start plus `T_flush` for a relay loss, and no
later than the thaw plus `T_freeze` for a freeze, both inside `T_fence`. After it the client neither
sends a write nor writes back: §9.4's third case saw a forced unmount discard 64 MiB of dirty pages,
none of which landed in the 180 s after the network healed. So the move never meets a late
writeback from A's page cache, and this does not rely on Ceph ordering A's writeback before B's
access, which it does not (§9.1, first row). **What remains, as a narrowed warning:** bytes already
handed to TCP before the cut, which could reach an OSD later. They can exist only when A's path to
an OSD stalls while its path to the MDS holds, for longer than `T_fence`, and then heals within
TCP's retransmission horizon. §9.4 did not isolate them (28 kB were under writeback at the cut, and
none landed). No transport term is added to `T_fence` for a case not yet observed (it would cost
every takeover about two minutes); the runbook warns about that one partition instead.

**Closed in v0.14, with a known limit closed in v0.15: a host that froze and thaws into that
partition.** At v0.13
its worker noticed the dead stream only after the thaw, so its self-fence ran past the move. The
freeze watch now fences at the first tick after the thaw with no flush, and `T_fence` counts
`T_freeze` on the Ceph side ("Why the wait is safe on its own", above). The bound holds with
`T_ceph` = `session_autoclose`, as built: a client frozen past `session_timeout` may still resume
its session on thaw if nothing contended for its caps, so the 220 s target's `T_ceph` also needs
§9 item 2's frozen-client run. **Closed in v0.15: a worker-only freeze.** The worker's freeze
watch sees only its own process stopped. A `SIGSTOP` of the worker, a debugger attached to it
(`ptrace`) or a frozen cgroup left its VMs running and writing through a live Ceph session while
the worker could not fence; if the host's agent then went silent too (the partition above), the
build moved while those VMs might still write. As built (plan 4c), a host-namespace loop,
`sbx-shared-watch.service` (`sbx-shared-root.sh watch`), reads every second, never touching the
mount, the state of each process in each shared worker's unit cgroup (`T` or `t` in
`/proc/<pid>/stat`) and the `frozen` flag of that cgroup and of its slice. A worker that reads
stopped at every pass for `SBX_SHARED_STOPPED_S` (by `/proc/uptime`) is fenced from outside, on a
host whose gate is armed, in the worker fence's order: unlink `ok`; `cgroup.kill` its `pool-N` VM
cgroups, then its unit cgroup (a kill reaches a stopped or traced task, so it never resumes into a
cut mount); start `umount -f` of the shared mount in the background, never waited for; and file
`recover-watch-<id>` with the cut's pid, which recovery waits for before it detaches and mounts. It
acts once per stop, whatever the recovery state, and takes no lock. On an unarmed host it only logs:
no gated shared worker can run there. systemd's stop (`SIGTERM`) and a drain (no signal) never read
stopped. The agent reports `stopWatchS` only while the unit is active and the watch's heartbeat
(`watch.beat`, written at the end of every pass) is at most 5 s old; a counted shared host without
it reads `incomplete`, which keeps failover off for the whole deployment until it reports. The
unit is never given up on (`StartLimitIntervalSec=0`, `RestartSec=5`, above the heartbeat's window,
so a crash loop never reads fresh). What remains:

- a stop shorter than the bound that the worker's own freeze watch does not see either (at most
  5 s), which only delays its timers, as the margin covers;
- a watch that wedges just after an inventory fails closed only at the next inventory, when its
  heartbeat reads stale: a worker stopped in that window, on a host whose agent then goes silent,
  is a double fault the wait does not cover.

A false stop costs availability, and host-wide: a legitimate trace that holds the worker stopped
for the bound (`gdb -p`, `gcore`, a CRIU checkpoint) is killed after 10 s at the default, and the
cut takes every shared worker on the host down, as a false freeze does; recovery brings them back.
A hypervisor pause that the guest's clock does not count is not seen either: the KVM hosts are
bare metal, and a nested-virtualization rig keeps that case open. A false freeze (a host starved
for more than 5 s) costs availability, not safety: the fence cuts the mount for every shared worker
on the host, and recovery brings them back.

**The relay's live-lost drop, with the control plane's failover off.** The drop is armed for every
checked session, so with the relay's `SH_FAILOVER=1` (which `SBX_SHARED` requires) a Redis stall
over 60 s ends every checked attach and its in-flight Execs, and a stall that lasts `T_self` more
fences the shared workers, even where no build can move. That is the safe direction: Redis down
already breaks presence and attaches.

**Upgrade order.** Every relay must run this release (it logs `attach for <id> closed: its ownership
live marker could not be refreshed for 60 s`) before the control plane's `SH_FAILOVER=1`: an older
relay without the drop could keep a worker serving after its marker lapsed. The control plane
enforces it per build with `relay_too_old`, so a build last attached through an older relay waits
for its own host instead of moving. Plan 4b (v0.14) adds, every step failing closed:

1. **The host bundle first:** the worker, the agent, the shared-root script and its two units,
   together, then the workers restarted. A new agent with an older worker gets four `-fence-times`
   fields where it needs five, logs an error line and reports none of the worker's terms
   (`incomplete`). **Per host, stop every shared worker, then start them all on the new binary;
   never roll one shared worker at a time.** A new worker's fence cuts the host's one shared mount
   (only on a host whose gate is armed, which the shared-root script arms), and an older worker
   beside it does not read the gate after its fsyncs, so an fsync of the older one that spans the
   cut can return 0 and its Exec be reported done with its data dropped (§9.4). `install-host.sh`
   refuses a shared worker on a host without the shared-root script and its units, and warns, and
   restarts nothing else, when it starts a shared worker beside another that still runs an older
   build. A worker on a host that was never armed (no script) does not cut, as before plan 4b.
2. **Then the control plane, promptly.** One upgraded first reads a host report without `freezeS`
   as missing a term, so every build that would fail over is `stuck: incomplete` until every shared
   host reports it. While it rolls, keep one replica or the sweep off: an older replica still waits
   330 s and moves to a host whatever its `sharedRoot`. While the control plane is still older and
   the hosts are new, the wait stays 330 s: it ignores `freezeS`, so the freeze bound (§6.4, D7)
   holds only inside the 30 s margin, of which `T_freeze` uses 6 s. Safe, but with less margin than
   designed, so upgrade the control plane soon after the hosts.
3. **The relay, any time before `SH_RELAY_LIVENESS=1` is set anywhere.** An older relay sends no
   interval, so a worker that requires frames refuses it and never serves; one that does not runs on
   keepalive.

Plan 4c (v0.15) adds, every step failing closed:

1. **The host bundle first:** the worker, the agent, the shared-root script and
   `sbx-shared-watch.service`, with every shared worker restarted on the new binary by 4b's rule
   (per host, stop every shared worker, then start them all). An older control plane ignores
   `limits.drain` and `fence.stopWatchS`.
2. **Then the control plane** (the relay ships in the same image and does not change). One upgraded
   first reads a shared host without `stopWatchS` as `incomplete`: no crash move anywhere until every
   shared host reports it. An older agent (no `limits.drain`) has every build of a draining host
   held, `agent_too_old`.

A new agent with an older worker gets a 404 from `POST /drain`: `drain_failed worker_too_old`,
nothing stopped. A new worker with an older agent is never asked.

**Mid-exec crash**: the interrupted exec is failed. Its partial writes are whatever reached Ceph;
ext4's journal replay on the next mount makes the filesystem consistent (acceptance 2).

`T_fence` must be read from the cluster, not assumed. `session_timeout` and `session_autoclose` are
**filesystem-wide** MDS settings (`ceph fs get <fs>`), not kernel mount options (the kernel client
has `mount_timeout` and `recover_session`, but no session timeout), and
`mds_session_blocklist_on_timeout` is an MDS option (`ceph config get mds …`). **As built (v0.13),
the operator reads them, not the host agent.** A KVM host has no Ceph CLI or keyring, and a kernel
mount exposes none of these settings, so the agent can't read them with moca's credential as v0.3
assumed. The operator reads them once, off the KVM hosts, with an admin credential or one with
`mon "allow r"`, and sets them on every host (`SBX_CEPH_SESSION_TIMEOUT_S`,
`SBX_CEPH_SESSION_AUTOCLOSE_S`, `SBX_CEPH_BLOCKLIST_ON_TIMEOUT`, §8). The host agent reports them in
its inventory's `fence` block beside the worker's own terms (`selfFenceS`, `fsyncS`, `detectS`,
`flushS` and, since v0.14, `freezeS`), which `microvm-worker -fence-times` prints from the settings
and constants the worker runs with, and, since v0.15, the stopped-worker watch's `stopWatchS`, from
the watch's heartbeat; the agent takes each term's largest over a run with the
bundle's worker defaults and one per installed worker env, and any run that fails, or prints fewer
than the five (an older binary), leaves them all out. A host that hasn't set all
three Ceph settings, or whose worker terms it couldn't read, turns failover off for the whole
deployment, since `T_fence` is the largest over every host's last report and one unknown term
leaves it unknown: no build anywhere moves, not only that host's.

**The control plane retains each host's last report, in Redis** (v0.13): the hash
`sbx:host-fence`, one field per host holding its last inventory time, `shared`, fence block and,
since v0.14, `sharedRoot`, written at every inventory whether failover is on or off. So the orphan wait and its terms survive a
control-plane restart (`HostRegistry` is memory-only). A takeover of A's build uses the largest
value of each term over every counted host's last report, A's included:

    T_fence = max(max sessionAutocloseS + max freezeS,
                  max detectS + max fsyncS + max selfFenceS + max(max flushS, max stopWatchS))
              + SH_FAILOVER_MARGIN_SECONDS

At the defaults, `max(300 + 6, 40 + 30 + 60 + max(60, 20)) + 30 = 336 s`. Each maximum is per term
over the counted hosts, as on the workers' side, not of a host's sum. A report without `freezeS`,
or since v0.15 without `stopWatchS`, lacks a term (`incomplete`).

The values should agree, since the Ceph ones are one setting; a disagreement means a report predates
a change, so taking the largest is the safe reading. A stored record that does not parse is logged
once per process and keeps failover off for every build until it is rewritten (a live host's next
inventory) or deleted (a retired host's). The stored time is the receiving replica's clock, and
another replica compares it with its own, so the replicas' clocks must agree. So must the relay's
with the control plane's, well within 30 s: a live marker's `liveAt` is the relay's clock, which
the sweep compares with its own, and the slack between the relay's 60 s live-lost drop and the 90 s
`SH_OWNER_LIVE_SECONDS` is 30 s (§6.2), so a relay clock that far behind lets a build be marked
while the relay still holds its worker.

### 6.5 Maintenance drain

An operator command marks a host draining. For each build it owns: in-flight execs finish (bounded;
then failed), the worker destroys its VMs, closes its workspaces, and ownership is **released**
explicitly. A released build has no fence wait: it moves at once. The host takes no new builds until
undrained.

**As built (plan 4c, v0.15).** v0.14 said the relay stops routing new execs; as built the relay does
not change, and the release is the control plane's, on the host's attested stop.

**The command: a host setting.** The drain is kept with the host's narrowing (host limits) in the
template store's `hosts.json`, as `hosts[id].drain = {since, by, graceSeconds, reason?}`, and copied
into the host registry, so placement reads it synchronously. `PUT /v1/hosts/{host}/drain`
(`{graceSeconds?, reason?}`: 0–3600 s, default 300; a reason of 1–200 characters, no control
characters; no body is the default drain) needs an admin and a configured host. `DELETE` needs an
admin named in the settings (`SH_ADMIN_SUBJECTS`) or the installer bearer, as lifting a narrowing
does: a drain only takes capacity away, an undrain gives it back. Each change is a `host` record on
the `hosts` provenance stream and is audited `host_drain_set` or `host_drain_cleared`. A repeat
with the same grace and reason writes nothing. An edit keeps `since` (the drain began then) and
sets `by` to the admin who changed it; a changed grace reaches only workers not asked yet, since a
worker keeps the grace of its first ask. `mocactl sbx admin drain HOST [--grace S] [--reason TEXT]`
and `mocactl sbx admin undrain HOST` call the routes. Rejected: an agent-side switch (it needs a
login on the host, which the host limits were built to avoid) and an active limit of 0 (it moves
nothing, and does not tell a drain from a narrowing).

**What a draining host takes.** No unpinned build is placed there, preemption makes no room there
for one, and it is no move target, for a drain or a crash. A build pinned to it (its owner, or its
builder with no record) is still placed there, and one it runs stays: a pinned build can run nowhere
else, and excluding its pin would strand a build the drain holds. Copies are unchanged. An undrain
clears the flag; builds already moved stay on their new owner, since placement follows the record.

**Release or hold, per build.** One pure function, `drainDecisions`, decides for the wanted answer,
the `released` report, the sweep and the operator view alike. Each registered, host-managed build
whose ownership record names the draining host, and that the host holds, is released when every
condition below holds, and otherwise held running, with the first that fails:

| Hold                        | Means                                                                                                                                                                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failover_off`              | the control plane's `SH_FAILOVER` is off (or it has no ownership store): nothing can move                                                                                                                                                            |
| `worker_tokens_off`         | worker tokens are off: no owner epoch fences the old host's attach                                                                                                                                                                                   |
| `static_worker`             | the build's worker is not the one its handle names (registered with tokens off): no epoch fences it                                                                                                                                                  |
| `relay_unchecked`           | no attach of the build was epoch-checked by a relay of this release since its record was made or moved (§6.2): an operator-installed worker on a static relay token never is, and a build just moved or healed is held until its next checked attach |
| `drain_failed`              | the host's agent reported its drain of the build failed (below)                                                                                                                                                                                      |
| `not_shared`                | the host does not report `limits.shared`                                                                                                                                                                                                             |
| `agent_too_old`             | the host's agent does not say `limits.drain`                                                                                                                                                                                                         |
| `shared_root_not_ok`        | the host's own shared root is not `ok` by its newer report (`recovering`, `unknown`); a host that reports `stale`, `unreachable` or (API 1.69.0) `recovering` is lost, and the crash path owns its builds                                            |
| `no_failover_target`        | no other fresh, shared, not draining host holds a verified copy it may be issued a token for                                                                                                                                                         |
| `target_shared_root_not_ok` | every such host reports its shared root other than `ok`                                                                                                                                                                                              |
| `worker_shared`             | another build carries the same worker and is not released with it                                                                                                                                                                                    |
| `no_common_target`          | the builds one worker carries each have a target, but no host is a target of all of them                                                                                                                                                             |

**A drain never stops a worker it cannot move.** A held build stays in `run`, keeps serving and is
shown with its reason in the operator view: stopping it would only make its sandboxes unavailable
until someone acts. The operator can wait for a copy or for its cause, or take the host down and let the
crash path move it after `T_fence`. A held build answers no 503.

**How the worker learns: the wanted answer and the control socket.** A draining host's wanted
answer lists each released build in `drain`, `[{worker, buildId, ownerEpoch, graceSeconds, since}]`,
instead of `run` (never in `stop`), and from that answer the mint, the create and the activation
answer `503 host_unavailable` with `draining: true` (§6.4), so no new token points at the draining
worker. The agent asks the worker at every pass until it answers drained, over the worker's control
socket: `POST /drain` `{"graceSeconds": N}` answers `{"state": "draining", since, inFlight, leaseVMs}`
or `{"state": "drained", leasesEnded, leasesLeftOpen, execsCut}`, and a repeat never restarts the
grace; `DELETE /drain` undoes it before the lease ends begin (`{"undone": true}`), and after them
answers `{"undone": false, "state": …}`. The worker's drain, on its pool's clock:

1. **refuse:** set the pool `draining` with no undo timer (a `drain-if-idle` undo armed earlier no
   longer clears it), so every new Exec, lease start and `set_mode` upgrade is refused
   `worker_stopping:`, which the client retries after a fresh mint, meeting the 503;
2. **wait** until nothing is in flight, or `graceSeconds` have passed;
3. **end each lease `host_drained`:** the guest's sync and the host's fsync of the workspace, each
   bounded by `LeaseCloseSyncTimeout` (20 s), and the end written only when both returned cleanly.
   A lease whose sync did not return is left open, so the next worker ends it `host_moved`. At the
   grace every Exec still running is cut: a per-Exec one fails, naming the drain, even if its
   command returned 0; a lease one fails `lease_ended(host_drained)`;
4. **kill** what still runs;
5. **close** the pool and `syncfs` the shared root, each under the fence's 30 s bound, then read
   the gate, as the fence does;
6. **drained.**

**Storage in doubt is a fence, not an answer.** A close or `syncfs` that errs or passes its bound, a
gate closed after the flush, a freeze, a relay-loss fence: the worker's guard ends in exit 76 (§6.7),
and the answer is never `drained`. The drain runs before any signal, so the shutdown path, which
only logs storage loss, never sees it. The lease fsync's 20 s bound is below the end-of-exec fsync's
30 s (`SH_EXEC_FSYNC_SECONDS`), so a lease fsync of 20–30 s that an Exec would have waited out is
cut by the drain and ends in 76: it fails closed. Rejected: a relay drain frame (the control plane
has no channel to the relay but the optional release listener, and the drain must end with the
process gone, which only the host can see); `SIGTERM` alone (its close keeps leases open, ignores
errors, and runs where storage loss does not fence); the worker exiting by itself (a stop is the
agent's to make and check).

**The agent's checks.** At `drained` the agent stops the unit, then checks: inactive, `Result`
success, `ExecMainStatus` 0 (a fence after the worker's checks exits 75 or 76), `NRestarts` and the
`InvocationID` as when it was first asked (systemd's `Restart=on-failure` starts a fresh, not
draining process), the unit's cgroup and every `pool-N` VM cgroup empty, and the host's gate `ok`
read again. Only then does it report `released` `{buildId, ownerEpoch}`. A unit found inactive is
released idle (`idle: true`) only when both cgroups are empty, the gate is `ok`, and either it was
never asked and its last exit was clean (success/0), or a cut came since its exit: on a host with the
recovery marker, the gate's `ok` `since` is later than the unit's `InactiveEnterTimestamp`, so a
recovery cut the mount and probed it again after the exit (read with `systemctl show
--timestamp=unix`, systemd 248 or later; an older systemd fails closed). An asked unit found ended
otherwise, on an unarmed host always, is `drain_failed`. A shared worker behind a closed gate is
neither asked nor released. Anything else is `drain_failed` with a reason: `not_shared` (the
worker's workspaces are not on the shared root), `worker_too_old` (no `/drain`: an older worker),
`no_answer`, `unit_failed: <Result>/<ExecMainStatus>` (or `restarted`, `active`, `stop failed`),
`cgroup_left`. A worker listed in both `preempt` and `drain` is drained, not preempted.

**The release** (§6.2's `RELEASE`). On `released` the control plane checks, from its own state, not
a cache: the record names the host at that epoch (`stale`, `missing`: the agent forgets the
entry); the host is draining (`not_draining`) and heard within 60 s (`host_silent`); and
`drainDecisions` on the report releases the build (any hold is its reason). Then the script, for the
build and every other build its worker carries (all released by the same decision, to one target:
the best host that is a target of all of them), all moving or none. A sibling's record that refuses
answers `live` for a live marker and `worker_shared` otherwise, never the sibling's own `stale`,
which would have the agent forget a build that has not moved. The agent's report for a sibling that
moved with it then finds the record moved, `stale`, and the agent forgets it. `moved`
answers `{moved, ownerEpoch}`, is logged, audited `build_moved` with `cause: drain` for each build
moved, recorded on each template's stream (`event: released`, `to`), told to placement as a detach, and wakes the new
owner's held read; the 503 stops at once, and the new owner starts the worker as a first use
(`409 template_not_active`, already a wait). Every refusal is `409 release_refused` with its reason,
and the agent re-sends its report each pass after checking the stop again. A release refused for
want of a target leaves the build stopped until the next decision holds it and lists it in `run`
again, and the agent starts it. A sweep tick or a wanted answer that read the record before a release
landed sets no drain state for the moved build (the control plane remembers the epoch it released),
so it does not answer `503 draining` from its new owner. A wanted answer that cannot read the
records (a failed read: it cannot tell a release from a hold) lists in `drain` again what its last
decided answer listed, less what moved, failed or was undrained since, so a store blip does not
undo a drain in progress.

**A failed drain.** A `drain_failed` holds the build: back in `run` (the agent drops its drain file
and starts the worker again), its release refused `drain_failed`, until an admin sets the drain
again. Any change clears it: an edited grace or reason, or an undrain and a new drain; an identical
repeat writes nothing and does not. The control plane keeps the failure in process memory only, so a
restart lists the build in `drain` again. Once the failed build is back in `run`, the agent's next
pass drops its drain file; a restart after that is a new attempt from a fresh baseline (safe: it
asks, checks and attests again). Only a restart before that pass finds the file, and the agent
tells it by the drain's identity, its `since` and `graceSeconds`: the same identity re-sends the
stored failure at every pass without asking the worker again, a different one is a new attempt. An edit keeps `since`, so a reason-only
edit is indistinguishable from a restart and does not retry: to retry, change the grace, or undrain
and drain again. A fence during a drain mostly ends here: a 75 is restarted by systemd, which moves
`NRestarts` (`unit_failed: restarted`). A 76 leaves the unit failed and the gate shut: the agent
neither asks nor releases until a recovery reopens the gate after the exit, and then releases the
build idle (its 503 may read `drain_overdue` meanwhile).

**The undrain race is safe.** An undrain makes the build a plain `run` entry again. A worker asked
but not closed is undone by `DELETE /drain` and serves again; one closed is stopped and started by
the agent's start loop in the same pass. A late `released` after the undrain is refused
(`not_draining` or `stale`), and the record is unchanged; one whose check of the drain came just
before the undrain can still move the build, which is safe: its stop was attested. An agent that lost its drain files, or
restarted, sends `DELETE /drain` once to each running shared `run` worker, so no worker is left
refusing everything.

**The drain and the crash path.** A draining host that keeps reporting is never orphaned (the orphan
condition needs silence or a lost root, §6.4), so no `T_fence` runs on it while it drains, and its
workers' detaches start nothing. An orphaned host is never draining in effect: silent, it gets no
answer, so nothing is released; lost by its report, its releases are held `shared_root_not_ok` and
refused. Its builds wait the full `T_fence`. A host that reports again clears its marks and may
release from then on, and `RELEASE` writes a record with no `orphanAt`. The drain never touches the
mount: a drain whose flush fails fences (76), the cut and the recovery follow, and the agent reports
no release while the gate is not `ok`. The stopped-worker watch never acts on a drain, which sends
no stop signal.

**As built (plan 5, v0.16): moving one build.** On two hosts the first drain or crash leaves both
replicas of a set on one host for good (placement follows the record), and draining that host only
swaps them. So an admin moves one build: `PUT /v1/admin/builds/{build}/move` `{to?, graceSeconds?}`
(any admin, or the installer bearer; the grace 0–3600 s, default 60; `mocactl sbx admin move BUILD
--to HOST --yes`) and `DELETE` to cancel. It is this drain on one worker, on a host that does not
drain: `drainDecisions` takes the move requests and decides such a build exactly as a draining
host's (every hold above applies), going to `to` while it is one of the unit's targets, else to the
best (§6.4's rank). Its release joins the owner's `drain` list, the agent drains whatever that
lists, and `released` accepts a build with a live request where it requires a draining host. A
plain build sharing its worker moves with it as one unit: a second request on the worker must name
the same `to` (`to_conflict`), and the earliest request's grace and since apply. The PUT is refused
`409 move_refused` with a reason: `not_host_managed`, `no_owner` (no record, or the owner does not
hold it), `draining` (the owner drains: the drain decides, with its own grace), `host_silent`,
`to_not_target`, `to_conflict`, `migration_open` (an open migration's target, §10 item 6), or a hold
that applies now. A request is kept in `hosts.json` (top-level `moves`), bound to the owner and
ownership epoch it was asked of: a restart keeps it, and once the record names another host or
epoch (the move, a drain's release, a crash takeover) it is spent, and the sweep drops it (audited
`build_move_cleared`). A request asked again after the agent's `drain_failed` is renewed with a
fresh `since`, so the drain is tried again. A cancel ends the build's 503 at once and the worker's
drain is undone, unless another live request on the same worker remains. The `to` is provisional,
as a drain's: the release decides again from the records, so with more replicas of one set on the
host than free targets, which replica lands where can follow the order of the `released` reports;
how many go to each target does not. Audited `build_move_set`, `build_move_cleared` and
`build_moved` with `cause: move`. The operator view lists each request (`moves`, with its state
and hold) and each replica set with its members' owners, `coLocated` when two share one. A held
request never expires: it stays, shown, until cancelled or spent. The sweep that drops spent
requests runs only with `SH_FAILOVER` on, so a request stored before failover was turned off holds
`failover_off` and fires once it is on. Rejected: automatic rebalance (each would end a replica's
leases `host_drained` and open a 503 window with nobody asking; recorded for later, once a move's
cost is measured).

**Static-token workers** (a declared template's worker that was not migrated, §10 item 6) have no
ownership record and are untouched: their sandboxes stay on the host. The operator view's
`staticWorkers` counts, as built in v0.16, each worker the host's agent reports running
(`memory.runningWorkers`) that is no host-managed build's; before, it counted held builds with no
ownership record, which missed a declared worker installed without a template record. It reads 0
on a host whose declared workers are all migrated.

### 6.6 Durability of a finished exec

Every per-Exec command already ends with a guest `sync` (`wrapCommand`, `launcher_firecracker.go:1445`),
so its writes reach the workspace drive. But no drive sets a `cache_type`, so Firecracker runs `Unsafe`
and never fsyncs `workspace.img`: the writes sit in the host's page cache for up to the kernel's
writeback interval (about 30 s). A drain loses nothing (the host is alive, and Ceph makes it write
back before another client gets the file). A crash would lose writes of commands that already
reported success.

**Decision: the worker fsyncs `workspace.img` before it reports an exec done.** A lease end does
the same. Setting the drive to `Writeback` (so the guest's `sync` becomes a host fsync) would have
the same effect but is not a cheap alternative: the drive is configured only while the golden
snapshot is built (`deploy/microvm/build-snapshot.sh:2806`; a restore can't change it), so it means
rebuilding every snapshot first. The worker-side fsync needs no rebuild. Measured on a deployment's CephFS, 2026-12-22 (synthetic: scattered
writes into a sparse 16 GiB file, fsync timed alone, one host, light load):

| Dirty data | CephFS fsync p50 / max | local xfs p50 |
| ---------- | ---------------------- | ------------- |
| 4 KiB      | 1.3 / 3.9 ms           | 0.2 ms        |
| 64 KiB     | 1.3 / 6.4 ms           | 0.6 ms        |
| 1 MiB      | 6.5 / 25.8 ms          | 7.0 ms        |
| 16 MiB     | 21.7 / 28.5 ms         | 43.0 ms       |
| 128 MiB    | 78.3 / 99.8 ms         | 76.9 ms       |

Against an exec of 250–550 ms, a typical command pays a few milliseconds. Acceptance 6 is read as
"no change beyond this fsync", which applies with or without failover on, since it also closes the
same window on a single host.

**A lease keeps files as of its last end.** A lease Exec gets no guest `sync` (`wrapCommand` is the
per-Exec path) and no host fsync, so its writes sit in the guest's page cache and then the host's.
A crash loses whatever a lease's Execs wrote since the lease last ended or the guest last wrote
back, even if those Execs were reported done. A drain loses nothing, since it ends the lease and so fsyncs: as built (v0.15), it ends the
lease `host_drained` only after the guest's sync and the host's fsync both returned within their
bounds; a lease whose sync did not return is left open and ends `host_moved` on the new host, with
the crash case's promise (§6.5, §7). A guest `sync` and a host fsync per lease Exec would close this, at a cost on every
command that works against what lease mode is for, so lease mode keeps the weaker promise. A
periodic sync, giving a bounded loss window, is left for later.

### 6.7 An fsync that spans an eviction can't be trusted

The experiment (§9.1) found, in four runs out of four, that a client evicted with unflushed data,
once its network came back, got **success** from `fsync` although the data was gone. Its next write
either failed at once with `EACCES` (three runs, network back about 2 minutes after the partition)
or hung in uninterruptible I/O on the dead mount (one run, network back after 9 minutes). A worker that kept the relay but briefly lost CephFS could therefore report
an exec done, and durable, when it isn't.

**Rule.** The worker bounds the fsync at the end of an exec by `T_fsync`, set below
`session_timeout` (60 s by default): 30 s by default. If the bound is exceeded, or the storage probe failed at any
point during the exec, the exec is reported failed, never done, and the worker self-fences (§6.3).
It doesn't re-attach until the host has remounted the shared root and found it healthy. As built
(v0.14), that is the start gate: each shared worker's unit carries a drop-in,
`sbx-worker@<id>.service.d/shared.conf`, with `ExecCondition=/usr/bin/test -e /run/sbx/shared/ok`
and `RestartPreventExitStatus=76`, so systemd's own restart never brings a 76 worker back and no
start, systemd's, the agent's or an operator's, runs while `ok` is absent. It is `ExecCondition=`,
not `ConditionPathExists=`, because systemd (v254+) skips `Condition=` lines on a queued
auto-restart. The agent also starts no shared worker while the state is not `ok`. The worker reads
the gate too: once the host's recovery marker (`/run/sbx/shared/armed`) exists, storage counts as
healthy only while `ok` exists, read after each fsync returns, so a peer's fence that removed `ok`
before its cut fails any Exec whose fsync spans the cut, even one that says success (§9.4).

**The bound is on the report, not on the syscall.** A blocked `fsync` can't be cancelled from Go: in
uninterruptible I/O (the D state §9.1 saw) it has no timeout, and `SetDeadline` doesn't apply to a
file. So the worker issues the fsync on its own goroutine and waits for whichever comes first: the
fsync's result or the `T_fsync` timer. On the timer it reports the exec failed at once and
self-fences, abandoning the goroutine and the OS thread under it. Whatever that fsync later
returns, including a false success after the mount comes back, is discarded: the exec has already
been reported, and the worker is detached.

**The stuck thread and the restart.** A thread in D state keeps its process from exiting, and a
blocklisted kernel mount doesn't recover on its own, so recovering the mount is required, not
optional. `recover_session=clean` is no substitute: with it, the mount still refused a fresh open
with `EACCES` 20 s after the network returned (§9.1). As built (v0.14), the worker cuts and the
host recovers:

- **The worker's cut.** A fence with storage in doubt removes `ok` (closing the host's gate), calls
  `umount2(<shared mount>, MNT_FORCE)` on its own goroutine, files
  `/run/sbx/shared/recover-<worker id>` (`{worker, reason, at}`, written to a temporary name and
  renamed) and exits 76, waiting at most 1 s for the cut to return. The mount is found at start from
  `/proc/self/mountinfo` (the longest mount point that prefixes the resolved `SH_WORKSPACE_ROOT`)
  and is cut only when it is `ceph`, `nfs` or `nfs4` and not `/`; otherwise recovery's own
  `umount -f` is the cut. On CephFS, `MNT_FORCE` aborts the in-flight requests before the busy
  check, so it usually answers `EBUSY` (files still open) and that is expected: the abort has run
  (§9.4). The cut is the worker's, not the agent's, because the chain from a worker's exit to an
  agent's unmount has a latency nobody bounds, and a worker stuck in D state never exits.
- **The host's recovery.** `sbx-shared-recover.path` (`PathExistsGlob=/run/sbx/shared/recover-*`)
  starts `sbx-shared-recover.service`, which runs `sbx-shared-root.sh recover` in the host's mount
  namespace (the agent's units have a private one, and a mount made there never reaches the
  workers). In order, each step bounded and logged as a JSON line: close the gate (`recovering`);
  `umount -f` (0 or 32, busy, both mean the abort was sent; anything else is `stale`,
  `cut_failed`, written only after the next two steps, so a host reported lost has its writers
  stopped and waited for); stop every shared worker unit, and the `--once` agent run if it holds the
  distribution lock; wait up to `SBX_SHARED_STALE_S` (60 s, at least 45: above the worker unit's
  `TimeoutStopSec=30` and a margin) for their cgroups to empty, reading only cgroup files (a process
  left is `stale`, `processes_left`); `umount -l` every mount of the
  old superblock (by source and device number together, and never to judge the new mount); mount
  afresh, unless a mount already holds the root (an outside provisioner may win the race); write,
  fsync and read back a probe file under `SBX_SHARED`, abandoned after `SBX_SHARED_PROBE_S` (10 s);
  then `ok`. Every child that could block on the dead mount runs in the background and is
  abandoned at its bound, so the script never hangs on it.
- **The mount's credential.** The agent has none, and can't rebuild the mount from the mount table
  (`/proc/mounts` shows `secret=<hidden>`). A deployment whose mount is made by an outside
  provisioner's script (`/usr/local/libexec/sbx-mount-ceph.sh`) has it run as it is, when it is
  root-owned and writable by no one else. Otherwise the operator's `SBX_SHARED_FSTAB`, a root-owned
  0600 file with one `ceph` entry, is mounted with `mount -i -T <file> -o noshare <its mount point>`:
  `mount` reads the key from the file, so it is in no argv, environment or unit file, and `noshare`
  makes a new client instance whatever still holds the old one. Neither is `unreachable`,
  `no_mount_config`: the operator remounts by hand and runs `sbx-shared-root.sh check`.
- **No device-number check.** Plan 4b meant to refuse a fresh mount whose `maj:min` was the old
  superblock's, as one that rejoined it. §9.4 saw a good fresh mount come back on the very number
  the freed one had, so the check would refuse a healthy mount. The probe decides instead: a mount
  that rejoined an aborted or blocklisted superblock fails it and is `stale`.
- **`check`,** run before each of the agent's inventories, in its own transient scope: it opens
  the gate on a healthy, mounted root (a boot, or a root fixed by hand), never while a recovery
  request waits, and never mounts itself; a probe that passes opens it only if no request appeared
  and the state did not change while it ran (a worker's fence may have unlinked `ok` and cut
  meanwhile). A root that is gone or does not write, with no shared worker left, is `unreachable`.
  A root still mounted that fails its probe always gets `recover-agent-check`, with or without a
  mount config and whatever the retry interval: the host now reads lost, and the recovery's cut is
  what stops the old superblock writing back before its builds move (with no mount config it then
  ends `unreachable`, `no_mount_config`). A root that is gone gets one only with a mount config, at
  most once per `SBX_SHARED_RETRY_S`. A recovery that died is recomputed; one `recovering` past the
  recovery unit's 15-minute bound is `stale`, `recovery_stuck`.

**The states and the report.** `/run/sbx/shared/` holds one of `ok`, `recovering`, `stale` and
`unreachable`, each `{since, reason}`; no file is `unknown`. `stale` is sticky: nothing but a reboot
(which clears the tmpfs) replaces it. The inventory carries `sharedRoot: {state, since, reason?}`
from `sbx-shared-root.sh status`; a status that fails or does not parse is sent as `unknown`. A
host that reports `stale`, `unreachable` or `recovering` is lost to the control plane (§6.4), and its gate stays
shut until the root probes healthy again (`unreachable`) or the host is rebooted (`stale`).

**Verified (§9 item 6, §9.4).** On the deployment's kernel, `umount -f` freed calls stuck in D state
in both cases tried, even when it answered `EBUSY`, and a fresh `noshare` mount wrote and fsynced.
So `stale` is the exception, a process still stuck after the cut, not the norm. The
fallback stands for it: the agent reports the shared root **stale, needs reboot**, the control
plane treats the host as lost for all its builds, which fail over as in a crash (§6.4), and the
operator reboots it. Ceph-side eviction isn't available to moca (§11). §9.4 also saw an fsync that
spanned the abort return **success** twice, so the timer-bounded report above is required, and a
late fsync result is never trusted.

## 7. Lease and process mode

A move ends every open lease, as a worker restart does today: the new worker sees each sandbox's
`.lease-state` (now shared, §3), ends open leases with `worker_restart`, and runs per-Exec
(`leaseState{Known: false}`, `lease_state.go:47`). The Redis record keeps `mode: lease`, and the next lease opens on the new
host as normal. The user sees a lease end with a new reason, `host_moved`, so the client can say
"your session was reset because its host went away" rather than a silent change. After a drain it
can add that every file is kept. After a crash, files are kept as of the lease's last end (§6.6),
and the message must not promise more.

**As built (plan 4).** A lease's open record in `.lease-state` names the host that opened it
(`host`, the worker's hostname, `vmpool.Config.Hostname`). A worker that finds a lease open at start
ends it `host_moved` when the record names a host and the worker knows its own and they differ, and
`worker_restart` otherwise: on the same host, or when either is unknown (a state file written before
the field, or a worker that could not read its hostname). The reason is a plain string on the wire
(`LeaseEvent.reason`), so no proto change. The client's notice (`leaseNotice`,
`packages/sandbox-client/src/lease.ts`) reads: "the sandbox's host went away (host_moved, HH:MM);
it now runs on another host. /tmp, installs outside /workspace and background processes are gone.
Files are kept as of the session's last end.", followed by the stopped
processes at level 2.

**As built (plan 4c).** A lease the drain ended after both its syncs (§6.5) ends with the reason
`host_drained`, and the notice reads: "the sandbox's host was drained for maintenance
(host_drained, HH:MM). /tmp, installs outside /workspace and background processes are gone. Every
file is kept.", followed by the stopped processes. It does not say the sandbox moved: an undrain
after the end leaves it on the same host. A lease whose sync did not return ends `host_moved` on the
new host, whose notice promises only the last end, so no notice promises more than happened. A
client that does not know `host_drained` prints its generic "guest restarted (host_drained, HH:MM)"
line, which promises nothing about files. The reason is a plain string on the wire, so no proto
change.

**As built (plan 5).** A migration (§10 item 6) ends leases as a drain does, on the old worker's
unshared drain (the pool's close, no `syncfs` or gate read): a lease whose guest sync and host
fsync returned ends `host_drained`, and one whose sync did not return is left open in its state
file, which moves with its key. Before it reports the move, the agent restarts the replica's worker
once if any moved state file has a lease open, and that start ends it `worker_restart`, on the same
host. An undo does the same in the other direction. A token minted before the migration finds no
live worker once the old one stops (`no live worker`, once), and the next mint waits on the 503.

## 8. Settings

| Setting                         | Where                                            | Default             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SBX_SHARED`                    | host (`host-agent.env`, and each worker install) | unset (feature off) | Shared root for workspaces and the distribution copy. On the host agent it turns on publishing and copying (§5): the inventory says `limits.shared: true`                                                                                                                                                                                                                                                                                                                                           |
| `SH_FAILOVER`                   | control plane and relay                          | off                 | Control plane: run the failover sweep, which marks and moves orphaned builds (§6.4); needs `SH_WORKER_TOKENS=1`. Relay: enforce the epoch check on signed-token attaches (§6.2), and only then send `welcome` with `epoch_checked: true` (§10 item 4)                                                                                                                                                                                                                                               |
| `SH_OWNER_LIVE_SECONDS`         | control plane                                    | 90                  | How long a relay's live marker (`liveAt`) on the ownership record holds off an orphan mark and a move after its last refresh (§6.2). At least 90, refused below at boot: it must stay above the relay's 60 s live-lost drop (`RELAY_LIVE_LOST_MS`, a constant). The relay only writes the marker                                                                                                                                                                                                    |
| `SH_WELCOME_SECONDS`            | worker                                           | 10                  | No `welcome` with `epoch_checked: true` this long after the Hello: end the stream and re-dial (§10 item 4)                                                                                                                                                                                                                                                                                                                                                                                          |
| `SH_COPY_DISK_MARGIN_GB`        | control plane                                    | 10                  | Free disk kept above a host's `diskFloorGb` after a copy and the copies pending there, or the copy isn't assigned (§5)                                                                                                                                                                                                                                                                                                                                                                              |
| `SH_FAILOVER_MARGIN_SECONDS`    | control plane                                    | 30                  | Added to the largest reported fence time                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_CEPH_SESSION_TIMEOUT_S`    | host (`host-agent.env`)                          | unset (no failover) | The CephFS MDS `session_timeout`, as the operator read it (`ceph fs get <fs>`); reported as `sessionTimeoutS`, and `T_fsync` must be below it (§6.4, v0.13)                                                                                                                                                                                                                                                                                                                                         |
| `SBX_CEPH_SESSION_AUTOCLOSE_S`  | host (`host-agent.env`)                          | unset (no failover) | The CephFS MDS `session_autoclose`, likewise; reported as `sessionAutocloseS`, and `T_ceph` is its largest (§6.4, v0.13)                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_CEPH_BLOCKLIST_ON_TIMEOUT` | host (`host-agent.env`)                          | unset (no failover) | `1` or `0`: `mds_session_blocklist_on_timeout` (`ceph config get mds …`); reported as `blocklistOnTimeout`, and `0` gives no failover (§6.4, v0.13)                                                                                                                                                                                                                                                                                                                                                 |
| `SH_WORKER_SELF_FENCE_SECONDS`  | worker (`T_self`)                                | 60                  | No relay for this long: kill VMs, close workspaces                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `T_detect`                      | worker (from `SH_RELAY_LIVENESS`)                | 40                  | How long after the relay the worker can notice its stream is dead: 15 s (`LivenessDeadline`) with `SH_RELAY_LIVENESS=1`, else its gRPC keepalive, 30 s + 10 s (`remote-worker/internal/session/dial.go`). Not a setting of its own (§6.4)                                                                                                                                                                                                                                                           |
| `SH_RELAY_LIVENESS`             | worker (each `<id>.env`)                         | unset (off)         | `1`: the worker requires the relay's liveness frame, refuses a relay that offers none, and reports `detectS` 15; unset or `0`: it uses the frames when offered and reports 40; anything else is fatal (v0.14, §6.4)                                                                                                                                                                                                                                                                                 |
| `T_freeze`                      | worker (constant)                                | 6                   | The most a thaw can precede the worker's notice that it was frozen: `FreezeTick` 1 s + `FreezeBound` 5 s, on `CLOCK_BOOTTIME`; reported as `freezeS` and added to `T_ceph`. Not a setting (v0.14, §6.4)                                                                                                                                                                                                                                                                                             |
| `T_flush`                       | worker (constant)                                | 60                  | How long the fence can still write once it starts: the pool close and the `syncfs`, 30 s each (`fenceCloseBound`). Not a setting (§6.4)                                                                                                                                                                                                                                                                                                                                                             |
| `SH_EXEC_FSYNC_SECONDS`         | worker (`T_fsync`)                               | 30                  | Bound on the end-of-exec fsync report (§6.7). **Must stay below the reported `session_timeout`**: the host agent reports both, and one host whose bound is not below it turns failover off for the whole deployment                                                                                                                                                                                                                                                                                 |
| `SBX_SHARED_FSTAB`              | host (`host-agent.env`)                          | unset               | The operator's fstab file that recovery remounts the shared root from: root-owned, mode 0600, one `ceph` entry whose mount point is the mount that holds `SBX_SHARED`. Used only when no provisioner's mount script is installed; neither is `unreachable`, `no_mount_config` (v0.14, §6.7)                                                                                                                                                                                                         |
| a drain's `graceSeconds`        | per drain (`PUT /v1/hosts/{host}/drain`)         | 300                 | 0–3600: how long a draining worker lets the Execs in flight finish before it cuts them. An edit reaches only workers not asked yet: a worker keeps the grace of its first ask. The 503's `until` is this plus 90 s past the drain's start or its first release (v0.15, §6.4, §6.5)                                                                                                                                                                                                                  |
| a migration's `graceSeconds`    | per migration (`POST /v1/admin/migrations`)      | 60                  | 0–3600: how long the old worker's drain lets the Execs in flight finish. The 503's `until` is this plus `MIGRATE_CLOSE_S` (180 s, a constant) past the start (v0.16, §10 item 6)                                                                                                                                                                                                                                                                                                                    |
| a move's `graceSeconds`         | per move (`PUT /v1/admin/builds/{build}/move`)   | 60                  | 0–3600: the same, for the one-worker drain of an admin's move (v0.16, §6.5)                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SBX_AGENT_MIGRATE_BUDGET_S`    | host (`host-agent.env`)                          | 1800                | 60–7200: how long one `--once` run moves a migration's workspaces before it leaves the rest to the next run, never past the unit's own 2 h bound less 300 s (v0.16, §10 item 6)                                                                                                                                                                                                                                                                                                                     |
| `SBX_MIGRATE_RESERVE_KB`        | host (`host-agent.env`, read by the move script) | 1048576             | Free space, in KiB, a copy across filesystems keeps on the target after the keys' allocated size; a rename needs none (v0.16, §10 item 6)                                                                                                                                                                                                                                                                                                                                                           |
| `SBX_SHARED_STOPPED_S`          | host (`host-agent.env`)                          | 10                  | 2–30: how long a shared worker stays stopped (`SIGSTOP`, `ptrace`, a frozen cgroup) before the stopped-worker watch (`sbx-shared-watch.service`) kills it and cuts the shared mount under it (v0.15, §6.4)                                                                                                                                                                                                                                                                                          |
| `T_watch`                       | host (from `SBX_SHARED_STOPPED_S`)               | 20                  | `SBX_SHARED_STOPPED_S` + 2 × 5 s (the watch's heartbeat window, charged twice), at most 40; reported as `stopWatchS` only while the watch runs with a heartbeat at most 5 s old, and taken beside `T_flush` as their larger. Not a setting of its own (v0.15, §6.4)                                                                                                                                                                                                                                 |
| `SBX_SHARED_STALE_S`            | host (`host-agent.env`)                          | 60                  | 45–600 (above the worker unit's `TimeoutStopSec=30` and a margin): how long recovery waits for the stopped shared workers' cgroups to empty before it reports `stale`. Beside it, the other bounds of `sbx-shared-root.sh`: `SBX_SHARED_PROBE_S` (1–30, 10), `SBX_SHARED_CUT_S` (1–30, 30), `SBX_SHARED_MOUNT_S` (1–120, 120), `SBX_SHARED_RETRY_S` (0–3600, 60) (v0.14, §6.7), `SBX_SHARED_PROBE_FAIL_S` (0–600, 20: how long an open gate's probe fails before the check closes it, release gate) |

`T_flush` and `T_freeze` are constants of the worker build, and `T_detect` follows from
`SH_RELAY_LIVENESS`. The host agent reports them with `T_self`, `T_fsync` and the Ceph settings
(`microvm-worker -fence-times` for the worker's five) and, since v0.15, `T_watch` as `stopWatchS`
(from the stopped-worker watch's heartbeat), and the control plane computes the worker's side of
`T_fence`, `T_detect + T_fsync + T_self + max(T_flush, T_watch)`, and the Ceph side,
`T_ceph + T_freeze`, each term the largest over the hosts' reports:
`T_fence = max(T_ceph + T_freeze, T_detect + T_fsync + T_self + max(T_flush, T_watch)) + SH_FAILOVER_MARGIN_SECONDS`.
A counted shared host that does not report `stopWatchS` makes `T_fence` incomplete: no build
anywhere moves until it does.
A build that shortens a constant shortens the wait only once its hosts report it. The Ceph settings are the operator's, set per host (spec change v0.13): no
moca component reads them from the cluster.

## 9. Feasibility experiments (before any build)

These need no moca change and decide whether the design holds:

1. **Snapshot portability**: **done for 256 MiB and 2 GiB builds** (§9.2): three snapshots built on two
   hosts restored and ran on a third. **Still open: a 16 GiB-memfile build**, the largest guest the
   self-serve policy allows for `base`. It needs such a build to exist first.
2. **Ceph fencing by waiting**: **done and repeated** (four partitioned runs), results in §9.1.
   Still to run: a frozen client (`SIGSTOP` of a whole VM standing in for a host) rather than a
   partitioned one. It also decides whether `T_ceph` can be `session_timeout` (the 220 s target)
   rather than `session_autoclose`: the run must show that a client thawed after `session_timeout`
   is refused even when nothing contended for its caps (§6.4, v0.14).
3. **Bind-mounted workspace in a jail**: **done** (§9.3): it works, leaves no mount behind, costs
   about 2 ms per exec over all-local, and is 3–16 ms per exec faster than today's all-CephFS
   layout, round by round.
4. **Fsync cost in a real VM**: **done** (§9.3): a few milliseconds for a small exec, about
   50–70 ms for a clone or unpack of tens of MiB, as §6.6's figures predicted.
5. **Copy cost**: **done** with item 1: about 300 MiB/s from the distribution copy to local disk (§9.2).
6. **Recovery of a wedged mount by forced unmount** (§6.7): extend §9.1's rig. After the writer
   hangs in D state on the blocklisted mount, run `umount -f`. Record whether the blocked call
   returns, with what errno, and how long it takes; whether the process then exits; and whether a
   fresh mount of the same filesystem works afterwards. Repeat with `umount -l` and with
   `recover_session=clean`. **Done** (§9.1 for a blocklisted mount, §9.4 for calls stuck in D
   state, 2026-12-25): `umount -f` frees calls stuck in D state on this kernel, even when it answers
   `EBUSY`; with files open it does not unmount, so recovery is `umount -f`, a wait for the writers
   to end, `umount -l`, then a fresh mount with `noshare`. An fsync spanning the abort returned
   success twice; the freed device number was reused; a forced unmount discarded the dirty pages,
   and nothing of them landed later.

### 9.1 Fencing experiment, 2026-12-22

Two kernel CephFS clients in privileged pods with their own network namespaces (so each is its own
client session at its own address), on a storage node that runs no sandbox workers, mounting a
scratch directory on the workspace volume. Ceph 20.2, `session_timeout` 60 s, `session_autoclose`
300 s, `mds_session_blocklist_on_timeout` true, `mds_cap_revoke_eviction_timeout` 0. All but the last were also
read with the workspace credential (`mon "allow r"`), not the administrator's. A writes block 0
and fsyncs it, writes block 1 without fsync and keeps the file open. B opens the file, reads blocks 0
and 1, writes block 2 and fsyncs.

| Case                                                   | Result                                                                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both healthy                                           | No exclusion: B opened, read and wrote in 0.1 s while A held the file. B didn't see A's unflushed block 1 (read past end of file). All writes landed |
| A partitioned (blackhole routes to every Ceph address) | B's open blocked. At about 60 s the MDS evicted A and blocklisted its address; B's open returned at +64 s, saw block 0 and not block 1               |
| A's network restored, 9 min later                      | A's `fsync` of block 1 returned **success**; block 1 is zeros on B's side. A's late write of block 3 never landed (its writer hung in D state)       |

**Repeat and recovery, same day.** Same rig, four more partitions of A. In the first, B never
started (a driver bug), and the MDS still evicted and blocklisted A, logging "evicting unresponsive
client … after 109.178 seconds". In the other three, B started at about 104 s, when the MDS
still listed A's session as `open`, and B's open returned within 1–3 s, with A blocklisted. A's
network came back at about 125 s. Then:

| Recovery of A's mount         | `fsync` of block 1 | Late write       | Writer exits | Fresh mount after                                         |
| ----------------------------- | ------------------ | ---------------- | ------------ | --------------------------------------------------------- |
| `umount -f`                   | success, data lost | `EACCES` at once | within 2 s   | write and fsync ok                                        |
| `umount -l`                   | success, data lost | `EACCES` at once | within 1 s   | write and fsync ok                                        |
| none, `recover_session=clean` | success, data lost | `EACCES` at once | within 1 s   | n/a: a new open on the same mount got `EACCES` 20 s later |

In every run B's final view was block 0 (A's synced write) and block 2 (B's), with block 1 zeros.

### 9.2 Snapshot portability and copy cost, 2026-12-22

Three hosts of one instance type (`SYS-1029U-TN10RT`, Xeon Platinum 8260, microcode `0x5003901`,
the same host kernel, Firecracker v1.18.0). Three sealed snapshots, built on two of the three hosts, were
copied from CephFS to the local disk of a third host that had never built one, checked against
their manifest hashes, and restored there by `vmpoolctl` (no relay), with five execs each writing a
line to `/workspace`:

| Snapshot (built on) | Guest RAM | On disk | Copy   | Hashes | Execs | Exec p50 / p95 |
| ------------------- | --------- | ------- | ------ | ------ | ----- | -------------- |
| default (host 1)    | 256 MiB   | 804 MiB | 2.7 s  | match  | 5/5   | 102 / 143 ms   |
| default (host 2)    | 256 MiB   | 804 MiB | 2.7 s  | match  | 5/5   | 90 / 126 ms    |
| template (host 1)   | 2 GiB     | 5.7 GiB | 17.8 s | match  | 5/5   | 107 / 152 ms   |

A snapshot restores on another host of the same instance type, so **build once, copy everywhere
holds** (§5). The worker already refuses a snapshot whose `instance_type` differs from the host's
(`verifyInstanceType`, `cmd/microvm-worker/main.go`), which is the guard §5's probe restore backs up.
Copying runs at about 300 MiB/s. **Sizing rule:** copy time is linear in a build's on-disk size,
which is its memfile (the guest's RAM) plus a rootfs and kernel that don't grow with RAM (about
3.7 GiB for this template). A 16 GiB build is about 20 GiB on disk: about 70 s per host at this
rate, and that much disk per host. Eager copying at registration (§5) keeps the copy out of every
takeover window whatever the build's size. Without it, a large build's copy would not fit the 220 s
target.

### 9.3 Bind-mounted workspace and fsync cost, 2026-12-22

Items 3 and 4, run with the plan-1 worker build (`vmpoolctl`, no relay) on a third host of the
same type with no workers, a 256 MiB default build, and its CephFS mounted by the kernel client as
the workers mount it. A `main` build of `vmpoolctl` gives the without-fsync numbers. Three
layouts: **(a)** snapshot, jail and workspaces all on CephFS with hardlinks (today's layout);
**(b)** snapshot and jail on local disk, workspaces on CephFS, `workspace.img` bind-mounted into
the jail (`-shared`, §3); **(c)** all on local disk. `main` can't run (b): it requires one device
for the snapshot, workspaces and jail.

The bind mount works as root on the host: the test that writes through a bind mount and reads
through its source passes, and after every run no mount is left under any jail base, and no jail
root is left (each jail base keeps only empty per-VM directories, as `main` does).

**Exec latency.** Four interleaved rounds of 50 execs per arm, every exec writing 1 MiB and
syncing in the guest, one standby, execs back to back. The mean is a run's wall time over its
execs.

| Layout                     | Mean per exec, plan 1 | Mean per exec, `main` | Acquire p50, plan 1 / `main` |
| -------------------------- | --------------------- | --------------------- | ---------------------------- |
| (a) all CephFS, hardlinks  | 100–116 ms            | 85–101 ms             | 34–42 / 0–41 ms              |
| (b) bind-mounted workspace | 82–85 ms              | (not possible)        | 3–7 ms                       |
| (c) all local              | 80–82 ms              | 79–82 ms              | 7–21 / 10–26 ms              |

The command's own run time is 10.0–10.3 ms in every arm. Reading the rows:

- **(b) against (c)**: about 2 ms more per exec, and about 3 ms more than `main` on (c). That is
  the fsync of 1 MiB through CephFS (§6.6), and the whole price of the bind-mounted layout.
- **(b) against today's layout**, `main` on (a): 3–16 ms faster per exec, round by round. Part of
  it is teardown, a jail on local disk tearing down in 35 ms against 45–49 ms on CephFS. The rest
  is acquire: on (a), a standby restored from CephFS is often not ready by the next back-to-back
  exec, so acquire swings between warm (0 ms) and cold (35–42 ms). `main` was warm in two rounds
  and cold in two, and the 3 ms rounds are its warm ones. A user's exec rarely follows the last
  one this closely, so this part of the gap is a property of the loop as much as of the layout.
- **Plan 1 against `main` on (a)**: plan 1 stayed cold in all four rounds, which is the whole
  9–21 ms gap of the first runs. Run and teardown are the same for both builds, and with acquire
  set aside plan 1 is within ±4 ms of `main`, the fsync again. What tips (a)'s standby toward cold
  under plan 1 was not established; an exec's fsync on CephFS and the standby's restore from
  CephFS share the same client, which is the likely link. So acceptance 6 holds on every layout
  for the exec itself, and on (a) a back-to-back exec may find its standby not ready more often.
  Layout (b), where failover runs, doesn't show it.

**Writing through ext4.** The guest has no network and no `pip`, so the workloads are offline
stand-ins: a `git clone --no-hardlinks` of a 4,000-file, 65 MiB repository in the workspace (one
round), and an unpack of its 37 MiB tarball (two rounds), which writes many small files as a
package install does. 9 measured execs each. The table gives p50 total minus p50 run, which is the
fsync plus the fixed per-exec overhead.

| Workload  | Plan 1 (a) | Plan 1 (b) | Plan 1 (c) | `main` (a) | `main` (c) |
| --------- | ---------- | ---------- | ---------- | ---------- | ---------- |
| git clone | (not run)  | 190 ms     | 183 ms     | 140 ms     | 126 ms     |
| unpack    | 182–202 ms | 170–171 ms | 162–187 ms | 130–135 ms | 116–125 ms |

The clone pays about 50–65 ms for its fsync, about 70 MiB of dirty data; §6.6's table gives about
50 ms at that size. The unpack pays 35–70 ms, about 40 ms in (b) against today's layout. A first
single round had put plan 1's unpack on (c) at 267 ms; the two repeat rounds didn't reproduce it.
An exec of a second or more pays a few percent, and the 1 MiB exec a few milliseconds, as §6.6
predicted.

### 9.4 Forced unmount of a wedged mount, 2026-12-25

Item 6, run before plan 4b's recovery was built, so that it is written from the result. Two
privileged pods on a storage node that runs no sandbox workers, each its own kernel CephFS client in
its own network namespace (§9.1's method), mounted as recovery mounts (`mount -i -T` from a 0600
fstab file, `ms_mode=crc`). Partitions were made with packet filters in pod A's network namespace
only. `session_timeout` 60 s, `session_autoclose` 300 s, `mds_session_blocklist_on_timeout` true;
the cluster was healthy before and after.

| Case                                                                                    | Reached D state                                                                                                                    | `umount -f`                                                             | Writers after `umount -f`                                                                                                  | Mount after                            | Fresh mount (`noshare`)                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------- |
| 1. MDS and OSD ports dropped, still partitioned                                         | both writers, at 72 s (an `O_DIRECT` write waiting on its request; an fsync waiting on writeback)                                  | exit 32 (`EBUSY`, files open) in 3 ms, but its abort ran                | both returned within about 2 s: the `O_DIRECT` write with `EIO`, **the fsync in flight with success**; the next open `EIO` | still mounted; `umount -l` detached it | a new device number; write and fsync ok                           |
| 2. Blocklisted: B contended at +100 s and wrote in 5 s, A blocklisted; healed at +130 s | both during the partition; after the heal the `O_DIRECT` writer ended in about 12 s, **the fsync stayed in D state 60 s and more** | exit 32 (`EBUSY`) in 3 ms                                               | the fsync returned within 1.7 s, **with success**, its data certainly lost (A was blocklisted); the next open `EIO`        | `umount -l` detached it                | **the same device number as the freed mount**; write and fsync ok |
| 3. OSD addresses only dropped, 64 MiB written buffered (`Dirty` 65,760 kB)              | n/a                                                                                                                                | exit 0 in 11 ms (no open files: a real unmount); `Dirty` fell to 792 kB | n/a                                                                                                                        | unmounted                              | n/a                                                               |

In case 3, B read the file at 5, 60 and 180 s after the heal, and its checksum was the zero baseline
each time: **nothing A had written landed**. 28 kB were under writeback at the cut, too little to
isolate bytes already handed to TCP (§6.4's residual).

What this decides:

- **`umount -f` frees calls stuck in D state on this kernel**, in both D-state cases. It does so even
  when it answers `EBUSY`, since its forced-unmount abort runs before the busy check. It does not
  unmount while files are open. So recovery is `umount -f`, then a bounded wait for the writers to
  end, then `umount -l`, then `mount ... -o noshare`; `EBUSY` from the worker's own cut is expected,
  not a failure, and `stale` is for a process that outlives the wait or a fresh mount that fails its
  probe (§6.7).
- **An fsync that spans the abort or the eviction returns success** (cases 1 and 2), §9.1's false
  success again. The report bounded by a timer is required, and a late fsync result is never
  trusted (§6.7).
- **A freed anonymous device number is reused at once** (case 2), so a fresh mount can't be told from
  the old one by its `maj:min`. Recovery does not compare them; a write, fsync and read-back probe
  decides (§6.7).
- **A forced unmount discards the dirty pages** (case 3), and nothing of them lands within 180 s of
  the heal: the cut stops the kernel's writeback, which closes §6.4's first open risk except for
  bytes already in TCP.

### 9.5 The stopped-worker watch, live (plan 4c)

**Run 2026-12-26** (plan 4c Task 11 Part A, `sbx-shared-root.sh` at `8bf84e41`). Every case passes:

| Case | How                                  | Stop seen         | Then, in order                                                                         | `umount -f` | Cgroups after        | Request                                            |
| ---- | ------------------------------------ | ----------------- | -------------------------------------------------------------------------------------- | ----------- | -------------------- | -------------------------------------------------- |
| 1    | `kill -STOP` of the worker           | `T`, at 10 s      | gate unlinked, `pool-1` and the unit killed, cut started, request filed at T0 + 10.1 s | unmounted   | both `populated 0`   | `worker_stopped: (T) for 10 s`, with the cut's pid |
| 2    | `cgroup.freeze` of the unit          | `frozen`, at 10 s | the same                                                                               | unmounted   | both `populated 0`   | `worker_stopped: (frozen) for 10 s`                |
| 3    | `kill -STOP`, `kill -CONT` 5 s later | not acted on      | nothing: gate kept, no request                                                         | not run     | both still populated | none                                               |

- **Nothing landed late.** After case 1, the peer client's size and checksum of the file the "VM" was
  writing were the same at +0, +60 and +180 s.
- **Recovery after a watch fence.** Run on a fresh case-1 fence, recovery closed the gate to
  `recovering`, found the root already unmounted by the watch (nothing to cut), stopped the writers,
  waited for the watch's background cut by its pid (`cut_wait`), mounted from the fstab, probed and
  wrote `ok`, in 0.14 s, with the request consumed.
- **Two notes for the procedure, not the code.** The watch refuses to start without `SBX_HOST_ID`,
  and a test that freezes a unit cgroup must thaw it (`cgroup.freeze` 0) before reusing it.

The method is §9.4's: privileged pods on a storage node that runs no sandbox workers, each its own
kernel CephFS client in its own network namespace, mounted as recovery mounts. The "worker" and its
"VM" are plain processes placed in the cgroups the watch reads, writing to the shared mount, so what
is tested is the real kernel: `/proc/<pid>/stat` under `SIGSTOP`, cgroup v2's `cgroup.kill` and
`cgroup.freeze`, and `umount -f` under a stopped process that holds the mount. No control plane,
relay or worker runs. The cases: a `SIGSTOP`, a frozen unit cgroup (as `systemctl freeze` does),
each acted on at `SBX_SHARED_STOPPED_S` (10 s) and not before, with the gate closed before the kill,
both cgroups empty after it, the cut answered 0 or 32 and the request filed, then a recovery; and a
5 s stop, which must not be acted on.

**Run at the failover release gate (§9.7): the two-host drain** (plan 4c Task 11 Part B, §1.2
acceptance 4 and 5), a drain that moves a real build between two hosts with Execs in flight. It
ran on the gate's two-host stack, with plan 4's crash acceptance (§1.2 acceptance 1); both passed
(§9.7).

### 9.6 The workspace move script on CephFS, live (plan 5)

**Run 2026-12-27** (plan 5 Task 13 Part A, `deploy/sbx/migrate-workspaces.sh` after the Task 9 and
Task 12 fixes). Every case passes. The method is §9.4's and §9.5's: a privileged pod on a storage
node that runs no sandbox workers, with two kernel CephFS mounts of one subvolume (two clients, so a
move between them is `EXDEV`, as between a host's own root and its shared root on two mounts). No
control plane, agent or worker runs: the script is run as the agent runs it. The seed: three sparse
2 GiB `workspace.img` files with 8 MiB of random data each, one key with an open lease's state file,
and one key with an old mtime (2026-12-01).

| Case | How                                                         | Keys moved                                  | Time             | Exit | Content      | Mtimes kept | Notes                                                                                                                                               |
| ---- | ----------------------------------------------------------- | ------------------------------------------- | ---------------- | ---- | ------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | rename, within one mount                                    | two, one with its `.lease-state/<key>.json` | 74 ms            | 0    | sha256 equal | yes         | journal `renaming` then `renamed`                                                                                                                   |
| 2    | copy across the mounts, `kill -9` at 1 s, then a second run | one (the old mtime)                         | 20.0 s (the run) | 0    | sha256 equal | yes         | killed at `copying` with its `.migrating-<key>` left; the next run copied again from the start, then `copied`, `removing`, `moved`; the source gone |
| 3    | `--back` of all three                                       | two by rename, one by copy                  | 19.9 s (copy)    | 0    | sha256 equal | yes         | a `.moved-<key>` mark, holding the time, written in the root each key left                                                                          |
| 4    | the gate closed (`ok` unlinked)                             | none                                        |                  | 75   |              |             | "nothing moved", no journal written                                                                                                                 |
| 5    | forward again after case 3                                  | one                                         |                  | 0    | sha256 equal |             | its `.moved-<key>` mark removed, the others kept                                                                                                    |

- **CephFS reports a sparse file at its full size.** `st_blocks`, so `du`, gives the 2 GiB image as
  4194304 blocks, though 8 MiB of it was written. So the copy's room check (`du -sk` of the keys
  plus `SBX_MIGRATE_RESERVE_KB`) asks for more than the copy needs on CephFS: it fails safe, with
  `no_space` on a target that might have held it. Whether the copy kept the holes cannot be seen
  there either; the content is identical.
- **A copy reads every byte.** A 2 GiB sparse image copies across mounts in about 20 s here: `cp`
  reads the holes, and the verify's sha256 reads them again. A deployment with many large images
  on a migrated worker needs the copy budget (`SBX_AGENT_MIGRATE_BUDGET_S`, a `--once` run's time)
  for them, or an old root on the same mount as the shared root, where every key is a rename.
- Cleanup: the test tree removed, the mounts gone, the pods deleted, and the cluster healthy.

**Run at the failover release gate (§9.7): the migration end to end** (plan 5 Task 13 Part B): a
replica set built on two hosts, both per-host default workers migrated with sandboxes and an open
lease, an undo, the flip, a create's spread, and a drain that then moves a migrated default
sandbox. It ran on the gate's isolated two-host stack, never on a deployment's production hosts,
before plan 4's crash and plan 4c's drain runs, which then used the migrated replicas; it passed
(§9.7).

### 9.7 The release gate: two hosts, live (2026-12-28)

**The rig.** Two nested KVM virtual machines (`hf-a`, `hf-b`; 16 vCPUs, 48 GiB, Ubuntu 24.04 on
the 7.0 HWE kernel, Firecracker nested inside) on one bare-metal host that also ran a single-node
MicroCeph (squid 19.2.3, three loop OSDs, one CephFS; `session_timeout` 60 s, `session_autoclose`
300 s, `mds_session_blocklist_on_timeout` true). Each VM was its own kernel CephFS client. The
isolated stack (Valkey, the relay and the control plane from `main` at a9a02e24, three TLS fronts,
test users) ran on the bare-metal host, with `SH_FAILOVER=1` and `SH_WORKER_TOKENS=1`; `T_fence`
336 s. Both hosts' agents were installed from that commit with `SBX_SHARED` on the CephFS,
`SBX_AGENT_INSTALL=1` and the three `SBX_CEPH_*`. A crash was `kill -9` of a VM's qemu (its kernel,
its Ceph session and every process at once); a partition, an nft rule on the bare-metal host's bridge
dropping one VM's packets to the stack's ports or to Ceph's.

**Results.** With the fixes below (rossoctl/moca#1459, rossoctl/moca#1461) every acceptance passes:

| Run                                          | Acceptance | Result                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plan 5 Part B: the default template migrated | §10 item 6 | Pass. The replica set built and copied both ways in 278 s; `hf5_default_2` migrated with an Exec in flight (it finished) in 85 s, drained at +24 s; undo 100 s, redo 105 s; `hf5_default_1` in 96 s under a create loop (a create during it waited the 503 and landed on the replica); the flip, the spread over both replicas, retirement (`template_retired` naming `default`); every checksum equal                   |
| Plan 4c Part B: the drain                    | 4, 5       | Pass. A 20 s Exec finished, a 200 s one was cut after the 60 s grace; released to the other host at epoch + 1 84 s after the drain (bound: grace + 90 = 150 s), no `orphanAt`; the first Exec there waited 15 s for the worker; a lease ended `host_drained`, every file kept, one written just before the drain with no sync included. An `admin move` back answered its first Exec 49 s after the request (with #1459) |
| Crash, idle sandbox                          | 1          | Pass (with #1459). Power-off to the next Exec answered: **426 s**, inside the 450 s budget. Silent at +52 s, `orphanAt` at about +56 s, moved at +415 s (`T_fence` from the mark), worker attached about +421 s. Ceph blocklisted the dead client. Every file of the last finished Exec there                                                                                                                            |
| Crash mid-exec                               | 2          | Pass. The Exec in flight failed (`worker disconnected; the command may have partly run`); the next ran on the other host at +424 s on a clean filesystem (the guest logged `EXT4-fs (vdb): recovery complete`), earlier files intact; the interrupted one's file absent (allowed: partly there or not)                                                                                                                   |
| Partition: the stack cut, CephFS kept        | 3          | Pass. The worker self-fenced at 60 s (`relay lost for 1m0s`, its VMs killed, exit 75); moved at +399 s; after the heal its re-attach was refused (epoch) and it wrote nothing to the shared root (it adopts the root only after an accepted attach)                                                                                                                                                                      |
| Partition: CephFS cut, the stack kept        | 3          | **Failed twice, passed with #1461.** Moved at +415 s, the next Exec on the other host at +430 s; after the heal the recovery remounted and the root read `ok`, the build staying moved                                                                                                                                                                                                                                   |
| Lease after a crash                          | 5          | As designed: `host_moved`, "Files are kept as of the session's last end"; both of the lease's files were lost, the one the guest `sync`ed included (the drives are Firecracker `Unsafe`: a guest sync reaches the dead host's page cache only). Only a lease's end makes its files durable; the user docs say so (rossoctl/moca#1471)                                                                                    |

**Acceptance 1's open decision (§1.2) is answered by the measurement:** at the default `T_fence`
(336 s) the 7 min 30 s budget is met, by 24 s, because `mocactl`'s retry landed right after the
move. The margin is thin: a mint that waits out `until` plus 30 s, or a slower cold start, misses
it. Keep the budget and the default; the `mocactl` retry at `until` (§1.2's third option) is the
cheap way to widen the margin. Done (rossoctl/moca#1471): `mocactl`'s mint, create and activation
waits end a takeover's wait at `until`, then ask again every 5 s for 60 s past it (the move's
sweep, the new host's wanted pass and the worker's start) before the server's Retry-After holds
again; a drain's or a migration's wait is unchanged.

**Found, not fixed here: a kernel CephFS client that loses sparse writes** (Ubuntu 24.04's GA
kernel, 6.8.0-155). A file written as data extents with holes between them, which is how GNU `cp -a`
copies a sparse image from a local filesystem (`copy_file_range` there is `EXDEV`), had whole tails
of 4 MiB RADOS objects never stored: they read back as zeros from every client and from `rados`
itself. `cp --sparse=never`, `cat` and `dd` were correct, and so was the same test from 7.0 kernels.
moca failed safe for snapshots: every host's probe refused the bad published copy (`hash_mismatch`,
`rootfs drifted`). A workspace, which Firecracker writes the same way, is not verified, so a shared
host on such a kernel can lose users' files. The rig moved its VMs to the 7.0 HWE kernel. A shared
host needs a kernel without this bug. Since rossoctl/moca#1470 the host checks it itself: a sparse
read probe, once per boot, makes the root `stale` (`sparse_read`) on a kernel that returns the
wrong bytes. Validated on 6.8.0-155 (fails 3 of 3) and 7.0.0-56 (passes 3 of 3). The stored data
was right all along (an `O_DIRECT` read sees it): the bug is the 6.8 netfs short read on a buffered
read whose tail is a hole ([Launchpad #2144592](https://bugs.launchpad.net/bugs/2144592)).

**What the gate found in moca, and fixed:**

1. **A host given back a build it ran before restarts its worker on a stale token**
   (rossoctl/moca#1459). A drain, a release or a takeover stops the worker but leaves it installed
   with its token, whose owner epoch the relay then refuses
   (`worker token epoch is below the ownership record's`); the agent minted only at install and at
   half life. It broke an `admin move` back (622 s to the first Exec) and a crash takeover onto a
   host that held the build during an earlier drain (acceptance 1 failed: 21 refused attaches, the
   Exec gave up after 10 min). Fixed: on a shared host the agent renews an agent-installed worker's
   token before it starts it.
2. **A storage loss that no fence reports was never found** (rossoctl/moca#1461), the CephFS cut.
   The worker's fence began (`storage lost`), the agent's drain sweep stopped it mid-fence (its
   `drain_sweep` reads a fencing worker's `{"undone":false}` as a drain with no drain file), the
   shutdown path skips fencing, and the process hung in D state on the dead mount. The agent's
   `check` probed only a root not already `ok`, so the host reported `ok` for 25 minutes and its
   build never moved; Ceph blocklisted its client, and after the heal nothing remounted it. Fixed:
   `check` probes an `ok` root too and closes the gate when the failure holds
   `SBX_SHARED_PROBE_FAIL_S` (20 s), whatever worker is left; a worker stopped during its fence
   waits for the fence's own exit.
3. **`recovering` cleared the orphan mark** (rossoctl/moca#1461, API 1.69.0). With 2 fixed, a remount
   that keeps failing is asked again every `SBX_SHARED_RETRY_S`, and the host alternated
   `unreachable` and `recovering` (13 recoveries in 25 minutes); each `recovering` report cleared
   `orphanAt`, so `T_fence` never ran out. Fixed: `recovering` is lost, as §6.4 now says.

**Smaller findings, not fixed here:**

- An undo answers `undone` before the old worker has attached again: an Exec in that window fails
  (`no live worker`, exit 125) instead of waiting; a redo at once is refused `not_running` until
  the host next reports the worker running. The Exec is fixed (rossoctl/moca#1471): the relay's
  `no live worker` refusal routes nothing, so `mocactl` sends such an Exec once more after a fresh
  mint, which waits for the worker to be attached. The redo's refusal stands: an admin asks again.
- An Exec sent in the relay's detection window (the first 20 s after a crash) reaches the dead
  worker and fails (`worker disconnected; the command may have partly run`) instead of waiting for
  the takeover. Not fixed: with no "started" frame on the wire, nothing tells an Exec the worker
  never took from one it ran, so a retry could run a command twice (rossoctl/moca#1480 proposes an
  `accepted` frame).
- A fenced worker on the old host is restarted by systemd (`Restart=on-failure`) and keeps
  re-attaching, refused, until someone stops it: the agent does not stop a worker whose build
  another host now owns. Fixed (rossoctl/moca#1471, API 1.70.0): the wanted answer lists in `stop`
  a build a host runs whose ownership record names another host, even while its worker id has a
  live sandbox (the owner's).
- The agent's drain sweep stops a worker that is fencing (see 2); with #1461 the fence completes
  all the same. Fixed (rossoctl/moca#1471): a fencing worker answers `DELETE /drain` with
  `{"undone":false,"state":"fencing"}`, and neither the sweep nor an undrain stops it.
- A spread of 8 creates over two replicas once went 8 and 0 (the hash of 8 random ids; both members
  active): eight creates are too few to judge a spread.

**Not tested here:** a real power cut (a VM kill drops the host's page cache as a power cut does,
but not its disk controller's); a multi-node Ceph; egress credentials (off on the rig, so the
moved-egress lookup of API 1.68.0 rests on its unit tests).

## 10. Rollout

1. Experiments (§9).
2. Worker: bind-mount path, attach-before-write rule, self-fence. Inert with `SBX_SHARED` unset.
3. Control plane and host agent: distribution copy, held builds, tokens for holders, ownership record
   and epoch (maintained with failover off too: the wanted-state pass writes `{host, epoch: 0}` for
   any placed build without a record, which is also the backfill for builds already placed, §6.2),
   relay epoch check behind the relay's `SH_FAILOVER`. Plan 2 built the record, the epoch claim and
   the relay's check. **Built (plan 3):** the distribution copy, the probe restore, tokens for
   assigned holders and placement's pin to the owner, else the builder (§5, §6.2). Clean ownership
   moves are plan 4's (item 4): until one, a copy is a standby that placement does not use.
4. Failover: orphan detection, `T_fence`, `503 host_unavailable`, `host_moved` lease end, drain.
   **Built (plan 4): crash takeover**: the hosts' fence reports kept in Redis, the orphan mark and
   the sweep's move after `T_fence` (§6.4), the relay's 60 s live-lost drop (§6.2), the
   `503 host_unavailable` answer and readiness reason, and the `host_moved` lease end (§7), all
   behind the control plane's `SH_FAILOVER`; API 1.65.0. **Built (plan 4b): the safety gaps**: the
   relay-to-worker liveness frame and `SH_RELAY_LIVENESS` (off by default), the freeze watch and
   `freezeS`, the fence's two exits (75, 76) and the worker's cut of the shared mount, the host's
   recovery unit, start gate and `sharedRoot` report, and a `stale` or `unreachable` host counted
   lost, with targets that report `ok` (§6.3, §6.4, §6.7); API 1.66.0. It closes §6.4's two open
   risks, with the residual and the limit stated there. Its upgrade order is in §6.4: the host
   bundle, then the control plane, and the relay before any `SH_RELAY_LIVENESS=1`. **Built (plan 4c):
   the operations half**: the maintenance drain and its one-step ownership release (§6.2, §6.5), the
   draining `503 host_unavailable` (§6.4), the `host_drained` lease end and its "every file is kept"
   notice (§7), the operator view (`GET /v1/admin/failover`, `mocactl sbx admin failover`, with
   `drain` and `undrain`), `mocactl`'s waits on create and activate, and the host's stopped-worker
   watch, whose `stopWatchS` joins `T_fence` (§6.4); API 1.67.0. Its upgrade order is in §6.4: the
   host bundle (every shared worker stopped, then started on the new binary), then the control
   plane. **Later, recorded:** a host draining itself (an agent-side drain for an OS-upgrade
   script); a drain that copies a build no target holds yet, then releases it; `mocactl` retrying at
   `until` rather than at `until` plus 30 (§1.2's open decision); shortening the wait on a host's `stale` report;
   §9 item 2's frozen-client run, which decides whether the 220 s target's `T_ceph` can be
   `session_timeout`; catching a hypervisor pause the guest clock hides; `SH_RELAY_LIVENESS` on by
   default; the fence's close and `syncfs` under one bound (`T_flush`); the relay answering
   `host_unavailable` on an Exec; §9 item 1's 16 GiB-memfile case.
   **Upgrade order: the relay first, enforced by the worker.** In a mixed fleet an old relay would
   ignore the epoch and admit a stale attach. A gate that counts relays can't see an old one: an
   idle relay writes nothing (presence is per sandbox, `putPresence`, `relay.ts:469`), and an old
   relay never writes any new record, so "no live record lacks the marker" is vacuously true for
   it. Presence `capabilities` can't attest it either: they are the worker's `Hello.capabilities`
   as sent (`relay.ts:600`). So the proof travels in the attach itself. A relay with the epoch check
   answers an accepted Hello with a new `ServerFrame` message (a `welcome` carrying
   `epoch_checked: true`; today the relay sends nothing back on accept, `sandbox.proto:57`), only
   while its own `SH_FAILOVER` is on, and only to a worker whose Hello advertises it (a new
   capability, as `sbx:lease-hints-v1` gates the hint frame), so old workers never see it. A
   worker with `SBX_SHARED` set serves nothing and touches no shared state until it has that
   welcome (§6.3's attach-before-write rule). From an old relay it never comes: a worker with no
   welcome within `SH_WELCOME_SECONDS` (10 s) of its Hello ends the stream, logs it, and re-dials
   with its usual backoff, in the same process. It does not exit: it has written nothing shared, so
   there is nothing to fence, and exiting would only spend systemd's restart budget. A welcome with
   `epoch_checked: false` is handled the same way. Only new workers can reach the shared workspaces (the layout
   is new), so every possible writer demands the welcome, and an old relay fails closed on its own,
   with no enumeration of relays. A worker upgraded before its relay loses availability, not
   safety. The control plane's `SH_FAILOVER` is then an operator switch, not the safety gate. `503 host_unavailable` and the `host_moved` lease end are client-visible: they are in the OpenAPI
   contract and the CHANGELOG at 1.65.0, additive under change-policy decision 5. After upgrading
   `microvm-worker`, restart the workers before turning failover on: the agent reports the terms of
   the binary on disk.
5. A deployment already on CephFS: set `SBX_SHARED` to a directory on the CephFS volume, move snapshots and jails back to local
   `/srv/sbx`. Existing workspaces already live on the same CephFS volume, so moving them into the
   shared tree is a rename, not a copy.
6. Default template: replace the per-host default workers with a replica set of store builds (one
   copied build until v0.16, which put every default VM on one host: it is N, §5). Existing default
   sandboxes' records name the old workers; they are rewritten to the replica's once, after their
   workspaces moved. **Built (plan 5): the replica set (§5), anti-affinity (§6.4), the one-build
   move (§6.5), the egress fix (§6.4), the clear of a sticky `incompatible` (§5) and the
   migration**, API 1.68.0:
   - **The migration record.** `POST /v1/admin/migrations` `{worker, to?, host?, graceSeconds?}`
     (any admin, or the installer bearer; `mocactl sbx admin migrate WORKER --yes [--wait]`, with
     `--to BUILD`, `--host HOST` and `--grace S`) migrates one declared template's worker, on one
     host, to a store build on that host. It is kept in the template store's `migrations.json`, one
     writer, each change a `migration` provenance record on the old template's stream (a new record
     kind). Its states: `draining`, `moved`, `done`, or `failed`; an undo's `undoing`, `undone`.
     Each start and each undo is a new `attempt`, which every report names. It is not behind
     `SH_FAILOVER`: it needs worker tokens, not failover. The start is refused
     `409 migration_refused` with a reason unless: the worker is declared (`not_declared`) and runs
     on exactly one host heard within 60 s (`not_running`, `runs_elsewhere`; `host` names a stopped
     one's); that host is heard (`host_silent`), says `limits.migrate` (`agent_too_old`), is shared
     (`not_shared`) and does not drain (`draining`); no other migration of the host is open
     (`host_busy`; one at a time keeps the window and the rollback simple); worker tokens are on
     (`worker_tokens_off`); the target (`to`, else the kept-active replica of the worker's
     template, else of `default`, whose record names that host, the tagged set first: `no_target`)
     is host-managed, its record names the host (`target_not_here`), the host holds it
     (`target_not_held`), a relay of this release epoch-checked an attach of it (`relay_unchecked`:
     staging gives every replica that attach before any sandbox exists), and no move is asked of it
     (`draining`); and the old build is still registered (`retired`). A `failed` or `undone`
     migration is replaced by a new start (`open`, `done` otherwise).
   - **While it is open,** every mint, create and activation of a record on the old worker, a
     create that resolves to its build, and a create on the target answer `503 host_unavailable`
     with `migrating: true` and `until` (its since, plus its grace, plus `MIGRATE_CLOSE_S`, 180 s),
     Retry-After 5, and past `until` `stuck: migration_overdue` with Retry-After 30. The answer comes
     first, from the control plane's own record, with no Redis read. The session and turn exchanges
     answer the same for a session on the migrating build; the data plane passes an interactive
     turn's 503 through and hands a queued turn's refused claim back without charging an attempt,
     for up to 2 hours. A drain of the host is refused `migration_refused`, a move of the target
     `move_refused`, both `migration_open`, and the create's choice skips the target while another
     member serves.
   - **The host.** The wanted answer lists `migrate` entries, at most one per host: `{worker,
toWorker, toBuild, ownerEpoch, graceSeconds, since, attempt, state, undo, keys?, outcome?}`. The old
     worker is in no other list, and while a migration names it (or an undo names its target) the
     agent's start loop, preemption, lost-drain sweep and reinstall skip it. The agent, under
     `$SBX_SRV/.migrate.lock`, drains the old worker over its control socket (plan 4c's drain,
     unshared; a worker with no `/drain` is `migrate_failed worker_too_old`, its unit untouched),
     stops and disables it, checks the stop as a drain's, and reports `migrate_drained`. Then, in
     the `--once` unit only (a copy can outlast the wanted unit's 5 minutes): the stop checked
     again (inactive, empty cgroups, the same InvocationID), the prechecks, the shared root's gate
     open, the keys listed into `$SBX_SRV/migrate/<old id>.keys`, the move, within
     `SBX_AGENT_MIGRATE_BUDGET_S` (the rest at the next run), and `migrated {keys, openLeases}`.
     The replica's worker is never restarted for a moved lease left open: it may serve other
     sandboxes (below), and it ends such a lease's open record at the key's first Exec,
     `worker_restart`, as its own start would (§7).
   - **The prechecks**, before any file moves, each a `migrate_failed` with the old worker started
     again: `no_root` (either env file or workspace root missing), `vmm_differs` (`SH_VMM`),
     `idle_shorter` (the replica's `SH_WORKSPACE_IDLE` shorter than the old one's: its start sweep
     would reclaim moved workspaces the old worker kept), and `image_too_large` (on Firecracker,
     the old `SH_WORKSPACE_IMAGE_MB` or its largest image above the replica snapshot's workspace
     drive, which no image larger than it mounts in). A move that fails is
     `move_failed: <code>` (`verify`, `no_space`, `conflict`, `io`), a stop that is not clean
     `unit_failed: ...`.
   - **The move script**, `deploy/sbx/migrate-workspaces.sh` (`sbx-migrate-workspaces.sh`,
     installed with the agent): each key's directory and `.lease-state/<key>.json`, never the
     root's own markers. A rename when both roots are on one mount (judged by a probe directory's
     device and inode: `mv` copies silently across mounts); otherwise a verified copy: the room
     checked (the keys' `du -sk` plus `SBX_MIGRATE_RESERVE_KB`; a rename is never checked),
     `cp -a --sparse=always` to `.migrating-<key>`, synced, the copy's listing (each entry's mtime,
     type, mode, path, size and link target) and every file's sha256 compared with the source's,
     renamed into place, and only then the source removed. Mtimes are kept, for the replica's start
     sweep. A journal line per step, written and synced before it, so a killed run resumes forward,
     and `--back` reverses a key from any step; with no line the files decide, and a key on both
     sides is a `conflict`, never guessed. The gate is read before each key: closed, the run stops
     (exit 75) and a later one resumes. Live on CephFS in §9.6.
   - **The records follow the files.** `migrated` is taken only for the open attempt (`not_open`;
     `superseded` for a replaced one), with the target still registered and its record still naming
     the host at the epoch the migration began with (`stale`), and the host fresh (`host_silent`);
     the change to `moved` is made under the store's lock, and decides. Then each record, live or
     retained, that names the old worker is rewritten in one script: `template`, `worker` and
     `buildId` set to the target's only while it still names the old worker. The 503 ends for each
     record as it is rewritten; a rewrite cut short resumes at the next report or the control
     plane's start; then `done`. Sessions pinned to the old build are repinned in one script each,
     the build index with them: of the same template, those whose key moved; for a fold, every
     session of the old template, by the index and a bounded scan. The set is fixed once, as the
     migration's `sessions`. Each one's data-plane affinity (`sh:sandbox:affinity:<id>`) follows
     too, from the old worker to the target's (an entry naming another sandbox is left), so its
     next turn goes where its files are, with no wait for the stopped old worker and no workspace
     reset; an undo moves it back, since a session pinned back to an `imported:` build selects by
     template alone and would otherwise follow its affinity to the still-attached replica. Any failure before `migrated` is the agent's rollback (the keys moved
     back, the old unit enabled and started, `migrate_failed`), and `failed` ends the 503 at once.
     Once the agent has sent `migrated` it never rolls back because the entry left: it sends it
     again and follows the answer (200 keeps the files; `stale`, `host_silent` or `not_open` moves
     them back; after `superseded` the newer attempt takes the files over). A `done` entry stays
     listed until the agent's `migrate_ack`. `POST /v1/admin/migrations/{worker}/cancel` ends one
     before `moved`; `POST /v1/admin/migrations/{worker}/abandon` ends one whose host was lost for
     good (silent past HOST_SILENT_S) without its agent: a migration `failed`, an undo `done` and
     acknowledged, the records left as they are, and the keys an admin found moved back (by their
     mark) recorded with it. A host that comes back after all rolls back (a migration) or forward
     (an undo), which the records then match.
   - **The fold.** A per-host template such as `default-w2` is folded into `default`: its worker's
     default target is a replica of `default`, and its records' and sessions' template is rewritten
     to `default`. Until its build is retired, a create that names a done migration's old build (a
     bare `default` before the flip, `default@<imported build>`, `default-w2`) goes to the target's
     replica set.
   - **The undo** of a done migration, until its old build is retired:
     `POST /v1/admin/migrations/{worker}/undo` sets `undoing` at the target's current epoch,
     answers the 503 for every record on the target's worker (sandboxes made there since included),
     and lists `migrate` with `undo: true` and the key list. The agent drains the replica's worker
     (4c's checks), moves exactly those keys back, reports `migrated {undo: true}`, and on its 200
     enables and starts the old unit; the replica starts again after. The records are rewritten
     back by key and the sessions by the stored set; sandboxes made on the replica since stay
     there. An undo that ends early (cancelled, failed or refused) is listed `done` with
     `outcome: undo_ended`, which the agent rolls forward (the keys back into the replica's root,
     the old unit kept stopped), and its keys answer 503 until its `migrate_ack`. `--back` leaves
     `.moved-<key>` (the time) in the root each key left, and that root's worker refuses an Exec or
     a lease-mode change for the key, retryably (`worker_stopping: workspace moved:`), while the mark
     is younger than a token's longest life and a leeway (3720 s), since a token minted before the
     undo still routes there. A forward move removes the mark once the key is whole in place; the
     worker's start and the agent's `--once` runs drop expired ones. The undo moves keys out of the
     target's root only while the target's ownership record, as the wanted entry carries it
     (`toOwner`), names the host at the epoch the undo began with: after a crash takeover the other
     host's worker serves that root, so the keys stay where the records point and the undo ends
     `stale`. Its roll-forward puts back only keys that went back (their mark still there, or a
     move back in the journal), so a worker serving the root refuses each until it is in place,
     and never stops the target.
   - **The order** (plan 5 D9): (1) per host: plans 1 to 4c deployed, `SBX_SHARED` on its own
     directory of the shared storage (item 5), one egress CA across the hosts,
     `SBX_AGENT_INSTALL=1`, `SH_WORKER_TOKENS=1`, this release's `microvm-worker` on every default
     host before the replica set is built (it serves `/drain` unshared and refuses a moved key,
     advertising `sbx:moved-marks-v1`; an undo onto a replica whose worker does not is refused
     `target_too_old`), and the old workers restarted on it (never reinstalled); (2) this release's host bundle on every
     host (`limits.migrate`, the move script, the install refusal below); (3) its control plane (the
     relay does not change); (4) the replica set, built, copied and staged, each replica attached
     once, while creates still resolve to the old build; (5) the migrations, one old worker at a
     time, those the `default` tag does not name first, then the tagged one, old and new side by
     side throughout; (6) the flip, `templates tag default default --build <replica 0>`, after which
     a bare `default` spreads; (7) the retirement. Migrations come before the flip so that creates
     of `default` wait only during the tagged worker's own migration. A replica can carry other
     sandboxes before the flip all the same, through the redirect of a done migration's old build
     to the replica set (and a `default@<replica>` pin), so no migration step restarts or stops a
     serving replica: an undo drains it through the maintenance drain (§6.5) first. A new agent with an older control plane is never
     asked to migrate; a new control plane refuses an older agent `agent_too_old`; an older worker
     answers `/drain` 404 (`worker_too_old`, nothing moved).
   - **The retirement**, the point of no return. Retire the old builds in the control plane
     (`templates retire default --build <imported build>`, `templates retire default-w2`): refused
     `409 build_in_use` `migration_open` while the worker's migration is open or its `done` not yet
     acknowledged, or while the build is an open migration's target, and `migration_not_done` once
     its migration failed or was undone. From then a start or an undo is refused `retired`, and a
     create that names the old build is `410 template_retired`, naming `default`. Then
     `template-register.sh --retire-migrated <worker>` marks the declared entry `retired: true` and
     drops the worker from `SBX_WORKERS` and `SBX_EGRESS_HOSTS` (refused until the cluster shows
     the migration done and acknowledged, the build retired, and no live sandbox on the worker);
     `setup.sh` revokes the worker's relay token, the entry staying declared, so no worker token is
     ever issued for it; and `install-host.sh --uninstall <worker>` removes the old unit. A
     `retired: true` entry needs the template store, may not be in `SH_EGRESS_HOSTS`, and is left
     out of discovery unless its id still has a registered build.
   - **A static worker on a shared host.** `install-host.sh` refuses a static-token worker (an
     operator bundle's `SANDBOX_TOKEN`) with `SBX_SHARED` set: it would never get an epoch-checked
     welcome, so never serve. Install it without `SBX_SHARED`, or as a store build.
   - **Rollback.** A control plane rolled back to plan 4c's image is safe only once every
     migration is done and acknowledged, the flip made and the per-host templates retired (else
     undo first): an older control plane neither answers the 503 nor rewrites records, nor sends a
     create on a done migration's old build to the replica set, so a bare `default` before the
     flip, or `default-w2`, would resolve to the stopped old worker. To roll back the
     replica set itself: undo each migration (with `default` tagged back to the old build before
     the tagged worker's undo), then retire the newer set, which a tag on the older build leaves
     staged, so running, until it is retired. Rejected (plan 5 D10): a snapshot of the records and
     workspaces to restore, a second copy of every workspace whose restore undoes users' writes.
   - **Known limits:**
     - the side-by-side cut: where a host's old worker tree is on the same mount as `SBX_SHARED`, a
       4b cut of that mount takes the old static workers' files away too; they are neither gated
       nor watched, and need a restart after the recovery. Keep the window short;
     - a long copy passes `until` and reads `migration_overdue` while it is still moving keys: the
       503 holds (Retry-After 30), and it is not a failure;
     - on CephFS the copy's room check over-asks for sparse images (§9.6): it fails safe;
     - a replica claimed and never reported (its host died mid-build) stays `building`, as any
       build: nothing reclaims a stale claim;
     - after a control-plane restart, a replica whose host has not reported yet (or is silent past
       60 s) gets no new creates until it reports, and a create with `replicas.hosts` is refused
       until those hosts report; existing sandboxes are unaffected;
     - a queued turn on a migrating session resumes up to about 90 s after the migration ends (its
       re-claim interval), and a fold scans every session key once;
     - a declared worker whose migration failed or was undone cannot be retired
       (`migration_not_done`) until it is migrated again; `setup.sh` refuses to retire the last
       declared template ("serves no template");
     - a revoked worker token refuses new attaches only, once the relay's token directory has the
       change (the kubelet's Secret sync, up to a minute or two); an existing attach is not cut,
       and the old unit is already stopped and disabled. On the combined profile without
       `SH_WORKER_TOKENS=1`, a retired worker id may still be admitted by `SH_RELAY_TOKEN`.

## 11. Scope — explicitly not building

- Live migration of a running VM, and moving a lease or process VM as it is.
- Ceph client eviction by moca (decided against: no Ceph admin credentials).
- Shared golden snapshots or shared jails.
- Running one build on several hosts at once (more capacity per template). Ownership stays single-host;
  a replica set is N builds, each owned by one host (§5).
- Failover for the container tier.
- Failover for workers that attach with a static relay token: a declared template's worker that was
  not migrated (§6.2, §10 item 6). Nothing static is left on a deployment whose declared workers
  are all migrated.
- Automatic rebalance of a co-located replica set: an admin's one-build move restores a spread
  (§6.5).

## 12. ADR

[ADR-0054](../adrs/0054-sbx-host-failover-shared-workspaces.md), Accepted, records: workspaces
shared, templates copied; per-build ownership with an epoch and fence-by-waiting instead of Ceph
eviction; fsync before an exec is reported done; the change to self-serve spec §3.2 (tokens for every
holder, not only the builder). Its v0.14 note records plan 4b: a fence with storage in doubt
force-unmounts the shared root, the host recovers it, and a host's own `stale`, `unreachable` or `recovering`
report starts a takeover. Its v0.15 note records plan 4c: a drain releases ownership with an
epoch-checked move on the host's attested stop, with no fence wait, and the host watches for a
stopped shared worker and cuts the mount under it, which closes v0.14's known limit. Its v0.16 note
records plan 5: the default template is a replica set of store builds kept apart by a preference on
every move, migrated from the per-host static workers by a per-worker drain and move with the
records rewritten after the files, and a moved build's owner gets its egress credentials. Its
2026-12-29 note (spec v0.17) records the release gate (§9.7): every acceptance passed with the two
fixes it found (#1459, #1461), and the ADR is Accepted.

## 13. Calls made in this design (for review)

- **Eager copy** of every build to every eligible host at registration, not on demand (§5). Measured
  at about 300 MiB/s; it costs about 70 s and about 20 GiB of disk per host for a 16 GiB build (§9.2).
- **Ownership is per build**, not per workspace: a build runs on one host, so one record covers all
  of its sandboxes (§6.2). It is part of placement; the epoch bumps only on a change of host.
- **A move and an attach can't interleave**: both serialize on the per-build ownership key, which
  carries a bounded `live` marker (`SH_OWNER_LIVE_SECONDS`); within one relay, a higher-epoch attach displaces a lapsed session under the
  identity guard (§6.2).
- **The worker enforces the relay upgrade**: it serves nothing on shared storage without the
  relay's `welcome` (§10 item 4).
- **Workers also self-fence on storage loss** (shared-root probe), so relay-yes/CephFS-no takes over (§6.3).
- **A worker crash on a healthy host restarts locally**; only an unreachable host fails over (§6.4).
- **The default template as a replica set of one template**, N chosen by the admin, each built on
  its own host and kept apart by a preference on every move, to keep today's spread (§5, §6.4).
- **A tagged or staged replica set is always wanted**, with no lease, as today's default workers
  always run (§5).
- **A create chooses a member by a hash of the sandbox id**, among those it would not refuse,
  `active` first (§5).
- **Restoring the spread is an admin's one-build move**, a drain of one worker, not automatic
  (§6.5, v0.16).
- **A migration per old worker, one per host at a time; its records are rewritten only after its
  files moved**, and the agent never rolls back files the records follow (§10 item 6, v0.16).
- **A moved build's owner gets its egress credentials**, and the host it moved from no longer does
  (§6.4, v0.16).
- **A torn file in the interrupted exec is accepted**; the filesystem is consistent (§1.2).
- **The epoch is checked by the relay at attach** rather than by the worker on each write (§6.2).
- **`T_self` = 60 s**, well inside `T_fence` (§6.3).
- **Takeover target 220 s (190 s before v0.13 counted `T_fsync`; 195 s with the liveness frame required), default 336 s (330 s before v0.14 counted `T_freeze`)** until a frozen-client run confirms the target (§6.4).
- **The worker cuts the shared mount** on storage in doubt (`umount2(MNT_FORCE)`, exit 76), rather than the host agent alone, whose chain from the worker's exit has an unbounded latency; the host still recovers the mount, in its own namespace (§6.7, v0.14).
- **A frozen fence does not flush**: every result was fsynced before it was reported, so a flush would only delay the cut (§6.4, v0.14).
- **The liveness frame is claimed only when required**: `-fence-times` reports `detectS` 15 only for a worker that refuses a relay without frames, since what a worker enforces, not what it last saw, bounds the wait (§6.4, v0.14).
- **A `stale`, `unreachable` or `recovering` report starts the clock but does not shorten it**: the full `T_fence` still runs from `orphanAt` (§6.4, v0.14; `recovering` since API 1.69.0).
- **No device-number check on a fresh mount**: the probe decides, since a freed number is reused (§6.7, §9.4).
- **`T_fsync` = 30 s**, below `session_timeout`; exceeding it fails the exec and fences the worker (§6.7).
- **`503 host_unavailable` with `Retry-After`** while a sandbox waits, and a new lease end reason
  `host_moved` (§6.4, §7).
- **A drain never stops a worker it cannot move**: it holds the build running where it is, with its
  reason in the operator view (§6.5, v0.15).
- **The drain's release is one epoch-checked step on the host's attested stop**, with no `T_fence`
  and no `releasedAt` mark; only a drain releases ownership (§6.2, §6.5, v0.15).
- **The relay does not change for a drain**: the worker refuses new work and the mint stops issuing
  (§6.5, v0.15).
- **The drain is a host setting in `hosts.json`**, beside the narrowing: any admin drains, a
  settings admin undrains (§6.5, v0.15).
- **The stopped-worker watch acts at 10 s** of a stop, from the host's own mount namespace, and its
  bound joins `T_fence` as a maximum with `T_flush`, not a sum; a shared host without it keeps
  failover off everywhere (§6.4, v0.15).
- **The default template is migrated last**, with an undo until its old builds are retired, the
  point of no return (§10 item 6).
- **Fsync before an exec is reported done** (§6.6), on the measured cost.
- **Bind mount** for `workspace.img` rather than another way into the jail (§3); the builder may pick
  another mechanism that crosses filesystems and keeps one inode.
