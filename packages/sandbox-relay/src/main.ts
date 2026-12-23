import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import {
  Server,
  ServerCredentials,
  status,
  type ChannelOptions,
  type Metadata,
  type ServerDuplexStream,
  type ServerWritableStream,
  type ServerUnaryCall,
  type sendUnaryData,
} from '@grpc/grpc-js';
import {
  SandboxWorkerService,
  SandboxExecService,
  type SandboxWorkerServer,
  type SandboxExecServer,
  type WorkerFrame,
  type ServerFrame,
  type ExecRequest,
  type ExecEvent,
  type AbortRequest,
  type AbortResponse,
  type LeaseControlRequest,
  type LeaseControlResponse,
  type LeaseHintRequest,
  type LeaseHintResponse,
  type LeaseKeepaliveRequest,
  type LeaseKeepaliveResponse,
  type ReleaseRequest,
  type ReleaseResponse,
  MAX_EXEC_MESSAGE_BYTES,
  SandboxMode,
  ExecKind,
} from '@moca/k8s-sandbox';
import { RedisRecordStore, affinityTimings } from '@moca/harness';
import {
  ATTACH_CLOCK_LEEWAY_S,
  CpError,
  SANDBOX_CLOCK_LEEWAY_S,
  SANDBOX_SCOPE_EXEC,
  SANDBOX_SCOPE_LEASE_HINT,
  TEMPLATE_WORKER_RE,
  RedisBuildOwners,
  guardSchemaVersion,
  verifyAttachToken,
  type OwnerRedisLike,
  type SandboxScope,
  type SandboxTokenClaims,
} from '@moca/control-plane';
import { keepReceived, receivedOf } from './received-request.js';
import {
  createRelay,
  LEASE_HINT_MAX_BYTES,
  PRESENCE_REFRESH_MS,
  type Relay,
  type RelayDeps,
  type AttachStream,
  type AttachVerifier,
  type DetachMarks,
} from './relay.js';
import {
  DEFAULT_SANDBOX_MAX_INFLIGHT,
  keysetFromEnv,
  makeSandboxTokenVerifier,
  makeSetModeTokenVerifier,
  makeWorkerTokenVerifier,
  sandboxMaxInflight,
  type SandboxVerifier,
  type SetModeVerifier,
} from './sandbox-auth.js';
import { failExecStream, grpcError, pumpExec } from './exec-stream.js';
import {
  SANDBOX_DRAIN_GRACE_S,
  callIdFrom,
  finished,
  leaseOpName,
  makeAudit,
  makeSandboxCaller,
  type LeaseTimeoutsMs,
} from './sandbox-caller.js';
import {
  buildControlServer,
  listenControl,
  makeReleaseTokenValidator,
} from './control-listener.js';

export { grpcError } from './exec-stream.js';
export { SANDBOX_DRAIN_GRACE_S, armDeadline } from './sandbox-caller.js';

/** Relay server dependencies: the relay's own, plus the SandboxExec caller checks (MI1 §5 R5, SBX0 §3). */
export interface RelayServerDeps extends RelayDeps {
  validateExecToken: (presented: string | undefined) => boolean;
  /** Sandbox tokens (SBX0 §3.2). Omitted: only the harness's exec token is accepted. */
  verifySandboxToken?: SandboxVerifier;
  /** Set-mode tokens, for LeaseControl set_mode (lease-mode §8.2). Omitted: every set_mode is refused. */
  verifySetModeToken?: SetModeVerifier;
  /**
   * LeaseControl's per-op timeouts. Defaults to 15 s for status and 31 min (the worker's
   * LeaseGraceLimit plus 60 s) for the mutate ops; tests set short ones.
   */
  leaseTimeoutsMs?: LeaseTimeoutsMs;
  /** How long a Release waits for the worker's answer. Defaults to 15 s; tests set a short one. */
  releaseTimeoutMs?: number;
  /** In-flight Execs admitted per `sbx` (SBX0 §3.6). Defaults to 2. */
  sandboxMaxInflight?: number;
  /** Seconds past a token's `exp` at which its running Exec is cancelled. Defaults to 30; tests set 0. */
  sandboxLeewayS?: number;
  /**
   * Seconds after that cancel at which an Exec the worker never acknowledged gives back its in-flight
   * slot and its Abort ownership anyway. Defaults to 60.
   */
  sandboxDrainGraceS?: number;
  /** The key of the per-sandbox req_id mapping (workerReqId). Defaults to 32 random bytes per boot. */
  sandboxReqIdKey?: Buffer;
  /** Where the sandbox Exec audit lines go (SBX0 §3.5). Defaults to stdout. */
  log?: (line: string) => void;
  /** SH_SANDBOX_AUDIT_COMMANDS=1: audit lines carry the command's first 200 bytes (SBX0 §3.5). */
  sandboxAuditCommands?: boolean;
  /**
   * The control listener's release-only bearer (#338, control-listener.ts), from
   * makeReleaseTokenValidator. Required when the listener is on; unused otherwise.
   */
  releaseAuth?: { validate: (presented: string | undefined) => boolean };
}

/**
 * Reserved sandbox ID names (configuration keys, not sandboxes). These must be excluded from both
 * the directory lookup and the env-var fallback to prevent them being used as actual sandbox tokens.
 * For example, 'DIR' must not resolve to SH_RELAY_TOKEN_DIR.
 */
const RESERVED_SANDBOX_IDS = new Set(['DIR']);

/**
 * The SandboxExec caller check. FAIL-CLOSED: with no MOCA_RELAY_EXEC_TOKEN there is no valid caller,
 * so building the validator throws and the relay does not boot. The token is the WORKERS' credential
 * and must be distinct from every sandbox's SH_RELAY_TOKEN[_<id>] (spec R5): a relay configured with
 * an exec token equal to any of them also refuses to boot, and the error names the variables, never
 * the value. Constant-time, length-checked first.
 */
