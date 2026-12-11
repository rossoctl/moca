import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry } from '../src/host-handlers.js';
import { ProvenanceStore, sha256Hex, verifyExport } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import {
  checkCreate,
  DEFAULT_OWNED,
  DEFAULT_POLICY,
  normalizeOwnRegistry,
  policyProblems,
  policyWriteProblems,
  PROFILE_RULES,
  registryHash,
  registryOf,
  type Policy,
} from '../src/template-policy.js';
import {
  BUILD_HOST,
  admin,
  alice,
  bob,
  codeOf,
  ctx,
  makeDeps,
  NOW_MS,
  type TestDeps,
} from './helpers/deps.js';

// The repository's own worked examples: the default sandbox image's spec, and a SWE-bench spec with
// its image builder's gate record.
const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const DEFAULT_SPEC = JSON.parse(readFileSync(join(EX, 'default.json'), 'utf8')) as Record<
  string,
  unknown
>;
const SPEC = JSON.parse(readFileSync(join(EX, 'django__django-11133.json'), 'utf8')) as Record<
  string,
  any
>; // eslint-disable-line @typescript-eslint/no-explicit-any
const GATE = readFileSync(join(EX, 'django__django-11133.gate-record.json'), 'utf8');
const GATE_SHA = `sha256:${sha256Hex(Buffer.from(GATE, 'utf8'))}`;
const { id: ID, image: IMAGE, schema: _s, notes: _n, ...REST } = SPEC;
const spec = REST;
const benchmarkPolicy: Policy = { ...DEFAULT_POLICY, trustedGateRecords: [GATE_SHA] };

let seq = 0;
function stored(policy: Policy = benchmarkPolicy): TestDeps {
  const dir = mkdtempSync(join(tmpdir(), 'cp-create-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const d = makeDeps({
    // Distinct in the first 26 hex characters, which is what a build handle keeps.
    newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
    templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST },
  });
  void d.policy!.set(policy, admin.sub);
  return d;
}
const body = (over: Record<string, unknown> = {}) => ({
  id: ID,
  image: IMAGE,
  spec,
  profile: 'benchmark',
  gateRecord: GATE,
  ...over,
});
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const create = async (d: TestDeps, b: unknown = body(), principal = alice) =>
  HANDLERS.createTemplate!(ctx({ principal, body: b }), d);
const refusal = async (d: TestDeps, b: unknown) => {
  try {
    await create(d, b);
  } catch (e) {
    return {
      code: (e as { code: string }).code,
      rule: (e as { extra?: { rule?: string } }).extra?.rule,
    };
  }
  return { code: 'none', rule: undefined };
};

