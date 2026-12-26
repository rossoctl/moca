import { CpError, isTerminalState, type TurnState, type TurnStore } from '@moca/control-plane';
import { ClaimWaitError, type ClaimedTurn } from '@moca/harness/leaf-job-runner';
import type { LeafEnvelope } from '@moca/harness/run-leaf';
import { toResultRecord, writeResult, type RedisLike } from '@moca/harness/leaf-result-store';
import { buildConfig } from './server.js';
import { templateAuth, validateExchangeBody, waitOf, type TurnAuth } from './turn-auth.js';

export interface TurnClaimDeps {
  controlPlaneUrl: string;
  exchangeToken: string;
  /**
   * Structurally typed, so a test needs one function rather than a Redis. The real `TurnStore`
   * satisfies it. This is also the whole write surface the claim has: the worker owns the
   * `queued -> running` transition precisely because a deployment-wide shared bearer must not.
   */
  turns: Pick<TurnStore, 'markRunning'>;
  fetchImpl?: typeof fetch;
}

export interface DeadLetterDeps {
  turns: Pick<TurnStore, 'get' | 'finalize'>;
  resultStore: RedisLike;
  ttlSeconds: number;
  now?: () => string;
}

/**
 * Codes that mean "this turn must not run", as opposed to "this call failed" (§5.4).
 *
 * `session_not_found` belongs here too: `turn-exchange.ts` throws it for an unknown session, an
 * owner mismatch, or a tombstoned session, and all three are permanent -- a transient Redis outage
 * throws `redis_unavailable` instead. Treating it as a call failure burns three deliveries
 * (~4.5 min) before dead-lettering a turn whose answer could never have changed.
 */
const NOT_CLAIMABLE = new Set(['turn_not_found', 'turn_not_claimable', 'session_not_found']);

/**
 * A positive finite number off the exchange body, or undefined (#391).
 *
 * COERCED, not refused: `parseTurnSubmission` already rejected a non-positive `caps` at submission
 * and `turnExp` is minted here, so anything odd means a control plane older or newer than this
 * worker. Dropping it runs the turn uncapped, as before #391; throwing would make it unrunnable.
 *
 * A PRESENT but unusable value is logged, because dropping it silently degrades enforcement with no
 * trace at all: an operator would meet it as a turn that over-ran its cap rather than as a version
 * skew. Absent is the ordinary case (no cap was set) and says nothing.
 */
function positive(v: unknown, what: string): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (v !== undefined && v !== null) {
    console.warn(
      `[async] ignoring unusable ${what} ${JSON.stringify(v)}: this turn runs without it`,
    );
  }
  return undefined;
}

/**
 * §5.4's claim handshake. Returns `null` when the turn must not run -- cancelled, already terminal,
 * or gone -- and THROWS when the call itself failed, because the two have opposite consequences:
 * `null` acks the entry, a throw leaves it pending for another worker.
 *
 * Known limit (M1): because a throw leaves the entry pending, a control-plane outage lasting longer
 * than `maxAttempts` reclaim cycles (3 x 90 s) dead-letters queued turns as `lost`. A `503
 * host_unavailable` (a migrating worker, a drained build) is a wait, not an outage: it throws
 * ClaimWaitError, which hands the entry back unpenalised up to CLAIM_WAIT_CEILING_MS. Both numbers are
 * §6.2 fixed constants and §9.2 allows one operator knob, which SH_ASYNC_DRAIN spends. A `lost` turn
 * is visible on the record and counted; resubmission is the owner's.
 */
