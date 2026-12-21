import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { statusFor, writeError } from '../src/errors.js';
import { HANDLERS } from '../src/handlers.js';
import { ProvenanceStore, recordDigest, verifyExport } from '../src/provenance.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, policyProblems } from '../src/template-policy.js';
import { isLive } from '../src/sandbox-store.js';
import { publicKeyFromBase64 } from '../src/token.js';
import { verifySandboxToken, verifySetModeToken } from '../src/sandbox-token.js';
import { admin, alice, bob, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';
import { nextTurn, until } from '@moca/test-utils';

const NOW = Math.floor(NOW_MS / 1000);
const DAY_MS = 86_400_000;
let seq = 0;
// 26 hex characters, unique per call: the handler keeps the first 26, so a wider id padded on the
// left would collide.
const sbxDeps = (over: Parameters<typeof makeDeps>[0] = {}): TestDeps =>
  makeDeps({
    newId: () => (++seq).toString(16).padStart(26, '0'),
    ...over,
    config: { routeProfile: 'sandbox', ...(over.config ?? {}) },
  });
const create = async (d: TestDeps, principal = alice, body: unknown = { template: 'default' }) =>
  (await HANDLERS.createSandbox!(ctx({ principal, body }), d)).body as Record<string, unknown>;
const on = (principal: typeof alice, id: unknown) =>
  ctx({ principal, params: { id: id as string } });
const outsider = {
  sub: 'github:42',
  tenant: 'github:42',
  roles: [],
  scope: ['api'],
} as unknown as typeof alice;

describe('sandbox handlers (SBX0 §5)', () => {
  it('creates a ready sandbox with a derived id and workspace key, and a 7-day expiry', async () => {
    const d = sbxDeps();
    const r = await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        body: { template: 'node22', name: 'web', labels: { project: 'p1' } },
      }),
      d,
    );
    expect(r.status).toBe(201);
    const b = r.body as Record<string, unknown>;
    expect(b).toEqual({
      id: b.id,
      owner: 'github:1234',
      name: 'web',
      template: 'node22',
      // Template lifecycle spec §9: the build it runs on (an imported build has no manifest hash).
      buildId: b.buildId,
      templateManifestHash: null,
      state: 'ready',
      reason: null,
      createdAt: NOW,
      expiresAt: NOW + 7 * 86_400,
      terminatedAt: null,
      dismissedAt: null,
      labels: { project: 'p1' },
      mode: 'per-exec',
      idleTimeoutS: 0,
      cacheDropS: 0,
      modeEpoch: 0,
      idleLifetimeS: 7 * 86_400,
    });
    expect(b.id).toMatch(/^sbx-[0-9a-f]{26}$/);
    const rec = await d.sandboxes!.get(b.id as string, NOW);
    expect(rec).toMatchObject({ worker: 'sbx_node22', wsk: b.id, tenant: 'github:1234' });
    expect(b.buildId).toMatch(/^imported:[0-9a-f]{12}$/);
    expect(rec?.buildId).toBe(b.buildId);
    // No mode asked for: per-exec, the worker's idle default, epoch 0 (lease-mode spec §8.1).
    expect(rec).toMatchObject({ mode: 'per-exec', idleTimeoutS: 0, modeEpoch: 0 });
    expect(rec?.idleLifetimeS).toBe(7 * 86_400);
  });

  it('takes an idle lifetime at create, from an hour to the maximum', async () => {
    const d = sbxDeps();
    const b = await create(d, alice, { template: 'default', idleLifetimeS: 3600 });
    expect(b.expiresAt).toBe(NOW + 3600);
    expect(b.idleLifetimeS).toBe(3600);
    const m = await create(d, alice, { template: 'default', idleLifetimeS: 30 * 86_400 });
    expect(m.idleLifetimeS).toBe(30 * 86_400);
    for (const bad of [3599, 30 * 86_400 + 1, 1.5, '3600', 0]) {
      expect(
        await codeOf(() => create(d, alice, { template: 'default', idleLifetimeS: bad })),
      ).toBe('invalid_request');
    }
  });

  it('views a record from before idle lifetimes at the default', async () => {
    const d = sbxDeps();
    const b = await create(d);
    const rec = (await d.sandboxes!.get(b.id as string, NOW))!;
    const { idleLifetimeS: _drop, ...old } = rec;
    const id = 'sbx-' + 'a'.repeat(26);
    await d.sandboxes!.create(
      { ...old, id, wsk: id, name: '' },
      { perSubject: 100, total: 100, retentionS: 86_400 },
      NOW,
    );
    const got = await HANDLERS.getSandbox!(on(alice, id), d);
    expect((got.body as Record<string, unknown>).idleLifetimeS).toBe(7 * 86_400);
  });

  it('shows an unnamed sandbox as name null', async () => {
    expect((await create(sbxDeps())).name).toBeNull();
  });

  it("takes a production id's 26 random hex characters, skipping a UUID's fixed nibbles", async () => {
    // randomUUID's version nibble is always 4 and its variant nibble carries only 2 random bits;
    // the id is 26 RANDOM hex characters (spec §5.1), so neither may be in it.
    const d = sbxDeps({ newId: () => '01234567-89ab-4cde-8f01-23456789abcd' });
    expect((await create(d)).id).toBe('sbx-0123456789abcdef0123456789');
  });

  it('refuses to build an id from fewer than 26 hex characters', async () => {
    const d = sbxDeps({ newId: () => 'sid-fixed' });
    expect(await codeOf(() => create(d))).toBe('internal_error');
  });

  it('refuses unknown templates, bad names and bad labels', async () => {
    const d = sbxDeps();
    expect(await codeOf(() => create(d, alice, { template: 'nope' }))).toBe('unknown_template');
    expect(await codeOf(() => create(d, alice, {}))).toBe('invalid_request');
    expect(await codeOf(() => create(d, alice, { template: 'default', name: 'Bad Name' }))).toBe(
      'invalid_request',
    );
    expect(await codeOf(() => create(d, alice, { template: 'default', name: 7 }))).toBe(
      'invalid_request',
    );
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
    expect(await codeOf(() => create(d, alice, { template: 'default', labels: many }))).toBe(
      'invalid_request',
    );
    expect(
      await codeOf(() => create(d, alice, { template: 'default', labels: { k: 'x'.repeat(257) } })),
    ).toBe('invalid_request');
    expect(await codeOf(() => create(d, alice, { template: 'default', labels: { k: 1 } }))).toBe(
      'invalid_request',
    );
    expect(await codeOf(() => create(d, alice, { template: 'default', labels: ['a'] }))).toBe(
      'invalid_request',
    );
    expect(
      await codeOf(() => create(d, alice, { template: 'default', labels: { 'Bad Key': 'v' } })),
    ).toBe('invalid_request');
    // 16 labels of 256 bytes each is the limit, not over it.
    const sixteen = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`k${i}`, 'x'.repeat(256)]),
    );
    expect((await create(d, alice, { template: 'default', labels: sixteen })).state).toBe('ready');
  });

  it('maps quota and name outcomes to their codes', async () => {
    const d = sbxDeps({
      config: { sandbox: { ...makeDeps().config.sandbox!, maxPerSubject: 1 } },
    });
    await create(d, alice, { template: 'default', name: 'a' });
    expect(await codeOf(() => create(d))).toBe('quota_exceeded');
    // Names are per owner: bob may use alice's.
    const r = await HANDLERS.createSandbox!(
      ctx({ principal: bob, body: { template: 'default', name: 'a' } }),
      d,
    );
    expect(r.status).toBe(201);
    const full = sbxDeps({ config: { sandbox: { ...makeDeps().config.sandbox!, maxTotal: 1 } } });
    await create(full);
    expect(await codeOf(() => create(full, bob))).toBe('quota_exceeded');
    const d2 = sbxDeps();
    await create(d2, alice, { template: 'default', name: 'a' });
    expect(await codeOf(() => create(d2, alice, { template: 'default', name: 'a' }))).toBe(
      'name_conflict',
    );
  });

  it('refuses everything to a subject who is not enrolled', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    for (const op of ['listTemplates', 'createSandbox', 'listSandboxes'] as const) {
      const c = ctx({ principal: outsider, body: { template: 'default' } });
      expect(await codeOf(() => HANDLERS[op]!(c, d)), op).toBe('not_enrolled');
    }
    for (const op of [
      'getSandbox',
      'deleteSandbox',
      'mintSandboxToken',
      'setSandboxMode',
      'mintSandboxModeToken',
    ] as const) {
      expect(await codeOf(() => HANDLERS[op]!(on(outsider, id), d)), op).toBe('not_enrolled');
    }
  });

  it('lists templates without their worker ids, keeping the original three fields', async () => {
    const r = await HANDLERS.listTemplates!(ctx({ principal: alice }), sbxDeps());
    const ts = (r.body as { templates: Record<string, unknown>[] }).templates;
    expect(ts.map(({ id, description, tools }) => ({ id, description, tools }))).toEqual([
      { id: 'default', description: 'bash, git, Python 3', tools: ['bash', 'git', 'python3'] },
      { id: 'node22', description: 'Node 22', tools: ['node'] },
    ]);
    expect(JSON.stringify(ts)).not.toContain('sbx_default');
  });

  it("hides another user's sandbox behind 404, on get, delete, token, mode and mode-token", async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    const ops = [
      'getSandbox',
      'deleteSandbox',
      'mintSandboxToken',
      'setSandboxMode',
      'mintSandboxModeToken',
    ] as const;
    for (const op of ops) {
      const c = ctx({ principal: bob, params: { id: id as string }, body: { mode: 'lease' } });
      expect(await codeOf(() => HANDLERS[op]!(c, d)), op).toBe('sandbox_not_found');
    }
    // ...and an unknown id answers the same.
    for (const op of ops) {
      expect(await codeOf(() => HANDLERS[op]!(on(alice, 'sbx-nope'), d)), op).toBe(
        'sandbox_not_found',
      );
    }
    // bob's attempt deleted nothing.
    expect((await HANDLERS.getSandbox!(on(alice, id), d)).body).toMatchObject({ state: 'ready' });
  });

  it('lets an admin read and delete any sandbox', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    expect((await HANDLERS.getSandbox!(on(admin, id), d)).status).toBe(200);
    const del = await HANDLERS.deleteSandbox!(on(admin, id), d);
    expect(del.body).toEqual({ id, state: 'terminated', reason: 'deleted', dismissedAt: null });
  });

  it("never mints for an admin on another user's sandbox: 404 sandbox_not_found (spec §4.2)", async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    const err = await HANDLERS.mintSandboxToken!(on(admin, id), d).catch((e) => e);
    expect(err).toMatchObject({ code: 'sandbox_not_found' });
    // An admin mints for their OWN sandbox like anyone else.
    const mine = await create(d, admin);
    expect((await HANDLERS.mintSandboxToken!(on(admin, mine.id), d)).status).toBe(200);
  });

  it('lists own sandboxes; ?all=1 is admins only; ?state filters', async () => {
    const d = sbxDeps();
    const a = await create(d);
    await create(d, bob);
    await HANDLERS.deleteSandbox!(on(alice, a.id), d);
    const c = await create(d);
    const list = async (principal: typeof alice, q = '') =>
      (
        (await HANDLERS.listSandboxes!(ctx({ principal, query: new URLSearchParams(q) }), d))
          .body as { sandboxes: { id: string; owner: string; state: string }[] }
      ).sandboxes;
    // Newest first: c was created after a, at the same second, and ids break the tie.
    expect((await list(alice)).map((s) => s.id)).toEqual([c.id, a.id]);
    expect((await list(alice, 'state=ready')).map((s) => s.id)).toEqual([c.id]);
    expect((await list(alice, 'state=terminated')).map((s) => s.id)).toEqual([a.id]);
    expect(await codeOf(() => list(alice, 'all=1'))).toBe('forbidden');
    expect(await list(admin, 'all=1')).toHaveLength(3);
    expect(await list(admin)).toHaveLength(0); // admin's own: none
    expect(await codeOf(() => list(alice, 'state=gone'))).toBe('invalid_request');
  });

  it('mints a token bound to the sandbox, its worker and its workspace key', async () => {
    const d = sbxDeps();
    const { id } = await create(d, alice, { template: 'node22' });
    const r = await HANDLERS.mintSandboxToken!(on(alice, id), d);
    const b = r.body as Record<string, string | number | null>;
    expect(b).toEqual({
      token: b.token,
      scope: ['exec'],
      expiresAt: NOW + 900,
      sandboxExpiresAt: NOW + 7 * 86_400,
      execEndpoint: 'sbx-exec.apps.example.invalid:443',
      wrk: 'sbx_node22',
      wsk: id,
      execCa: null,
    });
    const keys = new Map([[d.signer.kid, publicKeyFromBase64(d.publicKeyBase64)]]);
    const c = verifySandboxToken(b.token as string, keys, {
      issuer: 'sbx-control-plane',
      now: NOW,
    });
    expect(c).toMatchObject({ sub: 'github:1234', sbx: id, wrk: 'sbx_node22', wsk: id });
  });

  it("routes each sandbox to its own template's worker", async () => {
    const d = sbxDeps();
    const py = await create(d, alice, { template: 'default' });
    const node = await create(d, alice, { template: 'node22' });
    const wrk = async (id: unknown) =>
      ((await HANDLERS.mintSandboxToken!(on(alice, id), d)).body as { wrk: string }).wrk;
    expect(await wrk(py.id)).toBe('sbx_default');
    expect(await wrk(node.id)).toBe('sbx_node22');
  });

  it('keeps a sandbox on the worker it was created with when its template moves (a versioned update)', async () => {
    const d = sbxDeps();
    const old = await create(d, alice, { template: 'node22' });
    // The operator points node22 at a new worker: a new control plane with the new list, the same store.
    const moved = {
      ...d,
      config: {
        ...d.config,
        sandbox: {
          ...d.config.sandbox!,
          templates: d.config.sandbox!.templates.map((t) =>
            t.id === 'node22' ? { ...t, worker: 'sbx_node22_v2' } : t,
          ),
        },
      },
    };
    const fresh = await create(moved, alice, { template: 'node22' });
    const mint = async (id: unknown) =>
      (await HANDLERS.mintSandboxToken!(on(alice, id), moved)).body as { wrk: string };
    expect((await mint(old.id)).wrk).toBe('sbx_node22');
    expect((await mint(fresh.id)).wrk).toBe('sbx_node22_v2');
    // Both still read as the same template, and the janitor sees each on its own worker.
    expect([old.template, fresh.template]).toEqual(['node22', 'node22']);
    const b = (await HANDLERS.janitorSandboxes!(ctx({ janitorAuthorized: true }), moved)).body as {
      live: { wsk: string; wrk: string }[];
    };
    expect(b.live).toEqual(
      expect.arrayContaining([
        { wsk: old.id, wrk: 'sbx_node22' },
        { wsk: fresh.id, wrk: 'sbx_node22_v2' },
      ]),
    );
  });

  it('keeps minting for a sandbox whose template was removed, and refuses new creates', async () => {
    const d = sbxDeps();
    const old = await create(d, alice, { template: 'node22' });
    const removed = {
      ...d,
      config: {
        ...d.config,
        sandbox: {
          ...d.config.sandbox!,
          templates: d.config.sandbox!.templates.filter((t) => t.id !== 'node22'),
        },
      },
    };
    expect(await codeOf(() => create(removed, alice, { template: 'node22' }))).toBe(
      'unknown_template',
    );
    const r = await HANDLERS.mintSandboxToken!(on(alice, old.id), removed);
    expect((r.body as { wrk: string }).wrk).toBe('sbx_node22');
  });

  it('returns the exec CA when one is configured, and caps a token at the extended deadline', async () => {
    const execCa = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const d = sbxDeps({ config: { sandbox: { ...makeDeps().config.sandbox!, execCa } } });
    const { id, expiresAt } = await create(d);
    const old = expiresAt as number;
    const late = { ...d, now: () => (old - 60) * 1000 };
    const mint = (body?: unknown) =>
      HANDLERS.mintSandboxToken!(
        ctx({ principal: alice, params: { id: id as string }, body }),
        late,
      );
    // activity: false keeps the old deadline: the token is capped at it and the record is untouched.
    const quiet = (await mint({ activity: false })).body as Record<string, unknown>;
    expect(quiet).toMatchObject({ execCa, expiresAt: old, sandboxExpiresAt: old });
    expect((await d.sandboxes!.get(id as string, old - 60))?.expiresAt).toBe(old);
    // A plain mint at the same instant slides the deadline and the token gets its full TTL.
    const b = (await mint()).body as Record<string, unknown>;
    expect(b).toMatchObject({
      execCa,
      sandboxExpiresAt: old - 60 + 7 * 86_400,
      expiresAt: old - 60 + 900,
    });
  });

  it('mints a lease-hint token on request: never activity, at most 300 s, its scope in the reply', async () => {
    const d = sbxDeps();
    const { id, expiresAt } = await create(d);
    const old = expiresAt as number;
    const late = { ...d, now: () => (old - 3600) * 1000 };
    const mint = (body?: unknown) =>
      HANDLERS.mintSandboxToken!(
        ctx({ principal: alice, params: { id: id as string }, body }),
        late,
      );
    const hint = (await mint({ scope: ['lease-hint'] })).body as Record<string, unknown>;
    expect(hint).toMatchObject({
      scope: ['lease-hint'],
      expiresAt: old - 3600 + 300,
      sandboxExpiresAt: old,
    });
    expect((await d.sandboxes!.get(id as string, old - 3600))?.expiresAt).toBe(old);
    expect((await mint({ scope: ['lease-hint'], activity: false })).status).toBe(200);
    for (const body of [
      { scope: ['lease-hint'], activity: true },
      { scope: ['lease-hint'], activity: 'true' },
      { scope: ['lease-hint'], activity: null },
      { scope: ['exec', 'lease-hint'] },
      { scope: [] },
      { scope: 'exec' },
      { scope: ['files:read'] },
    ]) {
      const err = await mint(body).catch((e) => e);
      expect(err, JSON.stringify(body)).toMatchObject({ code: 'invalid_request' });
    }
    // The body is checked before the sandbox's state: a terminated one still answers 400.
    const ended = (body: unknown) =>
      HANDLERS.mintSandboxToken!(ctx({ principal: alice, params: { id: id as string }, body }), {
        ...d,
        now: () => (old + 60) * 1000,
      }).catch((e) => e);
    expect(await ended({ scope: ['files:read'] })).toMatchObject({ code: 'invalid_request' });
    expect(await ended({ scope: ['lease-hint'], activity: true })).toMatchObject({
      code: 'invalid_request',
    });
    expect(await ended({ scope: ['lease-hint'] })).toMatchObject({ code: 'sandbox_terminated' });
  });

  it('a hint token never outlives a deployment token lifetime shorter than 300 s', async () => {
    const d = sbxDeps({ config: { sandbox: { ...makeDeps().config.sandbox!, tokenTtlS: 60 } } });
    const { id, expiresAt } = await create(d);
    const late = { ...d, now: () => ((expiresAt as number) - 3600) * 1000 };
    const mint = (body: unknown) =>
      HANDLERS.mintSandboxToken!(
        ctx({ principal: alice, params: { id: id as string }, body }),
        late,
      );
    const at = (expiresAt as number) - 3600;
    expect((await mint({ scope: ['lease-hint'] })).body).toMatchObject({
      scope: ['lease-hint'],
      expiresAt: at + 60,
    });
    expect((await mint({ activity: false })).body).toMatchObject({
      scope: ['exec'],
      expiresAt: at + 60,
    });
  });

  it('mints slide the deadline: a mint every 6 days keeps a 7-day sandbox alive for 60 days', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    for (let k = 1; k <= 10; k++) {
      const at = { ...d, now: () => NOW_MS + k * 6 * DAY_MS };
      const r = await HANDLERS.mintSandboxToken!(on(alice, id), at);
      expect(r.status).toBe(200);
      expect((r.body as { sandboxExpiresAt: number }).sandboxExpiresAt).toBe(
        NOW + k * 6 * 86_400 + 7 * 86_400,
      );
    }
    const end = { ...d, now: () => NOW_MS + 60 * DAY_MS };
    expect((await HANDLERS.getSandbox!(on(alice, id), end)).body).toMatchObject({ state: 'ready' });
  });

  it("without a configured maximum a mint does not slide the deadline (today's absolute lifetime)", async () => {
    const base = makeDeps();
    const d = sbxDeps({
      config: { sandbox: { ...base.config.sandbox!, slideOnActivity: false } },
    });
    const { id } = await create(d);
    const at = { ...d, now: () => NOW_MS + 6 * DAY_MS };
    const r = await HANDLERS.mintSandboxToken!(on(alice, id), at);
    expect(r.body).toMatchObject({ sandboxExpiresAt: NOW + 7 * 86_400 });
    expect((await d.sandboxes!.get(id as string, NOW + 6 * 86_400))?.expiresAt).toBe(
      NOW + 7 * 86_400,
    );
    const at7 = { ...d, now: () => NOW_MS + 7 * DAY_MS };
    const err = await HANDLERS.mintSandboxToken!(on(alice, id), at7).catch((e) => e);
    expect(err).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'expired' } });
  });

  it('a sandbox with no activity mint for its lifetime expires, and reads and lists never extend it', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    for (let k = 1; k <= 6; k++) {
      const at = { ...d, now: () => NOW_MS + k * DAY_MS };
      await HANDLERS.getSandbox!(on(alice, id), at);
      await HANDLERS.listSandboxes!(ctx({ principal: alice }), at);
    }
    const at7 = { ...d, now: () => NOW_MS + 7 * DAY_MS };
    const err = await HANDLERS.mintSandboxToken!(on(alice, id), at7).catch((e) => e);
    expect(err).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'expired' } });
    expect((await HANDLERS.getSandbox!(on(alice, id), at7)).body).toMatchObject({
      state: 'terminated',
      reason: 'expired',
      terminatedAt: NOW + 7 * 86_400,
    });
  });

  it('refuses a non-boolean activity, and activity on a mode change', async () => {
    const d = sbxDeps({
      config: { sandbox: { ...makeDeps().config.sandbox!, modesAllowed: new Set(['lease']) } },
    });
    const { id, expiresAt } = await create(d);
    const at = { ...d, now: () => NOW_MS + DAY_MS };
    const call = (
      h: 'mintSandboxToken' | 'mintSandboxModeToken' | 'setSandboxMode',
      body: unknown,
    ) => HANDLERS[h]!(ctx({ principal: alice, params: { id: id as string }, body }), at);
    for (const body of [{ activity: 'false' }, { activity: 0 }, { activity: null }]) {
      for (const h of ['mintSandboxToken', 'mintSandboxModeToken'] as const) {
        expect(await codeOf(() => call(h, body))).toBe('invalid_request');
      }
    }
    expect(await codeOf(() => call('setSandboxMode', { mode: 'per-exec', activity: false }))).toBe(
      'invalid_request',
    );
    expect(await codeOf(() => call('setSandboxMode', { mode: 'lease', activity: true }))).toBe(
      'invalid_request',
    );
    const rec = await d.sandboxes!.get(id as string, NOW);
    expect(rec).toMatchObject({ expiresAt, mode: 'per-exec', modeEpoch: 0 });
  });

  it('slides an old record at the default, and clamps a lifetime above the current maximum', async () => {
    const d = sbxDeps();
    const seed = (await d.sandboxes!.get((await create(d)).id as string, NOW))!;
    const put = async (id: string, extra: object) => {
      const { idleLifetimeS: _drop, ...base } = seed;
      await d.sandboxes!.create(
        { ...base, ...extra, id, wsk: id, name: '' },
        { perSubject: 100, total: 100, retentionS: 86_400 },
        NOW,
      );
      return id;
    };
    const oldId = await put('sbx-' + 'b'.repeat(26), { expiresAt: NOW + 7 * 86_400 });
    const day1 = { ...d, now: () => NOW_MS + DAY_MS };
    const r = await HANDLERS.mintSandboxToken!(on(alice, oldId), day1);
    expect((r.body as { sandboxExpiresAt: number }).sandboxExpiresAt).toBe(NOW + 8 * 86_400);

    // 30 days asked for, 14 allowed now: the mint slides by 14 days, not 30. The old deadline
    // (2 days out) is below now + 14 d, so the clamp decides where it lands.
    const clampId = await put('sbx-' + 'c'.repeat(26), {
      expiresAt: NOW + 2 * 86_400,
      idleLifetimeS: 30 * 86_400,
    });
    const narrow = {
      ...day1,
      config: {
        ...d.config,
        sandbox: { ...d.config.sandbox!, lifetimeS: 7 * 86_400, maxLifetimeS: 14 * 86_400 },
      },
    };
    const c = await HANDLERS.mintSandboxToken!(on(alice, clampId), narrow);
    expect((c.body as { sandboxExpiresAt: number }).sandboxExpiresAt).toBe(NOW + 15 * 86_400);
    expect((await d.sandboxes!.get(clampId, NOW))?.expiresAt).toBe(NOW + 15 * 86_400);
    const v = (await HANDLERS.getSandbox!(on(alice, clampId), narrow)).body as {
      idleLifetimeS: number;
    };
    expect(v.idleLifetimeS).toBe(14 * 86_400);
  });

  it('a mint racing a delete refuses deleted and never revives the record', async () => {
    const d = sbxDeps();
    const { id, expiresAt } = await create(d);
    const real = d.sandboxes!;
    // The delete lands between the handler's read and its touch.
    const racing = new Proxy(real, {
      get(t, p, r) {
        if (p === 'touch') {
          return async (...a: Parameters<typeof real.touch>) => {
            await t.markDeleted(id as string, a[1], a[3]);
            return t.touch(...a);
          };
        }
        const v = Reflect.get(t, p, r) as unknown;
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const err = await HANDLERS.mintSandboxToken!(on(alice, id), { ...d, sandboxes: racing }).catch(
      (e) => e,
    );
    expect(err).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'deleted' } });
    const rec = await real.get(id as string, NOW);
    expect(rec?.deletedAt).toBeDefined();
    expect(rec?.expiresAt).toBe(expiresAt);
  });

  it('a mode change racing a delete refuses deleted, raises no epoch and audits nothing', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    const real = d.sandboxes!;
    const before = await real.get(id as string, NOW);
    const racing = new Proxy(real, {
      get(t, p, r) {
        if (p === 'touch') {
          return async (...a: Parameters<typeof real.touch>) => {
            await t.markDeleted(id as string, a[1], a[3]);
            return t.touch(...a);
          };
        }
        const v = Reflect.get(t, p, r) as unknown;
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const err = await HANDLERS.setSandboxMode!(
      ctx({ principal: alice, params: { id: id as string }, body: { mode: 'lease' } }),
      { ...d, sandboxes: racing },
    ).catch((e) => e);
    expect(err).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'deleted' } });
    const rec = await real.get(id as string, NOW);
    expect(rec?.modeEpoch).toBe(before?.modeEpoch);
    expect(rec?.mode).toBe(before?.mode);
  });

  it('a no-activity mint on an expired sandbox still refuses expired', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    const expired = { ...d, now: () => NOW_MS + 7 * DAY_MS };
    const err = await HANDLERS.mintSandboxToken!(
      { ...on(alice, id), body: { activity: false } },
      expired,
    ).catch((e) => e);
    expect(err).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'expired' } });
  });

  it('refuses to mint once deleted (with the reason) or expired, with no job having run', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    await HANDLERS.deleteSandbox!(on(alice, id), d);
    const err = await HANDLERS.mintSandboxToken!(on(alice, id), d).catch((e) => e);
    expect(err).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'deleted' } });

    // Review Focus 4: never deleted, and nothing ran -- the clock alone ends it.
    const later = sbxDeps();
    const s = await create(later);
    const expired = { ...later, now: () => NOW_MS + 7 * DAY_MS };
    const e2 = await HANDLERS.mintSandboxToken!(on(alice, s.id), expired).catch((e) => e);
    expect(e2).toMatchObject({ code: 'sandbox_terminated', extra: { reason: 'expired' } });
    const view = (await HANDLERS.getSandbox!(on(alice, s.id), expired)).body;
    expect(view).toMatchObject({
      state: 'terminated',
      reason: 'expired',
      terminatedAt: NOW + 7 * 86_400,
    });
    const listed = (await HANDLERS.listSandboxes!(ctx({ principal: alice }), expired)).body as {
      sandboxes: object[];
    };
    expect(listed.sandboxes).toEqual([expect.objectContaining({ state: 'terminated' })]);
    // One second earlier it was still ready and minted.
    const justBefore = { ...later, now: () => NOW_MS + 7 * DAY_MS - 1000 };
    expect((await HANDLERS.mintSandboxToken!(on(alice, s.id), justBefore)).status).toBe(200);
  });

  it('deletes idempotently, and reports an expired sandbox as expired', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    const first = await HANDLERS.deleteSandbox!(on(alice, id), d);
    const again = await HANDLERS.deleteSandbox!(on(alice, id), d);
    expect(first.body).toEqual({ id, state: 'terminated', reason: 'deleted', dismissedAt: null });
    expect(again.body).toEqual({ id, state: 'terminated', reason: 'deleted', dismissedAt: null });

    const e = await create(d);
    const expired = { ...d, now: () => NOW_MS + 7 * DAY_MS };
    expect((await HANDLERS.deleteSandbox!(on(alice, e.id), expired)).body).toEqual({
      id: e.id,
      state: 'terminated',
      reason: 'expired',
      dismissedAt: NOW + 7 * 86_400,
    });
  });

  it("the owner's delete of an expired sandbox dismisses it once, keeping reason expired", async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    const expiry = NOW + 7 * 86_400;
    const at = (s: number) => ({ ...d, now: () => s * 1000 });
    expect((await HANDLERS.deleteSandbox!(on(alice, id), at(expiry + 5))).body).toEqual({
      id,
      state: 'terminated',
      reason: 'expired',
      dismissedAt: expiry + 5,
    });
    // A second delete keeps the first time, and is not audited again.
    expect((await HANDLERS.deleteSandbox!(on(alice, id), at(expiry + 9))).body).toMatchObject({
      reason: 'expired',
      dismissedAt: expiry + 5,
    });
    const view = (await HANDLERS.getSandbox!(on(alice, id), at(expiry + 9))).body;
    expect(view).toMatchObject({
      state: 'terminated',
      reason: 'expired',
      terminatedAt: expiry,
      dismissedAt: expiry + 5,
    });
    const listed = (await HANDLERS.listSandboxes!(ctx({ principal: alice }), at(expiry + 9)))
      .body as { sandboxes: { id: string; dismissedAt: number | null }[] };
    expect(listed.sandboxes).toEqual([expect.objectContaining({ id, dismissedAt: expiry + 5 })]);
    const rows = [...d.streams.values()].flat();
    expect(rows.map((r) => [r.decision, r.sandboxId, r.subject])).toEqual([
      ['sandbox_created', id, 'github:1234'],
      ['sandbox_dismissed', id, 'github:1234'],
    ]);
  });

  it("does not dismiss on an admin's delete of another user's expired sandbox, nor a deleted one", async () => {
    const d = sbxDeps();
    const expired = { ...d, now: () => NOW_MS + 7 * DAY_MS };
    const a = await create(d);
    expect((await HANDLERS.deleteSandbox!(on(admin, a.id), expired)).body).toMatchObject({
      reason: 'expired',
      dismissedAt: null,
    });
    expect((await HANDLERS.getSandbox!(on(alice, a.id), expired)).body).toMatchObject({
      dismissedAt: null,
    });
    // The owner's own, purged between the read and the dismissal: gone, as a read would say.
    const c = await create(d);
    const real = d.sandboxes!;
    let purgedNow = false;
    const sandboxes = Object.assign(Object.create(real), {
      markDismissed: async () => {
        purgedNow = true;
        return undefined;
      },
      get: async (id: string, nowS: number) => (purgedNow ? null : real.get(id, nowS)),
    }) as NonNullable<TestDeps['sandboxes']>;
    const purged = { ...expired, sandboxes };
    expect(await codeOf(() => HANDLERS.deleteSandbox!(on(alice, c.id), purged))).toBe(
      'sandbox_not_found',
    );
    // A live one a concurrent delete ends between the read and this delete: still 200, deleted.
    const raced = await create(d);
    const racing = Object.assign(Object.create(real), {
      markDeleted: async (id: string, nowS: number, retentionS: number) => {
        await real.markDeleted(id, nowS, retentionS);
        return 'already' as const;
      },
    }) as NonNullable<TestDeps['sandboxes']>;
    expect(
      (await HANDLERS.deleteSandbox!(on(alice, raced.id), { ...d, sandboxes: racing })).body,
    ).toEqual({ id: raced.id, state: 'terminated', reason: 'deleted', dismissedAt: null });
    // Deleted before it expired: a later delete reports the delete, and dismisses nothing.
    const b = await create(d);
    await HANDLERS.deleteSandbox!(on(alice, b.id), d);
    expect((await HANDLERS.deleteSandbox!(on(alice, b.id), expired)).body).toEqual({
      id: b.id,
      state: 'terminated',
      reason: 'deleted',
      dismissedAt: null,
    });
  });

  it('gives the janitor every live and retained terminated sandbox, and nothing more', async () => {
    const d = sbxDeps();
    // Created a lifetime ago, so it expires exactly now: terminated by the clock alone.
    const aged = await create({ ...d, now: () => NOW_MS - 7 * DAY_MS });
    const gone = await create(d);
    await HANDLERS.deleteSandbox!(on(alice, gone.id), d);
    const live = await create(d, bob, { template: 'node22' });
    expect(await codeOf(() => HANDLERS.janitorSandboxes!(ctx(), d))).toBe('unauthorized');
    const b = (await HANDLERS.janitorSandboxes!(ctx({ janitorAuthorized: true }), d)).body;
    expect(b).toEqual({
      live: [{ wsk: live.id, wrk: 'sbx_node22' }],
      terminated: [
        { wsk: gone.id, wrk: 'sbx_default', terminatedAt: NOW },
        { wsk: aged.id, wrk: 'sbx_default', terminatedAt: NOW },
      ],
    });
  });

  it('audits create and delete with the sandbox id', async () => {
    const d = sbxDeps();
    const { id } = await create(d);
    await HANDLERS.deleteSandbox!(on(alice, id), d);
    await HANDLERS.deleteSandbox!(on(alice, id), d); // idempotent: not audited twice
    const rows = [...d.streams.values()].flat();
    expect(rows.map((r) => [r.decision, r.sandboxId, r.subject])).toEqual([
      ['sandbox_created', id, 'github:1234'],
      ['sandbox_deleted', id, 'github:1234'],
    ]);
  });

  it('keeps a create that succeeded when the audit write fails', async () => {
    const d = sbxDeps();
    d.index.audit = async () => {
      throw new Error('redis down');
    };
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    try {
      expect(
        (await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 'default' } }), d))
          .status,
      ).toBe(201);
    } finally {
      console.error = orig;
    }
    expect(errors).toHaveLength(1);
  });

  describe('mode (lease-mode spec §8.1)', () => {
    const keysOf = (d: TestDeps) =>
      new Map([[d.signer.kid, publicKeyFromBase64(d.publicKeyBase64)]]);
    const put = (d: TestDeps, id: unknown, body: unknown, principal = alice) =>
      HANDLERS.setSandboxMode!(ctx({ principal, params: { id: id as string }, body }), d);
    const modeToken = (d: TestDeps, id: unknown, principal = alice) =>
      HANDLERS.mintSandboxModeToken!(on(principal, id), d);
    const withSandbox = (over: object): Parameters<typeof makeDeps>[0] => ({
      config: { sandbox: { ...makeDeps().config.sandbox!, ...over } },
    });

    it('a mode change and a set-mode token mint extend; a no-activity set-mode mint does not', async () => {
      const d = sbxDeps(withSandbox({ modesAllowed: new Set(['lease']) }));
      const { id } = await create(d, alice, { template: 'default', mode: 'lease' });
      const at = (days: number) => ({ ...d, now: () => NOW_MS + days * DAY_MS });
      const r = (await put(at(3), id, { mode: 'lease' })).body as {
        sandbox: { expiresAt: number };
      };
      expect(r.sandbox.expiresAt).toBe(NOW + 10 * 86_400);
      await modeToken(at(5), id);
      expect((await d.sandboxes!.get(id as string, NOW))?.expiresAt).toBe(NOW + 12 * 86_400);
      await HANDLERS.mintSandboxModeToken!(
        ctx({ principal: alice, params: { id: id as string }, body: { activity: false } }),
        at(6),
      );
      expect((await d.sandboxes!.get(id as string, NOW))?.expiresAt).toBe(NOW + 12 * 86_400);
    });

    it('creates a lease mode at epoch 1, and per-exec at epoch 0 (ruling R8)', async () => {
      // The worker serves every epoch-0 Exec as unversioned per-Exec, so a lease at epoch 0 could
      // never be served; per-exec stays 0, which is what every pre-change sandbox is.
      const d = sbxDeps();
      for (const mode of ['lease', 'lease+processes'] as const) {
        const dd = mode === 'lease' ? d : sbxDeps(withSandbox({ modesAllowed: new Set([mode]) }));
        const b = await create(dd, alice, { template: 'default', mode, idleTimeoutS: 600 });
        expect(b, mode).toMatchObject({ mode, idleTimeoutS: 600, modeEpoch: 1 });
        expect(await dd.sandboxes!.get(b.id as string, NOW), mode).toMatchObject({
          mode,
          idleTimeoutS: 600,
          modeEpoch: 1,
        });
      }
      const p = await create(d, alice, { template: 'default', mode: 'per-exec' });
      expect(p).toMatchObject({ mode: 'per-exec', idleTimeoutS: 0, modeEpoch: 0 });
      // A PUT on the lease sandbox raises from 1 to 2, and its set-mode token carries 2.
      const l = await create(d, alice, { template: 'default', mode: 'lease' });
      const r = (await put(d, l.id, { mode: 'lease' })).body as { sandbox: object };
      expect(r.sandbox).toMatchObject({ modeEpoch: 2 });
    });

    it('refuses a mode the policy does not allow (403), and an unknown mode (400), on create', async () => {
      const d = sbxDeps();
      const bad = (body: object) =>
        codeOf(() => create(d, alice, { template: 'default', ...body }));
      expect(await bad({ mode: 'lease+processes' })).toBe('mode_not_allowed');
      expect(await bad({ mode: 'resident' })).toBe('invalid_request');
      expect(await bad({ mode: 7 })).toBe('invalid_request');
      expect(await d.sandboxes!.listByOwner(alice.sub, NOW)).toEqual([]);
    });

    // SH_SANDBOX_IDLE_CEILING_S and SH_SANDBOX_CACHE_DROP_CEILING_S are both 1800 in these deps.
    for (const field of ['idleTimeoutS', 'cacheDropS'] as const) {
      it(`bounds ${field} to 30..its ceiling, on create and on PUT`, async () => {
        const d = sbxDeps();
        const { id } = await create(d);
        const c = (body: object) => create(d, alice, { template: 'default', ...body });
        for (const v of [29, 1801, 0, -1, 30.5, '60', null]) {
          expect(await codeOf(() => c({ [field]: v })), `create ${v}`).toBe('invalid_request');
          expect(await codeOf(() => put(d, id, { mode: 'lease', [field]: v })), `put ${v}`).toBe(
            'invalid_request',
          );
        }
        // The bounds themselves are in range.
        expect((await c({ [field]: 30 }))[field]).toBe(30);
        expect((await put(d, id, { mode: 'lease', [field]: 1800 })).status).toBe(200);
        // Nothing refused raised the epoch: only the one accepted PUT did.
        expect((await d.sandboxes!.get(id as string, NOW))!.modeEpoch).toBe(1);
      });
    }

    it('raises the epoch on an owner PUT and returns the sandbox and a set-mode token', async () => {
      const d = sbxDeps();
      const { id } = await create(d, alice, { template: 'node22' });
      const r = await put(d, id, { mode: 'lease', idleTimeoutS: 900, cacheDropS: 120 });
      expect(r.status).toBe(200);
      const b = r.body as { sandbox: Record<string, unknown>; setModeToken: string };
      expect(b.sandbox).toMatchObject({
        id,
        state: 'ready',
        mode: 'lease',
        idleTimeoutS: 900,
        cacheDropS: 120,
        modeEpoch: 1,
      });
      expect(Object.keys(b).sort()).toEqual(['sandbox', 'setModeToken']);
      const c = verifySetModeToken(b.setModeToken, keysOf(d), {
        issuer: 'sbx-control-plane',
        now: NOW,
      });
      expect(c).toMatchObject({
        sub: 'github:1234',
        sbx: id,
        wrk: 'sbx_node22',
        wsk: id,
        mode: 'lease',
        mode_epoch: 1,
        idle_timeout_s: 900,
        exp: NOW + 300,
      });
      // The set-mode token carries no cache drop: the worker takes it from each Exec.
      expect(c).not.toHaveProperty('cache_drop_s');
      const mint = async () =>
        verifySandboxToken(
          ((await HANDLERS.mintSandboxToken!(on(alice, id), d)).body as { token: string }).token,
          keysOf(d),
          { issuer: 'sbx-control-plane', now: NOW },
        );
      expect(await mint()).toMatchObject({ mode_epoch: 1, idle_timeout_s: 900, cache_drop_s: 120 });
      // A second PUT, the same mode, raises it again; an omitted idle timeout or cache drop is the
      // worker's.
      const again = (await put(d, id, { mode: 'lease' })).body as { sandbox: object };
      expect(again.sandbox).toMatchObject({ modeEpoch: 2, idleTimeoutS: 0, cacheDropS: 0 });
      // Sandbox tokens minted from now on carry the record's mode.
      expect(await mint()).toMatchObject({
        mode: 'lease',
        mode_epoch: 2,
        idle_timeout_s: 0,
        cache_drop_s: 0,
      });
    });

    it('audits a mode change with who, the old mode, the new mode and the epoch', async () => {
      const d = sbxDeps();
      const { id } = await create(d);
      await put(d, id, { mode: 'lease', idleTimeoutS: 60 });
      await put(d, id, { mode: 'per-exec' });
      const rows = [...d.streams.values()].flat().filter((r) => r.decision !== 'sandbox_created');
      expect(
        rows.map((r) => [r.decision, r.sandboxId, r.subject, r.fromMode, r.toMode, r.modeEpoch]),
      ).toEqual([
        ['sandbox_mode_changed', id, 'github:1234', 'per-exec', 'lease', '1'],
        ['sandbox_mode_changed', id, 'github:1234', 'lease', 'per-exec', '2'],
      ]);
      expect(d.logLines.filter((l) => l.decision === 'sandbox_mode_changed')).toEqual([
        {
          event: 'audit',
          decision: 'sandbox_mode_changed',
          subject: 'github:1234',
          sandboxId: id,
          fromMode: 'per-exec',
          toMode: 'lease',
          modeEpoch: 1,
        },
        {
          event: 'audit',
          decision: 'sandbox_mode_changed',
          subject: 'github:1234',
          sandboxId: id,
          fromMode: 'lease',
          toMode: 'per-exec',
          modeEpoch: 2,
        },
      ]);
    });

    it("audits fromMode as the atomic update saw it, not as the handler's earlier read did (R9)", async () => {
      const d = sbxDeps();
      const { id } = await create(d);
      // Another PUT lands between this handler's read and its setMode.
      const store = d.sandboxes!;
      const setMode = store.setMode.bind(store);
      let raced = false;
      store.setMode = async (...a) => {
        if (!raced) {
          raced = true;
          await setMode(id as string, 'lease', 0, 0, NOW);
        }
        return setMode(...a);
      };
      await put(d, id, { mode: 'per-exec' });
      const rows = [...d.streams.values()]
        .flat()
        .filter((r) => r.decision === 'sandbox_mode_changed');
      expect(rows.map((r) => [r.fromMode, r.toMode, r.modeEpoch])).toEqual([
        ['lease', 'per-exec', '2'],
      ]);
    });

    it('refuses a mode the policy does not allow with 403, and never refuses per-exec', async () => {
      // An operator list without per-exec still lets an owner go back to it (ruling R7).
      const d = sbxDeps(withSandbox({ modesAllowed: new Set(['lease']) }));
      const { id } = await create(d, alice, { template: 'default', mode: 'lease' });
      expect(await codeOf(() => put(d, id, { mode: 'lease+processes' }))).toBe('mode_not_allowed');
      expect((await d.sandboxes!.get(id as string, NOW))!.modeEpoch).toBe(1);
      expect((await put(d, id, { mode: 'per-exec' })).status).toBe(200);
      expect((await create(d, alice, { template: 'default', mode: 'per-exec' })).mode).toBe(
        'per-exec',
      );
      expect((await create(d, alice, { template: 'default' })).mode).toBe('per-exec');
    });

    it('refuses a PUT body without a valid mode', async () => {
      const d = sbxDeps();
      const { id } = await create(d);
      for (const body of [undefined, {}, { mode: 'resident' }, { mode: 2 }, ['lease']]) {
        expect(await codeOf(() => put(d, id, body)), JSON.stringify(body)).toBe('invalid_request');
      }
    });

    it('lets only the owner change the mode or mint a set-mode token, admins included', async () => {
      const d = sbxDeps();
      const { id } = await create(d);
      expect(await codeOf(() => put(d, id, { mode: 'lease' }, admin))).toBe('sandbox_not_found');
      expect(await codeOf(() => modeToken(d, id, admin))).toBe('sandbox_not_found');
      expect((await d.sandboxes!.get(id as string, NOW))!.modeEpoch).toBe(0);
    });

    it('refuses a terminated sandbox as the token mint does: 409 with the reason, epoch untouched', async () => {
      const d = sbxDeps();
      const { id } = await create(d);
      await HANDLERS.deleteSandbox!(on(alice, id), d);
      for (const call of [() => put(d, id, { mode: 'lease' }), () => modeToken(d, id)]) {
        expect(await call().catch((e) => e)).toMatchObject({
          code: 'sandbox_terminated',
          extra: { reason: 'deleted' },
        });
      }
      const s = await create(d);
      const expired = { ...d, now: () => NOW_MS + 7 * DAY_MS };
      for (const call of [
        () => put(expired, s.id, { mode: 'lease' }),
        () => modeToken(expired, s.id),
      ]) {
        expect(await call().catch((e) => e)).toMatchObject({
          code: 'sandbox_terminated',
          extra: { reason: 'expired' },
        });
      }
      expect((await d.sandboxes!.get(s.id as string, NOW))!.modeEpoch).toBe(0);
      // Past retention it is gone, as get and the token mint read it.
      const purged = { ...d, now: () => NOW_MS + 30 * DAY_MS };
      expect(await codeOf(() => put(purged, s.id, { mode: 'lease' }))).toBe('sandbox_not_found');
      expect(await codeOf(() => modeToken(purged, s.id))).toBe('sandbox_not_found');
    });

    describe('a narrowed policy, at the next mint (review #4559538363)', () => {
      const opts = { issuer: 'sbx-control-plane', now: NOW };
      const narrowed = (d: TestDeps, over: object): TestDeps => ({
        ...d,
        config: { ...d.config, sandbox: { ...d.config.sandbox!, ...over } },
      });
      const sandboxToken = async (d: TestDeps, id: unknown) =>
        verifySandboxToken(
          ((await HANDLERS.mintSandboxToken!(on(alice, id), d)).body as { token: string }).token,
          keysOf(d),
          opts,
        );
      const setModeToken = async (d: TestDeps, id: unknown) =>
        verifySetModeToken(
          ((await modeToken(d, id)).body as { setModeToken: string }).setModeToken,
          keysOf(d),
          opts,
        );
      const modeChanges = (d: TestDeps) =>
        d.logLines.filter((l) => l.decision === 'sandbox_mode_changed');

      for (const first of ['sandbox token', 'set-mode token'] as const) {
        it(`downgrades a lease sandbox to per-exec at epoch+1 once its mode is not allowed (${first} first)`, async () => {
          const d = sbxDeps();
          const { id } = await create(d, alice, {
            template: 'default',
            mode: 'lease',
            idleTimeoutS: 600,
            cacheDropS: 120,
          });
          const n = narrowed(d, { modesAllowed: new Set(['per-exec']) });
          // A mint before the policy changed is untouched: lease at the create's epoch 1.
          expect(await sandboxToken(d, id)).toMatchObject({ mode: 'lease', mode_epoch: 1 });

          const a =
            first === 'sandbox token' ? await sandboxToken(n, id) : await setModeToken(n, id);
          const b =
            first === 'sandbox token' ? await setModeToken(n, id) : await sandboxToken(n, id);
          // A raised epoch, not a same-epoch re-issue, which the worker would treat as a retry.
          for (const c of [a, b]) expect(c).toMatchObject({ mode: 'per-exec', mode_epoch: 2 });
          // The owner's idle timeout and cache drop survive the policy's downgrade.
          expect(await d.sandboxes!.get(id as string, NOW)).toMatchObject({
            mode: 'per-exec',
            idleTimeoutS: 600,
            cacheDropS: 120,
            modeEpoch: 2,
          });
          // Audited once, as the policy's change rather than the owner's.
          expect(modeChanges(d)).toEqual([
            {
              event: 'audit',
              decision: 'sandbox_mode_changed',
              subject: 'github:1234',
              sandboxId: id,
              reason: 'mode_not_allowed',
              fromMode: 'lease',
              toMode: 'per-exec',
              modeEpoch: 2,
            },
          ]);
          const rows = [...d.streams.values()]
            .flat()
            .filter((r) => r.decision === 'sandbox_mode_changed');
          expect(rows.map((r) => [r.reason, r.fromMode, r.toMode, r.modeEpoch])).toEqual([
            ['mode_not_allowed', 'lease', 'per-exec', '2'],
          ]);
        });
      }

      it('leaves an allowed mode, and per-exec, as they are', async () => {
        const d = sbxDeps(withSandbox({ modesAllowed: new Set(['lease', 'lease+processes']) }));
        const l = await create(d, alice, { template: 'default', mode: 'lease' });
        const p = await create(d, alice, { template: 'default' });
        const n = narrowed(d, { modesAllowed: new Set(['lease']) });
        expect(await sandboxToken(n, l.id)).toMatchObject({ mode: 'lease', mode_epoch: 1 });
        expect(await setModeToken(n, p.id)).toMatchObject({ mode: 'per-exec', mode_epoch: 0 });
        const none = narrowed(d, { modesAllowed: new Set() });
        expect(await sandboxToken(none, p.id)).toMatchObject({ mode: 'per-exec', mode_epoch: 0 });
        expect(modeChanges(d)).toEqual([]);
      });

      it('clamps the idle timeout and cache drop claims to lowered ceilings, changing neither the record nor the epoch', async () => {
        const d = sbxDeps();
        const { id } = await create(d, alice, {
          template: 'default',
          mode: 'lease',
          idleTimeoutS: 1800,
          cacheDropS: 1800,
        });
        const dflt = await create(d, alice, { template: 'default', mode: 'lease' });
        const n = narrowed(d, { idleCeilingS: 600, cacheDropCeilingS: 300 });
        expect(await sandboxToken(n, id)).toMatchObject({
          mode: 'lease',
          mode_epoch: 1,
          idle_timeout_s: 600,
          cache_drop_s: 300,
        });
        expect(await setModeToken(n, id)).toMatchObject({
          mode: 'lease',
          mode_epoch: 1,
          idle_timeout_s: 600,
        });
        // 0 is the worker's default, not a value above the ceiling.
        expect(await sandboxToken(n, dflt.id)).toMatchObject({
          idle_timeout_s: 0,
          cache_drop_s: 0,
        });
        expect(await d.sandboxes!.get(id as string, NOW)).toMatchObject({
          idleTimeoutS: 1800,
          cacheDropS: 1800,
          modeEpoch: 1,
        });
        expect(modeChanges(d)).toEqual([]);
      });
    });

    it('mints a set-mode token for the current mode and epoch, raising nothing', async () => {
      const d = sbxDeps();
      const { id } = await create(d);
      const first = (await modeToken(d, id)).body as { setModeToken: string };
      expect(Object.keys(first)).toEqual(['setModeToken']);
      const opts = { issuer: 'sbx-control-plane', now: NOW };
      expect(verifySetModeToken(first.setModeToken, keysOf(d), opts)).toMatchObject({
        sbx: id,
        mode: 'per-exec',
        mode_epoch: 0,
        idle_timeout_s: 0,
      });
      await put(d, id, { mode: 'lease', idleTimeoutS: 45 });
      await put(d, id, { mode: 'lease', idleTimeoutS: 45 });
      const r = await modeToken(d, id);
      expect(r.status).toBe(200);
      const t = (r.body as { setModeToken: string }).setModeToken;
      expect(verifySetModeToken(t, keysOf(d), opts)).toMatchObject({
        mode: 'lease',
        mode_epoch: 2,
        idle_timeout_s: 45,
      });
      expect((await d.sandboxes!.get(id as string, NOW))!.modeEpoch).toBe(2);
    });
  });
});

