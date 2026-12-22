import { describe, expect, it } from 'vitest';
import type { CredentialDescriptor } from '../src/credential-store.js';
import { egressConflict, type EgressCandidate, type LiveSandbox } from '../src/egress-conflict.js';
import type { Scope } from '../src/credential-scope.js';

const other = (
  name: string,
  scope: Scope | undefined,
  over: Partial<CredentialDescriptor> = {},
  hosts: string[] = ['github.com'],
): CredentialDescriptor => ({
  name,
  kind: 'generic',
  consumer: 'sandbox-egress',
  destination: { hosts },
  binding: [],
  endpoint: null,
  ...(scope === undefined ? {} : { scope }),
  ...over,
});

const cand = (scope: Scope | undefined, hosts: string[] = ['github.com']): EgressCandidate => ({
  name: 'gh-a',
  hosts,
  scope,
});

const sbx = (id: string, labels: Record<string, string>): LiveSandbox => ({ id, labels });

describe('egressConflict', () => {
  it('unscoped against unscoped always conflicts', () => {
    expect(egressConflict(cand(undefined), [other('gh-b', undefined)], [])).toEqual({
      destination: 'github.com',
      other: 'gh-b',
    });
  });

  it('scoped against unscoped never conflicts', () => {
    expect(egressConflict(cand([{ project: 'p' }]), [other('gh-b', undefined)], [])).toBeNull();
  });

  it('unscoped against scoped never conflicts', () => {
    expect(egressConflict(cand(undefined), [other('gh-b', [{ project: 'p' }])], [])).toBeNull();
  });

  it('a null scope is unscoped, on the candidate and on the other', () => {
    const nul = null as unknown as undefined;
    expect(egressConflict(cand(nul), [other('gh-b', nul)], [])).toEqual({
      destination: 'github.com',
      other: 'gh-b',
    });
    expect(egressConflict(cand(nul), [other('gh-b', [{ project: 'p' }])], [])).toBeNull();
    expect(egressConflict(cand([{ project: 'p' }]), [other('gh-b', nul)], [])).toBeNull();
  });

  it('a dormant candidate never conflicts', () => {
    expect(egressConflict(cand([]), [other('gh-b', undefined)], [])).toBeNull();
    expect(egressConflict(cand([]), [other('gh-b', [{ project: 'p' }])], [])).toBeNull();
    expect(egressConflict(cand([]), [other('gh-b', [])], [])).toBeNull();
  });

  it('a dormant other never conflicts', () => {
    expect(egressConflict(cand(undefined), [other('gh-b', [])], [])).toBeNull();
    expect(egressConflict(cand([{ project: 'p' }]), [other('gh-b', [])], [])).toBeNull();
  });

  it('scoped against scoped conflicts on a shared selector, whatever the key order', () => {
    const c = cand([{ project: 'p', role: 'writer' }]);
    const o = other('gh-b', [{ role: 'writer', project: 'p' }]);
    expect(egressConflict(c, [o], [])).toEqual({ destination: 'github.com', other: 'gh-b' });
  });

  it('scoped against scoped conflicts when a live sandbox matches a selector of each', () => {
    const c = cand([{ role: 'writer' }]);
    const o = other('gh-b', [{ project: 'p' }]);
    const live = [
      sbx('sbx-3', { role: 'writer', project: 'p' }),
      sbx('sbx-1', { role: 'writer', project: 'p' }),
      sbx('sbx-2', { role: 'writer', project: 'p' }),
    ];
    expect(egressConflict(c, [o], live)).toEqual({
      destination: 'github.com',
      other: 'gh-b',
      sandbox: 'sbx-1',
    });
  });

  it('does not conflict when no live sandbox matches both', () => {
    const c = cand([{ role: 'writer' }]);
    const o = other('gh-b', [{ project: 'p' }]);
    expect(egressConflict(c, [o], [])).toBeNull();
    const live = [sbx('sbx-1', { role: 'writer' }), sbx('sbx-2', { project: 'p' })];
    expect(egressConflict(c, [o], live)).toBeNull();
  });

  it('ignores a non-egress other and the same name', () => {
    const o1 = other('gh-b', undefined, { consumer: 'inference' });
    const o2 = other('gh-a', undefined);
    expect(egressConflict(cand(undefined), [o1, o2], [])).toBeNull();
  });

  it('a nested prefix is not a conflict', () => {
    const o = other('gh-b', undefined, {}, ['github.com/acme']);
    expect(egressConflict(cand(undefined), [o], [])).toBeNull();
  });

  it('compares a stored legacy destination after normalization', () => {
    const o = other('gh-b', undefined, {}, ['GitHub.com']);
    expect(egressConflict(cand(undefined), [o], [])?.other).toBe('gh-b');
  });

  it('reports the first conflicting other in the order given', () => {
    const os = [other('gh-c', undefined), other('gh-b', undefined)];
    expect(egressConflict(cand(undefined), os, [])?.other).toBe('gh-c');
  });
});
