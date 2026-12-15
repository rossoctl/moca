---
title: Deploy and operate
sidebar_label: Deploy and operate
sidebar_position: 4
description: What a Moca Sandbox deployment runs, where it runs, and where to start installing and operating it.
doc_type: navigation
audience: [operator]
capability: sandbox
---

# Deploy and operate

This section is for **platform and operations engineers** who install, upgrade and run Moca
Sandbox. If you only _use_ Moca Sandbox, start at [Get started](../get-started/index.md) instead.

Moca Sandbox is in **Preview**: it is implemented but not yet declared Stable, and its interfaces
and limits may change.

## What you deploy

A Moca Sandbox deployment has two sides.

**In one OpenShift namespace** (`deploy/sbx/setup.sh` applies it):

- **The control plane** (`@moca/control-plane`, on the `sandbox` route profile). It handles login,
  users, templates and the sandbox resource, and mints the tokens clients and workers use.
- **The sandbox relay** (`@moca/sandbox-relay`). Workers on the KVM hosts dial in to it, and it
  routes each client's `Exec` to the right worker.
- **Redis.** It holds the sandbox records, the logins and the workers' presence. With the template
  store on, the store itself is a volume of its own.

Clients reach the namespace through three OpenShift Routes:

- **api**: edge TLS, for the control plane;
- **attach**: passthrough, for the KVM hosts' workers;
- **exec**: passthrough, for clients' `Exec` calls.

**On each Linux host with KVM**, outside the cluster (`deploy/sbx/install-host.sh` installs them):

- **A worker per template.** Moca Sandbox's own build of `microvm-worker`
  (`SBX_WORKER_BIN`). It runs each command in a fresh Firecracker microVM restored from the
  template's golden snapshot.
- **The egress proxy** (`moca-egress`), which is all a guest can reach.
- **The janitor**, which frees the workspaces of ended sandboxes.
- **Optional: the host agent**, on a template host. It builds the templates users make and can
  install their workers itself.

## Start here

| I want to…                                              | Go to                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Install Moca Sandbox                                    | [Install Moca Sandbox](sandbox-service/install.md)                                                                                         |
| Look up a `setup.sh` input, or what a host install does | [Moca Sandbox settings](sandbox-service/settings.md)                                                                                       |
| Give every user a template                              | [Offer templates to every user](sandbox-service/offer-templates.md)                                                                        |
| Run it day to day: users, templates, keys, outages      | [Moca Sandbox runbook](sandbox-service/runbook.md)                                                                                         |
| Upgrade it                                              | [Upgrading](sandbox-service/runbook.md#2-upgrading) and [the upgrade notes](sandbox-service/upgrade-notes.md)                              |
| Harden it                                               | [Hardening checklist](sandbox-service/hardening.md)                                                                                        |
| Let users make their own templates                      | [Template hosts and auto-install](sandbox-service/template-hosts.md), [Template policy and provenance](sandbox-service/template-policy.md) |
| Control what guests may reach, and their credentials    | [Guest egress and credentials](sandbox-service/guest-egress.md)                                                                            |
| Look into a user's problem                              | [Diagnose a user's issue](sandbox-service/diagnose-issues.md)                                                                              |
| Tune a KVM host                                         | [KVM host tuning and sampling](sandbox-service/host-tuning.md)                                                                             |
| Check a live deployment end to end                      | [Live smoke and template checks](sandbox-service/live-checks.md)                                                                           |
| Let users log in with your own SSO, not GitHub          | [Logging in with an OIDC provider](oidc-login.md)                                                                                          |

Each page lists what it needs before its first step. For what the deployment isolates, and what it
doesn't, see the [security model](../reference/security-model.md). Who may do what is in
[Users, enrollment and roles](../reference/users-and-roles.md). Every environment variable is in
the [configuration reference](../reference/configuration.md).

## Not supported

- **MicroVMs inside a Kubernetes cluster.** The KVM hosts always stay outside the cluster.
- **MicroVMs on macOS or Windows.** The KVM hosts must be Linux.
- **Moca Sandbox on Docker Compose or Kind.** Only the OpenShift overlays serve it.
