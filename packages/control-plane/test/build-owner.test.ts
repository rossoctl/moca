import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MalformedOwnerRecord,
  MemoryBuildOwners,
  RedisBuildOwners,
  relayCurrent,
  type BuildOwner,
  type BuildOwners,
  type OwnerRedisLike,
} from '../src/build-owner.js';

// Needs Redis on 6379, as sandbox-redis.test.ts does; CI provides a redis:7 service.
const client = createClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
const redis = client as unknown as OwnerRedisLike;
beforeAll(async () => void (await client.connect()));
afterAll(async () => void client.destroy());

/**
 * A move as the sweep makes one: the build marked orphaned at `nowMs` first, then moved against that
 * orphanAt. For the tests whose subject is not the orphan itself.
 */
async function orphanMove(
  owners: BuildOwners,
  id: string,
  from: number,
  to: string,
  nowMs = 1e12,
  liveMs = 90_000,
) {
  await owners.markOrphan(id, from, nowMs, liveMs);
  return owners.move(id, from, to, nowMs, liveMs, nowMs);
}

/** `seed` writes a stored record as is, for the states no sequence of calls reaches cheaply. */
type MakeOwners = () => Promise<{
  owners: BuildOwners;
  seed: (id: string, rec: BuildOwner) => Promise<void>;
  done: () => Promise<void>;
}>;

function isolated() {
  const key = `test:owner:${process.pid}:${randomUUID()}`;
  return {
    key,
    owners: new RedisBuildOwners(redis, key),
    seed: async (id: string, rec: BuildOwner) =>
      void (await client.hSet(key, id, JSON.stringify(rec))),
    done: async () => void (await client.del(key)),
  };
}

function memory() {
  const owners = new MemoryBuildOwners();
  const recs = (owners as unknown as { recs: Map<string, BuildOwner> }).recs;
  return {
    owners,
    seed: async (id: string, rec: BuildOwner) => void recs.set(id, { ...rec }),
    done: async () => {},
  };
}

/**
 * Host failover §6.2: the behaviour both stores share. Handler tests run on the memory store,
 * production on the Lua scripts; the two disagreeing is the failure this exists for.
 */
