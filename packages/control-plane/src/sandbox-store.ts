/**
 * The sandbox resource's store (SBX0 spec §5). This file is the contract and its in-memory model;
 * RedisSandboxStore (sandbox-redis.ts) is the production one, and
 * test/helpers/sandbox-store-contract.ts runs the same suite against both.
 *
 * Expiry is COMPUTED, never scheduled (§5.2): a record past its expiresAt reads as terminated/expired
 * on every path, so no job has to run for an expired sandbox to stop minting.
 */

/**
 * How the worker runs a sandbox's Execs (lease-mode spec §8.1): the vmpool `Mode.String()` names, as
 * the record and the sandbox token carry them. Named apart from the proto enum `SandboxMode`.
 */
export type SandboxModeName = 'per-exec' | 'lease' | 'lease+processes';

export const SANDBOX_MODE_NAMES: readonly SandboxModeName[] = [
  'per-exec',
  'lease',
  'lease+processes',
];

export const isSandboxModeName = (v: unknown): v is SandboxModeName =>
  (SANDBOX_MODE_NAMES as readonly unknown[]).includes(v);

export interface SandboxRecord {
  id: string;
  owner: string;
  tenant: string;
  /** '' when unnamed. */
  name: string;
  template: string;
  worker: string;
  /**
   * The build the template reference resolved to at creation (template lifecycle spec §9): its
   * manifest hash, or an imported build's id; absent on a record from before tracing.
   */
  buildId?: string;
  wsk: string;
  labels: Record<string, string>;
  /** Epoch seconds. */
  createdAt: number;
  expiresAt: number;
  /** Set by delete; absent while live or after a plain expiry. */
  deletedAt?: number;
  /**
   * Set when the owner deletes a sandbox that had already expired: it leaves the owner's list, and
   * `reason` stays `expired`. Absent otherwise.
   */
  dismissedAt?: number;
  /**
   * When the worker gave a terminal answer to the control plane's release of this ended sandbox's
   * workspace (#338: released, kept_busy, unknown_key or unsupported). Absent until then, so the
   * janitor's sweep sends the release again while the record is retained.
   */
  releasedAt?: number;
  /** `per-exec` unless the owner picked a lease mode. */
  mode: SandboxModeName;
  /** The owner's lease idle timeout in seconds; 0 = the worker's default. */
  idleTimeoutS: number;
  /** The owner's lease page-cache drop delay in seconds; absent or 0 = the worker's. */
  cacheDropS?: number;
  /**
   * Raised by 1 on every setMode, so the worker can refuse an older mode. A per-exec create starts
   * at 0, a lease create at 1.
   */
  modeEpoch: number;
  /**
   * The owner's idle lifetime in seconds, set at create; absent on a record from before idle
   * lifetimes (the deployment default applies).
   */
  idleLifetimeS?: number;
  /**
   * The owner's enrollment at create was proven by the signed login claim (the IdP group mark,
   * #1282) rather than a durable source (the allow list, an admin role, the members store). A
   * sandbox can only be created by an enrolled principal, so the record itself is enrollment
   * evidence -- but the mark lives in the owner's LOGIN token only, which the gates that
   * re-evaluate the OWNER server-side (the egress credential lookup is machine-to-machine: the
   * caller is moca-egress, the owner is read off this record) can never see. The stamp is
   * deliberately sticky: it answers those gates for the record's whole life, so unenrolling the
   * owner stops injection at the next lookup only for records WITHOUT it, and deleting the
   * sandbox is the revoke path for one WITH it (docs/reference/users-and-roles.md, "When a user
   * leaves"). Absent: no claim was present at create (durable enrollment, or a record from
   * before the field), and those gates evaluate the durable sources alone.
   */
  ownerIdpEnrolled?: boolean;
}

export type SandboxState = 'ready' | 'terminated';
export type TerminationReason = 'deleted' | 'expired';

export interface SandboxView extends SandboxRecord {
  state: SandboxState;
  reason?: TerminationReason;
  terminatedAt?: number;
}

export function viewOf(rec: SandboxRecord, nowS: number): SandboxView {
  if (rec.deletedAt !== undefined) {
    return { ...rec, state: 'terminated', reason: 'deleted', terminatedAt: rec.deletedAt };
  }
  if (nowS >= rec.expiresAt) {
    return { ...rec, state: 'terminated', reason: 'expired', terminatedAt: rec.expiresAt };
  }
  return { ...rec, state: 'ready' };
}

export interface SandboxLimits {
  perSubject: number;
  total: number;
  retentionS: number;
}

