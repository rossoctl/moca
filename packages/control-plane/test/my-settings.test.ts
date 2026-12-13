import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { configFromEnv } from '../src/main.js';
import { HostRegistry } from '../src/host-handlers.js';
import {
  MY_SETTINGS_ENV_NAMES,
  MY_SETTINGS_SCHEMA,
  mySettingsEnvSet,
  type MySetting,
  type MySettingsView,
} from '../src/my-settings.js';
import { ProvenanceStore } from '../src/provenance.js';
import { buildHandler } from '../src/server.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, policyDigest, type Policy } from '../src/template-policy.js';
import { admin, alice, bob, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// "My settings" (template lifecycle spec §6.2.1): GET /v1/me/settings answers what applies to the
// caller, and only to the caller.

/** Another subject's override, with values no default or other entry has, so a leak is visible. */
const OTHER = 'github:5555';
const OTHER_QUOTA = {
  templates: 7777,
  buildsQueued: 7776,
  active: 7775,
  owned: 7774,
  memoryMib: 7773,
};
const ALICE_QUOTA = { templates: 5, buildsQueued: 2, active: 1, memoryMib: 4096 };

let seq = 0;
async function setup(
  over: {
    sandbox?: Partial<NonNullable<TestDeps['config']['sandbox']>>;
    policy?: Partial<Policy>;
    templateHosts?: TestDeps['config']['templateHosts'];
  } = {},
): Promise<TestDeps> {
  const dir = mkdtempSync(join(tmpdir(), 'cp-mysettings-'));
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
    policy: new FilePolicyStore({ dir, provenance }),
    config: {
      routeProfile: 'sandbox',
      sandbox: { ...base, ...over.sandbox },
      ...(over.templateHosts ? { templateHosts: over.templateHosts } : {}),
    },
  });
  await d.policy!.set(
    {
      ...DEFAULT_POLICY,
      quotaBySubject: { [alice.sub]: ALICE_QUOTA, [OTHER]: OTHER_QUOTA },
      ...over.policy,
    },
    admin.sub,
  );
  return d;
}

const read = async (d: TestDeps, principal = alice) =>
  (await HANDLERS.getMySettings!(ctx({ principal }), d)).body as MySettingsView;
const entry = (v: MySettingsView, key: string): MySetting | undefined =>
  v.settings.find((s) => s.key === key);