export function makeExecTokenValidator(
  env: NodeJS.ProcessEnv,
): (presented: string | undefined) => boolean {
  const expected = env.MOCA_RELAY_EXEC_TOKEN;
  if (!expected) {
    throw new Error(
      'MOCA_RELAY_EXEC_TOKEN is required: the relay refuses unauthenticated SandboxExec',
    );
  }
  const clashes = Object.keys(env)
    .filter((k) => {
      if (k === 'SH_RELAY_TOKEN') return env[k] === expected;
      if (!k.startsWith('SH_RELAY_TOKEN_')) return false;
      const suffix = k.slice('SH_RELAY_TOKEN_'.length);
      if (RESERVED_SANDBOX_IDS.has(suffix)) return false;
      return env[k] === expected;
    })
    .sort();
  if (clashes.length > 0) {
    throw new Error(
      `MOCA_RELAY_EXEC_TOKEN must differ from every sandbox token, but equals ${clashes.join(', ')}`,
    );
  }
  const want = Buffer.from(expected);
  return (presented) => {
    if (!presented) return false;
    const got = Buffer.from(presented);
    return got.length === want.length && timingSafeEqual(got, want);
  };
}

function bearerOf(md: Metadata): string | undefined {
  const v = md.get('authorization')[0];
  return typeof v === 'string' && v.startsWith('Bearer ') ? v.slice('Bearer '.length) : undefined;
}

function unauthenticated(): Error & { code: number; details: string } {
  // The message never contains the presented value.
  return grpcError(status.UNAUTHENTICATED, 'exec authentication failed');
}

/**
 * The boot rule (SBX0 §3.3). FAIL-CLOSED: the relay serves SandboxExec only if at least one caller
 * credential is configured -- the harness's MOCA_RELAY_EXEC_TOKEN, or the sandbox control plane's
 * public keys (with their issuer). With neither there is no valid caller, and the relay does not
 * boot. Each credential keeps its own boot checks: makeExecTokenValidator's clash rules, the
 * keyset's parse. SH_SANDBOX_MAX_INFLIGHT is checked here too, so a bad value fails the boot.
 */
export function makeExecAuth(
  env: NodeJS.ProcessEnv,
): Pick<
  RelayServerDeps,
  | 'validateExecToken'
  | 'verifySandboxToken'
  | 'verifySetModeToken'
  | 'sandboxMaxInflight'
  | 'sandboxAuditCommands'
> {
  const verifySandboxToken = makeSandboxTokenVerifier(env);
  const verifySetModeToken = makeSetModeTokenVerifier(env);
  const maxInflight = sandboxMaxInflight(env);
  if (!env.MOCA_RELAY_EXEC_TOKEN && !verifySandboxToken) {
    throw new Error(
      'MOCA_RELAY_EXEC_TOKEN or SH_SANDBOX_TOKEN_PUBLIC_KEYS is required: the relay refuses unauthenticated SandboxExec',
    );
  }
  const validateExecToken = env.MOCA_RELAY_EXEC_TOKEN ? makeExecTokenValidator(env) : () => false;
  return {
    validateExecToken,
    ...(verifySandboxToken
      ? {
          verifySandboxToken,
          ...(verifySetModeToken ? { verifySetModeToken } : {}),
          sandboxMaxInflight: maxInflight,
          // Exactly "1": an operator debug flag, so anything else is off.
          ...(env.SH_SANDBOX_AUDIT_COMMANDS === '1' ? { sandboxAuditCommands: true } : {}),
        }
      : {}),
  };
}

type ExecAuth = Pick<
  RelayServerDeps,
  | 'validateExecToken'
  | 'verifySandboxToken'
  | 'verifySetModeToken'
  | 'leaseTimeoutsMs'
  | 'releaseTimeoutMs'
  | 'sandboxMaxInflight'
  | 'sandboxLeewayS'
  | 'sandboxDrainGraceS'
  | 'sandboxReqIdKey'
  | 'log'
  | 'sandboxAuditCommands'
  | 'timers'
>;

type ExecCaller =
  | { kind: 'harness' }
  | { kind: 'sandbox'; claims: SandboxTokenClaims }
  | { kind: 'denied'; claims: SandboxTokenClaims }
  | { kind: 'none'; reason?: string };

/** A verified sandbox token without the scope a route needs: a hint-only token off LeaseHint. */
const SCOPE_NO_EXEC = 'token scope does not include exec';

/**
 * The caller classification (SBX0 §3.1), first match wins: the harness's exec token (unrestricted,
 * exactly as before), then a sandbox token, else nobody. A sandbox token whose scope holds none of
 * `accepts` (exec, unless the route says otherwise) is `denied`: answered PERMISSION_DENIED.
 * `reason` is set only when a sandbox verifier looked at the token, and is for the refusal log
 * alone.
 */
function execCaller(
  md: Metadata,
  auth: ExecAuth,
  accepts: readonly SandboxScope[] = [SANDBOX_SCOPE_EXEC],
): ExecCaller {
  const presented = bearerOf(md);
  if (auth.validateExecToken(presented)) return { kind: 'harness' };
  if (!auth.verifySandboxToken) return { kind: 'none' };
  const v = auth.verifySandboxToken(presented);
  if (!v.claims) return { kind: 'none', reason: v.reason };
  // A token's scope can hold values this relay does not know, so it is compared as strings.
  const accepted: readonly string[] = accepts;
  return v.claims.scope.some((s) => accepted.includes(s))
    ? { kind: 'sandbox', claims: v.claims }
    : { kind: 'denied', claims: v.claims };
}

