import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { FailoverMemory } from '../src/failover.js';
import { HostRegistry, hostViewsOf } from '../src/host-handlers.js';
import { INSTALLER_SUBJECT } from '../src/identity.js';
import {
  DRAIN_GRACE_DEFAULT_S,
  HostLimitsStore,
  limitsLifted,
  narrowLimits,
  parseHostDrain,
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
    hosts: new HostRegistry(hostLimits.all(), undefined, hostLimits.allDrains()),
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

describe('PUT/DELETE /v1/hosts/{host}/drain: the maintenance drain (host failover §6.5, plan 4c D1)', () => {
  const NOW_S = Math.floor(NOW_MS / 1000);
  const putDrain = (d: TestDeps, body: unknown, p: TokenClaims = admin, host = HOST) =>
    HANDLERS.putHostDrain!(ctx({ principal: p, params: { host }, body }), d);
  const delDrain = (d: TestDeps, p: TokenClaims = admin, host = HOST) =>
    HANDLERS.deleteHostDrain!(ctx({ principal: p, params: { host } }), d);
  const drainAudits = (d: TestDeps) =>
    d.logLines.filter((l) => String(l.decision ?? '').startsWith('host_drain_'));
  const hostRecords = async (d: TestDeps) =>
    (await d.provenance!.export(['hosts'])).records.filter((r) => r.stream === 'hosts');
  /** A wanted wake that counts its fires. */
  const wake = (d: TestDeps) => {
    const w = { fired: 0, fire: () => void w.fired++ };
    d.wantedWake = w as never;
    return w;
  };

  it('parseHostDrain: the grace defaults to 300 s, every key is known, the reason is short and plain', () => {
    expect(DRAIN_GRACE_DEFAULT_S).toBe(300);
    expect(parseHostDrain({})).toEqual({ drain: { graceSeconds: 300 }, problems: [] });
    expect(parseHostDrain(undefined)).toEqual({ drain: { graceSeconds: 300 }, problems: [] });
    expect(parseHostDrain({ graceSeconds: 0, reason: 'kernel update' })).toEqual({
      drain: { graceSeconds: 0, reason: 'kernel update' },
      problems: [],
    });
    expect(parseHostDrain({ graceSeconds: 3600, reason: 'x'.repeat(200) }).problems).toEqual([]);
    // Counted in code points, as openapi's maxLength: 200 astral characters are 400 UTF-16 units.
    expect(parseHostDrain({ reason: '\u{1F527}'.repeat(200) }).problems).toEqual([]);
    expect(parseHostDrain({ reason: '\u{1F527}'.repeat(201) }).problems).not.toEqual([]);
    for (const bad of [
      [],
      'drain',
      { grace: 10 },
      { graceSeconds: -1 },
      { graceSeconds: 3601 },
      { graceSeconds: 1.5 },
      { graceSeconds: '300' },
      { reason: '' },
      { reason: 'x'.repeat(201) },
      { reason: 'two\nlines' },
      { reason: 'bell\u0007' },
      { reason: 'del\u007f' },
      { reason: 7 },
    ])
      expect(parseHostDrain(bad).problems, JSON.stringify(bad)).not.toEqual([]);
  });

  it('an admin drains: the drain is stored with who and when, recorded, audited, and wakes the held reads', async () => {
    const d = setup();
    const w = wake(d);
    const r = (await putDrain(d, {})).body as Body;
    expect(r.record).toMatch(/^sha256:/);
    expect(r).toMatchObject({
      id: HOST,
      drain: { graceSeconds: 300, by: admin.sub, since: NOW_S },
    });
    expect(r.drain).not.toHaveProperty('reason');
    expect(d.hostLimits!.drain(HOST)).toEqual({ graceSeconds: 300, by: admin.sub, since: NOW_S });
    expect(d.hosts!.drain(HOST)).toEqual({ graceSeconds: 300, by: admin.sub, since: NOW_S });
    expect(w.fired).toBe(1);
    expect(drainAudits(d)).toEqual([
      expect.objectContaining({ subject: admin.sub, host: HOST, decision: 'host_drain_set' }),
    ]);
    // GET /v1/hosts shows it; the limits are untouched.
    expect((await list(d))[0]).toMatchObject({
      id: HOST,
      limits: null,
      drain: { graceSeconds: 300, by: admin.sub, since: NOW_S },
    });
    const recs = await hostRecords(d);
    expect(recs.map((x) => [x.kind, x.subject, x.body])).toEqual([
      ['host', admin.sub, { host: HOST, drain: { graceSeconds: 300 }, before: null }],
    ]);
  });

  it('a repeat writes nothing; a changed grace or reason is a change, and keeps when the drain began', async () => {
    const d = setup();
    await putDrain(d, { graceSeconds: 120, reason: 'kernel update' });
    const w = wake(d);
    const again = (await putDrain(d, { graceSeconds: 120, reason: 'kernel update' })).body as Body;
    expect(again.record).toBeNull();
    expect(w.fired).toBe(0);
    expect(drainAudits(d)).toHaveLength(1);
    // Later, by an admin by an API grant: a change of grace is no undrain.
    d.now = () => NOW_MS + 60_000;
    const changed = (await putDrain(d, { graceSeconds: 600 }, granted)).body as Body;
    expect(changed.record).toMatch(/^sha256:/);
    expect(changed.drain).toEqual({ graceSeconds: 600, by: granted.sub, since: NOW_S });
    expect(w.fired).toBe(1);
    expect((await hostRecords(d)).map((x) => x.body)).toEqual([
      { host: HOST, drain: { graceSeconds: 120, reason: 'kernel update' }, before: null },
      {
        host: HOST,
        drain: { graceSeconds: 600 },
        before: { graceSeconds: 120, reason: 'kernel update' },
      },
    ]);
  });

  it('any admin drains; only an admin named in the settings undrains (Ruling 3, as lifting a narrowing)', async () => {
    const d = setup();
    await putDrain(d, { reason: 'disk swap' }, granted);
    expect(d.hostLimits!.drain(HOST)).toMatchObject({ by: granted.sub, reason: 'disk swap' });
    const w = wake(d);
    const err = await delDrain(d, granted).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'forbidden' });
    expect(String((err as Error).message)).toMatch(/SH_ADMIN_SUBJECTS/);
    expect(d.hostLimits!.drain(HOST)).toBeDefined();
    expect(d.hosts!.drain(HOST)).toBeDefined();
    expect(w.fired).toBe(0);
    expect(drainAudits(d).map((l) => l.decision)).toEqual(['host_drain_set']);
    const r = (await delDrain(d, admin)).body as Body;
    expect(r.record).toMatch(/^sha256:/);
    expect(r.drain).toBeNull();
    expect(d.hostLimits!.drain(HOST)).toBeUndefined();
    expect(d.hosts!.drain(HOST)).toBeUndefined();
    expect(w.fired).toBe(1);
    expect(drainAudits(d)).toEqual([
      expect.objectContaining({ decision: 'host_drain_set', subject: granted.sub }),
      expect.objectContaining({ decision: 'host_drain_cleared', subject: admin.sub, host: HOST }),
    ]);
    expect((await hostRecords(d)).map((x) => x.body)).toEqual([
      { host: HOST, drain: { graceSeconds: 300, reason: 'disk swap' }, before: null },
      { host: HOST, drain: null, before: { graceSeconds: 300, reason: 'disk swap' } },
    ]);
    // Nothing left to clear: a no-op, for any admin, as for the limits.
    expect(((await delDrain(d, granted)).body as Body).record).toBeNull();
    expect(drainAudits(d)).toHaveLength(2);
  });

  it("an undrain drops the host's drain states at once (plan 4c D7); an edit, or a refused undrain, keeps them", async () => {
    const d = setup();
    const mem = new FailoverMemory();
    d.failover = mem;
    await putDrain(d, {}, granted);
    const DRAINING = { kind: 'drain', until: NOW_MS + 60_000, host: HOST } as const;
    mem.set('b1', DRAINING);
    mem.set('b2', { ...DRAINING, host: 'kvm-2' });
    await putDrain(d, { graceSeconds: 60 }, granted);
    expect(mem.state('b1')).toEqual(DRAINING);
    await delDrain(d, granted).catch(() => {});
    expect(mem.state('b1')).toEqual(DRAINING);
    await delDrain(d, admin);
    expect(mem.state('b1')).toBeUndefined();
    expect(mem.state('b2')).toEqual({ ...DRAINING, host: 'kvm-2' });
  });

  it('refuses a non-admin before its body is judged, a bad body, a host not configured; clears one left from a removed host', async () => {
    const d = setup();
    expect(await codeOf(() => putDrain(d, {}, alice))).toBe('forbidden');
    expect(await codeOf(() => putDrain(d, { graceSeconds: -1 }, alice))).toBe('forbidden');
    expect(await codeOf(() => delDrain(d, alice))).toBe('forbidden');
    expect(await codeOf(() => putDrain(d, { graceSeconds: -1 }))).toBe('invalid_request');
    expect(await codeOf(() => putDrain(d, { graceSecond: 10 }))).toBe('invalid_request');
    expect(await codeOf(() => putDrain(d, {}, admin, 'kvm-9'))).toBe('not_found');
    expect(await codeOf(() => putDrain(d, {}, admin, 'KVM-1'))).toBe('invalid_request');
    const none = makeDeps({ config: { routeProfile: 'sandbox', templateHosts: HOSTS } });
    expect(await codeOf(() => putDrain(none, {}))).toBe('invalid_request');
    expect(d.hostLimits!.drain(HOST)).toBeUndefined();
    // Drained, then the host removed from SH_TEMPLATE_HOSTS: the drain may be cleared, not set.
    await putDrain(d, {});
    const gone = makeDeps({
      ...d,
      config: { ...d.config, templateHosts: [{ id: 'kvm-2', token: 'f'.repeat(64) }] },
    });
    expect(await codeOf(() => putDrain(gone, { graceSeconds: 5 }))).toBe('not_found');
    expect(((await delDrain(gone)).body as Body).record).toMatch(/^sha256:/);
    expect(d.hostLimits!.drain(HOST)).toBeUndefined();
  });

  it('keeps a drain across a restart, beside the limits, and the host registry has it before the first inventory', async () => {
    const d = setup();
    await put(d, { activeLimit: 1 });
    await putDrain(d, { graceSeconds: 60, reason: 'reboot' });
    const after = setup({ dir: d.dir });
    const want = { graceSeconds: 60, reason: 'reboot', by: admin.sub, since: NOW_S };
    expect(after.hostLimits!.drain(HOST)).toEqual(want);
    expect(after.hostLimits!.allDrains()).toEqual([[HOST, want]]);
    expect(after.hosts!.drain(HOST)).toEqual(want);
    expect(after.hostLimits!.get(HOST)).toMatchObject({ activeLimit: 1 });
    // Placement's view says so once the host reports, and the narrowing still applies.
    await inventory(after, { activeLimit: 8 });
    expect(view(after)).toMatchObject({ draining: true, activeLimit: 1 });
    // Clearing one keeps the other.
    await delDrain(after);
    expect(view(after).draining).toBe(false);
    expect(JSON.parse(readFileSync(join(d.dir, 'hosts.json'), 'utf8'))).toEqual({
      hosts: { [HOST]: { limits: { activeLimit: 1, by: admin.sub, since: NOW_S } } },
    });
    await del(after);
    expect(JSON.parse(readFileSync(join(d.dir, 'hosts.json'), 'utf8'))).toEqual({ hosts: {} });
  });

  it('a host that is not draining is not draining in placement, and an inventory keeps the drain', async () => {
    const d = setup();
    await inventory(d, { activeLimit: 8 });
    expect(view(d).draining).toBe(false);
    await putDrain(d, {});
    expect(view(d).draining).toBe(true);
    await inventory(d, { activeLimit: 8 });
    expect(view(d).draining).toBe(true);
    expect(d.hosts!.get(HOST)!.drain).toMatchObject({ graceSeconds: 300 });
  });

  it('over the real routing path: a PUT with no body drains with the default grace; the installer bearer undrains', async () => {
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
      const drained = await call('PUT', `/v1/hosts/${HOST}/drain`);
      expect(drained.status).toBe(200);
      expect(drained.body.drain).toEqual({
        graceSeconds: 300,
        by: INSTALLER_SUBJECT,
        since: NOW_S,
      });
      const bad = await call('PUT', `/v1/hosts/${HOST}/drain`, { graceSeconds: 3601 });
      expect([bad.status, bad.body.error]).toEqual([400, 'invalid_request']);
      // Drained by an API-granted admin, undrained by the installer (a settings admin).
      await delDrain(d);
      await putDrain(d, { reason: 'reboot' }, granted);
      const cleared = await call('DELETE', `/v1/hosts/${HOST}/drain`);
      expect(cleared.status).toBe(200);
      expect(cleared.body.drain).toBeNull();
      expect(d.hostLimits!.drain(HOST)).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it('GET /v1/hosts lists a drain left on a host that is neither configured nor reporting', async () => {
    const d = setup();
    await putDrain(d, {});
    const gone = makeDeps({
      ...d,
      config: { ...d.config, templateHosts: [{ id: 'kvm-2', token: 'f'.repeat(64) }] },
    });
    const hosts = await list(gone);
    expect(hosts.map((h) => [h.id, h.configured, h.reportedAt, h.drain?.graceSeconds])).toEqual([
      [HOST, false, null, 300],
      ['kvm-2', true, null, undefined],
    ]);
  });

  it('fails the start on a malformed drain in hosts.json, naming the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-host-limits-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const good = { graceSeconds: 300, by: 'github:1', since: 1 };
    for (const drain of [
      { ...good, graceSeconds: 3601 },
      { ...good, graceSeconds: -1 },
      { graceSeconds: 300, since: 1 },
      { graceSeconds: 300, by: 'github:1' },
      { ...good, since: -1 },
      { ...good, since: 1.5 },
      { ...good, reason: 7 },
      { ...good, reason: '' },
      { ...good, extra: 1 },
      'yes',
    ]) {
      writeFileSync(join(dir, 'hosts.json'), JSON.stringify({ hosts: { [HOST]: { drain } } }));
      expect(() => new HostLimitsStore({ dir, provenance }), JSON.stringify(drain)).toThrow(
        /hosts\.json is invalid/,
      );
    }
    writeFileSync(join(dir, 'hosts.json'), JSON.stringify({ hosts: { [HOST]: { drain: good } } }));
    expect(new HostLimitsStore({ dir, provenance }).drain(HOST)).toEqual(good);
  });
});