describe('GET /v1/me/settings (§6.2.1)', () => {
  it("answers the caller's own quota, from its override, with who may change it", async () => {
    const d = await setup();
    const v = await read(d);
    expect(v.schema).toBe(MY_SETTINGS_SCHEMA);
    expect(v.subject).toBe(alice.sub);
    expect(entry(v, 'quota.templates')).toEqual({
      key: 'quota.templates',
      scope: 'user',
      value: { limit: 5, used: 0 },
      source: 'policy:quotaBySubject',
      writeRole: 'admin',
      writer: `mocactl sbx templates quota ${alice.sub} --templates N (an admin)`,
    });
    expect(entry(v, 'quota.buildsQueued')?.value).toEqual({ limit: 2, used: 0 });
    expect(entry(v, 'quota.active')?.value).toEqual({ limit: 1, used: 0 });
    // Her override leaves owned to the default.
    expect(entry(v, 'quota.owned')).toMatchObject({
      value: { limit: DEFAULT_POLICY.quota.owned, used: 0 },
      source: 'policy:quota',
    });
    expect(entry(v, 'quota.memoryMib')).toMatchObject({
      value: { limitMib: 4096, usedMib: 0, source: 'subject', charged: [] },
      source: 'policy:quotaBySubject',
      writeRole: 'admin',
    });
    const { policy, record } = await d.policy!.current();
    expect(v.policy).toEqual({ digest: policyDigest(policy), record });
    // The admin read's entry shape, without `set`: every entry carries its value.
    for (const e of v.settings)
      expect(Object.keys(e).sort(), e.key).toEqual([
        'key',
        'scope',
        'source',
        'value',
        'writeRole',
        'writer',
      ]);
  });

  it("never answers another subject's override, nor quotaBySubject", async () => {
    const d = await setup();
    for (const principal of [alice, bob]) {
      const v = await read(d, principal);
      const json = JSON.stringify(v);
      expect(json).not.toContain(OTHER);
      // The values alone, not the whole answer: `policy.record` is a hex string, and this test
      // policy's (`sha256:f7776bf7…`) contains a quota's digits by chance.
      const settings = JSON.stringify(v.settings);
      for (const n of Object.values(OTHER_QUOTA)) expect(settings).not.toContain(String(n));
      // No key of that name anywhere (a source string may say `policy:quotaBySubject`).
      expect(json).not.toContain('"quotaBySubject"');
      // Every subject named is the caller's own.
      for (const m of json.matchAll(/github:\d+/g)) expect(m[0]).toBe(principal.sub);
    }
    // Bob has no override: the default, and nothing of Alice's either.
    const b = await read(d, bob);
    expect(entry(b, 'quota.templates')).toMatchObject({
      value: { limit: DEFAULT_POLICY.quota.templates, used: 0 },
      source: 'policy:quota',
    });
    expect(entry(b, 'quota.memoryMib')).toMatchObject({ value: null, source: 'none' });
    expect(JSON.stringify(b)).not.toContain(alice.sub);
  });

  it('agrees with GET /v1/quota', async () => {
    const d = await setup();
    await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 'default' } }), d);
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Record<
      string,
      unknown
    >;
    const v = await read(d);
    for (const k of ['templates', 'buildsQueued', 'active', 'owned'])
      expect(entry(v, `quota.${k}`)?.value, k).toEqual(q[k]);
    expect(entry(v, 'quota.memoryMib')?.value).toEqual(q.memory);
    // The cap a create enforces, and the deployment's ceiling: the same with no quota `sandboxes`.
    expect(q.sandboxes).toEqual({ limit: 3, used: 1, source: 'settings' });
    expect(entry(v, 'quota.sandboxes')?.value).toEqual({ limit: 3, used: 1 });
    expect(entry(v, 'sandbox.maxPerSubject')?.value).toEqual({ limit: 3, used: 1 });
  });

  it('answers the sandbox limits a create is checked against, as the create enforces them', async () => {
    const d = await setup({
      sandbox: {
        idleCeilingS: 600,
        cacheDropCeilingS: 300,
        maxLifetimeS: 10 * 86_400,
        maxConcurrentCreates: 4,
        modesAllowed: new Set(['per-exec', 'lease', 'lease+processes'] as const),
      },
    });
    const v = await read(d);
    const sandbox = Object.fromEntries(
      v.settings.filter((s) => s.scope === 'deployment').map((s) => [s.key, s.value]),
    );
    expect(sandbox).toEqual({
      'sandbox.modesAllowed': ['per-exec', 'lease', 'lease+processes'],
      'sandbox.idleCeilingS': 600,
      'sandbox.cacheDropCeilingS': 300,
      'sandbox.lifetimeS': 7 * 86_400,
      'sandbox.maxLifetimeS': 10 * 86_400,
      'sandbox.maxPerSubject': { limit: 3, used: 0 },
      'sandbox.maxConcurrentCreates': 4,
      'egress.credentials': false,
      'egress.byHost': {},
    });
    expect(entry(v, 'sandbox.idleCeilingS')).toMatchObject({
      source: 'env:SH_SANDBOX_IDLE_CEILING_S',
      writeRole: 'operator',
      writer: 'set by your operator (deploy/sbx/setup.sh SBX_IDLE_CEILING_S)',
    });
    // The ceiling read is the one a create is refused at, in the same number.
    await expect(
      HANDLERS.createSandbox!(
        ctx({ principal: alice, body: { template: 'default', mode: 'lease', idleTimeoutS: 601 } }),
        d,
      ),
    ).rejects.toMatchObject({ message: 'idleTimeoutS must be an integer from 30 to 600' });
  });

  it('answers the stored policy: maintenance, image sources, and each profile with its rules', async () => {
    // A profile beyond the defaults, an X15 profile with no exact size, and named repositories.
    const policy: Partial<Policy> = {
      maintenance: true,
      profiles: {
        ...DEFAULT_POLICY.profiles,
        'team-gpu': {
          requires: ['X1', 'X15'],
          requireOfflineGate: false,
          envelope: { maxGuestMb: 8192, maxVcpus: 4, maxWorkspaceMb: 16_384 },
        },
      },
      allowedRegistries: ['<default>', 'quay.io'],
      allowedRepositories: { 'quay.io': ['team/*'] },
    };
    const d = await setup({ policy });
    const v = await read(d);
    expect(entry(v, 'policy.maintenance')).toEqual({
      key: 'policy.maintenance',
      scope: 'policy',
      value: true,
      source: 'policy:maintenance',
      writeRole: 'admin',
      writer: 'set by your admin (PUT /v1/policy)',
    });
    expect(entry(v, 'policy.defaultProfile')?.value).toBe('base');
    expect(entry(v, 'policy.allowedRegistries')).toMatchObject({
      value: ['<default>', 'quay.io'],
      writer: 'set by your admin (PUT /v1/policy; adding one needs a settings admin)',
    });
    expect(entry(v, 'policy.allowedRepositories')?.value).toEqual({ 'quay.io': ['team/*'] });
    const profiles = v.settings
      .filter((s) => s.key.startsWith('policy.profiles.'))
      .map((s) => s.key);
    expect(profiles).toEqual(
      [...Object.keys(DEFAULT_POLICY.profiles), 'team-gpu']
        .sort()
        .map((n) => `policy.profiles.${n}`),
    );
    expect(entry(v, 'policy.profiles.team-gpu')?.value).toEqual({
      default: false,
      requires: ['X1', 'X15'],
      envelope: { maxGuestMb: 8192, maxVcpus: 4, maxWorkspaceMb: 16_384 },
      // X15 checks an exact size only where the envelope pins one: here none, so X15 fails.
      exactSizeChecked: false,
      selfAttest: false,
      selfAttestEgress: false,
      requireOfflineGate: false,
    });
    expect(entry(v, 'policy.profiles.benchmark')?.value).toMatchObject({
      default: false,
      envelope: { exact: { guestMb: 4096, vcpus: 2 } },
      exactSizeChecked: true,
      requireOfflineGate: true,
    });
    // base is the default here, and requires no rule.
    expect(entry(v, 'policy.profiles.base')?.value).toMatchObject({ default: true, requires: [] });
    expect(entry(v, 'policy.profiles.general-self')?.value).toMatchObject({
      selfAttest: true,
      selfAttestEgress: true,
    });
  });

  it('answers per reporting host only whether it runs an egress proxy, never its workers or bearer', async () => {
    const egressToken = 'f'.repeat(64);
    const d = await setup({
      sandbox: {
        egress: {
          // kvm-a is also a template host; `kvm` (setup.sh's default id) is an egress host only.
          hosts: [
            { id: 'kvm-a', workers: ['sbx_egress_only'], token: egressToken },
            { id: 'kvm', workers: ['sbx_default'], token: 'c'.repeat(64) },
          ],
          ttlSeconds: 60,
        },
      },
      // kvm-silent is configured but never reports.
      templateHosts: [
        { id: 'kvm-a', token: 'a'.repeat(64) },
        { id: 'kvm-b', token: 'b'.repeat(64) },
        { id: 'kvm-silent', token: 'd'.repeat(64) },
      ],
    });
    d.hosts = new HostRegistry();
    for (const host of ['kvm-a', 'kvm-b'])
      await HANDLERS.hostInventory!(
        {
          ...ctx({
            params: { host },
            body: { holds: [], limits: { activeLimit: 4, idleLimitSeconds: 3600 } },
          }),
          host,
        } as ReturnType<typeof ctx>,
        d,
      );
    const v = await read(d);
    expect(entry(v, 'egress.credentials')?.value).toBe(true);
    expect(entry(v, 'egress.byHost')?.value).toEqual({ 'kvm-a': true, 'kvm-b': false });
    // The same hosts `sbx hosts` lists (GET /v1/templates' hosts block): no id it does not show.
    const listed = (
      (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as {
        hosts: { id: string }[];
      }
    ).hosts.map((h) => h.id);
    expect(Object.keys(entry(v, 'egress.byHost')!.value as object).sort()).toEqual(listed.sort());
    const json = JSON.stringify(v);
    expect(json).not.toContain('kvm-silent');
    expect(json).not.toContain('"kvm"');
    for (const secret of [
      egressToken,
      'a'.repeat(64),
      'b'.repeat(64),
      'c'.repeat(64),
      'sbx_egress_only',
    ])
      expect(json).not.toContain(secret);
    // Once kvm-a's report is stale, it is left out here as it is from the hosts block.
    d.hosts.get('kvm-a')!.at -= 400;
    expect(entry(await read(d), 'egress.byHost')?.value).toEqual({ 'kvm-b': false });
  });

  it('answers the sandbox limits alone on a deployment that stores no templates', async () => {
    const d = makeDeps({ config: { routeProfile: 'sandbox' } });
    const v = await read(d);
    expect(v.policy).toBeNull();
    expect(v.settings.every((s) => s.scope === 'deployment')).toBe(true);
    expect(entry(v, 'sandbox.maxPerSubject')?.value).toEqual({ limit: 3, used: 0 });
  });

  it('refuses a call with no login, and a subject not enrolled on the sandbox profile', async () => {
    const d = await setup();
    expect(await codeOf(() => HANDLERS.getMySettings!(ctx({}), d))).toBe('token_required');
    const outsider = { ...alice, sub: 'github:42', tenant: 'github:42' };
    expect(await codeOf(() => HANDLERS.getMySettings!(ctx({ principal: outsider }), d))).toBe(
      'not_enrolled',
    );
    // On harness, any login reads it, as GET /v1/quota; none is still refused.
    const h = makeDeps({ config: { routeProfile: 'harness', sandbox: undefined } });
    expect(await codeOf(() => HANDLERS.getMySettings!(ctx({}), h))).toBe('token_required');
    const hv = await read(h, outsider);
    expect(hv).toEqual({
      schema: MY_SETTINGS_SCHEMA,
      subject: outsider.sub,
      policy: null,
      settings: [],
    });
  });
});

