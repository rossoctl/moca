import { randomUUID } from 'node:crypto';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  abortMessage,
  activeKey,
  ActiveTurn,
  compareEntryIds,
  eventId,
  eventsKey,
  lastKey,
  parseEventId,
  termKey,
  turnRegistryTimings,
  TurnRegistry,
  type TurnRegistryTimings,
  watchKey,
  withTimeout,
  BEGIN_LUA,
  CANCEL_SKEW_MS,
} from '../src/turn-registry.js';
import type { TurnStreamFrame } from '../src/turn-stream.js';
import { nextTurn, until } from '@moca/test-utils';

const URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
// timing: renewMs drives the registry's real renewal interval, whose ticks the waits below count
const T = { leaseMs: 300, renewMs: 100, detachedMaxMs: 400, logTtlS: 60, maxLen: 1000 };
const redis = createClient({ url: URL });
await redis.connect();
const regs: TurnRegistry[] = [];
const reg = (timings = T) => {
  const r = new TurnRegistry({ url: URL, ownerId: `test-${regs.length}`, timings });
  regs.push(r);
  return r;
};
const sid = () => `s-${randomUUID()}`;
/** How many of `r`'s calls to `method` have settled, counted as each one does. */
function settled(r: TurnRegistry, method: 'renew' | 'watching'): () => number {
  let n = 0;
  const real = (r[method] as (...a: unknown[]) => Promise<unknown>).bind(r);
  vi.spyOn(r, method).mockImplementation((async (...a: unknown[]) => {
    try {
      return await real(...a);
    } finally {
      n++;
    }
  }) as never);
  return () => n;
}
const done = (sessionId: string) => ({ type: 'done' as const, sessionId, stopReason: 'stop' });
const aborted = (sessionId: string) => ({
  type: 'error' as const,
  sessionId,
  stopReason: 'aborted',
});

afterEach(async () => {
  await Promise.all(regs.splice(0).map((r) => r.close()));
});
afterAll(async () => {
  await redis.close();
});

describe('helpers', () => {
  it('pins the wire names', () => {
    expect(activeKey('s')).toBe('sh:turn:s:active');
    expect(lastKey('s')).toBe('sh:turn:s:last');
    expect(eventsKey('s', 't')).toBe('sh:turn:s:t:events');
    expect(watchKey('s', 't')).toBe('sh:turn:s:t:watch');
    expect(termKey('s', 't')).toBe('sh:turn:s:t:term');
  });
  it('builds and parses event ids', () => {
    expect(eventId('t1', '5-0')).toBe('t1:5-0');
    expect(parseEventId('t1:5-0')).toEqual({ turnId: 't1', entryId: '5-0' });
    expect(parseEventId('garbage')).toBeUndefined();
    expect(parseEventId('t1:5')).toBeUndefined();
  });
  it('compares entry ids numerically', () => {
    expect(compareEntryIds('9-0', '10-0')).toBeLessThan(0);
    expect(compareEntryIds('10-2', '10-10')).toBeLessThan(0);
    expect(compareEntryIds('10-0', '10-0')).toBe(0);
  });
  it('reads timings, ignoring junk', () => {
    expect(turnRegistryTimings({})).toEqual({
      leaseMs: 30_000,
      renewMs: 10_000,
      detachedMaxMs: 1_800_000,
      logTtlS: 86_400,
      maxLen: 100_000,
    });
    expect(
      turnRegistryTimings({ SH_TURN_DETACHED_MAX_S: '60', SH_TURN_LOG_TTL_S: 'x' }),
    ).toMatchObject({ detachedMaxMs: 60_000, logTtlS: 86_400 });
  });
  it('words the unwatched message in minutes or seconds', () => {
    expect(abortMessage('unwatched', turnRegistryTimings({}))).toBe('turn unwatched for 30 min');
    expect(abortMessage('unwatched', { ...T, detachedMaxMs: 400 })).toBe(
      'turn unwatched for 0.4 s',
    );
  });
});