/**
 * Server-side keepalive, for two reasons.
 *
 * - SBX0 §3.4: some load balancers in front of a cluster router close a TCP connection after a short
 *   idle period -- one was measured at 50 s -- so an Exec whose command prints nothing would die
 *   mid-command. The relay pings every connection instead.
 * - #439: a P4 host whose network drops without a TCP close leaves its Attach stream open on the
 *   relay, which then refuses the host's reconnect as a duplicate sandbox id and keeps its presence
 *   record, until the router's idle timeout (5 m on the passthrough Route) closes the tunnel. A PING
 *   the peer never acks destroys the connection within timeMs + timeoutMs instead, and the stream's
 *   teardown removes presence. The proxies in front of the relay do not change this: the
 *   passthrough router forwards the TLS bytes untouched, and the ghostunnel sidecar is an L4 TLS
 *   proxy that terminates TLS and forwards the plaintext bytes to the relay without parsing HTTP/2.
 *   Neither answers a PING itself, so the relay's PINGs reach the worker and only the worker acks
 *   them: a dead host behind them goes unanswered exactly as a direct one would.
 *
 * These are the two keepalive options grpc-js 1.14's server reads; it pings whether or not a call is
 * open. It has no server-side ping policy: it never reads grpc.http2.min_ping_interval_without_data_ms,
 * and reads grpc.keepalive_permit_without_calls only on a client, so setting either here would do
 * nothing. The workers' own 30 s client pings (remote-worker/internal/session/dial.go) are therefore
 * never answered with GOAWAY too_many_pings; keepalive-dead-peer.transport.test.ts pins that.
 */
export interface Keepalive {
  timeMs: number;
  timeoutMs: number;
}
export const RELAY_KEEPALIVE = { timeMs: 20_000, timeoutMs: 10_000 } as const;

/** The largest delay a Node timer holds; grpc-js also reads this keepalive time as "off". */
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * The env floor, so a value meant as seconds (`20`) is refused rather than pinging every 20 ms. The
 * explicit `keepalive` option of startRelay is not bound by it, which is how tests use smaller values.
 */
export const MIN_KEEPALIVE_MS = 1_000;

function keepaliveMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim();
  const n = Number(v);
  // Boot errors name variables, not values, everywhere here.
  if (!/^[1-9][0-9]*$/.test(v) || !Number.isSafeInteger(n) || n >= MAX_TIMER_MS) {
    throw new Error(`${name} must be a positive integer of milliseconds below ${MAX_TIMER_MS}`);
  }
  if (n < MIN_KEEPALIVE_MS) {
    throw new Error(
      `${name} is in milliseconds and must be at least ${MIN_KEEPALIVE_MS} (1 s); a value meant as seconds is refused`,
    );
  }
  return n;
}

/**
 * MOCA_RELAY_KEEPALIVE_TIME_MS and MOCA_RELAY_KEEPALIVE_TIMEOUT_MS: unset or empty is the default
 * (RELAY_KEEPALIVE), anything else must be an integer of milliseconds from MIN_KEEPALIVE_MS up to
 * below MAX_TIMER_MS (which grpc-js reads as keepalive off), or the relay does not boot. Keepalive
 * cannot be turned off here: both reasons above hold on every deployment.
 */
export function relayKeepalive(env: NodeJS.ProcessEnv): Keepalive {
  return {
    timeMs: keepaliveMs(env, 'MOCA_RELAY_KEEPALIVE_TIME_MS', RELAY_KEEPALIVE.timeMs),
    timeoutMs: keepaliveMs(env, 'MOCA_RELAY_KEEPALIVE_TIMEOUT_MS', RELAY_KEEPALIVE.timeoutMs),
  };
}

/**
 * SH_FAILOVER (host failover §6.2): `1` turns on the relay's build ownership check; unset, `0` or
 * empty is off; anything else is a boot error. The parse rule of SH_WORKER_TOKENS.
 */
export function relayFailover(env: NodeJS.ProcessEnv): boolean {
  const on = env.SH_FAILOVER ?? '';
  if (on !== '' && on !== '0' && on !== '1') throw new Error('SH_FAILOVER must be 1, 0 or empty');
  return on === '1';
}

export function relayServerOptions(keepalive: Keepalive = RELAY_KEEPALIVE): ChannelOptions {
  return {
    // Raise the ingress limit above gRPC's 4 MiB default. This is the hop that rejects an
    // oversized write today: the harness's ExecRequest carries base64 stdin at 4/3 of the
    // file, so a file the read path can return (DEFAULT_OUTPUT_CAP, 8 MiB) needs ~10.7 MiB
    // here. MAX_EXEC_MESSAGE_BYTES is shared with the Go worker's session.MaxRecvMsgBytes
    // and pinned equal to it — a relay that accepts more than the worker would forward a
    // payload the worker refuses on its Attach stream, killing every exec on it (#173 item 2).
    'grpc.max_receive_message_length': MAX_EXEC_MESSAGE_BYTES,
    'grpc.keepalive_time_ms': keepalive.timeMs,
    'grpc.keepalive_timeout_ms': keepalive.timeoutMs,
  };
}

function newServer(keepalive?: Keepalive): Server {
  return new Server(relayServerOptions(keepalive));
}

function addWorkerService(server: Server, relay: ReturnType<typeof createRelay>): void {
  const workerImpl: SandboxWorkerServer = {
    // AttachStream types metadata.get() as returning string[]; grpc-js's real
    // Metadata.get() returns MetadataValue[] (string | Buffer). The relay only
    // ever reads a bearer token (always sent as a string by well-behaved
    // clients), so the cast is safe here without widening relay.ts's contract.
    attach: (call: ServerDuplexStream<WorkerFrame, ServerFrame>) =>
      relay.onAttach(call as unknown as AttachStream),
  };
  server.addService(SandboxWorkerService, workerImpl);
}

/** The lease calls are a sandbox's own (lease-mode §8.2): the harness never uses leases. */
const HARNESS_NO_LEASES = 'lease calls not permitted: the harness never uses leases';