export async function claimTurn(
  turnId: string,
  deliveryCount: number,
  deps: TurnClaimDeps,
): Promise<ClaimedTurn | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let res: {
    status: number;
    headers?: { get(name: string): string | null };
    text(): Promise<string>;
  };
  try {
    res = (await fetchImpl(`${deps.controlPlaneUrl}/internal/turn-credentials`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deps.exchangeToken}`,
      },
      body: JSON.stringify({ turnId }),
    })) as unknown as typeof res;
  } catch {
    // Same rule as the session exchange: an unreachable control plane fails the claim and never
    // falls back to the environment (MU1 §9.2).
    throw new CpError('credential_unavailable', 'control plane unreachable');
  }

  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CpError('credential_unavailable', 'control plane returned a non-JSON body');
  }
  const body = (parsed ?? {}) as Record<string, unknown>;

  if (res.status !== 200) {
    const code = typeof body.error === 'string' ? body.error : '';
    // The turn itself is unrunnable: ack it. Anything else -- a 500 or a 503 -- is this CALL
    // failing, so the entry stays pending.
    if (NOT_CLAIMABLE.has(code)) return null;
    // A wait, not a failure (host failover plan 5, Task 8 re-review): the session's worker is being
    // migrated, or its build drained. The job runner hands the entry back with its attempt refunded
    // (ClaimWaitError), so a migration does not dead-letter a queued turn.
    if (code === 'host_unavailable')
      throw new ClaimWaitError(
        typeof body.message === 'string' ? body.message : 'the control plane asks to wait',
        waitOf(body, res.headers).retryAfterS,
      );
    throw new CpError('credential_unavailable', `control plane returned ${res.status}`);
  }

  // Echoed by contract (openapi: "so a response cannot be misattributed to another claim"). A
  // mismatch would run another turn's leaf under this entry's id.
  if (body.turnId !== turnId) {
    throw new CpError('credential_unavailable', 'control plane echoed a different turn');
  }
  const resolved = validateExchangeBody(body);
  if (typeof body.sessionId !== 'string' || !body.sessionId) {
    throw new CpError('credential_unavailable', 'control plane returned no session id');
  }
  const envelope = body.envelope;
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    throw new CpError('credential_unavailable', 'control plane returned no envelope');
  }
  // The envelope's session id is what runLeaf keys its Pi session on, and the record's is what the
  // result is written under: a disagreement would run the leaf in one session and answer in another.
  if ((envelope as Record<string, unknown>).sessionId !== body.sessionId) {
    throw new CpError('credential_unavailable', 'envelope session id does not match the record');
  }

  // Exchange first, THEN the state write -- see this file's header. markRunning re-checks
  // terminality, so a DELETE landing in between is refused here rather than stranding the record.
  const marked = await deps.turns.markRunning(turnId, deliveryCount);
  if (marked === 'refused') return null;

  // The turn's own caps (§4.3, #391). `tokens` rides into the leaf as `TurnConfig.budgetTokens`, so
  // the budget voter inside the run enforces it; `wallClock` is not read here at all -- the control
  // plane already clamped it into `turnExp` below, and a second copy of that arithmetic in the
  // worker is a second place for the two numbers to disagree.
  const caps = (body.caps ?? {}) as Record<string, unknown>;
  const budgetTokens = positive(caps.tokens, 'caps.tokens');
  // Hoisted beside the cap rather than spread inline, so the coercion and the value cannot diverge.
  const turnExp = positive(body.turnExp, 'turnExp');
  const auth: TurnAuth = {
    subject: String(body.subject ?? ''),
    sessionId: body.sessionId,
    credential: {
      mode: resolved.mode,
      value: resolved.anthropicAuthToken,
      ...(resolved.authHeader === 'x-api-key' ? { header: resolved.authHeader } : {}),
    },
    anthropicBaseUrl: resolved.anthropicBaseUrl,
    ...(resolved.configRef ? { configRef: resolved.configRef } : {}),
    ...(typeof resolved.sandboxTier === 'string' && resolved.sandboxTier
      ? { sandboxTier: resolved.sandboxTier }
      : {}),
    // A templated session's turn runs on its template's workers, pinned to its build and seeded,
    // queued or not (the dequeue exchange returns them as the session exchange does).
    ...templateAuth(resolved),
    ...(resolved.model ? { model: resolved.model } : {}),
    ...(budgetTokens ? { budgetTokens } : {}),
  };
  // `buildConfig` never reads `auth.configRef` -- the sync path merges it into the envelope
  // (`server.ts:612`, `:743`) and `runLeaf` reads `configRef` off the envelope, not off `TurnConfig`
  // (`run-leaf.ts:639`, `:830`; `LeafEnvelope.configRef`). Without this merge an async leaf would
  // run without the session's promoted CLAUDE.md / MCP / agent config while a sync `/turn` on the
  // same session gets all of it. Control-plane value last, same spread shape as the sync path, so
  // the record's digest wins over anything a stored envelope happened to carry.
  const envelopeWithConfig = {
    ...(envelope as Record<string, unknown>),
    ...(resolved.configRef ? { configRef: resolved.configRef } : {}),
  };
  return {
    envelope: envelopeWithConfig as unknown as LeafEnvelope,
    sessionId: body.sessionId,
    attempts: deliveryCount,
    // The deadline the control plane anchored at THIS dequeue, enforced by the job runner's
    // watchdog (#391). Not recomputed from `caps.wallClock`: the grants expire at this instant, so a
    // leaf outrunning it would fail with 401s instead of a clean `failed: budget`.
    ...(turnExp ? { turnExp } : {}),
    // The SAME builder the sync `/turn` path uses, so an async leaf and a sync one differ in how
    // they were admitted and in nothing else.
    config: buildConfig(auth),
  };
}

/**
 * The dead-letter write: a failed result the submitter can read, and a terminal record.
 *
 * It mints NO credential, and that is the point of it being separate from `claimTurn`. The branch
 * needs only the record's session id, and routing it through the exchange would issue and audit a
 * real credential for a turn that is never going to run.
 */
export async function deadLetterTurn(turnId: string, deps: DeadLetterDeps): Promise<void> {
  const rec = await deps.turns.get(turnId);
  // Already expired: there is nothing to answer and nothing to finalize. Acking the entry (the
  // caller's job) is the whole remaining action.
  //
  // Already terminal is the SAME refusal, not a special case: a terminal record outlives its
  // result (turn-store.ts's own TTL margin), so `rec` is still truthy on, say, a `done` turn whose
  // worker was killed before the ack. Without this check the write below would overwrite a correct
  // `done` result with `failed/error`, and `finalize` would then silently refuse (terminal states
  // compare-and-set) while this function reports success either way. Guarding here also protects
  // the periodic reaper, which calls this same path.
  if (!rec || isTerminalState(rec.state)) return;
  const now = deps.now ?? (() => new Date().toISOString());
  await writeResult(
    deps.resultStore,
    rec.sessionId,
    toResultRecord({ status: 'failed', reason: 'error' }, rec.sessionId, now()),
    deps.ttlSeconds,
    turnId,
  );
  // 'lost' is the state for a turn that was delivered and never finished (§5.1). finalize
  // compare-and-sets, so a `done` that landed first wins -- which is what makes this safe to call
  // from both the inline dead-letter branch and the periodic reaper.
  await deps.turns.finalize(turnId, 'lost' as TurnState, Date.now());
}
