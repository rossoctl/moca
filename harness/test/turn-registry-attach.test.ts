import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeKey,
  type AttachCaps,
  attachCaps,
  eventsKey,
  lastKey,
  parseEventId,
  termKey,
  type LoggedFrame,
  TurnRegistry,
  watchKey,
} from '../src/turn-registry.js';
import { until } from './helpers/until.js';

const URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
// timing: renewMs drives the registry's real renewal interval, and the follower's XREAD block
const T = { leaseMs: 300, renewMs: 100, detachedMaxMs: 60_000, logTtlS: 60, maxLen: 1000 };
const redis = createClient({ url: URL });
await redis.connect();
const regs: TurnRegistry[] = [];
const reg = (timings: Partial<typeof T> = {}, attach: Partial<AttachCaps> = {}) => {
  const r = new TurnRegistry({
    url: URL,
    ownerId: `a-${regs.length}`,
    timings: { ...T, ...timings },
    attach,
  });
  regs.push(r);
  return r;
};
const sid = () => `s-${randomUUID()}`;
/**
 * A database no other test file uses, so its blocked readers are the test's own: `CLIENT LIST`
 * names each client's db, and a reader parked in XREAD BLOCK shows flag `b` and cmd `xread`.
 */
const READER_DB_URL = `${URL.replace(/\/\d*$/, '')}/9`;
const blockedReaders = async () =>
  String(await redis.sendCommand(['CLIENT', 'LIST']))
    .split('\n')
    .filter((l) => /\bdb=9\b/.test(l) && /\bcmd=xread\b/.test(l) && /\bflags=\S*b/.test(l)).length;
/** A follower whose XREAD BLOCK outlasts any test: only a frame arriving, an abort or a close ends it. */
const neverTimes = { ...T, renewMs: 3_600_000 };
const done = (sessionId: string) => ({ type: 'done' as const, sessionId, stopReason: 'stop' });
async function collect(gen: AsyncGenerator<LoggedFrame>): Promise<LoggedFrame[]> {
  const out: LoggedFrame[] = [];
  for await (const f of gen) out.push(f);
  return out;
}
const types = (fs: LoggedFrame[]) => fs.map((f) => f.frame.type);

afterEach(async () => {
  await Promise.all(regs.splice(0).map((r) => r.close()));
});
afterAll(async () => {
  await redis.close();
});