describe('POST /v1/templates (§4, §8.1)', () => {
  it("queues the worked example's benchmark template: 202, a build handle, status queued", async () => {
    const d = stored();
    const r = await create(d);
    expect(r.status).toBe(202);
    const b = r.body as Body;
    expect(b).toMatchObject({ templateId: 'django-django-11133', buildId: null, status: 'queued' });
    expect(b.build).toMatch(/^\/v1\/templates\/django-django-11133\/builds\/b-[0-9a-f]{26}$/);
    const t = (await HANDLERS.getTemplate!(ctx({ principal: bob, params: { id: ID } }), d))
      .body as Body;
    expect(t).toMatchObject({ owner: alice.sub, visibility: 'deployment', onboarding: 'queued' });
    expect(t.builds[0]).toMatchObject({ status: 'queued', profile: 'benchmark', readiness: null });
    expect(t.builds[0].spec).toMatchObject({ guest_mb: 4096, vcpus: 2, seed: SPEC.seed });
  });

  it('records create, gate and check, chained to the policy record, verifiable offline', async () => {
    const d = stored();
    await create(d);
    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain.map((r) => r.kind)).toEqual(['create', 'gate', 'check']);
    expect(chain[1].body).toMatchObject({ record_sha256: GATE_SHA, source: 'trusted' });
    expect(chain[2].body).toMatchObject({
      outcome: 'admitted',
      profile: 'benchmark',
      at: 'create',
    });
    const exp = await d.provenance!.export([`template/${ID}`]);
    expect(exp.blobs.map((b) => b.sha256)).toEqual([GATE_SHA]);
    expect(verifyExport(JSON.parse(JSON.stringify(exp)))).toMatchObject({ ok: true });
  });

  it.each([
    [
      'an untrusted gate record',
      { gateRecord: GATE.replace('"passed": true', '"passed":  true') },
      'X1.trusted',
    ],
    ['no gate record for a benchmark', { gateRecord: undefined }, 'X10.record'],
    [
      'a source_record_digest that is not the image',
      { spec: { ...spec, source_record_digest: `sha256:${'f'.repeat(64)}` } },
      'X10',
    ],
    ['egress on a benchmark', { spec: { ...spec, egress: true } }, 'X11'],
    ['an unmeasured probe', { spec: { ...spec, probe_status: 'unmeasured' } }, 'M9'],
    ['a 32-character id', { id: 'llm-inference-batching-scheduler' }, 'M7.id'],
    ['a spec naming another id', { spec: { ...spec, id: 'other-template' } }, 'M7.spec_id'],
    [
      'a spec naming another image',
      { spec: { ...spec, image: IMAGE.replace(/.$/, '0') } },
      'M7.spec_image',
    ],
    ['a tag, not a digest', { image: 'images/moca-microvm:latest' }, 'M1'],
    [
      'a registry the policy does not allow',
      { image: IMAGE.replace('images/', 'evil.example.com/x/') },
      'registry',
    ],
    ['8 GiB on a benchmark', { spec: { ...spec, guest_ram_mb: 8192 } }, 'envelope'],
    [
      'both guest-size keys, the policy reading one and the build the other',
      { spec: { ...spec, guest_mb: 4096, guest_ram_mb: 16_384 } },
      'M7.guest',
    ],
    ['both guest-size keys, even equal', { spec: { ...spec, guest_mb: 4096 } }, 'M7.guest'],
    ['an unknown profile', { profile: 'gold' }, 'profile'],
    // A key every object inherits is not a profile: refused as unknown, never a 500.
    ['a prototype key as the profile', { profile: 'constructor' }, 'profile'],
    ['__proto__ as the profile', { profile: '__proto__' }, 'profile'],
    ['toString as the profile', { profile: 'toString' }, 'profile'],
    [
      'a root identity into an image refusing commits',
      { spec: { ...spec, guest_home_gitconfig: true } },
      'M8',
    ],
  ])('refuses %s with 422 policy_refused and the rule', async (_n, over, rule) => {
    const d = stored();
    expect(await refusal(d, body(over))).toEqual({ code: 'policy_refused', rule });
    expect((await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body).toMatchObject({
      templates: [],
    });
  });

  it("records a refusal on the caller's own template as a check, and queues nothing", async () => {
    const d = stored();
    await create(d);
    await refusal(d, body({ spec: { ...spec, egress: true } }));
    const t = (await d.templates!.get(ID))!;
    expect(t.builds).toHaveLength(1);
    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain.map((r) => r.kind)).toEqual(['create', 'gate', 'check', 'check']);
    expect(chain.at(-1)!.body).toMatchObject({ outcome: 'refused' });
  });

  it('X12 fails closed: skip_git_identity_check with a gate record that never measured the identity', async () => {
    const g = JSON.parse(GATE);
    delete g.observed.guest.git_identity;
    const bytes = JSON.stringify(g);
    const d = stored({
      ...benchmarkPolicy,
      trustedGateRecords: [`sha256:${sha256Hex(Buffer.from(bytes))}`],
    });
    expect(await refusal(d, body({ gateRecord: bytes }))).toEqual({
      code: 'policy_refused',
      rule: 'X12',
    });
  });

  it("records a refusal on the caller's own id, never on a new id or another subject's", async () => {
    const d = stored();
    await create(d); // alice owns ID now
    const len = async () => (await d.provenance!.chain(`template/${ID}`)).length;
    const before = await len();
    const bad = body({ image: 'docker.io/library/python:3.12' }); // refused: an unpinned image
    // bob's refused create on alice's id answers as a refusal, and writes nothing to her stream.
    await expect(create(d, bad, bob)).rejects.toMatchObject({ code: 'policy_refused' });
    expect(await len()).toBe(before);
    // alice's own refused create is recorded on her stream.
    await expect(create(d, bad)).rejects.toMatchObject({ code: 'policy_refused' });
    expect((await d.provenance!.chain(`template/${ID}`)).at(-1)).toMatchObject({
      kind: 'check',
      body: { outcome: 'refused' },
    });
    // A refusal on an id no template holds yet opens no stream: one audit line names it instead.
    const audited = () =>
      (d.streams.get('sh:cp:audit') ?? []).filter((r) => r.decision === 'template_create_refused');
    expect(audited()).toEqual([]);
    await expect(create(d, { ...bad, id: 'fresh-id' }, bob)).rejects.toMatchObject({
      code: 'policy_refused',
    });
    expect(await d.provenance!.chain('template/fresh-id')).toEqual([]);
    expect(audited()).toHaveLength(1);
    expect(audited()[0]).toMatchObject({
      subject: bob.sub,
      templateId: 'fresh-id',
      reason: 'policy_refused',
      rules: 'M1,registry,X10,X1.image',
    });
  });

  it.each([
    [
      'a gate record that failed',
      { gateRecord: GATE.replace('"passed": true', '"passed": false') },
      'X1',
    ],
    [
      'a gate record for another image',
      { gateRecord: GATE.replace(IMAGE.split('@')[1], `sha256:${'e'.repeat(64)}`) },
      'X1.image',
    ],
    [
      'skip_git_identity_check with no gate record',
      { gateRecord: undefined, spec: { ...spec, source_record_digest: undefined } },
      'X12',
    ],
  ])('applies X10 and X12 under base too: refuses %s', async (_n, over, rule) => {
    const d = stored();
    expect(await refusal(d, body({ profile: 'base', ...over }))).toEqual({
      code: 'policy_refused',
      rule,
    });
  });

  it('lets a base-profile template through with no gate record', async () => {
    const d = stored();
    const r = await create(
      d,
      body({
        profile: 'base',
        gateRecord: undefined,
        spec: { ...spec, source_record_digest: undefined, skip_git_identity_check: false },
      }),
    );
    expect(r.status).toBe(202);
  });

  it("creates the default sandbox image's sample under base, ghcr.io allowed by default", async () => {
    const { id, image, schema: _s, ...rest } = DEFAULT_SPEC;
    const b = { id, image, spec: rest };
    // A policy that lists only the build host's default registry refuses the sample, on ghcr.io.
    const narrow = stored({ ...benchmarkPolicy, allowedRegistries: ['<default>'] });
    expect(await refusal(narrow, b)).toEqual({ code: 'policy_refused', rule: 'registry' });
    // The default policy admits ghcr.io, so this needs no policy change.
    const d = stored();
    const r = await create(d, b);
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ templateId: 'default', status: 'queued' });
    const t = (
      await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: String(id) } }), d)
    ).body as Body;
    expect(t.builds[0]).toMatchObject({ profile: 'base', spec: { guest_mb: 256, vcpus: 1 } });
  });

  it('keeps ids unique per deployment: 409 template_exists for another subject, a new build for the owner', async () => {
    const d = stored();
    await create(d);
    expect(await codeOf(() => create(d, body(), bob))).toBe('template_exists');
    expect(
      (await create(d, body({ spec: { ...spec, description: 'another build' } }))).status,
    ).toBe(202);
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds).toHaveLength(2);
  });

  it('reuses a build with the same inputs (§3.2): no second build, and a new one when they differ', async () => {
    const d = stored();
    const first = await create(d);
    const again = await create(d);
    // Still queued: the same build is answered, followed by its handle.
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ status: 'queued', buildId: null, reused: true });
    expect((again.body as Body).build).toBe((first.body as Body).build);
    const builds = async () =>
      ((await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d)).body as Body)
        .builds as Body[];
    expect(await builds()).toHaveLength(1);
    // A different spec is a different build.
    expect(
      (await create(d, body({ spec: { ...spec, description: 'another build' } }))).body,
    ).not.toHaveProperty('reused');
    expect(await builds()).toHaveLength(2);
  });

  it('reuses a registered build only while a host holds its snapshot (lifecycle spec §4, Reuse)', async () => {
    const d = stored();
    const hosts = new HostRegistry();
    d.hosts = hosts;
    const limits = {
      activeLimit: 4,
      idleLimitSeconds: 3600,
      buildConcurrency: 1,
      diskFreeGb: 200,
      diskFloorGb: 60,
      agentInstall: false,
    };
    const nowS = NOW_MS / 1000;
    hosts.set('host-1', { at: nowS, holds: {}, running: [], limits });
    await create(d);
    // On its way, a build has no snapshot yet: it is reused although no host holds it.
    expect((await create(d)).body).toMatchObject({ status: 'queued', reused: true });
    const H = 'sha256:' + 'b'.repeat(64);
    await d.templates!.update!(ID, async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((x) => ({ ...x, status: 'registered' as const, buildId: H })),
    }));
    hosts.set('host-1', { at: nowS, holds: { [H]: ID }, running: [], limits });
    const held = await create(d);
    expect(held.status).toBe(200);
    expect(held.body).toMatchObject({ status: 'registered', reused: true, buildId: H });
    // The snapshot was removed from every host: no host holds it, so the create builds again.
    hosts.set('host-1', { at: nowS, holds: {}, running: [], limits });
    const again = await create(d);
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ status: 'queued', buildId: null });
    expect(again.body).not.toHaveProperty('reused');
  });

  it('does not count a stale host as holding a registered build for reuse (HOST_STALE_S)', async () => {
    const d = stored();
    const hosts = new HostRegistry();
    d.hosts = hosts;
    const limits = {
      activeLimit: 4,
      idleLimitSeconds: 3600,
      buildConcurrency: 1,
      diskFreeGb: 200,
      diskFloorGb: 60,
      agentInstall: false,
    };
    const nowS = NOW_MS / 1000;
    await create(d);
    const H = 'sha256:' + 'b'.repeat(64);
    await d.templates!.update!(ID, async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((x) => ({ ...x, status: 'registered' as const, buildId: H })),
    }));
    // The host listing the snapshot last reported past HOST_STALE_S: placement leaves it out, so a
    // sandbox create on the build would be refused. Another host reports, holding nothing of it:
    // the create builds again.
    hosts.set('host-1', { at: nowS - 400, holds: { [H]: ID }, running: [], limits });
    hosts.set('host-2', { at: nowS, holds: {}, running: [], limits });
    const stale = await create(d);
    expect(stale.status).toBe(202);
    expect(stale.body).not.toHaveProperty('reused');
  });

  it('reuses a registered build while no fresh host reports at all (holding unknown)', async () => {
    const d = stored();
    const hosts = new HostRegistry();
    d.hosts = hosts;
    const limits = {
      activeLimit: 4,
      idleLimitSeconds: 3600,
      buildConcurrency: 1,
      diskFreeGb: 200,
      diskFloorGb: 60,
      agentInstall: false,
    };
    await create(d);
    const H = 'sha256:' + 'b'.repeat(64);
    await d.templates!.update!(ID, async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((x) => ({ ...x, status: 'registered' as const, buildId: H })),
    }));
    // No host has reported (a restart): reused.
    expect((await create(d)).body).toMatchObject({ reused: true, buildId: H });
    // The only host is silent past HOST_STALE_S, holding nothing at its last report: reused.
    hosts.set('host-1', { at: NOW_MS / 1000 - 400, holds: {}, running: [], limits });
    expect((await create(d)).body).toMatchObject({ reused: true, buildId: H });
  });

  it('answers a registered build 200 with its buildId, and builds again after a failure', async () => {
    const d = stored();
    await create(d);
    const setStatus = (status: string, buildId?: string) =>
      d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((x) => ({
          ...x,
          status: status as never,
          ...(buildId ? { buildId } : {}),
        })),
      }));
    await setStatus('registered', 'sha256:' + 'a'.repeat(64));
    const r = await create(d);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      status: 'registered',
      buildId: 'sha256:' + 'a'.repeat(64),
      build: `/v1/templates/${ID}/builds/sha256:${'a'.repeat(64)}`,
      reused: true,
    });
    await setStatus('failed');
    expect((await create(d)).status).toBe(202);
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds).toHaveLength(2);
  });

  it("hides another's private template behind 404 even on create", async () => {
    const d = stored();
    await create(d, body({ visibility: 'private' }));
    expect(await codeOf(() => create(d, body(), bob))).toBe('template_not_found');
  });

  it('POST /v1/templates/{id}/builds: the owner adds a build; others and unknown ids are refused', async () => {
    const d = stored();
    await create(d);
    const r = await HANDLERS.createTemplateBuild!(
      ctx({ principal: alice, params: { id: ID }, body: body() }),
      d,
    );
    expect(r.status).toBe(202);
    expect(
      await codeOf(() =>
        HANDLERS.createTemplateBuild!(ctx({ principal: bob, params: { id: ID }, body: body() }), d),
      ),
    ).toBe('template_exists');
    expect(
      await codeOf(() =>
        HANDLERS.createTemplateBuild!(
          ctx({ principal: alice, params: { id: 'nope' }, body: body({ id: 'nope' }) }),
          d,
        ),
      ),
    ).toBe('template_not_found');
  });

  it('enforces the per-subject quotas (§6.2): 429 quota_exceeded, naming which', async () => {
    const d = stored({ ...benchmarkPolicy, quota: { templates: 1, buildsQueued: 2, active: 1 } });
    await create(d);
    await create(d, body({ spec: { ...spec, description: 'a second build' } }));
    const e = await create(d, body({ spec: { ...spec, description: 'a third' } })).catch((x) => x);
    expect(e.code).toBe('quota_exceeded');
    expect(e.extra).toEqual({ quota: 'buildsQueued' });
    const other = await create(d, body({ id: 'other-template' })).catch((x) => x);
    expect(other.extra).toEqual({ quota: 'templates' });
  });

  it('counts a probing build as queued, and charges an admin-added build to the owner', async () => {
    const d = stored({ ...benchmarkPolicy, quota: { templates: 10, buildsQueued: 1, active: 1 } });
    await create(d);
    await d.templates!.update!(ID, async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({ ...b, status: 'probing' as const })),
    }));
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.buildsQueued.used).toBe(1);
    const more = (principal: typeof alice) =>
      HANDLERS.createTemplateBuild!(
        ctx({
          principal,
          params: { id: ID },
          body: body({ spec: { ...spec, description: 'another build' } }),
        }),
        d,
      );
    expect((await more(alice).catch((x) => x)).extra).toEqual({ quota: 'buildsQueued' });
    // The admin's build of alice's template is alice's: refused on her quota, not the admin's.
    expect((await more(admin).catch((x) => x)).extra).toEqual({ quota: 'buildsQueued' });
    const qa = (await HANDLERS.getQuota!(ctx({ principal: admin }), d)).body as Body;
    expect(qa.buildsQueued.used).toBe(0);
  });

  it('stores the guest_mb alias as guest_ram_mb, the key the build reads, and reuses across the two', async () => {
    const d = stored();
    const { guest_ram_mb, ...rest } = spec;
    const r = await create(d, body({ spec: { ...rest, guest_mb: guest_ram_mb } }));
    expect(r.status).toBe(202);
    const rec = (await d.provenance!.chain(`template/${ID}`)).find((x) => x.kind === 'create')!;
    expect(rec.body.spec).toMatchObject({ guest_ram_mb: 4096 });
    expect(rec.body.spec).not.toHaveProperty('guest_mb');
    const doc = (await d.templates!.get(ID))!;
    expect(doc.builds[0].request?.spec).toMatchObject({ guest_ram_mb: 4096 });
    expect(doc.builds[0].request?.spec).not.toHaveProperty('guest_mb');
    expect((await create(d)).body).toMatchObject({ reused: true });
  });

  it('holds the quotas under concurrent creates for different ids', async () => {
    const d = stored({ ...benchmarkPolicy, quota: { templates: 1, buildsQueued: 10, active: 1 } });
    const ids = ['par-a', 'par-b', 'par-c'];
    const rs = await Promise.allSettled(ids.map((id) => create(d, body({ id }))));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const codes = rs.flatMap((r) => (r.status === 'rejected' ? [r.reason.code] : []));
    expect(codes).toEqual(['quota_exceeded', 'quota_exceeded']);
    const listed = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(listed.templates).toHaveLength(1);

    // buildsQueued, with two new builds of two of one's own templates at once.
    const d2 = stored({ ...benchmarkPolicy, quota: { templates: 10, buildsQueued: 3, active: 1 } });
    await create(d2, body({ id: 'own-a' }));
    await create(d2, body({ id: 'own-b' }));
    const more = (id: string) =>
      HANDLERS.createTemplateBuild!(
        ctx({
          principal: alice,
          params: { id },
          body: body({ spec: { ...spec, description: `more of ${id}` } }),
        }),
        d2,
      );
    const rs2 = await Promise.allSettled([more('own-a'), more('own-b')]);
    expect(rs2.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(rs2.flatMap((r) => (r.status === 'rejected' ? [r.reason.extra] : []))).toEqual([
      { quota: 'buildsQueued' },
    ]);
  });

  it('answers that a deployment without SH_PROVENANCE_DIR stores no templates', async () => {
    const d = makeDeps({ config: { routeProfile: 'sandbox' } });
    expect(await codeOf(() => create(d))).toBe('invalid_request');
  });
});

