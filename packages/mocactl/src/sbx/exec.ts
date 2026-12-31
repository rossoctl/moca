import {
  execEntry,
  execFailureText,
  ExecMachineryError,
  SandboxExecConn,
  type Exec,
  type ExecAttempt,
  type ExecConnOptions,
  type LeaseHint,
  type LeaseOpName,
  type LeaseSessionFields,
  type LeaseStatusView,
  type ProcessCall,
  type ReleaseOutcomeName,
  type SandboxModeName,
  type SandboxTokenGrant,
  type TokenFn,
} from '@moca/sandbox-client';
import { ApiError } from '../api/errors.js';
import { describeError } from '../core/messages.js';
import { sanitizeRemote } from '../core/sanitize.js';
import type { SandboxApiClient, SbxToken } from './api.js';
import { failed, type ExecRecordTarget, type SbxCtx } from './commands.js';
import { sleep as timerSleep } from '../core/time.js';
import { recordCall } from './recorder.js';
import { takeoverText, whyUnavailable } from './unavailable.js';

/**
 * A connection's lease calls (spec §8.3), as `SandboxExecConn` has them: an abort of `signal`
 * cancels the call, a LeaseControlError `cancelled` (P4-R12).
 */
export type LeaseControlFn = (
  op: LeaseOpName,
  setModeToken?: string,
  opts?: { signal?: AbortSignal; activity?: boolean },
) => Promise<LeaseStatusView>;

/**
 * Builds the gRPC connection; a seam so tests run the commands against a fake. `process` (plan 5)
 * is optional so that a fake for commands that make no process call need not have one.
 */
export type ExecFactory = (o: ExecConnOptions) => {
  exec: Exec;
  close(): void;
  leaseControl: LeaseControlFn;
  leaseKeepalive: (s?: LeaseSessionFields) => Promise<void>;
  /** One lease hint, never retried; optional so a fake need not have one. */
  leaseHint?: LeaseHintFn;
  process?: ProcessCall;
  /** Release of the sandbox's workspace (#338); optional so a fake need not have one. */
  release?: ReleaseFn;
};
/** The connection's lease hint: sent once; any failure is a lost hint. */
export type LeaseHintFn = (
  h: LeaseHint,
  opts?: { signal?: AbortSignal; deadlineMs?: number },
) => Promise<void>;
/** The connection's release call: what the worker did with the workspace. */
export type ReleaseFn = (o?: { signal?: AbortSignal }) => Promise<ReleaseOutcomeName>;
/** The real gRPC connection. */
export const defaultExecFactory: ExecFactory = (o) => {
  const c = new SandboxExecConn(o);
  return {
    exec: c.exec,
    close: c.close,
    leaseControl: c.leaseControl,
    leaseKeepalive: c.leaseKeepalive,
    leaseHint: c.leaseHint,
    process: c.process,
    release: c.release,
  };
};

/** A connection without lease hints (a test fake) fails a hint plainly. */
const noHint: LeaseHintFn = async () => {
  throw new Error('this connection has no lease hints');
};

/** A connection without release (a test fake, or a client before #338) fails a release plainly. */
const noRelease: ReleaseFn = async () => {
  throw new Error('this connection has no release call');
};

/** A connection without process calls (a test fake) fails a process call plainly. */
const noProcess: ProcessCall = async () => {
  throw new Error('this connection has no process calls');
};

/** Seconds of token life a held token must keep beyond what the connection asks (spec §6.5). */
const MIN_LEFT_S = 60;
/**
 * A first token shorter than this (the smallest lifetime `deploy/sbx/setup.sh` allows, 5 min) is
 * most likely cut by the sandbox's own expiry: the sandbox is looked up, so the connection can
 * tell the two apart and say "the sandbox expires in N s" (final review M1).
 */
const SHORT_TOKEN_S = 300;

/**
 * `iat` and `exp` from a JWT's payload, read WITHOUT verifying it: only to learn the token's
 * lifetime (the relay verifies it). Undefined for anything that is not a readable JWT.
 */
function jwtTimes(token: string): { iat: number; exp: number } | undefined {
  const payload = token.split('.')[1];
  if (!payload) return undefined;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      iat?: unknown;
      exp?: unknown;
    };
    return typeof c.iat === 'number' && typeof c.exp === 'number'
      ? { iat: c.iat, exp: c.exp }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `mode` claim of a sandbox token, read WITHOUT verifying it: informational only (which mode the
 * token was minted for; the relay and worker enforce it). Anything else is per-exec.
 */
