---
sidebar_position: 2
---

# HTTP API guide

> **Preview.** The Moca Harness HTTP API is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Not in the OpenAPI files](#not-in-the-openapi-files).

This page explains how the two Moca Harness APIs fit together, and the behaviour a client needs
that the machine-readable contracts do not spell out. The contracts are
[`openapi.yaml`](../../api/openapi.yaml) (control plane) and
[`harness-openapi.yaml`](../../api/harness-openapi.yaml) (data plane). Workload routes are in
[Context Service and workloads](../how-to/workloads.md#routes).

What to do about each error code, and when to retry, is in [Build a client](../../api/client-guide.md).

## Two APIs

| API                  | Who calls it                    | Found via                                               | What it does                                                |
| -------------------- | ------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------- |
| Control plane        | Users, `mocactl`                | Its own URL (`SH_CONTROL_PLANE_URL` for `mocactl`)      | Login, sessions, credentials, config bundles, token minting |
| Data plane (harness) | Clients holding a session token | `GET /v1/discovery` on the control plane (`harnessUrl`) | Turns, leaf runs, attach, cancel                            |

A client logs in, creates a session (`POST /v1/sessions` returns `{sessionId, token, expiresAt}`), and
sends turns to the harness with that **session token**. A session token has scope `turn:write`, a
5-minute default TTL (`SH_SESSION_TOKEN_TTL_SECONDS`), and is bound to one session;
`POST /v1/sessions/{id}/token` mints a new one. API tokens (scope `api`, 15-minute default TTL via
`SH_API_TOKEN_TTL_SECONDS`, refreshable) are for the control plane and the harness's `/workloads/*` routes;
they are never accepted on `/turn`.

The same handler runs on every deployment path (VM, Kubernetes, Compose), so the data-plane
routes below are identical on all of them.

## Authentication on the data plane

Send `Authorization: Bearer <session token>`. The token is an Ed25519 JWT checked against
`SH_SESSION_TOKEN_PUBLIC_KEYS`.

- **No token:** 401 `token_required` when `SH_REQUIRE_AUTH=true`; otherwise the call is anonymous and
  uses the deployment's ambient model credential (the Compose default).
- **A present but bad token** is refused in either mode (`token_invalid`, `token_expired`).
- A token for one session cannot drive another: a `sessionId` in the body that differs from the
  token's session gives 400 `session_mismatch`; an `X-SH-Subject` that differs from the token's
  subject gives 400 `subject_conflict`.
- For authenticated turns the harness exchanges the token with the control plane for the user's
  inference credential, the config bundle (`configRef`) and the sandbox tier. On `/turn` these always
  come from the control plane, never from the request. An authenticated `/v1/runs` takes `configRef`
  from the exchange too, and refuses an envelope value that disagrees with 400 `configRef_conflict`:
  a leaf and a turn of one session share one bundle, so a session only ever names one. Only an _unauthenticated_ `/v1/runs` reads it from the envelope (see
  [Leaf envelope and result](leaf-and-envelope.md#request)).
- An unreachable control plane fails the turn with 503 `credential_unavailable`; it never falls back
  to the environment.

## Routes

| Route                                                       | Auth          | Purpose                                                                                    |
| ----------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------ |
| `GET /health`                                               | none          | Liveness: 200 `ok`, header `X-Moca-Version`                                                |
| `POST /v1/turn` (alias `POST /turn`)                        | session token | One interactive turn                                                                       |
| `GET /v1/turn?sessionId=`                                   | session token | Attach to a running or finished detachable turn                                            |
| `POST /v1/turn/cancel`                                      | session token | Cancel a detachable turn                                                                   |
| `POST /v1/runs` (alias `POST /runs`)                        | session token | Run a leaf to completion                                                                   |
| `GET /v1/runs/status?sessionId=` (alias `GET /runs/status`) | session token | Read a leaf's stored result                                                                |
| `POST /run-leaf`, `GET /run-leaf/status`                    | session token | **Deprecated** aliases of `/v1/runs` and `/v1/runs/status`; log a warning once per process |

The unprefixed `POST /turn`, `POST /runs` and `GET /runs/status` are supported, frozen aliases of the `/v1` routes: the
same handler, so the same auth, parameters, body and responses, with no removal date
([change policy](../../reference/change-policy.md), decision 3). New features appear under `/v1` only, so the
detachable-turn routes have no unprefixed form; a new client should use `/v1`. `harness-openapi.yaml` describes all
three aliases.

Matching is by URL and not uniform. `/health`, `/turn`, `/v1/turn` (POST), `/v1/turn/cancel`, `/runs`,
`/v1/runs` and `/run-leaf` match the exact URL, so a query string defeats them. `GET /v1/turn` requires
and accepts a query string, `/v1/runs/status`, `/runs/status` and `/run-leaf/status` match by prefix, and `/workloads`
strips the query. Any other path returns an empty 404. The supervisor admin port (`/healthz`, `/readyz`, `/metrics`) is separate
and loopback by default.

## `POST /v1/turn`

```bash
curl -s -H 'Content-Type: application/json' \
  -d '{"prompt":"Run uname -a and tell me the kernel."}' \
  http://127.0.0.1:8080/turn
```

| Field        | Type    | Required | Notes                                                                                                                           |
| ------------ | ------- | -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`     | string  | yes      | Missing gives 400 `prompt_required`                                                                                             |
| `sessionId`  | string  | no       | Authenticated: defaults to the token's session, created if absent. Anonymous: must exist (404 otherwise); omit it to create one |
| `detachable` | boolean | no       | `true` is honored only with `SH_TURN_DETACH=1`, a valid token, and `Accept: text/event-stream`; otherwise ignored               |

**Sync response (200):**
`{sessionId, response, stopReason, errorMessage?, usage?: {input, output, cacheRead, cacheWrite, total}, sandbox?: {id, tier, workspaceReset?: {from, reason}}}`.
A model-level failure still returns 200 with `stopReason` `error` or `aborted` and an `errorMessage`.

**Streaming:** send `Accept: text/event-stream` and read server-sent events (below).

**Errors before any output** (what to do about each: [Build a client](../../api/client-guide.md#errors)):

| Status | Body `error`                                                                            | Meaning                                                                                                                                                                                                                                             |
| ------ | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `read_error`, `invalid_json`, `prompt_required`, `session_mismatch`, `subject_conflict` | Bad request                                                                                                                                                                                                                                         |
| 400    | `model_config_invalid`                                                                  | The model config (the `SH_MODEL*` variables, or the session's model) names something this harness cannot resolve; the `message` names the fix — never retry as is                                                                                   |
| 401    | `token_required`, `token_invalid`, `token_expired`                                      | Auth                                                                                                                                                                                                                                                |
| 404    | `session_not_found`                                                                     | A session that does not exist (anonymous calls), or passed through from the credential exchange                                                                                                                                                     |
| 409    | `turn_in_progress`                                                                      | `SH_TURN_DETACH=1` and a detachable turn is live (authenticated callers also get `turnId`)                                                                                                                                                          |
| 410    | `config_bundle_not_found`                                                               | The session's config bundle is missing or expired; the turn never runs without its skills                                                                                                                                                           |
| 503    | `sandbox_unavailable`                                                                   | Sandbox pool saturated, empty, or the session's sandbox is pending (affinity). Has `Retry-After`, and a `message` naming the cause (a pool, tier, template or sandbox id; for a host's mid-turn refusal a fixed sentence, never the host's figures) |
| 503    | `credential_unavailable`, `redis_unavailable`                                           | Control plane or Redis fault. Has `Retry-After` for 503s                                                                                                                                                                                            |
| 500    | `internal_error`                                                                        | Never carries error text                                                                                                                                                                                                                            |

Error bodies are `{error, sessionId?}`, plus a `message` on auth errors, on the `/turn` 400
`model_config_invalid`, 422 `config_bundle_unsupported` and 503 `sandbox_unavailable`, and on the
`/runs` 501, and `turnId` on `turn_in_progress`. The 503 `Retry-After` is `KAGENTI_SYNC_SATURATION_RETRY_AFTER_S`
(default 5), or, for a pending affinity, the wait clamped to 1 to 10 seconds. The credential exchange also
passes through `credential_required`, `credential_ambiguous`, `credential_not_found`,
`endpoint_unresolved`, `session_not_found`, `token_invalid` and `token_expired`, so authenticated callers
can receive them too; any other non-200 answer from it becomes 503 `credential_unavailable`.

**Overload.** Before hand-off, the supervisor refuses a connection with a raw `HTTP/1.1 429`,
`Retry-After: 1` and `{"error":"overloaded"}`. This is a transport-level answer to any route and is not
in the OpenAPI files.

### Streaming frames

SSE framing is `[id: <turnId>:<entryId>\n]event: <type>\ndata: <frame JSON>\n\n`. A comment
`: keepalive` is sent every `SH_TURN_STREAM_KEEPALIVE_MS` (default 20000) so proxies keep the
connection. Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.

Headers go out with the first frame. If none has been written after `SH_TURN_STREAM_FIRST_FRAME_FLUSH_MS`
(default 15000, `0` disables), they go out anyway with a `: keepalive` comment (a detachable turn writes its
`turn` frame instead), so a proxy idle timeout cannot cut a slow first frame. A failure after that point is a
terminal `error` frame, not an HTTP status.

| Event             | Fields                                                               | Notes                                                                                                                          |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `turn`            | `turnId`, `sessionId`, `truncated?`, `ended?`                        | Detachable and attach only; not terminal                                                                                       |
| `text`            | `delta`                                                              |                                                                                                                                |
| `thinking`        | `delta`                                                              | May never fire                                                                                                                 |
| `tool_use`        | `id`, `name`, `args`                                                 |                                                                                                                                |
| `tool_result`     | `id`, `isError`, `preview`                                           | Preview is clipped to `SH_TURN_STREAM_TOOL_RESULT_PREVIEW_BYTES` (2048)                                                        |
| `workspace_reset` | `sessionId`, `from`, `tier`, `reason`                                | First, when the sandbox changed since the last turn (`detached` or `retiered`), or its workspace there was reset (`reclaimed`) |
| `done`            | `sessionId`, `stopReason`, `usage?`                                  | Terminal                                                                                                                       |
| `error`           | `sessionId`, `stopReason`, `errorMessage?`, `usage?`, `abortReason?` | Terminal. `abortReason`: `cancelled`, `unwatched`, `restarting`, `lease_lost`, `owner_lost`                                    |

`done` is used when `stopReason` is `stop`, `length`, `end_turn` or `max_tokens`; anything else ends in
`error`. On a non-detachable stream a client disconnect aborts the turn.

A terminal `error` frame for a host's mid-turn capacity refusal has the 503 `message`'s fixed sentence as its
`errorMessage`, never the host's figures. The refused command's `tool_result` is a tool result like any other:
its `preview` is the clipped text the tool returned, which for a refusal is the transport's error text.

### Detachable turns: attach and cancel

With `SH_TURN_DETACH=1`, a turn started with `detachable: true` outlives its connection. Every logged
frame carries an `id:`; a frame whose log write failed has none.

- **`GET /v1/turn?sessionId=ID`** follows the live turn and replays from the log. Send
  `Last-Event-ID: <turnId>:<entryId>` to resume after that entry; if the cursor is older than the
  retained log the `turn` frame has `truncated: true`. If the cursor is at or past the end of a **finished**
  turn, the stream is a single `turn` frame with `ended: true`; on a running turn it keeps following live
  from the tail. Errors: 400 `sessionId_required`, 401, 404 `turn_not_found`
  (including when detach is off), 429 `attach_limit`, 503 `attach_unavailable`,
  503 `redis_unavailable`. If the owning process is gone the stream
  ends with an `error` frame, `abortReason: owner_lost`.
- Each attach holds its own Redis connection, so they are capped, per worker process:
  `SH_TURN_ATTACH_MAX_PER_SESSION` (default 4) for one session, 429 `attach_limit` over it, and
  `SH_TURN_ATTACH_MAX` (default 32) in total, 503 `attach_unavailable` over it. Both carry
  `Retry-After`; retry, or drop to one attach per session.
- **`POST /v1/turn/cancel`** with `{sessionId, turnId?}` returns 202 `{turnId, outcome}`, where
  `outcome` is `requested` or `ended` (a no-op). 409 `turn_mismatch` if `turnId` names a different turn;
  404 `turn_not_found`.
- An unwatched turn is aborted after `SH_TURN_DETACHED_MAX_S` (default 1800); a finished turn stays
  replayable for `SH_TURN_LOG_TTL_S` (default 86400).

## `POST /v1/runs`

Runs one leaf to completion and returns its result. The request is the leaf envelope and the response
is the leaf result; both are specified in [Leaf envelope and result](leaf-and-envelope.md).

- 400 `envelope_invalid` for a body that is not a leaf, solve or prompt envelope; 400 `configRef_invalid`
  for a non-string `configRef`; 400 `configRef_conflict` when an authenticated caller's envelope names
  a `configRef` other than the one its token's session records (including when the session records none).
- `GET /v1/runs/status?sessionId=ID` returns the stored result: `{status: "queued"}` until one exists
  (also for a session that never existed), then the result for that status. 400 `sessionId_required`.
- An authenticated caller may not pass `tenant` (400 `tenant_not_allowed`).
- **`async: true` is not accepted here.** It returns 400 `async_removed`, permanently: this route
  is unauthenticated when `SH_REQUIRE_AUTH` is off, which would be a second trust model for one
  queue. Submit async work to the authenticated, owner-scoped `POST /v1/sessions/{id}/turns` with
  `async: true` → `202 {sessionId, turnId}` instead (in [`openapi.yaml`](../../api/openapi.yaml)).
  Each worker needs `SH_ASYNC_DRAIN=1` (off by default) to drain that queue. Under `MOCA_TENANCY=multi` the
  dequeue hands the worker grants instead of a key, so the control plane needs the grant ring and the
  inference listener configured — it refuses to boot without them. Poll
  `GET /v1/sessions/{id}/turns/{turnId}` for state and result. That body is **bounded**: the turn's
  output is not inlined, because the route is polled — `result.summary` is one clipped line
  (`MOCA_TURN_SUMMARY_BYTES`, default 2048, which also caps `result.verdict.reason` and the gate's
  two lines, the body's other model-written strings), `result.workspace` describes the patch (baseline,
  sha256, size, diffstat) and `result.artifacts` names what
  `GET /v1/sessions/{id}/turns/{turnId}/artifacts/{kind}` will serve whole, with an `ETag` — `patch`
  for the diff, `text` for the assistant's full reply that `summary` only clips. See
  [Dispatch work from an orchestrator](../concepts/dispatch-archetypes.md#async-fan-out) for the steps.
- On a saturated pool the sync path waits with backoff (up to `KAGENTI_SYNC_SATURATION_WAIT_MS`, 30 s)
  and then returns 503 with `Retry-After` and `{"status":"failed","reason":"saturated"}`.

## Control plane

The control-plane routes are listed in [`openapi.yaml`](../../api/openapi.yaml). In outline:

| Area           | Routes                                                                                                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Probes         | `GET /healthz`, `GET /readyz`, `GET /v1/discovery` (harness URL, sandbox tiers, version; no auth)                                                                                                                                                          |
| Login          | `POST /v1/auth/device`, `/v1/auth/device/token`, `/v1/auth/token` (refresh), `/v1/auth/revoke`, `/v1/auth/revoke-all`, `GET /v1/me`                                                                                                                        |
| Sessions       | `POST` and `GET /v1/sessions`, `GET`, `PATCH` and `DELETE /v1/sessions/{id}`, `GET /v1/sessions/{id}/resources`, `POST /v1/sessions/{id}/token`                                                                                                            |
| Async turns    | `POST /v1/sessions/{id}/turns` (submit, `202`), `GET /v1/sessions/{id}/turns/{turnId}` (state, attempts, bounded result), `GET …/turns/{turnId}/artifacts/{kind}` (`patch` or `text`, whole), `DELETE` the turn path (cancel a `queued` or `running` turn) |
| Events         | `GET /v1/events?since=` (SSE: the caller's own turn transitions, resumable by cursor)                                                                                                                                                                      |
| Models         | `GET /v1/models?credential=` (the models a credential's endpoint lists), `GET /v1/sessions/{id}/models` (the models the session's credential lists)                                                                                                        |
| Credentials    | `GET /v1/credentials`, `PUT` and `DELETE /v1/credentials/{name}`                                                                                                                                                                                           |
| Config bundles | `POST` and `GET /v1/config-bundles` (your own, newest first), `DELETE /v1/config-bundles/{digest}`                                                                                                                                                         |
| Subjects       | `GET /v1/subjects`; `PUT`, `DELETE /v1/subjects/{subject}[/roles/admin]` (enroll, unenroll; grant with an optional `until`, revoke). See [Users, enrollment and roles](../../reference/users-and-roles.md)                                                 |
| Templates      | `/v1/templates*`, `/v1/policy`, `/v1/quota*`, `/v1/hosts/*`. Mounted on every route profile, so a session and a Moca Sandbox client read the same templates. See the [Template API](../../sandbox/reference/templates-api.md)                              |
| Sandboxes      | `/v1/sandboxes*`, on the `sandbox` and `combined` route profiles: Moca Sandbox's sandboxes, their tokens, modes and egress records. See [Call the sandbox API](../../sandbox/reference/direct-api.md)                                                      |
| Internal       | `POST /internal/credentials` (session token → credential) and `POST /internal/turn-credentials` (queued turn id → credential, at dequeue): data plane only, both authenticated with `SH_EXCHANGE_TOKEN`                                                    |

`POST /v1/sessions` takes an optional `model`, and `PATCH /v1/sessions/{id}` with `{"model": ID}` switches it (`null`
returns the session to the deployment default). A turn already running keeps its model; the next turn uses the new one.
An async turn that is already **queued** also keeps the model it was submitted with, however long it waits, because the
turn record pins `model` and `sandboxTier` at submission. The switch applies to turns submitted after it.
The id is checked against the credential's catalog (400 `model_unavailable` when it is not listed); when the endpoint
cannot list its models, the id is accepted unverified and the answer has `modelVerified: false`. Only the two list routes
answer 503 `model_catalog_unavailable`.

Another user's session returns 404, not 403. Control-plane error codes and statuses: 400
(`invalid_json`, `invalid_request`, `invalid_grant`, `subject_conflict`, `session_mismatch`,
`digest_mismatch`, `configRef_invalid`, `credential_required`, `credential_ambiguous`, `endpoint_unresolved`, `model_unavailable`), 401 (`token_required`,
`token_invalid`, `token_expired`, `unauthorized`), 403 `forbidden`, 404 (`session_not_found`, `config_bundle_not_found`,
`credential_not_found`, `template_not_found`, `turn_not_found`), 409 (`template_exists`, `turn_not_cancellable`, `turn_not_claimable`, `no_active_slot`, `template_unavailable`, `template_not_active`, `build_in_use`, `bootstrap_subject`, `self_revoke`, `admin_granted`, `quota_changed`, `policy_changed`), 410 (`device_code_expired`, `template_retired`), 422 `policy_refused`, 428 `authorization_pending`, 429
(`quota_exceeded`, `bundle_quota_exceeded`, `async_quota_exhausted`), 500 `internal_error`, 501
`workload_runs_unavailable`, 502 `identity_provider_misconfigured`, 503
(`credential_unavailable`, `redis_unavailable`, `model_catalog_unavailable`). Every code is in the `Error` schema of
[`openapi.yaml`](../../api/openapi.yaml); what to do about each is in [Build a client](../../api/client-guide.md#errors).

Note that the same `config_bundle_not_found` is 404 on the control plane and 410 on the harness.

## Not in the OpenAPI files

- The supervisor's 429 `overloaded` answer is not in `harness-openapi.yaml`.
- `harness-openapi.yaml` describes `/v1/runs/status` as for an async run; sync runs are stored and
  pollable too.
- `prompt` is only checked for presence; how a non-string behaves is not specified.
