import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHandler, isLoopbackPeer, startControlPlane } from '../src/server.js';
import { templateCatalogFromEnv } from '../src/main.js';
import { DEFAULT_POLICY, type Policy } from '../src/template-policy.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { makeDeps, type TestDeps } from './helpers/deps.js';

/**
 * The deploy-time policy bearer (SH_POLICY_TOKEN, server.ts authorize()'s 'admin' branch on a
 * route with policyBearer; #1133): what
 * deploy/sbx/setup.sh's SBX_TEMPLATE_POLICY_FILE writes the template policy with, so a deployment
 * can set (and widen) its policy with no login while its identity provider is down. Driven through
 * the real HTTP server, because authorize() is the piece under test.
 */
const TOKEN = 'policy-token-0123456789abcdef0123456789abcdef'; // notsecret
const INSTALLER = 'installer-token-0123456789abcdef0123456789abcdef'; // notsecret
const ENV_ADMIN = 'github:1';

let server: http.Server | undefined;
let base: string;
let policy: FilePolicyStore;
let d: TestDeps;

function request(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...extra };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = http.request(new URL(path, base), { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/**
 * A sandbox-profile control plane with its stores opened as main.ts opens them
 * (templateCatalogFromEnv): a members store whose settings admin is ENV_ADMIN alone, plus the
 * synthetic subjects of the bearers configured.
 */
async function start(over: { policyToken?: string; installerToken?: string }): Promise<void> {
  server?.close();
  const dir = mkdtempSync(join(tmpdir(), 'cp-policy-writer-'));
  const config = makeDeps({ config: { routeProfile: 'sandbox', ...over } }).config;
  const stores = templateCatalogFromEnv(
    { SH_PROVENANCE_DIR: dir, SH_ADMIN_SUBJECTS: ENV_ADMIN },
    config,
  );
  policy = stores.policy as FilePolicyStore;
  d = makeDeps({
    provenance: stores.provenance,
    policy: stores.policy,
    members: stores.members,
    config: { routeProfile: 'sandbox', ...over },
  });
  server = startControlPlane(d, 0, '127.0.0.1');
  await new Promise<void>((r) => server!.once('listening', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** The default policy, widened: one more trusted gate record and one more registry. */
const wider = (p: Policy): Policy => ({
  ...p,
  trustedGateRecords: [...p.trustedGateRecords, `sha256:${'c'.repeat(64)}`],
  allowedRegistries: [...p.allowedRegistries, 'registry.example.invalid'],
});

beforeEach(() => start({ policyToken: TOKEN, installerToken: INSTALLER }));

afterEach(() => {
  server?.close();
  server = undefined;
});

describe('the deploy-time policy bearer (SH_POLICY_TOKEN)', () => {
  it('reads the policy and its digest', async () => {
    const res = await request('GET', '/v1/policy', TOKEN);
    expect(res.status).toBe(200);
    const v = JSON.parse(res.body) as { policy: Policy; digest: string };
    expect(v.policy).toEqual(DEFAULT_POLICY);
    expect(v.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('widens the policy as a settings admin would, as a compare-and-set', async () => {
    const read = JSON.parse((await request('GET', '/v1/policy', TOKEN)).body) as {
      policy: Policy;
      digest: string;
    };
    const next = wider(read.policy);
    const res = await request('PUT', `/v1/policy?expect=${read.digest}`, TOKEN, next);
    expect(res.status).toBe(200);
    const w = JSON.parse(res.body) as { policy: Policy; digest: string; record: string };
    expect(w.policy).toEqual(next);
    expect(w.digest).not.toBe(read.digest);
    expect((await policy.current()).policy).toEqual(next);
    // A stale expect is still refused, nothing written: the same validated path as an admin's.
    const again = await request('PUT', `/v1/policy?expect=${read.digest}`, TOKEN, read.policy);
    expect(again.status).toBe(409);
    expect(again.body).toContain('policy_changed');
    expect((await policy.current()).policy).toEqual(next);
  });

  it("takes the write's dry run (#1206): the write's verdict, nothing stored", async () => {
    const read = JSON.parse((await request('GET', '/v1/policy', TOKEN)).body) as {
      policy: Policy;
      digest: string;
    };
    const next = wider(read.policy);
    const res = await request('POST', `/v1/policy/dry-run?expect=${read.digest}`, TOKEN, next);
    expect(res.status).toBe(200);
    const v = JSON.parse(res.body) as { dryRun: boolean; policy: Policy; digest: string };
    expect(v.dryRun).toBe(true);
    expect(v.policy).toEqual(next);
    expect(v.digest).not.toBe(read.digest);
    expect((await policy.current()).policy).toEqual(DEFAULT_POLICY);
    // The write's own refusals, still nothing stored.
    const bad = await request('POST', '/v1/policy/dry-run', TOKEN, {
      schema: 'nope',
      profiles: {},
    });
    expect(bad.status).toBe(400);
    expect((await policy.current()).policy).toEqual(DEFAULT_POLICY);
  });

  it("refuses an invalid policy with the control plane's own validation, nothing written", async () => {
    const res = await request('PUT', '/v1/policy', TOKEN, { schema: 'nope', profiles: {} });
    expect(res.status).toBe(400);
    expect(res.body).toContain('invalid_request');
    expect((await policy.current()).policy).toEqual(DEFAULT_POLICY);
  });

  it("is refused on every other 'admin' route, the quota routes included, and on the rest", async () => {
    // The quota and members routes share the policy routes' 'admin' flavor; the policy bearer is
    // compared only where route.policyBearer is set, so here it is just an invalid API token.
    expect((await request('GET', '/v1/quota', TOKEN)).status).toBe(401);
    expect((await request('PUT', '/v1/quota/default', TOKEN, { templates: 1 })).status).toBe(401);
    expect((await request('GET', '/v1/subjects', TOKEN)).status).toBe(401);
    expect((await request('PUT', `/v1/subjects/${ENV_ADMIN}`, TOKEN, {})).status).toBe(401);
    expect((await request('PUT', `/v1/subjects/${ENV_ADMIN}/roles/admin`, TOKEN, {})).status).toBe(
      401,
    );
    expect((await request('GET', '/v1/admin/settings', TOKEN)).status).toBe(401);
    expect((await request('GET', '/v1/templates', TOKEN)).status).toBe(401);
    // The same quota routes admit the installer's bearer (#1295): the handler answers it, not
    // authorize(), so the 401s above are the policy bearer's refusal, not an unmounted route.
    expect((await request('GET', '/v1/quota', INSTALLER)).status).not.toBe(401);
    expect(
      (await request('PUT', '/v1/quota/default', INSTALLER, { templates: 1 })).status,
    ).not.toBe(401);
  });

  it("leaves the installer's bearer on the policy routes as main has it (#1295)", async () => {
    const read = await request('GET', '/v1/policy', INSTALLER);
    expect(read.status).toBe(200);
    const { policy: p, digest } = JSON.parse(read.body) as { policy: Policy; digest: string };
    const next = wider(p);
    const res = await request('PUT', `/v1/policy?expect=${digest}`, INSTALLER, next);
    expect(res.status).toBe(200);
    expect((await policy.current()).policy).toEqual(next);
  });

  it('refuses a wrong or missing bearer', async () => {
    expect(
      (await request('GET', '/v1/policy', 'policy-token-wrong-wrong-wrong-wrong')).status,
    ).toBe(401);
    expect((await request('GET', '/v1/policy')).status).toBe(401);
  });

  it('is admitted from loopback only: a network peer is refused, whatever X-Forwarded-For says', async () => {
    // The same handler behind a server whose every socket reports a network peer, as a request
    // through the Route or from another pod would arrive. A client-written X-Forwarded-For naming
    // loopback changes nothing: the socket decides.
    server?.close();
    server = http.createServer((req, res) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '192.0.2.7',
        configurable: true,
      });
      buildHandler(d)(req, res);
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server!.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const xff = { 'x-forwarded-for': '127.0.0.1' };
    expect((await request('GET', '/v1/policy', TOKEN, undefined, xff)).status).toBe(401);
    expect((await request('PUT', '/v1/policy', TOKEN, wider(DEFAULT_POLICY), xff)).status).toBe(
      401,
    );
    expect(
      (await request('POST', '/v1/policy/dry-run', TOKEN, wider(DEFAULT_POLICY), xff)).status,
    ).toBe(401);
    expect((await policy.current()).policy).toEqual(DEFAULT_POLICY);
    // The loopback rule is the policy bearer's alone: the installer's still reads from there.
    expect((await request('GET', '/v1/policy', INSTALLER)).status).toBe(200);
  });

  it('counts 127.0.0.1, ::1 and ::ffff:127.0.0.1 as loopback, and nothing else', () => {
    for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1'])
      expect(isLoopbackPeer(a), a).toBe(true);
    for (const a of [undefined, '', '192.0.2.7', '10.0.0.1', '::ffff:10.0.0.1', '2001:db8::1'])
      expect(isLoopbackPeer(a), String(a)).toBe(false);
  });

  it('matches nothing when no token is configured (fail-closed)', async () => {
    await start({});
    expect((await request('GET', '/v1/policy', TOKEN)).status).toBe(401);
    expect((await request('PUT', '/v1/policy', TOKEN, wider(DEFAULT_POLICY))).status).toBe(401);
    expect((await policy.current()).policy).toEqual(DEFAULT_POLICY);
  });
});