describe('begin / append / end', () => {
  it('logs the turn frame first, then frames, then the terminal; releases the lease', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    expect(turn.start.frame).toEqual({ type: 'turn', turnId: turn.turnId, sessionId: s });
    expect(parseEventId(turn.start.id)?.turnId).toBe(turn.turnId);
    const id = await turn.append({ type: 'text', delta: 'hi' });
    expect(parseEventId(id!)?.turnId).toBe(turn.turnId);
    const end = await turn.end(done(s));
    expect(end.frame).toEqual(done(s));
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    expect(rows.map((x) => JSON.parse(x.message.f).type)).toEqual(['turn', 'text', 'done']);
    expect(await redis.get(activeKey(s))).toBeNull();
    expect(await redis.get(lastKey(s))).toBe(turn.turnId);
    expect(await redis.ttl(eventsKey(s, turn.turnId))).toBeGreaterThan(0);
    expect(await redis.ttl(lastKey(s))).toBeGreaterThan(0);
    // The terminal marker fences later writes, and lives exactly as long as the log.
    expect(await redis.get(termKey(s, turn.turnId))).toBe(parseEventId(end.id!)?.entryId);
    expect(await redis.ttl(termKey(s, turn.turnId))).toBeGreaterThan(0);
  });

  it('a marker whose entry is gone yields the caller frame with no id', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    await redis.set(termKey(s, turn.turnId), '1-1', { EX: 60 }); // names an entry not in the log
    const end = await turn.end(done(s));
    expect(end.id).toBeUndefined();
    expect(end.frame).toEqual(done(s));
  });

  it('refuses an append once the lease names another turn', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await redis.set(activeKey(s), JSON.stringify({ turnId: 'someone-else' }), { PX: 5000 });
      expect(await turn.append({ type: 'text', delta: 'late' })).toBeUndefined();
    } finally {
      quiet.mockRestore();
    }
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    expect(rows.map((x) => JSON.parse(x.message.f).type)).toEqual(['turn']);
    await turn.end(aborted(s));
  });

  it('starts the lease clock before BEGIN, not when the turn object is built', async () => {
    let clock = 1_000_000;
    const r = new TurnRegistry({ url: URL, ownerId: 'clock', timings: T, now: () => clock });
    regs.push(r);
    const inner = r as unknown as { client: RedisClientType };
    const real = inner.client.eval.bind(inner.client);
    // Redis stalls 15 s inside BEGIN: the lease was set at some instant after the pre-BEGIN clock.
    const spy = vi.spyOn(inner.client, 'eval').mockImplementation((async (
      ...a: Parameters<typeof real>
    ) => {
      const v = await real(...a);
      if (a[0] === BEGIN_LUA) clock += 15_000;
      return v;
    }) as typeof real);
    const s = sid();
    const turn = await r.begin(s);
    expect((turn as unknown as { lastRenewOk: number }).lastRenewOk).toBe(1_000_000);
    spy.mockRestore();
    await turn.end(done(s));
  });

  it('begin is one atomic step: the log has its TTL even if a later EXPIRE would fail', async () => {
    const r = reg();
    const inner = r as unknown as { client: RedisClientType };
    const spy = vi.spyOn(inner.client, 'expire').mockRejectedValue(new Error('boom'));
    const s = sid();
    const turn = await r.begin(s);
    spy.mockRestore();
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    expect(rows.map((x) => JSON.parse(x.message.f).type)).toEqual(['turn']);
    expect(rows[0]!.id).toBe(parseEventId(turn.start.id)?.entryId);
    expect(await redis.ttl(eventsKey(s, turn.turnId))).toBeGreaterThan(0);
    await turn.end(done(s));
  });

  it('refuses a second turn of the same session, naming the running one', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    await expect(r.begin(s)).rejects.toMatchObject({
      name: 'TurnInProgressError',
      turnId: turn.turnId,
    });
    expect(await r.peek(s)).toBe(turn.turnId);
    await turn.end(done(s));
    expect(await r.peek(s)).toBeNull();
  });

  it('keeps the lease alive past its TTL while the turn runs', async () => {
    const r = reg();
    const renews = settled(r, 'renew');
    const s = sid();
    const turn = await r.begin(s);
    // Renewals spanning more than leaseMs: the lease, and the turn's own deadline, outlive it.
    const n = renews();
    await until(() => renews() >= n + Math.ceil(T.leaseMs / T.renewMs) + 1);
    expect(await r.peek(s)).toBe(turn.turnId);
    expect(await redis.pTTL(activeKey(s))).toBeGreaterThan(0);
    expect(turn.signal.aborted).toBe(false);
    await turn.end(done(s));
  });

  it('a renewal puts the lease TTL back up', async () => {
    // A lease long enough that only a renewal can move its TTL back up.
    const r = reg({ ...T, leaseMs: 3_600_000 });
    const renews = settled(r, 'renew');
    const s = sid();
    const turn = await r.begin(s);
    await redis.pExpire(activeKey(s), 1_800_000); // half its TTL run down
    // Two renewals on: one in flight as the TTL was run down could have read it before.
    const n = renews();
    await until(() => renews() >= n + 2);
    expect(await redis.pTTL(activeKey(s))).toBeGreaterThan(1_800_000);
    expect(await r.peek(s)).toBe(turn.turnId);
    await turn.end(done(s));
  });

  it('gives both keys a retention TTL while the turn runs, so a crashed owner leaks nothing', async () => {
    const r = reg();
    const renews = settled(r, 'renew');
    const s = sid();
    const turn = await r.begin(s);
    expect(await redis.ttl(lastKey(s))).toBeGreaterThan(0);
    expect(await redis.ttl(eventsKey(s, turn.turnId))).toBeGreaterThan(0);
    await turn.append({ type: 'text', delta: 'hi' });
    // Run both clocks down, then let a renewal pass: it must have put them back to logTtlS.
    await redis.expire(lastKey(s), 30);
    await redis.expire(eventsKey(s, turn.turnId), 30);
    // Two renewals on: one in flight as the clocks were run down could have read them before.
    const n = renews();
    await until(() => renews() >= n + 2);
    expect(await redis.ttl(lastKey(s))).toBeGreaterThan(30);
    expect(await redis.ttl(eventsKey(s, turn.turnId))).toBeGreaterThan(30);
    await turn.end(done(s));
  });

  it('reports a Redis it cannot reach as unavailable', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = new TurnRegistry({
        url: 'redis://127.0.0.1:1',
        ownerId: 'x',
        timings: T,
        maxReconnectAttempts: 2,
      });
      regs.push(r);
      await expect(r.begin(sid())).rejects.toMatchObject({
        name: 'TurnRegistryUnavailableError',
      });
    } finally {
      quiet.mockRestore();
    }
  });

  it('re-arms a client and a cancel subscriber that node-redis closed for good', async () => {
    const r = reg();
    const other = reg();
    const s1 = sid();
    await (await r.begin(s1)).end(done(s1));
    // What node-redis leaves behind past its reconnect bound: both clients closed, isOpen false.
    const inner = r as unknown as { client: RedisClientType; subClient: RedisClientType };
    const deadSub = inner.subClient;
    deadSub.destroy();
    inner.client.destroy();
    const s2 = sid();
    const turn = await r.begin(s2);
    expect(await r.peek(s2)).toBe(turn.turnId);
    expect(inner.subClient).not.toBe(deadSub);
    expect(inner.subClient.isOpen).toBe(true);
    await other.cancel(s2, turn.turnId);
    await until(() => turn.abortReason === 'cancelled');
    await turn.end(aborted(s2));
  });

  // Slower clocks than T: the deadline timer aborts leaseMs - renewMs after the last good renew, so
  // the headroom below the leaseMs bound is renewMs -- 200 ms here rather than 100 -- of event-loop
  // lag. The exact instant is pinned with fake timers under 'lease deadline' below.
  // timing: real renewal ticks, and a real-clock bound on the abort (see above)
  const L = { ...T, leaseMs: 600, renewMs: 200 };
  let stall = false;
  let renewalsOk = 0;
  afterEach(() => {
    stall = false;
    renewalsOk = 0;
    vi.restoreAllMocks();
  });
  /**
   * The start time of the last renew that succeeded (or of begin, before any): the lease was
   * extended at some instant after it, so it cannot lapse before it + leaseMs. `stall` makes every
   * later renew hang, as against a blackholed Redis.
   */
  function trackRenewals(r: TurnRegistry): () => number {
    let lastOk = Date.now();
    const real = r.renew.bind(r);
    vi.spyOn(r, 'renew').mockImplementation(async (...a) => {
      if (stall) return new Promise(() => {});
      const at = Date.now();
      const v = await real(...a);
      lastOk = at;
      renewalsOk++;
      return v;
    });
    return () => lastOk;
  }

  it('aborts with lease_lost before the lease can lapse when renewals fail', async () => {
    const r = reg(L);
    const s = sid();
    const lastOk = trackRenewals(r);
    const turn = await r.begin(s);
    let abortedAt = 0;
    turn.signal.addEventListener('abort', () => (abortedAt = Date.now()));
    await until(() => renewalsOk >= 2); // let renewals land, so the bound is not merely begin's
    // A hash where the lease string was: RENEW_LUA's GET fails WRONGTYPE from here on.
    await redis.multi().del(activeKey(s)).hSet(activeKey(s), 'x', '1').exec(); // never absent
    await until(() => turn.abortReason === 'lease_lost');
    // The lease lapses leaseMs after the last renew that landed; the abort must come before that.
    expect(renewalsOk).toBeGreaterThan(0);
    // timing: the lease lapses on Redis's clock; the abort must come before, with renewMs of headroom
    expect(abortedAt - lastOk()).toBeLessThan(L.leaseMs);
    await redis.del(activeKey(s)); // let END's GET succeed
    await turn.end(aborted(s));
  });

  it('aborts with lease_lost before the lease can lapse when a renew never settles', async () => {
    const r = reg(L);
    const s = sid();
    const lastOk = trackRenewals(r);
    const turn = await r.begin(s);
    let abortedAt = 0;
    turn.signal.addEventListener('abort', () => (abortedAt = Date.now()));
    await until(() => renewalsOk >= 2);
    // A blackholed Redis: the socket stays open, the eval never answers, its catch never runs.
    stall = true;
    await until(() => turn.abortReason === 'lease_lost');
    expect(renewalsOk).toBeGreaterThan(0);
    // timing: the lease lapses on Redis's clock; the abort must come before, with renewMs of headroom
    expect(abortedAt - lastOk()).toBeLessThan(L.leaseMs);
    await turn.end(aborted(s));
  });
});

