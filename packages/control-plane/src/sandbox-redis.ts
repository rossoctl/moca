import { EGRESS_KEY_PREFIX } from './egress-log.js';
import { CpError } from './errors.js';
import {
  isSandboxModeName,
  type CreateOutcome,
  type DeleteOutcome,
  type DismissResult,
  type RewriteOutcome,
  type WorkerTarget,
  type IdempotencyClaimResult,
  type SandboxLimits,
  type SandboxModeName,
  type SandboxRecord,
  type SandboxStore,
  type SetModeResult,
} from './sandbox-store.js';
import { subjectHash } from './subject-document.js';

/**
 * The production SandboxStore (SBX0 spec §5.5). Every check-and-mutate is ONE Lua script, so two
 * creates racing for a subject's last slot cannot both pass the quota count (§5.3).
 *
 * Liveness is judged from the caller's `nowS` against stored scores, never from Redis TIME or from
 * whether a key still exists: the `live` ZSET (id -> expiresAt) is the truth for quotas and for name
 * uniqueness, which keeps this store and MemorySandboxStore in step under one injected clock. Key
 * TTLs are retention only: the record hash lives until terminatedAt + retention (EXPIREAT on create,
 * EXPIRE on delete), the name key until expiresAt + retention (PXAT). The name key's TTL never
 * decides liveness, so a Redis clock running ahead cannot free a name whose holder is still live.
 *
 * A touch (idle lifetime, spec §5.2) moves the `live` score, the record's EXPIREAT, the name key's
 * PXAT and the sandbox's egress log keys together, in one script.
 *
 * Subjects appear in key names only as subjectHash, as ownerKey does, so the keyspace names no logins.
 *
 * Narrow on purpose, as RefreshRedisLike is: this takes only what it calls, and
 * test/sandbox-redis.test.ts runs it against a real Redis -- which is where its Lua is exercised.
 * (`CpRedisLike` now carries `eval` too, but its fake only recognises the one script `TurnStore`
 * sends; it interprets no Lua, so these quotas could not be run through it.)
 */
export interface SandboxRedisLike {
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
  zRange(
    key: string,
    min: number | string,
    max: number | string,
    opts: { BY: 'SCORE' },
  ): Promise<string[]>;
  zRem(key: string, members: string[]): Promise<unknown>;
}

const DEFAULT_SANDBOX_PREFIX = 'sbx:';

// KEYS: live, owner, all, rec, name (a placeholder when unnamed).
// ARGV: now, expiresAt, perSubject, total, retention, id, createdAt, hasName, nameGcAtMs,
// recPrefix, field1, value1, ...
// The name key only says WHO last took the name; `live` alone says whether that holder is still
// live at `now`, exactly as in the memory model. Its PXAT is (expiresAt + retention), garbage
// collection only: a holder expired by the caller's clock frees the name though the key remains,
// and a Redis clock running ahead cannot drop the key while the holder is still live.
const CREATE = `
local now = tonumber(ARGV[1]); local exp = tonumber(ARGV[2])
local per = tonumber(ARGV[3]); local tot = tonumber(ARGV[4]); local ret = tonumber(ARGV[5])
local id = ARGV[6]; local created = tonumber(ARGV[7])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - ret)
if redis.call('ZCOUNT', KEYS[1], '(' .. ARGV[1], '+inf') >= tot then return 'quota_total' end
local n = 0
for _, m in ipairs(redis.call('ZRANGE', KEYS[2], 0, -1)) do
  local s = redis.call('ZSCORE', KEYS[1], m)
  if s and tonumber(s) > now then n = n + 1
  elseif redis.call('EXISTS', ARGV[10] .. m) == 0 then redis.call('ZREM', KEYS[2], m) end
end
-- The oldest members of the global index, whose records the TTL takes first: a few per create keep
-- it from growing without a list, at bounded cost.
for _, m in ipairs(redis.call('ZRANGE', KEYS[3], 0, 15)) do
  if redis.call('EXISTS', ARGV[10] .. m) == 0 then redis.call('ZREM', KEYS[3], m) end
end
if n >= per then return 'quota_subject' end
if ARGV[8] == '1' then
  local holder = redis.call('GET', KEYS[5])
  if holder then
    local s = redis.call('ZSCORE', KEYS[1], holder)
    if s and tonumber(s) > now then return 'name_conflict' end
  end
end
local fields = {}
for i = 11, #ARGV do fields[#fields + 1] = ARGV[i] end
redis.call('HSET', KEYS[4], unpack(fields))
redis.call('EXPIREAT', KEYS[4], exp + ret)
redis.call('ZADD', KEYS[1], exp, id)
redis.call('ZADD', KEYS[2], created, id)
redis.call('ZADD', KEYS[3], created, id)
if ARGV[8] == '1' then redis.call('SET', KEYS[5], id, 'PXAT', ARGV[9]) end
return 'ok'
`;

