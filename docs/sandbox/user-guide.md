---
sidebar_position: 0
sidebar_label: Overview
---

# Sandbox service user guide

> **Preview.** The sandbox service is implemented, but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](concepts/limits.md).

The moca sandbox service runs your coding agent's commands away from your laptop. The agent
(Claude Code, OpenCode, Pi, Codex or IBM Bob) still runs on your laptop, but every command it runs
goes to the service, which runs it in a fresh virtual machine (VM) over a copy of your repository.
Your source files do not change until you apply the agent's work as a patch.

**New here?** Start with the [quickstart](quickstart.md): about ten minutes from installing
`mocactl` to an agent's fix applied in your repository. Operators: see
[Install the sandbox service](../operate/sandbox-service/install.md) and
[the runbook](../operate/sandbox-service/runbook.md).

## How it works

- `mocactl sbx up` copies your working tree into the sandbox's `/workspace`, and writes
  configuration that points your agents at the sandbox's tools.
- The agent reads, edits and tests the copy. Files under `/workspace` persist between commands;
  nothing else does, and no process outlives its command.
- The copy is not kept in sync. `mocactl sbx push` sends later local edits, and
  `mocactl sbx pull --apply` brings the agent's changes back.
- A sandbox ends after a period without use (7 days by default).

[Isolation and data handling](concepts/isolation.md) explains why this is safer than letting the
agent run on your laptop. (This sandbox is not the one a harness session, `mocactl run`, uses:
`mocactl sbx` neither sees nor manages that one.)

## Everyday tasks

- [Install, log in and bring a repository up](how-to/set-up.md): `mocactl` builds, templates,
  lifetimes, worktrees and other deployments.
- [Run your coding agent](how-to/connect-agents.md): Claude Code, OpenCode, Pi, Codex and IBM
  Bob, interactively and in scripts.
- [From `sbx up` to a pull request](how-to/sbx-up-flow.md): one piece of work end to end in a
  repository you already work in, including committing only your change.
- [Take the work back, and send more](how-to/push-and-pull.md): `status`, `pull --apply`, `push`, and the
  files a pull never writes.
- [Work with a sandbox](how-to/work-with-a-sandbox.md): run commands yourself, copy files in,
  reach the network, and run long jobs.
- [Troubleshoot](how-to/troubleshoot.md): `mocactl sbx doctor` and every common error.

## Going further

- [Use credentials](how-to/egress-credentials.md): let the sandbox call GitHub or an internal
  service with your token, without the token entering it.
- [Make a template from a container image](how-to/template-from-image.md): sandboxes with your
  own toolchain, step by step; then [Make your own templates](how-to/templates.md) for new
  builds, tags, sharing and retiring.
- [Keep a guest between commands (lease mode)](how-to/lease-mode.md): keep `/tmp` and installs
  between commands, and run processes that outlive them.
- [Call the sandbox API from your own code](how-to/direct-api.md): the `sandbox/v1` gRPC API.

## Concepts and reference

- [What `sbx up` changes in your repository](how-to/agent-configuration.md): every file and key
  it writes, `--cortex`, and how `rm` undoes it.
- [Isolation and data handling](concepts/isolation.md) and [Limits](concepts/limits.md).
- [Templates, builds and activation](concepts/templates.md): what a build, a tag and an activation
  lease are, and the states a build goes through.
- [`mocactl sbx` reference](reference/cli-sbx.md): every command, environment variable and exit
  code, generated from the CLI.
- [Template API](reference/templates-api.md): the template routes, error codes, policy rule ids and
  quotas.
- [The image gate and its rules](reference/image-gate.md): the gate record the gated profiles need,
  what the gate checks, and the fix for each rule.