describe('every link of a sandbox is a record digest (template lifecycle §7.1)', () => {
  type Body = Record<string, unknown>;
  const withStore = () => {
    let nowMs = NOW_MS;
    const dir = mkdtempSync(join(tmpdir(), 'cp-sbx-provenance-'));
    const provenance = new ProvenanceStore({ dir, now: () => nowMs });
    const d = sbxDeps({ provenance, now: () => nowMs });
    return { d, dir, provenance, advance: (ms: number) => (nowMs += ms) };
  };
  const janitor = (d: TestDeps) => HANDLERS.janitorSandboxes!(ctx({ janitorAuthorized: true }), d);

  it('records nothing and changes nothing without a provenance store', async () => {
    const d = sbxDeps();
    expect(d.provenance).toBeUndefined();
    const { id } = await create(d);
    await HANDLERS.deleteSandbox!(on(alice, id), d);
    expect((await janitor(d)).status).toBe(200);
  });

  it("puts a sandbox's create and delete on its template's chain, each prev the record before", async () => {
    const { d, provenance } = withStore();
    const sb = await create(d);
    const other = await create(d, bob, { template: 'node22' });
    await HANDLERS.deleteSandbox!(on(alice, sb.id), d);
    await HANDLERS.deleteSandbox!(on(alice, sb.id), d); // idempotent: recorded once
    const chain = await provenance.chain('template/default');
    expect(chain.map((r) => [r.kind, r.subject, (r.body as Body).state])).toEqual([
      ['sandbox', alice.sub, 'created'],
      ['sandbox', alice.sub, 'terminated'],
    ]);
    expect(chain[0].body).toEqual({
      sandboxId: sb.id,
      // An imported build: its id, and no manifest hash (the env list names no snapshot).
      buildId: sb.buildId,
      templateManifestHash: null,
      // No activation lease exists yet; a lease, when one does, is a digest.
      lease: null,
      state: 'created',
      expiresAt: sb.expiresAt,
    });
    expect(chain[1].body).toEqual({
      sandboxId: sb.id,
      buildId: sb.buildId,
      state: 'terminated',
      reason: 'deleted',
      expiresAt: sb.expiresAt,
      endedAt: NOW,
      // The egress log's digest: empty here, so the sha256 of no bytes.
      egress: {
        events: 0,
        sha256: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        dropped: 0,
        droppedBy: { proxy: 0, cap: 0, budget: 0, invalid: 0 },
        complete: true,
      },
    });
    expect(chain[1].prev).toBe(recordDigest(chain[0]));
    // Another template's sandbox is on its own chain.
    expect((await provenance.chain('template/node22')).map((r) => r.body.sandboxId)).toEqual([
      other.id,
    ]);
    const doc = JSON.parse(
      JSON.stringify(await provenance.export(['template/default', 'template/node22'])),
    );
    expect(verifyExport(doc)).toMatchObject({ ok: true, errors: [] });
  });

  it("records an expired sandbox's end once, from the janitor's sweep, with its true end", async () => {
    const { d, provenance, advance } = withStore();
    const sb = await create(d);
    const ends = async () =>
      (await provenance.chain('template/default')).filter(
        (r) => (r.body as Body).state === 'terminated',
      );
    await janitor(d);
    expect(await ends()).toHaveLength(0);
    advance(8 * DAY_MS);
    await janitor(d);
    await janitor(d);
    // A delete after the expiry reports it expired and writes no second end.
    await HANDLERS.deleteSandbox!(on(alice, sb.id), d);
    const e = await ends();
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({
      subject: 'janitor',
      body: { sandboxId: sb.id, reason: 'expired', expiresAt: sb.expiresAt },
    });
    expect(e[0].body).not.toHaveProperty('endedAt');
  });

  it('leaves the sandbox store as it was: the records live only in the provenance directory', async () => {
    const { d, dir } = withStore();
    await create(d);
    expect(readdirSync(join(dir, 'records'))).toHaveLength(1);
    expect(readdirSync(join(dir, 'heads'))).toHaveLength(1);
  });

  it('rolls a create back when its start record cannot be written, so a retry succeeds (#806)', async () => {
    const nowMs = NOW_MS;
    const dir = mkdtempSync(join(tmpdir(), 'cp-sbx-provenance-'));
    const provenance = new ProvenanceStore({ dir, now: () => nowMs });
    const append = provenance.append.bind(provenance);
    let failing = true;
    provenance.append = async (input) => {
      if (failing) throw new Error('ENOSPC: no space left on device');
      return append(input);
    };
    // One live sandbox per user: a sandbox left behind would refuse the retry by the quota, and
    // its name by name_conflict.
    const d = sbxDeps({
      provenance,
      now: () => nowMs,
      config: { sandbox: { ...makeDeps().config.sandbox!, maxPerSubject: 1 } },
    });
    const body = { template: 'default', name: 'web' };
    const listed = async () =>
      (
        (await HANDLERS.listSandboxes!(ctx({ principal: alice }), d)).body as {
          sandboxes: { id: string }[];
        }
      ).sandboxes.map((s) => s.id);
    // The live-sandbox count, as getQuota and the store's per-user quota count it.
    const used = async () =>
      (await d.sandboxes!.listByOwner(alice.sub, NOW)).filter((r) => isLive(r, NOW)).length;
    expect(await used()).toBe(0);

    // The append's own error, not a CpError: the server answers it as a bare 500 internal_error.
    const err = await create(d, alice, body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/ENOSPC/);
    expect(await listed()).toEqual([]);
    expect(await used()).toBe(0);
    // The audit stream shows the record's whole life: created, then rolled back.
    const rows = [...d.streams.values()].flat();
    expect(rows.map((r) => r.decision)).toEqual(['sandbox_created', 'sandbox_create_rolled_back']);
    expect(new Set(rows.map((r) => r.sandboxId)).size).toBe(1);
    expect(await provenance.chain('template/default')).toEqual([]);

    failing = false;
    const again = await HANDLERS.createSandbox!(ctx({ principal: alice, body }), d);
    expect(again.status).toBe(201);
    const id = (again.body as { id: string }).id;
    expect(await listed()).toEqual([id]);
    expect(await used()).toBe(1);
    expect(
      (await provenance.chain('template/default')).map((r) => [r.body.sandboxId, r.body.state]),
    ).toEqual([[id, 'created']]);
  });
});

