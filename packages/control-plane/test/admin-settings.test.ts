import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry, type HostState } from '../src/host-handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import type { RuntimeRead } from '../src/runtime-read.js';
import {
  PUBLIC_SETTINGS,
  SETTINGS,
  SETTINGS_ENV_NAMES,
  effectiveSettings,
  redisUrlHasCredential,
  settingsEnvSet,
  type SettingEntry,
} from '../src/settings.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { admin, alice, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// Effective settings spec: GET /v1/admin/settings, an admin's read of the settings this control
// plane runs with. The secret values below are planted so that the body can be searched for them.
const JANITOR = 'planted-janitor-'.padEnd(40, 'j'); // notsecret
const CA = '-----BEGIN CERTIFICATE-----\nPLANTEDCAPEMBODY\n-----END CERTIFICATE-----\n';
const HOST_TOKEN = 'a1'.repeat(32); // notsecret
const SILENT_TOKEN = 'c3'.repeat(32); // notsecret
const EGRESS_TOKEN = 'b2'.repeat(32); // notsecret
const RELAY_TOKEN = 'planted-relay-'.padEnd(40, 'r'); // notsecret
const PLANTED = [JANITOR, 'PLANTEDCAPEMBODY', HOST_TOKEN, SILENT_TOKEN, EGRESS_TOKEN, RELAY_TOKEN];

type Body = {
  schema: string;
  version?: string | null;
  policy: { digest: string; record: string } | null;
  settings: SettingEntry[];
  runtime?: RuntimeRead;
};