/**
 * The refusal of a non-sandbox caller, from one mapping so the logged reason and the answer agree:
 * PERMISSION_DENIED for the harness and a token without the scope, else UNAUTHENTICATED. `reason`
 * is undefined for a token no verifier looked at, which is not logged.
 */
function refusalOf(
  caller: Exclude<ExecCaller, { kind: 'sandbox' }>,
  harnessWhy: string,
): { reason: string | undefined; error: Error } {
  if (caller.kind === 'harness') {
    return { reason: harnessWhy, error: grpcError(status.PERMISSION_DENIED, harnessWhy) };
  }
  if (caller.kind === 'denied') {
    return { reason: SCOPE_NO_EXEC, error: grpcError(status.PERMISSION_DENIED, SCOPE_NO_EXEC) };
  }
  return { reason: caller.reason, error: unauthenticated() };
}

/**
 * The bytes of a LeaseHint or LeaseKeepalive as received, or the error to answer: INVALID_ARGUMENT
 * over LEASE_HINT_MAX_BYTES (both are forwarded to the worker as received, so the relay bounds what
 * a token holder can push down the stream), or INTERNAL when keepReceived did not record them (only
 * a server built without it): re-encoding instead would drop the fields this relay does not know.
 */
function leaseRequestBytes(what: string, request: object): Uint8Array | Error {
  const got = receivedOf(request);
  if (got && got.size > LEASE_HINT_MAX_BYTES) {
    return grpcError(
      status.INVALID_ARGUMENT,
      `${what} too large: ${got.size} bytes (at most ${LEASE_HINT_MAX_BYTES})`,
    );
  }
  if (!got?.bytes) return grpcError(status.INTERNAL, `${what}: the request bytes were not kept`);
  return got.bytes;
}

/**
 * Release is a sandbox's own call here (#338): the harness's exec token is unrestricted, so it never
 * carries a release; the control plane's release comes with its own release-only bearer.
 */
const HARNESS_NO_RELEASE = 'release not permitted: the harness exec token never releases';