export function jwtMode(token: string): SandboxModeName {
  const payload = token.split('.')[1];
  if (!payload) return 'per-exec';
  try {
    const m = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { mode?: unknown })
      .mode;
    return m === 'lease' || m === 'lease+processes' ? m : 'per-exec';
  } catch {
    return 'per-exec';
  }
}

/** What the connection needs of a minted token: `lifetimeS` is `exp − iat`, 0 if unreadable. */
export function grantOf(t: SbxToken): SandboxTokenGrant {
  const times = jwtTimes(t.token);
  const lifetimeS = times && times.exp > times.iat ? times.exp - times.iat : 0;
  return {
    token: t.token,
    expiresAt: t.expiresAt || times?.exp || 0,
    lifetimeS,
    ...(t.sandboxExpiresAt !== undefined ? { sandboxExpiresAt: t.sandboxExpiresAt } : {}),
  };
}

/** How long a token mint waits for the template's worker (template auto-install spec §7.4). */
export const MINT_WAIT_MS = 10 * 60_000;
/** A wait's length with no Retry-After, s: the mint's, the create's and the activation's. */
const RETRY_DEFAULT_S = 30;
/**
 * The mint's refusals that are a wait (§7.4): the control plane took a first-use lease and the
 * worker is starting (`template_not_active`), or a personal lease is waiting for room
 * (`no_active_slot`). `template_unavailable` is not: no worker starts without someone acting.
 */
const MINT_WAITS: ReadonlySet<string> = new Set(['template_not_active', 'no_active_slot']);

/**
 * `503 host_unavailable`: a build whose host is lost, waiting for another host to take it over
 * (host failover §6.4), or being drained, its move due (plan 4c D7). The mint, the create and the
 * activation wait on it; any other 503 is not a wait.
 */
export const hostUnavailableWaits = (err: unknown): boolean =>
  err instanceof ApiError && err.status === 503 && err.code === 'host_unavailable';

/** A mint refusal the wait takes (§7.4): MINT_WAITS' 409s, and `503 host_unavailable`. */
const mintWaits = (err: unknown): err is ApiError =>
  (err instanceof ApiError && err.status === 409 && MINT_WAITS.has(err.code)) ||
  hostUnavailableWaits(err);

/** A crash takeover's re-ask once it is due, s: a drain's and a migration's Retry-After. */
const TAKEOVER_DUE_RETRY_S = 5;
/**
 * How long past `until` a takeover is re-asked every TAKEOVER_DUE_RETRY_S, s: the move lands at the
 * sweep after it (up to 15 s), the new host starts the worker at its next wanted pass (up to 15 s),
 * then the worker attaches. Later, the takeover is overdue and the server's Retry-After holds.
 */
const TAKEOVER_DUE_WINDOW_S = 60;

/**
 * One wait after a refusal, ms: its Retry-After (at least 1 s, default 30), within `leftMs`. A
 * crash takeover's wait (`503 host_unavailable` with `until`, not stuck, draining or migrating)
 * ends at `until`, and for TAKEOVER_DUE_WINDOW_S after it re-asks every TAKEOVER_DUE_RETRY_S: the server's
 * Retry-After is `until` plus 30 s, so a client sleeping it asks again about 30 s after the move is
 * due (host failover §1.2's third option, release gate 2026-12-28, rossoctl/moca#1471). Given no
 * `nowMs`, the Retry-After alone.
 */
export const retryWaitMs = (err: ApiError, leftMs: number, nowMs?: number): number => {
  let ms = Math.max(1, err.retryAfterS ?? RETRY_DEFAULT_S) * 1000;
  if (
    nowMs !== undefined &&
    err.code === 'host_unavailable' &&
    err.until !== undefined &&
    err.stuck === undefined &&
    !err.draining &&
    !err.migrating
  ) {
    const toUntil = err.until * 1000 - nowMs;
    if (toUntil > 0) ms = Math.min(ms, Math.max(1000, toUntil));
    else if (-toUntil < TAKEOVER_DUE_WINDOW_S * 1000)
      ms = Math.min(ms, TAKEOVER_DUE_RETRY_S * 1000);
  }
  return Math.min(ms, leftMs);
};

