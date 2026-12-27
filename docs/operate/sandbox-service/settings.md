---
sidebar_position: 2
title: Moca Sandbox settings
description: Every setup.sh input with its default and rule, what install-host.sh installs on a KVM host, and the rules setup.sh enforces.
---

# Moca Sandbox settings

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

This page is the reference behind [Install Moca Sandbox](install.md): every `setup.sh`
input with its default and rule, the checks `setup.sh` makes, and what `install-host.sh` installs
on a KVM host. Every input lives in the env file you pass to `setup.sh --env-file`; re-run it after
any change.

**Where each input lands.** `setup.sh` writes the control plane's identity and admin keys to the
ConfigMap `moca-settings`, the sandbox profile's and the relay's to `sbx-settings`, its generated
tokens and keys to Secrets, and the workers' settings to each worker bundle. The
[configuration reference](../../reference/configuration.md#moca-sandbox-deploysbx-where-each-key-lives)
maps every input to its runtime key, names the ConfigMap, Secret or bundle it lives in, and says what
a change restarts. `mocactl sbx admin settings` shows what a running control plane uses, after a
first line with the control plane's version. After the settings it also shows the answering
replica's Node heap ceiling and heap use and its own cgroup's memory limit and use, as measured
when it answered. The cgroup's use is `memory.current`, the cgroup's whole charge with page cache
and kernel memory, not the process's RSS, so it can sit well above the heap's use.

## Required inputs

| Variable               | What it is                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `SBX_NAMESPACE`        | An existing namespace, dedicated to Moca Sandbox                                       |
| `SBX_API_HOST`         | The **api** Route's host (edge TLS): the control plane, login and the sandbox resource |
| `SBX_ATTACH_HOST`      | The **attach** Route's host (passthrough): KVM hosts' workers dial in                  |
| `SBX_EXEC_HOST`        | The **exec** Route's host (passthrough): clients' `Exec` calls. The three hosts differ |
| `SBX_IMAGE`            | The Moca image the control plane and the relay run                                     |
| `SBX_WORKERS`          | One worker id per template, space-separated                                            |
| `SBX_TEMPLATES_FILE`   | The templates file ([Install, step 1](install.md#1-write-the-env-file))                |
| `SBX_GITHUB_CLIENT_ID` | This deployment's own GitHub OAuth app, with device flow on (not with `oidc`, below)   |
| `SBX_ALLOWED_SUBJECTS` | Who may log in: `github:<numeric id>`, comma-separated                                 |
| `SBX_ADMIN_SUBJECTS`   | Optional: the admins, in the same form                                                 |
| `SBX_WORKSPACE_FS_GIB` | The KVM host's workspace filesystem size, in GiB, for the disk check below             |

## Optional inputs

| Variable                               | Default                                 | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SBX_IDENTITY_PROVIDER`                | github                                  | `github` or `oidc`. With `oidc`, `SBX_GITHUB_CLIENT_ID` is not required and the three `SBX_OIDC_*` settings below are; the client secret must already sit in a Secret named `moca-oidc`, key `SH_OIDC_CLIENT_SECRET`, which `setup.sh` never touches ([OIDC login](../oidc-login.md)). Subjects are then `oidc:<provider sub>`; a mixed list is accepted                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_OIDC_ISSUER`                      | none                                    | required with `SBX_IDENTITY_PROVIDER=oidc` (`SH_OIDC_ISSUER` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SBX_OIDC_CLIENT_ID`                   | none                                    | required with `SBX_IDENTITY_PROVIDER=oidc` (`SH_OIDC_CLIENT_ID` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SBX_OIDC_REDIRECT_URI`                | none                                    | required with `SBX_IDENTITY_PROVIDER=oidc` (`SH_OIDC_REDIRECT_URI` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SBX_OIDC_SCOPE`                       | unset                                   | optional with `SBX_IDENTITY_PROVIDER=oidc`; written as `SH_OIDC_SCOPE` in `moca-settings` only when set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SBX_OIDC_GROUP_CLAIM`                 | unset                                   | optional with `SBX_IDENTITY_PROVIDER=oidc`: the `id_token` claim carrying the user's groups (w3id: `groups2`), for enrollment by group membership at login (`SH_OIDC_GROUP_CLAIM` in `moca-settings`); does nothing without `SBX_OIDC_ENROLL_GROUP` ([OIDC guide](../oidc-login.md#enrolling-users-by-group))                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SBX_OIDC_ENROLL_GROUP`                | unset                                   | optional with `SBX_IDENTITY_PROVIDER=oidc`: the group whose membership enrolls, decided from the verified `id_token` at login, with no store write; a user who leaves the group stays enrolled until their next login. Needs `SBX_OIDC_GROUP_CLAIM`; each is one printable token, no spaces (`SH_OIDC_ENROLL_GROUP` in `moca-settings`)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SBX_TEST_USERS`                       | 0 (off)                                 | dev/test only. `1`-`1000` synthetic `test:<n>` logins behind a shared secret (`mocactl sbx login --test-user N`), so `SH_TEST_USERS` lands in `moca-settings`; the secret is generated into the Secret `moca-test-users`, kept across runs and deleted when off. Needs `SBX_TEST_USERS_ACK`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SBX_TEST_USERS_ACK`                   | none                                    | required with `SBX_TEST_USERS`: the literal `i-know-this-is-not-for-production`, the same acknowledgement `deploy/k8s/setup.sh` asks for on `--target ocp` -- a stale export in the env file would quietly keep a password-gated login path alive                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_TEST_USERS_ENROLLED`              | off                                     | dev/test only. `1` writes `SH_SANDBOX_TEST_USERS_ENROLLED=true` (`sbx-settings`) and lists the `test-users` Component, enrolling `test:1..SBX_TEST_USERS` for the sandbox routes as a range check. On this profile enrollment is the login gate: every holder of the shared secret gets a working account. Required with `SBX_TEST_USERS` (a count nothing enrols is refused); `1` or unset, and unset prunes the key, drops the Component and deletes nothing else                                                                                                                                                                                                                                                                                          |
| `SBX_RELEASE_CONTROL`                  | on                                      | Unset or `1` turns on the relay's control listener: the control plane frees an ended sandbox's workspace and standby VMs on its worker at once, instead of at the worker's idle reclaim. Its bearer is generated into the Secret `moca-relay-release`; see [the release listener](runbook.md#the-release-listener). `0` turns it off                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SBX_EGRESS_CREDENTIALS`               | off                                     | `1` enables user-scoped egress credentials (`mocactl sbx credentials`); needs host steps after: [Credential injection](guest-egress.md#credential-injection---egress)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SBX_EGRESS_CREDENTIAL_TTL_SECONDS`    | 60                                      | 5-300 seconds, with `SBX_EGRESS_CREDENTIALS=1` (`SH_EGRESS_CREDENTIAL_TTL_SECONDS` in `sbx-settings`); unset, the control plane's default of 60 applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SBX_CREDENTIAL_STORE`                 | `file`                                  | with `SBX_EGRESS_CREDENTIALS=1`: `file` (a PVC) or `vault` (Vault KV v2 -- no PVC and no `Recreate`, because the ciphertext is not on a volume). `vault` needs `SBX_VAULT_ADDR`; see [Vault instead of the PVC](guest-egress.md#vault-instead-of-the-pvc). Switching an existing deployment does **not** migrate what the PVC store already holds                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_VAULT_ADDR`                       | none                                    | **required** with `SBX_CREDENTIAL_STORE=vault`: an absolute http(s) URL, e.g. `https://vault.internal:8200` (`VAULT_ADDR` in `sbx-settings`). A path is kept, for a Vault behind a reverse proxy under a sub-path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_VAULT_KV_MOUNT`                   | `secret`                                | optional with `vault`: the KV **v2** mount (`SH_VAULT_KV_MOUNT` in `sbx-settings`, written only when set; KV v1 will not work)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SBX_VAULT_PATH`                       | `moca/credentials`                      | optional with `vault`: the prefix under the mount (`SH_VAULT_PATH` in `sbx-settings`, written only when set)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SBX_VAULT_NAMESPACE`                  | unset                                   | optional with `vault`: a Vault Enterprise / HCP namespace (`VAULT_NAMESPACE` in `sbx-settings`, written only when set). The Vault **token** is never a setting -- the control plane reads it from a file a Vault Agent writes ([Vault instead of the PVC](guest-egress.md#vault-instead-of-the-pvc))                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SBX_REDIS_IMAGE`                      | the base's Valkey 9                     | `repository[:tag]@sha256:<digest>`: the image Redis runs. Set it to Redis 7 for a namespace whose data a Redis 7.4 wrote: Valkey 9 cannot read RDB format 12, and its load aborts ([Upgrading](runbook.md#2-upgrading)). Unset, `setup.sh` refuses to run on a namespace whose `redis` StatefulSet runs an image other than Valkey                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SBX_STORAGE_CLASS`                    | unset                                   | a storage-class name (lower-case alphanumerics, `-` and `.`): the `storageClassName` written into every claim the deployment renders (the `redis` StatefulSet's `volumeClaimTemplates`, the template store's PVC (overridden by `SBX_TEMPLATE_STORAGE_CLASS`), and the egress credential store's PVC) -- for a cluster with no default StorageClass, where each claim would pend until patched by hand. Fresh claims only: the class of anything that already exists is immutable, so `setup.sh` refuses a run whose knob disagrees with what is live (a different class, or the knob unset against a class an earlier `SBX_STORAGE_CLASS` run applied; a claim class the cluster's default StorageClass filled in is left alone)                            |
| `SBX_TEMPLATE_STORAGE_CLASS`           | unset                                   | a storage-class name, as `SBX_STORAGE_CLASS`: the class for the template store's PVC alone (`moca-sbx-templates`). On a multi-zone cluster an `Immediate` block class provisions each claim in a fixed zone, and when a second block claim is present (egress credentials on) it and the store must attach to the control plane's node; a `WaitForFirstConsumer` class here binds the store in the scheduling pod's zone without moving the claims that already exist (their classes are immutable). Unset: `SBX_STORAGE_CLASS`. Needs `SBX_TEMPLATE_STORE=1` and is checked like `SBX_STORAGE_CLASS`; a live claim carrying another class is refused, never changed in place                                                                                |
| `SBX_CP_MEMORY_MI`                     | unset: the base's 512Mi / 256Mi         | the control plane's memory limit in MiB, 512-16384; its request becomes half the limit, and Node's heap ceiling is pinned at `SBX_CP_HEAP_MI` with `NODE_OPTIONS=--max-old-space-size=<SBX_CP_HEAP_MI>` on the `control-plane` container. The CPU request and limit and the overlay's env are kept. Unset, nothing is patched and the image's entrypoint sets the ceiling to three quarters of the limit; a ceiling pinned in `NODE_OPTIONS` wins over the entrypoint's. In no settings hash, but a change alters the pod template, so the apply rolls the control plane (one replica: run it in a quiet window). Because the overlay sets the limit, a run without this input puts back the base's 512Mi                                                    |
| `SBX_CP_HEAP_MI`                       | three quarters of `SBX_CP_MEMORY_MI`    | Node's heap ceiling in MiB, at least 256 and at most three quarters of `SBX_CP_MEMORY_MI`, inclusive (heap <= limit \* 3 / 4 in whole MiB, rounded down: the entrypoint's own rule, so the default passes; the quarter left is Node's memory outside the heap, and a heap above it is refused before anything is applied). Needs `SBX_CP_MEMORY_MI`, and is refused without it                                                                                                                                                                                                                                                                                                                                                                               |
| `SBX_TEMPLATE_POLICY_FILE`             | unset                                   | with the template store: the template policy as JSON (the bare policy or `mocactl sbx policy --json` output), written at the end of the run through `PUT /v1/policy` as a compare-and-set, with the installer token `SH_INSTALLER_TOKEN` (from `moca-mu1`) instead of a login, so a widening needs no identity provider. Refused before anything is applied unless it is one JSON object with a `schema` and `profiles`. The run prints the diff, the control plane's dry-run verdict and the new digest, and refuses to replace a policy an admin changed since its last write; the ConfigMap `sbx-policy-applied` records the digest, who ran the run and when ([Writing the policy at deploy time](template-policy.md#writing-the-policy-at-deploy-time)) |
| `SBX_ACK_POLICY`                       | unset                                   | `1`, with `SBX_TEMPLATE_POLICY_FILE`: let the file replace a stored policy that `setup.sh` did not write last, per-subject quota overrides included. On the command line for that one run, after reading the diff, never in the env file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_TRUSTED_PROXY_HOPS`               | 1                                       | with `SBX_IDENTITY_PROVIDER=oidc` only: a whole number, the proxies in front of the control plane that append to `X-Forwarded-For` (`SH_TRUSTED_PROXY_HOPS`). 1 is the `sbx-api` Route's router, whose Route pins `set-forwarded-headers: append`; `0` keys every client by the socket peer, behind the router the router itself. It picks the address the OIDC login start's per-source bound keys on ([OIDC guide](../oidc-login.md))                                                                                                                                                                                                                                                                                                                      |
| `SBX_OIDC_MAX_PENDING_PER_SOURCE`      | 20 (control plane)                      | with `SBX_IDENTITY_PROVIDER=oidc` only: a whole number, the live OIDC login starts one client address may hold (`SH_OIDC_MAX_PENDING_PER_SOURCE`); `0` turns the bound off, for clients that all arrive from one address; set both in the env file: `setup.sh` rewrites `moca-settings` whole, so a hand edit is overwritten at the next run                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SBX_LIFETIME_DAYS`                    | 7                                       | 1-30, at most `SBX_MAX_LIFETIME_DAYS`: the default idle lifetime. A sandbox ends after this many days without use (`SH_SANDBOX_LIFETIME_SECONDS`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SBX_MAX_LIFETIME_DAYS`                | 30                                      | 1-30 or `off`: the longest idle lifetime an owner may pick (`mocactl sbx create --lifetime`); each worker's idle reclaim is set to this plus two days (below). `off`: idle lifetimes stay off (an absolute lifetime of `SBX_LIFETIME_DAYS`, and an idle reclaim of that plus two days), for an existing deployment until its hosts can be reinstalled; set a number on the day you reinstall them ([Upgrading](runbook.md#2-upgrading))                                                                                                                                                                                                                                                                                                                      |
| `SBX_LOWER_WORKSPACE_IDLE`             | unset                                   | `1`: after a lowered `SBX_MAX_LIFETIME_DAYS`, write the shorter idle reclaim into the bundles (with `SBX_ACK_HOSTS=1`); set it only once the old maximum has passed (below), on the command line for that one run, never in the env file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_TOKEN_TTL_MINUTES`                | 15                                      | 5-60: a sandbox token's lifetime, the longest command, and the delete delay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SBX_RETENTION_DAYS`                   | 14                                      | 1-90: how long a deleted or expired sandbox stays in `mocactl sbx list` (a deleted one, or an expired one its owner dismissed with `sbx rm`, with `--include-deleted`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SBX_MAX_PER_SUBJECT`, `SBX_MAX_TOTAL` | 3, 40                                   | live sandboxes per user, and in all. `SBX_MAX_PER_SUBJECT` is the most any user may have: an admin may set a lower or equal cap per user (`mocactl sbx templates quota SUBJECT --sandboxes N`, [A user's live-sandbox cap](../../reference/users-and-roles.md#a-users-live-sandbox-cap))                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_MAX_INFLIGHT`                     | 2                                       | 1-8: `Exec` calls one sandbox may have in flight at the relay                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SBX_MAX_CONCURRENT_CREATES`           | 16                                      | sandbox creates one control-plane replica runs at once; past it a create answers `503 server_busy` with `Retry-After: 1` (`SH_SANDBOX_MAX_CONCURRENT_CREATES`). Unset, no key is written and the control plane's default applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SBX_WORKSPACE_IMAGE_MB`               | 2048                                    | the per-sandbox workspace size the disk check below assumes (at most 65536); not a worker's size, which is its snapshot's workspace drive (`build-snapshot.sh --workspace-mb`), set by `install-host.sh`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SBX_{API,ATTACH,EXEC}_TLS_{CERT,KEY}` | none                                    | the Route's certificate; otherwise the router's (api) or a self-signed one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SBX_JANITOR_WAIT_MINUTES`             | 60; raised when a lease mode is allowed | how long after a sandbox ends the janitor frees its workspace (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SBX_API_CA_FILE`                      | none                                    | a PEM CA the host janitor trusts for the API Route (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Lease mode

A sandbox runs in one of three modes. `per-exec` runs every command in a fresh microVM. `lease`
keeps one guest across commands. `lease+processes` is a lease that can also keep tracked processes
running between commands. Owners pick a mode with `mocactl sbx create --mode` or `mocactl sbx mode`
([Lease mode](../../sandbox/how-to/lease-mode.md)).

Lease mode has five inputs. `setup.sh` writes them to `sbx-settings`, which the control plane
reads, except `SBX_LEASE_CACHE_DROP_S` and `SBX_LEASE_FPR_ORDER`, which go only to the worker
bundles:

| Variable                         | Default                          | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SBX_MODES_ALLOWED`              | `per-exec,lease,lease+processes` | the modes an owner may pick (`SH_SANDBOX_MODES_ALLOWED`), a comma list of `per-exec`, `lease` and `lease+processes`, no spaces. `per-exec` is always allowed, listed or not; `per-exec` alone turns lease mode off                                                                                                                                                                                                                                                                                                                                             |
| `SBX_IDLE_CEILING_S`             | 1800                             | 300-86400: the longest lease idle timeout an owner may set, in seconds (`SH_SANDBOX_IDLE_CEILING_S`). An owner who sets none gets the worker's default, 300 s. It also goes into every worker bundle as `SH_LEASE_IDLE_CEILING_S`, so the workers clamp alike: after a change, re-run `install-host.sh` with the new bundle on every host (a running worker keeps its old ceiling)                                                                                                                                                                             |
| `SBX_LEASE_CACHE_DROP_S`         | 30                               | 0-86400: how long a lease stays idle, in seconds, before its guest drops its clean page cache, so the worker charges the lease only its working set; 0 turns the drop off. Only the workers read it, from every bundle as `SH_LEASE_CACHE_DROP_S`: after a change, re-run `install-host.sh` with the new bundle on every host (a running worker keeps its old value). A lease's next command after a drop rereads its files, about 1.2-1.3× slower in one measurement                                                                                          |
| `SBX_LEASE_CACHE_DROP_CEILING_S` | 1800                             | 30-86400: the longest page-cache drop delay an owner may set (`--cache-drop`, `cacheDropS`), in seconds (`SH_SANDBOX_CACHE_DROP_CEILING_S`). An owner who sets none gets `SBX_LEASE_CACHE_DROP_S`, and a worker with its drop off ignores an owner's. It also goes into every worker bundle as `SH_LEASE_CACHE_DROP_CEILING_S`, so the workers clamp alike: after a change, re-run `install-host.sh` with the new bundle on every host                                                                                                                         |
| `SBX_LEASE_FPR_ORDER`            | 4                                | 0-10, or `kernel`: the free-page reporting order a lease guest gets on its first request, so it returns freed memory to the host in blocks of 2^order pages (64 KiB at 4; not the x86 kernel's 2 MiB). `0` returns 4 KiB blocks and frees the most, at a few ms more on a small command after a large free; `kernel` keeps the kernel's. Per-`Exec` VMs always keep it. Only the workers read it, from every bundle as `SH_LEASE_FPR_ORDER`: after a change, re-run `install-host.sh` with the new bundle on every host (a running worker keeps its old order) |
| `SBX_LEASE_HINTS`                | off                              | `off`, `shadow` or `on`: what the workers do with lease hints. `shadow` records and logs them and never changes when a lease ends; `on` also ends a lease once every session on it is past its `SBX_LEASE_TIMING` deadline (`turn_end_hint`). `on` is for trials until shadow scoring sets a default; it acts on every agent's hints, including setups with background tasks. The bundles carry it as `SH_LEASE_HINTS` only when not `off`: after a change, re-run `install-host.sh` with the new bundle on every host                                         |
| `SBX_LEASE_TIMING`               | unset                            | With `SBX_LEASE_HINTS=on`, the sessions' timing, for example `after_turn:60,waiting:120`; the format is [`SH_LEASE_TIMING`'s](../../reference/configuration.md#microvm-worker-remote-workercmdmicrovm-worker). Set without `on`, `setup.sh` warns. The bundles carry it as `SH_LEASE_TIMING` only when set: after a change, re-run `install-host.sh` with the new bundle on every host                                                                                                                                                                         |

A worker binary from before `SBX_LEASE_HINTS=on` refuses to start with it: rebuild the binary
first (`install-host.sh` refuses to install one with `on`).

**Allowed does not mean default.** The default list allows all three modes, but a create that names
no mode is `per-exec`; an owner opts in. A microVM worker serves `lease` on its own once its
snapshot advertises `lease-v1`, so the control plane's list is the only switch. To turn lease mode
off, set `SBX_MODES_ALLOWED=per-exec` and re-run `setup.sh`. To turn off tracked processes only,
remove `lease+processes` from the list and re-run `setup.sh`.

**Before you rely on it:**

- **Snapshots.** Build them with the current `build-snapshot.sh`, so they advertise `lease-v1` and
  `balloon-fpr-v1` (and `lease-processes-v1` for `lease+processes`). A worker whose snapshot lacks
  the balloon still serves leases, but warns at start: its guests never return freed memory to the
  host.
- **Workers.** Upgrade every worker host first. Re-run `install-host.sh` with the new bundle
  whenever `SBX_IDLE_CEILING_S`, `SBX_LEASE_CACHE_DROP_S`, `SBX_LEASE_CACHE_DROP_CEILING_S` or
  `SBX_LEASE_FPR_ORDER` changes (a running worker keeps its old values). An owner's `cacheDropS`
  takes effect only once the relay and the worker are upgraded too; an older one ignores it, and
  the worker's own delay applies.
- **Tracked processes.** A worker that serves them says so in its Hello
  (`sbx:lease-processes-v1`), and the relay refuses a process call with `lease_unsupported:` for any
  worker that does not. So a worker host not yet upgraded refuses those calls instead of running
  them as commands. The relay ships in `SBX_IMAGE` with the control plane and is updated by the same
  `setup.sh` run that changes the list, so it is never older than the policy.
- **The janitor.** Its wait must exceed the token lifetime plus 30 s plus `SBX_IDLE_CEILING_S`
  ([the janitor's wait](#lifetimes-tokens-and-certificates)). The defaults pass as they are.

**Narrowing the list downgrades existing sandboxes at their next token mint.** Remove `lease` from
`SBX_MODES_ALLOWED`, and the next sandbox token (or `mode-token`) minted for a lease sandbox first
sets it to `per-exec` at a new epoch, which ends its live lease at the next Exec. The control-plane
audit log shows a `sandbox_mode_changed` with `reason: mode_not_allowed`. A lowered
`SBX_IDLE_CEILING_S` clamps the idle timeout of every token minted after it, without changing the
sandbox's record. The relay needs nothing new for lease mode: it verifies set-mode tokens with the
sandbox token keyset and issuer it already has.

**Known limits of lease mode.** None affects `per-exec` sandboxes.

- **On a snapshot built before v0.12.0, a lease VM's memory stays near its ceiling.** The guest
  keeps its page cache, so an idle lease is charged close to its full guest RAM, and on a
  memory-bound host leases fit fewer sessions than their working sets suggest. On a newer snapshot
  whose guest agent supports it (#1314 and later), the guest drops its page cache once a lease has
  been idle for `SBX_LEASE_CACHE_DROP_S` and returns its freed memory in blocks of
  2^`SBX_LEASE_FPR_ORDER` pages, and the worker does not charge a lease for the host's cache of its
  workspace. Under pressure the worker reclaims the lease idle the longest before it refuses new
  work.
- **On a snapshot built before v0.12.0, cancelling a running command ends its lease.** A client that
  aborts an Exec (Ctrl-C) ends the lease (`agent_dead`), and the next command starts a new guest;
  `/workspace` is kept. On a newer snapshot the guest kills the aborted command and the next one
  runs in the same guest. Aborting a process command (`lease+processes`) still ends the lease.
- **A workspace is its snapshot's size**, chosen at build time
  ([Limits](runbook.md#9-limits-operators-must-know)).

## Lifetimes, tokens and certificates

**One namespace per deployment.** The run refuses a `moca-mu1` Secret it did not create (another
Moca control plane's signing key, in a shared namespace or copied in). Two deployments also mint API
tokens under different issuers, so neither accepts the other's.

**The sandbox lifetime.** `SBX_LIFETIME_DAYS` is the default idle lifetime and must not exceed
`SBX_MAX_LIFETIME_DAYS`. Each worker's idle reclaim (`SH_WORKSPACE_IDLE`) is
`SBX_MAX_LIFETIME_DAYS` plus two days. The rules `setup.sh` enforces:

- A run that **raises** the idle in the bundles it last wrote is refused unless `SBX_ACK_HOSTS=1`,
  because a running worker keeps its old idle until `install-host.sh` is re-run on its host. The
  check reads `deploy/sbx/.generated/workers/`: keep that directory between runs (it is
  gitignored).
- A run that **lowers** the maximum keeps the bundles' idle at the highest they hold, until a run
  with `SBX_LOWER_WORKSPACE_IDLE=1` (and `SBX_ACK_HOSTS=1`) once the old maximum has passed.
- Changing only `SBX_LIFETIME_DAYS`, within the maximum, touches no host.
- `status.sh` shows each worker's idle against the maximum and warns when it is not above it.

The procedures, and what to do if the generated directory is lost, are in
[Changing the sandbox lifetime](runbook.md#3-changing-the-sandbox-lifetime). The first run on a
deployment set up before idle lifetimes is in [Upgrading](runbook.md#2-upgrading).

**Rotating the signing key is a hard cut.** The keyset holds only the current key, so there is no
overlap window, and every token signed with the old key is refused at once
([Rotating the signing key](runbook.md#6-rotating-the-signing-key)).

**Delete and de-enrollment are not immediate.** A sandbox token already issued keeps working until
it expires, plus the relay's 30 s clock leeway: up to `SBX_TOKEN_TTL_MINUTES` plus 30 s after a
`mocactl sbx rm`, or after a subject is removed from `SBX_ALLOWED_SUBJECTS`. An `Exec` still running
when that token expires is cancelled. Raising `SBX_TOKEN_TTL_MINUTES` allows longer commands at the
cost of a slower delete.

**The attach and exec certificates.** Without `SBX_{ATTACH,EXEC}_TLS_CERT/KEY`, those Routes use
self-signed certificates: the attach one ships in every worker bundle, and the control plane hands
the exec one to clients.

**The API Route's certificate.** With `SBX_API_TLS_CERT/KEY`, the run patches the certificate and
key onto the Route itself, never into the applied overlay or a file left on disk. OpenShift keeps an
edge Route's key in its spec, so anyone who can read Routes in the namespace (`view`) can read it:
give that role only to operators. Without them, the API Route uses the router's default
certificate. If that certificate is not publicly trusted (a self-signed or internal-CA wildcard),
`mocactl sbx login` fails its TLS check, and users need `NODE_EXTRA_CA_CERTS=<ca.pem>` in their
environment.

**The janitor's wait** (`SBX_JANITOR_WAIT_MINUTES`) defaults to 60 minutes, or
`SBX_TOKEN_TTL_MINUTES` + 5 when that is longer.

- The run refuses a wait that does not exceed the token lifetime plus 30 s: a deleted sandbox's last
  token must have expired before its workspace is freed.
- When `SBX_MODES_ALLOWED` names a lease mode, as the default does, the wait must also exceed that
  plus `SBX_IDLE_CEILING_S`, because each Exec of a still-valid token restarts the lease's idle
  clock, so a lease can stay live that long after the delete. With the defaults (15 min, 1800 s),
  60 minutes is enough.
- For a longer token lifetime or ceiling, an unset or empty wait is raised to the first whole minute
  past the bound, and the run logs the value. An explicit wait that is too short is refused, and the
  refusal names the minimum.
- A raise reaches the hosts only once `install-host.sh --janitor` is re-run with the new bundle.
- The janitor calls the API Route from the KVM host. If that Route's certificate is not publicly
  trusted, set `SBX_API_CA_FILE` to its CA, which is shipped in the janitor bundle. Otherwise every
  janitor run logs `skipped`.

## Checks setup.sh makes

The run checks every input before it applies anything, and a refusal names the input and the rule.

- **The disk check.** The run refuses when `SBX_MAX_TOTAL` × `SBX_WORKSPACE_IMAGE_MB` exceeds 80 %
  of `SBX_WORKSPACE_FS_GIB`: the quota is the disk control. `setup.sh` sees no snapshot, so the
  check assumes `SBX_WORKSPACE_IMAGE_MB` per sandbox; with templates built at other workspace
  sizes, set it to the largest.
- **What a re-run keeps and rolls.** Re-run it after any change; tokens, the signing key and
  certificates are kept. A change to any setting, the public keyset or a route certificate rolls the
  control plane and the relay, which read them only at boot ([which change rolls what](runbook.md#2-upgrading)).

## What install-host.sh installs on a KVM host

**The worker's memory budget.** The worker's guest RAM comes from the snapshot's `manifest.json`,
and `--budget-mb` must hold one session of it: (guest RAM + 32) × 3 + 1024 MiB, 13408 for a
4096 MiB guest. Without `--budget-mb`, the budget is 8192 MiB, or that minimum when it is larger,
and the install says which; an explicit smaller one is refused, naming the minimum. To size it for
concurrent use, see [Limits](runbook.md#9-limits-operators-must-know).

**The worker binary.** Moca Sandbox's workers run their own `microvm-worker` build,
`SBX_WORKER_BIN` (default `/usr/local/libexec/sbx/microvm-worker`, built from the same tree:
`CGO_ENABLED=0 go build -o /usr/local/libexec/sbx/microvm-worker ./remote-worker/cmd/microvm-worker`),
never the `/usr/local/bin/microvm-worker` that the microVM tier's worker (`deploy/microvm`) runs. A
missing one is refused.

**The attach wait.** The script waits up to `SBX_ATTACH_TIMEOUT` (120 s) for the worker's attach to
hold. A newly added worker's token reaches the relay only when the kubelet syncs the Secret, about a
minute, so the first attaches may be refused. Re-running it restarts the worker once, with the new
env file.

**Starting at boot.** By default it enables the worker's unit, so every host boot starts every
installed worker. Under a host agent, which starts and stops workers from the control plane's wanted
state, run it with `SBX_WORKER_AT_BOOT=0`: the unit is installed and started once, but not enabled
for boot, so a boot starts no worker and the agent starts the ones it should. Only `0` and `1` (the
default) are accepted; any other value, an empty one included, is refused before the host is
touched. A re-install applies the value it is given: with `0` it disables a unit an earlier install
enabled.

**Shared pieces.** A worker install also installs, once per host:

- `moca-egress.service`, the guests' allowlisted egress proxy (allowlist in
  `/etc/sbx/moca-egress.env`), before the first worker ([Guest egress](guest-egress.md#guest-egress));
- `/usr/local/libexec/sbx-reap-vms.sh`, the unit's `ExecStopPost=`. A worker's VMs run in `pool-N`
  cgroups beside the unit's own, which a stop does not reach, so after every exit it kills those of
  that worker's slice and waits for them to empty
  ([A KVM-host outage](runbook.md#10-a-kvm-host-outage));
- the snapshot read-ahead: it sets the kernel read-ahead of the block device holding `/srv/sbx` to
  `SBX_READ_AHEAD_KB` (default 512 KiB; `0` leaves the device alone) and installs
  `sbx-read-ahead.service` to set it again at each boot, whatever `SBX_WORKER_AT_BOOT` says. The
  setting is device-wide ([Snapshot read-ahead](host-tuning.md#snapshot-read-ahead));
- the host sampler: `/usr/local/libexec/sbx-sampler.sh`, `sbx-sampler.service` and
  `sbx-sampler.timer` (enabled whatever `SBX_WORKER_AT_BOOT` says), one JSON line of host load every
  `SBX_SAMPLER_INTERVAL_S` seconds (default 15; 5-3600; `0` installs none and removes an installed
  one). It needs no bundle and has no flag ([The host sampler](host-tuning.md#the-host-sampler)).

**The undo.** `install-host.sh --uninstall <id>` removes everything the install recorded in
`/etc/sbx/manifest` for that worker (its unit instance, slice, env file and CA). The last uninstall
on a host also removes the shared `sbx-worker@.service`, `sbx-reap-vms.sh`, `sbx.slice`, the host
sampler, the read-ahead unit (writing the device's earlier value back) and the `moca-egress.service`
it installed; with `--keep-shared` it keeps them. Workspace data under `/srv/sbx/workspaces/<id>` and
its jail `/srv/sbx/jail/j<12 hex of the id>` is kept; remove it by hand when no sandbox needs it.

### The janitor

It needs `jq` and `curl` on the host. It installs `/usr/local/libexec/sbx-janitor.sh`,
`/etc/sbx/janitor.env` and `/etc/sbx/janitor.token` (0600; the token is in that file only), and
enables `sbx-janitor.timer`, which runs every 15 minutes. What each run removes and logs is in
[The janitor](runbook.md#7-the-janitor).

Uninstalling the last worker leaves the janitor in place; `install-host.sh --uninstall-janitor`
removes it. Re-run `--janitor` with a new bundle after changing `SBX_JANITOR_WAIT_MINUTES`,
`SBX_TOKEN_TTL_MINUTES`, `SBX_API_HOST` or `SBX_API_CA_FILE`.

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

**`SBX_TEMPLATE_STORE=1`** adds the template store's PVC (`moca-sbx-templates`) and a host token
per host in `SBX_TEMPLATE_HOSTS` (the Secret `sbx-template-hosts`). With a store,
`SBX_TEMPLATES_FILE` is imported into the empty store once, at the control plane's first start
([Offer templates](offer-templates.md#which-way)).

**`SBX_TEMPLATE_AUTO_INSTALL`** lets each host agent install the workers of the builds it made:

- It needs `SBX_TEMPLATE_STORE=1` and at least one host in `SBX_TEMPLATE_HOSTS`, or the run is
  refused: `SBX_TEMPLATE_AUTO_INSTALL=1 needs SBX_TEMPLATE_STORE=1 and SBX_TEMPLATE_HOSTS`. Only
  unset, `0` or `1` are accepted.
- It writes `SH_WORKER_TOKENS=1` into `sbx-settings` for the control plane and the relay, so both
  roll together: the control plane signs a token for the worker of a build a host built, and the
  relay admits that worker with it. Off, it writes no `SH_WORKER_TOKENS` key at all, so a run with
  it off changes no settings hash and restarts nothing; turning it off again prunes the key.
- **It is opt-in, and a re-run never turns it on by itself,** because it also turns template
  creation off for every user without a memory allowance
  ([What an admin controls](offer-templates.md#what-an-admin-controls)). An existing deployment
  turns it on in the order of [the upgrade notes](upgrade-notes.md#turning-on-template-auto-install).
- `SBX_WORKER_TOKEN_TTL_S` (a whole number of seconds, 3600-2592000) sets a worker token's lifetime
  (`SH_WORKER_TOKEN_TTL_SECONDS`, the control plane only; the relay never reads it). Unset, the
  control plane's default is 604800 (7 days). With auto-install off it is refused:
  `SBX_WORKER_TOKEN_TTL_S needs SBX_TEMPLATE_AUTO_INSTALL=1`.

**The host bundles.** The run writes one bundle per template host,
`deploy/sbx/.generated/host-agent/<id>/`, and its log line for each host says where each file goes:

- `host-agent.env`: the API URL, the host id, `SBX_ACTIVE_LIMIT` (from `SBX_HOST_ACTIVE_LIMIT`,
  default 8), `SBX_AGENT_INSTALL` (`1` with auto-install on, `0` with it off) and
  `BUILD_VM_MEMORY_BOUND` (from `SBX_BUILD_VM_MEMORY_BOUND`, below);
- `host-agent.token`: the host's bearer;
- with auto-install on, `worker-defaults.env`: the settings every worker the agent installs gets,
  exactly the eight keys `install-host.sh --agent` takes, with the worker bundles' values
  (`RELAY_ADDR`, `RELAY_TLS`, `SH_WORKSPACE_IDLE`, `SH_WORKSPACE_IMAGE_MB`,
  `SH_LEASE_IDLE_CEILING_S`, `SH_LEASE_CACHE_DROP_S`, `SH_LEASE_CACHE_DROP_CEILING_S`,
  `SH_LEASE_FPR_ORDER`), and `relay-ca.crt` when the attach Route's certificate is self-signed.
  With auto-install off, those two files are removed from the bundle;
- `api-ca.crt`, with `SBX_API_CA_FILE`.

**`SBX_EGRESS_HOSTS`** (with `SBX_EGRESS_CREDENTIALS=1`) names each egress host and the declared
templates' workers it owns, as `kvm-a=sbx_default,sbx_py312;kvm-b=w3` (host ids
`^[a-z0-9][a-z0-9-]{0,30}$`). Unset, it is one host, `kvm`, owning every declared template's worker.
It accepts a host id from
`SBX_TEMPLATE_HOSTS` with no worker after the `=` (`kvm-a=`, or `kvm-a=;kvm-b=sbx_default`): a
template host serves egress for the workers its agent installs, which no list names. Its egress
bundle is written as for any egress host. Every other check is unchanged: a listed worker must be a
declared template's worker in `SBX_WORKERS`, every declared template's worker is owned by exactly
one host, and a host that is not a template host must list at least one. A store build's egress
is served by the host that owns the build now, after a crash takeover, a drain or a move, not only
by the host that built it (API 1.68.0), so every template host needs the same egress CA.

**The default template on template hosts.** With auto-install on, run the default as a replica set
of store builds (`mocactl sbx templates build default --spec F --replicas N --hosts A,B`), one
replica per host, so its sandboxes fail over; existing default sandboxes move to it by a migration
([The default template as replica builds](template-hosts.md#the-default-template-as-replica-builds),
[Migrating the default template](template-hosts.md#migrating-the-default-template)). Each replica
always runs, so raise `SBX_HOST_ACTIVE_LIMIT` by N. A host agent's migration copy runs for at most
`SBX_AGENT_MIGRATE_BUDGET_S` per `--once` run (60-7200 s, default 1800), a `host-agent.env` line of
your own.

**A retired declared entry.** Once a declared template's worker is migrated to a store build and
its build retired in the control plane, its `SBX_TEMPLATES_FILE` entry carries `"retired": true`
and its worker leaves `SBX_WORKERS` (`template-register.sh --retire-migrated WORKER` does both),
so the next run revokes its attach token. The entry stays: its worker stays declared, so the
control plane never issues it a worker token. `setup.sh` refuses a retired entry without
`SBX_TEMPLATE_STORE=1`, one whose worker is still in `SBX_WORKERS` or listed in
`SBX_EGRESS_HOSTS`, and a file in which every entry is retired.

**On each template host,** install the agent from its bundle, after the host's egress bundle when
egress credentials are on ([Install, step 6](install.md#6-optional-let-users-make-their-own-templates);
the details are in [Template hosts](template-hosts.md#set-up-a-template-host)). After a later
`setup.sh` run that changes a host bundle, copy the new bundle and run the same command again. It
takes the bundle's values, keeps the lines you added to `/etc/sbx/host-agent.env`, and keeps the
installed kernel when you leave out `--kernel`.

**`SBX_BUILD_VM_MEMORY_BOUND`** (`required`, `auto` or `off`; default `required`) is written into each
host bundle's `host-agent.env` as `BUILD_VM_MEMORY_BOUND`, which `build-snapshot.sh` reads on every
build the agent runs. Each build VM runs in its own cgroup with `memory.max`, inside the build's
delegated scope in `sbx.slice`, so a build can't take memory from the host's running workers:

- **`required`:** a build where that bound can't be set fails before any VM starts. The agent
  reports it failed with the code `bound_refused` (step `bound`), and the reason names what was
  missing.
- **`auto`:** a VM the bound can't reach runs unbounded, with a warning in the build's log under
  `/srv/sbx/agent-logs/`. Use it for a host you can't fix yet, or one being diagnosed.
- **`off`:** no bound is set.

Any other value is refused before anything is written. A host must be able to make the scope:
cgroup v2 with the memory controller, and a systemd that starts a transient scope with
`Delegate=yes`. On a host that can't (cgroup v1, an old systemd, a container host), every build
fails `bound_refused` at `required`. `sudo /usr/local/libexec/sbx-host-agent.sh --check` reports both
the setting and whether the host can bound its builds. A new bundle needs the new `install-host.sh`:
an older one refuses the bundle's new line (`has a line setup.sh does not write`). Because it is a
bundle key, a re-install replaces the value in `/etc/sbx/host-agent.env`, so change it through
`setup.sh`, not by hand. The details are in
[The build VMs' memory bound](template-hosts.md#the-build-vms-memory-bound).
