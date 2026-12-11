import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import {
  checkCreate,
  DEFAULT_POLICY,
  PROFILE_RULE_DESCRIPTIONS,
  PROFILE_RULES,
  policyDigest,
  profileRuleDescriptions,
  type Policy,
} from '../src/template-policy.js';
import { admin, alice, BUILD_HOST, ctx, makeDeps, NOW_MS } from './helpers/deps.js';

/**
 * GET /v1/policy's `rules` (#1131): what each rule a profile can require means, served from the
 * same definitions checkCreate acts on, so a client without the repository can explain a
 * profile's `requires`. These tests keep the descriptions and the enforcement from drifting apart.
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFileSync(resolve(REPO_ROOT, p), 'utf8');

type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup(policy: Policy = DEFAULT_POLICY) {
  const dir = mkdtempSync(join(tmpdir(), 'cp-rules-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const d = makeDeps({
    templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST },
  });
  await d.policy!.set(policy, admin.sub);
  return d;
}
const getPolicy = async (d: Awaited<ReturnType<typeof setup>>) =>
  (await HANDLERS.getPolicy!(ctx({ principal: alice }), d)).body as Body;

const ENVELOPE = {
  maxGuestMb: 4096,
  maxVcpus: 2,
  maxWorkspaceMb: 8192,
  exact: { guestMb: 4096, vcpus: 2 },
};
/** A create that every profile rule refuses: no gate record, no egress, an unmeasured size. */
const WRONG = {
  id: 't-rules',
  image: `images/moca-microvm@sha256:${'a'.repeat(64)}`,
  spec: { skip_git_identity_check: true },
};
/** The rule ids checkCreate's results name under a profile requiring `requires`. */
const ruleIdsUnder = (requires: string[]) =>
  checkCreate(
    { ...WRONG, profile: 'p' },
    {
      ...DEFAULT_POLICY,
      profiles: { base: DEFAULT_POLICY.profiles.base!, p: { requires, envelope: ENVELOPE } },
    },
  ).results.map((r) => r.rule);

describe('GET /v1/policy serves what each profile rule means (#1131)', () => {
  it('answers rules beside the policy, one per PROFILE_RULES id, in order', async () => {
    const body = await getPolicy(await setup());
    expect(Object.keys(body.rules)).toEqual([...PROFILE_RULES]);
    for (const id of PROFILE_RULES) {
      expect(body.rules[id]).toEqual(PROFILE_RULE_DESCRIPTIONS[id]);
      expect(typeof body.rules[id].summary).toBe('string');
      expect(body.rules[id].summary.length).toBeGreaterThan(0);
    }
  });

  for (const [name, profile] of Object.entries(DEFAULT_POLICY.profiles)) {
    it(`describes every rule the built-in ${name} profile requires`, async () => {
      const body = await getPolicy(await setup());
      expect(body.policy.profiles[name].requires).toEqual(profile.requires);
      for (const id of profile.requires) expect(body.rules[id]?.summary).toMatch(/\S/);
    });
  }

  it('leaves the policy and its digest as before: rules is beside it, not in it', async () => {
    const d = await setup();
    const body = await getPolicy(d);
    expect(body.policy).not.toHaveProperty('rules');
    expect(body.digest).toBe(policyDigest((await d.policy!.current()).policy));
    expect(body.digest).toBe(policyDigest(DEFAULT_POLICY));
    // The fields an older client reads are all still there, with their old values.
    for (const f of ['policy', 'digest', 'record', 'gateRecordSchema'])
      expect(body).toHaveProperty(f);
  });

  it('serves the same rules whatever the stored policy requires', async () => {
    const only = { ...DEFAULT_POLICY, profiles: { base: DEFAULT_POLICY.profiles.base! } };
    expect((await getPolicy(await setup(only))).rules).toEqual(profileRuleDescriptions());
  });

  it('hands out a copy: a caller changing the answer does not change the next one', () => {
    const a = profileRuleDescriptions();
    a.X1!.summary = 'changed';
    expect(profileRuleDescriptions().X1!.summary).toBe(PROFILE_RULE_DESCRIPTIONS.X1.summary);
  });
});

describe('the descriptions match the enforcement (#1131)', () => {
  it('describes exactly the rule ids a profile may require', () => {
    expect(Object.keys(PROFILE_RULE_DESCRIPTIONS)).toEqual([...PROFILE_RULES]);
  });

  it('describes every rule id checkCreate acts on from a profile', () => {
    // Every `req.has('…')` and `requires.includes('…')` in the policy code: a rule enforced from a
    // profile's requires but never described (or never allowed in requires) fails here.
    const src = read('packages/control-plane/src/template-policy.ts');
    const acted = [
      ...new Set(
        [...src.matchAll(/(?:req\.has|requires\??\.includes\??\.?)\(\s*'([^']+)'/g)].map(
          (m) => m[1]!,
        ),
      ),
    ];
    // A guard on the extraction: a regex that matched nothing would pass the check below.
    expect(acted).toEqual(expect.arrayContaining(['X1', 'X10', 'X11', 'X14', 'X15']));
    expect(acted.filter((id) => !Object.hasOwn(PROFILE_RULE_DESCRIPTIONS, id))).toEqual([]);
  });

  for (const id of PROFILE_RULES) {
    it(`${id}: a profile requiring it refuses a create by ${id}`, () => {
      // A description for a rule checkCreate never checks fails here, so no line describes nothing.
      const r = checkCreate(
        { ...WRONG, profile: 'p' },
        {
          ...DEFAULT_POLICY,
          profiles: {
            base: DEFAULT_POLICY.profiles.base!,
            p: { requires: [id], envelope: ENVELOPE },
          },
        },
      );
      expect(r.results.filter((x) => x.rule === id && !x.passed)).not.toEqual([]);
    });
  }

  it('X12 is checked whatever the profile when the spec skips the git identity check; the others only where a profile requires them', () => {
    // What the descriptions cover: X12 is checked on every profile when the spec skips the git
    // identity check (GATING-RULES.md: at create under any profile); nothing reads req.has('X12'), so
    // naming it in requires only declares it. Each other rule is checked because it is named.
    const none = ruleIdsUnder([]);
    expect(none).toContain('X12');
    for (const id of PROFILE_RULES.filter((x) => x !== 'X12'))
      expect([none.includes(id), ruleIdsUnder([id]).includes(id)]).toEqual([false, true]);
  });

  it("mocactl's fallback table, for an older control plane, says what the server says", () => {
    const src = read('packages/mocactl/src/sbx/templates.ts');
    const table = src.match(/const RULE_SUMMARIES: Record<string, string> = \{\n([\s\S]*?)\n\};/);
    expect(table).not.toBeNull();
    const rows = Object.fromEntries(
      [...table![1]!.matchAll(/^\s*(\w+): (['"])(.*)\2,$/gm)].map((m) => [m[1]!, m[3]!]),
    );
    expect(rows).toEqual(
      Object.fromEntries(PROFILE_RULES.map((id) => [id, PROFILE_RULE_DESCRIPTIONS[id].summary])),
    );
  });
});