describe('POST /v1/templates/{id}/builds/{build}/cancel (§5.1)', () => {
  const cancel = (d: TestDeps, build: string, principal = alice) =>
    HANDLERS.cancelTemplateBuild!(ctx({ principal, params: { id: ID, build } }), d);
  const handleOf = (r: { body: unknown }) => ((r.body as Body).build as string).split('/').pop()!;

  it('the owner cancels a queued build: failed, step cancelled, a build record naming who', async () => {
    const d = stored();
    const h = handleOf(await create(d));
    const r = await cancel(d, h);
    expect(r).toMatchObject({ status: 200, body: { templateId: ID, build: h, status: 'failed' } });
    const b = (
      await HANDLERS.getTemplateBuild!(ctx({ principal: alice, params: { id: ID, build: h } }), d)
    ).body as Body;
    expect(b).toMatchObject({
      status: 'failed',
      handle: h,
      reason: { step: 'cancelled', message: `cancelled by ${alice.sub}` },
    });
    const last = (await d.provenance!.chain(`template/${ID}`)).at(-1)!;
    expect(last).toMatchObject({
      kind: 'build',
      subject: alice.sub,
      body: { handle: h, outcome: 'cancelled' },
    });
    // A cancelled build is never reused, and no longer counts as queued.
    expect((await create(d)).body).not.toHaveProperty('reused');
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.buildsQueued.used).toBe(1);
  });

  it('frees the template slot of a template whose only build was cancelled', async () => {
    const d = stored({ ...benchmarkPolicy, quota: { templates: 1, buildsQueued: 10, active: 1 } });
    const h = handleOf(await create(d));
    expect((await create(d, body({ id: 'other-template' })).catch((x) => x)).extra).toEqual({
      quota: 'templates',
    });
    await cancel(d, h);
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.templates.used).toBe(0);
    expect((await create(d, body({ id: 'other-template' }))).status).toBe(202);
  });

  it('checks the templates quota when a template that holds no slot gets a new build', async () => {
    const d = stored({ ...benchmarkPolicy, quota: { templates: 1, buildsQueued: 10, active: 1 } });
    await cancel(d, handleOf(await create(d)));
    expect((await create(d, body({ id: 'other-template' }))).status).toBe(202);
    const again = { spec: { ...spec, description: 'built again' } };
    const viaBuilds = await HANDLERS.createTemplateBuild!(
      ctx({ principal: alice, params: { id: ID }, body: body(again) }),
      d,
    ).catch((x) => x);
    expect(viaBuilds.extra).toEqual({ quota: 'templates' });
    expect((await create(d, body(again)).catch((x) => x)).extra).toEqual({ quota: 'templates' });
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.templates.used).toBe(1);
    // A template that holds its slot still takes new builds at the limit.
    const more = await HANDLERS.createTemplateBuild!(
      ctx({
        principal: alice,
        params: { id: 'other-template' },
        body: body({ id: 'other-template', ...again }),
      }),
      d,
    );
    expect(more.status).toBe(202);
  });

  it('bounds the template ids a subject owns in any status: a create-then-cancel loop stops', async () => {
    const d = stored({
      ...benchmarkPolicy,
      quota: { templates: 1, buildsQueued: 1, active: 1, owned: 2 },
    });
    await cancel(d, handleOf(await create(d)));
    const hb = handleOf(await create(d, body({ id: 'loop-b' })));
    await HANDLERS.cancelTemplateBuild!(
      ctx({ principal: alice, params: { id: 'loop-b', build: hb } }),
      d,
    );
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q).toMatchObject({
      templates: { used: 0 },
      buildsQueued: { used: 0 },
      owned: { limit: 2, used: 2 },
    });
    expect((await create(d, body({ id: 'loop-c' })).catch((x) => x)).extra).toEqual({
      quota: 'owned',
    });
    expect(await d.templates!.get('loop-c')).toBeNull();
    expect(await d.provenance!.chain('template/loop-c')).toEqual([]);
    // The subject's own ids still take new builds: owned counts new ids only.
    expect((await create(d, body({ spec: { ...spec, description: 'again' } }))).status).toBe(202);
  });

  it('applies the default owned quota to a policy that does not set one', async () => {
    const { owned: _o, ...quota } = DEFAULT_POLICY.quota;
    const d = stored({ ...benchmarkPolicy, quota });
    await create(d);
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.owned).toEqual({ limit: DEFAULT_OWNED, used: 1 });
  });

  it('refuses another subject, an unknown build, and a build already failed', async () => {
    const d = stored();
    const h = handleOf(await create(d));
    expect(await codeOf(() => cancel(d, h, bob))).toBe('forbidden');
    expect(await codeOf(() => cancel(d, `b-${'0'.repeat(26)}`))).toBe('template_not_found');
    await cancel(d, h);
    expect(await codeOf(() => cancel(d, h))).toBe('invalid_request');
    // An admin may cancel any template's build.
    const h2 = handleOf(await create(d, body({ spec: { ...spec, description: 'b2' } })));
    expect((await cancel(d, h2, admin)).status).toBe(200);
  });
});

