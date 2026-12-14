---
sidebar_position: 4
title: Sandbox service settings
description: Every setup.sh input with its default and rule, what install-host.sh installs on a KVM host, and the rules setup.sh enforces.
---

# Sandbox service settings

> **Preview.** The sandbox service is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

This page is the reference behind [Install the sandbox service](install.md): every `setup.sh`
input with its default and rule, the checks `setup.sh` makes, and what `install-host.sh` installs
on a KVM host. Every input lives in the env file you pass to `setup.sh --env-file`; re-run it after
any change.

**Where each input lands.** `setup.sh` writes the control plane's identity and admin keys to the
ConfigMap `moca-settings`, the sandbox profile's and the relay's to `sbx-settings`, its generated
tokens and keys to Secrets, and the workers' settings to each worker bundle. The
[configuration reference](../../reference/configuration.md#sandbox-service-deploysbx-where-each-key-lives)
maps every input to its runtime key, names the ConfigMap, Secret or bundle it lives in, and says what
a change restarts. `mocactl sbx admin settings` shows what a running control plane uses.

## Required inputs

| Variable               | What it is                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `SBX_NAMESPACE`        | An existing namespace, dedicated to the sandbox service                                |
| `SBX_API_HOST`         | The **api** Route's host (edge TLS): the control plane, login and the sandbox resource |
| `SBX_ATTACH_HOST`      | The **attach** Route's host (passthrough): KVM hosts' workers dial in                  |
| `SBX_EXEC_HOST`        | The **exec** Route's host (passthrough): clients' `Exec` calls. The three hosts differ |
| `SBX_IMAGE`            | The moca image the control plane and the relay run                                     |
| `SBX_WORKERS`          | One worker id per template, space-separated                                            |
| `SBX_TEMPLATES_FILE`   | The templates file ([Install, step 1](install.md#1-write-the-env-file))                |
| `SBX_GITHUB_CLIENT_ID` | This deployment's own GitHub OAuth app, with device flow on (not with `oidc`, below)   |
| `SBX_ALLOWED_SUBJECTS` | Who may log in: `github:<numeric id>`, comma-separated                                 |
| `SBX_ADMIN_SUBJECTS`   | Optional: the admins, in the same form                                                 |
| `SBX_WORKSPACE_FS_GIB` | The KVM host's workspace filesystem size, in GiB, for the disk check below             |

## Optional inputs

| Variable                               | Default                                 | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SBX_IDENTITY_PROVIDER`                | github                                  | `github` or `oidc`. With `oidc`, `SBX_GITHUB_CLIENT_ID` is not required and the three `SBX_OIDC_*` settings below are; the client secret must already sit in a Secret named `moca-oidc`, key `SH_OIDC_CLIENT_SECRET`, which `setup.sh` never touches ([OIDC login](../oidc-login.md)). Subjects are then `oidc:<provider sub>`; a mixed list is accepted                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SBX_OIDC_ISSUER`                      | none                                    | required with `SBX_IDENTITY_PROVIDER=oidc` (`SH_OIDC_ISSUER` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SBX_OIDC_CLIENT_ID`                   | none                                    | required with `SBX_IDENTITY_PROVIDER=oidc` (`SH_OIDC_CLIENT_ID` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SBX_OIDC_REDIRECT_URI`                | none                                    | required with `SBX_IDENTITY_PROVIDER=oidc` (`SH_OIDC_REDIRECT_URI` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SBX_OIDC_SCOPE`                       | unset                                   | optional with `SBX_IDENTITY_PROVIDER=oidc`; written as `SH_OIDC_SCOPE` in `moca-settings` only when set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SBX_TEST_USERS`                       | 0 (off)                                 | dev/test only (ADR-0045). `1`-`1000` synthetic `test:<n>` logins behind a shared secret (`mocactl sbx login --test-user N`), so `SH_TEST_USERS` lands in `moca-settings`; the secret is generated into the Secret `moca-test-users`, kept across runs and deleted when off. Needs `SBX_TEST_USERS_ACK`; refused with `SBX_PROFILE=combined` (this installer keeps test users off there)                                                                                                                                                                                                                                                                                                                                                                          |
| `SBX_TEST_USERS_ACK`                   | none                                    | required with `SBX_TEST_USERS`: the literal `i-know-this-is-not-for-production`, the same acknowledgement `deploy/k8s/setup.sh` asks for on `--target ocp` -- a stale export in the env file would quietly keep a password-gated login path alive                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SBX_TEST_USERS_ENROLLED`              | off                                     | dev/test only. `1` writes `SH_SANDBOX_TEST_USERS_ENROLLED=true` (`sbx-settings`) and lists the `test-users` Component, enrolling `test:1..SBX_TEST_USERS` for the sandbox routes as a range check. On this profile enrollment is the login gate: every holder of the shared secret gets a working account. Required with `SBX_TEST_USERS` (a count nothing enrols is refused); `1` or unset, and unset prunes the key, drops the Component and deletes nothing else                                                                                                                                                                                                                                                                                              |
| `SBX_RELEASE_CONTROL`                  | on                                      | Unset or `1` turns on the relay's control listener: the control plane frees an ended sandbox's workspace and standby VMs on its worker (and on the combined profile a deleted session's) at once, instead of at the worker's idle reclaim. Its bearer is generated into the Secret `moca-relay-release`; see [runbook](runbook.md#the-release-listener). `0` turns it off                                                                                                                                                                                                                                                                                                                                                                                        |
| `SBX_EGRESS_CREDENTIALS`               | off                                     | `1` enables user-scoped egress credentials (`mocactl sbx credentials`); needs host steps after: [runbook](runbook.md#credential-injection---egress)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SBX_EGRESS_CREDENTIAL_TTL_SECONDS`    | 60                                      | 5-300 seconds, with `SBX_EGRESS_CREDENTIALS=1` (`SH_EGRESS_CREDENTIAL_TTL_SECONDS` in `sbx-settings`); unset, the control plane's default of 60 applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SBX_CREDENTIAL_STORE`                 | `file`                                  | with `SBX_EGRESS_CREDENTIALS=1`: `file` (a PVC) or `vault` (Vault KV v2 -- no PVC and no `Recreate`, because the ciphertext is not on a volume). `vault` needs `SBX_VAULT_ADDR`; see [runbook](runbook.md#vault-instead-of-the-pvc). Switching an existing deployment does **not** migrate what the PVC store already holds                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SBX_VAULT_ADDR`                       | none                                    | **required** with `SBX_CREDENTIAL_STORE=vault`: an absolute http(s) URL, e.g. `https://vault.internal:8200` (`VAULT_ADDR` in `sbx-settings`). A path is kept, for a Vault behind a reverse proxy under a sub-path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SBX_VAULT_KV_MOUNT`                   | `secret`                                | optional with `vault`: the KV **v2** mount (`SH_VAULT_KV_MOUNT` in `sbx-settings`, written only when set; KV v1 will not work)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SBX_VAULT_PATH`                       | `moca/credentials`                      | optional with `vault`: the prefix under the mount (`SH_VAULT_PATH` in `sbx-settings`, written only when set)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_VAULT_NAMESPACE`                  | unset                                   | optional with `vault`: a Vault Enterprise / HCP namespace (`VAULT_NAMESPACE` in `sbx-settings`, written only when set). The Vault **token** is never a setting -- the control plane reads it from a file a Vault Agent writes ([runbook](runbook.md#vault-instead-of-the-pvc))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SBX_REDIS_IMAGE`                      | the base's Valkey 9                     | `repository[:tag]@sha256:<digest>`: the image Redis runs. Set it to Redis 7 for a namespace whose data a Redis 7.4 wrote: Valkey 9 cannot read RDB format 12, and its load aborts ([runbook §2](runbook.md#2-upgrading)). Unset, `setup.sh` refuses to run on a namespace whose `redis` StatefulSet runs an image other than Valkey                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SBX_STORAGE_CLASS`                    | unset                                   | a storage-class name (lower-case alphanumerics, `-` and `.`): the `storageClassName` written into every claim the deployment renders (the `redis` StatefulSet's `volumeClaimTemplates`, the template store's PVC (overridden by `SBX_TEMPLATE_STORAGE_CLASS`), the egress credential store's PVC, and combined's `moca-credentials`) -- for a cluster with no default StorageClass, where each claim would pend until patched by hand. Fresh claims only: the class of anything that already exists is immutable, so `setup.sh` refuses a run whose knob disagrees with what is live (a different class, or the knob unset against a class an earlier `SBX_STORAGE_CLASS` run applied; a claim class the cluster's default StorageClass filled in is left alone) |
| `SBX_TEMPLATE_STORAGE_CLASS`           | unset                                   | a storage-class name, as `SBX_STORAGE_CLASS`: the class for the template store's PVC alone (`moca-sbx-templates`). On a multi-zone cluster an `Immediate` block class provisions each claim in a fixed zone, and when a second block claim is present (egress credentials on, or `SBX_PROFILE=combined`) it and the store must attach to the control plane's node; a `WaitForFirstConsumer` class here binds the store in the scheduling pod's zone without moving the claims that already exist (their classes are immutable). Unset: `SBX_STORAGE_CLASS`. Needs `SBX_TEMPLATE_STORE=1` (or `SBX_PROFILE=combined`) and is checked like `SBX_STORAGE_CLASS`; a live claim carrying another class is refused, never changed in place                             |
| `SBX_CP_MEMORY_MI`                     | unset: the base's 512Mi / 256Mi         | the control plane's memory limit in MiB, 512-16384; its request becomes half the limit, and Node's heap ceiling is pinned at `SBX_CP_HEAP_MI` with `NODE_OPTIONS=--max-old-space-size=<SBX_CP_HEAP_MI>` on the `control-plane` container. The CPU request and limit and the overlay's env are kept. Unset, nothing is patched and the image's entrypoint sets the ceiling to three quarters of the limit (#1094); a ceiling pinned in `NODE_OPTIONS` wins over the entrypoint's. In no settings hash, but a change alters the pod template, so the apply rolls the control plane (one replica: run it in a quiet window). Because the overlay sets the limit, a run without this input puts back the base's 512Mi                                                |
| `SBX_CP_HEAP_MI`                       | three quarters of `SBX_CP_MEMORY_MI`    | Node's heap ceiling in MiB, at least 256 and at most three quarters of `SBX_CP_MEMORY_MI`, inclusive (heap <= limit \* 3 / 4 in whole MiB, rounded down: the entrypoint's own rule, so the default passes; the quarter left is Node's memory outside the heap, and a heap above it is refused before anything is applied). Needs `SBX_CP_MEMORY_MI`, and is refused without it                                                                                                                                                                                                                                                                                                                                                                                   |
| `SBX_TEMPLATE_POLICY_FILE`             | unset                                   | with the template store: the template policy as JSON (the bare policy or `mocactl sbx policy --json` output), written at the end of the run through `PUT /v1/policy` as a compare-and-set, with the installer token `SH_INSTALLER_TOKEN` (from `moca-mu1`) instead of a login, so a widening needs no identity provider. Refused before anything is applied unless it is one JSON object with a `schema` and `profiles`; the run prints the diff, the control plane's dry-run verdict and the new digest, and refuses to replace a policy an admin changed since its last write; `sbx-policy-applied` records the digest, who ran it and when ([the runbook](runbook.md#writing-the-policy-at-deploy-time))                                                      |
| `SBX_ACK_POLICY`                       | unset                                   | `1`, with `SBX_TEMPLATE_POLICY_FILE`: let the file replace a stored policy `setup.sh` did not write last, per-subject quota overrides included. On the command line for that one run, after reading the diff, never in the env file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SBX_TRUSTED_PROXY_HOPS`               | 1                                       | with `SBX_IDENTITY_PROVIDER=oidc` only: a whole number, the proxies in front of the control plane that append to `X-Forwarded-For` (`SH_TRUSTED_PROXY_HOPS`). 1 is the `sbx-api` Route's router, whose Route pins `set-forwarded-headers: append`; `0` keys every client by the socket peer, behind the router the router itself. It picks the address the OIDC login start's per-source bound keys on ([OIDC guide](../oidc-login.md))                                                                                                                                                                                                                                                                                                                          |
| `SBX_OIDC_GROUP_CLAIM`                 | unset                                   | optional with `SBX_IDENTITY_PROVIDER=oidc` (#1282): the id_token claim carrying the user's groups (w3id: `groups2`), for login-time enrollment from group membership; needs one of the two group settings to do anything (`SH_OIDC_GROUP_CLAIM`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SBX_OIDC_ENROLL_GROUP`                | unset                                   | optional with oidc (#1282): the group whose membership means "may enroll", decided from the verified id_token at login — stateless, no store writes; leaving the group takes effect at the next login; needs `SBX_OIDC_GROUP_CLAIM` (`SH_OIDC_ENROLL_GROUP`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_OIDC_MAX_PENDING_PER_SOURCE`      | 20 (control plane)                      | with `SBX_IDENTITY_PROVIDER=oidc` only: a whole number, the live OIDC login starts one client address may hold (`SH_OIDC_MAX_PENDING_PER_SOURCE`); `0` turns the bound off, for clients that all arrive from one address; set both in the env file: `setup.sh` rewrites `moca-settings` whole, so a hand edit is overwritten at the next run                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_LIFETIME_DAYS`                    | 7                                       | 1-30, at most `SBX_MAX_LIFETIME_DAYS`: the default idle lifetime. A sandbox ends after this many days without use (`SH_SANDBOX_LIFETIME_SECONDS`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SBX_MAX_LIFETIME_DAYS`                | 30                                      | 1-30 or `off`: the longest idle lifetime an owner may pick (`mocactl sbx create --lifetime`); each worker's idle reclaim is set to this plus two days (below). `off`: idle lifetimes stay off (the absolute lifetime, an idle of `SBX_LIFETIME_DAYS` plus two days, as before), the way to take this `setup.sh` before the hosts can be reinstalled; set a number on the day you reinstall the hosts                                                                                                                                                                                                                                                                                                                                                             |
| `SBX_LOWER_WORKSPACE_IDLE`             | unset                                   | `1`: after a lowered `SBX_MAX_LIFETIME_DAYS`, write the shorter idle reclaim into the bundles (with `SBX_ACK_HOSTS=1`); set it only once the old maximum has passed (below), on the command line for that one run, never in the env file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SBX_TOKEN_TTL_MINUTES`                | 15                                      | 5-60: a sandbox token's lifetime, the longest command, and the delete delay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SBX_RETENTION_DAYS`                   | 14                                      | 1-90: how long a deleted or expired sandbox stays in `mocactl sbx list` (a deleted one, or an expired one dismissed by `sbx rm`, with `--include-deleted`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SBX_MAX_PER_SUBJECT`, `SBX_MAX_TOTAL` | 3, 40                                   | live sandboxes per user, and in all; `SBX_MAX_PER_SUBJECT` is the most any user may have: an admin may set a lower or equal cap per user (`mocactl sbx templates quota SUBJECT --sandboxes N`, #1208)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_MAX_INFLIGHT`                     | 2                                       | 1-8: `Exec` calls one sandbox may have in flight at the relay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SBX_MAX_CONCURRENT_CREATES`           | 16                                      | sandbox creates one control-plane replica runs at once; past it a create answers `503 server_busy` with `Retry-After: 1` (`SH_SANDBOX_MAX_CONCURRENT_CREATES`, #1094). Unset, no key is written and the control plane's default applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SBX_WORKSPACE_IMAGE_MB`               | 2048                                    | the per-sandbox workspace size the disk check below assumes (at most 65536); not a worker's size, which is its snapshot's workspace drive (`build-snapshot.sh --workspace-mb`, #907), set by `install-host.sh`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SBX_{API,ATTACH,EXEC}_TLS_{CERT,KEY}` | none                                    | the Route's certificate; otherwise the router's (api) or a self-signed one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SBX_JANITOR_WAIT_MINUTES`             | 60; raised when a lease mode is allowed | how long after a sandbox ends the janitor frees its workspace (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_API_CA_FILE`                      | none                                    | a PEM CA the host janitor trusts for the API Route (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SBX_PROFILE`                          | sandbox                                 | `combined`: one control plane for Moca Pi sessions and sandboxes ([below](#one-control-plane-for-sessions-and-sandboxes))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Lease mode

**Lease mode** has four inputs
([lease-mode spec](../../specs/2026-11-08-sbx-lease-mode-design.md) §8.1). `setup.sh` writes
them to `sbx-settings`, which the control plane reads, except `SBX_LEASE_CACHE_DROP_S`, which goes only
to the worker bundles:

| Variable                         | Default                          | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SBX_MODES_ALLOWED`              | `per-exec,lease,lease+processes` | the modes a user may pick (`SH_SANDBOX_MODES_ALLOWED`), a comma list of `per-exec`, `lease` and `lease+processes`, no spaces. `per-exec` is always allowed, listed or not. `lease` (level 1) is allowed by default from v0.12.0 and `lease+processes` (level 2) from v0.13.0 (below); `per-exec` alone turns lease mode off                                                                                                                           |
| `SBX_IDLE_CEILING_S`             | 1800                             | 300-86400: the longest lease idle timeout an owner may set, in seconds (`SH_SANDBOX_IDLE_CEILING_S`). An owner who sets none gets the worker's default, 300 s. It also goes into every worker bundle as `SH_LEASE_IDLE_CEILING_S`, so the workers clamp alike: after a change, re-run `install-host.sh` with the new bundle on every host (a running worker keeps its old ceiling)                                                                    |
| `SBX_LEASE_CACHE_DROP_S`         | 30                               | 0-86400: how long a lease stays idle, in seconds, before its guest drops its clean page cache, so the worker charges the lease its working set; 0 turns the drop off. Only the workers read it, from every bundle as `SH_LEASE_CACHE_DROP_S`: after a change, re-run `install-host.sh` with the new bundle on every host (a running worker keeps its old value). A lease's next command after a drop rereads its files, about 1.2-1.3× slower in E17c |
| `SBX_LEASE_CACHE_DROP_CEILING_S` | 1800                             | 30-86400: the longest page-cache drop delay an owner may set (`--cache-drop`, `cacheDropS`), in seconds (`SH_SANDBOX_CACHE_DROP_CEILING_S`). An owner who sets none gets `SBX_LEASE_CACHE_DROP_S`, and a worker with its drop off ignores an owner's. It also goes into every worker bundle as `SH_LEASE_CACHE_DROP_CEILING_S`, so the workers clamp alike: after a change, re-run `install-host.sh` with the new bundle on every host                |

**Lease mode level 1 is allowed by default from v0.12.0.** Its live smoke test
([the runbook](runbook.md) §13, step 8) passed, and §6 of the
[SBX security review](../../notes/sandbox-security-review.md) is signed off (lease-mode spec §11).
Allowed does not mean default: a sandbox is `per-exec` unless its owner picks `lease`
(`mocactl sbx create --mode lease`, or `mocactl sbx mode`). A microVM worker serves lease mode on
its own once its snapshot advertises `lease-v1`, so the control plane's list is the only switch: set
`SBX_MODES_ALLOWED=per-exec` and re-run `setup.sh` to turn lease mode off. Before you rely on it:

- **Snapshots.** Build them with the current `build-snapshot.sh`, so they advertise `lease-v1` and
  `balloon-fpr-v1`. A worker whose snapshot lacks the balloon still serves leases, but warns at
  start: its guests never return freed memory to the host.
- **Workers.** Upgrade every worker host first, and re-run `install-host.sh` with the new bundle
  whenever `SBX_IDLE_CEILING_S`, `SBX_LEASE_CACHE_DROP_S` or `SBX_LEASE_CACHE_DROP_CEILING_S`
  changes (a running worker keeps its old values). An owner's `cacheDropS` takes effect once the
  relay and the worker are upgraded too: an older one ignores it, and the worker's own delay applies.
- **The janitor.** The janitor's wait must exceed the token lifetime plus 30 s plus
  `SBX_IDLE_CEILING_S` (the janitor's wait, below). Left unset or empty, `setup.sh` raises
  `SBX_JANITOR_WAIT_MINUTES` to the first whole minute past that bound and logs it. Set explicitly,
  a shorter one is refused. A raise reaches the hosts only once `install-host.sh --janitor` is re-run
  with the new bundle. The defaults pass as they are.

**Known limits of lease mode (level 1).** They come from the lease-mode measurement
on bare metal (E17b), and none affects `per-exec` sandboxes:

- **A lease VM's memory stays near its ceiling on an older snapshot.** With a golden snapshot built
  before v0.12.0, the guest keeps its page cache, so an idle lease is charged close to its full guest
  RAM, and on a memory-bound host leases fit fewer sessions than their working sets suggest. From
  v0.12.0 the guest drops its page cache once a lease has been idle for `SBX_LEASE_CACHE_DROP_S`
  (default 30 s; a worker's `SH_LEASE_CACHE_DROP_S`), and the worker no longer charges a lease for the host's cache of its workspace.
  Under pressure the worker reclaims the lease idle the longest before it refuses new work.
- **Cancelling a running command ends its lease on an older snapshot.** With a golden snapshot
  built before v0.12.0, a client that aborts an Exec (Ctrl-C) ends the lease (`agent_dead`); the
  next command starts a new guest. `/workspace` is kept. A snapshot built from v0.12.0 on keeps the
  lease: the guest kills the aborted command and the next one runs in the same guest. Aborting a
  process command (level 2) still ends the lease.
- **A workspace is its snapshot's size.** A restored guest keeps the workspace drive its golden
  snapshot was built with and cannot mount a larger image
  ([#907](https://github.com/rossoctl/moca/issues/907)), so the size is chosen per snapshot at build
  time: `build-snapshot.sh --workspace-mb N` (or `template-build.sh --workspace-mb N`), default 2048
  MiB, recorded in the manifest as `workspace_mb`. `install-host.sh` sets each worker's
  `SH_WORKSPACE_IMAGE_MB` from it (2048 for a snapshot built before the field) and logs, then
  ignores, a bundle's differing value. A worker that is still given a larger value — a hand-edited
  env file, or an install path that bypasses `install-host.sh` — refuses to start, naming both
  sizes, instead of failing the startup probe with only `mount /workspace exited 32`.

**Level 2 (`lease+processes`) is allowed by default from v0.13.0.** Its security review,
§7 of the [security review](../../notes/sandbox-security-review.md), is signed off, and live smoke
step 9 passed ([the runbook](runbook.md) §13). Allowed does not mean default: a create that names no
mode is still `per-exec`; an owner opts in with `mocactl sbx create --mode lease+processes`, or
switches an existing sandbox with `mocactl sbx mode lease+processes`. Level 2 also needs template
snapshots that advertise `lease-processes-v1`. A worker says it serves the process kinds in its Hello
(`sbx:lease-processes-v1`), and the relay refuses a process kind with `lease_unsupported:` for any
worker that does not, so a worker host not yet upgraded refuses level-2 calls instead of running
them as commands. Upgrade the workers first anyway. The relay ships in `SBX_IMAGE` with the control
plane and is updated by the same `setup.sh` run that enables the policy, so it is never older than
the policy. To turn level 2 off, remove `lease+processes` from `SBX_MODES_ALLOWED` and re-run
`setup.sh`.

Narrowing the policy downgrades existing sandboxes at their next token mint, so the list stays the
switch for sandboxes created before the change. Remove `lease` from `SBX_MODES_ALLOWED` and
the next sandbox token (or `mode-token`) minted for a lease sandbox first sets it to `per-exec` at a
new epoch, which ends its live lease at the next Exec; the control-plane audit log shows a
`sandbox_mode_changed` with `reason: mode_not_allowed`. A lowered `SBX_IDLE_CEILING_S` clamps
the idle timeout of every token minted after it, without changing the sandbox's record.

The relay needs nothing new for lease mode: it verifies set-mode tokens with the sandbox token
keyset and issuer it already has.

## Lifetimes, tokens and certificates

**One namespace per SBX stack.** The run refuses a `moca-mu1` Secret it did not create: a moca
control plane's signing key, in a shared namespace or copied in. The two stacks also mint API tokens
under different issuers, so neither accepts the other's.

**Rotating the signing key is a hard cut.** The keyset holds only the current key, so there is no
overlap window. Remove only `SH_SESSION_TOKEN_PRIVATE_KEY` from `moca-mu1` and re-run, as
[the runbook, §6](runbook.md#6-rotating-the-signing-key) shows: deleting the whole Secret would also
rotate the janitor's token. Every token signed with the old key is refused at once. Refresh tokens
are not signed and survive, so `mocactl sbx` gets new ones on its next call, but an Exec in flight
fails, and a direct client must fetch a new sandbox token.

**Changing `SBX_MAX_LIFETIME_DAYS` means reinstalling every host's workers.** The control plane
takes the new maximum at once, but a running worker keeps the idle reclaim (`SH_WORKSPACE_IDLE`) it
was installed with until `install-host.sh` is re-run on its host. After a raise, that idle can be
shorter than a live sandbox's lifetime, and the worker would reclaim its workspace. So the run
refuses a maximum that raises the idle in the bundles it last wrote, unless `SBX_ACK_HOSTS=1` is
set. To raise it, set `SBX_ACK_HOSTS=1` and reinstall every host right after the run, which names
them. The check reads the bundles in `deploy/sbx/.generated/workers/`: keep that directory between
runs (it is gitignored), or the run cannot see the idle the hosts were given; without it, a run on
an existing deployment that turns idle lifetimes on or changes the maximum is refused unless
`SBX_ACK_HOSTS=1` (then reinstall every host) or `SBX_MAX_LIFETIME_DAYS=off`. A lowered maximum,
or `off`, keeps the idle at the maximum `sbx-settings` held plus two days, as below. Changing only
`SBX_LIFETIME_DAYS`, within the maximum, touches no host. `status.sh` shows each worker's idle
against the maximum and warns when it is not above it.

**Lowering the maximum** touches no host at first. Sandboxes keep the deadlines they were given
under the old maximum (the control plane never shortens a deadline), and a worker with a shorter
idle would reclaim their workspaces, so the run keeps the bundles' idle at the highest they hold and
says so. Once the old maximum has passed since that run, re-run with `SBX_LOWER_WORKSPACE_IDLE=1`
(and `SBX_ACK_HOSTS=1`, as for any host change) to write the shorter idle; the hosts take it when
`install-host.sh` is next run on them. Pass `SBX_LOWER_WORKSPACE_IDLE=1` on the command line for
that one run; do not keep it in the env file (sourced with `set -a`): kept there, a later lowering
skips the "kept" step and, with `SBX_ACK_HOSTS=1` also in the file, writes the shorter idle at once.
Keep `deploy/sbx/.generated/workers/` until the old maximum has passed: the kept idle lives only in
those bundles. The live `sbx-settings` already holds the lower maximum, so a run with the directory
lost floors the idle at that lower maximum and cannot see the deadlines set under the old one; if it
is lost in that window, do not reinstall any host until the old maximum has passed.

**The first run of this `setup.sh` on an existing deployment** both raises every worker's idle
(216 h to 768 h at the defaults) and turns idle lifetimes on: the control plane counts idle time
only when `SH_SANDBOX_MAX_LIFETIME_SECONDS` is set, and keeps the old absolute lifetime when it is
not. Until the hosts can be reinstalled, run with `SBX_MAX_LIFETIME_DAYS=off`: idle lifetimes stay
off and no host changes. See [the runbook](runbook.md#2-upgrading) for the order.

**Delete and de-enrollment are not immediate.** A sandbox token already issued keeps working until
it expires, plus the relay's 30 s clock leeway: up to `SBX_TOKEN_TTL_MINUTES` plus 30 s after a
`mocactl sbx rm`, or after a subject is removed from `SBX_ALLOWED_SUBJECTS`. An `Exec` still running
when that token expires is cancelled. Raising `SBX_TOKEN_TTL_MINUTES` allows longer commands at the
cost of a slower delete.

Without
`SBX_{ATTACH,EXEC}_TLS_CERT/KEY` those Routes use self-signed certificates: the attach one ships in
every worker bundle, and the control plane hands the exec one to clients.

**Upgrading from 1a:** unset `SBX_CLIENTS` (the run refuses it), and move `SBX_IMAGE` off the
team-only 1a image (built from `sbx/relay-1a`): its relay requires the harness exec token, and its
control plane has no sandbox profile. The run deletes the static client tokens and their bundles,
and removes the relay's harness exec token once the new relay is up. Run it with `SBX_ACK_HOSTS=1`,
because every 1a host must be reinstalled anyway, then re-run `install-host.sh` with the new worker
bundles, which now carry the workspace idle time and image size; it refuses a 1a bundle. **1a
workspaces are not migrated:** a 1b sandbox has a workspace key of its own, which no 1a workspace
matches, so tell 1a users to pull their work out before the upgrade.

**The API Route's certificate:** with `SBX_API_TLS_CERT/KEY` the run patches the certificate and
key onto the Route itself, never into the applied overlay or a file left on disk. OpenShift keeps an
edge Route's key in its spec, so anyone who can read Routes in the namespace (`view`) can read it:
give that role only to operators. Without them the API Route uses the router's
default certificate. If that certificate is not publicly trusted (a self-signed or internal-CA
wildcard), `mocactl sbx login` fails its TLS check: users then need `NODE_EXTRA_CA_CERTS=<ca.pem>`
in their environment.

**The janitor's wait** (`SBX_JANITOR_WAIT_MINUTES`) defaults to 60 minutes, or
`SBX_TOKEN_TTL_MINUTES` + 5 when that is longer. The run refuses a wait that does not exceed the
token lifetime plus 30 s: a deleted sandbox's last token must have expired before its workspace is
freed. When `SBX_MODES_ALLOWED` names a lease mode, as the default does, the wait must also
exceed that plus `SBX_IDLE_CEILING_S`. Each Exec of a still-valid token restarts the lease's idle
clock, so a lease can stay live that long after the delete. With the defaults (15 min, 1800 s),
60 minutes is enough. For a longer token lifetime or ceiling, an unset or empty wait is raised to
the first whole minute past the bound, and the run logs the value. An explicit wait that is too short is
refused, and the refusal names the minimum. The
janitor calls the API Route from the KVM host. If that Route's certificate is not publicly trusted,
set `SBX_API_CA_FILE` to its CA, which is shipped in the janitor bundle.
Otherwise every janitor run logs `skipped`.

## Checks setup.sh makes

The run refuses, before applying anything, when `SBX_MAX_TOTAL` × `SBX_WORKSPACE_IMAGE_MB` exceeds
80 % of `SBX_WORKSPACE_FS_GIB`: the quota is the disk control. `setup.sh` sees no snapshot, so the
check assumes `SBX_WORKSPACE_IMAGE_MB` per sandbox; with templates built at other workspace sizes,
set it to the largest.

Re-run it after any change; tokens, the signing key and certificates are kept. A change to any
setting, the public keyset or a route certificate rolls the control plane and the relay, which read
them only at boot.

## What install-host.sh installs on a KVM host

The worker's guest RAM comes from the snapshot's `manifest.json`, and `--budget-mb` must hold one
session of it: (guest RAM + 32) × 3 + 1024 MiB, 13408 for a 4096 MiB guest. Without `--budget-mb`
the budget is 8192 MiB, or that minimum when it is larger, and the install says which; an explicit
smaller one is refused. The sandbox service's
workers run their own `microvm-worker` build, `SBX_WORKER_BIN` (default
`/usr/local/libexec/sbx/microvm-worker`, built from the same tree:
`CGO_ENABLED=0 go build -o /usr/local/libexec/sbx/microvm-worker ./remote-worker/cmd/microvm-worker`),
never the `/usr/local/bin/microvm-worker` that `deploy/microvm`'s P4 worker runs; a missing one is
refused.

The script waits up to `SBX_ATTACH_TIMEOUT` (120 s) for the worker's attach to hold. A newly added
worker's token reaches the relay only when the kubelet syncs the Secret, about a minute, so the first
attaches may be refused. Re-running it restarts the worker once, with the new env file.
By default it enables the worker's unit, so every host boot starts every installed worker. Under a
host agent, which starts and stops workers from the control plane's wanted state, run it with
`SBX_WORKER_AT_BOOT=0`: the unit is installed and started once as usual but not enabled for boot,
so a boot starts no worker and the agent starts the ones it should. Only `0` and `1` (the default)
are accepted; any other value, an empty one included, is refused before the host is touched. A
re-install applies the value it is given: with `0` it disables a unit an earlier install enabled.
It also installs `moca-egress.service` (one per host, the guests' allowlisted egress proxy; allowlist
in `/etc/sbx/moca-egress.env`) before the first worker: [the runbook](runbook.md#guest-egress).
It installs `/usr/local/libexec/sbx-reap-vms.sh` too, the unit's `ExecStopPost=`: a worker's VMs run
in `pool-N` cgroups beside the unit's own, which a stop does not reach, so after every exit it kills
those of that worker's slice and waits for them to empty ([the runbook](runbook.md#10-a-kvm-host-outage)).
`install-host.sh --uninstall <id>` is the undo: it removes everything the install recorded in
`/etc/sbx/manifest` for that worker (its unit instance, slice, env file and CA). The last uninstall on
a host also removes the shared `sbx-worker@.service`, `sbx-reap-vms.sh`, `sbx.slice` and the host
sampler (below); with `--keep-shared` it keeps them. Workspace data under
`/srv/sbx/workspaces/<id>` and its jail `/srv/sbx/jail/j<12 hex of the id>` is kept; remove it by hand when no sandbox needs
it.

A worker install also sets the kernel read-ahead of the block device holding `/srv/sbx` to
`SBX_READ_AHEAD_KB` (default 512 KiB; `0` leaves the device alone), so a worker's cold start reads its
snapshot's memory file faster, and installs `sbx-read-ahead.service` to set it again at each boot
(enabled whatever `SBX_WORKER_AT_BOOT` says, so a worker a host agent starts later reads ahead too). The
setting is device-wide: anything else on that volume (another Moca tier, other sandboxes) reads ahead
as much. The last uninstall writes the device's earlier value back:
[the runbook](runbook.md#snapshot-read-ahead).

A worker install also installs the **host sampler**: `/usr/local/libexec/sbx-sampler.sh`,
`sbx-sampler.service` and `sbx-sampler.timer` (enabled, whatever `SBX_WORKER_AT_BOOT` says). Every `SBX_SAMPLER_INTERVAL_S` seconds
(default 15; 5-3600; `0` installs none and removes an installed one) it writes one JSON line to the
journal: the host's load average, memory and swap, CPU, memory and I/O pressure (PSI), the workspace
filesystem's bytes and inodes, the `sbx.slice` cgroup's CPU, memory and I/O, and per worker its
running VMs, its memory budget and, when it runs with `SH_DIAG_STATS_ADDR`, the committed bytes
and refusals from its `/stats`. It reads `/proc` and the cgroup files and needs nothing beyond the
worker install's own tools (`curl` only for `/stats`). It needs no bundle, so there is no flag for
it; it is shared like the template unit. Reading it: [the runbook](runbook.md#the-host-sampler).

### The janitor

It needs `jq` and `curl` on the host. It installs `/usr/local/libexec/sbx-janitor.sh`,
`/etc/sbx/janitor.env` and `/etc/sbx/janitor.token` (0600; the token is in that file only) and
enables `sbx-janitor.timer`, which runs every 15 minutes. Each run asks the control plane for its
live and terminated sandboxes, then, in each of this host's worker roots, it removes:

- the workspace of a sandbox terminated more than the wait ago;
- an unknown workspace (no record at all) left unmodified for longer than the worker's
  `SH_WORKSPACE_IDLE`;
- `.reclaiming-*` trees older than an hour.

It renames each tree out of the workspace name space before removing it. It keeps everything else,
and touches nothing when the control plane is unreachable. Each run logs one JSON summary line:

    journalctl -u sbx-janitor -o cat | grep '"janitor":"summary"' | tail -1

Uninstalling the last worker leaves the janitor in place. `install-host.sh --uninstall-janitor`
removes it. Re-run `--janitor` with a new bundle after changing `SBX_JANITOR_WAIT_MINUTES`,
`SBX_API_HOST` or `SBX_API_CA_FILE`.

## Self-serve templates: the template store and auto-install

The inputs, with the optional ones:

```bash
SBX_TEMPLATE_STORE=1
SBX_TEMPLATE_HOSTS="kvm-a"            # the hosts whose agents build and install templates
SBX_TEMPLATE_AUTO_INSTALL=1
SBX_WORKER_TOKEN_TTL_S=604800         # optional: a worker token's lifetime, 3600-2592000 s
SBX_HOST_ACTIVE_LIMIT=8               # optional: the most template workers one host runs, 1-9999
SBX_BUILD_VM_MEMORY_BOUND=required    # optional: required (default), auto or off; see below
SBX_EGRESS_HOSTS="kvm-a=;kvm=sbx_default,sbx_py312"   # with SBX_EGRESS_CREDENTIALS=1: a template host may list no worker
```

`SBX_TEMPLATE_AUTO_INSTALL=1` needs `SBX_TEMPLATE_STORE=1` and at least one host in
`SBX_TEMPLATE_HOSTS`, or the run is refused. It turns worker tokens on in the control plane and the
relay (`SH_WORKER_TOKENS=1`): the control plane signs a token for the worker of a build a host
built, and the relay admits that worker with it. It is opt-in, and a re-run never turns it on by
itself, because it also turns template creation off for every user without a memory allowance
(below). An existing deployment turns it on in the order of
[the upgrade notes](../day-2/upgrades.md#upgrade-notes).

The run writes one bundle per template host, `deploy/sbx/.generated/host-agent/<id>/`:
`host-agent.env` (the API URL, the host id, `SBX_AGENT_INSTALL=1` and `BUILD_VM_MEMORY_BOUND`), `host-agent.token` (the
host's bearer), `worker-defaults.env` (the settings every worker the agent installs gets),
`relay-ca.crt` when the attach Route's certificate is self-signed, and `api-ca.crt` with
`SBX_API_CA_FILE`. On each template host, once, from the moca checkout the agent builds from
(`/srv/sbx/src` by default):

1. **Copy the host bundle** to the host.
2. **With egress credentials on** (`SBX_EGRESS_CREDENTIALS=1`), first run
   `sudo deploy/sbx/install-host.sh --egress .generated/egress/<host id>`. It installs `moca-egress`
   on a host with no worker yet and creates the host's interception CA, which the agent builds
   `egress: true` templates with
   ([Credential injection](runbook.md#credential-injection---egress)). Do this before step 3: the
   agent starts claiming builds as soon as it's installed.
   The agent installs `egress: true` workers unless the host's `host-agent.env` sets
   `SBX_AGENT_EGRESS=0` (default 1;
   [the host's own bounds](runbook.md#template-auto-install-the-agent-installs-the-workers), with
   `SBX_AGENT_INSTALL_ONLY` and `SBX_AGENT_MAX_GUEST_MB`; the installer keeps these lines).
3. **Install the agent:**

       sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle --kernel /path/to/vmlinux

   - **Before writing anything,** it checks every prerequisite and names all the missing ones at once:
     `/dev/kvm`; `podman`, `go`, `firecracker`, `jailer`, `jq`, `curl` and `flock` on systemd's
     default PATH (link a `go` in `/usr/local/go/bin` into `/usr/local/bin`); the kernel; the
     checkout; and, with auto-install on (`SBX_AGENT_INSTALL=1` in the bundle), the worker binary
     and `moca-egress`.
   - **It installs** the bundle into `/etc/sbx/` with its modes, the agent and its four units, then
     enables both timers.
   - **It ends with the agent's check,** and exits 1 if the host isn't ready yet. Run the
     check again any time with `sudo /usr/local/libexec/sbx-host-agent.sh --check`.

   Delete the bundle copy afterwards. The details are in
   [the runbook](runbook.md#the-template-host-agent).

After a later `setup.sh` run that changes a host bundle, copy the new bundle and run the same
command again. It takes the bundle's values, keeps the lines you added to `/etc/sbx/host-agent.env`,
and keeps the installed kernel when you leave out `--kernel`.

**The build VMs' memory bound
([#1320](https://github.com/rossoctl/moca/issues/1320)).** Each host bundle's `host-agent.env` sets
`BUILD_VM_MEMORY_BOUND=required`, which `build-snapshot.sh` reads on every build the agent runs:
each build VM runs in its own cgroup with `memory.max`, inside the build's delegated scope in
`sbx.slice`, and a build where that bound can't be set fails before any VM starts. The agent
reports it failed with the code `bound_refused` (step `bound`), and the reason names what was
missing. `SBX_BUILD_VM_MEMORY_BOUND=auto` (or `off`) in `setup.sh`'s inputs writes that value
instead, for example for a host being diagnosed: `auto` runs a VM the bound can't reach unbounded,
with a warning in the build's log under `/srv/sbx/agent-logs`, as every build did before; `off`
sets no bound. Any other value is refused before anything is written.

- **A host must be able to make the scope:** cgroup v2 with the memory controller, and a systemd
  that starts a transient scope with `Delegate=yes`. On a host that can't (cgroup v1, an old
  systemd, a container host), every build fails `bound_refused` once the new bundle is installed.
- **Run `sudo /usr/local/libexec/sbx-host-agent.sh --check` before the upgrade.** It reports the
  setting (`ok` at `required`, a warning otherwise) and whether this host can bound its builds
  (`FAIL` at `required` when it can't). The check starts and ends a trial scope, bounded at 10 s,
  so it needs root: not run as root, it skips the probe with a warning. On a host with no worker yet
  it leaves an empty `sbx.slice`, which the first worker install takes over.
- **A new bundle needs the new `install-host.sh`:** an older one refuses the bundle's new line
  (`has a line setup.sh does not write`). As a bundle key, a re-install replaces the value in
  `/etc/sbx/host-agent.env`, so change it through `setup.sh`, not by hand.

## One control plane for sessions and sandboxes

`SBX_PROFILE=combined` deploys `deploy/k8s/overlays/ocp-combined` instead of `ocp-sbx`: the control
plane on the `combined` route profile, serving Moca Pi sessions (the supervisor and its Route) and
sandboxes from one template store, so a session and a sandbox can run on the same build under one
activation lease ([design](../../specs/2026-11-05-combined-control-plane-design.md)). Use a
namespace of its own, not a sandbox-service one: the run refuses, before applying anything, a namespace whose
`moca-mu1` holds `SH_JANITOR_TOKEN` but no `SH_EXCHANGE_TOKEN`, or that has the `sbx-api` Route,
unless `SBX_CONVERT_TO_COMBINED=1` says the conversion is meant. It needs, beside the inputs above:

    SBX_PROFILE=combined
    SBX_MOCA_HOST=<supervisor route host>      # a fourth distinct host; SBX_MOCA_TLS_{CERT,KEY} optional
    SBX_SANDBOX_IMAGE=<repo>@sha256:<digest>   # the in-cluster container sandbox (SBX_SANDBOX_REPLICAS, default 0)
    SBX_IMAGE=<repo>@sha256:<digest>           # pinned by digest too

It turns the template store on, adds the harness's keys to `moca-mu1`, and writes its files to
`deploy/sbx/.generated-<namespace>/`, so a sandbox-service namespace's generated files stay as they are.
Egress credentials are not supported with it yet. On `combined` any GitHub account can log in and use
sessions; the sandbox routes and template writes still need enrollment: `SBX_ALLOWED_SUBJECTS`, an admin, or a subject
enrolled through `/v1/subjects` ([Users, enrollment and roles](../../reference/users-and-roles.md)).

Clients log in once to the API host: `mocactl login --control-plane-url https://<api host>` for
sessions and `mocactl sbx login --control-plane-url https://<api host>` for sandboxes; later commands
use the login's control plane. When a Route's certificate is self-signed (`moca-ca.crt` for the
supervisor Route, in the generated folder) or the router's is not publicly trusted, set
`NODE_EXTRA_CA_CERTS=<ca.pem>` for `mocactl`.