function addExecService(server: Server, relay: Relay, auth: ExecAuth): void {
  // Audit lines (SBX0 §3.5) only on a relay with sandbox keys, so a MOCA relay's output is
  // unchanged. Fixed reasons, the token's sub and sbx only when it verified; never the token.
  const audit = makeAudit(
    auth.verifySandboxToken ? (auth.log ?? ((l: string) => console.log(l))) : undefined,
    auth.sandboxAuditCommands === true,
  );
  const sandbox = makeSandboxCaller(relay, {
    maxInflight: auth.sandboxMaxInflight ?? DEFAULT_SANDBOX_MAX_INFLIGHT,
    leewayS: auth.sandboxLeewayS ?? SANDBOX_CLOCK_LEEWAY_S,
    drainGraceS: auth.sandboxDrainGraceS ?? SANDBOX_DRAIN_GRACE_S,
    // Never leaves this process. A new one at each boot changes every wid, which costs nothing: a
    // sandbox client re-sends a req_id only for a call that never started (SBX0 §6.5).
    reqIdKey: auth.sandboxReqIdKey ?? randomBytes(32),
    timers: auth.timers,
    audit,
    ...(auth.verifySetModeToken ? { verifySetMode: auth.verifySetModeToken } : {}),
    ...(auth.leaseTimeoutsMs ? { leaseTimeoutsMs: auth.leaseTimeoutsMs } : {}),
    ...(auth.releaseTimeoutMs !== undefined ? { releaseTimeoutMs: auth.releaseTimeoutMs } : {}),
  });

  const execImpl: SandboxExecServer = {
    // Server-streaming: one ExecRequest in, a stream of ExecEvents out.
    exec: async (call: ServerWritableStream<ExecRequest, ExecEvent>) => {
      const t0 = Date.now();
      const caller = execCaller(call.metadata, auth);
      // Already decoded; read before the caller check so a refusal's line can name the request.
      const req = call.request;
      const e = req.exec;
      if (caller.kind === 'none') {
        // No claims and no command: nothing about this token verified, so both are its say-so.
        if (caller.reason)
          audit.exec(t0, {
            wrk: req.sandboxId,
            req_id: e?.reqId ?? 0,
            outcome: 'refused',
            reason: caller.reason,
            out_bytes: 0,
          });
        failExecStream(call, unauthenticated());
        return;
      }
      if (caller.kind === 'denied') {
        audit.exec(t0, {
          wrk: req.sandboxId,
          req_id: e?.reqId ?? 0,
          claims: caller.claims,
          outcome: 'refused',
          reason: SCOPE_NO_EXEC,
          out_bytes: 0,
        });
        failExecStream(call, grpcError(status.PERMISSION_DENIED, SCOPE_NO_EXEC));
        return;
      }
      if (!e) {
        // The request itself is malformed, so this one IS the caller's fault.
        const why = 'ExecRequest missing exec field';
        if (caller.kind === 'sandbox')
          audit.exec(t0, {
            wrk: req.sandboxId,
            req_id: 0,
            claims: caller.claims,
            outcome: 'refused',
            reason: why,
            out_bytes: 0,
          });
        failExecStream(call, grpcError(status.INVALID_ARGUMENT, why));
        return;
      }
      if (caller.kind === 'sandbox') {
        await sandbox.exec(call, caller.claims, req.sandboxId, e, t0);
        return;
      }
      // The harness never uses leases: whatever it sent, its Execs run per-exec, unversioned, and
      // as plain commands (no tracked processes, plan 5).
      const harnessExec = {
        ...e,
        mode: SandboxMode.SANDBOX_MODE_UNSPECIFIED,
        modeEpoch: 0,
        idleTimeoutS: 0,
        keepalive: false,
        cacheDropAfterS: 0,
        kind: ExecKind.EXEC_KIND_COMMAND,
        process: undefined,
        sessionId: '',
      };
      const r = await pumpExec(call, relay, req.sandboxId, harnessExec, { workload: req.workload });
      // The harness's Execs get the same line (on a relay with sandbox keys), marked caller=harness:
      // the worker knows them by their req_id unchanged, so wid = req_id. No sub, sbx or command:
      // the harness token carries no subject, and its commands are Moca Pi's.
      const callId = callIdFrom(call.metadata);
      audit.exec(t0, {
        caller: 'harness',
        wrk: req.sandboxId,
        req_id: e.reqId,
        wid: e.reqId,
        ...(callId !== undefined ? { call_id: callId } : {}),
        kind: harnessExec.kind,
        out_bytes: r.outBytes,
        ...finished(r, false),
      });
    },
    abort: (
      call: ServerUnaryCall<AbortRequest, AbortResponse>,
      cb: sendUnaryData<AbortResponse>,
    ) => {
      const caller = execCaller(call.metadata, auth);
      if (caller.kind === 'none') {
        if (caller.reason)
          audit.abortRefused(call.request.sandboxId, call.request.reqId, caller.reason);
        cb(unauthenticated(), null);
        return;
      }
      const { sandboxId, reqId } = call.request;
      if (caller.kind === 'denied') {
        audit.abortRefused(sandboxId, reqId, SCOPE_NO_EXEC, caller.claims);
        cb(grpcError(status.PERMISSION_DENIED, SCOPE_NO_EXEC), null);
        return;
      }
      if (caller.kind === 'harness') {
        relay.routeAbort(sandboxId, reqId);
        cb(null, {});
        return;
      }
      const entry = sandbox.abort(caller.claims, sandboxId, reqId);
      if ('refusal' in entry) {
        cb(entry.refusal, null);
        return;
      }
      relay.routeAbort(entry.wrk, entry.wid);
      cb(null, {});
    },
    // SBX0.3 lease calls (lease-mode §8.2): sandbox-token callers only.
    leaseControl: (
      call: ServerUnaryCall<LeaseControlRequest, LeaseControlResponse>,
      cb: sendUnaryData<LeaseControlResponse>,
    ) => {
      const t0 = Date.now();
      const caller = execCaller(call.metadata, auth);
      const req = call.request;
      if (caller.kind !== 'sandbox') {
        const { reason, error } = refusalOf(caller, HARNESS_NO_LEASES);
        if (reason)
          audit.leaseControl(t0, {
            wrk: req.sandboxId,
            op: leaseOpName(req.op),
            ...(caller.kind === 'denied' ? { claims: caller.claims } : {}),
            outcome: 'refused',
            reason,
          });
        cb(error, null);
        return;
      }
      // A client that goes away withdraws its call: the relay drops the waiter and frees the slot.
      // The listener goes once the call settles, whichever way.
      const cancelled = new AbortController();
      const onCancelled = () => cancelled.abort();
      call.on('cancelled', onCancelled);
      if (call.cancelled) cancelled.abort();
      sandbox.leaseControl(caller.claims, req, t0, cancelled.signal).then(
        (res) => {
          call.off('cancelled', onCancelled);
          cb(null, res);
        },
        (err: Error) => {
          call.off('cancelled', onCancelled);
          cb(err, null);
        },
      );
    },
    leaseKeepalive: (
      call: ServerUnaryCall<LeaseKeepaliveRequest, LeaseKeepaliveResponse>,
      cb: sendUnaryData<LeaseKeepaliveResponse>,
    ) => {
      // Not audited, refusals included: a client may send one every few seconds.
      const caller = execCaller(call.metadata, auth);
      if (caller.kind !== 'sandbox') {
        cb(refusalOf(caller, HARNESS_NO_LEASES).error, null);
        return;
      }
      const bytes = leaseRequestBytes('lease keepalive', call.request);
      if (bytes instanceof Error) {
        cb(bytes, null);
        return;
      }
      try {
        sandbox.leaseKeepalive(caller.claims, call.request, bytes);
      } catch (err) {
        cb(err as Error, null);
        return;
      }
      cb(null, {});
    },
    // Lease hints: a sandbox caller's fact about one session's turns, forwarded as received.
    leaseHint: (
      call: ServerUnaryCall<LeaseHintRequest, LeaseHintResponse>,
      cb: sendUnaryData<LeaseHintResponse>,
    ) => {
      // Not audited, as LeaseKeepalive. The one route a hint-only token reaches.
      const caller = execCaller(call.metadata, auth, [
        SANDBOX_SCOPE_EXEC,
        SANDBOX_SCOPE_LEASE_HINT,
      ]);
      if (caller.kind !== 'sandbox') {
        cb(refusalOf(caller, HARNESS_NO_LEASES).error, null);
        return;
      }
      const bytes = leaseRequestBytes('lease hint', call.request);
      if (bytes instanceof Error) {
        cb(bytes, null);
        return;
      }
      try {
        sandbox.leaseHint(caller.claims, call.request, bytes);
      } catch (err) {
        cb(err as Error, null);
        return;
      }
      cb(null, {});
    },
    // #338: a sandbox-token caller releases its own workspace at its end.
    release: (
      call: ServerUnaryCall<ReleaseRequest, ReleaseResponse>,
      cb: sendUnaryData<ReleaseResponse>,
    ) => {
      const t0 = Date.now();
      const caller = execCaller(call.metadata, auth);
      const req = call.request;
      if (caller.kind !== 'sandbox') {
        const { reason, error } = refusalOf(caller, HARNESS_NO_RELEASE);
        if (reason)
          audit.release(t0, {
            wrk: req.sandboxId,
            ...(caller.kind === 'denied' ? { claims: caller.claims } : {}),
            outcome: 'refused',
            reason,
          });
        cb(error, null);
        return;
      }
      const cancelled = new AbortController();
      const onCancelled = () => cancelled.abort();
      call.on('cancelled', onCancelled);
      if (call.cancelled) cancelled.abort();
      sandbox.release(caller.claims, req, t0, cancelled.signal).then(
        (res) => {
          call.off('cancelled', onCancelled);
          cb(null, res);
        },
        (err: Error) => {
          call.off('cancelled', onCancelled);
          cb(err, null);
        },
      );
    },
  };
  // LeaseKeepalive and LeaseHint are forwarded as received (lease hints): keep their bytes.
  server.addService(
    keepReceived(SandboxExecService, ['leaseKeepalive', 'leaseHint'], LEASE_HINT_MAX_BYTES),
    execImpl,
  );
}

