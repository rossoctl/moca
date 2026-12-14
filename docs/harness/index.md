---
sidebar_position: 0
sidebar_label: Overview
---

# Moca Harness

> **Preview.** Moca Harness is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Maturity and lifecycle](../reference/maturity-and-lifecycle.md).

Moca Harness runs agent sessions for you. You send it a prompt over HTTP or with `mocactl`, and it
runs the agent loop, keeps the conversation, and runs the agent's tools in a remote sandbox.

## How it works

![Your client sends work over HTTP, or with mocactl, to Moca Harness. The supervisor hands each connection to a warm worker, which runs the agent loop, keeps the session in Redis so it resumes by id, calls the models, and sends every command through the relay to a sandbox: a container, or a microVM per command.](../assets/moca-harness-flow-light.svg#gh-light-mode-only)
![Your client sends work over HTTP, or with mocactl, to Moca Harness. The supervisor hands each connection to a warm worker, which runs the agent loop, keeps the session in Redis so it resumes by id, calls the models, and sends every command through the relay to a sandbox: a container, or a microVM per command.](../assets/moca-harness-flow-dark.svg#gh-dark-mode-only)

- A **supervisor** accepts each connection and hands it to one of a pool of warm **workers**, so
  there is no cold start.
- A **session** is durable: its conversation lives in Redis, so any worker can pick it up and you
  resume it by its id, even after a restart.
- The agent's tools (`bash`, `read`, `write` and the rest) run in a **sandbox**, a container or a
  Firecracker microVM, never in the worker that holds credentials.
- Several users can share one deployment. A control plane logs them in, keeps their model
  credentials, and gives each turn only the credential it needs.
- You drive it interactively (`mocactl harness`), from scripts (`mocactl run`, `POST /v1/turn`),
  or from an orchestrator or coding agent that hands it whole tasks (`mocactl spawn`,
  `POST /v1/runs`).

Moca Harness is not [Moca Sandbox](../sandbox/user-guide.md). With Moca Sandbox, your coding agent
stays on your laptop and only its commands run remotely. With Moca Harness, Moca runs the agent
itself. A harness session's sandbox is its own: `mocactl sbx` neither sees nor manages it.

## Where to start

1. Run it on your laptop in about five minutes: the
   [Moca Harness quickstart](../get-started/harness-quickstart.md).
2. Connect `mocactl` to it: [Set up mocactl against the Compose trial](how-to/set-up-mocactl.md),
   then [Use mocactl](how-to/use-mocactl.md).
3. Hand it work: [Delegate from a coding agent](how-to/delegate-from-coding-agent.md),
   [Promote a Claude Code workflow](how-to/promote-claude-workflow.md) and
   [Context Service and workloads](how-to/workloads.md).

To understand the design, read the [concepts](concepts/index.md). For exact commands, routes and
fields, see the [`mocactl` reference](reference/cli-mocactl.md), the
[HTTP API](reference/http-api.md) and the [leaf envelope](reference/leaf-and-envelope.md). To deploy
it, see [Deploy and operate](../operate/index.md).