// #1066 step 4: the flag an operator sets to drain to 0 live sandboxes and restart without a create
// landing just after the count. Stored in the policy, so setting it is an admin write with a
// `policy` record, like a quota.
describe('maintenance refuses new sandboxes, and nothing else', () => {
  const withPolicy = (): TestDeps => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-sbx-maint-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    return sbxDeps({ provenance, policy: new FilePolicyStore({ dir, provenance }) });
  };
  const setFlag = (d: TestDeps, on: boolean) =>
    d.policy!.update((cur) => ({ ...cur, maintenance: on }), admin.sub);

  it('refuses a create with 503 maintenance and a Retry-After, storing nothing', async () => {
    const d = withPolicy();
    await setFlag(d, true);
    const e = (await create(d).catch((x: unknown) => x)) as {
      code: string;
      retryAfterS?: number;
    };
    expect(e.code).toBe('maintenance');
    expect(statusFor('maintenance')).toBe(503);
    expect(e.retryAfterS).toBe(30);
    expect(await d.sandboxes!.listByOwner(alice.sub, NOW)).toEqual([]);
  });

  it('lets Execs, deletes and reads go on: a sandbox created before it keeps working', async () => {
    const d = withPolicy();
    const { id } = await create(d);
    await setFlag(d, true);
    // The token an Exec presents is still minted: maintenance never touches a live sandbox.
    expect((await HANDLERS.mintSandboxToken!(on(alice, id), d)).status).toBe(200);
    expect((await HANDLERS.getSandbox!(on(alice, id), d)).status).toBe(200);
    expect((await HANDLERS.listSandboxes!(ctx({ principal: alice }), d)).status).toBe(200);
    expect((await HANDLERS.deleteSandbox!(on(alice, id), d)).status).toBe(200);
    expect(isLive((await d.sandboxes!.get(id as string, NOW))!, NOW)).toBe(false);
  });

  it('is off until an admin sets it, and creates again once it is cleared', async () => {
    const d = withPolicy();
    expect((await d.policy!.current()).policy.maintenance).toBeUndefined();
    const first = await create(d);
    await setFlag(d, true);
    await setFlag(d, false);
    const again = await create(d, alice, { template: 'node22' });
    expect([first.id, again.id].every((x) => typeof x === 'string')).toBe(true);
  });

  it('a deployment that stores no policy is never in maintenance', async () => {
    const d = sbxDeps();
    expect(d.policy).toBeUndefined();
    expect(typeof (await create(d)).id).toBe('string');
  });

  // The route an operator actually uses, end to end: the flag arrives in a `PUT /v1/policy` body,
  // and it is cleared under the same compare-and-set as every other policy change.
  it('is set and cleared through PUT /v1/policy, under the digest compare-and-set', async () => {
    const d = withPolicy();
    const base = (await d.policy!.current()).policy;
    const put = (body: unknown, want?: string) =>
      HANDLERS.putPolicy!(
        ctx({
          principal: admin,
          body,
          ...(want === undefined ? {} : { query: new URLSearchParams({ expect: want }) }),
        }),
        d,
      );
    const set = await put({ ...base, maintenance: true });
    expect(set.status).toBe(200);
    const e = (await create(d).catch((x: unknown) => x)) as { code: string; retryAfterS?: number };
    expect(e.code).toBe('maintenance');
    expect(e.retryAfterS).toBe(30);
    // A stale digest writes nothing, so a clear built from a policy read before someone else's
    // write cannot land unseen -- the flag is held until an admin writes the one they read.
    const stale = (await put({ ...base, maintenance: false }, `sha256:${'0'.repeat(64)}`).catch(
      (x: unknown) => x,
    )) as { code: string };
    expect(stale.code).toBe('policy_changed');
    expect((await d.policy!.current()).policy.maintenance).toBe(true);
    const digest = (set.body as { digest: string }).digest;
    expect((await put({ ...base, maintenance: false }, digest)).status).toBe(200);
    expect(typeof (await create(d)).id).toBe('string');
  });

  it('is true or false in the policy, and nothing else', () => {
    expect(policyProblems({ ...DEFAULT_POLICY, maintenance: true })).toEqual([]);
    expect(policyProblems({ ...DEFAULT_POLICY, maintenance: 'on' })).toContain(
      'maintenance must be true or false',
    );
  });
});

