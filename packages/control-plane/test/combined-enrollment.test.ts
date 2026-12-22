import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS, apiIssuer } from '../src/handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { isEnrolled, isEnrolledForSandbox } from '../src/sandbox-config.js';
import { mintSandboxToken } from '../src/sandbox-token.js';
import { DEFAULT_ISSUER } from '../src/token.js';
import { alice, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

/** The error code a call throws, or 'ok' when it does not throw. */
const outcome = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'error';
  }
};

// Combined control plane spec §3.2-§3.3, increment 2: login open as on harness; the sandbox routes
// and the template writes enrolled-only, test users refused there; the reads open; the token
// separation kept.

const outsider = { ...alice, sub: 'github:5555', tenant: 'github:5555' };
const tester = { ...alice, sub: 'test:1', tenant: 'test:1' };

function combined(): TestDeps {
  const base = makeDeps().config.sandbox!;
  // alice (github:1234) is enrolled; outsider and test:1 are not.
  return makeDeps({
    config: { routeProfile: 'combined', sandbox: { ...base, allowedSubjects: [alice.sub] } },
  });
}

describe('who may call what on the combined profile', () => {
  it('lets anyone log in (enrollment is not checked at login), as on harness', () => {
    const d = combined();
    for (const p of [alice, outsider, tester]) expect(isEnrolled(p.sub, [], d.config)).toBe(true);
    // The route gate is the allow list, plus admins.
    expect(isEnrolledForSandbox(alice.sub, [], d.config)).toBe(true);
    expect(isEnrolledForSandbox(outsider.sub, [], d.config)).toBe(false);
    expect(isEnrolledForSandbox(tester.sub, [], d.config)).toBe(false);
    expect(isEnrolledForSandbox(outsider.sub, ['admin'], d.config)).toBe(true);
  });

  it('refuses the sandbox routes to a subject not enrolled, and to a test user', async () => {
    const d = combined();
    for (const principal of [outsider, tester]) {
      expect(
        await codeOf(() =>
          HANDLERS.createSandbox!(ctx({ principal, body: { template: 'default' } }), d),
        ),
      ).toBe('not_enrolled');
      expect(await codeOf(() => HANDLERS.listSandboxes!(ctx({ principal }), d))).toBe(
        'not_enrolled',
      );
    }
  });

  // The group mark that admitted the create is stamped onto the record, because the gates that
  // re-evaluate the OWNER server-side (the egress credential lookup is machine-to-machine) can
  // never read the owner's login token: without the stamp, a group-enrolled owner is enrolled
  // for create and refused for injection (#1282 follow-up).
  it('stamps the login’s group mark onto the created sandbox record', async () => {
    let seq = 0;
    const dir = mkdtempSync(join(tmpdir(), 'cp-enroll-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const base = makeDeps().config.sandbox!;
    const d = makeDeps({
      newId: () => (++seq).toString(16).padStart(26, '0'),
      templates: new FileTemplateCatalog({
        dir,
        declared: [{ id: 'default', worker: 'sbx_default', description: 'default', tools: [] }],
        provenance,
        now: () => NOW_MS,
      }),
      provenance,
      config: { routeProfile: 'combined', sandbox: { ...base, allowedSubjects: [alice.sub] } },
    });
    const marked = { ...outsider, idpEnrolled: true } as typeof outsider;
    const r = (await HANDLERS.createSandbox!(
      ctx({ principal: marked, body: { template: 'default' } }),
      d,
    )) as { body: { id: string } };
    const rec = await d.sandboxes!.get(r.body.id, Math.floor(NOW_MS / 1000));
    expect(rec?.ownerIdpEnrolled).toBe(true);
    // And only the claim does this: an allowed-list create (no claim) leaves it absent.
    const r2 = (await HANDLERS.createSandbox!(
      ctx({ principal: alice, body: { template: 'default' } }),
      d,
    )) as { body: { id: string } };
    const rec2 = await d.sandboxes!.get(r2.body.id, Math.floor(NOW_MS / 1000));
    expect(rec2?.ownerIdpEnrolled).toBeUndefined();
  });

  // ADR-0045 + `mocactl sbx login --test-user N`: a test user is not enrolled by DEFAULT, which is
  // what the case above asserts -- but SH_ALLOWED_SUBJECTS validates with SUBJECT_RE, which admits
  // `test:<n>`, so an operator may put one on the list on purpose. This pins that, because it is
  // the only thing that makes a test-user login on `combined` able to reach a sandbox at all.
  it('lets an operator enrol a test user on purpose, by allow list or by admin role', async () => {
    const base = makeDeps().config.sandbox!;
    const d = makeDeps({
      config: {
        routeProfile: 'combined',
        sandbox: { ...base, allowedSubjects: [alice.sub, tester.sub] },
      },
    });
    expect(isEnrolledForSandbox(tester.sub, [], d.config)).toBe(true);
    expect(await outcome(() => HANDLERS.listSandboxes!(ctx({ principal: tester }), d))).not.toBe(
      'not_enrolled',
    );
    // The other way in: SH_ADMIN_SUBJECTS=test:N, which adminSubjectsFromEnv does not format-check.
    const noList = combined();
    expect(isEnrolledForSandbox(tester.sub, ['admin'], noList.config)).toBe(true);
  });

  // SH_SANDBOX_TEST_USERS_ENROLLED: the same intent as the case above for a dev stack running N
  // test users, where naming each of 1000 on the allow list would undo ADR-0045's range check.
  it('enrols test:1..N when SH_SANDBOX_TEST_USERS_ENROLLED is on, and nothing outside the range', async () => {
    const base = makeDeps().config.sandbox!;
    const d = makeDeps({
      config: {
        routeProfile: 'combined',
        testUsers: 1000,
        sandbox: { ...base, allowedSubjects: [alice.sub], testUsersEnrolled: true },
      },
    });
    for (const sub of ['test:1', 'test:2', 'test:999', 'test:1000'])
      expect(isEnrolledForSandbox(sub, [], d.config), sub).toBe(true);
    // The bound is the configured count, and a subject the login endpoint will not issue (test:0,
    // out of range, or not an integer) is not enrolled here either.
    // `test:01` belongs here too: the index is in range but the spelling is not the one
    // principalFor mints, and enrollment never canonicalises a subject.
    for (const sub of [
      'test:0',
      'test:1001',
      'test:01',
      'test:01x',
      'test:',
      'test:1.5',
      'test:-1',
    ])
      expect(isEnrolledForSandbox(sub, [], d.config), sub).toBe(false);
    // Everyone else is judged by the allow list exactly as before.
    expect(isEnrolledForSandbox(outsider.sub, [], d.config)).toBe(false);
    expect(isEnrolledForSandbox(alice.sub, [], d.config)).toBe(true);
    // The flag off is the negative control: the same subjects, the same count, all refused.
    const off = makeDeps({
      config: {
        routeProfile: 'combined',
        testUsers: 1000,
        sandbox: { ...base, allowedSubjects: [alice.sub] },
      },
    });
    for (const sub of ['test:1', 'test:1000'])
      expect(isEnrolledForSandbox(sub, [], off.config), sub).toBe(false);
    // On the sandbox profile the same flag also admits the LOGIN, because there enrollment IS the
    // authentication -- a test user that could not be enrolled could not log in either.
    const sandbox = makeDeps({
      config: {
        routeProfile: 'sandbox',
        testUsers: 1000,
        sandbox: { ...base, allowedSubjects: [alice.sub], testUsersEnrolled: true },
      },
    });
    expect(isEnrolled(tester.sub, [], sandbox.config)).toBe(true);
    expect(isEnrolled('test:1001', [], sandbox.config)).toBe(false);
    // And with the flag off, that profile refuses the login as it always did.
    const closed = makeDeps({
      config: {
        routeProfile: 'sandbox',
        testUsers: 1000,
        sandbox: { ...base, allowedSubjects: [alice.sub] },
      },
    });
    expect(isEnrolled(tester.sub, [], closed.config)).toBe(false);
    // The IdP's group mark (#1282) admits the LOGIN, and — unlike a store enrollment, which is
    // re-read per request — it then rides the SIGNED API TOKEN: the routes honor the
    // principal's idpEnrolled claim through requireEnrolledPrincipal.
    expect(isEnrolled(outsider.sub, [], closed.config)).toBe(false);
    expect(isEnrolled(outsider.sub, [], closed.config, false, true)).toBe(true);
    // The route gate, as the handler applies it (combined is where the routes gate): a
    // principal carrying the claim is served even though the store and the allow list
    // know nothing of the subject.
    const comb = combined();
    const marked = { ...outsider, idpEnrolled: true } as typeof outsider;
    const served = await HANDLERS.listSandboxes!(ctx({ principal: marked }), comb);
    expect(served.status).toBe(200);
    expect(await codeOf(() => HANDLERS.listSandboxes!(ctx({ principal: outsider }), comb))).toBe(
      'not_enrolled',
    );
  });

  it('serves a sandbox route to an enrolled test user, not just the gate function', async () => {
    const base = makeDeps().config.sandbox!;
    const d = makeDeps({
      config: {
        routeProfile: 'combined',
        testUsers: 10,
        sandbox: { ...base, allowedSubjects: [alice.sub], testUsersEnrolled: true },
      },
    });
    expect(await outcome(() => HANDLERS.listSandboxes!(ctx({ principal: tester }), d))).not.toBe(
      'not_enrolled',
    );
    const beyond = { ...alice, sub: 'test:11', tenant: 'test:11' };
    expect(await codeOf(() => HANDLERS.listSandboxes!(ctx({ principal: beyond }), d))).toBe(
      'not_enrolled',
    );
  });

  it('refuses every template write to them, and leaves the reads open', async () => {
    const d = combined();
    const writes = [
      () => HANDLERS.createTemplate!(ctx({ principal: outsider, body: { id: 'x' } }), d),
      () =>
        HANDLERS.createTemplateBuild!(
          ctx({ principal: outsider, params: { id: 'x' }, body: {} }),
          d,
        ),
      () =>
        HANDLERS.activateTemplate!(ctx({ principal: outsider, params: { id: 'x' }, body: {} }), d),
      () =>
        HANDLERS.deactivateTemplate!(
          ctx({ principal: outsider, params: { id: 'x' }, body: {} }),
          d,
        ),
      () =>
        HANDLERS.cancelTemplateBuild!(
          ctx({ principal: outsider, params: { id: 'x', build: 'b' } }),
          d,
        ),
      () => HANDLERS.putPolicy!(ctx({ principal: outsider, body: {} }), d),
    ];
    for (const w of writes) expect(await codeOf(w)).toBe('not_enrolled');
  });

  it('answers the template, policy and quota reads to them (200, with a template store)', async () => {
    const d = combined();
    const dir = mkdtempSync(join(tmpdir(), 'cp-combined-'));
    const provenance = new ProvenanceStore({ dir, now: d.now });
    d.provenance = provenance;
    d.templates = new FileTemplateCatalog({
      dir,
      declared: [{ id: 'default', worker: 'sbx_default', description: 'default', tools: [] }],
      provenance,
      now: d.now,
    });
    d.policy = new FilePolicyStore({ dir, provenance });
    for (const principal of [outsider, tester, alice]) {
      const reads = {
        listTemplates: () => HANDLERS.listTemplates!(ctx({ principal }), d),
        getTemplate: () => HANDLERS.getTemplate!(ctx({ principal, params: { id: 'default' } }), d),
        getPolicy: () => HANDLERS.getPolicy!(ctx({ principal }), d),
        getQuota: () => HANDLERS.getQuota!(ctx({ principal }), d),
      };
      for (const [name, read] of Object.entries(reads)) {
        expect({ name, sub: principal.sub, status: (await read()).status }).toEqual({
          name,
          sub: principal.sub,
          status: 200,
        });
      }
    }
    const list = (await HANDLERS.listTemplates!(ctx({ principal: tester }), d)).body as {
      templates: { id: string }[];
    };
    expect(list.templates.map((t) => t.id)).toContain('default');
  });

  it('keeps sessions open to any logged-in subject, as on harness', async () => {
    const d = combined();
    expect(await outcome(() => HANDLERS.listSessions!(ctx({ principal: outsider }), d))).not.toBe(
      'not_enrolled',
    );
  });

  it('keeps the sandbox profile closed: a not-enrolled subject is refused even a read', async () => {
    const base = makeDeps().config.sandbox!;
    const d = makeDeps({
      config: { routeProfile: 'sandbox', sandbox: { ...base, allowedSubjects: [alice.sub] } },
    });
    expect(isEnrolled(outsider.sub, [], d.config)).toBe(false);
    expect(await codeOf(() => HANDLERS.listTemplates!(ctx({ principal: outsider }), d))).toBe(
      'not_enrolled',
    );
  });
});

describe('token separation on the combined profile (spec §3.3)', () => {
  it('mints API tokens under the harness issuer, so a sandbox stack on the same key refuses them', () => {
    expect(apiIssuer({ routeProfile: 'combined' })).toBe(DEFAULT_ISSUER);
    expect(apiIssuer({ routeProfile: 'sandbox' })).not.toBe(DEFAULT_ISSUER);
  });

  it('keeps the sandbox token its own type, audience and issuer', () => {
    const d = combined();
    const t = mintSandboxToken(d.signer, {
      sub: alice.sub,
      sbx: 'sbx-aaaa',
      wrk: 'sbx_default',
      wsk: 'sbx-aaaa',
      ttlSeconds: 60,
      now: 1_000,
      notAfter: 10_000,
      iss: d.config.sandbox!.issuer,
    } as never).token;
    const [h, b] = t
      .split('.')
      .slice(0, 2)
      .map((x) => JSON.parse(Buffer.from(x!, 'base64url').toString()));
    expect(h.typ).toBe('moca-sandbox+jwt');
    expect(b.aud).toBe('moca-sandbox');
    expect(b.iss).not.toBe(DEFAULT_ISSUER);
  });
});