describe('attach', () => {
  it('replays a finished turn from the start, turn frame first', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await turn.append({ type: 'text', delta: 'a' });
    await turn.append({ type: 'text', delta: 'b' });
    await turn.end(done(s));
    const got = await collect(reg().attach(s, undefined));
    expect(types(got)).toEqual(['turn', 'text', 'text', 'done']);
    expect(got[0]!.frame).toEqual({ type: 'turn', turnId: turn.turnId, sessionId: s });
    expect(got.every((f) => parseEventId(f.id)?.turnId === turn.turnId)).toBe(true);
  });

  it('resumes after a cursor of the same turn, without repeats', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    const first = await turn.append({ type: 'text', delta: 'a' });
    await turn.append({ type: 'text', delta: 'b' });
    await turn.end(done(s));
    const got = await collect(reg().attach(s, first));
    expect(types(got)).toEqual(['turn', 'text', 'done']);
    expect(got[1]!.frame).toEqual({ type: 'text', delta: 'b' });
  });

  it('foreign or malformed cursor replays from the start', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await turn.append({ type: 'text', delta: 'a' });
    await turn.end(done(s));
    for (const cursor of ['garbage', 'older-turn:1-0', '']) {
      expect(types(await collect(reg().attach(s, cursor)))).toEqual(['turn', 'text', 'done']);
    }
  });

  it('follows a live turn to its terminal and refreshes the watch key', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    const gen = reg().attach(s, undefined);
    const got: LoggedFrame[] = [];
    const reading = (async () => {
      for await (const f of gen) got.push(f);
    })();
    await until(() => expect(got).toHaveLength(1)); // the turn frame
    await until(async () => (await redis.exists(watchKey(s, turn.turnId))) === 1);
    await turn.append({ type: 'text', delta: 'live' });
    await turn.end(done(s));
    await reading;
    expect(types(got)).toEqual(['turn', 'text', 'done']);
  });

  it('marks a replay truncated when the cursor was trimmed away', async () => {
    // A tiny maxLen: MAXLEN ~ trims whole stream nodes (100 entries by default), so 300 appends
    // really drop the oldest ones, the cursor's entry among them.
    const owner = reg({ maxLen: 10 });
    const s = sid();
    const turn = await owner.begin(s);
    const cursor = await turn.append({ type: 'text', delta: 'first' });
    for (let i = 0; i < 300; i++) await turn.append({ type: 'text', delta: String(i) });
    await turn.end(done(s));
    const key = eventsKey(s, turn.turnId);
    const entryId = parseEventId(cursor!)!.entryId;
    expect(await redis.xRange(key, entryId, entryId)).toEqual([]); // really trimmed
    const retained = await redis.xLen(key);
    expect(retained).toBeLessThan(302);
    const got = await collect(reg().attach(s, cursor));
    expect(got[0]!.frame).toMatchObject({ type: 'turn', truncated: true });
    expect(got[0]!.id).toBe(cursor);
    expect(got.at(-1)!.frame).toEqual(done(s));
    expect(got).toHaveLength(retained + 1); // every retained entry, behind the synthesized turn frame
    expect(got.slice(1, -1).every((f) => f.frame.type === 'text')).toBe(true);
  });

  it('writes one synthetic terminal when the owner is gone, under concurrent attaches', async () => {
    const s = sid();
    const turnId = randomUUID();
    // A turn whose owner "crashed": its lease already lapsed, a log with no terminal.
    await redis.set(lastKey(s), turnId);
    await redis.xAdd(eventsKey(s, turnId), '*', {
      f: JSON.stringify({ type: 'turn', turnId, sessionId: s }),
    });
    await redis.xAdd(eventsKey(s, turnId), '*', {
      f: JSON.stringify({ type: 'text', delta: 'half' }),
    });
    const [a, b] = await Promise.all([
      collect(reg().attach(s, undefined)),
      collect(reg().attach(s, undefined)),
    ]);
    for (const got of [a, b]) {
      expect(got.at(-1)!.frame).toMatchObject({
        type: 'error',
        stopReason: 'aborted',
        abortReason: 'owner_lost',
        errorMessage: 'the harness process running this turn stopped',
      });
    }
    const rows = (await redis.xRange(eventsKey(s, turnId), '-', '+')) ?? [];
    expect(rows.filter((r) => JSON.parse(r.message.f).type === 'error')).toHaveLength(1);
  });

  it('throws TurnNotFoundError for a session with no retained turn', async () => {
    await expect(collect(reg().attach(sid(), undefined))).rejects.toMatchObject({
      name: 'TurnNotFoundError',
    });
  });

  it('abort destroys the reader at once', async () => {
    const owner = new TurnRegistry({ url: READER_DB_URL, ownerId: 'o-abort', timings: T });
    regs.push(owner);
    const s = sid();
    await owner.begin(s);
    const slow = new TurnRegistry({ url: READER_DB_URL, ownerId: 'slow', timings: neverTimes });
    regs.push(slow);
    const ac = new AbortController();
    const gen = slow.attach(s, undefined, ac.signal);
    await gen.next(); // the turn frame
    const pending = gen.next();
    await until(async () => (await blockedReaders()) === 1); // parked in XREAD BLOCK
    ac.abort();
    // The block outlasts the test, so only the abort can end it.
    await expect(pending).resolves.toMatchObject({ done: true });
  });

  it('close ends a following attach at once and quietly', async () => {
    const owner = new TurnRegistry({ url: READER_DB_URL, ownerId: 'o-close', timings: T });
    regs.push(owner);
    const s = sid();
    await owner.begin(s);
    const r = new TurnRegistry({ url: READER_DB_URL, ownerId: 'closer', timings: neverTimes });
    regs.push(r);
    const gen = r.attach(s, undefined);
    await gen.next(); // the turn frame
    const pending = gen.next();
    await until(async () => (await blockedReaders()) === 1); // parked in XREAD BLOCK
    await r.close();
    // At once, not when the block times out: it outlasts the test.
    await expect(pending).resolves.toMatchObject({ done: true });
  });
  it('a cursor at the terminal ends at once with only the turn frame', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await turn.append({ type: 'text', delta: 'a' });
    const { id } = await turn.end(done(s));
    // At once, not after a block: one would outlast the test.
    const got = await collect(reg(neverTimes).attach(s, id!));
    expect(types(got)).toEqual(['turn']);
    // Marked ended: the client knows nothing more is coming, rather than reading a truncation.
    expect(got[0]!.frame).toEqual({ type: 'turn', turnId: turn.turnId, sessionId: s, ended: true });
  });

  it('a replay from the start does not mark the turn frame ended', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await turn.end(done(s));
    const got = await collect(reg().attach(s, undefined));
    expect(got[0]!.frame).not.toHaveProperty('ended');
  });

  it('a stalled owner ending after an attach wrote owner_lost adds no second terminal', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await turn.append({ type: 'text', delta: 'half' });
    // The owner's lease is gone from Redis (it stalled past the TTL) while it still runs.
    await redis.del(activeKey(s));
    const got = await collect(reg().attach(s, undefined));
    expect(got.at(-1)!.frame).toMatchObject({ type: 'error', abortReason: 'owner_lost' });
    const end = await turn.end(done(s));
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    const terminals = rows.filter((r) => ['done', 'error'].includes(JSON.parse(r.message.f).type));
    expect(terminals).toHaveLength(1);
    // end() reports the terminal actually logged, under its own id, not the caller's `done`.
    expect(end.id).toBe(got.at(-1)!.id);
    expect(end.frame).toEqual(got.at(-1)!.frame);
  });

  it('a stalled owner ending after owner_lost extends the marker as long as the log', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await redis.del(activeKey(s));
    await collect(reg().attach(s, undefined)); // owner_lost: marker and log until now+ttl
    // As if half the TTL had passed for the marker: END refreshes the log's TTL, and must the marker's.
    await redis.expire(termKey(s, turn.turnId), 30);
    await turn.end(done(s));
    const term = await redis.pTTL(termKey(s, turn.turnId));
    const log = await redis.pTTL(eventsKey(s, turn.turnId));
    expect(log).toBeGreaterThan(30_000);
    expect(term).toBeGreaterThanOrEqual(log - 1000);
  });

  it('after the first marker TTL would have passed, an attach writes no second owner_lost', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await redis.del(activeKey(s));
    await collect(reg().attach(s, undefined)); // t0: owner_lost, marker and log until t0+60 s
    const keys = [termKey(s, turn.turnId), eventsKey(s, turn.turnId)];
    // Redis ages a key by its TTL alone: lowering it stands for the time passing.
    const age = async (ms: number) => {
      for (const k of keys) {
        const left = (await redis.pTTL(k)) - ms;
        if (left > 0) await redis.pExpire(k, left);
        else await redis.del(k); // past its TTL: gone, as Redis would have it
      }
    };
    await age(30_000); // t1 = t0+30 s
    await turn.end(done(s)); // log (and now marker) until t1+60 s
    await age(30_000); // t0+60 s: past the marker's original TTL, inside its refreshed one
    const before = await redis.xLen(eventsKey(s, turn.turnId));
    expect(before).toBeGreaterThan(0);
    const got = await collect(reg().attach(s, undefined));
    expect(got.at(-1)!.frame).toMatchObject({ abortReason: 'owner_lost' });
    expect(await redis.xLen(eventsKey(s, turn.turnId))).toBe(before);
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    expect(rows.filter((r) => JSON.parse(r.message.f).type === 'error')).toHaveLength(1);
  });

  it('an owner whose lease lapsed and was replaced by owner_lost cannot append after it', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    await turn.append({ type: 'text', delta: 'half' });
    // The owner lost Redis past its lease; an attach seals the log with owner_lost.
    await redis.del(activeKey(s));
    const got = await collect(reg().attach(s, undefined));
    expect(got.at(-1)!.frame).toMatchObject({ abortReason: 'owner_lost' });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Its queued writes land on reconnect: refused, with no lease and, below, even with one.
      expect(await turn.append({ type: 'text', delta: 'queued' })).toBeUndefined();
      await redis.set(activeKey(s), JSON.stringify({ turnId: turn.turnId }), { PX: 5000 });
      expect(await turn.append({ type: 'text', delta: 'queued' })).toBeUndefined();
    } finally {
      quiet.mockRestore();
    }
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    expect(JSON.parse(rows.at(-1)!.message.f)).toMatchObject({ abortReason: 'owner_lost' });
    await turn.end(done(s));
  });

  it('a cursor past the tail of a running turn still follows it', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    const gen = reg().attach(s, `${turn.turnId}:99999999999999-0`);
    const got: LoggedFrame[] = [];
    const reading = (async () => {
      for await (const f of gen) got.push(f);
    })();
    await until(() => expect(got).toHaveLength(1));
    await turn.append({ type: 'text', delta: 'live' });
    await turn.end(done(s));
    await reading;
    expect(types(got)).toEqual(['turn', 'text', 'done']);
  });

  it('the turn frame carries a same-turn cursor as its id', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    const first = await turn.append({ type: 'text', delta: 'a' });
    await turn.append({ type: 'text', delta: 'b' });
    await turn.end(done(s));
    const got = await collect(reg().attach(s, first));
    expect(got[0]!.id).toBe(first);
    const trimmed = await collect(reg().attach(s, `${turn.turnId}:0-1`));
    expect(trimmed[0]!.id).toBe(`${turn.turnId}:0-1`);
  });
});

