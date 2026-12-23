import { randomUUID, type KeyObject } from 'node:crypto';
import { CpError } from './errors.js';
import { isSandboxModeName, type SandboxModeName } from './sandbox-store.js';
import { verifyJws } from './token.js';

/**
 * The sandbox token (SBX0 spec §4.3): a capability for ONE sandbox's workspace on ONE worker,
 * minted by the control plane's `sandbox` profile and verified by the relay with public keys only.
 * Its typ and audience are its own, so it can never pass as a session or API token, nor the reverse.
 */
export const SANDBOX_TOKEN_TYP = 'moca-sandbox+jwt';
export const SANDBOX_TOKEN_AUDIENCE = 'moca-sandbox';
export const DEFAULT_SANDBOX_ISSUER = 'sbx-control-plane';
export const SANDBOX_SCOPE_EXEC = 'exec';
/** A hint-only token (lease hints spec §7): the relay accepts it on LeaseHint alone. */
export const SANDBOX_SCOPE_LEASE_HINT = 'lease-hint';
export const LEASE_HINT_TOKEN_TTL_S = 300;
export type SandboxScope = typeof SANDBOX_SCOPE_EXEC | typeof SANDBOX_SCOPE_LEASE_HINT;
/** Clock skew the relay tolerates between itself and the control plane. */
export const SANDBOX_CLOCK_LEEWAY_S = 30;

export interface SandboxTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  tenant: string;
  /** The sandbox id. */
  sbx: string;
  /** The worker sandbox_id serving the sandbox's template (ExecRequest.sandbox_id). */
  wrk: string;
  /** The workspace key (Exec.workspace_key); equal to sbx. */
  wsk: string;
  scope: string[];
  /**
   * How the worker runs this sandbox's Execs, its mode epoch and the owner's idle timeout (0 = the
   * worker's default), from the record at mint time (lease-mode spec §8.2). The relay sets the
   * Exec's fields from these. A token minted before they existed reads as per-exec, 0, 0.
   */
  mode: SandboxModeName;
  mode_epoch: number;
  idle_timeout_s: number;
  /**
   * The owner's lease page-cache drop delay (0 = the worker's), which the relay sets on each Exec.
   * A token minted before it existed reads as 0.
   */
  cache_drop_s: number;
  iat: number;
  exp: number;
  jti: string;
}

export interface SandboxMintInput {
  sub: string;
  tenant: string;
  sbx: string;
  wrk: string;
  wsk: string;
  /** The record's mode fields; absent means per-exec, epoch 0, idle 0. */
  mode?: SandboxModeName;
  modeEpoch?: number;
  idleTimeoutS?: number;
  /** The record's cache drop, clamped to the ceiling; absent means 0. */
  cacheDropS?: number;
  /** The token's one scope; absent means exec. */
  scope?: SandboxScope;
  ttlSeconds: number;
  /** The sandbox's expiresAt (epoch s): no token outlives its sandbox (spec §5.4 invariant 2). */
  notAfter: number;
  iss: string;
  /** Epoch seconds. */
  now: number;
}

function bad(why: string): never {
  throw new CpError('token_invalid', why);
}

