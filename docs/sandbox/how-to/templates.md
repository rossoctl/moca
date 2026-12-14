---
sidebar_position: 7
---

# Make your own templates

> **Preview.** The sandbox service is implemented, but not yet declared Stable; interfaces and
> limits may change.

New to templates? [Make a template from a container image](template-from-image.md) walks through a
first one, step by step; this page is the reference for every command.

A template is the image a sandbox's VM boots: its tools, and its seed (what fills `/workspace`).
Beyond the ones your operator provides, you can make your own from an image pinned by digest
(`repository@sha256:<64 hex>`) and a spec (`moca-sbx-template-spec/1`; samples in
[the onboarding examples](../../../deploy/sbx/template-onboarding/examples)). A policy, not a person,
admits or refuses each create; the rules it names are in
[the gating rules](../../../deploy/sbx/template-onboarding/governance/GATING-RULES.md), and the gate
record a gated profile needs, with the fix for each of its rules, in
[The image gate and its rules](../reference/image-gate.md). Every command
below takes `--json` (the API's answer, never a token).

**What you may do.** `mocactl sbx quota` shows your template quotas and use, your memory allowance
([below](#your-memory-allowance)), and your live-sandbox cap; `mocactl sbx policy` the profiles a create can name, as a table of each one's size envelope,
egress, gate record and rules (each rule explained beneath it), and the registries an image may
come from (`--verbose` adds the policy's digest); `mocactl sbx hosts` each KVM host's active slots,
start line and memory. `mocactl sbx settings` puts what applies to you in one table: those
quotas, the limits your sandboxes are created under (the modes you may pick, the longest idle
timeout, cache-drop delay and lifetime, the live-sandbox cap), the registries an image may come
from and the profiles, marking the one a create without `--profile` uses, each with where it comes
from and who may change it (an admin with the command, or your operator).

**Create, and follow the build:**

```bash
mocactl sbx templates create --spec my-python.json --dry-run   # the checks needing only the inputs
mocactl sbx templates create --spec my-python.json             # prints: my-python b-<handle> queued
mocactl sbx templates follow my-python                         # exit 0 once registered
```

- `--spec` is a spec file or a gate record (whose `template` block is the spec); the id and image
  are the spec's own (`--id`, `--image` must equal them). `--profile P` names a policy profile,
  `--gate-record F` sends its gate record byte for byte (the `benchmark` profile needs one; at most
  1 MiB, with one `--spec`),
  `--visibility private` keeps a new template to yourself and admins; the default, `deployment`,
  lets every user of this deployment list it and create sandboxes from it (`templates show` says
  which).
- `--dry-run` creates nothing: it reads the policy (`mocactl sbx policy`, so it needs your login
  and the control plane, exit 3 or 4 without them) and names the policy rule a create would fail
  (`M7.id`, `M1`, `X10`, …). Whether the policy trusts a gate record, whether the image's registry
  is allowed, and your quotas, only the server decides: its answer is still the decision.
- Several `--spec` make one create each. When your `buildsQueued` quota is full, the next waits for
  a slot ("N waiting for a queue slot") rather than failing, up to `--timeout` (default 3600 s).
  Ctrl-C stops it with exit 130: the specs not yet posted are not posted.
- A create on an id already yours is a new build of it. The same create again (same image, spec,
  profile and gate record) answers the build it already made (`reused`), not a second one; a
  changed spec, image or profile queues a new build. An id another user owns is refused with
  its owner's name (`409 template_exists`), or as not found (`404 template_not_found`) when that
  template is private.
- `follow` polls until the build is `registered` (exit 0), or `failed`, cancelled, `rejected` or
  `retired` (exit 1, with its reason). `templates show ID` prints it once;
  `templates cancel ID --build B` withdraws one not yet built. `templates build ID --spec F` is a
  new build of your template.
- Each build keeps its own spec, so builds of one template can differ in size.
  `mocactl sbx create --template ID` starts the **default build**, the one the template's `default`
  tag names, while it is registered (retiring a template's last registered build leaves the tag on
  it, and create refuses it until a new build registers; the note under `templates show`'s table
  says so). `templates show ID` marks it `*` in its builds table and gives its guest memory and
  vCPUs (`memory`, `vcpus`), or `-` when no default build's size is known: there is no default
  build, its spec records no size (a build the deployment declared), or the builds list leaves it
  out (then a line under the table names it). `templates show ID --build B` shows one build's row,
  with no `*`; its TAGS column says `default` when it is the default. `--json` gives every build's
  `spec`.

**Use it:**

```bash
mocactl sbx templates activate my-python --wait     # until active, saying why it waits
mocactl sbx create --template my-python --seed      # the build's seed first, then a clean-tree check
mocactl sbx templates deactivate my-python --stop-now
```

`activate --wait` prints why a start waits (queued at position N, no slot, memory); a refusal other
than a full slot fails at once. On a deployment with template auto-install, a registered build's
worker is installed by its host the first time a lease wants it, with no operator step: the wait
reads `activating` meanwhile, and keeps waiting when the install failed, since the host tries again
every 5 minutes (tell an admin if it persists). It stops with exit 1 when the build's worker failed
to start, which only an operator can fix; when every host holding it reports a memory file of the
wrong size, which a new build fixes (retire this build with `templates retire ID --build B --wait`,
then create it again; a create with the same image and spec while this build is registered answers
this build, and one sent before the retire has finished is refused `T.unique`); or when it is not
installed on its host: on a deployment without auto-install, where an operator installs each build's
worker, or for a build registered before the deployment turned auto-install on, whose worker its
host never installs. For that one, retire the old build (`templates retire ID --build B`), then
create it again with the same spec, or change the spec or image; or an operator installs its worker.
For the worker that failed to start or is not installed, `mocactl sbx templates show` says which, in
a sentence (`why`); for the memory file, its build row reads `unavailable (memfile_mismatch)`.
`create --template ID@BUILD` pins one build. `create --seed` runs the build's seed as the sandbox's
first command, then checks that `/workspace` is a clean git tree; a failure keeps the sandbox, for
you to look at. The seeded tree becomes the sandbox's baseline, so `sbx pull` returns only what
changed after the seed, and `sbx rm` deletes an unchanged seeded sandbox with no `--force`.
**A probe sandbox you then changed needs `sbx rm --force`:** a sandbox created with `--seed` to try
a template, in which you ran something that wrote to `/workspace` (a test run's caches, a build),
has changes not yet pulled, so a plain `rm` refuses it. Pull what you want to keep, then
`mocactl sbx rm --force <id>`. `deactivate --stop-now` skips the host's idle grace.

**Change and retire it:** `mocactl sbx templates tag ID default --build B` points new creates at
another build; `templates edit ID` changes its description and visibility. `mocactl sbx templates
retire my-python --wait` returns once no host holds it; `--build B` retires one build. A retire is
refused while a live sandbox runs on the build, or an active Moca Pi session is pinned to it
(`409 build_in_use`): delete those first. A sandbox create naming a retired build answers
`410 template_retired`. A `templates create` of your own retired id is not refused: it queues a
new build of it.

**Waits and their exit.** `follow` waits up to 3600 s, `retire --wait` 900 s (past the 600 s a
host keeps shipping an ended sandbox's egress before it removes the build, plus a few host polls);
`activate --wait` at least 1800 s, more for a build queued behind its host's start limit:
(position ÷ starts at once, rounded up, plus 1) × the host's measured start time × 1.25, read at
the first poll, and at most 4 h. `--timeout S` sets another. Past it they exit **5**; nothing is undone.

**What your sandbox reached.** For a template with egress, `mocactl sbx egress <sandbox>` lists the
hosts the sandbox connected to, from the KVM host's egress proxy, and the sandbox's end record names
the log's digest.

**A record of every call.** `--record calls.ndjson` on these commands (and every other command that
calls the API, but `token`, `login`, `logout` and `credentials`) appends one JSON line per HTTP
attempt: the command, the path, the status, both bodies and their times. The file is created `0600`.
Tokens and gate records are kept only as their sha256, and hosts and build-log text only as their
length, so a record can be shared. `mocactl run "prompt" --record F` writes the same record for a
Moca Pi session's calls ([CLI reference](../../harness/reference/cli-mocactl.md)). When you report a
problem, your operator may ask you to rerun the command with `--record` and send the file
([the runbook](../../operate/sandbox-service/runbook.md#reproducing-a-members-issue) says what they collect
besides it).

**For admins.** `mocactl sbx admin subjects enroll|unenroll|grant|revoke` reads the current value
first and prints `old -> new` and the record written; if the value changed between that read and
the write (another admin at the same time), it says so and exits 1: check it and write again.
`mocactl sbx templates quota TARGET …` sets a subject's template quotas (one flag is enough, e.g.
`--memory-mib 8192`), and `templates transfer ID SUBJECT` hands a template to another owner.
`templates promote ID [--demote]` makes a template system-wide or personal again
([below](#ask-an-admin-to-make-your-template-system-wide)), and `templates owners [--enable]` lists
who owns templates and the allowance each needs
([the runbook](../../operate/sandbox-service/offer-templates.md#system-wide-templates)).

## Your memory allowance

Making templates needs a memory allowance, which an admin gives you. The active builds of your
templates are charged to it, whoever uses them
([the model](../concepts/templates.md#your-memory-allowance)). `mocactl sbx quota` shows it, with
one line per build charged to it (the template, the build id's first 12 hex, and its cost):

```text
memory         6400 of 16384 MiB (subject)
  my-python 3f2a9c1d0b7e 4224 MiB
  my-node 9e8d7c6b5a41 2176 MiB
```

`(subject)` means an admin set your allowance, `(default)` that it is the deployment's default,
and `(unset)` that none is set, so it reads as 0. With no memory line, no allowance applies on this
deployment, and your `active` quota bounds your activations as before. At `0 of 0 MiB` a create is
refused `403 templates_not_enabled`: ask an admin.

**Free your allowance.** When an activation is refused `429 quota_exceeded` with `quota: memory`,
the answer lists the builds that hold it (`heldBy`). Another user's lease on your template holds
your allowance too, so release everyone's leases on a template you no longer need:

```bash
mocactl sbx templates deactivate my-node --all              # every subject's leases, not only yours
mocactl sbx templates deactivate my-node --all --stop-now   # and skip the host's idle grace
```

A build stays charged while its worker runs, so after the release it frees its memory once its
worker stops: with `--stop-now` at the host's next poll, else after the host's idle grace. **A live
sandbox on the build keeps it charged**, whoever owns the sandbox: its owner (or an admin) must
delete it first (`mocactl sbx rm <sandbox>`), then release the leases. A template can have more
than one charged build, and `templates list` shows the readiness of the one `default` names, not
the older build that holds memory: `mocactl sbx quota` names each charged build (template, build
id, cost). Only the template's owner or an admin may use `--all` (`403 forbidden` otherwise).

## If your template was stopped to make room

When a host is short of memory or of worker slots, an idle worker of a personal template may be
stopped to make room for a system-wide one
([When memory is short](../concepts/templates.md#when-memory-is-short)). It is stopped only while
it runs no command and holds no lease-mode VM, and your sandboxes on it keep their workspaces.

- **`mocactl sbx templates list`** shows the build `unavailable (preempted)`, and
  `templates activate --wait` says
  `unavailable: stopped to make room for a system-wide template; it starts again when there is room`
  while it waits (`readinessReason: preempted` in the API). Your leases stay. The worker starts again, on any
  host that holds the build, as soon as there is room.
- **Your next command waits.** `mocactl sbx run`, `exec` and `up` wait for the worker to start
  again, for up to 10 minutes, and say why on stderr:

  ```text
  sbx: template 'my-python' is unavailable: retry after the wait; waiting 30 s for the template's worker
  ```

  The command then runs once, and sees your workspace as you left it. Ctrl-C ends the wait. An
  agent's tool call through `mocactl sbx mcp` waits at most a minute, then reports the refusal.
  `mocactl sbx get` and `mocactl sbx env` run no command: they never wait, and never start the
  worker.

- **To avoid it**, ask an admin to make a template many people use system-wide
  ([below](#ask-an-admin-to-make-your-template-system-wide)): system-wide templates are placed
  first, and never stopped to make room.

## Ask an admin to make your template system-wide

A template everyone uses need not be charged to you. An admin can promote it to system-wide: its
builds, later ones included, are then charged to nobody, and you stay its owner
([the model](../concepts/templates.md#system-wide-templates)). Before you ask, make it shareable:

1. Make it deployment-visible: `mocactl sbx templates edit my-python --visibility deployment`. A
   template with a self-attested build stays private until an admin trusts its gate record.
2. Check it: `mocactl sbx templates list` shows its `KIND` as `personal`.

Then ask an admin to run:

```bash
mocactl sbx templates promote my-python            # prints: my-python: system-wide
mocactl sbx templates promote my-python --demote   # personal again
```

A promotion of a template that is still private, or that has a self-attested build, is refused
`409 not_shareable`. Running it again changes nothing and prints `(no change)`. Once it is
promoted, `templates list` shows `system`, `mocactl sbx quota` no longer lists its builds, and a new
build of it is admitted even at an allowance of 0. You keep every owner action but one: making it
`private` is refused `409 system_wide` until an admin demotes it.

## Pin a session to a build

A Moca Pi session (`mocactl run`, not a `mocactl sbx` sandbox) can name a template too, on a
deployment whose control plane serves sessions and keeps a template store, such as one on the
`combined` route profile. Name it once, when the session is created, in the same forms a sandbox
takes (`ID`, `ID:TAG` or `ID@BUILD`):

```bash
mocactl sbx templates activate my-python --wait
mocactl run "fix the failing test" --option sandboxTemplate=my-python@sha256:<64 hex>
```

- The reference resolves to one registered build at creation, kept for the session's life: the
  session shows `sandboxTemplate`, `sandboxBuildId` and `templateManifestHash`. `mocactl` sends a
  value its list does not show as given, and the control plane judges it (`400 unknown_template`).
  `--option` is ignored when resuming a session.
- Its turns run only on workers of that build. With none attached, a turn is refused
  `503 sandbox_unavailable`, which a retry can clear. On an inactive build, the session create answers
  `409 template_not_active`, and on the `combined` profile it starts the activation only for a
  subject enrolled for sandboxes (`403 not_enrolled` otherwise), so activate it first, as above.
- The harness runs the build's own seed once in the session's workspace, before the first tool
  call; the turn's `sandbox.seed` says `{source: build, buildId}`. After every turn, the
  result's `workspace` holds the whole diff from the seed's baseline commit; a diff over
  `SH_TURN_PATCH_MAX_BYTES` (4 MiB by default) is left out, `patchRefused: too_large`, never cut
  ([Sandboxes and tiers](../../harness/concepts/sandboxes-and-tiers.md#templates)).
- An active session pinned to a build blocks its retire (`409 build_in_use`): delete it when you
  are done (`mocactl sessions delete ID`).

## From your own code

A client that calls the REST API directly sees the same templates, builds and leases. Every route,
error code, policy rule id and quota is in the [Template API](../reference/templates-api.md), and
what each build status and readiness means is in
[Templates, builds and activation](../concepts/templates.md).

All the flags: [`mocactl sbx` reference](../reference/cli-sbx.md).
