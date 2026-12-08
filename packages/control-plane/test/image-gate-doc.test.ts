import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, PROFILE_RULES } from '../src/template-policy.js';

/**
 * The published page on the image gate (docs/sandbox/reference/image-gate.md, #1225) names every X
 * rule a user can meet on a gated profile: the ones the general gate's record feeds
 * (gate-image.py), the ones checkCreate refuses by (template-policy.ts), the ones a profile's
 * `requires` may name (PROFILE_RULES), and the ones DEFAULT_POLICY's gated profiles require. A
 * new rule id in any of them fails here until the page explains it, so no rule a refusal names
 * lands undocumented. GATING-RULES.md stays the normative text; this checks the user-facing page.
 *
 * Scope: the ids of the gate's record and of the create rules only. Rules that live only in
 * GATING-RULES.md, enforced elsewhere (X16, by template-build.sh), are not required here.
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFileSync(resolve(REPO_ROOT, p), 'utf8');

const PAGE_PATH = 'docs/sandbox/reference/image-gate.md';
const SOURCES = [
  'deploy/sbx/template-onboarding/gate-image.py',
  'packages/control-plane/src/template-policy.ts',
] as const;

/** Every X rule id a file names: `X1`, `X1.offline`, `X1.self.scope`, `X10.record`. */
const ruleIds = (text: string): string[] => [
  ...new Set(text.match(/\bX\d+(?:\.[a-z]+)*\b/g) ?? []),
];

const GATED = Object.entries(DEFAULT_POLICY.profiles).filter(([, p]) => p.requires.length > 0);

describe('the image gate page names every X rule (#1225)', () => {
  const page = read(PAGE_PATH);
  const missing = (ids: readonly string[]) => ids.filter((id) => !page.includes(`\`${id}\``));

  it('reads the rule ids it expects from each source', () => {
    // A guard on the extraction: a regex that matched nothing would pass every check below.
    expect(ruleIds(read(SOURCES[0]))).toEqual(
      expect.arrayContaining(['X1', 'X1.image', 'X1.offline', 'X12', 'X15']),
    );
    expect(ruleIds(read(SOURCES[1]))).toEqual(
      expect.arrayContaining(['X1.trusted', 'X1.self.scope', 'X1.self.egress', 'X12.self']),
    );
    expect(GATED.map(([n]) => n).sort()).toEqual(['benchmark', 'benchmark-self', 'general-self']);
  });

  for (const src of SOURCES) {
    it(`names every X rule id in ${src}`, () => {
      expect(missing(ruleIds(read(src)))).toEqual([]);
    });
  }

  it('names every rule a profile may require (PROFILE_RULES)', () => {
    expect(missing(PROFILE_RULES)).toEqual([]);
  });

  for (const [name, profile] of GATED) {
    it(`names the ${name} profile and every rule it requires`, () => {
      expect(page).toContain(`\`${name}\``);
      expect(missing(profile.requires)).toEqual([]);
    });
  }
});
