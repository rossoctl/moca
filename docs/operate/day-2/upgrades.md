# Upgrades

> **Preview.** For P6 on Kubernetes ([`deploy/k8s`](../harness/kubernetes.md)). The repository documents no
> rollback procedure; what is below is what the scripts and manifests do.

## Upgrading means passing a new image

`deploy/k8s/setup.sh` is idempotent: re-running it with the same inputs only reconciles. It never rotates a secret,
and with nothing changed no pod restarts. **On the base and OpenShift targets, re-running with the default
`:latest` upgrades nothing**: the pod template is unchanged, so nothing rolls and no newer `latest` is pulled (a pod
that restarts for another reason may re-pull it, by chance). An upgrade there means passing a new `--image`, a tag or,
better, an `@sha256` digest. On Kind a rebuilt image rolls the pods (below). A re-run reads the stored inputs, applies the whole kustomization in one `kubectl apply -k`, then waits for each component
in order: Redis, relay, supervisor, control plane (only if a GitHub client id is set), sandboxes. There is no
per-component ordering inside the apply itself.

Inputs are **sticky**: a variable you leave unset keeps its stored value, and one set to the empty string usually
clears it. Exceptions: an empty `SH_SANDBOX_COUNT` counts as unset and keeps the stored count; `--image` and
`--sandbox-image` cannot be empty (reset them by passing the default explicitly); `SH_WAIT_SECONDS` is not sticky.
They live in two ConfigMaps you can inspect:

```bash
kubectl -n moca get configmap moca-settings moca-setup -o yaml
```

## Which image runs

| Target     | Images                                                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base / OCP | `ghcr.io/rossoctl/moca:latest` and `ghcr.io/rossoctl/moca-remote-worker:latest`; `--image` and `--sandbox-image` override them and are stored. A `@sha256` reference becomes a digest pin |
| Kind       | Locally built `dev.local/...:local`. `setup.sh` stamps the image id on the pod templates, so a rebuilt image rolls the pods and an unchanged one does not                                 |

Redis and the OpenShift TLS sidecar are pinned by digest. **The harness image is not digest-pinned by default** and
is `:latest`; pass `--image <ref>@sha256:...` to upgrade and to make the upgrade repeatable. An old `latest` may
predate `/readyz`, in which case the supervisor never becomes Ready.

## How each component rolls

| Component     | Strategy                                                                                             | What you will see                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisor    | Rolling, `maxUnavailable: 0`, `maxSurge: 1`                                                          | A new pod must become Ready first; in-flight turns on the old pod get the drain below                                                                |
| Relay         | `Recreate`, one replica; runs the **harness image**                                                  | **Every harness image change recreates it**: all sandboxes and P4 hosts detach and in-flight turns fail and are retried                              |
| Control plane | One replica, default strategy (rolling, 25%/25%: one extra pod, none unavailable); grace period 30 s | The new pod must pass `/readyz` before the old one goes, so no planned gap in login or exchange (it runs 0 replicas when no GitHub client id is set) |
| Redis         | StatefulSet, one replica                                                                             | See [Redis backup and recovery](redis-backup-recovery.md)                                                                                            |
| Sandboxes     | StatefulSet, rolling one pod at a time (highest ordinal first), each waiting for Ready               | Pod-local workspaces are lost: a rolled or restarted sandbox resets every container session's workspace **silently**                                 |

A settings change rolls the supervisor and control plane through a settings-hash annotation, except
`SH_WORKSPACE_IDLE`, which rolls only the sandboxes (they read it, and nothing else does). Because the relay
runs the harness image, any `--image` bump recreates it. The first apply of a P6.3 release also recreates the relay and
rolls every sandbox on **every** stack, tiered or not (new environment variables on the relay and sandboxes). Do both
at a quiet time.

## What an in-flight turn experiences

On a supervisor rollout the pod waits for the endpoint to leave the Service (5 seconds), then drains: workers stop
taking turns, the listener closes, and the supervisor waits up to **20 seconds** for in-flight turns. A detachable
turn still running at **15 seconds** is aborted with the message `harness restarting`. The 120-second pod grace
period is only an outer bound. Practically:

- A turn longer than about 15 to 20 seconds does not survive a rollout. The committed session does; the work in
  that turn is lost.