describe('policy and quota routes', () => {
  it('GET /v1/policy shows the policy and its record; PUT is admin-only and recorded', async () => {
    const d = stored();
    const g = (await HANDLERS.getPolicy!(ctx({ principal: alice }), d)).body as Body;
    expect(g.policy.trustedGateRecords).toEqual([GATE_SHA]);
    expect(g.digest).toMatch(/^sha256:/);
    expect(
      await codeOf(() => HANDLERS.putPolicy!(ctx({ principal: alice, body: DEFAULT_POLICY }), d)),
    ).toBe('forbidden');
    const p = (await HANDLERS.putPolicy!(ctx({ principal: admin, body: DEFAULT_POLICY }), d))
      .body as Body;
    expect(p.record).not.toBe(g.record);
    expect(
      await codeOf(() =>
        HANDLERS.putPolicy!(
          ctx({ principal: admin, body: { ...DEFAULT_POLICY, defaultProfile: 'none' } }),
          d,
        ),
      ),
    ).toBe('invalid_request');
    expect((await d.provenance!.chain('policy')).map((r) => r.subject)).toEqual([
      admin.sub,
      admin.sub,
    ]);
  });

  it('PUT /v1/policy refuses a rule id no check acts on, and an exact envelope not of whole numbers', () => {
    const bench = DEFAULT_POLICY.profiles.benchmark!;
    const withBench = (b: unknown) => ({
      ...DEFAULT_POLICY,
      profiles: { ...DEFAULT_POLICY.profiles, benchmark: b },
    });
    expect(policyProblems(DEFAULT_POLICY)).toEqual([]);
    for (const requires of [['X13'], ['x11'], [1]])
      expect(policyProblems(withBench({ ...bench, requires })).join()).toMatch(/requires/);
    for (const exact of [
      { guestMb: '4096', vcpus: 2 },
      { guestMb: 4096 },
      { guestMb: 0, vcpus: 2 },
      null,
    ])
      expect(
        policyProblems(withBench({ ...bench, envelope: { ...bench.envelope, exact } })).join(),
      ).toMatch(/exact/);
    expect(PROFILE_RULES).toEqual(DEFAULT_POLICY.profiles.benchmark!.requires);
    const { owned: _o, ...noOwned } = DEFAULT_POLICY.quota;
    expect(policyProblems({ ...DEFAULT_POLICY, quota: noOwned })).toEqual([]);
    for (const owned of [-1, 1.5, '200', null])
      expect(
        policyProblems({ ...DEFAULT_POLICY, quota: { ...DEFAULT_POLICY.quota, owned } }).join(),
      ).toMatch(/owned/);
  });

  it('fails closed on a stored policy naming an unknown rule id, until an admin sets a valid one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-policy-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const bad = {
      ...DEFAULT_POLICY,
      profiles: {
        ...DEFAULT_POLICY.profiles,
        benchmark: { ...DEFAULT_POLICY.profiles.benchmark!, requires: ['X13'] },
      },
    };
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ policy: bad, record: 'sha256:x' }));
    const store = new FilePolicyStore({ dir, provenance });
    await expect(store.current()).rejects.toThrow(/policy.json is invalid: .*requires/);
    await store.set(DEFAULT_POLICY, admin.sub);
    expect((await store.current()).policy).toEqual(DEFAULT_POLICY);
  });

  // #1081: a profile that requires X15 but pins no exact size. PUT refuses it; a policy stored
  // with one before still loads, and a create on it fails X15 instead of skipping it.
  const noExact: Policy = {
    ...benchmarkPolicy,
    profiles: {
      ...benchmarkPolicy.profiles,
      sized: {
        requires: ['X1', 'X15'],
        requireOfflineGate: false,
        envelope: { maxGuestMb: 8192, maxVcpus: 4, maxWorkspaceMb: 16_384 },
      },
    },
  };
  // #1206: a profile whose envelope.exact is above its maximums admits no spec under X15. PUT
  // refuses it; a policy stored with one before still loads, takes quota writes, and refuses
  // creates on that profile.
  const bench = benchmarkPolicy.profiles.benchmark!;
  const withSized = (exact: { guestMb: number; vcpus: number }): Policy => ({
    ...benchmarkPolicy,
    profiles: {
      ...benchmarkPolicy.profiles,
      sized: { ...bench, envelope: { ...bench.envelope, exact } },
    },
  });
  const over = withSized({
    guestMb: bench.envelope.maxGuestMb * 2,
    vcpus: bench.envelope.maxVcpus,
  });
  /** Deps whose policy.json already holds `policy`, written without PUT's checks. */
  const legacy = (policy: Policy): TestDeps => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-legacy-'));
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ policy, record: 'sha256:x' }));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    return makeDeps({
      newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
      templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
      provenance,
      policy: new FilePolicyStore({ dir, provenance }),
      config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST },
    });
  };

  it('PUT /v1/policy refuses a profile that requires X15 and sets no envelope.exact (#1081)', async () => {
    const d = stored();
    const before = (await d.policy!.current()).record;
    await expect(
      HANDLERS.putPolicy!(ctx({ principal: admin, body: noExact }), d),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'sized.requires X15 needs envelope.exact, the size X15 checks (X15)',
    });
    expect((await d.policy!.current()).record).toBe(before);
    expect(policyWriteProblems(DEFAULT_POLICY)).toEqual([]);
    // policyProblems, which every read and quota write checks, still accepts it.
    expect(policyProblems(noExact)).toEqual([]);
    // With the exact size set, or X15 dropped, the same PUT is accepted.
    const sized = noExact.profiles.sized!;
    for (const fixed of [
      { ...sized, envelope: { ...sized.envelope, exact: { guestMb: 2048, vcpus: 2 } } },
      { ...sized, requires: ['X1'] },
    ])
      expect(
        policyWriteProblems({ ...noExact, profiles: { ...noExact.profiles, sized: fixed } }),
      ).toEqual([]);
  });

  it('fails X15 at create on a stored profile that requires X15 and sets no envelope.exact (#1081)', async () => {
    const d = legacy(noExact);
    const b = body({ profile: 'sized' });
    expect(await refusal(d, b)).toEqual({ code: 'policy_refused', rule: 'X15' });
    await expect(create(d, b)).rejects.toMatchObject({
      message: expect.stringContaining(
        'the sized profile requires X15 but sets no envelope.exact (X15)',
      ),
    });
    const r = checkCreate(
      { id: ID, image: IMAGE, spec, profile: 'sized', gateRecordBytes: Buffer.from(GATE) },
      noExact,
    );
    expect(r.failed).toMatchObject({ rule: 'X15', passed: false });
  });

  it('still reads a stored policy with such a profile, and writes quotas on it (#1081)', async () => {
    const d = legacy(noExact);
    expect((await HANDLERS.getPolicy!(ctx({ principal: alice }), d)).body).toMatchObject({
      policy: { profiles: { sized: { requires: ['X1', 'X15'] } } },
    });
    const q = await HANDLERS.putQuota!(
      ctx({
        principal: admin,
        params: { subject: alice.sub },
        body: { templates: 5, buildsQueued: 2, active: 1 },
      }),
      d,
    );
    expect(q.status).toBe(200);
    expect((await d.policy!.current()).policy.profiles.sized).toEqual(noExact.profiles.sized);
    // The default profile's creates are unaffected.
    expect((await create(d)).status).toBe(202);
  });

  it('PUT /v1/policy refuses an envelope.exact above the maximums, naming the profile and field (#1206)', async () => {
    const { maxGuestMb, maxVcpus } = bench.envelope;
    const d = stored();
    const before = (await d.policy!.current()).record;
    await expect(
      HANDLERS.putPolicy!(ctx({ principal: admin, body: over }), d),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      message: `sized.envelope.exact.guestMb (${maxGuestMb * 2}) must not exceed sized.envelope.maxGuestMb (${maxGuestMb})`,
    });
    const both = withSized({ guestMb: maxGuestMb + 1, vcpus: maxVcpus + 1 });
    await expect(
      HANDLERS.putPolicy!(ctx({ principal: admin, body: both }), d),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      message:
        `sized.envelope.exact.guestMb (${maxGuestMb + 1}) must not exceed sized.envelope.maxGuestMb (${maxGuestMb}); ` +
        `sized.envelope.exact.vcpus (${maxVcpus + 1}) must not exceed sized.envelope.maxVcpus (${maxVcpus})`,
    });
    expect((await d.policy!.current()).record).toBe(before);
    // policyProblems, which every read and quota write checks, still accepts both.
    expect(policyProblems(over)).toEqual([]);
    expect(policyProblems(both)).toEqual([]);
  });

  it('PUT /v1/policy accepts an envelope.exact equal to the maximums, or below them (#1206)', async () => {
    const { maxGuestMb, maxVcpus } = bench.envelope;
    expect(policyWriteProblems(DEFAULT_POLICY)).toEqual([]);
    expect(policyWriteProblems(withSized({ guestMb: maxGuestMb / 2, vcpus: 1 }))).toEqual([]);
    const atMax = withSized({ guestMb: maxGuestMb, vcpus: maxVcpus });
    const d = stored();
    const r = await HANDLERS.putPolicy!(ctx({ principal: admin, body: atMax }), d);
    expect(r.status).toBe(200);
    expect((await d.policy!.current()).policy.profiles.sized).toEqual(atMax.profiles.sized);
  });

  it('still reads a stored policy whose envelope.exact exceeds a maximum, writes quotas, and refuses creates on it (#1206)', async () => {
    const d = legacy(over);
    expect((await HANDLERS.getPolicy!(ctx({ principal: alice }), d)).body).toMatchObject({
      policy: { profiles: { sized: { envelope: over.profiles.sized!.envelope } } },
    });
    const q = await HANDLERS.putQuota!(
      ctx({
        principal: admin,
        params: { subject: alice.sub },
        body: { templates: 5, buildsQueued: 2, active: 1 },
      }),
      d,
    );
    expect(q.status).toBe(200);
    expect((await d.policy!.current()).policy.profiles.sized).toEqual(over.profiles.sized);
    // A create on that profile fails closed: a spec inside the maximums fails X15, and one at the
    // exact size is outside the envelope.
    expect(await refusal(d, body({ profile: 'sized' }))).toEqual({
      code: 'policy_refused',
      rule: 'X15',
    });
    expect(
      await refusal(
        d,
        body({ profile: 'sized', spec: { ...spec, guest_ram_mb: bench.envelope.maxGuestMb * 2 } }),
      ),
    ).toEqual({ code: 'policy_refused', rule: 'envelope' });
    // The default profile's creates are unaffected.
    expect((await create(d)).status).toBe(202);
  });

  it("GET /v1/quota shows the limits and the caller's use", async () => {
    const d = stored();
    await create(d);
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q).toMatchObject({
      templates: { used: 1 },
      buildsQueued: { used: 1 },
      active: { used: 0 },
    });
    const qb = (await HANDLERS.getQuota!(ctx({ principal: bob }), d)).body as Body;
    expect(qb.templates.used).toBe(0);
    // The sandbox profile: its live-sandbox cap is shown, nothing used yet.
    // With no quota `sandboxes`, the deployment's (#1208).
    expect(q.sandboxes).toEqual({ limit: 3, used: 0, source: 'settings' });
  });

  it("shows the live-sandbox cap with the caller's live sandboxes, ended ones not counted", async () => {
    const d = stored();
    const nowS = NOW_MS / 1000;
    const rec = (id: string, expiresAt: number) => ({
      id,
      owner: alice.sub,
      tenant: alice.sub,
      name: '',
      template: 'default',
      worker: 'sbx_default',
      wsk: id,
      labels: {},
      createdAt: nowS - 120,
      expiresAt,
      mode: 'per-exec' as const,
      idleTimeoutS: 0,
      modeEpoch: 0,
    });
    const limits = { perSubject: 3, total: 40, retentionS: 3600 };
    await d.sandboxes!.create(rec('sbx-live', nowS + 60), limits, nowS - 120);
    await d.sandboxes!.create(rec('sbx-ended', nowS - 60), limits, nowS - 120);
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.sandboxes).toEqual({ limit: 3, used: 1, source: 'settings' });
    expect(q.active).toEqual({ limit: benchmarkPolicy.quota.active, used: 0 });
    // The harness profile holds no sandboxes: no cap is shown there.
    const h = stored();
    h.config = { ...h.config, routeProfile: 'harness', sandbox: undefined };
    h.sandboxes = undefined;
    expect((await HANDLERS.getQuota!(ctx({ principal: alice }), h)).body).not.toHaveProperty(
      'sandboxes',
    );
  });
});

