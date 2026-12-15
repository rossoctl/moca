import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry, hostViewsOf } from '../src/host-handlers.js';
import { INSTALLER_SUBJECT } from '../src/identity.js';
import {
  HostLimitsStore,
  limitsLifted,
  narrowLimits,
  parseHostLimits,
} from '../src/host-limits.js';
import { MembersStore } from '../src/members.js';
import { ProvenanceStore, verifyExport } from '../src/provenance.js';
import { startControlPlane } from '../src/server.js';
import { effectiveSettings } from '../src/settings.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import type { TokenClaims } from '../src/token.js';
import { admin, alice, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// Host limits the control plane may narrow (#1210, part 1: placement).

const VERIFIER = join(__dirname, '../../../deploy/sbx/template-onboarding/verify-provenance.py');
const havePython = (() => {
  try {
    execFileSync('python3', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

const HOST = 'kvm-1';
const HOSTS = [{ id: HOST, token: 'e'.repeat(64) }];
/** An admin by an API grant: holds the role, is not named in SH_ADMIN_SUBJECTS. */
const granted = {
  sub: 'github:77',
  tenant: 'github:77',
  roles: ['admin'],
  scope: ['api'],
} as unknown as TokenClaims;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(
  opts: { dir?: string; workerTokens?: boolean; installerToken?: string } = {},
): TestDeps & { dir: string } {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'cp-host-limits-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const hostLimits = new HostLimitsStore({ dir, provenance });
  const d = makeDeps({
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    // With an installer token the installer is a settings admin, as main.ts makes it.
    members: new MembersStore({
      dir,
      provenance,
      bootstrap: {
        allowed: [],
        admins: [admin.sub, ...(opts.installerToken ? [INSTALLER_SUBJECT] : [])],
      },
    }),
    hostLimits,
    hosts: new HostRegistry(hostLimits.all()),
    config: {
      routeProfile: 'sandbox',
      templateHosts: HOSTS,
      ...(opts.workerTokens ? { workerTokens: true } : {}),
      ...(opts.installerToken ? { installerToken: opts.installerToken } : {}),
    },
  });
  return Object.assign(d, { dir });
}

const inventory = (d: TestDeps, limits: Record<string, unknown>) =>
  HANDLERS.hostInventory!(
    { ...ctx({ params: { host: HOST }, body: { holds: [], limits } }), host: HOST } as never,
    d,
  );
const put = (d: TestDeps, body: unknown, p: TokenClaims = admin, host = HOST) =>
  HANDLERS.putHostLimits!(ctx({ principal: p, params: { host }, body }), d);
const del = (d: TestDeps, p: TokenClaims = admin, host = HOST) =>
  HANDLERS.deleteHostLimits!(ctx({ principal: p, params: { host } }), d);
const list = async (d: TestDeps, p: TokenClaims = admin) =>
  ((await HANDLERS.listTemplateHosts!(ctx({ principal: p }), d)).body as Body).hosts as Body[];
const view = (d: TestDeps) => hostViewsOf(d).find((h) => h.id === HOST)!;

describe("the inventory's version field (#1344)", () => {
  it('keeps a sha the agent reports', async () => {
    const d = setup();
    await HANDLERS.hostInventory!(
      {
        ...ctx({
          params: { host: HOST },
          body: { holds: [], limits: { activeLimit: 4 }, version: 'dc5a8323' },
        }),
        host: HOST,
      } as never,
      d,
    );
    expect(view(d).version).toBe('dc5a8323');
  });

  it("drops a value that is not a sha, exactly as an older agent's absence", async () => {
    const d = setup();
    await HANDLERS.hostInventory!(
      {
        ...ctx({
          params: { host: HOST },
          body: { holds: [], limits: { activeLimit: 4 }, version: 'not-a-sha' },
        }),
        host: HOST,
      } as never,
      d,
    );
    expect(view(d).version).toBeUndefined();
  });
});

describe('narrowLimits: the control plane only narrows', () => {
  const reported = { activeLimit: 8, idleLimitSeconds: 1800, agentInstall: true, diskFreeGb: 9 };
  it('takes the smaller of each, and keeps every other field', () => {
    expect(narrowLimits(reported, { activeLimit: 1, idleLimitSeconds: 600 })).toEqual({
      ...reported,
      activeLimit: 1,
      idleLimitSeconds: 600,
    });
  });
  it('never raises a limit above the host’s own', () => {
    expect(narrowLimits(reported, { activeLimit: 20, idleLimitSeconds: 86_400 })).toEqual(reported);
  });
  it('lowers the 3600 s default of a host that reports no idle limit, and never raises it', () => {
    const none = { ...reported, idleLimitSeconds: 0 };
    expect(narrowLimits(none, { idleLimitSeconds: 600 }).idleLimitSeconds).toBe(600);
    expect(narrowLimits(none, { idleLimitSeconds: 7200 }).idleLimitSeconds).toBe(3600);
  });
  it('turns auto-install off, never on', () => {
    expect(narrowLimits(reported, { autoInstall: false }).agentInstall).toBe(false);
    const off = { ...reported, agentInstall: false };
    expect(narrowLimits(off, {}).agentInstall).toBe(false);
  });
});

describe('parseHostLimits', () => {
  it.each([
    [{ activelimit: 1 }, 'unknown key activelimit'],
    [{ autoInstall: true }, 'autoInstall may only be false'],
    [{ activeLimit: -1 }, 'activeLimit must be'],
    [{ activeLimit: 1.5 }, 'activeLimit must be'],
    [{ idleLimitSeconds: 30 }, 'idleLimitSeconds must be'],
    [{ idleLimitSeconds: 86_401 }, 'idleLimitSeconds must be'],
    [{}, 'set at least one'],
    [[], 'the body is a JSON object'],
  ])('refuses %j', (body, msg) => {
    expect(parseHostLimits(body).problems.join('; ')).toContain(msg);
  });
  it('accepts 0 (place nothing on the host) and the bounds', () => {
    expect(parseHostLimits({ activeLimit: 0, idleLimitSeconds: 60 }).limits).toEqual({
      activeLimit: 0,
      idleLimitSeconds: 60,
    });
  });
});

describe('limitsLifted', () => {
  it('names a raise, a key dropped and auto-install no longer off; a narrowing is none', () => {
    expect(limitsLifted(undefined, { activeLimit: 1 })).toEqual([]);
    expect(limitsLifted({ activeLimit: 2 }, { activeLimit: 1 })).toEqual([]);
    expect(limitsLifted({ activeLimit: 2 }, { activeLimit: 3 })).toEqual(['activeLimit']);
    expect(limitsLifted({ activeLimit: 2, autoInstall: false }, undefined)).toEqual([
      'activeLimit',
      'autoInstall',
    ]);
    expect(limitsLifted({ idleLimitSeconds: 600 }, { activeLimit: 1 })).toEqual([
      'idleLimitSeconds',
    ]);
  });
});

describe('PUT/DELETE /v1/hosts/{host}/limits and GET /v1/hosts (#1210)', () => {
  it('narrows placement at once, without an agent change, and never widens', async () => {
    const d = setup();
    await inventory(d, { activeLimit: 8, idleLimitSeconds: 1800 });
    expect(view(d).activeLimit).toBe(8);
    const r = (await put(d, { activeLimit: 1 })).body as Body;
    expect(r.record).toMatch(/^sha256:/);
    expect(view(d).activeLimit).toBe(1);
    // The next inventory, which still says 8, stays narrowed.
    await inventory(d, { activeLimit: 8, idleLimitSeconds: 1800 });
    expect(view(d).activeLimit).toBe(1);
    // Above the host's own: the host's own applies (a lift, so by a settings admin here).
    await put(d, { activeLimit: 20 });
    expect(view(d).activeLimit).toBe(8);
    const [h] = await list(d);
    expect(h).toMatchObject({
      id: HOST,
      configured: true,
      reportedAt: Math.floor(NOW_MS / 1000),
      reported: { activeLimit: 8, idleLimitSeconds: 1800, agentInstall: false },
      limits: { activeLimit: 20, by: admin.sub, since: Math.floor(NOW_MS / 1000) },
      effective: { activeLimit: 8, idleLimitSeconds: 1800, agentInstall: false },
    });
  });

  it('offers a host no auto-install once turned off, whatever its agent reports', async () => {
    const d = setup({ workerTokens: true });
    await inventory(d, { activeLimit: 4, agentInstall: true });
    expect(view(d).autoInstall).toBe(true);
    await put(d, { autoInstall: false });
    expect(view(d).autoInstall).toBe(false);
    await inventory(d, { activeLimit: 4, agentInstall: true });
    expect(view(d).autoInstall).toBe(false);
    await del(d);
    expect(view(d).autoInstall).toBe(true);
  });

  it('shortens the hold a pinned session keeps on the host (the idle limit)', async () => {
    const d = setup();
    await HANDLERS.hostInventory!(
      {
        ...ctx({
          params: { host: HOST },
          body: {
            holds: [{ manifestHash: `sha256:${'a'.repeat(64)}`, template: 't' }],
            limits: { activeLimit: 4, idleLimitSeconds: 0 },
          },
        }),
        host: HOST,
      } as never,
      d,
    );
    const nowS = Math.floor(NOW_MS / 1000);
    expect(d.hosts!.sessionHoldSeconds(`sha256:${'a'.repeat(64)}`, nowS)).toBe(3600);
    await put(d, { idleLimitSeconds: 600 });
    expect(d.hosts!.sessionHoldSeconds(`sha256:${'a'.repeat(64)}`, nowS)).toBe(600);
  });

  it('lets an admin by an API grant narrow, and only a settings admin lift', async () => {
    const d = setup();
    await put(d, { activeLimit: 2 }, granted);
    await put(d, { activeLimit: 1 }, granted);
    expect(await codeOf(() => put(d, { activeLimit: 3 }, granted))).toBe('forbidden');
    expect(await codeOf(() => put(d, { idleLimitSeconds: 600 }, granted))).toBe('forbidden');
    expect(await codeOf(() => del(d, granted))).toBe('forbidden');
    expect(d.hostLimits!.get(HOST)).toMatchObject({ activeLimit: 1, by: granted.sub });
    await put(d, { activeLimit: 3 }, admin);
    await del(d, admin);
    expect(d.hostLimits!.get(HOST)).toBeUndefined();
  });

  it('takes the operator flavor: the installer bearer lifts, an API-granted admin still cannot', async () => {
    // Driven through the real HTTP server: authorize() is what admits the installer bearer, on the
    // routes' 'admin' flavor (#1295). The installer is a settings admin, so a narrowing set during
    // an incident can be lifted with the identity provider down.
    const TOKEN = 'installer-token-0123456789abcdef0123456789abcdef'; // notsecret
    const d = setup({ installerToken: TOKEN });
    const server = startControlPlane(d, 0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (method: string, path: string, body?: unknown) =>
      new Promise<{ status: number; body: Body }>((resolve, reject) => {
        const data = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request(
          new URL(path, base),
          {
            method,
            headers: {
              authorization: `Bearer ${TOKEN}`,
              ...(data ? { 'content-type': 'application/json' } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString();
              resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} });
            });
          },
        );
        req.on('error', reject);
        req.end(data);
      });
    try {
      await inventory(d, { activeLimit: 8 });
      await put(d, { activeLimit: 1 }, granted);
      // An API-granted admin narrowed; it cannot lift its own narrowing, or clear it.
      expect(await codeOf(() => put(d, { activeLimit: 4 }, granted))).toBe('forbidden');
      expect(await codeOf(() => del(d, granted))).toBe('forbidden');
      // The installer bearer reads the hosts, and lifts.
      const listed = await call('GET', '/v1/hosts');
      expect(listed.status).toBe(200);
      expect((listed.body.hosts as Body[])[0]).toMatchObject({
        id: HOST,
        limits: { activeLimit: 1 },
      });
      const raised = await call('PUT', `/v1/hosts/${HOST}/limits`, { activeLimit: 4 });
      expect(raised.status).toBe(200);
      expect(raised.body).toMatchObject({ limits: { activeLimit: 4, by: INSTALLER_SUBJECT } });
      expect(view(d).activeLimit).toBe(4);
      // The API-granted admin still cannot lift the installer's narrowing.
      expect(await codeOf(() => put(d, { activeLimit: 6 }, granted))).toBe('forbidden');
      const cleared = await call('DELETE', `/v1/hosts/${HOST}/limits`);
      expect(cleared.status).toBe(200);
      expect(cleared.body.limits).toBeNull();
      expect(d.hostLimits!.get(HOST)).toBeUndefined();
      expect(view(d).activeLimit).toBe(8);
    } finally {
      server.close();
    }
  });

  it('refuses a non-admin, a host not configured, a bad id and a deployment with no store', async () => {
    const d = setup();
    // An enrolled subject without the admin role; its body is never judged.
    expect(await codeOf(() => put(d, { activeLimit: 1 }, alice))).toBe('forbidden');
    expect(await codeOf(() => put(d, { activelimit: 1 }, alice))).toBe('forbidden');
    expect(await codeOf(() => del(d, alice))).toBe('forbidden');
    expect(await codeOf(() => HANDLERS.listTemplateHosts!(ctx({ principal: alice }), d))).toBe(
      'forbidden',
    );
    expect(await codeOf(() => put(d, { activeLimit: 1 }, admin, 'kvm-9'))).toBe('not_found');
    for (const bad of ['KVM-1', 'a/b', 'x'.repeat(32)])
      expect(await codeOf(() => put(d, { activeLimit: 1 }, admin, bad))).toBe('invalid_request');
    const none = makeDeps({ config: { routeProfile: 'sandbox', templateHosts: HOSTS } });
    expect(await codeOf(() => put(none, { activeLimit: 1 }))).toBe('invalid_request');
  });

  it('writes nothing for an unchanged narrowing, and one hosts record per change', async () => {
    const d = setup();
    await put(d, { activeLimit: 1 });
    const again = (await put(d, { activeLimit: 1 })).body as Body;
    expect(again.record).toBeNull();
    expect(((await del(d)).body as Body).record).toMatch(/^sha256:/);
    expect(((await del(d)).body as Body).record).toBeNull();
    const ex = await d.provenance!.export(['hosts']);
    expect(verifyExport(ex).ok).toBe(true);
    const recs = ex.records.filter((r) => r.stream === 'hosts');
    expect(recs.map((r) => [r.kind, r.subject, r.body])).toEqual([
      ['host', admin.sub, { host: HOST, limits: { activeLimit: 1 }, before: null }],
      ['host', admin.sub, { host: HOST, limits: null, before: { activeLimit: 1 } }],
    ]);
  });

  it('applies concurrent changes to placement in the order they were stored', async () => {
    const d = setup();
    await inventory(d, { activeLimit: 8 });
    await Promise.all([3, 2, 1, 4].map((n) => put(d, { activeLimit: n })));
    expect(view(d).activeLimit).toBe(d.hostLimits!.get(HOST)!.activeLimit);
  });

  it.skipIf(!havePython)(
    'verifies offline with verify-provenance.py, which refuses a host record outside the hosts stream',
    async () => {
      const d = setup();
      await put(d, { activeLimit: 1 });
      await del(d);
      const ex = JSON.parse(JSON.stringify(await d.provenance!.export(['hosts'])));
      const f = join(mkdtempSync(join(tmpdir(), 'cp-host-limits-x-')), 'export.json');
      writeFileSync(f, JSON.stringify(ex));
      expect(() => execFileSync('python3', [VERIFIER, f], { stdio: 'pipe' })).not.toThrow();
      expect(() =>
        execFileSync('python3', [VERIFIER, '--store', d.dir], { stdio: 'pipe' }),
      ).not.toThrow();
      // A host record moved onto the members stream is refused for its stream, not as unknown.
      const moved = JSON.parse(JSON.stringify(ex));
      for (const r of moved.records) if (r.stream === 'hosts') r.stream = 'members';
      for (const h of moved.streams) if (h.stream === 'hosts') h.stream = 'members';
      writeFileSync(f, JSON.stringify(moved));
      let out = '';
      try {
        execFileSync('python3', [VERIFIER, f], { stdio: 'pipe' });
      } catch (e) {
        out =
          String((e as { stdout?: Buffer }).stdout ?? '') +
          String((e as { stderr?: Buffer }).stderr ?? '');
      }
      expect(out).toContain('a host record in stream members');
      expect(out).not.toContain('unknown kind host');
    },
  );

  it('keeps a narrowing across a restart, in hosts.json (0600)', async () => {
    const d = setup();
    await put(d, { activeLimit: 1, autoInstall: false });
    expect(statSync(join(d.dir, 'hosts.json')).mode & 0o777).toBe(0o600);
    const after = setup({ dir: d.dir });
    await inventory(after, { activeLimit: 8 });
    expect(view(after).activeLimit).toBe(1);
  });

  it('lists a configured host that never reported, and a narrowing left from a removed host', async () => {
    const d = setup();
    await put(d, { activeLimit: 1 });
    const gone = makeDeps({
      ...d,
      config: { ...d.config, templateHosts: [{ id: 'kvm-2', token: 'f'.repeat(64) }] },
    });
    const hosts = await list(gone);
    expect(hosts.map((h) => [h.id, h.configured, h.reportedAt, h.limits?.activeLimit])).toEqual([
      [HOST, false, null, 1],
      ['kvm-2', true, null, undefined],
    ]);
    // A narrowing may be cleared, never set, on a host no longer configured.
    expect(await codeOf(() => put(gone, { activeLimit: 1 }))).toBe('not_found');
    expect(((await del(gone)).body as Body).record).toMatch(/^sha256:/);
  });

  it('fails the start on a malformed hosts.json, and keeps a later version’s per-host fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-host-limits-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    writeFileSync(join(dir, 'hosts.json'), '{"hosts":{"kvm-1":{"limits":{"activeLimit":-1}}}}');
    expect(() => new HostLimitsStore({ dir, provenance })).toThrow(/hosts\.json is invalid/);
    writeFileSync(join(dir, 'hosts.json'), '{not json');
    expect(() => new HostLimitsStore({ dir, provenance })).toThrow(/not valid JSON/);
    writeFileSync(
      join(dir, 'hosts.json'),
      JSON.stringify({
        hosts: {
          'kvm-1': { token: { sha256: 'x' }, limits: { activeLimit: 1, by: 'a', since: 1 } },
        },
      }),
    );
    const s = new HostLimitsStore({ dir, provenance });
    expect(s.get('kvm-1')).toMatchObject({ activeLimit: 1 });
    return s.change('kvm-1', undefined, 'github:1', 2).then(() => {
      const doc = JSON.parse(readFileSync(join(dir, 'hosts.json'), 'utf8'));
      expect(doc).toEqual({ hosts: { 'kvm-1': { token: { sha256: 'x' } } } });
    });
  });

  it('the admin settings read keeps the reported values and adds the narrowing', async () => {
    const d = setup();
    await inventory(d, { activeLimit: 8, agentInstall: true });
    await put(d, { activeLimit: 1, autoInstall: false });
    const rows = effectiveSettings({
      config: d.config,
      stored: true,
      hosts: d.hosts!.all(),
      hostLimits: d.hostLimits!.all(),
    });
    const by = (k: string) => rows.find((r) => r.key === k);
    expect(by(`host.${HOST}.activeLimit`)?.value).toBe(8);
    expect(by(`host.${HOST}.agentInstall`)?.value).toBe(true);
    expect(by(`host.${HOST}.limits`)).toMatchObject({
      value: { activeLimit: 1, autoInstall: false },
      source: 'store:hosts.json',
    });
  });
});