// The lease deadline with no Redis and no real clock: a stub registry and fake timers, so where the
// abort lands is exact rather than a race against the scheduler (#801).
describe('lease deadline', () => {
  const P = turnRegistryTimings({}); // 30 s lease, 10 s renew: the deadline sits on a tick
  type Lease = { cancelRequested?: boolean } | null;
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * An ActiveTurn over a stub registry whose lease clock was read at t = 0. `renew` answers each
   * call from `renews` in order, then hangs (a blackholed Redis); `lag` is how far the registry's
   * clock reads behind the timer's when asked.
   */
  function stubTurn(timings: TurnRegistryTimings, renews: Array<() => Promise<Lease>>) {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(0);
    const clock = { lag: 0 };
    let calls = 0;
    const stub = {
      timings,
      now: () => Date.now() - clock.lag, // timing: Date is faked in this describe, set to 0 above
      renew: vi.fn(() => (renews[calls++] ?? (() => new Promise<Lease>(() => {})))()),
      watching: vi.fn(async () => true),
      forget: vi.fn(),
      endTurn: vi.fn(async (_s: string, _t: string, frame: TurnStreamFrame) => ({
        entryId: '1-0',
        frame,
      })),
    };
    const turn = new ActiveTurn(
      stub as unknown as TurnRegistry,
      's',
      't',
      { id: 't:0-1', frame: { type: 'turn', turnId: 't', sessionId: 's' } },
      0,
    );
    const aborts: number[] = [];
    turn.signal.addEventListener('abort', () => aborts.push(Date.now()));
    return { turn, stub, clock, aborts };
  }

  it('aborts a turn whose renew hangs at the deadline, even when the clock reads a tick short', async () => {
    const { turn, clock, aborts } = stubTurn(P, [
      async () => {
        return {}; // the tick at 10 s lands: the lease now lapses at 40 s, the deadline is 30 s
      },
      () => {
        clock.lag = 1; // from here the clock reads 1 ms behind the timers, as Date.now can
        return new Promise<Lease>(() => {});
      },
    ]);
    await vi.advanceTimersByTimeAsync(10_000 + P.leaseMs);
    // Judged only on a tick, the 30 s tick reads 19 999 ms since the renew and lets it pass; the
    // next comes at 40 s, when the lease has already lapsed in Redis.
    expect(turn.abortReason).toBe('lease_lost');
    expect(aborts).toEqual([10_000 + P.leaseMs - P.renewMs]);
    await turn.end(aborted('s'));
  });

  it('aborts at the deadline, not at the next tick, when the deadline falls between ticks', async () => {
    // timing: fake timers
    const T25 = { ...P, leaseMs: 25_000 }; // deadline 15 s after a renew; ticks every 10 s
    const { turn, aborts } = stubTurn(T25, [async () => ({})]);
    await vi.advanceTimersByTimeAsync(10_000 + T25.leaseMs);
    expect(turn.abortReason).toBe('lease_lost');
    expect(aborts).toEqual([10_000 + T25.leaseMs - T25.renewMs]);
    await turn.end(aborted('s'));
  });

  it('a renew that lands moves the deadline', async () => {
    const ok = Array.from({ length: 10 }, () => async () => ({}) as Lease);
    const { turn, stub, aborts } = stubTurn(P, ok);
    await vi.advanceTimersByTimeAsync(100_000); // ten renews, each in time
    expect(stub.renew).toHaveBeenCalledTimes(10);
    expect(aborts).toEqual([]);
    // The 11th hangs: the abort lands one deadline after the 10th renew began.
    await vi.advanceTimersByTimeAsync(P.leaseMs);
    expect(aborts).toEqual([100_000 + P.leaseMs - P.renewMs]);
    await turn.end(aborted('s'));
  });

  it('a renew that settles after the deadline fired neither aborts again nor rearms', async () => {
    let land!: (v: Lease) => void;
    const { turn, aborts } = stubTurn(P, [() => new Promise<Lease>((r) => (land = r))]);
    // The renew from the 10 s tick is still out at the deadline (20 s after the pre-BEGIN clock).
    await vi.advanceTimersByTimeAsync(P.leaseMs - P.renewMs);
    expect(aborts).toEqual([P.leaseMs - P.renewMs]);
    land({ cancelRequested: true }); // it lands now, carrying a cancel
    await vi.advanceTimersByTimeAsync(0);
    expect(turn.abortReason).toBe('lease_lost'); // the first reason stands
    expect(aborts).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1); // only the renew interval, no rearmed deadline
    const { frame } = await turn.end(aborted('s'));
    expect(frame).toMatchObject({ abortReason: 'lease_lost' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a renew that lands just before the deadline rearms it', async () => {
    let land!: (v: Lease) => void;
    const { turn, aborts } = stubTurn(P, [() => new Promise<Lease>((r) => (land = r))]);
    await vi.advanceTimersByTimeAsync(P.leaseMs - P.renewMs - 1);
    land({}); // began at 10 s: the deadline moves to 30 s
    await vi.advanceTimersByTimeAsync(1);
    expect(aborts).toEqual([]);
    await vi.advanceTimersByTimeAsync(P.renewMs);
    expect(aborts).toEqual([10_000 + P.leaseMs - P.renewMs]);
    await turn.end(aborted('s'));
  });

  it('leaves no timer behind once the turn ends, is stopped, or is aborted for another reason', async () => {
    const a = stubTurn(P, []);
    await a.turn.end(done('s'));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(P.leaseMs * 2);
    expect(a.aborts).toEqual([]);

    const b = stubTurn(P, []);
    b.turn.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(P.leaseMs * 2);
    expect(b.aborts).toEqual([]);

    const c = stubTurn(P, []);
    c.turn.abort('cancelled');
    expect(vi.getTimerCount()).toBe(1); // the renew interval runs until end
    await vi.advanceTimersByTimeAsync(P.leaseMs * 2);
    expect(c.turn.abortReason).toBe('cancelled');
    expect(c.aborts).toHaveLength(1);
    await c.turn.end(aborted('s'));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('cancel', () => {
  it('aborts the owner through Pub/Sub, from another registry, and marks the terminal', async () => {
    const owner = reg();
    const other = reg();
    const s = sid();
    const turn = await owner.begin(s);
    expect(await other.cancel(s, turn.turnId)).toEqual({
      turnId: turn.turnId,
      outcome: 'requested',
    });
    await until(() => turn.signal.aborted);
    expect(turn.abortReason).toBe('cancelled');
    const end = await turn.end(aborted(s));
    expect(end.frame).toMatchObject({ abortReason: 'cancelled', errorMessage: 'cancelled' });
  });

  it('the lease flag cancels without Pub/Sub', async () => {
    const owner = reg();
    const s = sid();
    const turn = await owner.begin(s);
    // Set the flag directly, publishing nothing: the renewal must find it.
    const lease = JSON.parse((await redis.get(activeKey(s)))!);
    await redis.set(activeKey(s), JSON.stringify({ ...lease, cancelRequested: true }), {
      KEEPTTL: true,
    });
    await until(() => turn.abortReason === 'cancelled');
    await turn.end(aborted(s));
  });

  it('refuses a cancel naming another turn, and no-ops on an ended turn', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    await expect(r.cancel(s, 'not-this-one')).rejects.toMatchObject({
      name: 'TurnMismatchError',
      turnId: turn.turnId,
    });
    await turn.end(done(s));
    expect(await r.cancel(s, turn.turnId)).toEqual({ turnId: turn.turnId, outcome: 'ended' });
    await expect(r.cancel(sid())).rejects.toMatchObject({ name: 'TurnNotFoundError' });
  });
});

describe('cancel fenced by its receipt time (§6.4)', () => {
  const startedAt = async (s: string) =>
    (JSON.parse((await redis.get(activeKey(s)))!) as { startedAt: number }).startedAt;

  it('a turnId-less cancel received before the turn began (past the skew) cancels nothing', async () => {
    const r = reg();
    const renews = settled(r, 'renew');
    const s = sid();
    const turn = await r.begin(s);
    const issuedAt = (await startedAt(s)) - CANCEL_SKEW_MS - 1;
    // Falls through to the no-lease branch: `last` already names the running turn.
    expect(await r.cancel(s, undefined, { issuedAt })).toEqual({
      turnId: turn.turnId,
      outcome: 'ended',
    });
    expect(JSON.parse((await redis.get(activeKey(s)))!).cancelRequested).toBe(false);
    // Nothing was published, so a renewal is the only way a cancel could reach the turn: past two,
    // and the turn's handling of the second, it would have.
    const n = renews();
    await until(() => renews() >= n + 2);
    await nextTurn();
    expect(turn.signal.aborted).toBe(false);
    await turn.end(done(s));
  });

  it('a turnId-less cancel received at or after the turn began still cancels it', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    expect(await r.cancel(s, undefined, { issuedAt: await startedAt(s) })).toEqual({
      turnId: turn.turnId,
      outcome: 'requested',
    });
    await until(() => turn.abortReason === 'cancelled');
    await turn.end(aborted(s));
  });

  it('a turnId-less cancel at exactly the skew boundary still cancels (the check is strict)', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    const issuedAt = (await startedAt(s)) - CANCEL_SKEW_MS;
    expect(await r.cancel(s, undefined, { issuedAt })).toEqual({
      turnId: turn.turnId,
      outcome: 'requested',
    });
    await until(() => turn.abortReason === 'cancelled');
    await turn.end(aborted(s));
  });

  it('a conditional cancel ignores issuedAt: its turnId fences it', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    const issuedAt = (await startedAt(s)) - CANCEL_SKEW_MS - 60_000;
    expect(await r.cancel(s, turn.turnId, { issuedAt })).toEqual({
      turnId: turn.turnId,
      outcome: 'requested',
    });
    await until(() => turn.abortReason === 'cancelled');
    await turn.end(aborted(s));
  });
});

describe('watching', () => {
  // The unwatched clock is the registry's own `now`, read on each renewal: a test clock moves it.
  const clocked = () => {
    const clock = { t: 1_000_000 };
    const r = new TurnRegistry({
      url: URL,
      ownerId: 'watching',
      timings: { ...T, leaseMs: 3_600_000 }, // no lease deadline in play while the clock jumps
      now: () => clock.t,
    });
    regs.push(r);
    return { r, clock, checks: settled(r, 'watching') };
  };

  it('aborts a turn nobody watches after detachedMaxMs', async () => {
    const { r, clock, checks } = clocked();
    const s = sid();
    const turn = await r.begin(s);
    turn.watched(false);
    await until(() => checks() >= 1); // unwatched since now
    await nextTurn(); // the check's verdict is in
    expect(turn.signal.aborted).toBe(false); // not before detachedMaxMs has passed
    clock.t += T.detachedMaxMs;
    await until(() => turn.abortReason === 'unwatched');
    const end = await turn.end(aborted(s));
    expect(end.frame).toMatchObject({ abortReason: 'unwatched' });
  });

  it('a watch key keeps an unwatched owner alive', async () => {
    const { r, clock, checks } = clocked();
    const s = sid();
    const turn = await r.begin(s);
    await redis.set(watchKey(s, turn.turnId), '1', { PX: 60_000 });
    turn.watched(false);
    const n = checks();
    await until(() => checks() > n);
    clock.t += T.detachedMaxMs * 2; // long past the bound: only the watch key holds the abort off
    // The abort is decided as each check settles: two more, then the turn has judged the second.
    const m = checks();
    await until(() => checks() >= m + 2);
    await nextTurn();
    expect(turn.signal.aborted).toBe(false);
    await turn.end(done(s));
  });

  it('aborts with lease_lost when another turn holds the lease', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    await redis.set(activeKey(s), JSON.stringify({ turnId: 'someone-else' }), { PX: 5000 });
    await until(() => turn.abortReason === 'lease_lost');
    await turn.end(aborted(s));
    expect(JSON.parse((await redis.get(activeKey(s)))!).turnId).toBe('someone-else');
  });
});

