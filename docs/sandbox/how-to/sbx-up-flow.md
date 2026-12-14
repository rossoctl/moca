---
sidebar_position: 4
description: One piece of work in a repository you already work in, from mocactl sbx up to a pull request and clean-up, including a repository that commits its own Claude Code settings.
---

# From `sbx up` to a pull request

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page takes one piece of work from `mocactl sbx up` to a merged pull request, in a repository
you already work in. It covers what the [quickstart](../../get-started/sandbox-quickstart.md)
leaves out for a real project:

- a repository that commits its own `.claude/settings.json` or `CLAUDE.md`,
- a test suite larger than the sandbox runs comfortably,
- committing only your change, and a second round after review.

It assumes you have installed `mocactl` and logged in
([Install, log in and bring a repository up](set-up.md)).

The whole flow:

```bash
cd <your repository>
mocactl sbx up                                             # sandbox, push, agent configuration
mocactl sbx claude                                         # or: claude
mocactl sbx status                                         # what the agent changed
mocactl sbx pull --apply                                   # into your working tree
git add <the files you changed>                            # not the agent configuration
git commit -s
git push -u origin <branch>
mocactl sbx rm                                             # when the work is done
```

## One checkout is enough

`up` copies the working tree you run it in, so you do not need a second clone for sandbox work.
Run it in the checkout you already use. The agent works on the copy in the sandbox, and your files
change only when you run `mocactl sbx pull --apply`.

