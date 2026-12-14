---
sidebar_position: 3
---

# Leaf envelope and result

> **Preview.** `POST /v1/runs` is implemented but not yet declared Stable; interfaces and limits may
> change. Known limits: [Session ids of prompt leaves](#session-ids-of-prompt-leaves).

A **leaf** is one unit of agent work an orchestrator dispatches ([glossary](../../glossary.md#leaf)).
This page specifies what you send to `POST /v1/runs` (the envelope) and what comes back (the
result). Inputs and the gate decision are **inline** in the request, the result is the **response
body**, and a copy is stored in Redis for polling. A leaf's tools still run in a sandbox with its own
filesystem.

## Request

`POST /v1/runs` with a JSON envelope of one of three kinds, chosen by `kind`:

| Kind                                  | Required fields                                   | Behavior                                                                                     |
| ------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Verdict (`kind` absent or `converge`) | `sessionId`, `item`                               | Produces a structured verdict with a `submit_verdict` tool; resumable; supports a human gate |
| `solve`                               | `sessionId`, `problemStatement`, `repoUrl`, `ref` | Works a problem in a fresh per-session workspace and returns a patch. Needs a sandbox pool   |
| `prompt`                              | `sessionId`, `prompt`                             | Leases a sandbox and runs the prompt as a turn on the session                                |

`item` is `{item_id: string, file: string, pattern: string, require_approval?: boolean}`.

Optional fields on any envelope: `decision`, `model`, `provider`, `workspaceRef`, `repoUrl`, `ref`,
`maxTurns` (verdict leaf only), `requireApproval` (prompt and solve leaves only — a verdict leaf asks
for its gate with `item.require_approval`), `tenant`, `configRef`, `problemStatement`, `prompt`,
`env_key`.

**`configRef`** names a [config bundle](../how-to/promote-claude-workflow.md) (`sha256:` plus 64 lowercase hex
characters). It applies to **prompt and solve leaves only**; a verdict leaf never reads it and runs without the
bundle's skills, with no warning. An **authenticated** `/runs` takes it from the credential exchange like
`/turn` does, and refuses an envelope value that disagrees with 400 `configRef_conflict`: a leaf and
a turn of one session share one bundle, so a session only ever names one. It must be
in the envelope only for an unauthenticated `/runs`, which has no exchange to ask.
At request time only a non-blank string is required (`null` counts as absent; a
blank or non-string value is 400 `configRef_invalid`); the digest format is checked when the bundle is
resolved, and a bad digest comes back as a 200 `failed` result with reason `error`, not a 400.

**`tenant`** is accepted only from unauthenticated callers: an authenticated `/runs` that sends it gets
400 `tenant_not_allowed`.

`workloadId` runs a synchronous prompt on that workload's frozen context (see
[Context Service and workloads](../how-to/workloads.md#runs)). An async run that names one, and any
run while workloads are off, returns 501 `workload_runs_unavailable`, unless the deployment requires
a token and none was sent (401 `token_required` first). `contextWritable: true` gives that run its
own writable copy of the context, discarded when the run ends. It must be a boolean (400
`context_writable_invalid`), and `true` needs a `workloadId` (400
`context_writable_requires_workload`); `false` is ignored.

`sessionId` is mapped to a safe internal id: a `tenant/` prefix if any, every character outside
`[A-Za-z0-9._-]` becomes `-`, and leading and trailing non-alphanumerics are trimmed.

An envelope without the inline fields (no `item`, `problemStatement` or `prompt`) is rejected with
400 `envelope_invalid`. The fields of the earlier file-based envelope (`inputsRef`, `resultRef`,
`doneMarkerRef`, `gateRef`, `decisionRef`) are ignored beside a valid inline shape. `workspaceRef` is
a path inside the leaf's sandbox.

### Session ids of prompt leaves

A prompt leaf's turn is opened under the **raw** `sessionId` (no tenant prefix, no sanitizing), while
its sandbox lease, promoted config and result record use the sanitized id. Verdict and solve leaves
use the sanitized id throughout. For a prompt leaf, use a `sessionId` that sanitizing does not
change (only `[A-Za-z0-9._-]`, starting and ending with a letter or digit), or treat the two as
different keys.

## Result

The 200 body is a `LeafResult`:

| `status`    | Other fields                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `done`      | `verdict: {item_id, verdict: "FLAGGED" or "CLEAR", reason}`                                                                            |
| `paused`    | `gateId` (number), `gate: {summary, proposed_action}`                                                                                  |
| `aborted`   |                                                                                                                                        |
| `solved`    | `patch`, `usage?`                                                                                                                      |
| `responded` | `text`, `usage?`                                                                                                                       |
| `failed`    | `reason`: `no_verdict`, `invalid_verdict`, `bad_inputs`, `error`, `saturated` or `owner_lost` (written only by the reaper); `message?` |

A `failed` result is returned as HTTP 200 on the sync path, not as a 4xx or 5xx, except `saturated`,
which becomes 503 with `Retry-After`. Every non-saturated outcome is stored at `leaf:result:<id>` with
a TTL of `LEAF_RESULT_TTL_SECONDS` (default 604800, seven days); the last write wins. `GET /v1/runs/status?sessionId=`
returns a **reduced view** of that record, not the whole result: no `message` on `failed` (the stored
record keeps none either), no `usage` on `solved` and `responded`, and `paused` repeats `gateId` at the top
level and inside `gate`. A session with no record yet, or none at all, answers `200 {status: "queued"}`,
and the lookup takes `tenant` as a query parameter (unauthenticated callers only).

## Idempotency and resume

- **Verdict leaf:** resumable. If a session exists, it is reopened from its checkpoint; if a verdict was
  already recorded it is returned without running the agent or leasing a sandbox. To retry, re-invoke
  the same `sessionId`.
- **Prompt leaf:** there is no fast path; re-invoking runs the prompt again as a new turn on the
  existing session.
- **Solve leaf:** reopens an existing session but re-prompts; the workspace is created fresh and cleaned
  up afterwards.

## The human gate

Any leaf kind can be gated. A verdict leaf asks with `item.require_approval`; a prompt or
solve leaf asks with `requireApproval: true` on its own envelope. The leaf is told to call
`request_approval` once and stop; on a verdict leaf `submit_verdict` is withheld until a decision
exists (the other two have nothing to withhold). The run then returns
`{status: "paused", gateId, gate: {summary, proposed_action}}` (also stored, and shown by
`/v1/runs/status` in its reduced view). There is no `awaiting_approval` status in the current code.

To resolve it, re-POST the **same envelope** to `/v1/runs` with an inline decision:

```json
{
  "sessionId": "run-1/item-1",
  "item": { "item_id": "a", "file": "x.py", "pattern": "p", "require_approval": true },
  "decision": { "gateId": 0, "action": "approve", "feedback": "ok" }
}
```

| Field      | Notes                                                      |
| ---------- | ---------------------------------------------------------- |
| `gateId`   | Non-negative integer, 0-based; must match the pending gate |
| `action`   | `approve`, `reject` or `abort`                             |
| `feedback` | Optional string                                            |

- A decision that is invalid is ignored, and the run stays paused. A decision for the wrong `gateId`
  also leaves it paused; repeating an already-recorded decision appends nothing.
- `abort` returns `{status: "aborted"}`. `approve` or `reject` continues the agent with a prompt that
  carries the decision.
- There is no harness-side timeout while paused on this route; the result record's TTL is the only
  bound.
- A prompt or solve envelope takes the same `decision` field, and the decision replaces the leaf's
  own prompt on the resumed run — the model already has that prompt in its session. `requireApproval`
  need not be repeated with it: an envelope carrying a `decision` gets `request_approval` registered
  either way, so a rejected leaf can do what its continuation invites and gate again.
- An ASYNC turn is not resolved by re-POSTing an envelope: the client holds no envelope. Answer it
  with `POST /v1/sessions/{id}/decision` ({`gateId`, `action`, `feedback`}), which copies the paused
  turn's envelope, appends the decision and 202s with a new turn id ([`openapi.yaml`](../../api/openapi.yaml)).
- An async turn may also carry a **deadline**. `gateDeadlineS` on the submission bounds how long its
  gate may stay unanswered, and `MOCA_GATE_DEADLINE_S` bounds it for the whole deployment (default
  `0`, never); both are ceilings, and the tightest in force wins — including the turn record's own
  TTL, since a gate whose record is gone can no longer be answered by anyone. When the deadline
  passes, the control plane decides the gate itself with the submission's `onTimeout`: `abort` by
  default, `reject` by request, and **never `approve`** — an expired gate is the absence of a yes,
  and a clock cannot consent. The resume it submits is an ordinary turn with its own id and
  `resumeOf`, so it shows up in the session's turn list exactly as a human decision's would.
- `/turn` has no gate: the tool is registered only when its caller asks for one.

### What survives an open gate

A gate can stay open for an hour, and the sandbox the leaf was using may be gone when the decision
lands. What that costs, and what it does not:

- **The gate and the conversation survive.** Both the request and the decision are **session
  entries** in Redis, which is also where the transcript lives. No gate state is held in the
  sandbox, so nothing about reclaiming one can lose a pending gate or a recorded decision.
- **A solve resume rebuilds its workspace.** The resume runs the ordinary dispatch path, which
  converges unconditionally: a missing or corrupt `/workspace/repo` is re-created from `repoUrl` and
  `ref`, and a leaf worktree that did survive is reused with the baseline it was first pinned to —
  so a patch captured after the gate still applies against the commit the turn started from.
- **A prompt leaf has no repo to rebuild.** There is no `repoUrl`, so if its sandbox was reclaimed
  while the gate was open, the resume runs in a fresh sandbox with an empty workspace. The
  conversation survives (it is session entries, like the gate); the files do not.
- **Uncommitted edits do not survive a move, on any kind.** A model's unstaged work lives in the
  leaf worktree, not in Redis. A resume that lands on a different sandbox re-creates that worktree at
  the pinned commit, so those edits are gone and the model continues from the transcript alone.

## Async and scheduled dispatch

This route is synchronous. A `/runs` request with `async: true` returns 400 `async_removed`, and the
field is not part of the envelope. Async dispatch goes through the **control plane** instead:
`POST /v1/sessions/{id}/turns` with `async: true`, authenticated and owner-scoped, which records a
turn and queues its id. The queue carries a turn id and nothing else (no envelope, no credential, no
bearer token), and the worker rebuilds the envelope from the record at dequeue. It needs
`SH_ASYNC_DRAIN` on the workers; see [Dispatch work from an orchestrator](../concepts/dispatch-archetypes.md#async-fan-out).

An async turn's result is written per turn and read back with `GET /v1/sessions/{id}/turns/{turnId}`.
`/v1/runs/status` never reports an async turn: it answers `queued` forever, or returns the session's
last synchronous result as if it were the answer.

Scheduled dispatch is not available. Known issue: [#536](https://github.com/rossoctl/moca/issues/536).
