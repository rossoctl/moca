import { describe, expect, it } from 'vitest';
import {
  formatScope,
  parseScope,
  sameScope,
  scopeApplies,
  selectorMatches,
} from '../src/credential-scope.js';
import { CpError } from '../src/errors.js';

/** The refusal must be invalid_request AND name the rule, so it cannot pass for another reason. */
const refused = (raw: unknown, rule: string): CpError => {
  try {
    parseScope(raw);
  } catch (e) {
    expect(e).toBeInstanceOf(CpError);
    expect((e as CpError).code).toBe('invalid_request');
    expect((e as CpError).message).toContain(rule);
    return e as CpError;
  }
  throw new Error('expected parseScope to throw');
};

const pairs = (n: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v']));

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

  it('refuses malformed scopes, each for its own rule', () => {
    refused({}, 'scope must be an array');
    refused(
      Array.from({ length: 17 }, (_, i) => ({ a: String(i) })),
      'at most 16 selectors',
    );
    refused([{}], 'between 1 and 16 label pairs');
    refused([pairs(17)], 'between 1 and 16 label pairs');
    refused(['x'], 'must be an object');
    refused([{ Role: 'x' }], 'scope label keys must match');
    refused([{ 'a/b': 'x' }], 'scope label keys must match');
    refused([{ ['a'.repeat(64)]: 'x' }], 'scope label keys must match');
    refused([{ a: 1 }], 'scope label values must be strings');
    refused([{ a: 'é'.repeat(128) + 'x' }], 'at most 256 bytes');
    refused(
      [
        { a: '1', b: '2' },
        { b: '2', a: '1' },
      ],
      'scope lists the same selector twice',
    );
  });

  it('accepts the upper bounds', () => {
    expect(parseScope(Array.from({ length: 16 }, (_, i) => ({ a: String(i) })))).toHaveLength(16);
    expect(Object.keys(parseScope([pairs(16)])![0]!)).toHaveLength(16);
    expect(parseScope([{ ['a'.repeat(63)]: 'x' }])).toHaveLength(1);
  });

  it('accepts a 256-byte value', () => {
    expect(parseScope([{ a: 'é'.repeat(128) }])).toHaveLength(1);
  });

  it('never echoes a value in an error', () => {
    const e = refused([{ a: 'SECRETISH'.repeat(40) }], 'at most 256 bytes');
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
    // An inherited property is not a label.
    expect(selectorMatches({ project: 'p' }, Object.create({ project: 'p' }))).toBe(false);
  });

  it('scopeApplies', () => {
    expect(scopeApplies(undefined, {})).toBe(true);
    expect(scopeApplies(null, {})).toBe(true);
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
