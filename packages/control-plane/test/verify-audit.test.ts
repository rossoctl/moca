// Beside provenance.test.ts: run the audit store's verifier tests
// (deploy/sbx/template-onboarding/test_verify_audit.py) in CI, as provenance.test.ts runs verify-provenance.py, so a
// change to verify-provenance.py's canonical() that breaks the audit verifier fails here too.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = resolve(__dirname, '../../../deploy/sbx/template-onboarding');
const havePython = spawnSync('python3', ['--version']).status === 0;

describe.skipIf(!havePython)('verify-audit.py', () => {
  it('gives each integrity case exactly its finding, sharing canonical() with verify-provenance.py', () => {
    const r = spawnSync('python3', [resolve(DIR, 'test_verify_audit.py')], {
      cwd: DIR,
      encoding: 'utf8',
    });
    expect(`${r.stdout}${r.stderr}`).toMatch(/^OK$/m);
    expect(r.status).toBe(0);
  });
});
