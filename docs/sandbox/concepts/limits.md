---
sidebar_position: 2
---

# Limits

> **Preview.** The sandbox service is implemented, but not yet declared Stable; interfaces and
> limits may change.

- **A sandbox ends after 7 days without use** by default. Any command extends it from that
  moment: `exec`, `run`, `push`, `pull`, `shell`, or an agent's tool call. `mocactl sbx list`,
  `mocactl sbx get` and an idle `mocactl sbx mcp` do not. Pick another lifetime with `--lifetime`
  on `mocactl sbx create` or `up`, up to the deployment's maximum (30 days by default); it is set
  at create only. When it ends, the sandbox and its files are gone: pull before. `mocactl sbx list`
  shows each sandbox's expiry, `mocactl sbx get` its idle lifetime, and `mocactl sbx doctor` fails its sandbox check in the
  last 24 hours. For a fresh sandbox, pull, `mocactl sbx rm`, then `mocactl sbx up`. An expired one
  stays in `mocactl sbx list` for the deployment's retention (14 days by default) until
  `mocactl sbx rm` takes it off; `--include-deleted` still shows it.
- **3 live sandboxes per person** by default (an admin may set a lower cap, for one person or for
  everyone, 0 included; `mocactl sbx quota` shows yours), and a total for the whole service. Each
  worktree or clone you run `up` in uses one.
- **Delete and de-enrollment take effect within one token lifetime plus 30 s** (15 minutes by
  default, so 15.5 minutes). A sandbox token already issued keeps working until it expires. A
  command still running at that point is cancelled.
- **The longest single command is one token lifetime minus 60 s** (14 minutes by default, 59
  minutes at most). Your operator sets the token lifetime, from 5 to 60 minutes (15 by default),
  so no deployment runs one command for longer than 59 minutes. `run`'s `--timeout` defaults to,
  and is capped at, that: a larger `--timeout` is cut to it, with a note. A command still running
  30 s after its token expires is cancelled. This cap holds in every mode. For a longer job, start
  it as a tracked process in `lease+processes` mode, which outlives its command for up to 4 hours
  plus the grace (below), or split it into steps that each finish under the cap and save their
  progress under `/workspace`
  ([Run a long job](../how-to/work-with-a-sandbox.md#run-a-long-job)).
- **Only `/workspace` persists between commands** in the default `per-exec` mode. Each command runs
  in a VM of its own, removed when the command returns: `/tmp`, the home directory, installs
  outside `/workspace`, and every process, including one started with `&`, `nohup` or `setsid`,
  are gone by the next command. A [lease mode](../how-to/lease-mode.md) keeps the guest between
  commands: `lease` keeps its files, but still ends every process when its command ends;
  `lease+processes` also keeps the processes you start with `mocactl sbx proc start`, for 4 hours
  from the start of the lease by default plus up to 30 minutes' grace, as long as a command
  reaches the sandbox within each idle timeout (at most 30 minutes by default). Deployments allow
  both lease modes by default from v0.13.0, but a sandbox stays `per-exec` until you pick one
  (`mocactl sbx mode lease+processes`, or `create --mode`); your operator may allow neither.
- **Install packages into `/workspace`.** The guest's root filesystem is read-only, so system
  package managers (`microdnf`, `dnf`) can't install anything in a sandbox. Python packages go
  into `/workspace` with pip, which the default image carries:
  `python3 -m pip install --target /workspace/.pylib PACKAGE`, then `PYTHONPATH=/workspace/.pylib`;
  or a venv under `/workspace`. A Node.js binary downloaded into `/workspace` runs too: the default
  image has the `libatomic` every official Node build needs. For anything that needs a system
  package, [make a template](../how-to/template-from-image.md) whose image has it.
- **Templates you make** ([Make a template from a container image](../how-to/template-from-image.md)):
  - Each active build costs its guest RAM (`guest_ram_mb`) plus 128 MiB of its owner's memory
    allowance, whoever uses it. An activation over the allowance is refused, and at an allowance
    of 0 a create is refused ([Your memory allowance](templates.md#your-memory-allowance)).
  - An activation lease lasts 60 s to one day (by default, the longest idle limit of the hosts
    that hold the build, or 1 hour when none reports one), and is renewed by activating again.
  - A failed install of a build's worker is retried by its host, while the build is still wanted,
    no sooner than 5 minutes after it failed.
  - A build registered before the deployment turned template auto-install on never gets a worker
    its host installs: retire it and create it again.
  - A retired build's worker stops once no sandbox runs on it and no active Moca Pi session is
    pinned to it, and its host removes the worker and its snapshot once 10 minutes have passed
    since the build's last sandbox ended.
  - A build is not queued again if its host's agent stops in the middle of building it: cancel it
    (`mocactl sbx templates cancel ID --build B`) and create it again.
- **Files over 12 MiB are not pushed** (`--max-file` sets another cap, sending a larger file in
  14 MiB pieces, one sandbox command each): `push` refuses and names them. Leave one out with
  `.git/info/exclude` (yours only) or `.gitignore` (shared); a tracked file is pushed even when
  ignored, so `git rm --cached` it too, which once committed removes it for everyone. A tree over
  256 MiB is refused (`--max-push` sets another cap), whatever `--max-file` allows. A pull larger
  than 8 MiB as a patch is refused, never cut.
- **What a pull does not bring back:**
  - new files the agent creates in build output, at any depth: `node_modules/`, `.venv/`,
    `venv/`, `__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `*.pyc`, and any `build/`,
    `dist/` or `target/` directory. A `build/`, `dist/` or `target/` below the top level is pulled
    in full only if you pushed a file inside it (a source directory that happens to have such a
    name). The agent's edits to files you pushed in any of these do come back. A rename inside an
    excluded directory comes back as a bare delete, and a `push` replaces the agent's new files
    there without warning, since they never count as unpulled;
  - new files under a directory your own `.gitignore` ignores are not protected: they may not come
    back, and a `push` can replace them. The same holds for an ignored file: in a repository that
    ignores `AGENTS.md`, a hand-written one is not pushed, and one the agent writes may not come
    back. Commit it (`git add -f AGENTS.md`) to have it pushed and pulled (§4); a pulled `AGENTS.md`
    comes back with a warning if it changed outside the `sbx` block.
- **Pull --apply needs a recent git.** When your files have moved on since the push, the patch is
  merged 3-way; that uses `git apply --3way --cached`, which git accepts from version 2.32
  ([git 2.32 release notes](https://github.com/git/git/blob/master/Documentation/RelNotes/2.32.0.adoc)).
  When the patch does not apply as it is, and it touches a file you have uncommitted edits to, or
  conflicts with your local commits, it is refused and nothing is changed.
- **One shared KVM host, best effort.** Every sandbox runs on one shared machine, supported in
  business hours. If it is lost, every sandbox on it ends and its files are gone. Your laptop
  keeps the original tree, so pull often.
- **Commands that keep failing for days.** If commands keep failing while the sandbox is still
  used (the relay unreachable for days), the host may reclaim the workspace before the sandbox
  reads expired: about 25 days at the default lifetime, 2 days at 30 days.
- **Older `mocactl sbx mcp` with a long lifetime.** An older `mocactl sbx mcp` counts its lease
  keepalive as use, so a sandbox it drives never ends from disuse. At a 30-day `--lifetime`
  that leaves only about 2 days of the margin above. Upgrade `mocactl` everywhere before using
  `--lifetime` above the default.

**See also.** [Admission and the microVM pool](../../project/explainers/index.md): a step-through diagram of how the pool admits, queues and reclaims work.
