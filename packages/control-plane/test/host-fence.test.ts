import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry } from '../src/host-handlers.js';
import {
  fenceOf,
  MemoryHostFenceStore,
  parseFence,
  parseSharedRoot,
  RedisHostFenceStore,
  sharedRootState,
  type FenceReport,
  type HostFenceRedisLike,
  type HostFenceStore,
  type HostRecord,
  type HostRecords,
} from '../src/host-fence.js';
import { ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// Needs Redis on 6379, as build-owner.test.ts does; CI provides a redis:7 service.
const client = createClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
const redis = client as unknown as HostFenceRedisLike;
beforeAll(async () => void (await client.connect()));
afterAll(async () => void client.destroy());

/**
 * The defaults: Ceph's autoclose 300 and timeout 60, the worker's detect 40, fsync 30, self 60,
 * flush 60 and freeze 6, and the host's stopped-worker watch 20 (plan 4c D11: SBX_SHARED_STOPPED_S
 * 10 plus twice the agent's 5 s heartbeat window).
 */
const DEFAULTS: Required<FenceReport> = {
  sessionTimeoutS: 60,
  sessionAutocloseS: 300,
  blocklistOnTimeout: true,
  selfFenceS: 60,
  fsyncS: 30,
  detectS: 40,
  flushS: 60,
  freezeS: 6,
  stopWatchS: 20,
};
/** A shared host per fence block given, an unshared one (no block) per undefined. */
const recs = (...fences: (FenceReport | undefined)[]): HostRecords => ({
  records: new Map<string, HostRecord>(
    fences.map((fence, i) => [
      `h${i}`,
      { at: 1000, ...(fence ? { shared: true as const, fence } : {}) },
    ]),
  ),
  malformed: [],
});
const withRec = (r: HostRecords, host: string, rec: HostRecord): HostRecords => ({
  ...r,
  records: new Map([...r.records, [host, rec]]),
});

describe('fenceOf (host failover §6.4)', () => {
  it('is max(autoclose + freeze, detect + fsync + self + flush) + margin: 336 at the defaults', () => {
    expect(fenceOf(recs(DEFAULTS, DEFAULTS), 30)).toEqual({ ok: true, fenceS: 336 });
    expect(fenceOf(recs(DEFAULTS), 0)).toEqual({ ok: true, fenceS: 306 });
  });

  it("adds freezeS to the Ceph side, never the workers' (plan 4b D7)", () => {
    // The target's T_ceph 60: max(60 + 6, 190) + 30 = 220. On the workers' side it would be 226.
    expect(fenceOf(recs({ ...DEFAULTS, sessionAutocloseS: 60 }), 30)).toEqual({
      ok: true,
      fenceS: 220,
    });
    // With the liveness frame (detectS 15): max(60 + 6, 15 + 30 + 60 + 60) + 30 = 195.
    expect(fenceOf(recs({ ...DEFAULTS, sessionAutocloseS: 60, detectS: 15 }), 30)).toEqual({
      ok: true,
      fenceS: 195,
    });
    // 185 + 6 = 191 > 190: freezeS tips the Ceph side over the workers'.
    expect(fenceOf(recs({ ...DEFAULTS, sessionAutocloseS: 185 }), 30)).toEqual({
      ok: true,
      fenceS: 221,
    });
  });

  it('takes the largest freezeS over the hosts', () => {
    expect(fenceOf(recs(DEFAULTS, { ...DEFAULTS, freezeS: 20 }, DEFAULTS), 30)).toEqual({
      ok: true,
      fenceS: 350,
    });
  });

  it('takes the Ceph side per term, not per host: max autoclose + max freezeS', () => {
    // 500 + 20 + 30 = 550; per host it would be max(500 + 6, 300 + 20) + 30 = 536.
    const a = { ...DEFAULTS, sessionAutocloseS: 500, freezeS: 6 };
    const b = { ...DEFAULTS, sessionAutocloseS: 300, freezeS: 20 };
    expect(fenceOf(recs(a, b), 30)).toEqual({ ok: true, fenceS: 550 });
  });

  it('incomplete when any counted host lacks freezeS (an older worker or agent): no failover anywhere', () => {
    const { freezeS: _f, ...old } = DEFAULTS;
    expect(fenceOf(recs(DEFAULTS, old), 30)).toEqual({ ok: false, reason: 'incomplete' });
    expect(fenceOf(recs(old), 30)).toEqual({ ok: false, reason: 'incomplete' });
  });

  it("takes max(flushS, stopWatchS) on the workers' side, never their sum (plan 4c D11)", () => {
    // A watch within T_flush changes nothing: 336, 220 at the target T_ceph 60, 195 with the frame.
    const target = { ...DEFAULTS, sessionAutocloseS: 60 };
    expect(fenceOf(recs(DEFAULTS, { ...DEFAULTS, stopWatchS: 60 }), 30)).toEqual({
      ok: true,
      fenceS: 336,
    });
    expect(fenceOf(recs(target), 30)).toEqual({ ok: true, fenceS: 220 });
    expect(fenceOf(recs({ ...target, detectS: 15 }), 30)).toEqual({ ok: true, fenceS: 195 });
    // A watch past T_flush: 40 + 30 + 60 + 70 = 200, under the default Ceph side's 306...
    expect(fenceOf(recs({ ...DEFAULTS, stopWatchS: 70 }), 30)).toEqual({ ok: true, fenceS: 336 });
    // ...and over the target's 66: max(66, 200) + 30 = 230 (a sum would give 260 + 30).
    expect(fenceOf(recs({ ...target, stopWatchS: 70 }), 30)).toEqual({ ok: true, fenceS: 230 });
  });

  it('takes the largest stopWatchS over the hosts, and the largest flushS beside it', () => {
    const target = { ...DEFAULTS, sessionAutocloseS: 60 };
    expect(
      fenceOf(recs(target, { ...target, stopWatchS: 70 }, { ...target, stopWatchS: 30 }), 30),
    ).toEqual({ ok: true, fenceS: 230 });
    // Per term: one host's flush 80 beats another's watch 70: 40 + 30 + 60 + 80 = 210.
    expect(
      fenceOf(recs({ ...target, stopWatchS: 70 }, { ...target, flushS: 80, stopWatchS: 2 }), 30),
    ).toEqual({ ok: true, fenceS: 240 });
  });

  it('incomplete when any counted host lacks stopWatchS (no watch, or its heartbeat stale): no failover anywhere', () => {
    const { stopWatchS: _w, ...noWatch } = DEFAULTS;
    expect(fenceOf(recs(DEFAULTS, noWatch), 30)).toEqual({ ok: false, reason: 'incomplete' });
    expect(fenceOf(recs(noWatch), 30)).toEqual({ ok: false, reason: 'incomplete' });
    // A watch bound past every other term still cannot stand in for a missing one.
    expect(fenceOf(recs({ ...DEFAULTS, stopWatchS: 500 }, noWatch), 30)).toEqual({
      ok: false,
      reason: 'incomplete',
    });
  });

  it('the worker side wins when it is larger, fsync counted in it', () => {
    // 100 + 30 + 120 + 60 = 310 > 306.
    expect(fenceOf(recs({ ...DEFAULTS, detectS: 100, selfFenceS: 120 }), 30)).toEqual({
      ok: true,
      fenceS: 340,
    });
    // 40 + 59 + 150 + 60 = 309: without fsync it would be 280 < 306, and the answer 336.
    expect(
      fenceOf(recs({ ...DEFAULTS, sessionTimeoutS: 120, fsyncS: 59, selfFenceS: 150 }), 30),
    ).toEqual({ ok: true, fenceS: 339 });
  });

  it('takes each term at its largest across hosts, not one host whole', () => {
    const a = { ...DEFAULTS, detectS: 90, selfFenceS: 10, sessionAutocloseS: 100 };
    const b = { ...DEFAULTS, detectS: 10, selfFenceS: 90, sessionAutocloseS: 100 };
    const c = { ...DEFAULTS, flushS: 80, sessionAutocloseS: 100 };
    // 90 + 30 + 90 + 80 = 290: each host alone gives at most 210.
    expect(fenceOf(recs(a, b, c), 30)).toEqual({ ok: true, fenceS: 320 });
    // T_ceph alike: the largest autoclose wins.
    expect(fenceOf(recs(a, { ...DEFAULTS, sessionAutocloseS: 500 }), 30)).toEqual({
      ok: true,
      fenceS: 536,
    });
  });

  it('counts only hosts with a fence block; none: no_report', () => {
    expect(fenceOf({ records: new Map(), malformed: [] }, 30)).toEqual({
      ok: false,
      reason: 'no_report',
    });
    expect(fenceOf(recs(undefined, undefined), 30)).toEqual({ ok: false, reason: 'no_report' });
    expect(fenceOf(recs(undefined, DEFAULTS), 30)).toEqual({ ok: true, fenceS: 336 });
  });

  it('incomplete when a shared host has no fence block: its terms are unknown, not none', () => {
    expect(fenceOf(withRec(recs(DEFAULTS), 'c', { at: 1000, shared: true }), 30)).toEqual({
      ok: false,
      reason: 'incomplete',
    });
    expect(fenceOf(recs(undefined, undefined), 30)).toEqual({ ok: false, reason: 'no_report' });
  });

  it('counts a fence block even on a record not marked shared', () => {
    const big = { ...DEFAULTS, sessionAutocloseS: 600 };
    expect(fenceOf(withRec(recs(DEFAULTS), 'c', { at: 1000, fence: big }), 30)).toEqual({
      ok: true,
      fenceS: 636,
    });
  });

  it('incomplete while any stored record is malformed, whatever the rest says', () => {
    expect(fenceOf({ ...recs(DEFAULTS, DEFAULTS), malformed: ['c'] }, 30)).toEqual({
      ok: false,
      reason: 'incomplete',
    });
    expect(fenceOf({ records: new Map(), malformed: ['c'] }, 30)).toEqual({
      ok: false,
      reason: 'incomplete',
    });
  });

  it('incomplete when any report lacks any field', () => {
    for (const k of Object.keys(DEFAULTS) as (keyof FenceReport)[]) {
      const { [k]: _gone, ...rest } = DEFAULTS;
      expect(fenceOf(recs(DEFAULTS, rest), 30), k).toEqual({ ok: false, reason: 'incomplete' });
    }
    expect(fenceOf(recs(DEFAULTS, {}), 30)).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('blocklist_off when any host reports blocklistOnTimeout false', () => {
    expect(fenceOf(recs(DEFAULTS, { ...DEFAULTS, blocklistOnTimeout: false }), 30)).toEqual({
      ok: false,
      reason: 'blocklist_off',
    });
  });

  it('fsync_not_below_timeout when any host has fsyncS >= its sessionTimeoutS', () => {
    for (const fsyncS of [60, 61])
      expect(fenceOf(recs(DEFAULTS, { ...DEFAULTS, fsyncS }), 30)).toEqual({
        ok: false,
        reason: 'fsync_not_below_timeout',
      });
    expect(fenceOf(recs({ ...DEFAULTS, fsyncS: 59 }), 30).ok).toBe(true);
  });
});

describe("the watch's bound beside the worker's flush (plan 4c D11)", () => {
  const ROOT = resolve(__dirname, '../../..');
  const src = (f: string) => readFileSync(resolve(ROOT, f), 'utf8');
  /** A whole number a source sets, by its regex's first group. */
  const num = (f: string, re: RegExp) => {
    const m = re.exec(src(f));
    expect(m, `${f}: ${re}`).not.toBeNull();
    return Number(m![1]);
  };

  it("the worker's default flushS is at least the watch's bound, default and largest: max(flushS, stopWatchS) changes no T_fence", () => {
    // flushS is 2 x fenceCloseBound (fence_times.go), the worker's own bounded close and syncfs.
    const worker = 'remote-worker/cmd/microvm-worker';
    expect(src(`${worker}/fence_times.go`)).toMatch(/FlushS:\s*s\(2 \* fenceCloseBound\)/);
    const flushS = 2 * num(`${worker}/shared.go`, /fenceCloseBound\s*=\s*(\d+) \* time\.Second/);
    // The watch's bound: SBX_SHARED_STOPPED_S (default 10, at most 30) + 2 x WATCH_BEAT_FRESH_S.
    const sh = 'deploy/sbx/shared-root.sh';
    expect(src(sh)).toMatch(/BOUND_S=\$\(\(STOPPED_S \+ 2 \* WATCH_BEAT_FRESH_S\)\)/);
    const fresh = num(sh, /^WATCH_BEAT_FRESH_S=(\d+)$/m);
    expect(num('deploy/sbx/host-agent.sh', /^WATCH_BEAT_FRESH_S=(\d+)$/m)).toBe(fresh);
    const stopped = num(sh, /^STOPPED_S="\$\{SBX_SHARED_STOPPED_S:-(\d+)\}"$/m);
    const most = num(sh, /secs SBX_SHARED_STOPPED_S "\$STOPPED_S" (\d+) 2/);
    for (const bound of [stopped + 2 * fresh, most + 2 * fresh]) {
      expect(flushS, `flushS ${flushS} vs the watch's ${bound}`).toBeGreaterThanOrEqual(bound);
      expect(fenceOf(recs({ ...DEFAULTS, flushS, stopWatchS: bound }), 30)).toEqual({
        ok: true,
        fenceS: 336,
      });
    }
  });
});

describe('parseFence', () => {
  it('keeps the known fields and drops a non-number, negative or wrongly typed value', () => {
    expect(parseFence(DEFAULTS)).toEqual(DEFAULTS);
    expect(
      parseFence({
        sessionTimeoutS: '60',
        sessionAutocloseS: -1,
        selfFenceS: Number.NaN,
        fsyncS: 0,
        detectS: null,
        flushS: 60.5,
        blocklistOnTimeout: 'true',
        other: 1,
      }),
    ).toEqual({ fsyncS: 0, flushS: 60.5 });
    expect(parseFence({})).toEqual({});
  });

  it('drops a stopWatchS that is not a finite number at least 0: the fence then reads incomplete', () => {
    for (const stopWatchS of [-1, '12', null, Number.NaN, Number.POSITIVE_INFINITY, true]) {
      const got = parseFence({ ...DEFAULTS, stopWatchS });
      expect(got, String(stopWatchS)).not.toHaveProperty('stopWatchS');
      expect(fenceOf(recs(DEFAULTS, got), 30), String(stopWatchS)).toEqual({
        ok: false,
        reason: 'incomplete',
      });
    }
    expect(parseFence({ ...DEFAULTS, stopWatchS: 0 })?.stopWatchS).toBe(0);
  });

  it('is undefined for anything but an object', () => {
    for (const v of [undefined, null, 1, 'x', [DEFAULTS]]) expect(parseFence(v)).toBeUndefined();
  });
});

describe('parseSharedRoot (plan 4b D11)', () => {
  it('keeps each state the agent sends, unknown included, with since and a reason', () => {
    for (const state of ['ok', 'recovering', 'stale', 'unreachable', 'unknown'] as const)
      expect(parseSharedRoot({ state, since: 1700000000 })).toEqual({ state, since: 1700000000 });
    expect(parseSharedRoot({ state: 'stale', since: 5, reason: 'pid 7 outlived the cut' })).toEqual(
      { state: 'stale', since: 5, reason: 'pid 7 outlived the cut' },
    );
    // A reason is words only: one of the wrong type, or empty, is left out; a long one is cut.
    expect(parseSharedRoot({ state: 'ok', since: 5, reason: 7 })).toEqual({
      state: 'ok',
      since: 5,
    });
    expect(parseSharedRoot({ state: 'ok', since: 5, reason: '' })).toEqual({
      state: 'ok',
      since: 5,
    });
    expect(
      parseSharedRoot({ state: 'ok', since: 5, reason: 'x'.repeat(900) })!.reason,
    ).toHaveLength(500);
  });

  it('is undefined for a state it does not know, a bad since, or anything but an object', () => {
    for (const v of [
      undefined,
      null,
      'ok',
      ['ok'],
      {},
      { state: 'OK', since: 5 },
      { state: 'healthy', since: 5 },
      { state: 1, since: 5 },
      { state: 'ok' },
      { state: 'ok', since: '5' },
      { state: 'ok', since: -1 },
      { state: 'ok', since: Number.NaN },
      { state: 'ok', since: Number.POSITIVE_INFINITY },
    ])
      expect(parseSharedRoot(v), JSON.stringify(v)).toBeUndefined();
  });
});

describe('sharedRootState (plan 4b D12, the rulings)', () => {
  it("is the record's state when it has one", () => {
    expect(sharedRootState({ at: 1, sharedRoot: { state: 'stale', since: 1 } })).toBe('stale');
    expect(sharedRootState({ at: 1, fence: DEFAULTS, sharedRoot: { state: 'ok', since: 1 } })).toBe(
      'ok',
    );
  });

  it('is unknown for a report with freezeS and no sharedRoot (a new agent whose status failed)', () => {
    expect(sharedRootState({ at: 1, shared: true, fence: DEFAULTS })).toBe('unknown');
    expect(sharedRootState({ at: 1, fence: { freezeS: 6 } })).toBe('unknown');
  });

  it('is undefined for an older agent: no freezeS, no sharedRoot', () => {
    const { freezeS: _f, ...old } = DEFAULTS;
    expect(sharedRootState({ at: 1, shared: true, fence: old })).toBeUndefined();
    expect(sharedRootState({ at: 1 })).toBeUndefined();
  });
});

type MakeStore = () => Promise<{ store: HostFenceStore; done: () => Promise<void> }>;

function storeContract(name: string, make: MakeStore): void {
  describe(`HostFenceStore contract (${name})`, () => {
    it('starts empty, and put replaces a host record whole', async () => {
      const { store, done } = await make();
      expect(await store.all()).toEqual({ records: new Map(), malformed: [] });
      await store.put('h1', { at: 100, shared: true, fence: DEFAULTS });
      await store.put('h2', { at: 200 });
      expect(await store.all()).toEqual({
        records: new Map<string, HostRecord>([
          ['h1', { at: 100, shared: true, fence: DEFAULTS }],
          ['h2', { at: 200 }],
        ]),
        malformed: [],
      });
      await store.put('h1', { at: 300, shared: true });
      expect((await store.all()).records.get('h1')).toEqual({ at: 300, shared: true });
      await done();
    });

    it('keeps sharedRoot with the record, and a put without it drops it', async () => {
      const { store, done } = await make();
      const rec: HostRecord = {
        at: 100,
        shared: true,
        fence: DEFAULTS,
        sharedRoot: { state: 'stale', since: 90, reason: 'stuck' },
      };
      await store.put('h1', rec);
      expect((await store.all()).records.get('h1')).toEqual(rec);
      await store.put('h1', { at: 110, shared: true, fence: DEFAULTS });
      expect((await store.all()).records.get('h1')).toEqual({
        at: 110,
        shared: true,
        fence: DEFAULTS,
      });
      await done();
    });

    it('returns copies: editing a read changes nothing stored', async () => {
      const { store, done } = await make();
      const rec: HostRecord = { at: 100, fence: { detectS: 40 } };
      await store.put('h1', rec);
      rec.fence!.detectS = 1;
      (await store.all()).records.get('h1')!.fence!.detectS = 2;
      expect((await store.all()).records.get('h1')).toEqual({ at: 100, fence: { detectS: 40 } });
      await done();
    });
  });
}

storeContract('memory', async () => ({ store: new MemoryHostFenceStore(), done: async () => {} }));

const isolated = () => {
  const key = `test:host-fence:${process.pid}:${randomUUID()}`;
  return {
    key,
    store: new RedisHostFenceStore(redis, key),
    done: async () => void (await client.del(key)),
  };
};
storeContract('redis', async () => isolated());

describe('RedisHostFenceStore', () => {
  it('writes the hash sbx:host-fence by default, field = host, value = JSON', async () => {
    const field = `test-${randomUUID()}`;
    await new RedisHostFenceStore(redis).put(field, { at: 5, fence: { flushS: 60 } });
    expect(JSON.parse((await client.hGet('sbx:host-fence', field))!)).toEqual({
      at: 5,
      fence: { flushS: 60 },
    });
    await client.hDel('sbx:host-fence', field);
  });

  it('reads a record stored before stopWatchS existed (a plan-4b agent), and it fails closed', async () => {
    const { key, store, done } = isolated();
    const { stopWatchS: _w, ...old } = DEFAULTS;
    const sharedRoot = { state: 'ok', since: 1 };
    await client.hSet(key, 'old', JSON.stringify({ at: 1, shared: true, fence: old, sharedRoot }));
    await client.hSet(
      key,
      'new',
      JSON.stringify({ at: 1, shared: true, fence: DEFAULTS, sharedRoot }),
    );
    const read = await store.all();
    expect(read.records.get('old')).toEqual({ at: 1, shared: true, fence: old, sharedRoot });
    expect(read.malformed).toEqual([]);
    expect(fenceOf(read, 30)).toEqual({ ok: false, reason: 'incomplete' });
    await done();
  });

  it('reads a record stored before sharedRoot and freezeS existed, and it fails closed', async () => {
    const { key, store, done } = isolated();
    const { freezeS: _f, ...old } = DEFAULTS;
    await client.hSet(key, 'old', JSON.stringify({ at: 1, shared: true, fence: old }));
    const read = await store.all();
    expect(read).toEqual({
      records: new Map([['old', { at: 1, shared: true, fence: old }]]),
      malformed: [],
    });
    expect(fenceOf(read, 30)).toEqual({ ok: false, reason: 'incomplete' });
    await done();
  });

  it('a stored sharedRoot that does not parse makes the whole record malformed', async () => {
    const { key, store, done } = isolated();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [h, sharedRoot] of [
        ['state', { state: 'weird', since: 1 }],
        ['since', { state: 'stale' }],
        ['type', 'stale'],
        ['nul', null],
      ] as const)
        await client.hSet(
          key,
          h,
          JSON.stringify({ at: 1, shared: true, fence: DEFAULTS, sharedRoot }),
        );
      const read = await store.all();
      expect(read.records).toEqual(new Map());
      expect(read.malformed.sort()).toEqual(['nul', 'since', 'state', 'type']);
      expect(fenceOf(read, 30)).toEqual({ ok: false, reason: 'incomplete' });
    } finally {
      err.mockRestore();
    }
    await done();
  });

  it('names each malformed field, keeps the rest, and logs each host once per process', async () => {
    const { key, store, done } = isolated();
    await store.put('good', { at: 1, shared: true, fence: DEFAULTS });
    await client.hSet(key, {
      junk: 'not json',
      noAt: JSON.stringify({ fence: DEFAULTS }),
      badFence: JSON.stringify({ at: 1, fence: 7 }),
      badShared: JSON.stringify({ at: 1, shared: 'yes' }),
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const read = await store.all();
      expect(read.records).toEqual(new Map([['good', { at: 1, shared: true, fence: DEFAULTS }]]));
      expect(read.malformed.sort()).toEqual(['badFence', 'badShared', 'junk', 'noAt']);
      await store.all();
      await client.hSet(key, 'later', '[]');
      expect((await store.all()).malformed.sort()).toEqual([
        'badFence',
        'badShared',
        'junk',
        'later',
        'noAt',
      ]);
      const lines = err.mock.calls.map((c) => String(c[0]));
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('malformed');
      for (const h of ['badFence', 'badShared', 'junk', 'noAt']) expect(lines[0]).toContain(h);
      expect(lines[1]).toContain('later');
      expect(lines[1]).not.toContain('junk');
    } finally {
      err.mockRestore();
    }
    await done();
  });
});

describe('hostInventory keeps the host record (host failover §6.4)', () => {
  const NOW_S = Math.floor(NOW_MS / 1000);
  const inventory = (d: TestDeps, host: string, body: Record<string, unknown>) =>
    HANDLERS.hostInventory!(
      { ...ctx({ params: { host }, body }), host } as ReturnType<typeof ctx>,
      d,
    );
  let now = NOW_MS;
  const deps = (hostFence: HostFenceStore) => {
    now = NOW_MS;
    return makeDeps({ now: () => now, hosts: new HostRegistry(), hostFence });
  };
  const shared = { shared: true };

  it('stores the inventory time, shared and the parsed fence block, each inventory moving at', async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    const sharedRoot = { state: 'ok', since: NOW_S - 100 };
    const r = await inventory(d, 'h1', {
      holds: [],
      limits: shared,
      fence: { ...DEFAULTS, flushS: -1, x: 1 },
      sharedRoot,
    });
    expect(r.status).toBe(200);
    const { flushS: _f, ...kept } = DEFAULTS;
    expect((await hostFence.all()).records).toEqual(
      new Map([['h1', { at: NOW_S, shared: true, fence: kept, sharedRoot }]]),
    );
    // The same clock as the registry's HostState.at.
    expect(d.hosts!.get('h1')!.at).toBe(NOW_S);
    now += 15_000;
    await inventory(d, 'h1', { holds: [], limits: shared, fence: DEFAULTS, sharedRoot });
    expect((await hostFence.all()).records.get('h1')).toEqual({
      at: NOW_S + 15,
      shared: true,
      fence: DEFAULTS,
      sharedRoot,
    });
    now += 15_000;
    await inventory(d, 'h1', { holds: [] });
    expect((await hostFence.all()).records).toEqual(new Map([['h1', { at: NOW_S + 30 }]]));
    expect(d.hosts!.get('h1')!.at).toBe(NOW_S + 30);
  });

  it('a shared host whose last inventory drops its block reads incomplete, never the old margin', async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    await inventory(d, 'a', { holds: [], limits: shared, fence: DEFAULTS });
    await inventory(d, 'c', {
      holds: [],
      limits: shared,
      fence: { ...DEFAULTS, sessionAutocloseS: 600 },
    });
    expect(fenceOf(await hostFence.all(), 30)).toEqual({ ok: true, fenceS: 636 });
    now += 15_000;
    await inventory(d, 'c', { holds: [], limits: shared });
    expect(fenceOf(await hostFence.all(), 30)).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('stores sharedRoot with the record and keeps it on the host state (plan 4b D11)', async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    const root = { state: 'stale', since: NOW_S - 9, reason: 'pid 7 outlived the cut' };
    await inventory(d, 'h1', { holds: [], limits: shared, fence: DEFAULTS, sharedRoot: root });
    expect((await hostFence.all()).records.get('h1')).toEqual({
      at: NOW_S,
      shared: true,
      fence: DEFAULTS,
      sharedRoot: root,
    });
    expect(d.hosts!.get('h1')!.sharedRoot).toEqual(root);
    // ok again replaces it.
    now += 15_000;
    await inventory(d, 'h1', {
      holds: [],
      limits: shared,
      fence: DEFAULTS,
      sharedRoot: { state: 'ok', since: NOW_S + 10 },
    });
    expect((await hostFence.all()).records.get('h1')!.sharedRoot).toEqual({
      state: 'ok',
      since: NOW_S + 10,
    });
    expect(d.hosts!.get('h1')!.sharedRoot).toEqual({ state: 'ok', since: NOW_S + 10 });
  });

  it("keeps the agent's unknown as unknown, never dropped", async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    const root = { state: 'unknown', since: NOW_S, reason: 'status exited 1' };
    await inventory(d, 'h1', { holds: [], limits: shared, fence: DEFAULTS, sharedRoot: root });
    expect((await hostFence.all()).records.get('h1')!.sharedRoot).toEqual(root);
    expect(d.hosts!.get('h1')!.sharedRoot).toEqual(root);
  });

  it('a state it does not know, or a malformed value, is stored as unknown: never a target, never dropped', async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    for (const sharedRoot of [{ state: 'healthy', since: 1 }, { state: 'ok' }, 'ok', null]) {
      now += 15_000;
      await inventory(d, 'h1', { holds: [], limits: shared, fence: DEFAULTS, sharedRoot });
      const at = Math.floor(now / 1000);
      const want = {
        state: 'unknown',
        since: at,
        reason: expect.stringContaining('malformed sharedRoot'),
      };
      expect((await hostFence.all()).records.get('h1')!.sharedRoot, String(sharedRoot)).toEqual(
        want,
      );
      expect(d.hosts!.get('h1')!.sharedRoot).toEqual(want);
    }
  });

  it('a report with fence.freezeS and no sharedRoot is stored as unknown; an older one, with neither, as none', async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    await inventory(d, 'new', { holds: [], limits: shared, fence: DEFAULTS });
    const unknown = {
      state: 'unknown',
      since: NOW_S,
      reason: expect.stringContaining('no sharedRoot'),
    };
    expect((await hostFence.all()).records.get('new')!.sharedRoot).toEqual(unknown);
    expect(d.hosts!.get('new')!.sharedRoot).toEqual(unknown);
    const { freezeS: _f, ...old } = DEFAULTS;
    await inventory(d, 'old', { holds: [], limits: shared, fence: old });
    expect((await hostFence.all()).records.get('old')).toEqual({
      at: NOW_S,
      shared: true,
      fence: old,
    });
    expect(d.hosts!.get('old')!.sharedRoot).toBeUndefined();
  });

  it('a store failure is logged once and the inventory still answers 200', async () => {
    const failing: HostFenceStore = {
      put: async () => {
        throw new Error('redis down');
      },
      all: async () => ({ records: new Map(), malformed: [] }),
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const d = deps(failing);
      const r = await inventory(d, 'h1', { holds: [], fence: DEFAULTS });
      expect(r.status).toBe(200);
      expect(d.hosts!.get('h1')).toBeDefined();
      const lines = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('h1'));
      expect(lines).toEqual([expect.stringContaining('redis down')]);
    } finally {
      err.mockRestore();
    }
  });
});
