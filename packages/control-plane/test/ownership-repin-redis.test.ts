// The migration's session repin (host failover plan 5, Task 8 review M1) against a real Redis:
// REPIN_SESSION_LUA rewrites a session's pin only while it names the old build, and the build
// index follows. The fake (helpers/fake-redis.ts) mirrors the script; this pins the script itself.
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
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
        await index.repinSession(a.sessionId, FROM, { buildId: TO, template: 'default' }),
      ).toBe(true);
      expect(await index.get(a.sessionId)).toEqual({
        ...a,
        sandboxTemplate: 'default',
        sandboxBuildId: TO,
      });
      expect(await index.sessionsOnBuild(TO)).toEqual([a.sessionId]);
      expect(await index.sessionsOnBuild(FROM)).toEqual([]);
      expect(
        await index.repinSession(a.sessionId, FROM, { buildId: TO, template: 'default' }),
      ).toBe(false);
      expect(
        await index.repinSession(other.sessionId, FROM, { buildId: TO, template: 'default' }),
      ).toBe(false);
      expect(await index.get(other.sessionId)).toEqual(other);
      // A session that is gone is not brought back as a partial hash.
      expect(
        await index.repinSession(`test-repin-${randomUUID()}`, FROM, {
          buildId: TO,
          template: 'x',
        }),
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
});