function setup(opts: { store?: boolean; secrets?: boolean; version?: string } = {}): TestDeps {
  const { store = true, secrets = true, version } = opts;
  const dir = mkdtempSync(join(tmpdir(), 'cp-settings-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const base = makeDeps();
  return makeDeps({
    ...(store
      ? {
          provenance,
          templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
          policy: new FilePolicyStore({ dir, provenance }),
        }
      : {}),
    hosts: new HostRegistry(),
    config: {
      routeProfile: 'sandbox',
      ...(version !== undefined ? { version } : {}),
      settingsEnv: ['SH_SANDBOX_IDLE_CEILING_S', 'SH_ALLOWED_SUBJECTS', 'SH_TEMPLATE_HOSTS'],
      workerTokens: true,
      templateHosts: [
        { id: 'kvm-1', token: HOST_TOKEN },
        { id: 'kvm-2', token: SILENT_TOKEN },
      ],
      ...(secrets
        ? { relayRelease: { url: 'http://relay-control.example.invalid:9091', token: RELAY_TOKEN } }
        : {}),
      sandbox: {
        ...base.config.sandbox!,
        idleCeilingS: 900,
        ...(secrets
          ? {
              janitorToken: JANITOR,
              execCa: CA,
              egress: {
                hosts: [{ id: 'kvm-1', workers: ['sbx_default'], token: EGRESS_TOKEN }],
                ttlSeconds: 60,
              },
            }
          : {}),
      },
    },
  });
}

const read = async (d: TestDeps, principal = admin) =>
  (await HANDLERS.getAdminSettings!(ctx({ principal }), d)).body as Body;
const entry = (b: Body, key: string) => b.settings.find((s) => s.key === key);

/** An inventory from `host`, as its agent sends one; `limits` adds to (or replaces) its limits. */
const inventory = (d: TestDeps, host: string, limits: Record<string, unknown> = {}) =>
  HANDLERS.hostInventory!(
    {
      ...ctx({
        params: { host },
        body: {
          holds: [],
          limits: {
            activeLimit: 4,
            idleLimitSeconds: 3600,
            buildConcurrency: 1,
            diskFreeGb: 200,
            diskFloorGb: 60,
            agentInstall: true,
            ...limits,
          },
        },
      }),
      host,
    } as ReturnType<typeof ctx> & { host: string },
    d,
  );

describe('GET /v1/admin/settings (effective settings spec)', () => {
  it('leaves a retired declared template out of sandbox.templates (plan 5 Task 12, review N5)', async () => {
    const d = setup();
    d.config.sandbox!.templates = [
      ...d.config.sandbox!.templates,
      { id: 'default-w2', worker: 'sbx_default_w2', description: '', tools: [], retired: true },
    ];
    expect(entry(await read(d), 'sandbox.templates')?.value).toEqual(['default', 'node22']);
  });

  it('answers an admin the settings, each with its source and writer', async () => {
    const d = setup();
    const b = await read(d);
    expect(b.schema).toBe('moca-settings/1');
    expect(entry(b, 'sandbox.idleCeilingS')).toEqual({
      key: 'sandbox.idleCeilingS',
      scope: 'deployment',
      value: 900,
      source: 'env:SH_SANDBOX_IDLE_CEILING_S',
      writeRole: 'operator',
      writer:
        "deploy/sbx/setup.sh re-run (SBX_IDLE_CEILING_S; also the workers' SH_LEASE_IDLE_CEILING_S)",
    });
    // Not among the variables set at boot: the control plane's default.
    expect(entry(b, 'sandbox.maxPerSubject')).toMatchObject({ value: 3, source: 'default' });
    expect(entry(b, 'sandbox.modesAllowed')?.value).toEqual(['per-exec', 'lease']);
    expect(entry(b, 'sandbox.templates')?.value).toEqual(['default', 'node22']);
    expect(entry(b, 'templates.store')?.value).toBe(true);
    expect(entry(b, 'templates.autoInstall')?.value).toBe(true);
    expect(entry(b, 'templates.hosts')?.value).toEqual(['kvm-1', 'kvm-2']);
    expect(entry(b, 'egress.hosts')?.value).toEqual(['kvm-1']);
    expect(entry(b, 'relay.releaseControlUrl')?.value).toBe(
      'http://relay-control.example.invalid:9091',
    );
    // The policy, with the digest and record GET /v1/policy answers.
    const pol = (await HANDLERS.getPolicy!(ctx({ principal: admin }), d)).body as {
      digest: string;
      record: string;
    };
    expect(b.policy).toEqual({ digest: pol.digest, record: pol.record });
    expect(entry(b, 'policy.defaultProfile')).toMatchObject({
      scope: 'policy',
      value: 'base',
      source: 'policy:defaultProfile',
      writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    });
    expect(entry(b, 'policy.maintenance')?.value).toBe(false);
    expect(entry(b, 'policy.quota')?.value).toMatchObject({ templates: 100 });
  });

  it('answers a secret as set or unset, and never its value', async () => {
    const b = await read(setup());
    for (const key of [
      'sandbox.janitorToken',
      'sandbox.execCa',
      'relay.releaseToken',
      'templates.hosts.kvm-1.token',
      'templates.hosts.kvm-2.token',
      'egress.hosts.kvm-1.token',
    ]) {
      const e = entry(b, key);
      expect(e, key).toBeDefined();
      expect(e!.set, key).toBe(true);
      expect(e, key).not.toHaveProperty('value');
    }
    expect(entry(b, 'templates.hosts.kvm-1.token')?.source).toBe('env:SH_HOST_TOKEN_KVM_1');
    const json = JSON.stringify(b);
    for (const v of PLANTED) expect(json).not.toContain(v);
  });

  it('answers an unconfigured secret as unset', async () => {
    const b = await read(setup({ secrets: false }));
    expect(entry(b, 'sandbox.janitorToken')).toMatchObject({ set: false, source: 'default' });
    expect(entry(b, 'sandbox.execCa')).toMatchObject({ set: false });
    expect(entry(b, 'relay.releaseToken')).toMatchObject({ set: false });
    expect(entry(b, 'relay.releaseControlUrl')?.value).toBeNull();
    expect(entry(b, 'egress.credentials')?.value).toBe(false);
  });

  it('refuses a non-admin 403, and a caller with no token or not enrolled', async () => {
    const d = setup();
    expect(await codeOf(() => read(d, alice))).toBe('forbidden');
    expect(await codeOf(() => HANDLERS.getAdminSettings!(ctx(), d))).toBe('token_required');
    const stranger = { ...alice, sub: 'github:5555', tenant: 'github:5555' };
    expect(await codeOf(() => read(d, stranger))).toBe('not_enrolled');
  });

  it("answers the control plane's version, the value discovery advertises, null included (#1345)", async () => {
    const discovered = async (d: TestDeps) =>
      ((await HANDLERS.getDiscovery!(ctx(), d)).body as { version: string | null }).version;
    for (const [version, want] of [
      ['0.13.0', '0.13.0'],
      ['main-0123abc', 'main-0123abc'],
      ['dev', 'dev'],
      [undefined, null],
    ] as const) {
      const d = setup(version !== undefined ? { version } : {});
      const b = await read(d);
      expect(b.version, String(version)).toBe(want);
      expect(b.version, String(version)).toBe(await discovered(d));
      // Beside schema and policy, not a setting (runtime, #1332, last).
      expect(Object.keys(b)).toEqual(['schema', 'version', 'policy', 'settings', 'runtime']);
      expect(b.settings.some((s) => s.key.toLowerCase().includes('version'))).toBe(false);
    }
    // The rest of the answer is the same whatever the version (runtime, measured, aside).
    const { version: _a, runtime: _ra, ...rest } = await read(setup({ version: '0.13.0' }));
    const { version: _b, runtime: _rb, ...restDev } = await read(setup({ version: 'dev' }));
    expect(rest).toEqual(restDev);
    // A non-admin is still refused.
    expect(await codeOf(() => read(setup({ version: '0.13.0' }), alice))).toBe('forbidden');
  });

  it('answers no policy without a template store, and the store as off', async () => {
    const b = await read(setup({ store: false }));
    expect(b.policy).toBeNull();
    expect(b.settings.filter((s) => s.scope === 'policy')).toEqual([]);
    expect(entry(b, 'templates.store')?.value).toBe(false);
  });

  it('answers what each host reported, and a configured silent host as never reported', async () => {
    const d = setup();
    await inventory(d, 'kvm-1');
    const b = await read(d);
    expect(entry(b, 'host.kvm-1.agentInstall')).toMatchObject({
      scope: 'host',
      value: true,
      source: 'host-report:kvm-1',
    });
    expect(entry(b, 'host.kvm-1.activeLimit')?.value).toBe(4);
    expect(entry(b, 'host.kvm-1.reportedAt')?.value).toBe(NOW_MS / 1000);
    expect(entry(b, 'host.kvm-1.reportedAt')?.source).toBe('host-report:kvm-1');
    // Never reported: no report to cite, and the source says so.
    expect(entry(b, 'host.kvm-2.reportedAt')).toMatchObject({
      value: null,
      source: 'no-report:kvm-2',
    });
    expect(entry(b, 'host.kvm-2.agentInstall')).toBeUndefined();
  });

  it('answers whether each host takes part in preemption, false unless its agent says true (#1211)', async () => {
    const d = setup();
    // An agent at SBX_AGENT_PREEMPT=0 reports false.
    await inventory(d, 'kvm-1', { preempt: false });
    expect(entry(await read(d), 'host.kvm-1.preempt')).toMatchObject({
      scope: 'host',
      value: false,
      source: 'host-report:kvm-1',
      writer: "the host's host-agent.env (SBX_AGENT_PREEMPT; host-local, not in the bundle)",
    });
    await inventory(d, 'kvm-1', { preempt: true });
    expect(entry(await read(d), 'host.kvm-1.preempt')?.value).toBe(true);
    // An agent older than preemption says nothing: false, as the control plane reads it.
    await inventory(d, 'kvm-1');
    const b = await read(d);
    expect(entry(b, 'host.kvm-1.preempt')?.value).toBe(false);
    expect(entry(b, 'host.kvm-2.preempt')).toBeUndefined();
  });

  it("sources a host row by the registry, not by its value: a reported host's null is host-report", () => {
    const d = setup();
    const host = { at: NOW_MS / 1000 } as unknown as HostState;
    const input = {
      config: d.config,
      stored: false,
      hosts: [['kvm-1', host]] as [string, HostState][],
    };
    const rows = [
      {
        key: 'host.{id}.someField',
        scope: 'host' as const,
        hostReported: true as const,
        writeRole: 'host agent',
        writer: 'w',
        each: () => [
          { id: 'kvm-1', raw: null },
          { id: 'kvm-9', raw: 5 },
        ],
      },
    ];
    const out = effectiveSettings(input, rows, new Set(['host.{id}.someField']));
    expect(out.map((e) => [e.key, e.value, e.source])).toEqual([
      ['host.kvm-1.someField', null, 'host-report:kvm-1'],
      ['host.kvm-9.someField', 5, 'no-report:kvm-9'],
    ]);
  });

  it('leaves the sandbox rows out on a control plane without the sandbox settings', async () => {
    const d = makeDeps({ config: { routeProfile: 'harness', sandbox: undefined } });
    const b = await read(d);
    expect(b.settings.filter((s) => s.key.startsWith('sandbox.'))).toEqual([]);
    expect(entry(b, 'routeProfile')?.value).toBe('harness');
  });
});

describe('the secrets outside the config (effective settings spec §3)', () => {
  // Planted as a deployment's environment would carry them; the read gets only their names (and,
  // for REDIS_URL, whether it carries a credential), as main.ts's configFromEnv takes them.
  const ENV_SECRETS = {
    SH_SESSION_TOKEN_PRIVATE_KEY: 'planted-signing-'.padEnd(40, 's'), // notsecret
    MOCA_GRANT_SIGNING_KEY: 'planted-grant-'.padEnd(40, 'g'), // notsecret
    SH_EXCHANGE_TOKEN: 'planted-exchange-'.padEnd(40, 'x'), // notsecret
    SH_INSTALLER_TOKEN: 'planted-installer-'.padEnd(40, 'i'), // notsecret
    SH_TEST_USER_SECRET: 'planted-testuser-'.padEnd(40, 't'), // notsecret
    SH_OIDC_CLIENT_SECRET: 'planted-oidc-'.padEnd(40, 'o'), // notsecret
    SH_CREDENTIAL_KEK: 'planted-kek-'.padEnd(40, 'k'), // notsecret
    SH_OPERATOR_INFERENCE_TOKEN: 'planted-inference-'.padEnd(40, 'n'), // notsecret
  };
  const REDIS_PASSWORD = 'planted-redis-'.padEnd(30, 'p'); // notsecret
  const REDIS_URL = `redis://default:${REDIS_PASSWORD}@redis.example.invalid:6379`;
  const KEYS: Record<string, string> = {
    SH_SESSION_TOKEN_PRIVATE_KEY: 'auth.sessionSigningKey',
    MOCA_GRANT_SIGNING_KEY: 'auth.grantSigningKey',
    SH_EXCHANGE_TOKEN: 'auth.exchangeToken',
    SH_INSTALLER_TOKEN: 'auth.installerToken',
    SH_TEST_USER_SECRET: 'auth.testUserSecret',
    SH_OIDC_CLIENT_SECRET: 'auth.oidcClientSecret',
    SH_CREDENTIAL_KEK: 'credentials.kek',
    SH_OPERATOR_INFERENCE_TOKEN: 'inference.operatorToken',
  };

  it('answers each as set, from its name, and never its value', async () => {
    const d = setup();
    const env = { ...ENV_SECRETS, REDIS_URL };
    d.config.settingsEnv = [...d.config.settingsEnv!, ...settingsEnvSet(env)];
    d.config.redisCredential = redisUrlHasCredential(env.REDIS_URL);
    const b = await read(d);
    for (const [name, key] of Object.entries(KEYS)) {
      const e = entry(b, key);
      expect(e, key).toMatchObject({ set: true, source: `env:${name}` });
      expect(e, key).not.toHaveProperty('value');
    }
    expect(entry(b, 'redis.urlCredential')).toMatchObject({ set: true, source: 'env:REDIS_URL' });
    expect(entry(b, 'redis.urlCredential')).not.toHaveProperty('value');
    const json = JSON.stringify(b);
    for (const v of [...Object.values(ENV_SECRETS), REDIS_PASSWORD, REDIS_URL, ...PLANTED])
      expect(json).not.toContain(v);
    expect(json).not.toContain('redis.example.invalid');
  });

  it('answers each as unset when its variable was not set', async () => {
    const b = await read(setup());
    for (const key of [...Object.values(KEYS), 'redis.urlCredential'])
      expect(entry(b, key), key).toMatchObject({ set: false, source: 'default' });
  });

  it('tells a Redis URL with a credential from one without', () => {
    expect(redisUrlHasCredential(REDIS_URL)).toBe(true);
    expect(redisUrlHasCredential('redis://user@redis.example.invalid:6379')).toBe(true);
    expect(redisUrlHasCredential('redis://redis.example.invalid:6379')).toBe(false);
    expect(redisUrlHasCredential(undefined)).toBe(false);
    expect(redisUrlHasCredential('not a url')).toBe(false);
  });
});

describe('the secret rule is structural', () => {
  it('answers a row that is not allowlisted as set/unset only', () => {
    const d = setup();
    const input = { config: d.config, stored: false, hosts: [] };
    const rows = [
      {
        key: 'some.newSetting',
        scope: 'deployment' as const,
        env: 'SH_NEW',
        writeRole: 'operator',
        writer: 'w',
        read: () => 'a-value-that-must-not-be-shown',
      },
    ];
    const [e] = effectiveSettings(input, rows);
    expect(e).toEqual({
      key: 'some.newSetting',
      scope: 'deployment',
      set: true,
      source: 'default',
      writeRole: 'operator',
      writer: 'w',
    });
    // Allowlisted, the same row shows its value.
    expect(effectiveSettings(input, rows, new Set(['some.newSetting']))[0]!.value).toBe(
      'a-value-that-must-not-be-shown',
    );
  });

  it('allowlists no secret-shaped key, and only keys that name a row', () => {
    const keys = new Set(SETTINGS.map((r) => r.key));
    for (const k of PUBLIC_SETTINGS) {
      expect(keys.has(k), k).toBe(true);
      expect(k, k).not.toMatch(/token|secret|kek|password|key$|ca$/i);
    }
    // The secret rows this first cut has are all left out of it.
    for (const k of [
      'sandbox.janitorToken',
      'sandbox.execCa',
      'relay.releaseToken',
      'auth.sessionSigningKey',
      'auth.grantSigningKey',
      'auth.exchangeToken',
      'auth.installerToken',
      'auth.testUserSecret',
      'auth.oidcClientSecret',
      'credentials.kek',
      'inference.operatorToken',
      'redis.urlCredential',
      'templates.hosts.{id}.token',
      'egress.hosts.{id}.token',
    ]) {
      expect(keys.has(k), k).toBe(true);
      expect(PUBLIC_SETTINGS.has(k), k).toBe(false);
    }
  });

  it('takes the names of the settings variables set at boot, never a value', () => {
    const set = settingsEnvSet({
      SH_SANDBOX_IDLE_CEILING_S: '600',
      SH_JANITOR_TOKEN: JANITOR,
      SH_SANDBOX_MAX_TOTAL: '',
      UNRELATED: 'x',
    });
    expect(set.sort()).toEqual(['SH_JANITOR_TOKEN', 'SH_SANDBOX_IDLE_CEILING_S']);
    expect(SETTINGS_ENV_NAMES).not.toContain('SH_HOST_TOKEN_{ID}');
    expect(JSON.stringify(set)).not.toContain(JANITOR);
  });
});

describe("the runtime block: this replica's heap and cgroup memory (#1332)", () => {
  /** mountinfo lines: the v2 hierarchy, and v1's memory controller (`sub` below the cgroup dir). */
  const V2_MOUNT = (root = '/') =>
    `30 23 0:26 ${root} AT rw,nosuid,nodev,noexec,relatime shared:4 - cgroup2 cgroup2 rw,nsdelegate`;
  const V1_MOUNT = (root = '/', sub = 'memory') =>
    `35 25 0:31 ${root} AT/${sub} rw,nosuid,nodev,noexec,relatime - cgroup cgroup rw,${sub}`;
  /**
   * A cgroup mount and a /proc beside it: `files` under the mount (a path relative to it, then its
   * content), `self` as /proc/self/cgroup, `mounts` as /proc/self/mountinfo (AT is the mount's
   * directory). By default a private cgroup v2 namespace: `0::/`, the hierarchy mounted from `/`.
   */
  const cgroup = (files: Record<string, string>, self = '0::/', mounts = [V2_MOUNT()]) => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-cgroup-'));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const proc = mkdtempSync(join(tmpdir(), 'cp-proc-'));
    mkdirSync(join(proc, 'self'));
    writeFileSync(join(proc, 'self', 'cgroup'), `${self}\n`);
    writeFileSync(
      join(proc, 'self', 'mountinfo'),
      mounts.map((m) => m.replace('AT', dir)).join('\n') + '\n',
    );
    return { dir, proc };
  };
  const withCgroup = (c: { dir: string; proc: string }) => {
    const d = setup();
    d.cgroupDir = c.dir;
    d.procDir = c.proc;
    return d;
  };
  const absent = () => {
    const c = cgroup({});
    return { dir: join(c.dir, 'absent'), proc: join(c.proc, 'absent') };
  };
  /** The node's root figures, which a read must never answer as the container's. */
  const NODE = { 'memory.max': 'max\n', 'memory.current': '68719476736\n' };

  it("answers V8's heap figures, in bytes, and when they were taken", async () => {
    const b = await read(withCgroup(cgroup({})));
    const heap = b.runtime!.heap;
    for (const v of Object.values(heap)) expect(Number.isSafeInteger(v) && v > 0).toBe(true);
    expect(heap.heapSizeLimit).toBeGreaterThan(heap.usedHeapSize);
    expect(heap.totalHeapSize).toBeGreaterThanOrEqual(heap.usedHeapSize);
    expect(b.runtime!.readAt).toBe(Math.floor(NOW_MS / 1000));
  });

  it("answers cgroup v2's memory.max and memory.current, and keeps max as the string", async () => {
    const limited = cgroup({ 'memory.max': '536870912\n', 'memory.current': '201326592\n' });
    expect((await read(withCgroup(limited))).runtime!.cgroup).toEqual({
      memoryMax: 536870912,
      memoryCurrent: 201326592,
    });
    const unlimited = cgroup({ 'memory.max': 'max\n', 'memory.current': '4096\n' });
    expect((await read(withCgroup(unlimited))).runtime!.cgroup).toEqual({
      memoryMax: 'max',
      memoryCurrent: 4096,
    });
  });

  it("falls back to cgroup v1's files, reading its page-counter maximum as no limit", async () => {
    // Docker's mount on v1 with the host's namespace: only the container's subtree, its root shown.
    const self = '5:memory:/docker/abc';
    const mounts = [V1_MOUNT('/docker/abc')];
    const v1 = cgroup(
      {
        'memory/memory.limit_in_bytes': '268435456\n',
        'memory/memory.usage_in_bytes': '1048576\n',
      },
      self,
      mounts,
    );
    expect((await read(withCgroup(v1))).runtime!.cgroup).toEqual({
      memoryMax: 268435456,
      memoryCurrent: 1048576,
    });
    const v1NoLimit = cgroup(
      { 'memory/memory.limit_in_bytes': '9223372036854771712\n' },
      self,
      mounts,
    );
    expect((await read(withCgroup(v1NoLimit))).runtime!.cgroup).toEqual({
      memoryMax: 'max',
      memoryCurrent: null,
    });
  });

  describe("the process's own cgroup, from /proc/self/cgroup and mountinfo", () => {
    it("a private v2 namespace: 0::/ is the container's cgroup, its files at the mount", async () => {
      const c = cgroup({ 'memory.max': '536870912\n', 'memory.current': '146800640\n' });
      expect((await read(withCgroup(c))).runtime!.cgroup).toEqual({
        memoryMax: 536870912,
        memoryCurrent: 146800640,
      });
    });

    it("the host's v2 namespace: the nested path's files, never the root's", async () => {
      const self = '0::/kubepods/burstable/pod1/c1';
      const nested = cgroup(
        {
          ...NODE,
          'kubepods/burstable/pod1/c1/memory.max': '536870912\n',
          'kubepods/burstable/pod1/c1/memory.current': '146800640\n',
        },
        self,
      );
      expect((await read(withCgroup(nested))).runtime!.cgroup).toEqual({
        memoryMax: 536870912,
        memoryCurrent: 146800640,
      });
      // The path's directory not there: null, not the root's.
      const missing = cgroup(NODE, self);
      expect((await read(withCgroup(missing))).runtime!.cgroup).toEqual({
        memoryMax: null,
        memoryCurrent: null,
      });
    });

    it('takes the last of mounts stacked on one mount point, the visible one', async () => {
      // An earlier v2 mount of the whole hierarchy, covered by the container's own (its root).
      const stacked = cgroup(
        {
          'memory.max': '536870912\n',
          'memory.current': '146800640\n',
          'kubepods/pod1/c1/memory.max': '1\n',
          'kubepods/pod1/c1/memory.current': '1\n',
        },
        '0::/kubepods/pod1/c1',
        [V2_MOUNT('/'), V2_MOUNT('/kubepods/pod1/c1')],
      );
      expect((await read(withCgroup(stacked))).runtime!.cgroup).toEqual({
        memoryMax: 536870912,
        memoryCurrent: 146800640,
      });
    });

    it('the true v2 root (0::/ with no memory.max) answers null', async () => {
      const root = cgroup({ 'memory.stat': 'anon 1\n', 'cgroup.procs': '1\n' });
      expect((await read(withCgroup(root))).runtime!.cgroup).toEqual({
        memoryMax: null,
        memoryCurrent: null,
      });
    });

    it("v1's hierarchy root answers null, not its no-limit counter as max", async () => {
      const root = cgroup(
        {
          'memory/memory.limit_in_bytes': '9223372036854771712\n',
          'memory/memory.usage_in_bytes': '68719476736\n',
        },
        '5:memory:/',
        [V1_MOUNT('/')],
      );
      expect((await read(withCgroup(root))).runtime!.cgroup).toEqual({
        memoryMax: null,
        memoryCurrent: null,
      });
    });

    it("v1 with the whole hierarchy mounted: the nested path's files, never the root's", async () => {
      const nested = cgroup(
        {
          'memory/memory.limit_in_bytes': '9223372036854771712\n',
          'memory/memory.usage_in_bytes': '68719476736\n',
          'cpu,memory/kubepods/pod1/c1/memory.limit_in_bytes': '268435456\n',
          'cpu,memory/kubepods/pod1/c1/memory.usage_in_bytes': '1048576\n',
        },
        '4:cpu,memory:/kubepods/pod1/c1',
        [V1_MOUNT('/', 'cpu,memory')],
      );
      expect((await read(withCgroup(nested))).runtime!.cgroup).toEqual({
        memoryMax: 268435456,
        memoryCurrent: 1048576,
      });
      // A path outside the mounted subtree cannot be read.
      const outside = cgroup({ 'memory/memory.limit_in_bytes': '268435456\n' }, '5:memory:/other', [
        V1_MOUNT('/docker/abc'),
      ]);
      expect((await read(withCgroup(outside))).runtime!.cgroup).toEqual({
        memoryMax: null,
        memoryCurrent: null,
      });
    });
  });

  it('answers null for a cgroup file that is absent or unreadable, and still answers 200', async () => {
    const d = withCgroup(absent());
    const r = await HANDLERS.getAdminSettings!(ctx({ principal: admin }), d);
    expect(r.status).toBe(200);
    expect((r.body as Body).runtime!.cgroup).toEqual({ memoryMax: null, memoryCurrent: null });
    const garbled = cgroup({ 'memory.max': 'lots\n', 'memory.current': '-1\n' });
    expect((await read(withCgroup(garbled))).runtime!.cgroup).toEqual({
      memoryMax: null,
      memoryCurrent: null,
    });
  });

  it('changes nothing in the settings or the policy, and is not a setting', async () => {
    const d = withCgroup(cgroup({ 'memory.max': '536870912\n', 'memory.current': '1\n' }));
    const before = (await HANDLERS.getPolicy!(ctx({ principal: admin }), d)).body as {
      digest: string;
      record: string;
    };
    const b = await read(d);
    const { runtime: _r, ...rest } = b;
    const { runtime: _w, ...restWithout } = await read(withCgroup(absent()));
    expect(rest.settings).toEqual(restWithout.settings);
    expect(b.policy).toEqual({ digest: before.digest, record: before.record });
    const after = (await HANDLERS.getPolicy!(ctx({ principal: admin }), d)).body as {
      digest: string;
      record: string;
    };
    expect(after).toMatchObject(before);
    expect(b.settings.some((s) => /heap|cgroup|runtime/i.test(s.key))).toBe(false);
  });

  it('is refused to a non-admin with the rest of the read', async () => {
    const d = withCgroup(cgroup({ 'memory.max': 'max\n' }));
    expect(await codeOf(() => read(d, alice))).toBe('forbidden');
  });
});
