---
title: Moca Harness maturity
description: How mature each Moca Harness deployment path is against the Stable criteria, and the paths that were removed.
sidebar_position: 8
---

# Moca Harness maturity

This page says how mature each Moca Harness deployment path is. The labels (Stable, Preview,
Legacy) and the criteria for Stable are in [Maturity and lifecycle](../../reference/maturity-and-lifecycle.md);
the numbers in the table below are those criteria.

## Where each path stands

Nothing is Stable yet. The first Stable target is **Moca Harness on Kubernetes**
([Kubernetes and OpenShift](../../operate/harness/kubernetes.md)).

| Part                           | Label   | Against the criteria                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Moca Harness on Kubernetes** | Preview | **First target for Stable.** (1) No release names it yet. (2) An end-to-end Kubernetes job runs on every push to `main`, but it is not a required check until it has passed ten consecutive runs. (3) Met: [Upgrades](../../operate/day-2/upgrades.md) and [Redis backup and recovery](../../operate/day-2/redis-backup-recovery.md). (4) Async fan-out is opt-in and drained by this path's smoke test; scheduled dispatch has no replacement yet. (5) Met by the [change policy](change-policy.md) |
| Moca Harness on a single VM    | Preview | Production-oriented. Redis persists on a named volume with append-only persistence, and re-running the installer keeps sessions. Upgrading is [documented](../../operate/harness/single-vm-operations.md#upgrade-an-existing-vm), but there is no end-to-end CI. A later candidate                                                                                                                                                                                                                   |
| Moca Harness on Docker Compose | Preview | A trial path by design; it will not be promoted                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Moca Harness microVM tier      | Preview | Open limits: guests reach only allowlisted egress, without credentials, and a workspace is not bound to a user. A fresh VM per call is by design. Its CI check runs only by hand                                                                                                                                                                                                                                                                                                                     |

The `mocactl` CLI and the `/v1` HTTP API have their own row in
[Maturity and lifecycle](../../reference/maturity-and-lifecycle.md#where-each-part-stands). Before
any path is promoted, a release must name it as supported, and as Preview until then. No release
does that yet.

## Removed paths

The Knative and KEDA deployment was deprecated on 2026-10-11 and removed in November 2026, after a
fixes-only window. Nothing serves it now; the last release that carries it keeps working code but
gets no fixes. Two dispatch patterns went with it:

- **Async fan-out** has a replacement that runs today: a drain loop in the ordinary turn workers,
  opt-in behind `SH_ASYNC_DRAIN`
  ([Dispatch work from an orchestrator](../concepts/dispatch-archetypes.md#async-fan-out)).
- **Scheduled dispatch** has no replacement yet. Known issue:
  [#536](https://github.com/rossoctl/moca/issues/536).
