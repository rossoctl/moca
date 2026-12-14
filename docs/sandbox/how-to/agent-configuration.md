---
sidebar_position: 4
---

# What `sbx up` changes in your repository

> **Preview.** The sandbox service is implemented, but not yet declared Stable; interfaces and
> limits may change.

`up` **merges** into these files and never overwrites what you have. If a value already there
conflicts (say, a `sandbox` MCP server of your own), it stops before doing anything and names the
file and key.

An allow rule for a local tool in `.claude/settings.json` (`Bash(ls:*)`, say) contradicts the deny
list `up` writes there, so `up` moves it to `.claude/settings.local.json`, where the deny list
outranks it, and names each rule it moved. `mocactl sbx rm` moves the rules back, so the file is
as it was. `.claude/settings.local.json` is merged into as the other files are: its other keys
stay, a rule already there is not added twice, and a file that is not valid JSON stops `up` with
nothing written. `mocactl sbx up --no-move-allow` stops on such a rule instead, as a conflict; so
does Cortex mode, which writes no deny list (below).

| File                                  | What `up` adds                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.mcp.json`                           | `mcpServers.sandbox`: `mocactl sbx mcp`, the sandbox's tools over stdio                                                                                                                                                                                                                                                                                                                                         |
| `.claude/settings.json`               | `permissions.allow`: `mcp__sandbox__*`; `permissions.deny`: Claude Code's local tools (`Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `NotebookEdit`, `WebFetch`, `WebSearch`, `Agent`, `Task`, …); `enabledMcpjsonServers`: `sandbox`; `autoMemoryEnabled`: `false` (below)                                                                                                                                  |
| `opencode.json`                       | `mcp.sandbox`: `mocactl sbx mcp`; `tools.<name>: false` for OpenCode's local tools (`bash`, `read`, `edit`, `write`, `patch`, `apply_patch`, `glob`, `grep`, `list`, `lsp`, `webfetch`, `websearch`, `task`, `multiedit`, `skill`, `execute` (Code Mode, which has `fetch()`), `browser`, `generate_image`, `generate_video`, `opencode_worktree_create`, `opencode_worktree_list`, `opencode_worktree_remove`) |
| `.bob/settings.json`, `.bob/mcp.json` | `mcpServers.sandbox`: `mocactl sbx mcp`, the same entry `.mcp.json` gets, in both files — which one Bob reads depends on its version (2.0.9 reads `mcp.json`). Bob has no deny list, so its local tools are **not** denied, and it prefers them unless the prompt names the sandbox's (below)                                                                                                                   |
| `.pi/mcp.json`                        | `mcpServers.sandbox`: `mocactl sbx mcp` with `exposure: direct`, so Pi declares the sandbox's tools like its own. Pi reads the file only in a project it has been trusted for                                                                                                                                                                                                                                   |
| `.pi/settings.json`                   | `defaultTools`: a `-name` modifier for each of Pi's local tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`), so none of them starts. Modifiers, not an empty list, because Pi merges an all-modifier `defaultTools` into the selection of `~/.pi/agent/settings.json`: a global list would survive `[]`, not `-name`                                                                  |
| `CLAUDE.md`, `AGENTS.md`              | A block between `<!-- sbx:begin -->` and `<!-- sbx:end -->` telling the agent how the sandbox works (below)                                                                                                                                                                                                                                                                                                     |
| `.claude/settings.local.json`         | Only the allow rules for local tools moved out of `.claude/settings.json` (above), appended to `permissions.allow`; nothing else, and nothing when there are none                                                                                                                                                                                                                                               |
| `.sbx/`                               | `sandbox.json`, the binding (your sandbox's id and the service URL), and `agent-config.json`, the record of what `up` added. `.sbx/` is listed in `.git/info/exclude`, never in your `.gitignore`                                                                                                                                                                                                               |

An older mocactl also denied `MultiEdit`, `LS` and `NotebookRead`, which current Claude Code does
not know: it warns about each one at every start. Re-running `mocactl sbx up` takes those three
back out — the ones its own record says it added. One you wrote yourself is not in that record, so
it stays.

`autoMemoryEnabled: false` keeps Claude Code from loading your machine's auto-memory
(`~/.claude/projects/*/memory`): with `Read`, `Edit` and `Write` denied, the agent could see the
notes but not correct them. `mocactl sbx rm` takes it back. A `true` in `.claude/settings.json` or
`.claude/settings.local.json` stops `up`. A `CLAUDE_CODE_DISABLE_AUTO_MEMORY` of `0`, `false`,
`no` or `off` in your shell turns auto-memory back on for a plain `claude`, and `mocactl sbx
doctor` fails on it; `mocactl sbx claude` sets it to `1`.

They are ordinary files in your working tree, so `git status` shows them. Leave them uncommitted:
committed, they would point every teammate's agents at a sandbox and deny their local tools.
`mocactl sbx up --no-agent-config` creates and pushes without touching them: they stay as they are,
so where no earlier `up` wrote them, the agents get no sandbox server and keep their local tools.

**Whether they reach the sandbox is up to your `.gitignore`.** `up` writes them after its push, so
the first push never carries them. From then on, `up` and `push` treat them like any other file:
one that is tracked, or untracked and not ignored, is pushed; an untracked one your ignore rules
match is left out. `.sbx/` is never pushed. The sandbox needs none of them, since the agent there
gets its instructions from the MCP server, so ignoring them (as the Moca repository's own
`.gitignore` does for `.mcp.json`, `opencode.json`, `opencode.jsonc`, `.bob/`, `.pi/` and
`AGENTS.md`) only keeps them on your machine. The decision is recorded in
[ADR-0049](../../adrs/0049-sbx-push-agent-config-follows-gitignore.md).

## Loading your project's `CLAUDE.md`: `sbx up --cortex`

The `Read` deny in `.claude/settings.json` also stops Claude Code loading your project's own
`CLAUDE.md`. With [Cortex](https://github.com/rossoctl/cortex) v0.9.3 or later installed,
`mocactl sbx up --cortex` leaves the deny list out and has Cortex keep the agent off local tools
instead:

- `up` runs `agentop script install moca-sandbox` before it creates anything, and stops if that
  fails.
- `.claude/settings.json` gets the allow rule, `enabledMcpjsonServers` and `autoMemoryEnabled`,
  but no `permissions.deny`. With no deny list to outrank it, an allow rule for a local tool must
  be deleted, not moved to `.claude/settings.local.json`.
- Later `up` runs keep the mode. `mocactl sbx doctor` checks the script is installed and loaded.

Claude Code must reach the model through Cortex (`agentop configure claude-code`). Without it,
nothing blocks the local tools.

## The first `claude` asks about the sandbox server

Start Claude Code from the repository root, where `up` wrote `.mcp.json` and
`.claude/settings.json`. The first session asks whether you trust the folder, and names the
permission the project pre-approves (`mcp__sandbox__*`):

```text
Quick safety check: Is this a project you created or one you trust?
…
⚠ This folder pre-approves 1 tool permission in .claude/settings.json: mcp__sandbox__*
❯ No, exit
  Yes, I trust this folder
```

Select **Yes, I trust this folder**: the highlighted default exits. The trust lives in
`~/.claude.json`, outside your working tree, so only your answer puts it there. With it, Claude
Code 2.1.311 loads the `sandbox` server without asking more, because `up` lists it in
`enabledMcpjsonServers`. Until you give it, Claude Code also ignores the project's allow rule, so
a bare `claude -p` in an untrusted folder denies every sandbox call
([Claude Code in scripts](connect-agents.md#in-scripts)). `mocactl sbx claude` passes the allow
with `--allowedTools`, so a headless run through the launcher works there.

An older Claude Code asks about the server as well:

```text
New MCP server found in this project: sandbox

  Use this MCP server
  Use this and all future MCP servers in this project
❯ Continue without using this MCP server
```

Select **Use this MCP server**. Declining writes `disabledMcpjsonServers: ["sandbox"]` into
`.claude/settings.local.json`, which, with the local tools denied, leaves the agent with no tools
at all, and suppresses the question next time. `mocactl sbx doctor` reports it, with the fix:

```text
Claude Code: .claude/settings.local.json disabledMcpjsonServers rejects the sandbox MCP server,
so the agent has neither the sandbox's tools nor its own; delete .claude/settings.local.json
(or only its disabledMcpjsonServers key, which mocactl sbx up never writes) and answer "Use this
MCP server" the next time Claude Code asks, or start it with mocactl sbx claude, which loads the
server without asking
```

Both answers are recorded against the directory you started `claude` **in**, while `.mcp.json` is
found by searching upwards, so start Claude Code from the repository root
([#577](https://github.com/rossoctl/moca/issues/577)). The folder trust is inherited by
subdirectories.

`mocactl sbx claude` passes the server with `--mcp-config` and `--strict-mcp-config` instead: it
asks only the folder trust, from any directory, and loads no MCP server but the sandbox's
([Start it through mocactl](connect-agents.md#start-it-through-mocactl)). It also gets past an
earlier decline: the flag-scoped server is not the project-scoped one that
`disabledMcpjsonServers` turns away, and Claude Code 2.1.246 or later asks nothing about the
project's copy under `--strict-mcp-config`.

## Undo it

Delete the sandbox:

```bash
mocactl sbx rm
```

```
deleted sbx-0f3a9c2e7b1d4a5f6e8c0b2d4a; tokens already issued stop working within one token lifetime plus 30 s (15.5 minutes by default)
removed the agent configuration sbx up added: .claude/settings.json, .mcp.json, .bob/settings.json, .bob/mcp.json, .pi/mcp.json, .pi/settings.json, opencode.json, CLAUDE.md, AGENTS.md
removed .sbx/ (the binding)
```

`rm` takes back exactly what `up` added (a value you had before stays), puts any allow rules it
moved back in `.claude/settings.json`, then removes `.sbx/`.
`mocactl sbx rm --keep-config` deletes the sandbox and leaves the configuration. **Pull first:**
the sandbox's files go with it. `rm` checks, and refuses to delete a sandbox that holds work you
have not pulled:

```
sbx: the sandbox has changes not yet pulled, so sbx-0f3a9c2e7b1d4a5f6e8c0b2d4a was not deleted: run mocactl sbx pull --apply to keep them, or mocactl sbx rm --force to delete it with them
```

An expired sandbox is not checked: no command can reach its files any more, so there is nothing
left to pull. On a current control plane, `rm` takes it off `mocactl sbx list` (`--include-deleted`
still shows it) and, for the sandbox bound here, takes back the agent configuration and `.sbx/` as
usual. When the check cannot run for another reason (its template's worker is down), `rm` says
so, deletes nothing, and needs `--force`:

```
sbx: cannot check sbx-0f3a9c2e7b1d4a5f6e8c0b2d4a for changes not yet pulled: sandbox failure: UNKNOWN: no live worker for sandbox 'sbx_default'; nothing was deleted. Pull them first if you can, or delete it anyway with mocactl sbx rm --force
```

When the template's worker was stopped to make room for another template, or after its leases
ended, the check waits up to a minute for it (saying why), which also asks for it to start again.
If the worker is not back by then, `rm` deletes nothing, as above: run `rm` again once the worker
is up, or use `--force`.

`mocactl sbx rm --force` deletes without checking, and so without that wait. The same check
applies to `rm ID` for a sandbox that is not bound here.
