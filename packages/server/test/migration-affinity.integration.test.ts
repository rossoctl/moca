// A migration's affinity move (host failover plan 5, final review I2) end to end: the control
// plane's OwnershipIndex.pointAffinity writes the data plane's affinity on a real Redis, and the
// harness's selectPoolSandbox, through its own RedisAffinityStore on that Redis, then places the
// session's next turn where its workspace is. A combined-profile session pinned to an `imported:`
// build selects by template alone (the exchange forwards no build), so without the move an undo's
// session follows its affinity to the replica, still attached and of the same template, and a
// forward migration's session waits out the stopped old worker's grace, then resets.
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnershipIndex, type CpRedisLike } from '@moca/control-plane';
import { RedisAffinityStore } from '@moca/harness/sandbox-affinity';
import type { SandboxRecord } from '@moca/harness/pool-records';
import type { LeaseStore } from '@moca/harness/sandbox-lease';
import { SandboxAffinityPendingError, selectPoolSandbox } from '@moca/harness/select-sandbox';

// Needs Redis on 6379, as the workload tests do; CI provides a redis:7 service.
const URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const client = createClient({ url: URL });
const affinity = new RedisAffinityStore(URL);
beforeAll(async () => void (await client.connect()));
afterAll(async () => {
  client.destroy();
  await affinity.close();
});

const OLD = 'sbx_default';
const REPLICA = 'sbx_default_0123456789ab';
const rec = (id: string): SandboxRecord => ({
  sandboxId: id,
  labels: { 'moca.dev/template': 'default' },
  capabilities: [],
  capacityMax: 4,
  transport: 'grpc',
});
const lease: LeaseStore = {
  load: async () => 0,
  acquire: async () => true,
  heartbeat: async () => {},
  release: async () => {},
};
const fakeTransport = {
  exec: async () => ({ stdout: Buffer.alloc(0), exitCode: 0, truncated: false }),
  close: async () => {},
  fastTier: 'per-call-exec' as const,
};
const ENV = {
  KAGENTI_SANDBOX_POOL_SELECTOR: 'app=sbx',
  SH_SANDBOX_DISCOVERY: 'records',
  REDIS_URL: URL,
} as NodeJS.ProcessEnv;
/** The session's next turn: template `default`, no build (an `imported:` pin forwards none). */
const select = (sid: string, attached: string[]) =>
  selectPoolSandbox(
    ENV,
    '/h',
    sid,
    { cap: 2, ttlMs: 3_600_000, remoteSandbox: true, template: 'default' },
    {
      records: {
        put: async () => {},
        remove: async () => {},
        list: async () => attached.map(rec),
      },
      lease,
      makeExecClient: () => ({}) as never,
      makeTransport: () => fakeTransport,
      affinity,
    },
  );

describe('a migration moves the affinity, and the harness follows it (plan 5, final review I2)', () => {
  const index = new OwnershipIndex(client as unknown as CpRedisLike);

  it("undo: the session's next turn goes back to the old worker, not to the still-attached replica", async () => {
    const sid = `test-mig-aff-${randomUUID()}`;
    try {
      // Its last turn ran on the replica, after the migration.
      await client.set(
        `sh:sandbox:affinity:${sid}`,
        JSON.stringify({ sandboxId: REPLICA, tier: '' }),
      );
      expect((await select(sid, [OLD, REPLICA]))?.sandboxId).toBe(REPLICA);
      expect(await index.pointAffinity(sid, REPLICA, OLD)).toBe(true);
      const got = await select(sid, [OLD, REPLICA]);
      expect(got?.sandboxId).toBe(OLD);
      expect(got?.workspaceReset).toBeUndefined();
    } finally {
      await client.del(`sh:sandbox:affinity:${sid}`);
    }
  });

  it('done: the next turn goes to the target, with no wait for the stopped old worker and no reset', async () => {
    const sid = `test-mig-aff-${randomUUID()}`;
    try {
      await client.set(`sh:sandbox:affinity:${sid}`, JSON.stringify({ sandboxId: OLD, tier: '' }));
      // The old worker stopped (not attached): without the move, the grace, then a reset.
      await expect(select(sid, [REPLICA])).rejects.toBeInstanceOf(SandboxAffinityPendingError);
      expect(await index.pointAffinity(sid, OLD, REPLICA)).toBe(true);
      const got = await select(sid, [REPLICA]);
      expect(got?.sandboxId).toBe(REPLICA);
      expect(got?.workspaceReset).toBeUndefined();
    } finally {
      await client.del([`sh:sandbox:affinity:${sid}`, `sh:sandbox:detached:${OLD}`]);
    }
  });
});
