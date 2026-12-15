---
title: What `sbx up` changes in your repository
description: Every file and key mocactl sbx up writes for your agents, sbx up --cortex, and how sbx rm takes it back.
sidebar_position: 2
---

# What `sbx up` changes in your repository

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page lists every file and key `mocactl sbx up` writes so your agents use the sandbox, and how
`mocactl sbx rm` takes them back. How to start each agent is in
[Run your coding agent](../how-to/connect-agents.md).

## The files

`up` **merges** into these files and never overwrites what you have. If a value already there
conflicts (a `sandbox` MCP server of your own, say), it stops before doing anything and names the
file and key.

**Allow rules for local tools are moved.** An allow rule for a local tool in
`.claude/settings.json` (`Bash(ls:*)`, say) contradicts the deny list `up` writes there. So `up`
moves it to `.claude/settings.local.json`, where the deny list outranks it, and names each rule it
moved. `mocactl sbx rm` moves the rules back, so the file is as it was
([When your repository allows local tools](../how-to/sbx-up-flow.md#when-your-repository-allows-local-tools)).

- `up` merges into `.claude/settings.local.json` as into the other files: its other keys stay, and
  a rule already there is not added twice.
- If `.claude/settings.local.json` is not valid JSON, `up` stops with nothing written.
- `mocactl sbx up --no-move-allow` stops on such a rule instead, as a conflict. So does Cortex
  mode, which writes no deny list ([below](#loading-your-projects-claudemd-sbx-up---cortex)).

| File                                  | What `up` adds                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.mcp.json`                           | `mcpServers.sandbox`: `mocactl sbx mcp`, the sandbox's tools over stdio                                                                                                                                                                                                                                                                                                                                                                        |
| `.claude/settings.json`               | `permissions.allow`: `mcp__sandbox__*`; `permissions.deny`: Claude Code's local tools (`Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `NotebookEdit`, `WebFetch`, `WebSearch`, `Agent`, `Task`, …); `enabledMcpjsonServers`: `sandbox`; `autoMemoryEnabled`: `false` (below)                                                                                                                                                                 |
| `opencode.json`                       | `mcp.servers.sandbox`: `mocactl sbx mcp` with `codemode: false`; `tools.<name>: false` for OpenCode's local tools (`bash`, `read`, `edit`, `write`, `patch`, `apply_patch`, `glob`, `grep`, `list`, `lsp`, `webfetch`, `websearch`, `task`, `multiedit`, `skill`, `execute` (Code Mode, which has `fetch()`), `browser`, `generate_image`, `generate_video`, `opencode_worktree_create`, `opencode_worktree_list`, `opencode_worktree_remove`) |
| `.bob/settings.json`, `.bob/mcp.json` | `mcpServers.sandbox`: `mocactl sbx mcp`, the same entry `.mcp.json` gets, in both files — which one Bob reads depends on its version (2.0.9 reads `mcp.json`). Bob has no deny list, so its local tools are **not** denied, and it prefers them unless the prompt names the sandbox's ([IBM Bob](../how-to/connect-agents.md#ibm-bob))                                                                                                         |
| `.pi/mcp.json`                        | `mcpServers.sandbox`: `mocactl sbx mcp` with `exposure: direct`, so Pi declares the sandbox's tools like its own. Pi reads the file only in a project it has been trusted for                                                                                                                                                                                                                                                                  |
| `.pi/settings.json`                   | `defaultTools`: a `-name` modifier for each of Pi's local tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`), so none of them starts. Modifiers, not an empty list, because Pi merges an all-modifier `defaultTools` into the selection of `~/.pi/agent/settings.json`: a global list would survive `[]`, not `-name`                                                                                                 |
| `CLAUDE.md`, `AGENTS.md`              | A block between `<!-- sbx:begin -->` and `<!-- sbx:end -->` telling the agent how the sandbox works                                                                                                                                                                                                                                                                                                                                            |
| `.claude/settings.local.json`         | Only the allow rules for local tools moved out of `.claude/settings.json` (above), appended to `permissions.allow`. Nothing else, and nothing when there are none                                                                                                                                                                                                                                                                              |
| `.sbx/`                               | `sandbox.json`, the binding (your sandbox's id and the service URL), and `agent-config.json`, the record of what `up` added. `.sbx/` is listed in `.git/info/exclude`, never in your `.gitignore`                                                                                                                                                                                                                                              |

- **Old deny entries.** An older `mocactl` also denied `MultiEdit`, `LS` and `NotebookRead`,
  which current Claude Code does not know and warns about at every start. Running
  `mocactl sbx up` again removes the ones its own record says it added; one you wrote yourself
  stays.
- **Auto-memory.** `autoMemoryEnabled: false` keeps Claude Code from loading your machine's
  auto-memory (`~/.claude/projects/*/memory`): with `Read`, `Edit` and `Write` denied, the agent
  could see the notes but not correct them. A `true` in `.claude/settings.json` or
  `.claude/settings.local.json` stops `up`. A `CLAUDE_CODE_DISABLE_AUTO_MEMORY` of `0`, `false`,
  `no` or `off` in your shell turns auto-memory back on for a plain `claude`, and
  `mocactl sbx doctor` fails on it; `mocactl sbx claude` sets it to `1`.
- **Leave them uncommitted.** They are ordinary files in your working tree, so `git status` shows
  them. Committed, they would point every teammate's agents at a sandbox and deny their local
  tools. `mocactl sbx up --no-agent-config` creates and pushes without touching them; where no
  earlier `up` wrote them, the agents then get no sandbox server and keep their local tools.
- **Your `.gitignore` decides whether they reach the sandbox.** `up` writes them after its push,
  so the first push never carries them. After that, `up` and `push` treat them like any other
  file: a tracked file, or an untracked one your ignore rules do not match, is pushed. `.sbx/` is
  never pushed. The sandbox needs none of them, so ignoring them only keeps them on your machine.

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

`rm` takes back exactly what `up` added (a value you had before stays), and puts any allow rules
it moved back in `.claude/settings.json`. Then it removes `.sbx/`.
`mocactl sbx rm --keep-config` deletes the sandbox and leaves the configuration. **Pull first:**
the sandbox's files go with it. `rm` checks, and refuses to delete a sandbox that holds work you
have not pulled:

```
sbx: the sandbox has changes not yet pulled, so sbx-0f3a9c2e7b1d4a5f6e8c0b2d4a was not deleted: run mocactl sbx pull --apply to keep them, or mocactl sbx rm --force to delete it with them
```

An expired sandbox is not checked: nothing can reach its files any more, so there is nothing left
to pull. On a current control plane, `rm` takes it off `mocactl sbx list` (`--include-deleted`
still shows it) and, for the sandbox bound here, takes back the agent configuration and `.sbx/` as
usual. When the check cannot run for another reason (its template's worker is down), `rm` says
so, deletes nothing, and needs `--force`:

```
sbx: cannot check sbx-0f3a9c2e7b1d4a5f6e8c0b2d4a for changes not yet pulled: sandbox failure: UNKNOWN: no live worker for sandbox 'sbx_default'; nothing was deleted. Pull them first if you can, or delete it anyway with mocactl sbx rm --force
```

When the template's worker was stopped, the check waits up to a minute for it (saying why), which
also asks for it to start again. If the worker is not back by then, `rm` deletes nothing, as
above: run `rm` again once the worker is up, or use `--force`. `mocactl sbx rm --force` deletes
without checking, and so without that wait. The same check applies to `rm ID` for a sandbox that
is not bound here.
