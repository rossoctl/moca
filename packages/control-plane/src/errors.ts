/**
 * The control plane's typed boundary errors. Codes are `snake_case` and bodies are
 * `{ error, message?, sessionId? }`, matching the data plane's existing `invalid_json` /
 * `session_not_found` / `prompt_required` (packages/server/src/server.ts). Mapped to a
 * status in exactly one place, so a handler never picks a status itself (spec §9.1).
 */
/**
 * Every error code the control plane can emit, as a VALUE so tests can iterate it.
 *
 * The type derives from this array rather than being declared beside it, which makes the two
 * impossible to disagree: adding a code here forces a `STATUS` entry (Record exhaustiveness) and
 * forces the OpenAPI `Error.error` enum to list it (openapi-contract.test.ts). Order is irrelevant --
 * every consumer sorts.
 */
export const CP_ERROR_CODES = [
  'invalid_json',
  'invalid_request',
  'token_required',
  'token_invalid',
  'token_expired',
  'grant_invalid',
  'invalid_grant',
  'subject_conflict',
  'unauthorized',
  'forbidden',
  'not_found',
  'session_not_found',
  'session_mismatch',
  'not_enrolled',
  'sandbox_not_found',
  'sandbox_terminated',
  'name_conflict',
  'idempotency_conflict',
  'idempotency_in_flight',
  'quota_exceeded',
  'unknown_template',
  'template_not_found',
  'template_exists',
  'policy_refused',
  'no_active_slot',
  'template_unavailable',
  'template_not_active',
  'host_unavailable',
  'template_retired',
  'build_in_use',
  'release_refused',
  'move_refused',
  'migration_refused',
  'copy_refused',
  'worker_tokens_off',
  'templates_not_enabled',
  'no_build_host',
  'unknown_build',
  'quota_changed',
  'policy_changed',
  'mode_not_allowed',
  'self_attested',
  'not_shareable',
  'system_wide',
  'bootstrap_subject',
  'self_revoke',
  'admin_granted',
  'digest_mismatch',
  'bundle_quota_exceeded',
  'config_bundle_not_found',
  'configRef_invalid',
  'envelope_invalid',
  'async_quota_exhausted',
  'workload_runs_unavailable',
  'turn_not_cancellable',
  'gate_not_pending',
  'gate_pending',
  'turn_not_found',
  'turn_not_claimable',
  'credential_required',
  'credential_ambiguous',
  'credential_not_found',
  'credential_unavailable',
  'credential_unsafe',
  'scope_changed',
  'destination_conflict',
  'destination_ambiguous',
  'no_credential',
  'endpoint_unresolved',
  'model_unavailable',
  'model_catalog_unavailable',
  'authorization_pending',
  'device_code_expired',
  'identity_provider_misconfigured',
  'maintenance',
  'server_busy',
  'redis_unavailable',
  'internal_error',
] as const;

export type CpErrorCode = (typeof CP_ERROR_CODES)[number];