/**
 * The line for `503 host_unavailable`, on each wait and on giving up (takeoverText): drained, the
 * move due by `until` or overdue; lost, the takeover due at `until` or overdue; or why no other
 * host can take the build over (`stuck`). `subject` names the host (default the sandbox's).
 */
export function hostUnavailableText(
  err: ApiError,
  nowMs: number,
  subject = "the sandbox's host",
  template?: string,
): string {
  return takeoverText(err, nowMs, subject, template);
}

/** A host_unavailable given up on after the wait: its own line, not the server's "retry after". */
export const gaveUp = (
  err: ApiError,
  nowMs: number,
  subject?: string,
  hint?: string,
  template?: string,
): ApiError =>
  err.code !== 'host_unavailable'
    ? err
    : new ApiError(
        err.source,
        err.status,
        err.code,
        hostUnavailableText(err, nowMs, subject, template) + (hint ? `; ${hint}` : ''),
        err.retryAfterS,
        err.causeCode,
        err.reason,
        {
          ...(err.until !== undefined ? { until: err.until } : {}),
          ...(err.stuck !== undefined ? { stuck: err.stuck } : {}),
          ...(err.draining ? { draining: true } : {}),
          ...(err.migrating ? { migrating: true } : {}),
        },
      );

/** How a token mint waits out a worker that is not attached (§7.4). */
export interface MintWait {
  /** Called before each wait, with the refusal's message and the wait. */
  onWait?: (message: string, waitMs: number) => void;
  /** The wait (default a timer, cleared on abort); `signal` ends it early. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** How long one mint waits in all before its last refusal is thrown (default MINT_WAIT_MS). */
  waitBudgetMs?: number;
  /**
   * The command's own cancel (Ctrl-C): ends every mint's wait, and its request, whichever caller
   * asked for the mint (the connection's own asks carry no signal). A per-call signal (a tool
   * call's) ends that call's mint as well.
   */
  waitSignal?: AbortSignal;
}

/** MCP tool calls and reads (`sbx get`) wait at most this long at the mint (§7.4). */
export const SHORT_MINT_WAIT_MS = 60_000;

/**
 * `sbx: <message>; waiting <n> s for the template's worker`, on the command's stderr (§7.4); the
 * command's sleep, and its Ctrl-C ending the wait.
 */
export function mintWaitOf(c: Pick<SbxCtx, 'io' | 'rt' | 'sleep' | 'signal'>): MintWait {
  return {
    onWait: (message, waitMs) =>
      c.io.err(
        `sbx: ${sanitizeRemote(message)}; waiting ${Math.ceil(waitMs / 1000)} s for the template's worker`,
      ),
    sleep: c.sleep ?? c.rt.sleep,
    ...(c.signal ? { waitSignal: c.signal } : {}),
  };
}

/**
 * The sandbox token for one sandbox, minted through the control plane (with the user's login) and
 * kept while it has `max(60, minValidS)` seconds left (SBX0 §6.4: the MCP server refreshes in
 * process; §6.5: an Exec's token covers its timeout plus 60 s). `force` re-mints, for the exec
 * client's one retry after a refusal. Concurrent asks share one mint, except that an activity ask
 * never shares a no-activity mint: it waits that one out and mints its own.
 *
 * A mint refused `409 template_not_active` or `409 no_active_slot` (the sandbox's worker is not
 * attached: starting, or waiting for room; §7.4), or `503 host_unavailable` (its host is lost and
 * the build waits for a takeover; host failover §6.4) is asked again after its Retry-After (default
 * 30 s), `wait.onWait` told each time, until `wait.waitBudgetMs` is spent: then that refusal is
 * thrown. Any other refusal is thrown at once.
 */
