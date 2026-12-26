/**
 * Each template host's last report, as the fence wait needs it (host failover spec §6.4): the time
 * of its last inventory and the `fence` block a host with SBX_SHARED sends. Kept in Redis, not in
 * HostRegistry's memory, so a control-plane restart during an orphan wait neither resets the wait
 * nor forgets the terms the wait is computed from (plan 4, spec change 2).
 */

/**
 * The `fence` block of a host agent's inventory, each field present only when the host knows it.
 * The Ceph settings come from the operator (SBX_CEPH_*): `sessionTimeoutS`, `sessionAutocloseS`,
 * `blocklistOnTimeout`. The worker's terms come from `microvm-worker -fence-times`: `selfFenceS`,
 * `detectS`, `flushS`, `fsyncS`, and `freezeS` (plan 4b D7: how long after a thaw the freeze watch
 * cuts the shared root). The host's own: `stopWatchS` (plan 4c D11, T_watch), how long after a
 * shared worker stops (SIGSTOP, ptrace, a frozen cgroup) the host's stopped-worker watch has killed
 * it and started the cut, sent only while the watch runs. Seconds, whole or not.
 */
export interface FenceReport {
  sessionTimeoutS?: number;
  sessionAutocloseS?: number;
  blocklistOnTimeout?: boolean;
  selfFenceS?: number;
  fsyncS?: number;
  detectS?: number;
  flushS?: number;
  freezeS?: number;
  stopWatchS?: number;
}

/**
 * The shared root's states as the agent reports them (`sbx-shared-root.sh status`, plan 4b D11), and
 * `unknown`, which the agent sends when it cannot read the state (its status failed, or no script).
 */
export const SHARED_ROOT_STATES = ['ok', 'recovering', 'stale', 'unreachable', 'unknown'] as const;
export type SharedRootState = (typeof SHARED_ROOT_STATES)[number];

/** An inventory's `sharedRoot`: the state, since when (epoch s, the host's clock), and why. */
export interface SharedRoot {
  state: SharedRootState;
  since: number;
  reason?: string;
}

/** The longest reason kept, as the agent cuts it. */
export const SHARED_ROOT_REASON_MAX = 500;

/**
 * One host's last inventory: `at`, epoch seconds on the control plane's clock (HostState.at's);
 * `shared`, whether it reported `limits.shared` (SBX_SHARED); its `fence` block, which only a
 * shared host sends; and its `sharedRoot` (plan 4b D11), which a shared host's agent from plan 4b
 * on sends. A shared host with no block (an older agent, or one whose report failed) is one whose
 * terms are unknown, not one that has none. A record without `sharedRoot` reads as sharedRootState
 * says.
 */
export interface HostRecord {
  at: number;
  shared?: true;
  fence?: FenceReport;
  sharedRoot?: SharedRoot;
}

/** Every record that parses, and the hosts whose stored value does not. */
export interface HostRecords {
  records: Map<string, HostRecord>;
  malformed: string[];
}

export interface HostFenceStore {
  /** Replaces the host's record. */
  put(host: string, rec: HostRecord): Promise<void>;
  /**
   * Every host's record; a value that does not parse is named in `malformed`, never dropped unseen.
   * `quiet`: log nothing (the operator view's read), so the once-per-host malformed line stays the
   * sweep's to say.
   */
  all(opts?: { quiet?: boolean }): Promise<HostRecords>;
}

/** One hash; field = host id, value = JSON HostRecord. */
export const HOST_FENCE_KEY = 'sbx:host-fence';

const NUMBER_FIELDS = [
  'sessionTimeoutS',
  'sessionAutocloseS',
  'selfFenceS',
  'fsyncS',
  'detectS',
  'flushS',
  'freezeS',
  'stopWatchS',
] as const;

/**
 * An inventory's `fence` value as a FenceReport, or undefined when it is not an object (the host
 * sent none). A field of the wrong type, or a negative or non-finite number, is dropped: the
 * report then reads as incomplete, which gives no failover, never as a shorter wait.
 */
export function parseFence(raw: unknown): FenceReport | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: FenceReport = {};
  for (const k of NUMBER_FIELDS) {
    const v = r[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  if (typeof r.blocklistOnTimeout === 'boolean') out.blocklistOnTimeout = r.blocklistOnTimeout;
  return out;
}

/**
 * An inventory's `sharedRoot` as a SharedRoot, or undefined when it is not one: an object whose
 * `state` is one of SHARED_ROOT_STATES and whose `since` is a finite number, not negative. A reason
 * that is not a non-empty string is left out; a long one is cut.
 */
export function parseSharedRoot(raw: unknown): SharedRoot | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const { state, since, reason } = raw as Record<string, unknown>;
  if (!(SHARED_ROOT_STATES as readonly unknown[]).includes(state)) return undefined;
  if (typeof since !== 'number' || !Number.isFinite(since) || since < 0) return undefined;
  return {
    state: state as SharedRootState,
    since,
    ...(typeof reason === 'string' && reason !== ''
      ? { reason: reason.slice(0, SHARED_ROOT_REASON_MAX) }
      : {}),
  };
}