const STATUS: Record<CpErrorCode, number> = {
  invalid_json: 400,
  invalid_request: 400,
  token_required: 401,
  token_invalid: 401,
  token_expired: 401,
  // 401: ONE code for every way a session grant can fail -- bad signature, wrong typ, wrong aud,
  // unknown kid, past `exp`, past `turn_exp` (MI1 §6.3's checklist item 1). Deliberately not split
  // the way the session token's token_invalid/token_expired are: a grant is presented by the data
  // plane, whose only move on any of them is to re-exchange, so a second code would buy it nothing.
  // Note this does NOT withhold which check failed -- `writeError` below sends `message`, and
  // verifyGrant's messages name the check. That is deliberate (the route is behind the shared
  // bearer, and an operator debugging a verifier needs it). Distinct from `invalid_grant` below, which
  // is OAuth's refresh-token refusal and has nothing to do with session grants despite the name.
  grant_invalid: 401,
  // 400, as RFC 6749 §5.2 answers a refused grant: the refresh token is unknown, revoked, expired
  // or a replayed predecessor. One code for all four, so a client's only move is "log in again".
  invalid_grant: 400,
  // A request carrying both a session token and a conflicting X-SH-Subject is REJECTED rather than
  // resolved by precedence -- a silent winner here is a cross-tenant bug waiting (spec §3.5).
  subject_conflict: 400,
  unauthorized: 401,
  forbidden: 403,
  // 404, never 403, for another user's session: 403 is an existence oracle (spec §8.1). 403 is
  // reserved for "authenticated but insufficiently privileged on a resource you may know exists".
  not_found: 404,
  session_not_found: 404,
  session_mismatch: 400,
  not_enrolled: 403,
  sandbox_not_found: 404,
  sandbox_terminated: 409,
  name_conflict: 409,
  // 409: an Idempotency-Key was reused with a different body or while its first call is still running (#1094).
  idempotency_conflict: 409,
  idempotency_in_flight: 409,
  quota_exceeded: 429,
  unknown_template: 400,
  // 404: GET /v1/templates/{id} names no template the caller can see (template lifecycle spec §4).
  template_not_found: 404,
  // 409: another subject owns this template id (ids are unique per deployment, spec §3.2).
  template_exists: 409,
  // 422: a create the policy refuses at create (spec §8.1); `rule` names the gating rule.
  policy_refused: 422,
  // 409: every host holding the build is at its active limit with leased builds or builds kept
  // active (template lifecycle spec §6.3, host failover plan 5 D5); Retry-After says when the
  // earliest lease ends.
  no_active_slot: 409,
  // 409: no host holds this build's snapshot, or the build is not registered (§3.3 `unavailable`).
  template_unavailable: 409,
  // 409: a sandbox create on a build that is not active (§6.4); its activation has started unless the
  // create said `activate: false`. Retry-After says when to try again.
  template_not_active: 409,
  // 503 with a Retry-After: the build's host is lost and the build waits for a takeover (host
  // failover §6.4); the body's `until` is the expected takeover time, or `stuck` why none comes.
  // Not 409: nothing about the request is wrong, and the wait ends without the caller acting.
  host_unavailable: 503,
  // 410 Gone: the template, or the build a reference names, is retired (§5.1); its records stay.
  template_retired: 410,
  // 409: a live sandbox still runs on the build; delete it (or let it end), then retry (§5.1).
  build_in_use: 409,
  // 409: a draining host's ownership release (host failover §6.5, plan 4c D5) not made; the body's
  // `reason` says why (a hold reason, `not_draining`, `host_silent`, `live`, `stale`, `missing`).
  // `stale` and `missing`: the record is not the one the agent was asked to release; it forgets it.
  release_refused: 409,
  // 409: an admin's move of one build (host failover plan 5 D7) not asked; the body's `reason` says
  // why (MOVE_REFUSALS: not_host_managed, no_owner, draining, host_silent, to_not_target,
  // to_conflict, a hold).
  move_refused: 409,
  // 409: an admin's migration of a declared worker (host failover plan 5 D8, D10), its undo, or an
  // agent's report on one, not taken; the body's `reason` says why (MIGRATION_REFUSALS). To an
  // agent's `migrated`, it means: move the files back and start the old worker again.
  migration_refused: 409,
  // 409: an admin's clear of a host's sticky `incompatible` copy assignment (#1454) not made; the
  // body's `reason` says why (COPY_REFUSALS: not_incompatible, build_retired, held).
  copy_refused: 409,
  // 403: a worker token asked for while SH_WORKER_TOKENS is off (self-serve templates §3.2).
  worker_tokens_off: 403,
  // 403: the template's owner has a memory allowance of 0 (memoryMib, self-serve templates §5.1):
  // making templates isn't enabled for them. Judged before any other create check.
  templates_not_enabled: 403,
  // 404: a worker token asked for a worker no registered, host-managed build has (§3.2).
  unknown_build: 404,
  // 409: a quota write's `expect` is not the target's quota now (§5.2): another admin changed it
  // since the client read it, and nothing was written. Read again, then write.
  quota_changed: 409,
  // 409: a PUT /v1/policy's `expect` is not the policy's digest now (§5.2): another admin changed
  // the policy (a quota too) since the client read it, and nothing was written. The body's `digest`
  // is the policy's now; read again, then write.
  policy_changed: 409,
  // 403: SH_SANDBOX_MODES_ALLOWED does not list the sandbox mode asked for (lease-mode spec §8.1).
  // The caller is authenticated and owns the sandbox; the operator's policy refuses the mode.
  mode_not_allowed: 403,
  // 409: deployment visibility for a template with a self-attested build, until an admin trusts its
  // gate record (trustedGateRecords).
  self_attested: 409,
  // 409: a promotion to system-wide of a template that is not deployment-visible and
  // deployment-attested (self-serve templates §6.1).
  not_shareable: 409,
  // 409: a change to private visibility while the template is system-wide: demote it first (§6.1).
  system_wide: 409,
  // 409: the subject is enrolled or an admin by the deployment's settings, which the API never edits.
  bootstrap_subject: 409,
  // 409: an admin may not revoke its own admin role.
  self_revoke: 409,
  // 409: an unenroll of a subject that holds an admin grant: the grant would keep its access.
  admin_granted: 409,
  // A client-built bundle whose bytes do not hash to the digest it claimed (config-bundle store).
  digest_mismatch: 400,
  // 429: the config-bundle byte budget (per subject or deployment-wide) is full; retry after expiry.
  bundle_quota_exceeded: 429,
  // 404: a session asked for a digest nobody uploaded (or that expired) -- promote it first.
  config_bundle_not_found: 404,
  // Spelled as `@moca/server`'s existing /v1/turn code on purpose: same concept, second call site.
  configRef_invalid: 400,
  // Spelled as `@moca/server`'s existing /runs code on purpose: same concept, second call site.
  envelope_invalid: 400,
  // 429: the per-owner queued-turn quota (async fan-out spec §4.3). The body names the owner's
  // current count, so a client backs off against a number rather than guessing.
  async_quota_exhausted: 429,
  // 501, spelled as the data plane's own refusal (`@moca/server` server.ts:972): same concept,
  // second call site. An async turn naming a workload is refused at submission so the 501 stays
  // synchronous instead of becoming a dead-letter (async spec §4.2).
  workload_runs_unavailable: 501,
  // 501: the M1 gate (async spec §9). Async needs the credential resolved from the turn record at
  // dequeue, which MI1 S2's interim allows under `single` only. A dated, conditional refusal rather
  // than an omission -- the shape ADR-0041 used for its own deprecation window.
  // 409: DELETE on a turn that is not `queued`. A running leaf finishes and writes its result; the
  // message names the state so a client need not guess why (async spec §4.5).
  turn_not_cancellable: 409,
  // 409: ONE code for every way a decision can arrive too late -- no paused turn on the session, a
  // `gateId` that is not the pending one, and a gate already answered (by a human or by the deadline
  // sweep). Deliberately not split: the client's move is the same in all three (re-read the turn),
  // and separate codes would tell a caller which of them it was for a session it may not be racing
  // alone.
  gate_not_pending: 409,
  // 409: the mirror image -- a gate IS open on this session, so a SECOND gated turn is refused
  // instead of admitted onto it. A gate is session state, not turn state: the harness derives it
  // from the session's own durable entries, so a second gated turn would park on the open gate and
  // then be the one a decision resumes, stranding the first (#393).
  gate_pending: 409,
  // 404: the dequeue exchange was handed a turn id with no record, and it is what tells a worker
  // holding a stale queue entry to ack and drop rather than retry. Deliberately DISTINGUISHABLE
  // from the other claim refusals, and NOT the 404-not-403 of spec §8.1 -- the argument lives in
  // openapi.yaml's `/internal/turn-credentials` 404 description, and has to be reread when M2 stops
  // returning a real key, so it is stated in one place rather than four.
  // The harness emits a same-named `turn_not_found` of its own (`@moca/server` server.ts); the two
  // are distinct codes at distinct hops that happen to share a name, not one code reused.
  turn_not_found: 404,
  // 409: the record exists but is `cancelled` or already terminal, so no credential is minted
  // (async spec §5.4). NEVER returned for `running`: a redelivery is the case the claim exists for.
  // Distinct from turn_not_cancellable, which is the CALLER's DELETE being refused; this is the
  // WORKER's claim being refused.
  turn_not_claimable: 409,
  credential_required: 400,
  credential_ambiguous: 400,
  credential_not_found: 404,
  credential_unavailable: 503,
  // 500: a stored egress secret renders to a header value with CR/LF/NUL; never forwarded.
  credential_unsafe: 500,
  // 409: a scope write's `expect` is not the credential's scope now: another writer changed it since
  // the client read it, and nothing was written. Read again, then write (spec §3.2).
  scope_changed: 409,
  // 409: another credential of the owner already holds the identical normalized destination.
  destination_conflict: 409,
  // 500: two of an owner's egress destinations are identical; stored state from a write race.
  destination_ambiguous: 500,
  // 404: egress lookup for a live sandbox whose owner holds no credential for the host.
  no_credential: 404,
  endpoint_unresolved: 400,
  // 400: the credential's endpoint does not offer that model id (per-session model spec §4.2).
  model_unavailable: 400,
  // 503: the endpoint could not list its models (timeout, non-2xx, no /model/info). A create or
  // switch naming a model is then accepted unverified instead (spec §4.2); only the list routes 503.
  model_catalog_unavailable: 503,
  // 428 Precondition Required: the device-flow poll has a distinct status so a polling client needs
  // no body inspection to tell "not yet" from "denied" (plan gap #8).
  authorization_pending: 428,
  // 410 Gone: the device code itself is spent, so polling it again cannot succeed. A distinct code
  // so a client offers a fresh one (#431) without string-matching GitHub's `expired_token`.
  device_code_expired: 410,
  // 502: the upstream identity provider refused the control plane's OWN configuration (device flow
  // off, unknown client id). Not 401 -- nothing the caller presents can fix it -- and a distinct code
  // so a client tells the user "ask the operator" without string-matching GitHub's text (#405).
  identity_provider_misconfigured: 502,
  // 503 with a Retry-After: an admin holds the policy's `maintenance`, so a new sandbox and a new
  // activation lease are refused while an operator drains to 0 and restarts (#1066). Not 409: this
  // is the deployment being unavailable for new work, not anything about the request, and nothing
  // the caller sends changes it -- its only move is to retry, as on any 503.
  maintenance: 503,
  // 503 with a Retry-After: too many concurrent sandbox creations are in flight (#1094).
  server_busy: 503,
  // 503: a template create on a deployment with no template host (SH_TEMPLATE_HOSTS empty): no
  // host could ever claim the build, so it is refused rather than left queued forever (#1142).
  // No Retry-After: nothing clears it but an operator adding a build host.
  no_build_host: 503,
  redis_unavailable: 503,
  internal_error: 500,
};

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export class CpError extends Error {
  constructor(
    readonly code: CpErrorCode,
    message?: string,
    readonly sessionId?: string,
    /**
     * Extra body fields a client branches on, e.g. sandbox_terminated's `reason`, or a memory
     * quota_exceeded's figures and `heldBy` (JSON values). Never a secret.
     */
    readonly extra?: Record<string, unknown>,
    /** Seconds for a `Retry-After` header, on a refusal that may clear (no_active_slot, §6.3). */
    readonly retryAfterS?: number,
  ) {
    super(message ?? code);
    this.name = 'CpError';
  }
}

