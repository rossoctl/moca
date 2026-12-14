---
sidebar_position: 11
---

# Glossary

The terms Moca's docs use, with one meaning each. Where one word names several things, its entry
says which is which.

## Moca, Moca Sandbox and Moca Harness

**Moca** is the project. It has two products:

- **Moca Sandbox:** your coding agent stays on your machine, and each command it runs goes to a
  fresh microVM, through `mocactl sbx`. It is deployed as a [control plane](#control-plane) on the
  `sandbox` route profile, the [relay](#relay), Redis and KVM hosts running `microvm-worker`; see
  [Install Moca Sandbox](operate/sandbox-service/install.md).
- **Moca Harness:** Moca runs the agent itself. A [supervisor](#supervisor) hands each connection
  to a warm [worker](#worker), [sessions](#session) are durable in Redis and resume by id, and the
  agent's tools run in a harness [sandbox](#sandbox). You drive it over HTTP or with `mocactl`.

## session

The durable, owned, resumable unit of work in Moca Harness. Its id (`sessionId`) is the one identity
the harness relies on: the idempotency key for a leaf, what survives a process restart, and the key
of the ownership record that says whose it is. See [Sessions and turns](harness/concepts/sessions-and-turns.md).

## turn

One exchange within a session. `POST /v1/turn` runs a single interactive turn and can stream it, as
opposed to running a task to completion in one call (a [leaf](#leaf)). An **async turn** is one
submitted to the control plane's queue and run later by a worker.

## `run`

Not a Moca concept. Batch grouping (for example `"<run_id>/<item_id>"` composed into a `sessionId`)
is a naming convention the orchestrator owns; the harness treats the session id as opaque. The word
survives as an English verb and in the route names `POST /v1/runs`, its alias `POST /runs` and the
deprecated `POST /run-leaf`. If a grouping identity is ever needed inside the harness, it should be
named `parentSessionId`, not `runId`.

## leaf

One unit of agent work an orchestrator dispatches over `POST /v1/runs`: parameterized, run to
completion in a sandbox, returning a structured result. There are three kinds: a verdict leaf, a
`solve` leaf (returns a patch) and a `prompt` leaf (returns text). A leaf is addressed by a session
id like any other session; a leaf can dispatch a child leaf. See
[Leaf envelope and result](harness/reference/leaf-and-envelope.md). Contrast [turn](#turn).

## envelope

Two different things:

- **Leaf envelope:** the JSON body of `POST /v1/runs` that describes one leaf
  ([Leaf envelope and result](harness/reference/leaf-and-envelope.md)).
- **Size envelope:** in Moca Sandbox's template policy, the memory, CPU and workspace limits a
  [policy profile](#profile) allows a template
  ([The image gate and its rules](sandbox/reference/image-gate.md)).

## archetype

A dispatch pattern an orchestrator can use. **A** is async fan-out (many async turns submitted at
once and collected later; opt-in with `SH_ASYNC_DRAIN=1`). **B** is the human gate. **C** is
scheduled dispatch, which has no replacement yet. See
[Dispatch work from an orchestrator](harness/concepts/dispatch-archetypes.md).

## human gate

A pause point in a leaf: it stops with status `paused` and resumes or ends on an external approve,
reject or abort decision. Archetype B. There is no gate on `/turn`. Not the same as a
[gate record](#gate-record).

## gate record

In Moca Sandbox, a file that says a template's image environment works, sent with a template create
on a gated policy profile. See [The image gate and its rules](sandbox/reference/image-gate.md).

## brain and hands

The agent's reasoning and session logic (the _brain_: model calls, the conversation, tool selection)
run in a worker process; every tool or command runs in a separate sandbox (the _hands_). The agent
never runs tools in its own process. See [Brain and hands](harness/concepts/brain-and-hands.md).

## supervisor

Moca Harness's process manager. It accepts connections on a layer-4 listener, hands each accepted
socket to a worker, and never touches a response byte.

## worker

Three different processes:

- **Harness worker:** a process the supervisor forks that runs the agent loop and serves many
  sessions, with a bounded number of concurrent turns each (`SH_TURNS_PER_WORKER`).
- **Sandbox worker:** the `remote-worker` process inside a harness sandbox (or the `microvm-worker`
  on a KVM host) that dials out to the relay and runs each command.
- **Template worker:** in Moca Sandbox, the `microvm-worker` on a KVM host that serves one template
  build's sandboxes.

## sandbox

Two different things, and neither sees the other:

- **A harness sandbox:** where a Moca Harness session's tools run. Two [tiers](#tier-and-affinity)
  exist: a container, and a Firecracker microVM per command. It runs a sandbox worker that dials out
  to the relay, so it needs no inbound route.
- **A sandbox from `mocactl sbx`:** a workspace on Moca Sandbox, made from a
  [template](#template-build-and-tag), where a coding agent's commands run in isolated VMs. Its
  files persist in `/workspace` between commands.

The `mocactl sbx` commands neither see nor manage a harness sandbox.

## lease

Three different things:

- **Sandbox lease (Moca Harness):** a short-lived Redis entry a turn takes on a harness sandbox
  before using it, renewed while the turn runs and expiring after 60 seconds if its holder dies.
- **[Activation lease](#activation-lease) (Moca Sandbox):** keeps a template build's worker running
  on a host.
- **Lease mode (Moca Sandbox):** a [sandbox mode](#sandbox-mode) that keeps one sandbox's VM
  between its commands.

## activation lease

On a Moca Sandbox deployment with template host agents, a build's worker runs only while someone
holds an activation lease on it: `mocactl sbx templates activate` takes or renews one, and when the
last lease is released (`deactivate`) the worker drains and stops, after the host's idle grace. Not
the same as lease mode.

## sandbox mode

How a sandbox from `mocactl sbx` runs its commands: `per-exec` (the default, a fresh VM per
command), `lease` (the guest is kept between commands) or `lease+processes` (tracked processes
outlive a command too). The deployment decides which modes users may pick; see
[Keep a guest between commands](sandbox/how-to/lease-mode.md).

## relay

The sandbox relay bridges a worker's `Exec` calls to a sandbox's outbound `Attach` gRPC stream and
records connected sandboxes in Redis. Sandboxes attach to one port; callers use `SandboxExec` on a
separate listener.

## tier and affinity

A **tier** is an operator-defined class of harness sandbox (for example `container` and
`microvm`), advertised by a sandbox worker as the `moca.dev/tier` label and declared with
`SH_SANDBOX_TIERS` and `SH_SANDBOX_DEFAULT_TIER`. A session picks its tier once, at creation.
**Affinity** keeps a session on the sandbox that served its previous turn; if that sandbox is gone
longer than a grace period, the turn moves within the tier and reports a workspace reset. See
[Sandboxes and tiers](harness/concepts/sandboxes-and-tiers.md).

## control plane

The service that handles login, ownership and credentials, and exchanges a user's session token
for the credentials a turn needs. `mocactl` is its terminal client. One package serves three
**route profiles** (`SH_ROUTE_PROFILE`): `harness` (the default: sessions, credentials, config
bundles), `sandbox` (Moca Sandbox: sandboxes and templates) and `combined` (both in one process).

## profile

Three different things:

- **Route profile:** which routes a control plane serves (`SH_ROUTE_PROFILE`: `harness`, `sandbox`
  or `combined`); see [control plane](#control-plane).
- **Policy profile:** in Moca Sandbox, a named set of template rules (`base`, `general-self`,
  `benchmark-self`, `benchmark`) a template create must pass, named with `--profile` on
  `mocactl sbx templates create`.
- **`mocactl` profile:** a second login on one machine, with its own config and tokens
  (`mocactl --profile NAME`, or `MOCACTL_PROFILE`). Inside `mocactl sbx`, use the environment
  variable, because there `--profile` names a policy profile.

## harness

**Moca Harness** is the product (above). "The harness" also means the agent loop generically, and
`@moca/harness` is the turn-execution library the worker and the relay import. Names such as
`~/.serverless-harness`, `/etc/serverless-harness` and the `SH_*` variables keep the project's
historical prefix.

## handler

The HTTP request handler that serves `/v1/turn`, `/v1/runs` and the other data-plane routes. Every
deployment path serves the same handler.

## template, build and tag

A **template** is what a sandbox from `mocactl sbx` is made from (`mocactl sbx templates list` lists
them). A **build** is one immutable snapshot of a template; a new build does not change the
sandboxes made from an earlier one. A **tag** names a registered build (`ID:TAG`, or `ID@BUILD` for a
build itself); `default` is the tag used when none is given, and it cannot be removed. A harness
session can name a template too (`sandboxTemplate`). See
[Templates, builds and activation](sandbox/concepts/templates.md).

## memory allowance

In Moca Sandbox, the memory (in MiB, `memoryMib` in your quota) that the active builds of the
templates you own may hold at once, whoever uses them. An admin grants it; without one you cannot
make templates. See [Your memory allowance](sandbox/concepts/templates.md#your-memory-allowance).

## subject

The identity a login maps to, written `github:<numeric GitHub user id>` or `oidc:<provider sub>`.
`SH_ADMIN_SUBJECTS` and, on the sandbox and combined profiles, `SH_ALLOWED_SUBJECTS` take subjects;
a user who is not enrolled is told their own subject by `mocactl sbx login`. See
[Users, enrollment and roles](reference/users-and-roles.md).

## config bundle

A content-addressed archive built from a user's `.claude` skills and commands, the `CLAUDE.md` chain
and the memory index and files, that a session or leaf runs with, referenced by digest
(`configRef: sha256:…`). Built and credential-scanned on your machine; see
[Promote a Claude Code workflow](harness/how-to/promote-claude-workflow.md).

## workload

In Moca Harness, a user's private environment for delegated tasks: the context they work from and,
optionally, sandboxes of its own. See [Context Service and workloads](harness/how-to/workloads.md).

## Context Service

A separate service ([rossoctl/context-service](https://github.com/rossoctl/context-service)) that
stores a workload's files as a Context, freezes revisions, and can capture and restore an agent
harness's native state. `contextctl` is its client.
