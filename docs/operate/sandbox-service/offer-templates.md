---
sidebar_position: 3
title: Offer templates to every user
description: The two ways to give every Moca Sandbox user a template - declared in the deployment's settings, or a deployment-visible template in the template store - and which to choose.
---

# Offer templates to every user

> **Preview.** Deployment templates, the template store and its policy are implemented but not yet
> declared Stable; interfaces and limits may change. Known limits:
> [Limits operators must know](runbook.md#9-limits-operators-must-know).

A template every user of Moca Sandbox can create sandboxes from comes one of two ways: the
deployment declares it in its own settings, or it is a template in the **template store** with
`deployment` visibility. This page says which to choose, and the short version of each.
[Adding a template](runbook.md#5-adding-updating-and-removing-a-template) and
[Template hosts and auto-install](template-hosts.md) are the full procedures; what users do is
[Make a template from a container image](../../sandbox/how-to/template-from-image.md).

## Which way

| Your deployment                                            | Use                                                                                      |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| No template store (`SBX_TEMPLATE_STORE` unset or `0`)      | [declared templates](#declared-templates): the only way                                  |
| A template store (`SBX_TEMPLATE_STORE=1`) with host agents | [deployment-visible templates in the store](#deployment-visible-templates-in-the-store)  |
| A template store, before the control plane's first start   | either: the declared list is imported into the store once, at that start                 |
| A store template for everyone, charged to nobody           | a deployment-visible template an admin [promotes to system-wide](#system-wide-templates) |

**The declared list is read into the store once.** With `SBX_TEMPLATE_STORE=1`,
`SBX_TEMPLATES_FILE` is imported into the empty store at the control plane's first start, and
ignored after that: a later change to it only logs a warning that the list differs from the
catalog. On a deployment with a store, add new templates
through the store.

## Declared templates

A declared template is an entry in `SBX_TEMPLATES_FILE`, served by one worker listed in
`SBX_WORKERS`, both in the env file `setup.sh` reads ([the settings reference](settings.md)). It has
no owner, it is visible to everyone, and it needs no activation: its worker is the deployment's to
run, always on. The short version, from a container image:

1. On the KVM host, `deploy/sbx/template-onboarding/template-build.sh SPEC --kernel PATH` builds the
   snapshot, checks it in a microVM, and writes a template record.
2. On your machine, `deploy/sbx/template-onboarding/template-register.sh --env-file FILE RECORD`
   adds the record's worker to `SBX_WORKERS` and its entry to the templates file.
3. Re-run `setup.sh`: it mints the worker's relay token and writes its bundle. It rolls the control
   plane, not the relay.
4. On the KVM host, `install-host.sh BUNDLE --snapshot <snapshot>` installs the worker, which
   attaches to the relay (`--budget-mb N` to size it for concurrent use, one session's worth at
   least without it; `--no-egress` for a template with no network).
5. Check it with `deploy/sbx/templates-check.sh`
   ([Checking the templates](live-checks.md#checking-the-templates)).

An update is a new worker for the new snapshot; the old one stays until its sandboxes end. Steps,
updates and removal: [the runbook's §5](runbook.md#5-adding-updating-and-removing-a-template), and
the onboarding guide's [§4](../../../deploy/sbx/template-onboarding/GUIDE.md#4-example-1-mocas-public-sandbox-image)
for a worked example.

## Deployment-visible templates in the store

On a deployment with the template store and host agents, a template created through
`POST /v1/templates` (`mocactl sbx templates create`) is visible to every user unless it was created
`private`: **`deployment` is the default visibility.** So a template for everyone is created like
any other, by you or by a user, and [the user page](../../sandbox/how-to/template-from-image.md)
is the procedure. A host agent builds and probes it, and the control plane registers it by policy.

**With template auto-install, the host installs each build's worker.** On a deployment with
`SBX_TEMPLATE_AUTO_INSTALL=1` ([the settings reference](settings.md#self-serve-templates-the-template-store-and-auto-install)),
the host agent that built a registered build installs its worker the first time a lease wants it,
with a worker token from the control plane, and renews that token at half its life. There is no
operator step per build: the activation reads `activating` while the host installs and starts the
worker, then `active` once it attaches. A failed install reads `unavailable` with
`readinessReason: install_failed`, and the host tries again after 5 minutes. A host not yet
reinstalled with its new bundle installs nothing: its builds read `not_installed`, and its new
builds are rejected until you reinstall it (`install-host.sh --host-agent`) and their owners create
them again. [Template auto-install](template-hosts.md#template-auto-install-the-agent-installs-the-workers)
has the files, the back-off and how to clear each reason.

**With auto-install off, you install each build's worker once.** The host agent builds templates,
and starts and stops installed workers, but installs none. Until you install a build's worker, the
build reads `unavailable` with `readinessReason: not_installed`, and a sandbox create on it is
refused at once (`409 template_unavailable`). For a registered build, add its worker id to
`SBX_WORKERS`, re-run `setup.sh` for its relay token, and run `install-host.sh` with that bundle,
`--snapshot <snapshot>` and `--no-wait` on the host that built it. Then check it with
`mocactl sbx templates activate ID --wait`
([the steps](template-hosts.md#installing-a-registered-builds-worker-by-hand)).

**A host-built template's worker runs only under an activation lease.** Anyone who can see the template
takes or renews one with `mocactl sbx templates activate ID`, or by creating a sandbox on it, which
takes one and answers `409 template_not_active` with `Retry-After`. A lease lasts 60 to 86400 s and
is renewed by activating again, without limit. A lease on a personal template is charged to its
owner's memory allowance, whoever takes it; where no allowance applies (auto-install off, and no
`memoryMib` set for the owner or as the default), it counts against the activating user's
`active` quota instead. A lease on a system-wide template checks neither. There is no setting that
keeps a host-built template always running. To keep a released worker
warm for a while, set the host's idle grace, `SBX_IDLE_GRACE_S` in `host-agent.env` (default 0,
off); see [The idle grace](template-hosts.md#the-idle-grace).

### What an admin controls

The stored policy (`GET /v1/policy`, `mocactl sbx policy`) gates every create. An admin changes it
with `PUT /v1/policy`, the whole policy as read plus the change, sent with `?expect=` the digest it
was read with, or with `mocactl sbx policy apply`, which does the same from a file and first
shows the control plane's verdict from its dry run (`POST /v1/policy/dry-run`, no policy stored).
For one part, the targeted verbs (`mocactl sbx policy trust`, `registry`, `repo`, `profile set`,
`default-profile`, `maintenance`, `edit`) do the same in one step
([Writing the policy](template-policy.md#writing-the-policy)). A write
that **widens** the policy is refused `403 forbidden` unless the admin is named in
`SBX_ADMIN_SUBJECTS`.

- **Profiles.** The default policy has `base` (no gate record; up to 16384 MiB and 8 vCPUs),
  `benchmark`, and the self-attested `general-self` and `benchmark-self`. The policy is stored at
  its first read, so a newer image's default profiles reach a running deployment only through a
  `PUT /v1/policy`.
- **Allowed registries.** The default admits `<default>`, the KVM host's own registry
  (`SBX_REGISTRY`), and the popular public registries: `docker.io` (Docker Hub), `ghcr.io`,
  `quay.io`, `mcr.microsoft.com`, `gcr.io`, `registry.k8s.io`, `public.ecr.aws`,
  `registry.access.redhat.com`, `icr.io` and `cgr.dev`. With `SBX_REGISTRY` unset, `<default>` is
  the host's short-name default — Docker Hub with podman's defaults — so a host-less image is a
  Docker Hub image. A stored policy keeps what an admin wrote: add a host it omits with one
  `PUT /v1/policy`. Narrow a registry to named repositories with `allowedRepositories`, or remove
  it from `allowedRegistries`. The host's own registry is `<default>`: an image written with its
  host is the same create as one without it, admitted when either spelling is allowed and held to
  the repository lists of both. A build host with `SBX_AGENT_REPORT_REGISTRY=0` doesn't report its
  registry's hash, so an image written with that host is refused (write it without the host;
  [the registry hash](template-hosts.md#the-registry-hash)).
- **Quotas.** The default is 100 `templates`, 10 `buildsQueued`, 8 `active` and 200 `owned` per
  user. Set one user's with `mocactl sbx templates quota TARGET …`
  ([the Template API's quotas](../../sandbox/reference/templates-api.md#quotas)).
- **Enabling a user.** A user makes templates of their own only with a memory allowance
  (`memoryMib`), which bounds what their templates' active builds hold, whoever uses them. Give
  one user an allowance with `mocactl sbx templates quota SUBJECT --memory-mib N`, or everyone a
  default with `mocactl sbx templates quota default --memory-mib N`; 0 turns their creation off
  (`403 templates_not_enabled`). Once auto-install is on, a user with no allowance set, their own
  or the default, has none: set a default before you turn it on if users already make templates.
  With it off and none set, nothing changes. Declared templates cost no allowance
  ([Enabling a user](../../reference/users-and-roles.md#enabling-a-user-to-make-templates)).
- **Trusted gate records.** A template built on `general-self` or `benchmark-self` with its owner's
  own gate record is self-attested: private, and `deployment` visibility is refused
  `409 self_attested`. To let it be shared, add the record's sha256 (`sha256:<64 hex>` of its exact
  bytes) to `trustedGateRecords`: its builds then read `attestation: deployment`, and the owner can
  make the template `deployment`-visible. Removing the sha256 makes those templates private again
  at the next read; the `PUT /v1/policy` answer lists them as `narrowed`.
- **Withdrawing a template from everyone.** The owner or an admin can make it private
  (`mocactl sbx templates edit ID --visibility private`; a system-wide template is demoted
  first, else `409 system_wide`) or retire it
  (`mocactl sbx templates retire ID`). An admin can also reject a registered build after the fact,
  `POST /v1/templates/{id}/builds/{build}/reject` with `{reason}`; it has no `mocactl` command and
  cannot be undone. A retire or reject is refused `409 build_in_use` while a sandbox runs on the
  build.

The trust rules in full (one subject per self-attested record, what a self-attested record must
show) are in
[Trusting a gate record](template-policy.md#trusting-a-gate-record-and-self-attested-templates).

### System-wide templates

A deployment-visible store template is charged to its owner's memory allowance, whoever uses it.
To offer one to everyone without charging anyone's allowance, **promote it to system-wide**:

```bash
mocactl sbx templates promote ID            # ID: system-wide
mocactl sbx templates promote ID --demote   # ID: personal
```

- **Any admin may.** Both are `POST /v1/templates/{id}/promote` and `/demote`, admins only, and
  idempotent: a second run prints `(no change)` and writes nothing. Each change is a `promote`
  provenance record (`{from, to}`) naming the admin, and a `template_promoted` or
  `template_demoted` audit line.
- **Only a shareable template.** It must be deployment-visible in effect, and no build of it,
  registered or on its way there, may be self-attested now: trust its gate record first (above).
  Otherwise the promotion is refused `409 not_shareable`. A built-in template (no owner) already
  costs nobody and cannot be promoted (`400 invalid_request`).
- **What it changes.** Every build of the template, later ones too, is charged to nobody: it leaves
  the owner's allowance at once, a build in use included, and an activation of one checks no
  quota. A new build of it is never refused `403 templates_not_enabled`, even for an owner at an
  allowance of 0. Its builds still start on demand, by lease, and stop when unleased, on the same
  hosts as personal templates. The owner keeps every owner action, except that
  `--visibility private` is refused `409 system_wide` until it is demoted.
- **A demotion is never refused.** The builds are charged to the owner again from then on, even
  over their allowance: running leases stay, and their next activation over it is refused.
- **Demote before you untrust.** Removing a gate record's sha256 from `trustedGateRecords` makes the
  templates it attested private at the next read. A promoted one would stay system-wide while no
  one else could see it, so the policy write is refused `409 system_wide`, naming the templates,
  with nothing written. To withdraw a promoted template's trust, demote it first,
  then change the policy.

`mocactl sbx templates list` shows each template's kind: `built-in` (no owner), `system` or
`personal`.

**Review who owns what.** `mocactl sbx templates owners` (admins; `GET /v1/template-owners`) prints
one line per owner: the memory allowance that activates all their personal templates, the one they
have now, and each of their templates with a registered default build, as `id:kind:costMib`:

```text
github:9  needs 4224 MiB  allowance 0 (unset)  t1:personal:4224 t2:system:2176
oidc:abc  needs 2176 MiB  allowance none  o1:personal:2176
```

`allowance none` means no allowance rule applies to them now; `(unset)` that none is set, which
reads as 0 once auto-install is on. Run this review before you turn auto-install on: promote what
everyone uses, then run `mocactl sbx templates owners --enable`, which gives each owner whose
allowance falls short an override at what they need. What it counts, what it skips and how it
reports each owner are in
[System-wide templates and owner review](template-policy.md#system-wide-templates-and-owner-review).

## How users see and use it

- `mocactl sbx templates list` lists the templates a user can see: declared ones,
  deployment-visible ones, and their own private ones, each with its readiness and tags. It leaves
  out retired ones unless `--all` (a user's own stay while still charged); `--mine` or
  `--owner SUBJECT` lists one owner's, and an admin sees every owner's.
- `mocactl sbx create --template ID` (or `sbx up --template ID`) uses the build the template's
  **`default`** tag names. A template's first registered build takes `default`, and later builds do
  not move it until the owner does (`mocactl sbx templates tag ID default --build BUILD`). `ID:TAG`
  and `ID@BUILD` name another build. Without `--template`, `mocactl` asks for the template whose id
  is `default`.
- On a host-built template that is not active, the first create takes a lease and waits for the worker
  ([Templates, builds and activation](../../sandbox/concepts/templates.md)).

Tested on a running deployment at v0.12.0, 2026-12-09: `templates promote`, its `(no change)`
rerun, `promote --demote`, `templates owners`, and `templates quota … --clear`.
