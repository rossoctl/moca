import { describe, expect, it } from 'vitest';
import { CP_ERROR_CODES, CpError, statusFor, writeError, type CpErrorCode } from '../src/errors.js';

/**
 * The expected status for EVERY code, transcribed independently of the STATUS map in errors.ts.
 *
 * Two properties, and they need each other. The KEYS are checked against CP_ERROR_CODES rather than
 * hand-listed, so adding a code without deciding its status fails here instead of passing silently --
 * which is what the old partial hand-list allowed: it asserted exact statuses for most codes and left
 * credential_not_found, invalid_json, invalid_request and internal_error to a `>= 400` loop that four
 * different wrong answers would satisfy. The VALUES stay written out rather than derived from STATUS,
 * because a test that reads its expectation from the thing under test shrinks along with it.
 */
const EXPECTED: Record<CpErrorCode, number> = {
  invalid_json: 400,
  invalid_request: 400,
  token_required: 401,
  token_invalid: 401,
  token_expired: 401,
  // 401: one code for every way a SESSION GRANT can fail (MI1 §6.3). Not to be confused with
  // `invalid_grant` below, which is OAuth's refresh-token refusal.
  grant_invalid: 401,
  // 400, as RFC 6749 §5.2 answers a refused grant: the refresh token is unknown, revoked, expired
  // or a replayed predecessor. One code for all four, so a client's only move is "log in again".
  invalid_grant: 400,
  subject_conflict: 400,
  unauthorized: 401,
  forbidden: 403,
  // 404, not 403, for another user's session: a 403 is an existence oracle (spec §8.1).
  not_found: 404,
  session_not_found: 404,
  session_mismatch: 400,
  not_enrolled: 403,
  sandbox_not_found: 404,
  sandbox_terminated: 409,
  name_conflict: 409,
  idempotency_conflict: 409,
  idempotency_in_flight: 409,
  quota_exceeded: 429,
  unknown_template: 400,
  template_not_found: 404,
  template_exists: 409,
  policy_refused: 422,
  no_active_slot: 409,
  template_unavailable: 409,
  template_not_active: 409,
  host_unavailable: 503,
  template_retired: 410,
  build_in_use: 409,
  release_refused: 409,
  move_refused: 409,
  migration_refused: 409,
  copy_refused: 409,
  worker_tokens_off: 403,
  templates_not_enabled: 403,
  no_build_host: 503,
  unknown_build: 404,
  quota_changed: 409,
  policy_changed: 409,
  mode_not_allowed: 403,
  self_attested: 409,
  not_shareable: 409,
  system_wide: 409,
  bootstrap_subject: 409,
  self_revoke: 409,
  admin_granted: 409,
  digest_mismatch: 400,
  bundle_quota_exceeded: 429,
  config_bundle_not_found: 404,
  configRef_invalid: 400,
  envelope_invalid: 400,
  async_quota_exhausted: 429,
  workload_runs_unavailable: 501,
  turn_not_cancellable: 409,
  gate_not_pending: 409,
  // 409: a gate IS open on the session, so a second gated submission is refused (#393).
  gate_pending: 409,
  // 404: a turn id with no record. The dequeue exchange's answer (async spec §5.4).
  turn_not_found: 404,
  // 409: the record is `cancelled` or terminal, so the claim is refused. Never for `running`.
  turn_not_claimable: 409,
  credential_required: 400,
  credential_ambiguous: 400,
  credential_not_found: 404,
  credential_unavailable: 503,
  credential_unsafe: 500,
  scope_changed: 409,
  destination_conflict: 409,
  destination_ambiguous: 500,
  no_credential: 404,
  endpoint_unresolved: 400,
  // 400: the credential's endpoint does not offer that model id (per-session model spec §4.2).
  model_unavailable: 400,
  // 503: the endpoint could not list its models. (per-session model spec §4.2)
  model_catalog_unavailable: 503,
  // 428 Precondition Required: a polling client tells "not yet" from "denied" without a body read.
  authorization_pending: 428,
  // 410 Gone: the device code itself is spent; a client starts a new one rather than polling on.
  device_code_expired: 410,
  // 502: GitHub refused the control plane's own OAuth-app configuration; no caller input fixes it.
  identity_provider_misconfigured: 502,
  // 503 with a Retry-After: the deployment is in maintenance, so a new sandbox and a new activation
  // are refused while an operator drains to 0 and restarts (#1066); a retry is the only move.
  maintenance: 503,
  server_busy: 503,
  redis_unavailable: 503,
  internal_error: 500,
};

