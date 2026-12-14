---
sidebar_position: 6
sidebar_label: Dispatch work
---

# Dispatch work from an orchestrator

> **Preview.** Dispatch from an orchestrator is implemented but not yet declared Stable; interfaces
> and limits may change. Known limits: [Limits](#limits).

An orchestrator is any program that hands Moca Harness whole tasks: a pipeline, a script, or a coding
agent with `mocactl spawn`. This page shows the three ways to dispatch work, what each needs, and
how to collect the results.

| Pattern                         | What it does                                                 | Status                                                                          |
| ------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **One task, run to completion** | `POST /v1/runs` runs one leaf and returns its result         | Works                                                                           |
| **Human gate**                  | A leaf pauses for an external verdict, then resumes or stops | Works                                                                           |
| **Async fan-out**               | Submit many async turns, then collect each result later      | Works, opt-in: `SH_ASYNC_DRAIN=1` on the workers                                |
| **Scheduled**                   | A timer submits async work                                   | Not available. Known issue: [#536](https://github.com/rossoctl/moca/issues/536) |

Interactive turns (`POST /v1/turn`) work everywhere too; see the [HTTP API](../reference/http-api.md).
The glossary calls these patterns [archetypes](../../glossary.md#archetype): A is async fan-out, B
the human gate, C scheduled dispatch.

## What every pattern relies on

- **Run to completion:** `POST /v1/runs` with a leaf envelope (a verdict, a `solve` or a `prompt`
  leaf) returns the result in the response body, and stores it for polling at `GET /v1/runs/status`.
  See [Leaf envelope and result](../reference/leaf-and-envelope.md). A failed leaf is a 200 with
  `status: "failed"`, so check the status field, not only the HTTP code.
- **Retry:** re-send the same `sessionId`. A verdict leaf returns its recorded verdict; the other
  kinds run again.
- **Back-pressure:** a 503 with `Retry-After` means no sandbox is available right now (the pool is
  saturated, or the session's sandbox is busy or briefly absent). A 429 from the supervisor means no
  worker has a free slot. Retry after the delay. A detachable turn can also return 503
  `redis_unavailable`. What to do about each code is in [Build a client](../../api/client-guide.md#when-to-retry).

## The human gate

A verdict leaf marked `require_approval`, or a prompt or solve leaf sent with `requireApproval: true`,
stops and returns `status: "paused"` with a `gateId` and the proposed action. The orchestrator (or a
person behind it) re-sends the same envelope with an inline `decision` of `approve`, `reject` or
`abort`. Nothing is held in memory while paused: the state is the session log in Redis, and there is
no harness-side timeout. There is no gate on `/turn`. The details, including deadlines for async
gates, are in [The human gate](../reference/leaf-and-envelope.md#the-human-gate).

## Async fan-out

An async turn is queued on the control plane and run later by a worker. Use it to dispatch many
tasks at once without holding a connection open for each.

### 1. Turn the drain on

Set `SH_ASYNC_DRAIN=1` on each worker process. It is off by default. It needs `SH_CONTROL_PLANE_URL`
and `SH_EXCHANGE_TOKEN`, which a deployment with the control plane already sets. If either is
missing, the worker logs one line and leaves the drain off; the boot does not fail.

| Deployment                                                                     | Where to set it               |
| ------------------------------------------------------------------------------ | ----------------------------- |
| [Single VM](../../operate/harness/single-vm-operations.md#turn-on-async-turns) | `supervisor.env`              |
| [Docker Compose](../../operate/harness/compose.md)                             | `.env`                        |
| [Kubernetes and OpenShift](../../operate/harness/kubernetes.md)                | the `moca-settings` ConfigMap |

The drain runs inside the ordinary turn workers and shares their admission budget with interactive
turns. A worker runs **one** queued leaf at a time and claims it only while its total in-flight count
(async plus interactive) is below `SH_TURNS_PER_WORKER`. So fan-out width is one leaf per worker
process (`SH_WORKERS` × replicas), sized ahead of the load. Nothing scales it automatically. Queue
depth is reported as metrics (`async_queue_depth`, `async_oldest_age_ms`), not used for scaling.

Under `MOCA_TENANCY=multi`, a worker gets short-lived grants at dequeue instead of a model key, and
spends the inference grant at the control plane's inference listener. The control plane then needs
`MOCA_GRANT_SIGNING_KEY` and `MOCA_INFERENCE_ADDR`, plus `MOCA_INFERENCE_URL` when the bind address
is a wildcard; it refuses to boot without them. Inference is isolated this way, but sandbox egress
is not yet: nothing redeems the sandbox grant.

### 2. Submit

Send `POST /v1/sessions/{id}/turns` with `async: true`, authenticated with your API token. It answers
`202 {sessionId, turnId}`. Over your fan-out quota it answers 429 `async_quota_exhausted`.

**N tasks are N sessions**, one async turn each. `idempotencyKey` defaults to the session id, so a
second async turn on a session whose first is still running is deduplicated onto the first rather
than queued. Distinct `idempotencyKey`s do queue several turns on one session, and then their order
is yours to manage. There is no batch resource: submit in a loop.

From a terminal, `mocactl spawn --async` does this for you ([Use mocactl](../how-to/use-mocactl.md#headless)).

### 3. Collect

Poll `GET /v1/sessions/{id}/turns/{turnId}` for `state` and `attempts`, and for the result once the
turn is terminal. The record's state is the source of truth: a result written by a worker that then
died is withheld until the reaper has ruled on it. Do **not** poll `GET /v1/runs/status` for an async
turn: it never reports one, and either answers `{"status":"queued"}` forever or returns the
session's last synchronous result, which looks like a real answer.

- **Cancel:** `DELETE` the same path. A `queued` turn answers `cancelled` and never starts. A
  `running` one answers `202 {state: "running", cancelRequested: true}`, and the worker stops it
  within about ten seconds and finalizes it `cancelled`. Poll for the terminal state either way; a
  leaf that finishes first stays finished. An already-terminal turn is refused with 409
  `turn_not_cancellable`.
- **Caps:** a turn's own `caps: {tokens, wallClock}` bound it. A turn that runs past either ends
  `failed` with `result.reason: "budget"`. `caps.tokens` can only narrow the deployment's
  `SH_BUDGET_TOKENS`, never raise it. `caps.costUsd` is refused at submission.
- **Retention:** a result is kept for `LEAF_RESULT_TTL_SECONDS` (seven days by default), and the
  finished turn's record an hour longer, so the record outlives the result it points at.

Delivery is at least once: a reaper reclaims entries from workers that died, failed entries are
retried by class, and entries that keep failing are dead-lettered.

### Who can submit

Only the authenticated, owner-scoped route above. The data plane's `POST /runs` with `async: true`
is permanently removed and answers 400 `async_removed`. A controller with no interactive user behind
it logs in with a service-account identity like any other caller.

## Limits

- Scheduled dispatch has no replacement yet. Known issue: [#536](https://github.com/rossoctl/moca/issues/536).
- Nothing autoscales async capacity; raise `replicas` or `SH_WORKERS` by hand. On Kubernetes, see
  [async fan-out on Kubernetes](../../operate/harness/kubernetes-options.md#async-fan-out-sh_async_drain).
- Under `multi`, an async turn gets inference isolation, not egress isolation.
- `turn_exp` is anchored at the dequeue and clamped to `caps.wallClock`; under `multi` it also bounds
  how long the turn's grants are usable.

**See also.** [Async fan-out explainer](pathname://../../explainers/async-fan-out.html): a step-through
diagram of the drain loop.