describe('the move requests in hosts.json (plan 5 D7)', () => {
  const B = `sha256:${'a'.repeat(64)}`;
  const store = () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-host-moves-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    return { dir, provenance, s: new HostLimitsStore({ dir, provenance }) };
  };

  it('stores a request for an ownership, keeps its since on an edit of that ownership, renews it for another, and records each change', async () => {
    const { dir, provenance, s } = store();
    const a = await s.changeMove(B, { graceSeconds: 60, host: 'kvm-1', epoch: 2 }, 'github:1', 100);
    expect(a.move).toEqual({
      graceSeconds: 60,
      host: 'kvm-1',
      epoch: 2,
      by: 'github:1',
      since: 100,
    });
    // The same request again writes nothing.
    expect(
      (await s.changeMove(B, { graceSeconds: 60, host: 'kvm-1', epoch: 2 }, 'github:1', 150))
        .record,
    ).toBeNull();
    const b = await s.changeMove(
      B,
      { graceSeconds: 5, to: 'kvm-2', host: 'kvm-1', epoch: 2 },
      'github:2',
      200,
    );
    expect(b.move).toMatchObject({ graceSeconds: 5, to: 'kvm-2', by: 'github:2', since: 100 });
    const c = await s.changeMove(B, { graceSeconds: 5, host: 'kvm-2', epoch: 3 }, 'github:2', 300);
    expect(c.move).toMatchObject({ host: 'kvm-2', epoch: 3, since: 300 });
    // Read back by a new process; a clear empties the key.
    expect(new HostLimitsStore({ dir, provenance }).allMoves()).toEqual([[B, c.move]]);
    await s.changeMove(B, undefined, 'control-plane', 400);
    expect(JSON.parse(readFileSync(join(dir, 'hosts.json'), 'utf8'))).toEqual({ hosts: {} });
    const chain = await provenance.chain('hosts');
    expect(chain.map((r) => (r.body as Body).move)).toEqual([
      { graceSeconds: 60, host: 'kvm-1', epoch: 2 },
      { graceSeconds: 5, to: 'kvm-2', host: 'kvm-1', epoch: 2 },
      { graceSeconds: 5, host: 'kvm-2', epoch: 3 },
      null,
    ]);
  });

  it('fails the start on a malformed request', () => {
    const { dir, provenance } = store();
    writeFileSync(
      join(dir, 'hosts.json'),
      JSON.stringify({
        hosts: {},
        moves: { [B]: { graceSeconds: 9999, host: 'kvm-1', epoch: 0, by: 'a', since: 1 } },
      }),
    );
    expect(() => new HostLimitsStore({ dir, provenance })).toThrow(/hosts\.json is invalid/);
  });

  it('a drain change keeps the moves', async () => {
    const { s } = store();
    await s.changeMove(B, { graceSeconds: 60, host: 'kvm-1', epoch: 2 }, 'github:1', 100);
    await s.changeDrain('kvm-1', { graceSeconds: 30 }, 'github:1', 110);
    await s.changeDrain('kvm-1', undefined, 'github:1', 120);
    expect(s.allMoves().map(([id]) => id)).toEqual([B]);
  });
});
