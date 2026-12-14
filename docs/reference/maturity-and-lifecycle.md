---
sidebar_position: 1
---

# Maturity and lifecycle

This page says how mature each part of Moca is, what each label promises, and what it takes for a
part to become Stable. Every install path, guide and reference page carries one of these labels.

## Labels

| Label       | Meaning                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------ |
| **Stable**  | Supported, no planned removal. Meets every criterion below.                                      |
| **Preview** | Implemented and the recommended direction, but not yet Stable. Interfaces and limits may change. |
| **Legacy**  | Deprecated. Security and breakage fixes only; removal is gated as described below.               |

The label describes a deployment path or a documented interface, not the project as a whole. A
Preview page opens with a banner in this form:

```markdown
> **Preview.** <What this page describes> is implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: <link to the limits section or issues>.
```

## What Stable requires

A path becomes Stable when **all** of these hold:

1. **A release names it.** A tagged release's notes state that the path is supported.
2. **End-to-end CI.** CI exercises it end to end without manual steps, and that check is required.
3. **Upgrade and recovery.** An upgrade path and a data-recovery path are documented.
4. **No silent failures.** Its known data-loss or silent-failure limits are closed or have a documented
   workaround.
5. **A change policy.** Its API or configuration contract has a stated change policy:
   [Change policy](change-policy.md).

There are no time-based windows (such as "nine months in Beta").

## Where each part stands

Nothing is Stable yet. The first Stable target is **Moca Harness on Kubernetes**
([Kubernetes and OpenShift](../operate/harness/kubernetes.md)).

| Part                             | Label   | Against the criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Moca Harness on Kubernetes**   | Preview | **First target for Stable.** (1) No release names it yet. (2) An end-to-end Kubernetes job runs on every push to `main`, but it is not a required check until it has passed ten consecutive runs. (3) Met: [Upgrades](../operate/day-2/upgrades.md) and [Redis backup and recovery](../operate/day-2/redis-backup-recovery.md). (4) Async fan-out is opt-in and drained by this path's smoke test; scheduled dispatch has no replacement yet. (5) Met by the [change policy](change-policy.md) |
| Moca Harness on a single VM      | Preview | Production-oriented. Redis persists on a named volume with append-only persistence, and re-running the installer keeps sessions. Upgrading is [documented](../operate/harness/single-vm-operations.md#upgrade-an-existing-vm), but there is no end-to-end CI. A later candidate                                                                                                                                                                                                                |
| Moca Harness on Docker Compose   | Preview | A trial path by design; it will not be promoted                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Moca Harness microVM tier        | Preview | Open limits: guests reach only allowlisted egress, without credentials, and a workspace is not bound to a user. A fresh VM per call is by design. Its CI check runs only by hand                                                                                                                                                                                                                                                                                                               |
| **Moca Sandbox**                 | Preview | Implemented on OpenShift with KVM hosts. (1) No release names it yet. (2) No required end-to-end CI. Upgrades are in [the runbook](../operate/sandbox-service/runbook.md#2-upgrading); its limits are in [Limits operators must know](../operate/sandbox-service/runbook.md#9-limits-operators-must-know)                                                                                                                                                                                      |
| `mocactl` and the `/v1` HTTP API | Preview | The API is versioned and a [change policy](change-policy.md) is adopted. It can reach Stable independently of any deployment path                                                                                                                                                                                                                                                                                                                                                              |

Before any path is promoted, a release must name it as supported, and as Preview until then. No
release does that yet.

## Removed paths

The Knative and KEDA deployment was deprecated on 2026-10-11 and removed in November 2026, after a
fixes-only window. Nothing serves it now; the last release that carries it keeps working code but
gets no fixes. Two dispatch patterns went with it:

- **Async fan-out** has a replacement that runs today: a drain loop in the ordinary turn workers,
  opt-in behind `SH_ASYNC_DRAIN`
  ([Dispatch work from an orchestrator](../harness/concepts/dispatch-archetypes.md#async-fan-out)).
- **Scheduled dispatch** has no replacement yet. Known issue:
  [#536](https://github.com/rossoctl/moca/issues/536).
