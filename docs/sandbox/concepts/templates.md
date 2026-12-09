---
sidebar_position: 3
---

# Templates, builds and activation

> **Preview.** Self-serve templates, their builds and activation are implemented but not yet
> declared Stable; interfaces and limits may change. Known limits: [Limits](limits.md).

This page is the model behind `mocactl sbx templates`. To make and use a template, see
[Make your own templates](../how-to/templates.md); every route, error code and rule id is in the
[Template API](../reference/templates-api.md).

## The model

- **A template is a name over immutable builds.** You bring an image pinned by digest and a spec:
  guest size, vCPUs, workspace size, egress, the seed that fills `/workspace`, a probe and the
  tools it carries. A **build** turns them into one snapshot of a booted microVM, so every sandbox of
  that build starts from the same snapshot. A registered build's id is its snapshot's manifest hash
  (`sha256:…`). A build never changes: a new image or spec is a new build.
- **A tag names a registered build.** `default` is what a bare template id names. A template's
  **first** registered build takes `default`; a later build does not move it, so a bare id keeps
  naming the first build until the owner moves the tag
  (`mocactl sbx templates tag ID default --build BUILD`). Retiring (or rejecting) the build
  `default` names moves `default` to the newest registered build left; with none, the next build
  to register takes it. It can be moved to another
  build, but never removed. Moving a tag rebuilds nothing, and sandboxes and sessions
  already created keep their build.
- **A policy, not a person, admits a build.** An admin writes the policy as named **profiles**
  (the gating rules a create must pass, and a size envelope). A create is checked against it before
  anything is queued, and the built snapshot is checked again before it is registered.
