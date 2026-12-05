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

  it('accepts memoryMib 0, in the default and an override', () => {
    expect(policyProblems(pol({ memoryMib: 0 }))).toEqual([]);
    expect(policyProblems(pol({}, { [alice.sub]: { ...Q, memoryMib: 0 } }))).toEqual([]);
    expect(
      policyProblems(pol({ memoryMib: 4096 }, { [alice.sub]: { ...Q, memoryMib: 8192 } })),
    ).toEqual([]);
  });
});
