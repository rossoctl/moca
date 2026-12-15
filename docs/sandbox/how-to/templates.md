---
title: Manage your templates
sidebar_position: 9
---

# Manage your templates

> **Preview.** Self-serve templates are implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Limits](../concepts/limits.md).

This page covers the everyday template commands once you have made a first one: new builds,
tags, sharing, retiring, freeing your memory allowance, and pinning a Moca Harness session to a
build. To make your first template, follow
[Make a template from a container image](template-from-image.md). Every command below takes
`--json` (the API's answer, never a token). Operators: see
[Offer templates to every user](../../operate/sandbox-service/offer-templates.md).

## See what you may do

```bash
mocactl sbx quota      # your template quotas and use, memory allowance and live-sandbox cap
mocactl sbx policy     # the profiles a create can name, their limits and rules, and the allowed registries
mocactl sbx hosts      # each KVM host's active slots, start line and memory
mocactl sbx settings   # all of the above that applies to you, with who may change each value
```

## Create a build and follow it

```bash
mocactl sbx templates create --spec my-python.json --dry-run   # the checks needing only the inputs
mocactl sbx templates create --spec my-python.json             # prints: my-python b-<handle> queued
mocactl sbx templates follow my-python                         # exit 0 once registered
```

- **`--spec`** is a spec file, or a gate record whose `template` block is the spec. The id and
  image come from the spec.
- **`--profile P`** names a policy profile. **`--gate-record F`** sends a gate record byte for
  byte, for the gated profiles ([The image gate and its rules](../reference/image-gate.md)).
- **`--visibility private`** keeps a new template to yourself and admins. The default,
  `deployment`, lets every user of the deployment list it and create sandboxes from it.
- **`--dry-run`** creates nothing. It reads the policy and names the rule a create would fail.
  Only the server decides on gate-record trust, the registry and your quotas.
- **A create on an id you own is a new build of it.** The same inputs again return the build
  already made (`reused`); a changed spec, image or profile queues a new build. An id someone else
  owns is refused with its owner's name (`409 template_exists`), or as not found
  (`404 template_not_found`) when that template is private. `templates build ID --spec F` also
  makes a new build.
- **Several `--spec`** make one create each. When your `buildsQueued` quota is full, the next
  waits for a slot rather than failing.
- **`follow`** exits 0 once the build is `registered`, and 1 on `failed`, a cancel, `rejected` or
  `retired`, with the reason. `templates show ID` prints the template once, and
  `templates cancel ID --build B` withdraws a build not yet built.

Each build keeps its own spec, so builds of one template can differ in size.
`templates show ID` marks the **default build** (the one the `default` tag names) with `*`, and
gives its memory and vCPUs. `templates show ID --build B` shows one build.

## Use it

```bash
mocactl sbx templates activate my-python --wait     # until active, saying why it waits
mocactl sbx create --template my-python --seed      # the build's seed first, then a clean-tree check
mocactl sbx templates deactivate my-python --stop-now
```

- **`activate --wait`** prints why a start waits (its place in the host's start line, no slot,
  memory). It stops with exit 1 when the build's worker cannot start without someone acting; the
  message says why, and so does `mocactl sbx templates show` (for a memory file of the wrong size,
  in the build's row: `unavailable (memfile_mismatch)`)
  ([step 6 of the tutorial](template-from-image.md#6-activate-it-and-try-it)).
- **`create --template ID@BUILD`** pins one build.
- **`create --seed`** runs the build's seed as the sandbox's first command, then checks that
  `/workspace` is a clean git tree. A failure keeps the sandbox, for you to look at. The seeded
  tree becomes the sandbox's baseline, so `sbx pull` returns only what changed after the seed.
- **A seeded sandbox you changed needs `rm --force`.** If you ran something that wrote to
  `/workspace` (a test run's caches, a build), the sandbox holds changes not yet pulled, so a
  plain `rm` refuses it. Pull what you want, then `mocactl sbx rm --force <id>`.
- **`deactivate --stop-now`** skips the host's idle grace.

## Change it and retire it

```bash
mocactl sbx templates tag my-python default --build <build id>   # point new creates at another build
mocactl sbx templates edit my-python --visibility private        # or change its description
mocactl sbx templates retire my-python --wait                    # every build; --build B for one
```

- **A retire is refused while a build is in use** (`409 build_in_use`): a live sandbox runs on
  it, or an active Moca Harness session is pinned to it. Delete those first.
- **A retired build serves nothing.** A sandbox create naming it answers
  `410 template_retired`. A new `templates create` of your retired id queues a new build.
- **`retire --wait`** returns once no host holds the build. A host removes a build 10 minutes after
  its last sandbox ended.

## Waits and their exit codes

| Command                     | Default wait                                                 |
| --------------------------- | ------------------------------------------------------------ |
| `templates follow`          | 3600 s                                                       |
| `templates create` (queued) | 3600 s, waiting for a queue slot                             |
| `templates retire --wait`   | 900 s                                                        |
| `templates activate --wait` | at least 1800 s, longer for a build far back in a start line |

`--timeout S` sets another. Past it they exit **5**, and nothing is undone. Ctrl-C exits **130**:
a build already queued goes on, and a spec not yet posted is not posted.

## Record what a command did

`--record calls.ndjson` on any command that calls the API (except `token`, `login`, `logout` and
`credentials`) appends one JSON line per HTTP call: the command, the path, the status, both
bodies and their times. The file is created `0600`. Tokens and gate records are kept only as
their sha256, so a record can be shared. When you report a problem, your operator may ask for one.

For a template with egress, `mocactl sbx egress <sandbox>` lists the hosts the sandbox connected
to.

## Your memory allowance

The active builds of your templates are charged to your memory allowance, whoever uses them
([the model](../concepts/templates.md#your-memory-allowance)). `mocactl sbx quota` shows it, with
one line per build charged to it (the template, the first 12 hex of the build id, and its cost):

```text
memory         6400 of 16384 MiB (subject)
  my-python 3f2a9c1d0b7e 4224 MiB
  my-node 9e8d7c6b5a41 2176 MiB
```

`(subject)` means an admin set your allowance, `(default)` that it is the deployment's default,
and `(unset)` that none is set, so it reads as 0. With no `memory` line, no allowance applies on
your deployment. At `0 of 0 MiB` a create is refused `403 templates_not_enabled`: ask an admin.

**Free your allowance.** When an activation is refused `429 quota_exceeded` with
`quota: memory`, the answer lists the builds that hold it (`heldBy`). Another user's lease on
your template holds your allowance too, so release everyone's leases on a template you no longer
need:

```bash
mocactl sbx templates deactivate my-node --all              # every user's leases, not only yours
mocactl sbx templates deactivate my-node --all --stop-now   # and skip the host's idle grace
```

- The memory is freed once the worker stops: with `--stop-now` at the host's next poll, otherwise
  after its idle grace.
- **A live sandbox on the build keeps it charged**, whoever owns it. Its owner (or an admin) must
  delete it first (`mocactl sbx rm <sandbox>`).
- An older build can be the one charged while `templates list` shows the `default` build;
  `mocactl sbx quota` names each charged build.
- Only the template's owner or an admin may use `--all` (`403 forbidden` otherwise).

## If your template was stopped to make room

When a host is short of memory or worker slots, an idle worker of a personal template may be
stopped to make room for a system-wide one
([When memory is short](../concepts/templates.md#when-memory-is-short)). Your sandboxes keep their
workspaces, and your leases stay.

- `mocactl sbx templates list` shows the build `unavailable (preempted)`, and
  `templates activate --wait` says
  `unavailable: stopped to make room for a system-wide template; it starts again when there is room`.
- Commands such as `mocactl sbx run`, `put`, `push`, `pull`, `status`, `proc`, `mode` and `up`
  wait up to 10 minutes for the worker to start again, and say why on stderr:

  ```text
  sbx: template 'my-python' is unavailable: retry after the wait; waiting 30 s for the template's worker
  ```

  The command then runs once, and sees your workspace as you left it. Ctrl-C ends the wait. An
  agent's tool call through `mocactl sbx mcp` waits at most a minute. `mocactl sbx get` and
  `mocactl sbx env` run no command, so they never wait.

- To avoid it, ask an admin to make a template many people use system-wide.

## Ask an admin to make your template system-wide

A system-wide template is charged to nobody, is placed first when memory is short, and is never
stopped to make room. You stay its owner
([the model](../concepts/templates.md#system-wide-templates)). Before you ask, make it shareable:

1. Make it visible to the deployment:
   `mocactl sbx templates edit my-python --visibility deployment`. A template with a
   self-attested build stays private until an admin trusts its gate record.
2. Check that `mocactl sbx templates list` shows its `KIND` as `personal`.

Then ask an admin to promote it. Once it is promoted, `templates list` shows `system`,
`mocactl sbx quota` no longer lists its builds, and a new build of it is admitted even at an
allowance of 0. You keep every owner action but one: making it `private` is refused
`409 system_wide` until an admin demotes it.

## Pin a session to a build

A Moca Harness session (`mocactl run`, not a `mocactl sbx` sandbox) can name a template too, on a
deployment that serves both sessions and templates (the `combined` route profile, say). Name it
when the session is created, in the same forms a sandbox takes (`ID`, `ID:TAG` or `ID@BUILD`):

```bash
mocactl sbx templates activate my-python --wait
mocactl run "fix the failing test" --option sandboxTemplate=my-python@sha256:<64 hex>
```

- The reference resolves to one registered build, kept for the session's life: the session shows
  `sandboxTemplate`, `sandboxBuildId` and `templateManifestHash`. `--option` is ignored when
  resuming a session.
- Its turns run only on workers of that build. With none attached, a turn is refused
  `503 sandbox_unavailable`, which a retry can clear. On an inactive build, the session create
  answers `409 template_not_active`, so activate it first, as above.
- The harness runs the build's seed once in the session's workspace, before the first tool call.
  After every turn, the result's `workspace` holds the whole diff from the seed; a diff over 4 MiB
  by default is left out (`patchRefused: too_large`), never cut
  ([Sandboxes and tiers](../../harness/concepts/sandboxes-and-tiers.md#templates)).
- An active session pinned to a build blocks its retire (`409 build_in_use`): delete it when you
  are done (`mocactl sessions delete ID`).

All the flags: [`mocactl sbx` reference](../reference/cli-sbx.md). The REST routes, error codes,
rule ids and quotas: [Template API](../reference/templates-api.md).
