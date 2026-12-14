---
title: Prerequisites
sidebar_position: 1
description: What you need to try Moca Harness, to use Moca Sandbox, and to deploy Moca for a team.
doc_type: navigation
audience: [evaluator, sandbox-user, harness-user, operator]
capability: both
---

# Prerequisites

What you need depends on what you want to do.

## Try Moca Harness on your laptop

Moca Harness runs on your own machine under Docker Compose, as a trial, without root.

| You need                | Details                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| **Docker with Compose** | `docker compose` or `docker-compose`. Podman's `docker` command works too. |
| **`curl`**              | To run the installer and to send the agent work.                           |
| **A model credential**  | For example an Anthropic API key. The agent uses it to call the model.     |
| **Node.js 22 or later** | Optional. Only if you want to use the `mocactl` client in place of `curl`. |

Next: the [Moca Harness quickstart](get-started/harness-quickstart.md).

## Use Moca Sandbox

Moca Sandbox is a service that someone on your team hosts. You can't run it on your laptop.

| You need                           | Details                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| **Node.js 22 or later, and `git`** | For the `mocactl` client.                                                                  |
| **A Moca Sandbox deployment**      | Its API address. Ask whoever runs it, or [deploy one](operate/sandbox-service/install.md). |
| **A GitHub account**               | Enrolled in that deployment. You log in with it.                                           |
| **A coding agent**                 | Claude Code, OpenCode, Codex, IBM Bob or Pi.                                               |
| **A git repository**               | The agent works on a copy of it. Your files don't change until you apply the agent's work. |

Next: the [Moca Sandbox quickstart](get-started/sandbox-quickstart.md).

## Deploy Moca for a team

| To run           | You need                                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Moca Harness** | Kubernetes or OpenShift, or a single Linux VM, and Redis for sessions.                                                                                                          |
| **Moca Sandbox** | An OpenShift namespace, and one or more Linux hosts with KVM (`/dev/kvm`) for the microVMs. The KVM hosts stay outside the cluster. You also need a GitHub OAuth app for login. |
| **Both**         | Everything Moca Sandbox needs. One control plane can serve both.                                                                                                                |

MicroVMs don't run on macOS or Windows. On a dev machine, Moca Harness uses container
sandboxes instead.

Next: [Deploy and operate](operate/index.md), which lists every deployment and exactly what each
one needs.