describe('the rules alone', () => {
  it('reads the registry host of an image reference', () => {
    expect(registryOf('images/moca-microvm@sha256:ab')).toBe('<default>');
    expect(registryOf('ghcr.io/rossoctl/moca@sha256:ab')).toBe('ghcr.io');
    expect(registryOf('localhost:5000/x@sha256:ab')).toBe('localhost:5000');
    expect(registryOf('x@sha256:ab')).toBe('<default>');
    expect(registryOf('GHCR.io/rossoctl/moca@sha256:ab')).toBe('ghcr.io');
    expect(registryOf('Images/x@sha256:ab')).toBe('<default>');
  });

  it('M1 takes the distribution reference grammar, pinned by digest, no tag', () => {
    const d = `@sha256:${'a'.repeat(64)}`;
    const m1 = (image: string) =>
      checkCreate({ id: 'x', image, spec: {} }, DEFAULT_POLICY).results.find(
        (r) => r.rule === 'M1',
      )!.passed;
    for (const ok of [
      'images/moca-microvm',
      'x',
      'ghcr.io/rossoctl/moca',
      'GHCR.io/rossoctl/moca',
      'localhost:5000/a/b_c/d.e/f__g/h--i',
      'localhost/x',
    ])
      expect(m1(ok + d), ok).toBe(true);
    for (const bad of [
      'Images/X',
      '-x',
      'a//b',
      '../x',
      'x:tag',
      'ghcr.io/x:1',
      'a/\tb',
      'a/b\u0007',
      'x/',
      '-bad.host/x',
      'a/B',
      `${'a'.repeat(256)}`,
    ])
      expect(m1(bad + d), bad).toBe(false);
    expect(m1('x@sha256:abc')).toBe(false);
    // An allowed host matches whatever case either side writes it in.
    const pol = { ...DEFAULT_POLICY, allowedRegistries: ['GHCR.IO'] };
    const reg = checkCreate(
      { id: 'x', image: `ghcr.io/rossoctl/moca${d}`, spec: {} },
      pol,
    ).results.find((r) => r.rule === 'registry')!;
    expect(reg.passed).toBe(true);
  });

  it('passes the worked example in full under its policy, every rule listed', () => {
    const r = checkCreate(
      { id: ID, image: IMAGE, spec, profile: 'benchmark', gateRecordBytes: Buffer.from(GATE) },
      benchmarkPolicy,
    );
    expect(r.failed).toBeUndefined();
    expect(r.results.map((x) => x.rule)).toEqual(
      expect.arrayContaining([
        'M1',
        'M7.id',
        'M9',
        'X1',
        'X1.trusted',
        'X10',
        'X11',
        'X12',
        'X14',
        'X15',
      ]),
    );
  });
});

