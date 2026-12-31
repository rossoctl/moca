# API changelog

The version is `info.version` in [openapi.yaml](openapi.yaml) for the control plane and in
[harness-openapi.yaml](harness-openapi.yaml) for the data plane: the minor is bumped for additive
changes, the major only with a `/v2` ([change policy](../reference/change-policy.md), decision 5).
Each section below is a control-plane version. A data-plane version is described in the section
that shipped it ("The data plane's twin … goes to"):

| `harness-openapi.yaml` | Shipped with                   |
| ---------------------- | ------------------------------ |
| 1.10.0                 | [1.42.0](#1420)                |
| 1.9.0                  | [1.38.0](#1380)                |
| 1.8.0                  | [1.36.0](#1360)                |
| 1.7.0                  | [1.31.0](#1310)                |
| 1.6.0                  | [1.30.0](#1300)                |
| 1.5.0                  | [1.28.0](#1280)                |
| 1.4.0                  | [1.26.0](#1260)                |
| 1.3.0                  | [1.17.0](#1170)                |
| 1.2.0                  | [1.16.0](#1160)                |
| 1.1.0                  | [1.15.0](#1150)                |
| 1.0.0                  | the first document, 2026-10-09 |

## 1.70.0

A host's copy of a build another host now owns is stopped (host failover, release gate
2026-12-28, rossoctl/moca#1471). Additive:

- `GET /v1/hosts/{host}/wanted` lists in `stop` a build this host runs whose ownership record names
  another host (a crash takeover or a move), even while its worker has a live sandbox: that
  sandbox is served by the owner's copy, and the relay refuses this host's copy (its token's epoch
  is below the record's). Before, a fenced worker restarted by systemd (`Restart=on-failure`) kept
  re-attaching, refused, every 30 to 45 s until someone stopped it. A build placed on this host
  again (a move back) is in `run` as before, its token renewed before it starts.

## 1.69.0

A host whose shared root is `recovering` is lost, as `stale` and `unreachable` are (host failover,
release gate 2026-12-28). Additive:

- `lost` in `GET /v1/admin/failover`'s hosts may be `recovering`. Such a host's builds are marked
  orphaned and wait `T_fence` as for `unreachable`; a mark set while the host reported
  `unreachable` is kept through a `recovering` report. Before, each `recovering` report cleared the
  mark, so a host whose remount kept failing (a recovery asked again every `SBX_SHARED_RETRY_S`)
  never had its builds taken over. A recovery that succeeds ends within its own bounds, at most 300 s
  at the defaults (the lock (`SBX_SHARED_PROBE_S` plus 10, 20 s), the cut (`SBX_SHARED_CUT_S`, 30),
  the writers' stop (`SBX_SHARED_STALE_S`, 60), the wait for the watch's cuts (`SBX_SHARED_CUT_S`,
  30), the detach (30), the remount (`SBX_SHARED_MOUNT_S`, 120) and the probe (`SBX_SHARED_PROBE_S`,
  10)), inside `T_fence` (336 s), so it reopens the gate before any move. A host tuned so that their
  sum passes `T_fence` has its builds moved even when its recovery would have succeeded (safe: the
  recovery cuts the mount first).

## 1.68.0

The default template as replica builds, and its migration off the per-host static workers (host
failover plan 5, design §5, §6.4, §6.5, §7, §10 item 6). Additive:

- `replicas: {n, hosts?}` on `POST /v1/templates/{id}/builds`: an admin makes a built-in or
  system-wide template's build as a replica set of `n` (1 to 8) builds of the same inputs, each
  with its own handle and worker, and with `hosts` the template host to build each on: each one
  heard by the control plane installing workers itself on the shared filesystem
  (`limits.agentInstall` and `limits.shared` in its last inventory), else `400 invalid_request`.
  `POST /v1/templates` takes it only for an id the caller owns or is creating (a system-wide
  template of the admin's); a built-in template such as `default` uses `/{id}/builds`. Anyone but
  an admin is refused `403 forbidden`; a personal template (a new id included), or a deployment
  without worker tokens (`SH_WORKER_TOKENS`, whose replicas of one image would share one worker),
  `400 invalid_request`. Each index is reused on its own, so a larger `n` queues only the missing
  replicas; the answer lists them all in `replicas`. A create that finds no build handle naming a
  worker of its own in 8 draws is `500 internal_error` and writes nothing (retry it).
- `replica` on `TemplateBuild`: a build's index in its replica set. A build's set is the
  template's registered builds with an index and the same inputs; there is no set field.
- A queued replica is claimed only by a host whose inventory says `limits.agentInstall` (which
  names a snapshot by its build's handle): its build host while that host is heard within 60 s
  (by the later of memory and its fence record, and for 60 s after the control plane starts), then
  a heard shared host that owns no build of the set, then any. The builder owns what it built, so
  replicas built on distinct hosts run on distinct hosts. A replica rejected `T.unique` for another
  build's manifest hash is queued once more with a new handle (a `create` record, audited
  `template_build_requeued`, the rejected build's reason saying so); the host's answer is unchanged.
- A tagged replica set, or one no tag has moved past (staged), is wanted with no lease: placed first
  in its class, never displaced or preempted, no `quota.active` charge, and no first-use lease at a
  create or a mint (a mint or create on an unattached member answers `409 template_not_active`
  with no lease). `409 no_active_slot`'s Retry-After leaves such builds out, and its message reads
  "every host holding this build is at its active limit with leased builds or builds kept active".
  Retiring the build `default` names, a replica, moves the tag to another member of its set.
- A create, or a combined profile's session create, that names a replica by a bare id or a tag
  goes to one member of its set: one it would not refuse (a sweep state, an `orphanAt`, a pin host
  draining or silent past 60 s, readiness `unavailable`, an open migration's target), `active`
  first, chosen by a hash of the new id. With every member refused, the most waitable member's
  answer is the create's. `id@build` is unchanged.
- A crash takeover's and a drain's target ranks hosts by how many of the unit's sibling replicas
  they own, then by running workers, then by id: a preference, never a hold, so no new hold reason.
  The operator view's per-build `to` follows. A drain's `to` (and a move's) is provisional: its
  `released` report decides again.
- The egress credential route (`POST /v1/egress/credential`) admits a store egress build's sandbox
  from the host its ownership record names, at any epoch, and no longer from its builder once the
  record names another host (with no record, still the builder). A malformed record admits no
  host; records that cannot be read answer `503 redis_unavailable`. Before, an egress sandbox that
  a crash takeover or a drain moved lost its credentials.
- `PUT /v1/admin/builds/{build}/move` (`{to?, graceSeconds?}`, any admin or the installer
  bearer) moves one host-managed build off an owner that does not drain, as a drain of its worker:
  the owner's wanted answer lists the worker in `drain` with the move's grace (default 60) and
  since, and its `released` report (accepted for a moved build where it required a draining host)
  moves the record to `to` when that is a target then, else to the best target; audited
  `build_moved` with `cause: move`. Every drain hold applies; one that applies now, or a `to` that
  is no target, or one that differs from another request on the same worker (`to_conflict`),
  refuses it `409 move_refused` with its `reason`. Asked again after the agent's `drain_failed`,
  a request is renewed with a fresh `since`, so the drain is tried again. Kept in `hosts.json` across
  restarts, for the owner and epoch asked of, and dropped once the record moves (audited
  `build_move_cleared`). `DELETE` cancels it (the worker's drain undone).
- `moves`, `replicaSets` (with `coLocated`) and `migrations` (`FailoverMigration`: each open
  one with its age, due time and `overdue`, and an ended one for an hour from its `endedAt`) in
  `GET /v1/admin/failover`. A host's `staticWorkers` now counts the workers its agent reports
  running (`memory.runningWorkers`) that are no host-managed build's: every declared template's
  worker, with a template record or not (1.67.0 counted held builds with no ownership record, so
  missed a declared worker installed without one). A stored migration gains `endedAt`.
- `DELETE /v1/templates/{id}/builds/{build}/copies/{host}/failure` (#1454; any admin or the
  installer bearer) clears one host's sticky `incompatible` copy assignment of a build: the
  assignment is dropped, the next wanted pass assigns and lists the copy again, and the host is a
  move target only once its new probe passes and its inventory lists the build. A `copy`
  provenance record (a new record kind) on the template's stream; audited `copy_cleared`.
  Refused `409 copy_refused` with `reason` `not_incompatible`, `build_retired` or `held`
  (`CopyRefusal`), and `404` for an unknown template, build (`unknown_build`) or host
  (`not_found`, `reason: unknown_host`).
- A declared template's worker migrated to a store build (plan 5 D8, D10), by the routes
  `POST /v1/admin/migrations` (`{worker, to?, host?, graceSeconds?}`), `GET /v1/admin/migrations`
  and `POST /v1/admin/migrations/{worker}/undo`, any admin or the installer bearer; kept in
  `migrations.json` across restarts, each change a `migration` provenance record (a new record
  kind) on the old template's stream. Refusals are `409 migration_refused` with a `reason`
  (`MigrationRefusal`). While one is open, every mint, create and activation on the old worker
  (and a create on the target) answers `503 host_unavailable` with `migrating: true` and `until`
  (Retry-After 5; past it `stuck: migration_overdue`), whatever SH_FAILOVER says. The host's
  inventory says `limits.migrate`; its wanted answer lists `migrate`; its agent reports
  `migrate_drained`, `migrated` (`worker`, `keys`, `openLeases`, `undo`) and `migrate_failed` on
  `POST /v1/hosts/{host}/workers/report`, whose `buildId` is no longer required for those. The
  records that name the old worker are rewritten to the target only after `migrated`; an undo
  rewrites back exactly the keys it moved. Each start and undo is a new `attempt`, which the
  wanted entry carries with its `state` and every report must name (a `migrated` of a replaced
  attempt is refused `superseded`); a `done` or `undone` entry stays listed until the agent's
  `migrate_ack`. `POST /v1/admin/migrations/{worker}/cancel` cancels one before `moved`.
  The session exchanges (`/internal/credentials`, `/internal/turn-credentials`) answer the same
  `503 host_unavailable` with `migrating` for a session on the migrating template's worker, and
  a done migration (or an undo) repins its sessions (`sandboxBuildId`, `sandboxTemplate`).
  A create (or session create) that names a done migration's old build, by tag, by `@build` or
  by a folded per-host template such as `default-w2`, goes to the target's replica set instead.
  While a migration of a host is open, a drain of that host is refused `409 migration_refused`
  and a move of the target `409 move_refused`, both with `reason: migration_open`.
  An undo that ends early (cancelled, failed or refused) is listed `done` with `undo: true`,
  `outcome: undo_ended` and its `keys`, for the agent to roll forward and acknowledge.
  The sessions repinned at `done` include those the build index never listed (made before it, or
  before a template store, with no build but the old template). A create on a done migration's
  old build whose target is no longer registered is `409 template_unavailable`.
  The data plane passes an interactive turn's `503 host_unavailable` through with its wait
  fields and Retry-After, and hands a queued turn's refused claim back without charging an
  attempt (for up to two hours).
  The sessions a migration repins are fixed once as its `sessions`: of the same template, those
  whose key moved; for a fold, every session of the old template. The undo reverses that set.
  The agent's fourth report, `migrate_ack` (`undo?`), takes a `done`, `undone` or `undo_ended`
  entry out of the wanted answer; the moved keys of an undo that ended early answer the 503 until
  it. A repeat of `migrated` for the same attempt while its rewrite runs answers 200.
- `POST /v1/admin/migrations/{worker}/abandon` (`{movedBack?}`, any admin or the installer
  bearer; final review I4) ends a migration, or an undo, whose host was lost for good, without its
  agent: only once the host has sent no inventory for 60 s (else `409 migration_refused`
  `host_heard`), and only while `draining`, `undoing` before its keys were reported back, or an
  undo ended early and not yet acknowledged (`moved` and `not_open` otherwise). A migration is
  `failed` (reason `abandoned`); an undo `done` with `undoEnded`, acknowledged; its 503 ends at
  once. The records are left as they are; `movedBack` records an undo's keys the admin found
  moved back (by their `.moved-<key>` mark in the target's shared root) as the migration's
  `abandoned.movedBack`, and without it the answer's `check` lists every moved key to look for.
  A stored migration gains `abandoned` (`{at, by, movedBack?}`). Audited `migration_abandoned`.
- The wanted `migrate` entry of an undo (`undoing`) carries `toOwner`, the target's ownership
  record as read (`{host, epoch}`, or null; absent when unreadable): the agent moves keys out of
  the target's root only while it names its host at the entry's `ownerEpoch` (final review I3).
  A migration's `done` and its undo also move each repinned session's data-plane affinity
  (`sh:sandbox:affinity:<id>`) to the worker its files are on (final review I2).
- A worker refuses an Exec or a lease-mode change for a workspace key an undo moved out of its root
  (`.moved-<key>` in the root, for 3720 s: the longest token life and a leeway) with the retryable
  `worker_stopping: workspace moved: ...`, which a client retries after a fresh mint, as any
  `worker_stopping:`. No proto change. Such a worker adds `sbx:moved-marks-v1` to its Hello
  capabilities (so to its presence record), and an undo is refused `409 migration_refused`
  `reason: target_too_old` unless the target's worker is attached and lists it.
- Retiring a migrated declared worker (plan 5 Task 12). A retire of a build (or of a template)
  is refused `409 build_in_use` with `reason: migration_open` while its worker's migration is
  open or its `done` not yet acknowledged by the host, or while the build is an open migration's
  target, and with `reason: migration_not_done` when its worker's migration failed or was undone.
  Once the old build is retired an undo is refused `409 migration_refused` `reason: retired`, the
  point of no return. A create that names a build retired after its worker's migration (a folded
  `default-w2`, or `default@<old build>`) is `410 template_retired` naming the template the
  worker moved to. `SH_SANDBOX_TEMPLATES` entries may carry `retired: true` with the template
  store (`SH_PROVENANCE_DIR`); without it, and as a worker of `SH_EGRESS_HOSTS`, such an entry
  refuses the start; it is imported retired into an empty catalog, and left out of discovery's
  `sandboxTemplates` unless its id still has a registered build. A migration's start is refused
  `no_target`, and its `migrated` answered `stale` (the files go back), when the target build was
  retired meanwhile, checked under the target template's lock.
- Two new provenance record kinds: `migration` (each change of a migration, on the old template's
  stream) and `copy` (a cleared `incompatible` copy, on the template's stream).
  `deploy/sbx/template-onboarding/verify-provenance.py` of this release accepts both.

What clients should know:

- `mocactl sbx templates create|build ... --replicas N [--hosts A,B,...]` makes a replica set, and
  `templates show` gains a REPLICA column and, for an admin, OWNER. `mocactl sbx admin migrate
WORKER [--to BUILD] [--host HOST] [--grace S] [--wait]`, with `--undo`, `--cancel` and
  `--abandon [--moved-back K1,K2]`,
  `admin migrations`, `admin move BUILD [--to HOST] [--grace S]` with `--cancel`, and
  `admin clear-copy ID --build BUILD --host HOST` call the new routes; each write previews what it
  would do and changes nothing without `--yes`. `admin failover` adds the REPLICA SET, MOVE and
  MIGRATION tables.
- `mocactl` waits on the `migrating` 503 at a create, a mint and an activation as on any
  `503 host_unavailable`, and says the template is being migrated, and until when.
- `mocactl sbx create` and `up` still send the bare `default`, which now spreads over the set.
  `up --template default-w2` no longer reuses a sandbox whose record was folded into `default`.

Upgrade notes:

- **An older provenance verifier refuses the store.** A template store that has a `migration` or a
  `copy` record fails an older `verify-provenance.py` (an unknown record kind). Verify with this
  release's script.
- **The order** (design §10 item 6): every host's bundle first (the agent's `limits.migrate`, the
  move script `sbx-migrate-workspaces.sh`, the worker's moved-key refusal, and `install-host.sh`,
  which now refuses an operator bundle's static-token worker with `SBX_SHARED` set), then the
  control plane; the relay does not change. An older control plane never asks a new agent to
  migrate; a new control plane refuses a migration `agent_too_old` on a host whose agent is older;
  an old worker binary answers `/drain` 404 and fails the migration `worker_too_old`, moving
  nothing. Install this release's `microvm-worker` (`SBX_WORKER_BIN`, the operator's, not part
  of the agent bundle) on every default host before the replica set is built, and restart
  (never reinstall) the old static workers on it first: a replica on an older worker binary
  does not refuse a moved key, and an undo onto it is refused `target_too_old`.
- **Roll the control plane back to 1.67.0 only once every migration is done and acknowledged, the
  flip made and the per-host templates retired** (or undo them first): an older one neither
  answers the `migrating` 503 nor rewrites records, nor sends a create on a done migration's old
  build (a bare `default` before the flip, `default-w2`) to the replica set, so such a create
  would land on the stopped old worker.

## 1.67.0

Host failover's operations half (host failover plan 4c, design §6.2, §6.4, §6.5, §7): the
maintenance drain and its ownership release, the operator view, and the stopped-worker watch's
bound in `T_fence`. Additive:

- `PUT /v1/hosts/{host}/drain` (`{graceSeconds?, reason?}`, an admin) drains a template host for
  maintenance, and `DELETE /v1/hosts/{host}/drain` (an admin named in the settings, or the
  installer bearer) undrains it. A draining host is no candidate for a new unpinned build and no
  move target for a crash takeover; a build pinned to it is still placed there, and a build it runs
  stays. `graceSeconds` is 0 to 3600 (default 300), `reason` at most 200 characters. The drain is
  kept in the template store's `hosts.json` beside the host's narrowing, each change a `host`
  record on the `hosts` provenance stream, audited `host_drain_set` and `host_drain_cleared`. The
  same grace and reason again write nothing. An edit keeps `since`, when the drain began, and sets
  `by` to the admin who made it; a changed grace reaches only workers not yet asked to drain.
- `GET /v1/hosts` lists each host's `drain` (`{graceSeconds, reason?, by, since}`, or null).
- The inventory's `limits.drain` (absent reads false): the agent handles the wanted answer's
  `drain` list. An older agent's builds are all held on a draining host (`agent_too_old`).
- The wanted answer's `drain` (`[{worker, buildId, ownerEpoch, graceSeconds, since}]`, absent when
  empty): of a draining host, each build it owns and holds that can move now (crash takeover and
  worker tokens on, its worker the one its handle names (`static_worker`), an attach of it
  epoch-checked by a relay of this release since its record was made or moved (`relay_unchecked`:
  an operator-installed worker on a static relay token never is), no `drain_failed` for it
  since the drain was set, the host shared with `limits.drain`, its shared root `ok`, a fresh,
  shared, not draining target with a verified copy and an `ok` root, and every other build of its
  worker released with it, to a target all of them have: `no_common_target` otherwise). A listed
  build is in no other list; every other build is held running where it is. It joins the answer's
  `version`.
- `POST /v1/hosts/{host}/workers/report` takes `released` (`ownerEpoch`, `idle?`): the agent
  drained, stopped and checked the worker; the control plane checks every condition again and
  moves the ownership record to the target at `ownerEpoch + 1` in one epoch-checked step, with
  the records of every other build of its worker (each at its own epoch + 1, to the same target:
  all move or none does), answering `{moved, ownerEpoch}` and auditing `build_moved` with
  `cause: drain` for each. The agent's report for such a sibling then answers `stale`. Otherwise
  `409 release_refused` (a new error code) with a `reason`: a hold reason, `not_draining`,
  `host_silent`, `live`, `stale` or `missing`. And `drain_failed` (`reason` required): no record;
  the build is held (back in `run`, its release refused `drain_failed`) until an admin sets the
  drain again (an edit, or an undrain and a new drain).
- With `SH_FAILOVER=1`, a build the drain released answers the token mint, the sandbox create, the
  session create and the activation `503 host_unavailable` with a new `draining: true` and `until`
  (`graceSeconds` + 90 past the drain's `since` or, if later, past when the control plane first
  released the build, epoch seconds; a control-plane restart counts from its own first release),
  Retry-After 5, from the first wanted answer that lists it in `drain` until its move lands, so no
  new token points at the draining worker. A build the next answer holds again (back in `run`), or
  whose release is refused for a hold, answers as before at once. It is answered from the control plane's memory with no Redis read, so before
  `redis_unavailable`. Past `until` with no release it adds a new `stuck` reason,
  `drain_overdue`, with Retry-After 30. A build the drain holds running is never answered so. The
  build's readiness reads `unavailable`, `host_unavailable`, with `takeoverAt` (when the move is
  due), a new `takeoverDraining: true` and, overdue, `takeoverStuck: drain_overdue`. A build both
  orphaned and drained (its host gone silent, or lost by its report) is orphaned: `until` is the
  crash takeover's, and `draining` is absent. The code stays `host_unavailable`, so a client that
  waits on it waits on a drain too.
- A new ReadinessReason, `holders_draining`: a build with no pin (no ownership record and no
  builder claim, such as one imported or declared, or any build with failover off) whose every
  holder is draining reads it instead of `no_slot`, and its lease is refused `409 no_active_slot`
  with `reason: holders_draining`, Retry-After 60 and a message that names the drain: no lease's
  end frees a slot for it there, an undrain does. Such a build is never queued for preemption.
- The inventory's `fence.stopWatchS`, `T_watch`: how long after a shared worker stops (`SIGSTOP`,
  `ptrace`, a frozen cgroup) the host's stopped-worker watch (`sbx-shared-watch.service`) has
  killed it and started the cut of the shared root, `SBX_SHARED_STOPPED_S` + 10 (a watch pass of
  up to its heartbeat's 5 s freshness window, charged twice: 20 s at the default, 40 at most). The
  agent sends it only while the watch runs with a fresh heartbeat. `T_fence`'s
  workers' side takes it beside `flushS`: max(max `sessionAutocloseS` + max `freezeS`, max
  `detectS` + max `fsyncS` + max `selfFenceS` + max(max `flushS`, max `stopWatchS`)) +
  `SH_FAILOVER_MARGIN_SECONDS`, which changes no number (336 s at the defaults, 220 s at the target
  `sessionAutocloseS` 60, 195 s with the relay's liveness frame). A shared host whose report lacks
  it lacks a term: every build that would fail over is `stuck: incomplete` until every shared host
  reports it, so upgrade the hosts' bundle (every shared worker restarted, and the watch unit
  installed) before the control plane.
- New lease end reason `host_drained`, on the sandbox wire (`LeaseEvent.reason`, a string, no proto
  or OpenAPI change): the worker's maintenance drain ended the lease after the guest's sync and the
  host's fsync of the workspace both returned, so every file is kept. `mocactl sbx` and its MCP
  server print "the sandbox's host was drained for maintenance (host_drained, HH:MM). /tmp, installs
  outside /workspace and background processes are gone. Every file is kept." It does not say the
  sandbox moved: an undrain after the end leaves it on the same host. A lease whose sync did not
  return within the drain's bound is left open, and ends `host_moved` on the new host. An Exec still
  running at the drain's grace fails (a per-Exec one with an error naming the drain, a lease one
  `lease_ended(host_drained)`); one admitted after the drain began is refused `worker_stopping:`, as
  before, and retried after a fresh mint. A client that does not know `host_drained` shows its
  generic "guest restarted (host_drained, HH:MM)" line, which promises nothing about files.
- `GET /v1/admin/failover[?host=H]` (an admin, or the installer bearer), the operator view: what the
  failover sweep would decide now on the answering replica (`replica`), computed with its own
  decision functions and writing nothing (no record, mark or lease). `failover`, `workerTokens`,
  `sweep` (`startedAt`, `settled`), `fence` (`{ok, seconds, terms}` with each term's maximum, or
  `{ok: false, reason}`); per host (`FailoverHost`) its last report and age, shared root, `lost`
  (`silent`, `stale`, `unreachable`), its fence block with `complete` and the `missing` terms (a
  host without the stopped-worker watch names `stopWatchS`; a shared host with no block, every
  term), its `drain`, `drainCapable`, `drainUndecided` (`unheard` or `silent`: why this replica
  decides no drain for its builds), the builds it `owned`, `orphaned` and `stuck`, and
  `staticWorkers` (workers with no ownership record, which a drain leaves); per build
  (`FailoverBuild`) its owner, epoch, live marker, `relayCurrent`, `orphanAt`, `state` (`owned`,
  `orphaned`, `stuck`, `draining`, `held`, `malformed`, and `undecided` when its owner has no
  readable fence record), the sweep's `next` write (`mark`, `clear`, `move`), `until` and
  `waitRemainingS`, the target `to`, `stuck` (`drain_overdue` for an overdue drain, with `overdue`),
  and a drain's `hold` with its `holdDetail` and the agent's `drainFailed`. Malformed ownership and
  fence records are listed. A failed Redis read is `503 redis_unavailable`.

What clients should know:

- `mocactl` waits on `503 host_unavailable`, a takeover's or a drain's, at the create (`sbx create`,
  `sbx up`) and the activation (`sbx templates activate --wait`) as it already did at the mint,
  honouring Retry-After within each command's budget; `activate` without `--wait` fails at once and
  says to add it. A wait on a `stuck` reason runs to the end of its budget.
- `mocactl sbx admin failover [--host H] [--json]` prints the operator view as two tables, every
  reason in words. `mocactl sbx admin drain HOST [--grace S] [--reason TEXT]` and
  `mocactl sbx admin undrain HOST` call the drain routes.
- Upgrade the hosts' bundle first (the worker, the agent, the shared-root script and the watch
  unit, every shared worker stopped and then started on the new binary), then the control plane.
  An older control plane ignores `limits.drain` and `fence.stopWatchS`; a control plane upgraded
  first keeps every build from failing over (`stuck: incomplete`) until every shared host reports
  `stopWatchS`, and holds a draining host's builds whose agent is older (`agent_too_old`). The relay
  does not change.

## 1.66.0

Host failover's safety gaps (host failover plan 4b, design §6.4, §6.7). Additive:

- `POST /v1/hosts/{host}/inventory` takes a top-level `sharedRoot` from a host with
  `limits.shared`: `{state, since, reason}`, the state of its shared mount (`ok`, `recovering`,
  `stale`, `unreachable` or `unknown`), and `fence.freezeS`, the worker's freeze bound. The control
  plane keeps `sharedRoot` with the host's record in Redis (`sbx:host-fence`), so a restart does
  not forget it. A value that does not parse, or none from a host that sends `fence.freezeS`, is
  kept as `unknown`; a `reason` over 500 characters is cut. An older control plane ignores the
  field.
- With `SH_FAILOVER=1`, a host that reports its shared root `stale` or `unreachable` is lost, even
  though it keeps reporting: its builds with no live worker are marked orphaned and move after the
  full `T_fence` from the mark (the report starts the wait, it does not shorten it). `recovering`
  and `unknown` are lost only by silence, as before.
- A move target must report `sharedRoot: ok`. A new `stuck` reason, on `host_unavailable`'s body
  and the build's `takeoverStuck`: `target_shared_root_not_ok`, every fresh host holding a verified
  copy reports its shared root other than `ok`. `mocactl sbx` prints it in words.
- `T_fence` adds the largest `freezeS` to the Ceph side: max(max `sessionAutocloseS` + max
  `freezeS`, max `detectS` + max `fsyncS` + max `selfFenceS` + max `flushS`) +
  `SH_FAILOVER_MARGIN_SECONDS`, 336 s at the defaults (330 before).

What clients should know:

- Upgrade the hosts' bundle before the control plane. A host report without `freezeS` lacks a
  term, so every build that would fail over is `stuck: incomplete` until every shared host reports
  it. That fails closed: no build moves, none moves early. While the control plane rolls, keep one
  replica or its `SH_FAILOVER` off: an older replica still waits 330 s and ignores `sharedRoot`.
- The relay's liveness frame (`sbx:relay-liveness-v1`) is on the sandbox wire, not this API: a
  worker that asks gets one every 5 s, and the welcome's `liveness_interval_ms` says so. Upgrade
  every relay before setting a worker's `SH_RELAY_LIVENESS=1`.
- A client that switches on `stuck` should show a value it does not know as it is.

## 1.65.0

Crash takeover for host failover ([#1438](https://github.com/rossoctl/moca/issues/1438), host
failover design §6.4, §7). With `SH_FAILOVER=1` on the control plane, a store build whose host has
gone silent, with no live worker, is marked orphaned, waits `T_fence` and moves to another host
that holds a verified copy. Additive:

- New error code `host_unavailable`, `503` with Retry-After, on an activity token mint
  (`POST /v1/sandboxes/{id}/token`), a sandbox or session create, and a template activation,
  while the build is orphaned on a lost host. It comes before every other answer about the build's
  worker, and no lease is taken. The body has `readiness: unavailable`,
  `reason: host_unavailable`, and either `until` (epoch seconds: when another host is due to take
  the build over) or `stuck` (why none can: `no_report`, `incomplete`, `blocklist_off`,
  `fsync_not_below_timeout`, `relay_too_old` or `no_failover_target`; `relay_too_old`: the build's
  record shows no live write from a relay at this release since it was written, as after a move
  or a heal, or for a build never attached, or not since the upgrade). Retry-After is the seconds
  to `until` (at least 1) plus 30, or 30 with `stuck`. A failed read of the build's ownership record there is
  `503 redis_unavailable`, as is a failed read of the hosts' fence reports.
- New `readinessReason` `host_unavailable`: an orphaned build reads `unavailable` whatever
  placement and presence say, with the build's new `takeoverAt` (the body's `until`) or
  `takeoverStuck` (its `stuck`).
- `POST /v1/hosts/{host}/inventory` takes a top-level `fence` from a host with `limits.shared`:
  `sessionTimeoutS`, `sessionAutocloseS` and `blocklistOnTimeout` (the CephFS settings the operator
  set on the host) and `selfFenceS`, `fsyncS`, `detectS` and `flushS` (the worker's, from
  `microvm-worker -fence-times`). The control plane keeps each host's last report in Redis and
  computes `T_fence` from them.
- New lease end reason `host_moved`, on the sandbox wire (`LeaseEvent.reason`, a string, no proto
  change): a worker on another host that took the build over ends the lease it found open there.
  `mocactl sbx` and its MCP server print "the sandbox's host went away (host_moved, HH:MM); it now
  runs on another host. /tmp, installs outside /workspace and background processes are gone. Files
  are kept as of the session's last end."

What clients should know:

- With the control plane's `SH_FAILOVER` off (the default), no build is marked and no
  `host_unavailable` is answered. Some things still change: each inventory makes one more Redis
  write (the host's fence report), a lease records its host (so a worker that finds a lease open
  from another host ends it `host_moved`), and the relay's live-lost drop is armed whenever the
  relay's own `SH_FAILOVER` is on. With it on (as `SBX_SHARED` needs), a Redis stall over 60 s
  ends every checked attach and its in-flight Execs, and one that lasts about 60 s more fences the
  shared workers. That is the safe direction: a Redis outage already breaks presence and attaches.
- Upgrade every relay to this release before turning on the control plane's `SH_FAILOVER`: a build
  last attached through an older relay stays `stuck: relay_too_old` and does not move. So does a
  build with no live write from a relay at this release since its record was written: one never
  attached, or not since the upgrade, or whose record a move or a heal rewrote. It waits for its
  own host instead.
- Open risks, until a later release: a host that keeps CephFS but loses both the relay and the
  control plane can write to a workspace another host has taken over, through the kernel's
  writeback after a timed-out `syncfs`, or after it froze and thawed into that partition before
  its Ceph session was auto-closed. Do not rely on `SH_FAILOVER` where that partition is possible.
- `host_unavailable` is a wait, not a failure: retry after Retry-After. `mocactl` waits on it as
  it waits on `409 template_not_active`, within the same 10 minutes, and prints the takeover time
  or why there is none. A client that treats every 503 as Redis down should branch on the code.
- `takeoverAt` and `until` are an expectation: the move lands at the failover sweep's next tick
  (every 15 s) after it. Until the sweep's first tick after a control-plane start (up to 15 s),
  readiness may not yet show `host_unavailable` for a build marked before the start; an activity
  mint, a create and an activation answer it from the first request, whatever presence says.
- A lease end reason a client does not know should be shown as it is: `host_moved` reaches only
  sessions of builds that moved.

## 1.64.0

Template distribution for host failover ([#1438](https://github.com/rossoctl/moca/issues/1438),
host failover design §5, §6.2). A build is built and sealed on one host, published to the shared
filesystem, and copied to every other host that mounts it, which verifies it and probe-restores it
before it holds it. Placement keeps each build on its owner, else its builder, so a copy is a
standby until a move names its host. Additive:

- New `POST /v1/hosts/{host}/distribution` (`hostDistributionReport`), for host agents: `published`
  (`snapshot`, `sizeBytes`) and `unpublished` from a build's builder, `copy_failed` (`code`:
  `incompatible`, `hash_mismatch`, `copy_failed`, `disk` or `refused`; `reason`, kept to 1024
  characters; optional `inPlace`) from a host assigned its copy. `refused` is a refusal before the
  copy can land that recurs until the host or the build changes; it and a failure `inPlace` are
  never counted as a pending copy on the host's disk. `403 forbidden` from any other host, `404 unknown_build` for no such
  build.
- `GET /v1/hosts/{host}/wanted` gains three optional lists, each present only when it has an
  entry: `publish` (`{template, buildId, worker}`) and `unpublish` (`{buildId, snapshot}`) to a
  build's builder, `copy` (`{template, buildId, worker, snapshot, sizeBytes}`) to a host assigned
  the copy. A copy is assigned only when it fits the host's disk with `SH_COPY_DISK_MARGIN_GB`
  (default 10) to spare, and a failed one is listed again after a retry wait, except
  `incompatible`, never: 600 s after the first failure, doubling with each failure in a row, at
  most a day (the count starts again once the host holds the build), and a `disk` failure only once
  the copy fits again. A long-poll `version` covers the three lists when present.
- `POST /v1/hosts/{host}/inventory` takes `limits.shared` (the host mounts the shared filesystem:
  only such a host is told to publish or copy) and a top-level `copying` (the build ids whose copy
  is in progress there: a published copy is not unpublished under a running copy, while that
  inventory is at most 360 s old; a host that has not reported since the control plane started is
  waited for 360 s).
- Placement pins each registered store build to one host: with worker tokens on, the owner its
  ownership record names, else the host that built it; with them off, the host that built it (the
  records, which only a token's epoch can fence, are not read). It is placed only there, and
  preemption makes room only there. A build another host also holds is no longer placed on that
  host, nor kept running there; with its pin not holding it, its readiness reads `not_held`. A build
  with neither an owner nor a builder is placed on any holder, as before. A pinned build's default
  lease length (`activate` with no `leaseSeconds`), and the hold a pinned session's turn keeps on
  its worker, are its pin's `idleLimitSeconds` alone, not the largest over every holder; an
  unpinned build's are still the largest over its holders. This applies with or without
  `SBX_SHARED`.
- `POST /v1/hosts/{host}/workers/{worker}/token` also issues to a host assigned the build's copy
  that holds it and has not reported it `incompatible`, when the build's ownership record names
  that host; such a host never writes the record. Its refusal for any other host now reads "this
  host did not build this build and was not assigned a copy" (it read "this host did not build
  this worker").

What clients should know:

- A deployment whose hosts do not set `SBX_SHARED` gets no distribution: no host reports
  `limits.shared`, so no list is sent and no copy is made. It still gets the placement pin: a
  store build only its builder holds is placed as before, but one also held elsewhere (a worker
  installed on another host by hand) now runs only on its owner, else its builder (with worker
  tokens off, only on its builder).
- A host agent from before 1.64.0 reports neither field, so it is never told to publish or copy.
  An agent from 1.64.0 against an older control plane gets no list, and does nothing new.
- The worker-token refusal is still `403 forbidden`; only its message changed, which an agent
  carries into its `not_agent_installable` report. Branch on the code, not the text.

## 1.63.0

Build ownership for host failover ([#1438](https://github.com/rossoctl/moca/issues/1438), host
failover design §6.2). The control plane keeps an ownership record, `{host, epoch}`, for every
store build, whether or not failover is on; nothing moves ownership yet. Additive:

- `POST /v1/hosts/{host}/workers/{worker}/token`: the worker token carries a new claim, `epoch`, the
  build's ownership epoch. The route writes the build's record, `{host: <the caller>, epoch: 0}`,
  when it has none, and refuses a host the record does not name `403 forbidden` "this host does
  not own this build". Nothing moves ownership yet, so the record names the host the build
  was first placed on or issued a token to.
- The relay (`sandbox/v1`) answers a starting worker's refusal of a new Exec (`worker_starting:`,
  a worker that is not serving yet) with the retryable gRPC status `UNAVAILABLE`, as it answers
  `worker_stopping:`: the command never started. `mocactl` sends such an Exec once more after a
  fresh mint.

What clients should know:

- A relay with `SH_FAILOVER=1` refuses the attach of a worker whose token has no `epoch` (one
  minted by a control plane older than 1.63.0). Before turning it on, upgrade the control plane
  and let every store-built worker's token be renewed (the host agent renews one once half its
  life is gone).
- `worker_starting:` is the second `error` event that is safe to resend, beside `worker_stopping:`.
  A client that resends only `worker_stopping:` reports a starting worker's refusal as a failure,
  as before.

## 1.62.0

Sandbox-egress credentials scoped to sandbox label selectors
([#1411](https://github.com/rossoctl/moca/issues/1411)). Additive:

- `PUT /v1/credentials/{name}` takes an optional `scope`: a list of label selectors
  (`CredentialSelector`); a sandbox-egress credential then applies only to the owner's sandboxes
  whose labels satisfy one of them. `null` is unscoped (every sandbox), `[]` is dormant (none).
- New `PATCH /v1/credentials/{name}` (`updateCredentialScope`) sets the scope without the secret.
  Its body needs both `scope` and `expect`, the scope the caller last read (`null` for unscoped);
  when `expect` is not the stored scope the answer is the new `409 scope_changed` and nothing is
  written. `200` with the descriptor as `GET` lists it; `404 credential_not_found` for a name that
  does not exist. On the `harness` profile, which serves no sandboxes, it answers
  `400 invalid_request`.
- `GET /v1/credentials` lists `scope` on every `sandbox-egress` descriptor, `null` when unscoped;
  other consumers carry no `scope` key.
- `PUT /v1/credentials/{name}` now documents its existing `409 destination_conflict`. Two scoped
  credentials on one destination conflict when they share a selector or a live sandbox matches
  one of each (the sandbox is named); a scoped one beside an unscoped one does not.

What clients should know:

- A `PUT` without a `scope` key is a rotation and KEEPS the stored scope, so an older client
  cannot widen a scoped credential. Send `"scope": null` to clear it.
- Scopes are accepted only on a control plane that serves sandboxes (`sandbox` or `combined`
  profile), only for `consumer: sandbox-egress`, and only with the file or Vault credential store:
  the Kubernetes store refuses them with `400 invalid_request`.

## 1.61.0

Hint-only sandbox tokens, for lease hints. Additive:

- `POST /v1/sandboxes/{id}/token` takes an optional `scope`: `["exec"]`, the default, or
  `["lease-hint"]`; anything else is `400 invalid_request`. A `lease-hint` token is accepted by
  the relay's `LeaseHint` alone (every other call answers `PERMISSION_DENIED`), is never activity
  (`activity: true` with it is `400 invalid_request`) and lives at most 300 s.
- The reply carries `scope`, what was minted. A reply without it is from an older control plane,
  which ignores the option and mints `exec`, as activity unless the body says `activity: false`:
  send both.

## 1.60.0

The host agent reports its moca version; `sbx hosts` shows it
([#1344](https://github.com/rossoctl/moca/pull/1344)). Additive:

- `POST /v1/hosts/{host}/inventory` takes an optional `version`: the moca commit the reporting
  agent is (the checkout its units run, `$SBX_SRV/src` by default). Absent from an older agent or
  a non-git checkout; a value that is not a sha is dropped.
- `GET /v1/templates`' `hosts` entries carry it back as `version` (present only from an agent that
  reports it), so a control plane / backend version skew is a query (`mocactl sbx hosts` prints it
  beside each host), not host archaeology.

## 1.59.0

The control plane's version in the admin settings read
([#1345](https://github.com/rossoctl/moca/issues/1345)). Additive:

- `GET /v1/admin/settings` (`EffectiveSettings`) may hold `version`, beside `schema` and
  `policy`: the value `GET /v1/discovery` advertises (`MOCA_VERSION`, baked in at image build),
  `null` where discovery answers `null`. `dev` means a build without a release version: an image
  built without `--build-arg MOCA_VERSION`, or a from-source run. Not a setting: no `settings`
  entry, no settings hash, no policy digest.
- `mocactl sbx admin settings` prints it on its first line (`control plane: 0.13.0`), with a note
  when it reads `dev`; `--json` passes it as answered. An older control plane's answer has no
  `version`, and prints as before.

## 1.58.0

The control plane's heap and container memory in the admin settings read
([#1332](https://github.com/rossoctl/moca/issues/1332)). Additive:

- `GET /v1/admin/settings` (`EffectiveSettings`) may hold `runtime` (`RuntimeRead`), beside
  `settings`: for the replica that answered, `heap.heapSizeLimit`, `heap.usedHeapSize` and
  `heap.totalHeapSize` (bytes, from `v8.getHeapStatistics()`), `cgroup.memoryMax` and
  `cgroup.memoryCurrent` (bytes, from the process's own cgroup, as /proc/self/cgroup names it:
  cgroup v2's `memory.max` and `memory.current`, or cgroup v1's `memory.limit_in_bytes` and
  `memory.usage_in_bytes`; `memoryMax` is the string `max` for no limit, and either is null when it
  cannot be read or the cgroup cannot be told from the node's root), and `readAt` (epoch seconds).
  `memoryCurrent` is the cgroup's whole charge, page cache and kernel memory included, not the
  process's RSS.
- These are measurements, not settings: no `settings` entry, no settings hash, no policy digest,
  and nothing secret. They show the ceiling whatever set it (the image's entrypoint, an operator's
  `NODE_OPTIONS`, the pod's limit). Another replica may answer other values.
- `mocactl sbx admin settings` prints them after the settings; `--json` passes the block as
  answered. An older control plane's answer has no `runtime`, and prints as before.

## 1.57.0

Host limits the control plane may narrow, placement first
([#1210](https://github.com/rossoctl/moca/issues/1210)). Additive:

- `GET /v1/hosts` (any admin) lists the template hosts: every host in SH_TEMPLATE_HOSTS, every
  host that reported, every host with a narrowing. Each is
  `{id, configured, reportedAt, reported, limits, effective}`: the limits of its last inventory,
  an admin's narrowing, and what placement uses. A configured host that never reported is listed
  too, with `reportedAt`, `reported` and `effective` null.
- `PUT /v1/hosts/{host}/limits` (any admin) sets a host's narrowing:
  `{activeLimit?, idleLimitSeconds?, autoInstall?: false}`, the whole of it as sent. Placement and
  preemption use min(reported `activeLimit`, `activeLimit`); a lease's default length on the host,
  and the hold a pinned session's turn keeps, use at most `idleLimitSeconds` (a host reporting none
  has 3600); `autoInstall: false` offers the host no auto-install. A narrowing never raises a
  host's own limit and never turns anything on. Lifting one (a higher value, a key dropped,
  `autoInstall` no longer false) needs an admin named in SH_ADMIN_SUBJECTS.
- `DELETE /v1/hosts/{host}/limits` clears it (a lift: a settings admin).
- The three routes take #1295's operator flavor, as `/v1/policy` and `/v1/quota` do: an admin's
  API token or the installer bearer (`installerToken`). The installer counts as a settings admin,
  so it can lift a narrowing while the identity provider is down; an admin by an API grant can
  only narrow.
- Nothing is sent to the host agent, and running workers are not stopped. A narrowing takes
  effect at once and is kept in the template store (`hosts.json` in SH_PROVENANCE_DIR); each change
  is a `host` record on a new `hosts` provenance stream and an audit line (`host_limits_set`,
  `host_limits_cleared`). Without a template store the writes answer `400 invalid_request`.
- The `hosts` block of `GET /v1/templates` (`mocactl sbx hosts`) shows the narrowed values, with
  `narrowed: true` on a narrowed host. `GET /v1/admin/settings` keeps `host.{id}.activeLimit` and
  `host.{id}.agentInstall` as the host reported them, and adds `host.{id}.limits` (source
  `store:hosts.json`) for each narrowed host.

## 1.56.0

A per-user live-sandbox cap, within the deployment's
([#1208](https://github.com/rossoctl/moca/issues/1208)). Additive:

- A template quota (`Quota`, `QuotaWrite`) may hold `sandboxes`: the live sandboxes a subject may
  hold at once, on the sandbox profile. Set it for everyone with `PUT /v1/quota/default` or for one
  subject with `PUT /v1/quota/{subject}` (`mocactl sbx templates quota TARGET --sandboxes N`), as
  the other counters; any admin may. 0 allows no live sandbox. It is optional, and unset is not 0:
  an override without it has the default's, and with neither the deployment's
  `SH_SANDBOX_MAX_PER_SUBJECT` applies, as before.
- `SH_SANDBOX_MAX_PER_SUBJECT` stays the most any user may have: `PUT /v1/quota/{subject}` and
  `PUT /v1/policy` refuse a `sandboxes` above it (`400 invalid_request`), and
  `POST /v1/policy/dry-run` refuses it as the PUT would. The policy write checks it after the
  compare-and-set, so a stale `expect` is still `409 policy_changed`. A value stored before the
  operator lowered the setting reads as the setting and does not block other writes.
- `POST /v1/sandboxes` enforces the caller's cap, with the same refusal as before (`quota_exceeded`,
  `at most N live sandboxes per user`, with the caller's N).
- `GET /v1/quota`'s `sandboxes` adds `source`: `subject`, `default` or `settings`.
- `GET /v1/me/settings` adds `quota.sandboxes` (`{limit, used}`, the cap a create enforces, with
  its source). `sandbox.maxPerSubject` now answers the deployment's ceiling with the caller's use;
  without an override or a default `sandboxes`, the two are the same number.

## 1.55.0

Dismissing an expired sandbox ([#1222](https://github.com/rossoctl/moca/issues/1222)). Additive:

- `Sandbox.dismissedAt` (epoch seconds or null): set when the owner `DELETE`s a sandbox that had
  already expired. `reason` stays `expired`. `mocactl sbx list` hides a dismissed sandbox as it
  hides a deleted one.
- `DELETE /v1/sandboxes/{id}` answers `dismissedAt` too, and audits `sandbox_dismissed` once. An
  admin's delete of another user's expired sandbox does not dismiss it.
- Clients: `sbx list --all` hides dismissed sandboxes too. A mocactl before this release still lists
  them, as it does not read the field.

A dry run of the policy write ([#1206](https://github.com/rossoctl/moca/issues/1206)). Additive:

- `POST /v1/policy/dry-run` takes `PUT /v1/policy`'s body and `?expect=` and makes its checks, in
  its order: the admin role, validation, `expect`'s form, the compare-and-set, the widening check
  and the system-wide trust check. It admits the callers the PUT admits, an admin's API token or the
  installer bearer (#1295's operator flavor). It refuses as the PUT would, with the same status,
  code and message (`400 invalid_request`, `403 forbidden`, `409 policy_changed` with the `digest`
  now, `409 system_wide` with `templates`). It stores or changes no policy and adds no audit entry;
  on a deployment that has never stored a policy, its first read records the default policy, as
  `GET /v1/policy` does. Its `200` answers `{dryRun: true, policy, digest, narrowed?}`: the digest
  the PUT would store the policy under, and the builds a trust removal would make private. A route
  of its own, not a query on the PUT: a control plane ignores a query it does not know, so an older
  one would have written. An older control plane answers it `404 not_found`.
- `mocactl sbx policy apply` shows the dry run's verdict after the field-by-field changes (would
  apply, with the builds it would make private, or refused, with the control plane's message, exit
  1, no policy stored), and `--dry-run` stops there. Against a control plane without the route it
  prints the changes alone, with a note.

## 1.54.0

"My settings": a user reads what applies to them, with who may change each. Additive:

- `GET /v1/me/settings` (any reader, as `GET /v1/quota`) answers the caller's own settings as a
  list of `{key, scope, value, source, writeRole, writer}`: its template quotas and use and its
  memory allowance (as `GET /v1/quota` computes them); from the policy as stored, the maintenance
  flag, the default profile, the allowed registries and repositories, and each profile with its
  rules, envelope and whether X15 checks an exact size; and on the sandbox profile the limits a
  sandbox create is checked against (modes allowed, the idle-timeout and cache-drop ceilings, the
  default and maximum lifetime, the live-sandbox cap with the caller's use, the per-replica create
  cap, whether egress credentials are on, and, per template host reporting now, the ones
  `GET /v1/templates` lists, whether it runs an egress proxy). `policy` is the digest and record of
  the policy read. Only the caller's values: no other subject's quota, and never `quotaBySubject`,
  is answered.

Fix (the policy fails closed, [#1081](https://github.com/rossoctl/moca/issues/1081), and a
profile's exact size within its maximums, [#1206](https://github.com/rossoctl/moca/issues/1206)):

- A profile whose `requires` lists X15 but that sets no `envelope.exact` skipped X15 at create, so
  any size inside the envelope was admitted. A create on such a profile now fails X15
  (`422 policy_refused`, rule `X15`, naming the missing `envelope.exact`), and `PUT /v1/policy`
  refuses a policy with such a profile (`400 invalid_request`). A policy already stored with one is
  still read, and its quotas are still written, so nothing else breaks: set `exact` on the profile,
  or drop X15 from its `requires`, with one `PUT /v1/policy`. `exactSizeChecked: false` on such a
  profile (`GET /v1/me/settings`) now means its creates fail X15.
- `PUT /v1/policy` refuses a profile whose `envelope.exact` is above its maximums
  (`exact.guestMb` above `maxGuestMb`, or `exact.vcpus` above `maxVcpus`): `400 invalid_request`,
  naming the profile and the field. Such a profile admits no spec under X15. A policy already
  stored with one is still read, and its quotas are still written; a create on that profile under
  X15 stays refused (`422 policy_refused`, rule `X15` or `envelope`). Fix it with one
  `PUT /v1/policy` that lowers `exact` or raises the maximums.

Fix (egress records cover declared templates,
[#1267](https://github.com/rossoctl/moca/issues/1267)):

- `GET /v1/hosts/{host}/wanted`'s `egressSids` and `POST /v1/hosts/{host}/egress` took only a host's
  store-built workers, so a sandbox on a declared template (`SH_SANDBOX_TEMPLATES`, such as
  `default`) got no egress log: its events were counted `refused`, and the agent shipped none
  (`egressNotOurs`). A host's workers now also include the ones its inventory reports running
  (`memory.runningWorkers`), which names a declared worker on any deployment, credentials or not,
  and the declared workers `SH_EGRESS_HOSTS` gives it. The host agent reports every active
  `sbx-worker@` unit there, with or without a template record, so a declared worker installed from a
  `build-snapshot.sh` snapshot is covered too.

Change (the default policy admits the public registries): a deployment that has not stored a policy
now admits `<default>` and `docker.io`, `ghcr.io`, `quay.io`, `mcr.microsoft.com`, `gcr.io`,
`registry.k8s.io`, `public.ecr.aws`, `registry.access.redhat.com`, `icr.io` and `cgr.dev`, so a
self-serve create from one needs no `PUT /v1/policy` first. A stored policy does not change: an
admin adds the registries with one `PUT /v1/policy`. On a rollback to an image older than the
repository allowlist, take `docker.io` out of `allowedRegistries` first: a fresh deployment's
default now admits it, and an older image ignores `allowedRepositories`.

A long-poll wanted read for the host agent (#1281). Additive:

- `GET /v1/hosts/{host}/wanted` takes `wait` (0-25 s) and `since`. With `wait` the answer carries
  `version`, a digest of the wanted state (`run`, `stop`, `remove`, `preempt`, `starting`,
  `graced`); with `since` equal to it the request is held until the state changes or `wait` runs
  out. Without `wait` the answer is unchanged. A `since` without `wait`, or a malformed one, is
  `400 invalid_request`.

The policy read says what each profile rule means
([#1131](https://github.com/rossoctl/moca/issues/1131)). Additive:

- `GET /v1/policy` answers `rules`: each rule a profile's `requires` may name (X1, X10, X11, X12,
  X14, X15), keyed by its id, with a one-line `summary` of what a create on a profile requiring it
  must show. It is served from the definitions the create's checks act on, beside `policy` rather
  than in it, so the policy's `digest` is unchanged and an older client ignores it.
  `mocactl sbx policy` prints the server's line for each rule a profile requires, and its own for
  an older control plane; `--json` prints the answer as it came.

## 1.53.0

An admin reads the settings the control plane runs with. Additive:

- New route `GET /v1/admin/settings` (`getAdminSettings`, any admin; `mocactl sbx admin settings`):
  one entry per setting, `{key, scope, value | set, source, writeRole, writer}`. The deployment
  scope is the control plane's own settings as loaded at boot (`source` `env:<NAME>`, or `default`
  when the variable was unset); the policy scope is the template policy's fields
  (`policy:<field>`), with the policy's `digest` and `record` beside them; the host scope is what
  each template host's agent last reported (`host-report:<id>`; `no-report:<id>` for a
  configured host that never reported). A token, key or CA answers
  `set: true|false` and never its value; only an allowlist of public settings answers `value`. A
  read only: settings change on the routes and deploy steps each entry's `writer` names.

## 1.52.0

An activation names its build as the build routes do. Additive:

- `POST /v1/templates/{id}/activate` takes `build` as the build's `b-<26 hex>` handle (the one
  `POST /v1/templates` and `POST /v1/templates/{id}/builds` answer) as well as its build id, as
  `/v1/templates/{id}/builds/{build}` (`GET`, `DELETE`, its `cancel` and `reject`) and
  `POST /v1/templates/{id}/tags` already do. Before, a handle was refused `409 template_unavailable` ("no registered build of this
  template under that reference"). A retired build is `410 template_retired` by either, and a
  reference that names no registered build is refused as before.

## 1.51.0

A template create no host can build is refused, and a queued build says why it waits
([#1142](https://github.com/rossoctl/moca/issues/1142)):

- `POST /v1/templates` and `POST /v1/templates/{id}/builds` answer `503 no_build_host` on a
  deployment with no template host (`SH_TEMPLATE_HOSTS`), right after the `templates_not_enabled`
  gate. Before, the build was queued and stayed `queued` forever. Nothing is queued, recorded or
  counted against a quota.
- A `queued` build gains `waitingReason` when no host could claim it now: `no_fresh_host` (none has
  reported within `HOST_STALE_S`, 360 s today), `disk_floor` (every fresh host is below its disk floor) or
  `hosts_busy` (every fresh host is building as many builds as it may), and `no_build_host` for a
  build queued before the hosts were removed. Absent, a host can claim it at its next poll.

## 1.50.0

A trust removal never leaves a system-wide template self-attested
([#1168](https://github.com/rossoctl/moca/issues/1168)):

- `PUT /v1/policy` that removes a gate record's sha256 from `trustedGateRecords` is refused
  `409 system_wide`, with `templates` naming them and nothing written, when a build of a
  system-wide (promoted) template would become self-attested. Before, the template went private in
  effect but stayed system-wide: charged to nobody and placed first, while only its owner could use
  it. Demote it first; the removal then narrows it as it narrows any visible template.

## 1.49.0

Test users take per-subject quotas ([#1170](https://github.com/rossoctl/moca/issues/1170)).
Additive:

- `PUT /v1/quota/{subject}` takes a test user, `test:1` to `test:<SH_TEST_USERS>`, on a deployment
  with test users (ADR-0045), so one test user can be given its own quota or memory allowance.
  Elsewhere a `test:` subject is refused `400 invalid_request` as before, and the refusal names the
  test-user range only where there is one.
- The policy's `quotaBySubject` takes a canonical `test:<n>` key. One left after test users are
  turned off names a subject no login mints: it is kept, and it has no effect.

## 1.48.0

Priority and preemption: system-wide templates are placed first, and idle personal workers give
way (template auto-install, [#1139](https://github.com/rossoctl/moca/issues/1139), self-serve
templates design §7). Additive:

- Placement orders the wanted builds in two classes, system-wide (owned and `systemWide`, and
  built-in) then personal, each in lease order. A personal build placed but not yet started may
  lose its place to a system-wide one leased later; `GET /v1/hosts/{host}/wanted`'s `run` follows
  the new order. A personal lease never displaces anything, first use included.
- `POST /v1/templates/{id}/activate`: a system-wide lease that fits no holder (memory or the
  active limit), or that would displace only personal builds, is kept when stopping idle personal
  workers on one of its holders would let it fit. Its `200` gains optional `readiness: activating`
  and `queued: true` (`host` is null). It is refused `409 no_active_slot` only when it would fit
  nowhere even with every such worker stopped, or when only a host whose agent does not report
  `limits.preempt` could make room.
- `POST /v1/hosts/{host}/inventory` takes an optional `limits.preempt` (boolean): the agent handles
  `preempt`. Absent or false (an older agent): no worker on the host is ever asked, and nothing is
  stopped there.
- `GET /v1/hosts/{host}/wanted` gains `preempt`, an array of `{template, buildId, worker, for}`:
  the idle personal workers this host is asked to stop to make room for the system-wide build
  `for`. Who is picked: the fewest, the most recently started first; never a system-wide or
  declared worker, one a pinned session holds, one on a stale or braked host, one preemption
  stopped less than 600 s ago that started again since, or one that answered busy less than 60 s
  ago. While asked, the personal build stays in `run` and the system-wide one is not in it yet;
  after `detached` (`reason: preempted`) the personal build leaves `run` (keeping its leases) and
  the system-wide one enters it; after `preempt_refused` nothing moves. An ask ages from its first
  listing: unanswered for 60 s, it stops counting and its worker is not asked again for 60 s. An ask
  the plan no longer lists ends; a worker not yet stopped keeps running.
- `POST /v1/hosts/{host}/workers/report` takes a new event, `preempt_refused` (code `busy`; no
  record, `recorded: null`; the worker is not asked again for 60 s), and `detached` with
  `reason: preempted`, which writes a `deactivate` record by `host:<host>` with `event: preempted`
  and `for`.
- `ReadinessReason` gains `preempted`: a personal build, still leased, whose idle worker was
  stopped for a system-wide build, until its worker attaches again. Its owner's charge stays while
  its leases stand.
- `TemplateBuild.queued` is also true, with no `queuePosition`, for a system-wide build waiting for
  room; such a build reads `activating`, not `unavailable`.
- `POST /v1/sandboxes/{id}/token`: on a sandbox whose host-managed build's worker is not attached
  (or is asked to make room), and which is not refused `template_unavailable`, the mint takes a
  first-use lease for the caller (`reason: first_use`, the same refusals and charge) and answers
  `409 template_not_active` with `readiness` and `Retry-After`; a caller already holding a live
  lease is only answered the wait. A personal build that can't be placed answers
  `409 no_active_slot` with `Retry-After`; a lease over the quota `429 quota_exceeded`. `not_held`
  right after a build is a wait. The workspace is kept. A mint with `{ "activity": false }` never
  waits and takes no lease: it mints as before.
- The relay (`sandbox/v1`) answers a draining worker's refusal of a new Exec (`worker_stopping:`)
  with the retryable gRPC status `UNAVAILABLE`, not `INTERNAL`: the command never started.
  `mocactl` sends such an Exec once more after a fresh mint, and waits out the mint's 409s for up
  to 10 minutes (60 s for an MCP tool call), saying why; Ctrl-C ends the wait.

A control plane older than 1.48.0 sends no `preempt` (and ignores `limits.preempt`), so a current
agent stops nothing for it and never sends `preempt_refused`; an agent older than it reports no
`limits.preempt`, so its host is never asked.

## 1.47.0

The host agent's own installs (template auto-install,
[#1139](https://github.com/rossoctl/moca/issues/1139), self-serve templates design §4.1, §4.3).
Additive:

- An activation of a build registered since its host's last inventory answers `409 no_active_slot`
  with `reason: not_held` and `Retry-After: 15`, keeping no lease, instead of
  `409 template_unavailable`: the host lists the new snapshot at its next inventory, so
  `activate --wait` right after `follow` waits for it. Up to 6 minutes after the registration
  (`HOST_STALE_S`); a snapshot still not listed then is refused as before.

- `POST /v1/hosts/{host}/workers/report` takes a new `refused` code, `not_agent_installable`: an
  agent that installs workers was refused the worker's token `403 forbidden` (as for a build
  registered under an image-digest worker id, which fails `W.id`, or a build this host's last
  inventory does not hold), and reports the control plane's message as the reason. The build reads
  `readinessReason: not_installed` whatever the host's `agentInstall` says: an operator installs
  its worker, or its owner makes a new build. The agent asks for the token again no sooner than
  5 minutes after. A control plane older than 1.47.0 ignores the code and takes the report as one
  with none.

## 1.46.0

Admins promote a template to system-wide, and list who owns templates
([#1139](https://github.com/rossoctl/moca/issues/1139), self-serve templates design §6, §8.2).
A system-wide template is charged to nobody. Nothing changes for a deployment where no admin
promotes a template. Additive:

- New routes `POST /v1/templates/{id}/promote` (`promoteTemplate`) and
  `POST /v1/templates/{id}/demote` (`demoteTemplate`), no body, the `admin` role only (else
  `403 forbidden`, "changing a template's system-wide state requires the admin role"). Both
  answer `200 {templateId, systemWide, subject, record}` (the new `SystemWideChange` schema) and
  are idempotent: an unchanged state answers `record: null`. A change writes a `promote` record,
  `{from, to}`, by the admin, on the template's stream (a new provenance record kind, which
  `verify-provenance.py` accepts), and a `template_promoted` or `template_demoted` audit line. A
  promotion is refused `409 not_shareable` unless the template's effective visibility is
  `deployment` and no build of it that is registered or on its way there is self-attested now. A
  built-in template (no owner) is `400 invalid_request`. A demotion is never refused for the
  owner's allowance: running leases stay, and the owner's next activation over it is refused.
- `Template` gains `systemWide` (a boolean) and `kind`: `built-in` (no owner), `system` (owned and
  system-wide) or `personal`.
- A system-wide template's builds, later ones included, are charged to nobody: they leave the
  owner's `usedMib` (and `GET /v1/quota`'s `charged`) at once, an activation of one checks no
  quota (neither a memory allowance nor `active`), and a new build of it is never refused
  `403 templates_not_enabled`, on `POST /v1/templates` with its id or on
  `POST /v1/templates/{id}/builds`. It still starts on demand, by lease, and stops as any store
  template does.
- `PATCH /v1/templates/{id}` refuses `visibility: private` for a system-wide template with
  `409 system_wide` ("demote it first").
- New route `GET /v1/template-owners` (`listTemplateOwners`, the `admin` role only):
  `200 {owners: [{owner, templates: [{id, kind, buildId, costMib}], neededMib, allowance}]}`, one
  entry per owner sorted by subject, listing their templates that have a registered default build
  (`kind` `personal` or `system`). `neededMib` is the `costMib` of the union of each personal
  template's registered default build and every build of the owner's personal templates charged
  now (a superseded one still leased included), each worker once, so an allowance written at it
  is never already exceeded; and
  `allowance` is the owner's memory allowance now (`{limitMib, source}`), or `null` where no
  allowance rule applies. Declared templates are not listed. It sits outside `/v1/templates/`, so
  no template id is reserved.
- The `Error` code enum gains `not_shareable` (409) and `system_wide` (409).

## 1.45.0

A per-user memory allowance for personal templates
([#1139](https://github.com/rossoctl/moca/issues/1139), self-serve templates design §5). An admin
enables a user by giving them a memory allowance, `quota.memoryMib`. With `SH_WORKER_TOKENS` off
and no `memoryMib` set anywhere, the default, nothing changes: no allowance rule applies and
`active` counts as before, but for leases on declared (owner-less) templates, which no longer take
an `active` slot. With it on, a missing `memoryMib` reads as 0. Additive, but for
`deactivate`'s `all` (below):

- `Quota` gains `memoryMib` (optional, a whole number, 0 or more), in the default and in each
  override; an override without it has the default's. With neither set, it reads as 0 when
  `SH_WORKER_TOKENS=1`, and no allowance rule applies when it is off.
- A template create (`POST /v1/templates`) or a new build (`POST /v1/templates/{id}/builds`) is
  refused `403 templates_not_enabled` ("making templates isn't enabled for you on this deployment;
  ask an admin") when the template's owner (the caller, for a new id) has an allowance of 0. It is
  the first check, judges the owner (an admin adding a build to another subject's template is
  gated by that owner's allowance, and the message names the owner; a caller who is neither the
  owner nor an admin is judged on their own allowance, so the gate never reveals a private
  template), and writes an audit-log line, no record. A declared or imported template (no owner)
  is never gated for an admin; anyone else, who can't write it, is judged on their own allowance.
  The `Error` code enum gains `templates_not_enabled` (403).
- `POST /v1/templates/{id}/activate`: a personal template's builds are charged to its owner,
  whoever uses them, at `costMib` (the guest RAM plus 128 MiB), while anyone holds a live lease on
  one or its worker runs or is busy on a fresh host. When the owner has an allowance rule, an
  activation over it is refused `429 quota_exceeded` with `quota: memory` and the new `Error`
  fields `owner`, `limitMib`, `usedMib`, `costMib` and `heldBy`, a list of
  `{template, buildId, costMib}` (a caller who is not the owner sees only the templates it can
  see). A lease on a build already charged is never refused. With an owner allowance the caller's `active` does not
  apply; without one it applies as before, counting only leases on such builds. A declared
  template's activation checks no quota.
- `GET /v1/quota` gains `memory`: `{limitMib, usedMib, source, charged}` (`source` is `subject`,
  `default` or `unset`, the last read as 0), or `null` when no allowance rule applies.
- `PUT /v1/quota/{subject}` takes any non-empty subset of `templates`, `buildsQueued`, `active`,
  `owned` and `memoryMib` (the new `QuotaWrite` schema). A counter left out keeps the target
  override's value, or, for a subject with no override yet, the default's; `owned` and
  `memoryMib` left out keep the target's own. `?expect=` is still the whole quota as read,
  `memoryMib` included when set.
- `POST /v1/templates/{id}/deactivate` with `{all: true}` releases everyone's leases for the
  template's owner too, not only an admin; its `deactivate` record names the caller. Anyone else
  sending `all: true` is now refused `403 forbidden` (before, it was ignored and released only
  the caller's own leases), and an `all` that is not a boolean is `400 invalid_request`.

## 1.44.0

Control-plane-signed worker tokens for store-built workers, behind `SH_WORKER_TOKENS`
([#1139](https://github.com/rossoctl/moca/issues/1139), self-serve templates design §3, §4.3,
§4.4), and egress for store-built sandboxes ([#1130](https://github.com/rossoctl/moca/issues/1130),
[#1146](https://github.com/rossoctl/moca/issues/1146)). With `SH_WORKER_TOKENS` off, the default,
the token route answers `worker_tokens_off` and registration and rebuilds work as before; the new
report events and the two egress fixes are not behind the setting. Additive:

- New route `POST /v1/hosts/{host}/workers/{worker}/token` (`hostWorkerToken`, the host's bearer,
  no body; #1139): `200 {token, expiresAt}`, a `moca-worker+jwt` that admits one worker id to the
  relay, issued only for the worker of a registered, host-managed build, named from its handle,
  to the host that built it while that host still holds it. Refused with `403 worker_tokens_off`
  (the feature is off), `403 forbidden` (not the building host, not held, a declared template's
  worker, or an id not named from the build's handle) or `404 unknown_build` (no registered,
  host-managed build has the worker). An issue is audited as `worker_token_issued` with its `jti`,
  never the token, and writes no provenance record.
- `POST /v1/hosts/{host}/workers/report` takes two new events (#1139): `installed`, which clears
  the host's stored refusal for the build as `attached` does, and `install_failed`, which needs a
  `reason` and is stored and repeated as a refusal with code `install_failed`. Each is an
  `activate` record by the host.
- The `Error` code enum gains `worker_tokens_off` (403) and `unknown_build` (404) (#1139).
- Registration gains two rules with `SH_WORKER_TOKENS=1` (#1139): `W.id` (the template record's
  worker is `sbx_<template id, - as _>_<the first 12 hex of the handle after "b-">`) and
  `W.declared` (it is not a declared template's worker). With the feature on, a `--build-tag`
  rebuild supersedes the build its `rebuildOf` names by that link, and the tags that named the old
  build move to the new one, each with a `tag` record by `policy`. With it off, neither rule runs
  and a rebuild supersedes by an equal manifest hash, as before. The rebuild has its own worker, so
  the token mint for a sandbox on the superseded build answers `410 template_retired` once that
  build's worker is gone.
- `SH_EGRESS_HOSTS` accepts an empty `workers` list for a host id that is in `SH_TEMPLATE_HOSTS`
  ([#1130](https://github.com/rossoctl/moca/issues/1130)), so a template host with no curated
  worker can serve egress.
- `POST /v1/egress/credential` answers for a ready sandbox on a store build that asked for egress
  (`egress: true`) when the calling egress host is the template host that built it, still in
  `SH_TEMPLATE_HOSTS` ([#1146](https://github.com/rossoctl/moca/issues/1146)). Before, it answered
  `404 sandbox_not_found`, since no egress host's `workers` lists a store-built worker. Not behind
  `SH_WORKER_TOKENS`.

## 1.43.0

Readiness says why a template's worker won't start, and the sandbox token mint refuses a sandbox
whose worker won't come back
([#1139](https://github.com/rossoctl/moca/issues/1139), self-serve templates design §4.3, §7.4).
Additive:

- `ReadinessReason` gains `not_installed`, `start_failed` and `install_failed`. A build placed on a
  host, its worker not attached, reads `unavailable` with one of these when that host's last
  `refused` report says its worker won't start without someone acting: not installed (and the host
  does not install it itself), its start failed, or its install failed (`install_failed` appears
  only where the host agent installs workers itself, with template auto-install). They apply
  whether template auto-install is on or off; only the host the build is placed on counts, and the
  worker's `attached` report, or an inventory listing the build running, clears them. Before, such a build read `activating` until someone
  noticed.
- `POST /v1/hosts/{host}/workers/report` takes an optional `code` on `refused`: `not_installed`,
  `no_record`, `memfile_mismatch`, `start_failed`, `install_failed`, `worker_tokens_off` or `busy`.
  A code this control plane doesn't know is ignored, and the report is still taken. A report with
  no code (an older agent) gives no readiness reason, as before. A repeated refusal is now judged
  by its reason and its code.
- `POST /v1/hosts/{host}/inventory` takes an optional `limits.agentInstall` (boolean, default
  `false`): whether the agent installs a missing worker itself. While it is `false`, a
  `not_installed` refusal reads `not_installed`.
- `POST /v1/sandboxes/{id}/token` answers `409 template_unavailable`, with `readiness: unavailable`
  and `reason` (`not_installed`, `start_failed`, `install_failed` with `Retry-After`,
  `memfile_mismatch`), for a sandbox whose worker the relay does not list and won't start without
  someone acting. No lease is taken and nothing is written. Retry-After for `install_failed` is the
  time to the host's next install attempt, 5 minutes after the failed one. A mint whose presence
  cannot be read, or on any other readiness, answers as before.
- `POST /v1/sandboxes` and `POST /v1/sessions` (a session's sandbox template) refuse such a build
  at once with the same `409 template_unavailable` and reasons, and take no lease. Before, they
  took one (an activating build) and answered `409 template_not_active` with Retry-After, so a
  client waited for a worker that would not start.

## 1.42.0

`POST /v1/sandboxes` accepts an optional `Idempotency-Key` header
([#1094](https://github.com/rossoctl/moca/issues/1094)). Additive:

- Clients may send `Idempotency-Key` (1–255 ASCII characters matching `[A-Za-z0-9._:-]`) on
  `POST /v1/sandboxes`. Replaying a completed create for the same subject and request payload
  within 24 hours returns `201` with the original `Sandbox` and `Idempotency-Replayed: true`
  without creating a duplicate sandbox or consuming a second quota slot.
- Reusing an `Idempotency-Key` with a different payload answers `409 idempotency_conflict`;
  concurrent duplicate requests while the first create is still in flight answer
  `409 idempotency_in_flight` with `Retry-After: 1` for as long as that create runs, however long
  it queues. If the control plane serving it dies mid-request, the key is free again within 60
  seconds, so a retry after that creates.
- A key whose sandbox has since been deleted or has expired answers `409 idempotency_conflict`
  rather than replaying it; the client sends the create with a new key. During maintenance a retry
  answers `503 maintenance`, as every create does, replay included.

The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.10.0: the whole
client surface is under `/v1` ([#508](https://github.com/rossoctl/moca/issues/508)). Additive:

- `GET /v1/runs/status` is the canonical run-status route. `GET /runs/status`, the pre-`/v1` path,
  stays as a supported, frozen alias with no removal date (decision 3) — the same handler, so the
  same auth, parameters and responses. Nothing had to migrate.

## 1.41.0

The control plane bounds concurrent `POST /v1/sandboxes` requests per replica
([#1094](https://github.com/rossoctl/moca/issues/1094)). Additive:

- `Error.error` gains `server_busy` (HTTP 503 with `Retry-After`).
- `POST /v1/sandboxes` answers `503 server_busy` with `Retry-After: 1` when in-flight
  creations reach `SH_SANDBOX_MAX_CONCURRENT_CREATES` (default 16) instead of queueing unboundedly
  in memory.

## 1.40.0

An operator can stop new work before a restart
([#1066](https://github.com/rossoctl/moca/issues/1066)). Additive:

- The policy takes an optional `maintenance` (`PUT /v1/policy`, an admin's, recorded as every
  policy change is). While true, `POST /v1/sandboxes` and `POST /v1/templates/{id}/activate` — and
  the activation lease a sandbox or session create takes on first use — answer `503 maintenance`
  with `Retry-After: 30`. Execs, deletes, lease releases and every read go on, so an operator
  drains to 0 live sandboxes (`GET /v1/sandboxes?all=1`) and restarts without a create landing
  just after the count.
- A deployment with no policy store (`SH_PROVENANCE_DIR` unset) has no flag to hold and is never
  in maintenance.

## 1.39.0

Owners choose when an idle lease drops its page cache
([#1011](https://github.com/rossoctl/moca/issues/1011)). Additive:

- `POST /v1/sandboxes` and `PUT /v1/sandboxes/{id}/mode` take an optional `cacheDropS`, 30 s to
  `SH_SANDBOX_CACHE_DROP_CEILING_S` (default 1800). Omitted, it is stored as 0: the worker's
  `SH_LEASE_CACHE_DROP_S`.
- A sandbox carries `cacheDropS`, and its sandbox token the `cache_drop_s` claim, clamped to the
  ceiling as it is when minted. A token without the claim reads as 0.

## 1.38.0

Push notifications for a subject's paused and finished subagents
([#394](https://github.com/rossoctl/moca/issues/394)). Additive: three new routes, each
authenticated and scoped to the caller's own subject.

- `GET /v1/notifications` reads the caller's own config: `sinks`, `states`, the sweep's `cursor`,
  `lastDeliveryAt`, `failures`, `mutedUntil`, and `secretMissing` when a webhook sink has no signing
  key to deliver with. That sink is then skipped rather than retried -- no retry can mint a key --
  so a second, working sink keeps receiving; `secretMissing` is the only signal, and re-`PUT`ting
  mints a fresh key.
- `PUT /v1/notifications` stores or replaces it: `sinks` (one `webhook`, one `ntfy`, or both -- a
  sink's `url` must be allowed by the deployment's `MOCA_NOTIFY_ALLOW`) and an optional `states`
  (defaulting to `[paused, failed, lost]`, drawn from every terminal state but `queued`/`running`;
  `lost` is a default because the reaper writes it for a turn nobody picked up, leaving no result
  and no reason behind). A
  `webhook` sink's HMAC signing key is minted here and returned as `webhookSecret` in the response
  body ONLY -- there is no route that reads it back, and a later PUT rotates it, which immediately
  stops the old key verifying. An `ntfy` sink's `token` is stored the same way and likewise never
  echoed; omitting it on a re-PUT keeps the stored one, but a re-PUT that also moves the sink to a
  different HOST is refused (`invalid_request`) rather than sending a token authorized for one
  server to another. Resend `token` to move an authenticated sink, or `DELETE` the config first to
  move it anonymously. The sweep enforces the same binding when it delivers, so a stored token is
  never attached to a host it was not authorized for even if the two somehow disagree.
- `DELETE /v1/notifications` removes the config and both stored secrets; a second `DELETE` is a
  204, same as removing nothing.
- A background sweep (not a route) delivers: `POST` to a `webhook` sink carries
  `X-Moca-Signature: sha256=<hex>`, an HMAC-SHA256 over `<timestamp>.<rawBody>` with the sink's own
  key, plus `X-Moca-Delivery` and `X-Moca-Timestamp`. `X-Moca-Delivery` is the batch's head cursor,
  not a fresh id per attempt, so a retry of the same unadvanced batch carries the same id and a
  receiver can dedupe on it (at-least-once is the contract, ADR-0015). A retry whose batch GREW in
  the meantime carries a new id, so dedupe does not cover that case and a receiver can see an event
  twice. An `ntfy` sink is posted to
  its server's JSON publish endpoint, with its token as a bearer header when one was given.
- The feature is off end to end until the deployment sets `MOCA_NOTIFY_ALLOW`: a `PUT` refuses
  every sink with `invalid_request` naming the unset variable, and the sweep that would deliver
  never starts reading streams. The list is re-checked on every delivery, not only at the `PUT`, so
  taking a host back out stops the sinks already stored under it; that sink is skipped and a
  co-sink on a still-listed host keeps receiving, and only a subject left with no listed sink sees
  `failures` climb.
- A push with a gate on it links to an approval page that 404s until the login-gated approval page
  ([#467/B8b](https://github.com/rossoctl/moca/issues/467)) lands.
- The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.9.0: `/v1/turn`
  and `/turn` answer `400 model_config_invalid`, not `500 internal_error`, for a model config the
  harness cannot resolve, with a `message` naming the fix. `/runs` and async turns still report a
  generic failure.

## 1.37.0

A gate can be given a deadline ([#393](https://github.com/rossoctl/moca/issues/393)). Additive: two
optional fields on the async submission, one new field on the status read, and two refusals for
submissions that were accepted and then did the wrong thing.

- `gateDeadlineS` bounds how long THIS turn's gate may stay unanswered, and `onTimeout` (`abort` or
  `reject`, default `abort`) says what the control plane decides when it expires. There is no
  `approve`: an unanswered gate is never read as consent.
- Every bound is a ceiling and the tightest wins -- the deployment's `MOCA_GATE_DEADLINE_S`
  (default `0`, never), the submission's `gateDeadlineS`, and the turn record's own TTL. A
  submission may ask to be bounded sooner and never later.
- The deadline is carried onto a resume, so a second gate on the same work is bounded too.
- ONE open gate per session: a submission asking for a gate is `409 gate_pending` while the session
  has an unanswered paused turn, and also while an earlier gated turn of the session is still
  `queued` or `running` -- that turn has not opened its gate yet, but it will. The gate lives in the
  session's own durable state, so a second gated turn used to park on the open gate and take the
  decision meant for the first. Ungated turns are never refused by this.
- `requireApproval` on a `converge` submission is `400 invalid_request` instead of a silently
  dropped flag, which ran an ungated turn for a caller who asked for a gate. That kind asks with
  `item.require_approval`.
- `TurnStatus.resumeOf` names the paused turn a resume answers the gate of, so a client holding only
  the new turn's id can walk back to the one that asked.
- `gateDeadlineS` and `onTimeout` on a submission that asks for no gate are `400 invalid_request`
  rather than stored and never read: the gate index is armed only when a turn pauses, so a caller
  who set a deadline on an ungated turn had none and would have learned it only when the gate it
  expected never expired.

## 1.36.0

A human gate works on any leaf kind, and an async one is resolved over HTTP
([#393](https://github.com/rossoctl/moca/issues/393)). Additive on the wire: one new route and one
new field. The data plane's twin goes to 1.8.0.

- `requireApproval: true` on a `POST /v1/sessions/{id}/turns` submission of the `prompt` or `solve`
  kind gates the turn on a human decision: the leaf's first action is a `request_approval` call, and
  the turn ends `paused` with the gate on its result. Until now only a `converge` leaf could ask,
  with `item.require_approval`, which is unchanged.
- `POST /v1/sessions/{id}/decision` answers that gate with `{gateId, action, feedback?}` and `202`s
  with a NEW turn id. A paused turn is terminal and is never reopened, so the resume is a fresh turn
  carrying the paused one's envelope plus the decision, linked by `resumeOf`; everything it spends —
  model, credential name, sandbox tier, caps — is copied from the paused record, so resolving a gate
  cannot change what the turn runs.
- Re-sending the same decision while its resume is still live answers `202` with that same turn id.
  Otherwise `409 gate_not_pending`: no paused turn, a `gateId` that is not the pending one, or a
  gate already answered. The caller's move in all three is to re-read the turn.
- The data plane (1.8.0) documents `requireApproval` and `decision` on the `prompt` and `solve` run
  envelopes, which is how a synchronous run asks for and resolves the same gate.

## 1.35.0

`GET /metrics` reports a second counter and is served on both route profiles
([#823](https://github.com/rossoctl/moca/issues/823)). Additive: no route added or removed, no
existing field changed.

- `counters.credential_nonprimary_kek_reads` counts stored credentials opened under a **retired** key
  of the `SH_CREDENTIAL_KEK` ring. Re-sealing is write-driven, so a credential nobody writes keeps the
  old key; this is the terminating condition of a KEK rotation, and the retired key may only be
  dropped once the counter stops moving. Not deduplicated — one per stale read, so a long-lived
  process cannot look clean while credentials are still stale. The matching log line names which
  credential; this answers whether any.
- `GET /metrics` moves from the `harness` profile to **both** profiles. It was harness-only while
  `async_quota_refusals` was the only counter, which is structurally zero on `sandbox` (no turns).
  The sandbox profile is the only one that runs a file or Vault credential store with egress
  credentials, so it is the only profile where the new counter can move — and harness-only made it
  the one profile that could not read it. Still admin-only, and still unversioned (an operator
  surface, not client API).

## 1.34.0

A client is told about turn state changes instead of polling for them
([#392](https://github.com/rossoctl/moca/issues/392)). Additive on the wire: one new route.

- `GET /v1/events` streams the caller's own turn transitions as Server-Sent Events, oldest first,
  resumable by the cursor each event carries (`?since=<cursor>`). Each `turn` frame's data is the
  new `TurnEvent`: the session, the turn, the state, the attempt count, and the terminal reason or
  the gate when there is one. Without `since` the stream starts from now.
- Events are retained as long as a turn record (`MOCA_TURN_RESULT_TTL_SECONDS`) and bounded to the
  newest 500 per subject. A client whose cursor fell out of that window — including a subject idle
  long enough to lose the whole log — is told so by a `gap` frame before any transition, rather than
  silently resuming with a hole. `since=0-0` asks for everything retained and is never a gap: it is
  not a cursor the service issues, so its holder cannot have missed one.
- Deleting a session does not delete the events already emitted for its turns; they age out with the
  rest of the subject's log. An event names a session that `GET /v1/sessions/{id}` may 404.
- A stream is scoped to the token's subject, and the server ends it after an hour.

## 1.33.0

A retire no longer strands a template's `default` tag on a retired build
([#909](https://github.com/rossoctl/moca/issues/909)). Additive on the wire: one field on three
answers.

- A retire (`DELETE /v1/templates/{id}/builds/{build}` or `POST /v1/templates/{id}/retire`) that
  ends the build `default` names moves `default` to the newest registered build it leaves, writes a
  `tag` record for the move (as an owner's tag does) and says so in the answer's new `default`
  (`DefaultTagMove`: the build it names now, the one before, the record). Before, `default` kept
  naming the retired build, and every create through a bare id was refused `410 template_retired`
  while another build was registered.
- A reject (`POST …/builds/{build}/reject`) of the build `default` names moves it the same way,
  and its answer gains `default` too: a create naming a rejected build answers
  `400 unknown_template`, so leaving `default` there was worse than a retire.
- With no registered build left, `default` stays and `default` in the answer is null, and the next
  build to register takes `default`, with a `tag` record (until now only a template's first build
  did).
- The `410 template_retired` for a tag that names a retired build now names the tag and the fix
  (tag another build, or pin one).
- A superseding rebuild is unchanged: it keeps the twin's id, so its tags already follow.

## 1.32.0

An async turn's assistant reply is fetchable
([#381](https://github.com/rossoctl/moca/issues/381)). Additive: a second artifact kind on an
existing route, no new route or field, and the data plane is untouched.

- `GET …/turns/{turnId}/artifacts/{kind}` now serves `text` as well as `patch` — the reply whole,
  as `text/plain; charset=utf-8`. Until now `TurnStatus.result.summary` was the only way to read a
  prompt turn's answer, clipped to `MOCA_TURN_SUMMARY_BYTES` (2048), so a longer answer could not be
  read back at all; #390 moved the text out of the polled body without giving it a route.
- `TurnStatus.result.artifacts[].kind` gains `text`, listed after `patch`. A `text` entry carries no
  `sha256`: nothing hashes the reply on the way in, and the fetch route hashes the bytes it serves
  for the `ETag`. A client that reads `artifacts[0]` and assumes `patch` must check `kind` — a
  prompt turn that edited no files now has one entry, and it is `text`.
- A capture refused for size (`workspace.patchRefused`) previously had no artifacts at all; it now
  has its `text`. The patch is still absent, for the same reason as before.

## 1.31.0

A workspace reset on the session's own sandbox is reported
([#338](https://github.com/rossoctl/moca/issues/338), option 2). Additive on the wire: no new
field, route or frame, and no change to the sandbox protocol.

- `GET /v1/sessions/{id}/resources`: `placement.workspaceReset` now also records a workspace that
  was reclaimed where the session is. Its `from` is then the sandbox the session is still on, not
  one it left.

The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.7.0: the
`workspace_reset` frame's and `TurnPlacement.workspaceReset`'s `reason` gains `reclaimed`. The
harness keeps a marker file (`.moca-session`, holding the workspace key) in the session's
workspace and records in the session's log that it wrote it; a later turn that finds the record
but not the file reports the reset before the agent runs, and tells the model in a separate
message (`workspace_reset`) beside the prompt, which is left as sent. A client that does not know `reclaimed` should treat it as any reset: the earlier
files are gone. `mocactl` before this release prints it as a gone sandbox.

## 1.30.0

Per-turn budgets, and cancelling a turn that is already running
([#391](https://github.com/rossoctl/moca/issues/391)), per the
[async fan-out spec](../specs/2026-11-05-p6-async-fan-out-design.md) §4.3 and §4.5. The data plane's
twin goes to **1.6.0** with it. One **narrowing** on the wire, deliberate and named below — allowed
because `/v1` is Preview ([maturity](../reference/maturity-and-lifecycle.md)), and recorded here
because that is what Preview requires.

- `caps.costUsd` is **removed** from `POST /v1/sessions/{id}/turns`; a submission that names it is
  refused `400 invalid_request`, with a message pointing at `caps.tokens`. It was accepted and
  recorded and never enforceable — nothing in MOCA prices a token — so every caller that set it got
  an unbounded turn and no warning. Refusing it is the honest answer; a caller wanting a spend bound
  uses `caps.tokens`.
- `caps.tokens` and `caps.wallClock` are now **enforced**. A turn that reaches its token cap has its
  tool calls refused from that point and ends `failed` with `result.reason: "budget"`; so does one
  that outruns `wallClock`, counted from the moment a worker dequeues it and clamped to the
  deployment's `MOCA_TURN_MAX_S`. The data plane's `budget` joins the failed-reason enum, and its
  `TurnResult` gains `budgetExceeded` (the loop reports `end_turn` when every call was refused, so
  the cap firing is otherwise invisible). Both caps are **per delivery**: a worker that dies mid-leaf
  has its turn redelivered, and the retry gets a fresh token budget and a wall clock anchored at its
  own dequeue, because a retry must not fail on its predecessor's spend. Across a turn's deliveries
  the aggregate can therefore reach the cap times the delivery limit (three).
- **`subject_quota_exceeded` on the data plane's `/v1/turn` now counts the caller's running queued
  turns too.** `SH_TURNS_PER_SUBJECT` is one budget per subject across both paths, so a caller whose
  async fan-out is executing can be refused an interactive turn it would previously have been given.
  Nothing new on the wire -- the same 429, the same code -- but the condition is wider. On the queue
  side there is no refusal at all: an entry claimed past its owner's cap is handed back unrun and
  retried, with its attempt budget untouched. This bounds MIXED load only -- a worker runs one queued
  leaf at a time, so an owner's async-only fan-out never reaches the cap, and the queue is still one
  FIFO stream. A deep async backlog from one owner therefore still delays another owner's async turn.
  (Since then: `MOCA_ASYNC_RUNNING_PER_OWNER` bounds that one too, cluster-wide, and is off unless
  an operator sets it. No wire change, so it has no section of its own.)
- `DELETE /v1/sessions/{id}/turns/{turnId}` now cancels a **running** turn as well as a queued one.
  It answers `202` with `{turnId, state: "running", cancelRequested: true}`; the worker stops the
  leaf within a few seconds, releases its sandbox, and the turn reaches `cancelled`. `409`
  `turn_not_cancellable` is now only for an already-terminal turn, and a leaf that finishes first
  stays finished — which is why both answers are `202`.
- `TurnStatus` gains `cancelRequested` (`true` only on a running turn whose cancel is in flight), and
  its `result` documentation is corrected: a leaf result of `aborted` reads `state: "cancelled"`, not
  `failed`. That has always been the behaviour; cancel is what makes it load-bearing.
- `POST /internal/turn-credentials` returns `turnExp` in **every** tenancy mode, not only `grant`:
  it is the deadline the worker enforces, so a single-tenant deployment got an unenforceable
  `caps.wallClock` without it. `caps.costUsd` is gone from that body too.

## 1.29.0

A per-source bound on login starts ([#716](https://github.com/rossoctl/moca/issues/716)).
Additive.

- `POST /v1/auth/device` now documents its `429 quota_exceeded`, which the oidc provider has
  answered since it shipped (the 10,000-state total cap) and which now has a second cause: one
  client address holding `SH_OIDC_MAX_PENDING_PER_SOURCE` (default 20) live login states. The
  message tells the two apart ("...from this address"); the code and the status are the same. The
  address is the socket peer, or the X-Forwarded-For entry `SH_TRUSTED_PROXY_HOPS` names (the
  socket peer when the header holds fewer entries than that). The GitHub provider is unchanged.
- For a deployment with its own `PendingAuthStore` (the control plane's extension point for a
  shared pending-login store): `put` now answers which bound refused the entry (`'parked'`,
  `'full'` or `'source_full'`) instead of a boolean. A store still answering the boolean keeps
  working: `true` reads as parked and `false` as the total cap's refusal. To enforce the
  per-source bound, a store answers `'source_full'`.

## 1.28.0

A config bundle's format version, checked where a bundle is stored and where it is applied
([#510](https://github.com/rossoctl/moca/issues/510)), per the
[change policy](../harness/reference/change-policy.md#version-markers) (decision 7). Additive on the wire.

- POST /v1/config-bundles refuses a bundle whose `format.json` names a format newer than this
  release reads, or is not a format version, with `400 invalid_request` and the reason in
  `message`. A bundle without `format.json` is format 1, so every bundle stored before it existed
  keeps its digest and stays usable.

The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.5.0: POST /v1/turn
answers `422 config_bundle_unsupported` when the session's bundle is stored and intact but in a
format the harness does not read, with the reason and what to upgrade in `message`, on the sync
path and before the first SSE frame alike; after it, the terminal `error` frame carries the same
reason.

## 1.27.0

The base URL says what it is ([#779](https://github.com/rossoctl/moca/issues/779)). Additive on the
wire.

- `GET /` answers `200` with a short `text/plain` page on every profile: that this is a Moca control
  plane, where its API is (`/v1`, and `GET /v1/discovery`), how to install `mocactl` and log in, and
  that a sandbox's egress is an allowlist the operator extends. Before, it was the unknown-path
  `404 not_found`. The page names no URL of the deployment and echoes nothing of the request. Its
  wording is not a contract: a client reads `/v1/discovery`.

## 1.26.0

Per-turn artifacts and a bounded status read
([#390](https://github.com/rossoctl/moca/issues/390)), per the
[async fan-out spec](../specs/2026-11-05-p6-async-fan-out-design.md) §4.4 and §9.2. The data plane's
twin goes to **1.4.0** with it. One **narrowing** on the wire, deliberate and named below — allowed
because `/v1` is Preview ([maturity](../reference/maturity-and-lifecycle.md)), and recorded here
because that is what Preview requires.

- `GET /v1/sessions/{id}/turns/{turnId}` no longer inlines the turn's OUTPUT. `result.patch` and
  `result.text` are **removed** from that body: the route is polled, and a 4 MiB patch rode every
  poll. In their place, additively: `result.summary` (one line — the assistant's text, a gate's
  summary, the patch's diffstat or the failure's reason — clipped to `MOCA_TURN_SUMMARY_BYTES`,
  default 2048 bytes), `result.artifacts` (`[{kind, bytes, sha256?}]`) and `result.workspace` on a
  solve result as well as a `responded` one. The synchronous `POST /v1/runs` and `GET /runs/status`
  bodies are untouched — they still carry `patch` and `text` in full.
- The same cap now holds every **model-written** string in that body, not just `summary`:
  `result.verdict.reason` and `result.gate.summary`/`proposed_action` are clipped to
  `MOCA_TURN_SUMMARY_BYTES` with the same trailing `…[truncated]`. Nothing upstream caps them, so
  unclipped they kept a `done` turn's polled body unbounded. The cap bounds each string's CONTENT,
  so a clipped one is `MOCA_TURN_SUMMARY_BYTES` plus that 14-byte marker. `MOCA_TURN_SUMMARY_BYTES=0`
  omits all four keys rather than returning a bare marker; `verdict` and `gate` keep their shaped
  fields (`item_id`, `verdict`, `gateId`), so a client can still branch on them.
- `GET /v1/sessions/{id}/turns/{turnId}/artifacts/{kind}` serves the output whole: bytes, with
  `text/x-diff` and an `ETag` — always `"sha256:<hex>"`, the one format
  `result.artifacts[].sha256` uses: the capture's own digest when the record carries one, else a
  digest of the bytes served. `If-None-Match` is not honoured, so the ETag is for comparison, not
  for skipping a fetch. `patch` is the only kind. Every absence is 404 (unknown kind, a turn
  not yet terminal, no stored result, a capture refused for size).
- The data plane's `TurnWorkspace` gains `diffstat` (`{files, insertions, deletions}`), counted from
  the diff's hunks and present even when `patchRefused` left the bytes behind; `LeafResult`'s
  `solved` branch gains `workspace`, the descriptor (`baseline`, `patchSha256`, `patchBytes`,
  `diffstat`) for the patch in `patch`. `RunStatus`'s `solved` branch is unchanged.
- Async results and turn records are kept for **7 days** by default, up from 24 h
  (`LEAF_RESULT_TTL_SECONDS` `604800`), so a Friday turn is still readable on Monday. Not a wire
  change; it is what makes the two routes above worth polling.

## 1.25.0

A sandbox's lifetime counts idle time ([#770](https://github.com/rossoctl/moca/issues/770)), per the
[idle-lifetime design](../specs/2026-11-16-sbx-idle-lifetime-design.md) §3 and §4.2. Additive on the
wire.

- POST /v1/sandboxes takes `idleLifetimeS` (integer, 3600 to the deployment's maximum; omitted is
  the default lifetime), and every `Sandbox` carries it.
- Activity mints slide `expiresAt`: POST /v1/sandboxes/{id}/token, POST
  /v1/sandboxes/{id}/mode-token and PUT /v1/sandboxes/{id}/mode move it to at least now plus the
  sandbox's `idleLifetimeS` (clamped to the maximum as it is now), never backwards. Reads and lists
  do not. The move applies only when SH_SANDBOX_MAX_LIFETIME_SECONDS is configured; unset, the
  deadline stays fixed at creation as before.
- POST /v1/sandboxes/{id}/token and /mode-token accept an optional body `{ "activity": false }`: a
  mint that runs no command (a lease keepalive) leaves the deadline where it is. A non-boolean
  `activity` is `400 invalid_request`; body validation precedes state, so that answer also holds
  on a terminated sandbox (not `409 sandbox_terminated`).
- POST /v1/sandboxes/{id}/token returns `sandboxExpiresAt`, the sandbox's `expiresAt` after the
  mint; it moves, so track it. The token's `exp` is capped at it.
- PUT /v1/sandboxes/{id}/mode refuses a body naming `activity` (`400 invalid_request`): a mode
  change always counts as activity.
- Stored data: the record hash gains `idleLifetimeS`, and a touch rewrites `expiresAt`, the `live`
  score and the TTLs. An older control plane reads the moved `expiresAt` correctly and ignores the
  field.

## 1.24.0

Grants at dequeue under `MOCA_TENANCY=multi`
([#388](https://github.com/rossoctl/moca/issues/388)), per the
[multi-user isolation design](../specs/2026-09-28-moca-multi-user-isolation-design.md) §6.1 and the
[async fan-out spec](../specs/2026-11-05-p6-async-fan-out-design.md) §5.4. Additive on the wire; the
one removal is an error code no caller can receive any more.

- POST /internal/turn-credentials returns MI1 §6.1 grants under `MOCA_TENANCY=multi`: `mode: grant`,
  the inference grant as `anthropicAuthToken`, the inference listener as `anthropicBaseUrl`, plus
  `sandboxGrant` and `turnExp` (unix seconds, anchored at the DEQUEUE and clamped to
  `min(caps.wallClock, MOCA_TURN_MAX_S)`). No credential value leaves the control plane under
  `multi`. Under `single` the response is unchanged, `direct` or `placeholder`.
- `async_tenancy_unsupported` (501) is **removed** from the error taxonomy: no caller can receive it
  any more, on any route. Async submission and the dequeue claim both work under `multi`. The
  refusal did not disappear, it changed shape — a `multi` deployment without
  `MOCA_GRANT_SIGNING_KEY` and `MOCA_INFERENCE_ADDR` refuses to BOOT, so an operator meets it once
  at startup instead of per turn.
- The control plane listens on a SECOND port when `MOCA_INFERENCE_ADDR` is set: a transparent
  inference proxy that accepts an inference grant as its bearer and swaps it for the session's
  credential. Not part of the REST surface and deliberately not described in this document's paths —
  it forwards whatever the model API sends, unchanged.

## 1.23.0

A template create reuses a registered build only while a host holds its snapshot, and the
rebuild it admits otherwise supersedes the old build
([#816](https://github.com/rossoctl/moca/issues/816)), as the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §4
(Reuse) and §6.1 ask. No route or error code changes, and one value is added (`reason.step:
superseded`); when a create is answered `reused: true` changes, and so does what a rebuild of the
same snapshot registers as.

- POST /v1/templates and POST /v1/templates/{id}/builds: on a deployment with host agents, a
  registered build with the same inputs is reused (`200`, `reused: true`) only while a fresh host
  (its last inventory at most HOST_STALE_S, 360 s, old, as placement counts hosts) holds its
  manifest hash. When fresh hosts report and none holds it, the create is admitted as a new build
  (`202`, no `reused`), the old build's rebuild, with the usual quota and gate checks, instead of
  an answer naming a build whose sandbox create is refused `409 template_unavailable`. When no
  fresh host reports at all (right after a control-plane restart, or the only host silent),
  holding is unknown and the registered build is reused as before. A build on its way (`queued` to
  `built`) is reused as before, and a deployment without host agents is unchanged.
- Registration: that rebuild has the old build's manifest hash. When the old build is still
  registered, the host that claimed the rebuild did not already hold the snapshot, and no fresh
  host holds the hash but the one reporting the rebuild (which has just built it), the rebuild
  registers and supersedes the old build in the same update: the old build becomes `retired` with
  `reason: {step: superseded}` and keeps its build id, its live leases move to the new build, and
  the tags that named it, `default` included, name the new build. A `retire` record by `policy`
  names both builds. Otherwise the rebuild is rejected, rule `T.unique`, as before: when another
  fresh host holds the hash, or when the claiming host already held it (it found the snapshot
  already built), the old build staying registered with its leases. Only that rebuild
  supersedes: any other build with the same hash (another profile or gate record) is rejected
  `T.unique`, as before, whoever holds the snapshot.
- GET /v1/templates/{id}/builds/{build}, DELETE /v1/templates/{id}/builds/{build}, POST
  /v1/templates/{id}/builds/{build}/reject, activate `{build}`, tags and `id@<build>`: a build id
  a superseded build shares names the build that took it over; the superseded build is found by
  its handle. A superseded build lists no tags.

## 1.22.0

A retire, or an admin's reject, is refused while an active Moca Pi session is pinned to the build
([#817](https://github.com/rossoctl/moca/issues/817)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §5.1
and §5.2. No route, field or error code is added; `409 build_in_use` gains a cause.

- POST /v1/templates/{id}/retire, DELETE /v1/templates/{id}/builds/{build} and
  POST /v1/templates/{id}/builds/{build}/reject: refused `409 build_in_use` ("is pinned by an
  active session") while an active session created with a sandbox template is pinned to the
  build, as while a live sandbox runs on it. Deleting the session lets the retire or reject
  through. Before, only live sandboxes counted, so a retire could stop the worker and remove the
  snapshot a pinned session's next turn needs.
- Stored data: a new sorted set per build, `sh:cp:build:<hash of the build id>:sessions`, of the
  sessions pinned to it: added at session create, removed by the delete cascade, and pruned of
  members that are no longer active as a retire or reject checks it. An older control plane
  ignores it. Sessions created before it existed are not in it, so they never block a retire.

## 1.21.0

Admins set template quotas per subject, and reject a registered build after the fact
([#748](https://github.com/rossoctl/moca/issues/748)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §5.2. Every
change is additive; the routes mount on both route profiles and need `SH_PROVENANCE_DIR` (else
`400 invalid_request`).

- New PUT /v1/quota/{subject} (admin): `subject` is `default` (the deployment default) or a subject,
  `github:<numeric id>` or `oidc:<provider sub>` (never `test:<n>`), for an override; the body is a
  Quota, or `null` to remove a subject's override (the default is never removed). Each change is a
  new `policy` record naming the admin. Answers `{target, subject, quota, before, policy, record}`:
  the quota now and before (null: no override), the new policy's digest and the record's. Enforced
  at once on creates, queued builds and activations. A quota holds `templates`, `buildsQueued` and
  `active`, and optionally `owned` (another key is `400 invalid_request`); a body without `owned`
  leaves the target's `owned` as it is. An optional `?expect=` (JSON: the quota the client read,
  `null` for no override) makes the write a compare-and-set on all four counters (an unset `owned`
  matches only an unset one): when the target's quota is not that value now, nothing is written and
  the answer is the new code `409 quota_changed`.
- Policy gains `quotaBySubject`, the per-subject overrides of `quota`, keyed by subject; a key that
  is not a subject, or a malformed quota, is `400 invalid_request`. An override's `owned` is
  optional: without it, the subject's `owned` is the default's (else 200).
- PUT /v1/policy gains an optional `?expect=`, the `digest` GET /v1/policy answered: the write is
  made only if the policy's digest is that value now, else nothing is written or recorded and the
  answer is the new code `409 policy_changed`, whose `digest` is the policy's now. So a policy
  written from an older read never drops a quota (or policy) another admin wrote since. An `expect`
  that is not `sha256:` and 64 lowercase hex digits is `400 invalid_request`. Without it, the
  policy is stored as sent, as before.
- GET /v1/quota answers the limits that apply to the caller (its override, else the default) and
  gains `quotaSource`, `subject` or `default`, and `ownedSource`, the same for `owned` alone (an
  override may leave `owned` to the default).
- New POST /v1/templates/{id}/builds/{build}/reject `{reason}` (admin; the reason is required): a
  registered build becomes `rejected` with `reason.rule` `admin`, its activation leases go, a host
  holding it finds it in the wanted state's `stop` (as a retired build, but never in `remove`: its
  worker is stopped, not removed, and no `removed` report is taken for it) and its `detached`
  report is taken, and a sandbox create naming it answers `400 unknown_template`. A `reject` record
  names the admin, `from`, the reason and `buildRecord` (the digest of the build's `build` record).
  Answers `{templateId, subject, build, buildId, record, status: rejected}`; idempotent
  (`record: null`). Refused `409 build_in_use` while a live sandbox runs on the build; any status
  but `registered` is `400 invalid_request`. Not reversible.
- A rejected build (by policy or by an admin) keeps no snapshot or worker for a retired build that
  shares it: the retired build is stopped and removed as any retired build is (no longer `shared`),
  while the rejected build itself is only stopped.

## 1.20.0

Enrollment and the admin role through the API
([#739](https://github.com/rossoctl/moca/issues/739)), per the
[enrollment and roles spec](../specs/2026-11-08-enrollment-and-roles-api-design.md). Every change is
additive; without `SH_PROVENANCE_DIR` nothing changes.

- New GET /v1/subjects (every enrolled subject with its roles, each with `source: env | api`),
  PUT and DELETE /v1/subjects/{subject} (enroll with `{"enrolled": true}`, unenroll), and PUT and
  DELETE /v1/subjects/{subject}/roles/admin (grant, with an optional `until` in epoch seconds, at
  most 366 days ahead; revoke), on both route profiles. Any admin reads the list; only an admin named in
  `SH_ADMIN_SUBJECTS` changes it (`403 forbidden` otherwise). The same holds for a PUT /v1/policy
  that widens the policy (a trusted gate record, a registry or a repository added; a profile added
  or loosened: a rule dropped from `requires`, `requireOfflineGate` off, `selfAttest` or
  `selfAttestEgress` on, an envelope bound raised or removed, its `exact` size changed or removed;
  or a `defaultProfile` that accepts more): an admin by an API grant may narrow it (a profile
  removed is a narrowing) and change its quotas. Each change answers the subject with
  the `record` it wrote (null when nothing changed). With no store the routes answer
  `400 invalid_request`. A `Subject` carries `storeEnrolled` (the store's own enrollment, apart from
  the settings and any role); enrolling a subject the settings enroll writes nothing
  (`record: null`).
- A subject on these routes is `github:<numeric id>` or `oidc:<provider sub>` (the sub pattern the
  OIDC login verifies); `test:<n>` and anything else is `400 invalid_request`. New `Subject` schema.
- New error codes `bootstrap_subject` (409: unenrolling or revoking a subject the settings enroll or
  make admin) and `self_revoke` (409: an admin revoking its own role).
- With a store, roles and enrollment are evaluated per request: the control plane replaces a
  verified token's `roles` with the subject's roles now, so a grant, a revoke or a lapsed `until`
  takes effect at the subject's next request. The login, the refresh and the egress owner check use
  the same evaluation. Without a store the token's claims stand, as before.
- Each change is a record on a new `members` provenance stream: `member {subject, enrolled, before}`
  and `role {subject, role, state: granted | revoked | expired, until, before}`, naming the acting
  admin (`control-plane` for an `expired`, written once). `verify-provenance.py` and `verifyExport`
  accept the two kinds on that stream only.

## 1.19.0

The host agent removes a retired build's worker and snapshot
([#743](https://github.com/rossoctl/moca/issues/743)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §6.1 step 7.
Every change is additive.

- GET /v1/hosts/{host}/wanted gains `remove`: the retired builds the host holds with no live sandbox
  and no pinned session's hold on their worker, each also in `stop`; while a sandbox that ended on
  the worker is still in `egressSids` (less than 600 s ago), it is in `stop` only, so its last
  egress events are still taken. The agent stops a running worker, then uninstalls it
  (`install-host.sh --uninstall --keep-shared`: its own files only), deletes the snapshot and its template record, and reports it. A
  worker with a live sandbox is in no list, nor is a retired build whose build id or worker a build
  that is not retired shares (in any template): its snapshot or worker is still needed.
- POST /v1/hosts/{host}/workers/report takes `removed` for a retired build the host holds: a `retire`
  record by `host:<id>` with `event: removed` and `buildRecord` (the digest of the build's `build`
  record). The host no longer holds the build, so TemplateBuild's `heldBy` drops it at once, before
  the host's next inventory. A `removed` for a build the wanted state leaves out because a build not
  retired shares it is refused `409 build_in_use`.

## 1.18.0

Retire a template, or one build of it ([#749](https://github.com/rossoctl/moca/issues/749)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §5.1. Every
change is additive; the routes mount on both route profiles and need `SH_PROVENANCE_DIR` (else
`400 invalid_request`).

- New POST /v1/templates/{id}/retire `{reason?}` (the owner, or an admin): every build not yet
  retired becomes `retired`, its activation leases go, and each writes a `retire` record naming the
  caller, `from` (the status before), `buildRecord` (the digest of the build's `build` record, null
  for one never built) and the reason; earlier records stay. Answers
  `{templateId, subject, status, builds}`, each build a new `RetiredBuild`
  `{build, buildId, readiness, record}`. Idempotent: an already retired build is listed with
  `record: null` and no second record. Not reversible: a new build is the way back, and the id
  stays its owner's.
- New DELETE /v1/templates/{id}/builds/{build}: retires one build, by build id or handle, answering
  one `RetiredBuild` with `templateId`, `subject` and `status`.
- New codes: `409 build_in_use`, a retire refused while a live sandbox runs on the build;
  `410 template_retired`, a sandbox create or an activation naming a retired build, a tag of one, or
  a template whose every build is retired (was `400 unknown_template` or `409 template_unavailable`).
- Readiness gains `retired` (Template, TemplateBuild). TemplateBuild gains `heldBy`, the hosts whose
  last inventory holds its snapshot, a host gone silent too (null without host agents). A retired build whose worker still
  holds a presence record reports `capacity` `{running, inUse}`, as an active one does (null once
  its worker is stopped; `running: null` when presence cannot be read). TemplateBuild gains
  `shared`, true for a retired build whose snapshot or worker a build that is not retired also
  uses: its worker is kept for that build, and its `capacity` is null.
- GET /v1/hosts/{host}/wanted: `stop` also lists the retired builds the host holds with no live
  sandbox, except a `shared` one; and one worker id is never in both `run` and `stop` (two
  registered builds from one image share it); POST /v1/hosts/{host}/workers/report takes `detached` for a retired build. Removing a
  retired build's worker and snapshot from its host is not part of this version.

## 1.17.0

A session's seed from its build, its workspace's patch, its records, and its queued turns on its
template ([#751](https://github.com/rossoctl/moca/issues/751)), per the
[session templates spec](../specs/2026-10-30-session-sandbox-templates-design.md) §5-§5.2 and the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §7.1.
Additive.

- POST /internal/credentials: for a session pinned to a manifest-hash build through the template
  store, `sandboxSeed` is that build's own `spec.seed` (none when the build has none), and
  `sandboxSeedSource` (`build` or `declared`) is sent with any seed.
- POST /internal/turn-credentials returns `sandboxTemplate`, `sandboxSeed`, `sandboxSeedSource` and
  `sandboxBuildId` as POST /internal/credentials does, so a queued turn of a templated session runs
  on its template's workers, pinned to its build, and seeded.
- GET /v1/sessions/{id}/turns/{turnId}: a `responded` result of a templated session carries
  `workspace` (the patch after the turn) and, with a seed, `seed` (`{source, buildId?}`).
- With a template store, a session whose template resolved through it writes a `session` record on
  `template/<id>` at creation (`state: created`, with its build, manifest hash and lease) and at
  delete (`state: terminated`, `reason: deleted`, `endedAt`).

The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.3.0: a templated
session's turn result (and its terminal `done` and `error` frames) carries `workspace`
(`TurnWorkspace`: the patch from the seed's baseline commit, whole or refused over
`SH_TURN_PATCH_MAX_BYTES`, never cut) and `sandbox.seed`; a `/v1/runs` prompt run of a templated
session runs on its template and its `responded` result carries both too.

## 1.16.0

Sessions and sandboxes from one combined control plane
([#750](https://github.com/rossoctl/moca/issues/750)), per the
[combined control plane spec](../specs/2026-11-05-combined-control-plane-design.md). Additive: the
`harness` and `sandbox` profiles answer as before.

- `SH_ROUTE_PROFILE=combined` mounts every route of both profiles. Its GET /v1/discovery answers
  `profile: "combined"` with the harness fields plus `execEndpoint` and `execCa`.
- On `combined` login is open, as on `harness`; the sandbox routes and the template writes need an
  enrolled subject (`403 not_enrolled` otherwise, test users included), and the template, policy and
  quota reads take any logged-in subject. Its API tokens carry the harness issuer.
- With a template store (`SH_PROVENANCE_DIR`), POST /v1/sessions resolves `sandbox.template` through
  it as POST /v1/sandboxes does: `id`, `id:tag` or `id@sha256:…`, else 400 `unknown_template`; the
  build is kept for the session's life. `sandbox.activate` (default true) and activation on first
  use apply: 409 `template_not_active` with Retry-After, or `no_active_slot`,
  `template_unavailable`. Only a subject enrolled for sandboxes starts an activation; on `combined`
  another subject waits (409) on one already starting and is refused (`403 not_enrolled`) on a
  template nobody is starting. The activation is the create's last check, so a create refused for
  another reason holds no lease.
- The `Session` view adds `sandboxBuildId` and `templateManifestHash` beside `sandboxTemplate`.
- POST /internal/credentials returns `sandboxBuildId` for a session pinned to a manifest-hash build.
  Each exchange of such a session (and of its queued turns) keeps that build's worker running for
  the hosts' idle limit from the turn, as a live sandbox does (GET /v1/hosts/{host}/wanted leaves it
  out of `stop`), when the session's subject is enrolled for sandboxes; it starts no worker and
  takes no lease. A turn of a subject not enrolled runs while the worker is up but extends nothing.

The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.2.0: a session pinned
to a build runs only on workers labelled `moca.dev/build` with it, and its turn is refused (503
`sandbox_unavailable`) when none is attached.

## 1.15.0

Sandbox templates for agent sessions
([#731](https://github.com/rossoctl/moca/issues/731)), per the
[session templates spec](../specs/2026-10-30-session-sandbox-templates-design.md). Additive: a
deployment that does not set `SH_SANDBOX_TEMPLATES` on the harness profile answers exactly as
before.

- POST /v1/sessions accepts `sandbox.template`, fixed for the session's life. A non-string is
  400 `invalid_request`; so is an id the deployment does not declare (the message lists the
  declared ids), and any template on a deployment that declares none.
- The `Session` view gains `sandboxTemplate` (null for none) on a deployment that declares
  templates, and for any session that named one.
- GET /v1/discovery gains `sandboxTemplates: [{id, description, tools}]`, the declared templates
  without their seeds; absent when none are declared.
- POST /internal/credentials returns `sandboxTemplate` and `sandboxSeed` for a session that named a
  template, and neither otherwise. A template the deployment no longer declares is still returned,
  without a seed, so its turns are refused rather than run on an untemplated worker.

The data plane's twin, [harness-openapi.yaml](harness-openapi.yaml), goes to 1.1.0: authenticated
turns take the session's template from the control plane, a failed seed is a 500, and
`workspace_reset`'s `retiered` also covers a sandbox that now serves another template.

## 1.14.0

Per-sandbox egress records ([#752](https://github.com/rossoctl/moca/issues/752)), per the
[egress records spec](../specs/2026-11-08-sandbox-egress-records-design.md): what a sandbox reached
through the KVM host's egress proxy, readable through the API and named in the sandbox's provenance.
Every change is additive.

- New GET /v1/sandboxes/{id}/egress?after=&limit= (the owner or an admin, as GET /v1/sandboxes/{id})
  gives `{events, next, summary}`. The events are the proxy's audit events exactly as it wrote them
  (new `EgressEvent` schema), in arrival order. `summary` (new `EgressSummary` schema) is
  `{byHost: {host: {count, decisions, bytesUp, bytesDown}}, total, dropped, droppedBy: {proxy, cap,
budget, invalid}, complete, sealed, sha256}`, on the first page (no `after`); null on the pages
  after it.
- `?format=ndjson` gives the whole log as `application/x-ndjson`: each event's canonical JSON, each
  followed by `\n`. Its sha256 is `summary.sha256`.
- New POST /v1/hosts/{host}/egress `{events, cursor, oversized?}` (host bearer): the host agent's
  batches of up to 1000 events and its journal cursor, idempotent by (host, cursor), answering
  `{accepted, refused, capped, overBudget, invalid, dropped, cursor}`. A log holds at most 10,000
  events and 4 MiB of lines, and all logs together at most 64 MiB of lines; the rest count as
  dropped.
- GET /v1/hosts/{host}/wanted gains `egressSids`, the workspace keys whose events the host ships (the
  set the egress route accepts); the agent sends no other sandbox's or session's events.
- The `sandbox` provenance record that ends a sandbox (`state: terminated`) gains
  `egress: {events, sha256, dropped, droppedBy, complete}`. Events that arrive in the 600 s after the
  end are still taken; if any did, one more `sandbox` record with `state: egress` names the final
  log. No record kind is added.

## 1.13.0

Pacing template workers' cold starts ([#745](https://github.com/rossoctl/moca/issues/745)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §6.5: a
KVM host starts at most `SBX_START_CONCURRENCY` (default 4) workers at once, an activation waiting
for a start slot says so, and an optional idle grace (`SBX_IDLE_GRACE_S`, default 0, off) keeps a
released build's worker running for a while. The start limit is the host agent's, so it holds with
an older control plane too. Every change is additive.

- `GET /v1/hosts/{host}/wanted` gains `starting: [buildId]`: the builds of `run` whose worker is not
  attached to the relay (its presence, as readiness reads it), in `run`'s order. `run` is now in the
  wanted order, first leased first. Without `starting` (an older control plane, or the presence
  unreadable) the agent counts its own starts of the last `SBX_START_WINDOW_S` (default 300). With
  `starting`, a listed worker counts for `SBX_START_WINDOW_S` at most: one not attached after it is
  stuck (an error line each run) and holds no start slot.
- `POST /v1/hosts/{host}/inventory`'s `limits` take optional `startConcurrency`, `startSeconds` (the
  mean of the agent's last cold starts, start to attach) and `idleGraceSeconds` (0-86400). Without
  them (an older agent) nothing changes; an older control plane ignores them.
- A build `activating` on such a host gains `queued` and `queuePosition` (1-based, among its host's
  placed, wanted builds not attached yet, first leased first); `queued` is true beyond the host's
  `startConcurrency`.
- `409 template_not_active`'s Retry-After is `ceil(ceil(queuePosition / startConcurrency) ×
startSeconds)` when the host reports both; else 30 s, as before. A queued activation stays
  `activating` longer than before: a client polls with a timeout sized for the host's whole start
  line.
- A build whose worker already runs on a holder needs no start: it stays there (1.12.0's sticky
  placement), whether or not the host reports memory figures; a graced build leased again too.
- The idle grace runs from the build's last lease end (a release's time, or an expired lease's
  `until`), for a worker the agent reports running with no live sandbox, while the host has room
  under `activeLimit` beside the workers it counts (`active.used`: graced ones are counted apart)
  and its memory headroom (a graced worker counts as running there). A wanted
  build that needs the slot or the memory displaces the graced worker that ends soonest; the stop is
  re-checked for a lease, under the activation lock, when the wanted answer is made. The wanted
  answer gains `graced: [buildId]` for a host with a grace: the graced builds, kept in `run` after
  the wanted ones (the agent starts none of them).
- `POST /v1/templates/{id}/deactivate` takes an optional `stopNow: true`: with no lease left, the
  build skips the grace (stopped at the next poll); the `deactivate` record carries `stopNow: true`.
- Builds gain `graced: true` and `gracedUntil` (epoch seconds) while in a grace; a create on a
  graced build takes the caller's lease and is served at once.
- `GET /v1/templates`' hosts gain `start: {concurrency, seconds, starting, queued}`, only for a host
  whose agent reports it, and `idleGraceSeconds` and `graced` (a count) for a host whose agent sets
  a grace.

## 1.12.0

Placement of template workers by host memory ([#744](https://github.com/rossoctl/moca/issues/744)),
per the [template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md)
§6.2: a new worker starts on a host only if the host has the memory for it, whatever its
`activeLimit` says. Nothing running is evicted. Every change is additive.

- `POST /v1/hosts/{host}/inventory` takes an optional `memory: {memTotalMib, memAvailableMib,
memFloorMib, memPressureFull10, memPressureLimit, runningWorkers, vmCommittedMib, memfileMismatch}`.
  Without it (an older agent) the host is placed by `activeLimit` alone, as before; an older control
  plane ignores it.
- A build costs its guest RAM (`spec.guest_mb`) plus 128 MiB, or 4096 + 128 with no recorded guest size.
  A host's headroom is `min(total − floor − used, available − floor − pending starts)`, where `used`
  counts its running workers, their VMs' committed memory and the builds placed there not started yet.
  A host whose last inventory is older than 60 s, or whose PSI `full avg10` is above its limit, takes
  no new start. A build in a host's `memfileMismatch` is never placed there.
- `409 no_active_slot` gains `reason: memory` when a holder under its active limit lacks the memory
  (Retry-After unchanged); at the active limit it answers as before, with no `reason`.
  `409 template_unavailable` gains `reason: memfile_mismatch` when every holder reports the build's
  memory file wrong. `409 template_not_active` with readiness `unavailable` carries the reason too.
- Templates and builds gain `readinessReason` (`not_held | no_slot | memory | memfile_mismatch`),
  present only with readiness `unavailable`; new `ReadinessReason` schema.
- `GET /v1/templates`' hosts gain `memory: {totalMib, availableMib, floorMib, usedMib, headroomMib,
pressureFull10, pressureLimit, brake, runningWorkers, memfileMismatch, reportedAt}`, only for a
  host whose agent reports it; `floorMib` is the effective floor.

## 1.11.0

Activation leases and the hosts' wanted state ([#742](https://github.com/rossoctl/moca/issues/742)),
per the [template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md)
§6.2-§6.4. Every change is additive; the template routes mount on both route profiles and need
`SH_PROVENANCE_DIR` (else `400 invalid_request`).

- New POST /v1/templates/{id}/activate `{tag?, build?, leaseSeconds?}`: takes or renews the caller's
  activation lease on a registered build (60-86400 s; default the largest `idleLimitSeconds` of
  the hosts that hold it, clamped to 60-86400, else 3600; renewed by calling again, without limit) and answers
  `{templateId, buildId, leaseUntil, host}`. A build is wanted running only while a lease stands; a
  leased build is never evicted. Each grant is an `activate` record; the lease stores its digest. Refusals keep
  no lease: `409 template_unavailable` (no registered build under that reference, or no reporting
  host holds it), `409 no_active_slot` with `Retry-After` (every holder at its `activeLimit` with
  leased builds; the wait is until a build placed on one of its holders loses its last lease), `429 quota_exceeded` with `quota: active`. The quota and placement check, the
  record and the lease write run one activation at a time across all templates.
- New POST /v1/templates/{id}/deactivate `{all?}`: drops the caller's leases on the template (an
  admin with `all: true`, everyone's), answering `{templateId, released}`, with a `deactivate`
  record when any is dropped.
- New GET /v1/hosts/{host}/wanted (host bearer): `run`, the leased builds placed on this host within
  its `activeLimit`, and `stop`, the builds it holds with no lease and no live sandbox (and a leased
  build it runs while placement keeps it on another host); new `WantedWorker` schema. Placement is
  sticky (a running build stays on its host) and counts every worker that stays running on a host:
  leased builds placed or running there, and unleased ones draining a live sandbox.
- POST /v1/hosts/{host}/inventory: each `holds` entry gains `running` (boolean, default false):
  whether the build's worker unit runs on the host.
- New POST /v1/hosts/{host}/workers/report `{buildId, event, reason?}` (host bearer): `attached`,
  `refused` or `detached`, recorded as `activate` or `deactivate` records by `host:<host>` (a
  `refused` repeating the host's last one for a build still in its `run` is not recorded again:
  `recorded: null`);
  readiness still comes from the relay.
- POST /v1/sandboxes: activation on first use. With `SH_TEMPLATE_HOSTS` set, a create on a
  registered build that is not `active` takes the caller's lease (`reason: first_use` on its record;
  refused as activate would be) and answers `409 template_not_active` with `readiness` and
  `Retry-After: 30`; a caller already holding a live lease on the build is only answered the
  wait (no renewal, no record per retry). New body field `activate` (default true; false starts nothing). No sandbox
  record is kept while waiting. Without template hosts, nothing changes. A template imported from
  `SH_SANDBOX_TEMPLATES` is never gated, and activate refuses it with `400 invalid_request`: the
  deployment runs its worker, and its readiness is that worker's presence alone. The `sandbox` record's
  `lease` is now the digest of the caller's `activate` record (null without a lease).
- Readiness gains `activating`, `deactivating` and `unavailable` (Template, TemplateBuild); before
  any host reports it is the presence alone, as before.
- GET /v1/templates: `hosts` lists each reporting host's `active {limit, used}` (`used`: the
  workers placement counts on it), `idleLimitSeconds`
  and `disk {freeGb, floorGb}`. A host whose last inventory is over 6 minutes old is left out of
  it and of placement until it reports again.
- GET /v1/quota: `active.used` counts the builds the caller holds a live lease on.
- New error codes `no_active_slot`, `template_unavailable` and `template_not_active` (409); the
  Error schema gains `readiness`, and `quota` the value `active`.

## 1.10.0

Template host agents and their routes ([#741](https://github.com/rossoctl/moca/issues/741)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §6.1 and
§8.2. Every change is additive; the routes mount on both route profiles, need `SH_PROVENANCE_DIR`
for the builds (else `400 invalid_request`), and answer only a host listed in `SH_TEMPLATE_HOSTS`
(else `401 unauthorized`).

- New security scheme `hostToken`: one template host's bearer, `SH_HOST_TOKEN_<ID>`. The host in
  the path must be the one whose token is presented; no user, admin, janitor or egress token is
  accepted.
- New POST /v1/hosts/{host}/inventory: what the host holds (`holds`, each a `template` and its
  `manifestHash`) and its limits (`limits`: `activeLimit`, `idleLimitSeconds`, `buildConcurrency`,
  `diskFreeGb`, `diskFloorGb`).
- New POST /v1/hosts/{host}/builds/claim `{max}`: up to 4 queued builds, oldest first and subjects
  in turn, each moved to `building` and held by the host, with its job: the template id, the
  handle, the image and the spec as `template-build.sh` reads it (the template's id and the create's
  image always win over the spec's own; the guest size is always `guest_ram_mb`, the value the
  policy checked), and the gate record's path when the create had one.
- New GET /v1/hosts/{host}/blobs/{digest}: a stored document (a gate record) by sha256, base64 of
  its exact bytes.
- New POST /v1/hosts/{host}/builds/{build}/log (at most 200 entries a call; a build keeps its
  last 1000) and POST /v1/hosts/{host}/builds/{build}/report, whose `event` is `building` or
  `probing`; `failed` with `step` and `message`; or `built` with `templateRecord` and `manifest`,
  each file as a string. A report answers only a build this host claimed (else `404 not_found`);
  a failed or cancelled build takes no more. On `built` the control plane stores both files,
  writes a `build` record, checks them against the create's request and registers the build (its
  `buildId` becomes the manifest hash; a template's first registered build takes `default`) or
  rejects it with `reason.rule`, writing a `check` record (`at: registration`) either way.

## 1.9.0

A subject's own gate record, trusted for its own templates, and repositories allowed per registry
([#738](https://github.com/rossoctl/moca/issues/738)), per the
[subject trust spec](../specs/2026-11-08-subject-trust-gate-records-design.md). Trust is decided by
who submits a gate record, never by anything inside it. Every change is additive.

- `Profile` adds `selfAttest`, `selfAttestEgress` and `requireOfflineGate`. The default policy adds
  `benchmark-self` (the `benchmark` rules, no network) and `general-self` (no X11; `spec.egress` may
  be true, the KVM host's allowlisted egress); `benchmark` stays curated (its records must be in
  `trustedGateRecords`).
- On a `selfAttest` profile, a record not in `trustedGateRecords` passes `X1.trusted` for the
  creating subject's own templates. New create rules, each in the `check` record and named by a
  `422 policy_refused`: `X1.self.scope` (another subject already self-attested the same sha256;
  a build made while the record was trusted claims nothing, and a build that failed releases its
  claim),
  `X12.self` (the record must show commits refused, whatever the spec), `X1.self.egress`
  (`spec.egress` false unless the profile allows it) and `X1.offline`.
- `X1.offline`: on a profile that requires X1 (unless `requireOfflineGate: false`, as on
  `general-self`), a general-gate record needs `gate.floor_checked_offline: true` (fail closed); a
  curated family record predates the field and passes. The general-gate schema is the setting
  `SH_GATE_RECORD_SCHEMA` (default `moca-gate-record/1`; a malformed value refuses to boot), and
  GET /v1/policy answers it as `gateRecordSchema`, so a client's dry run applies the rule as the
  deployment does (an older control plane without the field reads as the default).
- The `gate` provenance record's `source` adds `self`, with `scope`: the subject the record counts
  for, the template's owner (the submitter, except on an admin's build for another subject's
  template).
- `Template` and `TemplateBuild` add `attestation` (`deployment | self`), recomputed on every read
  from the current policy: `self` for a build made on a `selfAttest` profile whose record is not
  trusted now, whatever its trust at create. `TemplateBuild` adds `gateFloorCheckedOffline`, and
  `gateFloorMetOffline` for a gate from a `network_needed` contract. A template with a registered
  self-attested build reads `visibility: private`, whatever is stored.
- New error code `self_attested` (409): a self-attested create asking for `deployment`
  visibility, or a self-attested build added to a deployment-visible template. PATCH
  /v1/templates/{id} answers the same refusal for `visibility: deployment` on a template with a
  self-attested build, registered or on its way there, and PUT /v1/templates/{id}/owner for a
  transfer of such a template to another subject.
- PUT /v1/policy: a removal from `trustedGateRecords` that makes builds of deployment-visible
  templates self-attested names them as `narrowed: [{template, buildId}]` in its answer and in its
  `policy` record; those templates read as private from then on, and their owners keep using them.
- `Policy` adds the optional `allowedRepositories`: per registry host (as the policy reads it,
  Docker Hub as `docker.io`), the repositories a create may name there, each an exact path
  (`library/python`) or a prefix (`library/*`), matched on whole path segments; a Docker Hub
  official name reads as `library/<name>`. New create rule `registry.repository`, which also
  refuses there an image path outside the entries' grammar (uppercase, or an empty, `.` or `..`
  segment). A registry with
  no list allows every repository, as before; a registry listed there must also be in
  `allowedRegistries`. Its keys compare case-insensitively, as `allowedRegistries` does.

## 1.8.0

Template tags, edits and owner transfer through the API
([#747](https://github.com/rossoctl/moca/issues/747)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §5.1-§5.2.
Every change is additive; the new routes mount on both route profiles and need `SH_PROVENANCE_DIR` (else
`400 invalid_request`). Each change writes a provenance record naming the new value and the one before.

- New POST /v1/templates/{id}/tags `{tags, build}` (the owner, or an admin): moves 1-16 tags onto a registered build of
  the template, by build id or handle, without a rebuild. New sandboxes and sessions naming `id:tag` (and the bare `id`,
  for `default`) get the new build; those already created keep theirs. A `tag` record per tag that changes
  (`{tag, buildId, before}`); a tag already on the build answers `record: null`.
- New DELETE /v1/templates/{id}/tags/{tag} (the owner, or an admin): removes a tag; its build is not deleted. `default`
  is moved, never removed (`400 invalid_request`); a tag name outside the tag grammar is `400 invalid_request`
  too. A `tag` record with `buildId: null`.
- New PATCH /v1/templates/{id} `{description?, visibility?}` (the owner, or an admin): a `visibility` record
  (`{field, value, before}`) per field that changes. A description holding a lone surrogate is `400 invalid_request`.
- New PUT /v1/templates/{id}/owner `{owner}` (an admin): the new owner, `github:<numeric id>` or `oidc:<provider sub>`
  (never `test:<n>`), must be enrolled. A template the deployment declared (`owner: null`) can be handed to a subject
  the same way (`before: null`), who can then build, tag and edit it; a restart does not undo it. An `owner` record
  (`{owner, before}`).
- Every template change (a tag moved or removed, an edit, an owner transfer, a cancelled build) is stored only once its
  records are on the chain: a record that fails to append refuses the change. The owner's check is made again under the
  template's lock, so a change by an owner the template was transferred away from meanwhile is refused (`403`).

## 1.7.0

Session grants: the key ring, the token format and the two lifecycle endpoints of
[MI1](../specs/2026-09-28-moca-multi-user-isolation-design.md) §6.1-§6.2, which discharge
[#388](https://github.com/rossoctl/moca/issues/388) items 1-2 and the `turn_exp` half of
[#387](https://github.com/rossoctl/moca/issues/387)'s M2.

- New POST /internal/turn-grants, behind the existing `exchangeToken` scheme: a worker presents the
  session token it was handed with the turn and gets the turn's two grants. The response is two
  signed grants, the turn's absolute `turnExp`, the `exp` to refresh at, and the session's bundle
  digest. **No credential and no secret is in it** — the inference grant names the session's
  credential and the sandbox grant names its `sandbox-egress` credentials, by name (§7.2). A grant is
  a capability spent at an enforcement point, not a secret.
- New POST /internal/grants/refresh: a worker presents either half mid-turn and gets a fresh pair.
  `turn_exp` is carried forward unchanged, so no number of refreshes extends a turn, and a refresh
  past it is refused outright rather than clamped. A fresh **issue** does start a new window:
  `turn_exp` is anchored to the call, and nothing yet identifies a turn to anchor to, so the bound
  on a caller holding a live session token is that token's lifetime. Anchoring issuance to the turn
  record is the redeemer's slice, where `turn_exp` first enforces anything. The session is re-read rather than echoed, so a
  credential or bundle changed mid-turn takes effect at the next refresh and a session tombstoned
  mid-turn stops refreshing (404 `session_not_found`, the same answer another user's session gives).
- New `TurnGrants` schema and the error code `grant_invalid` (401): one code for every way a grant can
  fail — bad signature, wrong `typ`, unknown `kid`, wrong audience, wrong issuer, expired, or past
  `turn_exp` — because a caller's only move on any of them is to get a new grant. The `message` does
  name the failed check, for whoever is debugging a verifier; the route is behind the shared bearer.
- Both routes are **unmounted unless `MOCA_GRANT_SIGNING_KEY` is set**, and 404 before the body is
  read (ADR-0045's shape). A deployment that has not generated the grant ring behaves exactly as
  before. New configuration: `MOCA_GRANT_SIGNING_KEY`, `MOCA_GRANT_PUBLIC_KEYS`, `MOCA_GRANT_TTL_S`
  (300) and `MOCA_TURN_MAX_S` (1800), in
  [configuration.md](../reference/configuration.md#control-plane).
- The grants are signed by a **separate key ring** from session tokens, with header
  `typ: moca-grant+jwt`, so a session token can never pass as a grant even where an `aud` check is
  forgotten (§6.1). Note for any out-of-tree verifier: `aud: moca-sandbox` now names two different
  tokens — the sandbox grant and the sandbox service's sandbox access token — and only `typ` separates them. The
  cross-language vectors are at
  `packages/control-plane/test/fixtures/grant-vectors.json` (§12.2); they pin the verifier side and
  carry the public key only.

Interim, and named as such: **nothing redeems a grant yet.** The `moca-egress` inference listener and
§6.3's `/internal/token` are a later slice, so /internal/credentials and /internal/turn-credentials
both stay (§6.2's "replaces /internal/credentials" lands with the redeemer), workers never verify a
grant, and `MOCA_TENANCY=multi` still refuses async turns. There is no revocation list by design:
`MOCA_GRANT_TTL_S` is the revocation latency.

## 1.6.0

Sandbox modes ([lease-mode spec](../specs/2026-11-08-sbx-lease-mode-design.md) §8.1–§8.2), served
only on the `sandbox` route profile.

- `Sandbox` gains `mode` (`per-exec`, `lease` or `lease+processes`), `idleTimeoutS` (0 = the worker's
  default) and `modeEpoch`. A sandbox created `per-exec` starts at epoch 0, one created in a lease
  mode at 1.
- POST /v1/sandboxes accepts `mode` (default `per-exec`) and `idleTimeoutS` (30 to
  `SH_SANDBOX_IDLE_CEILING_S`, whose default is 1800; omitted, the worker's default of 300 s; an
  explicit 0 is 400 `invalid_request`).
- New PUT /v1/sandboxes/{id}/mode: changes the mode and the idle timeout, raises `modeEpoch` by 1 on
  every accepted call, audits `sandbox_mode_changed`, and returns the sandbox with a `setModeToken`
  for the client's `LeaseControl set_mode`.
- New POST /v1/sandboxes/{id}/mode-token: a `setModeToken` for the mode and epoch the record holds
  now, raising nothing.
- Both mode routes are owner only (an admin gets 404 on another user's sandbox) and take only the
  owner's user API token; a sandbox token is a 401. A set-mode token is a JWT with
  `typ: moca-sandbox-mode+jwt`, valid 300 s.
- New error code `mode_not_allowed` (403): a lease mode the deployment's `SH_SANDBOX_MODES_ALLOWED`
  (default `per-exec`, so no lease mode until an operator lists one) does not list. `per-exec` is
  always allowed.
- Sandbox tokens gain the claims `mode`, `mode_epoch` and `idle_timeout_s`. A token without them
  reads as `per-exec`, epoch 0.
- Narrowing the policy downgrades existing sandboxes at their next token mint. A sandbox token or
  `mode-token` minted for a sandbox whose lease mode `SH_SANDBOX_MODES_ALLOWED` no longer lists first
  sets it to `per-exec` at the next epoch, audited as `sandbox_mode_changed` with the reason
  `mode_not_allowed`. A lowered `SH_SANDBOX_IDLE_CEILING_S` clamps the `idle_timeout_s` claim; the
  stored `idleTimeoutS` and the epoch are unchanged.

## 1.5.0

Self-serve template create, gated by policy ([#737](https://github.com/rossoctl/moca/issues/737)),
per the [template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md)
§4 and §8. Every change is additive; all new routes mount on both route profiles and need
`SH_PROVENANCE_DIR` (else `400 invalid_request`).

- New POST /v1/templates `{id, image, spec, gateRecord?, profile?, visibility?}`: any enrolled
  client creates a template from an image pinned by digest. The deployment's policy checks it before
  anything is queued; an admitted create answers `202 {templateId, buildId: null, build, status:
queued}`, `build` being the build's path under a `b-<26 hex>` handle, and writes `create`, `gate`
  (with a gate record) and `check` provenance records. A create with the same image, spec, profile
  and gate record sha256 as a build of the caller's own template that is registered or on its way
  answers that build with `reused: true` (`200` when registered, `202` before); a failed or rejected
  build is never reused.
- New POST /v1/templates/{id}/builds (the owner, or an admin: a new image or spec, the same body and
  answers) and POST /v1/templates/{id}/builds/{build}/cancel (the owner, or an admin: a queued,
  building or probing build becomes `failed` with `reason.step` `cancelled`, and a `build` record).
- New GET /v1/policy (any enrolled client) and PUT /v1/policy (an admin; each change a `policy`
  record naming who), with the `Policy` (`moca-template-policy/1`: profiles with their rules and
  size envelope, allowed registries, trusted gate records by sha256, quotas) and `PolicyView`
  schemas. The default policy has a `base` and a `benchmark` profile.
- New GET /v1/quota: the caller's limits and use (`templates`, owned with a build registered or on
  its way there, a new build of one that holds no slot checked like a new id; `buildsQueued`,
  queued, building or probing; `active`; `owned`, template ids owned in any status, a failed or
  cancelled-only one included, 200 when the policy does not set it), and on the sandbox profile the
  live-sandbox cap (`sandboxes`). `owned` counts retired ids too, and a retired id is never served
  again, so it is in effect a lifetime cap per subject: a user who retires as they go reaches it in
  time, and only an admin raises it.
- New error codes `policy_refused` (422, with `rule`, the gating rule's id from
  `deploy/sbx/template-onboarding/governance/GATING-RULES.md`) and `template_exists` (409: ids are
  unique per deployment, the first creator owns one). `quota_exceeded` on a create names the quota
  (`quota`: `templates`, `buildsQueued` or `owned`). The `Error` schema adds `rule` and `quota`.
- `TemplateBuild` adds `handle` (the create's handle; equal to `buildId` for an imported build) and
  `reason` (why a build failed or was rejected), and GET /v1/templates/{id}/builds/{build} also
  finds a build by its handle.
- A refused create is recorded as a `check` provenance record only on an existing template's stream
  the caller may write; a refusal on an id no template holds writes one audit line instead
  (`template_create_refused`, with the subject, `templateId` and the failed `rules`).

Upgrade note (the policy fails closed):

- X12 applies under every profile, `base` included: a `skip_git_identity_check: true` that no gate
  record backs is refused (`422 policy_refused`, rule `X12`). A `base` client sends a gate record
  showing commits refused (X5: `agent_can_commit: "no"`, `git_identity: "none"`), or drops the skip:
  the build host's git identity check then needs git with an identity in the image, or no git at all
  once the build-snapshot change in [#757](https://github.com/rossoctl/moca/pull/757) is in.
- A stored policy (`<SH_PROVENANCE_DIR>/policy.json`) that names a rule id outside the ones the
  check acts on (X1, X10, X11, X12, X14, X15), or an `envelope.exact` that is not two positive whole
  numbers, is refused when it is read: every create and every read of the policy or the quota fails
  until an admin PUTs a valid policy, instead of the policy silently enforcing nothing. So read
  `GET /v1/policy` and fix it **before** upgrading: afterwards only `PUT /v1/policy` succeeds (the
  file itself stays readable on the volume).

## 1.4.0

The template store and its read API ([#736](https://github.com/rossoctl/moca/issues/736)), per the
[template lifecycle spec](../specs/2026-11-03-template-lifecycle-and-provenance-design.md) §3-§4.
Every change is additive.

- GET /v1/templates mounts on both route profiles (it was `sandbox` only), so a Moca Pi brain and a
  stock agent read the same templates. Its first fields (`id`, `description`, `tools`) are unchanged;
  each template adds `owner` (null for one the deployment declared), `visibility`, `onboarding`,
  `readiness`, `tags` and `builds`, and the list adds a `hosts` block, empty until a later issue's
  host agent reports.
- New GET /v1/templates/{id}, GET /v1/templates/{id}/builds, GET /v1/templates/{id}/builds/{build}
  (each build with its own `spec`, seed included) and GET /v1/templates/{id}/tags (each tag's build,
  and when and by whom it was set), on both profiles.
- New `Template` and `TemplateBuild` schemas. A build's `readiness` comes from the relay's presence
  records: `active` with its `capacity`, `inactive`, or `unknown` when presence cannot be read.
  An imported build's id is `imported:<12 hex>`; a built one's is `sha256:<manifest hash>`.
- POST /v1/sandboxes takes `template` as `id`, `id:tag` or `id@<build id>`, resolved to one
  registered build at creation and kept for the sandbox's life; an unknown one is still
  `400 unknown_template`. The `Sandbox` schema adds `buildId` and `templateManifestHash` (null for an
  imported build, which names no snapshot).
- New error code `template_not_found` (404): an unknown template or build, or a `private` template
  the caller does not own.
- `SH_PROVENANCE_DIR` keeps the templates in a store on a persistent volume, with the provenance
  records ([#730](https://github.com/rossoctl/moca/issues/730)): `SH_SANDBOX_TEMPLATES` is imported
  into an empty store once and ignored after that. Unset, templates come from the env list at every
  start, as before.

## 1.3.0

Async turns: the owner-scoped submission API
([#387](https://github.com/rossoctl/moca/issues/387)) and the dequeue-time credential exchange
([#388](https://github.com/rossoctl/moca/issues/388)), per the
[async fan-out spec](../specs/2026-11-05-p6-async-fan-out-design.md) and
[ADR-0047](../adrs/0047-p6-async-fan-out-in-worker-drain.md). The M1 slice: a working drain under
`MOCA_TENANCY=single`.

- New POST /v1/sessions/{id}/turns (202 with the turn id), GET /v1/sessions/{id}/turns/{turnId} and
  DELETE /v1/sessions/{id}/turns/{turnId} (queued turns only). Owner-scoped: another user's session
  answers 404. `idempotencyKey` defaults to the session id, so a resubmission is deduplicated rather
  than queued behind. Documented in 1.2.0's document by oversight; recorded here.
- New `TurnStatus` schema and `turnId` path parameter. The nine turn states are pinned against the
  server's own list by a contract test.
- New POST /internal/turn-credentials, behind the existing `exchangeToken` scheme: a worker presents
  the turn id it read off the queue and gets back the credential resolved from the turn record. No
  credential and no bearer token ever travels in the work queue (MI1 §6.5). A pure read — it does not
  move the turn to `running`. The `turnId` must be the `t-<uuid>` shape the control plane mints;
  anything else is 400 `invalid_request`, refused before Redis is read. The response also carries
  the `envelope` the worker runs, with the turn's `sessionId` attached, so a claim is one round trip.
- New GET /metrics, admin-only: `counters.async_quota_refusals`, the count of submissions refused
  with 429 `async_quota_exhausted`. The control plane reports it because it is the side that refuses
  them — a worker never sees a submission that was never enqueued (§7). Process-local and reset by a
  restart; with more than one replica each request reports one replica's share.
- New error codes `turn_not_cancellable` (409, cancelling a turn that is not queued),
  `turn_not_claimable` (409, claiming a cancelled or terminal turn), `turn_not_found` (404),
  `async_quota_exhausted` (429, `MOCA_ASYNC_QUEUED_PER_OWNER` non-terminal turns already held),
  `async_tenancy_unsupported` (501, async under `MOCA_TENANCY=multi`; removed in 1.24.0, see that
  section) and `workload_runs_unavailable` (501, a submission naming a `workloadId`). Either 501 is
  answered before the quota is touched, so a request that can never be served is never reported as a
  429 and leaves no record, no queue entry and no quota slot behind (§4.2).
- `async: true` on the harness's own turn route stays removed and still answers 400 `async_removed`;
  these routes are its replacement.

Upgrade note: `LEAF_RESULT_TTL_SECONDS` is now read by the harness tier through the control plane's
own strict parse, because both write the same result keys and a drained turn's result must outlive
nothing less than its record. A value that is not a positive integer refuses to BOOT there, where a
lenient `parseInt` used to read it as `NaN` and fail every result write instead. Surrounding
whitespace is trimmed, so an env file's trailing space or CRLF still boots; blank still means the
default (86400).

Interim, and named as such: /internal/turn-credentials returns a resolved credential rather than the
MI1 S2 grants, there is no `turn_exp`, and `MOCA_TENANCY=multi` refuses async at both the submission
and the claim. M2 mints grants for both audiences with a `turn_exp` and lifts that gate.

## 1.2.0

The sandbox service's routes (sandbox-service spec §5.1),
served only by a control plane on the `sandbox` route profile (`SH_ROUTE_PROFILE=sandbox`); a moca
control plane answers 404 for all of them.

- New GET /v1/templates; POST and GET /v1/sandboxes; GET and DELETE /v1/sandboxes/{id}; and
  POST /v1/sandboxes/{id}/token, which mints a sandbox token for Exec (owner only, admins included).
- New GET /v1/janitor/sandboxes for the host janitor, behind the new `janitorToken` security scheme
  (`SH_JANITOR_TOKEN`).
- New `Sandbox` schema and `sandboxId` path parameter (`sbx-` plus 26 lowercase hex characters).
- New error codes `not_enrolled` (403), `sandbox_not_found` (404), `sandbox_terminated` (409, with
  `reason`), `name_conflict` (409), `quota_exceeded` (429) and `unknown_template` (400).
- Every sandbox route, the janitor's included, keeps its records in Redis and can answer
  `503 redis_unavailable`; POST /v1/sandboxes can answer `400 invalid_json`.
- GET /v1/discovery names the route `profile`, and on `sandbox` answers `execEndpoint` and `execCa`.
- POST /v1/auth/device/token and POST /v1/auth/token can answer `403 not_enrolled` on the `sandbox`
  profile (a subject not in, or since removed from, `SH_ALLOWED_SUBJECTS`); a refused refresh also
  revokes that login.

## 1.1.0

Per-session model selection ([spec](../specs/2026-10-14-per-session-model-selection-design.md)).

- New error codes `model_unavailable` (400) and `model_catalog_unavailable` (503).
- /internal/credentials returns the session's `model` when it names one.
- POST /v1/sessions accepts `model`; the session view shows it; new PATCH /v1/sessions/{id} switches it.
- New GET /v1/models and GET /v1/sessions/{id}/models.
