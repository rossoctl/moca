---
sidebar_position: 3
---

# Templates, builds and activation

> **Preview.** Self-serve templates, their builds and activation are implemented but not yet
> declared Stable; interfaces and limits may change. Known limits: [Limits](limits.md).

This page explains the model behind `mocactl sbx templates`: what a template, a build, a tag and
an activation lease are, and the states a build goes through. To make one, follow
[Make a template from a container image](../how-to/template-from-image.md). Every route, error
code, rule id and quota is in the [Template API](../reference/templates-api.md).

## The model

- **A template is a name over immutable builds.** You bring an image pinned by digest and a spec:
  guest size, vCPUs, workspace size, egress, a seed that fills `/workspace`, a probe, and the tools
  it carries. A **build** turns them into one snapshot of a booted microVM, so every sandbox of
  that build starts from the same snapshot. A registered build's id is its snapshot's hash
  (`sha256:…`). A build never changes: a new image or spec makes a new build.
- **A tag names a registered build.** `default` is the tag a bare template id names. A template's
  first registered build takes `default`, and a later build does not move it: the owner moves it
  (`mocactl sbx templates tag ID default --build BUILD`). `default` can be moved, never removed.
  Retiring the build it names moves it to the newest registered build left. Moving a tag rebuilds
  nothing, and sandboxes already created keep their build.
- **A policy, not a person, admits a build.** An admin writes the policy as named **profiles**:
  the rules a create must pass, and a size envelope. A create is checked before anything is
  queued, and the built snapshot is checked again before it is registered.
- **A KVM host does the work.** A host claims a queued build, builds the snapshot, runs your probe
  in a real microVM, and later runs the build's **worker**, the process that serves its sandboxes.
- **A worker runs only while someone holds an activation lease.** An **activation lease** is a
  claim on one build, from 60 s to one day, renewed by activating again. A template the deployment
  declares itself needs no lease.
- **Every step is recorded.** Each change is a provenance record in a hash chain, which an
  operator can export and verify offline.

