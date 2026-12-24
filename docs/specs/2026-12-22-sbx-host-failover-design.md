# SBX0 — A sandbox survives the loss of its host — Design

Version: 0.13 — December 24, 2026
Status: Draft, for review. Plans 1–4 are built: the worker (plan 1, rossoctl/moca#1443, measured in
§9.3), the ownership record and the relay's epoch check (plan 2, §6.2), the distribution copy, the
probe restore, tokens for assigned holders and placement's pin to the owner (plan 3, §5, §6.2), and
crash takeover (plan 4, §6.4, §7). Plan 4b is next: the maintenance drain (§6.5), the relay-to-worker
liveness frame (§6.4) and the agent's mount recovery (§6.7).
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
  private to it, so a lost host still strands its sandboxes. The default template runs as one
  operator-installed worker per host (`<default>_1`, `<default>_2`), so a default sandbox is pinned
  to a host by its worker name.

### 1.2 Acceptance

1. **Crash.** Host A is powered off while a user's per-Exec sandbox of a store build is idle
   (static-token workers, including the default template until §10 item 6, are out of scope, §11). Within 7 minutes 30 seconds at the default `T_fence`,
   the user's next `exec` runs on host B and sees every file written by the last exec that finished
   on A. The budget: up to 30 s for the relay to declare the worker dead (`RELAY_KEEPALIVE` 20 s +
   10 s, §6.4 step 1), then `T_fence` (330 s, §6.4), then the ownership move (up to one wanted-state
   pass, 15 s, `deploy/sbx/sbx-host-agent-wanted.timer`), leaving about 75 s for worker start,
   attach, a cold restore and the exec. At the 190 s target the same steps take 235 s, and the bound
   would be 4 minutes 30 seconds, leaving about 35 s. As built (v0.13) the clock starts later and
   the target is 220 s (§6.4): the orphan is first seen once the owner's agent has been silent for
   60 s and at the next 15 s sweep, so `orphanAt` comes up to about 75 s after the power-off; the
   move lands at the sweep after `orphanAt + T_fence`, up to 15 s later, and the new host's wanted
   pass follows. At the default that is about 435 s before the new host starts the worker, leaving
   about 15 s of the 7 minutes 30 seconds.

   **Open decision (for the operator and the maintainer): acceptance 1 is at risk as built.** The
   15 s left at the 330 s default does not count the client: `mocactl` sleeps the Retry-After,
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
   including when its link comes back.
4. **Maintenance.** The operator drains A. Each of A's sandboxes moves to B with no wait beyond a
   cold restore; no exec that started before the drain is lost (it finishes, or the drain waits for
   it up to a bound and then fails it).
5. **Lease and process mode.** A sandbox in lease mode on A runs per-Exec on B after the move and
   the user is told the session was reset (§7). After a drain every file is kept. After a crash,
   files are kept as of the lease's last end, or the guest's own writeback (§6.6).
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
| Crash takeover time            | About 220 s target, 330 s default until a frozen-client run confirms the target (§6.4)                                                                           |
| Maintenance takeover time      | One cold restore: an explicit drain releases ownership (§6.5)                                                                                                    |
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
  first-use lease, Retry-After) is judged by its pin too, never by a copy elsewhere.
