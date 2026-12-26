/**
 * One store build's ownership record (host failover spec §6.2). `host` owns the build; `epoch` goes
 * up only when the owning host changes, and rides in the worker token so the relay can refuse an
 * attach from a host the build moved away from. `liveAt`: epoch ms of a relay's last live write,
 * the attach marker a move must wait out. `liveEpoch`: the token epoch that write carried, set and
 * removed together with liveAt, so only the session that wrote the marker can clear it. `orphanAt`
 * (§6.4): epoch ms the build was first seen with its owner gone, at this epoch; a live write, a
 * move or clearOrphan removes it. `liveV` and `liveVAt`: the version mark of the relay that made
 * the last live write through this store (LIVE_V), and that write's liveAt; see relayCurrent.
 */
export interface BuildOwner {
  host: string;
  epoch: number;
  liveAt?: number;
  liveEpoch?: number;
  orphanAt?: number;
  liveV?: number;
  liveVAt?: number;
}

/**
 * The version live() writes as liveV: 2 is a relay that drops a checked session whose live writes
 * have not landed for RELAY_LIVE_LOST_MS (sandbox-relay relay.ts). Every live write is a relay's
 * (it calls this store's live()), so the mark says which relay release last attached the build.
 */
export const LIVE_V = 2;

/**
 * Whether the build's last attach went through a relay with the live-lost drop (host failover
 * §6.4): liveV >= LIVE_V, and liveAt, when set, is the liveVAt written beside it. Only then does a
 * lapsed live marker mean the old worker's stream was ended; a relay without the drop keeps a
 * session parked while its Redis is gone, the marker lapses with the worker still serving, and a
 * move would make two writers. Fails closed:
 * - no mark: the build has had no live write from this release since its record was made or moved
 *   (a build that never attached included), so nothing shows its relay has the drop;
 * - liveAt not liveVAt: an older relay wrote liveAt last (its script keeps the fields it does not
 *   know, liveV and liveVAt included, so only the two times disagreeing show it). This release's
 *   clearLive drops the mark along with such a liveAt, so a clear cannot turn it current. With
 *   liveAt cleared, the last session detached cleanly, whichever relay held it, and so holds nothing.
 */
export function relayCurrent(o: BuildOwner): boolean {
  return (
    o.liveV !== undefined && o.liveV >= LIVE_V && (o.liveAt === undefined || o.liveAt === o.liveVAt)
  );
}

export type LiveResult = 'ok' | 'stale' | 'missing';
export type MoveResult = 'moved' | 'live' | 'stale' | 'missing' | 'reset';
export type ReleaseResult = 'moved' | 'live' | 'stale' | 'missing';
export type OrphanResult = 'marked' | 'already' | 'live' | 'stale' | 'missing';
/** One build of a releaseMany: its record must name `fromHost` at `epoch`. */
export interface ReleaseItem {
  buildId: string;
  fromHost: string;
  epoch: number;
}
/** One build of a moveMany: move's fromEpoch and expectOrphanAt, for its own record. */
export interface MoveItem {
  buildId: string;
  fromEpoch: number;
  expectOrphanAt: number;
}
/** moveMany's answer: every build moved, or the first that refused it and its answer. */
export type MoveManyResult =
  { result: 'moved' } | { result: Exclude<MoveResult, 'moved'>; buildId: string };
/** releaseMany's answer: every build moved, or the first that refused it and its answer. */
export type ReleaseManyResult =
  { result: 'moved' } | { result: Exclude<ReleaseResult, 'moved'>; buildId: string };

/** Every record that parses, and the ids of those that do not: one bad field costs only itself. */
export interface AllOwners {
  owners: Map<string, BuildOwner>;
  malformed: string[];
}

/**
 * The per-build ownership records. A move and a relay's live write serialize on the one record
 * (§6.2): whichever lands second sees the other's write, so an old worker re-attaching at the
 * moment of a move and the move itself can't both succeed.
 */
