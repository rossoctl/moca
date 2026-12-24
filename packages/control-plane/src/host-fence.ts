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
 * `detectS`, `flushS`, `fsyncS`. Seconds, whole or not.
 */
export interface FenceReport {
  sessionTimeoutS?: number;
  sessionAutocloseS?: number;
  blocklistOnTimeout?: boolean;
  selfFenceS?: number;
  fsyncS?: number;
  detectS?: number;
  flushS?: number;
}

/**
 * One host's last inventory: `at`, epoch seconds on the control plane's clock (HostState.at's);
 * `shared`, whether it reported `limits.shared` (SBX_SHARED); and its `fence` block, which only a
 * shared host sends. A shared host with no block (an older agent, or one whose report failed) is
 * one whose terms are unknown, not one that has none.
 */
export interface HostRecord {
  at: number;
  shared?: true;
  fence?: FenceReport;
}

/** Every record that parses, and the hosts whose stored value does not. */
export interface HostRecords {
  records: Map<string, HostRecord>;
  malformed: string[];
}

export interface HostFenceStore {
  /** Replaces the host's record. */
  put(host: string, rec: HostRecord): Promise<void>;
  /** Every host's record; a value that does not parse is named in `malformed`, never dropped unseen. */
  all(): Promise<HostRecords>;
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
 * A stored value as a HostRecord: a finite number `at`, `shared` true if present, and a fence
 * block re-parsed as parseFence does.
 */
function parseRecord(v: string): HostRecord | undefined {
  let o: unknown;
  try {
    o = JSON.parse(v);
  } catch {
    return undefined;
  }
  if (typeof o !== 'object' || o === null) return undefined;
  const { at, shared, fence } = o as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (shared !== undefined && shared !== true) return undefined;
  const f = fence === undefined ? undefined : parseFence(fence);
  if (fence !== undefined && !f) return undefined;
  return { at, ...(shared ? { shared } : {}), ...(f ? { fence: f } : {}) };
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

  async all(): Promise<HostRecords> {
    const raw = await this.redis.hGetAll(this.key);
    const records = new Map<string, HostRecord>();
    const malformed: string[] = [];
    for (const [host, v] of Object.entries(raw)) {
      const rec = parseRecord(v);
      if (rec) records.set(host, rec);
      else malformed.push(host);
    }
    // fenceOf refuses while any is malformed; its next inventory rewrites a live host's field.
    const fresh = malformed.filter((h) => !this.logged.has(h));
    for (const h of fresh) this.logged.add(h);
    if (fresh.length > 0)
      console.error(
        `host fence record malformed: ${fresh.join(', ')}; no failover until rewritten`,
      );
    return { records, malformed };
  }
}

/** Why no failover is possible: the readiness reason a build orphaned with no move carries. */
export type FenceRefusal = 'no_report' | 'incomplete' | 'blocklist_off' | 'fsync_not_below_timeout';

export type Fence = { ok: true; fenceS: number } | { ok: false; reason: FenceRefusal };

/**
 * `T_fence`, seconds, over every host's last fence report, the lost host's own included (§6.4):
 *
 *   fenceS = max(T_ceph, max(detectS) + max(fsyncS) + max(selfFenceS) + max(flushS)) + marginS
 *
 * with `T_ceph` = max(sessionAutocloseS) (spec change 4) and each max over the hosts. The worker's
 * side carries `fsyncS` beside §6.4's `T_detect + T_self + T_flush`: the self-fence timer starts
 * only once the worker's Serve returns, and Serve first waits for the in-flight Execs, whose
 * end-of-Exec fsync is bounded by `T_fsync` (§6.7). A host that keeps CephFS but loses the relay
 * can so write for `T_detect + T_fsync` before `T_self` even starts. At the defaults that side is
 * 40 + 30 + 60 + 60 = 190 s, under `T_ceph`'s 300, so the default stays max(300, 190) + 30 = 330 s.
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
  const worker = max('detectS') + max('fsyncS') + max('selfFenceS') + max('flushS');
  return { ok: true, fenceS: Math.max(max('sessionAutocloseS'), worker) + marginS };
}
