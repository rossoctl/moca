---
sidebar_position: 1
---

# Maturity and lifecycle

This page says how mature each part of Moca is, what each label promises, and what it takes for a
part to become Stable. Every install path, guide and reference page carries one of these labels.

## Labels

| Label       | Meaning                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| **Stable**  | Supported, no planned removal. Meets every criterion below.                                          |
| **Preview** | Implemented and the recommended direction, but not yet Stable. Interfaces and limits may change.     |
| **Legacy**  | Deprecated. Security and breakage fixes only; removal follows the [change policy](change-policy.md). |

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

Nothing is Stable yet.

| Part                             | Label   | Against the criteria                                                                                                                                                                                                                                                                                      |
| -------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Moca Sandbox**                 | Preview | Implemented on OpenShift with KVM hosts. (1) No release names it yet. (2) No required end-to-end CI. Upgrades are in [the runbook](../operate/sandbox-service/runbook.md#2-upgrading); its limits are in [Limits operators must know](../operate/sandbox-service/runbook.md#9-limits-operators-must-know) |
| `mocactl` and the `/v1` HTTP API | Preview | The API is versioned and a [change policy](change-policy.md) is adopted. It can reach Stable independently of any deployment path                                                                                                                                                                         |

Before any path is promoted, a release must name it as supported, and as Preview until then. No
release does that yet.