export function statusFor(code: CpErrorCode): number {
  return STATUS[code];
}

/** Minimal structural response surface -- lets tests assert without a live http server. */
interface WritableRes {
  headersSent: boolean;
  writeHead(status: number, headers?: unknown): unknown;
  end(body?: string): unknown;
}

/**
 * Terminate a request with a typed error. An unrecognised throwable becomes a bare
 * `internal_error` with NO message: an arbitrary error's text can carry a Redis connection string
 * or a presented token, and this body is returned to an arbitrary caller.
 */
export function writeError(res: WritableRes, err: unknown): void {
  if (res.headersSent) return;
  if (err instanceof CpError) {
    // `extra` first and the core fields last, so an extra field can never overwrite them: a stray
    // `error` in extra must not relabel the code a client branches on. A core field the error does
    // not carry is dropped from extra too, rather than supplied through it.
    const { error: _e, message: _m, sessionId: _s, ...extra } = err.extra ?? {};
    const body: Record<string, unknown> = { ...extra, error: err.code };
    if (err.message && err.message !== err.code) body.message = err.message;
    if (err.sessionId) body.sessionId = err.sessionId;
    res.writeHead(
      statusFor(err.code),
      err.retryAfterS !== undefined && Number.isSafeInteger(err.retryAfterS) && err.retryAfterS >= 0
        ? { ...JSON_HEADERS, 'Retry-After': String(err.retryAfterS) }
        : JSON_HEADERS,
    );
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(500, JSON_HEADERS);
  res.end(JSON.stringify({ error: 'internal_error' }));
}
