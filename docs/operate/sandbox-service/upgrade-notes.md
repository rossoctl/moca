---
sidebar_position: 5
title: Moca Sandbox upgrade notes
description: Changes that alter a Moca Sandbox default or what a re-run of setup.sh writes, what you must do for each when you upgrade, and the rules for version skew and rolling back.
---

# Moca Sandbox upgrade notes

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

Read this page before you upgrade. It lists the changes that alter a default or what a re-run of
`deploy/sbx/setup.sh` writes ([change policy](../../reference/change-policy.md), rule 5), and what
you must do for each. The upgrade procedure itself is in [Upgrading](runbook.md#2-upgrading).

## Keys, logins and what rolls

- **Rotating a `moca-mu1` key rolls the control plane.** The settings hash covers the keys in
  `moca-mu1` (the signing key, and the janitor and installer tokens). Deleting a key and re-running
  `setup.sh` rotates it and rolls the pods that read it. The first `setup.sh` run after the upgrade
  rolls the control plane once, even with no other change.
- **The control plane mounts an optional `moca-relay-release` source.** The control plane can
  mount the relay release listener's bearer token when the Secret exists. So the first `setup.sh`
  run after the upgrade rolls the control plane once, even with `SBX_RELEASE_CONTROL` off. With the
  switch off, nothing else changes.
- **Login starts are limited per client address (OIDC only).** Besides the 10,000 pending logins in
  total, one client address may hold at most `SBX_OIDC_MAX_PENDING_PER_SOURCE` (default **20**).
  Past that, that address gets `429 quota_exceeded`. GitHub logins are unchanged. What to do:
  - Upgrade by **re-running `setup.sh`** with the new `SBX_IMAGE`. With
    `SBX_IDENTITY_PROVIDER=oidc`, that run writes `SH_TRUSTED_PROXY_HOPS=1` (from
    `SBX_TRUSTED_PROXY_HOPS`) to `moca-settings`, and the api Route sets
    `haproxy.router.openshift.io/set-forwarded-headers: append`. An image changed any other way
    leaves the hop count at 0, so every login counts against the router's address and the whole
    deployment gets 20.
  - Users behind one NAT address share one limit. Raise it with `SBX_OIDC_MAX_PENDING_PER_SOURCE`
    (`0` turns it off). A custom `PendingAuthStore` needs no change; it enforces the per-address
    limit only once its `put` answers `'source_full'`.

## Template hosts, builds and images

- **Template hosts bound their build VMs' memory, or fail the build.** Each host bundle that
  `deploy/sbx/setup.sh` writes now carries `BUILD_VM_MEMORY_BOUND=required` in `host-agent.env`
  (from `SBX_BUILD_VM_MEMORY_BOUND`: `required`, `auto` or `off`, default `required`). A build whose
  VMs can't be memory-bounded then fails before any VM starts, reported `bound_refused` (step
  `bound`). Before, it ran them unbounded, with a warning in its log
  ([The build VMs' memory bound](template-hosts.md#the-build-vms-memory-bound)). What to do:
  - **Check each template host first.** A host that can't make the build's scope fails every build
    after the upgrade: cgroup v1, a systemd too old for a transient scope with `Delegate=`, a
    container host. With the new checkout, run `sudo /usr/local/libexec/sbx-host-agent.sh --check`
    on each template host. A `FAIL  build memory bound: this host cannot bound its builds` line
    names what is missing. The check starts and ends a trial scope, so it needs root (not run as
    root, it skips the probe with a warning). On a host with no worker yet, it leaves an empty
    `sbx.slice`.
  - **A new bundle needs the new `install-host.sh`.** An older one refuses the bundle's new line.
    Re-install each host's bundle with `install-host.sh --host-agent`, as after any `setup.sh` run
    that changes it ([Set up a template host](template-hosts.md#set-up-a-template-host)).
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

## Template auto-install and memory allowances

- **Template auto-install: the host agent can install template workers itself.**
  `deploy/sbx/setup.sh` accepts `SBX_TEMPLATE_AUTO_INSTALL=1`. Unset or `0`, an upgrade changes
  nothing, and nothing restarts. **It is opt-in, and a re-run never turns it on**, because turning
  it on also turns template creation off for every user without a memory allowance. To turn it on
  for an existing deployment, follow
  [Turning on template auto-install](#turning-on-template-auto-install).
- **Personal templates have a memory allowance.** Template quotas gain `memoryMib`, a per-user
  allowance that gates making templates and bounds their active builds
  ([Enabling a user](../../reference/users-and-roles.md#enabling-a-user-to-make-templates)). With
  auto-install off, nothing changes, except that leases on declared (owner-less) templates no
  longer take an `active` slot. Once auto-install is on, a missing `memoryMib` reads as 0, so set
  allowances first. Not behind the setting: a `deactivate` with `all: true` from a user who is
  neither the template's owner nor an admin is refused `403 forbidden`.

### Turning on template auto-install

On an existing deployment, in order:

1. **Upgrade with `SBX_TEMPLATE_AUTO_INSTALL` unset.** Readiness and the token mint already report
   a worker that is not installed or failed to start (`not_installed`, `start_failed`).
2. **List who owns templates and what each would cost:** `mocactl sbx templates owners` (admins
   only).
3. **Enable those users, promote the templates meant for everyone, or both:**
   `mocactl sbx templates quota SUBJECT --memory-mib N` for one user,
   `mocactl sbx templates promote ID` for a template, or `mocactl sbx templates owners --enable`
   for every listed owner without an override
   ([Offer templates to every user](offer-templates.md#system-wide-templates)).
4. **Set `SBX_TEMPLATE_AUTO_INSTALL=1`, re-run `setup.sh`, and copy each regenerated host bundle**
   (`.generated/host-agent/<id>/`) to its template host. The control plane and the relay roll
   together.
5. **On each template host, re-run the installer** with the new bundle:
   `sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle`. It keeps the
   lines you added to `/etc/sbx/host-agent.env` and the installed kernel, restarts nothing that
   runs, and ends with the agent's check. Do not copy the bundle's `host-agent.env` over the
   host's ([Template hosts](template-hosts.md)). On a host shared with other work, add its bounds
   to `/etc/sbx/host-agent.env`: `SBX_AGENT_INSTALL_ONLY`, and `SBX_AGENT_EGRESS=0` if it serves no
   `egress: true` template ([the host's own bounds](template-hosts.md#the-hosts-own-bounds)). A
   host whose agent was installed by hand takes the same command; it adopts the files in place.

**A host you do not re-install never installs workers**, because `setup.sh` does not reach its
`host-agent.env`. Its builds read `unavailable` with `readinessReason: not_installed`, and a new
build it claims is `rejected` at registration. Re-install it as in step 5, and the build's owner
creates it again. Operator-installed workers keep running with their static relay tokens. A store
build registered before the switch keeps its operator install; without one it reads `unavailable`,
and an operator installs it, or its owner retires it and creates it again.

## Lease modes and the release listener

- **Lease modes are allowed by default.** `SBX_MODES_ALLOWED` (the control plane's
  `SH_SANDBOX_MODES_ALLOWED`) defaults to `per-exec,lease,lease+processes`. A create that names no
  mode is still `per-exec`. The first `setup.sh` run of the release rolls the control plane once.
  What to do:
  - **Re-run `install-host.sh --janitor` on every host before owners use lease mode.** If
    `SBX_JANITOR_WAIT_MINUTES` is unset, `setup.sh` raises the janitor's wait where the lease bound
    needs it (the default settings do not), logs the value and writes it to the janitor bundle. Each
    host keeps its old wait until you re-install. Until then the janitor can free a workspace under
    a live lease. An explicit wait below the bound stops the run.
  - **Upgrade worker hosts before owners use `lease+processes`.** It needs template snapshots that
    advertise `lease-processes-v1`. An older worker refuses a process kind with
    `lease_unsupported:`.
  - To keep lease modes off, set `SBX_MODES_ALLOWED=per-exec` (or `per-exec,lease` to keep only
    level 2 off).
- **The release listener is on by default.** `deploy/sbx/setup.sh` treats an unset
  `SBX_RELEASE_CONTROL` as `1`. The first run after the upgrade generates the Secret
  `moca-relay-release` and rolls the relay and the control plane once. From then on, a sandbox's
  delete or expiry frees its standby VMs and their memory at once
  ([the release listener](runbook.md#the-release-listener)). To keep the old behaviour, set
  `SBX_RELEASE_CONTROL=0`.

## Version skew and rolling back

- **The Redis schema version.** Redis holds `sh:schema-version`, written by the first control
  plane, worker or relay to start. Each process checks it in the background once it is serving: it
  retries until Redis answers, and a process that finds a version newer than it knows exits with
  the reason in its log. Every release so far writes version 1, and an absent key with any `sh:`
  data means version 1. New fields are handled by tolerant reads; there is no migration tool.
  - Rolling back past a schema change is not supported
    ([change policy](../../reference/change-policy.md#version-markers)).
  - The key has no TTL. Keep Redis on `maxmemory-policy noeviction`, which `setup.sh`'s
    `redis.conf` sets ([Redis's memory limit](runbook.md#2-upgrading)); an `allkeys-*` policy can
    evict the key.
  - After a `FLUSHALL`, or a restore that lost the key, set it again to the data's version
    (`SET sh:schema-version 1` today). Otherwise the next process to start writes its own.
  - A Redis that refuses writes still has an existing stamp checked. On an absent key, the refused
    write is logged once and retried, and the process runs on.
  - The credential envelope is versioned too (`v1.`).
- **Rolling back.** There is no tested rollback procedure. Re-running `setup.sh` with an older
  `SBX_IMAGE` rolls the control plane and the relay back. Between releases that share a Redis
  schema version, a rollback needs no other step. Past a schema change it is not supported, and an
  older release refuses to run once a newer one has raised the stored version. To roll a worker
  binary back and forward again, see [Upgrading](runbook.md#2-upgrading).
- **No wire-version negotiation.** `GET /v1/discovery` returns the control plane's `version`.
