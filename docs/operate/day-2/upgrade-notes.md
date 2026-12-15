---
title: Upgrade notes
description: Changes that alter a default or what a re-run of setup.sh writes, and what you must do for each when you upgrade Moca Harness, or Moca Harness and Moca Sandbox on one control plane.
sidebar_position: 2
---

# Upgrade notes

Read this page before you upgrade. It lists the changes that alter a default or what a re-run of
`setup.sh` writes ([change policy](../../reference/change-policy.md), rule 5), and what you must do
for each. The upgrade procedure itself is in [Upgrades](upgrades.md).

## Moca Harness and Moca Sandbox

- **Rotating a `moca-mu1` key rolls the control plane.** The settings hash covers the keys in
  `moca-mu1` (the signing key, the janitor and installer tokens, and on the combined profile the
  exchange token and the credential KEK). Deleting a key and re-running `setup.sh` rotates it and
  rolls the pods that read it. The first `setup.sh` run after the upgrade rolls the control plane
  once (and, on the combined profile, the supervisor), even with no other change.
- **The control plane mounts an optional `moca-relay-release` source.** Every overlay's
  control-plane Deployment can mount the relay release listener's bearer token when the Secret
  exists. So the first `setup.sh` run after the upgrade, of either `deploy/k8s` or `deploy/sbx`,
  rolls the control plane once, even with `SH_RELAY_RELEASE_CONTROL` or `SBX_RELEASE_CONTROL` off.
  With the switch off, nothing else changes.
- **Login starts are limited per client address (OIDC only).** Besides the 10,000 pending logins in
  total, one client address may hold at most `SH_OIDC_MAX_PENDING_PER_SOURCE` (default **20**).
  Past that, that address gets `429 quota_exceeded`. GitHub logins are unchanged. What to do:
  - On OpenShift, upgrade by **re-running `setup.sh`** with the new `--image`. That run writes
    `SH_TRUSTED_PROXY_HOPS=1` to `moca-settings` and sets
    `haproxy.router.openshift.io/set-forwarded-headers: append` on every Route to the control
    plane. An image changed any other way leaves the hop count at 0, so every login counts against
    the router's address and the whole deployment gets 20.
  - On `deploy/vm` behind its SSH tunnel, every client arrives from `127.0.0.1`. Set
    `SH_OIDC_MAX_PENDING_PER_SOURCE=0` in `control-plane.env` (the env example shows the line).
  - Behind any other proxy that appends to `X-Forwarded-For`, set `SH_TRUSTED_PROXY_HOPS` to the
    number of such proxies.
  - Users behind one NAT address share one limit. Raise it with `SH_OIDC_MAX_PENDING_PER_SOURCE`
    (sticky; `0` turns it off). A custom `PendingAuthStore` needs no change; it enforces the
    per-address limit only once its `put` answers `'source_full'`.

## Moca Harness

- **Sandbox tiers on Kubernetes: the first `setup.sh` run disrupts every session.** The release
  that added sandbox tiers changes more than the settings. Run its first apply at a quiet time.
  - It **recreates the relay**, which gains `SH_SANDBOX_AFFINITY_TTL_SECONDS` and uses
    `strategy: Recreate`. While it is down, every sandbox and every microVM host is detached, and
    in-flight turns fail and are retried.
  - It **rolls every `moca-sandbox` pod**, even on a stack with one tier, because the pods gain
    `SANDBOX_TIER`. Every container session's workspace is reset; the next turn reports a
    `workspace_reset`.
  - It rolls the supervisor and the control plane once, because the settings hash gains the two tier
    keys. From then on, any settings change rolls both.
  - On a stack with both tiers, every worker (the container sandbox image and each host's
    `microvm-worker`) must be from this release or later; an older one receives no sessions.
- **A hand-patched `SH_MODEL_CATALOG_HOSTS` moves into `moca-settings`.** On a Kubernetes stack where
  you set `SH_MODEL_CATALOG_HOSTS` directly on the control plane Deployment, `setup.sh` copies the
  value into `moca-settings` (a value you pass, or one already stored, wins) and removes the env
  from the Deployment before its apply. That rolls the control plane once more, just before the
  apply rolls it again.
- **A turn is told when its session's workspace was reset.** The harness keeps a `.moca-session`
  marker in each session's workspace and checks it at the start of every turn. That costs one extra
  Exec per turn: about 2 ms on the container tier, and one VM acquire on the microVM per-exec tier.
  A reclaimed workspace is reported as `workspace_reset` with reason `reclaimed`. A `mocactl` older
  than harness API 1.7.0 shows it as "sandbox is gone", so upgrade `mocactl`. In a git repository,
  the marker is added to `info/exclude`, so `git status`, `git add -A` and `git clean -fd` leave it
  alone.
- **Container sandboxes on Kubernetes keep an idle workspace for 8 hours, not 30 minutes.** The
  first `setup.sh` run after the upgrade writes `SH_WORKSPACE_IDLE=8h` to `moca-settings` and to
  a new ConfigMap, `moca-sandbox-settings`, in the sandbox namespace.
  - That run **rolls every `moca-sandbox` pod** once, which resets every container session's
    workspace. Run it at a quiet time. The control plane and the supervisor do not roll for it.
  - An idle session's files now stay on the node's disk up to 16 times longer. Disk is not
    admission-controlled; the idle sweep is the only thing that frees it.
  - To keep the old behaviour, re-run with `SH_WORKSPACE_IDLE=30m`. A manifest applied without
    `setup.sh` has no `moca-sandbox-settings` and keeps the worker's 30-minute default.
- **On the combined profile (Moca Sandbox with Moca Harness), the installer token is live.** The
  combined control plane mounts and reads `SH_INSTALLER_TOKEN` from `moca-mu1`, so it gains a working members-API bearer (the
  `/v1/subjects*` routes). It can grant the admin role, so treat it as admin-equivalent. If the
  generated token may have been shared, rotate it (delete the key and re-run `setup.sh`) before
  you upgrade; the mount needs the key present.

## Moca Sandbox

The Moca Sandbox upgrade notes are in [Moca Sandbox upgrade notes](../sandbox-service/upgrade-notes.md).