export function sandboxTokenFn(
  api: SandboxApiClient,
  id: string,
  now: () => number = Date.now,
  /** Called with each token minted, before any caller gets it (`sbx mcp` reads its mode). */
  onMint?: (t: SbxToken) => void,
  wait: MintWait = {},
): {
  token: TokenFn;
  /** The first mint; `activity` false for a read that must not count as use (`sbx get`). */
  first(signal?: AbortSignal, activity?: boolean): Promise<SbxToken>;
  /** A fresh activity mint now, whatever is held; `signal` stops this caller's wait (and its request). */
  force(signal?: AbortSignal): Promise<SbxToken>;
} {
  let cur: SbxToken | undefined;
  let curActivity = true;
  let pending: { p: Promise<SbxToken>; activity: boolean } | undefined;
  const mint = (activity: boolean, signal?: AbortSignal) =>
    // An ask already cancelled starts nothing: no mint, and no promise left to reject unobserved.
    signal?.aborted
      ? Promise.reject<SbxToken>(signal.reason)
      : untilAborted(mintShared(activity, signal), signal);
  const mintShared = async (activity: boolean, signal?: AbortSignal): Promise<SbxToken> => {
    // A no-activity mint in flight is not joined by an activity ask: wait it out, then mint.
    while (pending && activity && !pending.activity) await pending.p.catch(() => undefined);
    // An ask aborted during that wait starts nothing, and publishes no mint for others to join.
    signal?.throwIfAborted();
    if (pending) return pending.p;
    const entry = {
      activity,
      p: mintWaiting(activity, signal).then(
        (t) => {
          pending = undefined;
          cur = t;
          curActivity = activity;
          onMint?.(t);
          return t;
        },
        (err: unknown) => {
          pending = undefined;
          throw err;
        },
      ),
    };
    pending = entry;
    return entry.p;
  };
  const sleep = wait.sleep ?? timerSleep;
  const budget = wait.waitBudgetMs ?? MINT_WAIT_MS;
  /** One mint, asked again while the worker is not attached (§7.4), within the budget. */
  const mintWaiting = async (activity: boolean, callSignal?: AbortSignal): Promise<SbxToken> => {
    const signals = [callSignal, wait.waitSignal].filter((x): x is AbortSignal => !!x);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const start = now();
    // Time is what was slept or what the clock says passed, whichever is more: a fake sleep
    // that moves no clock still spends the budget.
    let slept = 0;
    for (;;) {
      try {
        return await api.mintSandboxToken(id, {
          ...(signal ? { signal } : {}),
          ...(activity ? {} : { activity: false }),
        });
      } catch (err) {
        if (!mintWaits(err)) throw err;
        const left = budget - Math.max(slept, now() - start);
        if (left <= 0) throw slept > 0 ? gaveUp(err, now()) : err;
        const waitMs = retryWaitMs(err, left, now());
        if (err.code === 'host_unavailable') wait.onWait?.(hostUnavailableText(err, now()), waitMs);
        else {
          // The why beside the message: memory short, stopped for a system-wide template (§7.4).
          const why = whyUnavailable(err.reason);
          wait.onWait?.(why ? `${err.message} (${why})` : err.message, waitMs);
        }
        await sleep(waitMs, signal);
        slept += waitMs;
        if (signal?.aborted) throw signal.reason;
      }
    }
  };
  const get = async (
    force: boolean,
    minValidS: number,
    activity: boolean,
    signal?: AbortSignal,
  ): Promise<SbxToken> => {
    const need = Math.max(MIN_LEFT_S, minValidS);
    // A command never runs on a token from a no-activity mint (spec §3.1): an activity ask
    // re-mints once, then reuses that token.
    if (force || !cur || cur.expiresAt - now() / 1000 < need || (activity && !curActivity)) {
      return mint(activity, signal);
    }
    return cur;
  };
  return {
    token: async ({ force, minValidS, activity, signal }) =>
      grantOf(await get(force, minValidS, activity, signal)),
    first: (signal?: AbortSignal, activity = true) => get(false, MIN_LEFT_S, activity, signal),
    force: (signal?: AbortSignal) => get(true, MIN_LEFT_S, true, signal),
  };
}

/**
 * `p`, or its signal's abort reason once `signal` aborts first: a caller that joined a mint
 * another caller started stops waiting on its own cancel, without cancelling the mint.
 */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => undefined); // never leave `p`'s own rejection unobserved
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export interface OpenedExec {
  exec: Exec;
  close(): void;
  leaseControl: LeaseControlFn;
  leaseKeepalive(s?: LeaseSessionFields): Promise<void>;
  leaseHint: LeaseHintFn;
  /** The process calls (plan 5, spec §7). */
  process: ProcessCall;
  /** Releases the sandbox's workspace on its worker (#338): only at the sandbox's end. */
  release: ReleaseFn;
  /**
   * Mints a fresh sandbox token now, as the next Exec would after a refusal (P5-R29). `signal`
   * (a cancelled tool call's) aborts it.
   */
  remint(signal?: AbortSignal): Promise<void>;
  /** The first token, minted before dialing: where to dial and which worker and workspace. */
  token: SbxToken;
  /** The token's lifetime (`exp − iat`), 0 if unreadable: the default timeout is this minus 60. */
  lifetimeS: number;
}

