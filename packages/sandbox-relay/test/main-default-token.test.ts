import { describe, expect, it } from 'vitest';
import { makeDefaultValidateToken } from '../src/main.js';

describe('makeDefaultValidateToken (fail-closed default auth)', () => {
  it('rejects any token, including undefined, when no token env var is configured', () => {
    const validate = makeDefaultValidateToken({});
    expect(validate(undefined, 'sbx-1')).toBe(false);
    expect(validate('', 'sbx-1')).toBe(false);
    expect(validate('anything', 'sbx-1')).toBe(false);
  });

  it('an EMPTY configured token admits nothing, not even an empty token', () => {
    expect(makeDefaultValidateToken({ SH_RELAY_TOKEN: '' })('', 'sbx-1')).toBe(false);
    expect(makeDefaultValidateToken({ SH_RELAY_TOKEN_sbx1: '' })('', 'sbx1')).toBe(false);
  });

  it('refuses a same-length wrong token, so the comparison itself is exercised', () => {
    expect(makeDefaultValidateToken({ SH_RELAY_TOKEN: 'secret' })('secreT', 'sbx-1')).toBe(false);
  });

  it('SH_RELAY_TOKEN set: only an exact match is accepted', () => {
    const validate = makeDefaultValidateToken({ SH_RELAY_TOKEN: 'secret' });
    expect(validate('secret', 'sbx-1')).toBe(true);
    expect(validate('wrong', 'sbx-1')).toBe(false);
    expect(validate(undefined, 'sbx-1')).toBe(false);
    expect(validate('', 'sbx-1')).toBe(false);
  });

  it('SH_RELAY_TOKEN_<id> per-sandbox override takes precedence for that sandbox', () => {
    const validate = makeDefaultValidateToken({
      SH_RELAY_TOKEN: 'global',
      SH_RELAY_TOKEN_sbx1: 'onlysbx1',
    });
    expect(validate('onlysbx1', 'sbx1')).toBe(true);
    // The global token must not authenticate a sandbox that has its own override.
    expect(validate('global', 'sbx1')).toBe(false);
    // A different sandbox with no override falls back to the global token.
    expect(validate('global', 'sbx2')).toBe(true);
  });

  it('per-sandbox override with no global token set still fails closed for other sandboxes', () => {
    const validate = makeDefaultValidateToken({ SH_RELAY_TOKEN_sbx1: 'onlysbx1' });
    expect(validate('onlysbx1', 'sbx1')).toBe(true);
    expect(validate(undefined, 'sbx2')).toBe(false);
    expect(validate('onlysbx1', 'sbx2')).toBe(false);
  });
});

// Self-serve templates spec §3.4: with worker tokens on, the shared token never admits an id of
// the template-worker shape; only its own static token or a worker token does.
describe('makeDefaultValidateToken with worker tokens (self-serve templates §3.4)', () => {
  const TW = 'sbx_store1_' + 'a'.repeat(12);

  it('SH_RELAY_TOKEN no longer admits a template-worker id with worker tokens on', () => {
    const v = makeDefaultValidateToken({ SH_RELAY_TOKEN: 'global' }, { workerTokens: true });
    expect(v('global', TW)).toBe(false);
  });

  it('still admits other ids, and a template-worker id with SH_RELAY_TOKEN_<id>', () => {
    const v = makeDefaultValidateToken(
      { SH_RELAY_TOKEN: 'global', [`SH_RELAY_TOKEN_${TW}`]: 'own' },
      { workerTokens: true },
    );
    expect(v('global', 'sbx_default')).toBe(true);
    expect(v('global', 'moca-sandbox-0')).toBe(true);
    expect(v('own', TW)).toBe(true);
    expect(v('global', TW)).toBe(false);
  });

  it('unchanged with worker tokens off', () => {
    for (const opts of [{}, { workerTokens: false }])
      expect(makeDefaultValidateToken({ SH_RELAY_TOKEN: 'global' }, opts)('global', TW)).toBe(true);
  });
});
