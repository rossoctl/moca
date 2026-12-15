---
title: Moca Sandbox quickstart
sidebar_label: Moca Sandbox quickstart
sidebar_position: 1
description: Point Claude Code at Moca Sandbox, let it fix a test with every command in a fresh VM, and take its work back as a patch.
doc_type: tutorial
audience: [sandbox-user]
capability: sandbox
---

# Moca Sandbox quickstart

In about ten minutes, a coding agent on your laptop fixes a failing test in one of your
repositories. The agent runs on your laptop, but every command it runs goes to Moca Sandbox,
which runs it in a fresh virtual machine (VM). Your files do not change until you apply
the agent's work as a patch.

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../sandbox/concepts/limits.md).

## Before you begin

You need what [Prerequisites](../prerequisites.md#use-moca-sandbox) lists for Moca Sandbox. Most
importantly, you need the address of a Moca Sandbox deployment and a GitHub account enrolled in it.

This page uses Claude Code. For OpenCode, Pi, Codex or IBM Bob, follow the same steps, but start
your agent as [Run your coding agent](../sandbox/how-to/connect-agents.md) shows in step 4.

## 1. Install mocactl

```bash
curl -fsSL https://raw.githubusercontent.com/rossoctl/moca/main/scripts/install-mocactl.sh | sh
mocactl --version
```

```text
CLI version: v0.12.0
```

The installer writes `mocactl` to `~/.local/bin`. If that directory is not on your `PATH`, it
prints the line to add to your shell's startup file. Its last line, about `SH_CONTROL_PLANE_URL`,
does not apply to Moca Sandbox: skip it.

## 2. Log in

Replace `<api host>` with your deployment's API host:

```bash
mocactl sbx login --control-plane-url https://<api host>
```

```text
Open https://github.com/login/device and enter the code ABCD-1234 (valid for 15 minutes)
logged in to the sandbox service as <your GitHub login>
```

Open the link and enter the code. `mocactl` remembers the URL, so no later step needs it.

If the login says `this account (github:<id>) is not enrolled`, send that `github:<id>` to whoever
runs the deployment, and log in again once they have added it.

## 3. Bring your repository up

From the root of your repository, create its sandbox:

```bash
cd <your repository>
mocactl sbx up
```

```text
sbx: not pushed, as they may hold secrets (--include-secrets pushes them): .env
created sbx-bd91ae38eb94c6bb465ae9a593 named lucid-easley (default)
pushed 3 files (0.0 MiB) to sbx-bd91ae38eb94c6bb465ae9a593
configured Claude Code, OpenCode, IBM Bob and Pi: .mcp.json, .claude/settings.json, opencode.json, .bob/settings.json, .bob/mcp.json, .pi/mcp.json, .pi/settings.json, CLAUDE.md, AGENTS.md
…
sandbox sbx-bd91ae38eb94c6bb465ae9a593 (default), expires 2026-12-17T02:45:07.000Z, after 7 d without use; bound in .sbx/sandbox.json
```

`up` did three things:

- It created a sandbox from the `default` template.
- It copied your working tree to the sandbox's `/workspace`. It leaves out files that may hold
  secrets (`.env*`, `*.pem`, `*.key`, `id_*`).
- It wrote agent configuration (`.mcp.json`, `.claude/settings.json` and the others listed) that
  connects your agents to the sandbox and turns off their local tools. Leave these files
  uncommitted: step 6 removes them.

If `up` stops instead, its message names the file to change. See
[`mocactl sbx up` stops](../sandbox/how-to/troubleshoot.md#mocactl-sbx-up-stops).

## 4. Run your agent

Start Claude Code in the repository root:

```bash
claude
```

The first time, Claude Code asks whether you trust the folder: select **Yes, I trust this
folder**. [Run your coding agent](../sandbox/how-to/connect-agents.md#the-first-claude-asks-about-the-sandbox-server)
explains this prompt, and the one an older Claude Code shows.

Ask for the work as usual:

```text
the tests fail, fix them
```

The agent's tool calls go to the sandbox's `sandbox` MCP server (`bash`, `read`, `edit` and the
others), and its local tools are turned off. To check, type `/mcp`: it lists `sandbox` as
connected. A warning that `CLAUDE.md` was not loaded is expected, because the agent's local
`Read` tool is turned off.

When the agent says it is done, exit Claude Code.

## 5. Take the work back

List what the agent changed in the sandbox:

```bash
mocactl sbx status
```

```text
the sandbox has changed 1 file (+1 -1) since the last pull:
  M src/app.py  9 B  +1 -1
the patch is 133 B: mocactl sbx pull prints it; mocactl sbx pull --apply applies it here, unless it writes files a pull never changes
```

Apply the changes to your working tree:

```bash
mocactl sbx pull --apply
```

```text
applied the sandbox's changes to 1 file (+1 -1):
  M src/app.py  +1 -1
```

Review them with `git diff`, then commit as usual. To read the patch before you apply it, run
`mocactl sbx pull`.

## 6. Clean up

Delete the sandbox, and the agent configuration `up` wrote:

```bash
mocactl sbx rm
```

```text
deleted sbx-bd91ae38eb94c6bb465ae9a593; tokens already issued stop working within one token lifetime plus 30 s (15.5 minutes by default)
removed the agent configuration sbx up added: .mcp.json, .bob/settings.json, .bob/mcp.json, .pi/mcp.json, .pi/settings.json, .claude/settings.json, opencode.json, CLAUDE.md, AGENTS.md
removed .sbx/ (the binding)
```

`rm` refuses to delete a sandbox that holds changes you have not pulled. A sandbox you keep ends
after 7 days without use, by default.

## What you did

- Your agent ran on your laptop, and its commands ran in fresh VMs that hold none of your
  secrets and reach only the network hosts the deployment allows.
  [Isolation and data handling](../sandbox/concepts/isolation.md) explains why that is safer.
- The sandbox kept the agent's work in `/workspace` until you pulled it.

## Next steps

- [From `sbx up` to a pull request](../sandbox/how-to/sbx-up-flow.md): the same flow in a
  repository that commits its own Claude Code settings, through commit, pull request and review.
- [Run your coding agent](../sandbox/how-to/connect-agents.md): OpenCode, Pi, Codex, IBM Bob, and Claude
  Code in scripts.
- [Work with a sandbox](../sandbox/how-to/work-with-a-sandbox.md): send later edits, run commands yourself,
  and copy files in.
- [Use credentials](../sandbox/how-to/egress-credentials.md): let the sandbox call GitHub with your token,
  without the token entering it.
- [Make a template from a container image](../sandbox/how-to/template-from-image.md): sandboxes with your
  own toolchain.
- [Troubleshoot](../sandbox/how-to/troubleshoot.md): `mocactl sbx doctor` and the common errors.

Tested on a Moca Sandbox deployment at v0.12.0 with mocactl edge (main at 22c7ddb) and Claude Code
2.1.311, 2026-12-09.
