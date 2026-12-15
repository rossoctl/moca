---
sidebar_position: 1
---

# Upgrades

> **Preview.** Upgrading Moca Harness on Kubernetes is implemented but not yet declared Stable;
> interfaces and limits may change. Known limits: [Rolling back](#rolling-back).

Use this page to upgrade Moca Harness on Kubernetes and OpenShift
([Kubernetes and OpenShift](../harness/kubernetes.md)). Before you upgrade, read the
[upgrade notes](upgrade-notes.md) for changes that need an action from you. For the single VM, see
[Upgrade an existing VM](../harness/single-vm-operations.md#upgrade-an-existing-vm). For Moca Sandbox, see
[the runbook](../sandbox-service/runbook.md#2-upgrading).

## Upgrading means passing a new image

`deploy/k8s/setup.sh` is idempotent: re-running it with the same inputs only reconciles. It never
rotates a secret, and with nothing changed no pod restarts.

**On the base and OpenShift targets, re-running with the default `:latest` upgrades nothing.** The
pod template is unchanged, so nothing rolls and no newer `latest` is pulled (a pod that restarts for
another reason may pull it by chance). To upgrade, pass a new `--image`: a tag or, better, an
`@sha256` digest. On Kind, a rebuilt image rolls the pods (see [Which image runs](#which-image-runs)).

A re-run reads the stored inputs, applies the whole kustomization in one `kubectl apply -k`, then
waits for each component in order: Redis, relay, supervisor, control plane (only if a GitHub
client id is set), sandboxes. The apply itself has no per-component order.

Inputs are **sticky**: a variable you leave unset keeps its stored value, and one set to the empty
string usually clears it. The exceptions: an empty `SH_SANDBOX_COUNT` counts as unset and keeps the
stored count; `--image` and `--sandbox-image` cannot be empty (reset them by passing the default
explicitly); `SH_WAIT_SECONDS` is not sticky. The inputs live in two ConfigMaps:

```bash
kubectl -n moca get configmap moca-settings moca-setup -o yaml
```

## Which image runs

| Target     | Images                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base / OCP | `ghcr.io/rossoctl/moca:latest` and `ghcr.io/rossoctl/moca-remote-worker:latest`; `--image` and `--sandbox-image` override them and are stored. A `@sha256` reference becomes a digest pin |
| Kind       | Locally built `dev.local/...:local`. `setup.sh` stamps the image id on the pod templates, so a rebuilt image rolls the pods and an unchanged one does not                                 |

Redis and the OpenShift TLS sidecar are pinned by digest. **The harness image is not pinned by
default**; it is `:latest`. Pass `--image <ref>@sha256:...` to upgrade and to make the upgrade
repeatable. A very old `latest` may predate `/readyz`, and then the supervisor never becomes Ready.

## How each component rolls

| Component     | Strategy                                                                                             | What you will see                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisor    | Rolling, `maxUnavailable: 0`, `maxSurge: 1`                                                          | A new pod must become Ready first; in-flight turns on the old pod get the drain below                                                                |
| Relay         | `Recreate`, one replica; runs the **harness image**                                                  | **Every harness image change recreates it**: all sandboxes and microVM hosts detach, and in-flight turns fail and are retried                        |
| Control plane | One replica, default strategy (rolling, 25%/25%: one extra pod, none unavailable); grace period 30 s | The new pod must pass `/readyz` before the old one goes, so no planned gap in login or exchange (it runs 0 replicas when no GitHub client id is set) |
| Redis         | StatefulSet, one replica                                                                             | See [Redis backup and recovery](redis-backup-recovery.md)                                                                                            |
| Sandboxes     | StatefulSet, rolling one pod at a time (highest ordinal first), each waiting for Ready               | Pod-local workspaces are lost: a rolled or restarted sandbox resets every container session's workspace                                              |

A settings change rolls the supervisor and the control plane through a settings-hash annotation.
`SH_WORKSPACE_IDLE` is the exception: it rolls only the sandboxes, which are the only readers.
Because the relay runs the harness image, any `--image` change recreates it. A release that adds
an environment variable to the relay or the sandboxes also recreates the relay and rolls every
sandbox, whether or not the stack has tiers. The [upgrade notes](upgrade-notes.md) say when.
Upgrade at a quiet time.

## What an in-flight turn experiences

On a supervisor rollout, the pod waits 5 seconds for its endpoint to leave the Service, then
drains: workers stop taking turns, the listener closes, and the supervisor waits up to
**20 seconds** for in-flight turns. A detachable turn still running at **15 seconds** is aborted
with the message `harness restarting`. The 120-second pod grace period is only an outer bound. In
practice:

- A turn longer than about 15 to 20 seconds does not survive a rollout. The session up to its last
  committed turn does; the work in that turn is lost.
- Attach streams on a draining worker end without a terminal frame; the client re-attaches to
  another worker.
- The supervisor is PID 1, so its exit takes the workers with it.

## Version skew

- **Harness before control plane.** Config bundles need the harness upgraded first. A harness
  older than v0.5.0 ignores `configRef` on the interactive turn path, so turns run without the
  skills and report no error. Every later harness applies it, so the order matters only when you
  upgrade from before v0.5.0, or to a release whose notes say it changes the bundle format. The
  supervisor, control plane and relay use the same image, so one `--image` change moves all three
  and they roll in parallel. Nothing enforces the order. When it matters, roll the harness first
  (below); do not split the image. See also the
  [promote guide](../../harness/how-to/promote-claude-workflow.md).
- **Tier lists must match.** `SH_SANDBOX_TIERS` and `SH_SANDBOX_DEFAULT_TIER` are read by the
  supervisor and the control plane from the same ConfigMap.
- **Redis schema version.** Redis holds `sh:schema-version`, written by the first control plane,
  worker or relay to start. Each process checks it in the background once it is serving: it retries
  until Redis answers, and a process that finds a version newer than it knows exits with the reason
  in its log. Every release so far writes version 1, and an absent key with any `sh:` data means
  version 1. New fields are handled by tolerant reads; there is no migration tool.
  - Rolling back past a schema change is not supported
    ([change policy](../../reference/change-policy.md#version-markers)).
  - The key has no TTL. Keep Redis on a `noeviction` or `volatile-*` eviction policy; an
    `allkeys-*` policy can evict it.
  - After a `FLUSHALL`, or a restore that lost the key, set it again to the data's version
    (`SET sh:schema-version 1` today). Otherwise the next process to start writes its own.
  - A Redis that refuses writes still has an existing stamp checked. On an absent key, the refused
    write is logged once and retried, and the process runs on.
  - The credential envelope is versioned too (`v1.`).
- **Config-bundle format.** A bundle carries its format version (`format.json`). The control plane
  refuses to store a format newer than it knows (`400 invalid_request`), and the harness refuses to
  apply one (a turn answers `422 config_bundle_unsupported`). So a client upgraded first fails
  loudly, with the reason in the response. Bundles already stored keep their digest, and sessions
  that name them keep working.
- **No wire-version negotiation.** `GET /v1/discovery` returns the control plane's `version`.

### Rolling the harness before the control plane

Pause the control plane's rollout, apply the upgrade, and resume the control plane from a second
terminal once the supervisor is Ready:

```bash
# terminal 1
kubectl -n moca rollout pause deployment/moca-control-plane
deploy/k8s/setup.sh --target kind --skip-build        # your usual flags, including --image

# terminal 2, in parallel
kubectl -n moca rollout status deployment/moca-supervisor
kubectl -n moca rollout resume deployment/moca-control-plane
```

`setup.sh` waits up to 300 seconds for the control plane. Resume it from the second terminal within
that time, and the script finishes normally, including its sandbox and presence checks. If you do
not, the wait fails and the script skips those checks. Resume the control plane and run them
yourself:

```bash
kubectl -n moca-sandbox rollout status statefulset/moca-sandbox
kubectl -n moca exec redis-0 -- sh -c 'redis-cli HLEN sh:sandbox:records'   # should equal SH_SANDBOX_COUNT
mocactl doctor
```

For releases that do not change bundle handling, skip this: the window is short and affects only
sessions that use a promoted bundle.

## Upgrade notes

Changes that alter a default or what a re-run of `setup.sh` writes, with what to do for each, are
on their own page: [Upgrade notes](upgrade-notes.md).

## Rolling back

There is no tested rollback procedure. Re-running `setup.sh` with an older `--image` rolls the
Deployments back, and `kubectl rollout undo` also works. Between releases that share a Redis schema
version, a rollback needs no other step. Past a schema change it is not supported, and an older
release refuses to run once a newer one has raised the stored version.

## Availability during a node drain

The manifests have no PodDisruptionBudget, anti-affinity or topology spread, and Redis, the relay
and the control plane each run one replica. Drain nodes one at a time and expect a gap.
