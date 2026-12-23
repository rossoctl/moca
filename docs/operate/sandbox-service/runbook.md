---
sidebar_position: 4
title: Moca Sandbox runbook
description: Day-to-day operation of a Moca Sandbox deployment — upgrades, lifetimes, users, declared templates, key rotation, the janitor, status, limits, outages and uninstalling.
---

# Moca Sandbox runbook

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Limits operators must know](#9-limits-operators-must-know).

This runbook is for the operators of a Moca Sandbox deployment: the sandbox control plane, the
relay and Redis in one namespace of an OpenShift cluster, and template workers plus the janitor on
KVM hosts. It holds the day-to-day procedures. To install, see [Install Moca Sandbox](install.md);
every input, with its default and rule, is in [Moca Sandbox settings](settings.md); users have
[the user guide](../../sandbox/user-guide.md).

Throughout:

- `<env file>` is your settings file outside the repository
  ([Install, step 1](install.md#1-write-the-env-file)), `<host>` a KVM host, `<checkout>` this
  repository on that host, and `<id>` a worker id.
- `CP` is the control plane's URL, and `HDR` a 0600 file with one line,
  `Authorization: Bearer <an admin's session token>`, so the token never appears in argv.
- Keep `deploy/sbx/.generated/` between runs: `setup.sh` reads the bundles it last wrote there (it
  is gitignored).

## Find your task

| I want to…                                   | Go to                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check that everything is healthy             | [Status and the audit lines](#8-status-and-the-audit-lines), [Live smoke](live-checks.md#live-smoke)                                                    |
| Let a user in, or remove one                 | [Adding or removing a user](#4-adding-or-removing-a-user)                                                                                               |
| Add, update or remove a declared template    | [Adding, updating and removing a template](#5-adding-updating-and-removing-a-template), [Checking the templates](live-checks.md#checking-the-templates) |
| Run self-serve templates                     | [Template hosts and auto-install](template-hosts.md), [Offer templates to every user](offer-templates.md)                                               |
| Change the template policy or trust          | [Template policy and provenance](template-policy.md)                                                                                                    |
| Upgrade                                      | [Upgrading](#2-upgrading), [Upgrade notes](upgrade-notes.md)                                                                                            |
| Harden the deployment                        | [Hardening checklist](hardening.md)                                                                                                                     |
| Change the sandbox lifetime                  | [Changing the sandbox lifetime](#3-changing-the-sandbox-lifetime)                                                                                       |
| Rotate keys                                  | [The signing key](#6-rotating-the-signing-key), [the credential KEK](#rotating-the-credential-kek)                                                      |
| Change what guests may reach, or credentials | [Guest egress and credentials](guest-egress.md)                                                                                                         |
| Look into a user's problem                   | [Diagnose a user's issue](diagnose-issues.md)                                                                                                           |
| Handle a host outage or a full disk          | [A KVM-host outage](#10-a-kvm-host-outage), [The disk filling up](#11-the-disk-filling-up)                                                              |
| Tune the host                                | [KVM host tuning and sampling](host-tuning.md), [Limits](#9-limits-operators-must-know)                                                                 |
| Export or verify provenance records          | [Provenance records](template-policy.md#provenance-records-export-verify-and-redact)                                                                    |
| Uninstall                                    | [Uninstalling](#12-uninstalling)                                                                                                                        |

Tested on a running deployment at v0.12.0, 2026-12-09: §4's `admin subjects` commands, and
`status.sh` from both sides.

## 1. Deploy from scratch

Follow [Install Moca Sandbox](install.md): the env file, `setup.sh`, a snapshot and a worker per
template, the janitor, and the checks. What a worker install does beyond those steps:

- **Snapshots** must come from a current `build-snapshot.sh`: an older snapshot has no guest egress
  listener ([Guest egress](guest-egress.md#guest-egress)). Every curated template carries `bash`,
  `git`, `tar` and `ripgrep`.
- **The guest RAM** (`SH_GUEST_RAM_MB`) is taken from the snapshot's `manifest.json`
  (`guest_ram_mb`), never set by hand: a snapshot without it is refused. The memory budget's rules
  are in [What install-host.sh installs](settings.md#what-install-hostsh-installs-on-a-kvm-host).
- **A template record.** When `<image>` was built by
  `deploy/sbx/template-onboarding/template-build.sh`, its record
  (`/srv/sbx/templates/<image>.json`) is wired into the worker env (`SH_TEMPLATE_RECORD`,
  `SANDBOX_TEMPLATE`), so the worker checks the record against its snapshot at every start. A
  record for another worker is refused before anything is written.
- **Under a host agent**, install with
  `sudo SBX_WORKER_AT_BOOT=0 <checkout>/deploy/sbx/install-host.sh ...`
  ([Activation](template-hosts.md#activation-the-agent-runs-the-workers-the-control-plane-wants)),
  and install a registered build's worker with `--no-wait`
  ([by hand](template-hosts.md#installing-a-registered-builds-worker-by-hand)).

**Which `mocactl` users install.** The default channel, the latest release, carries `mocactl sbx`
([Install, log in and bring a repository up](../../sandbox/how-to/set-up.md)). A `mocactl` older
than v0.7.0 has no `sbx`: a bare `mocactl sbx` says `unknown command "sbx"`.

## 2. Upgrading

**An image upgrade** (a new `SBX_IMAGE`): set it in `<env file>` and re-run `setup.sh`.

- A changed image rolls the control plane and the relay, and so does a change to what both read
  (the token issuer, the signing keyset, the attach or exec certificate).
- `SBX_MAX_INFLIGHT`, which only the relay reads, rolls the relay alone.
- Workers keep running, and attach again when the relay comes back. Execs running through the old
  relay pod end with it (the worker kills a dropped stream's Execs), so apply these changes when
  nothing long is running.
- Any other setting (templates, subjects, quotas, lifetimes) rolls the control plane alone, and
  running Execs carry on.

**Maintenance: stopping new work before a restart.** The policy's `maintenance` flag closes the gap
between reading 0 live sandboxes and restarting, in which a create could land. While it is set, a
`POST /v1/sandboxes` and an activation (the activate route, and the lease a sandbox create takes
on first use) are refused `503 maintenance` with `Retry-After: 30`. Execs, deletes,
lease releases and every read go on, so nothing already running is disturbed. It is a policy change
like any other: admin-only, recorded, and set with the compare-and-set `PUT /v1/policy`
([Writing the policy](template-policy.md#writing-the-policy)), or with mocactl:
`mocactl sbx policy maintenance on`, and `off` to clear it. With curl:

```bash
# On: $CP and $HDR as at the top of this page. Clearing it is the same with `maintenance: false`.
curl -fsS -H @"$HDR" "$CP/v1/policy" > policy.json
jq '.policy + {maintenance: true}' policy.json > new-policy.json
curl -sS -o put.json -w '%{http_code}\n' -X PUT -H @"$HDR" -H 'Content-Type: application/json' \
  --data @new-policy.json "$CP/v1/policy?expect=$(jq -r .digest policy.json)"
# Then drain: 0 live sandboxes, and the restart cannot race a create.
curl -fsS -H @"$HDR" "$CP/v1/sandboxes?all=1" | jq '[.sandboxes[] | select(.state == "ready")] | length'
```

`mocactl sbx policy` prints `maintenance ON` while it is set. Read it back after you turn it on, and
again after you clear it, because nothing else expires the flag: a control-plane restart keeps it
(it is stored with the policy). A deployment with no policy store (`SH_PROVENANCE_DIR` unset, so no
templates are stored) cannot hold it and is never in maintenance. It does not stop a template
build: a build runs on its host, which a control-plane or relay restart does not touch.

**The release listener's Secret.** The control plane's credentials volume names
`moca-relay-release` as an optional source (mounted only when the Secret exists), with
`SBX_RELEASE_CONTROL` on or off. The first `setup.sh` run of a release that adds it rolls the
control plane once, even with nothing else changed
([the release listener](#the-release-listener)).

**Moving to idle lifetimes.** On a deployment set up before idle lifetimes, the first run of the
current `setup.sh` changes every worker's idle from 216 h to 768 h at the defaults, and starts idle
lifetimes: the control plane counts idle time only when `SH_SANDBOX_MAX_LIFETIME_SECONDS` is set,
and keeps the old absolute lifetime otherwise. Until you can reinstall the hosts, run with idle
lifetimes off. That writes no `SH_SANDBOX_MAX_LIFETIME_SECONDS` and keeps every worker's idle at
216 h (at the defaults), so no host changes, and routine runs (enrolling a user, a quota change)
need no ack:

```bash
SBX_MAX_LIFETIME_DAYS=off deploy/sbx/setup.sh --env-file <env file>
```

On the day you reinstall the hosts, set a number again, then in this order:

```bash
SBX_ACK_HOSTS=1 deploy/sbx/setup.sh --env-file <env file>
```

then re-run `install-host.sh` with the new bundles on every host **the same day**, and then run
`status.sh` and check that it prints no `worker idle` WARNING
([§3](#3-changing-the-sandbox-lifetime)).

**From static client tokens.** A deployment from before `mocactl sbx login` used static client
tokens (`SBX_CLIENTS`), which `setup.sh` now refuses. Unset `SBX_CLIENTS`, move `SBX_IMAGE` to a
current image, and run with `SBX_ACK_HOSTS=1`, because those worker bundles lack the workspace idle
time and every host must be reinstalled:

```bash
SBX_ACK_HOSTS=1 deploy/sbx/setup.sh --env-file <env file>
```

Then re-run `install-host.sh` with the new bundle for every worker; it refuses an old bundle. The
run deletes the static client tokens and their bundles, and removes the relay's old exec token
(`MOCA_RELAY_EXEC_TOKEN`), which nothing uses now, once the new relay is up. **Old workspaces are
not migrated:** each sandbox now has a workspace key of its own, which no old workspace matches, so
tell users to pull their work out first.

**The worker binary.** `install-host.sh` runs Moca Sandbox's own build at `SBX_WORKER_BIN` (default
`/usr/local/libexec/sbx/microvm-worker`), not `/usr/local/bin/microvm-worker`. On a host installed
before this, build it there ([Install, Before you begin](install.md#before-you-begin)) before you
re-run `install-host.sh`, or the install refuses. A new worker binary takes effect when its workers
restart.

**The host scripts on a template host.** The host agent runs `template-build.sh` and
`install-host.sh` from the checkout at `/srv/sbx/src` (its unit's `SBX_TEMPLATE_BUILD` and
`SBX_INSTALL_HOST`), not from the checkout you upgrade from. On each template host, update
`/srv/sbx/src` to the release's commit with every upgrade. Nothing updates it for you.

**Redis's image and its data.** The base runs Valkey 9, which **cannot read RDB format 12**, the
format Redis 7.4 writes. On a namespace whose data a Redis 7.4 wrote, Valkey's AOF load aborts
(`Can't handle RDB format version 12`) and `redis-0` crash-loops, taking the control plane down with
it. Until a migration exists, keep such a namespace on Redis 7: set `SBX_REDIS_IMAGE` to the digest
it ran, for example
`docker.io/redis:7-alpine@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499`.

- With `SBX_REDIS_IMAGE` unset, `setup.sh` refuses, before it applies anything, when the namespace's
  `redis` StatefulSet runs an image other than Valkey, and names that image.
- Before any Redis image change, take a copy of `/data` (`BGSAVE`, then `dump.rdb` and
  `appendonlydir`).
- The StatefulSet is OrderedReady: a `redis-0` that crash-loops on the old revision is never
  replaced, so `setup.sh`'s rollout wait times out. Then delete the pod
  (`kubectl -n <namespace> delete pod redis-0`; its PVC stays) and re-run `setup.sh`.

**Redis's memory limit.** `setup.sh`'s `redis.conf` sets `maxmemory 200mb` with
`maxmemory-policy noeviction`, under the container's 256 MiB limit. A full Redis refuses writes (the
control plane answers `503 redis_unavailable`) and evicts nothing, instead of being OOM-killed with
every sandbox record and login. A new namespace gets it at Redis's first start. An existing one
does not, because the Secret's change does not restart `redis-0` (the StatefulSet has no settings
hash). Apply it live, `kubectl -n <namespace> exec redis-0 -c redis -- redis-cli CONFIG SET maxmemory
209715200` and `… CONFIG SET maxmemory-policy noeviction` (`REDISCLI_AUTH` is set in the container),
or let the next restart read the file. Check with `CONFIG GET maxmemory`. If you raise the
container's memory limit, raise `maxmemory` with it.

**A host bundle change.** Re-run `install-host.sh` with the new worker bundle whenever `setup.sh`
says so, and in particular after a change to a lease setting that reaches the workers
(`SBX_LEASE_CACHE_DROP_S`, `SBX_LEASE_CACHE_DROP_CEILING_S`, `SBX_LEASE_FPR_ORDER`,
`SBX_LEASE_HINTS` or `SBX_LEASE_TIMING`): a running worker keeps its old values until then, and
`setup.sh` warns and names the hosts. A worker binary from before `SBX_LEASE_HINTS=on` refuses to
start with it: rebuild the binary first (`install-host.sh` refuses to install one with `on`). Re-run
`install-host.sh --janitor` with the new janitor bundle after a change to
`SBX_JANITOR_WAIT_MINUTES`, `SBX_TOKEN_TTL_MINUTES` (its default wait follows the lifetime),
`SBX_API_HOST` or `SBX_API_CA_FILE`. `status.sh --host` warns when a host's installed janitor wait
no longer exceeds the token lifetime plus 30 s, or, when the policy allows a lease mode (the
default), that plus `SBX_IDLE_CEILING_S`.

**A worker's old jail path.** A worker installed when the jail path was the worker id has its jail
at `/srv/sbx/jail/<id>`; a reinstall moves it to `/srv/sbx/jail/j<12 hex of the id>`. Re-running
`install-host.sh` for that worker, or `--uninstall <id>`, removes the old `/srv/sbx/jail/<id>` (only
that path, once the worker is stopped) and logs `removed <path>`. Its workspace data is not touched.

**Rolling a worker back to a binary without lease mode, then forward again.** Every worker with
lease mode writes `<workspace root>/.lease-state/.boot` at boot, `lease=on` or `lease=off`. A
lease-on boot after a lease-off one first marks every known lease state `root_wrote`, because a
lease-off worker runs per-`Exec` commands as root without recording it. A binary without lease mode
writes no marker, so while a host runs one, the marker can still say `lease=on`.

- A rollback alone is safe: the old binary has no lease mode.
- Rolling forward is safe too, as long as it goes through `install-host.sh`. Every worker install
  deletes `.lease-state/.boot` before it restarts the worker (a symlinked marker goes as the link; a
  symlinked `.lease-state` is refused), so the first new boot finds no marker and marks every known
  state. A rollback done with an older `install-host.sh` leaves the marker, and the next forward
  install clears it.
- Never roll forward by replacing `SBX_WORKER_BIN` and restarting the unit alone. If that happened,
  stop the worker, delete `/srv/sbx/workspaces/<id>/.lease-state/.boot`, and start it again.

## 3. Changing the sandbox lifetime

Two settings ([their rules](settings.md#lifetimes-tokens-and-certificates)):

- `SBX_LIFETIME_DAYS` (default 7) is the default idle lifetime: a sandbox ends after that many days
  without use.
- `SBX_MAX_LIFETIME_DAYS` (default 30) is the longest an owner may pick. Each worker's idle reclaim,
  `SH_WORKSPACE_IDLE`, is that plus two days. The default must not exceed the maximum.
  `SBX_MAX_LIFETIME_DAYS=off` keeps idle lifetimes off, with the idle at `SBX_LIFETIME_DAYS` plus two
  days ([§2](#2-upgrading)).

**Changing only `SBX_LIFETIME_DAYS`** touches no host: re-run `setup.sh` and the control plane rolls.

**Raising `SBX_MAX_LIFETIME_DAYS` means reinstalling every host's workers.** The control plane takes
the new maximum at once, but a running worker keeps the idle it was installed with until
`install-host.sh` is re-run on its host. After a raise, that idle can be shorter than a live
sandbox's lifetime, and the worker would reclaim its workspace. So `setup.sh` refuses a maximum that
raises the idle in the bundles it last wrote, unless you acknowledge it:

```bash
SBX_ACK_HOSTS=1 deploy/sbx/setup.sh --env-file <env file>
```

Then, right after, re-run `install-host.sh` with the new bundle for each worker the run names. The
check reads the bundles in `deploy/sbx/.generated/workers/`. Without that directory, a run on an
existing deployment that turns idle lifetimes on or changes the maximum is refused unless you set
`SBX_ACK_HOSTS=1` (then reinstall every host) or `SBX_MAX_LIFETIME_DAYS=off`.

**Lowering the maximum** needs no ack and touches no host at first. Sandboxes keep the deadlines set
under the old maximum (the control plane never shortens a deadline), and a shorter idle would
reclaim their workspaces. So the run keeps the bundles' idle at the highest they hold and logs
`kept at <old>h until SBX_LOWER_WORKSPACE_IDLE=1`. Once the old maximum has passed since that run:

```bash
SBX_LOWER_WORKSPACE_IDLE=1 SBX_ACK_HOSTS=1 deploy/sbx/setup.sh --env-file <env file>
```

That writes the shorter idle into the bundles; the hosts take it when `install-host.sh` is next run
on them.

- **Never set `SBX_LOWER_WORKSPACE_IDLE=1` before the old maximum has passed:** a routine reinstall
  would then give the hosts the shorter idle early.
- **Pass it on the command line for that one run;** do not keep it in the env file. The env file is
  sourced with `set -a`, so kept there it makes a later lowering skip the "kept" step and, with
  `SBX_ACK_HOSTS=1` also in the file, write the shorter idle at once.
- **Keep `deploy/sbx/.generated/workers/` until the old maximum has passed:** the kept idle lives
  only in those bundles. The live `sbx-settings` already holds the lower maximum, so a run with the
  directory lost floors the idle at that lower maximum and cannot see the deadlines set under the
  old one. If it is lost in that window, do not reinstall any host until the old maximum has
  passed.

`status.sh` prints `worker idle <id>: ...` for each host, and a WARNING when a worker's idle does
not exceed the maximum.

## 4. Adding or removing a user

Users are `SBX_ALLOWED_SUBJECTS`: comma-separated `github:<numeric id>` or `oidc:<provider sub>` (a
mixed list is accepted), no spaces. Look a GitHub id up with `gh api users/<login> --jq .id`. A user
who is not enrolled is told their own subject by `mocactl sbx login`. The model behind this section
(who is enrolled, who is an admin, the installer token, what a removed user leaves behind) is in
[Users, enrollment and roles](../../reference/users-and-roles.md).

Edit the list and re-run `setup.sh`. The control plane rolls with the new list:

- **Adding** takes effect as soon as the rollout ends.
- **Removing** refuses every sandbox route (create, list, mint) at once, and the user's login at
  its next refresh. A sandbox token already issued keeps working until it expires: **within one
  token lifetime plus 30 s** (`SBX_TOKEN_TTL_MINUTES`, 15 minutes by default), and a command still
  running then is cancelled. The user's sandboxes are not deleted. Delete them as an admin
  (`mocactl sbx list --all`, `mocactl sbx rm --force <sandbox id>`) if their work must go. The
  `--force` is needed: `rm` first checks a sandbox for work not yet pulled, which takes a sandbox
  token, and an admin is never minted one for another user's sandbox.
- **The refused refresh is audited.** The control plane records it in the Redis audit stream
  `sh:cp:audit` as `refresh_revoked` with `reason: not_enrolled`, and revokes the login's refresh
  family, so the client's last refresh token is later refused as `revoked`, not as reuse.

Admins (`SBX_ADMIN_SUBJECTS`) may list, read and delete every sandbox, but never mint a token for
another user's: they cannot run commands in another user's code.

**Enrollment and admins through the API** (on a deployment with a template store,
`SBX_TEMPLATE_STORE=1`). The settings above stay the bootstrap. An admin named in
`SBX_ADMIN_SUBJECTS` adds to them without a `setup.sh` run (an API-granted admin cannot change
access: `403`). Each change is a record on the `members` provenance stream:

```bash
mocactl sbx admin subjects                                   # who is enrolled, and how
mocactl sbx admin subjects enroll github:<id>                # or unenroll; oidc:<sub> too
mocactl sbx admin subjects grant github:<id> --until 1h      # a temporary admin: lapses by itself (365d at most)
mocactl sbx admin subjects revoke github:<id>
```

- **Each change reads the subjects first** and prints `old -> new` with its record. If the subject
  changed between that read and the write (another admin at the same moment), it says so and exits
  1: check, and write again. A login issued for another deployment (another control plane or
  issuer) is refused before the write.
- **It takes effect at the subject's next request.**
- **Bootstrap subjects.** A subject in `SBX_ALLOWED_SUBJECTS` or `SBX_ADMIN_SUBJECTS` cannot be
  unenrolled or revoked this way (`409 bootstrap_subject`): change the settings for those. Enrolling
  one of them writes nothing (it is already enrolled).
- **Before you remove a subject from the settings,** check its `storeEnrolled` in
  `mocactl sbx admin subjects --json` (`enrolled (env, api too)` in the list). If true, the store
  still enrolls it, so unenroll it through the API once the settings no longer name it.
- An admin cannot revoke its own role. A subject holding an admin grant cannot be unenrolled while
  it does (`409 admin_granted`): revoke the role first.
- **If the store's `members.json` cannot be read** (damaged by hand, a bad restore), the subjects in
  the settings keep working, with a warning in the control plane's log (once a minute at most),
  while API enrollments and grants do not count (those subjects are refused) until the file is
  restored. The settings stay the way back in.

**What this changes for you:**

- **Who controls access.** Without a store, every enrollment or admin change is a `setup.sh` run.
  With one, an admin named in `SBX_ADMIN_SUBJECTS` enrolls subjects and grants admin through the
  API. The record on the `members` stream is then the trace, so read it (`GET /v1/subjects`, the
  [provenance export](template-policy.md#export)) as part of any access review.
- **Roles come from the store, not the login.** With a store, the control plane replaces a token's
  `roles` claim, on every request, with the subject's roles now (the settings plus the store's
  grants). Two consequences:
  - **A login minted as a user acts as an admin** if its subject holds an API admin grant. Check
    `GET /v1/subjects` before you treat a login as user-only.
  - **Revocation is immediate.** Removing a subject from `SBX_ADMIN_SUBJECTS` (a `setup.sh` run), or
    revoking an API grant, takes effect at the subject's next request, even for an admin token that
    is still valid. But `setup.sh` cannot remove an API grant (those live in the store, on its
    volume), so after removing an admin from the settings, check `GET /v1/subjects` for API admins
    too. For a temporary admin, prefer an API grant with `--until`: it lapses by itself.

## 5. Adding, updating and removing a template

This section covers **declared** templates: the entries in `SBX_TEMPLATES_FILE`, each served by a
worker in `SBX_WORKERS`. For templates users create in the template store, see
[Template hosts and auto-install](template-hosts.md) and
[Template policy and provenance](template-policy.md); to choose between the two, see
[Offer templates to every user](offer-templates.md). The template onboarding folder,
`deploy/sbx/template-onboarding/` (its `GUIDE.md` and `ONBOARDING.md`), is the long form, with the
tools that do the steps below: `template-build.sh` (the snapshot, checked in a microVM) and
`template-register.sh` (the two lists).

A template is an id clients choose (`mocactl sbx create --template <id>`,
`POST /v1/sandboxes {template}`), served by one worker running one snapshot. A sandbox keeps the
worker it was created on for its whole life, whatever later happens to its template's entry.

**Adding a template:**

1. Build its snapshot on the KVM host ([Install, step 3](install.md#3-build-a-snapshot-for-each-template)),
   named `<image>`. An image built from a container image for a benchmark (one that refuses agent
   commits, with a read-only rootfs) usually needs
   `build-snapshot.sh --skip-git-identity-check --guest-home /tmp/home`, and
   `--vcpus N --guest-ram-mb M` for its size (and `--workspace-mb N` for a `/workspace` larger than
   the default 2048 MiB).
2. Pick a worker id (`^[A-Za-z_][A-Za-z0-9_]*$`, say `sbx_node22`) and add it to `SBX_WORKERS`.
3. Add its entry, `{ "id", "worker", "description", "tools" }`, to `SBX_TEMPLATES_FILE`. One
   template per worker; every worker in the list.
4. Re-run `setup.sh`: it mints the worker's token and writes its bundle. It rolls the control plane
   but not the relay ([§2](#2-upgrading)), so running `Exec`s on every template carry on.
5. Install the worker with that bundle and `--snapshot <image>`
   ([Install, step 4](install.md#4-install-a-worker-for-each-template)). A new worker's token reaches
   the relay when the kubelet syncs the Secret, about a minute, so its first attaches may be
   refused; `install-host.sh` waits. Without `--budget-mb` the worker gets one session's worth at
   least; pass it to size the worker for concurrent use ([§9](#9-limits-operators-must-know)).
6. Check it with `deploy/sbx/templates-check.sh`
   ([Checking the templates](live-checks.md#checking-the-templates)).

**Updating a template** (a new image or snapshot) is versioned. Never point a worker that serves
sandboxes at another snapshot, or their commands change environment mid-work. Instead:

1. Build the new snapshot under a new `<image>` name.
2. Add a new worker id for it (say `sbx_node22_v2`) to `SBX_WORKERS`, keeping the old one.
3. Change the template's `worker` in `SBX_TEMPLATES_FILE` to the new id. The old worker serves no
   template now, but stays in `SBX_WORKERS`, so it keeps its token and its sandboxes keep working.
4. Re-run `setup.sh`, install the new worker (steps 4-5 above), and check it (step 6). New sandboxes
   of the template go to the new worker; existing ones stay on the old.
5. Retire the old worker once it serves no live sandbox: `GET /v1/janitor/sandboxes` (with the
   janitor's token) lists each live sandbox with its `wrk`, and `mocactl sbx list --all` (as an
   admin) shows their templates. Then remove it as below.

Both workers hold their snapshot's memory file in RAM (it is the guest's whole RAM image) until the
old one is retired, so the host needs room for both.

**Removing a template** (or a retired worker) is the reverse of adding one. Drop it from both lists
and re-run `setup.sh`, which revokes the worker's token and deletes its bundle, so it cannot attach
again. Then run `sudo <checkout>/deploy/sbx/install-host.sh --uninstall <id>` on its host. Its
sandboxes stop working at once (no worker serves them): tell their owners to pull first. With egress
credentials on (`SBX_EGRESS_CREDENTIALS=1`), a worker that serves no template is no egress worker,
so its remaining sandboxes get no stored credential (as if their owners had none), and credentialed
hosts answer them `401` until it is retired.

**One control plane process per template store** (a deployment with `SBX_TEMPLATE_STORE=1`).
Activation's quota and placement check and its lease write run under a lock inside the control
plane process. That is enough because one process owns the store: the Deployment runs one replica,
and the template store's volume is ReadWriteOnce with `strategy: Recreate`, so no second pod writes
it, even during a rollout. Keep it that way. A control plane with more than one replica, or a
rolling update, on one store would need a store-level lock.

## 6. Rotating the signing key

The control plane signs sandbox tokens with one Ed25519 key, `SH_SESSION_TOKEN_PRIVATE_KEY` in the
`moca-mu1` Secret. The relay verifies with its public half, in `sbx-token-keys`. **`setup.sh` keeps
exactly one key:** every run rewrites `sbx-token-keys` with the current key alone, so a second key
added by hand is removed by the next run. Rotation is therefore a key replacement, and a hard cut
with no overlap window:

```bash
kubectl patch secret moca-mu1 -n <namespace> --type=merge \
  -p '{"data":{"SH_SESSION_TOKEN_PRIVATE_KEY":null}}'
deploy/sbx/setup.sh --env-file <env file>
```

Remove that one key only: `moca-mu1` also holds the janitor's token (`SH_JANITOR_TOKEN`), which
deleting the whole Secret would rotate too. The run generates a new key, publishes its public half
as the whole keyset, and rolls the relay and the control plane (both pods' settings hashes cover
the keyset).

What users see:

- `mocactl` mints a fresh sandbox token for its calls, and mints again once when the relay refuses
  a token before the call started, so users carry on with the new key.
- Refresh tokens are not signed and survive.
- A token minted with the old key is refused by the new relay (an unknown key id): a direct client
  must run its `SBX_TOKEN_CMD` again. No old-key token outlives one token lifetime in any case.
- The relay's rollout ends the Execs running through it (the worker kills a dropped stream's
  Execs), so rotate when nothing long is running.

**The janitor's token** rotates the same way, plus a restart, because the control plane reads it
only at boot and it is not in the settings hash:

```bash
kubectl patch secret moca-mu1 -n <namespace> --type=merge -p '{"data":{"SH_JANITOR_TOKEN":null}}'
deploy/sbx/setup.sh --env-file <env file>
kubectl rollout restart deployment/moca-control-plane -n <namespace>
```

Then re-run `install-host.sh --janitor` with the new janitor bundle on every host. Until then, each
janitor run there logs `skipped` (refused) and removes nothing.

## Rotating the credential KEK

This applies only with egress credentials on (`SBX_EGRESS_CREDENTIALS=1`;
[Guest egress and credentials](guest-egress.md)). `SH_CREDENTIAL_KEK` in the `sbx-egress` Secret
opens every stored credential. The store, a PVC or Vault, holds ciphertext only, so this one value
is the most sensitive in the deployment. The procedure is the same for either store.

**It is a ring, and re-sealing happens on write.** `SH_CREDENTIAL_KEK` is a comma-separated list,
**newest first**. Writes always seal under the _first_ key; reads try every key. So a credential
moves to the new key only when it is **next written**: a credential nobody touches stays on the old
key indefinitely. There is no bulk re-wrap, on purpose: no API returns a stored secret, so nothing,
not even an admin, can export and re-seal.

**Dropping the retired key too early is unrecoverable:** that credential can never be decrypted,
and the only repair is the user entering it again. So the last step waits on evidence, not on a
timer.

**Set `NS` first.** Each step reads the live Secret and refuses on a value it does not expect.
Without that, a half-pasted step could write an **empty** `SH_CREDENTIAL_KEK`: the control plane
then refuses to boot (`SH_CREDENTIAL_KEK is not set`) **and** the ring is gone from the Secret, so
unless you still hold the old value, every stored credential becomes unreadable. Step 3 takes the
key it keeps from the live ring, not from a variable, so the steps are safe to run in separate
shells, and no key is ever echoed to a terminal or a shell history.

```bash
NS=<namespace>
# Unset or empty, kubectl silently uses the current context's default namespace, which is the wrong
# place to patch a Secret or read a ring from.
[[ -n "$NS" && "$NS" != '<namespace>' ]] ||
  { echo 'refusing: set NS to the deployment namespace first'; return 2>/dev/null || exit 1; }
# 1. The new key, prepended to the ring. The current value is kept as the SECOND entry: overwriting
#    instead of prepending is the mistake that loses every existing credential.
old="$(kubectl get secret sbx-egress -n "$NS" -o jsonpath='{.data.SH_CREDENTIAL_KEK}' | base64 -d)"
[[ -n "$old" ]] || { echo 'refusing: sbx-egress has no SH_CREDENTIAL_KEK to rotate'; return 2>/dev/null || exit 1; }
new="$(openssl rand -base64 32)"   # never echoed: step 3 re-reads it from the Secret
kubectl patch secret sbx-egress -n "$NS" --type=merge \
  -p "{\"data\":{\"SH_CREDENTIAL_KEK\":\"$(printf '%s,%s' "$new" "$old" | base64 | tr -d '\n')\"}}"
kubectl rollout restart deployment/moca-control-plane -n "$NS"
```

`setup.sh` generates the KEK once and then **keeps whatever is there**, a ring included, so a re-run
neither undoes nor reorders this. A ring entry that is not 32 bytes of base64 makes the next
`setup.sh` run refuse, naming the entry.

```bash
# 2. Watch for reads still landing on the retired key. Both signals are the same event:
kubectl logs deployment/moca-control-plane -n "$NS" | grep 'NON-PRIMARY KEK'
#    -> names the subject hash and credential, i.e. WHICH credential is still stale
curl -sS -H @"$HDR" "$CP/metrics" | jq .counters.credential_nonprimary_kek_reads
#    -> the same signal as a number, without scraping logs: WHETHER any is
```

`/metrics` needs the **admin** role (a non-admin gets 403, not 404); `$CP` and `$HDR` are as at the
top of this page. The counter is process-local and resets on restart, and with more than one
replica a scrape hits one replica: read it from each, or scale to one while you finish the
rotation. Neither signal is deduplicated, on purpose: a once-per-process log would let a
long-running pod look clean while credentials were still stale.

```bash
# 3. Only once nothing has opened under a non-primary key for long enough that every credential has
#    plausibly been rewritten -- a quiet counter across a full cycle of use, not a quiet hour -- drop
#    the retired entry, leaving the new key alone. The key to keep comes from the LIVE ring rather
#    than from $new, so a fresh shell cannot write an empty key.
#
#    EXACTLY TWO entries, or it refuses. This step keeps the first and drops the rest, so on a ring of
#    three -- step 1 run twice before step 3 ever ran -- it would discard two keys at once, which is
#    the unrecoverable loss this section is about. Rotate one key at a time: finish step 3, then start
#    step 1 again.
ring="$(kubectl get secret sbx-egress -n "$NS" -o jsonpath='{.data.SH_CREDENTIAL_KEK}' | base64 -d)"
primary="${ring%%,*}" rest="${ring#*,}"
# Names no value: the ring is key material. Entry count, not just "has a comma".
[[ "$ring" == *,* && -n "$primary" && -n "$rest" && "$rest" != *,* ]] ||
  { echo 'refusing: SH_CREDENTIAL_KEK is not exactly two non-empty entries; rotate one key at a time'; return 2>/dev/null || exit 1; }
kubectl patch secret sbx-egress -n "$NS" --type=merge \
  -p "{\"data\":{\"SH_CREDENTIAL_KEK\":\"$(printf '%s' "$primary" | base64 | tr -d '\n')\"}}"
kubectl rollout restart deployment/moca-control-plane -n "$NS"
```

To move a credential forward instead of waiting, have its owner write it again
(`mocactl sbx credentials add`, same name and value): a write re-seals under the primary key. That
is the only way to move one on demand, and it needs the user, because the control plane cannot read
the secret back out.

If the counter will not go quiet, the stale credentials are named in the log lines from step 2: ask
those owners to add them again, or leave the retired key in the ring. **Keeping two keys is not an
emergency:** it costs one failed GCM verification per read of an old credential, and nothing else.

## 7. The janitor

The janitor is a systemd timer on each KVM host, every 15 minutes (`sbx-janitor.timer`). Each run
asks the control plane for the live and terminated sandboxes (`GET /v1/janitor/sandboxes`, with its
own token). Then, in each of this host's worker roots, it removes:

- the workspace of a sandbox terminated more than the wait ago (`SBX_JANITOR_WAIT_MINUTES`; its
  default and rule are in [the janitor's wait](settings.md#lifetimes-tokens-and-certificates));
- an unknown workspace (no record at all) left unmodified for longer than that worker's
  `SH_WORKSPACE_IDLE`;
- `.reclaiming-*` trees older than an hour.

It renames each tree out of the workspace name space before removing it. It keeps everything else,
and touches nothing when the control plane cannot be asked or answers anything unexpected.
`status.sh --host` warns when a host's installed bundle predates a lifetime raise. What it installs
is in [The janitor's files](settings.md#the-janitor).

Each run logs one JSON line, `summary` or `skipped`, unless it refuses its own settings (a token file
with the wrong mode, a bad URL): then it exits 2 with the reason on stderr and no JSON line.
`status.sh --host` shows the service's result, so such a run shows as FAILED.

```bash
ssh <host> sudo journalctl -u sbx-janitor -o cat | grep '"janitor":"summary"' | tail -1
```

```json
{
  "janitor": "summary",
  "ts": "…",
  "examined": 4,
  "removed": 1,
  "unknown": 0,
  "bytes_freed": 4096,
  "errors": 0
}
```

`errors` counts what it kept because something did not check out (a missing worker env file, an
unreadable time); the lines before the summary say which. A `skipped` line says why: the control
plane unreachable, the token refused, or a TLS failure (set `SBX_API_CA_FILE` if the API Route's
certificate is not publicly trusted).

Uninstalling the last worker leaves the janitor. Remove it with
`sudo <checkout>/deploy/sbx/install-host.sh --uninstall-janitor`.

### The release listener

By default (`SBX_RELEASE_CONTROL` unset or `1`), the control plane does not leave an ended sandbox's
workspace to the janitor's wait or the worker's idle reclaim. It asks the worker to release the
workspace through the relay's control listener (`sandbox-relay-control`, port 9445, which a
NetworkPolicy opens to the control plane alone).

- **What the worker does.** It frees the workspace's standby VMs at once, and its disk at once or
  when its running Exec ends. It then refuses new Execs on the workspace. Freeing the standbys
  returns their memory booking to the worker's budget at the delete, not `StandbyIdle` (90 s)
  later. Without the release, create-and-delete churn faster than that fills the budget with the
  standbys of sandboxes that no longer exist, and new VM starts are refused `memory-budget`.
- **When the control plane sends it:**
  - at `DELETE /v1/sandboxes/{id}`, after the record is marked deleted;
  - from the janitor's `GET /v1/janitor/sandboxes`, for every ended sandbox the worker has not yet
    answered. An expired sandbox is first noticed there, so its release waits for the next janitor
    run (every 15 minutes), and a delete whose release went unanswered is retried there too;
- **It never blocks.** Each release is best-effort and bounded (5 s). A DELETE does not wait for it
  (it runs after the delete commits); the janitor's read waits at most the bound. Neither fails for
  it, and a release is sent once even when a DELETE and a janitor run race.
- **What is recorded.** The worker's answer (`released`, `kept_busy`, `unknown_key`, or
  `unsupported` for a worker without release) is written to the sandbox record and audited as
  `sandbox_workspace_release`. Anything else (the relay down, the worker detached) is logged and
  retried by the next janitor run while the record is retained.
- The janitor keeps removing what is left after its wait, and idle reclaim stays the backstop
  everywhere.

The listener's bearer, `MOCA_RELAY_RELEASE_TOKEN`, is in the Secret `moca-relay-release`, apart from
`moca-mu1`, and both pods' settings hashes cover it. To rotate it, delete the key and re-run; the
relay and the control plane roll, and nothing on the hosts changes:

```bash
kubectl patch secret moca-relay-release -n <namespace> --type=merge \
  -p '{"data":{"MOCA_RELAY_RELEASE_TOKEN":null}}'
deploy/sbx/setup.sh --env-file <env file>
```

Turning it off (`SBX_RELEASE_CONTROL=0`) after it was on leaves `moca-relay-release`, the
`sandbox-relay-control` Service and its two NetworkPolicies in place, inert: nothing listens on 9445.

## 8. Status and the audit lines

`deploy/sbx/status.sh` is read-only. From a machine with `kubectl` access to the namespace:

```bash
deploy/sbx/status.sh --env-file <env file>
```

```
cluster: sbx-cluster (https://api.example.com:6443)
token lifetime: 900 s
workers attached: sbx_default sbx_py312
workers not attached: none
sandboxes live: 12
sandboxes terminated (retained, approx.): 31
exec last hour: 214 calls, p50 380 ms, p95 2140 ms, errors 1%
exec refused last hour: 2 refused, 5 busy
exec cut short last hour: 1 timeout, 0 expired, 3 cancelled
```

- **The first line** names the `kubectl` context and API server, so a run against the wrong cluster
  is obvious.
- **Exit codes.** It exits 0 only when every check was read. A check that could not be is printed as
  `unavailable`, `unreadable`, `unreachable`, `unknown` or `missing`, and makes the run exit 1.
  Usage and settings errors exit 2.
- **workers attached** reads the relay's presence records in Redis. A worker `not attached` serves
  no sandbox: its users see `no live worker for sandbox <id>`.
- **sandboxes terminated (retained, approx.)** is the deleted or expired sandboxes still listed
  (`SBX_RETENTION_DAYS`, default 14).
- **exec last hour** is from the relay's audit lines. A call is an Exec the relay routed; p50 and
  p95 are over those calls' durations. `errors` counts the relay's `error` outcome only (no live
  worker, a worker disconnect, a worker-side failure); a command's own non-zero exit is not an
  error. Refusals (a bad token, a wrong sandbox) and `busy` (the in-flight cap) are counted apart,
  as are calls cut short by a timeout, a token expiry or a client's cancel.
- It reads the audit lines of the relay's current pod only, so right after the relay rolls (any
  `setup.sh` change that alters its settings or keys) the "last hour" figures cover less than an
  hour.

On a KVM host, as root:

```bash
sudo <checkout>/deploy/sbx/status.sh --host --token-ttl-seconds 900
```

```
unit sbx-worker@sbx_default.service: active
unit sbx-janitor.timer: active
unit sbx-sampler.timer: active
workspace filesystem: 45% used, 90G of 200G (110G free) on /srv
janitor last run: {"janitor":"summary",…}
janitor wait: 3600 s (outlasts the token lifetime 900 s + 30 s)
host sample: {"sampler":"sample",…}
```

- **`host sample`** is one run of [the host sampler](host-tuning.md#the-host-sampler), now; a
  `host sample error` line before it names each field it could not read. To read it:
  `… | sed -n 's/^host sample: //p' | jq .`.
- **Pass `--token-ttl-seconds`** the cluster's `token lifetime`, and `--idle-ceiling-seconds` its
  `SBX_IDLE_CEILING_S` when a lease mode is allowed.
- **Or check every host from the cluster side.** Set `SBX_STATUS_HOSTS="<host> …"` (ssh targets
  whose user has passwordless sudo) in `<env file>`, and the cluster-side run reports each host too,
  passing both values itself, with every line prefixed `host <host>`. The script is piped over ssh,
  so the host needs no checkout for this.

**Reading the audit lines yourself.** The relay writes one JSON line per sandbox Exec to stdout,
mixed with its other output, so select them first:

```bash
kubectl logs deployment/sandbox-relay -c sandbox-relay -n <namespace> --since=1h |
  grep -F '"audit":"sandbox_exec"' | jq -c 'select(.outcome != "end")'
```

- Each line has `ts`, `wrk` (the worker), `req_id`, `ms`, `outcome`
  (`end | timeout | expired | busy | error | cancelled | refused`) and `out_bytes`; `sub` and `sbx`
  (the user and the sandbox) when the token verified; `exit_code` and `truncated` on `end`; and a
  fixed `reason` on `refused`.
- No command text, output or token is ever logged. For a debugging session only,
  `SH_SANDBOX_AUDIT_COMMANDS=1` on the relay adds each command's first 200 bytes as `cmd`.
- A refused `Abort` is `"audit":"sandbox_abort"`.
- A `"audit":"sandbox_release"` line means a worker never ended an expired Exec within 60 s of its
  abort, and the relay gave its slot back anyway: look at that worker's host (a wedged guest, a
  stuck vsock).

**Health checks.** The control plane's readiness probe is `/readyz`, which fails with
`503 redis_unavailable` when Redis is not ready or does not answer within 500 ms. Its liveness
probe, `/healthz`, does not depend on Redis, so a Redis outage does not restart it. A startup probe
on `/healthz` gives a slow first start 120 s before liveness applies. The relay has
no health endpoint: its probes are TCP on the attach port. Redis is probed with `redis-cli ping`.

**Worth alerting on:** a `workers not attached` list that is not `none`; repeated
`presence put failed` lines in the relay's log; `redis client error` or `audit write failed` in the
control plane's log; and the audit decision `refresh_reuse_detected` in `sh:cp:audit`, a refresh
token used twice.

To follow one sandbox across the control plane, the relay and the host, see
[Diagnose a user's issue](diagnose-issues.md).

## 9. Limits operators must know

- **The in-flight cap.** The relay admits at most `SBX_MAX_INFLIGHT` (default 2) Execs in flight per
  sandbox: one running, one waiting at the worker. More are refused as `busy` (users see "sandbox
  busy"). It keeps one user from filling a template's worker.
- **The deaf-worker slot hold.** When an Exec outlives its token, the relay cancels it and then waits
  for the worker's acknowledgement before freeing its in-flight slot. A wedged worker that never
  answers holds that slot until its attach stream drops, and Moca Sandbox has no bound on that
  wait. With the default cap of 2, one wedged Exec halves the sandbox's concurrency until the worker
  disconnects. Restarting the worker (`systemctl restart sbx-worker@<id>`) drops the stream and
  frees every slot it held, but also ends every running Exec on that worker, for every user of the
  template.
- **Delete is not immediate.** A deleted sandbox (or a removed user) stays reachable for up to one
  token lifetime plus 30 s. Raising `SBX_TOKEN_TTL_MINUTES` allows longer commands at the cost of a
  slower delete, and needs a janitor reinstall ([§2](#2-upgrading)).
- **Disk is not admission-controlled on the worker.** The quotas are the disk control: `setup.sh`
  refuses `SBX_MAX_TOTAL` × `SBX_WORKSPACE_IMAGE_MB` over 80 % of `SBX_WORKSPACE_FS_GIB`
  ([Checks setup.sh makes](settings.md#checks-setupsh-makes)). Each worker's workspace is its
  snapshot's drive, which `setup.sh` cannot see: with templates built at other sizes, set
  `SBX_WORKSPACE_IMAGE_MB` to the largest.
- **A workspace is its snapshot's size.** A restored guest keeps the workspace drive its golden
  snapshot was built with and cannot mount a larger image, so you choose the size per snapshot at
  build time: `build-snapshot.sh --workspace-mb N` (or `template-build.sh --workspace-mb N`),
  default 2048 MiB, recorded in the manifest as `workspace_mb`. `install-host.sh` sets each
  worker's `SH_WORKSPACE_IMAGE_MB` from it (2048 for a snapshot built before the field) and logs,
  then ignores, a bundle's differing value. A worker still given a larger value (a hand-edited env
  file, or an install path that bypasses `install-host.sh`) refuses to start, naming both sizes.
- **A worker's budget is sized for concurrent use, not for one session.** `install-host.sh`'s
  smallest `--budget-mb` holds one session at the unit's standby depth of 2:
  (guest RAM + 32) × 3 + 1024 MiB, 13408 MiB for a 4096 MiB guest. A **running** VM is charged its
  full guest size and a paused standby only its dirty pages, so that minimum fits about two running
  VMs: a third command at once on the template is refused at admission before it starts
  (`memory-budget: …`, "template busy" to users).
  - **Size it for the commands that may run at once on the template:** (guest RAM + 32) × running
    VMs + 1024 MiB. For example, 17536 MiB for four 4096 MiB VMs (two agents on one template, each
    with a command and a standby being promoted).
  - The static clients (`remote-worker/cmd/sbx`, `docs/api/examples/sbx.py`) retry such a refusal
    and exit 75 if every try is refused.
  - The worker's start-up warning (slots × per-VM size against the budget) is expected at any budget
    below its slot count.
  - Each refusal also writes one `vmpool: memory-budget refusal` line to the worker's journal, with
    the workspace key and `why`: `futile` (the idle standbys and idle leases together could not
    cover `short_by`; the line gives each one's bytes), `reclaim-queue-full` (reclamation is
    behind), `gates-taken` (every idle lease started an Exec before it could be taken), `evicted`
    (victims were queued and it was still short) or `closed` (the worker is shutting down, as during
    a restart: harmless). `gate_held` counts idle leases whose gate an Exec held, which an admission
    never takes.
- **An idle lease returns freed memory in blocks of `SBX_LEASE_FPR_ORDER` pages.** The default, 4,
  returns 64 KiB at a time; `0` returns 4 KiB and frees the most, at a few ms more on a small
  command after a large free; `kernel` keeps the kernel's 2 MiB blocks, while `10` returns 4 MiB
  blocks and so frees less. It is a worker setting like the cache drop: a change needs
  `install-host.sh` on every host ([Lease mode](settings.md#lease-mode)).
- **Lease mode's limits** are in [Lease mode](settings.md#lease-mode).

## 10. A KVM-host outage

**What users see.** Every sandbox whose template runs on the host fails: `mocactl sbx run` and the
agents' tools report `sandbox failure: … no live worker for sandbox <worker id>`, and
`mocactl sbx doctor` fails its `exec` check. Login, `list` and `create` still work, because the
control plane runs in the cluster; a new sandbox fails the same way until the host is back.

**What to tell them.** Their laptops keep the original trees, and anything not yet pulled is on the
host. If the host comes back with its disk, every sandbox and its files are as they were (a worker
restart keeps workspaces). If the disk is lost, every sandbox on it is gone: they run
`mocactl sbx rm --force` (`rm` cannot check a lost sandbox for unpulled work, so it refuses without
`--force`), then `mocactl sbx up`, and redo the work they had not pulled.

**What to check.** `status.sh` (`workers not attached`), then on the host `status.sh --host` and
`journalctl -u sbx-worker@<id>`. A worker that crash-looped into `failed` is brought back by
re-running its `install-host.sh` (it resets the failed state).

**A VM left behind by a stopped worker.** A worker's Firecracker VMs run in `pool-N` cgroups under
its slice, `/sys/fs/cgroup/sbx.slice/sbx-<id>.slice`, beside the unit's own cgroup, so stopping the
unit does not kill them. The unit's `ExecStopPost=` does: after every exit (a stop, a crash, a stop
timeout), `/usr/local/libexec/sbx-reap-vms.sh <id>` kills each `pool-N` cgroup of that slice and
waits up to 10 s for it to empty, logging `sbx-reap-vms:` lines to `journalctl -u sbx-worker@<id>`.
A `still populated` line there, or a host installed before that step existed, can leave a VM holding
its guest memory until that worker next starts. With the worker stopped, find one by its cgroup:

```bash
grep -H . /sys/fs/cgroup/sbx.slice/sbx-<id>.slice/pool-*/cgroup.procs   # any pid here is a leaked VM
for p in $(pgrep -x firecracker); do echo "$p $(cut -d: -f3 "/proc/$p/cgroup")"; done   # every VM's cgroup
```

Reap it with `sudo /usr/local/libexec/sbx-reap-vms.sh <id>` (or
`echo 1 | sudo tee /sys/fs/cgroup/sbx.slice/sbx-<id>.slice/pool-<n>/cgroup.kill`). **Never while the
worker runs:** its `pool-N` cgroups then hold its live sandboxes' VMs.

## 11. The disk filling up

1. Run `status.sh --host`: read the workspace filesystem line and the janitor's last run.
2. If the janitor is `skipped` on every run, or its timer is not `active`, nothing is being freed:
   fix that first ([§7](#7-the-janitor)).
3. If it runs but frees nothing, the disk is live sandboxes: see `status.sh`'s `sandboxes live`, and
   `mocactl sbx list --all` as an admin to see whose. Ask users to `mocactl sbx rm` what they no
   longer need.
4. Lower `SBX_MAX_TOTAL` (and `SBX_MAX_PER_SUBJECT`) and re-run `setup.sh`, so fewer sandboxes can
   exist. Existing ones are not affected.

## 12. Uninstalling

On each KVM host:

```bash
sudo <checkout>/deploy/sbx/install-host.sh --uninstall <id>     # each worker
sudo <checkout>/deploy/sbx/install-host.sh --uninstall-janitor
```

They remove exactly what the installs recorded in `/etc/sbx/manifest`. The last worker's uninstall
also removes the shared `sbx-worker@.service`, `sbx-reap-vms.sh` and `sbx.slice`, the host sampler,
and the `moca-egress.service` it installed
([What install-host.sh installs](settings.md#what-install-hostsh-installs-on-a-kvm-host)).
Before removing them, it stops any template build still running on the host (an active
`sbx-build-<pid>.scope`), so an in-flight build ends there. Workspace data under `/srv/sbx/workspaces/<id>` and its jail `/srv/sbx/jail/j<12 hex of the id>`
(the uninstall names it) is left; remove it by hand. On a template host, remove the agent too
([Removing the agent](template-hosts.md#removing-the-agent)).

In the cluster, delete what `setup.sh` applied, then its Secrets and ConfigMaps:

```bash
kubectl delete -k deploy/sbx/.generated
kubectl delete secret -n <namespace> moca-redis moca-relay moca-relay-attach \
  moca-relay-sandbox-tokens moca-mu1 sbx-token-keys sbx-egress sbx-template-hosts \
  moca-relay-release moca-relay-tls sbx-exec-tls --ignore-not-found
kubectl delete configmap -n <namespace> moca-settings sbx-settings --ignore-not-found
rm -rf deploy/sbx/.generated
```

`--ignore-not-found` covers the Secrets a deployment without egress credentials (`sbx-egress`), the
template store (`sbx-template-hosts`) or the release listener (`moca-relay-release`) never had. A
deployment that wrote its template policy with
`SBX_TEMPLATE_POLICY_FILE` also has the ConfigMap `sbx-policy-applied`
([Writing the policy at deploy time](template-policy.md#writing-the-policy-at-deploy-time)); delete
it too.

**`kubectl delete -k` deletes the template store's and the egress credentials' volumes.** They are
resources of the components `setup.sh` adds when those features are on: `moca-sbx-templates` (the
catalog, the policy and the provenance records) and the stored egress credentials' claim,
`moca-sbx-credentials`. Back them up first if you may
want them.

The Redis volume (the StatefulSet's `data` claim, `data-redis-0`) is kept by the delete. Remove it
with `kubectl delete pvc data-redis-0 -n <namespace>` to delete every sandbox record and every login
(the refresh families live there too).
