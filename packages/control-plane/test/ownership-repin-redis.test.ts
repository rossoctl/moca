// The migration's session repin (host failover plan 5, Task 8 review M1) against a real Redis:
// REPIN_SESSION_LUA rewrites a session's pin only while it names the old build, and the build
// index follows. The fake (helpers/fake-redis.ts) mirrors the script; this pins the script itself.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AFFINITY_TTL_MS,
  affinityKey,
  buildSessionsKey,
  ownerKey,
  OwnershipIndex,
  sessionKey,
  type CpRedisLike,
  type SessionRecord,
} from '../src/ownership.js';

// Needs Redis on 6379, as sandbox-redis.test.ts does; CI provides a redis:7 service.
const client = createClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
beforeAll(async () => void (await client.connect()));
afterAll(async () => void client.destroy());

const FROM = `imported:${randomUUID()}`;
const TO = `sha256:${randomUUID()}`;

const session = (over: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId: `test-repin-${randomUUID()}`,
  owner: 'github:1',
  tenant: 'github:1',
  createdAt: 100,
  state: 'active',
  poolSelector: null,
  credentialName: 'c',
  configRef: null,
  tombstone: false,
  sandboxTier: '',
  sandboxTemplate: 'default-w2',
  sandboxBuildId: FROM,
  ...over,
});

describe('OwnershipIndex.repinSession on Redis (plan 5, review M1)', () => {
  it('repins only a session pinned to the old build; the build index follows; a second run is a no-op', async () => {
    const index = new OwnershipIndex(client as unknown as CpRedisLike);
    const a = session();
    const other = session({ sandboxBuildId: `sha256:${randomUUID()}` });
    const keys = [sessionKey(a.sessionId), sessionKey(other.sessionId)];
    try {
      await index.create(a);
      await index.create(other);
      expect(await index.sessionsOnBuild(FROM)).toEqual([a.sessionId]);
      expect(
        await index.repinSession(
          a.sessionId,
          { buildId: FROM, template: '' },
          { buildId: TO, template: 'default' },
        ),
      ).toBe(true);
      expect(await index.get(a.sessionId)).toEqual({
        ...a,
        sandboxTemplate: 'default',
        sandboxBuildId: TO,
      });
      expect(await index.sessionsOnBuild(TO)).toEqual([a.sessionId]);
      expect(await index.sessionsOnBuild(FROM)).toEqual([]);
      expect(
        await index.repinSession(
          a.sessionId,
          { buildId: FROM, template: '' },
          { buildId: TO, template: 'default' },
        ),
      ).toBe(false);
      expect(
        await index.repinSession(
          other.sessionId,
          { buildId: FROM, template: '' },
          { buildId: TO, template: 'default' },
        ),
      ).toBe(false);
      expect(await index.get(other.sessionId)).toEqual(other);
      // A session that is gone is not brought back as a partial hash.
      expect(
        await index.repinSession(
          `test-repin-${randomUUID()}`,
          { buildId: FROM, template: '' },
          {
            buildId: TO,
            template: 'x',
          },
        ),
      ).toBe(false);
    } finally {
      await client.del([
        ...keys,
        buildSessionsKey(FROM),
        buildSessionsKey(TO),
        buildSessionsKey(other.sandboxBuildId!),
      ]);
      await client.zRem(ownerKey('github:1'), [a.sessionId, other.sessionId]);
    }
  });

  it('repins a session with no build (made before a store) by its template, only when asked to, into the index', async () => {
    const index = new OwnershipIndex(client as unknown as CpRedisLike);
    const u = session({ sandboxBuildId: undefined });
    try {
      await index.create(u);
      expect(await index.sessionsOnBuild(FROM)).toEqual([]);
      // Pinned-only (no template given): left.
      expect(
        await index.repinSession(
          u.sessionId,
          { buildId: FROM, template: '' },
          { buildId: TO, template: 'default' },
        ),
      ).toBe(false);
      // Another template: left.
      expect(
        await index.repinSession(
          u.sessionId,
          { buildId: FROM, template: 'other' },
          { buildId: TO, template: 'default' },
        ),
      ).toBe(false);
      expect(
        await index.repinSession(
          u.sessionId,
          { buildId: FROM, template: 'default-w2' },
          { buildId: TO, template: 'default' },
        ),
      ).toBe(true);
      expect(await index.get(u.sessionId)).toMatchObject({
        sandboxTemplate: 'default',
        sandboxBuildId: TO,
      });
      // The index moved in the same script: listed under the target at its createdAt.
      expect(await client.zScore(buildSessionsKey(TO), u.sessionId)).toBe(100);
    } finally {
      await client.del([sessionKey(u.sessionId), buildSessionsKey(TO), buildSessionsKey(FROM)]);
      await client.zRem(ownerKey('github:1'), [u.sessionId]);
    }
  });

  it('scanSessionIds lists session hashes, not their runtime hashes', async () => {
    const index = new OwnershipIndex(client as unknown as CpRedisLike);
    const a = session();
    try {
      await index.create(a);
      await index.putRuntime(a.sessionId, { harnessPod: 'pod-1' });
      expect(await client.exists(`${sessionKey(a.sessionId)}:runtime`)).toBe(1);
      const ids = await index.scanSessionIds();
      expect(ids).toContain(a.sessionId);
      expect(ids.some((id) => id.includes(':'))).toBe(false);
    } finally {
      await client.del([
        sessionKey(a.sessionId),
        `${sessionKey(a.sessionId)}:runtime`,
        buildSessionsKey(FROM),
      ]);
      await client.zRem(ownerKey('github:1'), [a.sessionId]);
    }
  });
});

