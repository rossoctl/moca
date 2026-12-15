---
sidebar_position: 0
title: Deploy Moca Harness
description: Choose which Moca Harness deployment to run, what each one needs, the pieces it runs and their ports.
doc_type: navigation
audience: [operator]
capability: harness
---

# Deploy Moca Harness

This page chooses a Moca Harness deployment. For Moca Sandbox, see
[Deploy and operate](../index.md).

You can deploy Moca Sandbox without Moca Harness, and Moca Harness without Moca Sandbox. One
control plane can also serve both. Every deployment path is in **Preview**.

## Choose a deployment

| I want to…                                              | Deploy                                                                | Runs on                                               |
| ------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------- |
| Try Moca Harness on a dev machine                       | [Moca Harness with Docker Compose](compose.md) (a trial)              | A laptop or dev machine with Docker                   |
| Run Moca Harness for a small team on one machine        | [Moca Harness on a single VM](single-vm.md)                           | One Linux VM                                          |
| Run Moca Harness on a cluster                           | [Moca Harness on Kubernetes and OpenShift](kubernetes.md)             | Kind, or OpenShift. The first path planned for Stable |
| Run Moca Harness's commands in microVMs, not containers | [Add the microVM tier](microvm-tier.md) to a VM or cluster deployment | A Linux host with KVM, outside the cluster            |
| Run sessions and sandboxes on one control plane         | [Moca Sandbox alongside Moca Harness](sandbox-alongside-harness.md)   | An OpenShift namespace, plus Linux hosts with KVM     |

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

- [Day-2 operations](../day-2/index.md): observability, sizing and scaling, upgrades,
  Redis backup, hardening, troubleshooting.
- [Manage multi-user sessions](multi-user.md): onboard users, verify isolation, revoke
  access on Moca Harness.
- [Logging in with an OIDC provider on Moca Harness](oidc-login.md): use your own SSO instead of
  GitHub.
- [Security model](../../harness/reference/security-model.md): what each deployment isolates, and what it
  doesn't.
- [Moca Sandbox alongside Moca Harness](sandbox-alongside-harness.md): one control plane for
  sessions and sandboxes, and a KVM host shared by both.
- [Configuration reference](../../reference/configuration.md): every environment variable.