To keep editing by hand while the agent works, use another `git worktree` or clone. Each one gets
a sandbox of its own at its first `up` ([Work in several worktrees](set-up.md#work-in-several-worktrees)).

## 1. Bring the repository up

Start on the branch you want the work on, from the repository root:

```bash
git switch -c fix/usage-text
mocactl sbx up
```

`up` creates the sandbox (or reuses this checkout's), pushes your working tree, and writes agent
configuration that points your agents at the sandbox. The [quickstart](../../get-started/sandbox-quickstart.md#3-bring-your-repository-up)
shows its output. It **merges** into files you already have: every file and key is in
[What `sbx up` changes in your repository](../reference/agent-configuration.md). To start from a
template with your toolchain, pass `--template <id>`
([Make a template from a container image](template-from-image.md)).

### When your repository allows local tools

Many repositories commit `.claude/settings.json` with allow rules such as `Bash(make test:*)` or
`Bash(git status:*)`, so that Claude Code runs those commands without asking. Each one names a
local tool, which `up` turns off. So `up` moves these rules to `.claude/settings.local.json`, and
says so:

```text
moved 2 allow rules for local tools from .claude/settings.json to .claude/settings.local.json, where the deny list up writes outranks them (mocactl sbx rm moves them back; --no-move-allow stops up instead): Bash(git status:*), Bash(make test:*)
```

- **The rules are kept, not deleted.** In `.claude/settings.local.json` they have no effect while
  the sandbox is up, because a deny rule outranks an allow rule. `mocactl sbx rm` puts them back
  in `.claude/settings.json`.
- **Your other settings stay** as they are, in both files.
- **If `.claude/settings.local.json` is not valid JSON**, `up` stops, names it, and writes
  nothing.
- **Only the repository's `.claude/settings.json` is involved.** Your user-level
  `~/.claude/settings.json` is a different file, which `up` neither reads nor changes.

To keep the rules where they are, run `mocactl sbx up --no-move-allow`. `up` then stops and names
them, and you move or delete them yourself. In Cortex mode (`up --cortex`), which writes no deny
list, `up` always stops on such a rule: delete it.

## 2. Let the agent work

Start Claude Code from the repository root:

```bash
mocactl sbx claude
```

`mocactl sbx claude` loads only the sandbox's tools and asks nothing about them. A plain `claude`
works too. [Run your coding agent](connect-agents.md#claude-code) shows both, the folder-trust
question of the first session, and the other agents.

Ask for the work as usual. Every read, edit and command the agent makes runs in the sandbox.

- **"Instruction file not loaded (a Read deny rule covers it)"** is expected. The deny on the
  local `Read` tool also covers your `CLAUDE.md`, and the sandbox server gives the agent its own
  instructions. To load your `CLAUDE.md` as well, see
  [`sbx up --cortex`](../reference/agent-configuration.md#loading-your-projects-claudemd-sbx-up---cortex).
- **The agent may install a toolchain** (Node.js, say) into `/workspace`, because the `default`
  template carries only a base image. A template made from your project's image saves that
  install on every new sandbox ([Make a template from a container image](template-from-image.md)).
- **A large test suite may be too much** for a small template, since each command runs in a fresh
  VM sized by the template. Ask the agent to run the tests that cover its change, and run the whole
  suite on your machine in step 4.

Files the agent installs into `/workspace` (a `.sbx-tools/` directory, say) stay in the sandbox.
A pull does not bring build output back ([Limits](../concepts/limits.md#push-and-pull)).

## 3. Take the work back

```bash
mocactl sbx status
mocactl sbx pull --apply
```

```text
applied the sandbox's changes to 2 files (+41 -1):
  M packages/app/src/usage.ts  +1 -1
  A packages/app/test/usage.test.ts  +40
```

`pull --apply` writes your working tree, not your index. It never writes agent configuration or
hooks, even when the agent changed them. Partial pulls and the rest are in
[Take the work back, and send more](push-and-pull.md).

## 4. Commit only your change

`git status` now lists two kinds of change: the agent's work, and the agent configuration `up`
wrote. In a repository that commits `.claude/settings.json` and `CLAUDE.md`, both show as
modified:

```bash
git status --short
```

```text
 M .claude/settings.json
 M CLAUDE.md
 M packages/app/src/usage.ts
?? .bob/
?? .claude/settings.local.json
?? .mcp.json
?? .pi/
?? AGENTS.md
?? opencode.json
?? packages/app/test/usage.test.ts
```

Your `.gitignore` may hide some of the untracked ones.

Leave the agent configuration out of your commits. Committed, it would point every teammate's
agents at a sandbox and turn their local tools off. So do not use `git commit -a` or `git add .`.
Stage the files you mean, by name, and check what is staged:

```bash
git add packages/app/src/usage.ts packages/app/test/usage.test.ts
git diff --cached --stat
```

Then run the checks the sandbox could not, and commit as your project asks:

```bash
make test
git commit -s
```

If you are done with the sandbox, you can run `mocactl sbx rm` ([step 6](#6-clean-up)) before
you commit instead. It takes the agent configuration back, so `git status` lists only your change.

## 5. Open the pull request, and fix what review finds

Push and open the pull request from your machine, with your own git and GitHub credentials, as you
always do:

```bash
git push -u origin fix/usage-text
gh pr create --fill --base main
```

The agent has no local tools, so it does not push or open pull requests itself, and your
credentials never enter the sandbox. To let commands in the sandbox call GitHub with your token,
without the token entering it, see [Use credentials](egress-credentials.md).

When CI fails or a reviewer asks for a change, send the sandbox your current tree, let the agent
fix it, and take the fix back:

```bash
mocactl sbx push
mocactl sbx claude
mocactl sbx pull --apply
git add <the files it changed>
git commit -s
git push
```

`push` refuses while the sandbox holds changes you have not pulled: pull them first.

## 6. Clean up

When the work is merged, or you no longer need the sandbox:

```bash
mocactl sbx rm
```

```text
deleted sbx-bd91ae38eb94c6bb465ae9a593; tokens already issued stop working within one token lifetime plus 30 s (15.5 minutes by default)
removed the agent configuration sbx up added: .claude/settings.local.json, .claude/settings.json, .mcp.json, .bob/settings.json, .bob/mcp.json, .pi/mcp.json, .pi/settings.json, opencode.json, CLAUDE.md, AGENTS.md
removed .sbx/ (the binding)
```

`rm` deletes the sandbox and takes back exactly what `up` added. It puts any allow rules it moved
back in `.claude/settings.json`, so `git status` then shows only your own changes. It refuses to
delete a sandbox that holds work you have not pulled. `mocactl sbx rm --keep-config` deletes the
sandbox and leaves the configuration. A sandbox you keep ends after 7 days without use, by
default; `mocactl sbx list` shows the ones you have.

## Next steps

- [What `sbx up` changes in your repository](../reference/agent-configuration.md): every file and
  key, and how `rm` undoes it.
- [Take the work back, and send more](push-and-pull.md): partial pulls and the files a pull never
  writes.
- [Troubleshoot](troubleshoot.md): `mocactl sbx doctor` and the common errors.

The steps follow the quickstart's tested run (a Moca Sandbox deployment at v0.12.0, 2026-12-09).
The move of local-tool allow rules, end to end, is _(unverified)_.