- **The control plane keeps the facts; host agents do the work.** The control plane holds the
  catalog (templates, builds, tags, leases), the policy and the provenance records on a persistent
  volume (`SH_PROVENANCE_DIR`), not in Redis. A host agent on each KVM host polls it and never
  listens. It reports what the host holds, claims queued builds, builds and probes them, reports
  the result, and starts or stops the workers the control plane wants on that host
  ([The template host agent](../../operate/sandbox-service/runbook.md#the-template-host-agent)).
- **A host-built build's worker runs only while someone holds an activation lease.** A build the
  deployment declares itself (`SH_SANDBOX_TEMPLATES`, an `imported:` id) is not host-managed:
  it needs no lease, and activating it is refused (`400 invalid_request`). An **activation lease**
  is a claim one subject holds on one build, granted for 60 s to one day and renewed by activating
  again, without limit. The control plane places a leased build on a host that holds its snapshot,
  within that host's active limit, memory headroom and start pacing. It never evicts a leased
  build to make room, with one exception: an idle personal build's worker gives way to a
  system-wide build ([When memory is short](#when-memory-is-short)).
- **Every step is a record in a hash chain.** Each provenance record is canonical JSON, named by
  its sha256 and naming the digest of the record before it. Nothing is signed: integrity is the
  chain of digests, and an export verifies offline with a Python script that needs nothing but the
  standard library
  ([Provenance records](../../operate/sandbox-service/runbook.md#provenance-records-export-verify-and-redact)).

An activation lease is not [lease mode](../how-to/lease-mode.md). An activation lease keeps a
build's **worker** running on a host. Lease mode keeps one sandbox's **VM** between its commands,
inside that worker. Neither sets the other ([glossary](../../glossary.md#activation-lease)).

## A build's onboarding status

A build has two states, both kept by the control plane: its onboarding `status` (how far it is
from usable) and, once registered, its `readiness` (whether it can serve now). A template's own
`onboarding` is `registered` once any build is, else its newest build's status. Its `readiness`
is its `default` build's.

| `status`     | Means                                                                                           | Entered by                                      |
| ------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `queued`     | admitted by the create-time checks; waiting for a host                                          | the create                                      |
| `building`   | a host agent claimed it: pull, root filesystem, boot, snapshot                                  | the agent's claim                               |
| `probing`    | restored from the new snapshot; the seed and the probe running                                  | the agent's report                              |
| `built`      | the snapshot and the probe passed                                                               | the agent's report                              |
| `registered` | the registration check passed; usable                                                           | the control plane                               |
| `rejected`   | refused at registration (`reason.rule` names the rule), or rejected later by an admin (`admin`) | the control plane; an admin                     |
| `failed`     | the build or the probe failed (`reason.message`, `reason.step`), or it was cancelled            | the agent's report; a cancel                    |
| `retired`    | never served again; its records stay                                                            | the owner or an admin; a rebuild superseding it |

```mermaid
stateDiagram-v2
  [*] --> queued: create admitted
  queued --> building: a host agent claims it
  building --> probing
  probing --> built
  built --> registered: registration check passes
  built --> rejected: registration check fails
  queued --> failed: cancel
  building --> failed: build failed, or cancel
  probing --> failed: probe failed, or cancel
  registered --> rejected: admin reject
  registered --> retired: retire, or superseded
  rejected --> retired: retire
```

- **A queued build says why it waits** when no host could claim it now (`waitingReason`): no
  build host has reported recently (`no_fresh_host`), every one is below its disk
  floor (`disk_floor`), or every one is busy with other builds (`hosts_busy`). A deployment with
  no build host at all refuses the create instead (`503 no_build_host`); a build queued before
  its build hosts were removed reads `waitingReason: no_build_host`.
- **A create the policy refuses leaves no build.** It is `422 policy_refused`, naming the rule.
- **`built` is brief.** The contract lists it, but the current control plane takes the host's
  `built` report and runs the registration check in one catalog update, so a reader sees `probing`
  and then `registered` or `rejected`.
- **A cancel** applies to a `queued`, `building` or `probing` build. The build becomes `failed`
  with `reason.step: cancelled`, and the host's later reports for it are refused, so it never
  registers.
- **A retire** applies to any build not yet retired, including one that never registered (its
  `buildId` is then null). The diagram shows only the common paths. A retire cannot be undone: a
  new build is the way back. A rebuild of the same snapshot can also retire the build it replaces
  (`reason.step: superseded`). Its leases and tags, `default` included, then move to the rebuild.
  Its sandboxes do not move. When the rebuild runs under its own worker (auto-install's per-build
  workers), a sandbox on the superseded build answers `410 template_retired`, so create a new one.
  Its files stay on the old worker's host.
- **An admin reject** applies to a registered build only, so a retired build cannot be rejected.
  It cannot be undone either.
- **On use**, a retired build answers `410 template_retired`, and a rejected one answers
  `400 unknown_template`, as an unknown build does.

## A registered build's readiness

| `readiness`    | Means                                                                      | Extra fields                                                                                                                             |
| -------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `inactive`     | no lease, and no worker attached                                           |                                                                                                                                          |
| `activating`   | a lease stands and a host holding it is asked to run it; not attached yet  | `queued` and `queuePosition` while it waits for a start slot; `queued` alone while a system-wide build waits for room                    |
| `active`       | its worker is attached to the relay: sandboxes and sessions can run        | `capacity {running, inUse}`                                                                                                              |
| `deactivating` | attached with no lease: draining, or kept running in the host's idle grace | `graced: true` and `gracedUntil` while graced                                                                                            |
| `unavailable`  | leased, but it can't be placed, or its host can't start its worker         | `readinessReason`: `not_held`, `no_slot`, `memory`, `memfile_mismatch`, `not_installed`, `start_failed`, `install_failed` or `preempted` |
| `unknown`      | the relay's presence could not be read                                     |                                                                                                                                          |
| `retired`      | the build is retired                                                       | `shared: true` when a build neither retired nor rejected uses its snapshot or worker                                                     |

Readiness follows facts, not intent: `active` means the relay holds an attached record for the
build's worker. Before any host agent reports, readiness is that presence alone (`active` or
`inactive`).

```mermaid
stateDiagram-v2
  inactive --> activating: lease taken, and placed (or kept waiting for room)
  inactive --> unavailable: lease taken, but its host can't start its worker
  activating --> active: worker attaches
  activating --> unavailable: its host can't start its worker, or it loses its place
  unavailable --> activating: placed, and its host can start it
  unavailable --> active: worker attaches
  activating --> inactive: last lease released or expired first
  unavailable --> inactive: last lease released or expired
  active --> activating: worker detaches while leased
  active --> unavailable: worker stopped to make room (preempted)
  active --> deactivating: last lease released or expired
  deactivating --> active: a lease taken while it still runs
  deactivating --> inactive: worker stopped
```

Readiness is worked out from three facts each time it is read: whether a lease stands, where the
build is placed, and whether its worker is attached. So any change of those moves it, and an
attached worker reads `active` while a lease stands, whatever its host reported. Any state becomes
`retired` when the build is retired. A worker is stopped to make room only on a host whose agent
takes part in preemption; an operator can turn that off per host
([Priority and preemption](../../operate/sandbox-service/runbook.md#priority-and-preemption)).

- **A lease is taken** by `mocactl sbx templates activate`, or by a sandbox or session create on a
  build that is not active. That create takes the lease for you and answers
  `409 template_not_active` with `Retry-After`: retry the same create after the wait. With
  `activate: false`, the create starts nothing.
- **The worker starts** at the host agent's next wanted-state run (every 15 s). On a deployment
  with template auto-install, a registered build's worker is installed by the host that built it
  in that same run, the first time a lease wants it: no operator step, and the build reads
  `activating` until the worker attaches. `active` then
  follows the relay's attached record, never the agent's reports. Why a build is `unavailable`
  may come from its host's last report, as below.
- **The worker stops** when no lease is left and no live sandbox runs on it, or, for a personal
  template, when it is idle and a system-wide one needs its room
  ([When memory is short](#when-memory-is-short)). On a host with
  an idle grace it is kept running that long first, so a use soon after is warm; a release with
  `--stop-now` skips the grace.
- **Placement never evicts a leased build that is in use.** With no room, an activation of a
  personal template answers `409 no_active_slot` with `Retry-After` (`reason: memory` when memory,
  not slots, is short). A system-wide template is kept waiting instead, while idle personal
  workers make room for it ([When memory is short](#when-memory-is-short)).
- **No host can serve it.** An activation answers `409 template_unavailable`
  (`readiness: unavailable`) when the reference names no registered build, when no host holds the
  build's snapshot, or when every host holding it reports a memory file of the wrong size
  (`reason: memfile_mismatch`). No wait clears that last one; a rebuild does. Every activation
  refusal is listed in the [Template API](../reference/templates-api.md#error-codes).
- **Its host can't start it.** A build placed on a host reads `unavailable` when that host's last
  report says its worker won't start without someone acting: `not_installed` (the worker is not
  installed on the host: on a deployment where an operator installs each build's worker, or for a
  build registered before the deployment turned auto-install on, whose worker its host never
  installs; its owner retires it and creates it again, or an operator installs it),
  `start_failed` (its start failed; an operator must look at the host) or `install_failed` (the
  host's install of it failed; the host tries again every 5 minutes). A token mint or a create on such a build is refused at once
  (`409 template_unavailable`) rather than waited for, and takes no lease. Once the worker starts
  and attaches, the build is `active`.
  How hosts are sized, paced and filled is in
  [the runbook](../../operate/sandbox-service/runbook.md#the-template-host-agent).

## When memory is short

Hosts have a fixed amount of memory and a limit on how many workers run at once. When either is
short, system-wide templates come first, and idle personal templates give way to them.

- **System-wide first.** Builds are placed in two classes: [system-wide](#system-wide-templates)
  and built-in templates first, then personal ones, each in the order their leases were taken. A
  personal build that is placed but has not started yet can lose its place to a system-wide build
  activated later. A personal activation never pushes anything else off a host.
- **A system-wide build waits for room.** When one fits no host that holds it, but would fit once
  some idle personal workers there stop, its activation is kept. It reads `activating` with
  `queued: true`, and the host is asked to stop the fewest personal workers that make room, the
  most recently started first. When it cannot fit even then, the activation answers
  `409 no_active_slot` as a personal one does.
- **Only idle workers give way.** The host agent asks each chosen worker to stop only if it is
  idle. A worker that runs a command, or holds a lease-mode VM, says it is busy and keeps running.
  A worker that answered busy is not asked again for a minute. A worker stopped this way that has
  started again is not asked again for 10 minutes. A worker that a pinned Moca Pi session used
  recently is never chosen.
- **Your workspace is kept.** A sandbox whose worker was stopped keeps its workspace. Its build
  reads `unavailable` with `readinessReason: preempted`, and it keeps its leases (and its charge
  to its owner). Your next command waits while the worker starts again: the token mint answers
  `409 template_not_active` with `Retry-After`, and `mocactl` waits for it, saying why. The
  command then runs and sees the workspace as you left it. The worker is placed again, after the
  system-wide builds, as soon as a host has room.

Templates many people use are best promoted to system-wide, so they keep their place when memory
is short ([ask an admin](../how-to/templates.md#ask-an-admin-to-make-your-template-system-wide)).

## How a sandbox picks its build

A sandbox names its template in one of three forms:

| Reference  | Resolves to                              |
| ---------- | ---------------------------------------- |
| `ID`       | the build the `default` tag names        |
| `ID:TAG`   | the build tag `TAG` names                |
| `ID@BUILD` | that build, by its build id (`sha256:…`) |

```bash
mocactl sbx create --template my-python
mocactl sbx create --template my-python:stable
mocactl sbx create --template my-python@sha256:<64 hex>
```

- The reference resolves to one registered build at creation, and the sandbox keeps that build for
  its whole life. The sandbox shows it as `buildId` and `templateManifestHash`.
- An unknown id, tag or build, one you cannot see, or a build that is not registered is
  `400 unknown_template`. A retired build, or a template whose every build is retired, is
  `410 template_retired`.
- A tag that points at a retired build still resolves to it, and so answers `410`: move the tag
  to a live build first.
- A Moca Pi session names its template the same way
  ([Pin a session to a build](../how-to/templates.md#pin-a-session-to-a-build)).

## Your memory allowance

An admin enables you to make templates by giving you a **memory allowance** (`memoryMib` in your
quota). It bounds the memory that the active builds of the templates you own may hold at once.

- **What is charged.** Each of your templates' builds is charged at its guest RAM plus 128 MiB
  while it is in use: while anyone holds an activation lease on it, or while its worker runs on a
  host (kept in its idle grace, or still draining a live sandbox or a pinned session, included).
  A retired build whose worker still runs counts until it stops.
- **It is charged to you, whoever uses it.** A build of your template that another user activates
  is charged to your allowance, not theirs. An activation that would take you over it is refused
  (`429 quota_exceeded`, `quota: memory`) and names the builds that hold it; to the other user it
  says the owner's allowance is full. A build already charged is never refused another lease. To
  free your allowance, release everyone's leases on one of your templates
  (`mocactl sbx templates deactivate ID --all`); it is freed once its worker stops.
- **Built-in templates cost nothing.** Templates with no owner (declared, or the deployment's own)
  are charged to nobody, and their activation checks no quota; the templates imported from
  `SH_SANDBOX_TEMPLATES` take no activation at all. An admin can make a template
  [system-wide](#system-wide-templates), which then costs nobody's allowance either.
- **0 means creation is off.** With an allowance of 0, a template create, or a new build of one you
  own, is refused `403 templates_not_enabled`. Everything else stays open: you can still use the
  templates you can see.
- **One rule per lease.** While a template's owner has an allowance, that allowance bounds its
  leases, and your `active` quota does not count them. With template auto-install on, an unset
  allowance reads as 0, so it still bounds your leases: a new activation is refused unless its
  build is already charged. With auto-install off and no allowance set, `active` bounds your leases
  as before.

`mocactl sbx quota` shows your allowance, its use and the builds it is charged with
([Make your own templates](../how-to/templates.md#your-memory-allowance)). The quota fields are in
the [Template API](../reference/templates-api.md#quotas).

## System-wide templates

An admin can **promote** a template to system-wide, to offer it to everyone without charging
anyone's allowance for it. Every template has one of three kinds, shown in the `KIND` column of
`mocactl sbx templates list` and as `kind` in the API:

| Kind       | What it is                                                                                    | Charged to            |
| ---------- | --------------------------------------------------------------------------------------------- | --------------------- |
| `built-in` | a template with no owner: one the deployment declares, or imports from `SH_SANDBOX_TEMPLATES` | nobody                |
| `system`   | a template someone owns that an admin promoted to system-wide                                 | nobody                |
| `personal` | any other template someone owns                                                               | its owner's allowance |

- **Only an admin promotes, and only a shareable template.** A template must already be
  deployment-visible, and no build of it may be self-attested (an admin trusts its gate record
  first). Otherwise the promotion is refused `409 not_shareable`. A built-in template is already
  for everyone, so it cannot be promoted.
- **It costs nobody's allowance.** A promotion covers every build of the template, later ones too.
  Its builds leave the owner's allowance at once, a build in use included, and an activation of one
  checks no quota. A new build of it is never refused `403 templates_not_enabled`, even for an
  owner with an allowance of 0.
- **It still starts on demand.** A system-wide template's builds are activated by lease, start
  when someone needs them and stop when no one holds a lease, as any store template's do.
  Personal and system-wide templates run on the same hosts.
- **The owner stays the owner.** They keep every owner action: tags, edits, new builds, retires.
  The one exception is visibility: while it is system-wide, making it `private` is refused
  `409 system_wide` ("demote it first").
- **An admin can demote it again.** It is then a personal template, charged to its owner from then
  on. A demotion is never refused, even when it puts the owner over their allowance: running
  leases stay, and the owner's next activation over the allowance is refused.

Each promotion and demotion is a `promote` provenance record naming the admin. To ask for one, see
[Make your own templates](../how-to/templates.md#ask-an-admin-to-make-your-template-system-wide).
