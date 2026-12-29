import { status } from '@grpc/grpc-js';
import { OWNER_LABEL, TEMPLATE_LABEL, TIER_LABEL, WORKLOAD_LABEL } from '@moca/harness';
import type { RecordStore, SandboxRecord } from '@moca/harness';
import {
  ExecKind,
  LeaseControlFrame,
  LeaseHintFrame,
  LeaseKeepaliveFrame,
  ReleaseFrame,
  type Exec,
  type ExecEvent,
  type LeaseControlResult,
  type ReleaseResult,
  type ServerFrame,
  type Hello,
  type WorkerFrame,
} from '@moca/k8s-sandbox';
import {
  SANDBOX_SCOPE_EXEC,
  SANDBOX_SCOPE_LEASE_HINT,
  TEMPLATE_WORKER_RE,
  type BuildOwner,
  type BuildOwners,
  type LiveResult,
  type SandboxScope,
  type WorkerTokenClaims,
} from '@moca/control-plane';
import type { WorkerVerdict } from './sandbox-auth.js';

/**
 * The reserved Hello capability of a worker that serves lease level 2's process kinds (ruling
 * P5-R37; remote-worker vmpool.CapabilityLeaseProcessesV1, the same string). A worker from before
 * plan 5 decodes Exec.kind as an unknown field and would run a process_start's command as a plain
 * Exec, so no process kind is forwarded to a worker whose Hello lacks it.
 */
export const LEASE_PROCESSES_CAPABILITY = 'sbx:lease-processes-v1';
/** The refusal, FAILED_PRECONDITION, of a process kind for a worker without the capability. */
export const WORKER_WITHOUT_PROCESSES =
  "lease_unsupported: this sandbox's worker does not support tracked processes";

/**
 * The reserved Hello capability of a worker that serves a ReleaseFrame (#338; remote-worker
 * internal/exec.ReleaseCapability, the same string). A worker from before it drops the frame unread,
 * so a release is never sent to a worker whose Hello lacks it.
 */
export const RELEASE_CAPABILITY = 'sbx:release-v1';
/** The refusal, FAILED_PRECONDITION, of a release for a worker without the capability. */
export const WORKER_WITHOUT_RELEASE =
  "release_unsupported: this sandbox's worker does not support release";

/**
 * The reserved Hello capability of a worker that reads a LeaseHintFrame (lease hints). A worker
 * from before it would drop the frame unread, so a hint goes only to a worker whose Hello lists it;
 * the rest are dropped and counted (hintCounts). Keepalives go to every worker.
 */
export const LEASE_HINTS_CAPABILITY = 'sbx:lease-hints-v1';

/**
 * The reserved Hello capability of a worker that reads a Welcome frame. The relay writes one Welcome
 * per accepted Hello, and only to a worker that lists this; a worker from before it would drop the
 * frame unread. A refused Hello (bad token, duplicate sandboxId) gets none.
 */
export const WELCOME_CAPABILITY = 'sbx:welcome-v1';

/**
 * The reserved Hello capability of a worker that reads a RelayLiveness frame (host failover §6.4;
 * remote-worker session.LivenessCapability, the same string). Only with WELCOME_CAPABILITY too: the
 * welcome tells the worker the interval, then a frame follows on it until the session's teardown. A
 * worker from before it would drop the frame unread, so it gets none, and its welcome says 0.
 */
export const RELAY_LIVENESS_CAPABILITY = 'sbx:relay-liveness-v1';

/**
 * How often a worker with RELAY_LIVENESS_CAPABILITY gets a RelayLiveness frame, ms. At least three
 * fit in the worker's deadline (session.LivenessDeadline, 15 s), so one lost or late frame never
 * ends an attach.
 */
export const RELAY_LIVENESS_MS = 5_000;

/**
 * The largest LeaseHintRequest or LeaseKeepaliveRequest the relay forwards, in encoded bytes. Both
 * are forwarded as the client sent them, so the cap keeps a token holder from pushing large frames
 * down every relay-to-worker stream; real ones are well under 1 KiB.
 */
export const LEASE_HINT_MAX_BYTES = 4 * 1024;

/**
 * The longest session id the relay accepts on a LeaseHint or LeaseKeepalive, in UTF-8 bytes. A
 * session id is a client string the relay keys keepalive coalescing on, so it is bounded; real ones
 * (the MCP server's) are a few dozen bytes.
 */
export const LEASE_SESSION_ID_MAX_BYTES = 128;

/**
 * The most sessions one workspace's keepalives coalesce apart within a window. Past it, keepalives
 * from new sessions share one overflow window, so a token holder cycling session ids gets at most
 * this many frames plus one a window through, and the map holds at most that many entries.
 */
export const LEASE_KEEPALIVE_MAX_SESSIONS = 64;

/**
 * The window LEASE_HINTS_PER_WINDOW counts over: one second, the rate the docs state. Its own
 * constant, so retuning keepalive coalescing does not change the hint budget.
 */
export const LEASE_HINT_WINDOW_MS = 1_000;

/**
 * The most hints the relay passes to one workspace per LEASE_HINT_WINDOW_MS; the rest are dropped
 * and counted (hintCounts.rateLimited). A safety cap, not a tuning: a sender reports a few hints per
 * turn, and a dropped hint costs at most what a lost one does, a cold start.
 */
export const LEASE_HINTS_PER_WINDOW = 16;

/**
 * The most often the relay logs its hint counts, the totals since it started: one line per this,
 * and only once a hint has arrived since the previous line.
 */
export const LEASE_HINT_LOG_MS = 60_000;

/**
 * What routeHint has done: the hints it took, by the token's scope, and what became of each.
 * received* add up to forwarded plus the four drop reasons; a workload refusal throws uncounted.
 */
export interface HintCounts {
  /** From an exec-scope sandbox token. */
  receivedExec: number;
  /** From a hint-only (lease-hint scope) token. */
  receivedLeaseHint: number;
  forwarded: number;
  /** No worker attached for the sandbox. */
  noWorker: number;
  /** The worker's Hello lacks LEASE_HINTS_CAPABILITY. */
  noCapability: number;
  /** The stream write threw. */
  writeFailed: number;
  /** The workspace had already had LEASE_HINTS_PER_WINDOW hints this window. */
  rateLimited: number;
}

