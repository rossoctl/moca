---
title: Moca Harness glossary
description: The terms the Moca Harness docs use, with one meaning each, and how they differ from the Moca Sandbox terms of the same name.
sidebar_position: 4
---

# Moca Harness glossary

The terms the Moca Harness docs use, with one meaning each. Terms Moca Harness shares with Moca
Sandbox (template, subject, relay, policy profile and the rest) are in the
[Glossary](../glossary.md). Where one word names several things, its entry here says which is
which.

## Moca Harness

**Moca** is the project. It has two products:

- **Moca Sandbox:** your coding agent stays on your machine, and each command it runs goes to a
  fresh microVM, through `mocactl sbx`. See the [Glossary](../glossary.md#moca-and-moca-sandbox).
- **Moca Harness:** Moca runs the agent itself. A [supervisor](#supervisor) hands each connection
  to a warm [worker](#worker), [sessions](#session) are durable in Redis and resume by id, and the
  agent's tools run in a harness [sandbox](#sandbox). You drive it over HTTP or with `mocactl`.

## session

The durable, owned, resumable unit of work in Moca Harness. Its id (`sessionId`) is the one identity
the harness relies on: the idempotency key for a leaf, what survives a process restart, and the key
of the ownership record that says whose it is. See [Sessions and turns](concepts/sessions-and-turns.md).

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
[Leaf envelope and result](reference/leaf-and-envelope.md). Contrast [turn](#turn).

## envelope

Two different things:

- **Leaf envelope:** the JSON body of `POST /v1/runs` that describes one leaf
  ([Leaf envelope and result](reference/leaf-and-envelope.md)).
- **Size envelope:** in Moca Sandbox's template policy, the memory, CPU and workspace limits a
  policy profile allows a template ([size envelope](../glossary.md#size-envelope)).

## archetype

A dispatch pattern an orchestrator can use. **A** is async fan-out (many async turns submitted at
once and collected later; opt-in with `SH_ASYNC_DRAIN=1`). **B** is the human gate. **C** is
scheduled dispatch, which has no replacement yet. See
[Dispatch work from an orchestrator](concepts/dispatch-archetypes.md).

## human gate

A pause point in a leaf: it stops with status `paused` and resumes or ends on an external approve,
reject or abort decision. Archetype B. There is no gate on `/turn`. Not the same as a
[gate record](../glossary.md#gate-record).

## brain and hands

The agent's reasoning and session logic (the _brain_: model calls, the conversation, tool selection)
run in a worker process; every tool or command runs in a separate sandbox (the _hands_). The agent
never runs tools in its own process. See [Brain and hands](concepts/brain-and-hands.md).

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
  build's sandboxes ([worker](../glossary.md#worker)).

## sandbox

Two different things, and neither sees the other:

- **A harness sandbox:** where a Moca Harness session's tools run. Two [tiers](#tier-and-affinity)
  exist: a container, and a Firecracker microVM per command. It runs a sandbox worker that dials out
  to the relay, so it needs no inbound route.
- **A sandbox from `mocactl sbx`:** a workspace on Moca Sandbox, made from a template, where a coding
  agent's commands run in isolated VMs ([sandbox](../glossary.md#sandbox)). Its files persist in
  `/workspace` between commands.

The `mocactl sbx` commands neither see nor manage a harness sandbox.

## lease

Three different things:

- **Sandbox lease (Moca Harness):** a short-lived Redis entry a turn takes on a harness sandbox
  before using it, renewed while the turn runs and expiring after 60 seconds if its holder dies.
- **[Activation lease](../glossary.md#activation-lease) (Moca Sandbox):** keeps a template build's
  worker running on a host.
- **Lease mode (Moca Sandbox):** a [sandbox mode](../glossary.md#sandbox-mode) that keeps one
  sandbox's VM between its commands.

## relay

The sandbox relay bridges a harness worker's `Exec` calls to a sandbox's outbound `Attach` gRPC
stream and records connected sandboxes in Redis. Sandboxes attach to one port; callers use
`SandboxExec` on a separate listener. See also [relay](../glossary.md#relay).

## tier and affinity

A **tier** is an operator-defined class of harness sandbox (for example `container` and
`microvm`), advertised by a sandbox worker as the `moca.dev/tier` label and declared with
`SH_SANDBOX_TIERS` and `SH_SANDBOX_DEFAULT_TIER`. A session picks its tier once, at creation.
**Affinity** keeps a session on the sandbox that served its previous turn; if that sandbox is gone
longer than a grace period, the turn moves within the tier and reports a workspace reset. See
[Sandboxes and tiers](concepts/sandboxes-and-tiers.md).

## control plane

The service that handles login, ownership and credentials, and exchanges a user's session token
for the credentials a turn needs. `mocactl` is its terminal client. One package serves three
**route profiles** (`SH_ROUTE_PROFILE`): `harness` (the default: sessions, credentials, config
bundles), `sandbox` (Moca Sandbox: sandboxes and templates) and `combined` (both in one process).

## route profile

Which routes a control plane serves (`SH_ROUTE_PROFILE`: `harness`, `sandbox` or `combined`); see
[control plane](#control-plane). The other meanings of "profile" are in the
[Glossary](../glossary.md#profile).

## harness

**Moca Harness** is the product (above). "The harness" also means the agent loop generically, and
`@moca/harness` is the turn-execution library the worker and the relay import. Names such as
`~/.serverless-harness`, `/etc/serverless-harness` and the `SH_*` variables keep the project's
historical prefix.

## handler

The HTTP request handler that serves `/v1/turn`, `/v1/runs` and the other data-plane routes. Every
deployment path serves the same handler.

## template

A Moca Sandbox template ([template, build and tag](../glossary.md#template-build-and-tag)). A
harness session can name a template too (`sandboxTemplate`).

## subject

The identity a login maps to ([subject](../glossary.md#subject)). `SH_ADMIN_SUBJECTS` takes
subjects on every route profile; `SH_ALLOWED_SUBJECTS` takes them on the sandbox and combined
profiles. See [Users and roles on Moca Harness](reference/users-and-roles.md).

## config bundle

A content-addressed archive built from a user's `.claude` skills and commands, the `CLAUDE.md` chain
and the memory index and files, that a session or leaf runs with, referenced by digest
(`configRef: sha256:…`). Built and credential-scanned on your machine; see
[Promote a Claude Code workflow](how-to/promote-claude-workflow.md).

## workload

In Moca Harness, a user's private environment for delegated tasks: the context they work from and,
optionally, sandboxes of its own. See [Context Service and workloads](how-to/workloads.md).

## Context Service

A separate service ([rossoctl/context-service](https://github.com/rossoctl/context-service)) that
stores a workload's files as a Context, freezes revisions, and can capture and restore an agent
harness's native state. `contextctl` is its client.
