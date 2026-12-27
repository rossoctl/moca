---
sidebar_position: 1
title: Install Moca Sandbox
description: Install Moca Sandbox from a Moca checkout - the cluster side on OpenShift, then a snapshot, a worker and the janitor on each KVM host.
---

# Install Moca Sandbox

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and limits
> may change. Known limits: [Limits operators must know](runbook.md#9-limits-operators-must-know).

This page installs Moca Sandbox from a Moca checkout, in the order the parts depend on
each other. You deploy:

- **On an OpenShift cluster**, in one namespace: the sandbox control plane, the sandbox relay and
  Redis, reached through three Routes. **api** (edge TLS) serves logins and the sandbox resource;
  **attach** (passthrough) is where KVM hosts' workers dial in; **exec** (passthrough) carries
  clients' `Exec` calls.
- **On each KVM host**: one worker per template, the guests' egress proxy (`moca-egress`) and a
  janitor; for self-serve templates, a host agent too.

Every setting, with its default and rule, is in [Moca Sandbox settings](settings.md). Day-to-day
operation (users, templates, keys, outages, upgrades) is in [the runbook](runbook.md).

## Before you begin

On your machine, the **cluster side** needs:

- `kubectl` logged in with edit rights in an **existing namespace that only Moca Sandbox
  uses**: its default-deny and relay NetworkPolicies cut off anything else running there.
- `jq`, and an `openssl` that makes Ed25519 keys (OpenSSL 1.1.1 or later; on macOS,
  `brew install openssl@3`).
- Three distinct hostnames for the Routes, in the cluster's router domain.
- A **GitHub OAuth app** for this deployment, with device flow enabled, and its client id. (For
  an OIDC provider instead, see [OIDC login](../oidc-login.md).)
- The numeric GitHub user ids of your first users and admins:
  `gh api users/<login> --jq .id`.

Each **KVM host** needs:

- `/dev/kvm`, cgroups v2 and no swap: bare metal, or an instance type with nested virtualization;
- Firecracker and the jailer at `/usr/local/bin/firecracker` and `/usr/local/bin/jailer`
  (Firecracker v1.17.0 from its release tarball works);
- outbound TCP 443 to the attach host, and a Moca checkout of the same version;
- Go.

On each KVM host, build two binaries with it:

- Moca Sandbox's own worker, at `/usr/local/libexec/sbx/microvm-worker`, built from the
  checkout's root:

  ```bash
  CGO_ENABLED=0 go build -o microvm-worker ./remote-worker/cmd/microvm-worker
  sudo install -D -m 0755 microvm-worker /usr/local/libexec/sbx/microvm-worker
  ```

- the egress proxy, at `/usr/local/bin/moca-egress` (the install refuses without it, unless
  `--no-egress`):

  ```bash
  CGO_ENABLED=0 go build -o moca-egress ./remote-worker/cmd/moca-egress
  sudo install -m 0755 moca-egress /usr/local/bin/moca-egress
  ```

## 1. Write the env file

Keep the inputs in a file outside the repository, for example `~/sbx.env`:

```bash
SBX_NAMESPACE=<namespace>
SBX_API_HOST=<api route host>
SBX_ATTACH_HOST=<attach route host>
SBX_EXEC_HOST=<exec route host>
SBX_IMAGE=<image ref>
SBX_WORKERS="sbx_default"                  # one worker id per template
SBX_TEMPLATES_FILE=<path to templates.json>
SBX_GITHUB_CLIENT_ID=<client id>
SBX_ALLOWED_SUBJECTS=github:<id>,github:<id>
SBX_ADMIN_SUBJECTS=github:<id>
SBX_WORKSPACE_FS_GIB=<n>                   # the KVM host's workspace filesystem, in GiB
```

A subject is `github:` plus the numeric GitHub user id, not the login. A user who is not enrolled
is told their own subject by `mocactl sbx login`, so they can send it to you.

The templates file lists one template per worker in `SBX_WORKERS`. A template id is lower-case
letters, digits and dashes, and unique; `tools` is what `mocactl sbx templates list` shows:

```json
[
  {
    "id": "default",
    "worker": "sbx_default",
    "description": "bash, git, Python 3",
    "tools": ["bash", "git", "python3"]
  }
]
```

Everything else has a default. The optional inputs (lifetimes, quotas, lease mode, egress
credentials, OIDC, storage classes, certificates) are in
[Moca Sandbox settings](settings.md#optional-inputs).

## 2. Deploy the cluster side

From the Moca checkout:

```bash
deploy/sbx/setup.sh --env-file ~/sbx.env
```

`setup.sh` checks every input before it applies anything, and a refusal names the input and the
rule. It writes the control plane's settings to ConfigMaps, its generated keys and tokens to
Secrets, and one bundle per worker and one for the janitor under `deploy/sbx/.generated/`. Keep
that directory between runs: later runs read it
([Lifetimes, tokens and certificates](settings.md#lifetimes-tokens-and-certificates)).

Check that the three pods run:

```bash
kubectl -n <namespace> get pods
```

Re-run `setup.sh` after any change to the env file. Tokens, the signing key and certificates are
kept.

## 3. Build a snapshot for each template

On the KVM host, build each template's golden snapshot under `/srv/sbx/snapshots/<image>` with
`deploy/microvm/build-snapshot.sh` (the steps, from the guest kernel to checking the manifest, are
in [Build the golden snapshot](../harness/microvm-tier.md#build-the-golden-snapshot)). To make one
from a container image instead, use `deploy/sbx/template-onboarding/template-build.sh`
([the runbook, §5](runbook.md#5-adding-updating-and-removing-a-template)).

## 4. Install a worker for each template

Copy each worker's bundle to the KVM host, install it, and remove the copy:

```bash
scp -r deploy/sbx/.generated/workers/<id> <host>:sbx-<id>
ssh <host> sudo <checkout>/deploy/sbx/install-host.sh sbx-<id> --snapshot <image> --budget-mb <n>
ssh <host> rm -r sbx-<id>
```

`--budget-mb` must hold at least one session of the snapshot's guest; left out, the install picks
a budget that does ([the rule](settings.md#what-install-hostsh-installs-on-a-kvm-host)). Size it
for the commands that may run at once on the template
([Limits](runbook.md#9-limits-operators-must-know)).

The first worker's install also installs `moca-egress.service` (allowlist in
`/etc/sbx/moca-egress.env`, [Guest egress](guest-egress.md#guest-egress)), the host sampler and the
snapshot read-ahead. The script waits up to 120 s for the worker to attach; a new worker's token
can take about a minute to reach the relay, so the first attaches may be refused.
[What install-host.sh installs](settings.md#what-install-hostsh-installs-on-a-kvm-host) lists
everything, and the undo (`install-host.sh --uninstall <id>`).

## 5. Install the janitor

The janitor frees the workspaces of ended sandboxes. Install it once per host, from its bundle:

```bash
scp -r deploy/sbx/.generated/janitor <host>:sbx-janitor
ssh <host> sudo <checkout>/deploy/sbx/install-host.sh --janitor sbx-janitor
ssh <host> rm -r sbx-janitor
```

It needs `jq` and `curl` on the host, and runs every 15 minutes. If the API Route's certificate
is not publicly trusted, set `SBX_API_CA_FILE` before step 2, or every janitor run logs
`skipped` ([the janitor's wait](settings.md#lifetimes-tokens-and-certificates)).

## 6. Optional: let users make their own templates

Users can make templates from container images when the deployment has a **template store** and
a **host agent** on each KVM host that builds them. With **template auto-install**, each host
agent also installs the workers of the builds it made, so no operator step is left per template.

1. Add the inputs to the env file and re-run `setup.sh`:

   ```bash
   SBX_TEMPLATE_STORE=1
   SBX_TEMPLATE_HOSTS="kvm-a"          # the hosts whose agents build and install templates
   SBX_TEMPLATE_AUTO_INSTALL=1
   ```

   It writes one bundle per template host, `deploy/sbx/.generated/host-agent/<id>/`.

2. On each template host, work from the Moca checkout the agent builds from (`/srv/sbx/src` by
   default). Copy the host's bundle there, for example to `~/host-agent-bundle`. With egress
   credentials on (`SBX_EGRESS_CREDENTIALS=1`, with the template host listed in `SBX_EGRESS_HOSTS`), copy
   `deploy/sbx/.generated/egress/<host id>` over too and install it first, because the agent
   starts claiming builds as soon as it is installed:
   `sudo /srv/sbx/src/deploy/sbx/install-host.sh --egress <copied egress bundle>`. Then install
   the agent:

   ```bash
   sudo /srv/sbx/src/deploy/sbx/install-host.sh --host-agent ~/host-agent-bundle --kernel /path/to/vmlinux
   ```

   It checks every prerequisite before writing anything (`/dev/kvm`; `podman`, `go`,
   `firecracker`, `jailer`, `jq`, `curl` and `flock` on systemd's default `PATH`; the kernel; the
   checkout; with auto-install, the worker binary and `moca-egress`), and ends with the agent's
   check. Delete the bundle copy afterwards.

3. Give users a memory allowance, or nobody can create a template (`403 templates_not_enabled`):

   ```bash
   mocactl sbx templates quota default --memory-mib 8192          # everyone without their own
   mocactl sbx templates quota github:<id> --memory-mib 16384     # one user
   ```

On template hosts, the default template can then run as a replica set of store builds, one per
host, whose sandboxes fail over ([The default template as replica builds](template-hosts.md#the-default-template-as-replica-builds)).

The details (worker tokens, egress hosts, active limits) are in
[Self-serve templates](settings.md#self-serve-templates-the-template-store-and-auto-install) and
[Template hosts and auto-install](template-hosts.md). To offer a template to everyone, see
[Offer templates to every user](offer-templates.md).

## 7. Check the install

1. From the cluster side, read-only:

   ```bash
   deploy/sbx/status.sh --env-file ~/sbx.env
   ```

   It reports the attached workers, the live and retained sandboxes, and the last hour's `Exec`
   latency and error rate. Its first line names the `kubectl` context and API server in use. A line
   that says `unavailable` names the `kubectl` call that failed: most often the `kubectl` login has
   expired, or points at another cluster. Such a line makes the command exit 1, so a script or a
   glance at the exit code does not read an unreadable check as healthy; it exits 0 only when every
   check was read.

2. On each KVM host:

   ```bash
   sudo deploy/sbx/status.sh --host
   ```

   ```text
   unit sbx-worker@sbx_default.service: active
   unit sbx-janitor.timer: active
   unit sbx-sampler.timer: active
   workspace filesystem: 46% used, 376G of 879G (458G free) on /
   …
   ```

   With a host agent, `sudo /usr/local/libexec/sbx-host-agent.sh --check` ends with
   `ready: this host can claim template builds`.

3. As an admin, read the settings the control plane runs with, and check each one you set:

   ```bash
   mocactl sbx admin settings
   ```

   One row per setting: `KEY`, `VALUE` (a token, key or CA only as `set` or `unset`), `SOURCE`,
   and who may change it (`WHO`) and how (`HOW`). `SOURCE` is `env:<KEY>` for a value your env
   file set, `default` for one it left out, `policy:<field>` for the template policy, and
   `host-report:<id>` for what a template host's agent last reported (`no-report:<id>` for a host
   in `SBX_TEMPLATE_HOSTS` that has not reported since the control plane last started; a host agent
   reports on its next poll). A value you set that shows `default` did not
   reach the control plane: check the env file and re-run `setup.sh`. With self-serve templates
   (step 6), check `templates.store`, `templates.hosts`, `templates.autoInstall`, and each host's
   `host.<id>.reportedAt` and `host.<id>.agentInstall`. The last line names the template policy's
   digest, or says there is no template store.

   What each read shows:

   | To check                                                                                 | Read                                  |
   | ---------------------------------------------------------------------------------------- | ------------------------------------- |
   | The control plane's settings, where each came from, who changes it and how               | `mocactl sbx admin settings` (admins) |
   | What applies to one user: quotas, memory allowance, sandbox limits, registries, profiles | `mocactl sbx settings` (that user)    |
   | The template policy: profiles, rules, registries                                         | `mocactl sbx policy`                  |
   | Each KVM host's active slots, start line and memory headroom                             | `mocactl sbx hosts`                   |

   A setting that only the relay or a worker holds (`SH_SANDBOX_MAX_INFLIGHT`, a worker's memory
   budget, a worker installed with `--no-egress`) is in neither settings read, because the control
   plane cannot check it: [the configuration reference](../../reference/configuration.md#moca-sandbox-deploysbx-where-each-key-lives)
   says where each one lives.

4. As an enrolled user, run steps 1 to 3 of the [sandbox quickstart](../../get-started/index.md),
   then `mocactl sbx doctor` in that repository. Every check says `ok`. `mocactl sbx settings`
   shows what applies to that user.

5. Optional: run the [live smoke](live-checks.md#live-smoke), which checks isolation between two
   users, deletion and the janitor.

## 8. Let users in

Send your users the API host and the [sandbox quickstart](../../get-started/index.md). To add or
remove one, change `SBX_ALLOWED_SUBJECTS` and re-run `setup.sh`, or, with a template store, use
`mocactl sbx admin subjects enroll github:<id>`
([the runbook, §4](runbook.md#4-adding-or-removing-a-user)). Who may do what is in
[Users, enrollment and roles](../../reference/users-and-roles.md).

## Next steps

- [The runbook](runbook.md): users, templates, key rotation, outages, disk and status.
- [Offer templates to every user](offer-templates.md).
- [Upgrading](runbook.md#2-upgrading), [the upgrade notes](upgrade-notes.md), and
  [uninstalling](runbook.md#12-uninstalling).
- [Hardening checklist](hardening.md).
- [Moca Sandbox settings](settings.md): every input.

Tested on a running deployment at v0.12.0, 2026-12-09: the pods in step 2, all of step 7 (with
live smoke steps 8 and 9) and step 8 (`admin subjects enroll` and `unenroll`).