/**
 * The attach-reader caps (#478). Each attach holds its own Redis connection, so an authenticated
 * client opening streams in a loop could push Redis toward `maxclients` and starve the sessions,
 * leases and control plane that share it.
 */
describe('attach caps', () => {
  /** An attach following a live turn: resolved once its turn frame arrived, so the slot is held. */
  async function follow(r: TurnRegistry, s: string) {
    const gen = r.attach(s, undefined);
    const got: LoggedFrame[] = [];
    const reading = (async () => {
      for await (const f of gen) got.push(f);
    })();
    await until(() => expect(got).toHaveLength(1));
    return { got, reading };
  }

  it('refuses the attach past the process cap, and admits one again when a stream ends', async () => {
    const owner = reg();
    const [a, b, c] = [sid(), sid(), sid()];
    const turns = await Promise.all([owner.begin(a), owner.begin(b), owner.begin(c)]);
    const follower = reg({}, { perProcess: 2 });
    const first = await follow(follower, a);
    const second = await follow(follower, b);
    expect(follower.attachReaders()).toBe(2);
    await expect(follower.attach(c, undefined).next()).rejects.toMatchObject({
      name: 'AttachLimitError',
      scope: 'process',
      max: 2,
    });
    expect(follower.attachReaders()).toBe(2); // the refused attach took nothing
    await turns[0]!.end(done(a));
    await first.reading;
    expect(follower.attachReaders()).toBe(1);
    const third = await follow(follower, c); // the freed slot is reusable
    expect(follower.attachReaders()).toBe(2);
    await Promise.all([turns[1]!.end(done(b)), turns[2]!.end(done(c))]);
    await Promise.all([second.reading, third.reading]);
    expect(follower.attachReaders()).toBe(0);
  });

  it('caps one session on its own, leaving the rest of the process budget free', async () => {
    const owner = reg();
    const [a, b] = [sid(), sid()];
    const turns = await Promise.all([owner.begin(a), owner.begin(b)]);
    const follower = reg({}, { perProcess: 8, perSession: 1 });
    const held = await follow(follower, a);
    await expect(follower.attach(a, undefined).next()).rejects.toMatchObject({
      name: 'AttachLimitError',
      scope: 'session',
      max: 1,
    });
    // Another session still attaches: one session cannot spend the whole process budget.
    const other = await follow(follower, b);
    expect(follower.attachReaders()).toBe(2);
    await Promise.all([turns[0]!.end(done(a)), turns[1]!.end(done(b))]);
    await Promise.all([held.reading, other.reading]);
    // ...and the session's own slot came back, so its next attach is not refused for ever.
    expect(follower.attachReaders()).toBe(0);
    expect(types(await collect(follower.attach(a, undefined)))).toEqual(['turn', 'done']);
  });

  it('readers return to zero after a stream aborts, and after close()', async () => {
    const owner = reg();
    const s = sid();
    await owner.begin(s);
    const follower = reg(neverTimes, { perProcess: 1 }); // only the abort ends its read
    const ac = new AbortController();
    const gen = follower.attach(s, undefined, ac.signal);
    await gen.next();
    const pending = gen.next(); // blocked in XREAD
    ac.abort();
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(follower.attachReaders()).toBe(0);
    // Not merely decremented: the slot is usable again, which the cap of 1 proves.
    const closing = reg(neverTimes, { perProcess: 1 }); // only the close ends its read
    const g2 = closing.attach(s, undefined);
    await g2.next();
    const p2 = g2.next();
    await closing.close();
    await expect(p2).resolves.toMatchObject({ done: true });
    expect(closing.attachReaders()).toBe(0);
  });

  it('reads the caps from the environment, and falls back on a bad value', async () => {
    expect(attachCaps({})).toEqual({ perProcess: 32, perSession: 4 });
    expect(attachCaps({ SH_TURN_ATTACH_MAX: '2', SH_TURN_ATTACH_MAX_PER_SESSION: '1' })).toEqual({
      perProcess: 2,
      perSession: 1,
    });
    // Blank (compose's passthrough), zero and junk all mean the default: a cap of 0 would refuse
    // every attach, which is a worse failure than an uncapped one.
    for (const bad of ['', '0', '-1', 'many', '1.5']) {
      expect(attachCaps({ SH_TURN_ATTACH_MAX: bad }).perProcess).toBe(32);
    }
  });
});
