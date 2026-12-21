import { describe, expect, it } from 'vitest';
import {
  formatScope,
  sameScope,
  sameSelector,
  selectorMatches,
  selectorProblem,
} from '../src/sbx/credential-scope.js';

describe('credential scope helpers', () => {
  it('formats all, none and sorted selectors', () => {
    expect(formatScope(null)).toBe('all');
    expect(formatScope(undefined)).toBe('all');
    expect(formatScope([])).toBe('none');
    expect(formatScope([{ team: 'x', env: 'p' }])).toBe('env=p,team=x');
    expect(formatScope([{ team: 'x' }, { env: 'p', a: '1' }])).toBe('a=1,env=p; team=x');
  });

  it('compares selectors regardless of key order', () => {
    expect(sameSelector({ b: '2', a: '1' }, { a: '1', b: '2' })).toBe(true);
    expect(sameSelector({ a: '1' }, { a: '2' })).toBe(false);
  });

  it('compares scopes as sets, with null equal to unscoped only', () => {
    expect(sameScope([{ a: '1' }, { b: '2' }], [{ b: '2' }, { a: '1' }])).toBe(true);
    expect(sameScope(null, undefined)).toBe(true);
    expect(sameScope(null, [])).toBe(false);
    expect(sameScope([{ a: '1' }], [{ a: '1' }, { b: '2' }])).toBe(false);
  });

  it('refuses a bad key, an oversize value and an empty or oversize selector', () => {
    expect(selectorProblem({ Role: 'x' })).toMatch(/keys must match/);
    expect(selectorProblem({ role: 'x'.repeat(257) })).toMatch(/at most 256 bytes/);
    expect(selectorProblem({ role: 'x'.repeat(256) })).toBeUndefined();
    expect(selectorProblem({ role: 'é'.repeat(129) })).toMatch(/at most 256 bytes/);
    expect(selectorProblem({})).toMatch(/between 1 and 16/);
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
    expect(selectorProblem(many)).toMatch(/between 1 and 16/);
    expect(selectorProblem({ role: 'x' })).toBeUndefined();
  });

  it('does not echo the value in a refusal', () => {
    expect(selectorProblem({ role: 's3cret'.repeat(60) })).not.toContain('s3cret');
  });

  it('matches when the labels carry every pair', () => {
    expect(selectorMatches({ a: '1' }, { a: '1', b: '2' })).toBe(true);
    expect(selectorMatches({ a: '1', c: '3' }, { a: '1' })).toBe(false);
    expect(selectorMatches({ toString: 'x' }, {})).toBe(false);
  });
});