/**
 * One sandbox's Exec function. The first mint happens here, so a terminated sandbox fails early and
 * readably (an `ApiError`, which `execFailed` reports as the control plane's answer).
 */
export async function openExec(
  ctx: { api: SandboxApiClient; execRecord?: ExecRecordTarget },
  id: string,
  factory: ExecFactory = defaultExecFactory,
  o: {
    /** The client-side backstop beyond each Exec's timeout (sandbox-client's default: 90 s). */
    backstopMarginS?: number;
    /** The sandbox's expiresAt, when the caller already has it; else looked up if need be. */
    sandboxExpiresAt?: number;
    /** Called with each sandbox token minted, the first included. */
    onToken?: (t: SbxToken) => void;
    /** The connection's `Exec.keepalive` (default false). */
    keepalive?: ExecConnOptions['keepalive'];
    /** Aborts the opening's requests: the first token mint and the expiry lookup. */
    signal?: AbortSignal;
    /** The first mint's activity hint (default true); false for a read (`sbx get`). */
    activity?: boolean;
    /** `Exec.session_id` on every Exec (the MCP server's session). */
    sessionId?: string;
  } & MintWait = {},
): Promise<OpenedExec> {
  const api = ctx.api;
  const t = sandboxTokenFn(api, id, Date.now, o.onToken, {
    ...(o.onWait ? { onWait: o.onWait } : {}),
    ...(o.sleep ? { sleep: o.sleep } : {}),
    ...(o.waitBudgetMs !== undefined ? { waitBudgetMs: o.waitBudgetMs } : {}),
    ...(o.waitSignal ? { waitSignal: o.waitSignal } : {}),
  });
  const first = await t.first(o.signal, o.activity ?? true);
  let sandboxExpiresAt = o.sandboxExpiresAt;
  const life = grantOf(first).lifetimeS;
  if (sandboxExpiresAt === undefined && life > 0 && life < SHORT_TOKEN_S) {
    // Best effort: without it, a short token is only reported as a short lifetime.
    sandboxExpiresAt = await api.getSandbox(id, o.signal ? { signal: o.signal } : {}).then(
      (s) => s.expiresAt,
      () => undefined,
    );
  }
  const c = factory({
    addr: first.execEndpoint,
    tls: true,
    ...(first.execCa ? { caPem: first.execCa } : {}),
    sandboxId: first.wrk,
    workspaceKey: first.wsk,
    token: t.token,
    ...(o.backstopMarginS !== undefined ? { backstopMarginS: o.backstopMarginS } : {}),
    ...(sandboxExpiresAt ? { sandboxExpiresAt } : {}),
    ...(o.keepalive !== undefined ? { keepalive: o.keepalive } : {}),
    ...(o.sessionId !== undefined ? { sessionId: o.sessionId } : {}),
  });
  const tag = execTagger(ctx.execRecord, id);
  // A draining worker's refusal (decision 9), a shared-workspace worker's before its Adopt
  // (host failover §6.2), or the relay's with no worker attached (#1471): the command never started, so it is sent once more, after a fresh
  // mint, which waits for the worker to be attached again (§7.4). Both tries are one Exec of the
  // command's: one correlation id, each attempt recorded once under it, as the connection's own
  // retry after a token refusal is.
  const exec: Exec = async (command, opts) => {
    const tagged = tag ? tag(opts) : opts;
    try {
      return await c.exec(command, tagged);
    } catch (err) {
      if (!workerRefusedRetryable(err)) throw err;
      // An activity mint, whatever the opening's hint: an Exec's own token ask is always activity
      // (sandbox-client's exec path), so this asks only what the Exec itself already did, and an
      // `activity: false` opening's reads and deletes never reach here.
      await t.force(opts?.signal);
      return c.exec(command, tagged);
    }
  };
  const process: ProcessCall = c.process
    ? tag
      ? (op, args, opts) => c.process!(op, args, tag(opts))
      : c.process
    : noProcess;
  return {
    exec,
    close: c.close,
    leaseControl: c.leaseControl,
    leaseKeepalive: c.leaseKeepalive,
    leaseHint: c.leaseHint ?? noHint,
    process,
    release: c.release ?? noRelease,
    remint: async (signal?: AbortSignal) => {
      await t.force(signal);
    },
    token: first,
    lifetimeS: grantOf(first).lifetimeS,
  };
}