// KEYS: rec, live, name (a placeholder when unnamed).
// ARGV: now, retention, id, hasName.
const DELETE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'not_found' end
if redis.call('HEXISTS', KEYS[1], 'deletedAt') == 1 then return 'already' end
local now = tonumber(ARGV[1]); local ret = tonumber(ARGV[2])
if now >= tonumber(redis.call('HGET', KEYS[1], 'expiresAt')) then return 'already' end
redis.call('HSET', KEYS[1], 'deletedAt', ARGV[1])
redis.call('EXPIRE', KEYS[1], ret)
redis.call('ZREM', KEYS[2], ARGV[3])
if ARGV[4] == '1' and redis.call('GET', KEYS[3]) == ARGV[3] then redis.call('DEL', KEYS[3]) end
return 'deleted'
`;

// KEYS: rec. ARGV: mode, idleTimeoutS, cacheDropS, now.
// Refuses a missing, deleted or expired record, the expiry checked here as DELETE checks it, so a
// PUT that crosses expiry stores nothing. HSET and HINCRBY keep the key's EXPIREAT. A hash written
// before the mode fields has no modeEpoch, which HINCRBY reads as 0. The record is read back in the
// same script, so the caller sees the epoch it raised and no later one.
const SET_MODE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return false end
if redis.call('HEXISTS', KEYS[1], 'deletedAt') == 1 then return false end
if tonumber(ARGV[4]) >= tonumber(redis.call('HGET', KEYS[1], 'expiresAt')) then return false end
local prev = redis.call('HGET', KEYS[1], 'mode') or ''
redis.call('HSET', KEYS[1], 'mode', ARGV[1], 'idleTimeoutS', ARGV[2], 'cacheDropS', ARGV[3])
redis.call('HINCRBY', KEYS[1], 'modeEpoch', 1)
local out = redis.call('HGETALL', KEYS[1])
table.insert(out, 1, prev)
return out
`;

// KEYS: rec, live, name (a placeholder when unnamed), egress stream, egress meta, egress expiry index.
// ARGV: now, idleLifetimeS, retention, id, hasName.
// Refuses a missing, deleted or expired record (now >= expiresAt), as SET_MODE and DELETE do. Never
// moves the deadline backwards: when now + idleLifetimeS is not past it, nothing is written and the
// record comes back as it is. Otherwise the deadline, the live score, the record's EXPIREAT and the
// name key's PXAT (only while it still names this id) move together, and so do the egress log's
// stream, meta and expiry-index score, which belong to the sandbox's end + retention. They move
// here, not in a second write, so a crash cannot leave the log expiring before the record. A sealed
// log belongs to an ended sandbox and stays; absent keys make EXPIREAT and ZADD XX no-ops.
const TOUCH = `
if redis.call('EXISTS', KEYS[1]) == 0 then return false end
if redis.call('HEXISTS', KEYS[1], 'deletedAt') == 1 then return false end
local now = tonumber(ARGV[1]); local life = tonumber(ARGV[2]); local ret = tonumber(ARGV[3])
local exp = tonumber(redis.call('HGET', KEYS[1], 'expiresAt'))
if now >= exp then return false end
local new = now + life
if new <= exp then return redis.call('HGETALL', KEYS[1]) end
redis.call('HSET', KEYS[1], 'expiresAt', new)
redis.call('ZADD', KEYS[2], new, ARGV[4])
redis.call('EXPIREAT', KEYS[1], new + ret)
if ARGV[5] == '1' and redis.call('GET', KEYS[3]) == ARGV[4] then
  redis.call('PEXPIREAT', KEYS[3], (new + ret) * 1000)
end
if redis.call('HGET', KEYS[5], 'sealed') ~= '1' then
  redis.call('EXPIREAT', KEYS[4], new + ret)
  redis.call('EXPIREAT', KEYS[5], new + ret)
  local cur = redis.call('ZSCORE', KEYS[6], ARGV[4])
  if cur and tonumber(cur) < new + ret then redis.call('ZADD', KEYS[6], new + ret, ARGV[4]) end
end
return redis.call('HGETALL', KEYS[1])
`;