describe('OwnershipIndex.pointAffinity on Redis (plan 5, final review I2)', () => {
  it('moves an entry naming the old worker, its tier and TTL kept; writes one where none is; leaves one naming another sandbox', async () => {
    const index = new OwnershipIndex(client as unknown as CpRedisLike);
    const [a, b, c, bad] = ['a', 'b', 'c', 'bad'].map((x) => `test-aff-${x}-${randomUUID()}`);
    try {
      await client.set(affinityKey(a!), JSON.stringify({ sandboxId: 'sbx_old', tier: 'fast' }), {
        PX: 3_600_000,
      });
      await client.set(affinityKey(b!), JSON.stringify({ sandboxId: 'sbx_other', tier: '' }));
      await client.set(affinityKey(bad!), 'not json');
      expect(await index.pointAffinity(a!, 'sbx_old', 'sbx_new')).toBe(true);
      expect(JSON.parse((await client.get(affinityKey(a!)))!)).toEqual({
        sandboxId: 'sbx_new',
        tier: 'fast',
      });
      const ttl = await client.pTTL(affinityKey(a!));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(3_600_000);
      expect(await index.pointAffinity(b!, 'sbx_old', 'sbx_new')).toBe(false);
      expect(JSON.parse((await client.get(affinityKey(b!)))!).sandboxId).toBe('sbx_other');
      expect(await index.pointAffinity(c!, 'sbx_old', 'sbx_new')).toBe(true);
      expect(JSON.parse((await client.get(affinityKey(c!)))!)).toEqual({
        sandboxId: 'sbx_new',
        tier: '',
      });
      expect(await client.pTTL(affinityKey(c!))).toBeGreaterThan(AFFINITY_TTL_MS - 60_000);
      // A corrupt entry is repaired, as the harness's own claim repairs it.
      expect(await index.pointAffinity(bad!, 'sbx_old', 'sbx_new')).toBe(true);
      // A second run changes nothing.
      expect(await index.pointAffinity(a!, 'sbx_old', 'sbx_new')).toBe(false);
    } finally {
      await client.del([a!, b!, c!, bad!].map(affinityKey));
    }
  });

  it("is the harness's key (sandbox-affinity.ts affinityKey)", () => {
    const src = readFileSync(
      resolve(__dirname, '../../../harness/src/sandbox-affinity.ts'),
      'utf8',
    );
    expect(src).toContain('return `sh:sandbox:affinity:${sessionId}`;');
    expect(affinityKey('s1')).toBe('sh:sandbox:affinity:s1');
  });
});