/**
 * The flight recorder's `exec` line (format 2) for each attempt of a command's Execs, and each
 * Exec's correlation id (`<invocation>:<k>`, sent as CALL_ID_HEADER): undefined when the command
 * records none. Never the command, its output or a token.
 */
function execTagger(r: ExecRecordTarget | undefined, sandboxId: string) {
  if (!r) return undefined;
  let k = 0;
  return <T extends { callId?: string; onAttempt?: (a: ExecAttempt) => void }>(
    opts: T | undefined,
  ): T =>
    ({
      ...opts,
      callId: opts?.callId ?? `${r.invocation}:${++k}`,
      onAttempt: (a: ExecAttempt) => {
        recordCall(r.stateDir, sandboxId, {
          v: 2,
          event: 'exec',
          ts: new Date(a.start).toISOString(),
          sbx: sandboxId,
          command: r.command,
          invocation: r.invocation,
          ...execEntry(a),
          run: r.run ?? null,
        });
        opts?.onAttempt?.(a);
      },
    }) as T;
}

/** `sbx run`'s exit for a sandbox failure: neither the command's code nor its timeout. */
const EXIT_SANDBOX_FAILED = 125;
/** `sbx run`'s exit for a command that timed out or was killed (spec §6.1). */
export const EXIT_KILLED = 124;
/**
 * `sbx run`'s exit when the sandbox refused the command before it started, every try: the
 * relay's in-flight cap or the template worker's capacity (`memory-budget:`,
 * `max-runs:`, `busy: queue full`). Nothing ran, so a caller may run it again later. 75 is
 * sysexits' EX_TEMPFAIL.
 */
export const EXIT_BUSY = 75;

/** grpc-js's status.UNAVAILABLE and status.UNKNOWN (mocactl does not depend on grpc-js). */
const GRPC_UNAVAILABLE = 14;
const GRPC_UNKNOWN = 2;

/**
 * Whether an Exec was refused before its command started by a draining worker
 * (`worker_stopping:`) or by a shared-workspace worker whose Adopt has not returned
 * (`worker_starting:`), each of which the relay sends as UNAVAILABLE, or by the relay itself for a
 * sandbox with no worker attached (`no live worker for sandbox`, UNKNOWN with no event: it routed
 * nothing; an undo's restart or a takeover's start, #1471): safe to send once more after a fresh
 * mint, which waits for the worker to be attached.
 */
export function workerRefusedRetryable(err: unknown): boolean {
  if (!(err instanceof ExecMachineryError) || err.mayHaveRun) return false;
  const wire = err.wire ?? '';
  if (err.grpcCode === GRPC_UNKNOWN) return wire.startsWith('no live worker for sandbox ');
  if (err.grpcCode !== GRPC_UNAVAILABLE) return false;
  return wire.startsWith('worker_stopping:') || wire.startsWith('worker_starting:');
}

/** Whether an Exec failed before its command started, for want of capacity: safe to send again. */
export function refusedBeforeStart(err: unknown): boolean {
  return (
    err instanceof ExecMachineryError &&
    (err.kind === 'busy' || err.kind === 'template_busy') &&
    !err.mayHaveRun
  );
}

/**
 * The exit for an error from `openExec` or from an Exec: never the command's outcome.
 * - an `ApiError` (the token mint: a terminated sandbox, the login) goes through `failed`, so a
 *   401 whose retry refresh failed names the real cause (exit 1, 3 or 4);
 * - an abort (Ctrl-C) is 130;
 * - any other (`ExecMachineryError`, `ExecRefusedError`, a dropped connection) is 125. Nothing is
 *   retried here: a started command is never run twice.
 */
export function execFailed(c: SbxCtx, err: unknown): number {
  if (err instanceof ApiError) return failed(c, err);
  if (c.signal?.aborted) return 130;
  c.io.err(`sbx: ${sandboxFailureText(err)}`);
  return EXIT_SANDBOX_FAILED;
}

/** One line for a failure that was not the command's outcome: sandbox-client's text, for a person. */
export function sandboxFailureText(err: unknown): string {
  // The relay's and worker's messages are remote text: sanitized before they reach a terminal.
  const text = execFailureText(err, { audience: 'cli' });
  return text !== undefined ? sanitizeRemote(text) : `sandbox failure: ${describeError(err)}`;
}
