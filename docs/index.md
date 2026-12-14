---
title: Moca
sidebar_label: Overview
sidebar_position: 0
description: Moca runs AI agents safely and at scale, by splitting an agent into separate services. Moca Sandbox runs every command an agent issues in a fresh microVM. Moca Harness runs the agent sessions themselves.
doc_type: navigation
audience: [evaluator, sandbox-user, harness-user, operator]
capability: both
---

# Moca

**Run AI agents safely, at scale.**

Today, an AI coding agent such as Claude Code runs as one program, on one machine, usually
yours. The same program decides what to do next, keeps the conversation, and runs commands on
that machine. That works for one developer at a desk. It does not work for a team or a company
that wants to run many agents, unattended, without each one having full access to the machine
it runs on.

Moca splits an agent into three parts, and runs each part as its own service:

- **The harness** is the agent loop. It talks to the model and decides what to do next.
- **The sandbox** is where the agent's commands run: builds, tests, edits.
- **The session state** is the conversation, so that a session can stop and resume anywhere.

![Moca splits an agent into three services: Moca Harness, the agent loop on warm workers, keeps the conversation in durable session state and sends every command to Moca Sandbox, which runs it in a fresh microVM.](assets/moca-architecture-light.svg#gh-light-mode-only)
![Moca splits an agent into three services: Moca Harness, the agent loop on warm workers, keeps the conversation in durable session state and sends every command to Moca Sandbox, which runs it in a fresh microVM.](assets/moca-architecture-dark.svg#gh-dark-mode-only)

## Two products, use one or both

|                  | **Moca Sandbox**                                                                                                   | **Moca Harness**                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| **What it does** | Your agent stays on your laptop. Every command it runs goes to a fresh, isolated VM, on a service your team hosts. | Moca runs the agent itself: many long-lived sessions on a small pool of warm workers.            |
| **For**          | Developers who use Claude Code, OpenCode, Codex, IBM Bob or Pi                                                     | Teams and programs that send work to agents over HTTP, and people who use the `mocactl` client   |
| **What you get** | The agent's changes as a patch, which you review and apply                                                         | Replies, streamed or not, from sessions that resume by id                                        |
| **Try it**       | [Moca Sandbox quickstart](get-started/sandbox-quickstart.md), about ten minutes, with a deployment                 | [Moca Harness quickstart](get-started/harness-quickstart.md), about five minutes, on your laptop |

## Why it matters

- **Safer.** The agent's commands run in a VM that holds none of your secrets and reaches only
  the network hosts you allow. A wrong command, or a malicious instruction hidden in a file, can't
  reach your laptop or the agent itself.
- **Efficient at scale.** An agent spends most of a session waiting for the model or for a person.
  A sandbox held for the whole session sits idle most of the time. Moca Sandbox gives each command
  its own microVM, which starts in a fraction of a second and is gone when the command ends. The
  agent's files persist between commands.
- **Durable.** Sessions are stored outside the process that runs them. After a restart, or on
  another machine, a session resumes where it left off.
- **Dense.** Moca Harness runs many sessions on a few warm workers, so a new turn starts without
  waiting for a cold start.
- **Reviewable.** Moca Sandbox doesn't change your files. You get the agent's work back as a
  patch, and you decide what to apply.

**See it step by step.** Two interactive diagrams show how a request flows:
[the harness and the sandbox together](pathname://./explainers/harness-and-sandbox.html), and
[Moca Sandbox on its own](pathname://./explainers/sandbox-service.html). Press Next to
advance one step at a time.

## Status

Moca is open source under Apache-2.0, for you to host yourself. There is no hosted service. Every
deployment path is in **Preview**, so interfaces and limits may still change
([Maturity and lifecycle](reference/maturity-and-lifecycle.md)). These pages track Moca's `main`
branch. Releases are on [GitHub](https://github.com/rossoctl/moca/releases).

## Next

- [Prerequisites](prerequisites.md): what each path needs.
- [Get started](get-started/index.md): install the `mocactl` client and run your first session.
- [Deploy and operate](operate/index.md): run Moca for a team.
