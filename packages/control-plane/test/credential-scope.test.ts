import { describe, expect, it } from 'vitest';
import {
  formatScope,
  parseScope,
  sameScope,
  scopeApplies,
  selectorMatches,
} from '../src/credential-scope.js';
import { CpError } from '../src/errors.js';

const refused = (raw: unknown): CpError => {
  try {
    parseScope(raw);
  } catch (e) {
    expect(e).toBeInstanceOf(CpError);
    expect((e as CpError).code).toBe('invalid_request');
    return e as CpError;
  }
  throw new Error('expected parseScope to throw');
};

describe('parseScope', () => {
  it('maps null and undefined to unscoped, and [] to an empty scope', () => {
    expect(parseScope(null)).toBeNull();
    expect(parseScope(undefined)).toBeNull();
    expect(parseScope([])).toEqual([]);
  });

  it('returns the canonical scope with keys sorted', () => {
    const s = parseScope([{ role: 'writer', project: 'p1' }]);
    expect(s).toEqual([{ project: 'p1', role: 'writer' }]);
    expect(Object.keys(s![0]!)).toEqual(['project', 'role']);
  });

  it('refuses malformed scopes', () => {
    refused({});
    refused(Array.from({ length: 17 }, (_, i) => ({ a: String(i) })));
    refused([{}]);
    refused([Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']))]);
    refused([{ Role: 'x' }]);
    refused([{ 'a/b': 'x' }]);
    refused([{ a: 1 }]);
    refused([{ a: 'é'.repeat(128) + 'x' }]);
    refused([
      { a: '1', b: '2' },
      { b: '2', a: '1' },
    ]);
  });

  it('names the duplicate rule', () => {
    expect(refused([{ a: '1' }, { a: '1' }]).message).toContain(
      'scope lists the same selector twice',
    );
  });

  it('accepts a 256-byte value', () => {
    expect(parseScope([{ a: 'é'.repeat(128) }])).toHaveLength(1);
  });

  it('never echoes a value in an error', () => {
    const e = refused([{ a: 'SECRETISH'.repeat(40) }]);
    expect(e.message).not.toContain('SECRETISH');
  });
});

describe('sameScope', () => {
  it('treats null and undefined as equal, order as irrelevant, [] as distinct', () => {
    expect(sameScope(undefined, null)).toBe(true);
    expect(sameScope([{ a: '1' }, { b: '2' }], [{ b: '2' }, { a: '1' }])).toBe(true);
    expect(sameScope([], null)).toBe(false);
  });
});

describe('matching', () => {
  it('selectorMatches requires every pair', () => {
    expect(selectorMatches({ project: 'p' }, { project: 'p', other: 'x' })).toBe(true);
    expect(selectorMatches({ project: 'p', role: 'w' }, { project: 'p' })).toBe(false);
  });

  it('scopeApplies', () => {
    expect(scopeApplies(undefined, {})).toBe(true);
    expect(scopeApplies([], { project: 'p' })).toBe(false);
    expect(scopeApplies([{ project: 'p' }], {})).toBe(false);
    expect(scopeApplies([{ project: 'p' }], { project: 'p' })).toBe(true);
  });
});

describe('formatScope', () => {
  it('renders all, none, and sorted selectors', () => {
    expect(formatScope(undefined)).toBe('all');
    expect(formatScope(null)).toBe('all');
    expect(formatScope([])).toBe('none');
    expect(formatScope([{ role: 'w', project: 'p' }, { a: '1' }])).toBe('a=1; project=p,role=w');
  });
});