/**
 * One listener serving both services — the Kubernetes shape, where the token is the ONLY control:
 * every sandbox can reach SandboxExec, and only a secret exec token keeps it out. With the base
 * manifest's public dev token there is no isolation between sandboxes at all.
 */
export function buildServer(
  deps: RelayServerDeps,
  keepalive?: Keepalive,
): { server: Server; relay: Relay } {
  const relay = createRelay(deps);
  const server = newServer(keepalive);
  addWorkerService(server, relay);
  addExecService(server, relay, deps);
  return { server, relay };
}

/**
 * Two listeners over ONE relay (MI1 §5 R5), so the exec server can be bound where sandboxes cannot
 * reach it: loopback on deploy/vm, the brain network in compose. That reachability comes from the
 * address it is bound to, not from this function; bound on an address sandboxes can reach, the
 * exec token is again the only control. Same relay instance, so an Exec routes to a worker attached
 * on the other listener.
 */
export function buildServers(
  deps: RelayServerDeps,
  keepalive?: Keepalive,
): {
  attachServer: Server;
  execServer: Server;
  relay: Relay;
} {
  const relay = createRelay(deps);
  const attachServer = newServer(keepalive);
  const execServer = newServer(keepalive);
  addWorkerService(attachServer, relay);
  addExecService(execServer, relay, deps);
  return { attachServer, execServer, relay };
}

function bind(server: Server, addr: string): Promise<number> {
  return new Promise((resolve, reject) =>
    server.bindAsync(addr, ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    ),
  );
}

/** A sandbox id the relay will look up: the shell-variable rule the VM path already enforces. */
const SANDBOX_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Default token validator, fail-closed (spec P6.2 §2.1-2.2). A sandbox's expected token is, in
 * order: the file `$SH_RELAY_TOKEN_DIR/<id>` (read on EACH attach, so a host added to the mounted
 * Secret is admitted without a relay restart), then `SH_RELAY_TOKEN_<id>`, then `SH_RELAY_TOKEN`.
 * A missing file (or directory) falls through; any other read error, and an empty file, refuse the
 * attach without falling through. A directory token equal to MOCA_RELAY_EXEC_TOKEN is refused (MI1
 * R5: a sandbox credential must never be a caller credential), and so is one equal to the control
 * listener's release bearer (`releaseToken`, #338), which the boot check cannot see in a file added
 * later. Only ids matching SANDBOX_ID_RE are
 * looked up in the directory (no path traversal); any other id -- the container tier's dashed
 * moca-sandbox-N -- takes the env path exactly as before. Reserved names are refused outright with
 * no fallthrough. Constant-time, like the exec token's comparison. Logs name the id, never a value.
 * `workerTokens` (SH_WORKER_TOKENS=1): an id of the template-worker shape never falls back to
 * SH_RELAY_TOKEN; its per-id tokens are unchanged.
 */
