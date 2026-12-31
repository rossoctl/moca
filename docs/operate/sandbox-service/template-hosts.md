---
sidebar_position: 8
title: Template hosts and auto-install
description: How the Moca Sandbox host agent builds self-serve templates, runs the workers the control plane wants, places them by memory, paces cold starts, preempts idle workers, and installs workers itself with template auto-install.
---

# Template hosts and auto-install

> **Preview.** The template store, host agents and template auto-install are implemented but not
> yet declared Stable; interfaces and limits may change. Known limits:
> [Limits operators must know](runbook.md#9-limits-operators-must-know).

A **template host** is a KVM host whose **host agent** builds the templates users create, and runs
their workers only while someone uses them. With **template auto-install**, the agent also installs
each build's worker itself, so no operator step is left per template. This page is the operator's
reference for setting up a template host and for everything its agent does. The short install is
[Install, step 6](install.md#6-optional-let-users-make-their-own-templates); the settings are in
[Self-serve templates](settings.md#self-serve-templates-the-template-store-and-auto-install); what
users do is [Make a template from a container image](../../sandbox/how-to/template-from-image.md).

## What the agent does

`deploy/sbx/host-agent.sh --once` is one poll of a host's agent. It:

1. reports what the host holds;
2. claims queued template builds (clients create them with `POST /v1/templates`), runs
   `template-build.sh` on each with its gate record, and reports the result;
3. starts and stops installed workers by the host's wanted state;
4. removes the retired builds it is told to (worker and snapshot).
5. on a host with `SBX_SHARED`, publishes the builds it built to the shared filesystem and copies
   the ones other hosts published ([Distribution copies](#distribution-copies-publish-and-copy)).

The control plane registers or rejects each build by policy
([Template policy](template-policy.md)); nobody approves it by hand.

## Set up a template host

On the control plane, run `setup.sh` with `SBX_TEMPLATE_STORE=1` and
`SBX_TEMPLATE_HOSTS='<host id> ...'` in the env file. Copy the host's bundle,
`deploy/sbx/.generated/host-agent/<host id>/`, to the host. Then run the installer from a Moca
checkout there (by default `/srv/sbx/src`, which the agent builds from):

```bash
sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle --kernel /path/to/vmlinux
rm -rf ~/host-agent-bundle
```

With egress credentials on, install the host's egress bundle first
([Credential injection](guest-egress.md#credential-injection---egress), "Fresh host"), because the
agent starts claiming builds as soon as it is installed.

- **Before anything is written,** it checks every prerequisite and names all the missing ones at
  once:
  - `/dev/kvm`;
  - `podman`, `go`, `firecracker`, `jailer`, `jq`, `curl` and `flock` on the units' `PATH`, which
    is systemd's default: a `go` only in `/usr/local/go/bin` must be linked into `/usr/local/bin`;
  - the kernel;
  - the checkout (`--src DIR` names another one);
  - with auto-install on, the worker binary and `moca-egress`.
- **What it installs:** the bundle's files with their modes; `SBX_KERNEL`, `SBX_API_CA_FILE` and the
  checkout's script paths, merged into `/etc/sbx/host-agent.env`; the agent script, its four units
  and its Go directories. Then it enables both timers.
- **It ends by running the agent's check,** and exits 1 if the host is not ready yet. Run the check
  again at any time, as root. It writes nothing but a trial scope
  ([The build VMs' memory bound](#the-build-vms-memory-bound)):

  ```bash
  sudo /usr/local/libexec/sbx-host-agent.sh --check
  ```

  It prints one `ok`, `warn` or `FAIL` line per item, never the token. A host whose
  `/etc/sbx/host-agent/worker-defaults.env` (written only with auto-install on) sits beside
  `SBX_AGENT_INSTALL=0` gets a warning, not a failure: it installs no worker, and its new builds
  are rejected ([Template auto-install](#template-auto-install-the-agent-installs-the-workers)).
  It also reports `BUILD_VM_MEMORY_BOUND` and whether this host can bound its build VMs.

- **A re-run** (a new bundle, a moved checkout) keeps your own lines in `host-agent.env`, such as
  `SBX_DISK_FLOOR_GB`, `SBX_REGISTRY` or `GOFLAGS`, and keeps the kernel when you leave out
  `--kernel`. It rewrites nine keys
  ([which ones](#it-merges-host-agentenv-dont-copy-the-bundles-file-over-it)). So set a host's
  active limit through `setup.sh`'s `SBX_HOST_ACTIVE_LIMIT`, not by hand, and its build memory
  bound through `SBX_BUILD_VM_MEMORY_BOUND`.
- **A checkout another user owns** (a non-root clone, say) needs `GOFLAGS=-buildvcs=false` in
  `host-agent.env`, since the agent builds as root.
- **Keep the checkout current.** The agent runs `template-build.sh` and `install-host.sh` from
  `/srv/sbx/src`, not from the checkout you upgrade from. Update it to the release's commit with
  every upgrade ([Upgrading](runbook.md#2-upgrading)).

**The store's claim on a multi-zone cluster.** With egress credentials on, turning the store on adds a second block claim to the control plane (the
credential PVC beside `moca-sbx-templates`), and both must attach to the same node. An `Immediate`
block class provisions each claim in a fixed zone, so on a multi-zone cluster the second claim may
never attach (`FailedAttachVolume ... different zone ...`). Put the store's claim on a
`WaitForFirstConsumer` class with `SBX_TEMPLATE_STORAGE_CLASS` (a zonal block class that binds on
first use); `SBX_STORAGE_CLASS` keeps the other claims on their existing class, so nothing has to
be migrated. `setup.sh` warns when the store's class binds immediately. Some clouds also cap the
block volumes one node can attach: if the node the control plane lands on is full, pin the
Deployment to a node in the same zone with free slots (a `nodeSelector`), or free volumes first.

### What the installer sets up, for a manual install

- **On the control plane:** `setup.sh` with `SBX_TEMPLATE_STORE=1 SBX_TEMPLATE_HOSTS='<host id> ...'`
  adds the store's PVC (`moca-sbx-templates`, mounted as `SH_PROVENANCE_DIR`; `SBX_TEMPLATES_FILE`
  is imported into it once), a token per host in the Secret `sbx-template-hosts`
  (`SH_HOST_TOKEN_<ID>`, generated once and kept; a host dropped from the list has its token
  revoked), and a bundle per host in `.generated/host-agent/<id>/`. The bundle holds
  `host-agent.env`, `host-agent.token`, and `api-ca.crt` with `SBX_API_CA_FILE`; with
  `SBX_TEMPLATE_AUTO_INSTALL=1`, also `worker-defaults.env` and, when the attach Route's
  certificate is self-signed, `relay-ca.crt`.
- **Copy it to the host:** `/etc/sbx/host-agent.env` and `/etc/sbx/host-agent.token`, and
  `worker-defaults.env` and `relay-ca.crt` into `/etc/sbx/host-agent/`
  (`install -d -m 0700 /etc/sbx/host-agent` first). Add `SBX_KERNEL` (and `SBX_API_CA_FILE`, if
  the bundle has a CA) to the env file, and delete the copy.
- **`/etc/sbx/host-agent.env`** holds `SBX_API_URL`, `SBX_HOST_ID`, `SBX_AGENT_INSTALL` (`0` or
  `1`, as `setup.sh` wrote it), `BUILD_VM_MEMORY_BOUND` (`required` unless `setup.sh` was given
  another value; [The build VMs' memory bound](#the-build-vms-memory-bound)) and `SBX_KERNEL`, and
  optionally:
  - `SBX_AGENT_BUNDLE` (default `/etc/sbx/host-agent`, which the units set), `SBX_API_CA_FILE`;
  - build limits: `SBX_DISK_FLOOR_GB`, `SBX_BUILD_CONCURRENCY` ([How it builds](#how-it-builds));
  - placement: `SBX_ACTIVE_LIMIT`, `SBX_IDLE_LIMIT_S` ([Host limits](#host-limits)),
    `SBX_MEM_FLOOR_MIB`, `SBX_MEM_PRESSURE_LIMIT` ([Memory-aware placement](#memory-aware-placement));
  - starts: `SBX_START_CONCURRENCY`, `SBX_START_WINDOW_S`
    ([Cold-start pacing](#cold-start-pacing)), `SBX_IDLE_GRACE_S` ([The idle grace](#the-idle-grace));
  - `SBX_REGISTRY`, `SBX_AGENT_REPORT_REGISTRY` ([The registry hash](#the-registry-hash));
  - `SBX_AGENT_PREEMPT` ([Priority and preemption](#priority-and-preemption));
  - `SBX_AGENT_RENEW`, `SBX_AGENT_INSTALL_ONLY`, `SBX_AGENT_EGRESS`, `SBX_AGENT_MAX_GUEST_MB`
    ([Template auto-install](#template-auto-install-the-agent-installs-the-workers));
  - `SBX_AGENT_WANTED_WAIT_S`, `SBX_AGENT_WANTED_LOOP_S` ([The long-poll wanted read](#the-long-poll-wanted-read));
  - `SBX_AGENT_JOURNAL_TIMEOUT_S` ([Egress records](guest-egress.md#egress-records));
  - with `SBX_SHARED`: `SBX_CEPH_*`, `SBX_SHARED_FSTAB` and the `SBX_SHARED_*_S` bounds
    ([Crash takeover](#crash-takeover), [Shared-root recovery](#shared-root-recovery)).
- **The token** alone in `/etc/sbx/host-agent.token` (0600, root).
- **The script** at `/usr/local/libexec/sbx-host-agent.sh`, and in `/etc/systemd/system`
  `sbx-host-agent.service` with its timer (every 2 minutes) and `sbx-host-agent-wanted.service`
  with its timer (every 15 s, the wanted state alone). Beside them, the shared-root recovery: the
  script at `/usr/local/libexec/sbx-shared-root.sh` (`deploy/sbx/shared-root.sh`), and
  `sbx-shared-recover.path` with `sbx-shared-recover.service`. Then `systemctl daemon-reload` and
  `systemctl enable --now sbx-host-agent.timer sbx-host-agent-wanted.timer sbx-shared-recover.path`.
  A shared worker also needs its start gate, the drop-in
  `/etc/systemd/system/sbx-worker@<id>.service.d/shared.conf`
  ([Shared-root recovery](#shared-root-recovery)); `install-host.sh` writes it.
- **The unit's environment.** It sets `SBX_TEMPLATE_BUILD` and `SBX_INSTALL_HOST` to the checkout at
  `/srv/sbx/src` (the agent cannot find them from `/usr/local/libexec`), and
  `REGISTRY_AUTH_FILE=/run/containers/0/auth.json` (it hides root's home): log root's podman in
  with `--authfile /run/containers/0/auth.json`. With `SBX_REGISTRY` set, no build is claimed until
  that file holds a login for it. The unit also gives Go a home and caches under `/srv/sbx`
  (`build-snapshot.sh` compiles the guest agent): run `install -d -m 0700 /srv/sbx/go /srv/sbx/home`
  first. Do not set `GOFLAGS=-mod=mod`: the repository is a Go workspace, which refuses it.
- **Run a poll through the unit** (`systemctl start sbx-host-agent.service`), not by hand: only the
  unit loads the env file.

## How it builds

- It never claims a build below `SBX_DISK_FLOOR_GB` of free disk (default 60), and claims at most
  `SBX_BUILD_CONCURRENCY` builds a poll (default 1, at most 4).
- It checks a gate record's bytes against their sha256 before building with it.
- **On a host with egress credentials on** (the `--egress` drop-in exists), a spec with
  `egress: true` is built with `--egress-ca /etc/sbx/egress/ca.crt`, so its snapshot trusts the
  host's interception CA and the worker install's CA check passes. With credentials on and no CA
  file, the build is reported failed (`step: egress`). The CA is part of the build's identity (its
  manifest hash), so turning credentials on, or rotating the CA, needs a rebuild of the egress
  templates the host already holds.
- The token stays in a 0600 header file, never in argv or the log. A bad setting is refused (exit 2) before any call.
- **Each run ends with one summary line** in the unit's journal:
  `{"agent":"summary","claimed","built","failed","started","stopped","removed","errors","installed"}`
  (`installed`: the workers the agent installed, also counted in `started`). It adds
  `"psi":"absent"`, `"sliceUnread":[...]` and `"memfileMismatch":<n>` when there is something to say
  about memory, `"startQueued":<n>` when the start limit left wanted workers for a later run, and
  `"graced":<n>` when the idle grace keeps any.

**Nothing that names where an image lives leaves the host.** A failed build's reason and its
uploaded log are redacted (`SBX_REGISTRY` exactly, then URLs, registry hosts, IP addresses and
12-digit account ids). The full log stays on the host in `/srv/sbx/agent-logs/` (0700). The reason
leads with a code a client can branch on:

| Code            | Meaning                                                                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image_refused` | (step `image`) the light image check, run on every build, refused the image: its `/etc/hosts` is a symlink, for example. A missing `localhost` line only warns                                                                                  |
| `bound_refused` | (step `bound`) the build VMs' memory bound could not be set at `BUILD_VM_MEMORY_BOUND=required` ([below](#the-build-vms-memory-bound))                                                                                                          |
| `pull_failed`   | the image could not be pulled                                                                                                                                                                                                                   |
| `probe_failed`  | the built snapshot failed its probe                                                                                                                                                                                                             |
| `disk_floor`    | the host is below its disk floor                                                                                                                                                                                                                |
| `spec_refused`  | the spec was refused                                                                                                                                                                                                                            |
| `build_failed`  | the build failed                                                                                                                                                                                                                                |
| `leak_refused`  | (step `report`) the template record or manifest, which go byte for byte, names `SBX_REGISTRY`, so neither is sent. Name the image in the spec without its registry; `SBX_REGISTRY` supplies it at the pull                                      |
| `agent_error`   | the agent claimed the build but cannot carry on, with its step: `gate` (a gate record it could not fetch, or whose bytes do not match) or `report` (a report the control plane did not take, or no template record or manifest after the build) |

Text that reached the store before a redaction rule existed is removed offline with
`template-onboarding/redact-provenance.py` (its `--catalog-only` mode for a build's stored log;
[Redact](template-policy.md#redact)).

Known limits: a claimed build is not queued again if the agent dies mid-build (cancel it,
`POST /v1/templates/{id}/builds/{build}/cancel`, and create it again); and builds are not scheduled
across hosts.

## The build VMs' memory bound

`build-snapshot.sh` runs each build in its own delegated scope (`sbx-build-<pid>.scope` in
`sbx.slice`), and each build VM in its own cgroup there with `memory.max`, so a build's VMs can't
take memory from the host's running workers. `BUILD_VM_MEMORY_BOUND` in `host-agent.env` says what
happens where that bound can't be set. `setup.sh` writes `required` into each host bundle
(`SBX_BUILD_VM_MEMORY_BOUND`, default `required`;
[settings](settings.md#self-serve-templates-the-template-store-and-auto-install)):

- **`required`:** the build fails before any VM starts, reported `bound_refused` (step `bound`),
  with `build-snapshot.sh`'s reason (`BUILD_VM_MEMORY_BOUND=required, but ...`).
- **`auto`** (also what an empty or missing value means): such a VM runs unbounded, and the only
  sign is a `warning:` line in the build's log in `/srv/sbx/agent-logs/`.
- **`off`:** no bound is set.

Any other value is refused at start (exit 2).

- **The upgrade risk.** A build host that can't make the scope (cgroup v1, a systemd too old for a
  transient scope with `Delegate=`, a container host) fails every build once it has the new bundle,
  where before it built unbounded with a warning. Run the check first:
  `sudo /usr/local/libexec/sbx-host-agent.sh --check`. Its `build memory bound` lines say how the
  host is set (`ok` at `required`, `warn` otherwise) and whether it can bound its builds: cgroup v2
  with the memory controller, and a trial scope
  `systemd-run --scope --slice=sbx.slice -p Delegate=yes ... true`, the path a build takes. The
  line is `FAIL` at `required` when either is missing, or when the trial scope doesn't start within
  10 s (the probe's bound, with `timeout` on the `PATH`).
- **The check is not read-only for this line.** The trial scope needs root, and on a host with no
  worker yet it leaves an empty transient `sbx.slice`, which the first worker install takes over.
  Not run as root, the check skips the probe with a warning, never a `FAIL`, whatever the setting:
  `run --check as root to test the delegated scope`.
- **The check probes `sbx.slice`,** the default parent. A host that sets its own
  `BUILD_VM_PARENT_CGROUP` in `host-agent.env` (a host-local line) is checked for the default only.
- **The way out:** fix the host, or re-run `setup.sh` with `SBX_BUILD_VM_MEMORY_BOUND=auto` and
  re-install the host's bundle.

## The registry hash

With `SBX_REGISTRY` set, the inventory carries `registrySha256`, the SHA-256 of the lower-cased
registry host, never the host itself. The control plane uses it to recognize an image written with
that host as the deployment's own (`<default>`), and stores it without the host.

The hash is unsalted: anyone who can read the control plane's host state can test a guessed host
name against it offline, and many registry host names embed an account or tenant identifier. A
host that would rather not send it sets `SBX_AGENT_REPORT_REGISTRY=0` in `host-agent.env` (default
`1`; an empty value is the default too, so write `0` to turn it off; any other value is refused at
start, exit 2).

**The trade-off:** with `0`, the control plane no longer recognizes an image written with that
host's registry host. It refuses it, with the hint to write the image without its host. Images
written without the host are unaffected. Nothing else about `SBX_REGISTRY` changes: builds still
get `--registry`, and no build is claimed without its login. `host-agent.sh --check` says which way
the host is set (`registry hash: reported` or `not reported`). It is a host-local line that
`install-host.sh --host-agent` keeps.

## Activation: the agent runs the workers the control plane wants

A client takes a lease on a registered build (`POST /v1/templates/{id}/activate`, or
`mocactl sbx templates activate ID`), or a sandbox create on an inactive build takes one: it answers
`409 template_not_active` with `Retry-After`, and `mocactl` retries. A build is wanted running only
while a lease stands. The templates declared in `SBX_TEMPLATES_FILE` (`SH_SANDBOX_TEMPLATES`) are
not affected: their workers are the deployment's to run, they take no lease, and a create on one is
never gated.

- **The wanted state.** Each host's wanted state (`GET /v1/hosts/<id>/wanted`) lists, in `run`, the
  leased builds placed on it (at most `SBX_ACTIVE_LIMIT`), and in `stop`, the builds it holds with
  no lease and no live sandbox.
- **Applying it.** After each build poll, and every 15 s in `sbx-host-agent-wanted.service`
  (`host-agent.sh --wanted-only`: no claim, no build), the agent stops each `stop` worker whose unit
  is active. Then it starts each `run` worker whose `sbx-worker@<id>` unit is installed and not
  active. It reports each start, refusal and stop (`attached`, `refused`, `detached`) as
  provenance.
- **`active`** is the relay's attached record, never these reports. A refusal's `code` can say why
  a build placed on the host is `unavailable` ([below](#installing-a-registered-builds-worker-by-hand)).
- **A worker with a live sandbox is never in `stop`:** it drains first. Preemption may stop one, but
  only while it runs no command and holds no lease-mode VM, and its sandboxes keep their workspaces
  ([Priority and preemption](#priority-and-preemption)).
- **A lock** (`/srv/sbx/.activation.lock`) keeps the two units from starting or stopping workers at
  once; the one without it skips, saying so.
- **Under a host agent, install workers with `SBX_WORKER_AT_BOOT=0`**
  (`sudo SBX_WORKER_AT_BOOT=0 <checkout>/deploy/sbx/install-host.sh ...`): the unit is started once
  but not enabled for boot, so a reboot leaves starting workers to the wanted state. The agent
  starts and stops only the workers of host-built builds. A worker that serves only templates in
  `SBX_TEMPLATES_FILE` takes no lease and is never stopped, so the attach wait still applies to it.

### The long-poll wanted read

On the 15 s timer, an activation waits for the next run, up to a full interval. With
`SBX_AGENT_WANTED_WAIT_S` (1-25; default 0, the timer only) in `/etc/sbx/host-agent.env`, a
`--wanted-only` run keeps going after it applies the state:

- It sends a held read (`GET /v1/hosts/<id>/wanted?wait=<N>&since=<version>`). The control plane
  answers as soon as the wanted state changes (an activate, a release, a retire, a preemption, a
  lease or grace running out), or after N seconds.
- **The N seconds count from the request's arrival,** the control plane's reads included: it starts
  no re-read that the time left cannot cover, so the answer comes within N seconds however long a
  read takes under load.
- **Each held read logs one line** with its start, length and outcome
  (`{"agent":"wanted-round","start":…,"after":…,"outcome":"answer"|"time-up"|"failed","status":…}`).
  A `504` also logs an error line naming the Route's (or a proxy's) timeout, likely below the hold,
  and `SBX_AGENT_WANTED_WAIT_S`.
- It then reports its inventory and applies the state again, under the lock as before, so a build
  poll is never locked out by a held request.
- It does so for `SBX_AGENT_WANTED_LOOP_S` (30-240, default 210), then exits, and the timer starts
  the next run. A control plane that sends no `version`, or a held read that fails, ends the loop,
  and the timer takes over.
- It applies at most once a second, and logs each loop's start and end
  (`{"agent":"wanted-loop","event":"start"|"end",…}`), so an activation that lands between two
  runs, in the timer's gap, can be told from one the loop applied.
- The host still listens on nothing. `--check` says which mode the host runs.
- **Proxy timeouts must fit around the hold.** The control-plane Route's timeout (45 s,
  `haproxy.router.openshift.io/timeout`), like any proxy's on the way, must exceed the hold plus the
  reads, and stay below the agent's curl `--max-time 60`. A held read the router cuts first is a
  `504`, and the loop falls back to the timer.

### Host limits

A host whose last inventory is over 6 minutes old (three build polls) is left out of placement and
of `GET /v1/templates`' hosts until it reports again, so a stopped or removed agent takes no new
placement and no slot.

- **`SBX_ACTIVE_LIMIT`** is the most workers the host runs at once. Each pins its snapshot's guest
  memory whole from its start, with its standby VMs. With an agent that reports memory, the control
  plane also keeps new starts within the host's memory, so the limit is an upper bound, not a
  memory calculation. 0 (unset) places nothing on the host: an activation there is refused
  `409 no_active_slot`, naming the 0 limit. `setup.sh` writes it into each host bundle from
  `SBX_HOST_ACTIVE_LIMIT` (default 8), so set that one: a copied bundle replaces the value in
  `/etc/sbx/host-agent.env`. Every worker that stays running counts against it: the leased builds
  placed or running on the host (a running build stays on its host), and an unleased one still
  draining a live sandbox, until it stops.
- **`SBX_IDLE_LIMIT_S`** is the default lease length a client gets when it names none: the largest
  among the hosts that hold the build, clamped to 60-86400 s; else 3600 s. A lease is renewed by
  activating again.
- **The policy's `quota.active`** caps the builds one subject holds a lease on at once
  (`429 quota_exceeded`, `quota: active`). `GET /v1/quota` shows the use.

**Narrowing a host's limits without a login on it.** An admin may lower a host's
`SBX_ACTIVE_LIMIT` and `SBX_IDLE_LIMIT_S`, and turn its auto-install off, from the control plane,
for example during an incident:

- **It can only narrow.** The control plane places by the smaller of the host's value and the
  admin's, so a value above the host's own changes nothing, and `autoInstall` takes `false` only.
- **Nothing is sent to the host,** and nothing on it changes. Running workers keep running; a
  lowered limit takes no new placement past it.
- **It applies at once** and is kept in the template store (`hosts.json` beside `policy.json`)
  across restarts, so it needs `SH_PROVENANCE_DIR`.
- **Any admin may narrow.** Lifting a narrowing (raising it, or clearing it) needs an admin named
  in `SBX_ADMIN_SUBJECTS` or the installer token, which these routes accept as `/v1/policy` and
  `/v1/quota` do, so a narrowing set during an incident can be lifted with the identity provider
  down.

```bash
# CP: the control plane's URL; HDR: a 0600 file with an admin's "Authorization: Bearer <token>" line.
# What each host reported, its narrowing, and what placement uses:
curl -sS -H @"$HDR" "$CP/v1/hosts"
# At most one worker and 10-minute default leases on kvm-1; no auto-install there:
curl -sS -H @"$HDR" -X PUT -H 'Content-Type: application/json' \
  -d '{"activeLimit": 1, "idleLimitSeconds": 600, "autoInstall": false}' "$CP/v1/hosts/kvm-1/limits"
# The host's own limits again (a settings admin):
curl -sS -H @"$HDR" -X DELETE "$CP/v1/hosts/kvm-1/limits"
```

A `PUT` sets the whole narrowing as sent: a key left out is not narrowed. `mocactl sbx hosts`
marks a narrowed host and shows the narrowed values; `mocactl sbx admin settings` keeps
`host.<id>.activeLimit` as the host reported it and adds `host.<id>.limits`. Each change is a `host`
record on the `hosts` provenance stream
([the record kinds](template-policy.md#provenance-records-export-verify-and-redact)) and an audit
line (`host_limits_set`, `host_limits_cleared`). A control plane rolled back to a version before
this one ignores `hosts.json`: placement then uses each host's own limits again, and the file stays
for a later upgrade.

**A refused activation keeps no lease.** It is `409 template_unavailable` (no registered build, no
reporting host holds it, or `reason: memfile_mismatch`), or `409 no_active_slot` with `Retry-After`
(every host holding it is at its limit with leased builds, or `reason: memory`). Nothing leased is
evicted, except an idle personal worker giving way to a system-wide build
([Priority and preemption](#priority-and-preemption)). The activation check and the lease write run
one at a time, under a lock in the control plane's process: keep one control-plane process per
template store (the Deployment's one replica, the store's ReadWriteOnce volume).

## Memory-aware placement

Each inventory also reports the host's memory, and the control plane starts a new worker on a host
only if the host has the memory for it, whatever `SBX_ACTIVE_LIMIT` says. `SBX_ACTIVE_LIMIT` stays
the upper bound. The rule only holds back new starts; the one stop it can lead to is an idle
personal worker's, for a system-wide build.

- **What the agent reports** (the inventory's `memory` object):
  - `memTotalMib` and `memAvailableMib`, from `/proc/meminfo`;
  - `memPressureFull10`, the memory PSI line's **`full avg10`** from `/proc/pressure/memory` (the
    share of the last 10 s in which every non-idle task was stalled on memory, in percent);
  - the workers of held builds whose `sbx-worker@<id>` runs, and per running worker
    `vmCommittedMib`: its slice's `memory.stat` (`sbx.slice/sbx-<id>.slice`) anon + shmem + kernel.
    That is its VMs' memory the kernel cannot reclaim, never its page cache. A memory file is
    file-backed and mlocked, so the worker's cost counts it. **Keep `/srv/sbx` on a disk volume,
    never tmpfs:** a memory file on tmpfs is shmem, and would be counted twice;
  - `memFloorMib`, **the effective floor**, so the number placement uses is in the inventory and in
    `GET /v1/templates`' hosts block (`memory.floorMib`).
- **`SBX_MEM_FLOOR_MIB`**: the memory never placed into, a whole number of MiB. Unset, it is 10% of
  MemTotal, at least 4096 (a host of 256 GiB: 26214 MiB). Set a fixed amount on a host shared with
  other work.
- **`SBX_MEM_PRESSURE_LIMIT`** (default 10): while `full avg10` is above it, the host takes no new
  start; what it runs is kept. With **no `/proc/pressure`** (an older kernel, or `psi=0` at boot),
  the field is left out, which means **no brake**, never "no starts"; the agent's summary says
  `"psi":"absent"` once per run.
- Both live in `host-agent.env` (0600), never in argv. A bad value (a floor of 0, a leading zero, a
  limit that is not a number in (0, 100] with at most two decimals) is refused like the agent's
  other settings: exit 2, before any call.
- **A worker's cost** is its guest's RAM (the registered build's guest size, which registration
  checked against the manifest's `guest_ram_mb`) plus 128 MiB. A build with no recorded guest size
  counts as 4096 + 128. A host's headroom is
  `min(total − floor − used, available − floor − pending)`, where `used` is its running workers'
  cost, their VMs' committed memory, and the starts placed there but not running yet. The hosts
  block shows `usedMib` and `headroomMib`.
- **A stale host** (its last inventory over 60 s old: four missed 15 s reports) takes no new start
  (`brake: stale`). One under pressure shows `brake: pressure`.
- **The memory-file check.** For each build it holds, the agent checks that the snapshot's
  `memfile` is exactly `guest_ram_mb × 1 MiB` (from the manifest beside it). A worker pins that file
  whole, so a different size would make its cost wrong. A mismatch is an error line naming the
  build, a `"memfileMismatch":<n>` count in the summary, and the build in the inventory's
  `memfileMismatch`. The control plane never places it on that host (`409 template_unavailable`,
  `reason: memfile_mismatch`, when every holder reports it), and the agent refuses to start it
  (reported `refused`). Rebuild the snapshot.
- **A snapshot removed by hand.** Don't delete `$SBX_SRV/snapshots/<snapshot>` yourself: retire the
  build (`mocactl sbx templates retire ID --build B --wait`), and the agent deletes the snapshot and
  then its record. A snapshot directory deleted outside the agent (or a removal cut between the two
  deletes) leaves the record, so the build stays held and is counted as a memory-file mismatch: the
  agent's error line says `snapshot missing: build … (snapshot …)` and names the record, and its
  refusal says `snapshot missing`. Retire that build; its removal deletes the record. Then rebuild.
- **A slice it cannot read** (`memory.stat` missing, or with no `anon` line): that worker's VMs are
  left out of `vmCommittedMib`, never guessed, and the summary names it (`"sliceUnread":[...]`).
- **What a client sees.** An activation refused for memory is `409 no_active_slot` with
  `reason: memory` and the usual `Retry-After`; at the active limit it has no reason. A build
  waiting for memory reads `readiness: unavailable` with `readinessReason: memory`
  (`mocactl sbx templates show ID`), and `mocactl sbx hosts` shows each host's headroom, floor and
  brake.
- **With lease mode**, a lease VM's guest memory is in its worker's slice, so `vmCommittedMib`
  counts it. Lease reclaim acts on VMs and this floor on whole workers: on one host, set the floor
  at or above lease mode's reclaim target.
- **Version skew, both ways.** An agent that sends no `memory` is placed by `SBX_ACTIVE_LIMIT`
  alone. A control plane that ignores the field places by `SBX_ACTIVE_LIMIT` alone, and the agent
  still refuses to start a build whose memory file does not match. Upgrade either first; list both
  in the rollout.

## Cold-start pacing

Before it attaches to the relay, a worker reads and locks its whole snapshot memory file, and
workers that start together share the host's disk. So the agent starts at most
**`SBX_START_CONCURRENCY`** workers at once (default 4).

- **What it caps:** workers **starting** (started, not attached yet), not running ones; it is not
  `SBX_ACTIVE_LIMIT`. Each run starts at most `SBX_START_CONCURRENCY` less those still starting,
  oldest lease first, and leaves the rest for a later run (every 15 s); the summary counts them
  (`"startQueued":<n>`). A run never waits for a start to finish: `systemctl start` of the worker
  unit returns at once.
- **The setting:** a whole number, at least 1, in `host-agent.env` (0600), never in argv. **0 is
  refused** (exit 2, before any call), as is a leading zero or anything that is not a number.
- **Where "starting" comes from.** The control plane's wanted answer lists, in `starting`, the
  builds placed on this host whose worker the relay does not show attached. The limit is the
  agent's, so it holds with a control plane that sends no `starting` too: the agent then counts as
  starting the workers it started less than `SBX_START_WINDOW_S` ago (default 300) that are still
  running and wanted. Its starts are kept in `/srv/sbx/start-times` (0600).
- **A stuck start.** Either way, a start counts for `SBX_START_WINDOW_S` at most. A worker still not
  attached after that (a crash loop, a hang, a relay it cannot reach) is stuck: each run says so in
  an error line (`worker <id> started <n> s ago and is not attached`), and it no longer holds a
  start slot, so the line moves. Look at that worker's unit (`journalctl -u sbx-worker@<id>`). Keep
  `SBX_START_WINDOW_S` above the host's slowest start in a full wave, or a slow start is taken for a
  stuck one and one more start shares the disk.
- **What it bounds:** each start's wait, not the total. The disk sets the total, at any width.
  Measured on one KVM host whose snapshots sit on a general-purpose cloud block volume (about
  125 MB/s), with 4 GiB guests and the cache not warm: cold starts one at a time took 78 s on
  average (at most 120 s), a wave of four about 3-4 minutes, and with 28 started at once the last
  attached after more than twenty minutes. Raise the limit only on a faster disk.
- **What the agent reports:** `startConcurrency` and `startSeconds` in the inventory's limits.
  `startSeconds` is the mean of its last 10 cold starts, start to attach, to within the 15 s poll
  (kept in `/srv/sbx/start-seconds`, 0600); it is absent until a start is done. The hosts block of
  `GET /v1/templates` shows `start: {concurrency, seconds, starting, queued}` (`mocactl sbx hosts`).
- **What a client sees.** A build waiting for a start slot is `activating` with `queued: true` and
  its `queuePosition` (1-based, on its host). `409 template_not_active`'s Retry-After becomes
  `ceil(ceil(position / concurrency) × startSeconds)` once the host has measured a start, else 30 s.
  A queued activation can stay `activating` for a long time, so **a client polls readiness with a
  timeout sized for the host's whole start line**. `mocactl sbx templates activate --wait` sizes its
  default from it (`(ceil(position / concurrency) + 1) × startSeconds × 1.25`, at least 1800 s, at
  most 4 h; `--timeout` wins).
- **Measure cold starts with the page cache dropped** (`echo 3 > /proc/sys/vm/drop_caches`, or after
  a reboot). A start right after its build, or after a recent stop, reads its memory file from the
  cache and looks much faster than a cold one.
- **Placement keeps a build on the host already running its worker** (no start at all), whether or
  not that host reports its memory; a graced build leased again stays there too.
- **A wide activation starts in waves** of `SBX_START_CONCURRENCY`, each about one start time long
  (a slot frees when a worker attaches, or, with a control plane that sends no `starting`, after
  `SBX_START_WINDOW_S`). So 28 builds at the default take about seven waves, many minutes, and a
  client's first Retry-After is 30 s until the host has measured a start.

## The idle grace

A released worker can stay up for a while, so a template used again soon is warm (no memory-file
read at all).

- **The setting:** `SBX_IDLE_GRACE_S` in `host-agent.env` (0600), never in argv. **Default 0: off**:
  a build with no lease and no live sandbox is stopped at the next poll. A whole number of seconds,
  0 to 86400, no leading zero; anything else is refused (exit 2, before any call). The inventory
  reports it (`limits.idleGraceSeconds`). It is a host setting, not a client's choice.
- **When to use it:** set it long enough to cover the gaps between a workload's rounds on the same
  templates. Leave it off where each task's cold start is what you measure, or use `stopNow`
  (below).
- **What it does.** After a build's last lease ends (its release, or the lease running out), the
  control plane keeps it in the wanted answer's `run` until that end plus `SBX_IDLE_GRACE_S`, and
  lists it in `graced`. It is graced only if its worker runs on the host (as the agent reports it),
  has no live sandbox, and the host has room for it: a slot under `SBX_ACTIVE_LIMIT` beside the
  workers the host counts, and memory-aware placement's headroom. The agent never starts a graced
  build; it only keeps one running. A use within the grace finds the worker attached and gets a
  sandbox at once (first use takes a lease; no `409`).
- **A wanted build that needs the slot** (or the memory) **displaces** the graced worker that ends
  soonest: it goes to `stop`. That is the only stop of a worker nobody asked to stop, and only of
  one with no lease. At stop time the control plane checks again, under the activation lock, that
  it is still unleased: a lease taken in between keeps it running. The agent logs such a stop as
  `{"agent":"stopped","worker":"<id>","was":"graced"}`.
- **`stopNow`, to force a cold start:** `POST /v1/templates/{id}/deactivate {"stopNow": true}`
  (`mocactl sbx templates deactivate ID --stop-now`) releases the caller's lease and, if no lease
  remains, skips the grace: the worker is stopped at the next poll. On a build already in its grace
  it ends the grace (`released: 0`). The `deactivate` record carries `stopNow: true`. Use it for
  one-by-one comparisons, so each task still measures its cold start.
- **What you see.** The agent's summary line gains `"graced":<n>` when it keeps any. The hosts block
  of `GET /v1/templates` shows `idleGraceSeconds` and `graced` (a count) per host with a grace
  (`mocactl sbx hosts`). A graced build reads `deactivating` with `graced: true` and `gracedUntil`
  (epoch seconds; `mocactl sbx templates show ID` says "graced until ...").
- **What it costs.** A graced worker still pins its **whole memory file**. Memory-aware placement
  counts it in `memory.usedMib`, and it holds a slot of `SBX_ACTIVE_LIMIT` until a wanted build
  needs one. A host over its memory with graced workers lets the soonest-ending go first.
- **Order on rollout.** An agent without the setting reports no `idleGraceSeconds`, which the
  control plane takes as 0. A control plane that ignores the field sends no `graced` and stops
  released workers. Upgrade the control plane, then the agent, then set the value.

## Retired builds

Once a client retires a template or a build (`POST /v1/templates/{id}/retire`,
`DELETE /v1/templates/{id}/builds/{build}`, or `mocactl sbx templates retire`), each host holding it
gets it in its wanted state's `stop` and `remove`. That happens as soon as no live sandbox runs on
its worker. A worker whose sandbox ended less than 600 s ago
is in `stop` only until then, so the host still ships that sandbox's last egress events
(`retire --wait`'s default `--timeout`, 900 s, covers that window).

In the same run the agent stops the worker, runs `install-host.sh --uninstall <worker> --keep-shared`
(`SBX_INSTALL_HOST`), deletes the snapshot directory and its template record under `/srv/sbx`, and
reports `removed`. The template's provenance gains a `retire` record by `host:<id>`, and the build's
`heldBy` (`GET /v1/templates/{id}/builds/{build}`) no longer lists the host.

- It deletes only what its own template record names for that build id and worker, never a running
  worker's. A name no record matches is an `error` line and deletes nothing.
- The worker's workspace data stays for the janitor, as with any uninstall.
- `--keep-shared` removes the worker's own files only. Even the host's last worker leaves the shared
  units (`sbx-worker@.service`, `sbx.slice`), `moca-egress` and its credential injection in place,
  so a client's retire never undoes an operator's `--egress`. To remove them from a host with no
  worker left, run `install-host.sh --uninstall <that worker>` again without `--keep-shared`
  ([Uninstalling](runbook.md#12-uninstalling)).
- For an operator-installed worker, also re-run `setup.sh` without the worker's id in `SBX_WORKERS`
  to revoke its relay token ([Templates](runbook.md#5-adding-updating-and-removing-a-template)).
- `mocactl sbx templates retire ID --wait` returns once the worker has stopped and every holding
  host has removed it. A host that is down removes it at its next poll.

## Distribution copies: publish and copy

On a deployment whose hosts share a filesystem, a build is built and sealed on one host and copied
to the others, so a build can later move to another host without being rebuilt (host failover
design §5). It is off until a host's `host-agent.env` has an `SBX_SHARED=` line: the shared
directory, mounted on every host that takes part (the same storage on each; the path may differ),
on another filesystem than `/srv/sbx`. The agent refuses every run when `SBX_SHARED` is not an
existing directory, or is `SBX_SRV`, inside it or contains it. `--check` refuses it the same way
(its `settings` line fails), but prints no line for a valid `SBX_SHARED`, nor checks the worker
binary's `-probe-restore`.

With it set, the host's inventory says `limits.shared: true`, and its wanted state can list:

- `publish`, for a build this host built and holds that has no published copy yet;
- `copy`, for a build another host published, once the control plane assigns this host its copy;
- `unpublish`, for a retired build this host built and published.

Only the build poll, `sbx-host-agent.service` (`--once`, every 2 minutes), does them, after it
applies the wanted state and outside the activation lock, so a multi-GiB copy never holds off a
start, a stop or a removal. `sbx-host-agent-wanted.service` never does. They run under their own
lock, `/srv/sbx/.dist.lock`: a run that finds it held logs `skipped` and leaves the work to the next
poll.

**Publishing.** The agent finds the snapshot from its own template record of the build and worker
(the control plane sends no snapshot name), copies the sealed snapshot directory and the record to
`$SBX_SHARED/dist/.tmp/<host id>/`, syncs it and renames it to `$SBX_SHARED/dist/<snapshot>/`, so a
published copy is whole or absent. Beside the snapshot's files it holds `template-record.json` (the
record) and `template-record.name` (the record's file name). The agent then reports `published`
with the copy's size, and logs `published`. A directory already there with the same `manifest.json`
is reported again without a copy; one with another manifest is an error line, and nothing is
replaced. A failed publish is an error line: the next poll tries again. Each poll clears this
host's own leftover temp copies first, never another host's.

**Copying.** The control plane assigns a copy only to a host whose inventory is fresh and that has
room: its `diskFreeGb`, less its pending copies, less the
build's size in GiB (rounded up), less `SH_COPY_DISK_MARGIN_GB` (default 10), must be at least its
`diskFloorGb` (`SBX_DISK_FLOOR_GB`). Its pending copies are, in GiB, the registered builds
assigned to it that it does not hold yet and that will land on its disk once listed, now or after
their retry wait: no failure recorded, or a `copy_failed` or `hash_mismatch` that was not probed in
place; plus a `disk` failure once it is listed again, and those assigned to it earlier in the same
pass. A `refused` copy is never counted: the host refuses it again before any bytes move, so
counting it would keep every other copy off the host for good.
A `disk` failure is listed again only once its retry wait is over and the host has room for it by
the same rule. A copy never evicts anything. A host that does not fit gets
no copy, the control plane logs `copy not assigned: build <id> to host <host>: ...` with the
figures (the same line at most hourly), and the next wanted-state pass tries again, so a host that
frees space picks the copy up. Each host needs room for a local copy of every build it holds; the
shared filesystem, one copy of each published build.

The agent takes one copy a run (the others log `waiting`), and holds no bytes it has not
probe-restored:

1. A build it holds already is skipped. A snapshot directory already there with the published
   copy's manifest and no record (an operator's copy, say) is probed and verified in place rather
   than copied again, read-only: if that fails, the directory is left as it is, and the reported
   reason starts `probed in place, left as it is (remove <dir> for a fresh copy)`. Remove it to have
   the build copied afresh after the retry wait.
2. A worker binary (`SBX_WORKER_BIN`) without `-probe-restore` fails the copy before anything is
   copied: upgrade the host. Free disk less the copy's size below `SBX_DISK_FLOOR_GB` is `disk`,
   and ends the step (not checked for a snapshot probed in place, which copies nothing).
3. It writes `/srv/sbx/copying/<hex of the build id>`, so every inventory lists the build in
   `copying` until the copy is held or its failure reported: the control plane does not unpublish
   a copy while a host assigned it may be copying it.
4. It copies the published directory to `/srv/sbx/snapshots/.copy-<snapshot>`, and checks the
   manifest's hash and the record's against the build id, and the record's schema, snapshot and
   worker against the entry.
5. It runs `microvm-worker -probe-restore` on it, which verifies every file in full and restores
   one VM from it, runs `true` and destroys it. The probe runs in its own slice,
   `sbx.slice/sbx-probe.slice`, and under `/srv/sbx/jail/probe/`, so it never touches a live
   worker's jail, cgroup or egress binding; for that reason the worker id `probe` is reserved
   (`install-host.sh` refuses it).
6. It renames the directory to `/srv/sbx/snapshots/<snapshot>`, runs `-verify-snapshot` on it there
   (which seeds the workers' verify cache), and writes the template record last. Only then does the
   host hold the build, and its next inventory lists it. The agent logs `copied`.

The agent creates `/srv/sbx/snapshots/` and `/srv/sbx/templates/` when they are missing, as on a host
that has never built anything.

A failure removes what the copy left and is reported `copy_failed` with a code:

| Code            | What failed                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Retried             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `incompatible`  | the snapshot's instance type is not this host's, as a cloud metadata service reports it (probe exit 3), Firecracker refused the snapshot's load or its resume, or its `true` failed, twice in a row (probe exit 4, after an earlier 4 left `/srv/sbx/copy-probe-failed/<hex>`), or, with egress credentials on, the snapshot does not trust this host's egress CA (checked before the copy)                                                                    | never, on this host |
| `hash_mismatch` | the copy does not verify against the build id (a record that is not the build's, a bad record name, or `-verify-snapshot` under the final name), or the probe exited 2 (unusable: see below)                                                                                                                                                                                                                                                                   | with backoff        |
| `copy_failed`   | the copy itself, the template record that could not be written (the snapshot goes with it), the first probe exit 4, or the probe not able to run (exit 5: no jailer, Firecracker or `mkfs.ext4`, a `/dev/kvm` that does not open read-write, the restore's setup before the snapshot loads: its cgroup, jail, workspace image, jailer or API socket; a load Firecracker never answers (killed by the host); or the probe's 90 s deadline)                      | with backoff        |
| `refused`       | what this host refuses until it or the build changes, before the copy can land: a snapshot directory or template record name taken on this host, a worker binary with no `-probe-restore`, this host's install bounds (below), an egress CA the agent cannot read, or another instance type read from the DMI product name (probe exit 6), which is what a cloud host reads when its metadata service does not answer in time. Never counted as a pending copy | with backoff        |
| `disk`          | not enough free disk on this host above `SBX_DISK_FLOOR_GB` (listed again only once the copy fits by the control plane's rule)                                                                                                                                                                                                                                                                                                                                 | with backoff        |

A copy is retried 600 s after its first failure, and the wait doubles with each failure in a row,
to at most a day (1200 s after the second, 2400 s after the third), so a fault on the host that
fails every copy does not re-read the whole snapshot from the shared filesystem every 10 minutes.
The count starts again once the host holds the build. An `incompatible` build stays barred on that
host until an admin clears it ([Clearing a sticky `incompatible`](#clearing-a-sticky-incompatible)),
or a rebuild makes a new build, with new assignments.

Before any bytes move (and again on the copied record), the agent applies what its own install
would check for the build. A build that `SBX_AGENT_INSTALL_ONLY`, `SBX_AGENT_EGRESS=0` or
`SBX_AGENT_MAX_GUEST_MB` refuses on this host is `refused`, retried, as these settings can
change; a `refused` copy is never counted as pending disk. With egress credentials on (`install-host.sh --egress`), a snapshot whose
`egress_ca_sha256` is not this host's CA is `incompatible`: `install-host.sh` generates a CA per
host, so an egress build runs only on hosts that share the CA it was built against. Failover for
egress builds needs one egress CA across the deployment's hosts.

Probe exit 2 (unusable) is not always bad bytes: the reason, the probe's last line, says which.

- `the snapshot did not verify (above)`: a file does not match the manifest (or, in a hand run,
  there is no snapshot directory: the line above it says which). Nothing to do: the copy is taken
  again from the shared filesystem after the retry wait. If it keeps failing, the published copy
  itself is bad: retire the build and rebuild it.
- The worker's refusal of the VMM (`SH_VMM` not `firecracker`, `cloud-hypervisor` aside, which is
  exit 5) or of `SH_GUEST_RAM_MB` (read only for a snapshot whose manifest records no guest size):
  a setting in the host bundle's `worker-defaults.env`, which the probe runs with. Fix it there; the
  copy is retried after the retry wait.
- The workspace image check (the snapshot's workspace drive against its manifest): the build
  itself; a rebuild is the fix.
- A bad `SH_PARENT_CGROUP`: the agent always sets `sbx.slice/sbx-probe.slice`, so only a hand
  run hits it.
- A usage error: a flag the binary does not know prints Go's `flag provided but not defined: ...`
  and `Usage of microvm-worker:` with its flags; neither or both of `-verify-snapshot` and
  `-probe-restore`, or an extra argument, prints `usage: microvm-worker ...`. The agent always
  passes one directory, so only a hand run hits it, or a worker binary whose flags differ: check
  `SBX_WORKER_BIN`.

A held copy is a standby. Placement keeps each build on its owner, the host its ownership record
names (read with `SH_WORKER_TOKENS=1` only), else the host that built it; a copy's host runs the
build only once a move names it. Until
then it gets no worker token for the build (`403 this host does not own this build`).

**Unpublishing.** Once a build is retired and every host has removed its local copy
([Retired builds](#retired-builds)), the builder gets `unpublish`: the agent deletes
`$SBX_SHARED/dist/<snapshot>/`, after checking its record is the named build's, and reports
`unpublished`. It is not listed while a registered build shares the build id, or while a host
assigned the copy may be copying it: its last inventory, at most 360 s old, lists the build in
`copying`, or it has not reported in the 360 s since the control plane started. A host whose copy
ended `incompatible` is not waited for, nor is one silent longer (gone, or renamed).

**Seeing a copy's state.**

- The agent's journal (`journalctl -u sbx-host-agent`): `published`, `copied`, `copy_failed` (with
  its code and the probe's last line), `waiting`, `unpublished`, and error lines.
- On the copying host, `/srv/sbx/copying/<hex>` (holding the snapshot name) while a copy runs, and
  `/srv/sbx/copy-probe-failed/<hex>` after one probe exit 4.
- The control plane's log: `copy not assigned: ...` for a host that has no room.
- `GET /v1/templates/{id}/builds/{build}`'s `heldBy` lists each host that holds the build, a copy's
  included. The assignments and their failures are the control plane's own records, on no read
  route.

### Clearing a sticky `incompatible`

Once you have fixed the cause on the host (its egress CA, its kernel, firmware or instance type),
clear its mark for the build, rather than rebuild it (#1454):

```bash
mocactl sbx admin clear-copy default --build <build> --host kvm-b         # a preview
mocactl sbx admin clear-copy default --build <build> --host kvm-b --yes   # any admin
```

`DELETE /v1/templates/{id}/builds/{build}/copies/{host}/failure` (an admin, or the installer
bearer) drops that host's whole copy assignment. The next wanted pass assigns the copy again (the
disk rule judged afresh) and lists it, and the host copies and probes it as a new copy. It is no
crash or drain target, and gets no token for the build, until its probe passes and its inventory
lists the build. A `copy` provenance record on the template's stream; audited `copy_cleared`.
Refused `409 copy_refused`: `not_incompatible` (no such mark: the builder, a mark already cleared,
another failure), `build_retired` (retired or rejected), `held` (the host's inventory already lists
the build, so no copy would be assigned: remove that snapshot first). A store verified offline
needs `verify-provenance.py` of this release: an older one refuses the `copy` and `migration`
record kinds.

## Crash takeover

With distribution copies in place, a build can move off a host that is lost (host failover design
§6.4). It is off until the control plane runs with `SH_FAILOVER=1`. Then, when a host's agent stops
reporting and no relay holds a live worker of one of its builds, the control plane marks the build
orphaned, waits `T_fence`, and moves the build's ownership to another host that holds a verified
copy. That host's agent starts the worker, which attaches with the new owner epoch, and the next
Exec runs there against the same workspace. The old host, if it comes back, can no longer attach
its worker: its token's epoch is below the record's. A host whose agent keeps reporting but says
its shared root is `stale`, `unreachable` or `recovering` counts as lost too: it can no longer write
([Shared-root recovery](#shared-root-recovery)).

Only a store build on a host with `SBX_SHARED` moves. A declared template's worker that is not
migrated (a static relay token) stays on its host; the default template moves once it runs as
[replica builds](#the-default-template-as-replica-builds) and its old workers are
[migrated](#migrating-the-default-template). A worker that crashes on a healthy host is restarted
there by systemd: its agent keeps reporting, so the build is never orphaned.

**A moved egress build keeps its egress credentials** (API 1.68.0). The credential lookup admits a
store build's sandbox from the host its ownership record names, whichever host that is after a
crash takeover, a drain or a move; the host it moved from, the one that built it included, is
refused, and so is a host that only holds a copy. Before 1.68.0 only the building host was
admitted, so an egress sandbox that moved lost its credentials. It still needs one egress CA
across the hosts (item 3 below).

### Before you turn it on

1. **Every host shares the workspaces and holds the copies.** `SBX_SHARED` on every host's
   `host-agent.env`, the same storage on each ([Distribution copies](#distribution-copies-publish-and-copy)),
   and the builds copied: `GET /v1/templates/{id}/builds/{build}`'s `heldBy` lists more than one
   host. A build that only its own host holds has nowhere to go.
2. **A kernel whose CephFS client reads sparse files right.** Not Ubuntu 24.04's GA 6.8 kernel: use
   its HWE kernel (`linux-generic-hwe-24.04`, 7.0). The host checks this itself once per boot and
   refuses the root (`stale`, `sparse_read`) on a kernel that fails
   ([the sparse read probe](#shared-root-recovery)).
3. **One egress CA across the hosts**, for egress builds: a snapshot runs only where its egress CA
   is the host's, so a host with another CA never holds the copy.
4. **The CephFS session settings, on every host.** The agent can't read them: a KVM host has no
   Ceph CLI or keyring, and a kernel mount shows none of them. Read them once, off the KVM hosts,
   with an admin credential or one with `mon 'allow r'`:

   ```bash
   ceph fs get <fs> | grep -E 'session_(timeout|autoclose)'
   ceph config get mds mds_session_blocklist_on_timeout
   ```

   Then set them in each host's `host-agent.env` (default Ceph values shown):

   ```bash
   SBX_CEPH_SESSION_TIMEOUT_S=60
   SBX_CEPH_SESSION_AUTOCLOSE_S=300
   SBX_CEPH_BLOCKLIST_ON_TIMEOUT=1
   ```

   They are filesystem-wide settings, so every host has the same three. A host missing one keeps
   failover off for the whole deployment, `blocklist_on_timeout` false gives no failover at all
   (the safety argument rests on Ceph blocklisting a timed-out client), and so does a worker's
   `SH_EXEC_FSYNC_SECONDS` that is not below `session_timeout`.

5. **Upgraded workers, restarted, with their terms in their env files.** The agent reports the
   worker's terms from `microvm-worker -fence-times` on the binary on disk, with the host bundle's
   `worker-defaults.env` and each installed worker's `/etc/sbx/workers/<id>.env`: `selfFenceS`,
   `fsyncS`, `detectS`, `flushS` and `freezeS`. An older binary prints four, and the agent then
   logs a `fence terms: ...` error line and reports none (`incomplete`). A worker reads
   `SH_WORKER_SELF_FENCE_SECONDS`, `SH_EXEC_FSYNC_SECONDS` (unset: 60 and 30) and
   `SH_RELAY_LIVENESS` (unset: off, `detectS` 40) only from its `<id>.env`, so set them where that
   file is written from:
   - **Agent-installed workers:** in `/etc/sbx/host-agent/worker-defaults.env`.
     `install-host.sh --agent` checks each (a whole number of seconds from 1, no sign or leading
     zero; anything else fails the install) and writes it into each worker's `<id>.env`. The edit
     changes the file's sha256, so with `SBX_AGENT_INSTALL=1` the agent reinstalls each
     agent-installed worker, which restarts it: a running one once it is idle
     ([A changed `worker-defaults.env`](#a-changed-worker-defaultsenv)). `setup.sh` does not write
     the three lines, and `install-host.sh --host-agent` replaces the file with the bundle's: add
     them again after copying a new host bundle.
   - **Operator-installed workers:** in the worker bundle's `worker.env` before `install-host.sh`,
     which checks them the same way and writes them into `<id>.env`. A hand edit of `<id>.env`
     works until the next install, which rewrites the file from the bundle; restart the worker
     after one.

   A worker still running an older binary, or settings older than its `<id>.env`, is not what
   the report describes: the agent runs `-fence-times` with what is on disk at each inventory, not
   with what each worker started with. After upgrading `microvm-worker`, after editing an
   `<id>.env` by hand, and after an `install-host.sh --host-agent` run that added a start gate to
   running workers (it logs `start gate added to the shared worker sbx-worker@<id>`, which takes
   effect at the worker's next start), restart the workers before relying on failover.

6. **The shared-root recovery on every shared host**, from `install-host.sh --host-agent` at this
   release: the script, `sbx-shared-recover.path` enabled, and each shared worker's start-gate
   drop-in. `sudo /usr/local/libexec/sbx-host-agent.sh --check` prints the shared root's state, the
   mount config and whether every shared worker has its drop-in (a FAIL names the worker).
   - **A mount config.** Recovery remounts the root after a fence, so it needs the credential the
     agent does not have. Where an outside provisioner made the mount with its own script at
     `/usr/local/libexec/sbx-mount-ceph.sh` (root-owned, writable by no one else), recovery runs it
     as it is. Otherwise write `SBX_SHARED_FSTAB`: a root-owned, mode-0600 file in fstab format
     with exactly one `ceph` entry, whose mount point is the mount that holds `SBX_SHARED`, from
     the same values the mount was made with:

     ```bash
     sudo install -m 0600 -o root -g root /dev/null /etc/sbx/shared.fstab
     printf '%s:%s %s ceph name=%s,secret=%s,ms_mode=crc,noauto 0 0\n' \
       "$MON_ADDRS" "$SUBVOLUME_PATH" /srv/shared "$CEPHX_USER" "$(sudo cat /path/to/the/key)" |
       sudo tee /etc/sbx/shared.fstab >/dev/null
     echo 'SBX_SHARED_FSTAB=/etc/sbx/shared.fstab' | sudo tee -a /etc/sbx/host-agent.env
     ```

     Recovery mounts it with `mount -i -T /etc/sbx/shared.fstab -o noshare <mount point>`: `mount`
     reads the key from the file, so it is in no argv, environment, unit file or log, and the
     agent and the script read only the entry's source, mount point and type. `noauto` keeps the
     boot from mounting it twice. Without either, recovery cuts, stops and waits, then reports
     `unreachable` (`no_mount_config`), and the root stays down until you remount it by hand.

   - **An outside provisioner's mount script** should mount only when nothing is mounted (a
     `mountpoint -q` guard), or it races recovery. One that takes no arguments cannot be given
     `noshare`, so a mount that rejoined an old client fails the probe and is `stale`, and one
     that passes the key in `mount`'s arguments shows it in `/proc/<pid>/cmdline` while it runs.
     Ask its owner to mount with `mount -i -T` from a 0600 fstab file, with `noshare`, as above.
   - **`systemd-run --scope` must work on the host.** The agent runs each check in its own
     transient scope; without one every check fails with an error line and the gate never opens,
     so no shared worker starts (fail-closed).
   - **The stopped-worker watch, `sbx-shared-watch.service`.** `install-host.sh --host-agent`
     installs it with the recovery units and, when `host-agent.env` sets `SBX_SHARED`, enables and
     restarts it and waits up to 10 s for its first heartbeat (disabled otherwise). The agent
     reports its bound, the inventory's `fence.stopWatchS`, only while the unit is active and its
     heartbeat is at most 5 s old. A shared host that does not report it keeps failover off for the
     whole deployment (`incomplete`). `--check` prints `stopped-worker watch: ... active and its
heartbeat fresh`, or a FAIL that says why
     ([The stopped-worker watch](#the-stopped-worker-watch)).

7. **The upgrade order: the host bundle, then the control plane, and the relay before any
   `SH_RELAY_LIVENESS=1`.** Upgrade each shared host's bundle (worker, agent, shared-root script and
   units, together; then restart the workers, item 5) before the control plane.
   - **On each host, stop every shared worker, then start them all on the new binary.** Never roll
     one shared worker at a time on a shared host. A new worker's fence cuts the host's one shared
     mount, and an older worker beside it does not check the gate after its fsyncs: an fsync of the
     older one that spans the cut can return success, and its Exec is reported done with its data
     dropped. `install-host.sh` warns
     (`WARNING: sbx-worker@<id> on this host still run(s) another build than ...`) when it starts a shared worker beside another that runs an older build; it
     restarts nothing else, so stop and start the rest yourself:

     ```bash
     units=$(sudo grep -l '^SH_WORKSPACE_SHARED=1$' /etc/sbx/workers/*.env |
       sed 's#.*/\(.*\)\.env$#sbx-worker@\1.service#')
     sudo systemctl stop $units && sudo systemctl start $units
     ```

     The start runs only while the gate is open; the agent's next wanted run starts any it skipped.

     `install-host.sh` refuses a shared worker (`SBX_SHARED` set) on a host without the shared-root
     recovery (`sbx-shared-root.sh` and `sbx-shared-recover.path` and `.service`, which
     `install-host.sh --host-agent` installs): install the host agent first. A worker on a host
     that never ran the shared-root script (no `/run/sbx/shared/armed`) does not cut the mount at
     its fence, as before this release.

   - **Then the control plane, promptly.** A control plane upgraded first reads a report without
     `freezeS` as missing a term, so every build that would fail over is `stuck: incomplete` until
     every shared host reports it: no build moves, none moves early. While the control plane rolls,
     keep one replica or the sweep off (`SH_FAILOVER` unset): an older replica still waits 330 s,
     does not count a `stale` host as lost, and moves to a host whatever its shared root says. While
     the control plane is still older and the hosts are new, the wait stays 330 s and ignores
     `freezeS`: the freeze bound then holds only inside the 30 s margin, of which the freeze term
     uses 6 s. That is safe, with less margin than designed, so upgrade the control plane soon after
     the hosts.
   - **The relay before any `SH_RELAY_LIVENESS=1`.** Set it on a worker only once every relay runs
     this release: a worker that requires the frame refuses an older relay, re-dials and never
     serves through it.
   - **The drain and the watch (API 1.67.0) keep the same order.** The host bundle first, with
     `sbx-shared-watch.service` (item 6), and on each host every shared worker stopped, then all
     started on the new binary, as above. Then the control plane (the relay ships in the same image
     and does not change). A control plane upgraded first reads a shared host without
     `stopWatchS` as `incomplete`, so no build moves anywhere until every shared host reports it,
     and it holds every build of a draining host whose agent is older (`agent_too_old`). A new
     agent with an older worker fails a drain `worker_too_old` and stops nothing; a new worker with
     an older agent is never asked.

8. **Every relay at this release, then `SH_FAILOVER=1` on the relay, then on the control plane.**
   Upgrade the relay to this release first: only it drops a checked session whose live writes stop
   landing (the `attach for <id> closed: ...` line under [Reading the logs](#reading-the-logs)),
   which is what makes a lapsed marker mean the old worker stopped. The control plane
   checks it per build: a build whose record shows no live write from such a relay since the
   record was written stays at `relay_too_old` and waits for its own host; once its worker has
   attached through an upgraded relay, a later loss of its host can move it. Both
   `SH_FAILOVER`s need `SH_WORKER_TOKENS=1`. The relay's turns on the epoch check, and must be on
   before every store worker re-attaches with a checked token (its
   [configuration entry](../../reference/configuration.md#sandbox-relay)); the control plane's
   turns on the sweep. `setup.sh` does not write either yet: set them on the
   Deployments by hand. `SH_FAILOVER_MARGIN_SECONDS` (default 30) and `SH_OWNER_LIVE_SECONDS`
   (default 90, at least 90) stay at their defaults unless you have a reason.
9. **The control plane's and the relay's clocks agree, well within 30 s.** A host's last inventory
   time is the clock of the replica that received it, and another replica's sweep compares it with
   its own. A build's live marker (`liveAt`) is the relay's clock, and the sweep compares it with
   the control plane's: the relay drops a session whose live writes stop landing after 60 s, and a
   marker holds off a move for `SH_OWNER_LIVE_SECONDS` (90 s), so a relay clock more than 30 s
   behind the control plane's lets a build be marked and moved while the relay still holds its
   worker.
10. **No would-be target is `incompatible` for the build.** A move goes only to a host that holds a
    verified copy, and a copy that ended `incompatible` on a host (its probe failed twice in a row,
    or its instance type or egress CA is not the host's:
    [Distribution copies](#distribution-copies-publish-and-copy)) is never retried there. That host
    is no target for that build, so a build whose other hosts are all `incompatible` waits at
    `no_failover_target`. Once the cause is fixed on a host, clear its mark
    (`mocactl sbx admin clear-copy ID --build BUILD --host HOST --yes`,
    [Clearing a sticky `incompatible`](#clearing-a-sticky-incompatible)): the host copies and probes
    the build afresh, and is a target once the probe passes. A rebuild also clears it, as a new
    build with new assignments.

**A host that keeps CephFS but loses both the relay and the control plane** is the partition the
earlier release warned about. Two ways it could write after the move are now closed:

- **The kernel's writeback after a timed-out `syncfs`.** A fence whose pool close or `syncfs`
  times out (or fails) now ends in a forced unmount of the shared root (the cut, exit 76), which
  aborts the client's requests and discards its dirty pages. A live run saw 64 MiB of dirty pages
  discarded and none of them land in the 180 s after the network healed.
- **A host that froze and thaws into the partition.** A worker that finds it was frozen (its 1 s
  ticker more than 5 s late) fences at once, with no flush, and `T_fence` counts the 6 s.

What remains:

- **A narrowed warning: bytes already in TCP.** Writes the kernel had handed to TCP before the cut
  could still reach an OSD if the host's path to the OSDs stalled while its path to the MDS held,
  for longer than `T_fence`, and then healed within TCP's retransmission horizon. That was not
  seen, and nothing in `T_fence` covers it. If your storage network can lose the OSDs while it
  keeps the MDS for minutes, do not rely on `SH_FAILOVER` there.
- **A shared worker stopped from outside is killed, and the host's mount cut under it.** A
  `kill -STOP`, a debugger (`gdb -p`, `strace -p`, `gcore`) or a frozen cgroup used to leave its VMs
  writing through a live Ceph session while the worker could not fence. Since this release the
  host's stopped-worker watch kills such a worker after `SBX_SHARED_STOPPED_S` (10 s) and cuts the
  shared mount ([The stopped-worker watch](#the-stopped-worker-watch)), so a legitimate trace of a
  shared worker costs the whole host's shared workers. To stop a shared worker, stop its unit. A
  hypervisor pause the host's own clock does not count is not seen either; the KVM hosts are bare
  metal.

**With the relay's `SH_FAILOVER=1`, a Redis stall over 60 s ends checked attaches**, even with the
control plane's failover off: the relay closes every checked session whose live writes stop
landing, their in-flight Execs fail, and if Redis is still gone about 60 s later
(`SH_WORKER_SELF_FENCE_SECONDS`) the shared workers fence and restart. That is the safe direction,
since a Redis outage already breaks presence and attaches, but plan Redis failovers with it in
mind.

### How the control plane decides

A sweep runs every 15 s on each control-plane replica. A build is **orphaned** when its owner (the
host its ownership record names) last reported `limits.shared`, that host's last inventory is over
60 s old, and no relay's live marker on the record is fresher than `SH_OWNER_LIVE_SECONDS`. The
first sweep that sees it writes `orphanAt` on the record, and the wait runs from there. Until 60 s
after a control-plane process starts, no host reads as silent: after an outage every stored time is
old because nobody was listening. A mark set before the start is kept through that grace and
answered: its wait, or stuck with a fence refusal or `relay_too_old`. A draining host that keeps
reporting is never orphaned ([Maintenance drain](#maintenance-drain)), and a silent one's drain
neither shortens nor cancels the wait. A host whose fresh report
says its `sharedRoot` is `stale`, `unreachable` or (API 1.69.0) `recovering` is lost just the same,
without the 60 s of silence (the line says `reports its shared root stale`), and waits the same
full `T_fence`: the report starts the wait, it does not shorten it. `unknown` counts only through
silence. Which report counts is the later of the stored one and the replica's in-memory one. A
re-attach clears the mark, and so does a report that is neither silent nor `stale`, `unreachable`
or `recovering`; a report that still says one of those keeps it, so a host whose remount keeps
failing, and alternates `unreachable` and `recovering`, has its builds moved at the end of the wait.

**A recovery that succeeds should end inside `T_fence`.** Its steps are bounded by the lock
(`SBX_SHARED_PROBE_S` plus 10, 20 s), the cut (`SBX_SHARED_CUT_S`, 30), the writers' stop
(`SBX_SHARED_STALE_S`, 60), the wait for the watch's cuts (`SBX_SHARED_CUT_S`, 30), the detach (30),
the remount (`SBX_SHARED_MOUNT_S`, 120) and the probe (`SBX_SHARED_PROBE_S`, 10): at most 300 s at
the defaults, inside the default `T_fence` of 336 s, so the gate opens again before any move. Raised
toward their limits (`SBX_SHARED_STALE_S` up to 600), the sum can pass `T_fence`, and a host whose
recovery would have succeeded has its builds moved all the same: safe, since the recovery cuts the
mount first, but not needed. Keep the sum below `T_fence` (`mocactl sbx admin failover` prints it).

`T_fence` is computed from every host's last `fence` report, kept in the Redis hash
`sbx:host-fence` across control-plane restarts, the lost host's own included:

    T_fence = max(T_ceph + max freezeS,
                  max detectS + max fsyncS + max selfFenceS + max(max flushS, max stopWatchS)) + margin
    T_ceph  = max sessionAutocloseS

At the defaults that is max(300 + 6, 40 + 30 + 60 + max(60, 20)) + 30 = 336 s. With a Ceph side of 60 s (the
target, once a frozen-client run allows `session_timeout`) it is max(66, 190) + 30 = 220 s, and 195 s
with `SH_RELAY_LIVENESS=1` on every worker (`detectS` 15). At the default, the liveness frame
shortens nothing: the Ceph side dominates. `fsyncS` is in the workers' side because a worker's
self-fence timer starts only once its in-flight Execs' fsync has ended; `freezeS` is on the Ceph
side because a worker frozen before the partition fences at most that long after its thaw.
`stopWatchS` is the stopped-worker watch's bound, `SBX_SHARED_STOPPED_S` + 10 (20 s at the default,
40 at most): it stands beside `flushS`, since a worker stopped from outside is fenced by the watch
instead of its own flush, so it changes no number at any allowed setting.

Once `orphanAt` plus `T_fence` has passed, the build moves to a host other than the owner that has
reported in the last 60 s, reports `limits.shared` with a `fence` block and its `sharedRoot` `ok`,
holds the build, and built it or was assigned its copy (never one that found it `incompatible`):
the fewest of the build's sibling replicas owned first
([Moves keep replicas apart](#moves-keep-replicas-apart-when-they-can)), then the fewest running
workers, then the host id. Builds that share a worker move together and are ranked alike, and the
builds of one sweep tick are decided in turn, each counting the moves decided before it, so two
replicas lost together go to two hosts when two qualify. The move lands only if the record still has the same epoch and the same
`orphanAt`, and no fresh live marker: a worker that came back meanwhile cancels it.

A build that cannot move stays orphaned, with a reason:

| Reason                      | Means                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `no_report`                 | no host has a stored report with `limits.shared`                                                                                                                                                                                                                                                                   |
| `incomplete`                | a shared host's last report lacks the `fence` block or a term of it (unset `SBX_CEPH_*`, a worker term the agent could not read, a `stopWatchS` left out because the stopped-worker watch is not running or its heartbeat is stale), or a stored record is malformed                                               |
| `blocklist_off`             | a host reports `SBX_CEPH_BLOCKLIST_ON_TIMEOUT=0`                                                                                                                                                                                                                                                                   |
| `fsync_not_below_timeout`   | a host's `fsyncS` is not below its `sessionTimeoutS`                                                                                                                                                                                                                                                               |
| `relay_too_old`             | no live write from a relay at this release (one with the live-lost drop) since the record was written: an older relay attached it last, or none has since a move, a heal or the upgrade. Most likely an un-upgraded relay: upgrade it first. The build waits for its own host, whose return clears the orphan mark |
| `target_shared_root_not_ok` | every fresh host holding a verified copy reports its shared root other than `ok` (stale, unreachable, recovering or unknown). Recover that host's shared root ([Shared-root recovery](#shared-root-recovery)); the move follows at the next sweep once one reports `ok`                                            |
| `no_failover_target`        | no other fresh shared host holds a verified copy (of every build that shares its worker: they move together)                                                                                                                                                                                                       |

A host with no stored report at all, or a malformed one, is unknown: its builds get no decision,
and it is never read as silent.

One host can block every move: the fence is computed over every host's last report, so a shared
host missing a term, reporting the blocklist off or an `fsyncS` not below its `sessionTimeoutS`
holds every orphaned build at that reason. The sweep's `cannot fail over: <reason>` line names the
reason, not the host. A malformed record is named in `host fence record malformed: <hosts>`; for
the other reasons, read the stored reports and find the host whose record lacks a term or breaks a
rule, then its agent's `fence terms: ...` error lines (both units report them:
`journalctl -u sbx-host-agent -u sbx-host-agent-wanted`):

```bash
kubectl -n "$NS" exec redis-0 -c redis -- redis-cli HGETALL sbx:host-fence |
  paste - - | jq -rR 'split("\t") | .[0] as $h | (.[1] | fromjson) as $r
    | select($r.shared or $r.fence) | ($r.fence // {}) as $f
    | select(([$f.sessionTimeoutS, $f.sessionAutocloseS, $f.blocklistOnTimeout, $f.selfFenceS,
        $f.fsyncS, $f.detectS, $f.flushS, $f.freezeS, $f.stopWatchS] | any(. == null)) or $f.blocklistOnTimeout == false
        or $f.fsyncS >= $f.sessionTimeoutS) | "\($h) \($r.fence // "no fence block")"'
```

### Shared-root recovery

A shared worker's fence ends in one of two exits (journal: `journalctl -u sbx-worker@<id>`):

- **Exit 75: the relay was lost and the flush finished.** It killed its VMs, closed the pool and
  ran `syncfs` of the shared root, both within 30 s and with storage healthy, and logs
  `self-fence: flushed; exiting 75`. systemd restarts it after 5 s, as for any failure.
- **Exit 76: storage in doubt.** A probe or an Exec's fsync failed or timed out, a flush step did,
  or the worker found it was frozen (`self-fence: frozen: no tick for <gap>, above the 6s bound`, which skips the flush). It
  removes `/run/sbx/shared/ok`, so no other shared worker on the host starts or reports an Exec
  done; force-unmounts the shared root (`forced unmount of <point>: busy; the abort was sent` is
  the usual answer, and expected: files are open, but the abort has run); files
  `/run/sbx/shared/recover-<id>`; and exits 76 (`self-fence: exiting 76`). systemd does not restart
  a 76.

One mount serves every worker on the host, so a 76 takes the host's other shared workers down too:
their Execs in flight fail as in a relay drop, and recovery stops them. A clean 75 never cuts.

**The agent's check probes an open gate too.** Every wanted run's check writes, fsyncs and reads
back its probe file under `SBX_SHARED` when the root is mounted, an open (`ok`) gate included, so a storage loss no worker's fence
reports is found as well: no shared worker running, one stuck in D state on the dead mount, or one
stopped in the middle of its fence. A failed probe on `ok` is logged once
(`... once; checked again before the gate closes`); one still failing `SBX_SHARED_PROBE_FAIL_S`
(20 s) later, at the next check, closes the gate, reports the root `unreachable` (`probe_failed`),
so the host reads lost and its builds move, and asks for the recovery below, which cuts the mount
(freeing a call stuck on it) and remounts. A worker that a signal stops in the middle of its fence
now waits for the fence's own exit (`stopped during a self-fence; waiting for the fence's exit`).
Found at the failover release gate (2026-12-28): before this, a host that lost its storage while
its worker's fence was cut short reported `ok` for good, and its builds never moved.

**The recovery.** The request starts `sbx-shared-recover.service`
(`journalctl -u sbx-shared-recover -o cat`, one `{"sharedRoot":<step>,...}` line per step), which
runs `sbx-shared-root.sh recover` in the host's mount namespace: close the gate (`recovering`),
`umount -f` the shared mount, stop every shared worker, wait up to `SBX_SHARED_STALE_S` (60 s; at
least 45, above the worker unit's 30 s stop timeout) for their cgroups to empty (a cut that failed is
reported `stale`, `cut_failed`, only after this wait), `umount -l` what is left of the old mount, mount it afresh (the provisioner's
script, else `SBX_SHARED_FSTAB` with `noshare`; a mount already back is accepted only by the
probe), write, fsync and read back a probe file, and open the gate (`ok`). It starts no worker: the
agent's next wanted run, at most 15 s later, starts the ones the wanted state lists. Each step is
bounded, and a step stuck on the dead mount is abandoned, never waited on.

**The gate.** Each shared worker's unit has the drop-in
`/etc/systemd/system/sbx-worker@<id>.service.d/shared.conf`:

```ini
[Service]
ExecCondition=/usr/bin/test -e /run/sbx/shared/ok
RestartPreventExitStatus=76
```

No start runs while `ok` is absent, systemd's restart, the agent's start or yours: the unit stays
inactive (`systemctl show -p ConditionResult sbx-worker@<id>` says `no`). The agent starts no
shared worker while the state is not `ok`, and says so once per state:
`{"agent":"held","workers":[...],"sharedRoot":{...},"gate":"<state>",...}`. Before each inventory
the agent runs `sbx-shared-root.sh check` (in a transient `sbx-shared-check-*.scope`): it opens the
gate on a root that is mounted and passes the probe (after a boot, or a root you fixed by hand),
never while a recovery request waits or appears during its probe. With no shared worker left, it
asks for a recovery (`recover-agent-check`) at once when the root is mounted and fails its probe,
with or without a mount config (the recovery's cut comes first; with no config it then reports
`unreachable`, `no_mount_config`), and at most once per `SBX_SHARED_RETRY_S` when the root is gone
and there is a mount config. The
inventory carries the state as `sharedRoot`.

**The states.** The files in `/run/sbx/shared/` hold `{since, reason}`; the script reads its
settings from the agent's env file, so run it by hand with that file loaded:

```bash
sudo sh -c 'set -a; . /etc/sbx/host-agent.env; exec /usr/local/libexec/sbx-shared-root.sh status'
```

`check` in place of `status` runs a check at once; the agent's next wanted run (at most 15 s) runs
one anyway.

| State         | Means                                                                   | What to do                                                                                                                                                                                            |
| ------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`          | the gate is open: the root was mounted and probed                       | nothing                                                                                                                                                                                               |
| `recovering`  | a recovery is running                                                   | wait: it is bounded (15 minutes at the bounds' maxima); a check counts one older than that as `stale`, `recovery_stuck`                                                                               |
| `unreachable` | the root is not mounted, does not write, or recovery could not mount it | read the reason. `no_mount_config`: no provisioner's script and no `SBX_SHARED_FSTAB`; remount by hand, then run `check`. `mount_failed`, `mount_refused`, `bad_setting`: fix the cause, then `check` |
| `stale`       | a process the cut did not free, or a fresh mount that fails its probe   | **reboot the host.** Nothing else clears it: it is kept until `/run` is cleared                                                                                                                       |
| `unknown`     | no state yet (before the first check), or a status that failed          | the next wanted run's check decides                                                                                                                                                                   |

`stale`'s reasons: `processes_left: <units>` (a worker or its VMs outlived the wait), `cut_failed`,
`detach_failed`, `probe_failed`, `recovery_stuck` and `sparse_read` (below). The control plane counts a `stale`,
`unreachable` or `recovering` host as lost: its builds move after `T_fence`, and the host is no move target until
it reports `ok`. A live run on the deployment's kernel showed `umount -f` freeing calls stuck in D
state, so `stale` should be rare; when it comes, the host can't write to the shared root until it
is rebooted, and nothing is lost by rebooting it: its builds have moved or will.

**The sparse read probe (`sparse_read`).** Once per boot, before the gate first opens (and on a
gate already open when the agent was upgraded), the check and the recovery write 8 KiB at the start
of a 4 MiB object of a file under `SBX_SHARED`, leave the rest of it a hole, fsync it, drop its
pages from the page cache and read it back. A kernel CephFS client with the netfs short-read bug
returns other bytes there, though the stored data is right: Ubuntu 24.04's GA 6.8 kernel does
(6.8.0-155, [Launchpad #2144592](https://bugs.launchpad.net/bugs/2144592)); its 7.0 HWE kernel
(`linux-generic-hwe-24.04`) does not. On such a kernel a guest reading its `workspace.img` sees a
broken filesystem and can write the damage back, so the root goes `stale` with the reason
`sparse_read: ... Upgrade the kernel and reboot`, and no shared worker starts there. With no state file and no shared worker running, it goes `stale` at once. With the gate open or
a shared worker still running, the mount is live: the check closes the gate (`unreachable`, the same
reason) and asks for a recovery, which cuts the mount and stops the writers like any other, and its
own probe then ends it `stale`, so a `stale` host never still writes to the shared root. Upgrade the
kernel and reboot; the probe runs again at the next boot. A pass is recorded in
`/run/sbx/shared/.sparse-ok` until the next reboot. A probe that does not finish (a step that
failed, or no answer within `SBX_SHARED_PROBE_S`) changes nothing and is tried again at the next
check. The release gate found the bug (host failover design §9.7, rossoctl/moca#1470).

**When the gate stays shut:**

- **A recovery request nobody consumes.** `sbx-shared-recover.path` that hit its start limit
  leaves `recover-*` files waiting, and a check never opens the gate while one waits (fail-closed):
  `systemctl status sbx-shared-recover.path` shows it. Clear it with
  `sudo systemctl reset-failed sbx-shared-recover.path sbx-shared-recover.service`, then
  `sudo systemctl start sbx-shared-recover.path`; the waiting request then fires. Until then the
  host can read lost with no cut behind it: `check` reports `unreachable` before it files its
  request, so the control plane may move the host's builds while no `umount -f` has run. Clear the
  start limit before anything else when a host reads `unreachable` and no recovery is logged.
- **A worker unit in `start-limit-hit`.** systemd counts a start skipped by the gate against
  `StartLimitBurst` (5 in 300 s), since it tests the limit before `ExecCondition=`. A worker whose
  restarts met a closed gate several times stays failed after the gate opens:
  `sudo systemctl reset-failed sbx-worker@<id>`, and the next wanted run starts it.
- **A stuck check scope.** A check whose probe is stuck on a dead mount stays in its
  `sbx-shared-check-*.scope`, and the agent skips every check while one is active (one error line
  names it). `umount -l` of the root alone does not free it: the probe still holds the old
  superblock, so the scope stays and every check is skipped. Let recovery run, or reboot.
- **No `systemd-run --scope`.** Every check fails with an error line, and the gate never opens.
- **A host agent uninstalled.** `--uninstall-host-agent` leaves the shared workers' drop-ins in
  place. After a reboot nothing writes `ok`, so those workers stay stopped until the host agent is
  installed again (fail-closed). Uninstall the workers first if the host leaves the deployment.

**A false freeze.** A host so starved that a worker's ticker misses more than 5 s (heavy swapping,
a long kernel stall) fences as if frozen. That costs availability, not safety, but host-wide: the
cut takes every shared worker on the host down, and recovery brings them back.

### The stopped-worker watch

A shared worker stopped from outside can't fence itself: a `kill -STOP`, a debugger attached to it
(`gdb -p`, `strace -p`, `gcore`) or a frozen cgroup (`systemctl freeze`) leaves its VMs running and
writing through the host's live Ceph session. `sbx-shared-watch.service` (`sbx-shared-root.sh
watch`, in the host's mount namespace) covers it. Once a second it reads, for each shared worker,
the state of every process in its unit cgroup (`sbx.slice/sbx-<id>.slice/sbx-worker@<id>.service`:
`T` or `t` in `/proc/<pid>/stat`) and the `frozen` flag of that cgroup and of its slice. It reads
only `/proc` and cgroup files, never the mount. A worker that reads stopped at every pass for
`SBX_SHARED_STOPPED_S` (in `host-agent.env`: 2 to 30, default 10, timed by `/proc/uptime`) is fenced
from outside, on a host whose gate is armed (`/run/sbx/shared/armed`), in the order of a worker's
own fence:

1. `ok` is removed, so the gate closes;
2. each `pool-N` VM cgroup of its slice, then its unit cgroup, gets `cgroup.kill`, which reaches a
   stopped or traced process, so it never resumes into a cut mount;
3. `umount -f` of the shared mount starts in the background (the cut), never waited for;
4. `recover-watch-<id>` is filed with the cut's pid, and the recovery runs as after a 76: it waits
   for that cut, stops the writers, remounts, probes and opens the gate.

It acts once per stop, whatever a recovery is doing, and takes no lock. One
`{"sharedWatch":<step>,...}` line per step (`journalctl -u sbx-shared-watch -o cat`): `start`
(`stoppedS`, `boundS`), `stopped` (`worker`, `how`: `T`, `t` or `frozen`, `forS`), `gate_closed`,
`killed` (`cgroups`, and `failed` when a kill could not be written: the recovery's stop of the unit
follows), `cut` (`point`, `pid`) and `request`. On an unarmed host it says `unarmed` once per stop
and touches nothing: no gated shared worker can run there. A shorter stop is left to the worker's
own freeze watch, which fences when the worker continues after a gap above 5 s. systemd's stop
(`SIGTERM`) and a drain (no signal) never read stopped.

**Its bound joins the takeover wait.** At the end of every pass the watch writes its heartbeat,
`/run/sbx/shared/watch.beat` (`{"at":<epoch s>,"stopWatchS":<bound>}`). The agent reports the bound
as the inventory's `fence.stopWatchS` only while the unit is active and the heartbeat is at most 5 s
old by the host's clock. A unit that is not active is left out silently; one that runs with a stale,
missing or unparsable heartbeat is left out with a `fence terms: sbx-shared-watch.service is active
but its heartbeat ...` error line. Either way the control plane reads the host's fence as
`incomplete`, and no build moves anywhere. The bound is `SBX_SHARED_STOPPED_S` + 2 × 5 s, 20 s at
the default and 40 at most (`T_watch`): a stop is first seen up to a pass late, and a pass may take
up to the heartbeat's 5 s. `T_fence` takes the larger of it and `flushS` (60 s), so no number
changes. Two limits:

- **The bound has no slack for slow passes.** A pass slower than the heartbeat's 5 s can act past
  `T_watch`, and shows only as a stale heartbeat at the next inventory, which then turns failover
  off. The wait still holds for a watch that cuts within `flushS` of the stop.
- **A wedged watch fails closed only at the next inventory.** The heartbeat proves a pass completed
  at the moment of the report. A watch that wedges just after an inventory is caught at the next
  one; a worker stopped in that window, on a host whose agent then goes silent too, is a double
  fault the wait does not cover.

**The unit.** `Restart=always` with `RestartSec=5` (above the heartbeat's window, so a crash loop
never reads fresh), and `StartLimitIntervalSec=0`, so systemd never gives up on it; an exit 0 (no
`SBX_SHARED`, the feature off) is not restarted. It has no namespace options, on purpose: its cut
must reach the host's mount namespace, as recovery's does. Check it with
`sudo /usr/local/libexec/sbx-host-agent.sh --check` (the `stopped-worker watch:` line) or
`systemctl status sbx-shared-watch`.

**What it costs:**

- **It watches only workers whose id is a shell name.** It reads the shared workers as the recovery
  does: an env file `workers/<id>.env` whose id starts with a letter or `_` and holds only letters,
  digits and `_`. Token-admitted workers are always `sbx_...`, so this touches only an
  operator-named static shared worker whose id starts with a digit, which the agent otherwise
  accepts: neither the watch nor the recovery acts on it. Start such a worker's id with a letter.
- **A legitimate trace of a shared worker is killed.** `gdb -p`, `gcore`, a CRIU checkpoint or
  anything else that holds the worker stopped for `SBX_SHARED_STOPPED_S` (10 s at the default) ends
  in the kill and the cut. There is no exemption: don't trace a shared worker in place.
- **A false stop costs the whole host.** The cut takes every shared worker on the host down, as a
  false freeze does, and recovery brings them back. A larger `SBX_SHARED_STOPPED_S` tolerates a
  longer stop, and its `T_watch` stays below `flushS` at every allowed value.

### What a user sees

While a build waits, an activity token mint (an `exec`'s; a mint for `sbx get`, `env` or `rm` is
not refused), a sandbox or session create and a template activation answer
`503 host_unavailable` with Retry-After, ahead of every other answer about the worker, and take no
lease. The body carries `until` (epoch seconds, when another host is due to take the build over)
or `stuck` (one of the reasons above). `mocactl sbx exec` waits on it within its usual 10 minutes,
printing `the sandbox's host is unavailable; another host is due to take it over at <time>`; once
that time has passed, `the sandbox's host is unavailable; its takeover by another host, due at
<time>, is overdue` (the move lands at the next sweep); or
`..., and no other host can take it over yet: <why>`. The build's readiness reads `unavailable`
with `readinessReason: host_unavailable` and `takeoverAt` or `takeoverStuck`; until the sweep's
first tick after a control-plane start (up to 15 s) it may not show yet, while a mint, a create
or an activation already answers it, whatever presence says.

A lease open on the lost host ends `host_moved` when the new host's worker starts, and the session
is told: `[sandbox] the sandbox's host went away (host_moved, HH:MM); it now runs on another host.
/tmp, installs outside /workspace and background processes are gone. Files are kept as of the
session's last end.` The guest's state is gone. Per-Exec writes are kept up
to the last Exec reported done; a lease's writes since its last end may be lost, even a file the
guest `sync`ed: the drives are Firecracker `Unsafe` (no `cache_type`), so a guest's flush reaches
the dead host's page cache only. Only a lease's end makes its files durable. A lease whose state
file names no host (opened by an older worker) ends `worker_restart` instead.

A build being drained ([Maintenance drain](#maintenance-drain)) answers the same 503 with
`draining: true` and `until`, when its move is due, Retry-After 5 s: `mocactl` prints `the
sandbox's host is being drained for maintenance; it moves to another host by <time>`, and once that
has passed, `...; its move, due at <time>, is overdue` (the body then says `stuck: drain_overdue`,
Retry-After 30). Readiness shows `takeoverDraining: true`. A held build answers as before.

`mocactl` waits on `host_unavailable`, a takeover's or a drain's, at the create and the activation
too, honouring each Retry-After: `mocactl sbx create` and `sbx up` within their 10 minutes
(`sbx: <why>; retrying in <n> s`, said again only when it changes), and `mocactl sbx templates
activate --wait` within its `--timeout` (exit 5 past it). `activate` without `--wait` fails at once:
`template <id>'s host is ...; run it again with --wait to wait for it`. A wait on a reason only an
operator can clear (`relay_too_old`, `incomplete`, `drain_overdue`, ...) still runs to the end of its
budget: read the operator view rather than wait it out.

### Reading the logs

The control plane (`kubectl logs deployment/moca-control-plane -c control-plane -n "$NS"`) logs each change once per process:

- `failover: build <id> orphaned: owner <host> silent, no live worker`: the mark; the wait starts.
- `failover: build <id> cannot fail over: <reason>`: stuck, with a reason from the table.
- `failover: build <id> moved from <host> to <host> at epoch <n> after <s> s`: the move, counted
  from the mark; an audit entry `decision: build_moved` (with `buildId`, `host`, `fromHost`,
  `ownerEpoch`) goes to the log and the `sh:cp:audit` stream.
- `failover: build <id> no longer orphaned (owner <host>)`: the owner reported again (or stopped
  reporting `limits.shared`). A worker's re-attach clears the mark itself, with its live write, so
  it logs no such line unless the sweep read the mark just before the write.
- `failover: build <id> not moved: its orphan mark was cleared since it was read; the wait starts
again`, and `... move to <host> answered <live|stale|missing>; retrying next tick`: a race with a
  re-attach or another replica, settled on the record.
- `failover: host <host> has no readable report; no decision for its builds`,
  `failover: build owner record <id> is malformed; no failover for it`, and
  `host fence record malformed: <hosts>; no failover until rewritten`: unknowns, all failing closed.
  A token mint, create or activation that reads a malformed ownership record answers
  `503 redis_unavailable` with `the build owner record for <id> in sbx:build-owner is malformed
(redis is answering)`: the record is at fault, not Redis.

- `failover: build <id> orphaned: owner <host> reports its shared root stale, no live worker` (or
  `unreachable`): the mark of a host lost by its own report; the same full wait starts.
- `failover: build <id> is being drained off <host>; due to move by <time>`: the drain released it;
  its 503 with `draining` starts. `failover: build <id>'s drain off <host> is overdue: due by
<time>, not released`: past its due time, said once.
- `drain: build <id> released by <host> and moved to <host> at epoch <n>` (with ` (idle)` for a
  worker that was not running): the drain's move, audited `decision: build_moved` with
  `cause: drain`. `drain: host records read failed: ...; nothing released this pass`: a failed
  Redis read, retried next pass.
- The drain's set and clear are audited `host_drain_set` and `host_drain_cleared`.

The relay (`deployment/sandbox-relay`) logs `attach for <id> closed: its ownership live marker could not be refreshed for 60 s`
when a checked session's live writes stop landing for 60 s: it closes the stream so the worker
self-fences before its marker lapses. The host agent
(`journalctl -u sbx-host-agent -u sbx-host-agent-wanted`; both units send inventories) logs a
`fence terms: ...` error line, naming the env file, when it cannot read a worker's terms (no
binary, an older one without `-fence-times`, a value the worker would refuse, an unreadable file);
the inventory then carries no worker terms, and failover stays off with `incomplete`. It also logs
the shared root's `held` line, the check's JSON lines and the `sharedHeld` count in its summary
([Shared-root recovery](#shared-root-recovery)). A shared worker logs, at start,
`shared root <root> on <point> (<type>); forced unmount on storage doubt: yes|no` (`no` for a
filesystem the worker does not cut, so recovery's `umount -f` is the cut), and `no shared-root
recovery marker at /run/sbx/shared/armed yet` on a host whose recovery has not run since boot: until
it has, the gate reads open to the worker and the probe alone judges storage. A worker that
requires the liveness frame logs `relay sends no liveness frames (SH_RELAY_LIVENESS=1 requires
them)` and re-dials when its relay is older; one whose relay goes quiet for 15 s ends the attach with
`no frame from the relay within the liveness deadline`.

The agent's drain lines are under [Maintenance drain](#the-agents-lines), and the stopped-worker
watch's under [The stopped-worker watch](#the-stopped-worker-watch).

To see the stored state:

```bash
kubectl -n "$NS" exec redis-0 -c redis -- redis-cli HGETALL sbx:host-fence
kubectl -n "$NS" exec redis-0 -c redis -- redis-cli HGET sbx:build-owner <build id>
```

### The operator view

`mocactl sbx admin failover [--host H] [--json]` (an admin, or the installer bearer:
`GET /v1/admin/failover[?host=H]`) shows what the failover sweep would decide now, on the replica
that answers: it runs the sweep's own decision functions over one read of the ownership records and
the hosts' stored reports, and writes nothing. A failed Redis read is `503 redis_unavailable`,
never a partial view. It reads under the `admin` auth, so the installer bearer works while the
identity provider is down.

The first line: `failover on|off`, `worker tokens on|off`, `T_fence <n> s` or `no T_fence (<why>):
no build can be taken over`, whether the sweep has started and is past its 60 s start-up grace
(`settled`), and the `replica`.

The host table:

| Column     | Means                                                                                                                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HOST`     | every configured host, every host that reported to this replica or has a stored report, every owner a record names, and every draining host                                                                                                                                    |
| `REPORTED` | the age of its last inventory, by the later of the stored and the in-memory one; `never`                                                                                                                                                                                       |
| `ROOT`     | its `sharedRoot` state, by its newer report                                                                                                                                                                                                                                    |
| `LOST`     | `silent` (no inventory for over 60 s), `stale`, `unreachable` or `recovering` (its own report): its builds follow the crash path (in the sweep's 60 s start-up grace no host is read silent, whatever this says)                                                               |
| `FENCE`    | `ok` (its fence block has every term), `missing <terms>` (`stopWatchS` for a host without the stopped-worker watch), `none reported` (a shared host that sends no fence block: every term missing), `malformed` (its stored record does not parse), `-` (not shared, no block) |
| `DRAIN`    | `draining`, or `draining (agent too old)` when its agent does not say `limits.drain`                                                                                                                                                                                           |
| `OWNED`    | the builds whose ownership record names it                                                                                                                                                                                                                                     |
| `STATIC`   | workers its agent reports running that are no store build's (declared templates' static-token workers, not migrated): a drain leaves them. 0 once they are all migrated                                                                                                        |

Each draining host gets a line, `<host>: draining since <time> by <admin>, grace <n> s: <reason>`
(`by` is the last admin to set or edit it; `since` when it began), and, when this replica decides
nothing for its builds (`drainUndecided`), one of `<host>: this replica has not heard its inventory
yet: no drain decision for its builds here` (`unheard`: a control plane that just started) or
`<host>: silent for over a minute: its builds follow the crash path, not the drain` (`silent`).

The build table: `BUILD` (the id's first 12 hex), `TEMPLATE`, `OWNER` and `EPOCH` (its ownership
record), `STATE`, `WAIT` (the seconds left to its `until`) and `WHY`, in words:

| `STATE`     | Means                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owned`     | nothing to do; `WHY` says when the sweep is about to clear a mark (`its host reports again`)                                                                                |
| `orphaned`  | marked, waiting: `taken over by <host> at <time>`, or `its wait is over: the sweep moves it to <host>`; `orphaned now (the sweep marks it)` when the mark is the next write |
| `stuck`     | orphaned and unable to move: `cannot move: <why>` (the reasons under [How the control plane decides](#how-the-control-plane-decides))                                       |
| `draining`  | released by a drain: `moves to <host> by <time>`, or overdue (`drain_overdue`) past it                                                                                      |
| `held`      | on a draining host, kept running: `held: <why>` ([Held builds](#held-builds-and-what-to-do)), with the agent's reason for a `drain_failed`                                  |
| `malformed` | its ownership record does not parse: no failover for it                                                                                                                     |
| `undecided` | its owner has no readable stored report (none since this control plane started, or a malformed one): the sweep decides nothing for it                                       |

After the table: a `relay_unchecked` note when a build is held for it (an idle build that just
moved stays held until its next attach is epoch-checked by a relay), and the malformed host records.
`--json` prints the whole answer: per host also `configured`, `orphaned`, `stuck` (its builds'
reasons) and its fence `terms`; per build also `worker`, `liveAt`, `liveAgeS`, `relayCurrent`,
`orphanAt`, `next` (`mark`, `clear` or `move`), `to`, `stuck`, `overdue`, `hold`, `holdDetail` and
`drainFailed` (`{reason, at}`).

Then, when there are any (API 1.68.0):

- **`REPLICA SET`**: each replica set with its members (`<index> <owner>`) and `COLOCATED` (`yes`
  when two share an owner), and a note that `mocactl sbx admin move` restores the spread: nothing
  does it by itself ([Moves keep replicas apart](#moves-keep-replicas-apart-when-they-can)).
- **`MOVE`**: each admin's move request, its owner and epoch, the `to` asked (`best` without
  one), its state (`asked`, `drain` when the owner drains, `spent`), the decided `TO`
  (`(provisional)`) and why (its hold, in words).
- **`MIGRATION`**: each open migration, and an ended one for an hour after it ended: the old
  worker, its host, the target, the state (`done (undo ended)` for an undo the agent is rolling
  forward), the attempt, the age, the due time (`(overdue)` past it), the keys moved and the
  reason ([Migrating the default template](#migrating-the-default-template)).

The `FENCE` column is the quickest way to find the host that holds every move at `incomplete`.

### Things to know

- **Remove `SBX_SHARED` from an agent only after its shared workers are gone.** The host's next
  inventory is not shared, so its workers' terms stop counting in `T_fence` and its builds are no
  longer orphaned, while workers still running on the shared root keep writing there.
- **A retired host's record keeps failover off** (`incomplete`) when it is malformed, or when it is
  well formed but says `shared` without a full `fence` block (its last report came from an older
  agent, or lacked a term). It stays until you delete it: `redis-cli HDEL sbx:host-fence <host>`.
  A live host rewrites its own at its next inventory.
- **One bad worker env file turns failover off for the whole deployment**: the agent then reports
  none of its host's worker terms, not the terms of the other workers, and `T_fence` is the largest
  over every host's report, so one unknown term blocks every move, not only that host's builds.
- **The agent reads only `SH_WORKER_SELF_FENCE_SECONDS=`, `SH_EXEC_FSYNC_SECONDS=` and
  `SH_RELAY_LIVENESS=` lines that start at the line's first character.** A line with leading
  spaces is skipped, so the run uses the default: write the three without indentation.
- **The agent reports the env file on disk, not the running worker.** A hand edit of an `<id>.env`
  changes the next report at once, before the worker uses it: restart the worker after the edit.
- **The control plane's and the relay's clocks must agree, well within 30 s** (above).
- **Never trace or stop a shared worker in place**: the stopped-worker watch kills it after
  `SBX_SHARED_STOPPED_S` and cuts the host's shared mount, taking every shared worker on the host
  down until recovery brings them back. Stop its unit instead.
- **`sbx-shared-watch.service` must run on every shared host**, with a fresh heartbeat: without it
  the host's fence lacks `stopWatchS`, and no build moves anywhere.

### What comes later

Recorded for later: a host draining itself (for an OS-upgrade script), a drain that copies a build
no other host holds yet before it releases it, `mocactl` retrying at `until` rather than 30 s
after it, and an automatic rebalance of a co-located replica set (an admin's
[move](#moves-keep-replicas-apart-when-they-can) restores it now).

## Maintenance drain

To take a shared template host down (a reboot, an OS upgrade) without its users waiting out
`T_fence`, drain it first (host failover design §6.5). Each store build it owns that another host
can take moves there as soon as its worker has drained and stopped, with no fence wait. The users'
next Exec runs on the new host against the same workspace, after a cold start.

```bash
mocactl sbx admin drain kvm-1 --grace 600 --reason "kernel upgrade"  # any admin
mocactl sbx admin failover --host kvm-1                               # what moved, what is held, why
mocactl sbx admin undrain kvm-1                                       # an admin named in the settings
```

The routes behind them are `PUT /v1/hosts/{host}/drain` (`{"graceSeconds":600,"reason":"..."}`,
both optional) and `DELETE /v1/hosts/{host}/drain`, beside the [host limits](#host-limits) and with
their auth: an admin, or the installer bearer. **Any admin drains; only an admin named in the
settings (`SH_ADMIN_SUBJECTS`) or the installer bearer undrains**, as for lifting a narrowing: a
drain only takes capacity away. `--grace` is 0 to 3600 s (default 300), `--reason` 1 to 200
characters. A drain needs a configured host. It is kept with the host's narrowing in the template
store's `hosts.json`, so it outlives a control-plane restart; each change is a `host` record on the
`hosts` provenance stream, audited `host_drain_set` or `host_drain_cleared`, and `GET /v1/hosts`
lists it as the host's `drain` (`{graceSeconds, reason, by, since}`). The same grace and reason
again change nothing (`(unchanged)`). An edit keeps `since`, when the drain began, and sets `by` to
the admin who made it.

It needs crash takeover's setup ([Before you turn it on](#before-you-turn-it-on)): `SH_FAILOVER=1`
and worker tokens, `SBX_SHARED` on the host, its shared root `ok`, each build copied to another
host whose root is `ok`, and the host bundle at this release (its agent says `limits.drain`).

### What happens

1. **No new build lands there.** A draining host is no candidate for an unpinned build, preemption
   makes no room there for one, and it is no move target, for a drain or a crash. A build pinned to
   it (it owns the build) still starts there, and one it runs stays until it is released. An
   unpinned build whose every holder drains reads `unavailable (holders_draining)`, and its lease is
   refused `409 no_active_slot` ("every host holding this build is draining for maintenance"): an
   undrain places it.
2. **The control plane decides, per build: release or hold.** A build it can move is released:
   listed in the host's wanted answer under `drain` instead of `run`. From that answer on, its token
   mint, sandbox and session create and activation answer `503 host_unavailable` with
   `draining: true` ([What a user sees](#what-a-user-sees)), so no new token points at its worker.
   Every other build is held: it keeps running there, with its reason
   ([Held builds](#held-builds-and-what-to-do)). **A drain never stops a build it cannot move.**
3. **The agent drains each released build's worker**, asking at every pass (`POST /drain` on the
   worker's control socket, with the grace) until it answers drained. The worker at once refuses
   every new Exec, lease start and lease-mode upgrade (`worker_stopping:`, which the client retries
   after a fresh mint, and meets the 503), waits until nothing is in flight or the grace has passed,
   ends each lease `host_drained` after the guest's sync and the host's fsync, cuts what still runs,
   closes its pool, `syncfs`s the shared root, reads the gate, and answers drained. Storage in doubt
   at any step is a fence (exit 76), never a drained answer.
4. **The agent stops the worker and checks the stop:** `Result=success`, `ExecMainStatus=0`,
   `NRestarts` and `InvocationID` as when it asked, the unit's cgroup and every `pool-N` VM cgroup
   empty, and the gate `ok`, read again. Only then does it report `released`.
5. **The control plane moves the build.** It checks every condition again on the report, then moves
   the ownership record to the target at the next epoch, in one step, refused while a relay holds
   the build live. The 503 ends; the new owner's agent starts the worker, as for a first use. The
   old host can no longer attach that worker: its epoch is below the record's.

The move is due within the grace plus 90 s (the leases' syncs, the `syncfs`, the unit's stop and an
agent pass) after the control plane first released the build; past that the 503 says
`drain_overdue`. Builds that moved stay on their new owner after an undrain: placement follows the
record. A worker whose unit is not running when it is listed (an idle build) is released at once,
idle, once its cgroups are empty and its last exit was clean.

**In-flight work.** An Exec admitted before the drain runs until the grace. One still running then
fails: a per-Exec Exec with an error naming the drain, even if its command finished at the cut; a
lease Exec with `lease_ended(host_drained)`. Every finished per-Exec Exec was fsynced before it was
reported. A lease whose guest sync and host fsync both returned (each bounded at 20 s) ends
`host_drained`, and its session is told `[sandbox] the sandbox's host was drained for maintenance
(host_drained, HH:MM). /tmp, installs outside /workspace and background processes are gone. Every
file is kept.`; one whose sync did not return is left open and ends `host_moved` on the new host,
whose notice promises files only as of the session's last end. **The drain's 20 s fsync bound is
below the Exec fsync's 30 s** (`SH_EXEC_FSYNC_SECONDS`): a lease fsync that takes 20 to 30 s is cut
by the drain, counted as storage in doubt, and ends the worker with exit 76 (`drain_failed`, below)
rather than a drained answer.

**A grace, once given, stays.** A worker keeps the grace of its first ask: an edited `--grace`
reaches only workers not asked yet, though the 503's due time follows the new grace.

**Sandboxes of a declared template that is not migrated stay.** Their workers attach with a static
relay token and have no ownership record; the drain leaves them running, and the operator view
counts them (`STATIC`). Stop them yourself before the host goes down; their sandboxes come back with
it. The default template's sandboxes move like any store build's once they are
[migrated](#migrating-the-default-template); before that, its per-host workers are static too.

**A drain moves a replica onto the other host if it must.** On two hosts, a drain of one moves its
replica of the default onto the other, which then owns both (a preference keeps replicas apart,
never a hold). After the undrain, move one back with `mocactl sbx admin move`
([Moves keep replicas apart](#moves-keep-replicas-apart-when-they-can)).

**A host that goes silent while it drains** gets no drain answer: nothing more is released, and its
builds follow the crash path with the full `T_fence`. A host that reports its shared root `stale`,
`unreachable` or `recovering` is lost the same way. The drain neither shortens nor cancels that wait.

### Held builds, and what to do

`mocactl sbx admin failover --host <host>` lists each held build as `held: <why>`. The control plane
holds a build at the first of these that fails, in this order:

| Hold                        | Means                                                                                                                   | What to do                                                                                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failover_off`              | the control plane's `SH_FAILOVER` is off: nothing can move                                                              | turn crash takeover on ([Before you turn it on](#before-you-turn-it-on)), or let the builds wait for the host                                                                                                                           |
| `worker_tokens_off`         | worker tokens are off: no owner epoch fences the old host's attach                                                      | as for `failover_off`: both need `SH_WORKER_TOKENS=1`                                                                                                                                                                                   |
| `static_worker`             | the build's worker is not the one its handle names (it was registered while worker tokens were off): no epoch fences it | none: it stays on the host. A build registered with worker tokens on does not have this hold                                                                                                                                            |
| `relay_unchecked`           | no attach of it was epoch-checked by a relay at this release since its ownership record was made or moved               | run an Exec in one of its sandboxes: its next attach is checked, and the next pass releases it. An idle build that just moved, or was just healed, stays held until then. An operator-installed worker on a static relay token never is |
| `drain_failed`              | the host's agent reported its drain of the build failed; `WHY` carries the agent's reason                               | fix the cause ([Failed drains](#failed-drains)), then change the grace, or undrain and drain again                                                                                                                                      |
| `not_shared`                | the host does not report `limits.shared`: its workspaces are not on shared storage                                      | none: its builds can't move                                                                                                                                                                                                             |
| `agent_too_old`             | the host's agent does not say `limits.drain` (the `DRAIN` column says `draining (agent too old)`)                       | upgrade the host bundle ([Before you turn it on](#before-you-turn-it-on), item 7)                                                                                                                                                       |
| `shared_root_not_ok`        | the host's own shared root is `recovering` or `unknown`                                                                 | wait for the recovery, or fix the root ([Shared-root recovery](#shared-root-recovery)). A host that reports `stale` or `unreachable` is lost instead: its builds move after `T_fence`                                                   |
| `no_failover_target`        | no other fresh, shared host that is not draining holds a verified copy                                                  | wait for a copy to land ([Distribution copies](#distribution-copies-publish-and-copy)), or bring another host back; a host where the copy is `incompatible` never takes it                                                              |
| `target_shared_root_not_ok` | every such host reports its shared root other than `ok`                                                                 | recover that host's shared root                                                                                                                                                                                                         |
| `worker_shared`             | another build carries the same worker and is not released with it                                                       | clear the other build's hold: one worker's builds are released together, to one host, or not at all                                                                                                                                     |
| `no_common_target`          | the builds that share its worker each have a target, but no host is a target of all of them                             | wait for a copy of each to land on one host; the agent's report for the first releases all of them, and its reports for the others then answer `stale`                                                                                  |

A held build keeps serving and answers no 503. Once its cause is gone, the next pass releases it
(a `drain_failed` one only once the drain is set again).

### Failed drains

The agent reports `drain_failed` with a reason, and says it once per state:

| Reason                                   | Means                                                                                                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_shared`                             | the worker's workspaces are not on the shared root (no `SBX_SHARED`, or its env file's `SH_WORKSPACE_SHARED` is 0): nothing asked                                                      |
| `worker_too_old`                         | the worker has no `/drain` (an older binary, which answers 404): nothing stopped. Upgrade the bundle and restart the workers                                                           |
| `no_answer`                              | no control socket, a timeout or an answer that is not one; one timed-out ask fails the drain                                                                                           |
| `unit_failed: <Result>/<ExecMainStatus>` | the unit did not stop cleanly after it drained (`exit-code/76`: storage in doubt; `75`: a relay loss), or it ended mid-drain with no recovery since its exit                           |
| `unit_failed: restarted`                 | the unit restarted since it was asked (`NRestarts` or `InvocationID` moved: systemd's `Restart=on-failure` after a fence, or a manual restart), so the running process was never asked |
| `unit_failed: active`                    | the unit runs again before a refused release could be sent again                                                                                                                       |
| `unit_failed: stop failed`               | `systemctl stop` failed                                                                                                                                                                |
| `cgroup_left`                            | a process is left in the unit's cgroup or a `pool-N` VM cgroup after the stop                                                                                                          |

The control plane then holds the build (`drain_failed`, with the agent's reason): back in `run`, so
the agent drops its drain file and starts the worker again, and a release of it is refused. It
stays held until the drain is set again. **To retry, change the grace, or undrain and drain again.**
The agent tells a new attempt from a repeat by the drain's start and its grace; an edit keeps the
start, so an edit of the reason alone does not retry: the agent tells the control plane the same
failure again. The control plane keeps the failure in memory only: after a restart it lists the
build in `drain` again. The agent dropped its drain file at the pass that put the build back in
`run`, so it starts a new attempt from scratch: it asks the worker again, checks the stop again and
attests again, which is safe. Only a restart before that pass finds the file, and then the agent,
seeing the same drain, sends the failure again at every pass without asking the worker.

- **A fence during a drain mostly stays failed.** A 75 is restarted by systemd, which moves
  `NRestarts`: `unit_failed: restarted`. A 76 is not restarted and closes the gate, and the agent
  neither asks nor releases while the gate is shut. Once a recovery has cut the mount and reopened
  the gate after the unit's exit, the build is released idle; its 503 may say `drain_overdue`
  meanwhile.
- **The agent sees the gate reopen, not the cut.** An idle release of a unit that ended mid-drain
  rests on the gate's `ok` `since` being later than the unit's exit (`InactiveEnterTimestamp`), on
  a host with `/run/sbx/shared/armed`. On such a host the gate reopens only through a recovery,
  after its cut and probe, or a check after one, so a gate that reopened after the exit means the
  mount the unit wrote through was cut and replaced. The cut itself may have come before the exit:
  recovery cuts first, then stops the workers. A unit that ended while the gate stayed open (a
  crash that was not a fence, a stop that was not the agent's) is `unit_failed`, even after a clean
  exit. The check needs systemd 248 or later (`systemctl show --timestamp=unix`); an older systemd
  fails every such unit.
- **Don't `systemctl reset-failed` a shared worker of a draining host.** It clears the failed result
  and the restart count the agent reads, so a 76 can read as something else, and the agent's reason
  no longer names it (read `journalctl -u sbx-worker@<id>` for `self-fence: exiting 76`). It cannot
  turn into a release while the 76's gate is shut.

### The undrain

`mocactl sbx admin undrain <host>`: the host takes new builds again. A build not yet released runs
on: it was never stopped. A worker asked but not yet closed is undone (`DELETE /drain`) and serves
again; one already closed is stopped and started again by the agent in the same pass. A release that
arrives after the undrain is refused and changes nothing. One that the control plane was already
checking when the undrain landed can still move the build: that is safe, since its stop was
attested, and the build serves from its new owner. Builds already moved stay where they are. An
agent that restarted, or lost its drain files (`$SBX_SRV/drain/<worker>`), sends `DELETE /drain`
once to every running shared worker, so none is left refusing everything; a worker the answer also
lists in `preempt` is left to preemption until it no longer does (a drain-if-idle mark refuses work
too, and undoes itself). A worker whose self-fence has fired answers
`{"undone":false,"state":"fencing"}` and is never stopped by the undo or that sweep: its fence ends
it (a stop mid-fence skips the fence's flush), and its drain file is kept for a later pass.

### The agent's lines

`journalctl -u sbx-host-agent -u sbx-host-agent-wanted -o cat`:

- `{"agent":"draining","worker":...,"inFlight":n,"leaseVMs":m}`: asked; said again when the counts
  change.
- `{"agent":"stopped","worker":...,"was":"drained"}`: drained and stopped.
- `{"agent":"released","worker":...,"to":"<host>","ownerEpoch":n}`: the move landed; the run's
  summary counts `"drained":n`.
- `{"agent":"release_refused","worker":...,"reason":...}`: kept, and sent again next pass after the
  same checks of the stop (`live`: a relay still holds the build; or a hold); `stale` and `missing`
  are forgotten. A worker that carries two builds says `released` for the first and
  `release_refused` `stale` for the other: the first report moved both.
- `{"agent":"drain_failed","worker":...,"why":...}`: [Failed drains](#failed-drains).
- `{"agent":"undrained","worker":...}`: a drain undone.
- `{"agent":"preempt_skipped","worker":...,"why":"draining"}`: a worker in both `preempt` and
  `drain` is drained, not preempted.

The control plane's lines are under [Reading the logs](#reading-the-logs).

### Before a reboot

1. Drain the host and wait until `mocactl sbx admin failover --host <host>` shows no `draining`
   build. Each held one is still running there: decide for each (wait for its cause, or let it wait
   for the host).
2. Stop the static-token workers yourself, if any (`STATIC`).
3. Reboot. The host's shared workers come back behind the gate once its shared root probes `ok`.
4. Undrain it (a settings admin): it takes new builds again. Nothing moves back on its own: move a
   co-located replica back with `mocactl sbx admin move <build> --to <host> --yes`.

## The default template as replica builds

A deployment that spreads its default template over hosts declares one template per host today,
each with one operator-installed worker on a static relay token (`default` → `sbx_default` on
`kvm-a`, `default-w2` → `sbx_default_w2` on `kvm-b`). Users pick the host by the template id, a
bare `default` always lands on the first host, and neither worker fails over: a drain or a crash
leaves their sandboxes on the host. From API 1.68.0 the default can instead be N ordinary store
builds of the one template `default`, a **replica set**, each with its own worker, ownership
record, copies, crash takeover and drain (host failover design §5). The sandboxes already on the
old workers move to it by a [migration](#migrating-the-default-template).

### The replica set

```bash
mocactl sbx templates build default --spec default.json --replicas 2 --hosts kvm-a,kvm-b
mocactl sbx templates show default      # REPLICA and, for an admin, OWNER columns
```

`--replicas N` (`replicas: {n, hosts?}` on `POST /v1/templates/default/builds`) queues N builds of
the same spec, indexes 0 to N-1, each with a worker id of its own: an admin, N from 1 to 8, one
`--spec`, no `--dry-run`. It needs worker tokens (`SH_WORKER_TOKENS=1`, `400 invalid_request`
otherwise: without them the N would share one worker) and a built-in or system-wide template.
`--hosts` names the template host to build each on, in index order: each must have been heard by
this control plane installing workers itself on the shared filesystem (`limits.agentInstall` and
`limits.shared`), else `400`. Without `--hosts`, the build hosts are the configured template hosts
heard within 60 s with both, fewest of the template's builds first, then by id. Take N as the
number of per-host default workers you run, so that each migration is a move on one host; N = 1
gives a one-host deployment an always-on default that can fail over.

- **Each replica is built, and so owned, on its own host.** A queued replica goes only to its
  build host while that host is heard within 60 s; then to a heard, shared host that installs
  workers and owns no replica of the set; then to any host that installs workers. The builder owns
  what it built, and placement keeps a build on its owner, so the spread is made at the build.
- **A larger N adds replicas.** Each index is reused while its build is registered and held, so
  running the same command with `--replicas 3` queues only index 2. Lowering N is retiring a
  replica (`mocactl sbx templates retire default --build <replica>`): its sandboxes keep its worker
  until they end, and creates stop choosing it at once.
- **The disk:** every replica is copied to every shared host, so each host holds N snapshots, N
  times the default's size ([Distribution copies](#distribution-copies-publish-and-copy)).
- **A replica whose host dies mid-build stays `building`**, as any build: nothing reclaims a claim
  that was never reported. Withdraw it (`mocactl sbx templates cancel default --build <replica>`)
  and run the same `--replicas N` command again, which queues that index anew.

### Kept running

A set that a tag names, or one no tag has moved past (a **staged** set, from its create until a tag
names a newer set), is always wanted: each replica runs on its owner with no activation lease, as
the old default workers always ran, so a create never waits for an activation. It is never
displaced by the idle grace and never preempted, and charges nobody's active quota. Its cost is the
host's active limit and memory, as for any running worker:

- **Raise `SBX_HOST_ACTIVE_LIMIT` by N on each host** (`SBX_ACTIVE_LIMIT` in `host-agent.env`): a
  drain or a crash can put every replica on one host.
- **Staging a new set beside the live one runs 2N workers** until the tag moves: a rebuild of the
  default (a new spec, a new image) is a new set, staged and running from its create, counted
  against the same limit. Once a tag names the newer set, the older one is no longer wanted: a
  replica still serving a sandbox keeps running until it is idle, the others stop.
- **Any extra tag on an old set keeps that set wanted.** Remove it (`mocactl sbx templates untag
default <tag>`) or retire the old set.
- A set made again after its builds were retired is new, so staged again.

### How a create chooses

A bare `default` (or any tag that names a replica) resolves, at each create, to one member of the
set: the members a create would refuse are dropped (a takeover's or a drain's wait, a host
draining or silent for over 60 s, a member that cannot start, an open migration's target), active
ones are preferred, and the member is picked by a hash of the new sandbox's id. With every member
refused, the most waitable one answers, as a single build would (a drain's `503` before a
takeover's, before `unavailable`), so `mocactl` waits rather than gives up. `default@<build>`
names one replica. A sandbox stays on the member it was created on.

- **After a control-plane restart, a replica whose host has not reported yet, or has been silent
  for over 60 s, gets no new creates until it reports.** Existing sandboxes are unaffected; the
  other members take the creates.
- **Right after a control-plane restart, a create with `--hosts` is refused** (`400`, "host ...
  has not been heard installing workers itself"): the check reads what this process has heard
  since it started. Wait for the hosts' next inventory and run it again.
- `mocactl sbx create` and `up` send the bare `default`: nothing changes for users.

### Moves keep replicas apart, when they can

A crash takeover's and a drain's target ranks the hosts by how many of the build's sibling replicas
they own, then by their running workers, then by id ([How the control plane decides](#how-the-control-plane-decides)).
It is a preference, never a hold: on two hosts, a drain of one moves its replica onto the other,
which then owns both. The operator view shows the set **co-located** (`COLOCATED yes`), and nothing
moves it back by itself.

**Restoring the spread: `admin move`.** Once the host is back (undrained, or reporting again), move
one replica to it:

```bash
mocactl sbx admin failover                                  # REPLICA SET: which host owns each
mocactl sbx admin move <build> --to kvm-b                   # a preview: what it would do
mocactl sbx admin move <build> --to kvm-b --grace 60 --yes  # any admin
mocactl sbx admin move <build> --cancel --yes               # before it lands
```

A move (`PUT /v1/admin/builds/{build}/move`, `DELETE` to cancel) is a
[maintenance drain](#maintenance-drain) of that one worker on a host that does not drain: the
worker gets the grace (0 to 3600 s, default 60) for its commands in flight, its leases end
`host_drained` after their syncs, its sandboxes answer `503 host_unavailable` with `draining: true`
meanwhile, and the agent's attested stop moves the ownership record. Every
[drain hold](#held-builds-and-what-to-do) applies. It needs failover on (`failover_off`
otherwise).

- **`--to` is provisional**: the release decides again from the records, as a drain's does, and
  takes `--to` only while it is still a target, else the best one. With more replicas of one set on
  a host than free targets, which replica lands where can follow the order of the agent's reports;
  how many go to each host does not.
- **Refusals** (`409 move_refused`, with its reason in words): `not_host_managed` (an imported
  build), `no_owner`, `draining` (the owner drains: the drain decides, with its own grace),
  `host_silent`, `to_not_target`, `to_conflict` (another move of the same worker asks another
  `--to`), `migration_open` (the build is an open migration's target), or a hold that applies now.
- **The request is kept** in the template store's `hosts.json`, bound to the owner and the
  ownership epoch it was asked of: a restart keeps it, and once the record names another host or
  epoch (the move, a drain, a crash takeover), it is spent and dropped (`build_move_cleared`).
- **A held move request never expires.** It stays, shown in the view's `MOVE` table with its hold,
  until you cancel it or it is spent. A request stored before failover was turned off holds
  `failover_off` and **fires once failover is turned on**: cancel the ones you no longer want
  before you turn it on.
- **After a `drain_failed`**, run the same `admin move ... --yes` again: it is renewed with a fresh
  start, so the drain is tried again.

## Migrating the default template

A migration moves one old static worker's sandboxes, workspaces and lease state onto a replica
on the same host, then rewrites their records to name the replica (host failover design §10 item
6). One old worker at a time, side by side with the workers not migrated yet, with an undo until
you retire the old builds. Users keep their sandboxes, files and template name; a worker's
sandboxes answer `503` for its drain's grace and the move.

### Before you start

1. **Plans 1 to 4c deployed and failover's setup in place on every host that runs a default
   worker** ([Before you turn it on](#before-you-turn-it-on)): `SBX_SHARED` on its own directory of
   the shared storage, one egress CA across the hosts (the default asks for egress: a copy on a host
   with another CA is `incompatible`), `SBX_AGENT_INSTALL=1` (each replica is named by its handle),
   and `SH_WORKER_TOKENS=1`. Failover itself (`SH_FAILOVER`) is not needed for the migration, only
   for the drains and moves that follow.
2. **This release's `microvm-worker` (`SBX_WORKER_BIN`) on every host that runs a default
   worker, before the replica set is built,** and the old static workers restarted on it, never
   reinstalled: `sudo systemctl restart sbx-worker@<old id>`. It serves `POST /drain` without a
   shared root, and it refuses a key an undo moved out of its root while a stale token may still
   reach it (it says so in its Hello, `sbx:moved-marks-v1`). The worker binary is the operator's,
   not the agent bundle's: an older one (plan 4c's) under a replica lets a stale token make an
   empty workspace after an undo, so the control plane refuses an undo onto a replica whose worker
   does not say it (`target_too_old`). A reinstall with `SBX_SHARED` set is refused (below), and
   the old worker must keep its own, unshared root for the move.
3. **This release's host bundle on every host** (it installs `sbx-migrate-workspaces.sh`, and its
   agent says `limits.migrate` only while that script is there), **then this release's control plane** (the relay does not
   change). A control plane upgraded first refuses each migration `agent_too_old`; an agent upgraded
   first is never asked to migrate.
4. **The replica set built, copied and staged**, N = the number of old workers, each replica on
   the host of the old worker it takes over ([The replica set](#the-replica-set)). Wait until
   `mocactl sbx templates show default` lists each replica registered and active, and
   `mocactl sbx admin failover` shows each owned by its own host: a migration needs its target to
   have attached once through a relay of this release (`relay_unchecked` otherwise), which a
   running staged replica does by itself. Creates still go to the old `default` build until the
   flip.
5. **The prechecks hold** for each old worker and its replica, or the migration fails before any
   file moves: the same VMM (`SH_VMM`), the replica's `SH_WORKSPACE_IDLE` at least the old
   worker's, and on Firecracker the replica snapshot's workspace drive at least the old worker's
   `SH_WORKSPACE_IMAGE_MB` and its largest `workspace.img`.
6. **Room for a copy, if the old root and the shared root are on two filesystems**: the keys'
   allocated size plus `SBX_MIGRATE_RESERVE_KB` (default 1 GiB) free on the shared root. On one
   mount every key is a rename and needs no room. CephFS reports a sparse image's full size, so
   the check asks for more than the copy needs there; it fails safe (`no_space`).

`install-host.sh` now refuses a worker bundle (a static `SANDBOX_TOKEN`) with `SBX_SHARED` set:
such a worker never gets an epoch-checked welcome, so it would never serve. Install it without
`SBX_SHARED`, or make it a store build.

### The order

With `default` → `sbx_default` on `kvm-a` and `default-w2` → `sbx_default_w2` on `kvm-b`, replicas
0 on `kvm-a` and 1 on `kvm-b`. The admin writes preview without `--yes` and change nothing:

```bash
# 1. The worker the default tag does not name first. Each migrates to the kept-running replica
#    its host owns (--to BUILD to choose); a per-host template is folded into default.
mocactl sbx admin migrate sbx_default_w2                     # the preview
mocactl sbx admin migrate sbx_default_w2 --grace 60 --yes --wait
# 2. Then the tagged one.
mocactl sbx admin migrate sbx_default --grace 60 --yes --wait
mocactl sbx admin migrations                                 # both done
# 3. The flip: a bare default now spreads over the set.
mocactl sbx templates tag default default --build <replica 0>
# 4. Retire the old builds: the point of no return (below).
mocactl sbx templates retire default --build imported:<id>  # the old default build
mocactl sbx templates retire default-w2
```

`--wait` follows the migration to `done` (exit 0) or `failed` (exit 1: the old worker serves
again), up to `--timeout` (default 2400 s; exit 5, and it goes on). `--host HOST` names the host of
a worker that is stopped. The start (`POST /v1/admin/migrations`) is refused `409
migration_refused` with a reason, in words: the worker is not declared, not running on exactly one
heard host, its host silent, draining, unshared or with an older agent, another migration of the
host open (one at a time per host), no target, or a target the host does not own, hold, or has
not attached through a relay of this release.

**Why this order.** Creates of `default` wait only during the tagged worker's own migration. The
replicas can serve sandboxes before the flip all the same: a create that names a migrated worker's
old build (`default` before the flip, `default@imported:<id>`, `default-w2`) goes to the replica
set, and so does a `default@<replica>` pin. So no step of a migration restarts or stops a replica
that may serve: the moved keys arrive beside its own, a moved lease left open is ended by the
replica's worker at that key's first command (`worker_restart`), and an undo drains the replica
through the maintenance drain before any key leaves it.

### What happens

1. **The control plane records it** (`migrations.json` in the template store, each change a
   `migration` provenance record) and from then answers every mint, create and activation on the
   old worker, and every create on the target, `503 host_unavailable` with `migrating: true` and
   its due time (the grace plus 180 s), Retry-After 5. A drain of the host is refused
   `migration_open`, and so is a move of the target.
2. **The agent drains the old worker** over its control socket (commands in flight get the grace;
   each lease ends `host_drained` after its syncs), stops and disables it, and checks the stop as a
   drain's: inactive, a clean exit, empty cgroups.
3. **In its `--once` run** (a copy can outlast the wanted unit's 5 minutes; before that run's
   builds, so no build holds the migration's 503), it checks the stop
   again, the prechecks and the shared root's gate, lists the old root's keys, and moves each
   workspace and its `.lease-state/<key>.json` into the replica's shared root: a rename on one
   mount, else a copy verified by every entry's size, mode, mtime and sha256 before the source is
   removed. Each step is journaled in `/srv/sbx/migrate/<old id>`, so a killed run resumes. A run
   moves for at most `SBX_AGENT_MIGRATE_BUDGET_S` (default 1800 s) and leaves the rest to the next.
   The budget only stops a run between keys: a key it began is finished, up to the agent unit's
   own bound (about 1 h 55 min of a 2 h run). A key killed there mid-copy is copied again from the
   start on the next run, so a single workspace that takes longer than that to copy across mounts
   never finishes moving: move it by hand, or keep the workspace and target on one mount (a rename).
4. **It reports `migrated`** with the keys and how many moved leases were left open. The replica
   is not restarted: its worker ends each such lease `worker_restart` at the key's first command.
5. **The control plane checks** the target still owned by that host at the epoch the migration
   began with, the host heard, then rewrites each sandbox record that names the old worker, live
   and retained, to the replica's template, worker and build, and repins the sessions (and points
   each one's affinity at the replica's worker, so its next turn goes there, with no reset). Each
   sandbox's 503 ends as its record is rewritten. Then `done`, and the agent acknowledges it.

Any failure before the report moves the files back, enables and starts the old worker, and ends
the migration `failed`: the old worker serves again at once. Start it again once you have fixed
the cause; a failed migration is replaced.

**What users see.** An Exec in flight finishes within the grace or fails naming the drain; one sent
after the drain began is refused before it starts and sent again after a fresh mint, which waits
on the 503 (`mocactl` says the template is being migrated, and until when). A lease whose syncs
returned ends `host_drained` ("Every file is kept"); one left open (its worker stopped outside a
drain) ends `worker_restart` at the key's first command on the replica. A token minted before the migration gets `no live worker` once after the old
worker stops. Sandboxes of a folded `default-w2` now read template `default`, and
`mocactl sbx up --template default-w2` no longer reuses them. Afterwards a drain and a crash
takeover move default sandboxes too.

**`MIGRATE_CLOSE_S` shows overdue during a long copy.** The due time is the grace plus 180 s. A
copy across filesystems of many large images can take longer (a 2 GiB sparse image took about 20 s
on CephFS: the copy and its verify read every byte): the view's `DUE` then says `(overdue)`, and the
503 says `migration_overdue` with Retry-After 30. That is not a failure: the copy goes on, and the
agent's journal lines (below) show it moving.

**Keep the side-by-side window short.** Until its migration, an old worker is static: neither gated
nor watched by the shared-root recovery. Where a host's old worker tree is on the same mount as
`SBX_SHARED` (one network filesystem for both), a [shared-root cut](#shared-root-recovery) of that
mount takes the old workers' files away too, and they need a restart after the recovery:
`sudo systemctl restart sbx-worker@<old id>`.

**A combined-profile session on a migrating worker waits too:** its interactive turns get the 503
with its Retry-After, and a queued turn's claim is handed back without spending an attempt, for up
to 2 hours. A queued turn resumes up to about 90 s after the migration ends. The hold is wider than
the migrating worker's own sessions: the control plane does not know which worker a session lives
on, so while a worker of template `default` migrates, every `default` session not pinned to a
manifest-hash build waits (one pinned to the migrating worker's `imported:` build, or with no
build), those on the replicas included. It is a short wait, and it fails safe.

### Failed migrations

`mocactl sbx admin migrations` (or `admin failover`'s `MIGRATION` table) shows the reason:

| Reason                             | Means                                                                                             | What to do                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `worker_too_old`                   | the old worker has no `/drain` (older than plan 4c): nothing stopped, nothing moved               | restart it on the current worker binary ([Before you start](#before-you-start), item 2), then start it again |
| `no_root`                          | an env file or a workspace root of the old worker or the replica is missing                       | check `/etc/sbx/workers/<id>.env`'s `SH_WORKSPACE_ROOT` on the host                                          |
| `vmm_differs`                      | the two workers run different VMMs                                                                | a replica built for the old worker's VMM                                                                     |
| `idle_shorter`                     | the replica's `SH_WORKSPACE_IDLE` is shorter than the old worker's, or unreadable                 | raise it in `worker-defaults.env` (the agent reinstalls the replica), then start again                       |
| `image_too_large`                  | the old worker's images can be larger than the replica snapshot's workspace drive                 | a replica built with a workspace drive at least as large                                                     |
| `move_failed: no_space`            | not enough room on the shared root for the copy                                                   | free room, or put the old root on the shared mount (a rename)                                                |
| `move_failed: verify`              | a copy did not match its source: it was removed, the source kept                                  | check the storage, then start again                                                                          |
| `move_failed: conflict`            | a key is on both sides with no journal to say which is whole: nothing was guessed                 | compare the two by hand, keep the right one, then start again                                                |
| `move_failed: io`                  | a step of the move failed with the gate open                                                      | the agent's journal says which; start again                                                                  |
| `unit_failed: ...`                 | the old worker did not stop cleanly, or ran again since its stop                                  | as for a [failed drain](#failed-drains)                                                                      |
| `entry_left`                       | the migration ended (a cancel, a failure) before the agent reported                               | none: the files are back                                                                                     |
| `stale`, `host_silent`, `not_open` | the control plane refused the report: the target moved, the host went silent, or it was cancelled | none: the files are back; start again                                                                        |
| `migrated_refused`                 | the report was refused as malformed five times                                                    | a bug: the agent's and control plane's journals                                                              |

A closed gate or a spent budget is no failure: the move stops and resumes at the next run.

### A host lost mid-migration or mid-undo

A migration waits on its host's agent until its files are reported moved, and an undo until its
keys are back or, once ended early, until the agent has put them back and acknowledged it. If the
host is lost for good in one of those states, nothing ends it: a cancel needs the agent to roll
back, and the moved keys answer `503 migrating` until the agent acknowledges. Abandon it:

```bash
mocactl sbx admin migrate sbx_default --abandon                                # the preview
mocactl sbx admin migrate sbx_default --abandon --moved-back sbx-k1,sbx-k2 --yes
```

The control plane refuses it (`host_heard`) unless the host has sent nothing for 60 s, and for the
first 60 s after a control-plane restart, before any host has reported: while the host lives,
cancel instead, and its agent rolls back. It ends the migration without the agent
(`failed`, reason `abandoned`; an undo `done`, its undo ended, acknowledged), its sandboxes no
longer wait, and it is audited `migration_abandoned`. The records are left as they are:

- **Mid-migration:** they still name the old worker, whose files are on the lost host. Keys its
  agent had already moved into the replica's shared root are named by no record: look in that
  root for them, and recover them by hand if needed. The old worker's sandboxes are gone with the
  host (a static worker has no crash takeover).
- **Mid-undo:** they still name the replica. A key the agent had moved back has a `.moved-<key>`
  mark in the replica's shared root (`ls <replica root>/.moved-*` on a host that mounts it; the
  preview lists every moved key): its files are on the lost host. Name those with
  `--moved-back`, which records them on the migration (`abandoned.movedBack`); without it, the
  answer lists every moved key as `check`. The replica's worker refuses a marked key for 3720 s,
  then starts it empty: tell its users.

Should the host come back after all, its agent finds no entry: it moves back what a migration
moved and starts the old worker (the records name it), or puts back into the replica's root what
an undo moved out (the records name the replica).

### Undo, rollback and the point of no return

Until you retire the old build, a done migration can be undone:

```bash
mocactl sbx templates tag default default --build imported:<id>  # after the flip, for the tagged worker
mocactl sbx admin migrate sbx_default --undo                       # the preview
mocactl sbx admin migrate sbx_default --undo --yes --wait
```

The control plane answers the 503 for the replica's sandboxes; the agent drains the replica's
worker, moves exactly the keys the migration moved back to the old root, and on the control
plane's answer starts the old unit again; the records it rewrote are rewritten back, and the
sessions it repinned are pinned back, their affinity with them. Sandboxes
created on the replica since stay there. The undo is refused `target_too_old` unless the
replica's worker is attached and runs this release's binary (see
[Before you start](#before-you-start), item 2), and `draining` while a move of the replica is asked
(cancel the move first). A key leaves the replica's root only while the
replica's ownership record names the undo's host at the epoch the undo began with: if a crash
takeover moved the replica to another host meanwhile, that host's worker serves the root, so the
agent moves nothing more, and the undo ends `stale` with the keys where the records point. An undo
that ended early (cancelled, failed, stale) shows `done (undo ended)`: the agent puts back into
the replica's root each key that went back (its `.moved-<key>` mark is still there, so the
replica's worker refuses it until it is in place), never stopping the replica, and acknowledges it;
those sandboxes answer the 503 until it has. `--cancel --yes` stops a migration or an undo before
its files are reported moved.

- **Undo of the set itself = move the tag back, then retire the newer set.** To give up on the
  replica set: undo each migration (the tagged worker's after tagging `default` back), then retire
  each replica (`mocactl sbx templates retire default --build <replica>`). A set made after the
  tagged build stays staged, so running, until it is retired. A replica still serving a sandbox
  made on it since is refused (`build_in_use`) until that sandbox ends.
- **A control-plane rollback** to the plan 4c image is safe only once every migration is done and
  acknowledged, the flip made, and the per-host templates retired; otherwise undo the migrations
  first. A plan 4c control plane neither answers the `migrating` 503 nor rewrites records, nor
  sends a done migration's old build to the replica set: a bare `default` before the flip, or
  `default-w2`, would resolve to the stopped, disabled old worker, and creates would make
  sandboxes nothing serves. An agent whose `migrated` it then refuses (`400`) rolls back files the
  records may already follow.
- **After an undo, the replica's root keeps a `.moved-<key>` mark** for each key it gave back (the
  time, in seconds). Its worker refuses an Exec or a lease-mode change for that key, retryably
  (`worker_stopping: workspace moved: ...`), for 3720 s (a token's longest life,
  `SH_SANDBOX_TOKEN_TTL_SECONDS` at most 3600, and a leeway): a token minted on the replica before
  the undo still routes there, and must not make an empty workspace. The client mints again and
  reaches the old worker. A forward move removes the mark once the key is in place; the worker's
  start and the agent's `--once` runs drop expired ones (`{"agent":"moved_marks_dropped",...}`).
  Leave them.

**The point of no return is the retire.** Once the old build is retired, a start or an undo of its
migration is refused `retired`, and a create that names it is `410 template_retired` ("template
'default-w2' is retired: its worker was migrated to template 'default'; create with 'default'").
The way back after it is a forward fix.

### Retiring the old workers

1. **Retire the old builds** in the control plane, as in [The order](#the-order), step 4. The retire
   is refused `409 build_in_use` with `migration_open` while the worker's migration is open or its
   `done` is not yet acknowledged by its host (or the build is an open migration's target), and
   with `migration_not_done` once the migration failed or was undone: that worker serves its
   sandboxes again, so migrate it again first.
2. **Mark the declared entry retired and revoke its relay token**, per old worker:

   ```bash
   deploy/sbx/template-onboarding/template-register.sh --env-file sbx.env --retire-migrated sbx_default_w2 --apply
   ```

   It marks the worker's entry in `SBX_TEMPLATES_FILE` `"retired": true` and drops the worker from
   `SBX_WORKERS` and `SBX_EGRESS_HOSTS` (one plain line), after reading the cluster: the
   migration done and acknowledged, the build retired, and no live sandbox on the worker. Offline
   it says what to check, and refuses `--apply`. `--apply` runs `setup.sh`, which revokes the
   worker's attach token; the entry stays, so its worker stays declared and the control plane never
   issues a worker token for it. A host left with no egress worker is named, with the
   `SBX_TEMPLATE_HOSTS` hint.

3. **Uninstall the old unit** on its host: `sudo deploy/sbx/install-host.sh --uninstall
sbx_default_w2`. Its root on local disk is empty by now.

Things to know:

- **Revocation refuses new attaches only.** The revoked key reaches the relay's token directory at
  the kubelet's Secret sync (up to a minute or two). An existing attach is not cut; the old unit is
  already stopped and disabled by the migration.
- **On the combined profile, a retired worker id may still be admitted by `SH_RELAY_TOKEN`** unless
  `SH_WORKER_TOKENS=1`, under which a template worker's id never falls back to it. Keep worker
  tokens on.
- **Retiring the last declared template is refused**: `setup.sh` needs at least one entry served
  ("... serves no template"). On a deployment whose only declared templates are the default's,
  leave the last one's entry as it is (its worker stays in `SBX_WORKERS`, so its token stays) and
  uninstall its unit, or declare another template first.
- A `retired: true` entry needs the template store (`SBX_TEMPLATE_STORE=1`), and a control plane
  that still finds its build registered warns at start, naming the `templates retire` to run. The
  template `default` stays offered while its replicas are registered.
- `--retire-migrated` reads the cluster through `kubectl` (the control plane's Deployment and the
  Redis StatefulSet of this repo's manifests); the control plane's own `build_in_use` check, at
  step 1, stays the authority.

### The agent's lines

`journalctl -u sbx-host-agent -u sbx-host-agent-wanted -o cat`, each with `"worker"` (the old one):

- `{"agent":"draining",...,"why":"migration"}`, then `migrate_stopped`: drained, stopped, disabled;
- `migrate_waiting` (the shared root's gate is not `ok`), `migrate_resume` (the gate closed or the
  budget spent: the next run goes on), `migrate_moved` (every key in the replica's root);
- `migrated` (the records follow the files), `migrate_acked`;
- `migrate_failed` with its reason, `migrate_rolled_back` (the keys back, the old worker started),
  `restored`, `migrate_refused` (the control plane's answer to the report);
- for an undo, `migrate_undone`, and `migrate_rolled_forward` for an undo that ended early;
- `migrate_adopted`: a newer attempt took the files over.

`/srv/sbx/migrate/<old id>` (the journal), `<old id>.keys` and `<old id>.state` stay until the
outcome is acknowledged.

## Installing a registered build's worker by hand

This applies with template auto-install off (the default). With it on, the agent installs the
worker itself ([below](#template-auto-install-the-agent-installs-the-workers)).

With auto-install off, the agent builds, reports, and starts and stops installed workers, but
installs none. The inventory says `agentInstall: false`.

- **A wanted build whose worker is not installed** is reported `refused` (`worker not installed`,
  code `not_installed`), and reads `unavailable` with `readinessReason: not_installed`.
- **A worker whose `systemctl start` fails** is reported with code `start_failed`, and reads
  `start_failed`.
- **Either way,** a sandbox create or token mint on the build is refused at once
  (`409 template_unavailable`) until a start attaches the worker, and
  `mocactl sbx templates activate --wait` stops. Only the last refusal from the host the build is
  placed on counts.

A worker's relay token is then minted only by `setup.sh`. For a registered build:

1. Add its worker id (its template record's `worker`,
   `sbx_<id with - as _>_<first 12 hex of the image digest>`) to `SBX_WORKERS`. Do not add it to
   `SBX_TEMPLATES_FILE`: with a store, that list is imported only into an empty store at the
   control plane's first start ([Which way](offer-templates.md#which-way)).
2. Re-run `setup.sh`: it mints the worker's relay token and writes its bundle.
3. On the host that built the snapshot, install the worker with that bundle, `--snapshot <snapshot>`
   (the record's `snapshot`, `$SBX_SRV/templates/<snapshot>.json`) and `--no-wait`. Leave out
   `--no-wait` only while a lease wants the worker: the agent's next wanted-state run (every 15 s)
   stops a worker no lease wants, often before `install-host.sh`'s attach wait is over. The install
   then fails (`did not stay attached`) though it is complete; an operator's install is never
   rolled back.
4. Check the worker with `mocactl sbx templates activate ID --wait`. Its lease makes the agent start
   the worker, and it returns once the worker attaches. The build then reads `active`, and the
   host's next inventory, listing it running, clears the refusal.

`install-host.sh` names the record in the worker's env (`SH_TEMPLATE_RECORD`) and its id as
`SANDBOX_TEMPLATE`. The worker checks the record against its snapshot and its own id at every start,
and refuses a mismatch. The worker runs Moca Sandbox's own binary, `SBX_WORKER_BIN` (default
`/usr/local/libexec/sbx/microvm-worker`, [Install](install.md#before-you-begin)); a missing one is
refused. An agent install uses the same binary.

## How the relay admits an agent-installed worker

With `SH_WORKER_TOKENS=1` on the control plane and the relay (`setup.sh` sets both with
`SBX_TEMPLATE_AUTO_INSTALL=1`, and writes neither key without it), a host agent can ask for a worker
token for a store build it built and still holds (`POST /v1/hosts/<id>/workers/<worker>/token`,
with its own bearer). The worker attaches with it instead of a static relay token.

- The relay admits such a worker only for an id of the template-worker shape (`sbx_<id>_<12 hex>`)
  with no static token, and only with a token whose `sub` is that id.
- It checks the expiry at attach only, so an expiring token never cuts off a running worker.
- A worker that has a static token (its file in `SH_RELAY_TOKEN_DIR`, or `SH_RELAY_TOKEN_<id>`) is
  still admitted only by that token. With worker tokens on, `SH_RELAY_TOKEN` no longer admits any
  id of that shape.

A refused attach logs a fixed reason, never the token, as `attach refused for <worker>: <reason>`.
Common reasons:

| Reason                                                                                     | What it means                                                                                                                                                               |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `a static token exists for this worker`                                                    | the worker has a static token (or an unreadable token file) and presented a token that does not match it: an operator's worker; fix its token file or `SH_RELAY_TOKEN_<id>` |
| `token is for another worker`                                                              | the worker's token file holds a token issued for another worker id                                                                                                          |
| `token expired`                                                                            | the token's TTL (`SH_WORKER_TOKEN_TTL_SECONDS`) ran out before the worker attached; it needs a newly issued one                                                             |
| `unknown token key id`, `bad token signature`                                              | the relay's `SH_SANDBOX_TOKEN_PUBLIC_KEYS` lacks the control plane's current signing key, or the token was altered                                                          |
| `wrong token issuer`                                                                       | the relay and the control plane name different issuers                                                                                                                      |
| `malformed token`, `unsupported alg`, `wrong token typ (want ...)`, `wrong token audience` | the file does not hold a worker token at all                                                                                                                                |

## Priority and preemption

When a host is short of memory headroom or of `SBX_ACTIVE_LIMIT` slots, system-wide templates come
first, and idle personal workers give way to them. What a user sees is in
[Templates](../../sandbox/concepts/templates.md#when-memory-is-short).

- **The order.** The control plane places system-wide builds (promoted, and built-in) first, then
  personal ones, each in lease order. `run` in the wanted answer follows that order. A personal
  build placed but not started yet can lose its place to a system-wide build leased later. A
  personal lease never displaces anything.
- **The `preempt` list.** A system-wide build that fits none of its holders, but would fit once some
  personal workers there stop, keeps its lease and reads `activating` with `queued: true`. The
  wanted answer of the chosen holder then lists those workers in `preempt`
  (`[{template, buildId, worker, for}]`, `for` the system-wide build): the fewest that make room,
  the most recently started first. A personal worker whose leases have ended, but whose live
  sandboxes keep it running, is picked like a leased one: its sandboxes' next command waits for it
  (below). Never picked: a system-wide or declared worker,
  any worker on a stale or braked host, and the back-offs below. A build that would fit nowhere even
  with every candidate stopped is refused `409 no_active_slot`.
- **Only an agent that says so is asked.** The agent's inventory reports `limits.preempt: true`. A
  host whose agent sends no such field is never sent a `preempt` entry, so nothing is stopped there,
  and a system-wide build only such a host could make room for is refused `409 no_active_slot` with
  `Retry-After`. Upgrade the agents to have preemption.
- **A host can opt out.** A host shared with other work, or whose operator-installed personal
  workers should be left alone, sets `SBX_AGENT_PREEMPT=0` in `/etc/sbx/host-agent.env` (default
  `1`; an empty value is the default too; any other value is refused at start, exit 2). Its agent
  then reports `limits.preempt: false`, and the control plane never lists its workers in `preempt`.
  An entry it is sent anyway is refused: the agent reports `preempt_refused` (code `busy`, reason
  `preemption is off on this host (SBX_AGENT_PREEMPT=0)`), calls no `drain-if-idle` and stops
  nothing. **The trade-off:** a system-wide build that only this host could make room for waits for
  room elsewhere (`409 no_active_slot` with `Retry-After`). `host-agent.sh --check` says which way
  the host is set (`preemption: on` or `off`), and an admin sees it as `host.<id>.preempt` in
  `mocactl sbx admin settings`. It is a host-local line that `install-host.sh --host-agent` keeps.
- **`drain-if-idle`.** After the run's stops and before its starts, the agent asks each listed
  worker whose unit is active, over its control socket (root only, local):

  ```bash
  curl -fsS --max-time 5 --unix-socket /run/sbx/workers/<worker>/control.sock \
    -X POST http://localhost/drain-if-idle
  ```

  The worker answers `{"drained":true}` only when it runs no command and holds no lease-mode VM
  (standby VMs don't count). It then refuses every new Exec with `worker_stopping: …`, which the
  relay passes on as a retryable `UNAVAILABLE`, and the client mints again and waits. On
  `drained: true` the agent stops the unit and reports `detached` with reason `preempted`. On
  anything else (`{"drained":false,"inFlight":…,"leaseVMs":…}`, no socket, an error, a timeout) it
  reports `preempt_refused` (code `busy`) and stops nothing. A drained worker whose `systemctl stop`
  fails is `preempt_refused` too: its drain undoes itself after 30 s, so nothing is half-stopped. A
  worker stopped for preemption is not started again in the same run. **Do not run the `curl` line
  by hand on a worker in use:** an idle worker drains, and refuses Execs for 30 s.

- **The back-offs** (in the control plane's memory; a restart forgets them). A worker that answered
  busy is not asked again for 60 s. An ask still unanswered 60 s after it was first listed stops
  counting, and its worker is backed off the same 60 s. A worker that preemption stopped less than
  600 s ago and that has started again since is not picked (no flapping). An ask the plan no longer
  lists (the system-wide lease ended, or it was placed elsewhere) ends; a worker not yet stopped
  keeps running. While every candidate is backed off, a kept system-wide lease reads `unavailable`
  (reason `memory` or `no_slot`) instead of `activating` with `queued: true`, for up to 60 s.
- **What follows a stop.** The control plane writes a `deactivate` record by `host:<id>` with
  `event: preempted` and `for`; `preempt_refused` writes no record. The personal build keeps its
  leases and its owner's charge, reads `unavailable` with `readinessReason: preempted`, and is
  placed again (after the system-wide builds) as soon as a holder has room. Its sandboxes keep their
  workspaces: the next token mint answers `409 template_not_active` with `Retry-After` and restarts
  the worker, and `mocactl` waits (up to 10 minutes) and runs the command then. While a worker is
  asked to make room, the mint treats it as not attached and answers the same wait.
  `mocactl sbx rm` without `--force` waits the same way (and so starts the worker again) for its
  check for unpulled changes. A mint that runs no command (`activity: false`: `sbx get`, `sbx env`)
  never waits and starts nothing.
- **The agent's journal** (`journalctl -u sbx-host-agent-wanted -u sbx-host-agent`):
  `{"agent":"preempted","worker":"<id>"}` for each stop;
  `{"agent":"preempt_refused","worker":"<id>","why":"busy"}` for a busy one
  (`"why":"SBX_AGENT_PREEMPT=0"` on a host that opted out); the error line
  `stop sbx-worker@<id>.service failed after it drained: not preempted (its drain undoes itself)`
  for a failed stop; and `"preempted":<n>` in the summary line (also counted in `stopped`).
- **To test it, make memory short on purpose.** On a test host, set `SBX_MEM_FLOOR_MIB` in
  `/etc/sbx/host-agent.env` (read at the agent's next run) so that one running personal template
  fills the host: `mocactl sbx hosts` then shows a `headroomMib` below a system-wide build's cost
  (its guest RAM plus 128 MiB), and at or above it with that worker stopped. For example, a floor of
  `memTotalMib − cost(system-wide) − cost(personal) ÷ 2`. Activate a personal template, wait for it
  to be active and idle, then activate a promoted one. The agent's journal shows `preempted`, the
  personal build reads `unavailable (preempted)`, and the promoted one becomes `active`.
  `SBX_ACTIVE_LIMIT=1` makes slots short the same way. Put the setting back afterwards.

## Template auto-install: the agent installs the workers

With `SBX_TEMPLATE_AUTO_INSTALL=1`, a registered store build's worker is installed by the host that
built it, with nobody touching the deployment. A new deployment sets it from the start
([settings](settings.md#self-serve-templates-the-template-store-and-auto-install)); an existing one
turns it on in the order of [the upgrade notes](upgrade-notes.md#turning-on-template-auto-install). It is opt-in:
re-running `setup.sh` never turns it on, because it also turns template creation off for every user
without a memory allowance ([What an admin controls](offer-templates.md#what-an-admin-controls)).
Review owners first ([owner review](template-policy.md#system-wide-templates-and-owner-review)).

What `setup.sh` writes for it (the bundle files, `SH_WORKER_TOKENS`, `SBX_WORKER_TOKEN_TTL_S`,
`SBX_EGRESS_HOSTS` for template hosts) is in
[the settings reference](settings.md#self-serve-templates-the-template-store-and-auto-install).

### Re-run the installer on each template host with the new bundle

Do it once at host setup, and again after every `setup.sh` run that changes the bundle: turning
auto-install on or off, or a change to `SBX_API_HOST`, `SBX_API_CA_FILE`, `SBX_HOST_ACTIVE_LIMIT`,
`SBX_ATTACH_HOST`, `SBX_WORKSPACE_IMAGE_MB`, `SBX_MAX_LIFETIME_DAYS`, `SBX_IDLE_CEILING_S`,
`SBX_LEASE_CACHE_DROP_S`, `SBX_LEASE_CACHE_DROP_CEILING_S`, `SBX_LEASE_FPR_ORDER`,
`SBX_LEASE_HINTS`, `SBX_LEASE_TIMING` or the attach certificate. Copy the bundle to the host and run
`install-host.sh --host-agent` on the copy (a first install also needs `--kernel`):

```bash
scp -r deploy/sbx/.generated/host-agent/<id> <host>:host-agent-bundle
ssh <host>
sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle
rm -rf ~/host-agent-bundle
```

### It merges `host-agent.env`; don't copy the bundle's file over it

The installer rewrites nine keys in the host's `/etc/sbx/host-agent.env` and keeps every other
line as it was (the memory and start settings, `SBX_DISK_FLOOR_GB`, `SBX_REGISTRY`, `GOFLAGS`, the
host's bounds, comments):

- **The bundle's five,** `SBX_API_URL`, `SBX_HOST_ID`, `SBX_ACTIVE_LIMIT`, `SBX_AGENT_INSTALL` and
  `BUILD_VM_MEMORY_BOUND`, take the bundle's values on every run. An `SBX_ACTIVE_LIMIT` or
  `BUILD_VM_MEMORY_BOUND` set by hand is replaced at the next re-run; set `setup.sh`'s
  `SBX_HOST_ACTIVE_LIMIT` or `SBX_BUILD_VM_MEMORY_BOUND` instead.
- **The four it manages itself:** `SBX_KERNEL` (`--kernel`, or the installed kernel when you leave
  it out), `SBX_API_CA_FILE` (written when the bundle has `api-ca.crt`, dropped when it has none),
  and `SBX_TEMPLATE_BUILD` and `SBX_INSTALL_HOST` (the checkout's scripts, from `--src`).

It also installs `host-agent.token`, and `worker-defaults.env` and `relay-ca.crt` into
`/etc/sbx/host-agent/` (each removed when the bundle has none). Both agent units are oneshot runs
that read `host-agent.env` each time, so nothing needs a restart (the installer enables the timers
if they are not).

**A host that is not reinstalled with the new bundle keeps `SBX_AGENT_INSTALL=0`.** That line lives
only on the host, which `setup.sh` never reaches. Such a host never installs a worker while the
control plane has the feature on:

- Its builds read `unavailable` with `readinessReason: not_installed` (its inventory says
  `agentInstall: false`).
- A new build it claims is built without `--build-tag`, so its worker is named from the image
  digest, and it is `rejected` at registration under rule `W.id`. `--check` warns of this when the
  bundle's `worker-defaults.env` was copied.
- To fix it, reinstall the host with the new bundle (`install-host.sh --host-agent`), and have the
  build's owner create it again (a rejected build is never reused).

`SBX_AGENT_INSTALL=1` with no readable `/etc/sbx/host-agent/worker-defaults.env` is refused like any
bad setting (exit 2, before any call: `SBX_AGENT_INSTALL=1 needs the host bundle`), so a host given
the new env line without the bundle fails loudly instead of half-installing. `SBX_AGENT_BUNDLE` in
`host-agent.env` moves the bundle directory (the units set `/etc/sbx/host-agent`).

### The host's own bounds

The control plane places builds; the host decides which it installs. Three `host-agent.env` lines
bound the agent's installs. Each refuses an install before any start slot or worker token is asked
for. The build is reported `refused` with code `not_agent_installable` (so it reads `unavailable`,
`not_installed`) and a reason naming the setting.

- **`SBX_AGENT_INSTALL_ONLY`:** the template ids whose workers the agent may install (comma or space
  separated). Set but empty, the agent installs nothing; unset or `*`, any. A host shared with other
  work names its own.
- **`SBX_AGENT_EGRESS`** (default `1`): `0` installs no worker whose template record asks for
  egress (`egress` not `false`, or absent), so an agent install never reuses, starts or writes a
  `moca-egress.service` another install owns. **A host that serves no `egress: true` template sets
  `SBX_AGENT_EGRESS=0`.** An empty value is the default too: write `0` to set the bound.
- **`SBX_AGENT_MAX_GUEST_MB`:** no worker whose record's `guest_ram_mb` is larger (or missing).

A bad value stops the agent at start (exit 2). `install-host.sh --host-agent` keeps these three
lines. The bounds govern installs only: a worker already installed keeps its token renewed
([Installs off, renewals on](#installs-off-renewals-on)), and a stale worker the bounds now refuse is
neither drained, reinstalled nor started by the reinstall step; an error line says so.

**With credential injection on,** run `install-host.sh --egress .generated/egress/<host id>` once on
the template host before its first `egress: true` build
([Credential injection](guest-egress.md#credential-injection---egress), "Fresh host"). It installs
`moca-egress` with no worker and creates the host CA, so the agent builds those specs with
`--egress-ca`, and its installs of them are wired to the host's `moca-egress`.

### The install

In each wanted-state run (every 15 s, and after each build poll), for each `run` worker the host
does not have:

1. **Installed or not.** A worker counts as installed when `/etc/sbx/workers/<id>.env` exists and the
   manifest (`/etc/sbx/manifest`) has no `agent-installing <id>` line (an operator's worker), or has
   its `agent-installed <id> …` line too. An `agent-installing` line alone (an install whose
   rollback never ran: the host lost power) and a token file with no env file are installed again.
2. **Its record.** The snapshot comes from this host's own template record of that build id and
   worker (`$SBX_SRV/templates/<snapshot>.json`), never from the control plane's answer. With none,
   it is reported `refused` (`no template record for this build on this host`, code `no_record`),
   which users see as `start_failed`. A memory file that does not match is refused
   (`memfile_mismatch`) before any install.
3. **A start slot.** The install takes one of the `SBX_START_CONCURRENCY` start slots, since it ends
   in a start. With none left it waits for a later run (`startQueued`).
4. **The token.** `POST /v1/hosts/<id>/workers/<worker>/token`. The answer goes to
   `/etc/sbx/workers/<worker>.token` (0600, root) and its times to `<worker>.token.times` (0600:
   `<issuedAt> <expiresAt>`, epoch seconds), each written to a temporary file and renamed.
5. **The install.** `install-host.sh --agent` with the bundle directory, `--token-file` with that
   token, `--snapshot` with the record's snapshot and `--no-wait`
   ([agent mode](#install-hostshs-agent-mode)), plus `--no-egress` when the record says
   `egress: false`, and no `--budget-mb` (so the record's `min_budget_mb`, one session).
6. **The reports.** `installed`, then `attached`, as a start reports, and an
   `{"agent":"installed","worker":"<id>"}` line. The install counts as a start (`started` and
   `installed` in the summary).

**The back-off.** A failed install (a token refused or malformed, or `install-host.sh` failing) is
reported `install_failed` with the reason (`token refused: <status> <code>`, or `install-host.sh`'s
last error line, redacted like a build's). It is logged as an error line
(`install of <worker> failed: <reason>`) and written to `/srv/sbx/install-failed/<worker>` (0600,
`<epoch s>` tab `<reason>`). The worker is not tried again for 300 s
(`{"agent":"waiting","worker":"<id>","why":"install failed <n> s ago; retried after 300 s"}`); a stamp
in the future (the clock went back) counts as expired. A successful install and the build's removal
remove the file. Two token answers are not install failures: `403 worker_tokens_off` (reported
`refused` with code `worker_tokens_off`, read as `not_installed`) and `403 forbidden` (below).

**A forbidden token.** A `403 forbidden` token answer means the worker id is not named from its
build's handle (rule `W.id`), or the control plane's last inventory from this host does not hold the
build. The agent tries no install and reports the build `refused` with code `not_agent_installable`
and the control plane's message (redacted, at most 500 characters), read as `not_installed`, with a
`{"agent":"refused","worker":"<id>","why":"worker token refused: <message>"}` line. It writes the
same back-off file (reason `token refused: 403 forbidden: <message>`), so the token is asked for
again no sooner than 300 s after (`"why":"worker token refused <n> s ago; retried after 300 s"`). A
reason that clears (the next inventory holds the build) is retried, not asked every run.

**The renewal.** In the same run, for each `agent-installed` worker that is installed and whose
build this host still holds, the agent gets a new token once half its life is gone (from
`.token.times`; a missing or malformed times file means now), and replaces both files. Each renewal
is logged `{"agent":"renewed","worker":"<id>"}`.

- A refusal or no answer keeps the old token (the worker runs on with it, and reconnects with
  whatever the file holds), with an error line
  (`token renewal for <worker> refused: <status> <code>; the old token stays`), and is retried next
  run.
- A `403` or `404` (the deployment turned worker tokens off, or the control plane no longer issues
  for the build, as for a retired build still running) is said once per worker until the answer
  changes (`/srv/sbx/renew-refused/<worker>` holds the answer said). No answer, or another status,
  is said every run.

**A renewal at each start, on a shared host.** With `SBX_SHARED`, the agent also renews a stopped
agent-installed shared worker's token just before it starts the worker, and before a reinstall for
a changed `worker-defaults.env`, which starts it too (logged with `"why":"start"`). A start there follows a stop: a release, a drain, a crash takeover onto a host
that held the build before, or an `admin move` back. The token the worker kept names the owner
epoch of its last run on this host, and the relay refuses it once the ownership record has moved on
(`attach refused for <worker>: worker token epoch is below the ownership record's`); the new token
carries the record's epoch. Before this, such a worker reconnected every 30 to 45 s, refused each
time, until its token's half-life renewal, and its sandboxes waited `activating`. A refused renewal
or no answer starts the worker on its old token, as before. `SBX_AGENT_RENEW=0` turns this off too.

### Installs off, renewals on

The renewal is not an install: it runs whatever `SBX_AGENT_INSTALL` says, and the three bounds are
not checked for it. So `SBX_AGENT_INSTALL=0`, or a tightened bound, stops new installs (and
reinstalls), but an agent-installed worker already running keeps its token renewed and keeps
running: its sandboxes are not cut off.

To drain a host of its agent-installed workers, also set `SBX_AGENT_RENEW=0` in
`/etc/sbx/host-agent.env` (default `1`; an empty value is the default too; any other value is
refused at start, exit 2). The agent then renews no token, and each agent-installed worker's token
lapses at its expiry (`SH_WORKER_TOKEN_TTL_SECONDS`, `setup.sh`'s `SBX_WORKER_TOKEN_TTL_S`;
`<worker>.token.times` says when). The relay checks a worker token only at attach: a worker
attached before the expiry runs on, and is refused at its first attach after it (a restart or a
reconnect). To end one sooner, stop or uninstall it once its sandboxes have ended, as in
[Turning auto-install off](#turning-auto-install-off). The switch only stops renewals; it never
starts an install. `host-agent.sh --check` says which way the host is set (`token renewal: on` or
`off`). It is a host-local line that `install-host.sh --host-agent` keeps.

### An operator's worker is never touched

Beyond the start and stop the agent always does (and the removal of a retired build), an operator's
worker has no `agent-` manifest lines. So it is never installed over (`install-host.sh --agent` also
refuses it), never renewed, and keeps its static relay token. That includes an operator's install of
a store build.

**Builds registered before auto-install was on** keep their image-digest worker ids. The control
plane issues no token for them (`403 forbidden`, rule `W.id`), so one not installed by an operator
is refused `not_agent_installable` with the control plane's message and reads `not_installed`. To
fix it, do one of these:

- Install it as an operator ([by hand](#installing-a-registered-builds-worker-by-hand)).
- Have its owner retire it (`mocactl sbx templates retire ID --build B`, refused
  `409 build_in_use` while a sandbox runs on it) and create it again with the same spec. A retired
  build is never reused, so this queues a fresh build.
- Change the spec or the image.

A create with the same inputs sent without a retire answers the old build (`reused`) while a host
holds its snapshot; once none does, it is a rebuild that supersedes it.

### What each reason means on a host, and how to clear it

| `readinessReason` | On the host                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Clear it                                                                                                                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_installed`   | the agent installs nothing: its `host-agent.env` says `SBX_AGENT_INSTALL=0` (or has no such line), or the control plane answered `403 worker_tokens_off` (its `SH_WORKER_TOKENS` is off: a bundle out of step with the deployment), or `403 forbidden` (code `not_agent_installable`: the journal's `worker token refused: <message>` says why: a digest-named build, above, or a control plane that has had no inventory from this host since it started, which clears itself at the retry 300 s after) | with auto-install on: merge `SBX_AGENT_INSTALL=1` into `/etc/sbx/host-agent.env`, copy `worker-defaults.env` (and `relay-ca.crt`) to `/etc/sbx/host-agent/`, restart the timers. With it off, or for `not_agent_installable`: install the worker as an operator (above), or have its owner make a new build |
| `install_failed`  | an install failed: the agent's journal (`journalctl -u sbx-host-agent-wanted -u sbx-host-agent`) has `install of <worker> failed: <reason>`, and `/srv/sbx/install-failed/<worker>` holds the same reason                                                                                                                                                                                                                                                                                                | fix the cause the reason names (`404 unknown_build`: the build is not registered any more; a `403 forbidden` is not an install failure but `not_installed`, above), then wait 300 s, or delete `/srv/sbx/install-failed/<worker>` to retry at the next run                                                  |
| `start_failed`    | `systemctl start sbx-worker@<worker>` failed (error line `start sbx-worker@<worker>.service failed`), or `no_record`: no template record of that build and worker under `/srv/sbx/templates/`                                                                                                                                                                                                                                                                                                            | `journalctl -u sbx-worker@<worker>`, fix the worker; the next run starts it again. For `no_record`, restore the record, or have the owner make a new build                                                                                                                                                  |

### A changed `worker-defaults.env`

Each `agent-installed` line records the sha256 of the `worker-defaults.env` it was installed with.
When the bundle's copy differs (after a `setup.sh` change copied to the host), the agent, with
`SBX_AGENT_INSTALL=1`, installs each such worker again (`install-host.sh --agent … --force`) with the
new defaults. A reinstall restarts the worker, so it counts as a start: it takes a start slot
(`SBX_START_CONCURRENCY`), is reported `attached`, and is logged
`{"agent":"reinstalled","worker":"<id>","why":"worker-defaults.env changed"}`.

- **A stopped worker** is reinstalled only when its build is wanted (in `run`, not graced, its memory
  file matching): the reinstall is its start. One not wanted is left alone until it is. One that
  cannot be reinstalled (no template record of the wanted build, no token file) is started as it is,
  with the old defaults, and an error line says why.
- **A running worker** is reinstalled only once it is idle. With a start slot free, the agent asks it
  to drain (`drain-if-idle`, as for [preemption](#priority-and-preemption)); drained, it is stopped
  and reinstalled in the same run. Busy, or with no slot free, it keeps running with the old
  defaults, logged
  `{"agent":"waiting","worker":"<id>","why":"worker-defaults.env changed: reinstalled once idle"}`
  (or `… when a start slot is free`), and is tried again at the next run.
- **A failed reinstall** leaves no worker (`install-host.sh` rolls an agent install back): a stop it
  made is reported `detached`, and it is `install_failed` with the reason
  `reinstall for changed worker-defaults.env: <why>` and the usual 300 s back-off. The worker is then
  installed again, after the back-off, as any missing one is.
- **With `SBX_AGENT_INSTALL=0`** nothing is reinstalled: agent-installed workers keep their old
  defaults.

### Turning auto-install off

A `setup.sh` run with `SBX_TEMPLATE_AUTO_INSTALL` unset or `0` prunes `SH_WORKER_TOKENS` from
`sbx-settings`. The control plane issues no more worker tokens and the relay stops admitting them:
the relay rolls with the change, and every agent-installed worker is refused when it reconnects, so
its build stops serving sandboxes. Where the live `sbx-settings` has `SH_WORKER_TOKENS=1`, the run
says so:
`WARNING: SBX_TEMPLATE_AUTO_INSTALL is off but the live sbx-settings has SH_WORKER_TOKENS=1: agent-installed workers will be refused by the relay after this run. …`
It goes ahead: turning it off is your decision.

1. Copy each template host's new bundle (with its `SBX_AGENT_INSTALL=0`) and reinstall the agent, as
   [above](#re-run-the-installer-on-each-template-host-with-the-new-bundle).
2. On each template host, find the agent-installed workers
   (`grep '^agent-installed ' /etc/sbx/manifest`).
3. Once each one's sandboxes have ended, either:
   - uninstall it, `sudo deploy/sbx/install-host.sh --uninstall <worker> --keep-shared` (the agent,
     which installs nothing now, reports its build `not_installed`); or
   - reinstall it as an operator's worker with a static relay token
     ([by hand](#installing-a-registered-builds-worker-by-hand): its id in `SBX_WORKERS`, a
     `setup.sh` run, then `install-host.sh` with its bundle and `--snapshot <snapshot>`).

Turning auto-install on again needs neither: the agent renews the tokens of the workers it still
holds, and installs the uninstalled ones again.

### `install-host.sh`'s agent mode

The host agent uses this mode to install a store build's worker itself, with auto-install on. You
never run it yourself.

```bash
install-host.sh --agent DIR --token-file /etc/sbx/workers/<worker>.token --snapshot <snapshot> --no-wait [--no-egress] [--force]
```

- **`DIR`** is the host bundle (the agent passes `SBX_AGENT_BUNDLE`, `/etc/sbx/host-agent`). Its
  `worker-defaults.env` holds exactly `RELAY_ADDR`, `RELAY_TLS`, `SH_WORKSPACE_IDLE`,
  `SH_WORKSPACE_IMAGE_MB`, `SH_LEASE_IDLE_CEILING_S`, `SH_LEASE_CACHE_DROP_S`,
  `SH_LEASE_CACHE_DROP_CEILING_S`, `SH_LEASE_FPR_ORDER` and, when set, `SH_LEASE_HINTS`,
  `SH_LEASE_TIMING`, `SH_WORKER_SELF_FENCE_SECONDS`, `SH_EXEC_FSYNC_SECONDS` and
  `SH_RELAY_LIVENESS` (`0` or `1`), checked as a worker
  bundle's are. Any other key, `SANDBOX_TOKEN` and
  `SANDBOX_ID` included, is refused. It may also hold a `relay-ca.crt`. The worker id is the
  template record's `worker`, which must be a template worker's (`sbx_<template>_<12 hex>`).
- **`--token-file`** names the worker token the agent wrote. It must be exactly
  `/etc/sbx/workers/<worker>.token`, a regular file of mode 0600 holding a three-part JWS (checked
  for shape only; the relay verifies it). The worker's env file names it (`SANDBOX_TOKEN_FILE`) and
  has no `SANDBOX_TOKEN`.
- **`--no-wait`** restarts the worker without waiting for it to attach. It also works with a worker
  bundle.
- **Boot.** An agent install never enables the unit for boot: the wanted state decides what runs.
- **Ownership.** It refuses a worker an operator installed, before writing anything. An operator's
  install over an agent's worker takes it over (drops its agent lines and token file) only once its
  own restart succeeded.
- **The manifest marks the agent's workers:** `agent-installing <worker>` when the install starts,
  and `agent-installed <worker> <sha256 of worker-defaults.env>` only once the install is done (the
  worker stayed attached, or, with `--no-wait`, `systemctl restart` succeeded). A worker counts as
  installed only with both.
- **A failed agent install** removes everything it wrote for its worker (the unit's slice, egress
  drop-in, relay CA copy, env file, token file and manifest lines), as `--uninstall --keep-shared`
  does, and keeps the shared units and `moca-egress`. Without `--no-wait`, a worker that does not
  stay attached is a failed install too. Its last line says so; the reason is the `install-host.sh`
  error line before it. An operator's failed install is left in place.

`template-build.sh --build-tag HEX12` is the agent's too. With `SBX_AGENT_INSTALL=1` it builds every
claimed build with the first 12 hex after the `b-` of its handle, which names the build's snapshot,
record and worker per build (`<id>-<HEX12>`, `sbx_<id>_<HEX12>`), not per image.

## Removing the agent

```bash
sudo deploy/sbx/install-host.sh --uninstall-host-agent
```

It disables both timers and removes exactly the files the installer recorded (the `host-agent` lines
of `/etc/sbx/manifest`): the env file, token, API CA, `/etc/sbx/host-agent/`'s files, the two
scripts and the six units (`sbx-shared-recover.path` and `.service` among them). The agent's state
under `/srv/sbx` stays. The shared workers' start-gate drop-ins stay too: after a reboot those
workers stay stopped until the host agent is installed again
([Shared-root recovery](#shared-root-recovery)). Then drop the host from
`SBX_TEMPLATE_HOSTS` and re-run `setup.sh` to revoke its token.

- **An agent installed by hand, without the installer,** has no such lines: run
  `install-host.sh --host-agent` over it once first, or remove its files by hand
  ([the list above](#what-the-installer-sets-up-for-a-manual-install)).
- **The workers it installed stay installed.** Run `install-host.sh --uninstall <worker>` for each
  one (their ids are the `agent-installed` lines of `/etc/sbx/manifest`).