An activation lease is not [lease mode](../how-to/lease-mode.md). An activation lease keeps a
build's worker running on a host. Lease mode keeps one sandbox's VM between its commands, inside
that worker ([glossary](../../glossary.md#activation-lease)).

## A build's onboarding status

A build has two states: its onboarding `status` (how far it is from usable) and, once
registered, its `readiness` (whether it can serve now). A template's own `onboarding` is
`registered` once any build is; its `readiness` is its `default` build's.

| `status`     | Means                                                                                 |
| ------------ | ------------------------------------------------------------------------------------- |
| `queued`     | admitted by the create-time checks; waiting for a host                                |
| `building`   | a host claimed it: pull, root filesystem, boot, snapshot                              |
| `probing`    | restored from the new snapshot; the seed and the probe running                        |
| `built`      | the snapshot and the probe passed (brief: you usually see `registered` next)          |
| `registered` | the registration check passed; usable                                                 |
| `rejected`   | refused at registration (`reason.rule` names the rule), or rejected later by an admin |
| `failed`     | the build or the probe failed (`reason.message`, `reason.step`), or it was cancelled  |
| `retired`    | never served again; its records stay                                                  |

![A build goes from queued to building, probing, built and registered. A cancel, or a failed build or probe, ends it as failed. A build refused at registration, or rejected later by an admin, is rejected. A registered or rejected build is retired when it is retired or a newer build replaces it.](../../assets/template-lifecycle-light.svg#gh-light-mode-only)
![A build goes from queued to building, probing, built and registered. A cancel, or a failed build or probe, ends it as failed. A build refused at registration, or rejected later by an admin, is rejected. A registered or rejected build is retired when it is retired or a newer build replaces it.](../../assets/template-lifecycle-dark.svg#gh-dark-mode-only)

- **A queued build says why it waits** (`waitingReason`) when no host can claim it now: no build
  host has reported recently (`no_fresh_host`), every one is low on disk (`disk_floor`), or every
  one is busy (`hosts_busy`).
- **A create the policy refuses leaves no build.** It is `422 policy_refused`, naming the rule.
- **A cancel** applies to a `queued`, `building` or `probing` build, which becomes `failed` with
  `reason.step: cancelled`.
- **A retire cannot be undone:** a new build is the way back. A rebuild of the same snapshot can
  also retire the build it replaces (`reason.step: superseded`); its leases and tags move to the
  rebuild, but its sandboxes do not.
- **On use**, a retired build answers `410 template_retired`, and a rejected one
  `400 unknown_template`.

## A registered build's readiness

| `readiness`    | Means                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `inactive`     | no lease, and no worker running                                                                |
| `activating`   | a lease stands and a host is starting its worker (`queued` and `queuePosition` while it waits) |
| `active`       | its worker is running: sandboxes can use it                                                    |
| `deactivating` | no lease left; the worker is draining, or kept warm for a while (`graced: true`)               |
| `unavailable`  | leased, but it can't run now; `readinessReason` says why (codes in the Template API)           |
| `unknown`      | the service could not read whether the worker is running                                       |
| `retired`      | the build is retired                                                                           |

- **A lease is taken** by `mocactl sbx templates activate`, or by a sandbox create on a build
  that is not active. That create takes the lease for you and answers `409 template_not_active`
  with `Retry-After`: retry the same create after the wait.
- **The worker starts** within about 15 s on a host that holds the build. On a deployment with
  template auto-install, the host installs a new build's worker itself, the first time a lease
  wants it. On one without, an operator installs each build's worker.
- **The worker stops** when no lease is left and no sandbox runs on it, after an idle grace that
  keeps it warm for a reuse soon after. `deactivate --stop-now` skips the grace.
- **With no room**, an activation answers `409 no_active_slot` with `Retry-After`. A build no host
  can serve, or whose host can't start its worker, answers `409 template_unavailable`; the
  [Template API](../reference/templates-api.md#error-codes) lists each reason and what to do.

## When memory is short

Hosts have a fixed amount of memory and a limit on how many workers run at once. When either is
short, system-wide templates come first.

- An idle worker of a [personal](#system-wide-templates) template may be stopped to make room for
  a system-wide one. A worker that is running a command, or holding a lease-mode VM, is never
  stopped.
- **Your workspace is kept.** The build reads `unavailable` (`readinessReason: preempted`) and
  keeps its leases. Your next command waits while the worker starts again, and `mocactl` says why.
  The command then sees the workspace as you left it.

A template many people use is best made system-wide, so it keeps its place
([ask an admin](../how-to/templates.md#ask-an-admin-to-make-your-template-system-wide)).

## How a sandbox picks its build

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
  its whole life (`buildId` and `templateManifestHash`).
- An unknown id, tag or build, one you cannot see, or one not registered is
  `400 unknown_template`. A retired build is `410 template_retired`. A tag that points at a
  retired build still resolves to it: move the tag to a live build first.
- A Moca Harness session names its template the same way
  ([Pin a session to a build](../how-to/templates.md#pin-a-session-to-a-build)).

## Your memory allowance

An admin lets you make templates by giving you a **memory allowance** (`memoryMib`). It bounds
the memory the active builds of your templates may hold at once.

- **What is charged.** Each build of your templates costs its guest RAM plus 128 MiB while anyone
  holds a lease on it, or while its worker runs.
- **It is charged to you, whoever uses it.** A build of your template that another user activates
  counts against your allowance. An activation over it is refused (`429 quota_exceeded`,
  `quota: memory`). A build already charged is never refused another lease.
- **Built-in and system-wide templates cost nobody** anything.
- **0 means creation is off.** At an allowance of 0, a create is refused
  `403 templates_not_enabled`. You can still use the templates you can see.

`mocactl sbx quota` shows your allowance, its use, and the builds it is charged with. How to free
it: [Manage your templates](../how-to/templates.md#your-memory-allowance).

## System-wide templates

Every template has one of three kinds, shown in the `KIND` column of
`mocactl sbx templates list`:

| Kind       | What it is                                                    | Charged to            |
| ---------- | ------------------------------------------------------------- | --------------------- |
| `built-in` | a template with no owner, which the deployment provides       | nobody                |
| `system`   | a template someone owns that an admin promoted to system-wide | nobody                |
| `personal` | any other template someone owns                               | its owner's allowance |

- **Only an admin promotes, and only a shareable template:** one visible to the whole deployment,
  with no self-attested build.
- **It still starts on demand.** A system-wide template's builds start when someone activates
  them and stop when no one holds a lease, like any other.
- **The owner stays the owner**, with every owner action but one: while it is system-wide, it
  cannot be made `private` (`409 system_wide`).
- **An admin can demote it**, and it is charged to its owner again from then on.