// #1141: a user wrote their deployment's own registry out in full and was refused as if they had
// named a registry nobody allowed, and told to ask an admin to allow it -- which would not have
// worked either: the host refuses to send a template record naming its registry (`leak_refused`),
// so the create would have been admitted and the build failed at the report. The host now reports
// the hash of its SBX_REGISTRY, which is enough to know the image is one of the deployment's own.
describe("the deployment's own registry (#1141)", () => {
  const LIMITS = {
    activeLimit: 4,
    idleLimitSeconds: 3600,
    buildConcurrency: 1,
    diskFreeGb: 200,
    diskFloorGb: 60,
    agentInstall: false,
  };
  /** Deps whose one host reports `reg` as the registry it pulls from, by hash. */
  const withOwnRegistry = (reg: string | undefined, policy: Policy = benchmarkPolicy): TestDeps => {
    const d = stored(policy);
    const hosts = new HostRegistry();
    d.hosts = hosts;
    hosts.set('host-1', {
      at: NOW_MS / 1000,
      holds: {},
      running: [],
      limits: LIMITS,
      ...(reg ? { registrySha256: registryHash(reg) } : {}),
    });
    return d;
  };
  const hosted = (image: string) => `ghcr.io/${image}`;
  const DIGEST = `@sha256:${'a'.repeat(64)}`;
  /** The create as the host form and as the bare form, spec's copy of the image included. */
  const hostForm = () => body({ image: hosted(IMAGE), spec: { ...spec, image: hosted(IMAGE) } });
  const bareForm = () => body({ spec: { ...spec, image: IMAGE } });

  it('admits the host form, and keeps the image without the host', async () => {
    const d = withOwnRegistry('ghcr.io');
    const r = await create(d, hostForm());
    expect(r.status).toBe(202);
    // Stored without the host, so the record the host builds never names its registry.
    const t = (await d.templates!.get(ID))!;
    expect(t.builds[0].request?.image).toBe(IMAGE);
    expect(t.builds[0].request?.spec).toMatchObject({ image: IMAGE });
    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain[0].body).toMatchObject({ image: IMAGE });
    expect(JSON.stringify(chain)).not.toContain('ghcr.io');
  });

  it('is the same create either way: the host form reuses the build the bare form queued', async () => {
    const d = withOwnRegistry('ghcr.io');
    await create(d, bareForm());
    expect((await create(d, hostForm())).body).toMatchObject({ reused: true });
    expect((await d.templates!.get(ID))!.builds).toHaveLength(1);
  });

  it('refuses it where no host reports that registry, with the hint that fixes it', async () => {
    // ghcr.io is in the default policy; a deployment that took it out needs the hint.
    const d = withOwnRegistry(undefined, {
      ...benchmarkPolicy,
      allowedRegistries: ['<default>'],
    });
    await expect(create(d, hostForm())).rejects.toMatchObject({
      code: 'policy_refused',
      // The whole point of the hint: the user is told what to write, not to go and ask an admin
      // to allow ghcr.io (which would admit the create and fail the build).
      message: `image registry ghcr.io is not allowed (policy allowedRegistries). If this is your deployment's own registry, write the image without its host: ${IMAGE}`,
    });
  });

  it('still refuses a registry no host calls its own', async () => {
    const d = withOwnRegistry('ghcr.io');
    const evil = IMAGE.replace('images/', 'evil.example.com/x/');
    expect(await refusal(d, body({ image: evil, spec: { ...spec, image: evil } }))).toEqual({
      code: 'policy_refused',
      rule: 'registry',
    });
  });

  it('hashes the registry host case-insensitively, and leaves every other image alone', () => {
    const own = new Set([registryHash('ghcr.io')]);
    expect(normalizeOwnRegistry(`GHCR.io/team/x${DIGEST}`, own)).toBe(`team/x${DIGEST}`);
    expect(normalizeOwnRegistry(`team/x${DIGEST}`, own)).toBe(`team/x${DIGEST}`);
    expect(normalizeOwnRegistry(`other.example/team/x${DIGEST}`, own)).toBe(
      `other.example/team/x${DIGEST}`,
    );
    // No host has reported one: nothing is its own registry, so nothing is rewritten.
    expect(normalizeOwnRegistry(`ghcr.io/team/x${DIGEST}`, new Set())).toBe(
      `ghcr.io/team/x${DIGEST}`,
    );
  });

  // The review of this pull: an operator who had worked around #1141 by allowing the own registry
  // under its own name, with a repository restriction under that name, must not see that
  // restriction bypassed by the normalisation -- the pull still comes from that registry.
  it("holds the host form to the allowedRepositories written for the registry's own name", async () => {
    const d = withOwnRegistry('ghcr.io', {
      ...benchmarkPolicy,
      allowedRegistries: ['<default>', 'ghcr.io'],
      allowedRepositories: { 'ghcr.io': ['team/*'] },
    });
    await expect(create(d, hostForm())).rejects.toMatchObject({
      code: 'policy_refused',
      message: `image repository images/moca-microvm is not allowed from registry ghcr.io (policy allowedRepositories)`,
    });
  });

  // The mirror of that: the bare spelling is pulled from the host's SBX_REGISTRY -- the very
  // registry the name-keyed list restricts -- and the control plane never holds the name. A
  // policy key that hashes to a reported hash names one, so its list binds the bare spelling
  // too: one image, one verdict, however it is written.
  it("holds the bare form to the allowedRepositories written for the registry's own name", async () => {
    const d = withOwnRegistry('ghcr.io', {
      ...benchmarkPolicy,
      allowedRegistries: ['<default>', 'ghcr.io'],
      allowedRepositories: { 'ghcr.io': ['team/*'] },
    });
    await expect(create(d, bareForm())).rejects.toMatchObject({
      code: 'policy_refused',
      message: `image repository images/moca-microvm is not allowed from registry ghcr.io (policy allowedRepositories)`,
    });
  });

  it("admits the host form under a policy that allows only the registry's own name", async () => {
    const d = withOwnRegistry('ghcr.io', {
      ...benchmarkPolicy,
      allowedRegistries: ['ghcr.io'],
      allowedRepositories: { 'ghcr.io': ['images/*'] },
    });
    const r = await create(d, hostForm());
    expect(r.status).toBe(202);
    // Still stored without the host: the record the host builds never names its registry.
    expect((await d.templates!.get(ID))!.builds[0].request?.image).toBe(IMAGE);
  });

  // Both spellings' lists bind the host form: a restriction written under `<default>` is not
  // dropped because the image also matches the registry's own name.
  it("holds the host form to both spellings' lists: <default>'s and the registry's own", async () => {
    const d = withOwnRegistry('ghcr.io', {
      ...benchmarkPolicy,
      allowedRegistries: ['<default>', 'ghcr.io'],
      allowedRepositories: { 'ghcr.io': ['images/*'], '<default>': ['other/*'] },
    });
    expect(await refusal(d, hostForm())).toEqual({
      code: 'policy_refused',
      rule: 'registry.repository',
    });
  });

  it('names the registry the user wrote when neither spelling of it is allowed', async () => {
    const d = withOwnRegistry('ghcr.io', {
      ...benchmarkPolicy,
      allowedRegistries: ['docker.io'],
    });
    await expect(create(d, hostForm())).rejects.toMatchObject({
      code: 'policy_refused',
      message: 'image registry ghcr.io is not allowed (policy allowedRegistries)',
    });
  });
});