export function makeDefaultValidateToken(
  env: NodeJS.ProcessEnv,
  deps: { readFile?: (path: string) => string; releaseToken?: string; workerTokens?: boolean } = {},
): (token: string | undefined, sandboxId: string) => boolean {
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const releaseToken = deps.releaseToken;
  const workerTokens = deps.workerTokens === true;
  const dir = env.SH_RELAY_TOKEN_DIR;
  const execToken = env.MOCA_RELAY_EXEC_TOKEN;
  return (token, sandboxId) => {
    // Reserved names are never valid sandboxes (they are configuration keys).
    if (RESERVED_SANDBOX_IDS.has(sandboxId)) {
      return false;
    }
    let expected: string | undefined;
    let fromDir = false;
    if (dir && SANDBOX_ID_RE.test(sandboxId)) {
      try {
        expected = readFile(`${dir}/${sandboxId}`).replace(/\n$/, '');
        fromDir = true;
      } catch (e) {
        if ((e as { code?: string }).code !== 'ENOENT') {
          console.error(`relay token for ${sandboxId} unreadable`);
          return false;
        }
      }
    }
    if (!fromDir) {
      expected = env[`SH_RELAY_TOKEN_${sandboxId}`];
      // With worker tokens on, the shared token never admits a template-worker id (self-serve
      // templates spec §3.4): such a worker has its own static token or a worker token.
      if (expected === undefined && !(workerTokens && TEMPLATE_WORKER_RE.test(sandboxId))) {
        expected = env.SH_RELAY_TOKEN;
      }
    }
    // `!`, not `=== undefined`: an empty token (file or env) is a configuration mistake, not a
    // token, and must not admit a worker presenting an empty one.
    if (!expected || !token) return false;
    if (fromDir && execToken && expected === execToken) {
      console.error(`relay token for ${sandboxId} equals the exec token; refused`);
      return false;
    }
    if (fromDir && releaseToken && expected === releaseToken) {
      console.error(`relay token for ${sandboxId} equals the release token; refused`);
      return false;
    }
    const want = Buffer.from(expected);
    const got = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
}

/**
 * Whether a worker has a static token (self-serve templates spec §3.4), as makeDefaultValidateToken
 * looks one up: its file `$SH_RELAY_TOKEN_DIR/<id>` (for an id passing SANDBOX_ID_RE) exists, or
 * reading it fails with anything but ENOENT (fail closed: an unreadable file is a static token, so
 * the worker token is never tried), or `SH_RELAY_TOKEN_<id>` is set. SH_RELAY_TOKEN is not one.
 */
export function makeStaticTokenProbe(
  env: NodeJS.ProcessEnv,
  deps: { readFile?: (p: string) => string } = {},
): (id: string) => boolean {
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const dir = env.SH_RELAY_TOKEN_DIR;
  return (id) => {
    if (dir && SANDBOX_ID_RE.test(id)) {
      try {
        readFile(`${dir}/${id}`);
        return true;
      } catch (e) {
        if ((e as { code?: string }).code !== 'ENOENT') return true;
      }
    }
    return env[`SH_RELAY_TOKEN_${id}`] !== undefined;
  };
}

/**
 * The relay's detach marks, on the SAME RedisRecordStore as presence so a teardown's remove and mark
 * (and a Hello's clear and put) share one FIFO command queue. The TTL is the affinity TTL: a mark is
 * only ever read for an affine sandbox, and affinity cannot outlive SH_SANDBOX_AFFINITY_TTL_SECONDS.
 */
export function detachMarks(records: RedisRecordStore, env: NodeJS.ProcessEnv): DetachMarks {
  const { ttlMs } = affinityTimings(env);
  return {
    mark: (id) => records.markDetached(id, Date.now(), ttlMs),
    clear: (id) => records.clearDetached(id),
  };
}

/**
 * Graceful stop (#453), in this order: every server stops accepting new calls, the relay drains
 * (the Execs in flight given EXEC_DRAIN_GRACE_MS to end, then each parked session's record removed
 * and detach mark written, awaited, then its stream ended), and only then do the servers finish.
 * `tryShutdown` waits for open calls, and an Attach stream is open for the worker's whole life, so
 * without the drain ending them it never returns at all.
 */
async function stopGracefully(
  servers: Server[],
  relay: Relay,
  close?: () => Promise<void>,
  control?: HttpServer,
) {
  const stopped = Promise.all([
    ...servers.map((s) => new Promise<void>((r) => s.tryShutdown(() => r()))),
    // The control listener stops accepting too; a release in flight ends with the drain below.
    ...(control ? [new Promise<void>((r) => control.close(() => r()))] : []),
  ]);
  await relay.drain();
  await stopped;
  await close?.();
}

const ATTACH_KEYS_VAR = 'MOCA_ATTACH_PUBLIC_KEYS';

/**
 * The attach-token verifier (workload sandboxes spec §3.1-3.2), or undefined when
 * MOCA_ATTACH_PUBLIC_KEYS is unset or blank. Undefined is the whole "no keys, nothing changes"
 * guarantee: createRelay consults none of the workload-label rules without it. Set, it must parse,
 * or the relay does not boot. Public keys only: the relay can verify an attach token, never mint one.
 */
export function makeAttachVerifier(env: NodeJS.ProcessEnv): AttachVerifier | undefined {
  const raw = env[ATTACH_KEYS_VAR]?.trim();
  if (!raw) return undefined;
  const keys = keysetFromEnv(ATTACH_KEYS_VAR, raw);
  return (presented) => {
    if (!presented) return { reason: 'no bearer token' };
    try {
      const c = verifyAttachToken(presented, keys);
      return {
        binding: {
          workload: c.wl,
          owner: c.own,
          tier: c.tr,
          count: c.n,
          // The same leeway the verifier allows, so a token it admitted is never closed at once.
          expiresAtMs: (c.exp + ATTACH_CLOCK_LEEWAY_S) * 1000,
        },
      };
    } catch (err) {
      // CpError messages are the verifier's fixed strings; anything else could carry input.
      return { reason: err instanceof CpError ? err.message : 'invalid attach token' };
    }
  };
}

/**
 * The relay's deps from its environment, as startRelay builds them when none are injected, with the
 * record store it made (the caller closes it). Throws on any malformed or missing credential before
 * a store is made. Exported so the wiring can be checked without binding a port.
 */
export function relayDepsFromEnv(
  env: NodeJS.ProcessEnv,
  controlAddr: string | undefined,
): { deps: RelayServerDeps; records: RedisRecordStore } {
  // The exec auth first: it throws on a missing credential before anything touches Redis.
  const auth = makeExecAuth(env);
  // Before Redis too: a malformed keyset is a boot error.
  const verifyAttach = makeAttachVerifier(env);
  // And the release bearer: missing, short or equal to another bearer refuses the boot.
  const release = controlAddr ? makeReleaseTokenValidator(env) : undefined;
  // And worker tokens (self-serve templates spec §3.4): SH_WORKER_TOKENS=1 with no sandbox
  // keyset, or any value but 1, 0 or empty, refuses the boot.
  const verifyWorker = makeWorkerTokenVerifier(env, makeStaticTokenProbe(env));
  // And SH_FAILOVER (host failover §6.2): the epoch it checks is a worker-token claim.
  const failover = relayFailover(env);
  if (failover && !verifyWorker) {
    throw new Error(
      'SH_FAILOVER=1 needs SH_WORKER_TOKENS=1: the epoch check applies to signed worker tokens',
    );
  }
  const records = new RedisRecordStore();
  const deps: RelayServerDeps = {
    records,
    detach: detachMarks(records, env),
    presenceRefreshMs: PRESENCE_REFRESH_MS,
    validateToken: makeDefaultValidateToken(env, {
      ...(release ? { releaseToken: release.token } : {}),
      workerTokens: verifyWorker !== undefined,
    }),
    ...(verifyWorker ? { verifyWorker } : {}),
    // On the records client, so ownership calls queue FIFO with presence.
    ...(failover ? { owners: new RedisBuildOwners(records as unknown as OwnerRedisLike) } : {}),
    ...auth,
    ...(verifyAttach ? { verifyAttach } : {}),
    ...(release ? { releaseAuth: { validate: release.validate } } : {}),
  };
  return { deps, records };
}

export async function startRelay(
  opts: {
    port?: number;
    execAddr?: string;
    /** The control listener's address (#338); MOCA_RELAY_CONTROL_ADDR when absent. Unset: off. */
    controlAddr?: string;
    deps?: RelayServerDeps;
    env?: NodeJS.ProcessEnv;
    keepalive?: Keepalive;
  } = {},
): Promise<{
  port: number;
  execPort?: number;
  controlPort?: number;
  shutdown: () => Promise<void>;
}> {
  const env = opts.env ?? process.env;
  // Before anything else, so a malformed value is a boot error.
  const keepalive = opts.keepalive ?? relayKeepalive(env);
  // Off unless set: with no address there is no listener, no bearer read and no check at all.
  const controlAddr = opts.controlAddr ?? (env.MOCA_RELAY_CONTROL_ADDR || undefined);
  // The store startRelay built itself, and so closes on shutdown; injected deps belong to the caller.
  let ownedRecords: RedisRecordStore | undefined;
  const deps: RelayServerDeps =
    opts.deps ??
    (() => {
      const built = relayDepsFromEnv(env, controlAddr);
      ownedRecords = built.records;
      return built.deps;
    })();
  if (controlAddr && !deps.releaseAuth) {
    throw new Error(
      'MOCA_RELAY_CONTROL_ADDR needs the release bearer: the control listener refuses unauthenticated releases',
    );
  }
  const close = ownedRecords ? () => ownedRecords!.close() : undefined;
  // The control listener (#338) over the same relay, so a release routes to a worker attached on
  // the attach listener. Bound last, so a refused attach or exec bind leaves nothing open here.
  const control = (relay: Relay) =>
    controlAddr
      ? buildControlServer(relay, {
          validate: deps.releaseAuth!.validate,
          ...(deps.releaseTimeoutMs !== undefined ? { timeoutMs: deps.releaseTimeoutMs } : {}),
          ...(deps.log ? { log: deps.log } : {}),
        })
      : undefined;
  const attachAddr = `0.0.0.0:${opts.port ?? Number(env.SH_RELAY_PORT ?? 8443)}`;
  const execAddr = opts.execAddr ?? env.MOCA_RELAY_EXEC_ADDR;
  if (!execAddr) {
    const { server, relay } = buildServer(deps, keepalive);
    const port = await bind(server, attachAddr);
    const controlServer = control(relay);
    const controlPort = controlServer
      ? await listenControl(controlServer, controlAddr!)
      : undefined;
    return {
      port,
      ...(controlPort !== undefined ? { controlPort } : {}),
      shutdown: () => stopGracefully([server], relay, close, controlServer),
    };
  }
  const { attachServer, execServer, relay } = buildServers(deps, keepalive);
  const port = await bind(attachServer, attachAddr);
  const execPort = await bind(execServer, execAddr);
  const controlServer = control(relay);
  const controlPort = controlServer ? await listenControl(controlServer, controlAddr!) : undefined;
  return {
    port,
    execPort,
    ...(controlPort !== undefined ? { controlPort } : {}),
    shutdown: () => stopGracefully([attachServer, execServer], relay, close, controlServer),
  };
}

/**
 * How long a signalled stop may take before the process exits anyway. Well under both outer
 * limits -- systemd's TimeoutStopSec and the pod's terminationGracePeriodSeconds, 120 s each -- so
 * the relay always exits on its own terms rather than by SIGKILL.
 */
const SHUTDOWN_DEADLINE_MS = 10_000;

/**
 * SIGTERM/SIGINT run the graceful stop once, then exit: 0 when it settled, 1 at the deadline. Without
 * a handler the default action skipped every teardown (#453), and under Kubernetes, where node is PID
 * 1 and has no default SIGTERM action, the pod also sat out its whole grace period.
 */
export function installShutdownSignals(
  shutdown: () => Promise<void>,
  opts: {
    proc?: NodeJS.Process;
    exit?: (code: number) => void;
    deadlineMs?: number;
  } = {},
): void {
  const proc = opts.proc ?? process;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const deadlineMs = opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS;
  let stopping = false;
  const onSignal = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`sandbox-relay: ${signal}, draining`);
    const timer = setTimeout(() => {
      console.error(`sandbox-relay: shutdown missed its ${deadlineMs} ms deadline; exiting`);
      exit(1);
    }, deadlineMs);
    shutdown().then(
      () => {
        clearTimeout(timer);
        console.log('sandbox-relay: drained, exiting');
        exit(0);
      },
      (err: unknown) => {
        clearTimeout(timer);
        console.error(
          `sandbox-relay: shutdown failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        exit(1);
      },
    );
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) proc.on(signal, () => onSignal(signal));
}

// Bootstrap when run directly (tsx entrypoint), not when imported by tests.
if (import.meta.url === `file://${process.argv[1]}`) {
  startRelay().then(
    ({ port, execPort, controlPort, shutdown }) => {
      installShutdownSignals(shutdown);
      // The Redis schema version (#509): written if absent, and the relay exits on a newer one once
      // Redis answers. Its records store reads the same REDIS_URL (RedisRecordStore's default).
      void guardSchemaVersion({
        component: 'sandbox-relay',
        url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      });
      console.log(
        `sandbox-relay attach :${port}${execPort ? `, exec :${execPort}` : ' (exec on the same listener)'}` +
          (controlPort ? `, control :${controlPort}` : ''),
      );
    },
    // Every boot refusal (a missing or clashing exec token, an unbindable address) lands here. Left
    // unhandled it would print a raw stack; the operator needs the reason, on one line.
    (err: unknown) => {
      console.error(
        `sandbox-relay: refusing to start: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    },
  );
}
