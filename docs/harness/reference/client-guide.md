---
title: Build a Moca Harness client
description: The Moca Harness interface a client talks to, its error codes and what to do about each, the mocactl exit codes, and when to retry.
sidebar_position: 4
---

# Build a Moca Harness client

> **Preview.** The Moca Harness HTTP API is implemented but not yet declared Stable; interfaces and
> limits may change. Known limits: [Not in the OpenAPI files](http-api.md#not-in-the-openapi-files).

This page is for a developer who writes their own client for Moca Harness. It adds to
[Build a client](../../api/client-guide.md), which covers the control plane's REST API, sandbox
execution over gRPC, and the errors and retries they share. The harness contract is
[`harness-openapi.yaml`](../../api/harness-openapi.yaml); how the two Moca Harness APIs fit together
is in the [HTTP API guide](http-api.md).

## The harness interface

```
┌─────────────┐  REST /v1, JSON (API token)       ┌─────────────────────────┐
│ your client │──────────────────────────────────>│ control plane           │
│             │                                   │ logins, sessions,       │
│             │                                   │ credentials, bundles    │
│             │                                   └─────────────────────────┘
│             │  REST + SSE turns (session token) ┌─────────────────────────┐
│             │──────────────────────────────────>│ harness                 │
└─────────────┘                                   │ runs turns on workers   │
                                                  └─────────────────────────┘
```

- **The control plane's REST API** also holds sessions, credentials and config bundles, under
  `/v1`. The caller is never in a path: `/v1/sessions` means the caller's sessions.
  `GET /v1/discovery` includes the harness's URL (`harnessUrl`).
- **The harness runs turns** of a session: `POST /v1/turn` with a session token, answered as one
  JSON result or, with `Accept: text/event-stream`, as SSE frames. See the
  [HTTP API guide](http-api.md).

### The session token

| Credential    | Sent to                                    | How a client gets a new one    |
| ------------- | ------------------------------------------ | ------------------------------ |
| Session token | the harness's turn routes, for one session | `POST /v1/sessions/{id}/token` |

Its lifetime is in the [Moca Harness security model](security-model.md#tokens).

For the top-level `mocactl` commands (`login`, `run`, `sessions`, `promote`, `doctor` and the rest),
see the [`mocactl` command reference](cli-mocactl.md#commands).

## Errors

Harness errors are `{"error": "<code>", "message": "..."}`, as on the control plane. On the
harness's turn routes, `Retry-After` comes on every `503` and `429`; a workload create's
`429 workload_quota_exceeded` carries none. On the control plane, `503 model_catalog_unavailable`
carries none.

On the harness, a turn that fails before its first SSE frame answers with the HTTP status below,
exactly as a non-streamed turn. Once the stream has begun, a failure is a terminal `error` frame
instead (see [Streaming frames](http-api.md#streaming-frames)), with no status and no
`Retry-After`.

These are the codes from the harness, the supervisor, and the control-plane codes that concern
sessions, turns, model credentials and config bundles. The rest are in
[Build a client, Errors](../../api/client-guide.md#errors).

| Status | Code                                                                        | From          | When                                                                                                                                                                                                                                                                                 | What a client should do                                                                                       |
| ------ | --------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_json`, `invalid_request`, `configRef_invalid`, `envelope_invalid`  | control plane | a malformed body or field; `envelope_invalid`: an async turn whose body is none of the turn shapes                                                                                                                                                                                   | fix the request; the message names the field                                                                  |
| 400    | `digest_mismatch`                                                           | control plane | a config-bundle upload whose bytes do not hash to the digest it claimed                                                                                                                                                                                                              | rebuild the bundle and upload again                                                                           |
| 400    | `unknown_template`                                                          | control plane | a sandbox or session names an unknown, invisible or rejected build                                                                                                                                                                                                                   | list the templates and pick one                                                                               |
| 400    | `credential_required`, `credential_ambiguous`, `model_unavailable`          | control plane | no credential, several and none named, or a model the endpoint does not offer                                                                                                                                                                                                        | name the credential or the model                                                                              |
| 400    | `endpoint_unresolved`                                                       | both          | the inference credential has no endpoint, and the deployment sets no default                                                                                                                                                                                                         | give the credential an endpoint                                                                               |
| 400    | `session_mismatch`, `subject_conflict`                                      | both          | the session token names another session; `X-SH-Subject` contradicts the token                                                                                                                                                                                                        | mint the token for this session; drop the header                                                              |
| 400    | `prompt_required`, `sessionId_required`                                     | harness       | a turn without a `prompt`; an attach, cancel or status read without a `sessionId`                                                                                                                                                                                                    | fix the request; never retry it as is                                                                         |
| 400    | `model_config_invalid`                                                      | harness       | model config names an id outside pi-ai's registry, an unknown provider or protocol, or no endpoint for `SH_MODEL_CUSTOM=1` (not `model_unavailable`)                                                                                                                                 | tell the operator; the message names the fix                                                                  |
| 400    | `tenant_not_allowed`                                                        | harness       | an authenticated read named a tenant (the session token alone scopes it)                                                                                                                                                                                                             | drop the tenant parameter                                                                                     |
| 401    | `token_required`, `token_invalid`, `token_expired`                          | both          | no, a bad or an expired API or session token                                                                                                                                                                                                                                         | refresh the token, then retry once                                                                            |
| 403    | `not_enrolled`                                                              | control plane | the subject is not enrolled for sandboxes; on a refresh, the login was ended; a session create by a subject not enrolled for sandboxes that holds no lease on the build, while the build is neither `active` nor `activating` (also `unavailable` while another user's lease stands) | send the operator the subject the message names; for a session, an enrolled user activates the template first |
| 404    | `sandbox_not_found`, `template_not_found`, `session_not_found`, `not_found` | both          | unknown, or another user's (never 403, so ids cannot be probed)                                                                                                                                                                                                                      | check the id                                                                                                  |
| 404    | `credential_not_found`                                                      | both          | no credential with that name, or none the subject can resolve                                                                                                                                                                                                                        | add the credential, or name an existing one                                                                   |
| 404    | `config_bundle_not_found`                                                   | control plane | a session names a digest nobody uploaded, or that expired                                                                                                                                                                                                                            | promote the bundle again                                                                                      |
| 404    | `turn_not_found`                                                            | harness       | attach or cancel with no running or retained turn (an unknown async turn on the control plane is `404 not_found`)                                                                                                                                                                    | do not retry; start a new turn                                                                                |
| 409    | `build_in_use`                                                              | control plane | a retire or reject while a live sandbox runs on the build, or an active session is pinned to it                                                                                                                                                                                      | delete those sandboxes or sessions first                                                                      |
| 409    | `turn_not_cancellable`                                                      | control plane | a cancel of an async turn that is no longer queued or running                                                                                                                                                                                                                        | read the turn's result                                                                                        |
| 409    | `gate_pending`, `gate_not_pending`                                          | control plane | a gated turn while another turn of the session is paused at a gate; a gate decision with no turn paused at that gate                                                                                                                                                                 | answer the open gate first; read the turn again                                                               |
| 409    | `turn_in_progress` (`turnId`)                                               | harness       | the session already runs a detachable turn                                                                                                                                                                                                                                           | attach to `turnId`, or wait for it to end                                                                     |
| 409    | `turn_mismatch` (`turnId`)                                                  | harness       | a cancel names a turn other than the session's running one                                                                                                                                                                                                                           | cancel the `turnId` in the answer, if that is the turn you meant                                              |
| 410    | `config_bundle_not_found`                                                   | harness       | the session's promoted bundle is gone                                                                                                                                                                                                                                                | promote the same directory again; if it changed, start a new session                                          |
| 422    | `config_bundle_unsupported`                                                 | harness       | the bundle's format is newer than this harness reads                                                                                                                                                                                                                                 | not retryable as is: the harness must be upgraded                                                             |
| 429    | `bundle_quota_exceeded`                                                     | control plane | the config-bundle byte budget is full                                                                                                                                                                                                                                                | delete bundles you no longer need, or ask the operator                                                        |
| 429    | `async_quota_exhausted`                                                     | control plane | you already hold your cap of queued async turns                                                                                                                                                                                                                                      | wait for one to finish                                                                                        |
| 429    | `subject_quota_exceeded`                                                    | harness       | you already hold your share of in-flight turns on this worker                                                                                                                                                                                                                        | retry after `Retry-After`                                                                                     |
| 429    | `overloaded`                                                                | supervisor    | the host is full; refused before the turn reached a worker (not in `harness-openapi.yaml`)                                                                                                                                                                                           | retry after `Retry-After`                                                                                     |
| 500    | `internal_error`                                                            | both          | a server fault (on the harness, also a template seed that failed)                                                                                                                                                                                                                    | not retryable as is; report it                                                                                |
| 501    | `workload_runs_unavailable`                                                 | both          | a run or async turn names a workload on a deployment without workloads                                                                                                                                                                                                               | do not retry; drop the workload                                                                               |
| 503    | `redis_unavailable`, `credential_unavailable`, `model_catalog_unavailable`  | control plane | a dependency is down; no `Retry-After`                                                                                                                                                                                                                                               | back off and retry                                                                                            |
| 503    | `sandbox_unavailable`, `credential_unavailable`, `redis_unavailable`        | harness       | no sandbox capacity now, the control-plane exchange failed, or Redis did not answer                                                                                                                                                                                                  | retry the same turn after `Retry-After`                                                                       |

The control plane's codes `grant_invalid` and `turn_not_claimable`, and also `turn_not_found` on
the harness's dequeue exchange, answer only the deployment's own components: the harness. Every
code is in the `Error` schema of [`openapi.yaml`](../../api/openapi.yaml).

## Exit codes

Per-command detail is in the [`mocactl` command reference](cli-mocactl.md#exit-codes).

| Code  | `mocactl`                                                                      |
| ----- | ------------------------------------------------------------------------------ |
| `0`   | ok                                                                             |
| `1`   | failed (the turn, or the control plane refused)                                |
| `2`   | usage or setup problem, including not logged in                                |
| `3`   | `auth token`: log in first; `promote`: a credential would reach a shared store |
| `4`   | `auth token`: the control plane is unreachable                                 |
| `130` | cancelled (Ctrl-C)                                                             |

## When to retry

The shared rules are in [When to retry](../../api/client-guide.md#when-to-retry). For Moca Harness:

- **Send the same call again after `Retry-After`:** every harness `503`; the harness's
  `429 subject_quota_exceeded` and the supervisor's `429 overloaded`.
- **Never retry as is:** `400 model_config_invalid`; `422 config_bundle_unsupported`;
  `501 workload_runs_unavailable`.

A detachable turn whose stream dropped is not sent again: attach to it with `GET /v1/turn` and the
last event id received, as in
[Detachable turns](http-api.md#detachable-turns-attach-and-cancel).