describe('abortAll', () => {
  it('aborts every live turn with the reason and waits for their ends', async () => {
    const r = reg();
    const s = sid();
    const turn = await r.begin(s);
    turn.signal.addEventListener('abort', () => void turn.end(aborted(s)));
    await r.abortAll('restarting', 1000);
    expect(turn.abortReason).toBe('restarting');
    const rows = (await redis.xRange(eventsKey(s, turn.turnId), '-', '+')) ?? [];
    expect(JSON.parse(rows.at(-1)!.message.f)).toMatchObject({
      abortReason: 'restarting',
      errorMessage: 'harness restarting',
    });
  });
});

describe('bounded calls', () => {
  it('withTimeout passes a settled value through and turns a hang into unavailable', async () => {
    expect(await withTimeout(Promise.resolve(7), 50)).toBe(7);
    await expect(withTimeout(Promise.reject(new Error('x')), 50)).rejects.toThrow('x');
    const armed = vi.spyOn(globalThis, 'setTimeout');
    onTestFinished(() => armed.mockRestore());
    await expect(withTimeout(new Promise(() => {}), 50)).rejects.toMatchObject({
      name: 'TurnRegistryUnavailableError',
    });
    // The hang ended at the bound it was given: a timer armed for exactly that.
    expect(armed.mock.calls.some(([, ms]) => ms === 50)).toBe(true);
  });

  it('a bounded begin against a hung Redis fails within the bound', async () => {
    const r = reg();
    const inner = r as unknown as { client: RedisClientType };
    await (await r.begin(sid())).end(done(sid())); // connected and subscribed: only the hang is timed
    const spy = vi.spyOn(inner.client, 'eval').mockReturnValue(new Promise(() => {}));
    const armed = vi.spyOn(globalThis, 'setTimeout');
    onTestFinished(() => armed.mockRestore());
    // timing: the bound under test; only it can answer, since the eval never settles
    await expect(r.begin(sid(), { timeoutMs: 100 })).rejects.toMatchObject({
      name: 'TurnRegistryUnavailableError',
    });
    expect(armed.mock.calls.some(([, ms]) => ms === 100)).toBe(true);
    spy.mockRestore();
  });

  it('a begin that lands after its bound ends the orphaned turn rather than holding the lease', async () => {
    const r = reg();
    const inner = r as unknown as { client: RedisClientType; live: Map<string, unknown> };
    await (await r.begin(sid())).end(done(sid()));
    const real = inner.client.eval.bind(inner.client);
    // BEGIN is held until its bound has answered, so it lands after it by construction.
    let land!: () => void;
    const late = new Promise<void>((r) => (land = r));
    const spy = vi.spyOn(inner.client, 'eval').mockImplementation((async (
      ...a: Parameters<typeof real>
    ) => {
      if (a[0] === BEGIN_LUA) await late;
      return real(...a);
    }) as typeof real);
    const s = sid();
    // timing: the bound under test; BEGIN is held past it
    await expect(r.begin(s, { timeoutMs: 50 })).rejects.toMatchObject({
      name: 'TurnRegistryUnavailableError',
    });
    land();
    await until(async () => (await redis.get(lastKey(s))) !== null);
    const turnId = (await redis.get(lastKey(s)))!;
    await until(async () => (await redis.exists(termKey(s, turnId))) === 1);
    expect(await redis.get(activeKey(s))).toBeNull();
    await until(() => inner.live.size === 0);
    const rows = (await redis.xRange(eventsKey(s, turnId), '-', '+')) ?? [];
    expect(JSON.parse(rows.at(-1)!.message.f)).toMatchObject({ type: 'error', sessionId: s });
    spy.mockRestore();
  });
});
