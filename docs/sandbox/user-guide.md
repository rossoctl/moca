---
sidebar_position: 0
sidebar_label: Overview
---

# Moca Sandbox

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](concepts/limits.md).

Moca Sandbox runs your coding agent's commands away from your laptop. The agent (Claude Code,
OpenCode, Pi, Codex or IBM Bob) stays on your laptop. Every command it runs goes to a fresh
virtual machine (VM) on a self-hosted service, and your files change only when you apply the
agent's work as a patch.

## How it works

![Your coding agent stays on your laptop, with mocactl sbx as its tools. Every command goes to Moca Sandbox, which your team hosts: the control plane sends it to a KVM host, which runs it in a fresh microVM. The changes come back to your laptop as a patch.](../assets/moca-sandbox-flow-light.svg#gh-light-mode-only)
![Your coding agent stays on your laptop, with mocactl sbx as its tools. Every command goes to Moca Sandbox, which your team hosts: the control plane sends it to a KVM host, which runs it in a fresh microVM. The changes come back to your laptop as a patch.](../assets/moca-sandbox-flow-dark.svg#gh-dark-mode-only)

- `mocactl sbx up` copies your working tree into a sandbox's `/workspace`, and points your agents
  at the sandbox's tools.
- Each command the agent runs starts a fresh Firecracker microVM over that copy. Files under
  `/workspace` are kept between commands; nothing else is.
- The VM has no network device and holds no secrets. It reaches only the hosts your operator
  allows, through a proxy on the host.
- The copy is not kept in sync. `mocactl sbx push` sends your later edits, and
  `mocactl sbx pull --apply` brings the agent's changes back as a patch.
- A sandbox ends after a period without use (7 days by default).

## Where to start

1. **New here?** Follow the [quickstart](../get-started/sandbox-quickstart.md): about ten minutes
   from installing `mocactl` to an agent's fix applied in your repository.
2. Then use the how-to guides:
   - [Install, log in and bring a repository up](how-to/set-up.md)
   - [Run your coding agent](how-to/connect-agents.md)
   - [Take the work back, and send more](how-to/push-and-pull.md)
   - [From `sbx up` to a pull request](how-to/sbx-up-flow.md): one piece of work end to end, in a
     repository you already work in
   - [Work with a sandbox](how-to/work-with-a-sandbox.md): run commands, copy files, reach the
     network, run long jobs
   - [Use credentials](how-to/egress-credentials.md)
   - [Keep a guest between commands (lease mode)](how-to/lease-mode.md)
   - [Make a template from a container image](how-to/template-from-image.md), then
     [Manage your templates](how-to/templates.md)
   - [Troubleshoot](how-to/troubleshoot.md)
3. To understand the model, read the concepts:
   [Isolation and data handling](concepts/isolation.md), [Limits](concepts/limits.md), and
   [Templates, builds and activation](concepts/templates.md).
4. For exact details, see the reference: [`mocactl sbx`](reference/cli-sbx.md),
   [What `sbx up` changes in your repository](reference/agent-configuration.md),
   [Template API](reference/templates-api.md),
   [The image gate and its rules](reference/image-gate.md), and
   [Call the sandbox API from your own code](reference/direct-api.md).

Operators: see [Install Moca Sandbox](../operate/sandbox-service/install.md) and
[the runbook](../operate/sandbox-service/runbook.md).

Moca Harness, which runs whole agent sessions on its own workers, uses a different sandbox:
`mocactl sbx` neither sees nor manages it.
