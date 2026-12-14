---
title: Moca
sidebar_label: Overview
sidebar_position: 0
description: Moca Sandbox runs every command your coding agent issues in a fresh, isolated microVM on a service your team hosts, and gives you the agent's work back as a patch.
doc_type: navigation
audience: [evaluator, sandbox-user, operator]
capability: sandbox
---

# Moca

**Let your coding agent work without giving it your machine.**

A coding agent such as Claude Code runs commands to do its work: it installs packages, runs
builds and tests, and edits files. Today it runs them on your laptop, with your files, your
credentials and your network. A wrong command, or a malicious instruction hidden in a file the
agent reads, runs with the same access you have.

**Moca Sandbox** keeps the agent on your laptop and moves its commands off it. Every command the
agent runs goes to a fresh, isolated virtual machine (a microVM) on a service your team hosts. The
microVM works on a copy of your repository. Your own files change only when you take the agent's
work back as a patch and decide to apply it.

## How it works

![Your coding agent stays on your laptop, with mocactl sbx as its tools. Every command goes to Moca Sandbox, which your team hosts: the control plane sends it to a KVM host, which runs it in a fresh microVM. The changes come back to your laptop as a patch.](assets/moca-sandbox-flow-light.svg#gh-light-mode-only)
![Your coding agent stays on your laptop, with mocactl sbx as its tools. Every command goes to Moca Sandbox, which your team hosts: the control plane sends it to a KVM host, which runs it in a fresh microVM. The changes come back to your laptop as a patch.](assets/moca-sandbox-flow-dark.svg#gh-dark-mode-only)

1. `mocactl sbx up` copies your repository to a new sandbox, and points your agent's tools at it.
2. You use your agent as usual: Claude Code, OpenCode, Codex, IBM Bob or Pi.
3. Each command the agent runs starts a fresh microVM over the copy, and the microVM is gone when
   the command ends. The files the agent changes are kept between commands.
4. `mocactl sbx pull --apply` brings the agent's changes back to your laptop as a patch.

**See it step by step.** An [interactive diagram](pathname://./explainers/sandbox-service.html)
follows one command from your agent to a microVM and back. Press Next to advance.

## Why it matters

- **Safer.** The microVM holds none of your secrets and reaches only the network hosts your team
  allows. A command that goes wrong can't touch your laptop, your other repositories or your
  credentials.
- **Reviewable.** Moca Sandbox doesn't change your files. You get the agent's work back as a
  patch, and you decide what to apply.
- **Efficient at scale.** An agent spends most of its time waiting for the model or for you, so a
  machine held for a whole session would sit idle. Moca Sandbox gives each command its own
  microVM, which starts in a fraction of a second, and frees it when the command ends.
- **No new workflow.** You keep your agent, your editor and your repository. Moca changes where
  the commands run, not how you work.

## Status

Moca is open source under Apache-2.0, for you to host yourself. There is no hosted service. Moca
Sandbox is in **Preview**, so interfaces and limits may still change
([Maturity and lifecycle](reference/maturity-and-lifecycle.md)). These pages track Moca's `main`
branch. Releases are on [GitHub](https://github.com/rossoctl/moca/releases).

## Next

- [Prerequisites](prerequisites.md): what you need, as a developer and as the team that hosts it.
- [Get started](get-started/index.md): point your coding agent at Moca Sandbox, in about ten
  minutes.
- [Deploy and operate](operate/index.md): host Moca Sandbox for your team.