it("gives each build a distinct handle from a production id's random hex", async () => {
  const { randomUUID } = await import('node:crypto');
  const d = stored();
  d.newId = () => randomUUID();
  const a = ((await create(d)).body as Body).build as string;
  const b = ((await create(d, body({ spec: { ...spec, description: 'b' } }))).body as Body)
    .build as string;
  expect(a).not.toBe(b);
  expect(a).toMatch(/\/b-[0-9a-f]{26}$/);
});

describe('the create gate: templates_not_enabled (§5.1)', () => {
  const NOT_ENABLED = "making templates isn't enabled for you on this deployment; ask an admin";
  const Q = { templates: 100, buildsQueued: 10, active: 8 };
  const gated = (
    quota: Partial<Policy['quota']>,
    workerTokens = false,
    over = {},
    declared: { id: string; worker: string; description: string; tools: string[] }[] = [],
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-gate-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const d = makeDeps({
      newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
      templates: new FileTemplateCatalog({ dir, declared, provenance }),
      provenance,
      policy: new FilePolicyStore({ dir, provenance }),
      config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST, workerTokens },
    });
    const policy: Policy = {
      ...benchmarkPolicy,
      quota: { ...benchmarkPolicy.quota, ...quota },
      ...(Object.keys(over).length ? { quotaBySubject: over } : {}),
    };
    return { d, ready: d.policy!.set(policy, admin.sub) };
  };
  const setQuota = (d: TestDeps, subject: string, q: Partial<Policy['quota']>) =>
    HANDLERS.putQuota!(ctx({ principal: admin, params: { subject }, body: q }), d);
  const newBuild = (d: TestDeps, principal = alice, over: Record<string, unknown> = {}) => {
    const { id: _i, ...b } = body({ spec: { ...spec, description: 'next' }, ...over });
    return HANDLERS.createTemplateBuild!(ctx({ principal, params: { id: ID }, body: b }), d);
  };
  const audited = (d: TestDeps) =>
    (d.streams.get('sh:cp:audit') ?? []).filter((r) => r.decision === 'template_create_refused');

  it('refuses a create with memoryMib 0, before any other check', async () => {
    const { d, ready } = gated({ memoryMib: 0 });
    await ready;
    // An otherwise invalid body (a bad image) still answers templates_not_enabled.
    await expect(create(d, body({ image: 'not an image' }))).rejects.toMatchObject({
      code: 'templates_not_enabled',
      message: NOT_ENABLED,
    });
    await expect(create(d)).rejects.toMatchObject({ code: 'templates_not_enabled' });
    // No stream is written for a refused create; one audit line names it.
    expect(await d.provenance!.chain(`template/${ID}`)).toEqual([]);
    expect(audited(d).at(-1)).toMatchObject({
      subject: alice.sub,
      templateId: ID,
      reason: 'templates_not_enabled',
    });
  });

  it('refuses a new build of an existing template at 0', async () => {
    const { d, ready } = gated({ memoryMib: 4096 });
    await ready;
    expect((await create(d)).status).toBe(202);
    const n = (await d.provenance!.chain(`template/${ID}`)).length;
    await setQuota(d, alice.sub, { memoryMib: 0 });
    await expect(newBuild(d)).rejects.toMatchObject({
      code: 'templates_not_enabled',
      message: NOT_ENABLED,
    });
    // The create route on her own existing id too.
    await expect(create(d, body({ spec: { ...spec, description: 'c' } }))).rejects.toMatchObject({
      code: 'templates_not_enabled',
    });
    expect((await d.provenance!.chain(`template/${ID}`)).length).toBe(n);
  });

  it('with auto-install on and no memoryMib anywhere, refuses; with it off, admits as today', async () => {
    // The default policy (§10): no memoryMib in the default or any override.
    expect(DEFAULT_POLICY.quota.memoryMib).toBeUndefined();
    const on = gated({}, true, { [alice.sub]: Q });
    await on.ready;
    await expect(create(on.d)).rejects.toMatchObject({ code: 'templates_not_enabled' });
    const off = gated({}, false, { [alice.sub]: Q });
    await off.ready;
    expect((await create(off.d)).status).toBe(202);
  });

  it('admits with memoryMib > 0', async () => {
    const { d, ready } = gated({ memoryMib: 0 }, true, { [alice.sub]: { ...Q, memoryMib: 4096 } });
    await ready;
    expect((await create(d)).status).toBe(202);
    expect((await newBuild(d)).status).toBe(202);
    // bob, at the default's 0, is still refused.
    await expect(create(d, body({ id: 'bobs-own' }), bob)).rejects.toMatchObject({
      code: 'templates_not_enabled',
    });
  });

  it('judges the owner, not an admin adding a build', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    // alice at 0: an admin (with an allowance) adding a build to her template is refused.
    await setQuota(d, alice.sub, { memoryMib: 0 });
    await setQuota(d, admin.sub, { memoryMib: 8192 });
    await expect(newBuild(d, admin)).rejects.toMatchObject({ code: 'templates_not_enabled' });
    // alice at 4096 and the admin at 0: admitted.
    await setQuota(d, alice.sub, { memoryMib: 4096 });
    await setQuota(d, admin.sub, { memoryMib: 0 });
    expect((await newBuild(d, admin)).status).toBe(202);
  });

  it('is no existence oracle: a non-owner posting a build to a private template is judged himself', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d, body({ visibility: 'private' }))).status).toBe(202);
    expect((await d.templates!.get(ID))!.visibility).toBe('private');
    // alice at 0; bob, enabled, posts a build to her private template: not found, never the gate.
    await setQuota(d, alice.sub, { memoryMib: 0 });
    await expect(newBuild(d, bob)).rejects.toMatchObject({ code: 'template_not_found' });
    expect(audited(d)).toEqual([]);
    // bob disabled: refused by the gate, about himself.
    await setQuota(d, bob.sub, { memoryMib: 0 });
    await expect(newBuild(d, bob)).rejects.toMatchObject({
      code: 'templates_not_enabled',
      message: NOT_ENABLED,
    });
    expect(audited(d).at(-1)).toMatchObject({ subject: bob.sub });
  });

  it("names the owner when an admin is refused because of the owner's allowance", async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    await setQuota(d, alice.sub, { memoryMib: 0 });
    await setQuota(d, admin.sub, { memoryMib: 8192 });
    await expect(newBuild(d, admin)).rejects.toMatchObject({
      code: 'templates_not_enabled',
      message: `making templates isn't enabled for ${alice.sub} on this deployment; ask an admin to give them a memory allowance`,
    });
  });

  it('a new build of a promoted template is admitted for an owner at 0', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    const promoted = await HANDLERS.promoteTemplate!(
      ctx({ principal: admin, params: { id: ID } }),
      d,
    );
    expect(promoted.body).toMatchObject({ systemWide: true });
    await setQuota(d, alice.sub, { memoryMib: 0 });
    // Every owner action still works: an edit, and a new build, ungated.
    const edit = await HANDLERS.updateTemplate!(
      ctx({ principal: alice, params: { id: ID }, body: { description: 'shared' } }),
      d,
    );
    expect(edit.status).toBe(200);
    expect((await newBuild(d)).status).toBe(202);
    expect(audited(d)).toEqual([]);
    // The new build is system-wide with the rest: the flag is the template's.
    const doc = (await d.templates!.get(ID))!;
    expect(doc.systemWide).toBe(true);
    expect(doc.builds).toHaveLength(2);
    // Another template of hers is still gated.
    await expect(create(d, body({ id: 'hers-too' }))).rejects.toMatchObject({
      code: 'templates_not_enabled',
    });
  });

  it('a new build of a promoted template is admitted on POST /v1/templates too, for an owner at 0', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: ID } }), d);
    await setQuota(d, alice.sub, { memoryMib: 0 });
    expect((await create(d, body({ spec: { ...spec, description: 'again' } }))).status).toBe(202);
    expect((await d.templates!.get(ID))!.builds).toHaveLength(2);
    expect(audited(d)).toEqual([]);
  });

  it('checks system-wide again in the write: a demote after the gate read runs the gate again', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: ID } }), d);
    await setQuota(d, alice.sub, { memoryMib: 0 });
    // The gate's read still sees the template system-wide; an admin's demote lands before the write.
    const cat = d.templates!;
    const promoted = (await cat.get(ID))!;
    await HANDLERS.demoteTemplate!(ctx({ principal: admin, params: { id: ID } }), d);
    const get = cat.get.bind(cat);
    let staleReads = 1;
    cat.get = async (id) => (id === ID && staleReads-- > 0 ? structuredClone(promoted) : get(id));
    const doc = await get(ID);
    await expect(newBuild(d)).rejects.toMatchObject({
      code: 'templates_not_enabled',
      message: NOT_ENABLED,
    });
    expect(staleReads).toBeLessThan(0); // read again after the stale one
    expect(await get(ID)).toEqual(doc);
    expect(audited(d)).toHaveLength(1);
    // The reverse: the gate read sees it personal (an enabled owner), a promote lands before the
    // write; the create runs again through the gate and is admitted.
    await setQuota(d, alice.sub, { memoryMib: 4096 });
    const personal = (await get(ID))!;
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: ID } }), d);
    staleReads = 1;
    cat.get = async (id) => (id === ID && staleReads-- > 0 ? structuredClone(personal) : get(id));
    expect((await newBuild(d)).status).toBe(202);
    expect((await get(ID))!.builds).toHaveLength(2);
  });

  it('refuses private while promoted (system_wide), and admits it after a demote', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: ID } }), d);
    const edit = (principal = alice) =>
      HANDLERS.updateTemplate!(
        ctx({ principal, params: { id: ID }, body: { visibility: 'private' } }),
        d,
      );
    // The owner and an admin alike.
    for (const principal of [alice, admin])
      await expect(edit(principal)).rejects.toMatchObject({
        code: 'system_wide',
        message: 'demote it first',
      });
    expect((await d.templates!.get(ID))!.visibility).toBe('deployment');
    expect((await d.provenance!.chain(`template/${ID}`)).some((x) => x.kind === 'visibility')).toBe(
      false,
    );
    await HANDLERS.demoteTemplate!(ctx({ principal: admin, params: { id: ID } }), d);
    expect((await edit()).body).toMatchObject({ visibility: 'private' });
  });

  it('judges the gate again when a transfer lands between the gate and the write', async () => {
    const { d, ready } = gated({ memoryMib: 4096 }, true);
    await ready;
    expect((await create(d)).status).toBe(202);
    await setQuota(d, bob.sub, { memoryMib: 0 });
    await HANDLERS.transferTemplateOwner!(
      ctx({ principal: admin, params: { id: ID }, body: { owner: bob.sub } }),
      d,
    );
    // The gate's read still names alice (enabled): the transfer to bob (at 0) lands after it.
    const cat = d.templates!;
    const get = cat.get.bind(cat);
    const stale = { ...(await get(ID))!, owner: alice.sub };
    let staleReads = 0;
    cat.get = async (id) => (id === ID && staleReads++ === 0 ? structuredClone(stale) : get(id));
    const n = (await d.provenance!.chain(`template/${ID}`)).length;
    await expect(newBuild(d, admin)).rejects.toMatchObject({
      code: 'templates_not_enabled',
      message: `making templates isn't enabled for ${bob.sub} on this deployment; ask an admin to give them a memory allowance`,
    });
    expect(staleReads).toBeGreaterThan(1); // the gate's stale read, then the retry's
    expect((await d.provenance!.chain(`template/${ID}`)).length).toBe(n);
  });

  it('never gates a declared template (no owner): an admin at 0 adds a build to one', async () => {
    const py = { id: 'py', worker: 'sbx_py', description: 'py', tools: [] };
    const { d, ready } = gated({ memoryMib: 0 }, true, {}, [py]);
    await ready;
    expect((await d.templates!.get('py'))!.owner).toBeNull();
    const { id: _i, ...b } = body({ spec: { ...spec, description: 'declared, next' } });
    const r = await HANDLERS.createTemplateBuild!(
      ctx({ principal: admin, params: { id: 'py' }, body: b }),
      d,
    );
    expect(r.status).toBe(202);
    expect(audited(d)).toEqual([]);
  });
});
