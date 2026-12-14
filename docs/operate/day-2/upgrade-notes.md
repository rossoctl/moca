---
title: Upgrade notes
description: Changes that alter a default or what a re-run of setup.sh writes, and what you must do for each when you upgrade Moca Harness or Moca Sandbox.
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

## Moca Sandbox

- **Template hosts bound their build VMs' memory, or fail the build.** Each host bundle that
  `deploy/sbx/setup.sh` writes now carries `BUILD_VM_MEMORY_BOUND=required` in `host-agent.env`
  (from `SBX_BUILD_VM_MEMORY_BOUND`: `required`, `auto` or `off`, default `required`). A build whose
  VMs can't be memory-bounded then fails before any VM starts, reported `bound_refused` (step
  `bound`). Before, it ran them unbounded, with a warning in its log
  ([The build VMs' memory bound](../sandbox-service/template-hosts.md#the-build-vms-memory-bound)).
  What to do:
  - **Check each template host first.** A host that can't make the build's scope fails every build
    after the upgrade: cgroup v1, a systemd too old for a transient scope with `Delegate=`, a
    container host. With the new checkout, run `sudo /usr/local/libexec/sbx-host-agent.sh --check`
    on each template host. A `FAIL  build memory bound: this host cannot bound its builds` line
    names what is missing. The check starts and ends a trial scope, so it needs root (not run as
    root, it skips the probe with a warning). On a host with no worker yet, it leaves an empty
    `sbx.slice`.
  - **A new bundle needs the new `install-host.sh`.** An older one refuses the bundle's new line.
    Re-install each host's bundle with `install-host.sh --host-agent`, as after any `setup.sh` run
    that changes it ([Set up a template host](../sandbox-service/template-hosts.md#set-up-a-template-host)).
  - **To keep the old behaviour** on a host you can't fix yet, re-run `setup.sh` with
    `SBX_BUILD_VM_MEMORY_BOUND=auto` and re-install that host's bundle.
- **The default egress allowlist includes the UBI 9 package repositories.**
  `deploy/sbx/egress-allow.env` gains `cdn-ubi.redhat.com`. This does not make `microdnf install`
  work in a sandbox, whose root filesystem is read-only. The file seeds a host's allowlist only
  when the host has none, so an existing host keeps its `/etc/sbx/moca-egress.env`. To take the
  new entry, copy the file over and restart `moca-egress` (merge instead if you added hosts of your
  own):

  ```bash
  sudo install -m 0644 deploy/sbx/egress-allow.env /etc/sbx/moca-egress.env
  sudo systemctl restart moca-egress
  ```

- **The default sandbox image carries pip and libatomic.** Both leaf images
  (`remote-worker/Dockerfile`, `remote-worker/Dockerfile.runtime`) install `python3-pip` and
  `libatomic`, so a sandbox can install Python packages into `/workspace` and run a downloaded
  Node.js binary. A sandbox gets them only from a template built on the new image: publish the new
  `moca-remote-worker` image, then rebuild the default template from it. Templates built from the
  old image are unchanged.
- **A template create that no host can build is refused.** With the template store and no
  template host (`SBX_TEMPLATE_HOSTS` empty), `POST /v1/templates` and
  `POST /v1/templates/{id}/builds` answer `503 no_build_host`. Before, the build stayed `queued`
  forever. Where a template host is configured, a queued build now says why it waits
  (`waitingReason`).
- **Template auto-install: the host agent can install template workers itself.**
  `deploy/sbx/setup.sh` accepts `SBX_TEMPLATE_AUTO_INSTALL=1`. Unset or `0`, an upgrade changes
  nothing, and nothing restarts. **It is opt-in, and a re-run never turns it on**, because turning
  it on also turns template creation off for every user without a memory allowance. To turn it on
  for an existing deployment, in order:
  1. **Upgrade with `SBX_TEMPLATE_AUTO_INSTALL` unset.** Readiness and the token mint already
     report a worker that is not installed or failed to start (`not_installed`, `start_failed`).
  2. **List who owns templates and what each would cost:** `mocactl sbx templates owners` (admins
     only).
  3. **Enable those users, promote the templates meant for everyone, or both:**
     `mocactl sbx templates quota SUBJECT --memory-mib N` for one user,
     `mocactl sbx templates promote ID` for a template, or `mocactl sbx templates owners --enable`
     for every listed owner without an override
     ([Offer templates to every user](../sandbox-service/offer-templates.md#system-wide-templates)).
  4. **Set `SBX_TEMPLATE_AUTO_INSTALL=1`, re-run `setup.sh`, and copy each regenerated host bundle**
     (`.generated/host-agent/<id>/`) to its template host. The control plane and the relay roll
     together.
  5. **On each template host, re-run the installer** with the new bundle:
     `sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle`. It keeps the
     lines you added to `/etc/sbx/host-agent.env` and the installed kernel, restarts nothing that
     runs, and ends with the agent's check. Do not copy the bundle's `host-agent.env` over the
     host's ([the runbook](../sandbox-service/template-hosts.md)). On a host
     shared with other work, add its bounds to `/etc/sbx/host-agent.env`: `SBX_AGENT_INSTALL_ONLY`,
     and `SBX_AGENT_EGRESS=0` if it serves no `egress: true` template
     ([the host's own bounds](../sandbox-service/template-hosts.md#the-hosts-own-bounds)).
     A host whose agent was installed by hand takes the same command; it adopts the files in place.

  **A host you do not re-install never installs workers**, because `setup.sh` does not reach its
  `host-agent.env`. Its builds read `unavailable` with `readinessReason: not_installed`, and a new
  build it claims is `rejected` at registration. Re-install it as in step 5, and the build's owner
  creates it again. Operator-installed workers keep running with their static relay tokens. A store
  build registered before the switch keeps its operator install; without one it reads
  `unavailable`, and an operator installs it, or its owner retires it and creates it again.

- **Personal templates have a memory allowance.** Template quotas gain `memoryMib`, a per-user
  allowance that gates making templates and bounds their active builds
  ([Enabling a user](../../reference/users-and-roles.md#enabling-a-user-to-make-templates)). With
  auto-install off, nothing changes, except that leases on declared (owner-less) templates no
  longer take an `active` slot. Once auto-install is on, a missing `memoryMib` reads as 0, so set
  allowances first. Not behind the setting: a `deactivate` with `all: true` from a user who is
  neither the template's owner nor an admin is refused `403 forbidden`.
- **Lease modes are allowed by default.** `SBX_MODES_ALLOWED` and `SH_SANDBOX_MODES_ALLOWED`
  default to `per-exec,lease,lease+processes`. A create that names no mode is still `per-exec`.
  The first `setup.sh` run of the release rolls the control plane once. What to do:
  - **Re-run `install-host.sh --janitor` on every host before owners use lease mode.** If
    `SBX_JANITOR_WAIT_MINUTES` is unset, `setup.sh` raises the janitor's wait where the lease bound
    needs it (the default settings do not), logs the value and writes it to the janitor bundle. Each
    host keeps its old wait until you re-install.
    Until then the janitor can free a workspace under a live lease. An explicit wait below the
    bound stops the run.
  - **Upgrade worker hosts before owners use `lease+processes`.** It needs template snapshots that
    advertise `lease-processes-v1`. An older worker refuses a process kind with
    `lease_unsupported:`.
  - To keep lease modes off, set `SBX_MODES_ALLOWED=per-exec` (or `per-exec,lease` to keep only
    level 2 off).
- **The release listener is on by default.** `deploy/sbx/setup.sh` treats an unset
  `SBX_RELEASE_CONTROL` as `1`. The first run after the upgrade generates the Secret
  `moca-relay-release` and rolls the relay and the control plane once. From then on, a sandbox's
  delete or expiry frees its standby VMs and their memory at once
  ([the release listener](../sandbox-service/runbook.md#the-release-listener)). To keep the old
  behaviour, set `SBX_RELEASE_CONTROL=0`. `deploy/k8s`'s `SH_RELAY_RELEASE_CONTROL` is unchanged
  (off unless `1`).
- **On the combined profile, the installer token is live.** The combined control plane mounts and
  reads `SH_INSTALLER_TOKEN` from `moca-mu1`, so it gains a working members-API bearer (the
  `/v1/subjects*` routes). It can grant the admin role, so treat it as admin-equivalent. If the
  generated token may have been shared, rotate it (delete the key and re-run `setup.sh`) before
  you upgrade; the mount needs the key present.