- **When to copy**: eagerly, when the build is registered (published), to every eligible host
  (calls, §13). Lazy copying would put a multi-GiB copy (the `memfile` is the guest's RAM) inside the
  takeover window.
- **Restore compatibility**: a snapshot restores only on a host with the same CPU model, KVM and
  Firecracker/CH version. The probe restore above proves it on the copying host before the build is
  held there. A host whose probe says `incompatible` is never assigned that build's copy again and
  never issued its token, so placement never moves the build there. Failover for egress builds
  needs one egress CA across the deployment's hosts: each host otherwise has its own
  (`install-host.sh` generates one per host), and every copy of an egress build is `incompatible`.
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
- **Default template**: becomes N ordinary builds (N = the number of hosts it spreads over today),
  each copied everywhere and each with its own host-independent worker id, in place of the per-host
  `<default>_1`/`<default>_2`. Placement keeps them on different hosts while it can; create assigns a
  new default sandbox to one of them as today's operator config does. The spread is kept, and each
  copy can fail over on its own. Its migration is the last phase (§10).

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
agent; they release or keep ownership as placement decides, and none of them is an orphan (§6.4).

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
next sweep marks it afresh. Nothing is written on any answer but `moved`. A record that does not
parse costs only its own build: the read of all records names it as malformed, and it is pinned to
its builder and never marked.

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
`main.ts:740`: the default template's per-host workers and every declared template) carry no epoch
and stay on today's path, pinned to their host (§11). The default template joins failover when it
becomes copied builds (§10 item 6).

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

| Failure                            | What stops host A writing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A is dead, or lost CephFS          | **Ceph.** A's session becomes **evictable** at `session_timeout` (60 s); that is not a deadline by which it is gone (the MDS still listed it `open` at about 104 s). The MDS evicts A when another client wants caps A holds, and on its own timer otherwise, and with `mds_session_blocklist_on_timeout` (default on) blocklists it. A's later writeback is refused. An idle stale session is auto-closed at `session_autoclose` (300 s) anyway. Measured (§9.1): evicted at about 60 s with B contending from the start, within 1–3 s of B's open when B arrived at about 104 s, and at 109 s with no contention |
| A lost the relay, still has CephFS | **Worker self-fence**: a worker that has had no relay connection for `T_self` kills its VMs and closes its workspace files (flushes), and serves nothing until it re-attaches with a current epoch. Ceph would not stop it: two live clients may write one file at once (§9.1)                                                                                                                                                                                                                                                                                                                                     |
| A lost CephFS, still has the relay | **Ceph**, as in the first row, plus **worker self-fence on storage loss**: a worker whose shared root fails a probe (a bounded stat or small write under `SBX_SHARED`), or whose fsync exceeds its bound (§6.7), detaches from the relay and stops. Its detach starts the orphan clock, and the host agent reports the stale mount. Without this the worker stays attached and nothing triggers a takeover                                                                                                                                                                                                         |

**A worker never writes shared state before it has attached** (attached meaning accepted with the
relay's `welcome`, §10 item 4). Today a worker ends open leases at
start (the `LeaseEndWorkerRestart` end, `lease_event.go:338-348`), which writes `.lease-state` on the shared root. That step moves to
after a successful attach (with a current epoch). The same holds for the worker's idle workspace
reclaim (`SH_WORKSPACE_IDLE`): it runs only in a worker that has adopted the shared root, so only
for a build this host owns. The host janitor (`deploy/sbx/janitor.sh`) never attaches and so never
sees a `welcome`; on a shared root it frees nothing and leaves reclaim to the owning worker. It
ships with the worker change (§10 item 2).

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
   systemd, as today, and is no orphan: a live, healthy agent cancels the clock. (The agent's report
   of a stale shared root, §6.7, is plan 4b's.)
3. It waits `T_fence` from the moment it first saw the orphan:
   `T_fence ≥ max(T_ceph, T_detect + T_fsync + T_self + T_flush) + margin`.
   `T_ceph` is `session_timeout` (60 s by default) if eviction on contention holds. Measured
   (§9.1): the first experiment evicted at about `session_timeout` with a peer waiting from the
   start, and in three repeat runs a contending open evicted the partitioned client within 1–3 s.
   The latter is the case takeover meets, since B's first access comes at `T_fence`.
   - `T_detect` is how much later than the relay the worker can notice the stream is dead. The relay
     sends the worker no periodic frame, so the worker learns it only from its own gRPC keepalive
     (30 s + 10 s, `remote-worker/internal/session/dial.go`): up to 40 s. `T_self` runs from the
     worker's notice, not the relay's detach.
   - `T_fsync` (v0.13) is in the sum because the self-fence timer starts only once the worker's
     `Serve` has returned, and `Serve` first waits for the Execs in flight, whose end-of-Exec fsync
     is bounded by `T_fsync` (§6.7). A host that keeps CephFS but loses the relay can so write for
     `T_detect + T_fsync` before `T_self` even starts.
   - `T_flush` is how long the fence can still write once it starts: it kills every VM at once,
     then bounds the pool's close and a `syncfs` of the shared root by 30 s each (`fenceCloseBound`),
     so up to 60 s.

   That gives `max(60, 40 + 30 + 60 + 60) + 30 = 220 s`, the **target** (190 s before v0.13, which
   left `T_fsync` out). Until a frozen client (not only a partitioned one) confirms `T_ceph`, it is
   `session_autoclose` (300 s), giving the **default** `max(300, 190) + 30 = 330 s`, which is what
   plan 4 builds (`T_ceph` = the largest reported `session_autoclose`). The 300 s is a loose bound:
   an uncontended partitioned client was evicted at 109 s. Two levers bring the target back toward
   100 s, both for later plans: a relay-to-worker liveness frame (`T_detect` falls to the frame
   interval; plan 4b), and running the fence's close and `syncfs` together under a shorter bound
   (`T_flush`).

4. It moves ownership to another host that holds the build (`epoch + 1`), and that host's agent
   starts the worker (the existing wanted-state install).
5. The worker attaches with the new epoch, ends any open leases on its sandboxes (`host_moved`,
   §7), and serves.

**As built (plan 4): when the clock starts.** The control plane can't see when a worker detached,
since a relay teardown looks the same for every cause. So a sweep (`failover.ts`, every 15 s on
each replica, only with `SH_FAILOVER=1`) marks the build when it first observes the orphan
condition, writing `orphanAt` on the ownership record (`markOrphan`, §6.2). The condition is: the
owner's stored report says `shared` (it runs with `SBX_SHARED`), its last inventory, the later of
the stored time and this replica's in-memory one, is over 60 s old (`HOST_SILENT_S`), and the
record's live marker is absent or at least `SH_OWNER_LIVE_SECONDS` old. That moment is at or after
the detach, so the argument below (the clock starts no earlier than the relay's detach) still
holds, at the cost of up to one sweep interval more and the 60 s of silence. Every unknown fails
closed:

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
says `shared`, whose stored report is `shared` with a fence block, and that holds the build
(`heldBy`) and either built it or was assigned its copy without an `incompatible` failure, the
worker-token route's rule (§5), so it can be issued the build's token. Ties: fewest running workers,
then the host id. A move is logged with its epoch and the seconds since `orphanAt`, and audited as
`build_moved` (`buildId`, `host`, `fromHost`, `ownerEpoch`).

**A build that can't move** stays orphaned with a reason: the fence's refusal (`no_report`: no host
counts; `incomplete`: a stored report is malformed, or a counted host's lacks its fence block or a
term; `blocklist_off`; `fsync_not_below_timeout`: a host's `T_fsync` is not below its own
`session_timeout`), `relay_too_old`, or `no_failover_target`. `relay_too_old`: nothing on the
build's record shows that the relay that last attached it has the live-lost drop (§6.2). A relay
at this release writes `liveV: 2`, with `liveVAt` equal to its `liveAt`, at every live write; a
record with no `liveV` (one never attached since the upgrade included), or whose `liveAt` an older
relay rewrote past `liveVAt`, fails closed. A lapsed live marker shows the old worker was dropped
only when its relay drops a session whose live writes fail; an older relay keeps it parked and
serving while its Redis is gone. A host counts when its stored report is `shared` or
carries a fence block; a shared host's report without its block reads as unknown terms, never as
none, so a later inventory that lost the block can't erase a larger term reported before.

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

**Why the wait is safe on its own.** Ceph's timeouts run from the MDS's last contact with A. The
control plane's clock runs from its first sighting of the orphan, after the relay detach. Take the
cases in turn. If A stopped as a whole (crash, freeze), the MDS heard from it no later than the
relay did, so a clock that starts at or after the detach ends after Ceph's, and A is blocklisted
before B mounts. B's first access is a second guard: it blocks until A is evicted (§9.1). A frozen
A that thaws later finds itself blocklisted. One that thaws sooner re-attaches with its own epoch
and cancels the orphan. If A kept CephFS longer than the relay, it self-fences `T_self` after it
notices the detach (at most `T_detect` after it) and once its in-flight Execs' fsync has returned
or timed out (`T_fsync`), and stops writing within `T_flush`, all before `T_fence`. If A kept the
relay longer than CephFS, it self-fences on the storage probe and detaches, and the MDS's last
contact came before that. The margin covers clock and probe jitter. It is not what the argument
rests on. Failover needs `mds_session_blocklist_on_timeout` on. A host that reports it off turns
failover off for the whole deployment: no build anywhere moves.

**Open risk: a host that keeps CephFS but loses both the relay and the control plane.** After a
`syncfs` that times out at its `T_flush` bound, the kernel keeps writing the dirty pages back. That
matters only in this partition: A's agent is silent, so the takeover proceeds, and Ceph never
evicts A, since A still talks to the MDS. A's late writeback can then land on a workspace B serves.
The agent's mount recovery (§6.7, plan 4b) addresses it. Until then, do not rely on `SH_FAILOVER`
where that partition is possible.

**Open risk, same partition: a host that froze and thaws into it.** A freezes at `t`; the relay
detaches by `t + 30`, the mark lands near `t + 75` and the move near `t + 405` at the defaults. If A
thaws before its Ceph session is auto-closed (`t + 300` at worst) into a network where the relay and
the control plane are unreachable, it resumes its MDS session, cannot re-attach, and its agent stays
silent. Its worker notices the dead stream only after the thaw, so its self-fence runs to about
notice + `T_fsync` + `T_self` and its flush beyond that: past the move, which the worker side of
`T_fence` does not bound when the notice comes late. "One that thaws sooner re-attaches" above holds
only with its network up. The mitigation is the same as the writeback's: avoid that partition, and
plan 4b (a worker that fences at once when a ticker fires late by more than a bound, i.e. it was
frozen).

**The relay's live-lost drop, with the control plane's failover off.** The drop is armed for every
checked session, so with the relay's `SH_FAILOVER=1` (which `SBX_SHARED` requires) a Redis stall
over 60 s ends every checked attach and its in-flight Execs, and a stall that lasts `T_self` more
fences the shared workers, even where no build can move. That is the safe direction: Redis down
already breaks presence and attaches.

**Upgrade order.** Every relay must run this release (it logs `attach for <id> closed: its ownership
live marker could not be refreshed for 60 s`) before the control plane's `SH_FAILOVER=1`: an older
relay without the drop could keep a worker serving after its marker lapsed. The control plane
enforces it per build with `relay_too_old`, so a build last attached through an older relay waits
for its own host instead of moving.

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
`flushS`), which `microvm-worker -fence-times` prints from the settings and constants the worker
runs with; the agent takes each term's largest over a run with the bundle's worker defaults and one
per installed worker env, and any run that fails leaves all four out. A host that hasn't set all
three Ceph settings, or whose worker terms it couldn't read, turns failover off for the whole
deployment, since `T_fence` is the largest over every host's last report and one unknown term
leaves it unknown: no build anywhere moves, not only that host's.

**The control plane retains each host's last report, in Redis** (v0.13): the hash
`sbx:host-fence`, one field per host holding its last inventory time, `shared` and fence block,
written at every inventory whether failover is on or off. So the orphan wait and its terms survive a
control-plane restart (`HostRegistry` is memory-only). A takeover of A's build uses the largest
value of each term over every counted host's last report, A's included:

    T_fence = max(max sessionAutocloseS, max detectS + max fsyncS + max selfFenceS + max flushS)
              + SH_FAILOVER_MARGIN_SECONDS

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

An operator command (shape left to the builder, alongside the existing host settings) marks a host
draining. For each build it owns: the relay stops routing new execs to its worker, in-flight execs
finish (bounded; then failed), the worker destroys its VMs, closes its workspaces, and **releases**
ownership explicitly. A released build has no fence wait: placement moves it at once. The host
then takes no new builds until undrained.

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
back, even if those Execs were reported done. A drain loses nothing, since it ends the lease and so
fsyncs. A guest `sync` and a host fsync per lease Exec would close this, at a cost on every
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
It doesn't re-attach until the host agent has remounted the shared root and reported it healthy.

**The bound is on the report, not on the syscall.** A blocked `fsync` can't be cancelled from Go: in
uninterruptible I/O (the D state §9.1 saw) it has no timeout, and `SetDeadline` doesn't apply to a
file. So the worker issues the fsync on its own goroutine and waits for whichever comes first: the
fsync's result or the `T_fsync` timer. On the timer it reports the exec failed at once and
self-fences, abandoning the goroutine and the OS thread under it. Whatever that fsync later
returns, including a false success after the mount comes back, is discarded: the exec has already
been reported, and the worker is detached.

**The stuck thread and the restart.** A thread in D state keeps its process from exiting. The
worker therefore exits after fencing, and the host agent recovers the mount with `umount -f`. On
CephFS that aborts the pending requests, so the blocked call returns an error, the thread unblocks
and the process ends. The agent then mounts again, reports the shared root healthy, and only then
lets systemd start the worker again. A blocklisted kernel mount doesn't recover on its own, so this
step is required, not optional. `recover_session=clean` is no substitute: with it, the mount
still refused a fresh open with `EACCES` 20 s after the network returned (§9.1). Measured in the
three runs of §9.1, where the writer **never reached D state** (its late write failed with
`EACCES`): after `umount -f` or `umount -l` (both returned 0), the writer exited within 2 s and a
fresh mount wrote and fsynced normally. That shows unmounting recovers a blocklisted mount, not that
it frees a stuck call.

**Partly verified, and the fallback.** In the three recovery runs the late write failed with
`EACCES` instead of hanging, so `umount -f` was not tested against a call actually stuck in D state
(§9 item 6). If it fails to abort one on some kernel or Ceph release, the worker can't
restart and the mount stays wedged, which would strand every other build on that host too. So the
agent bounds its own recovery: if the worker's process hasn't ended within a bound after
`umount -f`, the agent reports the shared root **stale, needs reboot**. The control plane then
treats the host as lost for all its builds. They fail over as in a crash (§6.4), with this host's
own report saying it can no longer write, and the operator reboots it. Ceph-side eviction isn't
available to moca (§11). The runbook is written from §9 item 6's result, not from this
assumption.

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
processes at level 2. There is no drain yet (plan 4b), so no notice promises every file.

## 8. Settings

| Setting                         | Where                                            | Default             | Meaning                                                                                                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SBX_SHARED`                    | host (`host-agent.env`, and each worker install) | unset (feature off) | Shared root for workspaces and the distribution copy. On the host agent it turns on publishing and copying (§5): the inventory says `limits.shared: true`                                                                                                                                        |
| `SH_FAILOVER`                   | control plane and relay                          | off                 | Control plane: run the failover sweep, which marks and moves orphaned builds (§6.4); needs `SH_WORKER_TOKENS=1`. Relay: enforce the epoch check on signed-token attaches (§6.2), and only then send `welcome` with `epoch_checked: true` (§10 item 4)                                            |
| `SH_OWNER_LIVE_SECONDS`         | control plane                                    | 90                  | How long a relay's live marker (`liveAt`) on the ownership record holds off an orphan mark and a move after its last refresh (§6.2). At least 90, refused below at boot: it must stay above the relay's 60 s live-lost drop (`RELAY_LIVE_LOST_MS`, a constant). The relay only writes the marker |
| `SH_WELCOME_SECONDS`            | worker                                           | 10                  | No `welcome` with `epoch_checked: true` this long after the Hello: end the stream and re-dial (§10 item 4)                                                                                                                                                                                       |
| `SH_COPY_DISK_MARGIN_GB`        | control plane                                    | 10                  | Free disk kept above a host's `diskFloorGb` after a copy and the copies pending there, or the copy isn't assigned (§5)                                                                                                                                                                           |
| `SH_FAILOVER_MARGIN_SECONDS`    | control plane                                    | 30                  | Added to the largest reported fence time                                                                                                                                                                                                                                                         |
| `SBX_CEPH_SESSION_TIMEOUT_S`    | host (`host-agent.env`)                          | unset (no failover) | The CephFS MDS `session_timeout`, as the operator read it (`ceph fs get <fs>`); reported as `sessionTimeoutS`, and `T_fsync` must be below it (§6.4, v0.13)                                                                                                                                      |
| `SBX_CEPH_SESSION_AUTOCLOSE_S`  | host (`host-agent.env`)                          | unset (no failover) | The CephFS MDS `session_autoclose`, likewise; reported as `sessionAutocloseS`, and `T_ceph` is its largest (§6.4, v0.13)                                                                                                                                                                         |
| `SBX_CEPH_BLOCKLIST_ON_TIMEOUT` | host (`host-agent.env`)                          | unset (no failover) | `1` or `0`: `mds_session_blocklist_on_timeout` (`ceph config get mds …`); reported as `blocklistOnTimeout`, and `0` gives no failover (§6.4, v0.13)                                                                                                                                              |
| `SH_WORKER_SELF_FENCE_SECONDS`  | worker (`T_self`)                                | 60                  | No relay for this long: kill VMs, close workspaces                                                                                                                                                                                                                                               |
| `T_detect`                      | worker (constant)                                | 40                  | How long after the relay the worker can notice its stream is dead: its gRPC keepalive, 30 s + 10 s (`remote-worker/internal/session/dial.go`). Not a setting (§6.4)                                                                                                                              |
| `T_flush`                       | worker (constant)                                | 60                  | How long the fence can still write once it starts: the pool close and the `syncfs`, 30 s each (`fenceCloseBound`). Not a setting (§6.4)                                                                                                                                                          |
| `SH_EXEC_FSYNC_SECONDS`         | worker (`T_fsync`)                               | 30                  | Bound on the end-of-exec fsync report (§6.7). **Must stay below the reported `session_timeout`**: the host agent reports both, and one host whose bound is not below it turns failover off for the whole deployment                                                                              |

`T_detect` and `T_flush` are constants of the worker build. The host agent reports them with
`T_self`, `T_fsync` and the Ceph settings (`microvm-worker -fence-times` for the worker's four), and
the control plane computes the worker's side of `T_fence`, `T_detect + T_fsync + T_self + T_flush`,
each term the largest over the hosts' reports. Then `SH_FAILOVER_MARGIN_SECONDS` is added to the
larger of that and `T_ceph`, so a build that shortens either constant shortens the wait only once
its hosts report it. The Ceph settings are the operator's, set per host (spec change v0.13): no
moca component reads them from the cluster.

## 9. Feasibility experiments (before any build)

These need no moca change and decide whether the design holds:

1. **Snapshot portability**: **done for 256 MiB and 2 GiB builds** (§9.2): three snapshots built on two
   hosts restored and ran on a third. **Still open: a 16 GiB-memfile build**, the largest guest the
   self-serve policy allows for `base`. It needs such a build to exist first.
2. **Ceph fencing by waiting**: **done and repeated** (four partitioned runs), results in §9.1.
   Still to run: a frozen client (`SIGSTOP` of a whole VM standing in for a host) rather than a
   partitioned one.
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
   `recover_session=clean`. **Partly done** (§9.1): unmount recovers a blocklisted mount, but the
   writer failed with `EACCES` rather than hanging, so the D-state case is still open. It needs the
   9-minute gap of the first run, or a write issued while A is still partitioned.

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
   behind the control plane's `SH_FAILOVER`; API 1.65.0. **Plan 4b**: the maintenance drain (§6.5),
   the relay-to-worker liveness frame (§6.4) and the agent's mount recovery and stale-root report
   (§6.7), which also closes §6.4's open risk.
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
6. Default template: replace the per-host default workers with one copied build. Existing default
   sandboxes' records name `<default>_1`/`<default>_2`; they are rewritten to the new worker id once,
   with their workspace directories renamed alongside (builder's call how, §13).

## 11. Scope — explicitly not building

- Live migration of a running VM, and moving a lease or process VM as it is.
- Ceph client eviction by moca (decided against: no Ceph admin credentials).
- Shared golden snapshots or shared jails.
- Running one build on several hosts at once (more capacity per template). Ownership stays single-host.
- Failover for the container tier.
- Failover for workers that attach with a static relay token: declared templates, and the default
  template until it becomes copied builds (§6.2, §10 item 6).

## 12. ADR

[ADR-0054](../adrs/0054-sbx-host-failover-shared-workspaces.md), Proposed, records: workspaces
shared, templates copied; per-build ownership with an epoch and fence-by-waiting instead of Ceph
eviction; fsync before an exec is reported done; the change to self-serve spec §3.2 (tokens for every
holder, not only the builder).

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
- **Default template as N copied builds**, kept on different hosts, to keep today's spread (§5).
- **A torn file in the interrupted exec is accepted**; the filesystem is consistent (§1.2).
- **The epoch is checked by the relay at attach** rather than by the worker on each write (§6.2).
- **`T_self` = 60 s**, well inside `T_fence` (§6.3).
- **Takeover target 220 s (190 s before v0.13 counted `T_fsync`), default 330 s** until a frozen-client run confirms the target (§6.4).
- **`T_fsync` = 30 s**, below `session_timeout`; exceeding it fails the exec and fences the worker (§6.7).
- **`503 host_unavailable` with `Retry-After`** while a sandbox waits, and a new lease end reason
  `host_moved` (§6.4, §7).
- **The default template is folded in** as an ordinary copied build, in the last phase (§10).
- **Fsync before an exec is reported done** (§6.6), on the measured cost.
- **Bind mount** for `workspace.img` rather than another way into the jail (§3); the builder may pick
  another mechanism that crosses filesystems and keeps one inode.