describe('POST /v1/sandboxes Idempotency-Key (#1094)', () => {
  it('replays a completed create with Idempotency-Replayed: true without creating a duplicate', async () => {
    const d = sbxDeps({
      config: { sandbox: { ...makeDeps().config.sandbox!, maxPerSubject: 1 } },
    });
    const first = await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'create-web-001',
        body: { template: 'default', name: 'web', labels: { b: '2', a: '1' } },
      }),
      d,
    );
    expect(first.status).toBe(201);
    expect(first.headers).toBeUndefined();
    const firstBody = first.body as Record<string, unknown>;

    // Key-order differences in labels produce the same canonical fingerprint and replay cleanly,
    // even when maxPerSubject is 1 (no second sandbox is created).
    const replay = await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'create-web-001',
        body: { template: 'default', name: 'web', labels: { a: '1', b: '2' } },
      }),
      d,
    );
    expect(replay.status).toBe(201);
    expect(replay.headers).toEqual({ 'Idempotency-Replayed': 'true' });
    expect(replay.body).toEqual(firstBody);
    expect(await d.sandboxes!.listByOwner(alice.sub, NOW)).toHaveLength(1);
  });

  it('scopes Idempotency-Key per owner and refuses payload mismatches with 409 idempotency_conflict', async () => {
    const d = sbxDeps();
    const rAlice = await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'shared-client-key',
        body: { template: 'default', name: 'alpha' },
      }),
      d,
    );
    expect(rAlice.status).toBe(201);

    // Same key with a different template or name -> 409 idempotency_conflict.
    const conflict = (await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'shared-client-key',
        body: { template: 'default', name: 'beta' },
      }),
      d,
    ).catch((e: unknown) => e)) as { code?: string };
    expect(conflict.code).toBe('idempotency_conflict');
    expect(statusFor('idempotency_conflict')).toBe(409);

    // Another subject using the same key string gets its own independent sandbox.
    const rBob = await HANDLERS.createSandbox!(
      ctx({
        principal: bob,
        idempotencyKey: 'shared-client-key',
        body: { template: 'default', name: 'beta' },
      }),
      d,
    );
    expect(rBob.status).toBe(201);
    expect((rBob.body as { id: string }).id).not.toBe((rAlice.body as { id: string }).id);
  });

  it('refuses concurrent duplicate keys in flight with 409 idempotency_in_flight and Retry-After', async () => {
    let releaseCreate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    const d = sbxDeps();
    const origCreate = d.sandboxes!.create.bind(d.sandboxes);
    d.sandboxes!.create = async (...args) => {
      await gate;
      return origCreate(...args);
    };

    const p1 = HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'inflight-key-1',
        body: { template: 'default' },
      }),
      d,
    );
    await Promise.resolve();
    await Promise.resolve();

    const concurrent = (await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'inflight-key-1',
        body: { template: 'default' },
      }),
      d,
    ).catch((e: unknown) => e)) as { code?: string; retryAfterS?: number };
    expect(concurrent.code).toBe('idempotency_in_flight');
    expect(statusFor('idempotency_in_flight')).toBe(409);
    expect(concurrent.retryAfterS).toBe(1);

    releaseCreate();
    const created = await p1;
    expect(created.status).toBe(201);

    // Subsequent retry now replays the finished sandbox.
    const replay = await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'inflight-key-1',
        body: { template: 'default' },
      }),
      d,
    );
    expect(replay.headers).toEqual({ 'Idempotency-Replayed': 'true' });
    expect(replay.body).toEqual(created.body);
  });

  it('releases the pending claim when creation fails so a retry with the same key can succeed', async () => {
    const d = sbxDeps({
      config: { sandbox: { ...makeDeps().config.sandbox!, maxPerSubject: 1 } },
    });
    // Fill alice's quota first without an idempotency key.
    await create(d, alice, { template: 'default' });

    // Attempt with Idempotency-Key fails with quota_exceeded -> claim must be released.
    const failed = (await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'retry-after-quota',
        body: { template: 'default' },
      }),
      d,
    ).catch((e: unknown) => e)) as { code?: string };
    expect(failed.code).toBe('quota_exceeded');

    // Free up quota by raising maxPerSubject and retry with the exact same Idempotency-Key.
    d.config.sandbox!.maxPerSubject = 2;
    const succeeded = await HANDLERS.createSandbox!(
      ctx({
        principal: alice,
        idempotencyKey: 'retry-after-quota',
        body: { template: 'default' },
      }),
      d,
    );
    expect(succeeded.status).toBe(201);
    expect(succeeded.headers).toBeUndefined();
  });

  it('frees a key whose holder died mid-create after the pending grace, not after a day', async () => {
    // A dead holder sends no heartbeat: interval timers are faked and never advanced here.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let clockMs = NOW_MS;
      const d = sbxDeps({ now: () => clockMs });
      const origCreate = d.sandboxes!.create.bind(d.sandboxes);
      let hang = true;
      d.sandboxes!.create = async (...args) => {
        // The first holder never gets past create: the replica died (the exit-139 crash in #1094).
        if (hang) return new Promise<never>(() => {});
        return origCreate(...args);
      };
      const key = {
        principal: alice,
        idempotencyKey: 'lost-answer',
        body: { template: 'default' },
      };
      void HANDLERS.createSandbox!(ctx(key), d);
      await nextTurn();
      hang = false;

      clockMs += 30_000;
      expect(await HANDLERS.createSandbox!(ctx(key), d).catch((e: unknown) => e)).toMatchObject({
        code: 'idempotency_in_flight',
      });
      clockMs += 31_000;
      const retried = await HANDLERS.createSandbox!(ctx(key), d);
      expect(retried.status).toBe(201);
      expect(retried.headers).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a queued create in flight past the pending grace: its heartbeat renews the claim', async () => {
    // The reviewer's probe: the first create is still blocked (queued behind the template's other
    // creates) when the clock passes 60 s; a retry with its key must not create a second sandbox.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let clockMs = NOW_MS;
      const d = sbxDeps({ now: () => clockMs });
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let calls = 0;
      const origCreate = d.sandboxes!.create.bind(d.sandboxes);
      d.sandboxes!.create = async (...args) => {
        if (++calls === 1) await held;
        return origCreate(...args);
      };
      const key = { principal: alice, idempotencyKey: 'queued', body: { template: 'default' } };
      const first = HANDLERS.createSandbox!(ctx(key), d);
      await until(() => calls >= 1);
      // Three minutes in 20 s beats, each with the store's clock moved on with it.
      for (let i = 0; i < 9; i++) {
        clockMs += 20_000;
        await vi.advanceTimersByTimeAsync(20_000);
      }
      expect(await HANDLERS.createSandbox!(ctx(key), d).catch((e: unknown) => e)).toMatchObject({
        code: 'idempotency_in_flight',
      });
      release();
      const done = await first;
      const replay = await HANDLERS.createSandbox!(ctx(key), d);
      expect(replay.headers).toEqual({ 'Idempotency-Replayed': 'true' });
      expect((replay.body as { id: string }).id).toBe((done.body as { id: string }).id);
      expect(await d.sandboxes!.listByOwner(alice.sub, Math.floor(clockMs / 1000))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to replay a sandbox that has since ended, rather than a 201 naming it', async () => {
    const d = sbxDeps();
    const key = { principal: alice, idempotencyKey: 'gone-since', body: { template: 'default' } };
    const first = await HANDLERS.createSandbox!(ctx(key), d);
    await HANDLERS.deleteSandbox!(on(alice, (first.body as { id: string }).id), d);
    expect(await HANDLERS.createSandbox!(ctx(key), d).catch((e: unknown) => e)).toMatchObject({
      code: 'idempotency_conflict',
    });
  });

  it('answers 201 when the completion write fails, and does not release the claim', async () => {
    const d = sbxDeps();
    d.sandboxes!.completeIdempotency = async () => {
      throw new Error('redis went away');
    };
    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...a: unknown[]) => void errors.push(a);
    try {
      const key = {
        principal: alice,
        idempotencyKey: 'done-but-unrecorded',
        body: { template: 'default' },
      };
      const first = await HANDLERS.createSandbox!(ctx(key), d);
      expect(first.status).toBe(201);
      // The claim is still pending, so a retry is told to wait rather than creating a second.
      expect(await HANDLERS.createSandbox!(ctx(key), d).catch((e: unknown) => e)).toMatchObject({
        code: 'idempotency_in_flight',
      });
      expect(await d.sandboxes!.listByOwner(alice.sub, NOW)).toHaveLength(1);
      expect(String(errors[0])).toMatch(/Idempotency-Key failed/);
    } finally {
      console.error = origError;
    }
  });

  it('rejects malformed Idempotency-Key headers with 400 invalid_request', async () => {
    const d = sbxDeps();
    for (const bad of ['', '   ', 'has spaces', 'x'.repeat(256)]) {
      const err = (await HANDLERS.createSandbox!(
        ctx({
          principal: alice,
          idempotencyKey: bad,
          body: { template: 'default' },
        }),
        d,
      ).catch((e: unknown) => e)) as { code?: string };
      expect(err.code).toBe('invalid_request');
    }
  });
});