function ownersContract(name: string, make: MakeOwners): void {
  describe(`BuildOwners contract (${name})`, () => {
    it('ensure writes {host, epoch: 0} once and never overwrites', async () => {
      const { owners, done } = await make();
      expect(await owners.get('sha256:a')).toBeUndefined();
      expect(await owners.ensure('sha256:a', 'h1')).toEqual({ host: 'h1', epoch: 0 });
      expect(await owners.ensure('sha256:a', 'h2')).toEqual({ host: 'h1', epoch: 0 });
      expect(await owners.all()).toEqual({
        owners: new Map([['sha256:a', { host: 'h1', epoch: 0 }]]),
        malformed: [],
      });
      await done();
    });

    it('live sets liveAt for the owning host at the record epoch or a higher token epoch', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await owners.live('sha256:a', 'h1', 0, 1000)).toBe('ok');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 1000,
        liveEpoch: 0,
        liveV: 2,
        liveVAt: 1000,
      });
      expect(await owners.live('sha256:a', 'h1', 3, 2000)).toBe('ok'); // record epoch 0 <= token epoch 3
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 2000,
        liveEpoch: 3,
        liveV: 2,
        liveVAt: 2000,
      });
      await done();
    });

    it("live marks the record with its relay's version, liveV 2 and liveVAt its liveAt; clearLive keeps the mark, a move drops it", async () => {
      // host failover §6.4: a relay at this release drops a checked session whose live writes stop
      // landing (RELAY_LIVE_LOST_MS); the mark is how the sweep knows the build's relay does.
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await owners.live('sha256:a', 'h1', 0, 1000)).toBe('ok');
      expect(await owners.get('sha256:a')).toMatchObject({ liveAt: 1000, liveV: 2, liveVAt: 1000 });
      expect(await owners.live('sha256:a', 'h1', 0, 2000)).toBe('ok');
      expect(await owners.get('sha256:a')).toMatchObject({ liveAt: 2000, liveV: 2, liveVAt: 2000 });
      // A refused write changes nothing.
      expect(await owners.live('sha256:a', 'h2', 0, 3000)).toBe('stale');
      expect(await owners.get('sha256:a')).toMatchObject({ liveAt: 2000, liveV: 2, liveVAt: 2000 });
      await owners.clearLive('sha256:a', 'h1', 0);
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveV: 2,
        liveVAt: 2000,
      });
      // The new owner's relay must show its own version: the move's record has no mark.
      expect(await orphanMove(owners, 'sha256:a', 0, 'h2')).toBe('moved');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      await done();
    });

    it('live is stale for another host and missing without a record', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await owners.live('sha256:a', 'h1', 0, 1000);
      expect(await owners.live('sha256:a', 'h2', 0, 2000)).toBe('stale');
      expect(await owners.live('sha256:none', 'h1', 0, 2000)).toBe('missing');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 1000,
        liveEpoch: 0,
        liveV: 2,
        liveVAt: 1000,
      });
      expect(await owners.get('sha256:none')).toBeUndefined();
      await done();
    });

    it('live is stale when the record epoch is above the token epoch', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await orphanMove(owners, 'sha256:a', 0, 'h2', 0)).toBe('moved');
      expect(await owners.live('sha256:a', 'h2', 0, 1000)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      await done();
    });

    it('move is held off by a fresh marker and goes through on an old one', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await owners.live('sha256:a', 'h1', 0, 2000);
      // Marked on a clock ahead of the mover's (another replica), so the marker is fresh to it.
      expect(await owners.markOrphan('sha256:a', 0, 2000 + 90_000, 90_000)).toBe('marked');
      const orphanAt = 2000 + 90_000;
      expect(await owners.move('sha256:a', 0, 'h2', 2000 + 89_999, 90_000, orphanAt)).toBe('live');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 2000,
        liveEpoch: 0,
        liveV: 2,
        liveVAt: 2000,
        orphanAt,
      });
      expect(await owners.move('sha256:a', 0, 'h2', 2000 + 90_000, 90_000, orphanAt)).toBe('moved');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      await done();
    });

    it('move is stale at another epoch, missing without a record, and refuses the same host', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await orphanMove(owners, 'sha256:a', 0, 'h2')).toBe('moved');
      expect(await owners.move('sha256:a', 0, 'h3', 1e12, 90_000, 1e12)).toBe('stale');
      expect(await owners.move('sha256:none', 0, 'h3', 1e12, 90_000, 1e12)).toBe('missing');
      await expect(owners.move('sha256:a', 1, 'h2', 1e12, 90_000, 1e12)).rejects.toThrow(
        RangeError,
      );
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      expect(await owners.get('sha256:none')).toBeUndefined();
      await done();
    });

    it('move on an out-of-date epoch is stale even when toHost is the owner', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await orphanMove(owners, 'sha256:a', 0, 'h2')).toBe('moved');
      // A retry after a lost reply: the record is already {h2, 1}.
      expect(await owners.move('sha256:a', 0, 'h2', 1e12, 90_000, 1e12)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      await done();
    });

    it('clearLive leaves the marker for a token epoch below the record epoch', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await orphanMove(owners, 'sha256:a', 0, 'h2');
      await orphanMove(owners, 'sha256:a', 1, 'h1');
      expect(await owners.live('sha256:a', 'h1', 2, 5)).toBe('ok');
      await owners.clearLive('sha256:a', 'h1', 1);
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 2,
        liveAt: 5,
        liveEpoch: 2,
        liveV: 2,
        liveVAt: 5,
      });
      await owners.clearLive('sha256:a', 'h1', 2);
      expect(await owners.get('sha256:a')).toEqual({ host: 'h1', epoch: 2, liveV: 2, liveVAt: 5 });
      await done();
    });

    it("after a move the old host's live write and clear do nothing", async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await orphanMove(owners, 'sha256:a', 0, 'h2');
      expect(await owners.live('sha256:a', 'h1', 0, 1e12)).toBe('stale');
      await owners.live('sha256:a', 'h2', 1, 5);
      await owners.clearLive('sha256:a', 'h1', 0); // no throw, no change
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h2',
        epoch: 1,
        liveAt: 5,
        liveEpoch: 1,
        liveV: 2,
        liveVAt: 5,
      });
      await done();
    });

    it("clearLive by a lower epoch on the same host leaves a higher epoch's marker", async () => {
      // A heal rewrote the record at {h1, 0}. B (h1, epoch 2) displaced A (h1, epoch 1) and wrote
      // live; A's teardown clears with epoch 1 and must not remove B's marker.
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await owners.live('sha256:a', 'h1', 2, 5)).toBe('ok');
      await owners.clearLive('sha256:a', 'h1', 1);
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 5,
        liveEpoch: 2,
        liveV: 2,
        liveVAt: 5,
      });
      await owners.clearLive('sha256:a', 'h1', 2);
      expect(await owners.get('sha256:a')).toEqual({ host: 'h1', epoch: 0, liveV: 2, liveVAt: 5 });
      await done();
    });

    it('clearLive removes the marker for the owning host', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h2');
      await owners.live('sha256:a', 'h2', 1, 5);
      await owners.clearLive('sha256:a', 'h2', 1);
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 0, liveV: 2, liveVAt: 5 });
      await owners.clearLive('sha256:none', 'h2', 0); // no record: nothing written
      expect(await owners.get('sha256:none')).toBeUndefined();
      await done();
    });

    it('markOrphan sets orphanAt once: a repeat is already and keeps the first time', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await owners.markOrphan('sha256:a', 0, 1000, 90_000)).toBe('marked');
      expect(await owners.markOrphan('sha256:a', 0, 2000, 90_000)).toBe('already');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h1', epoch: 0, orphanAt: 1000 });
      await done();
    });

    it('markOrphan is stale at another epoch and missing without a record', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await orphanMove(owners, 'sha256:a', 0, 'h2');
      expect(await owners.markOrphan('sha256:a', 0, 1000, 90_000)).toBe('stale');
      expect(await owners.markOrphan('sha256:a', 2, 1000, 90_000)).toBe('stale');
      expect(await owners.markOrphan('sha256:none', 0, 1000, 90_000)).toBe('missing');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      expect(await owners.get('sha256:none')).toBeUndefined();
      await done();
    });

    it('clearOrphan removes orphanAt only at the record epoch', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await orphanMove(owners, 'sha256:a', 0, 'h2');
      await owners.markOrphan('sha256:a', 1, 1000, 90_000);
      await owners.clearOrphan('sha256:a', 0);
      await owners.clearOrphan('sha256:a', 2);
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1, orphanAt: 1000 });
      await owners.clearOrphan('sha256:a', 1);
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      await owners.clearOrphan('sha256:none', 0); // no record: nothing written
      expect(await owners.get('sha256:none')).toBeUndefined();
      await done();
    });

    it('a live write clears orphanAt; a refused one keeps it', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await owners.markOrphan('sha256:a', 0, 1000, 90_000);
      expect(await owners.live('sha256:a', 'h2', 0, 2000)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h1', epoch: 0, orphanAt: 1000 });
      expect(await owners.live('sha256:a', 'h1', 0, 2000)).toBe('ok');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 2000,
        liveEpoch: 0,
        liveV: 2,
        liveVAt: 2000,
      });
      await done();
    });

    it("markOrphan is live while the owner's marker is fresh, and writes nothing", async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      // The owner re-attached just after the sweep read the record: its live write lands first.
      expect(await owners.live('sha256:a', 'h1', 0, 5000)).toBe('ok');
      expect(await owners.markOrphan('sha256:a', 0, 5001, 90_000)).toBe('live');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 5000,
        liveEpoch: 0,
        liveV: 2,
        liveVAt: 5000,
      });
      expect(await owners.markOrphan('sha256:a', 1, 5001, 90_000)).toBe('stale'); // stale before live
      await done();
    });

    it('markOrphan lands at exactly liveMs past the marker', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await owners.live('sha256:a', 'h1', 0, 5000);
      expect(await owners.markOrphan('sha256:a', 0, 5000 + 89_999, 90_000)).toBe('live');
      expect(await owners.markOrphan('sha256:a', 0, 5000 + 90_000, 90_000)).toBe('marked');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveAt: 5000,
        liveEpoch: 0,
        liveV: 2,
        liveVAt: 5000,
        orphanAt: 95_000,
      });
      // live before already: the same record, judged against a longer liveMs.
      expect(await owners.markOrphan('sha256:a', 0, 95_000, 1e6)).toBe('live');
      expect(await owners.markOrphan('sha256:a', 0, 95_000, 90_000)).toBe('already');
      await done();
    });

    it('a live refused for a token epoch below the record epoch keeps orphanAt', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await orphanMove(owners, 'sha256:a', 0, 'h2');
      expect(await owners.markOrphan('sha256:a', 1, 1000, 90_000)).toBe('marked');
      expect(await owners.live('sha256:a', 'h2', 0, 2000)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1, orphanAt: 1000 });
      await done();
    });

    it('move is reset when the orphan it waited on was cleared by a live write and a clean detach', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      const t = 1000;
      expect(await owners.markOrphan('sha256:a', 0, t, 90_000)).toBe('marked');
      expect(await owners.live('sha256:a', 'h1', 0, t + 400_000)).toBe('ok');
      await owners.clearLive('sha256:a', 'h1', 0);
      expect(await owners.move('sha256:a', 0, 'h2', t + 400_001, 90_000, t)).toBe('reset');
      expect(await owners.get('sha256:a')).toEqual({
        host: 'h1',
        epoch: 0,
        liveV: 2,
        liveVAt: t + 400_000,
      });
      await done();
    });

    it('move is reset on another orphanAt, or none, and writes nothing', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      expect(await owners.move('sha256:a', 0, 'h2', 1e12, 90_000, 1000)).toBe('reset');
      await owners.markOrphan('sha256:a', 0, 2000, 90_000);
      expect(await owners.move('sha256:a', 0, 'h2', 1e12, 90_000, 1000)).toBe('reset');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h1', epoch: 0, orphanAt: 2000 });
      // Order: stale and the same-host throw come before reset; reset before live.
      expect(await owners.move('sha256:a', 1, 'h2', 1e12, 90_000, 1000)).toBe('stale');
      await expect(owners.move('sha256:a', 0, 'h1', 1e12, 90_000, 1000)).rejects.toThrow(
        RangeError,
      );
      await owners.live('sha256:a', 'h1', 0, 1e12);
      expect(await owners.move('sha256:a', 0, 'h2', 1e12, 90_000, 2000)).toBe('reset');
      await done();
    });

    it('move writes a record with no orphanAt', async () => {
      const { owners, done } = await make();
      await owners.ensure('sha256:a', 'h1');
      await owners.markOrphan('sha256:a', 0, 1000, 90_000);
      expect(await owners.move('sha256:a', 0, 'h2', 1e12, 90_000, 1000)).toBe('moved');
      expect(await owners.get('sha256:a')).toEqual({ host: 'h2', epoch: 1 });
      await done();
    });

    // Host failover §6.5 (plan 4c D5): the ownership release of a drained host's build, made on its
    // agent's attested stop with no orphan mark and no T_fence wait.
    const T = 1e12;
    const LIVE_MS = 90_000;
    // A's record at epoch 3, carrying every field a move must not keep: an orphan mark, a lapsed
    // live marker and its relay's version mark.
    const OWNED: BuildOwner = {
      host: 'hA',
      epoch: 3,
      liveAt: T - LIVE_MS,
      liveEpoch: 3,
      orphanAt: T - 1000,
      liveV: 2,
      liveVAt: T - LIVE_MS,
    };

    it('release by the owner at its epoch moves the record to {toHost, epoch + 1}, with no other field', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T, LIVE_MS)).toBe('moved');
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      await done();
    });

    it('release needs no orphan mark: a record with no marker moves', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', { host: 'hA', epoch: 3 });
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T, LIVE_MS)).toBe('moved');
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      await done();
    });

    it('release by a host that is not the owner is stale and writes nothing', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      expect(await owners.release('sha256:a', 'hB', 3, 'hC', T, LIVE_MS)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual(OWNED);
      await done();
    });

    it('release at another epoch is stale and writes nothing', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      expect(await owners.release('sha256:a', 'hA', 2, 'hB', T, LIVE_MS)).toBe('stale');
      expect(await owners.release('sha256:a', 'hA', 4, 'hB', T, LIVE_MS)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual(OWNED);
      await done();
    });

    it('release is held off by a marker liveMs - 1 old and goes through at liveMs', async () => {
      const { owners, seed, done } = await make();
      const fresh = { ...OWNED, liveAt: T - LIVE_MS + 1, liveVAt: T - LIVE_MS + 1 };
      await seed('sha256:a', fresh);
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T, LIVE_MS)).toBe('live');
      expect(await owners.get('sha256:a')).toEqual(fresh);
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T + 1, LIVE_MS)).toBe('moved');
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      await done();
    });

    it('release is held off by a fresh marker whatever its liveEpoch', async () => {
      // A marker is a relay's session on the build, whichever epoch it attached at: the guard is
      // the marker's age alone, never scoped to liveEpoch === epoch.
      const { owners, seed, done } = await make();
      const rec: BuildOwner = { host: 'hA', epoch: 0, liveAt: T - 1, liveEpoch: 3 };
      await seed('sha256:a', rec);
      expect(await owners.release('sha256:a', 'hA', 0, 'hB', T, LIVE_MS)).toBe('live');
      expect(await owners.get('sha256:a')).toEqual(rec);
      await done();
    });

    it('move, markOrphan and release refuse a time that is not finite, and write nothing', async () => {
      // NaN compares false, so a NaN now or liveMs would skip the live guard.
      const { owners, seed, done } = await make();
      const fresh = { ...OWNED, liveAt: T - 1, liveVAt: T - 1 };
      await seed('sha256:a', fresh);
      for (const [now, live] of [
        [NaN, LIVE_MS],
        [T, NaN],
        [Infinity, LIVE_MS],
        [T, -Infinity],
      ] as const) {
        await expect(owners.release('sha256:a', 'hA', 3, 'hB', now, live)).rejects.toThrow(
          RangeError,
        );
        await expect(owners.move('sha256:a', 3, 'hB', now, live, T - 1000)).rejects.toThrow(
          RangeError,
        );
        await expect(owners.markOrphan('sha256:a', 3, now, live)).rejects.toThrow(RangeError);
      }
      expect(await owners.get('sha256:a')).toEqual(fresh);
      await done();
    });

    it('release to its own owner throws RangeError and writes nothing', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      await expect(owners.release('sha256:a', 'hA', 3, 'hA', T, LIVE_MS)).rejects.toThrow(
        RangeError,
      );
      expect(await owners.get('sha256:a')).toEqual(OWNED);
      await done();
    });

    it('a release retried on an out-of-date view is stale, not a throw, even when toHost is the owner', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T, LIVE_MS)).toBe('moved');
      // A lost reply: the agent re-sends; the record is already {hB, 4}.
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T, LIVE_MS)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      await done();
    });

    it('release without a record is missing and writes nothing', async () => {
      const { owners, done } = await make();
      expect(await owners.release('sha256:none', 'hA', 0, 'hB', T, LIVE_MS)).toBe('missing');
      expect(await owners.get('sha256:none')).toBeUndefined();
      await done();
    });

    it("after a release the new owner's attach is admitted and the old host's refused", async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      expect(await owners.release('sha256:a', 'hA', 3, 'hB', T, LIVE_MS)).toBe('moved');
      expect(await owners.live('sha256:a', 'hA', 3, T + 1)).toBe('stale');
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      expect(await owners.live('sha256:a', 'hB', 4, T + 2)).toBe('ok');
      expect(relayCurrent((await owners.get('sha256:a'))!)).toBe(true);
      await done();
    });

    // Plan 4c final review C1: the builds one worker carries are released as one unit.
    const A = { buildId: 'sha256:a', fromHost: 'hA', epoch: 3 };
    const B = { buildId: 'sha256:b', fromHost: 'hA', epoch: 0 };

    it('releaseMany moves every build to toHost at its own epoch + 1, with no other field', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      await seed('sha256:b', { host: 'hA', epoch: 0, liveV: 2 });
      expect(await owners.releaseMany([A, B], 'hB', T, LIVE_MS)).toEqual({ result: 'moved' });
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      expect(await owners.get('sha256:b')).toEqual({ host: 'hB', epoch: 1 });
      await done();
    });

    it('releaseMany moves none when one build is live, stale or missing, and names that build', async () => {
      const B_OWNED: BuildOwner = { host: 'hA', epoch: 0, liveV: 2 };
      for (const [b, want] of [
        [{ ...B_OWNED, liveAt: T - 1, liveEpoch: 0, liveVAt: T - 1 }, 'live'],
        [{ ...B_OWNED, host: 'hC', epoch: 1 }, 'stale'],
        [{ ...B_OWNED, epoch: 2 }, 'stale'],
        [undefined, 'missing'],
      ] as const) {
        const { owners, seed, done } = await make();
        await seed('sha256:a', OWNED);
        if (b) await seed('sha256:b', b);
        // The refused build last, so a store that wrote before checking every build would show it.
        expect(await owners.releaseMany([A, B], 'hB', T, LIVE_MS)).toEqual({
          result: want,
          buildId: 'sha256:b',
        });
        expect(await owners.get('sha256:a')).toEqual(OWNED);
        expect(await owners.get('sha256:b')).toEqual(b);
        await done();
      }
    });

    it('releaseMany answers the first refused build in the order given', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', { ...OWNED, epoch: 9 });
      expect(await owners.releaseMany([B, A], 'hB', T, LIVE_MS)).toEqual({
        result: 'missing',
        buildId: 'sha256:b',
      });
      expect(await owners.releaseMany([A, B], 'hB', T, LIVE_MS)).toEqual({
        result: 'stale',
        buildId: 'sha256:a',
      });
      await done();
    });

    // Final review I1: the crash path moves the builds one worker carries as one unit.
    const MA = { buildId: 'sha256:a', fromEpoch: 3, expectOrphanAt: T - 1 };
    const MB = { buildId: 'sha256:b', fromEpoch: 0, expectOrphanAt: T - 2 };
    const ORPH_A: BuildOwner = { host: 'hA', epoch: 3, orphanAt: T - 1, liveV: 2 };
    const ORPH_B: BuildOwner = { host: 'hA', epoch: 0, orphanAt: T - 2 };

    it('moveMany moves every build at its own epoch + 1, each against its own orphanAt', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', ORPH_A);
      await seed('sha256:b', ORPH_B);
      expect(await owners.moveMany([MA, MB], 'hB', T, LIVE_MS)).toEqual({ result: 'moved' });
      expect(await owners.get('sha256:a')).toEqual({ host: 'hB', epoch: 4 });
      expect(await owners.get('sha256:b')).toEqual({ host: 'hB', epoch: 1 });
      await done();
    });

    it("moveMany moves none when one build's record is reset, live, stale or missing", async () => {
      for (const [b, want] of [
        [{ ...ORPH_B, orphanAt: T - 3 }, 'reset'],
        [{ host: 'hA', epoch: 0 }, 'reset'],
        [{ ...ORPH_B, liveAt: T - 1, liveEpoch: 0 }, 'live'],
        [{ ...ORPH_B, epoch: 1 }, 'stale'],
        [undefined, 'missing'],
      ] as const) {
        const { owners, seed, done } = await make();
        await seed('sha256:a', ORPH_A);
        if (b) await seed('sha256:b', b);
        expect(await owners.moveMany([MA, MB], 'hB', T, LIVE_MS)).toEqual({
          result: want,
          buildId: 'sha256:b',
        });
        expect(await owners.get('sha256:a')).toEqual(ORPH_A);
        expect(await owners.get('sha256:b')).toEqual(b);
        await done();
      }
    });

    it('moveMany refuses an empty list, a build listed twice, a time not finite and toHost an owner', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', ORPH_A);
      await seed('sha256:b', ORPH_B);
      await expect(owners.moveMany([], 'hB', T, LIVE_MS)).rejects.toThrow(RangeError);
      await expect(owners.moveMany([MA, MA], 'hB', T, LIVE_MS)).rejects.toThrow(RangeError);
      await expect(owners.moveMany([MA, MB], 'hB', NaN, LIVE_MS)).rejects.toThrow(RangeError);
      await expect(
        owners.moveMany([MA, { ...MB, expectOrphanAt: NaN }], 'hB', T, LIVE_MS),
      ).rejects.toThrow(RangeError);
      await expect(owners.moveMany([MA, MB], 'hA', T, LIVE_MS)).rejects.toThrow(RangeError);
      expect(await owners.get('sha256:a')).toEqual(ORPH_A);
      expect(await owners.get('sha256:b')).toEqual(ORPH_B);
      await done();
    });

    it('releaseMany refuses an empty list, a build listed twice, a time not finite and toHost an owner, writing nothing', async () => {
      const { owners, seed, done } = await make();
      await seed('sha256:a', OWNED);
      await seed('sha256:b', { host: 'hA', epoch: 0 });
      await expect(owners.releaseMany([], 'hB', T, LIVE_MS)).rejects.toThrow(RangeError);
      await expect(owners.releaseMany([A, A], 'hB', T, LIVE_MS)).rejects.toThrow(RangeError);
      await expect(owners.releaseMany([A, B], 'hB', NaN, LIVE_MS)).rejects.toThrow(RangeError);
      await expect(owners.releaseMany([A, B], 'hB', T, Infinity)).rejects.toThrow(RangeError);
      await expect(owners.releaseMany([A, B], 'hA', T, LIVE_MS)).rejects.toThrow(RangeError);
      expect(await owners.get('sha256:a')).toEqual(OWNED);
      expect(await owners.get('sha256:b')).toEqual({ host: 'hA', epoch: 0 });
      await done();
    });
  });
}

