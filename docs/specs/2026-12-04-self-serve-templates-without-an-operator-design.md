# Self-serve templates without an operator: host-installed workers, memory allowances and system-wide templates — Design

Version: 0.7 (draft for review) — December 6, 2026
Status: Implemented — PRs #1157, #1155, #1159, #1160, #1161, #1162, #1163 and #1164 (2026-12-06); accepted live on a KVM host (#1163, #1164).
Milestone: **Template auto-install**, an increment of the
[template lifecycle](2026-11-03-template-lifecycle-and-provenance-design.md), registered in
[the milestone registry](README.md).
Decision record: [ADR-0051](../adrs/0051-template-workers-installed-by-host-agent.md).
Issues: rossoctl/moca#1139 (the install), #1130 (egress on a host with no curated worker), #1146
(egress credentials for store-built templates).
v0.2 answers the first review: tokens bound to the host that built the build (§3.2), a worker id
per build (§3.3), opt-in auto-install (§8), egress credentials for agent-installed workers (§4.4),
the token mint's fast refusal for a worker that won't come back (§7.4), and an owner's release of
every lease on their own template (§5.2). v0.3 answers the second: an install counts as done only
once it succeeded (§4.1), a token for a build its host has just built (§3.2), and one rule for the
allowance on new and existing deployments (§5.1). v0.4 takes the approving review's non-blocking
points: a full rollback of a failed install, `worker_tokens_off` read from the control plane's own
setting, the bundle re-copy on upgrade, and `--memory-mib` on its own. v0.5 answers a fresh-session
planning check: per-build snapshot and record names (§3.3), a rollout that ships the gate before the
install (§8.3), the wanted answer's preemption semantics (§7.2), machine-readable report codes
(§4.3), and where the work lands (§13). v0.6 moves the owners list to `GET /v1/template-owners`
(§12 item 32), out of the template routes. v0.7 records what implementation settled: a sandbox on
a build that a `--build-tag` rebuild superseded is refused (§3.3), only agents that advertise
preemption are asked to make room (§7.2, §8.2), and `templates owners --enable` never lowers an
allowance (§8.2) (§12 items 33-35).

Builds on these, reusing them without redesign:

- [Template lifecycle](2026-11-03-template-lifecycle-and-provenance-design.md): the store, builds
  and readiness (§3), the host agent (§6.1), quotas and placement by memory (§6.2), leases and the
  wanted state (§6.3), activation on first use (§6.4), cold-start pacing (§6.5), provenance (§7).
- [SBX0](2026-10-15-sbx0-internal-sandbox-service-design.md): the relay, the per-sandbox token,
  the control plane's signing key.
- Three merged changes it relies on: #1137 (`install-host.sh` picks a budget that holds one session
  when `--budget-mb` is not given), #1134 (`install-host.sh` refuses an `egress: false` record
  installed with egress) and #1147 (`install-host.sh` skips the host-CA check for a `--no-egress`
  worker, so a host with credential injection on can still install `egress: false` templates).

## 1. Problem

Self-serve templates are built and registered without an operator, but they don't run without one.
A user creates a template, a host agent builds it, the control plane registers it, and then
`mocactl sbx templates activate --wait` waits forever: the build's worker isn't installed. For every
new build an operator must:

1. add the worker id to `SBX_WORKERS` and re-run `setup.sh`, which mints the worker's relay token
   into the `moca-relay-sandbox-tokens` Secret and writes its bundle;
2. copy the bundle to the KVM host that built the snapshot, and run `install-host.sh` as root;
3. check it with `templates-check.sh`.

The user guide tells the user to "ask your operator". So the feature needs an operator on call, and
user testing of templates stalls at this step.

Turning the install on raises a second problem. **Every active template holds real memory.** A
host-built worker maps and locks its snapshot's whole memory file while it runs, so the control
plane counts it at its guest RAM plus 128 MiB, whether or not a command is running. The default
policy lets anyone create a template of up to 16 GiB and hold 8 active at once: one user can take
about 130 GiB of a host. Today's quotas count templates and leases, not memory, and they count a
lease on a shared template the same as one on a private template. So nothing nudges users toward
the shared templates that cost the deployment one worker however many people use them.

### 1.1 Current state (`rossoctl/main` @ `039bf2e6`)

- **The relay's worker credential** is a random 64-hex token per worker id, generated once by
  `setup.sh` (`ensure_worker_tokens`) into `moca-relay-sandbox-tokens`, mounted into the relay at
  `/run/relay-tokens`, and re-read from that directory on each attach (`makeDefaultValidateToken`,
  `packages/sandbox-relay/src/main.ts`). It is checked only when a worker attaches: revoking it
  refuses the next attach and leaves a live stream alone.
- **The relay already holds the control plane's public key.** The ocp-sbx overlay gives it
  `SH_SANDBOX_TOKEN_PUBLIC_KEYS` from `sbx-token-keys`, the public half of the control plane's
  Ed25519 signing key, to verify sandbox tokens on Exec. The control plane signs three token kinds
  with that key, told apart by `typ` and `aud` (`JWT`, `moca-sandbox+jwt`, `moca-sandbox-mode+jwt`).
  The relay's attach-token verifier (`moca-attach+jwt`, `MOCA_ATTACH_PUBLIC_KEYS`) exists for
  workload sandboxes and is not configured in `deploy/sbx`.
- **The worker reads its token once.** `microvm-worker` reads `SANDBOX_TOKEN` from its environment
  at start and presents the same string on every reconnect. `install-host.sh` requires it to be
  64 hex and writes it into `/etc/sbx/workers/<id>.env` (0600).
