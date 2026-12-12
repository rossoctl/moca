import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import type { MySetting, MySettingsView } from '../src/my-settings.js';
import { ProvenanceStore } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import {
  DEFAULT_POLICY,
  policyProblems,
  quotaFor,
  sandboxCapFor,
  type Policy,
} from '../src/template-policy.js';
import { admin, alice, bob, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// A per-user live-sandbox cap within the deployment's (#1208): a template quota's `sandboxes`, the
// default's or one subject's, never above SH_SANDBOX_MAX_PER_SUBJECT.

let seq = 0;
async function setup(
  over: { maxPerSubject?: number; policy?: Partial<Policy> } = {},
): Promise<TestDeps> {
  const dir = mkdtempSync(join(tmpdir(), 'cp-sbxcap-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const base = makeDeps().config.sandbox!;
  const d = makeDeps({
    newId: () => (++seq).toString(16).padStart(26, '0'),
    templates: new FileTemplateCatalog({
      dir,
      declared: [{ id: 'default', worker: 'sbx_default', description: 'default', tools: [] }],
      provenance,
      now: () => NOW_MS,
    }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    config: {
      routeProfile: 'sandbox',
      sandbox: { ...base, maxPerSubject: over.maxPerSubject ?? 3 },
    },
  });
  await d.policy!.set({ ...DEFAULT_POLICY, ...over.policy }, admin.sub);
  return d;
}

const putQuota = (d: TestDeps, subject: string, body: unknown, expect?: unknown) =>
  HANDLERS.putQuota!(
    ctx({
      principal: admin,
      params: { subject },
      body,
      ...(expect !== undefined
        ? { query: new URLSearchParams({ expect: JSON.stringify(expect) }) }
        : {}),
    }),
    d,
  );
const putPolicy = (d: TestDeps, body: Policy) =>
  HANDLERS.putPolicy!(ctx({ principal: admin, body }), d);
const dryRunPolicy = (d: TestDeps, body: Policy) =>
  HANDLERS.dryRunPolicy!(ctx({ principal: admin, body }), d);
const create = (d: TestDeps, principal = alice) =>
  HANDLERS.createSandbox!(ctx({ principal, body: { template: 'default' } }), d);
const quota = async (d: TestDeps, principal = alice) =>
  ((await HANDLERS.getQuota!(ctx({ principal }), d)).body as { sandboxes: unknown }).sandboxes;
const mine = async (d: TestDeps, principal = alice) =>
  (await HANDLERS.getMySettings!(ctx({ principal }), d)).body as MySettingsView;
const entry = (v: MySettingsView, key: string): MySetting | undefined =>
  v.settings.find((s) => s.key === key);
const stored = async (d: TestDeps) => (await d.policy!.current()).policy;

describe('a per-user live-sandbox cap (#1208)', () => {
  it("is the deployment's cap while no quota sets one", async () => {
    const d = await setup();
    expect(await quota(d)).toEqual({ limit: 3, used: 0, source: 'settings' });
    const v = await mine(d);
    expect(entry(v, 'quota.sandboxes')).toMatchObject({
      scope: 'user',
      value: { limit: 3, used: 0 },
      source: 'env:SH_SANDBOX_MAX_PER_SUBJECT',
      writeRole: 'admin',
    });
    expect(entry(v, 'sandbox.maxPerSubject')?.value).toEqual({ limit: 3, used: 0 });
  });

  it("caps one subject at its override, and leaves the others at the deployment's", async () => {
    const d = await setup();
    const r = await putQuota(d, alice.sub, { sandboxes: 1 });
    expect(r.body).toMatchObject({ subject: admin.sub, quota: { sandboxes: 1 } });
    await create(d);
    await expect(create(d)).rejects.toMatchObject({
      code: 'quota_exceeded',
      message: 'at most 1 live sandboxes per user',
    });
    expect(await quota(d)).toEqual({ limit: 1, used: 1, source: 'subject' });
    // Bob has no override: three, as before.
    for (let i = 0; i < 3; i++) await create(d, bob);
    await expect(create(d, bob)).rejects.toMatchObject({
      message: 'at most 3 live sandboxes per user',
    });
    // The user read: the caller's own cap, and the deployment's ceiling beside it.
    const v = await mine(d);
    expect(entry(v, 'quota.sandboxes')).toMatchObject({
      value: { limit: 1, used: 1 },
      source: 'policy:quotaBySubject',
      writer: `mocactl sbx templates quota ${alice.sub} --sandboxes N (an admin), up to sandbox.maxPerSubject`,
    });
    expect(entry(v, 'sandbox.maxPerSubject')?.value).toEqual({ limit: 3, used: 1 });
  });

  it('takes the default quota for everyone without an override, and 0 allows no live sandbox', async () => {
    const d = await setup();
    await putQuota(d, 'default', { sandboxes: 2 });
    await putQuota(d, bob.sub, { sandboxes: 0 });
    await create(d);
    await create(d);
    await expect(create(d)).rejects.toMatchObject({
      message: 'at most 2 live sandboxes per user',
    });
    expect(await quota(d)).toEqual({ limit: 2, used: 2, source: 'default' });
    expect(entry(await mine(d), 'quota.sandboxes')?.source).toBe('policy:quota');
    await expect(create(d, bob)).rejects.toMatchObject({ code: 'quota_exceeded' });
    // A new override does not copy the default's sandboxes: bob's has its own, a new one has none.
    expect((await stored(d)).quotaBySubject?.[bob.sub]?.sandboxes).toBe(0);
    await putQuota(d, 'github:4242', { active: 2 });
    expect((await stored(d)).quotaBySubject?.['github:4242']).not.toHaveProperty('sandboxes');
  });

  it("refuses a cap above the deployment's, in a quota write and a policy write", async () => {
    const d = await setup();
    for (const target of [alice.sub, 'default'])
      await expect(putQuota(d, target, { sandboxes: 4 })).rejects.toMatchObject({
        code: 'invalid_request',
        message: expect.stringContaining('SH_SANDBOX_MAX_PER_SUBJECT, 3'),
      });
    const pol = await stored(d);
    await expect(
      putPolicy(d, { ...pol, quotaBySubject: { [alice.sub]: { ...pol.quota, sandboxes: 4 } } }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      putPolicy(d, { ...pol, quota: { ...pol.quota, sandboxes: 4 } }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    // The policy write's dry run (#1206) refuses it as the write does.
    await expect(
      dryRunPolicy(d, { ...pol, quota: { ...pol.quota, sandboxes: 4 } }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('SH_SANDBOX_MAX_PER_SUBJECT, 3'),
    });
    // At the cap is allowed.
    expect((await putQuota(d, alice.sub, { sandboxes: 3 })).status).toBe(200);
    expect(
      (await putPolicy(d, { ...(await stored(d)), quota: { ...pol.quota, sandboxes: 3 } })).status,
    ).toBe(200);
  });

  it('reads a value stored above a ceiling lowered since as the ceiling, and lets other writes through', async () => {
    // Stored while the deployment allowed 5 (the store does not know the ceiling).
    const d = await setup({
      maxPerSubject: 2,
      policy: {
        quotaBySubject: { [alice.sub]: { ...DEFAULT_POLICY.quota, sandboxes: 5 } },
      },
    });
    expect(await quota(d)).toEqual({ limit: 2, used: 0, source: 'settings' });
    await create(d);
    await create(d);
    await expect(create(d)).rejects.toMatchObject({
      message: 'at most 2 live sandboxes per user',
    });
    // Another subject's quota, and a policy write that keeps alice's value, are not refused for it.
    expect((await putQuota(d, bob.sub, { sandboxes: 1 })).status).toBe(200);
    expect((await putPolicy(d, { ...(await stored(d)), maintenance: false })).status).toBe(200);
    // Her own write that keeps the value (another counter) is not refused either; a new one is.
    expect((await putQuota(d, alice.sub, { active: 2 })).status).toBe(200);
    await expect(putQuota(d, alice.sub, { sandboxes: 4 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('restores the default on --clear, and compares sandboxes in a compare-and-set', async () => {
    const d = await setup();
    await putQuota(d, alice.sub, { sandboxes: 1 });
    const read = (await stored(d)).quotaBySubject![alice.sub]!;
    // An expect without sandboxes is not the quota now.
    const { sandboxes: _s, ...without } = read;
    await expect(putQuota(d, alice.sub, { sandboxes: 2 }, without)).rejects.toMatchObject({
      code: 'quota_changed',
    });
    expect((await putQuota(d, alice.sub, { sandboxes: 2 }, read)).status).toBe(200);
    const before = (await d.provenance!.chain('policy')).length;
    expect((await putQuota(d, alice.sub, null)).status).toBe(200);
    expect(await quota(d)).toEqual({ limit: 3, used: 0, source: 'settings' });
    // Each change is a policy record.
    expect((await d.provenance!.chain('policy')).length).toBe(before + 1);
  });

  it('checks the cap against the policy the client read: a stale expect is policy_changed first', async () => {
    const d = await setup();
    const pol = await stored(d);
    const stale = `sha256:${'0'.repeat(64)}`;
    const over = { ...pol, quota: { ...pol.quota, sandboxes: 4 } };
    const records = (await d.provenance!.chain('policy')).length;
    for (const handler of [HANDLERS.putPolicy!, HANDLERS.dryRunPolicy!])
      await expect(
        handler(
          ctx({ principal: admin, body: over, query: new URLSearchParams({ expect: stale }) }),
          d,
        ),
      ).rejects.toMatchObject({ code: 'policy_changed' });
    // Nothing written or recorded.
    expect(await stored(d)).toEqual(pol);
    expect((await d.provenance!.chain('policy')).length).toBe(records);
  });

  it('quotaFor and sandboxCapFor fall back as memoryMib does, within the ceiling', () => {
    const pol: Policy = {
      ...DEFAULT_POLICY,
      quota: { ...DEFAULT_POLICY.quota, sandboxes: 2 },
      quotaBySubject: {
        [alice.sub]: { templates: 1, buildsQueued: 1, active: 1, sandboxes: 1 },
        [bob.sub]: { templates: 1, buildsQueued: 1, active: 1 },
      },
    };
    expect(quotaFor(pol, alice.sub).sandboxes).toBe(1);
    expect(quotaFor(pol, bob.sub).sandboxes).toBe(2);
    expect(quotaFor(DEFAULT_POLICY, bob.sub)).not.toHaveProperty('sandboxes');
    expect(sandboxCapFor(pol, alice.sub, 3)).toEqual({ limit: 1, source: 'subject' });
    expect(sandboxCapFor(pol, bob.sub, 3)).toEqual({ limit: 2, source: 'default' });
    expect(sandboxCapFor(pol, bob.sub, 1)).toEqual({ limit: 1, source: 'settings' });
    expect(sandboxCapFor(DEFAULT_POLICY, bob.sub, 3)).toEqual({ limit: 3, source: 'settings' });
  });

  it('policyProblems refuses a sandboxes that is not a whole number', () => {
    for (const bad of [-1, 1.5, '2'])
      expect(
        policyProblems({
          ...DEFAULT_POLICY,
          quota: { ...DEFAULT_POLICY.quota, sandboxes: bad as number },
        }),
      ).toContain('quota.sandboxes, when set, must be a whole number');
    expect(
      policyProblems({
        ...DEFAULT_POLICY,
        quotaBySubject: {
          [alice.sub]: { templates: 1, buildsQueued: 1, active: 1, sandboxes: -1 },
        },
      }).join(),
    ).toContain(`quotaBySubject.${alice.sub} must hold whole numbers`);
    expect(
      policyProblems({
        ...DEFAULT_POLICY,
        quotaBySubject: {
          [alice.sub]: { templates: 1, buildsQueued: 1, active: 1, sandboxes: 0 },
        },
      }),
    ).toEqual([]);
  });
});
