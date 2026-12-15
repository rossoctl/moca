---
sidebar_position: 3
---

# Take the work back, and send more

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page shows how to bring the agent's changes from the sandbox into your working tree, and how
to send later local edits to the sandbox. Nothing is copied either way until you run one of
these commands.

## Take the work back

1. List the files the agent changed since your last pull:

   ```bash
   mocactl sbx status
   ```

   ```text
   the sandbox has changed 1 file (+1 -1) since the last pull:
     M src/app.py  9 B  +1 -1
   the patch is 133 B: mocactl sbx pull prints it; mocactl sbx pull --apply applies it here, unless it writes files a pull never changes
   ```

   `A` is added, `M` modified, `D` deleted, `R` renamed (`old -> new`) and `C` copied, with the
   file's size (for a deleted file, its size before) and the lines added and deleted. The biggest
   files come first. A new directory of more than 20 files is one line, with its file count and
   total size, and so is a deleted one. Files in it that you might not think to look for keep a
   line each: agent instructions such as `AGENTS.md`, agent configuration, and dotfiles. The
   last line gives the size of the patch a pull brings
   back. It prints `no changes in the sandbox since the last pull` when there is nothing new.

2. Optional: read the whole patch.

   ```bash
   mocactl sbx pull
   ```

3. Apply it to your working tree:

   ```bash
   mocactl sbx pull --apply
   ```

   ```text
   applied the sandbox's changes to 1 file (+1 -1):
     M src/app.py  +1 -1
   ```

4. Review the changes with `git diff`, then commit as usual. `pull --apply` writes your working
   tree, not your index.

The sandbox records what you pulled, so the next `status` and `pull` show only newer changes.

### Take part of the changes

Name the files or directories to take, or leave some out with `--exclude`:

```bash
mocactl sbx pull --apply src/
mocactl sbx pull --apply --exclude imagetest/
```

Each path is taken as git takes one: from the directory you run in, and a directory with
everything in it. Each must hold a change, so a misspelt one is refused and nothing is pulled.
The sandbox records what you pulled, and the rest stays to pull:

```text
applied the sandbox's changes to 1 file (+1 -1):
  M src/app.py  +1 -1
the sandbox has other changes still to pull; mocactl sbx status lists them
```

While changes are left, `push` refuses without `--force`
([Send local edits to the sandbox](#send-local-edits-to-the-sandbox)). A file the agent moved
into the paths you take comes back as a new file, and the deletion of its old path stays to pull.
A file it moved out of them is the other way round: the pull deletes it here, and its new path
stays to pull. Until you pull that path too, the file is only in the sandbox, and
`push --force` would lose it.

To keep the patch as a file instead, for review or to apply part of it:

```bash
mocactl sbx pull -o changes.patch
git apply --exclude=src/generated.py changes.patch
```

### When the patch is over 8 MiB

A pull brings the whole patch back in one sandbox command, which returns at most 8 MiB, so a
larger one is refused and nothing is pulled. `status` still lists the changes, at any size, and
says so:

```text
the sandbox has changed 1215 files (+1 -1) since the last pull:
  A imagetest/  46.2 MiB  1214 files
  M src/app.py       9 B  +1 -1
the patch is 58.7 MiB, over the 8 MiB one pull carries, so a pull of all of it is refused; a pull can name the paths to take, or to leave out (--exclude)
```

To measure the patch, `status` builds it in the sandbox, which reads every changed file whole.
When the changed files come to over 256 MiB, counting each file before and after, it lists them
without building the patch, and the last line says so.

Often the biggest change is something the agent left behind, here an `imagetest/` directory of
experiments. To pull the rest, leave it out:

```bash
mocactl sbx pull --apply --exclude imagetest/
```

It stays in the sandbox, still to pull. To throw it away instead, remove it there:

```bash
mocactl sbx run -- rm -rf imagetest
```

A single change over 8 MiB, such as one large file, cannot be pulled yet.

## Send local edits to the sandbox

The sandbox does not follow your local edits. To send them:

```bash
mocactl sbx push
```

`push` replaces the sandbox's tree with your whole working tree, whatever directory you run it
from (from a subdirectory it says so first): every file git would commit, plus untracked files
that are not ignored. To check, `mocactl sbx status` then prints
`no changes in the sandbox since the last pull`. It refuses while the sandbox holds changes you
have not pulled:

```text
sbx: the sandbox has changes not yet pulled: run mocactl sbx pull, or push --force to discard them
```

Pull them first, or pass `--force` to discard them. `up` on such a sandbox leaves it unpushed,
with a warning, and still succeeds. Like `up`, `push` leaves out files that may
hold secrets (`.env*`, `*.pem`, `*.key`, `id_*`); `--include-secrets` sends them anyway.

## Files a pull never writes

`pull --apply` refuses a patch, whole, when it writes a file that can make your laptop run a
command the next time an agent, an editor, git or direnv starts. It names each file, and applies
nothing:

```text
sbx: the patch writes .claude/x.json (Claude Code settings, hooks and commands): local agent configuration, hooks, or what git reads to run them, which could run commands on this machine, outside the sandbox, so a pull never writes them; nothing was changed. Save the patch with mocactl sbx pull -o FILE, review it, and apply what you want by hand (git apply --exclude=PATH FILE leaves a file out)
```

| Kind                | Files, at any depth and in any case                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Agent configuration | `.mcp.json`, `.claude/`, `opencode.json`, `opencode.jsonc`, `.opencode/`, `.codex/`, `.agents/`, `.pi/`, `.bob/` |
| Editor and hooks    | `.vscode/tasks.json`, `.vscode/settings.json`, `.husky/`, `.envrc`                                               |
| Git and the binding | `.git`, `.sbx/`, the `core.hooksPath` directory, and git directories or config files in the tree                 |
| Nested repositories | anything inside a submodule or nested repository                                                                 |

`mocactl sbx status` still lists such files. To take the rest without them, leave them out
(`mocactl sbx pull --apply --exclude .claude/`). To take one of these changes, save the patch
with `mocactl sbx pull -o FILE`, read it, and apply what you want by hand.

A change to an agent's instruction file (`CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md` or Bob's
`.bobrules`) outside the `sbx` block is applied, with a warning: review it before your next agent
session.

Tested on a Moca Sandbox deployment at v0.12.0 with mocactl from main, 2026-12-09.