/** What setMode changed: the record after it, and the mode it held just before, read atomically. */
export interface SetModeResult {
  record: SandboxRecord;
  previousMode: SandboxModeName;
}

export interface DismissResult {
  record: SandboxRecord;
  set: boolean;
}

export type CreateOutcome = 'ok' | 'quota_subject' | 'quota_total' | 'name_conflict';
export type DeleteOutcome = 'deleted' | 'already' | 'not_found';

export type IdempotencyClaimResult =
  | { outcome: 'claimed' }
  | { outcome: 'in_flight' }
  | { outcome: 'replay'; sandboxId: string }
  | { outcome: 'conflict' };

/** What rewriteWorker did: rewrote the record, left it (its worker changed since), or found none. */
export type RewriteOutcome = 'rewritten' | 'skipped' | 'missing';

/** A record's new template, worker and build (rewriteWorker, host failover plan 5 D8). */
export interface WorkerTarget {
  template: string;
  worker: string;
  buildId: string;
}

export interface SandboxStore {
  create(rec: SandboxRecord, limits: SandboxLimits, nowS: number): Promise<CreateOutcome>;
  get(id: string, nowS: number): Promise<SandboxRecord | null>;
  /** Newest first, terminated (but retained) records included. */
  listByOwner(owner: string, nowS: number): Promise<SandboxRecord[]>;
  /** Newest first, terminated (but retained) records included. */
  listAll(nowS: number): Promise<SandboxRecord[]>;
  markDeleted(id: string, nowS: number, retentionS: number): Promise<DeleteOutcome>;
  /**
   * A migration's record rewrite (host failover plan 5, D8, D10), one record, atomically: while the
   * record names `from.worker`, its template, worker and build become `to`'s, and nothing else
   * changes (its expiry, retention and indexes stay); a record whose worker changed since is left
   * (`skipped`), so the rewrite is idempotent and never moves a sandbox some other step moved.
   * Live and retained records alike; `missing` when the record is gone.
   */
  rewriteWorker(id: string, from: { worker: string }, to: WorkerTarget): Promise<RewriteOutcome>;
  /**
   * Records `dismissedAt` on an EXPIRED, never deleted record, keeping its retention; a later call
   * keeps the first time. Undefined for a missing, live or deleted one. Returns the record after it,
   * and `set`: whether this call set the field, so two concurrent dismissals audit once.
   */
  markDismissed(id: string, nowS: number): Promise<DismissResult | undefined>;
  /**
   * Sets mode, idle timeout and cache drop and raises modeEpoch by 1, atomically, on EVERY call -- the same mode
   * again included. Stores what it is given: the policy bounds are the caller's. Undefined for a
   * missing, deleted or expired sandbox (expired at `nowS >= expiresAt`, as markDeleted reads it), so
   * a PUT that crosses expiry stores, and audits, nothing. `previousMode` is read in the same atomic
   * step, so an audit of the change names the mode it actually replaced, even when another setMode
   * raced the caller's read.
   */
  setMode(
    id: string,
    mode: SandboxModeName,
    idleTimeoutS: number,
    cacheDropS: number,
    nowS: number,
  ): Promise<SetModeResult | undefined>;
  /**
   * Moves a live sandbox's expiresAt to max(expiresAt, nowS + idleLifetimeS), and its retention with
   * it. Null for a missing, deleted or expired one (nowS >= expiresAt), so an ended sandbox is never
   * revived.
   */
  touch(
    id: string,
    nowS: number,
    idleLifetimeS: number,
    retentionS: number,
  ): Promise<SandboxRecord | null>;
  /**
   * Records `releasedAt` on an ENDED (deleted or expired) record, keeping its retention; a later
   * call keeps the first time. False for a missing or live one, which nothing releases.
   */
  markReleased(id: string, nowS: number): Promise<boolean>;
  /**
   * Claims the release of an ended, not yet released record for `ttlS` seconds, atomically, so a
   * DELETE and a concurrent sweep (or two DELETEs) send it once. False when it is missing, live,
   * released already, or claimed by another caller whose claim has not expired. A crashed claimer's
   * claim expires, so the release is retried after it.
   */
  claimRelease(id: string, nowS: number, ttlS: number): Promise<boolean>;
  /** Drops a claim (after an unanswered release), so the next sweep may send it at once. */
  unclaimRelease(id: string): Promise<void>;
  /**
   * Atomically claims an Idempotency-Key for `owner` (#1094). Returns `claimed` on a fresh or
   * expired key, `in_flight` when a matching create is still running, `replay` with the created
   * sandbox id once completed, or `conflict` when reused with a different request fingerprint.
   */
  claimIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    nowS: number,
    ttlS: number,
  ): Promise<IdempotencyClaimResult>;
  /** Marks a claimed Idempotency-Key completed with its created `sandboxId`. */
  completeIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    sandboxId: string,
    nowS: number,
    ttlS: number,
  ): Promise<void>;
  /** Releases a `pending` Idempotency-Key claim when creation fails before producing a sandbox. */
  releaseIdempotency(owner: string, key: string, fingerprint: string): Promise<void>;
  /**
   * Extends a `pending` claim with this `fingerprint` to `nowS + ttlS`: the holder's heartbeat while
   * its create runs (#1094). Touches nothing else -- a completed, released or re-claimed key stays
   * as it is -- and answers whether it extended the claim.
   */
  refreshIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    nowS: number,
    ttlS: number,
  ): Promise<boolean>;
}