export interface BuildOwners {
  get(buildId: string): Promise<BuildOwner | undefined>;
  all(): Promise<AllOwners>;
  /** Writes {host, epoch: 0} if the build has no record; returns the stored record either way. */
  ensure(buildId: string, host: string): Promise<BuildOwner>;
  /**
   * Sets liveAt = atMs and liveEpoch = `epoch`, with liveV = LIVE_V and liveVAt = atMs, iff the
   * record's host is `host` and its epoch is
   * <= `epoch`, and deletes orphanAt: the owner is back. `<=`, not `===`: a record rewritten at 0 by
   * the heal after a Redis restore must keep admitting the worker that holds a higher-epoch token
   * for the same host. 'missing' with no record, 'stale' otherwise (orphanAt kept).
   */
  live(buildId: string, host: string, epoch: number, atMs: number): Promise<LiveResult>;
  /**
   * Sets orphanAt = atMs iff the record's epoch is `epoch`, liveAt is absent or atMs - liveAt >=
   * liveMs, and it has no orphanAt: the first sighting stands. The live guard is move's, in the
   * same step as the write: a sweep deciding on a read from before the owner's live write cannot
   * then mark the build its owner just re-attached. Checks in order: no record 'missing'; epoch
   * differs 'stale'; marker fresh 'live'; orphanAt set 'already'; else 'marked'.
   */
  markOrphan(buildId: string, epoch: number, atMs: number, liveMs: number): Promise<OrphanResult>;
  /** Deletes orphanAt iff the record's epoch is `epoch`. Any other state is left alone. */
  clearOrphan(buildId: string, epoch: number): Promise<void>;
  /**
   * Deletes liveAt and liveEpoch iff the record's host is `host` and its liveEpoch is `epoch`: the
   * marker's own writer. Not live's `<=`: after a heal to epoch 0, a session displaced at a lower
   * epoch on the same host would otherwise clear the marker of the session that displaced it. Any
   * other state is left alone. liveV and liveVAt stay, as they describe the relay, not the
   * session; unless liveAt is not liveVAt: an older relay made the last live write, and keeping the
   * mark once liveAt is gone would read as current (relayCurrent), so it goes too.
   */
  clearLive(buildId: string, host: string, epoch: number): Promise<void>;
  /**
   * {host: toHost, epoch: fromEpoch + 1}, liveAt, liveEpoch and orphanAt removed, iff the record's epoch is
   * fromEpoch, its orphanAt is expectOrphanAt, and liveAt is absent or nowMs - liveAt >= liveMs.
   * Checks in order: no record 'missing'; epoch differs 'stale'; toHost the record's host throws
   * RangeError; orphanAt absent or not expectOrphanAt 'reset'; marker fresh 'live'; else 'moved'.
   * Stale before the throw: a mover retrying on an out-of-date view (a lost reply, the record already
   * at {toHost, fromEpoch + 1}) gets 'stale', not a crash. 'reset': the orphan the mover waited
   * T_fence on is not the record's any more (a re-attach cleared it, then a clean detach removed the
   * marker; or the owner reported and a sweep cleared it), so the wait must start again. Nothing is
   * written on any answer but 'moved'.
   */
  move(
    buildId: string,
    fromEpoch: number,
    toHost: string,
    nowMs: number,
    liveMs: number,
    expectOrphanAt: number,
  ): Promise<MoveResult>;
  /**
   * move for several builds as one unit (the builds one worker carries, final review I1): every item
   * is checked as move checks it, against its own fromEpoch and expectOrphanAt, in the order given,
   * and either all move to {host: toHost, epoch: fromEpoch + 1} or none does. The first item refused
   * decides the answer, with its build id; malformed and same-host throw as releaseMany's do. An
   * empty list or a build listed twice throws RangeError. Nothing is written but on 'moved'.
   */
  moveMany(
    items: readonly MoveItem[],
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<MoveManyResult>;
  /**
   * The ownership release of a drained host's build (§6.5): {host: toHost, epoch: epoch + 1}, every
   * other field removed (as move), iff the record's host is fromHost, its epoch is `epoch`, and
   * liveAt is absent or nowMs - liveAt >= liveMs. No orphanAt is needed or checked: the release
   * rests on the host's attested stop, not on a T_fence wait. Checks in order: no record 'missing';
   * host not fromHost or epoch differs 'stale'; toHost the record's host throws RangeError; marker
   * fresh 'live'; else 'moved'. Stale before the throw, as move's. Nothing is written on any answer
   * but 'moved'.
   */
  release(
    buildId: string,
    fromHost: string,
    epoch: number,
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<ReleaseResult>;
  /**
   * release for several builds as one unit (§6.5: the builds one worker carries, which a drain stops
   * together): every item is checked as release checks it, in the order given, and either all move
   * to {host: toHost, epoch: epoch + 1} or none does. The first item refused decides the answer,
   * with its build id; a malformed record throws MalformedOwnerRecord for its build, and toHost an
   * item's owner throws RangeError (stale before the throw, per item, as release). An empty list or
   * a build listed twice throws RangeError. Nothing is written on any answer but 'moved'.
   */
  releaseMany(
    items: readonly ReleaseItem[],
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<ReleaseManyResult>;
}

/** One hash; field = build id, value = JSON BuildOwner. */
export const OWNER_KEY = 'sbx:build-owner';

/**
 * The times a guarded write compares, refused unless finite: NaN compares false, so a NaN now or
 * liveMs would read every marker as lapsed and skip the live guard.
 */
function finiteTimes(op: string, times: Record<string, number>): void {
  for (const [k, v] of Object.entries(times))
    if (!Number.isFinite(v)) throw new RangeError(`${op}: ${k} must be a finite number, got ${v}`);
}

/** releaseMany's list refused unless it names at least one build, each once. */
function distinctItems(op: string, items: readonly { buildId: string }[]): void {
  if (items.length === 0) throw new RangeError(`${op}: no build given`);
  const ids = new Set(items.map((x) => x.buildId));
  if (ids.size !== items.length) throw new RangeError(`${op}: a build is listed twice`);
}

function sameHost(buildId: string, host: string): RangeError {
  return new RangeError(`build ${buildId} cannot move to ${host}: it is already its owner`);
}

/**
 * A stored record that does not parse (or that a script found malformed): Redis answered, the record
 * is bad. Typed so a caller that maps a failed read to redis_unavailable can say which it was.
 */
export class MalformedOwnerRecord extends Error {
  constructor(readonly buildId: string) {
    super(`build owner record for ${buildId} is malformed`);
    this.name = 'MalformedOwnerRecord';
  }
}

function malformed(buildId: string): MalformedOwnerRecord {
  return new MalformedOwnerRecord(buildId);
}

/** The model the handler tests run on; it returns copies, so a caller can't edit a stored record. */
export class MemoryBuildOwners implements BuildOwners {
  private readonly recs = new Map<string, BuildOwner>();

  async get(buildId: string): Promise<BuildOwner | undefined> {
    const r = this.recs.get(buildId);
    return r && { ...r };
  }

  async all(): Promise<AllOwners> {
    return { owners: new Map([...this.recs].map(([id, r]) => [id, { ...r }])), malformed: [] };
  }

  async ensure(buildId: string, host: string): Promise<BuildOwner> {
    if (!this.recs.has(buildId)) this.recs.set(buildId, { host, epoch: 0 });
    return { ...this.recs.get(buildId)! };
  }

  async live(buildId: string, host: string, epoch: number, atMs: number): Promise<LiveResult> {
    const r = this.recs.get(buildId);
    if (!r) return 'missing';
    if (r.host !== host || r.epoch > epoch) return 'stale';
    r.liveAt = atMs;
    r.liveEpoch = epoch;
    r.liveV = LIVE_V;
    r.liveVAt = atMs;
    delete r.orphanAt;
    return 'ok';
  }

  async markOrphan(
    buildId: string,
    epoch: number,
    atMs: number,
    liveMs: number,
  ): Promise<OrphanResult> {
    finiteTimes('markOrphan', { atMs, liveMs });
    const r = this.recs.get(buildId);
    if (!r) return 'missing';
    if (r.epoch !== epoch) return 'stale';
    if (r.liveAt !== undefined && atMs - r.liveAt < liveMs) return 'live';
    if (r.orphanAt !== undefined) return 'already';
    r.orphanAt = atMs;
    return 'marked';
  }

  async clearOrphan(buildId: string, epoch: number): Promise<void> {
    const r = this.recs.get(buildId);
    if (r && r.epoch === epoch) delete r.orphanAt;
  }

  async clearLive(buildId: string, host: string, epoch: number): Promise<void> {
    const r = this.recs.get(buildId);
    if (r && r.host === host && r.liveEpoch === epoch) {
      if (r.liveAt !== r.liveVAt) {
        delete r.liveV;
        delete r.liveVAt;
      }
      delete r.liveAt;
      delete r.liveEpoch;
    }
  }

  async move(
    buildId: string,
    fromEpoch: number,
    toHost: string,
    nowMs: number,
    liveMs: number,
    expectOrphanAt: number,
  ): Promise<MoveResult> {
    finiteTimes('move', { nowMs, liveMs, expectOrphanAt });
    return (await this.moveMany([{ buildId, fromEpoch, expectOrphanAt }], toHost, nowMs, liveMs))
      .result;
  }

  async moveMany(
    items: readonly MoveItem[],
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<MoveManyResult> {
    finiteTimes('moveMany', { nowMs, liveMs });
    for (const x of items) finiteTimes('moveMany', { expectOrphanAt: x.expectOrphanAt });
    distinctItems('moveMany', items);
    for (const { buildId, fromEpoch, expectOrphanAt } of items) {
      const r = this.recs.get(buildId);
      if (!r) return { result: 'missing', buildId };
      if (r.epoch !== fromEpoch) return { result: 'stale', buildId };
      if (r.host === toHost) throw sameHost(buildId, toHost);
      if (r.orphanAt === undefined || r.orphanAt !== expectOrphanAt)
        return { result: 'reset', buildId };
      if (r.liveAt !== undefined && nowMs - r.liveAt < liveMs) return { result: 'live', buildId };
    }
    for (const { buildId, fromEpoch } of items)
      this.recs.set(buildId, { host: toHost, epoch: fromEpoch + 1 });
    return { result: 'moved' };
  }

  async release(
    buildId: string,
    fromHost: string,
    epoch: number,
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<ReleaseResult> {
    finiteTimes('release', { nowMs, liveMs });
    return (await this.releaseMany([{ buildId, fromHost, epoch }], toHost, nowMs, liveMs)).result;
  }

  async releaseMany(
    items: readonly ReleaseItem[],
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<ReleaseManyResult> {
    finiteTimes('releaseMany', { nowMs, liveMs });
    distinctItems('releaseMany', items);
    for (const { buildId, fromHost, epoch } of items) {
      const r = this.recs.get(buildId);
      if (!r) return { result: 'missing', buildId };
      if (r.host !== fromHost || r.epoch !== epoch) return { result: 'stale', buildId };
      if (r.host === toHost) throw sameHost(buildId, toHost);
      if (r.liveAt !== undefined && nowMs - r.liveAt < liveMs) return { result: 'live', buildId };
    }
    for (const { buildId, epoch } of items)
      this.recs.set(buildId, { host: toHost, epoch: epoch + 1 });
    return { result: 'moved' };
  }
}

/**
 * Narrow on purpose, as SandboxRedisLike is: every operation, reads included, is one Lua script,
 * so this needs only `eval`. test/build-owner.test.ts runs it against a real Redis.
 */
export interface OwnerRedisLike {
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

// Decodes a stored value with the checks parse() makes in TypeScript; nil when it fails them, which
// a script answers with 'malformed'. cjson writes numbers with 14 significant digits, enough for an
// epoch-ms liveAt or orphanAt.
const DECODE = `
local function dec(v)
  local ok, o = pcall(cjson.decode, v)
  if not ok or type(o) ~= 'table' or type(o.host) ~= 'string' or type(o.epoch) ~= 'number'
    or o.epoch < 0 or o.epoch % 1 ~= 0 then return nil end
  if o.liveAt ~= nil and type(o.liveAt) ~= 'number' then return nil end
  if o.orphanAt ~= nil and type(o.orphanAt) ~= 'number' then return nil end
  if o.liveEpoch ~= nil and (type(o.liveEpoch) ~= 'number' or o.liveEpoch < 0
    or o.liveEpoch % 1 ~= 0) then return nil end
  if o.liveV ~= nil and (type(o.liveV) ~= 'number' or o.liveV < 1
    or o.liveV % 1 ~= 0) then return nil end
  if o.liveVAt ~= nil and type(o.liveVAt) ~= 'number' then return nil end
  return o
end
`;

// KEYS: hash. ARGV: build id.
const GET = `return redis.call('HGET', KEYS[1], ARGV[1])`;

// KEYS: hash.
const ALL = `return redis.call('HGETALL', KEYS[1])`;

// KEYS: hash. ARGV: build id, the JSON of {host, epoch: 0}. Answers the stored value.
const ENSURE = `
redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
return redis.call('HGET', KEYS[1], ARGV[1])
`;

// KEYS: hash. ARGV: build id, host, token epoch, atMs, LIVE_V. A write removes orphanAt and marks
// the relay's version beside its liveAt; a refusal keeps both.
const LIVE = `${DECODE}
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return 'missing' end
local o = dec(v)
if not o then return 'malformed' end
if o.host ~= ARGV[2] or o.epoch > tonumber(ARGV[3]) then return 'stale' end
o.liveAt = tonumber(ARGV[4])
o.liveEpoch = tonumber(ARGV[3])
o.liveV = tonumber(ARGV[5])
o.liveVAt = o.liveAt
o.orphanAt = nil
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(o))
return 'ok'
`;

// KEYS: hash. ARGV: build id, epoch, atMs, liveMs. A fresh marker is 'live', as for MOVE; the first
// sighting stands: a set orphanAt is 'already'.
const MARK_ORPHAN = `${DECODE}
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return 'missing' end
local o = dec(v)
if not o then return 'malformed' end
if o.epoch ~= tonumber(ARGV[2]) then return 'stale' end
if o.liveAt ~= nil and tonumber(ARGV[3]) - o.liveAt < tonumber(ARGV[4]) then return 'live' end
if o.orphanAt ~= nil then return 'already' end
o.orphanAt = tonumber(ARGV[3])
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(o))
return 'marked'
`;

// KEYS: hash. ARGV: build id, epoch.
const CLEAR_ORPHAN = `${DECODE}
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return 'missing' end
local o = dec(v)
if not o then return 'malformed' end
if o.epoch ~= tonumber(ARGV[2]) then return 'stale' end
o.orphanAt = nil
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(o))
return 'ok'
`;

// KEYS: hash. ARGV: build id, host, token epoch. Removes the marker only for its own writer: the
// record's host and the marker's liveEpoch; a record with no marker has no liveEpoch to match.
// liveAt not liveVAt: an older relay made the last live write, so the mark goes with it.
const CLEAR_LIVE = `${DECODE}
local v = redis.call('HGET', KEYS[1], ARGV[1])
if not v then return 'missing' end
local o = dec(v)
if not o then return 'malformed' end
if o.host ~= ARGV[2] or o.liveEpoch ~= tonumber(ARGV[3]) then return 'stale' end
if o.liveAt ~= o.liveVAt then
  o.liveV = nil
  o.liveVAt = nil
end
o.liveAt = nil
o.liveEpoch = nil
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(o))
return 'ok'
`;

// KEYS: hash. ARGV: toHost, nowMs, liveMs, then (build id, fromEpoch, expectOrphanAt) per build.
// Every build is checked before any is written, and the first refused answers {verdict, build id}.
// 'same_host' is the wrapper's RangeError. 'reset': the record's orphanAt is gone or another one.
// The new records carry no liveAt or liveEpoch: the old host's marker does not hold off the new
// owner's attach. Nor orphanAt: the new owner is not gone.
const MOVE = `${DECODE}
local now, liveMs = tonumber(ARGV[2]), tonumber(ARGV[3])
local n = (#ARGV - 3) / 3
for k = 0, n - 1 do
  local id, from, exp = ARGV[4 + 3 * k], tonumber(ARGV[5 + 3 * k]), tonumber(ARGV[6 + 3 * k])
  local v = redis.call('HGET', KEYS[1], id)
  if not v then return { 'missing', id } end
  local o = dec(v)
  if not o then return { 'malformed', id } end
  if o.epoch ~= from then return { 'stale', id } end
  if o.host == ARGV[1] then return { 'same_host', id } end
  if o.orphanAt == nil or o.orphanAt ~= exp then return { 'reset', id } end
  if o.liveAt ~= nil and now - o.liveAt < liveMs then return { 'live', id } end
end
for k = 0, n - 1 do
  redis.call('HSET', KEYS[1], ARGV[4 + 3 * k],
    cjson.encode({ host = ARGV[1], epoch = tonumber(ARGV[5 + 3 * k]) + 1 }))
end
return { 'moved' }
`;

// KEYS: hash. ARGV: toHost, nowMs, liveMs, then (build id, fromHost, epoch) per build. The ownership
// release (§6.5): MOVE's write and live guard, keyed on the owner and its epoch instead of an orphan
// mark, for every build or none: all are checked before any is written, and the first refused
// answers {verdict, build id}. The new records are MOVE's: no marker, no version mark, no orphanAt.
const RELEASE = `${DECODE}
local now, liveMs = tonumber(ARGV[2]), tonumber(ARGV[3])
local n = (#ARGV - 3) / 3
for k = 0, n - 1 do
  local id, from, e = ARGV[4 + 3 * k], ARGV[5 + 3 * k], tonumber(ARGV[6 + 3 * k])
  local v = redis.call('HGET', KEYS[1], id)
  if not v then return { 'missing', id } end
  local o = dec(v)
  if not o then return { 'malformed', id } end
  if o.host ~= from or o.epoch ~= e then return { 'stale', id } end
  if o.host == ARGV[1] then return { 'same_host', id } end
  if o.liveAt ~= nil and now - o.liveAt < liveMs then return { 'live', id } end
end
for k = 0, n - 1 do
  redis.call('HSET', KEYS[1], ARGV[4 + 3 * k],
    cjson.encode({ host = ARGV[1], epoch = tonumber(ARGV[6 + 3 * k]) + 1 }))
end
return { 'moved' }
`;

/** The production BuildOwners: one hash, one Lua script per operation, so each check-and-write is atomic. */
export class RedisBuildOwners implements BuildOwners {
  constructor(
    private readonly redis: OwnerRedisLike,
    private readonly key: string = OWNER_KEY,
  ) {}

  private run(script: string, args: string[]): Promise<unknown> {
    return this.redis.eval(script, { keys: [this.key], arguments: args });
  }

  /** A script's answer, with 'malformed' thrown as parse() throws it. */
  private async verdict(buildId: string, script: string, args: string[]): Promise<string> {
    const out = (await this.run(script, [buildId, ...args])) as string;
    if (out === 'malformed') throw malformed(buildId);
    return out;
  }

  async get(buildId: string): Promise<BuildOwner | undefined> {
    const v = (await this.run(GET, [buildId])) as string | null;
    return v === null ? undefined : parse(buildId, v);
  }

  async all(): Promise<AllOwners> {
    const flat = (await this.run(ALL, [])) as string[];
    const owners = new Map<string, BuildOwner>();
    const bad: string[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const id = flat[i]!;
      try {
        owners.set(id, parse(id, flat[i + 1]!));
      } catch {
        bad.push(id);
      }
    }
    return { owners, malformed: bad };
  }

  async ensure(buildId: string, host: string): Promise<BuildOwner> {
    const v = (await this.run(ENSURE, [buildId, JSON.stringify({ host, epoch: 0 })])) as string;
    return parse(buildId, v);
  }

  async live(buildId: string, host: string, epoch: number, atMs: number): Promise<LiveResult> {
    return (await this.verdict(buildId, LIVE, [
      host,
      String(epoch),
      String(atMs),
      String(LIVE_V),
    ])) as LiveResult;
  }

  async clearLive(buildId: string, host: string, epoch: number): Promise<void> {
    await this.verdict(buildId, CLEAR_LIVE, [host, String(epoch)]);
  }

  async markOrphan(
    buildId: string,
    epoch: number,
    atMs: number,
    liveMs: number,
  ): Promise<OrphanResult> {
    finiteTimes('markOrphan', { atMs, liveMs });
    return (await this.verdict(buildId, MARK_ORPHAN, [
      String(epoch),
      String(atMs),
      String(liveMs),
    ])) as OrphanResult;
  }

  async clearOrphan(buildId: string, epoch: number): Promise<void> {
    await this.verdict(buildId, CLEAR_ORPHAN, [String(epoch)]);
  }

  async move(
    buildId: string,
    fromEpoch: number,
    toHost: string,
    nowMs: number,
    liveMs: number,
    expectOrphanAt: number,
  ): Promise<MoveResult> {
    finiteTimes('move', { nowMs, liveMs, expectOrphanAt });
    return (await this.moveMany([{ buildId, fromEpoch, expectOrphanAt }], toHost, nowMs, liveMs))
      .result;
  }

  async moveMany(
    items: readonly MoveItem[],
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<MoveManyResult> {
    finiteTimes('moveMany', { nowMs, liveMs });
    for (const x of items) finiteTimes('moveMany', { expectOrphanAt: x.expectOrphanAt });
    distinctItems('moveMany', items);
    const args = [toHost, String(nowMs), String(liveMs)];
    for (const x of items) args.push(x.buildId, String(x.fromEpoch), String(x.expectOrphanAt));
    return this.many<MoveResult>(MOVE, args, toHost);
  }

  async release(
    buildId: string,
    fromHost: string,
    epoch: number,
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<ReleaseResult> {
    finiteTimes('release', { nowMs, liveMs });
    return (await this.releaseMany([{ buildId, fromHost, epoch }], toHost, nowMs, liveMs)).result;
  }

  async releaseMany(
    items: readonly ReleaseItem[],
    toHost: string,
    nowMs: number,
    liveMs: number,
  ): Promise<ReleaseManyResult> {
    finiteTimes('releaseMany', { nowMs, liveMs });
    distinctItems('releaseMany', items);
    const args = [toHost, String(nowMs), String(liveMs)];
    for (const x of items) args.push(x.buildId, x.fromHost, String(x.epoch));
    return this.many<ReleaseResult>(RELEASE, args, toHost);
  }

  /** A multi-build script's {verdict, build id}, with 'malformed' and 'same_host' thrown. */
  private async many<R extends string>(
    script: string,
    args: string[],
    toHost: string,
  ): Promise<{ result: 'moved' } | { result: Exclude<R, 'moved'>; buildId: string }> {
    const [out, buildId] = (await this.run(script, args)) as [string, string?];
    if (out === 'moved') return { result: 'moved' };
    if (out === 'malformed') throw malformed(buildId!);
    if (out === 'same_host') throw sameHost(buildId!, toHost);
    return { result: out as Exclude<R, 'moved'>, buildId: buildId! };
  }
}

/**
 * A stored value as a BuildOwner: string host, non-negative integer epoch, optional number liveAt,
 * optional non-negative integer liveEpoch, optional number orphanAt, optional integer liveV of at
 * least 1, optional number liveVAt.
 */
function parse(buildId: string, v: string): BuildOwner {
  let o: unknown;
  try {
    o = JSON.parse(v);
  } catch {
    throw malformed(buildId);
  }
  if (typeof o !== 'object' || o === null) throw malformed(buildId);
  const { host, epoch, liveAt, liveEpoch, orphanAt, liveV, liveVAt } = o as Record<string, unknown>;
  if (typeof host !== 'string' || !Number.isInteger(epoch) || (epoch as number) < 0) {
    throw malformed(buildId);
  }
  if (liveAt !== undefined && typeof liveAt !== 'number') throw malformed(buildId);
  if (liveEpoch !== undefined && (!Number.isInteger(liveEpoch) || (liveEpoch as number) < 0)) {
    throw malformed(buildId);
  }
  if (orphanAt !== undefined && typeof orphanAt !== 'number') throw malformed(buildId);
  if (liveV !== undefined && (!Number.isInteger(liveV) || (liveV as number) < 1)) {
    throw malformed(buildId);
  }
  if (liveVAt !== undefined && typeof liveVAt !== 'number') throw malformed(buildId);
  return {
    host,
    epoch: epoch as number,
    ...(liveAt !== undefined ? { liveAt } : {}),
    ...(liveEpoch !== undefined ? { liveEpoch: liveEpoch as number } : {}),
    ...(orphanAt !== undefined ? { orphanAt } : {}),
    ...(liveV !== undefined ? { liveV: liveV as number } : {}),
    ...(liveVAt !== undefined ? { liveVAt } : {}),
  };
}