ownersContract('memory', async () => memory());
ownersContract('redis', async () => isolated());

describe('RedisBuildOwners', () => {
  it('a live write and a move racing on one record never both succeed', async () => {
    // The move goes through a second connection, as another control-plane or relay process would,
    // and the two calls are issued in alternating order, so neither always reaches Redis first.
    const other = client.duplicate();
    await other.connect();
    const { key, owners, done } = isolated();
    const mover = new RedisBuildOwners(other as unknown as OwnerRedisLike, key);
    const t = 1_000_000;
    for (let round = 0; round < 50; round++) {
      const id = `sha256:race-${round}`;
      await owners.ensure(id, 'h1');
      await owners.live(id, 'h1', 0, 0); // old: t - 0 >= 90_000
      await owners.markOrphan(id, 0, t, 90_000);
      const liveFirst = round % 2 === 0;
      const moving = () => mover.move(id, 0, 'h2', t, 90_000, t);
      const first = liveFirst ? owners.live(id, 'h1', 0, t) : moving();
      const second = liveFirst ? moving() : owners.live(id, 'h1', 0, t);
      const [a, b] = await Promise.all([first, second]);
      const [live, move] = liveFirst ? [a, b] : [b, a];
      const rec = await owners.get(id);
      if (live === 'ok') {
        // The live write cleared the orphan the move waited on.
        expect(move).toBe('reset');
        expect(rec).toEqual({
          host: 'h1',
          epoch: 0,
          liveAt: t,
          liveEpoch: 0,
          liveV: 2,
          liveVAt: t,
        });
      } else {
        expect([live, move]).toEqual(['stale', 'moved']);
        expect(rec).toEqual({ host: 'h2', epoch: 1 });
      }
    }
    other.destroy();
    await done();
  });

  it('a live write and a mark racing on one record never leave orphanAt beside a fresh marker', async () => {
    // As the live/move race: the mark goes through a second connection, in alternating order.
    const other = client.duplicate();
    await other.connect();
    const { key, owners, done } = isolated();
    const sweep = new RedisBuildOwners(other as unknown as OwnerRedisLike, key);
    const t = 1_000_000;
    for (let round = 0; round < 50; round++) {
      const id = `sha256:mark-${round}`;
      await owners.ensure(id, 'h1');
      await owners.live(id, 'h1', 0, 0); // old: t - 0 >= 90_000
      const liveFirst = round % 2 === 0;
      const first = liveFirst ? owners.live(id, 'h1', 0, t) : sweep.markOrphan(id, 0, t, 90_000);
      const second = liveFirst ? sweep.markOrphan(id, 0, t, 90_000) : owners.live(id, 'h1', 0, t);
      const [a, b] = await Promise.all([first, second]);
      const [live, mark] = liveFirst ? [a, b] : [b, a];
      expect(live).toBe('ok');
      expect(['live', 'marked']).toContain(mark);
      const rec = (await owners.get(id))!;
      if (rec.orphanAt !== undefined) {
        expect(rec.orphanAt - rec.liveAt!).toBeGreaterThanOrEqual(90_000);
      }
    }
    other.destroy();
    await done();
  });

  it('throws on a malformed stored value', async () => {
    const { key, owners, done } = isolated();
    await client.hSet(key, 'sha256:bad', JSON.stringify({ host: 'h1', epoch: -1 }));
    await client.hSet(key, 'sha256:junk', 'not json');
    await client.hSet(key, 'sha256:late', JSON.stringify({ host: 'h1', epoch: 0, liveAt: 'x' }));
    await client.hSet(key, 'sha256:ok', JSON.stringify({ host: 'h1', epoch: 0, orphanAt: 1 }));
    await client.hSet(
      key,
      'sha256:lep',
      JSON.stringify({ host: 'h1', epoch: 0, liveAt: 1, liveEpoch: 1.5 }),
    );
    await expect(owners.get('sha256:lep')).rejects.toThrow(
      'build owner record for sha256:lep is malformed',
    );
    await expect(owners.clearLive('sha256:lep', 'h1', 1)).rejects.toThrow(
      'build owner record for sha256:lep is malformed',
    );
    await expect(owners.get('sha256:late')).rejects.toThrow(
      'build owner record for sha256:late is malformed',
    );
    await expect(owners.move('sha256:late', 0, 'h2', 1, 90_000, 1)).rejects.toThrow(
      'build owner record for sha256:late is malformed',
    );
    await expect(owners.get('sha256:bad')).rejects.toThrow(
      'build owner record for sha256:bad is malformed',
    );
    await expect(owners.get('sha256:junk')).rejects.toThrow(
      'build owner record for sha256:junk is malformed',
    );
    await expect(owners.live('sha256:bad', 'h1', 0, 1)).rejects.toThrow(
      'build owner record for sha256:bad is malformed',
    );
    await expect(owners.move('sha256:junk', 0, 'h2', 1, 90_000, 1)).rejects.toThrow(
      'build owner record for sha256:junk is malformed',
    );
    await expect(owners.release('sha256:junk', 'h1', 0, 'h2', 1, 90_000)).rejects.toThrow(
      'build owner record for sha256:junk is malformed',
    );
    await expect(owners.release('sha256:late', 'h1', 0, 'h2', 1, 90_000)).rejects.toBeInstanceOf(
      MalformedOwnerRecord,
    );
    await expect(
      owners.releaseMany(
        [
          { buildId: 'sha256:ok', fromHost: 'h1', epoch: 0 },
          { buildId: 'sha256:junk', fromHost: 'h1', epoch: 0 },
        ],
        'h2',
        1,
        90_000,
      ),
    ).rejects.toThrow('build owner record for sha256:junk is malformed');
    expect(await owners.get('sha256:ok')).toEqual({ host: 'h1', epoch: 0, orphanAt: 1 });
    await expect(
      owners.moveMany(
        [
          { buildId: 'sha256:ok', fromEpoch: 0, expectOrphanAt: 1 },
          { buildId: 'sha256:junk', fromEpoch: 0, expectOrphanAt: 1 },
        ],
        'h2',
        1,
        90_000,
      ),
    ).rejects.toThrow('build owner record for sha256:junk is malformed');
    await expect(owners.markOrphan('sha256:junk', 0, 1, 90_000)).rejects.toThrow(
      'build owner record for sha256:junk is malformed',
    );
    await expect(owners.clearOrphan('sha256:junk', 0)).rejects.toThrow(
      'build owner record for sha256:junk is malformed',
    );
    // Typed, from parse() and from a script's verdict alike, so orphanRefusal can tell it from an
    // outage (#1453).
    await expect(owners.get('sha256:junk')).rejects.toBeInstanceOf(MalformedOwnerRecord);
    await expect(owners.clearOrphan('sha256:junk', 0)).rejects.toMatchObject({
      name: 'MalformedOwnerRecord',
      buildId: 'sha256:junk',
    });
    await done();
  });

  it('reads a liveV that is not a whole number of at least 1, or a non-number liveVAt, as malformed', async () => {
    const { key, owners, done } = isolated();
    for (const [id, extra] of [
      ['sha256:v0', { liveV: 0 }],
      ['sha256:vf', { liveV: 2.5 }],
      ['sha256:vs', { liveV: '2' }],
      ['sha256:va', { liveV: 2, liveVAt: 'x' }],
    ] as const) {
      await client.hSet(key, id, JSON.stringify({ host: 'h1', epoch: 0, ...extra }));
      await expect(owners.get(id)).rejects.toThrow(`build owner record for ${id} is malformed`);
      await expect(owners.live(id, 'h1', 0, 1)).rejects.toThrow(
        `build owner record for ${id} is malformed`,
      );
    }
    await done();
  });

  it("an older relay's live write keeps the mark but moves liveAt off liveVAt", async () => {
    // A plan-2/3 relay's script decodes and re-encodes the record, so it keeps fields it does not
    // know: liveV stays, and only liveAt and liveVAt disagreeing tell its write from this one's.
    const { key, owners, done } = isolated();
    await client.hSet(
      key,
      'sha256:old',
      JSON.stringify({ host: 'h1', epoch: 0, liveAt: 5000, liveEpoch: 0, liveV: 2, liveVAt: 1000 }),
    );
    expect(await owners.get('sha256:old')).toEqual({
      host: 'h1',
      epoch: 0,
      liveAt: 5000,
      liveEpoch: 0,
      liveV: 2,
      liveVAt: 1000,
    });
    expect(relayCurrent((await owners.get('sha256:old'))!)).toBe(false);
    // This release's write puts them back together.
    expect(await owners.live('sha256:old', 'h1', 0, 6000)).toBe('ok');
    expect(relayCurrent((await owners.get('sha256:old'))!)).toBe(true);
    await done();
  });

  it("clearLive after an older relay's live write drops the mark: no liveAt left beside a stale liveVAt", async () => {
    // A mixed rollout: an older relay wrote liveAt last, then this release's teardown cleared it.
    // Keeping {liveV: 2, liveVAt} with no liveAt would read as current; the clear must not.
    const old = { host: 'h1', epoch: 0, liveAt: 5000, liveEpoch: 0, liveV: 2, liveVAt: 1000 };
    const { key, owners, done } = isolated();
    await client.hSet(key, 'sha256:old', JSON.stringify(old));
    const memory = new MemoryBuildOwners();
    (memory as unknown as { recs: Map<string, unknown> }).recs.set('sha256:old', { ...old });
    for (const o of [owners, memory]) {
      expect(relayCurrent((await o.get('sha256:old'))!)).toBe(false);
      await o.clearLive('sha256:old', 'h1', 0);
      expect(await o.get('sha256:old')).toEqual({ host: 'h1', epoch: 0 });
      expect(relayCurrent((await o.get('sha256:old'))!)).toBe(false);
    }
    await done();
  });

  it('reads a non-number orphanAt as malformed', async () => {
    const { key, owners, done } = isolated();
    await client.hSet(key, 'sha256:orph', JSON.stringify({ host: 'h1', epoch: 0, orphanAt: 'x' }));
    await expect(owners.get('sha256:orph')).rejects.toThrow(
      'build owner record for sha256:orph is malformed',
    );
    await expect(owners.markOrphan('sha256:orph', 0, 1, 90_000)).rejects.toThrow(
      'build owner record for sha256:orph is malformed',
    );
    await expect(owners.live('sha256:orph', 'h1', 0, 1)).rejects.toThrow(
      'build owner record for sha256:orph is malformed',
    );
    await done();
  });

  it('all skips a malformed field and names it, answering the good records', async () => {
    const { key, owners, done } = isolated();
    await owners.ensure('sha256:a', 'h1');
    await owners.markOrphan('sha256:a', 0, 1_766_000_000_000, 90_000);
    await owners.ensure('sha256:b', 'h2');
    await client.hSet(key, 'sha256:junk', 'not json');
    expect(await owners.all()).toEqual({
      owners: new Map([
        ['sha256:a', { host: 'h1', epoch: 0, orphanAt: 1_766_000_000_000 }],
        ['sha256:b', { host: 'h2', epoch: 0 }],
      ]),
      malformed: ['sha256:junk'],
    });
    await done();
  });
});
