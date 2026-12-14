---
title: Deploy and operate
sidebar_label: Deploy and operate
sidebar_position: 4
description: Choose which Moca deployment to run for Moca Harness, Moca Sandbox or both, and what each one needs.
doc_type: navigation
audience: [operator]
capability: both
---

# Deploy and operate

This section is for **platform and operations engineers** who install, upgrade and run Moca. If
you only _use_ Moca, start at [Get started](../get-started/index.md) instead.

You can deploy Moca Sandbox without Moca Harness, and Moca Harness without Moca Sandbox. One
control plane can also serve both. Every deployment path is in **Preview**.

## Choose a deployment

| I want to…                                                       | Deploy                                                                                                 | Runs on                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Give developers' coding agents a fresh microVM for every command | [Moca Sandbox](sandbox-service/install.md)                                                             | An OpenShift namespace, plus Linux hosts with KVM     |
| Try Moca Harness on a dev machine                                | [Moca Harness with Docker Compose](harness/compose.md) (a trial)                                       | A laptop or dev machine with Docker                   |
| Run Moca Harness for a small team on one machine                 | [Moca Harness on a single VM](harness/single-vm.md)                                                    | One Linux VM                                          |
| Run Moca Harness on a cluster                                    | [Moca Harness on Kubernetes and OpenShift](harness/kubernetes.md)                                      | Kind, or OpenShift. The first path planned for Stable |
| Run Moca Harness's commands in microVMs, not containers          | [Add the microVM tier](harness/microvm-tier.md) to a VM or cluster deployment                          | A Linux host with KVM, outside the cluster            |
| Run sessions and sandboxes on one control plane                  | [One control plane for both](sandbox-service/settings.md#one-control-plane-for-sessions-and-sandboxes) | An OpenShift namespace, plus Linux hosts with KVM     |

Each deployment page lists what it needs before its first step.

Not supported:

- **MicroVMs inside a Kubernetes cluster.** The KVM host always stays outside the cluster.
- **MicroVMs on macOS or Windows.** On a dev machine, use Docker Compose or Kind, which run
  commands in containers.
- **Moca Sandbox on Compose or Kind.** Only the OpenShift overlays serve it.

## The pieces you are running

| Component                                                               | Moca Harness                                                                                               | Moca Sandbox                                                                                  |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Supervisor and warm workers (`@moca/supervisor`, `@moca/server`)        | yes                                                                                                        | `combined` only                                                                               |
| Control plane (`@moca/control-plane`), route profile `SH_ROUTE_PROFILE` | `harness` (the default)                                                                                    | `sandbox` (or `combined`)                                                                     |
| Sandbox relay (`@moca/sandbox-relay`)                                   | yes                                                                                                        | yes                                                                                           |
| Redis                                                                   | sessions                                                                                                   | sandboxes, templates and users                                                                |
| Sandbox workers (Go, `remote-worker/`)                                  | container `remote-worker` (image `ghcr.io/rossoctl/moca-remote-worker`), or `microvm-worker` on a KVM host | a host build of `microvm-worker` on each KVM host (`SBX_WORKER_BIN`), one worker per template |

Default ports for Moca Harness:

| Port | Service                                                                                    |
| ---- | ------------------------------------------------------------------------------------------ |
| 8080 | Supervisor (data plane)                                                                    |
| 8081 | Supervisor admin (`/metrics`, `/healthz`, `/readyz`)                                       |
| 9443 | Relay attach (sandboxes dial in). The code default is 8443; the shipped templates use 9443 |
| 9444 | Relay `SandboxExec` (workers)                                                              |
| 6379 | Redis (never published)                                                                    |

Compose publishes the control plane on 8090. Moca Sandbox is reached through three
OpenShift Routes:

- **api**: edge TLS;
- **attach**: passthrough;
- **exec**: passthrough.

## After install

- [Day-2 operations](day-2/index.md): observability, sizing and scaling, upgrades,
  Redis backup, hardening, troubleshooting.
- [Manage multi-user sessions](harness/multi-user.md): onboard users, verify isolation, revoke
  access on Moca Harness.
- [Logging in with an OIDC provider](oidc-login.md): use your own SSO instead of GitHub.
- [Security model](../reference/security-model.md): what each deployment isolates, and what it doesn't.
- [Moca Sandbox runbook](sandbox-service/runbook.md): users, templates, key rotation, outages.
- [Offer templates to every user](sandbox-service/offer-templates.md): declared templates, and
  deployment-visible ones in the template store.
- [Moca Sandbox settings](sandbox-service/settings.md): every `setup.sh` input, and what
  `install-host.sh` installs on a KVM host.
- [Configuration reference](../reference/configuration.md): every environment variable.
