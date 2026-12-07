import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, memoryFor, policyProblems, type Policy } from '../src/template-policy.js';
import { admin, alice, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// The memory allowance (spec 2026-12-04 §5.1): quota.memoryMib in the policy, how it is read
// (memoryFor), and the quota writes that set it. Kept apart from activation.test.ts, which is
// already large; the same helper pattern as its describe `admin quotas (§5.2)`.

const pol = (quota: Partial<Policy['quota']>, over?: Record<string, Policy['quota']>): Policy => ({
  ...DEFAULT_POLICY,
  quota: { ...DEFAULT_POLICY.quota, ...quota },
  ...(over ? { quotaBySubject: over } : {}),
});
const Q = { templates: 5, buildsQueued: 2, active: 1 };

describe('memoryFor (§5.1)', () => {
  it("memoryMib: an override's, else the default's", () => {
    expect(
      memoryFor(pol({}, { [alice.sub]: { ...Q, memoryMib: 4096 } }), alice.sub, false),
    ).toEqual({ limitMib: 4096, source: 'subject' });
    const p = pol({ memoryMib: 2048 }, { [alice.sub]: Q });
    expect(memoryFor(p, alice.sub, false)).toEqual({ limitMib: 2048, source: 'default' });
    expect(memoryFor(p, alice.sub, true)).toEqual({ limitMib: 2048, source: 'default' });
    // A subject with no override has the default's too.
    expect(memoryFor(p, 'github:9', false)).toEqual({ limitMib: 2048, source: 'default' });
  });

  it('memoryMib nowhere: null with auto-install off, 0 (unset) with it on', () => {
    const p = pol({}, { [alice.sub]: Q });
    expect(p.quota.memoryMib).toBeUndefined();
    expect(memoryFor(p, alice.sub, false)).toBeNull();
    expect(memoryFor(p, alice.sub, true)).toEqual({ limitMib: 0, source: 'unset' });
    expect(memoryFor(DEFAULT_POLICY, alice.sub, false)).toBeNull();
  });

  it('an override memoryMib 0 is 0 either way', () => {
    const p = pol({ memoryMib: 2048 }, { [alice.sub]: { ...Q, memoryMib: 0 } });
    expect(memoryFor(p, alice.sub, false)).toEqual({ limitMib: 0, source: 'subject' });
    expect(memoryFor(p, alice.sub, true)).toEqual({ limitMib: 0, source: 'subject' });
  });
});

describe('policyProblems: quota.memoryMib (§5.1)', () => {
  it('refuses a memoryMib that is not a whole number of 0 or more, in the default and an override', () => {
    for (const memoryMib of [-1, 1.5, '4'] as unknown as number[]) {
      expect(policyProblems(pol({ memoryMib })).join()).toMatch(
        /quota\.memoryMib, when set, must be a whole number/,
      );
      expect(policyProblems(pol({}, { [alice.sub]: { ...Q, memoryMib } })).join()).toMatch(
        /optionally owned, memoryMib/,
      );
    }
  });

  it('takes a canonical test-user key in quotaBySubject, and no other test: spelling (#1170)', () => {
    expect(policyProblems(pol({}, { 'test:2': { ...Q, memoryMib: 1024 } }))).toEqual([]);
    for (const bad of ['test:0', 'test:02', 'test:x'])
      expect(policyProblems(pol({}, { [bad]: { ...Q } }))).toEqual([
        `quotaBySubject: ${bad} is not a subject (github:<numeric id> or oidc:<provider sub>, or test:<n>)`,
      ]);
  });

  it('accepts memoryMib 0, in the default and an override', () => {
    expect(policyProblems(pol({ memoryMib: 0 }))).toEqual([]);
    expect(policyProblems(pol({}, { [alice.sub]: { ...Q, memoryMib: 0 } }))).toEqual([]);
    expect(
      policyProblems(pol({ memoryMib: 4096 }, { [alice.sub]: { ...Q, memoryMib: 8192 } })),
    ).toEqual([]);
  });
});

describe('PUT /v1/quota/*: a partial body (§5.1)', () => {
  let seq = 0;
  const setup = async (quota: Partial<Policy['quota']> = {}, testUsers = 0): Promise<TestDeps> => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-mem-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const d = makeDeps({
      newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
      templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
      provenance,
      policy: new FilePolicyStore({ dir, provenance }),
      config: { routeProfile: 'sandbox', ...(testUsers ? { testUsers } : {}) },
    });
    await d.policy!.set(pol(quota), admin.sub);
    return d;
  };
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
  type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const records = async (d: TestDeps) => (await d.provenance!.chain('policy')).length;
  const stored = async (d: TestDeps) => (await d.policy!.current()).policy;

  it('takes a test user a deployment mints as a target, and refuses one it does not (#1170)', async () => {
    const d = await setup({}, 3);
    expect((await putQuota(d, 'test:2', { memoryMib: 1024 })).status).toBe(200);
    expect((await stored(d)).quotaBySubject?.['test:2']).toMatchObject({ memoryMib: 1024 });
    for (const bad of ['test:0', 'test:4', 'test:02'])
      await expect(putQuota(d, bad, { memoryMib: 1024 })).rejects.toMatchObject({
        code: 'invalid_request',
        message:
          "the quota's target is 'default' or a subject, github:<numeric id> or oidc:<provider sub>, or a test user, test:1 to test:3",
      });
    // Without test users, test:<n> is refused as before, and the message does not offer it.
    const off = await setup();
    await expect(putQuota(off, 'test:2', { memoryMib: 1024 })).rejects.toMatchObject({
      code: 'invalid_request',
      message:
        "the quota's target is 'default' or a subject, github:<numeric id> or oidc:<provider sub>",
    });
  });

  it("a write with only memoryMib keeps an override's counters", async () => {
    const d = await setup();
    await putQuota(d, alice.sub, { ...Q, owned: 7 });
    const n = await records(d);
    const r = (await putQuota(d, alice.sub, { memoryMib: 4096 })).body as Body;
    expect(r).toMatchObject({
      before: { ...Q, owned: 7 },
      quota: { ...Q, owned: 7, memoryMib: 4096 },
    });
    expect((await stored(d)).quotaBySubject![alice.sub]).toEqual({
      ...Q,
      owned: 7,
      memoryMib: 4096,
    });
    expect(await records(d)).toBe(n + 1);
    // And a write without memoryMib keeps the override's.
    await putQuota(d, alice.sub, { active: 3 });
    expect((await stored(d)).quotaBySubject![alice.sub]).toEqual({
      ...Q,
      active: 3,
      owned: 7,
      memoryMib: 4096,
    });
    expect(await records(d)).toBe(n + 2);
  });

  it("a write with only memoryMib for a new override copies the default's three counters, not owned", async () => {
    const d = await setup({
      templates: 50,
      buildsQueued: 4,
      active: 6,
      owned: 30,
      memoryMib: 1024,
    });
    const n = await records(d);
    const r = (await putQuota(d, alice.sub, { memoryMib: 4096 })).body as Body;
    expect(r.before).toBeNull();
    expect((await stored(d)).quotaBySubject![alice.sub]).toEqual({
      templates: 50,
      buildsQueued: 4,
      active: 6,
      memoryMib: 4096,
    });
    expect(await records(d)).toBe(n + 1);
    // owned stays the default's, read through: not copied.
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q).toMatchObject({ ownedSource: 'default', owned: { limit: 30 } });
  });

  it("a write with only memoryMib to the default keeps the default's counters", async () => {
    const d = await setup({ owned: 30 });
    const before = (await stored(d)).quota;
    const n = await records(d);
    const r = (await putQuota(d, 'default', { memoryMib: 2048 })).body as Body;
    expect(r).toMatchObject({ target: 'default', before });
    expect((await stored(d)).quota).toEqual({ ...before, memoryMib: 2048 });
    expect(await records(d)).toBe(n + 1);
    // A later write without memoryMib keeps it.
    await putQuota(d, 'default', { active: 2 });
    expect((await stored(d)).quota).toEqual({ ...before, active: 2, memoryMib: 2048 });
  });

  it('an empty body is refused', async () => {
    const d = await setup();
    const n = await records(d);
    expect(await codeOf(() => putQuota(d, alice.sub, {}))).toBe('invalid_request');
    expect(await codeOf(() => putQuota(d, 'default', {}))).toBe('invalid_request');
    // A bad memoryMib too, by this route; nothing is written.
    for (const memoryMib of [-1, 1.5, '4', null])
      expect(await codeOf(() => putQuota(d, alice.sub, { memoryMib }))).toBe('invalid_request');
    expect(await records(d)).toBe(n);
  });

  it('expect still guards a partial write', async () => {
    const d = await setup();
    // No override yet: null is the value expected, and a partial write is taken.
    expect((await putQuota(d, alice.sub, { memoryMib: 4096 }, null)).status).toBe(200);
    const now = (await stored(d)).quotaBySubject![alice.sub]!;
    const n = await records(d);
    // A stale expect (another admin's write came in between): quota_changed, nothing written.
    expect(await codeOf(() => putQuota(d, alice.sub, { memoryMib: 8192 }, null))).toBe(
      'quota_changed',
    );
    expect(
      await codeOf(() => putQuota(d, alice.sub, { memoryMib: 8192 }, { ...now, memoryMib: 2048 })),
    ).toBe('quota_changed');
    const { memoryMib: _m, ...noMem } = now;
    expect(await codeOf(() => putQuota(d, alice.sub, { memoryMib: 8192 }, noMem))).toBe(
      'quota_changed',
    );
    expect(await records(d)).toBe(n);
    expect((await stored(d)).quotaBySubject![alice.sub]).toEqual(now);
    // expect is still a full quota: a partial one, or a bad memoryMib in it, is refused.
    expect(
      await codeOf(() => putQuota(d, alice.sub, { memoryMib: 8192 }, { memoryMib: 4096 })),
    ).toBe('invalid_request');
    expect(
      await codeOf(() => putQuota(d, alice.sub, { memoryMib: 8192 }, { ...now, memoryMib: -1 })),
    ).toBe('invalid_request');
    // The value now is taken: one more policy record.
    expect(((await putQuota(d, alice.sub, { memoryMib: 8192 }, now)).body as Body).quota).toEqual({
      ...now,
      memoryMib: 8192,
    });
    expect(await records(d)).toBe(n + 1);
  });
});
