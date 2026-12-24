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
 * One host's last inventory: `at`, epoch seconds on the control plane's clock (HostState.at's), and
 * its `fence` block. No `fence`: the host ran without SBX_SHARED, so its workspaces are local.
 */
export interface HostRecord {
  at: number;
  fence?: FenceReport;
}

export interface HostFenceStore {
  /** Replaces the host's record. */
  put(host: string, rec: HostRecord): Promise<void>;
  /** Every host's record that parses; one that does not is left out and logged, and costs only itself. */
  all(): Promise<Map<string, HostRecord>>;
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

/** A stored value as a HostRecord: a number `at`, and a fence block re-parsed as parseFence does. */
function parseRecord(v: string): HostRecord | undefined {
  let o: unknown;
  try {
    o = JSON.parse(v);
  } catch {
    return undefined;
  }
  if (typeof o !== 'object' || o === null) return undefined;
  const { at, fence } = o as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (fence === undefined) return { at };
  const f = parseFence(fence);
  return f ? { at, fence: f } : undefined;
}

/** The model the handler tests run on; it returns copies, so a caller can't edit a stored record. */
export class MemoryHostFenceStore implements HostFenceStore {
  private readonly recs = new Map<string, HostRecord>();

  async put(host: string, rec: HostRecord): Promise<void> {
    this.recs.set(host, structuredClone(rec));
  }

  async all(): Promise<Map<string, HostRecord>> {
    return new Map([...this.recs].map(([h, r]) => [h, structuredClone(r)]));
  }
}

/** Narrow on purpose, as OwnerRedisLike is. test/host-fence.test.ts runs it against a real Redis. */
export interface HostFenceRedisLike {
  hSet(key: string, field: string, value: string): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
}

/** The production HostFenceStore: one hash, one field per host, each put a whole replacement. */
export class RedisHostFenceStore implements HostFenceStore {
  constructor(
    private readonly redis: HostFenceRedisLike,
    private readonly key: string = HOST_FENCE_KEY,
  ) {}

  async put(host: string, rec: HostRecord): Promise<void> {
    await this.redis.hSet(this.key, host, JSON.stringify(rec));
  }

  async all(): Promise<Map<string, HostRecord>> {
    const raw = await this.redis.hGetAll(this.key);
    const out = new Map<string, HostRecord>();
    const bad: string[] = [];
    for (const [host, v] of Object.entries(raw)) {
      const rec = parseRecord(v);
      if (rec) out.set(host, rec);
      else bad.push(host);
    }
    // A host left out is unknown: it is never orphaned, and its next inventory rewrites its field.
    if (bad.length > 0) console.error(`host fence record malformed: ${bad.join(', ')}; left out`);
    return out;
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
 * A host whose record has no fence block (no SBX_SHARED) is not counted: its builds are never
 * orphaned, and it is no target. No failover, in this order of checks, when no host sent one
 * (`no_report`), when any report lacks a field (`incomplete`), when any reports
 * `blocklistOnTimeout` false (`blocklist_off`: the argument rests on the blocklist), or when any
 * reports `fsyncS` not below its own `sessionTimeoutS` (`fsync_not_below_timeout`: an exec's fsync
 * could then outlast the session and land after eviction is due).
 */
export function fenceOf(records: Map<string, HostRecord>, marginS: number): Fence {
  const fences = [...records.values()].flatMap((r) => (r.fence ? [r.fence] : []));
  if (fences.length === 0) return { ok: false, reason: 'no_report' };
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
