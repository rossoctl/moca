---
sidebar_position: 2
---

# Limits

> **Preview.** Moca Sandbox is implemented but not yet declared Stable; interfaces and
> limits may change.

This page lists what a sandbox keeps, how long it lives, and how much it takes. Other pages link
here for these numbers. The values are defaults: your operator can change most of them, and
`mocactl sbx settings` shows the ones that apply to you.

## Lifetime

- **A sandbox ends after 7 days without use.** Any command extends it from that moment: `exec`,
  `run`, `push`, `pull`, `shell`, or an agent's tool call. `mocactl sbx list`, `mocactl sbx get`
  and an idle `mocactl sbx mcp` do not.
- **You can pick another lifetime** with `--lifetime` on `mocactl sbx create` or `up`: from
  1 hour up to the deployment's maximum (30 days by default). You set it at create only.
- **When a sandbox ends, its files are gone.** Pull before. `mocactl sbx list` shows each
  sandbox's expiry, `mocactl sbx get` its idle lifetime, and `mocactl sbx doctor` fails its
  sandbox check in the last 24 hours. For a fresh sandbox, pull, run `mocactl sbx rm`, then
  `mocactl sbx up`. `rm` deletes an expired sandbox without checking for unpulled changes, since
  nothing can reach its files any more.
- **An expired sandbox stays in `mocactl sbx list`** for the deployment's retention (14 days by
  default), until `mocactl sbx rm` takes it off. `mocactl sbx list --include-deleted` still
  shows it after that.
- **A sandbox lives on one KVM host.** If that host is lost, every sandbox on it ends and its
  files are gone. Your laptop keeps the original tree, so pull often.
- **Commands that fail for days.** If commands keep failing while you still use the sandbox (the
  service unreachable for days), the host may reclaim the workspace before the sandbox expires:
  after about 25 days at the default lifetime, or 2 days at a 30-day lifetime.
- **Upgrade `mocactl` before you use a long `--lifetime`.** An older `mocactl sbx mcp` counts its
  keepalive as use, so a sandbox it drives never ends from disuse. At a 30-day lifetime that
  leaves only about 2 days of the margin above.

## Tokens and command length

Every command runs under a sandbox token, which `mocactl` gets for you.

- **A token lives 15 minutes by default.** Your operator sets it, from 5 to 60 minutes.
- **The longest single command is one token lifetime minus 60 s:** 14 minutes by default, and
  59 minutes at most on any deployment. `run --timeout` defaults to that cap, and a larger value is
  cut to it, with a note. A command still running 30 s after its token expires is cancelled.
  This cap holds in every mode.