// KEYS: rec. ARGV: old worker, template, worker, buildId.
// A migration's rewrite (host failover plan 5, D8): only while the record names the old worker, so
// a record some other step moved since is left, and a second run changes nothing. No other field,
// no TTL and no index is touched.
const REWRITE_WORKER = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'missing' end
if redis.call('HGET', KEYS[1], 'worker') ~= ARGV[1] then return 'skipped' end
redis.call('HSET', KEYS[1], 'template', ARGV[2], 'worker', ARGV[3], 'buildId', ARGV[4])
return 'rewritten'
`;

// KEYS: rec. ARGV: now.
// Only on an ended record (deleted, or expired at now >= expiresAt), as DELETE judges it: a live one
// is never released. HSETNX keeps the first time and the key's EXPIRE, so the record's retention is
// unchanged, and a purged record is not recreated.
const MARK_RELEASED = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HEXISTS', KEYS[1], 'deletedAt') == 0 and
  tonumber(ARGV[1]) < tonumber(redis.call('HGET', KEYS[1], 'expiresAt')) then return 0 end
redis.call('HSETNX', KEYS[1], 'releasedAt', ARGV[1])
return 1
`;

// KEYS: rec. ARGV: now.
// Answers [whether this call set it ('1' or '0'), ...HGETALL after it], or nil.
// Only on an expired, never deleted record. HSETNX keeps the first time and the key's EXPIRE, so the
// record's retention is unchanged, and a purged record is not recreated.
const MARK_DISMISSED = `
if redis.call('EXISTS', KEYS[1]) == 0 then return false end
if redis.call('HEXISTS', KEYS[1], 'deletedAt') == 1 then return false end
if tonumber(ARGV[1]) < tonumber(redis.call('HGET', KEYS[1], 'expiresAt')) then return false end
local out = { tostring(redis.call('HSETNX', KEYS[1], 'dismissedAt', ARGV[1])) }
for _, v in ipairs(redis.call('HGETALL', KEYS[1])) do out[#out + 1] = v end
return out
`;

// KEYS: rec, claim. ARGV: now, ttl.
// The release claim (claimRelease): only on an ended record not yet released, and only when no
// unexpired claim exists. The claim is a key of its own with EX, so a crashed claimer's lapses; a
// hash field could not carry its own TTL.
const CLAIM_RELEASE = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HEXISTS', KEYS[1], 'releasedAt') == 1 then return 0 end
if redis.call('HEXISTS', KEYS[1], 'deletedAt') == 0 and
  tonumber(ARGV[1]) < tonumber(redis.call('HGET', KEYS[1], 'expiresAt')) then return 0 end
