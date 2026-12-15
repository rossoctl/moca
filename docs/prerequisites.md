---
title: Prerequisites
sidebar_position: 1
description: What you need to use Moca Sandbox with your coding agent, and what your team needs to host it.
doc_type: navigation
audience: [evaluator, sandbox-user, operator]
capability: sandbox
---

# Prerequisites

Moca Sandbox is a service that someone on your team hosts, and that developers connect their
coding agents to. You can't run the service on your laptop.

## Use Moca Sandbox

| You need                           | Details                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| **Node.js 22 or later, and `git`** | For the `mocactl` client.                                                                  |
| **A Moca Sandbox deployment**      | Its API address. Ask whoever runs it, or [deploy one](operate/sandbox-service/install.md). |
| **A GitHub account**               | Enrolled in that deployment. You log in with it.                                           |
| **A coding agent**                 | Claude Code, OpenCode, Codex, IBM Bob or Pi.                                               |
| **A git repository**               | The agent works on a copy of it. Your files don't change until you apply the agent's work. |

Next: the [Moca Sandbox quickstart](get-started/sandbox-quickstart.md).

## Host Moca Sandbox for your team

| You need                   | Details                                                                        |
| -------------------------- | ------------------------------------------------------------------------------ |
| **An OpenShift namespace** | For the control plane, the relay and Redis.                                    |
| **Linux hosts with KVM**   | One or more, with `/dev/kvm`, for the microVMs. They stay outside the cluster. |
| **A GitHub OAuth app**     | With device flow enabled. Developers log in with GitHub.                       |

MicroVMs don't run on macOS or Windows.

Next: [Deploy and operate](operate/index.md), which lists exactly what the deployment needs.