describe('GET /v1/me/settings over HTTP', () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  it('answers 401 without a token, and does not shadow GET /v1/me', async () => {
    const d = await setup();
    const server = createServer(buildHandler(d));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${url}/v1/me/settings`);
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toContain(OTHER);
    expect((await fetch(`${url}/v1/me`)).status).toBe(401);
  });
});

describe('GET /v1/me/settings: env or default (§6.2.1)', () => {
  const KEY = generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();
  const bootEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
    SH_ROUTE_PROFILE: 'sandbox',
    SH_SESSION_TOKEN_PRIVATE_KEY: KEY,
    SH_GITHUB_CLIENT_ID: 'Iv1.test',
    SH_ALLOWED_SUBJECTS: 'github:1',
    SH_SANDBOX_TEMPLATES: JSON.stringify([
      { id: 'default', worker: 'sbx_default', description: 'd', tools: [] },
    ]),
    SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
    ...over,
  });
  const user = { ...alice, sub: 'github:1', tenant: 'github:1' };

  it('says env:<KEY> for a variable set at boot, and default for one left unset', async () => {
    // Set: the idle ceiling. Empty counts as unset, as configFromEnv reads it.
    const config = configFromEnv(
      bootEnv({ SH_SANDBOX_IDLE_CEILING_S: '600', SH_SANDBOX_MAX_PER_SUBJECT: '' }),
    );
    // settingsEnv also carries the admin settings read's names (settings.ts): only this read's.
    expect(config.settingsEnv?.filter((n) => MY_SETTINGS_ENV_NAMES.includes(n))).toEqual([
      'SH_SANDBOX_IDLE_CEILING_S',
    ]);
    const v = await read(makeDeps({ config }), user);
    expect(entry(v, 'sandbox.idleCeilingS')).toMatchObject({
      value: 600,
      source: 'env:SH_SANDBOX_IDLE_CEILING_S',
    });
    // Unset: the built-in default applies, and the entry says so rather than naming a variable.
    expect(entry(v, 'sandbox.maxPerSubject')).toMatchObject({
      value: { limit: 3, used: 0 },
      source: 'default',
    });
    for (const key of [
      'sandbox.modesAllowed',
      'sandbox.cacheDropCeilingS',
      'sandbox.lifetimeS',
      'sandbox.maxLifetimeS',
      'sandbox.maxConcurrentCreates',
      'egress.credentials',
      'egress.byHost',
    ])
      expect(entry(v, key)?.source, key).toBe('default');
    // The writer still names the setup.sh input that would set it.
    expect(entry(v, 'sandbox.maxPerSubject')?.writer).toBe(
      'set by your operator (deploy/sbx/setup.sh SBX_MAX_PER_SUBJECT)',
    );
  });

  it('takes settingsEnv from the variable of every deployment entry', async () => {
    // Every name in MY_SETTINGS_ENV_NAMES set at boot: an entry whose variable the list lacked
    // would say `default` here, as it would for an operator who set it.
    const config = { ...configFromEnv(bootEnv()), settingsEnv: [...MY_SETTINGS_ENV_NAMES] };
    const v = await read(makeDeps({ config }), user);
    const deployment = v.settings.filter((s) => s.scope === 'deployment');
    expect(deployment.length).toBeGreaterThan(0);
    for (const s of deployment) {
      expect(s.source, s.key).toMatch(/^env:/);
      expect(MY_SETTINGS_ENV_NAMES, s.key).toContain(s.source.slice('env:'.length));
    }
  });

  it('takes the names only, never a value', () => {
    expect(
      mySettingsEnvSet({
        SH_SANDBOX_MODES_ALLOWED: 'per-exec,lease',
        SH_SANDBOX_LIFETIME_SECONDS: '',
      }),
    ).toEqual(['SH_SANDBOX_MODES_ALLOWED']);
    expect(mySettingsEnvSet({})).toEqual([]);
  });
});