if redis.call('SET', KEYS[2], '1', 'NX', 'EX', ARGV[2]) then return 1 end
return 0
`;

// KEYS: claim.
const UNCLAIM_RELEASE = `redis.call('DEL', KEYS[1]) return 1`;

// KEYS: idem. ARGV: fingerprint, now, ttl.
// Atomically claims an Idempotency-Key for one owner (#1094). Returns:
//   'claimed'               -> fresh or expired key claimed as pending
//   'conflict'              -> key exists (pending or completed) with a different fingerprint
//   'in_flight'             -> matching pending claim is still active
//   {'replay', <sandboxId>} -> matching completed record
const CLAIM_IDEMPOTENCY = `
local now = tonumber(ARGV[2]); local ttl = tonumber(ARGV[3])
if redis.call('EXISTS', KEYS[1]) == 1 then
  local exp = tonumber(redis.call('HGET', KEYS[1], 'expiresAt') or '0')
  if now >= exp then
    redis.call('DEL', KEYS[1])
  else
    local fp = redis.call('HGET', KEYS[1], 'fingerprint') or ''
    if fp ~= ARGV[1] then return 'conflict' end
    local st = redis.call('HGET', KEYS[1], 'state') or 'pending'
    if st == 'completed' then
      local sid = redis.call('HGET', KEYS[1], 'sandboxId') or ''
      if sid ~= '' then return { 'replay', sid } end
    end
    return 'in_flight'
  end
end
redis.call('HSET', KEYS[1], 'state', 'pending', 'fingerprint', ARGV[1], 'expiresAt', tostring(now + ttl))
redis.call('EXPIRE', KEYS[1], math.max(1, ttl))
return 'claimed'
`;

// KEYS: idem. ARGV: fingerprint, sandboxId, now, ttl.
const COMPLETE_IDEMPOTENCY = `
local now = tonumber(ARGV[3]); local ttl = tonumber(ARGV[4])
if redis.call('EXISTS', KEYS[1]) == 1 then
  local fp = redis.call('HGET', KEYS[1], 'fingerprint') or ''
  if fp ~= '' and fp ~= ARGV[1] then return 0 end
end
redis.call('HSET', KEYS[1], 'state', 'completed', 'fingerprint', ARGV[1], 'sandboxId', ARGV[2], 'expiresAt', tostring(now + ttl))
redis.call('EXPIRE', KEYS[1], math.max(1, ttl))
return 1
`;

// KEYS: idem. ARGV: fingerprint, now, ttl. A pending claim's heartbeat (#1094): extends only a live
// pending claim with this fingerprint, so a completed or re-claimed key is never touched.
const REFRESH_IDEMPOTENCY = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' then return 0 end
if (redis.call('HGET', KEYS[1], 'fingerprint') or '') ~= ARGV[1] then return 0 end
local now = tonumber(ARGV[2]); local ttl = tonumber(ARGV[3])
if now >= tonumber(redis.call('HGET', KEYS[1], 'expiresAt') or '0') then return 0 end
redis.call('HSET', KEYS[1], 'expiresAt', tostring(now + ttl))
redis.call('EXPIRE', KEYS[1], math.max(1, ttl))
return 1
`;

// KEYS: idem. ARGV: fingerprint.
const RELEASE_IDEMPOTENCY = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' then return 0 end
if (redis.call('HGET', KEYS[1], 'fingerprint') or '') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

export class RedisSandboxStore implements SandboxStore {
  constructor(
    private readonly redis: SandboxRedisLike,
    private readonly prefix: string = DEFAULT_SANDBOX_PREFIX,
    // Must equal the RedisEgressStore's prefix: touch moves that store's keys (main.ts relies on both defaults).
    private readonly egressPrefix: string = EGRESS_KEY_PREFIX,
  ) {}

  private recKey = (id: string) => `${this.prefix}sandbox:${id}`;
  private ownerKey = (subject: string) => `${this.prefix}owner:${subjectHash(subject)}`;
  private nameKey = (subject: string, name: string) =>
    `${this.prefix}name:${subjectHash(subject)}:${name}`;
  private idemKey = (subject: string, key: string) =>
    `${this.prefix}idem:${subjectHash(subject)}:${encodeURIComponent(key)}`;
  private get liveKey() {
    return `${this.prefix}live`;
  }
  private get allKey() {
    return `${this.prefix}all`;
  }
  /** Stands in for the name key when a sandbox is unnamed; the scripts never touch it. */
  private get noneKey() {
    return `${this.prefix}none`;
  }

