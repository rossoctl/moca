import { CpError } from './errors.js';
import { subjectHash } from './k8s-secret-store.js';
import { sanitizeLimits, type ModelLimits } from './models.js';

/**
 * The session-ownership index (spec §7.1-§7.3). It lives in Redis BECAUSE Redis is ephemeral: if
 * Redis is wiped the sessions are gone, so their ownership records are meaningless. Co-location
 * means index and data can never disagree. Credentials are the opposite -- they outlive every
 * session, which is why they are Kubernetes Secrets (k8s-secret-store.ts).
 *
 * Minimal structural Redis surface so unit tests inject an in-memory fake, exactly as
 * harness/src/leaf-result-store.ts and packages/config-bundle/src/store.ts do.
 */
export interface CpRedisLike {
  hSet(key: string, values: Record<string, string>): Promise<unknown>;
  /** Atomic +N on one hash field, for the runtime hash's counters (see RUNTIME_COUNTERS). */
  hIncrBy(key: string, field: string, by: number): Promise<number>;
  hGetAll(key: string): Promise<Record<string, string>>;
  /**
   * ONE hash field, or null when the field or the key is gone. The async worker polls a running
   * turn's `cancelRequested` every couple of seconds per leaf (#391); `hGetAll` there would fetch
   * the turn's whole envelope on every tick.
   */
  hGet(key: string, field: string): Promise<string | null | undefined>;
  zAdd(key: string, member: { score: number; value: string }): Promise<unknown>;
  /** An array removes every named member at once and ignores the ones that were never there. */
  zRem(key: string, member: string | string[]): Promise<unknown>;
  /**
   * NOTE the argument order: node-redis takes (key, min, max) normally but (key, MAX, MIN) when
   * `REV` is set, which is how nearly every index here reads. So the two bounds are named by their
   * POSITION, not by which is larger: with `REV` the first is the max, without it the first is the
   * min. The test fake reproduces the same order deliberately.
   */
  zRange(
    key: string,
    from: number | string,
    to: number | string,
    opts?: { BY?: 'SCORE'; REV?: boolean; LIMIT?: { offset: number; count: number } },
  ): Promise<string[]>;
  /**
   * Drop every member scored in [min, max]. The per-session turn index (§9.2) is the one index here
   * that keeps a member after its turn finished, so it is the one that needs trimming: without this
   * a session that runs turns for a year carries a year of ids, every one of them past the
   * retention window, and the delete walk would enumerate all of them. Same bound, same call, as
   * `bundle-budget.ts`'s expiry sweep.
   */
  zRemRangeByScore(key: string, min: number | string, max: number | string): Promise<unknown>;
  del(keys: string[]): Promise<unknown>;
  /**
   * One SCAN round (node-redis's shape): the next cursor ('0' at the end) and the keys it found.
   * Optional, so a fake need not offer it; only a migration's repin of unindexed sessions reads it.
   */
  scan?(
    cursor: string,
    opts: { MATCH: string; COUNT: number },
  ): Promise<{ cursor: string | number; keys: string[] }>;
  xAdd(
    key: string,
    id: string,
    fields: Record<string, string>,
    options?: { TRIM: { strategy: 'MAXLEN'; strategyModifier: '~'; threshold: number } },
  ): Promise<unknown>;
  /**
   * A stream's entries in id order. `start`/`end` are `'-'`/`'+'` or an entry id, EXCLUSIVE with a
   * leading `(` -- which is how the owner event stream (#392) resumes: a client's cursor names the
   * last event it printed, so an inclusive read would print that one again on every reconnect.
   * Exclusive ranges need Redis 6.2; every deploy target runs valkey 9 (deploy/compose,
   * deploy/k8s/base/redis.yaml).
   */
  xRange(
    key: string,
    start: string,
    end: string,
    options?: { COUNT?: number },
  ): Promise<{ id: string; message: Record<string, string> }[]>;
  /**
   * The same, newest first -- note the argument order is (key, END, START), as XREVRANGE and
   * node-redis both take it. Used with `COUNT: 1` for one question only: where does this stream end
   * right now, so a client that asked for no cursor starts from here rather than from a week ago.
   */
  xRevRange(
    key: string,
    end: string,
    start: string,
    options?: { COUNT?: number },
  ): Promise<{ id: string; message: Record<string, string> }[]>;
  /**
   * The score of one member, or null when it is gone. `listByOwner` needs it to page from the zset's
   * own position rather than from a surviving record -- see the comment there for why.
   */
  zScore(key: string, member: string): Promise<number | null>;
  /**
   * Set a field only if it is absent, answering whether this caller won. The async turn store's
   * idempotency claim (async spec §4.3) needs the check and the write to be ONE command: two
   * concurrent submissions on one key must produce one turn, not two that each believe they were
   * first.
   */
  hSetNX(key: string, field: string, value: string): Promise<boolean>;
  /**
   * A key's TTL in seconds. The async turn record carries NO TTL while it is non-terminal and gets
   * one at its terminal state (async spec §5.1) -- a record that expired on a schedule from creation
   * would 404 a caller polling a turn that in fact succeeded.
   */
  expire(key: string, seconds: number): Promise<unknown>;
  /** A sorted set's cardinality: the per-owner open-turn count the fan-out quota reads (§4.3). */
  zCard(key: string): Promise<number>;
  /**
   * One Lua script, server-side. The turn record's state transitions need the read and the write to
   * be indivisible (`turn-store.ts`'s CAS_STATE_LUA): a `cancel` landing between a claim's read and
   * its write would otherwise be overwritten, and the worker would run a turn the caller cancelled.
   *
   * `script` is always one of this package's own exported constants -- never a caller's string --
   * which is also what lets the in-memory fake dispatch on identity rather than interpret Lua.
   */
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export interface SessionRecord {
  sessionId: string;
  owner: string;
  tenant: string;
  createdAt: number;
  state: 'active' | 'deleting';
  poolSelector: string | null;
  /** Which credential this session's turns run on -- chosen once, at creation (plan gap #4). */
  credentialName: string;
  /** The config bundle this session's turns run with -- chosen once, at creation (ADR-0038). */
  configRef: string | null;
  tombstone: boolean;
  /**
   * The session's sandbox tier, chosen once at creation (P6.3 spec §3.3). '' when the deployment
   * declared none then. Undefined ONLY for a record written before P6.3, which has no field. Read
   * as stored, never coerced; the exchange gives both today's default (sessionTier, exchange.ts).
   */
  sandboxTier?: string;
  /**
   * The session's sandbox template, chosen once at creation (session-templates spec §3.3). Absent
   * (or '') when the session named none: it then runs only on untemplated workers.
   */
  sandboxTemplate?: string;
  /**
   * The build `sandboxTemplate` resolved to at creation through the template store (combined
   * control plane spec §3.4): `id` by its default tag, `id:tag`, or `id@<build id>`. Kept for the
   * session's life; when it is a manifest hash, a turn runs only on a worker labelled with it.
   * Absent without a template store.
   */
  sandboxBuildId?: string;
  /**
   * The model this session's turns run on (per-session model spec §4.4). '' or absent means the
   * deployment default. Changed by PATCH /v1/sessions/{id}, unlike the fields above.
   */
  model?: string;
  /** The catalog's limits for `model`, snapshotted when it was chosen; absent when unverified. */
  modelLimits?: ModelLimits;
}

export const AUDIT_STREAM = 'sh:cp:audit';
/** Every write to the audit stream trims it to about this many entries (MAXLEN ~). */
export const AUDIT_MAXLEN = 1_000_000;
/**
 * Refusals of a refresh token nobody issued go to `<prefix>audit:anon`, trimmed to this many.
 * Anyone can send one (POST /v1/auth/token takes no auth), so they get their own stream: sharing
 * the main one would let anonymous traffic trim away the history of real principals (#467).
 */
export const ANON_AUDIT_MAXLEN = 100_000;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export const sessionKey = (sid: string): string => `sh:cp:session:${sid}`;
export const runtimeKey = (sid: string): string => `sh:cp:session:${sid}:runtime`;
/** Hashed, so the keyspace itself discloses no logins -- same derivation as the Secret name. */
export const ownerKey = (subject: string): string => `sh:cp:owner:${subjectHash(subject)}:sessions`;
/**
 * The sessions pinned to one template build (lifecycle spec §5.1): a retire or a reject is refused
 * while one is active, as a live sandbox refuses it. The build id is hashed into the key, as the
 * owner is.
 */
export const buildSessionsKey = (buildId: string): string =>
  `sh:cp:build:${subjectHash(buildId)}:sessions`;

/**
 * A migration's session repin (host failover plan 5, Task 8 review M1, re-review Should-fix 2 and 3),
 * one session, atomically with its build index: while the session is pinned to `ARGV[1]`, or (when
 * `ARGV[2]` is not empty) has no build and is of template `ARGV[2]` (one made before a template
 * store), its build becomes `ARGV[3]` and its template `ARGV[4]`, it is listed under the new build
 * (KEYS[3], at its createdAt) and leaves the old one's (KEYS[2]). A session pinned elsewhere since,
 * or gone, is left, so the repin is idempotent. 1 when it repinned.
 * KEYS: session, old build's index, new build's index. ARGV: from build, from template ('' for
 * pinned only), to build, to template, session id.
 */
export const REPIN_SESSION_LUA = `
if redis.call('HGET', KEYS[1], 'owner') == false then return 0 end
local b = redis.call('HGET', KEYS[1], 'sandboxBuildId') or ''
local t = redis.call('HGET', KEYS[1], 'sandboxTemplate') or ''
if b ~= ARGV[1] and not (b == '' and ARGV[2] ~= '' and t == ARGV[2]) then return 0 end
redis.call('HSET', KEYS[1], 'sandboxBuildId', ARGV[3], 'sandboxTemplate', ARGV[4])
redis.call('ZADD', KEYS[3], tonumber(redis.call('HGET', KEYS[1], 'createdAt')) or 0, ARGV[5])
if b ~= '' then redis.call('ZREM', KEYS[2], ARGV[5]) end
return 1
`;

/**
 * The data plane's session-to-sandbox affinity key (harness sandbox-affinity.ts affinityKey, pinned
 * by ownership.test.ts reading that source): the sandbox that served the session's last turn, which
 * the harness's selection prefers (select-sandbox.ts). A worker's sandbox id is its worker id.
 */
export const affinityKey = (sid: string): string => `sh:sandbox:affinity:${sid}`;
/** The TTL of an affinity entry a migration writes where none was: the harness's default, ms. */
export const AFFINITY_TTL_MS = 86_400_000;

/**
 * A migration's affinity move (host failover plan 5, final review I2), one session: while its entry
 * names the worker its workspace left (ARGV[1]), or it has none (or a corrupt one), it names the
 * worker the workspace is in now (ARGV[2]), its tier and TTL kept (a new one: tier '', ARGV[3] ms).
 * An entry naming another sandbox (the session moved on since, with a reset) is left. 1 when it
 * wrote. KEYS: the affinity key. ARGV: from worker, to worker, TTL ms.
 */
export const POINT_AFFINITY_LUA = `
local v = redis.call('GET', KEYS[1])
if v then
  local ok, d = pcall(cjson.decode, v)
  if ok and type(d) == 'table' and type(d.sandboxId) == 'string' and d.sandboxId ~= '' then
    if d.sandboxId ~= ARGV[1] then return 0 end
    local tier = d.tier
    if type(tier) ~= 'string' then tier = '' end
    redis.call('SET', KEYS[1], cjson.encode({sandboxId = ARGV[2], tier = tier}), 'KEEPTTL')
    return 1
  end
end
redis.call('SET', KEYS[1], cjson.encode({sandboxId = ARGV[2], tier = ''}), 'PX', ARGV[3])
return 1
`;

/** The most SCAN rounds scanSessionIds makes (COUNT SCAN_COUNT each): a bound, logged when hit. */
export const SCAN_ROUNDS_MAX = 100_000;
const SCAN_COUNT = 1000;

/** Keys of session DATA the cascade can address by name (plan gap #10). */
const dataKeys = (sid: string): string[] => [
  `session:${sid}`, // pi log stream       (packages/session-backend/src/redis-backend.ts:6)
  `session:${sid}:seq`, // its position counter (:7)
  // The SYNC `/runs` path's leaf result + gate state (harness/src/leaf-result-store.ts:32), which
  // is per session because a session has one interactive leaf at a time. An ASYNC turn's result
  // key carries a turn id too, so it can only be reached by enumerating the session's turns --
  // TurnStore.deleteSessionTurns, which deleteSession calls right after this cascade.
  `leaf:result:${sid}`,
];

/** Fields the runtime hash may carry. Anything else is dropped on write -- see putRuntime. */
const RUNTIME_FIELDS = [
  'harnessPod',
  'revision',
  'sandboxPod',
  'sandboxSelector',
  'leaseKey',
  'lastTurnAt',
  'turns',
  // A best-effort in-flight HINT, used only to choose 202 vs 204 on delete (plan gap #11). Never
  // authz, and a wrong value changes the status code, never whether the delete happened.
  'turnStartedAt',
  'turnEndedAt',
  // P6.3 spec §6: where the last leased turn ran, and when the session last lost its workspace
  // (`@moca/server` runtimeFieldsForTurn). Display-only, read by the resources view's `placement`.
  'sandboxId',
  'sandboxTier',
  'workspaceResetAt',
  'workspaceResetFrom',
] as const;

/**
 * Readable, but NOT writable through `putRuntime` -- the one asymmetry in the runtime hash.
 *
 * `turns` is a counter, so it is the only runtime field whose new value depends on its old one. Two
 * things follow. It cannot ride the merging `hSet`: the server does not serialize concurrent turns
 * of one session (ADR-0036), so a read-modify-write would have both turns read N and both write
 * N+1. And it must not be settable to an arbitrary value by the tier that self-reports this hash
 * (spec §7.4), which a `fields.turns` passed to `putRuntime` would be. `bumpTurns` -- a server-side
 * HINCRBY of exactly +1 -- is the only writer; everything else is dropped on write.
 */
const RUNTIME_COUNTERS: readonly string[] = ['turns'];

/** A stored limits field, read tolerantly: '' or a corrupted value is "no limits", never a throw. */
function readLimits(raw: string | undefined): ModelLimits | undefined {
  if (!raw) return undefined;
  try {
    return sanitizeLimits(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export class OwnershipIndex {
  constructor(private readonly redis: CpRedisLike) {}

  /**
   * Turn a Redis transport failure into `redis_unavailable` (503), not an opaque 500. Spec §9.2 wants
   * "Redis down => session routes 503, while /v1/credentials stays up" -- which only holds if the
   * index itself says so, since the credential store is Kubernetes Secrets and has no idea Redis
   * exists. Mapped here rather than by string-matching in the router: this class is the only thing
   * that knows a call was a Redis call.
   *
   * EVERY method that touches `this.redis` routes through this -- reads and writes alike. Guarding
   * only the reads would leave `POST /v1/sessions` and `DELETE /v1/sessions/{id}` answering 500 with
   * Redis down, and both are session routes that §9.2 covers.
   */
  private async guard<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      // A CpError thrown by a nested index call is already typed; do not re-wrap it.
      if (err instanceof CpError) throw err;
      throw new CpError('redis_unavailable', 'redis is not answering');
    }
  }

  async create(rec: SessionRecord): Promise<void> {
    await this.guard(() =>
      this.redis.hSet(sessionKey(rec.sessionId), {
        owner: rec.owner,
        tenant: rec.tenant,
        createdAt: String(rec.createdAt),
        state: rec.state,
        poolSelector: rec.poolSelector ?? '',
        credentialName: rec.credentialName,
        configRef: rec.configRef ?? '',
        tombstone: rec.tombstone ? '1' : '0',
        sandboxTier: rec.sandboxTier ?? '',
        sandboxTemplate: rec.sandboxTemplate ?? '',
        sandboxBuildId: rec.sandboxBuildId ?? '',
        model: rec.model ?? '',
        modelLimits: rec.modelLimits ? JSON.stringify(rec.modelLimits) : '',
      }),
    );
    await this.guard(() =>
      this.redis.zAdd(ownerKey(rec.owner), { score: rec.createdAt, value: rec.sessionId }),
    );
    if (rec.sandboxBuildId) {
      const key = buildSessionsKey(rec.sandboxBuildId);
      await this.guard(() => this.redis.zAdd(key, { score: rec.createdAt, value: rec.sessionId }));
    }
  }

  /**
   * Whether an active session is pinned to this build (lifecycle spec §5.1). A member whose record
   * is gone, not active (left `deleting` by a crash mid-cascade, say) or pinned to another build
   * does not count, so a crash between the cascade's steps cannot block a retire for good; such a
   * member is removed from the set as the check scans it, so the set does not keep growing with
   * sessions that ended without the cascade's own removal. Sessions created before this index
   * existed are not in it, so they never block a retire.
   */
  async hasActiveSessionOnBuild(buildId: string): Promise<boolean> {
    const key = buildSessionsKey(buildId);
    const ids = await this.guard(() =>
      this.redis.zRange(key, '+inf', '-inf', { BY: 'SCORE', REV: true }),
    );
    let active = false;
    for (const sid of ids) {
      const rec = await this.get(sid);
      if (rec && rec.state === 'active' && !rec.tombstone && rec.sandboxBuildId === buildId) {
        active = true;
        continue;
      }
      await this.guard(() => this.redis.zRem(key, sid));
    }
    return active;
  }

  /**
   * The ids of the sessions the build index lists on `buildId` (lifecycle spec §5.1): every session
   * created with that build since the index existed, whatever its state; a reader checks each.
   */
  async sessionsOnBuild(buildId: string): Promise<string[]> {
    const key = buildSessionsKey(buildId);
    return this.guard(() => this.redis.zRange(key, '+inf', '-inf', { BY: 'SCORE', REV: true }));
  }

  /**
   * A migration's repin of one session (plan 5, review M1; re-review Should-fix 2, 3): while it is
   * pinned to `from.buildId`, or, `from.template` given, has no build and is of that template, its
   * pin becomes `to`, and its build index entry moves with it, in one script (REPIN_SESSION_LUA).
   * False when it was neither, and then nothing changes.
   */
  async repinSession(
    sid: string,
    from: { buildId: string; template: string },
    to: { buildId: string; template: string },
  ): Promise<boolean> {
    const done = await this.guard(() =>
      this.redis.eval(REPIN_SESSION_LUA, {
        keys: [sessionKey(sid), buildSessionsKey(from.buildId), buildSessionsKey(to.buildId)],
        arguments: [from.buildId, from.template, to.buildId, to.template, sid],
      }),
    );
    return Number(done) === 1;
  }

  /**
   * A migration's move of one session's data-plane affinity (final review I2) from the worker its
   * workspace left to the one it is in now (POINT_AFFINITY_LUA): so its next turn goes where its
   * files are, not to a sandbox of the same template that is still attached (a replica its undo
   * moved the files off, or, forward, a sibling) or to a reset. False when the entry names another
   * sandbox, and then nothing changes.
   */
  async pointAffinity(sid: string, fromWorker: string, toWorker: string): Promise<boolean> {
    const done = await this.guard(() =>
      this.redis.eval(POINT_AFFINITY_LUA, {
        keys: [affinityKey(sid)],
        arguments: [fromWorker, toWorker, String(AFFINITY_TTL_MS)],
      }),
    );
    return Number(done) === 1;
  }

  /**
   * Every session's id, by a SCAN of the session hashes (their runtime hashes left out), for a
   * migration's repin of the sessions the build index never listed (made before it, or before a
   * template store: re-review Should-fix 2). Bounded: SCAN_ROUNDS_MAX rounds of SCAN_COUNT, a hit
   * logged. Empty, logged, on a client without SCAN (a test fake that offers none).
   */
  async scanSessionIds(): Promise<string[]> {
    const scan = this.redis.scan?.bind(this.redis);
    if (!scan) {
      console.error(
        '[control-plane] this Redis client offers no SCAN: unindexed sessions are not found',
      );
      return [];
    }
    const prefix = sessionKey('');
    const ids = new Set<string>();
    let cursor = '0';
    for (let round = 0; ; round++) {
      if (round >= SCAN_ROUNDS_MAX) {
        console.error(`[control-plane] session scan stopped after ${SCAN_ROUNDS_MAX} rounds`);
        break;
      }
      const r = await this.guard(() => scan(cursor, { MATCH: `${prefix}*`, COUNT: SCAN_COUNT }));
      for (const k of r.keys) {
        const id = k.slice(prefix.length);
        if (id && !id.includes(':')) ids.add(id);
      }
      cursor = String(r.cursor);
      if (cursor === '0') break;
    }
    return [...ids];
  }

  async get(sid: string): Promise<SessionRecord | null> {
    const h = await this.guard(() => this.redis.hGetAll(sessionKey(sid)));
    // A hash with no `owner` is a partial write, not a session owned by nobody: returning a record
    // with owner:'' would give assertOwner something to compare an empty principal against.
    if (!h.owner) return null;
    return {
      sessionId: sid,
      owner: h.owner,
      tenant: h.tenant ?? h.owner,
      createdAt: Number(h.createdAt ?? 0),
      state: h.state === 'deleting' ? 'deleting' : 'active',
      poolSelector: h.poolSelector ? h.poolSelector : null,
      credentialName: h.credentialName ?? '',
      configRef: h.configRef ? h.configRef : null,
      tombstone: h.tombstone === '1',
      sandboxTier: h.sandboxTier,
      ...(h.sandboxTemplate ? { sandboxTemplate: h.sandboxTemplate } : {}),
      ...(h.sandboxBuildId ? { sandboxBuildId: h.sandboxBuildId } : {}),
      ...(h.model ? { model: h.model } : {}),
      ...(readLimits(h.modelLimits) ? { modelLimits: readLimits(h.modelLimits) } : {}),
    };
  }

  /**
   * The ONLY user-facing list path. LogStore deliberately has no listing at all (rossoctl/moca#361):
   * a store keyed by session id has no owner concept, so the closest thing it could offer is an
   * all-tenant keyspace scan. This method reads the owner zset instead.
   */
  async listByOwner(
    subject: string,
    opts: { limit?: number; cursor?: number } = {},
  ): Promise<{ sessions: SessionRecord[]; nextCursor: number | null }> {
    const requested = opts.limit ?? DEFAULT_PAGE_SIZE;
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(Math.floor(requested), MAX_PAGE_SIZE)
        : DEFAULT_PAGE_SIZE;
    // `(score` is Redis's EXCLUSIVE bound: the cursor is the last score already returned, so an
    // inclusive bound would repeat that row forever on a one-per-page walk.
    const max = opts.cursor === undefined ? '+inf' : `(${opts.cursor}`;
    const ids = await this.guard(() =>
      this.redis.zRange(ownerKey(subject), max, '-inf', {
        BY: 'SCORE',
        REV: true,
        LIMIT: { offset: 0, count: limit },
      }),
    );
    const sessions: SessionRecord[] = [];
    for (const sid of ids) {
      const rec = await this.get(sid);
      // A member whose hash is gone is skipped rather than emitted as a null row: the cascade
      // removes the hash last, so this window is real and must read as "already deleted".
      if (rec) sessions.push(rec);
    }
    // The cursor must come from the last ZSET MEMBER's position, not the last surviving RECORD.
    // `sessions` has the ghosts filtered out, so on a page whose tail member has no hash the last
    // record's createdAt is a HIGHER score than the tail's -- and the next page's exclusive `(score`
    // bound then re-visits the ghost, and every real member between it and the record, forever. Worse,
    // a page that is entirely ghosts leaves `sessions` empty and truncated the walk to null while more
    // pages existed.
    //
    // A full page is the only case that needs a cursor, so this costs one extra round-trip per page and
    // none on the last. `zScore` returning null means the tail was removed between the two calls: fall
    // back to the last surviving record, which is the pre-existing behaviour and no worse than it.
    let nextCursor: number | null = null;
    if (ids.length === limit) {
      const tail = ids[ids.length - 1]!;
      const score = await this.guard(() => this.redis.zScore(ownerKey(subject), tail));
      nextCursor = score ?? sessions.at(-1)?.createdAt ?? null;
    }
    return { sessions, nextCursor };
  }

  /** Step 1 of the cascade, and the flag the credential exchange checks (spec §5.3, §7.3). */
  async tombstone(sid: string): Promise<void> {
    await this.guard(() => this.redis.hSet(sessionKey(sid), { tombstone: '1', state: 'deleting' }));
  }

  /** Replace the session's model (spec §4.3). Limits not given are cleared, never kept stale. */
  async setModel(sid: string, model: string, limits?: ModelLimits): Promise<void> {
    await this.guard(() =>
      this.redis.hSet(sessionKey(sid), {
        model,
        modelLimits: limits ? JSON.stringify(limits) : '',
      }),
    );
  }

  /**
   * Self-reported by the harness (spec §7.4). Written by the BRAIN tier, so it is untrusted,
   * display-only data and is never consulted for authz -- stated here because the tempting later
   * shortcut is to read `owner` from whatever the harness wrote. The allow-list is what makes that
   * impossible rather than merely discouraged: an `owner` field sent by a compromised harness is
   * dropped on write, not stored and then ignored.
   */
  async putRuntime(sid: string, fields: Record<string, string>): Promise<void> {
    const allowed: Record<string, string> = {};
    for (const f of RUNTIME_FIELDS) {
      // A counter is readable but never settable here -- see RUNTIME_COUNTERS. Dropped on write,
      // like a field off the allow-list, rather than stored and then ignored.
      if (RUNTIME_COUNTERS.includes(f)) continue;
      if (fields[f] !== undefined) allowed[f] = fields[f]!;
    }
    if (Object.keys(allowed).length === 0) return;
    await this.guard(() => this.redis.hSet(runtimeKey(sid), allowed));
  }

  /**
   * Count one completed turn (#420). HINCRBY, not a read-modify-write through `putRuntime`: the
   * server does not serialize concurrent turns of one session, so reading the old value here would
   * undercount. See RUNTIME_COUNTERS for why this is the only writer of `turns`.
   */
  async bumpTurns(sid: string): Promise<void> {
    await this.guard(() => this.redis.hIncrBy(runtimeKey(sid), 'turns', 1));
  }

  async getRuntime(sid: string): Promise<Record<string, string>> {
    const h = await this.guard(() => this.redis.hGetAll(runtimeKey(sid)));
    const out: Record<string, string> = {};
    for (const f of RUNTIME_FIELDS) if (h[f] !== undefined) out[f] = h[f]!;
    return out;
  }

  /** Append-only decision log, in a keyspace separate from the model-influenced session log (Z1 §6). */
  async audit(entry: {
    subject: string;
    sessionId?: string;
    /** The sandbox a decision is about (SBX0 §5). */
    sandboxId?: string;
    /** The worker (relay sandbox id) a decision went to: a session's workspace release (#338). */
    worker?: string;
    /** The async turn a decision is about (async fan-out spec §5.1). */
    turnId?: string;
    credential?: string;
    /** The host an egress lookup asked for (SBX0.2b), and the egress host that asked. */
    destination?: string;
    egressHost?: string;
    configRef?: string;
    bytes?: number;
    /** The template a decision is about (template lifecycle spec §4). */
    templateId?: string;
    /**
     * The build a decision is about, and the id (`jti`) of the token it issued: a worker token
     * (self-serve templates §3.2). The jti only, never the token.
     */
    buildId?: string;
    jti?: string;
    /** The subject whose enrollment or admin role a decision changed (enrollment and roles spec §4). */
    member?: string;
    /**
     * The template host whose limits a decision narrowed or cleared (#1210); on a `build_moved`
     * (host failover §6.4), the build's new owner.
     */
    host?: string;
    /** On a `build_moved`: the owner the build moved from, and the ownership epoch it moved to. */
    fromHost?: string;
    ownerEpoch?: number;
    /**
     * On a `build_moved`: `drain` for a draining host's ownership release (plan 4c D5), `move` for
     * an admin's one-build move (plan 5 D7); absent for a crash move. On a `build_move_cleared`:
     * `cancelled`, `moved`, `owner_changed` or `build_gone`.
     */
    cause?: string;
    /** The gating rule ids a policy refusal failed, comma-separated (spec §8.1). */
    rules?: string;
    decision: string;
    /**
     * The error code of a refusal; on a `sandbox_mode_changed` the policy made (a mode no longer
     * allowed, downgraded at a token mint), `mode_not_allowed`.
     */
    reason?: string;
    /**
     * What the worker answered a workspace release (#338): released, kept_busy, unknown_key or
     * unsupported; on a session's, also not_answered or no_worker.
     */
    outcome?: string;
    model?: string;
    fromModel?: string;
    /** A sandbox mode change (lease-mode spec §8.1): the old and new mode, and the new epoch. */
    fromMode?: string;
    toMode?: string;
    modeEpoch?: number;
    /**
     * An egress credential's new scope, `formatScope` form (#1411): selectors are labels the owner
     * chose, not secrets (spec §3.1).
     */
    scope?: string;
    /**
     * On a `template_build_requeued` (host failover plan 5, D2): the replica build whose T.unique
     * clash at registration queued `buildId` once more.
     */
    requeueOf?: string;
  }): Promise<void> {
    await this.guard(() =>
      this.redis.xAdd(
        AUDIT_STREAM,
        '*',
        {
          ts: String(Date.now()),
          subject: entry.subject,
          decision: entry.decision,
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
          ...(entry.sandboxId ? { sandboxId: entry.sandboxId } : {}),
          ...(entry.worker ? { worker: entry.worker } : {}),
          ...(entry.turnId ? { turnId: entry.turnId } : {}),
          // The credential NAME, never its value (spec §7.2).
          ...(entry.credential ? { credential: entry.credential } : {}),
          ...(entry.destination ? { destination: entry.destination } : {}),
          ...(entry.egressHost ? { egressHost: entry.egressHost } : {}),
          ...(entry.configRef ? { configRef: entry.configRef } : {}),
          ...(entry.bytes !== undefined ? { bytes: String(entry.bytes) } : {}),
          ...(entry.templateId ? { templateId: entry.templateId } : {}),
          ...(entry.buildId ? { buildId: entry.buildId } : {}),
          ...(entry.jti ? { jti: entry.jti } : {}),
          ...(entry.member ? { member: entry.member } : {}),
          ...(entry.host ? { host: entry.host } : {}),
          ...(entry.fromHost ? { fromHost: entry.fromHost } : {}),
          ...(entry.ownerEpoch !== undefined ? { ownerEpoch: String(entry.ownerEpoch) } : {}),
          ...(entry.cause ? { cause: entry.cause } : {}),
          ...(entry.rules ? { rules: entry.rules } : {}),
          ...(entry.reason ? { reason: entry.reason } : {}),
          ...(entry.outcome ? { outcome: entry.outcome } : {}),
          ...(entry.model ? { model: entry.model } : {}),
          ...(entry.fromModel ? { fromModel: entry.fromModel } : {}),
          ...(entry.fromMode ? { fromMode: entry.fromMode } : {}),
          ...(entry.toMode ? { toMode: entry.toMode } : {}),
          ...(entry.modeEpoch !== undefined ? { modeEpoch: String(entry.modeEpoch) } : {}),
          ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
          ...(entry.requeueOf ? { requeueOf: entry.requeueOf } : {}),
        },
        { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: AUDIT_MAXLEN } },
      ),
    );
  }

  /**
   * Tombstone → data → index. NEVER the reverse: dropping the index first leaves data present but
   * invisible, which is worse than a visible orphan (spec §7.3). A sweeper reaps what an in-flight
   * turn writes on its way out; its sandbox lease is already released by its own `finally`.
   */
  async cascadeDelete(rec: SessionRecord): Promise<void> {
    await this.tombstone(rec.sessionId);
    await this.guard(() => this.redis.del([...dataKeys(rec.sessionId), runtimeKey(rec.sessionId)]));
    await this.guard(() => this.redis.zRem(ownerKey(rec.owner), rec.sessionId));
    if (rec.sandboxBuildId) {
      const key = buildSessionsKey(rec.sandboxBuildId);
      await this.guard(() => this.redis.zRem(key, rec.sessionId));
    }
    await this.guard(() => this.redis.del([sessionKey(rec.sessionId)]));
  }
}