describe('statusFor', () => {
  it('maps EVERY code in CP_ERROR_CODES to the exact status spec §9.1 fixes', () => {
    for (const code of CP_ERROR_CODES) {
      expect(EXPECTED[code], `${code} has no expected status in this test`).toBeDefined();
      expect(statusFor(code), code).toBe(EXPECTED[code]);
    }
  });

  it('has an expectation for every code and no code left over on either side', () => {
    // Catches the other direction too: a code deleted from CP_ERROR_CODES but still expected here.
    expect([...CP_ERROR_CODES].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('never answers with a non-error status', () => {
    for (const code of CP_ERROR_CODES) {
      expect(statusFor(code), code).toBeGreaterThanOrEqual(400);
      expect(statusFor(code), code).toBeLessThan(600);
    }
  });
});

/** Minimal ServerResponse stand-in: records the status and the single written body. */
function fakeRes() {
  const calls: { status?: number; headers?: unknown; body?: string } = {};
  const res = {
    headersSent: false,
    writeHead(status: number, headers?: unknown) {
      calls.status = status;
      calls.headers = headers;
      res.headersSent = true;
      return res;
    },
    end(body?: string) {
      calls.body = body;
      return res;
    },
  };
  return { res, calls };
}

describe('writeError', () => {
  it('writes the repo-standard body shape', () => {
    const { res, calls } = fakeRes();
    writeError(res as never, new CpError('credential_required', 'no inference credential'));
    expect(calls.status).toBe(400);
    expect(calls.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(calls.body!)).toEqual({
      error: 'credential_required',
      message: 'no inference credential',
    });
  });

  it('includes sessionId only when the error carries one', () => {
    const { res, calls } = fakeRes();
    writeError(res as never, new CpError('session_not_found', undefined, 'sid-1'));
    expect(JSON.parse(calls.body!)).toEqual({ error: 'session_not_found', sessionId: 'sid-1' });
  });

  it('merges extra fields into the body', () => {
    const { res, calls } = fakeRes();
    writeError(
      res as never,
      new CpError('sandbox_terminated', 'sandbox was deleted', undefined, { reason: 'deleted' }),
    );
    expect(calls.status).toBe(409);
    expect(JSON.parse(calls.body!)).toEqual({
      error: 'sandbox_terminated',
      message: 'sandbox was deleted',
      reason: 'deleted',
    });
  });

  it('never lets extra overwrite the core fields', () => {
    // `extra` is merged first and the core fields last: a handler passing `error`, `message` or
    // `sessionId` in extra cannot relabel the code a client branches on.
    const { res, calls } = fakeRes();
    writeError(
      res as never,
      new CpError('sandbox_terminated', 'sandbox was deleted', 'sid-1', {
        error: 'internal_error',
        message: 'forged',
        sessionId: 'sid-forged',
        reason: 'deleted',
      }),
    );
    expect(calls.status).toBe(409);
    expect(JSON.parse(calls.body!)).toEqual({
      error: 'sandbox_terminated',
      message: 'sandbox was deleted',
      sessionId: 'sid-1',
      reason: 'deleted',
    });
  });

  it('drops a message or sessionId supplied only through extra', () => {
    const { res, calls } = fakeRes();
    writeError(
      res as never,
      new CpError('sandbox_terminated', undefined, undefined, {
        message: 'forged',
        sessionId: 'sid-forged',
        reason: 'expired',
      }),
    );
    expect(JSON.parse(calls.body!)).toEqual({ error: 'sandbox_terminated', reason: 'expired' });
  });

  it('sends Retry-After when the error carries a whole number of seconds, and only then', () => {
    const { res, calls } = fakeRes();
    writeError(res as never, new CpError('no_active_slot', 'full', undefined, undefined, 600));
    expect(calls.status).toBe(409);
    expect(calls.headers).toEqual({ 'Content-Type': 'application/json', 'Retry-After': '600' });
    for (const bad of [-1, 1.5, Number.NaN]) {
      const r = fakeRes();
      writeError(r.res as never, new CpError('no_active_slot', 'full', undefined, undefined, bad));
      expect(r.calls.headers).toEqual({ 'Content-Type': 'application/json' });
    }
  });

  it('maps an unknown throwable to internal_error without leaking its message', () => {
    const { res, calls } = fakeRes();
    writeError(res as never, new Error('ECONNREFUSED redis://10.0.0.1:6379 password=hunter2'));
    expect(calls.status).toBe(500);
    // The message is deliberately dropped: an arbitrary throwable's text can carry connection
    // strings or a presented token, and this body goes to an arbitrary caller.
    expect(JSON.parse(calls.body!)).toEqual({ error: 'internal_error' });
  });

  it('does nothing once headers are already sent', () => {
    const { res, calls } = fakeRes();
    res.headersSent = true;
    writeError(res as never, new CpError('forbidden'));
    expect(calls.status).toBeUndefined();
  });
});