  /** A Redis transport failure is `redis_unavailable` (503), as RedisRefreshStore.guard maps it. */
  private async guard<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (err instanceof CpError) throw err;
      console.error('[control-plane] sandbox store error:', (err as Error)?.message);
      throw new CpError('redis_unavailable', 'redis is not answering');
    }
  }

  create(rec: SandboxRecord, l: SandboxLimits, nowS: number): Promise<CreateOutcome> {
    return this.guard(async () => {
      const fields = Object.entries(toHash(rec)).flat();
      return (await this.redis.eval(CREATE, {
        keys: [
          this.liveKey,
          this.ownerKey(rec.owner),
          this.allKey,
          this.recKey(rec.id),
          rec.name ? this.nameKey(rec.owner, rec.name) : this.noneKey,
        ],
        arguments: [
          String(nowS),
          String(rec.expiresAt),
          String(l.perSubject),
          String(l.total),
          String(l.retentionS),
          rec.id,
          String(rec.createdAt),
          rec.name ? '1' : '0',
          String((rec.expiresAt + l.retentionS) * 1000),
          this.recKey(''),
          ...fields,
        ],
      })) as CreateOutcome;
    });
  }

  /** `nowS` is unused: retention is the record key's TTL, so Redis does the purge. */
  get(id: string, _nowS?: number): Promise<SandboxRecord | null> {
    return this.guard(() => this.read(id));
  }

  private async read(id: string): Promise<SandboxRecord | null> {
    return fromHash(await this.redis.hGetAll(this.recKey(id)));
  }

  /** Reads every id, and drops from `indexes` the ids whose record the TTL already took. */
  private async readAll(ids: string[], indexes: string[]): Promise<SandboxRecord[]> {
    const recs = await Promise.all(ids.map((id) => this.read(id)));
    const gone = ids.filter((_, i) => recs[i] === null);
    if (gone.length) await Promise.all(indexes.map((k) => this.redis.zRem(k, gone)));
    return recs.filter((r): r is SandboxRecord => r !== null);
  }

  /** An index scored by createdAt, newest first; members whose record is gone are pruned. */
  private readIndex(key: string): Promise<SandboxRecord[]> {
    return this.guard(async () => {
      const ids = (await this.redis.zRange(key, '-inf', '+inf', { BY: 'SCORE' })).reverse();
      return this.readAll(ids, [key]);
    });
  }

  listByOwner(owner: string, _nowS?: number): Promise<SandboxRecord[]> {
    return this.readIndex(this.ownerKey(owner));
  }

  listAll(_nowS?: number): Promise<SandboxRecord[]> {
    return this.readIndex(this.allKey);
  }

  markDeleted(id: string, nowS: number, retentionS: number): Promise<DeleteOutcome> {
    return this.guard(async () => {
      // Read first only to learn the name key; the script re-checks everything atomically.
      const r = await this.read(id);
      if (!r) return 'not_found';
      return (await this.redis.eval(DELETE, {
        keys: [
          this.recKey(id),
          this.liveKey,
          r.name ? this.nameKey(r.owner, r.name) : this.noneKey,
        ],
        arguments: [String(nowS), String(retentionS), id, r.name ? '1' : '0'],
      })) as DeleteOutcome;
    });
  }

  setMode(
    id: string,
    mode: SandboxModeName,
    idleTimeoutS: number,
    cacheDropS: number,
    nowS: number,
  ): Promise<SetModeResult | undefined> {
    return this.guard(async () => {
      // [the mode before the HSET ('' on a legacy hash), ...HGETALL after it]
      const out = (await this.redis.eval(SET_MODE, {
        keys: [this.recKey(id)],
        arguments: [mode, String(idleTimeoutS), String(cacheDropS), String(nowS)],
      })) as string[] | null;
      if (!out) return undefined;
      const [prev, ...flat] = out;
      const h: Record<string, string> = {};
      for (let i = 0; i + 1 < flat.length; i += 2) h[flat[i]!] = flat[i + 1]!;
      const record = fromHash(h);
      if (!record) return undefined;
      // Read as fromHash reads a stored mode: absent or unknown is per-exec.
      return { record, previousMode: isSandboxModeName(prev) ? prev : 'per-exec' };
    });
  }

  touch(
    id: string,
    nowS: number,
    idleLifetimeS: number,
    retentionS: number,
  ): Promise<SandboxRecord | null> {
    return this.guard(async () => {
      // Read first only to learn the name key; the script re-checks everything atomically.
      const r = await this.read(id);
      if (!r) return null;
      const out = (await this.redis.eval(TOUCH, {
        keys: [
          this.recKey(id),
          this.liveKey,
          r.name ? this.nameKey(r.owner, r.name) : this.noneKey,
          `${this.egressPrefix}${id}`,
          `${this.egressPrefix}${id}:meta`,
          `${this.egressPrefix}expiry`,
        ],
        arguments: [
          String(nowS),
          String(idleLifetimeS),
          String(retentionS),
          id,
          r.name ? '1' : '0',
        ],
      })) as string[] | null;
      if (!out) return null;
      const h: Record<string, string> = {};
      for (let i = 0; i + 1 < out.length; i += 2) h[out[i]!] = out[i + 1]!;
      return fromHash(h);
    });
  }

  claimRelease(id: string, nowS: number, ttlS: number): Promise<boolean> {
    return this.guard(
      async () =>
        Number(
          await this.redis.eval(CLAIM_RELEASE, {
            keys: [this.recKey(id), `${this.recKey(id)}:releasing`],
            arguments: [String(nowS), String(Math.max(1, Math.ceil(ttlS)))],
          }),
        ) === 1,
    );
  }

  unclaimRelease(id: string): Promise<void> {
    return this.guard(async () => {
      await this.redis.eval(UNCLAIM_RELEASE, {
        keys: [`${this.recKey(id)}:releasing`],
        arguments: [],
      });
    });
  }

  rewriteWorker(id: string, from: { worker: string }, to: WorkerTarget): Promise<RewriteOutcome> {
    return this.guard(
      async () =>
        (await this.redis.eval(REWRITE_WORKER, {
          keys: [this.recKey(id)],
          arguments: [from.worker, to.template, to.worker, to.buildId],
        })) as RewriteOutcome,
    );
  }

  markReleased(id: string, nowS: number): Promise<boolean> {
    return this.guard(
      async () =>
        Number(
          await this.redis.eval(MARK_RELEASED, {
            keys: [this.recKey(id)],
            arguments: [String(nowS)],
          }),
        ) === 1,
    );
  }

  markDismissed(id: string, nowS: number): Promise<DismissResult | undefined> {
    return this.guard(async () => {
      const out = (await this.redis.eval(MARK_DISMISSED, {
        keys: [this.recKey(id)],
        arguments: [String(nowS)],
      })) as string[] | null;
      if (!out) return undefined;
      const h: Record<string, string> = {};
      for (let i = 1; i + 1 < out.length; i += 2) h[out[i]!] = out[i + 1]!;
      const record = fromHash(h);
      return record ? { record, set: out[0] === '1' } : undefined;
    });
  }

  claimIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    nowS: number,
    ttlS: number,
  ): Promise<IdempotencyClaimResult> {
    return this.guard(async () => {
      const res = await this.redis.eval(CLAIM_IDEMPOTENCY, {
        keys: [this.idemKey(owner, key)],
        arguments: [fingerprint, String(nowS), String(Math.max(1, Math.ceil(ttlS)))],
      });
      if (Array.isArray(res) && res[0] === 'replay' && typeof res[1] === 'string') {
        return { outcome: 'replay', sandboxId: res[1] };
      }
      if (res === 'conflict') return { outcome: 'conflict' };
      if (res === 'in_flight') return { outcome: 'in_flight' };
      return { outcome: 'claimed' };
    });
  }

  completeIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    sandboxId: string,
    nowS: number,
    ttlS: number,
  ): Promise<void> {
    return this.guard(async () => {
      await this.redis.eval(COMPLETE_IDEMPOTENCY, {
        keys: [this.idemKey(owner, key)],
        arguments: [fingerprint, sandboxId, String(nowS), String(Math.max(1, Math.ceil(ttlS)))],
      });
    });
  }

  refreshIdempotency(
    owner: string,
    key: string,
    fingerprint: string,
    nowS: number,
    ttlS: number,
  ): Promise<boolean> {
    return this.guard(
      async () =>
        (await this.redis.eval(REFRESH_IDEMPOTENCY, {
          keys: [this.idemKey(owner, key)],
          arguments: [fingerprint, String(nowS), String(Math.max(1, Math.ceil(ttlS)))],
        })) === 1,
    );
  }

  releaseIdempotency(owner: string, key: string, fingerprint: string): Promise<void> {
    return this.guard(async () => {
      await this.redis.eval(RELEASE_IDEMPOTENCY, {
        keys: [this.idemKey(owner, key)],
        arguments: [fingerprint],
      });
    });
  }
}