/**
 * The sharedRoot an inventory is kept with (plan 4b D11, the rulings), `atS` its time. Every doubt
 * reads `unknown`, never ok and never dropped: a value that does not parse; and none at all from an
 * agent whose fence block has `freezeS`, which is a plan-4b agent whose status failed. None from an
 * agent without `freezeS` (an older one) is none: its fence block is incomplete anyway.
 */
export function inventorySharedRoot(
  raw: unknown,
  fence: FenceReport | undefined,
  atS: number,
): SharedRoot | undefined {
  if (raw === undefined) {
    if (fence?.freezeS === undefined) return undefined;
    return {
      state: 'unknown',
      since: atS,
      reason: 'the inventory has fence.freezeS but no sharedRoot',
    };
  }
  return (
    parseSharedRoot(raw) ?? {
      state: 'unknown',
      since: atS,
      reason: 'malformed sharedRoot in the inventory',
    }
  );
}

/**
 * A record's shared-root state as the failover rules read it: its sharedRoot's; `unknown` for one
 * with `fence.freezeS` but no sharedRoot (however it was stored); undefined for an older agent's,
 * with neither, which is never lost by report and whose fence block is incomplete.
 */
export function sharedRootState(rec: HostRecord): SharedRootState | undefined {
  if (rec.sharedRoot) return rec.sharedRoot.state;
  return rec.fence?.freezeS !== undefined ? 'unknown' : undefined;
}

/**
 * A stored value as a HostRecord: a finite number `at`, `shared` true if present, a fence block
 * re-parsed as parseFence does, and a sharedRoot as parseSharedRoot does. A record stored before
 * sharedRoot existed has none and parses; one whose sharedRoot does not parse is malformed.
 */
function parseRecord(v: string): HostRecord | undefined {
  let o: unknown;
  try {
    o = JSON.parse(v);
  } catch {
    return undefined;
  }
  if (typeof o !== 'object' || o === null) return undefined;
  const { at, shared, fence, sharedRoot } = o as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (shared !== undefined && shared !== true) return undefined;
  const f = fence === undefined ? undefined : parseFence(fence);
  if (fence !== undefined && !f) return undefined;
  const r = sharedRoot === undefined ? undefined : parseSharedRoot(sharedRoot);
  if (sharedRoot !== undefined && !r) return undefined;
  return {
    at,
    ...(shared ? { shared } : {}),
    ...(f ? { fence: f } : {}),
    ...(r ? { sharedRoot: r } : {}),
  };
}

/** The model the handler tests run on; it returns copies, so a caller can't edit a stored record. */
export class MemoryHostFenceStore implements HostFenceStore {
  private readonly recs = new Map<string, HostRecord>();

  async put(host: string, rec: HostRecord): Promise<void> {
    this.recs.set(host, structuredClone(rec));
  }

  async all(): Promise<HostRecords> {
    return {
      records: new Map([...this.recs].map(([h, r]) => [h, structuredClone(r)])),
      malformed: [],
    };
  }
}

/** Narrow on purpose, as OwnerRedisLike is. test/host-fence.test.ts runs it against a real Redis. */
export interface HostFenceRedisLike {
  hSet(key: string, field: string, value: string): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
}

/** The production HostFenceStore: one hash, one field per host, each put a whole replacement. */
export class RedisHostFenceStore implements HostFenceStore {
  /** The hosts whose malformed field was logged: once per host per process, not every sweep tick. */
  private readonly logged = new Set<string>();

  constructor(
    private readonly redis: HostFenceRedisLike,
    private readonly key: string = HOST_FENCE_KEY,
  ) {}

  async put(host: string, rec: HostRecord): Promise<void> {
    await this.redis.hSet(this.key, host, JSON.stringify(rec));
  }

  async all(opts: { quiet?: boolean } = {}): Promise<HostRecords> {
    const raw = await this.redis.hGetAll(this.key);
    const records = new Map<string, HostRecord>();
    const malformed: string[] = [];
    for (const [host, v] of Object.entries(raw)) {
      const rec = parseRecord(v);
      if (rec) records.set(host, rec);
      else malformed.push(host);
    }
    // fenceOf refuses while any is malformed; its next inventory rewrites a live host's field.
    const fresh = opts.quiet ? [] : malformed.filter((h) => !this.logged.has(h));
    for (const h of fresh) this.logged.add(h);
    if (fresh.length > 0)
      console.error(
        `host fence record malformed: ${fresh.join(', ')}; no failover until rewritten`,
      );
    return { records, malformed };
  }
}

