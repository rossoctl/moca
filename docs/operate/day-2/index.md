# Day-2 operations

These pages help you run Moca after install: upgrade it, back it up, watch it, size it, harden it
and fix it. They are written for **Moca Harness on Kubernetes**
([Kubernetes and OpenShift](../harness/kubernetes.md)), the first path planned for Stable.
Single-VM and Compose notes appear only where they differ.

| Page                                                  | Covers                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Upgrades](upgrades.md)                               | Re-running `setup.sh`, image pinning, rollout behaviour, version skew, rollback           |
| [Upgrade notes](upgrade-notes.md)                     | Changes that need an action from you when you upgrade Moca Harness                        |
| [Redis backup and recovery](redis-backup-recovery.md) | What lives in Redis, what a loss costs, which secrets to back up separately, key rotation |
| [Observability](observability.md)                     | Health endpoints, the JSON metrics, probes, log lines, the audit stream                   |
| [Sizing and scaling](sizing-and-scaling.md)           | Resource defaults, workers and turns per worker, replicas, sandbox capacity               |
| [Hardening](hardening.md)                             | A checklist per Moca Harness deployment path                                              |
| [Troubleshooting](troubleshooting.md)                 | Symptom, cause, check and fix                                                             |

## Other deployment paths

The pages above are written for Kubernetes. For the single VM and Moca Sandbox, the same
day-2 tasks are on their own pages:

| Task                     | Single VM                                                                                               | Moca Sandbox                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Upgrade                  | [Upgrade an existing VM](../harness/single-vm-operations.md#upgrade-an-existing-vm)                     | [Upgrading](../sandbox-service/runbook.md#2-upgrading)                                        |
| Check health and status  | [Check it](../harness/single-vm.md#check-it)                                                            | [Status and the audit lines](../sandbox-service/runbook.md#8-status-and-the-audit-lines)      |
| Redis and its data       | [Redis persistence](../harness/single-vm-operations.md#redis-persistence)                               | [Uninstalling](../sandbox-service/runbook.md#12-uninstalling) (what is kept, what is deleted) |
| Reboots and host outages | [Reboots](../harness/single-vm-operations.md#reboots)                                                   | [A KVM-host outage](../sandbox-service/runbook.md#10-a-kvm-host-outage)                       |
| Troubleshooting          | [The units' start failures](../harness/single-vm.md#troubleshooting-start-request-repeated-too-quickly) | [Reproducing a member's issue](../sandbox-service/diagnose-issues.md)                         |
| Limits                   | [Limits of the single VM](../harness/single-vm-network-and-limits.md#limits)                            | [Limits operators must know](../sandbox-service/runbook.md#9-limits-operators-must-know)      |

## Gaps you should know about

Plan around these properties of the current deployment:

- **Single points of failure.** Redis, the relay, the control plane and (by default) the supervisor each run one
  replica, and there is no PodDisruptionBudget or anti-affinity, so a node drain can take them all at once.
- **Backup and rollback are not covered by Moca's tests.** Rehearse them first
  ([Redis backup and recovery](redis-backup-recovery.md#backing-up), [Rolling back](upgrades.md#rolling-back)).
- **Sessions have no TTL** and per-session Redis memory has not been measured, while Redis is limited to 256Mi.
- **`/metrics` is JSON, not Prometheus format**, and the relay and sandboxes have no health endpoints.
- **A drain protects only short turns** (about 15 to 20 seconds), although the pod's grace period is 120 seconds.
- **No capacity numbers are published.** The worker and turn defaults are trial values, not measurements.

For the Moca Sandbox upgrade notes and hardening items, see
[Moca Sandbox upgrade notes](../sandbox-service/upgrade-notes.md) and
[Hardening checklist](../sandbox-service/hardening.md).