export interface AttachStream {
  metadata?: { get: (k: string) => string[] };
  on(event: 'data', cb: (f: WorkerFrame) => void): unknown;
  on(event: 'end', cb: () => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
  write(f: ServerFrame): void;
  end(): void;
}

/** The two timer calls the presence retry needs; injectable so tests do not wait in real time. */
export interface RelayTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/**
 * The detach mark (P6.3 spec §3.2): when a sandbox left, so the harness can measure an absent affine
 * sandbox's grace period from the real departure. Optional: a relay without it behaves exactly as
 * before, and the harness then starts the clock itself at the first turn that notices.
 */
export interface DetachMarks {
  mark(sandboxId: string): Promise<void>;
  clear(sandboxId: string): Promise<void>;
}

/** What a verified attach token binds a sandbox to (workload sandboxes spec §3.1). */
export interface AttachBinding {
  workload: string;
  owner: string;
  tier: string;
  /** The token's `n`: only sandbox ordinals below it may attach. */
  count: number;
  /** When the relay closes the stream (epoch ms): the token's `exp`, plus the clock leeway. */
  expiresAtMs: number;
}

/**
 * Verifies an attach token (`moca-attach+jwt`) with public keys only. Returns the binding, or a
 * refusal reason for the operator's log (a fixed string, never the token). main.ts builds it from
 * MOCA_ATTACH_PUBLIC_KEYS.
 */
export type AttachVerifier = (
  token: string | undefined,
) => { binding: AttachBinding; reason?: undefined } | { binding?: undefined; reason: string };

/** The ownership store's calls the relay makes (host failover §6.2). */
export type RelayOwners = Pick<BuildOwners, 'get' | 'live' | 'clearLive'>;

export interface RelayDeps {
  records: RecordStore;
  validateToken: (token: string | undefined, sandboxId: string) => boolean;
  /**
   * Trusted workload labels (workload sandboxes spec §3.2-3.3). Set only when the relay has attach
   * public keys. Absent, the relay behaves exactly as before: Hello labels are mirrored as sent and
   * an Exec's `workload` field is ignored. Present:
   *  - a Hello whose token is a valid attach token, and whose sandboxId is `<wl>-<ordinal>` with
   *    the ordinal below the token's `n`, is parked with moca.dev/workload, moca.dev/owner and
   *    moca.dev/tier taken from the token, and its stream is closed when the token expires;
   *  - a Hello admitted by the shared or per-id token loses any moca.dev/workload and
   *    moca.dev/owner label, and may not take a workload-shaped id;
   *  - an Exec whose `workload` differs from its sandbox's trusted workload is refused.
   */
  verifyAttach?: AttachVerifier;
  /**
   * Control-plane-signed worker tokens (self-serve templates spec §3.4), set only with
   * SH_WORKER_TOKENS=1. A Hello the static tokens refuse, for an id of the template-worker shape,
   * is checked with it: a pass parks as a static token does (no binding, no expiry timer: the
   * token's exp is checked at attach only); a fail is refused with its fixed reason logged.
   */
  verifyWorker?: (token: string | undefined, id: string) => WorkerVerdict;
  /** Detach marks; main.ts wires them to the record store's client. */
  detach?: DetachMarks;
  /**
   * Re-write each attached session's presence record this often once it has landed, so a Redis that
   * lost its data gets them back without a reconnect (#1105). main.ts sets PRESENCE_REFRESH_MS;
   * absent, a landed record is written once, as before. Each session takes its own interval once,
   * between PRESENCE_REFRESH_JITTER below this and this. A positive whole number of ms below
   * setTimeout's ceiling, or createRelay throws: 0 or a value past the ceiling would fire at once,
   * a put on every turn.
   */
  presenceRefreshMs?: number;
  /**
   * The build ownership store (host failover §6.2); set means SH_FAILOVER is on. A Hello admitted
   * by verifyWorker is then checked before it parks: its token must carry an epoch, the build's
   * record must name the token's host at an epoch no higher than the token's, and a live write on
   * the record must succeed. Any failure, or an unreadable record, refuses the Hello; a pass parks
   * it and its welcome says epochChecked. Hellos admitted any other way are not checked. A checked
   * session then writes the record's live marker before each presence put (the first, each refresh
   * and each retry), so the marker is renewed on presenceRefreshMs's cadence: 'stale' (the build
   * moved) closes the attach, 'missing' keeps it, logged, for the wanted pass to rewrite the
   * record; no landed live write for RELAY_LIVE_LOST_MS drops the session. Its teardown clears its own marker: the store clears only when the record's host and
   * the marker's liveEpoch are the session's, so a marker since rewritten by a displacing session
   * (same host, higher epoch) or by the build's new owner is left alone. Needs presenceRefreshMs, or
   * createRelay throws.
   */
  owners?: RelayOwners;
  /** Defaults to the global timers. */
  timers?: RelayTimers;
  /**
   * The clock keepalive coalescing reads, in ms (ruling P4-R1). Defaults to performance.now, which
   * is monotonic: a wall clock stepped back must not hold keepalives off. Tests set one.
   */
  now?: () => number;
  /** The wall clock in epoch ms, for the hint count line's started_ms and now_ms. Defaults to Date.now. */
  wallNow?: () => number;
  /** In [0, 1): picks each session's refresh jitter. Defaults to Math.random; tests set one. */
  random?: () => number;
}

/**
 * The least time between two keepalive frames for one workspace on one worker (lease-mode plan 4).
 * A keepalive only proves the lease is still wanted, so the ones inside the window carry nothing
 * the worker does not already know: they are answered OK and not written.
 */
export const LEASE_KEEPALIVE_COALESCE_MS = 1_000;

/**
 * How long drain waits for the Execs already in flight before it tears their workers down (#1066,
 * step 3). A teardown fails them with `worker disconnected`, and a client rightly does not retry a
 * command that may already have run, so a restart used to lose whatever was running; with the wait,
 * a short command finishes and answers. New Execs are refused for the whole wait, so it only
 * shrinks. Well under main.ts's SHUTDOWN_DEADLINE_MS, which bounds the whole stop: the record
 * removes and the stream ends still come after this.
 */
export const EXEC_DRAIN_GRACE_MS = 5_000;

interface Parked {
  stream: AttachStream;
  /** The worker's Hello.capabilities, as sent. */
  capabilities: readonly string[];
  /** The trusted workload key, from a verified attach token; undefined for a shared-pool sandbox. */
  workload?: string;
  // per-reqId sinks for in-flight execs, populated by routeExec
  sinks: Map<number, (ev: ExecEvent) => void>;
  // per-ctlId waiters for in-flight lease controls, populated by routeLeaseControl
  controls: Map<number, PendingControl>;
  // per-ctlId waiters for in-flight releases, populated by routeRelease
  releases: Map<number, PendingRelease>;
  // Cancels the attach token's expiry timer; set by an attach-token Hello, called by teardown.
  cancelExpiry?: () => void;
  // Cancels a pending presence-put retry; set by Hello, called by teardown.
  cancelPresence?: () => void;
  // Cancels the liveness frame timer; set by a Hello with RELAY_LIVENESS_CAPABILITY, called by teardown.
  cancelLiveness?: () => void;
  // When routeKeepalive last wrote a keepalive frame, per (workspace key, session id); goes with
  // the session.
  keepaliveAtMs: Map<string, number>;
  // Whether a hint for this worker has been dropped for lacking LEASE_HINTS_CAPABILITY: logged once.
  hintDropLogged?: boolean;
  // Per workspace key: when its current hint window opened, and how many hints it has passed.
  hintWindows: Map<string, { openedMs: number; count: number }>;
  // This stream's teardown, so drain can run it; settles once the remove and the mark have.
  teardown: () => Promise<void>;
  /**
   * The build ownership this session was checked against (host failover §6.2): set only for a
   * Hello that passed the attach check, from its worker token's claims.
   */
  owner?: { buildId: string; host: string; epoch: number };
  /**
   * For a checked session: when (the relay's `now`) its last landed live write was issued, the
   * attach check's at first. RELAY_LIVE_LOST_MS after it with none since, the session is dropped.
   */
  liveOkAt?: number;
}

/** One routeLeaseControl awaiting the worker's LeaseControlResult. */
interface PendingControl {
  resolve: (r: LeaseControlResult) => void;
  reject: (err: Error) => void;
}

/** One routeRelease awaiting the worker's ReleaseResult. */
interface PendingRelease {
  resolve: (r: ReleaseResult) => void;
  reject: (err: Error) => void;
}

/**
 * How long a checked session may go without a landed live write before the relay drops it (host
 * failover §6.2, §6.4), ms, counted from the issue of its last write that landed, the attach
 * check's first. Its marker lapses SH_OWNER_LIVE_SECONDS after that write, and the control plane
 * may then mark the build orphaned and move it: a worker still attached would never self-fence.
 * Dropping the session first ends the worker's relay stream, so its self-fence runs. Must stay
 * below the control plane's SH_OWNER_LIVE_SECONDS floor (OWNER_LIVE_MIN_S, 90 s, failover.ts),
 * which refuses a boot below it: the two must stay ordered.
 */
export const RELAY_LIVE_LOST_MS = 60_000;

/** Presence-put backoff: 250 ms, doubling, capped at 10 s, with no attempt limit (#423, Task 16b). */
const PRESENCE_RETRY_BASE_MS = 250;
const PRESENCE_RETRY_MAX_MS = 10_000;

/**
 * How often a landed presence record is written again, for as long as its session stays attached
 * (#1105). A Redis that comes back empty -- restarted without its data, rescheduled without its
 * volume, or FLUSHALLed -- under a running relay used to lose every attached sandbox's record until
 * that sandbox reconnected, which an idle stream never does: the supervisor leased nothing meanwhile.
 * The put is an idempotent hSet of the same record, so a refresh changes nothing while Redis holds it.
 * Wired by main.ts as RelayDeps.presenceRefreshMs.
 */
export const PRESENCE_REFRESH_MS = 30_000;

/**
 * The share of the refresh interval a session may take off it, picked once per session. Sandboxes
 * that attach together (setup.sh applies a workload's whole set at once) would otherwise refresh
 * together, a burst of hSets on every period. Only ever shorter, so the interval stays an upper bound.
 */
const PRESENCE_REFRESH_JITTER = 0.1;

/**
 * A sandbox id shaped like a workload sandbox's, `w-<32 hex>-<n>` (spec §4.2). With attach keys
 * configured, only an attach token for that workload may register one: a shared-pool sandbox taking
 * the id first would otherwise hold it against the workload's own pod (the duplicate-id refusal).
 */
const WORKLOAD_SANDBOX_ID_RE = /^w-[0-9a-f]{32}-[0-9]+$/;

/**
 * `sandboxId` is `<wl>-<ordinal>` with a canonical ordinal below the token's `n`: the binding check of
 * spec §3.2 (`^<wl>-(0|[1-9][0-9]*)$`). Canonical, so `-01` cannot shadow `-1`.
 */
function idMatchesWorkload(sandboxId: string, binding: AttachBinding): boolean {
  const prefix = `${binding.workload}-`;
  if (!sandboxId.startsWith(prefix)) return false;
  const ordinal = sandboxId.slice(prefix.length);
  return /^(0|[1-9][0-9]*)$/.test(ordinal) && Number(ordinal) < binding.count;
}

/** setTimeout's delay is a signed 32-bit ms count; a longer one fires at once (Node clamps to 1). */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The labels a parked sandbox's record carries. With an attach binding, its three labels overwrite
 * whatever Hello sent; without one (a shared-pool sandbox on a relay with attach keys), the workload
 * and owner labels are removed, so no sandbox can claim to be someone's by saying so. A workload
 * sandbox (one with a binding) also loses any template label: workload sandboxes are not templated
 * (session-templates spec §3.2), and a template is not in the signed binding.
 */
function trustedLabels(
  sent: Record<string, string> | undefined,
  binding: AttachBinding | undefined,
): Record<string, string> {
  const labels = { ...(sent ?? {}) };
  delete labels[WORKLOAD_LABEL];
  delete labels[OWNER_LABEL];
  if (binding) {
    delete labels[TEMPLATE_LABEL];
    labels[WORKLOAD_LABEL] = binding.workload;
    labels[OWNER_LABEL] = binding.owner;
    labels[TIER_LABEL] = binding.tier;
  }
  return labels;
}

/** An error that carries its gRPC status, via grpc-js's code mapping. */
function statusError(code: number, message: string): Error & { code: number; details: string } {
  const err = new Error(message) as Error & { code: number; details: string };
  err.code = code;
  err.details = message;
  return err;
}

/** An Exec refused by the workload check: PERMISSION_DENIED on the wire. */
function workloadMismatch(message: string): Error & { code: number; details: string } {
  return statusError(status.PERMISSION_DENIED, message);
}

const defaultTimers: RelayTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface Relay {
  onAttach(stream: AttachStream): void;
  parked(): string[];
  /**
   * Route one Exec to the parked worker and stream its events back.
   *
   * Takes the whole `Exec` message rather than a parameter per field. It used to
   * destructure six of them and rebuild the message, which made every additive
   * proto field a relay change — and silently dropped any field the relay had not
   * been taught about. `workspace_key` was the field that made that concrete: the
   * relay is a bridge keyed by sandbox_id, not a translator (worker DESIGN.md,
   * "No matching in the relay").
   *
   * `opts.workload` is ExecRequest's `workload` (spec §3.3). Checked only when the relay has attach
   * keys: an Exec to a workload sandbox must name that workload, and one naming a workload must
   * target a sandbox bound to it. A mismatch throws PERMISSION_DENIED before the worker sees it.
   */
  routeExec(sandboxId: string, exec: Exec, opts?: { workload?: string }): AsyncIterable<ExecEvent>;
  routeAbort(sandboxId: string, reqId: number): void;
  /**
   * The live worker's Hello.capabilities for `sandboxId`, or undefined when none is attached. The
   * sandbox caller reads it to refuse a process kind before taking a slot (P5-R37); routeExec
   * checks it again at the write.
   */
  workerCapabilities(sandboxId: string): readonly string[] | undefined;
  /**
   * Send one lease operation to the parked worker (lease-mode §8.2) under a fresh `ctlId`, and
   * resolve with the worker's LeaseControlResult for that id. Every call ends: it rejects
   * DEADLINE_EXCEEDED at `timeoutMs` (a worker on code older than lease mode ignores the frame),
   * UNAVAILABLE when there is no live worker, the frame cannot be written or the worker disconnects
   * first, PERMISSION_DENIED for a workload sandbox (the workload check, as routeExec's: a lease
   * call names no workload), and CANCELLED when `signal` aborts (the caller went away). However it
   * settles, its waiter is gone at once, so a later answer for its ctl_id is dropped. A result's
   * own `error` is the caller's to read; this resolves with it.
   */
  routeLeaseControl(
    sandboxId: string,
    f: Omit<LeaseControlFrame, 'ctlId'>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<LeaseControlResult>;
  /**
   * Send a ReleaseFrame for `workspaceKey` to the parked worker (#338) under a fresh `ctlId`, and
   * resolve with the worker's ReleaseResult for that id. Settles as routeLeaseControl does
   * (DEADLINE_EXCEEDED, UNAVAILABLE, PERMISSION_DENIED for a workload sandbox, CANCELLED), and
   * rejects FAILED_PRECONDITION with WORKER_WITHOUT_RELEASE, without writing a frame, when the
   * worker's Hello lacks RELEASE_CAPABILITY. A result's own `error` is the caller's to read.
   */
  routeRelease(
    sandboxId: string,
    workspaceKey: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ReleaseResult>;
  /**
   * Activity on a live lease, without an Exec. Fire-and-forget: a no-op without a live worker, and
   * a write that fails is logged, not thrown. Coalesced: at most one frame per (workspace, session)
   * per LEASE_KEEPALIVE_COALESCE_MS, the rest dropped silently, so two sessions on one workspace
   * both get through. `request` is the client's encoded LeaseKeepaliveRequest, forwarded unchanged.
   * Throws PERMISSION_DENIED only for a workload sandbox (the workload check, as
   * routeLeaseControl's).
   */
  routeKeepalive(
    sandboxId: string,
    workspaceKey: string,
    sessionId?: string,
    request?: Uint8Array,
  ): void;
  /**
   * A lease hint: `request`, the client's encoded LeaseHintRequest, forwarded unchanged with the
   * token's `workspaceKey`. Fire-and-forget, as routeKeepalive: a hint not written (no worker, a
   * worker without LEASE_HINTS_CAPABILITY, a failed write) is counted in hintCounts, not thrown.
   * Throws PERMISSION_DENIED only for a workload sandbox. `scope` is the caller's token's, for the
   * counts. At most every LEASE_HINT_LOG_MS, and at drain, the totals are logged.
   */
  routeHint(
    sandboxId: string,
    workspaceKey: string,
    request: Uint8Array,
    scope: SandboxScope,
  ): void;
  /** What routeHint has done since the relay started. */
  hintCounts(): Readonly<HintCounts>;
  /**
   * Graceful stop (#453): refuse every later Hello and every later Exec, wait up to `graceMs` for
   * the Execs already in flight to end (#1066, step 3), then run each parked session's teardown and
   * await its record remove and detach mark, then end its stream. A relay stopped without this
   * leaves stale records that turns lease until the worker reattaches, failing inside the turn with
   * `no live worker` instead of answering 503 pending. Never rejects: store failures are logged.
   *
   * `graceMs` defaults to EXEC_DRAIN_GRACE_MS; 0 tears down at once, as before the wait existed.
   */
  drain(graceMs?: number): Promise<void>;
}

function bearer(md?: { get: (k: string) => string[] }): string | undefined {
  const v = md?.get('authorization')?.[0];
  return v?.startsWith('Bearer ') ? v.slice(7) : undefined;
}

export function createRelay(deps: RelayDeps): Relay {
  const sessions = new Map<string, Parked>();
  const timers = deps.timers ?? defaultTimers;
  const now = deps.now ?? (() => performance.now());
  const wallNow = deps.wallNow ?? Date.now;
  const random = deps.random ?? Math.random;
  const refreshMs = deps.presenceRefreshMs;
  if (
    refreshMs !== undefined &&
    !(Number.isInteger(refreshMs) && refreshMs > 0 && refreshMs <= MAX_TIMER_MS)
  ) {
    throw new RangeError(
      `presenceRefreshMs must be a whole number of ms in 1..${MAX_TIMER_MS}, got ${refreshMs}`,
    );
  }
  if (deps.owners && refreshMs === undefined) {
    throw new Error('owners need presenceRefreshMs: the live marker is refreshed with presence');
  }
  let draining = false;
  // Execs with a sink registered, over every session: what drain waits for. A counter, not a sum
  // over the session map, because teardown drops a session while its generators are still returning.
  let inflight = 0;
  // Set only while drain waits for those Execs; called when the last one ends.
  let execsEnded: (() => void) | undefined;
  // One ctl_id space for the whole relay, so an id is never reused while any call could hold it.
  let nextCtlId = 0;
  // Every attach stream still open, parked or not. A stream connected but not yet parked (its Hello
  // has not arrived, or never will) holds a server's tryShutdown open just as a parked one does, so
  // drain must end those too (#462 review).
  const open = new Set<AttachStream>();
  function close(stream: AttachStream): void {
    if (open.delete(stream)) stream.end();
  }

  /**
   * Write presence for `session`, retrying until it lands or that session is torn down, then write it
   * again about every `deps.presenceRefreshMs` (when set) until teardown, so a Redis that lost its data gets it back (#1105).
   *
   * One put used to be the whole story, so a Redis that was not reachable at attach time -- on
   * Kubernetes, where setup.sh applies every workload at once, Redis routinely comes up after the
   * sandboxes -- left an attached sandbox missing from sh:sandbox:records for good: the stream stayed
   * up, so the worker never re-Hello'd, and no turn could lease it (#423, Task 16b). RedisRecordStore's
   * client gives up after a bounded reconnect, and the store then reconnects that same client on its
   * next call -- both after a failed first connect and after an established connection was given up
   * on -- so retrying the put is enough.
   *
   * Every attempt first checks that the session map still holds THIS session object, by identity.
   * After teardown it does not, so no attempt starts after teardown's remove: a late write would point
   * turns at a gone worker. A reattach under the same id is a different object, so a stale retry
   * cannot write on its behalf either. An attempt already in flight when teardown runs is ordered
   * before the remove: both go through RedisRecordStore's one client (a re-arm reconnects that client,
   * it never builds a second one), whose command queue is FIFO, so the hSet is queued ahead of the
   * hDel. If the put is still waiting on a reconnect, the remove waits on the same connect promise
   * and is issued after it. A refresh is the same attempt on a longer timer, so all of this holds for
   * it too; a refresh that fails falls back to the retry backoff from its base.
   *
   * A checked session (one with `owner`) also refreshes its build's live marker (host failover
   * §6.2), so the marker is renewed on this cadence, well inside SH_OWNER_LIVE_SECONDS. Every attempt
   * writes it before the put, the first too, though the attach has just written it: a session this
   * one displaced may have a refresh in flight that lands after this one's check wrote the marker,
   * and its teardown's clear then matches that refresh's liveEpoch and deletes the marker. The first
   * attempt's write is issued after that clear, through the same FIFO client, so it writes the
   * marker back. 'stale' means the build moved to another owner: the session is torn down, its
   * stream closed, and nothing is put. 'missing' (a Redis that lost the record) keeps the attach,
   * logged, until the control plane's wanted pass rewrites the record. A live write that fails is a
   * failed attempt. A checked session whose live writes have not landed ('ok' or 'missing': the
   * store answered) for RELAY_LIVE_LOST_MS since the last one that did is torn down and its stream
   * closed, a timer re-armed at each landed write, so a hung write counts as well as a failing one.
   */
  function putPresence(id: string, session: Parked, rec: SandboxRecord): void {
    let delay = PRESENCE_RETRY_BASE_MS;
    let failures = 0;
    let handle: unknown;
    // Chosen once, so this session keeps its place in the period.
    const refresh =
      refreshMs === undefined
        ? undefined
        : Math.max(1, Math.round(refreshMs * (1 - PRESENCE_REFRESH_JITTER * random())));
    const live = () => sessions.get(id) === session;
    // The live-lost timer of a checked session, re-armed from each landed live write.
    let lostHandle: unknown;
    // Named: the ownership tests tell this timer from presence's by its function's name.
    const liveLost = () => {
      lostHandle = undefined;
      if (!live()) return;
      console.error(
        `attach for ${id} closed: its ownership live marker could not be refreshed for ${RELAY_LIVE_LOST_MS / 1000} s`,
      );
      // The stream ends at once, not after teardown's Redis writes: a Redis that hangs is what armed
      // this timer, and the worker self-fences only once its stream ends. Teardown's synchronous
      // part (the session leaves the map, the remove is issued) runs first; the 'end' it may emit
      // then finds the session gone (identity-guarded) and does nothing.
      void session.teardown();
      close(session.stream);
    };
    const armLost = (fromMs: number) => {
      if (lostHandle !== undefined) timers.clearTimeout(lostHandle);
      lostHandle = timers.setTimeout(liveLost, Math.max(0, RELAY_LIVE_LOST_MS - (now() - fromMs)));
    };
    if (session.owner) armLost(session.liveOkAt ?? now());
    // Resolves true once the put landed, false if the attempt ended without one. Async, so a
    // synchronous throw from a store is a failed attempt too, not an escape from the retry; without
    // an owner the put is still issued synchronously, as before.
    const put = async (): Promise<boolean> => {
      const owner = session.owner;
      if (owner) {
        let result: LiveResult;
        const issuedAt = now();
        try {
          result = await deps.owners!.live(owner.buildId, owner.host, owner.epoch, wallNow());
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          throw new Error(`ownership live write failed: ${message}`);
        }
        if (!live()) return false;
        if (result !== 'stale') armLost(issuedAt);
        if (result === 'stale') {
          console.error(`attach for ${id} closed: its build moved to another owner`);
          // At once, as liveLost does: never behind teardown's Redis writes.
          void session.teardown();
          close(session.stream);
          return false;
        }
        if (result === 'missing') {
          console.error(
            `ownership record for ${owner.buildId} is missing; keeping the attach until the wanted pass rewrites it`,
          );
        }
      }
      await deps.records.put(rec);
      return true;
    };
    const attempt = () => {
      handle = undefined;
      if (!live()) return;
      put().then(
        (landed) => {
          if (!landed || !live()) return;
          if (failures > 0) {
            console.log(`presence put for ${id} landed after ${failures} failed attempt(s)`);
          }
          failures = 0;
          delay = PRESENCE_RETRY_BASE_MS;
          if (refresh !== undefined) handle = timers.setTimeout(attempt, refresh);
        },
        (e: unknown) => {
          if (!live()) return;
          failures += 1;
          // One line, message only. RedisRecordStore's errors are already URL-redacted (Task 3).
          const message = e instanceof Error ? e.message : String(e);
          console.error(
            `presence put failed for ${id} (attempt ${failures}, retrying in ${delay} ms): ${message}`,
          );
          handle = timers.setTimeout(attempt, delay);
          delay = Math.min(delay * 2, PRESENCE_RETRY_MAX_MS);
        },
      );
    };
    session.cancelPresence = () => {
      if (handle !== undefined) timers.clearTimeout(handle);
      handle = undefined;
      if (lostHandle !== undefined) timers.clearTimeout(lostHandle);
      lostHandle = undefined;
    };
    attempt();
  }

  function onAttach(stream: AttachStream): void {
    if (draining) {
      stream.end();
      return;
    }
    open.add(stream);
    let sandboxId: string | undefined;
    // The session THIS stream's Hello parked, so teardown acts on it and on nothing else.
    let own: Parked | undefined;
    // Set once a Hello's ownership check has started: a later Hello is ignored, as one is once
    // sandboxId is set. Never cleared: a check that fails closes the stream.
    let checking = false;
    stream.on('data', (frame: WorkerFrame) => {
      if (frame.hello && !sandboxId && !checking) {
        const id = frame.hello.sandboxId;
        // Draining: the stop already removed every record, so a session parked now would write one
        // that nothing removes.
        if (draining) {
          close(stream);
          return;
        }
        const token = bearer(stream.metadata);
        let binding: AttachBinding | undefined;
        if (deps.validateToken(token, id)) {
          // The shared or per-id token. With attach keys configured it cannot take a workload's id.
          if (deps.verifyAttach && WORKLOAD_SANDBOX_ID_RE.test(id)) {
            console.error(`attach refused for ${id}: a workload sandbox id needs an attach token`);
            close(stream);
            return;
          }
        } else if (deps.verifyWorker && TEMPLATE_WORKER_RE.test(id)) {
          const verdict = deps.verifyWorker(token, id);
          if (!verdict.ok) {
            // Only reported when a token was presented, as below; the reason is fixed, never the token.
            if (token) console.error(`attach refused for ${id}: ${verdict.reason}`);
            close(stream);
            return;
          }
          if (deps.owners) {
            checking = true;
            // A throw past the awaits is a refusal too: logged with a fixed reason and the error's
            // message only, never the object. It can come from park after the session is set (a
            // welcome write that throws), so the session is torn down, as an expiry does, before
            // the stream is closed; teardown is identity-guarded, so with nothing parked it is a no-op.
            checkOwner(id, frame.hello, verdict.claims, deps.owners).catch((e: unknown) => {
              const message = e instanceof Error ? e.message : String(e);
              console.error(`attach refused for ${id}: ownership check failed: ${message}`);
              void teardown().then(() => close(stream));
            });
            return;
          }
        } else if (deps.verifyAttach) {
          const verdict = deps.verifyAttach(token);
          if (!verdict.binding) {
            // Only reported when a token was presented: a missing one is the ordinary bad-token path.
            if (token) console.error(`attach refused for ${id}: ${verdict.reason}`);
            close(stream);
            return;
          }
          if (!idMatchesWorkload(id, verdict.binding)) {
            console.error(
              `attach refused for ${id}: sandbox id is not an ordinal below n of its token's workload`,
            );
            close(stream);
            return;
          }
          binding = verdict.binding;
        } else {
          close(stream); // reject before parking; no presence written
          return;
        }
        if (sessions.has(id)) {
          // Another worker is already live for this sandboxId. Reject the
          // duplicate rather than overwriting the session map: if we let this
          // Hello win, worker-1's later disconnect teardown would call
          // sessions.delete(id) on what is now worker-2's session, evicting
          // the live worker and removing its presence out from under it. A
          // genuine reconnect is unaffected — worker-1's own teardown already
          // ran (removing the old session) before a new Hello can arrive.
          close(stream);
          return;
        }
        park(id, frame.hello, binding);
        return;
      }
      // chunk/end/error/lease frames are dispatched to the per-reqId sink registered by routeExec
      const parked = sandboxId ? sessions.get(sandboxId) : undefined;
      if (!parked) return;
      if (frame.leaseResult) {
        // Settled once: an answer after the timeout, or a duplicate, finds no waiter.
        parked.controls.get(frame.leaseResult.ctlId)?.resolve(frame.leaseResult);
        return;
      }
      if (frame.releaseResult) {
        // The same: settled once, a late or duplicate answer finds no waiter.
        parked.releases.get(frame.releaseResult.ctlId)?.resolve(frame.releaseResult);
        return;
      }
      const reqId =
        frame.chunk?.reqId ?? frame.end?.reqId ?? frame.error?.reqId ?? frame.lease?.reqId;
      if (reqId !== undefined) parked.sinks.get(reqId)?.(toExecEvent(frame));
    });
    /**
     * Park this stream's Hello as `id`: the session, its expiry timer, its presence and its welcome.
     * The one place a session is made, so the synchronous Hello paths and the checked one cannot
     * differ in what parking writes. The caller has already refused a duplicate.
     */
    function park(
      id: string,
      hello: Hello,
      binding: AttachBinding | undefined,
      owner?: Parked['owner'],
      liveOkAt?: number,
    ): void {
      sandboxId = id;
      const session: Parked = {
        stream,
        capabilities: [...hello.capabilities],
        sinks: new Map(),
        controls: new Map(),
        releases: new Map(),
        keepaliveAtMs: new Map(),
        hintWindows: new Map(),
        teardown,
        ...(binding ? { workload: binding.workload } : {}),
        ...(owner ? { owner } : {}),
        ...(liveOkAt !== undefined ? { liveOkAt } : {}),
      };
      own = session;
      sessions.set(id, session);
      if (binding) armExpiry(session, binding.expiresAtMs);
      const rec: SandboxRecord = {
        sandboxId: id,
        // Without attach keys, exactly as sent (today's behaviour).
        labels: deps.verifyAttach ? trustedLabels(hello.labels, binding) : hello.labels,
        capabilities: hello.capabilities,
        // Advertised by the worker but not yet consulted for leasing —
        // select-sandbox still leases against its own opts.cap. Wiring
        // capacityMax into leasing decisions is a later slice.
        capacityMax: hello.capacityMax,
        transport: 'grpc',
      };
      // Cleared BEFORE the presence put: both go through the record store's one client, whose queue
      // is FIFO, so the DEL reaches Redis first and no reader sees a present sandbox with a stale mark.
      void deps.detach?.clear(id).catch((e) => console.error('detach mark clear failed', e));
      putPresence(id, session, rec);
      // epochChecked only for a session that passed the ownership check (host failover §6.2). The
      // liveness frames go to any session that asks, checked or not, whatever SH_FAILOVER is: only a
      // shared worker asks (host failover §6.4).
      if (hello.capabilities.includes(WELCOME_CAPABILITY)) {
        const liveness = hello.capabilities.includes(RELAY_LIVENESS_CAPABILITY);
        stream.write({
          welcome: {
            epochChecked: owner !== undefined,
            livenessIntervalMs: liveness ? RELAY_LIVENESS_MS : 0,
          },
        });
        if (liveness) armLiveness(id, session);
      }
    }
    /**
     * A RelayLiveness frame every RELAY_LIVENESS_MS while `session` is the one parked under `id`,
     * until teardown cancels it. A write that throws stops this session's frames, logged once; the
     * stream's own error path tears the session down.
     */
    function armLiveness(id: string, session: Parked): void {
      let handle: unknown;
      const liveness = () => {
        handle = undefined;
        if (sessions.get(id) !== session) return;
        try {
          stream.write({ liveness: {} });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          console.error(`liveness frame to ${id} failed, no more are sent: ${message}`);
          return;
        }
        // The write may have run the stream's end path, and teardown found no handle to clear.
        if (sessions.get(id) !== session) return;
        handle = timers.setTimeout(liveness, RELAY_LIVENESS_MS);
      };
      session.cancelLiveness = () => {
        if (handle !== undefined) timers.clearTimeout(handle);
        handle = undefined;
      };
      handle = timers.setTimeout(liveness, RELAY_LIVENESS_MS);
    }
    /**
     * The ownership check of a Hello verifyWorker admitted (host failover §6.2), with SH_FAILOVER on.
     * Every refusal is logged with a fixed reason and closes the stream; nothing parks or is written
     * before the check passes. Fails closed: a record that cannot be read refuses.
     */
    async function checkOwner(
      id: string,
      hello: Hello,
      claims: WorkerTokenClaims,
      owners: RelayOwners,
    ): Promise<void> {
      const refuse = (reason: string) => {
        console.error(`attach refused for ${id}: ${reason}`);
        close(stream);
      };
      const epoch = claims.epoch;
      if (epoch === undefined) return refuse('worker token has no epoch');
      let rec: BuildOwner | undefined;
      try {
        rec = await owners.get(claims.bld);
      } catch {
        return refuse('ownership record unreadable');
      }
      if (!rec) return refuse('no ownership record for its build');
      if (rec.host !== claims.host) return refuse("worker token host is not the build's owner");
      if (epoch < rec.epoch) return refuse("worker token epoch is below the ownership record's");
      let live: LiveResult;
      const liveOkAt = now();
      try {
        live = await owners.live(claims.bld, claims.host, epoch, wallNow());
      } catch {
        return refuse('ownership record unreadable');
      }
      if (live !== 'ok') return refuse('ownership record moved during the attach');
      // The stream ended, or a drain began, during the awaits: nothing parks and nothing is
      // written. The live marker just written is left to lapse; it holds a move off for at most
      // SH_OWNER_LIVE_SECONDS.
      if (draining || !open.has(stream)) {
        close(stream);
        return;
      }
      // The duplicate rule, re-checked now that the awaits are over. A checked session at a lower
      // epoch is a worker the build has moved away from: it is displaced, torn down (its record
      // removed, through the same FIFO client, before this one's put) and its stream ended. Its
      // teardown is the identity-guarded one, so its stream's own end later does nothing. Any
      // other live session, a static-token one included, refuses this Hello as before.
      const other = sessions.get(id);
      if (other) {
        if (!other.owner || other.owner.epoch >= epoch) {
          return refuse('another worker is attached for this sandbox');
        }
        void other.teardown();
        close(other.stream);
      }
      park(id, hello, undefined, { buildId: claims.bld, host: claims.host, epoch }, liveOkAt);
    }
    /**
     * Registered for both 'end' and 'error', and a stream can emit both. Guarded by session
     * identity (#434): only while the map still holds THIS stream's session does teardown act. The
     * second event finds the map empty -- or, if the worker reattached in between, holding the NEW
     * session under the same id, which a by-id teardown used to evict: cancelling its presence
     * retry, failing its execs and removing its record.
     */
    /**
     * No attach stream outlives its token (spec §3.1): at the deadline the session is torn down and
     * the stream ended, so the worker redials and re-reads its token file. Torn down first, as drain
     * does, so its record is gone before the worker can park again. Re-armed across setTimeout's
     * 24.8-day ceiling so a long-lived token is never cut early.
     */
    function armExpiry(session: Parked, deadlineMs: number): void {
      let handle: unknown;
      const arm = () => {
        const left = deadlineMs - Date.now();
        if (left > MAX_TIMER_MS) {
          handle = timers.setTimeout(arm, MAX_TIMER_MS);
          return;
        }
        handle = timers.setTimeout(
          () => {
            handle = undefined;
            if (sessions.get(sandboxId!) !== session) return;
            console.error(`attach stream for ${sandboxId} closed: its attach token expired`);
            void teardown().then(() => close(stream));
          },
          Math.max(0, left),
        );
      };
      session.cancelExpiry = () => {
        if (handle !== undefined) timers.clearTimeout(handle);
        handle = undefined;
      };
      arm();
    }
    function teardown(): Promise<void> {
      if (!sandboxId || !own || sessions.get(sandboxId) !== own) return Promise.resolve();
      const parked = own;
      own = undefined;
      parked.cancelLiveness?.();
      parked.cancelExpiry?.();
      parked.cancelPresence?.();
      // Fail any in-flight execs fast instead of leaving their routeExec
      // generators parked forever on a frame that will never arrive.
      for (const [reqId, sink] of parked.sinks) {
        sink({ error: { reqId, message: 'worker disconnected' } } as ExecEvent);
      }
      // And every lease control waiting on this worker.
      const waiting = [...parked.controls.values()];
      parked.controls.clear();
      for (const c of waiting) c.reject(statusError(status.UNAVAILABLE, 'worker disconnected'));
      // And every release.
      const releasing = [...parked.releases.values()];
      parked.releases.clear();
      for (const r of releasing) r.reject(statusError(status.UNAVAILABLE, 'worker disconnected'));
      sessions.delete(sandboxId);
      const removed = deps.records
        .remove(sandboxId)
        .catch((e) => console.error('presence remove failed', e));
      // After the remove, through the same client: a reader that sees the record gone and no mark
      // yet writes its own (SET-if-absent), which this overwrite then corrects to the true time.
      // Issued now, not after `removed` settles: the client's FIFO queue already orders it.
      const marked = deps.detach
        ?.mark(sandboxId)
        .catch((e) => console.error('detach mark write failed', e));
      // A checked session clears its own live marker, after the remove, so a move need not wait the
      // marker out. Fire-and-forget: a failed clear only lapses. The store clears only a marker whose
      // host and liveEpoch are this session's: one since rewritten by the session that displaced
      // this one (on the same host too, at a higher epoch) or by the build's new owner stays.
      const owner = parked.owner;
      if (owner) {
        const gone = sandboxId;
        new Promise<void>((resolve) =>
          resolve(deps.owners!.clearLive(owner.buildId, owner.host, owner.epoch)),
        ).catch((e: unknown) => {
          const message = e instanceof Error ? e.message : String(e);
          console.error(`ownership live clear failed for ${gone}: ${message}`);
        });
      }
      return Promise.all([removed, marked]).then(() => {});
    }
    stream.on('end', () => {
      open.delete(stream);
      void teardown();
    });
    stream.on('error', () => {
      open.delete(stream);
      void teardown();
    });
  }

  async function* routeExec(
    sandboxId: string,
    exec: Exec,
    opts: { workload?: string } = {},
  ): AsyncGenerator<ExecEvent> {
    const reqId = exec.reqId;
    // Refused before a frame is written, so this Exec never ran and its caller may retry it on the
    // successor relay -- unlike the `worker disconnected` a teardown hands one already in flight.
    if (draining) throw statusError(status.UNAVAILABLE, 'sandbox-relay is draining; retry');
    const parked = sessions.get(sandboxId);
    if (!parked) throw new Error(`no live worker for sandbox '${sandboxId}'`);
    if (deps.verifyAttach) {
      const want = opts.workload ?? '';
      const have = parked.workload ?? '';
      if (have && want !== have) {
        throw workloadMismatch(
          `sandbox '${sandboxId}' belongs to a workload this Exec does not name`,
        );
      }
      if (!have && want) {
        throw workloadMismatch(
          `sandbox '${sandboxId}' belongs to no workload; this Exec names one`,
        );
      }
    }

    // P5-R37: checked against the worker this Exec is written to, so a worker that attached after
    // the sandbox caller's own check cannot be handed a kind it would run as a command. An unset
    // kind goes out as 0, a command, so it is one here too.
    const kind = exec.kind ?? ExecKind.EXEC_KIND_COMMAND;
    if (
      kind !== ExecKind.EXEC_KIND_COMMAND &&
      !parked.capabilities.includes(LEASE_PROCESSES_CAPABILITY)
    ) {
      throw statusError(status.FAILED_PRECONDITION, WORKER_WITHOUT_PROCESSES);
    }

    if (parked.sinks.has(reqId))
      throw new Error(
        `req_id ${reqId} already in flight for sandbox '${sandboxId}': refusing to overwrite the live sink (a collision would detach the first caller and interleave both execs' output — see #179)`,
      );

    const queue: ExecEvent[] = [];
    let notify: (() => void) | undefined;
    let done = false;
    parked.sinks.set(reqId, (ev) => {
      queue.push(ev);
      if (ev.end || ev.error) done = true;
      notify?.();
    });
    inflight += 1;

    parked.stream.write({ exec } as ServerFrame);

    try {
      while (true) {
        while (queue.length) {
          const ev = queue.shift()!;
          yield ev;
          if (ev.end || ev.error) return;
        }
        if (done) return;
        await new Promise<void>((r) => (notify = r));
      }
    } finally {
      parked.sinks.delete(reqId);
      inflight -= 1;
      if (inflight === 0) execsEnded?.();
    }
  }

  function routeAbort(sandboxId: string, reqId: number): void {
    sessions.get(sandboxId)?.stream.write({ abort: { reqId } } as ServerFrame);
  }

  function routeLeaseControl(
    sandboxId: string,
    f: Omit<LeaseControlFrame, 'ctlId'>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<LeaseControlResult> {
    const parked = sessions.get(sandboxId);
    if (!parked) {
      return Promise.reject(
        statusError(status.UNAVAILABLE, `no live worker for sandbox '${sandboxId}'`),
      );
    }
    const refused = leaseOnWorkload(sandboxId, parked, 'lease control');
    if (refused) return Promise.reject(refused);
    if (signal?.aborted) {
      return Promise.reject(statusError(status.CANCELLED, 'lease control cancelled'));
    }
    const ctlId = ++nextCtlId;
    return new Promise<LeaseControlResult>((resolve, reject) => {
      let handle: unknown;
      // Every way out goes through here: the waiter, the timer and the abort listener all go at once.
      const settle = () => {
        if (parked.controls.get(ctlId) === entry) parked.controls.delete(ctlId);
        timers.clearTimeout(handle);
        signal?.removeEventListener('abort', onAbort);
      };
      const entry: PendingControl = {
        resolve: (r) => {
          settle();
          resolve(r);
        },
        reject: (err) => {
          settle();
          reject(err);
        },
      };
      const onAbort = () => entry.reject(statusError(status.CANCELLED, 'lease control cancelled'));
      parked.controls.set(ctlId, entry);
      handle = timers.setTimeout(
        () =>
          entry.reject(
            statusError(
              status.DEADLINE_EXCEEDED,
              `the worker did not answer the lease control within ${timeoutMs} ms`,
            ),
          ),
        timeoutMs,
      );
      signal?.addEventListener('abort', onAbort);
      try {
        // fromPartial: ts-proto's encode throws on a message literal missing a field.
        parked.stream.write({
          leaseControl: LeaseControlFrame.fromPartial({ ...f, ctlId }),
        } as ServerFrame);
      } catch (err) {
        entry.reject(
          statusError(
            status.UNAVAILABLE,
            `lease control not sent to the worker: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  function routeRelease(
    sandboxId: string,
    workspaceKey: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ReleaseResult> {
    const parked = sessions.get(sandboxId);
    if (!parked) {
      return Promise.reject(
        statusError(status.UNAVAILABLE, `no live worker for sandbox '${sandboxId}'`),
      );
    }
    const refused = leaseOnWorkload(sandboxId, parked, 'release');
    if (refused) return Promise.reject(refused);
    if (!parked.capabilities.includes(RELEASE_CAPABILITY)) {
      return Promise.reject(statusError(status.FAILED_PRECONDITION, WORKER_WITHOUT_RELEASE));
    }
    if (signal?.aborted) return Promise.reject(statusError(status.CANCELLED, 'release cancelled'));
    const ctlId = ++nextCtlId;
    return new Promise<ReleaseResult>((resolve, reject) => {
      let handle: unknown;
      // As routeLeaseControl's: every way out removes the waiter, the timer and the listener.
      const settle = () => {
        if (parked.releases.get(ctlId) === entry) parked.releases.delete(ctlId);
        timers.clearTimeout(handle);
        signal?.removeEventListener('abort', onAbort);
      };
      const entry: PendingRelease = {
        resolve: (r) => {
          settle();
          resolve(r);
        },
        reject: (err) => {
          settle();
          reject(err);
        },
      };
      const onAbort = () => entry.reject(statusError(status.CANCELLED, 'release cancelled'));
      parked.releases.set(ctlId, entry);
      handle = timers.setTimeout(
        () =>
          entry.reject(
            statusError(
              status.DEADLINE_EXCEEDED,
              `the worker did not answer the release within ${timeoutMs} ms`,
            ),
          ),
        timeoutMs,
      );
      signal?.addEventListener('abort', onAbort);
      try {
        parked.stream.write({
          release: ReleaseFrame.fromPartial({ ctlId, workspaceKey }),
        } as ServerFrame);
      } catch (err) {
        entry.reject(
          statusError(
            status.UNAVAILABLE,
            `release not sent to the worker: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  function routeKeepalive(
    sandboxId: string,
    workspaceKey: string,
    sessionId = '',
    request?: Uint8Array,
  ): void {
    const parked = sessions.get(sandboxId);
    if (!parked) return;
    const refused = leaseOnWorkload(sandboxId, parked, 'lease keepalive');
    if (refused) throw refused;
    const t = now();
    // The session id follows the first NUL: a token's workspace key holds none, and the caller has
    // refused a session id that does, so the overflow key (a second NUL) is no session's.
    const prefix = `${workspaceKey}\u0000`;
    let key = prefix + sessionId;
    if (!parked.keepaliveAtMs.has(key)) {
      let live = 0;
      for (const [k, at] of parked.keepaliveAtMs) {
        if (k.startsWith(prefix) && t - at < LEASE_KEEPALIVE_COALESCE_MS) live += 1;
      }
      if (live >= LEASE_KEEPALIVE_MAX_SESSIONS) key = `${prefix}\u0000`;
    }
    const last = parked.keepaliveAtMs.get(key);
    if (last !== undefined && t - last < LEASE_KEEPALIVE_COALESCE_MS) return;
    try {
      parked.stream.write({
        keepalive: LeaseKeepaliveFrame.fromPartial({
          workspaceKey,
          ...(request ? { keepalive: request } : {}),
        }),
      } as ServerFrame);
      // Only a frame written opens a window: after a failed write the next keepalive tries again.
      // Entries past their window go too, so the map holds only workspaces active in the last one.
      for (const [k, at] of parked.keepaliveAtMs) {
        if (t - at >= LEASE_KEEPALIVE_COALESCE_MS) parked.keepaliveAtMs.delete(k);
      }
      parked.keepaliveAtMs.set(key, t);
    } catch (err) {
      // Fire-and-forget: the caller is answered OK either way, and a stream this broken is torn
      // down by its own end or error event.
      console.error(
        `lease keepalive not sent to sandbox '${sandboxId}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const hints: HintCounts = {
    receivedExec: 0,
    receivedLeaseHint: 0,
    forwarded: 0,
    noWorker: 0,
    noCapability: 0,
    writeFailed: 0,
    rateLimited: 0,
  };
  const startedMs = wallNow();
  // The timer for the next count line: armed by the first hint since start or the last line, so an
  // idle relay holds no timer and logs nothing. Wrapped: a fake timer's handle may be falsy.
  let hintLog: { handle: unknown } | undefined;
  let hintLogStopped = false;

  function logHints(): void {
    hintLog = undefined;
    const h = hints;
    console.log(
      `lease hint counts: started_ms=${startedMs} now_ms=${wallNow()} ` +
        `received_exec=${h.receivedExec} received_lease_hint=${h.receivedLeaseHint} ` +
        `forwarded=${h.forwarded} no_worker=${h.noWorker} no_capability=${h.noCapability} ` +
        `rate_limited=${h.rateLimited} write_failed=${h.writeFailed}`,
    );
  }

  function routeHint(
    sandboxId: string,
    workspaceKey: string,
    request: Uint8Array,
    scope: SandboxScope,
  ): void {
    const parked = sessions.get(sandboxId);
    if (parked) {
      const refused = leaseOnWorkload(sandboxId, parked, 'lease hint');
      if (refused) throw refused;
    }
    switch (scope) {
      case SANDBOX_SCOPE_EXEC:
        hints.receivedExec += 1;
        break;
      case SANDBOX_SCOPE_LEASE_HINT:
        hints.receivedLeaseHint += 1;
        break;
      default: {
        // A new scope must be counted here first.
        const unknown: never = scope;
        throw new Error(`lease hint: unknown token scope ${String(unknown)}`);
      }
    }
    if (!hintLog && !hintLogStopped) {
      const handle = timers.setTimeout(logHints, LEASE_HINT_LOG_MS);
      // A count line is no reason to keep the process up.
      (handle as { unref?: () => void } | undefined)?.unref?.();
      hintLog = { handle };
    }
    if (!parked) {
      hints.noWorker += 1;
      return;
    }
    if (!parked.capabilities.includes(LEASE_HINTS_CAPABILITY)) {
      hints.noCapability += 1;
      if (!parked.hintDropLogged) {
        // Once per attach: enough to say this worker is too old for hints, without a line per turn.
        parked.hintDropLogged = true;
        console.error(
          `lease hints for sandbox '${sandboxId}' dropped: its worker does not advertise ${LEASE_HINTS_CAPABILITY}`,
        );
      }
      return;
    }
    const t = now();
    const win = parked.hintWindows.get(workspaceKey);
    if (win && t - win.openedMs < LEASE_HINT_WINDOW_MS) {
      if (win.count >= LEASE_HINTS_PER_WINDOW) {
        hints.rateLimited += 1;
        return;
      }
      win.count += 1;
    } else {
      // A new window: the others past theirs go too, so the map holds only active workspaces.
      for (const [k, w] of parked.hintWindows) {
        if (t - w.openedMs >= LEASE_HINT_WINDOW_MS) parked.hintWindows.delete(k);
      }
      parked.hintWindows.set(workspaceKey, { openedMs: t, count: 1 });
    }
    try {
      parked.stream.write({
        hint: LeaseHintFrame.fromPartial({ workspaceKey, hint: request }),
      } as ServerFrame);
      hints.forwarded += 1;
    } catch (err) {
      hints.writeFailed += 1;
      console.error(
        `lease hint not sent to sandbox '${sandboxId}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * The lease routes' half of routeExec's workload check (SBX0 §3.3): their only callers are
   * sandbox-token callers, which name no workload, so a workload sandbox refuses them, as it
   * refuses an Exec that names none. Checked only with attach keys, as routeExec's is.
   */
  function leaseOnWorkload(
    sandboxId: string,
    parked: Parked,
    what: string,
  ): (Error & { code: number; details: string }) | undefined {
    if (!deps.verifyAttach || !parked.workload) return undefined;
    return workloadMismatch(`${what} not permitted: sandbox '${sandboxId}' belongs to a workload`);
  }

  async function drain(graceMs = EXEC_DRAIN_GRACE_MS): Promise<void> {
    draining = true;
    // The count line first, so a hung teardown below cannot lose it. The servers take no new calls
    // by now, but grpc-js can still run handlers for calls already open: those few hints are
    // counted, not logged.
    hintLogStopped = true;
    if (hintLog) {
      timers.clearTimeout(hintLog.handle);
      logHints();
    }
    // The Execs already in flight first: `draining` refuses new ones from here on, so this waits on
    // a set that only shrinks, and a stream that dies meanwhile ends its own Execs through teardown.
    if (inflight > 0 && graceMs > 0) {
      await new Promise<void>((resolve) => {
        const handle = timers.setTimeout(() => {
          execsEnded = undefined;
          console.error(
            `drain: ${inflight} exec(s) still in flight after ${graceMs} ms; ending them`,
          );
          resolve();
        }, graceMs);
        execsEnded = () => {
          execsEnded = undefined;
          timers.clearTimeout(handle);
          resolve();
        };
      });
    }
    const parked = [...sessions.values()];
    const parkedStreams = new Set(parked.map((p) => p.stream));
    // Unparked streams have no record to remove, so they end at once.
    for (const stream of [...open]) if (!parkedStreams.has(stream)) close(stream);
    await Promise.all(
      parked.map(async (p) => {
        await p.teardown();
        // Ended only after the record is gone, so the worker cannot reattach (to a successor
        // relay) while this one's remove is still queued behind its new put.
        close(p.stream);
      }),
    );
  }

  return {
    onAttach,
    parked: () => [...sessions.keys()],
    routeExec,
    routeAbort,
    workerCapabilities: (id) => sessions.get(id)?.capabilities,
    routeLeaseControl,
    routeRelease,
    routeKeepalive,
    routeHint,
    hintCounts: () => ({ ...hints }),
    drain,
  };
}

/** Map a worker→relay frame to the harness-facing ExecEvent oneof (Task 6 uses this). */
export function toExecEvent(frame: WorkerFrame): ExecEvent {
  if (frame.chunk) return { chunk: frame.chunk } as ExecEvent;
  if (frame.end) return { end: frame.end } as ExecEvent;
  if (frame.lease) return { lease: frame.lease } as ExecEvent;
  return { error: frame.error } as ExecEvent;
}