/** Why no failover is possible: the readiness reason a build orphaned with no move carries. */
export const FENCE_REFUSALS = [
  'no_report',
  'incomplete',
  'blocklist_off',
  'fsync_not_below_timeout',
] as const;
export type FenceRefusal = (typeof FENCE_REFUSALS)[number];

export type Fence = { ok: true; fenceS: number } | { ok: false; reason: FenceRefusal };

/**
 * `T_fence`, seconds, over every host's last fence report, the lost host's own included (§6.4):
 *
 *   fenceS = max(T_ceph + max(freezeS),
 *                max(detectS) + max(fsyncS) + max(selfFenceS) + max(max(flushS), max(stopWatchS)))
 *            + marginS
 *
 * with `T_ceph` = max(sessionAutocloseS) (spec change 4) and each max over the hosts. The Ceph side
 * carries `freezeS` (plan 4b D7): a host that froze and thaws before `T_ceph` can write until its
 * freeze watch cuts the shared root, at most `freezeS` after the thaw. The worker's side carries
 * `fsyncS` beside §6.4's `T_detect + T_self + T_flush`: the self-fence timer starts only once the
 * worker's Serve returns, and Serve first waits for the in-flight Execs, whose end-of-Exec fsync is
 * bounded by `T_fsync` (§6.7). A host that keeps CephFS but loses the relay can so write for
 * `T_detect + T_fsync` before `T_self` even starts. At the defaults that side is 40 + 30 + 60 + 60
 * = 190 s, under the Ceph side's 300 + 6, so the default is max(306, 190) + 30 = 336 s.
 *
 * `stopWatchS` (plan 4c D11) stands beside `flushS`, not after it: a worker that stops instead of
 * fencing (at the latest when its fence would have begun) writes until the host's watch kills it
 * and starts the cut, at most `stopWatchS` later, as a fence's writes end within `flushS`. Its
 * default, 20 s (SBX_SHARED_STOPPED_S 10 plus twice the agent's 5 s heartbeat window), and its
 * largest, 40, are under the worker's 60 s `flushS`, so it changes no number (host-fence.test.ts
 * pins this against both sources). A counted host without it (no watch, or a watch whose heartbeat
 * is not fresh) is `incomplete`, as for any missing term (plan 4c Ruling 4): the stopped-worker limit is
 * open on that host.
 *
 * A host counts when its record is `shared` or carries a fence block. One that is neither (no
 * SBX_SHARED) is not counted: its builds are never orphaned, and it is no target. Every unknown
 * fails closed. No failover, in this order of checks, when any stored record is malformed
 * (`incomplete`: its terms are unknown), when no host counts (`no_report`), when any counted host
 * has no fence block or one lacking a field (`incomplete`: a shared host's last inventory without
 * its block must not erase a larger term it reported before), when any reports
 * `blocklistOnTimeout` false (`blocklist_off`: the argument rests on the blocklist), or when any
 * reports `fsyncS` not below its own `sessionTimeoutS` (`fsync_not_below_timeout`: an exec's fsync
 * could then outlast the session and land after eviction is due).
 */
export function fenceOf({ records, malformed }: HostRecords, marginS: number): Fence {
  if (malformed.length > 0) return { ok: false, reason: 'incomplete' };
  const counted = [...records.values()].filter((r) => r.shared || r.fence);
  if (counted.length === 0) return { ok: false, reason: 'no_report' };
  const fences = counted.map((r) => r.fence ?? {});
  const full = fences.filter(
    (f): f is Required<FenceReport> =>
      NUMBER_FIELDS.every((k) => f[k] !== undefined) && f.blocklistOnTimeout !== undefined,
  );
  if (full.length !== fences.length) return { ok: false, reason: 'incomplete' };
  if (full.some((f) => !f.blocklistOnTimeout)) return { ok: false, reason: 'blocklist_off' };
  if (full.some((f) => f.fsyncS >= f.sessionTimeoutS))
    return { ok: false, reason: 'fsync_not_below_timeout' };
  const max = (k: (typeof NUMBER_FIELDS)[number]) => Math.max(...full.map((f) => f[k]));
  const worker =
    max('detectS') + max('fsyncS') + max('selfFenceS') + Math.max(max('flushS'), max('stopWatchS'));
  const ceph = max('sessionAutocloseS') + max('freezeS');
  return { ok: true, fenceS: Math.max(ceph, worker) + marginS };
}
