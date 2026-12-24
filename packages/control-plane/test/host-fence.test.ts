import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry } from '../src/host-handlers.js';
import {
  fenceOf,
  MemoryHostFenceStore,
  parseFence,
  RedisHostFenceStore,
  type FenceReport,
  type HostFenceRedisLike,
  type HostFenceStore,
  type HostRecord,
} from '../src/host-fence.js';
import { ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// Needs Redis on 6379, as build-owner.test.ts does; CI provides a redis:7 service.
const client = createClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
const redis = client as unknown as HostFenceRedisLike;
beforeAll(async () => void (await client.connect()));
afterAll(async () => void client.destroy());

/** The defaults: Ceph's autoclose 300 and timeout 60, the worker's detect 40, fsync 30, self 60, flush 60. */
const DEFAULTS: Required<FenceReport> = {
  sessionTimeoutS: 60,
  sessionAutocloseS: 300,
  blocklistOnTimeout: true,
  selfFenceS: 60,
  fsyncS: 30,
  detectS: 40,
  flushS: 60,
};
const recs = (...fences: (FenceReport | undefined)[]) =>
  new Map<string, HostRecord>(
    fences.map((fence, i) => [`h${i}`, { at: 1000, ...(fence ? { fence } : {}) }]),
  );

describe('fenceOf (host failover §6.4)', () => {
  it('is max(autoclose, detect + fsync + self + flush) + margin: 330 at the defaults', () => {
    expect(fenceOf(recs(DEFAULTS, DEFAULTS), 30)).toEqual({ ok: true, fenceS: 330 });
    expect(fenceOf(recs(DEFAULTS), 0)).toEqual({ ok: true, fenceS: 300 });
  });

  it('the worker side wins when it is larger, fsync counted in it', () => {
    // 100 + 30 + 120 + 60 = 310 > 300.
    expect(fenceOf(recs({ ...DEFAULTS, detectS: 100, selfFenceS: 120 }), 30)).toEqual({
      ok: true,
      fenceS: 340,
    });
    // 40 + 59 + 150 + 60 = 309: without fsync it would be 280 < 300, and the answer 330.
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
      fenceS: 530,
    });
  });

  it('counts only hosts with a fence block; none: no_report', () => {
    expect(fenceOf(new Map(), 30)).toEqual({ ok: false, reason: 'no_report' });
    expect(fenceOf(recs(undefined, undefined), 30)).toEqual({ ok: false, reason: 'no_report' });
    expect(fenceOf(recs(undefined, DEFAULTS), 30)).toEqual({ ok: true, fenceS: 330 });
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

  it('is undefined for anything but an object', () => {
    for (const v of [undefined, null, 1, 'x', [DEFAULTS]]) expect(parseFence(v)).toBeUndefined();
  });
});

type MakeStore = () => Promise<{ store: HostFenceStore; done: () => Promise<void> }>;

function storeContract(name: string, make: MakeStore): void {
  describe(`HostFenceStore contract (${name})`, () => {
    it('starts empty, and put replaces a host record whole', async () => {
      const { store, done } = await make();
      expect(await store.all()).toEqual(new Map());
      await store.put('h1', { at: 100, fence: DEFAULTS });
      await store.put('h2', { at: 200 });
      expect(await store.all()).toEqual(
        new Map<string, HostRecord>([
          ['h1', { at: 100, fence: DEFAULTS }],
          ['h2', { at: 200 }],
        ]),
      );
      await store.put('h1', { at: 300 });
      expect((await store.all()).get('h1')).toEqual({ at: 300 });
      await done();
    });

    it('returns copies: editing a read changes nothing stored', async () => {
      const { store, done } = await make();
      const rec: HostRecord = { at: 100, fence: { detectS: 40 } };
      await store.put('h1', rec);
      rec.fence!.detectS = 1;
      (await store.all()).get('h1')!.fence!.detectS = 2;
      expect((await store.all()).get('h1')).toEqual({ at: 100, fence: { detectS: 40 } });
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

  it('leaves out a malformed field and keeps the rest', async () => {
    const { key, store, done } = isolated();
    await store.put('good', { at: 1, fence: DEFAULTS });
    await client.hSet(key, {
      junk: 'not json',
      noAt: JSON.stringify({ fence: DEFAULTS }),
      badFence: JSON.stringify({ at: 1, fence: 7 }),
    });
    expect(await store.all()).toEqual(new Map([['good', { at: 1, fence: DEFAULTS }]]));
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
  const deps = (hostFence: HostFenceStore) =>
    makeDeps({ now: () => NOW_MS, hosts: new HostRegistry(), hostFence });

  it('stores the inventory time and the parsed fence block, every inventory', async () => {
    const hostFence = new MemoryHostFenceStore();
    const d = deps(hostFence);
    const r = await inventory(d, 'h1', { holds: [], fence: { ...DEFAULTS, flushS: -1, x: 1 } });
    expect(r.status).toBe(200);
    const { flushS: _f, ...kept } = DEFAULTS;
    expect(await hostFence.all()).toEqual(new Map([['h1', { at: NOW_S, fence: kept }]]));
    // The same clock as the registry's HostState.at.
    expect(d.hosts!.get('h1')!.at).toBe(NOW_S);
    await inventory(d, 'h1', { holds: [] });
    expect(await hostFence.all()).toEqual(new Map([['h1', { at: NOW_S }]]));
  });

  it('a store failure is logged once and the inventory still answers 200', async () => {
    const failing: HostFenceStore = {
      put: async () => {
        throw new Error('redis down');
      },
      all: async () => new Map(),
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