- Attach streams on a draining worker end without a terminal frame; a client re-attaches to another worker.
  I did not verify that `mocactl` does this automatically.
- The supervisor is PID 1, so its exit takes the workers with it.

## Version skew

- **Harness before control plane.** Config bundles require the harness to be upgraded first: a harness older
  than v0.5.0 ignores `configRef` on the interactive turn path (prompt leaves have applied it since v0.3.0), so
  turns run without the skills and report no error. Every later harness applies it, so the order matters only when upgrading from before v0.5.0 or to a release that changes the
  bundle format ([#510](https://github.com/rossoctl/moca/issues/510)). Nothing enforces this order, and the
  supervisor, control plane and relay use the same image, so one `--image` bump moves all three and they roll in
  parallel (the rule is in [ADR-0038](../../adrs/0038-mocactl-config-bundle-promotion.md) and the
  [promote guide](../../harness/how-to/promote-claude-workflow.md)). For a release whose notes say it changes config-bundle handling, roll the supervisor
  first (see below). Do not split the image to get this ordering.
- **Tier lists must match.** `SH_SANDBOX_TIERS` and `SH_SANDBOX_DEFAULT_TIER` are read by both from the same
  ConfigMap.
- **Redis schema version.** Redis holds `sh:schema-version`, written by the first control plane, worker or relay to
  start. The check runs in the background once the process is serving: it retries until Redis answers, and a process
  that finds a version newer than it knows then exits with the reason in its log. A rollback past a schema change is
  not supported: the older release exits once Redis answers only if the newer one raised the stored version, which
  each release that bumps it decides ([change policy](../../reference/change-policy.md#version-markers)).
  There is no migration tool: new fields are handled by tolerant reads, and every release so far writes version 1.
  An absent key, with any `sh:` data, means version 1. The key has no TTL: keep Redis on a `noeviction` or
  `volatile-*` eviction policy (an `allkeys-*` policy can evict it), and after a `FLUSHALL` or a restore that lost
  it, re-stamp it with the data's version (`SET sh:schema-version 1` today), since the next process to start
  otherwise stamps its own. A Redis that refuses writes still has an existing stamp checked; on an absent key the
  refused write is logged once and retried, and the process runs on. The credential envelope is versioned too (`v1.`).
- **Config-bundle format.** A bundle carries its format version (`format.json`). The control plane refuses to store a
  format newer than it knows (`400 invalid_request`), and the harness refuses to apply one (a turn answers
  `422 config_bundle_unsupported`), so a client upgraded first fails loudly, with the reason in the response. Because
  the marker is bundle content, a workflow promoted again with the first release that writes it gets a new digest;
  bundles already stored keep theirs, and sessions naming them keep working.
- No wire-version negotiation exists. `GET /v1/discovery` returns the control plane's `version`.

### Rolling the harness before the control plane

_Unverified: this uses plain Kubernetes commands and has not been run against `deploy/k8s`._ Pause the control
plane's rollout, apply the upgrade, and resume the control plane from a second terminal once the supervisor is Ready:

```bash
# terminal 1
kubectl -n moca rollout pause deployment/moca-control-plane
deploy/k8s/setup.sh --target kind --skip-build        # your usual flags, including --image

# terminal 2, in parallel
kubectl -n moca rollout status deployment/moca-supervisor
kubectl -n moca rollout resume deployment/moca-control-plane
```

`setup.sh` waits on the control plane for up to 300 seconds. Resuming it from the second terminal lets the script finish
normally, so its sandbox and presence checks still run. If you cannot resume in time, `kubectl rollout status` on a
paused Deployment is expected to keep waiting and then fail at that timeout; the script then skips the sandbox and
presence checks, and you should resume and run them yourself:

```bash
kubectl -n moca-sandbox rollout status statefulset/moca-sandbox
kubectl -n moca exec redis-0 -- sh -c 'redis-cli HLEN sh:sandbox:records'   # should equal SH_SANDBOX_COUNT
mocactl doctor
```

For releases that do not change bundle handling, skip all of this: the window is short and only affects sessions
that use a promoted bundle.

## Upgrade notes

Changes that alter a default or what a re-run of `setup.sh` writes ([change policy](../../reference/change-policy.md),
rule 5).

- **Template build hosts bound their build VMs' memory, or fail the build
  ([#1320](https://github.com/rossoctl/moca/issues/1320)).** Each host bundle `deploy/sbx/setup.sh`
  writes now carries `BUILD_VM_MEMORY_BOUND=required` in `host-agent.env` (`SBX_BUILD_VM_MEMORY_BOUND`,
  `required`, `auto` or `off`, default `required`). A build whose VMs can't be memory-bounded then
  fails before any VM starts, reported `bound_refused` (step `bound`); before, it ran them unbounded
  with a warning in its log.
  - **A host that can't make the build's scope fails every build after the upgrade:** cgroup v1, a
    systemd too old for a transient scope with `Delegate=`, a container host. **Run
    `sudo /usr/local/libexec/sbx-host-agent.sh --check` on each template host first**, with the new
    checkout: a `FAIL  build memory bound: this host cannot bound its builds` line names what is
    missing. The check starts and ends a trial scope, so it needs root (not root, it skips the probe
    with a warning), and on a host with no worker yet it leaves an empty `sbx.slice`.
  - **A new bundle needs the new `install-host.sh`:** an older one refuses its new line. Re-install
    each host's bundle with `install-host.sh --host-agent`, as after any `setup.sh` run that changes
    it ([the runbook](../sandbox-service/runbook.md#the-template-host-agent)).
  - **To keep the old behavior** on a host you can't fix yet, re-run `setup.sh` with
    `SBX_BUILD_VM_MEMORY_BOUND=auto` and re-install that host's bundle.

- **The default egress allowlist includes the UBI 9 package repositories
  ([#1145](https://github.com/rossoctl/moca/issues/1145)).** `deploy/sbx/egress-allow.env` gains
  `cdn-ubi.redhat.com`, so a sandbox can fetch UBI packages and their metadata. It doesn't make
  `microdnf install` work in a sandbox, whose root filesystem is read-only.
  - **The list only seeds a host's allowlist when it has none,** so an existing host keeps its
    `/etc/sbx/moca-egress.env`. To take the new entry, copy the file over and restart `moca-egress`
    (the commands are in the file's header):

        sudo install -m 0644 deploy/sbx/egress-allow.env /etc/sbx/moca-egress.env
        sudo systemctl restart moca-egress

  - **Merge rather than copy** if you added hosts of your own to that file.

- **The default sandbox image carries pip and libatomic
  ([#1145](https://github.com/rossoctl/moca/issues/1145)).** Both leaf images
  (`remote-worker/Dockerfile`, `remote-worker/Dockerfile.runtime`) install `python3-pip` and `libatomic`, so a
  sandbox can install Python packages into `/workspace` and run a downloaded Node.js binary. A
  sandbox gets them only from a template built on the new image: publish the new
  `moca-remote-worker` image, then rebuild the default template from it. That means a new spec
  digest, and a new worker for a declared template or a new build for a store template. Templates
  built from the old image are unchanged.

- **A template create no host can build is refused
  ([#1142](https://github.com/rossoctl/moca/issues/1142)).** On a deployment with the template store
  and no template host (`SBX_TEMPLATE_HOSTS` empty), `POST /v1/templates` and
  `POST /v1/templates/{id}/builds` now answer `503 no_build_host`. Before, the build was queued and
  stayed `queued` forever. Nothing changes where a template host is configured, except that a queued
  build now says why it waits (`waitingReason`).

- **Template auto-install: the host agent installs template workers itself
  ([#1139](https://github.com/rossoctl/moca/issues/1139)).** `deploy/sbx/setup.sh` takes
  `SBX_TEMPLATE_AUTO_INSTALL=1` (it was refused). Unset or `0`, an upgrade changes nothing: `setup.sh`
  writes no `SH_WORKER_TOKENS` key, so no settings hash moves and nothing restarts, and each host
  bundle's `host-agent.env` gains `SBX_AGENT_INSTALL=0`, which is the agent's default anyway. An
  upgraded agent with `SBX_AGENT_INSTALL=0` installs nothing, as before. **It is opt-in, and a
  re-run never turns it on**, because turning it on also turns template creation off for every user
  without a memory allowance (the note below). To turn it on for an existing deployment, in order:
  1. **Upgrade with `SBX_TEMPLATE_AUTO_INSTALL` unset.** Creation and installation do not change
     yet; readiness and the token mint already report a worker that is not installed or failed to
     start (`not_installed`, `start_failed`), in both modes.
  2. **List who owns templates now**, and what each would cost: `mocactl sbx templates owners`
     (admins only), one line per owner with their templates' ids, kinds and `costMib`, and the
     allowance each would need to activate all of them.
  3. **Enable those users, or promote the templates meant for everyone, or both:**
     `mocactl sbx templates quota SUBJECT --memory-mib N` for one user,
     `mocactl sbx templates promote ID` for a template, or `mocactl sbx templates owners --enable`,
     which writes an override at the printed allowance for every listed owner that has none
     ([Offer templates to every user](../sandbox-service/offer-templates.md#system-wide-templates)).
  4. **Set `SBX_TEMPLATE_AUTO_INSTALL=1`, re-run `setup.sh`, and copy each regenerated host bundle**
     (`.generated/host-agent/<id>/`) to its template host. The run sets `SH_WORKER_TOKENS=1` on the
     control plane and the relay, which roll together.
  5. **On each template host, re-run the installer** with the new bundle:
     `sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle` (#1143).
     - It writes `SBX_AGENT_INSTALL=1` and the bundle's other values into `/etc/sbx/host-agent.env`,
       and keeps the lines you added there. It also keeps the installed kernel when you leave out
       `--kernel`.
     - It installs `worker-defaults.env` and `relay-ca.crt` into `/etc/sbx/host-agent/`, restarts
       nothing that runs, and ends with the agent's check.
     - Don't copy the bundle's `host-agent.env` over the host's: that would drop your lines
       ([the runbook](../sandbox-service/runbook.md#the-template-host-agent)).
     - On a host shared with other work, add its bounds to `/etc/sbx/host-agent.env` (the
       installer keeps them): `SBX_AGENT_INSTALL_ONLY`, and `SBX_AGENT_EGRESS=0` if it serves no
       `egress: true` template (the default, 1, installs them as before)
       ([the host's own bounds](../sandbox-service/runbook.md#template-auto-install-the-agent-installs-the-workers)).

     A host whose agent was installed by hand, before the installer existed, takes the same command:
     it adopts the files in place.

  **A host that isn't re-installed keeps `SBX_AGENT_INSTALL=0`** and never installs, while the
  control plane has the feature on: `setup.sh` does not reach the host's `host-agent.env`. Its builds
  read `unavailable` with `readinessReason: not_installed`, and a new build it claims is `rejected`
  at registration under rule `W.id` (built without `--build-tag`, its worker is named from the image
  digest): re-install it as in step 5, and the build's owner creates it again. Operator-installed
  workers keep running and keep their static relay tokens throughout. Store builds registered
  before the switch keep their image-digest worker ids and their operator installs; the agent cannot
  get a token for one (`403 forbidden`), so one with no operator install reads `unavailable` with
  `readinessReason: not_installed` (the agent reports it `not_agent_installable`). An operator
  installs it, or its owner retires it and creates it again with the same spec (a retired build is
  never reused, so this queues a fresh build) or changes the spec or image, which is the way to move
  such a template to host-installed workers. A create with the same inputs sent without a retire
  answers the old build while a fresh host holds its snapshot.

- **The memory allowance for personal templates
  ([#1139](https://github.com/rossoctl/moca/issues/1139)).** Template quotas gain `memoryMib`, a
  per-user memory allowance that gates making templates and bounds their active builds
  ([Enabling a user](../../reference/users-and-roles.md#enabling-a-user-to-make-templates)). With
  auto-install off (`SBX_TEMPLATE_AUTO_INSTALL` unset, so `SH_WORKER_TOKENS` is unset, the default), an upgrade to this release changes
  nothing: a stored policy without `memoryMib` applies no allowance, and the `active` quota counts
  as before, except that leases on declared (owner-less) templates no longer take an `active`
  slot. Once auto-install is on, a missing `memoryMib` reads as 0, so allowances are set before
  auto-install is turned on (the note above). One change is not behind the
  setting: a `deactivate` with `all: true` from a user who is neither the template's owner nor an
  admin is now refused `403 forbidden` instead of releasing only their own leases.

- **The sandbox service allows lease mode level 1 by default
  ([#844](https://github.com/rossoctl/moca/issues/844)).** `deploy/sbx/setup.sh` and the control plane
  now default `SBX_MODES_ALLOWED` / `SH_SANDBOX_MODES_ALLOWED` to `per-exec,lease` (it was `per-exec`).
  A deployment that never set it allows owners to pick `lease` after its first `setup.sh` run of this
  release. That run moves the settings hash, so the control plane rolls once. Sandboxes keep their
  mode, and a create that names none is still `per-exec`. The lease bound now applies to the janitor's
  wait. If `SBX_JANITOR_WAIT_MINUTES` is unset or empty, the run raises it to the first whole minute past
  the token lifetime + 30 s + `SBX_IDLE_CEILING_S` and logs the value. The raise is written to the
  janitor bundle, and each host keeps its old wait until you re-run `install-host.sh --janitor` with
  the new bundle. Until then the janitor can free a workspace under a lease that is still live, so
  re-run it on every host before owners start using lease mode. The defaults need no raise.
  An explicit wait below that bound now stops the run; raise it, or keep the old policy. To keep lease
  mode off, set `SBX_MODES_ALLOWED=per-exec`.
- **The sandbox service allows lease mode level 2 (`lease+processes`) by default
  ([#844](https://github.com/rossoctl/moca/issues/844)).** `deploy/sbx/setup.sh` and the control plane
  now default `SBX_MODES_ALLOWED` / `SH_SANDBOX_MODES_ALLOWED` to `per-exec,lease,lease+processes` (it
  was `per-exec,lease`). A deployment that never set it allows owners to pick `lease+processes` after
  its first `setup.sh` run of this release; that run moves the settings hash, so the control plane
  rolls once. A create that names none is still `per-exec`. Level 2 needs template snapshots that
  advertise `lease-processes-v1`, and worker hosts upgraded first: a worker that predates level 2
  refuses a process kind with `lease_unsupported:` instead of running it as a command. To keep level 2
  off, set `SBX_MODES_ALLOWED=per-exec,lease`.
- **The sandbox service's release listener is on by default
  ([#879](https://github.com/rossoctl/moca/issues/879)).** `deploy/sbx/setup.sh` now treats an unset
  `SBX_RELEASE_CONTROL` as `1`. A deployment that never set it gets the relay's control listener at
  its first `setup.sh` run after the upgrade. That run generates the Secret `moca-relay-release` and
  rolls the relay and the control plane once. From then on, a sandbox's delete or expiry frees its
  standby VMs and their memory booking on the worker at once, not at `StandbyIdle`
  ([the release listener](../sandbox-service/runbook.md#the-release-listener)). To keep the old
  behaviour, set `SBX_RELEASE_CONTROL=0`. `deploy/k8s`'s `SH_RELAY_RELEASE_CONTROL` is unchanged
  (off unless `1`).
- **Rotating a `moca-mu1` key rolls the control plane ([#939](https://github.com/rossoctl/moca/issues/939)).** The
  sandbox service's settings hash now covers `moca-mu1` (the signing key, the janitor and installer tokens, and on
  the combined profile the exchange token and the credential KEK), so deleting a key and re-running `setup.sh`
  rotates it and rolls the pods that read it. The first `setup.sh` run after the upgrade rolls the control plane
  once (and, on the combined profile, the supervisor), even with no other change.
- **On the combined profile, the installer token becomes live
  ([#938](https://github.com/rossoctl/moca/issues/938)).** `deploy/sbx/setup.sh` already generates `SH_INSTALLER_TOKEN`
  into `moca-mu1` on both profiles; from this upgrade the combined control plane mounts and reads it, so a combined
  deployment that ran that `setup.sh` gains a working members-API bearer (the `/v1/subjects*` routes, as a settings
  admin). It can grant the admin role (`PUT /v1/subjects/{subject}/roles/admin`), so it reaches admin powers in one
  indirect step through that subject's own login: treat it as admin-equivalent. If the generated token may have been shared, rotate it (delete the key and re-run `setup.sh`) before
  upgrading; the mount needs the key present, so leave one in place.
- **A turn is told when its session's workspace was reset
  ([#338](https://github.com/rossoctl/moca/issues/338)).** The harness keeps a `.moca-session` marker in each
  session's workspace and checks it at every turn's start: one extra Exec per turn, about 2 ms on the container
  tier and one VM acquire (a standby restore, then its replenish) on the microVM per-exec tier. A reclaimed
  workspace is reported as `workspace_reset` with reason `reclaimed`; a `mocactl` from before harness API 1.7.0
  prints that as its "sandbox is gone" message, so upgrade `mocactl` to see the right one. In a git repository
  (a worktree or submodule included) the marker is added to the repository's `info/exclude`, so `git status`,
  `git add -A` and `git clean -fd` leave it alone.
- **Container sandboxes keep an idle workspace for 8 hours, not 30 minutes
  ([#338](https://github.com/rossoctl/moca/issues/338)).** The first `setup.sh` run after the upgrade writes
  `SH_WORKSPACE_IDLE=8h` to `moca-settings` and to a new ConfigMap, `moca-sandbox-settings`, in the sandbox
  namespace, and the sandbox pods read it. That run **rolls every `moca-sandbox` pod** once (a new env entry and a
  `moca.dev/workspace-idle` annotation on the pod template), which resets every container session's workspace,
  silently, so run it at a quiet time. The control plane and the supervisor do not roll for it. Workloads' sandboxes
  take the new value when their pods next start. From then on, an idle session's files stay on the node's disk up to
  16 times longer: disk is not admission-controlled, and the idle sweep is the only thing that frees it. To keep the
  old behavior, re-run with `SH_WORKSPACE_IDLE=30m`. A manifest applied without `setup.sh` has no
  `moca-sandbox-settings` and keeps the worker's 30-minute default. The reset is still silent when the sweep fires,
  and no session end frees its workspace early: both stay open in #338.

- **The control plane's credentials volume names `moca-relay-release`
  ([#338](https://github.com/rossoctl/moca/issues/338)).** Every overlay's control-plane Deployment gains an
  optional source for the relay control listener's bearer (mounted only when the Secret exists), so the first
  `setup.sh` run after the upgrade, of either `deploy/k8s` or `deploy/sbx`, rolls the control plane once, even with
  `SH_RELAY_RELEASE_CONTROL` / `SBX_RELEASE_CONTROL` off. With the switch off nothing else changes: no Secret, no
  listener, and the relay, its Services and NetworkPolicies as before.

- **Login starts are bounded per client address (oidc only, [#716](https://github.com/rossoctl/moca/issues/716)).**
  Besides the 10,000 live login states in total, one client address may now hold at most
  `SH_OIDC_MAX_PENDING_PER_SOURCE` (default **20**); past that, that address gets `429 quota_exceeded` while other
  addresses still log in. The address behind an OpenShift Route is the last `X-Forwarded-For` entry, so upgrade by
  **re-running `setup.sh`** with the new `--image`: that run writes `SH_TRUSTED_PROXY_HOPS=1` to `moca-settings` and
  pins `haproxy.router.openshift.io/set-forwarded-headers: append` on every Route to the control plane, and the
  trust relies on both. An image changed any other way leaves the key unset, which means 0, and every login then
  keys by the router's address: the deployment as a whole gets 20. Users behind one NAT address share one bucket;
  raise the bound with `SH_OIDC_MAX_PENDING_PER_SOURCE` (sticky, `0` turns it off). GitHub logins are unchanged.
  On `deploy/vm` behind its SSH tunnel every client arrives from `127.0.0.1`, so the default caps the whole VM at
  20: set `SH_OIDC_MAX_PENDING_PER_SOURCE=0` in `control-plane.env` there (the env example shows the line).
  Outside `deploy/k8s`, if you enable oidc behind a proxy that appends to `X-Forwarded-For`, set
  `SH_TRUSTED_PROXY_HOPS` to the number of such proxies. A request whose header holds fewer entries than that keys
  by its socket peer. A custom `PendingAuthStore` needs no change: its `put` may still answer `true`/`false` (parked,
  or the total cap's refusal); it enforces the per-source bound only once it answers `'source_full'`.

## Rolling back

No procedure is documented. Mechanically, re-running `setup.sh` with an older `--image` rolls the Deployments back,
and plain `kubectl rollout undo` also works. Redis data carries a schema version (above): a rollback
between releases that share it needs no step, and one past a schema change is not supported (and is refused once
a release raises the stamp). Rollback is otherwise
untested.

## Availability during a node drain

There is no PodDisruptionBudget, anti-affinity or topology spread in the manifests, and Redis, the relay and the
control plane are single replicas. Drain nodes one at a time and expect a gap.