- **For a longer job**, start it as a tracked process in `lease+processes` mode, which outlives
  its command for up to 4 hours plus the grace (below). Or split it into steps that each finish
  under the cap and save their progress under `/workspace`
  ([Run a long job](../how-to/work-with-a-sandbox.md#run-a-long-job)).
- **A delete or a removed account takes effect within one token lifetime plus 30 s** (15.5
  minutes by default). A token already issued keeps working until it expires, and a command still
  running then is cancelled.

## How many

- **3 live sandboxes per person**, and a total for the whole service. An admin may set a lower
  cap, for one person or for everyone, 0 included; `mocactl sbx quota` shows yours. Each worktree
  or clone you run `up` in uses one.
- **One command at a time per sandbox.** A second call waits behind the first, and a third is
  refused as busy.

## What a sandbox keeps

- **Only `/workspace` is kept between commands** in the default `per-exec` mode. Each command
  runs in a VM of its own, removed when the command returns. `/tmp`, the home directory, installs
  outside `/workspace`, and every process (including one started with `&`, `nohup` or `setsid`)
  are gone by the next command.
- **A [lease mode](../how-to/lease-mode.md) keeps the guest between commands.** `lease` keeps
  its files, but still ends every process when its command ends. `lease+processes` also keeps the
  processes you start with `mocactl sbx proc start`. They last for 4 hours from the start of the
  lease by default, plus up to 30 minutes' grace, as long as a command reaches the sandbox within
  each idle timeout (at most 30 minutes by default).
- **A sandbox stays `per-exec` until you pick a lease mode**, with
  `mocactl sbx mode lease+processes` or `create --mode`. A deployment from v0.13.0 allows both
  lease modes by default. Your operator may allow neither.
- **Install packages into `/workspace`.** The guest's root filesystem is read-only, so system
  package managers (`microdnf`, `dnf`) cannot install anything. Put Python packages in
  `/workspace` with pip, which the default image carries:
  `python3 -m pip install --target /workspace/.pylib PACKAGE`, then
  `PYTHONPATH=/workspace/.pylib`; or use a venv under `/workspace`. A Node.js binary downloaded
  into `/workspace` runs too: the default image has the `libatomic` every official Node build
  needs. For anything that needs a system package,
  [make a template](../how-to/template-from-image.md) whose image has it.
- **Templates you make** have their own limits (a memory allowance, activation leases, quotas):
  see [Templates, builds and activation](templates.md) and the
  [Template API's quotas](../reference/templates-api.md#quotas).

## What the agent's tools return

- **`read` shows a text file 2,000 lines or 50 KB at a time**, whichever comes first, and tells
  the agent the offset to continue from.
- **`read` refuses a file over 8 MiB**, the most output one command can return. The agent reads
  such a file in parts with `bash`.
- **`read` sends a JPEG, PNG, GIF or WebP file as an image**, of up to about 3.4 MiB and
  3000 pixels on each side. An animated PNG is not sent as an image. Once a request holds more
  than 20 images, the model's API applies a stricter limit to each one, counting every image from
  earlier in the conversation. The API's docs give 3000 pixels as within that limit on every
  platform.
- **Nothing limits the images in a conversation as a whole.** The agent resends the whole
  conversation with every request, images included, and the model's API limits each request:
  - by size: 128 MB on the Claude API; 32 MB on Microsoft Foundry, Claude Platform on AWS and
    Anthropic-managed Google Cloud; 30 MB on Google-managed Google Cloud; 20 MB on Amazon
    Bedrock. An image at `read`'s limit takes about 4.7 MB of a request, so five of them exceed
    Bedrock's limit and seven exceed 32 MB. Most screenshots are much smaller;
  - by count: 100 images for a model with a 200,000-token context window, 600 for other models.

  When a long session reaches one of these limits, start a new conversation.

- **`read` does not resize images.** It refuses a larger one, and gives the agent an ImageMagick
  command that makes a smaller JPEG copy in `/workspace/.sbx`, for the agent to read instead. The
  copy outlasts the command, and a pull never brings it back. ImageMagick or Python's Pillow
  must be in the sandbox, and a template may not carry either; Pillow installs into `/workspace`
  with pip, as [above](#what-a-sandbox-keeps).
- **`read` does not send an image the model's API would refuse.** It does not decode the
  pixels; it checks the header and the end of the file.
  - An image cut short, such as a screenshot still being written or a partial download, is
    refused, and the agent is told to read it again once the file is complete.
  - A lossless, hierarchical, arithmetic-coded or 12-bit JPEG is refused, with a command that
    makes a copy the model can take.
  - An image damaged in its middle is still sent, and the model's API refuses the request that
    carries it.
- **For an agent whose model takes no images, `read` can describe an image instead of sending
  it.** Start the agent with `MOCACTL_SBX_READ_IMAGES=0` in its environment. The agent starts
  `mocactl sbx mcp`, which reads the variable. Claude Code and OpenCode pass their environment
  on, and `mocactl sbx codex` names the variable for Codex. With another agent, check that it
  took: `read`'s description then says images are turned off.
- **Other binary files are not shown.** `read` gives only their size; the agent inspects them
  with `bash`.

## Push and pull

- **Files over 12 MiB are not pushed.** `push` refuses and names them; `--max-file` sets another
  cap, and sends a larger file in 14 MiB pieces, one sandbox command each. Leave a file out with
  `.git/info/exclude` (yours only) or `.gitignore` (shared). A tracked file is pushed even when
  ignored, so `git rm --cached` it too; once committed, that removes it for everyone.
- **A tree over 256 MiB is refused** (`--max-push` sets another cap), whatever `--max-file`
  allows.
- **A pull larger than 8 MiB as a patch is refused**, never cut. `mocactl sbx status` still lists
  the changes, biggest first, and gives the patch's size (unless the changed files come to over
  256 MiB, before and after, too much to build the patch to measure); a pull of some paths, or
  one that leaves the biggest out with `--exclude`, can fit
  ([When the patch is over 8 MiB](../how-to/push-and-pull.md#when-the-patch-is-over-8-mib)). One
  change over 8 MiB cannot be pulled.
- **`status` refuses a list of tens of thousands of changed files**: the list itself is then over
  8 MiB.
- **A pull does not bring back new files in build output**, at any depth: `node_modules/`,
  `.venv/`, `venv/`, `__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `*.pyc`, and any `build/`,
  `dist/` or `target/` directory.
  - A `build/`, `dist/` or `target/` below the top level is pulled in full only if you pushed a
    file inside it (a source directory that happens to have such a name).
  - The agent's edits to files you pushed in these directories do come back.
  - A rename inside an excluded directory comes back as a bare delete, and a `push` replaces the
    agent's new files there without warning, since they never count as unpulled.
- **A pull may not bring back new files your `.gitignore` ignores**, and a `push` can replace
  them. For example, in a repository that ignores `AGENTS.md`, a hand-written one is not pushed,
  and one the agent writes may not come back. Commit it (`git add -f AGENTS.md`) to have it pushed
  and pulled. A pulled `AGENTS.md` comes back with a warning if it changed outside the `sbx` block.
- **`pull --apply` needs git 2.32 or later.** When your files have moved on since the push, the
  patch is merged 3-way with `git apply --3way --cached`, which git accepts from version 2.32.
  When the patch does not apply as it is, and it touches a file you have uncommitted edits to, or
  conflicts with your local commits, it is refused and nothing is changed.

**See also.** [Admission and the microVM pool](pathname://../../explainers/admission-and-pool.html): a step-through diagram of how the pool admits, queues and reclaims work.