/** Live: not deleted and not yet expired. Quotas and name uniqueness count only these. */
export const isLive = (r: SandboxRecord, nowS: number): boolean =>
  r.deletedAt === undefined && nowS < r.expiresAt;

/** terminatedAt for a record that is not live (viewOf's). */
const endOf = (r: SandboxRecord) => r.deletedAt ?? r.expiresAt;

/** createdAt descending; ties by id descending, which is the Redis ZSET's reverse order. */
const newestFirst = (a: SandboxRecord, b: SandboxRecord) =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

type Stored = SandboxRecord & { retentionS: number };

export class MemorySandboxStore implements SandboxStore {
  private readonly recs = new Map<string, Stored>();

  /**
   * Drops records whose retention has run out. The boundary matches Redis: a key with
   * EXPIREAT t is gone at t, so a record is readable while nowS < terminatedAt + retention.
   */
  private purge(nowS: number): void {
    for (const [id, r] of this.recs) {
      if (nowS >= endOf(r) + r.retentionS) this.recs.delete(id);
    }
  }

  private list(nowS: number, keep: (r: SandboxRecord) => boolean): SandboxRecord[] {
    this.purge(nowS);
    return [...this.recs.values()].filter(keep).map(strip).sort(newestFirst);
  }

  // No await before the mutation, so a create is atomic here as the Lua script is in Redis.
  async create(rec: SandboxRecord, limits: SandboxLimits, nowS: number): Promise<CreateOutcome> {
    this.purge(nowS);
    const live = [...this.recs.values()].filter((r) => isLive(r, nowS));
    if (live.length >= limits.total) return 'quota_total';
    const mine = live.filter((r) => r.owner === rec.owner);
    if (mine.length >= limits.perSubject) return 'quota_subject';
    if (rec.name && mine.some((r) => r.name === rec.name)) return 'name_conflict';
    this.recs.set(rec.id, { ...strip(rec), retentionS: limits.retentionS });
    return 'ok';
  }

  async get(id: string, nowS: number): Promise<SandboxRecord | null> {
    this.purge(nowS);
    const r = this.recs.get(id);
    return r ? strip(r) : null;
  }

  async listByOwner(owner: string, nowS: number): Promise<SandboxRecord[]> {
    return this.list(nowS, (r) => r.owner === owner);
  }

  async listAll(nowS: number): Promise<SandboxRecord[]> {
    return this.list(nowS, () => true);
  }

  // No await before the mutation, as setMode.
  async rewriteWorker(
    id: string,
    from: { worker: string },
    to: WorkerTarget,
  ): Promise<RewriteOutcome> {
    const r = this.recs.get(id);
    if (!r) return 'missing';
    if (r.worker !== from.worker) return 'skipped';
    r.template = to.template;
    r.worker = to.worker;
    r.buildId = to.buildId;
    return 'rewritten';
  }

  async markDeleted(id: string, nowS: number, retentionS: number): Promise<DeleteOutcome> {
    this.purge(nowS);
    const r = this.recs.get(id);
    if (!r) return 'not_found';
    if (!isLive(r, nowS)) return 'already';
    r.deletedAt = nowS;
    r.retentionS = retentionS;
    return 'deleted';
  }

  // No await before the mutation, as setMode.
  async markDismissed(id: string, nowS: number): Promise<DismissResult | undefined> {
    this.purge(nowS);
    const r = this.recs.get(id);
    if (!r || r.deletedAt !== undefined || nowS < r.expiresAt) return undefined;
    const set = r.dismissedAt === undefined;
    r.dismissedAt ??= nowS;
    return { record: strip(r), set };
  }