/** exp is the sooner of now + ttl and the sandbox's own expiry; none is minted for an ended one. */
function expiryFor(now: number, ttlS: number, notAfter: number): number {
  const exp = Math.min(now + ttlS, notAfter);
  if (exp <= now)
    throw new CpError('sandbox_terminated', 'sandbox has expired', undefined, {
      reason: 'expired',
    });
  return exp;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

type ModeClaims = Pick<SandboxTokenClaims, 'mode' | 'mode_epoch' | 'idle_timeout_s'>;

/**
 * The three mode claims, checked. `required: false` is the sandbox token, where a claim may be
 * absent (minted before it existed) and then defaults to the least it can grant; a claim that is
 * present is checked either way, so a malformed one never reads as the default.
 */
function modeClaims(c: Partial<ModeClaims>, required: boolean): ModeClaims {
  const missing = (f: keyof ModeClaims) => required && c[f] === undefined;
  if (missing('mode') || (c.mode !== undefined && !isSandboxModeName(c.mode))) {
    bad('token has no valid mode');
  }
  for (const f of ['mode_epoch', 'idle_timeout_s'] as const) {
    if (missing(f) || (c[f] !== undefined && !isCount(c[f]))) bad(`token has no valid ${f}`);
  }
  return {
    mode: c.mode ?? 'per-exec',
    mode_epoch: c.mode_epoch ?? 0,
    idle_timeout_s: c.idle_timeout_s ?? 0,
  };
}

/**
 * iss, aud, the identity strings, iat, jti and exp: what every sandbox-key token carries. `aud` is
 * the sandbox audience for the sandbox and set-mode tokens, the worker audience for the worker token.
 */
function commonClaims(
  c: Record<string, unknown>,
  fields: readonly string[],
  opts: { issuer: string; now?: number; leewayS?: number },
  aud: string = SANDBOX_TOKEN_AUDIENCE,
): void {
  if (c.aud !== aud) bad('wrong token audience');
  if (c.iss !== opts.issuer) bad('wrong token issuer');
  for (const f of fields) {
    const v = c[f];
    if (typeof v !== 'string' || v.length === 0) bad(`token has no ${f}`);
  }
  // Checked for type, so the returned claims are what their type says: nothing here is trusted as
  // a claims field that was not checked (the relay logs iat and jti; §3.5).
  if (typeof c.iat !== 'number') bad('token has no iat');
  if (typeof c.jti !== 'string') bad('token has no jti');
  if (typeof c.exp !== 'number') bad('token has no expiry');
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (now > c.exp + (opts.leewayS ?? SANDBOX_CLOCK_LEEWAY_S)) {
    throw new CpError('token_expired', 'token expired');
  }
}

export function mintSandboxToken(
  signer: { signJws(typ: string, claims: object): string },
  i: SandboxMintInput,
): { token: string; exp: number } {
  const exp = expiryFor(i.now, i.ttlSeconds, i.notAfter);
  const claims: SandboxTokenClaims = {
    iss: i.iss,
    aud: SANDBOX_TOKEN_AUDIENCE,
    sub: i.sub,
    tenant: i.tenant,
    sbx: i.sbx,
    wrk: i.wrk,
    wsk: i.wsk,
    scope: [i.scope ?? SANDBOX_SCOPE_EXEC],
    mode: i.mode ?? 'per-exec',
    mode_epoch: i.modeEpoch ?? 0,
    idle_timeout_s: i.idleTimeoutS ?? 0,
    cache_drop_s: i.cacheDropS ?? 0,
    iat: i.now,
    exp,
    jti: randomUUID(),
  };
  return { token: signer.signJws(SANDBOX_TOKEN_TYP, claims), exp };
}

/**
 * `scopes` is what the caller accepts, exec by default: a token whose scope holds none of them is
 * refused. A caller that accepts lease-hint must check claims.scope per call itself.
 */
export function verifySandboxToken(
  token: string,
  keys: Map<string, KeyObject>,
  opts: {
    issuer: string;
    now?: number;
    leewayS?: number;
    scopes?: readonly SandboxScope[];
  },
): SandboxTokenClaims {
  const c = verifyJws(token, keys, SANDBOX_TOKEN_TYP).claims;
  commonClaims(c, ['sub', 'tenant', 'sbx', 'wrk', 'wsk'], opts);
  const scopes = opts.scopes ?? [SANDBOX_SCOPE_EXEC];
  const scope = c.scope;
  if (!Array.isArray(scope) || !scopes.some((s) => scope.includes(s))) {
    bad(`token scope includes none of ${scopes.join(', ')}`);
  }
  if (c.cache_drop_s !== undefined && !isCount(c.cache_drop_s))
    bad('token has no valid cache_drop_s');
  return {
    ...c,
    ...modeClaims(c, false),
    cache_drop_s: c.cache_drop_s ?? 0,
  } as unknown as SandboxTokenClaims;
}

/**
 * The set-mode token (lease-mode spec §8.2): the signed mode and epoch of one `LeaseControl
 * set_mode`, minted by `PUT /v1/sandboxes/{id}/mode` and `POST .../mode-token` under the sandbox
 * signing key. Its typ is its own, so a sandbox token (an Exec capability) can never set a mode, and
 * this token can never run an Exec. Short-lived: it is sent once, right after it is minted.
 */
export const SANDBOX_MODE_TOKEN_TYP = 'moca-sandbox-mode+jwt';
export const SANDBOX_MODE_TOKEN_TTL_S = 300;

export interface SetModeClaims {
  iss: string;
  aud: string;
  sub: string;
  sbx: string;
  wrk: string;
  wsk: string;
  mode: SandboxModeName;
  mode_epoch: number;
  idle_timeout_s: number;
  iat: number;
  exp: number;
  jti: string;
}

export interface SetModeMintInput {
  sub: string;
  sbx: string;
  wrk: string;
  wsk: string;
  mode: SandboxModeName;
  modeEpoch: number;
  idleTimeoutS: number;
  /** The sandbox's expiresAt (epoch s): no token outlives its sandbox. */
  notAfter: number;
  iss: string;
  /** Epoch seconds. */
  now: number;
}

export function mintSetModeToken(
  signer: { signJws(typ: string, claims: object): string },
  i: SetModeMintInput,
): string {
  const claims: SetModeClaims = {
    iss: i.iss,
    aud: SANDBOX_TOKEN_AUDIENCE,
    sub: i.sub,
    sbx: i.sbx,
    wrk: i.wrk,
    wsk: i.wsk,
    mode: i.mode,
    mode_epoch: i.modeEpoch,
    idle_timeout_s: i.idleTimeoutS,
    iat: i.now,
    exp: expiryFor(i.now, SANDBOX_MODE_TOKEN_TTL_S, i.notAfter),
    jti: randomUUID(),
  };
  return signer.signJws(SANDBOX_MODE_TOKEN_TYP, claims);
}

/** Every claim is required: no set-mode token predates its claims. Same clock leeway as Exec's. */
export function verifySetModeToken(
  token: string,
  keys: Map<string, KeyObject>,
  opts: { issuer: string; now?: number; leewayS?: number },
): SetModeClaims {
  const c = verifyJws(token, keys, SANDBOX_MODE_TOKEN_TYP).claims;
  commonClaims(c, ['sub', 'sbx', 'wrk', 'wsk'], opts);
  return { ...c, ...modeClaims(c, true) } as unknown as SetModeClaims;
}

/**
 * The worker token (self-serve templates spec §3.1): admits ONE store-built worker to the relay,
 * minted by `POST /v1/hosts/{host}/workers/{worker}/token` for the host that built it, under the
 * sandbox signing key, and verified by the relay with the same public keys
 * (`SH_SANDBOX_TOKEN_PUBLIC_KEYS`). Its typ and audience are its own, so it can never run an Exec
 * or set a mode, and no sandbox or set-mode token can attach a worker.
 */
export const WORKER_TOKEN_TYP = 'moca-worker+jwt';
export const WORKER_TOKEN_AUDIENCE = 'moca-relay-worker';
/** The shape of a template worker's id (§3.4): `sbx_<template id, - as _>_<12 hex>`. */
export const TEMPLATE_WORKER_RE = /^sbx_[a-z0-9_]+_[0-9a-f]{12}$/;
const BUILD_ID_RE = /^sha256:[0-9a-f]{64}$/;

export interface WorkerTokenClaims {
  iss: string;
  aud: string;
  /** The worker id (the relay's Hello sandbox_id). */
  sub: string;
  /** The host that built it. */
  host: string;
  /** The build id (`sha256:…`). */
  bld: string;
  /**
   * The build's ownership epoch (host failover §6.2), from its ownership record when the token was
   * minted; absent on a token minted with no ownership store.
   */
  epoch?: number;
  iat: number;
  exp: number;
  jti: string;
}

export function mintWorkerToken(
  signer: { signJws(typ: string, claims: object): string },
  i: {
    iss: string;
    worker: string;
    host: string;
    buildId: string;
    /** Written as the `epoch` claim only when given. */
    epoch?: number;
    ttlSeconds: number;
    now: number;
  },
): { token: string; exp: number; jti: string } {
  const exp = i.now + i.ttlSeconds;
  const jti = randomUUID();
  const claims: WorkerTokenClaims = {
    iss: i.iss,
    aud: WORKER_TOKEN_AUDIENCE,
    sub: i.worker,
    host: i.host,
    bld: i.buildId,
    ...(i.epoch !== undefined ? { epoch: i.epoch } : {}),
    iat: i.now,
    exp,
    jti,
  };
  return { token: signer.signJws(WORKER_TOKEN_TYP, claims), exp, jti };
}

/**
 * Every claim but `epoch` is required, and the token must be for the worker presenting it. `epoch`
 * may be absent (minted with no ownership store); a present one is checked, so a malformed one never
 * reads as absent.
 */
export function verifyWorkerToken(
  token: string,
  keys: Map<string, KeyObject>,
  opts: { issuer: string; worker: string; now?: number; leewayS?: number },
): WorkerTokenClaims {
  const c = verifyJws(token, keys, WORKER_TOKEN_TYP).claims;
  commonClaims(c, ['sub', 'host', 'bld'], opts, WORKER_TOKEN_AUDIENCE);
  if (!BUILD_ID_RE.test(c.bld as string)) bad('token has no valid bld');
  if (c.epoch !== undefined && !isCount(c.epoch)) bad('token has no valid epoch');
  if (c.sub !== opts.worker) bad('token is for another worker');
  return {
    iss: c.iss as string,
    aud: c.aud as string,
    sub: c.sub as string,
    host: c.host as string,
    bld: c.bld as string,
    ...(c.epoch !== undefined ? { epoch: c.epoch as number } : {}),
    iat: c.iat as number,
    exp: c.exp as number,
    jti: c.jti as string,
  };
}
