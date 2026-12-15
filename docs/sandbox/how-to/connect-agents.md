---
sidebar_position: 2
---

# Run your coding agent

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page shows how to run each supported coding agent against your sandbox, interactively and
from scripts. It assumes you have run `mocactl sbx up` in the repository
([Install, log in and bring a repository up](set-up.md)).

| Agent                           | How it reaches the sandbox                                                   | Its local tools                                                         |
| ------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **[Claude Code](#claude-code)** | `up` writes `.mcp.json` and `.claude/settings.json`; or `mocactl sbx claude` | Turned off (`permissions.deny`), or left to Cortex with `--cortex`      |
| **[OpenCode](#opencode)**       | `up` writes `opencode.json`                                                  | Turned off (`tools.<name>: false`)                                      |
| **[Pi](#pi)**                   | `up` writes `.pi/mcp.json` and `.pi/settings.json`                           | Turned off (`defaultTools` selects none), once the project is trusted   |
| **[Codex CLI](#codex-cli)**     | `mocactl sbx codex`, per run: Codex reads no project configuration           | Shell tool off; `unified_exec` cannot be turned off                     |
| **[IBM Bob](#ibm-bob)**         | `up` writes `.bob/mcp.json` and `.bob/settings.json`                         | **Not turned off, and preferred**: name the sandbox tools in the prompt |

Every agent gets the same tools from the sandbox: `bash`, `read`, `write`, `edit`, `grep`, `find`,
`ls`, `sandbox_info` and `reset` (which only acts in a lease mode); a sandbox in `lease+processes`
also gets `process_start`, `process_list`, `process_logs` and `process_stop`
([Keep a guest between commands](lease-mode.md)). `read` sends a JPEG, PNG, GIF or WebP file as an
image, so an agent whose model takes images can look at screenshots and plots in the sandbox. Its
size limits, and how to turn images off for a model that takes none, are in
[What the agent's tools return](../concepts/limits.md#what-the-agents-tools-return). What `up`
writes, file by file, is in
[What `sbx up` changes in your repository](../reference/agent-configuration.md).

## Claude Code

1. Start Claude Code in the repository root, not a subdirectory:

   ```bash
   claude
   ```

2. The first time, Claude Code asks whether you trust the folder
   ([the trust question](#the-first-claude-asks-about-the-sandbox-server)). Select **Yes, I trust
   this folder**: the highlighted default, **No, exit**, quits.
3. Check the connection: type `/mcp`. It lists `sandbox` as connected.
4. Ask for the work as usual.

Claude Code also warns that it did not load `CLAUDE.md`, because the rule that turns off its
local `Read` tool covers that file too. That is expected. To load your project's `CLAUDE.md`, see
[`sbx up --cortex`](../reference/agent-configuration.md#loading-your-projects-claudemd-sbx-up---cortex).

### The first `claude` asks about the sandbox server

The first session asks whether you trust the folder, and names the permission the project
pre-approves (`mcp__sandbox__*`):

```text
Quick safety check: Is this a project you created or one you trust?
…
⚠ This folder pre-approves 1 tool permission in .claude/settings.json: mcp__sandbox__*
❯ No, exit
  Yes, I trust this folder
```

Select **Yes, I trust this folder**. The trust lives in `~/.claude.json`, outside your working
tree, so only your answer puts it there. With it, Claude Code loads the `sandbox` server without
asking more, because `up` lists it in `enabledMcpjsonServers`. Until you trust the folder, Claude
Code also ignores the project's allow rule, so a bare `claude -p` there denies every sandbox call
([In scripts](#in-scripts)).

An older Claude Code also asks about the server:

```text
New MCP server found in this project: sandbox

  Use this MCP server
  Use this and all future MCP servers in this project
❯ Continue without using this MCP server
```

Select **Use this MCP server**. The highlighted default writes
`disabledMcpjsonServers: ["sandbox"]` into `.claude/settings.local.json`. With the local tools
denied, that leaves the agent with no tools at all, and Claude Code does not ask again.
`mocactl sbx doctor` reports it, with the fix:

```text
Claude Code: .claude/settings.local.json disabledMcpjsonServers rejects the sandbox MCP server,
so the agent has neither the sandbox's tools nor its own; delete .claude/settings.local.json
(or only its disabledMcpjsonServers key, which mocactl sbx up never writes) and answer "Use this
MCP server" the next time Claude Code asks, or start it with mocactl sbx claude, which loads the
server without asking
```

Both answers are recorded against the directory you start `claude` in, while Claude Code finds
`.mcp.json` by searching upwards. So start it from the repository root. Subdirectories inherit the
folder trust.

### Start it through mocactl

`mocactl sbx claude` starts Claude Code with the sandbox server for one run, and asks nothing
about the server:

```bash
mocactl sbx claude
```

- It works from any directory of the repository, and writes nothing.
- It allows the sandbox tools on the command line (`--allowedTools 'mcp__sandbox__*'`), so a
  headless `mocactl sbx claude -- -p "…"` run works in a folder you never trusted. An interactive
  session still asks the folder-trust question once.
- The session loads no MCP server but the sandbox's (`--strict-mcp-config`). To keep your own
  servers, run `claude` yourself.
- It turns off Claude Code's local tools itself (`--disallowed-tools`) and its auto-memory
  (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), so it also works in a directory `up` did not configure:
  `mocactl sbx claude --sandbox <id>`. In a repository `up --cortex` set up, it leaves the local
  tools to Cortex, as `up` does, and says so when it starts.
- A past "Continue without using this MCP server" does not affect it: the server it passes is not
  the project's copy that `disabledMcpjsonServers` turns away.

### In scripts

Claude Code applies the project's allow rule for the sandbox tools only in a folder you have
trusted. In a folder you have not, a bare `claude -p` denies every sandbox call. So either start
`claude` there once and accept the trust, or allow the tools on the command line:

```bash
claude -p "Fix the failing test and run the suite" \
  --mcp-config .mcp.json --strict-mcp-config --allowedTools 'mcp__sandbox__*'
```

`mocactl sbx claude` passes that allow itself, so a headless run through it needs no workaround:

```bash
mocactl sbx claude -- -p "Fix the failing test and run the suite"
```

## OpenCode

Start OpenCode in the repository root, then ask for the work as usual:

```bash
opencode
```

`opencode mcp list` shows `sandbox` as connected. From a script:

```bash
opencode run "Fix the failing test and run the suite"
```

## Pi

Start Pi in the repository root:

```bash
pi
```

Pi asks whether to trust the project, and reads `.pi/mcp.json` and `.pi/settings.json` only once
you do. It records the answer per directory (`~/.pi/agent/trust.json`), so a fresh clone or
worktree asks again.

## Codex CLI

Codex reads no configuration from your repository, so `up` cannot configure it. Start it through
`mocactl` instead, which passes the sandbox server on the command line for that one run.

1. Install Codex (Node.js 22 or later):

   ```bash
   npm install -g @openai/codex
   ```

2. Give Codex its own credentials. This is your OpenAI or ChatGPT account, not your sandbox login:

   ```bash
   codex login                    # a ChatGPT plan, in a browser
   codex login --device-auth      # on a machine with no browser
   ```

   Or store an API key once (`printenv OPENAI_API_KEY | codex login --with-api-key`), or set
   `OPENAI_API_KEY` (or `CODEX_API_KEY`) in your environment. To check which one Codex found:

   ```bash
   codex doctor | grep -A3 "auth "    # expect: ✓ auth
   ```

3. Run it against the sandbox:

   ```bash
   mocactl sbx codex                                               # the TUI
   mocactl sbx codex -- "Fix the failing test and run the suite"   # one task
   ```

   Inside the TUI, `/mcp` lists the server's tools, each as `sandbox.<tool>`.

4. Take the work back with `mocactl sbx pull --apply`.

Anything after `--` goes to Codex, so its own flags work
(`mocactl sbx codex -- -c sandbox_mode="read-only"`). `--sandbox <id>` before the `--` names a
sandbox other than the bound one.

**Codex's local tools are restricted, not turned off.** `mocactl sbx codex` passes
`--disable shell_tool`, but Codex's `unified_exec` also runs local commands and cannot be turned
off. With the shell tool off, a session uses the sandbox's tools in practice, but that is the
model's choice, not a guarantee. Add `-c sandbox_mode="read-only"` for Codex's own filesystem
confinement as well.

**To run Codex without the launcher**, pass the server yourself, with the environment variables
it reads:

```bash
codex -c 'mcp_servers.sandbox={command="mocactl",args=["sbx","mcp"],env_vars=["MOCACTL_SBX_URL","XDG_CONFIG_HOME","XDG_STATE_HOME","MOCACTL_PROFILE","MOCACTL_SBX_READ_IMAGES"]}' \
  --disable shell_tool
```

`mocactl sbx codex` needs a Codex that takes `-c` and `--disable`. The same flags with `mcp list`
at the end check yours; if it errors on the flags, upgrade Codex:

```text
Name     Command  Args     Env  Cwd  Status   Auth
sandbox  mocactl  sbx mcp  -    -    enabled  Unsupported
```

`Auth Unsupported` is expected: the sandbox server does not use MCP's own authentication. Codex
passes a stdio server only an allowlist of environment variables, which is why the line above
names them: `MOCACTL_SBX_URL` for the control plane; `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and
`MOCACTL_PROFILE` for your login; and `MOCACTL_SBX_READ_IMAGES`, which
[turns `read`'s images off](../concepts/limits.md#what-the-agents-tools-return). Codex skips one
that is unset. `mocactl sbx codex` names them for you, and forwards `--control-plane-url` when
you pass one.

## IBM Bob

`up` configures Bob, but it **cannot turn off Bob's own tools**, and Bob prefers them. Name the
sandbox tools in every prompt, or Bob runs the work on your laptop. These steps are for Bob 2.0.9,
whose command line differs from earlier versions.

1. Install Bob-Shell ([IBM's instructions](https://bob.ibm.com/docs/ide/getting-started/install)),
   and give it its own credentials: `export BOB_API_KEY=…`, or log in when `bob chat` asks.
2. Check that Bob loads the server:

   ```bash
   bob mcp list
   ```

   ```text
   sandbox: mocactl sbx mcp | enabled | stdio | workspace
   ```

   That shows the configuration, not a live connection. Inside `bob chat`, `/mcp` shows the
   server `● Connected`, with its tool count.

3. Start `bob chat` in the repository root, and name the sandbox tools in the prompt, with a
   result you can check:

   ```text
   Using the sandbox bash and write tools, add a CHANGES.md at the top of /workspace
   listing the five files changed most recently, newest first.
   ```

4. Take the work back with `mocactl sbx pull --apply`.

**Watch where each call runs.** `Bash (sandbox)` and `Edit (sandbox)` in a call block ran in the
sandbox; `Execute Command` ran on your laptop. "Do not use any local tool" in the prompt does not
help: Bob ignores it.

**Keep Bob's approval prompts on.** Bob has no deny list (its `--allowed-tools` only skips the
confirmation; it takes no tool away), so its confirmation is the only check on a local call. Prefer `bob chat`, which shows each call, over `bob run`, which does not; and do
not combine auto-approval (`--trust`, or "yolo") with a laptop or sandbox you care about. Bob takes
a prompt only through a subcommand or flag: `bob chat`, `bob -p "…"` or `bob run "…"`. `bob run`
is headless: a task Bob wants to ask about ends with the question unanswered and nothing written,
and `pull` then says `nothing to pull`, which is not a broken round trip.

If `bob mcp list` shows no `sandbox` server, run `mocactl sbx up` again. To add it by hand:
`bob mcp add sandbox -- mocactl sbx mcp`. If Bob cannot start it, `mocactl` is not on the `PATH`
that Bob inherits.

## Next steps

- [Take the work back, and send more](push-and-pull.md).
- [From `sbx up` to a pull request](sbx-up-flow.md): one piece of work end to end, through
  commit and review.
- [Troubleshoot](troubleshoot.md#the-agent) an agent that runs locally or has no tools.

Tested on 2026-12-09, against a Moca Sandbox deployment at v0.12.0 with mocactl from main: Claude Code
2.1.311, interactive and headless; OpenCode 1.19.6 and Codex 0.175.0, `mcp list`
only (no OpenCode or Codex session was run). Pi and IBM Bob are _(unverified)_.