  // No await before the mutation, as in create. No purge needed: a record past its retention is
  // deleted or expired, which isLive refuses here anyway.
  async setMode(
    id: string,
    mode: SandboxModeName,
    idleTimeoutS: number,
    cacheDropS: number,
    nowS: number,
  ): Promise<SetModeResult | undefined> {
    const r = this.recs.get(id);
    if (!r || !isLive(r, nowS)) return undefined;
    const previousMode = r.mode;
    r.mode = mode;
    r.idleTimeoutS = idleTimeoutS;
    r.cacheDropS = cacheDropS;
    r.modeEpoch += 1;
    return { record: strip(r), previousMode };
  }

  // No await before the mutation, as setMode. `retentionS` is unused: retention counts from endOf,
  // which moves with expiresAt.
  async touch(
    id: string,
    nowS: number,
    idleLifetimeS: number,
    _retentionS: number,
  ): Promise<SandboxRecord | null> {
    const r = this.recs.get(id);
    if (!r || !isLive(r, nowS)) return null;
    r.expiresAt = Math.max(r.expiresAt, nowS + idleLifetimeS);
    return strip(r);
  }

  /** Release claims: id -> the second the claim expires (claimRelease). */
  private readonly claims = new Map<string, number>();

  // No await before the mutation, as create: the check and the claim are one step.
  async claimRelease(id: string, nowS: number, ttlS: number): Promise<boolean> {
    this.purge(nowS);
    const r = this.recs.get(id);
    if (!r || isLive(r, nowS) || r.releasedAt !== undefined) return false;
    if ((this.claims.get(id) ?? -Infinity) > nowS) return false;
    this.claims.set(id, nowS + ttlS);
    return true;
  }

  async unclaimRelease(id: string): Promise<void> {
    this.claims.delete(id);
  }

  // No await before the mutation, as setMode.
  async markReleased(id: string, nowS: number): Promise<boolean> {
    this.purge(nowS);
    const r = this.recs.get(id);
    if (!r || isLive(r, nowS)) return false;
    r.releasedAt ??= nowS;
    return true;
  }
  /** Idempotency records keyed by `${owner}\0${key}` (#1094). */
  private readonly idempotency = new Map<
    string,
    { state: 'pending' | 'completed'; fingerprint: string; sandboxId?: string; expiresAt: number }
  >();

  private purgeIdempotency(nowS: number): void {
    for (const [k, v] of this.idempotency) {
      if (nowS >= v.expiresAt) this.idempotency.delete(k);
    }
  }

  async claimIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    nowS: number,
    ttlS: number,
  ): Promise<IdempotencyClaimResult> {
    this.purgeIdempotency(nowS);
    const mapKey = `${owner}\0${key}`;
    const existing = this.idempotency.get(mapKey);
    if (!existing) {
      this.idempotency.set(mapKey, {
        state: 'pending',
        fingerprint,
        expiresAt: nowS + ttlS,
      });
      return { outcome: 'claimed' };
    }
    if (existing.fingerprint !== fingerprint) return { outcome: 'conflict' };
    if (existing.state === 'completed' && existing.sandboxId !== undefined) {
      return { outcome: 'replay', sandboxId: existing.sandboxId };
    }
    return { outcome: 'in_flight' };
  }

  async completeIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    sandboxId: string,
    nowS: number,
    ttlS: number,
  ): Promise<void> {
    const mapKey = `${owner}\0${key}`;
    const existing = this.idempotency.get(mapKey);
    if (existing && existing.fingerprint !== fingerprint) return;
    this.idempotency.set(mapKey, {
      state: 'completed',
      fingerprint,
      sandboxId,
      expiresAt: nowS + ttlS,
    });
  }

  async refreshIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    nowS: number,
    ttlS: number,
  ): Promise<boolean> {
    const existing = this.idempotency.get(`${owner}\0${key}`);
    if (!existing || existing.state !== 'pending' || existing.fingerprint !== fingerprint)
      return false;
    if (nowS >= existing.expiresAt) return false;
    existing.expiresAt = nowS + ttlS;
    return true;
  }

  async releaseIdempotency(owner: string, key: string, fingerprint: string): Promise<void> {
    const mapKey = `${owner}\0${key}`;
    const existing = this.idempotency.get(mapKey);
    if (existing && existing.state === 'pending' && existing.fingerprint === fingerprint) {
      this.idempotency.delete(mapKey);
    }
  }
}

/** A detached copy without the store's bookkeeping, so callers cannot mutate what is stored. */
function strip(r: SandboxRecord & { retentionS?: number }): SandboxRecord {
  const { retentionS: _retention, ...rest } = r;
  return { ...rest, labels: { ...rest.labels } };
}