- **`install-host.sh` already takes what it can from the build:** with no `--budget-mb` it picks
  one session's minimum for the snapshot's guest, `(guest + 32) × 3 + 1024` MiB (#1137); it refuses
  an `egress: false` record installed without `--no-egress` (#1134); and it skips the host-CA check
  for a `--no-egress` worker (#1147).
- **The host agent runs as root**, starts and stops installed workers by the wanted state, and
  already runs `install-host.sh --uninstall <worker> --keep-shared` for removed builds. A `run`
  worker with no `/etc/sbx/workers/<id>.env` is reported `refused` ("worker not installed"). That
  reason is stored but never reaches readiness, so the build reads `activating` forever.
- **The worker id** is computed on the host (`template-build.sh`:
  `sbx_<id with - as _>_<first 12 hex of the image digest>`) and stored as sent at registration. No
  rule checks it. Two builds of one template from one image (an edit of `guest_ram_mb`, a rebuild
  with the host CA, a new gate record) therefore share a worker id (lifecycle design §6.1).
- **Which host built a build** is recorded: `TemplateBuild.claim.host`, set when a host claims it.
  A host's inventory (`holds`) is the host's own claim, not checked against anything.
- **Quotas** (`template-policy.ts`): `quota {templates, buildsQueued, active, owned?}` and
  `quotaBySubject`, written by an admin with `PUT /v1/quota/{default|subject}`. A quota change is
  never a widening, so any admin may make it. `active` counts the builds the subject holds a lease
  on, in the whole catalog, whoever owns them (`takeLeaseLocked`).
- **Placement never evicts** (`activation.ts`, `place()`): a lease that would displace a placed
  build is refused `409 no_active_slot`. A worker with a live sandbox record (`busyWorkers`) is
  never in `stop`. The control plane does not know whether an Exec is in flight or a lease-mode VM
  is held; the host does (populated `pool-N` cgroups and open `.lease-state` files, which
  `install-host.sh`'s `check_worker_idle` already reads).
- **No "system-wide" templates in the store.** Declared templates (`SH_SANDBOX_TEMPLATES`,
  `imported:` build ids, `owner: null`) are always on and need no lease. Every store template has an
  owner and is charged like any other.
- **Egress on an agent-only host is impossible** (#1130): `setup.sh` accepts an egress host only if it
  owns a curated worker, and `egress-config.ts` repeats the check. And even with the host accepted,
  the credential lookup (`POST /v1/egress/credential`, `egress-handlers.ts`) answers
  `sandbox_not_found` unless the sandbox's worker is in the egress host's configured `workers`
  (#1146), which never names a store-built worker.

### 1.2 Acceptance

1. On a deployment set up once with the template store, host agents and this feature on, a user an
   admin has enabled creates a template, follows it to `registered`, runs
   `mocactl sbx templates activate ID --wait` until it's `active`, and runs a command in a sandbox
   of it. **Nobody touches the deployment after its setup.** The live test uses an image the default
   policy admits (one written without a registry host, from the deployment's own registry), or runs
   after #1141.
2. A user nobody has enabled is refused at create, with a message that says to ask an admin.
3. A user's own active templates never hold more memory than the allowance an admin gave them; the
   activation that would go over is refused and names what holds the allowance.
4. Using a built-in or promoted (system-wide) template costs the user nothing against any
   allowance.
5. When memory is short, a system-wide template is placed before personal ones, and may stop an
   idle personal template to make room. A personal template running a command, or holding a
   lease-mode VM, is never stopped for it.
6. Retiring a build stops the host from getting new credentials for its worker, and the agent
   uninstalls it, as today.
7. Operator-installed workers, their static tokens and the declared templates work exactly as
   before.

## 2. Decision summary

| #   | Decision                                                                                                                                                                                | Section |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| D1  | The control plane signs a **worker token** (`moca-worker+jwt`): one worker id, one host, one build, with an expiry. The relay checks it at attach.                                      | §3      |
| D2  | The **host agent installs** a `run` worker that isn't installed, with the token, through `install-host.sh`, and renews the token before it expires.                                     | §4      |
| D3  | One deployment-level **bundle per host**; nothing per template. #1130 and #1146 are folded in, so agent-installed workers can have egress.                                              | §4.4    |
| D4  | An admin **enables** a user by giving them a **memory allowance** (`quota.memoryMib`). Zero (and, with auto-install on, none) means they can't create templates.                        | §5      |
| D5  | A user's **personal** templates count against **their owner's** allowance while active, whoever uses them. **System-wide** templates count against nobody.                              | §5.2    |
| D6  | An admin **promotes** a template to system-wide (`POST /v1/templates/{id}/promote`), with a `promote` provenance record.                                                                | §6      |
| D7  | System-wide templates are **placed first**, and may **stop an idle personal template** to make room. The worker itself confirms it is idle, and drains; a busy worker is never stopped. | §7      |
| D8  | A sandbox whose worker stopped gets its next token through **activation on first use** and waits; one whose worker won't come back is refused at once.                                  | §7.4    |

## 3. The worker token

### 3.1 Shape

A compact JWS signed with the control plane's existing Ed25519 key (`makeSigner`,
`SH_SESSION_TOKEN_PRIVATE_KEY`), so the relay verifies it with the keyset it already has
(`SH_SANDBOX_TOKEN_PUBLIC_KEYS`). No new key and no new Secret.

- Header: `{alg: "EdDSA", typ: "moca-worker+jwt", kid}`.
- Claims: `iss` (the control plane's issuer), `aud: "moca-relay-worker"`, `sub` (the worker id),
  `host` (the host id), `bld` (the build id, `sha256:…`), `iat`, `exp`, `jti`.
- Lifetime: `SH_WORKER_TOKEN_TTL_SECONDS`, default 7 days (604800), range 1 hour to 30 days.

The `typ` and `aud` keep it apart from the other tokens the key signs: a sandbox token is never
accepted as a worker token, or the reverse. Each verifier checks both, as the existing ones do.

### 3.2 Issuing it

`POST /v1/hosts/{host}/workers/{worker}/token` (auth `host`, the host's own bearer). The control
plane issues a token only when all of these hold:

- the worker is the `worker` of a **registered** build (not retired or rejected) whose build id is
  host-managed (`sha256:…`);
- the requesting host is **the host that built it** (`build.claim.host`), and it still holds the
  snapshot: its last inventory lists it, **or** it reported the build `built` after that inventory
  (the agent sends its inventory before it builds, so a build registered in this run isn't in it
  yet). The route compares the build's `built` report time with the host's last inventory time
  (`at`), as the registration path already trusts the reporting host for a build it has just built
  (`heldFreshElsewhere` and the `supersedes` check in `host-handlers.ts`). The claim is the
  control plane's own record, so a host can't obtain a credential for another host's build by
  listing it in its inventory. Snapshots are never copied
  between hosts today; if that is added, it needs its own record of which host may serve a build;
- the worker id is **not** a declared template's worker (`SH_SANDBOX_TEMPLATES`), so a host can
  never get a credential for a curated worker;
- the feature is on (`SH_WORKER_TOKENS=1`, §8).

Otherwise, with nothing issued: `403 worker_tokens_off` (the feature is off), `403 forbidden` (not
the building host, not held, declared id, or a worker id that fails `W.id`), or `404 unknown_build`
(no such registered build). Each issue is audited (`worker_token_issued`, with host,
worker, build and `jti`, never the token). It writes no provenance record: a token is a credential,
not a lifecycle event, and the `activate` record of the worker's start (§6.3 of the lifecycle
design) already records that it ran.

The answer is `{token, expiresAt}`. Everything else a worker needs is deployment-level and comes
from the host bundle (§4.4).

### 3.3 One worker, snapshot and record per build, checked at registration

**Why.** Today a store build's snapshot directory, its template record and its worker are all named
from the template id and the image digest (`template-build.sh`: `NAME=<id>-<12 hex of the digest>`,
`WORKER=sbx_<id>_<same 12 hex>`; `snapshots/$NAME`, `templates/$NAME.json`), and the snapshot name
is inside the manifest hash (`build-snapshot.sh` hashes `--image "$NAME"`). So two builds of one
template from one image (an edit of `guest_ram_mb`, a rebuild with the host CA, a new gate record)
share one snapshot directory, one record and one worker. The second build overwrites the first's
record, its in-use check tests the wrong worker, and removing either build deletes the other's
snapshot. An agent that installs "the worker if its id isn't installed" would then serve the second
build from the first's snapshot.

**The rule, with auto-install on** (the agent has `SBX_AGENT_INSTALL=1`):

- The agent passes `template-build.sh --build-tag HEX12`, the first 12 hex after the `b-` of the
  claimed build's handle (`b-<26 hex>`, given at create). With it, `template-build.sh` sets
  `NAME=<id>-<HEX12>` and `WORKER=sbx_<id with - as _>_<HEX12>`, so the snapshot directory, the
  record and the worker are all per build. The image digest still pins what is pulled.
- Because the name is in the manifest hash, every store build gets its own build id. The host's
  "already built" short cut then only applies to the same build built again (an agent retry after a
  crash), never across builds. Each build costs its own snapshot on disk (its memory file is the
  guest's size); the existing removal step frees it when the build is retired.
- **A rebuild (#816) supersedes by its link, not by an equal hash.** Today a rebuild of a build
  whose snapshot is gone supersedes it only when it reports the same manifest hash. A per-build
  name makes that hash always new, so for builds made with a build tag the control plane
  supersedes on the rebuild's `rebuildOf` link (which it already records at admission), with the
  same conditions otherwise (the old build still registered, no fresh host holding it). Its leases
  and tags move as today. This changes lifecycle design §6.1's rebuild rule for these builds only.
  Its **sandboxes don't move**. Their records name the old build's worker, whose snapshot is gone,
  and the rebuild runs under its own worker id with its own workspace root. Once the old worker is
  not attached, the token mint for such a sandbox answers `410 template_retired`, naming the
  rebuild (with `activity: false` too, and before §7.4's wait). The caller creates a new sandbox;
  the old files stay in the old worker's workspace root on its host (§12 item 33).
- Curated workers, and store builds made with auto-install off, keep their image-digest names.

**Checked at registration**, when the feature is on (`SH_WORKER_TOKENS=1`): the control plane
computes `sbx_<template id with - as _>_<the first 12 hex after the handle's "b-">` and rejects a
build whose template record names another worker (new rule `W.id`), and a worker id that a declared
template uses (`W.declared`), as `T.unique` rejects today. With the feature off, neither rule runs,
so an agent that doesn't pass `--build-tag` registers builds as today. Builds registered with
image-digest ids keep them and their operator installs; a token request for one fails `W.id`, so
the agent never installs them. To move such a template to agent-managed workers, its owner creates
a new build once auto-install is on.

### 3.4 Checking it in the relay

`onAttach` today tries the static token (`validateToken`, from the Secret directory or the
environment) and then, if configured, the workload attach verifier. A third check is added, after
the static one and before the workload one, for a Hello whose sandbox id has the template-worker
shape (`^sbx_[a-z0-9_]+_[0-9a-f]{12}$`):

- the token verifies against `SH_SANDBOX_TOKEN_PUBLIC_KEYS`, with `typ` `moca-worker+jwt`, `aud`
  `moca-relay-worker`, and `exp` in the future (the relay's usual clock leeway);
- `sub` equals the Hello's sandbox id;
- no static token exists for that id (the directory file or `SH_RELAY_TOKEN_<id>`): a worker that
  has a static token is an operator's, and only that token admits it.

**The shared fallback no longer admits these ids.** Today `makeDefaultValidateToken` falls back to
`SH_RELAY_TOKEN` for any id with no per-id token, and in the combined profile `setup.sh` hands that
token to the in-cluster container sandbox (`moca-relay-attach`). Left as is, its holder could attach
under an agent-installed worker's id before the real worker does, and the duplicate-Hello refusal
would lock the real one out. So with worker tokens on, an id of the template-worker shape is admitted
only by a per-id static token or a worker token, never by `SH_RELAY_TOKEN`. No existing user of the
fallback has such an id: the container tier's ids are `moca-sandbox-<n>`.

A pass parks the worker as today. **The expiry is checked only at attach**, as the static tokens
are. No expiry timer closes the stream (unlike workload attach tokens), so a token expiring never
cuts off running commands. A refusal logs a fixed reason, never the token.

Off unless the relay has `SH_WORKER_TOKENS=1` (§8); with it off, the relay behaves exactly as today.

### 3.5 Revocation

- **Retire or reject:** the control plane stops issuing tokens for the build's worker at once, and
  the agent's existing removal step uninstalls the worker (§6.1 step 7 of the lifecycle design).
- **A host dropped from `SBX_TEMPLATE_HOSTS`:** its bearer is revoked by `setup.sh` as today, so it
  can't renew. Its workers' tokens run out within the TTL.
- **Accepted:** a token already issued stays valid until it expires, even after a retire. A worker
  that's still attached keeps its stream, as with static tokens today. What bounds the exposure is
  the TTL, plus the fact that only the host's own bearer can obtain one. A relay-side deny list by
  `jti` is not built (§11).

## 4. The host agent installs workers

### 4.1 When

In each wanted-state run (`activation()` in `host-agent.sh`, every 15 s and after each build
poll), for each `run` worker that **isn't installed**. A worker counts as installed only once an
install succeeded: it has an `/etc/sbx/workers/<id>.env` and, if the agent installed it, an
`agent-installed <id>` line in the manifest (§4.2). An env file the agent's own install left behind
without that line (an install that died part way) doesn't count. An operator's install has an env
file and no `agent-installing` line, and counts as installed, as today.

1. **Find its snapshot** from the agent's own template records, by the build id and worker, as the
   removal step does today, never from a path the control plane sends. None found: report
   `refused` ("no template record for this build on this host"), as today.
2. **Count it as a start:** an install takes one of the `SBX_START_CONCURRENCY` start slots, like a
   start, since it ends in one.
3. **Get a token** (§3.2) and write it to `/etc/sbx/workers/<id>.token` (0600, root), atomically
   (write a temporary file, then rename).
4. **Install:** `install-host.sh --agent <host bundle dir>` with
   `--token-file /etc/sbx/workers/<id>.token`, `--snapshot <snapshot>` and `--no-wait`, plus
   `--no-egress` when the template record says `egress: false` (#1134 refuses otherwise; #1147 lets
   it install on a host with credential injection on). With no `--budget-mb`, #1137's rule gives one
   session's minimum.
5. **Report** `installed` at `POST /v1/hosts/{host}/workers/report` (a new event, §4.3), then
   `attached` once the unit is active, as a start reports today. A failed install reports
   `install_failed` with `install-host.sh`'s last error line, redacted like a build failure's
   (`SBX_REGISTRY`, URLs, addresses).

A failed install is retried no sooner than 5 minutes later, and a repeat with the same reason isn't
recorded again (as `refused` is today), so a host whose installs keep failing doesn't grow the
provenance stream every 15 s.

**A failed install leaves nothing that reads as installed.** `install_worker` writes the env file
and its manifest line before it runs `systemctl daemon-reload`, `enable` and `restart`, under
`set -e`, so a failed restart today dies with both on disk, and an agent that tested only for the
env file would never retry. In `--agent` mode, `install-host.sh` sets an `EXIT` trap in
`install_worker` that, on a non-zero exit, **undoes everything the install wrote for this worker**:
`systemctl disable` if `enable` ran (so the next boot doesn't start a worker with no env file),
the slice unit, the egress drop-in, the relay CA copy, the env file, the agent's token file, and the
worker's manifest lines, then `systemctl daemon-reload`. That is the worker's own part of
`--uninstall --keep-shared`, run against what was written so far, so nothing is left untracked.
Shared units the install created (`moca-egress`) stay, as `--keep-shared` keeps them. It writes
`agent-installed <id>` only after `systemctl restart` returned 0. And the agent, as a second guard, treats an `agent-installing <id>` line with no
`agent-installed <id>` as not installed, so a trap that never ran (the host lost power) is also
retried.

### 4.2 Changes to `install-host.sh` and the worker

- **`--agent DIR`** reads the deployment-level worker settings from the host bundle (§4.4)
  instead of a per-worker bundle: `RELAY_ADDR`, `RELAY_TLS`, `SH_WORKSPACE_IDLE`,
  `SH_WORKSPACE_IMAGE_MB`, the lease settings, and `relay-ca.crt` if present. `SANDBOX_ID` is the
  worker id from the template record. The workspace drive's size belongs to the snapshot (#907):
  when the snapshot's manifest records it (a per-snapshot build setting is under way), `--agent`
  takes it from there, and the bundle's value is only the fallback.
- **`--token-file PATH`** sets `SANDBOX_TOKEN_FILE=PATH` in the worker's env file instead of
  `SANDBOX_TOKEN`, and checks the file holds a three-part JWS (it doesn't verify it; the relay does).
- **`--no-wait`** skips `wait_attached`, so the agent's 15 s run never blocks on a worker start.
  Readiness follows the relay, as it does for starts.
- **The manifest** records `agent-installing <id>` when an `--agent` install starts and
  `agent-installed <id>` once the unit has started (§4.1), so the agent renews and uninstalls only
  the workers it installed, and can tell an install that died part way from a finished one. An operator's worker is never touched by the agent, beyond the start and
  stop it already does.
- **The worker** (`microvm-worker`) reads `SANDBOX_TOKEN_FILE`, if set, **on every connect**, so a
  renewed token takes effect at the next reconnect with no restart. `SANDBOX_TOKEN` stays as today
  for operator-installed workers. (The relay already comments that a worker "re-reads its token
  file". Today it doesn't; this makes it true.)

### 4.3 Renewal and reports

- **Renewal:** in each wanted run, for each agent-installed worker that's installed, whose build
  the host still holds, and whose token has less than half its lifetime left, the agent gets a new
  token and replaces the file atomically. A refusal (the build was retired) leaves the old file; the
  removal step uninstalls the worker.
- **Report codes.** `POST /v1/hosts/{host}/workers/report` gains an optional `code` beside the
  free-text `reason`, so readiness never parses text: `not_installed`, `no_record`,
  `memfile_mismatch`, `start_failed`, `install_failed`, `worker_tokens_off`, `busy`. A report with
  no `code` (an older agent) is read as today: no readiness reason. An inventory with no
  `agentInstall` (an older agent) reads as `false`.
- **New report events:** `installed`; `install_failed` with a reason; `preempt_refused` (code
  `busy`); and `detached` with `reason: preempted`. `install_failed` is
  stored per build like `refused`, and **reaches readiness**: a leased build whose only placement's
  host reports it reads `unavailable` with `readinessReason: install_failed`. The existing `refused`
  ("worker not installed") reaches readiness as `not_installed` when auto-install is off for that
  host: the agent reports `agentInstall: false` in its inventory's `limits` (from
  `SBX_AGENT_INSTALL`), **or** the control plane's own `SH_WORKER_TOKENS` is off. The second
  covers an out-of-step bundle (§8.1), where the agent still says `true` but can't get a token. Both are shown by `mocactl sbx templates show`
  and `activate --wait` as one plain sentence. These readiness reasons apply with auto-install on or
  off: they are a fix for today's endless `activating`, not part of the switch.
- **A failed start of an installed worker** (a `refused` for any other reason, such as
  `systemctl start` failing) reaches readiness too, as `start_failed` with the reason. Today it also
  leaves the build `activating`.
- **Provenance:** `installed` and `install_failed` are `activate` records by `host:<id>`, with
  `event` set accordingly, as `attached` and `refused` are today.

### 4.4 One bundle per host (and #1130)

`setup.sh` already writes one bundle per template host (`.generated/host-agent/<id>/`:
`host-agent.env`, `host-agent.token`, maybe `api-ca.crt`). With auto-install on, it adds the
deployment-level worker settings to the same directory (`worker-defaults.env`, `relay-ca.crt`). The
operator copies this bundle to the host once, at host setup. Nothing is per template any more.

**Egress on a template host with no curated worker (#1130):**

- `setup.sh` accepts a host id from `SBX_TEMPLATE_HOSTS` in `SBX_EGRESS_HOSTS` with an empty worker
  list (`host=`), and writes its egress token and bundle as for any egress host. The other checks
  (a listed worker must be a curated template worker, owned by one host) are unchanged.
  `egress-config.ts` accepts the same.
- `install-host.sh --egress BUNDLE` works on a host with no worker yet. It installs
  `moca-egress.service` itself when absent (today a worker install must come first), creates the
  host CA, and writes the credential drop-in. The operator runs it once at host setup, so the CA
  exists before the first build that needs it: the host agent builds an `egress: true` spec with
  `template-build.sh --egress-ca /etc/sbx/egress/ca.crt` on a host with credentials on (the runbook's
  "The template host agent").
- An agent-installed worker of an `egress: true` build is wired to the host's `moca-egress` as an
  operator's would be.
- **The credential lookup decides from the build (#1146).** `POST /v1/egress/credential` today
  requires the sandbox's worker to be in the egress host's configured `workers`, which never names a
  store-built worker. For an egress host that is also a template host (the same id), a sandbox is
  also eligible when its build is host-managed, its spec says `egress: true`, and the calling host is
  the one that built it (`claim.host`, as §3.2). The configured list still decides for curated
  workers.

## 5. Who may make templates: the memory allowance

### 5.1 The setting

A new optional quota field, `memoryMib`, in the default quota and in each subject's override
(`quota`, `quotaBySubject`). It is written like the other quota fields, by an admin with
`PUT /v1/quota/{default|subject}` and `mocactl sbx templates quota TARGET --memory-mib N`, with the
same compare-and-set and the same `policy` record. A write without `memoryMib` keeps the target's,
as `owned` works today. **`--memory-mib` may be given on its own.** Today the CLI requires
`--templates`, `--builds-queued` and `--active` together (`cli.ts`), and the server's `quotaBody`
requires those three; both change so that a counter left out keeps the target override's value,
or, for a subject with no override yet, the default's. So enabling a user is one flag, and the
new override copies the default's three counters. An override without `memoryMib` falls back to the default's `memoryMib`.
That is a new fallback rule: `quotaFor` today falls back field by field only for `owned`, and
requires `templates`, `buildsQueued` and `active` in every override. `QUOTA_KEYS` and the quota
validator in `policyProblems` (which today allows only `templates`, `buildsQueued`, `active` and
`owned`) gain `memoryMib`.

- **`memoryMib: 0`** means the subject is **not enabled**. A template create, or a new build of an
  existing template, is refused `403 templates_not_enabled` ("making templates isn't enabled for
  you on this deployment; ask an admin"), before any other check. Everything else stays open: the
  subject still sees, uses and activates system-wide templates, and still retires, edits and
  deletes their own. **A new build of a promoted template is not refused**: it is charged to nobody
  (§6.2), so the owner's allowance doesn't gate it.
- **`memoryMib: N`** (N > 0) means enabled, with an allowance of N MiB (§5.2).
- **No `memoryMib` in the effective quota** depends on whether auto-install is on
  (`SH_WORKER_TOKENS=1`, §8.1):
  - **on:** it reads as **`memoryMib: 0`**. Nobody makes templates, or runs their own, until an
    admin enables them. This is how a stored policy from before this change reads once an operator
    turns auto-install on (§8.2). Without it, removing the operator's install step would remove the
    only gate there is.
  - **off:** it keeps today's behaviour: no create gate, and `active` counts as today. A deployment
    that upgrades without turning auto-install on changes nothing.

**One rule for new and existing deployments.** The default policy (the one a new template store
adopts at its first read) has no `memoryMib`, so the rule above decides for every deployment: with
auto-install on, nobody makes templates until an admin enables them; with it off, templates work as
today. A new deployment that follows the install guide turns auto-install on, so it starts
creation-gated. An admin enables one user with an override, or everyone with a default
`memoryMib`.

### 5.2 What counts against it

A template is **personal** when it has an owner and isn't system-wide (§6). A personal build is
**charged** while it is wanted or running anywhere: leased by anyone, placed, running, draining a
live sandbox, or in an idle grace. Its charge is the control plane's existing cost,
`costMib(build)`: guest RAM plus 128 MiB.

- **Charged to its owner**, whoever holds the lease. A personal template that is visible to
  everyone and used by other people stays on its owner's allowance until an admin promotes it. This
  keeps "make it visible" from being a way around the allowance.
- **An activation that would go over** is refused, under the activation lock as today:
  `429 quota_exceeded` with `quota: memory`, `owner`, `limitMib`, `usedMib`, the build's
  `costMib`, and `heldBy` (the owner's charged templates and their costs). When the caller isn't the
  owner, the message says it is the owner's allowance that is full. A renewal of a lease on an
  already charged build is never refused.
- **The activation on first use** (a sandbox create, and §7.4's token mint) applies the same
  check.
- **Whose rule applies** follows the owner. A personal build is charged to its owner when the
  owner's effective quota has `memoryMib` (including the 0 it reads as with auto-install on).
  Otherwise (auto-install off, owner with no allowance) the lease is counted against the
  **caller's** `active`, as today, even if the caller has an allowance of their own. So every lease
  is bounded by one rule or the other.
- **Who may enable a user or promote a template:** any admin (the `admin` role), as any quota
  write is today. Neither is a policy widening (`policyWidens`), so neither needs a settings admin
  (`SH_ADMIN_SUBJECTS`).
- **System-wide and declared templates are never charged**, and an activation of one checks no
  quota at all (maintenance and placement still apply).
- **`active` stops applying** to a subject whose effective quota has `memoryMib`: the allowance
  replaces it. `templates`, `buildsQueued` and `owned` stay, as a backstop against spam.
- **`GET /v1/quota`** (and `mocactl sbx quota`) adds
  `memory {limitMib, usedMib, source, charged: [{template, buildId, costMib}]}`.

The charge counts what the control plane believes holds memory, not a live measurement. A worker
draining a live sandbox with no lease still counts, because it holds its memory file.

**An owner can free their own allowance.** Other users' leases on a personal template hold its
owner's allowance, and `deactivate` today drops only the caller's own leases (an admin's
`{all: true}` drops everyone's). So the owner of a template may also send `{all: true}` for their
own template: every lease on it is dropped, each holder's next use takes a lease again (and is
refused if the allowance is still full), and a `deactivate` record names the owner. Sandboxes
already running on it keep running until they end, as with any deactivate. Their worker drains
and still counts until it stops.

**Which number bounds what.** Two figures size a worker, and they do different jobs:

- **`costMib`** (guest + 128 MiB) is what the control plane counts a worker at: in the allowance,
  and in placement, where a host's `used` is the running workers' `costMib` plus their measured
  `vmCommittedMib` (lifecycle design §6.2). Placement, above the host's memory floor, is what bounds
  a host's memory.
- **The worker's budget** (`SH_MAX_COMMITTED_MB`, #1137's `(guest + 32) × 3 + 1024` MiB by
  default: 7,264 MiB for a 2,048 MiB guest) is the worker's own admission ceiling for the VMs it
  runs at once. It doesn't reserve memory on the host. The VMs' real use shows up in
  `vmCommittedMib`, which placement counts.

So an operator sizes a host by its memory floor and the guest sizes of the templates it serves; the
budget only stops one worker running more VMs than it should.

## 6. System-wide templates: promotion

### 6.1 The action

- `POST /v1/templates/{id}/promote` and `POST /v1/templates/{id}/demote`: admins only (the
  existing `admin` role). Idempotent: promoting a promoted template answers with `record: null`.
- A promotion is refused `409 not_shareable` unless the template is `deployment`-visible and its
  builds' attestation is `deployment`: a self-attested template must have its gate record trusted
  first, as making it visible requires today.
- The template document gains `systemWide: boolean` (absent reads as `false`). While it is
  `true`, a change to `private` visibility is refused `409 system_wide` ("demote it first").
- Each change is a new provenance kind, **`promote`**, with `{from, to}` (booleans), the admin as
  subject, and the template's last record cited, like `visibility`. `promote` is added to
  `RECORD_KINDS` and to `verify-provenance.py`'s list.
- `mocactl sbx templates promote ID` and `mocactl sbx templates promote ID --demote`.
  `mocactl sbx templates ls` shows each template's kind: `built-in`, `system`, or `personal`.

### 6.2 What it changes

- **Promotion applies to the template**, so to all its builds. A new build its owner registers
  later is system-wide too, and the owner's allowance doesn't gate it (§5.1). The owner keeps every owner action, tags included. An admin who doesn't
  trust that demotes, or transfers ownership (`PUT /v1/templates/{id}/owner`) to an admin.
- **Charges:** the charge is removed at once: the template's builds leave their owner's
  `usedMib` with the promotion, and no later activation charges them.
- **Lifecycle:** a promoted template still starts on demand, by lease, and stops when nobody holds
  a lease and no sandbox runs on it, exactly like any store template today. It isn't always on, as
  declared templates are.
- **Placement:** it goes before personal templates (§7).

## 7. Memory priority: personal templates give way

### 7.1 Order

`place()` and the wanted state place builds in two classes. First the **system-wide** builds (in
lease order, as today), then the **personal** ones (in lease order). Declared templates aren't
placed, as today. A personal build placed but not yet started may lose its place to a system-wide
build that arrives later. A running personal build keeps its place unless §7.2 applies.

**Taking a lease** changes for system-wide builds only. Today `takeLeaseLocked` refuses a lease that
doesn't fit (`409 no_active_slot`, `reason: memory`) or that would displace a placed build, and keeps
no lease. That stays true for **personal** leases, first use included: a personal lease never
displaces anything. A **system-wide** lease that doesn't fit, or that displaces only personal builds,
is **kept**: the build is wanted, §7.2 makes room, and the caller is answered as a queued start is
today: `readiness: activating`, `queued: true`, and `409 template_not_active` with `Retry-After` on
first use. `activate --wait` and the create's wait already handle that answer. `readinessOf` reports
such a build `activating` with `queued: true` (today an unplaced lease reads
`unavailable / memory`). A system-wide lease
that would fit nowhere even with every personal worker on its holders stopped is still refused
`409 no_active_slot`, as today, so a lease is never kept for a build that can't run.

### 7.2 Stopping an idle personal worker to make room

When a system-wide build fits on none of its holders, the control plane looks on those holders for
**running personal workers** whose cost, added to the host's headroom, would let it fit. It picks
the fewest workers it can, the most recently started first (they've had the least use of their
cold start). It only looks on holders whose agent reports `preempt: true` in its inventory's
`limits` (an agent with this design's §7.3 call). A holder whose agent doesn't is never asked, and
its workers don't count as room (§12 item 34). It never picks:

- a system-wide or declared worker;
- a personal worker held by a Moca Pi session (`sessionWorkers`, `holdPinnedWorker`): a session's
  turns reach the worker through the harness's exec path, not the sandbox token mint, so §7.4's wait
  doesn't cover them;
- a personal worker whose host is braked (stale or under memory pressure);
- a personal worker that preemption stopped less than 10 minutes ago and that has started again
  since (no flapping). Separately, a worker that answered "busy" isn't asked again for 60 s.

The candidates' start times and the back-off marks are kept in the host registry, in memory, as the
host state is. A control-plane restart forgets them, which at worst lets one worker be asked again
early.

The picked workers go into a new list in the wanted answer, **`preempt: [{template, buildId,
worker, for}]`** (`for` is the system-wide build waiting for the room). Unlike `stop`, `preempt` may
name a worker with live sandbox records: the control plane can't see whether a command is running,
so it asks the host.

**What the wanted answer says, step by step:**

- **While a preemption is asked:** the personal build stays in `run` (it is still running) and is
  also in `preempt`. The waiting system-wide build is not in `run` yet.
- **After the agent reports `detached` (`preempted`):** the personal build is no longer placed on
  that host, so it leaves `run` and isn't restarted. Its leases stay, and it is placed again, after
  system-wide builds, when there's room. The system-wide build is placed, and appears in `run`, in
  the next answer, once the freed memory or slot shows.
- **After `preempt_refused`:** nothing moves; the control plane tries other candidates.

**Memory or slots.** Preemption applies when a system-wide build fits on none of its holders for
either reason: memory headroom (`reason: memory`) or the host's active limit (`no_slot`). A stopped
personal worker frees both.

### 7.3 The worker decides whether it's idle

The host can't reliably tell from outside. `install-host.sh`'s `check_worker_idle` counts every
populated `pool-N` cgroup, and a worker that has run a command keeps its standby VMs there
(`SH_STANDBY_DEPTH=2`) until they idle out (`StandbyIdle`, about 90-112 s as measured), so a
recently used but idle worker reads busy for that window. More importantly, any check made from
outside races a command the relay routes between the check and the stop. So **the worker answers,
in one step**:

- **The worker** gains a local control socket, `/run/sbx/workers/<id>/control.sock` (0600, root),
  with one call, `drain-if-idle`. Under the pool's lock, if no Exec is in flight and no lease-mode VM
  is held (the pool's `inFlight` and `leaseVMs`, which `/stats` already reports), the worker marks
  itself **draining** and answers `{drained: true}`. From then on it refuses every new Exec with a
  retryable `UNAVAILABLE` ("worker stopping"). Otherwise it changes nothing and answers
  `{drained: false, inFlight, leaseVMs}`. Standby VMs don't count: stopping destroys them, and a
  restart makes new ones.
- **The agent** calls it for each `preempt` entry.
  - **Drained:** the agent stops the unit and reports `detached` with `reason: preempted`. The
    control plane writes a `deactivate` record by `host:<id>` with `event: preempted` and the build
    it made room for.
  - **Not drained:** the agent stops nothing and reports `preempt_refused` (code `busy`). The
    control plane doesn't ask for that worker again for 60 s, and tries others.
  - **No answer** (an older worker, no socket): treated as busy, so an older worker is never
    preempted.
- **An Exec refused while draining** is one that arrived in the second between `drain-if-idle` and
  the stop. Its client gets the retryable error, mints again, and waits as §7.4 says. No command
  that started is cut off.

A stopped personal worker's leases **stay**. Its build is wanted, and is placed again (after the
system-wide builds) when room appears. Until then it reads `unavailable` with
`readinessReason: preempted`. Its charge stays on the owner's allowance while its leases stand,
since the build is still wanted.

### 7.4 A sandbox whose worker was stopped

A sandbox between commands on a stopped worker keeps its `/workspace`. Workspaces live on the
host's disk (`SH_WORKSPACE_ROOT`), and a worker restart re-adopts them (the startup sweep keeps a
workspace younger than `SH_WORKSPACE_IDLE`, which `setup.sh` sets above the longest sandbox
lifetime). What's lost is only a warm VM, and a stopped worker never holds a lease-mode VM (§7.3).

Its next command must wait for the worker. So `POST /v1/sandboxes/{id}/token`, on a sandbox whose
build is host-managed and whose worker isn't attached, takes a lease for the caller as activation
on first use does (lifecycle design §6.4; `reason: first_use`, same refusals, same charge), and
answers `409 template_not_active` with `readiness` and `Retry-After`. When the build can't be
placed yet (a preempted personal build waiting for room), the lease is refused as any personal lease
is, `409 no_active_slot` with `Retry-After`. Both are waits: `mocactl sbx run`, `exec` and `up` wait
out either, as `sbx create` does today, up to 10 minutes, saying why. A direct `sandbox/v1` client
sees the 409 at its token mint and retries.

This also covers a worker that stopped for any other reason, such as a host reboot. A mint against
an absent worker answers with a clear wait, instead of a token for an Exec that fails at the relay.

**A worker that won't come back is refused at once, not waited for.** The wait is for a worker
expected to return (preempted, a host restart, a stop after its leases ended). When the build's
readiness already says it can't run without someone acting (`readinessReason` `not_installed`,
`install_failed` or `start_failed`, §4.3, or `memfile_mismatch`, which needs a rebuild), the mint
takes no lease and answers `409 template_unavailable` with that reason, which `mocactl` reports
without retrying. For `install_failed`, whose install the agent retries every 5 minutes, the answer
also carries `Retry-After` (the time to the next attempt), so a client that wants to can come back. A first install, where the worker was
never installed but auto-install is on for its host, is expected to come back, so it waits.
`not_held` isn't in the refusal set: right after a build, the next inventory hasn't listed the
snapshot yet, and that clears by itself within one agent run.

## 8. Settings, compatibility and rollout

### 8.1 Settings

| Setting                       | Where                | Default                        | Does                                                                                 |
| ----------------------------- | -------------------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| `SBX_TEMPLATE_AUTO_INSTALL`   | `setup.sh` env file  | `0` (opt-in)                   | turns the feature on: sets the three below, writes the host bundles' worker defaults |
| `SH_WORKER_TOKENS`            | control plane, relay | set by `setup.sh`              | the control plane issues worker tokens; the relay checks them                        |
| `SH_WORKER_TOKEN_TTL_SECONDS` | control plane        | 604800 (7 days)                | a worker token's lifetime                                                            |
| `SBX_AGENT_INSTALL`           | `host-agent.env`     | as `SBX_TEMPLATE_AUTO_INSTALL` | the agent installs `run` workers it doesn't have                                     |

**Auto-install is opt-in**, on every deployment, new or existing. Re-running `setup.sh` never turns
it on by itself, because turning it on also turns template creation off for every user without an
allowance (§5.1, below). The install guide for a new deployment sets `SBX_TEMPLATE_AUTO_INSTALL=1`;
an existing one turns it on with the sequence in §8.2.

With `SBX_TEMPLATE_AUTO_INSTALL=0`, installation and credentials work as today: operator installs
and static tokens. `setup.sh` writes `SBX_AGENT_INSTALL=0` into the host bundles then, and an agent
whose token request is answered `403 worker_tokens_off` (a bundle that is out of step) installs
nothing and reports the worker `refused` ("worker not installed"), as today, not `install_failed`.
The control plane reads that as `not_installed` from its own setting, whatever the agent's
`agentInstall` says (§4.3), so the build doesn't sit in `activating`. The readiness reasons of §4.3 (`not_installed` instead of an endless
`activating`) apply in both modes.

Promotion is always available with the template store. The memory allowance applies whenever the
effective quota has `memoryMib`, and with auto-install on, a quota without it reads as 0 (§5.1). So
turning auto-install on also turns creation off for everyone an admin hasn't enabled.

### 8.2 Compatibility

- **Operator-installed workers** keep their static tokens. The relay tries those first, and never
  admits a signed token for an id that has one.
- **An older relay** ignores worker tokens, so an agent-installed worker fails to attach and its
  build reads `install_failed` or stays `activating`. `setup.sh` rolls the relay and the control
  plane together, so this happens only with a hand-mixed deployment.
- **An older agent** never installs and never reports `installed`, so its builds behave as today.
- **A stored policy without `memoryMib`**, once auto-install is on, reads as an allowance of 0 for
  everyone (§5.1): creation is off until an admin enables users. Templates that already exist stay,
  and their sandboxes keep running. To activate one again, its owner needs an allowance, or an admin
  promotes it. With auto-install off, nothing changes.
- **Turning it on for an existing deployment**, in order:
  1. Upgrade with `SBX_TEMPLATE_AUTO_INSTALL` unset. Creation and installation don't change yet;
     readiness and the token mint already report a worker that isn't installed or failed to start
     (§4.3, §7.4), in both modes.
  2. An admin lists who owns templates now, with what each would cost:
     `mocactl sbx templates owners` (new, admins only), one line per owner with their templates'
     ids, kinds and `costMib`, and the allowance each would need to activate all of them.
  3. The admin enables those users (`mocactl sbx templates quota SUBJECT --memory-mib N`), or
     promotes the templates meant for everyone, or both. `templates owners --enable` writes an
     override for every listed owner that has none, at the allowance printed and with the
     default's three counters, as one compare-and-set per owner, and prints old -> new for each.
     It skips an owner whose allowance already covers what they need, so it never lowers one
     (§12 item 35).
  4. The operator sets `SBX_TEMPLATE_AUTO_INSTALL=1`, re-runs `setup.sh`, and **copies each
     regenerated host bundle** (`.generated/host-agent/<id>/`) to its template host, then restarts
     the agent's timers. `SBX_AGENT_INSTALL` lives in the host's own `host-agent.env`, which
     `setup.sh` doesn't reach: a host that keeps its old copy keeps `SBX_AGENT_INSTALL=0` and never
     installs, while the control plane has the feature on.
     Operator-installed workers keep running and keep their static tokens throughout.
- **An older agent** doesn't advertise `preempt` (§7.2), so its host is never asked to stop
  anything, and its personal workers don't count as room. A system-wide build that only such a host
  could make room for is refused `409 no_active_slot` with `Retry-After`, as today, and the
  client retries.

### 8.3 Rollout

Done: #1134, #1137 and #1147 have merged. The rest, one PR each, in this order. Each is usable and
safe on its own; nothing turns auto-install on until step 7.

1. **Readiness and the mint (both modes).** Report `code`s and `agentInstall` in host reports;
   the readiness reasons `not_installed`, `start_failed`, `install_failed`; the mint's
   `409 template_unavailable` for a worker that won't come back. Fixes today's endless
   `activating` on its own.
2. **Worker (Go).** `SANDBOX_TOKEN_FILE` re-read on each connect; `drain-if-idle` on the control
   socket (unused until step 8).
3. **Host scripts.** `template-build.sh --build-tag`; `install-host.sh` `--agent`, `--token-file`,
   `--no-wait`, the `agent-installing`/`agent-installed` lines and the rollback trap; `--egress` on
   a host with no worker.
4. **Control plane and relay, behind `SH_WORKER_TOKENS`.** The token route (bound to
   `claim.host`), `W.id` and `W.declared` (feature on only), the `--build-tag` rebuild rule, the
   new report events, `egress-config.ts` accepting a template host with no workers (#1130), and
   the egress credential lookup by build (#1146). Relay: the worker-token check and the closed
   `SH_RELAY_TOKEN` fallback.
5. **The allowance.** `memoryMib` (reads as 0 with `SH_WORKER_TOKENS` on), the create gate, the
   owner charge, `--memory-mib` on its own, the owner's `deactivate {all: true}`, `GET /v1/quota`'s
   `memory` block.
6. **Promotion and `templates owners`.** These must exist before step 7, since the upgrade sequence
   (§8.2) uses them.
7. **Turn it on.** The host agent's install and renewal; `setup.sh`'s host bundles, `SBX_EGRESS_HOSTS`
   with `host=`, `SBX_TEMPLATE_AUTO_INSTALL` and the settings it sets. `setup.sh` refuses
   `SBX_TEMPLATE_AUTO_INSTALL=1` before this step's release. Acceptance items 1-4 and 6-7 pass here.
8. **Priority and preemption (§7).** The system-wide lease rule and readiness, `preempt` in the
   wanted answer, the agent's `drain-if-idle` call. Acceptance item 5 passes here.

Each PR carries its own docs (§13). A release may stop after any step; steps 1-6 change nothing for
users until an admin promotes a template, and step 7 is the operator's opt-in.

## 9. Security

- **Who can get a worker credential:** only a host with a valid host bearer, and only for a worker
  of a registered build **it built** (`claim.host`, the control plane's own record) and still
  holds. A compromised host can therefore impersonate the workers of builds it built, and could
  already, since it runs them as root. It can't get a credential for a curated worker, or for a
  build another host built, even by listing that build in its own inventory (which is the host's
  unchecked claim). Today's worst case for a host lying in its inventory, writing another build's
  egress log, is not widened.
- **What impersonating a worker gives:** the Execs routed to that worker id, so the commands and
  workspaces of sandboxes of that build. The same as a stolen static token today.
- **The control plane's signing key** now also admits workers. It already admits Exec callers and
  sets lease modes, so a compromise of it was already total. No new key is added.
- **Root on the host:** the agent already runs as root and calls `install-host.sh` for uninstalls.
  An install only runs what `install-host.sh` would run for an operator, with values taken from the
  host's own template record and bundle, never from the control plane's answer, except the token.
- **Resource limits on an automatic install:** placement only asks for a worker where its
  `costMib` fits above the host's memory floor, and allowances bound what one owner can hold. The
  worker's own budget (#1137) only caps how many VMs it runs at once (§5.2, "Which number bounds
  what"). The policy's envelope bounds the guest size (16 GiB for `base` by default).

## 10. Testing

- **Control plane** (vitest): a quota write with only `memoryMib` (kept counters for an existing
  override, the default's for a new one); `not_installed` with `SH_WORKER_TOKENS` off and an agent
  reporting `agentInstall: true`; the token route (issued, including for a build the host reported
  built after its last inventory; refused for a host that lists in its inventory a build another
  host built, not held, declared id, retired build, feature off); `W.id`
  (the handle-based id) and `W.declared` at registration; two builds of one template from one image
  getting two worker ids; the egress credential lookup for a store-built `egress: true` sandbox
  (admitted for the building host, refused for another host and for an `egress: false` build); `memoryMib` read and
  write, the fallback to the default's `memoryMib`, and the old policy without it, with auto-install
  on and off; create refused when 0, and a new build of a promoted template admitted for an owner
  at 0; an owner's `deactivate {all: true}` on their own template, and refused on another's; activation charged to the owner,
  refused over the allowance with `heldBy`, free for system-wide and declared; promote and demote
  (refused when not shareable, `private` refused while promoted, the record); placement order
  (system-wide first); `preempt` selection (fewest workers, most recently started, never
  system-wide, never session-held, back-off after `preempt_refused`, no flapping within 10
  minutes); a system-wide lease kept while it waits for room, a personal one still refused, and a
  system-wide one refused when no amount of preemption would fit it; the mint's
  `409 template_not_active` for a worker expected back (and for `not_held` right after a build),
  and `409 template_unavailable` (no lease taken) for `not_installed`, `install_failed`,
  `start_failed` and `memfile_mismatch`; the default policy with no `memoryMib`, gated with
  auto-install on and open with it off;
  `templates owners` and its `--enable`.
- **Relay** (vitest): a worker token admitted for its own id; refused for another id, a wrong
  `typ` or `aud`, an expired token, a bad signature, an id with a static token; `SH_RELAY_TOKEN` refused for a
  template-worker id with the feature on, still admitted for other ids; the feature off; no stream
  closed at expiry.
- **Worker** (Go): `SANDBOX_TOKEN_FILE` re-read on each connect; a renewed file used on the next
  reconnect; `drain-if-idle` answers `drained: false` with an Exec in flight or a lease-mode VM held,
  `drained: true` with only standbys, and refuses new Execs once drained, with no race against an
  Exec admitted under the pool's lock.
- **`install-host.sh` and `host-agent.sh`** (the shell test files): `--agent` with `--token-file`
  writes `SANDBOX_TOKEN_FILE` and the manifest lines; a failed `systemctl restart` (and a failed
  `daemon-reload`) under `--agent` leaves no env file, no manifest line, no enabled unit, no slice,
  no drop-in and no CA copy, and keeps a shared `moca-egress`; and the agent retries
  that install after 5 minutes; an `agent-installing` line with no `agent-installed` counts as not
  installed; with `SBX_AGENT_INSTALL=0`, or a `worker_tokens_off` answer, no install is tried; `--no-wait`; `--egress` with no worker
  installs the unit; the agent installs a `run` worker, counts it as a start, renews a token at half
  life, never touches an operator's worker, retries a failed install no sooner than 5 minutes later,
  stops a `preempt` worker the worker reports drained, and leaves one that isn't (or has no
  control socket).
- **Workspace survival** (shell, on a KVM test host, or the worker's Go tests with a real
  workspace root): a sandbox whose worker is preempted keeps its `/workspace` across the stop and
  the restart, and its next command sees its files. This pins §7.4's reliance on the startup sweep
  re-adopting workspaces (`SH_WORKSPACE_IDLE`; see #1125 for the sweep's root handling).
- **Also covered:** `installed` and `install_failed` reports and their records; the `preempted`,
  `start_failed` and `install_failed` readiness reasons; `GET /v1/quota`'s `memory` block;
  `template-build.sh --build-tag` (names, record, worker, and "already built" only for the same
  build) in `template-onboarding/tests`; the `--build-tag` rebuild superseding by `rebuildOf`.
- **Live acceptance** (a deployment with one template host): §1.2's items 1-6, in order, with a
  user who isn't an admin. For item 5, make memory short on purpose: set the host's
  `SBX_MEM_FLOOR_MIB` so that one personal template fills it, then activate a promoted one.

## 11. Scope: not building

- An installer for the template host itself (#1143). This design defines what that installer
  sets up: the host bundle, `install-host.sh --egress`, the agent units.
- A relay deny list for worker tokens by `jti`.
- Charging by measured memory instead of the build's cost.
- Stopping a personal worker for another personal one, or an unleased draining personal worker
  just because it's idle. Only a system-wide build's need stops a personal worker.
- Groups or tenants for allowances: quotas stay per subject.
- Making promoted templates always on.

## 12. Calls made in this design (for review)

These were decided while writing, not discussed, except item 4, which the design's owner decided in
review. Items 15-19 answer the first PR review, 20-26 the later ones, 27-31 a fresh-session
planning check, and 32 the plans' review.

1. **Signed tokens over a control-plane-written Secret.** The control plane could instead write
   random tokens into a second Secret the relay mounts. That needs new Kubernetes write rights for
   the control plane, a second writer beside `setup.sh`, and about a minute of Secret sync per
   install. The signed token needs none of these, and the relay already holds the key (ADR-0051).
2. **A 7-day token, checked only at attach.** Long enough that a control-plane outage of hours
   doesn't strand workers; short enough to bound a leaked token. Never closing a live stream at
   expiry keeps running commands safe.
3. **One quota field, `memoryMib`, as both the switch and the allowance**, instead of a separate
   enable flag. One knob for admins; 0 is off.
4. **With auto-install on, no `memoryMib` means 0** (decided by the design's owner). Turning auto-install on is
   what removes the operator gate, so it also turns the allowance model on: off for everyone until
   an admin enables them. With auto-install off, nothing changes. The default policy has no
   `memoryMib`, so the same rule covers new deployments (v0.3).
5. **The allowance replaces `active`** for a subject who has one. `templates`, `buildsQueued` and
   `owned` stay.
6. **A personal template that is draining or graced still counts**, because it holds memory.
7. **Promotion is per template, and covers its later builds.** The owner keeps owner actions. An
   admin demotes or takes ownership if that's not wanted.
8. **Preemption picks the most recently started workers first**, never touches a braked host, and
   doesn't flap: 10 minutes before asking to stop the same worker again, 60 s after a busy refusal.
9. **The token mint waits for an absent worker that is expected back** (§7.4), not only a
   preempted one. Today it would hand out a token for an Exec that then fails. A worker that can't
   come back (`not_installed`, `install_failed`, …) is refused at once instead.
10. **#1130 is folded in**, because a host with no curated worker can't run egress templates
    otherwise, and auto-install makes such hosts the normal case.
11. **The worker decides whether it's idle**, through `drain-if-idle` on a local socket, not the
    agent reading cgroups: standby VMs make every used worker look busy from outside, and only the
    worker can close the race with a new Exec.
12. **A system-wide lease is kept while room is made; a personal lease never displaces anything.**
    So the never-evict rule still holds between personal templates, and a system-wide lease is
    refused only when nothing could make room for it.
13. **Workers held by a Moca Pi session are never preempted**, since a session's turns don't pass
    through the token mint's wait.
14. **`SH_RELAY_TOKEN` stops admitting template-worker ids** when worker tokens are on, so the
    shared fallback can't take an agent-installed worker's id.
15. **Tokens are bound to the host that built the build** (`claim.host`), not to the host's
    inventory, which is the host's own unchecked claim.
16. **A store-built worker's id comes from the build's handle**, not the image digest, so every
    build has its own worker and none is re-pointed (v0.5 extends this to the snapshot and record,
    item 27).
17. **Auto-install is opt-in everywhere**, so an upgrade never turns template creation off by
    itself; `templates owners` makes the enabling step before it easy.
18. **An owner may drop every lease on their own template**, so other users' leases can't hold an
    owner's allowance with nothing the owner can do.
19. **#1146 is folded in**: the egress credential lookup admits a store-built `egress: true`
    sandbox for the host that built its build.
20. **An install counts only once it succeeded** (v0.3): an `EXIT` trap in `--agent` mode cleans
    up a failed install, and the `agent-installed` manifest line is written only after the unit
    started.
21. **A token is issued for a build its host has just reported built**, not only one in its last
    inventory, so a first install in the build's own run isn't refused.
22. **`not_held` doesn't refuse the token mint at once**: it clears by itself after a build. A
    failed start of an installed worker reads `start_failed`.
23. **`SBX_AGENT_INSTALL` follows `SBX_TEMPLATE_AUTO_INSTALL`**, so with the feature off the agent
    never tries an install that can't get a token.
24. **A failed agent install is rolled back completely** (v0.4): disable, slice, drop-in, CA copy,
    env, token and manifest lines, shared units kept.
25. **`not_installed` also follows the control plane's own `SH_WORKER_TOKENS`**, so an out-of-step
    bundle doesn't leave a build `activating`.
26. **`--memory-mib` alone is a valid quota write**; omitted counters keep the target's, or copy the
    default's for a new override.
27. **The snapshot and record are named per build too** (`--build-tag`), not only the worker, so
    builds of one template from one image never share a directory. The cost: no "already built"
    reuse across builds, one snapshot each on disk, and a rebuild supersedes by `rebuildOf`.
28. **The gate ships before the install**: the allowance (step 5) and promotion (step 6) land
    before anything can turn auto-install on (step 7); `setup.sh` refuses the switch until then.
29. **`W.id` runs only with the feature on**, so an agent without `--build-tag` keeps registering
    builds as today.
30. **A preempted build leaves `run` once it's stopped**, and the system-wide build enters `run` in
    the next answer. Preemption also frees an active-limit slot, not only memory.
31. **Any admin may enable users and promote templates**, as for quota writes today; neither is a
    policy widening.
32. **The owners list is `GET /v1/template-owners`**, not `/v1/templates/owners` (decided by the
    design's owner while planning). The router takes the first route that matches, and `owners` is
    a valid template id, so a path under `/v1/templates/` would shadow a template of that name or
    be shadowed by it.
33. **A sandbox on a superseded build is refused, not moved** (§3.3). Moving its record to the
    rebuild's worker would give it an empty workspace without saying so, since workspace roots are
    per worker. A clear `410 template_retired` tells the user to create a new sandbox, and the old
    files stay on the host. This only arises after a template's snapshot is lost from every host.
34. **Only hosts that advertise preemption are asked** (§7.2). An ask to an older agent would never
    be answered, and a sandbox's token mint waits on an asked worker (§7.4). An ask ages from the
    first time it's listed: unanswered for 60 s, it stops counting, and the worker is backed off
    as a busy one is.
35. **`templates owners --enable` never lowers an allowance** (§8.2). It skips any owner who
    already has an override, `memoryMib` or not, and any owner whose allowance already covers
    what they need.

## 13. Where the work lands

For whoever plans the build. Paths are from the repository root.

**Left to the builder** (settle without asking): a `builtAt` time on `TemplateBuild` for §3.2's
comparison (`claim.at` is the claim time); where the host bundle lives on the host (suggested
`/etc/sbx/host-agent/`); how `/srv/sbx/src` gets the new scripts until #1143 (today: the operator
updates the checkout); reinstalling an idle agent-installed worker when `worker-defaults.env`
changes (record its sha256 in the manifest line, reinstall after `drain-if-idle`); a drain that
undoes itself after 30 s if no stop follows; `RuntimeDirectory=` for the control socket in
`sbx-worker@.service`; storing the token's `expiresAt` beside it for renewal; and the shape of
`GET /v1/template-owners` (admins only, §12 item 32), which `mocactl sbx templates owners` calls. A demote or an
ownership transfer that puts an owner over their allowance is allowed: running leases stay, and new
activations are refused.

**Code:**

- Control plane (`packages/control-plane/src/`): `host-handlers.ts` (token route, reports, wanted
  answer, registration rules), `activation.ts` (`place()`, classes, preemption), `sandbox-handlers.ts`
  (`takeLeaseLocked`, `mintSandboxToken`, quota and deactivate handlers, promote), `template-policy.ts`
  (`Quota`, `QUOTA_KEYS`, `quotaFor`, `policyProblems`), `template-catalog.ts` (`systemWide`,
  `builtAt`), `egress-handlers.ts` and `egress-config.ts` (#1146, #1130), `provenance.ts`
  (`RECORD_KINDS`), `token.ts` and `sandbox-token.ts` (the worker token's mint), `errors.ts` (new
  codes), `routes.ts` (new routes), `main.ts` (settings), `exchange.ts` (`holdPinnedWorker`).
- Relay (`packages/sandbox-relay/src/`): `relay.ts` (`onAttach`), `main.ts`
  (`makeDefaultValidateToken`), `sandbox-auth.ts` (the keyset, `SH_SANDBOX_TOKEN_ISSUER`).
- Worker (`remote-worker/`): `cmd/microvm-worker/main.go`, `internal/session/loop.go` (token per
  connect), `internal/vmpool` (`inFlight`, `leaseVMs`, the drain).
- Host (`deploy/sbx/`): `host-agent.sh`, `install-host.sh`, `setup.sh`, `sbx-worker@.service`,
  `sbx-host-agent.service`, `sbx-host-agent-wanted.service`,
  `template-onboarding/template-build.sh`, `template-onboarding/verify-provenance.py` (`KINDS`).
- Client (`packages/mocactl/src/`): `sbx/cli.ts`, `sbx/templates.ts`, `sbx/api.ts`, `sbx/commands.ts`,
  `sbx/exec.ts` (the mint's waits).

**Docs:**

- API: `docs/api/openapi.yaml` (the `ReadinessReason` enum, error codes, the quota schema, the new
  routes; a minor version bump) and `docs/api/CHANGELOG.md`.
- Users: `docs/sandbox/how-to/template-from-image.md` (drop "ask your operator"),
  `docs/sandbox/how-to/templates.md`, `docs/sandbox/concepts/templates.md` (readiness reasons,
  system-wide templates), `docs/sandbox/reference/templates-api.md` (errors, quotas, rule ids),
  `docs/sandbox/reference/cli-sbx.md`.
- Operators: `docs/operate/sandbox-service/install.md`, `offer-templates.md` and `runbook.md` (the
  host bundle, enabling users, promotion), `docs/operate/day-2/upgrades.md` (§8.2's sequence),
  `docs/reference/configuration.md`, `security-model.md`, `users-and-roles.md`; `deploy/sbx/README.md`
  and `RUNBOOK.md`; `deploy/sbx/template-onboarding/GUIDE.md` and `ONBOARDING.md`.
- Design: the lifecycle design's §6.1-§6.3 get a pointer to this design where it refines them.

**Tests:**

- `packages/control-plane/test/`: `host-flow`, `activation`, `template-create`, `template-admin`,
  `egress-handlers`, `egress-config`, `sandbox-token`, `openapi-contract`.
- `packages/sandbox-relay/test/`: `relay-attach`, `main-default-token`, `main-token-dir`,
  `sandbox-auth`.
- `deploy/sbx/tests/`: `host-agent`, `install-host`, `setup`, `overlay`; and
  `deploy/sbx/template-onboarding/tests/` for `--build-tag`.
- `packages/mocactl/test/sbx-cli.test.ts`, and the Go tests beside `internal/session` and
  `internal/vmpool`.