function toHash(r: SandboxRecord): Record<string, string> {
  return {
    id: r.id,
    owner: r.owner,
    tenant: r.tenant,
    name: r.name,
    template: r.template,
    worker: r.worker,
    ...(r.buildId ? { buildId: r.buildId } : {}),
    wsk: r.wsk,
    labels: JSON.stringify(r.labels),
    createdAt: String(r.createdAt),
    expiresAt: String(r.expiresAt),
    mode: r.mode,
    idleTimeoutS: String(r.idleTimeoutS),
    ...(r.cacheDropS ? { cacheDropS: String(r.cacheDropS) } : {}),
    modeEpoch: String(r.modeEpoch),
    ...(r.idleLifetimeS !== undefined ? { idleLifetimeS: String(r.idleLifetimeS) } : {}),
    ...(r.ownerIdpEnrolled !== undefined ? { ownerIdpEnrolled: String(r.ownerIdpEnrolled) } : {}),
  };
}

function fromHash(h: Record<string, string>): SandboxRecord | null {
  if (!h.id) return null;
  let labels: Record<string, string> = {};
  try {
    labels = JSON.parse(h.labels ?? '{}') as Record<string, string>;
  } catch {
    labels = {};
  }
  return {
    id: h.id,
    owner: h.owner ?? '',
    tenant: h.tenant ?? '',
    name: h.name ?? '',
    template: h.template ?? '',
    worker: h.worker ?? '',
    ...(h.buildId ? { buildId: h.buildId } : {}),
    wsk: h.wsk ?? '',
    labels,
    createdAt: Number(h.createdAt),
    expiresAt: Number(h.expiresAt),
    ...(h.deletedAt !== undefined ? { deletedAt: Number(h.deletedAt) } : {}),
    ...(h.releasedAt !== undefined ? { releasedAt: Number(h.releasedAt) } : {}),
    ...(h.dismissedAt !== undefined ? { dismissedAt: Number(h.dismissedAt) } : {}),
    // Absent on a hash written before the mode fields: per-exec, the worker's default, never set.
    // An unknown mode reads as per-exec too, the least a record can grant.
    mode: isSandboxModeName(h.mode) ? h.mode : 'per-exec',
    idleTimeoutS: Number(h.idleTimeoutS ?? 0),
    ...(h.cacheDropS !== undefined ? { cacheDropS: Number(h.cacheDropS) } : {}),
    modeEpoch: Number(h.modeEpoch ?? 0),
    ...(h.idleLifetimeS !== undefined ? { idleLifetimeS: Number(h.idleLifetimeS) } : {}),
    // The create-time IdP group mark (#1282): absent on a hash written before the field, which
    // reads as "no claim" -- the durable enrollment sources answer alone, as they always did.
    ...(h.ownerIdpEnrolled !== undefined
      ? { ownerIdpEnrolled: h.ownerIdpEnrolled === 'true' }
      : {}),
  };
}