describe('bounded in-flight sandbox creation (#1094)', () => {
  it('refuses excess concurrent creates with 503 server_busy and Retry-After, then releases slots', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    const base = sbxDeps({
      config: { sandbox: { ...makeDeps().config.sandbox!, maxConcurrentCreates: 2 } },
    });
    const origCreate = base.sandboxes!.create.bind(base.sandboxes);
    base.sandboxes!.create = async (...args) => {
      if (++calls <= 2) await gate;
      return origCreate(...args);
    };

    const p1 = create(base, alice, { template: 'default' });
    const p2 = create(base, bob, { template: 'default' });
    // Wait until both have reached store.create, so they hold both in-flight slots.
    await until(() => calls >= 2);

    const rejected = await create(base, alice, { template: 'default' }).catch((e: unknown) => e);
    expect(rejected).toMatchObject({ code: 'server_busy', retryAfterS: 1 });
    // On the wire: a 503 that carries Retry-After.
    const res = { status: 0, headers: {} as Record<string, string>, body: '' };
    writeError(
      {
        headersSent: false,
        writeHead: (st: number, h: Record<string, string>) => (
          (res.status = st),
          (res.headers = h)
        ),
        end: (b: string) => (res.body = b),
      },
      rejected,
    );
    expect(res.status).toBe(503);
    expect(res.headers['Retry-After']).toBe('1');
    expect(JSON.parse(res.body)).toMatchObject({ error: 'server_busy' });

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(typeof r1.id).toBe('string');
    expect(typeof r2.id).toBe('string');

    // Slots are released once in-flight requests finish.
    const r3 = await create(base, alice, { template: 'default' });
    expect(typeof r3.id).toBe('string');
  });

  it('answers maintenance, not server_busy, when a burst fills the slots during maintenance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-sbx-busy-maint-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const d = sbxDeps({
      provenance,
      policy: new FilePolicyStore({ dir, provenance }),
      config: { sandbox: { ...makeDeps().config.sandbox!, maxConcurrentCreates: 1 } },
    });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const origCreate = d.sandboxes!.create.bind(d.sandboxes);
    d.sandboxes!.create = async (...args) => {
      calls++;
      await held;
      return origCreate(...args);
    };
    const first = create(d);
    await until(() => calls >= 1);
    await d.policy!.update((cur) => ({ ...cur, maintenance: true }), admin.sub);
    expect(await create(d, bob).catch((e: unknown) => e)).toMatchObject({ code: 'maintenance' });
    release();
    await first;
  });

  it('releases the in-flight slot even when createSandbox fails', async () => {
    const base = sbxDeps({
      config: { sandbox: { ...makeDeps().config.sandbox!, maxConcurrentCreates: 1 } },
    });
    const err = (await create(base, alice, { template: 'no-such-template' }).catch(
      (e: unknown) => e,
    )) as { code?: string };
    expect(err.code).toBe('unknown_template');

    const ok = await create(base, alice, { template: 'default' });
    expect(typeof ok.id).toBe('string');
  });
});
