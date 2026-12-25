import { generateKeyPairSync } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCredentialStore } from '../src/file-store.js';
import { formatEnvLines, generateMu1Secrets } from '../src/genkeys.js';
import { K8sSecretStore } from '../src/k8s-secret-store.js';
import { HANDLERS, type CpConfig } from '../src/handlers.js';
import {
  checkGrantRedemption,
  configFromEnv,
  depsFromEnv,
  credentialStoreFromEnv,
  grantRingFromEnv,
  inferenceAddrFromEnv,
  inferenceUrlFromEnv,
  portFromEnv,
  verifyKeysFromEnv,
  CONTROL_PLANE_SECRETS,
  hostFromEnv,
  redisClientOptions,
  redisReconnectStrategy,
} from '../src/main.js';
import { keyIdFor, makeSigner, parseKeyset, publicKeyToBase64, verifyToken } from '../src/token.js';
import { VaultCredentialStore } from '../src/vault-store.js';
import { rolesFor, testUserSecretFromEnv, testUsersFromEnv } from '../src/identity.js';
import { isEnrolled } from '../src/sandbox-config.js';
import { withCredentials } from '../src/systemd-credentials.js';
import { codeOf, ctx } from './helpers/deps.js';
import { until } from '@moca/test-utils';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const KEK = randomBytes(32).toString('base64'); // notsecret

const baseEnv = {
  SH_SESSION_TOKEN_PRIVATE_KEY: PRIVATE_PEM,
  SH_CREDENTIAL_KEK: KEK,
  SH_GITHUB_CLIENT_ID: 'Iv1.fake', // notsecret
  SH_EXCHANGE_TOKEN: 'shared-abc', // notsecret
} as NodeJS.ProcessEnv;

describe('portFromEnv', () => {
  it('defaults to 8080 and rejects nonsense rather than binding port NaN', () => {
    expect(portFromEnv({})).toBe(8080);
    expect(portFromEnv({ SH_CONTROL_PLANE_PORT: '9090' })).toBe(9090);
    expect(portFromEnv({ SH_CONTROL_PLANE_PORT: 'abc' })).toBe(8080);
    expect(portFromEnv({ SH_CONTROL_PLANE_PORT: '-1' })).toBe(8080);
  });
});

describe('configFromEnv', () => {
  it('boots an oidc deployment without SH_GITHUB_CLIENT_ID', () => {
    // The github client id belongs to the github provider; an oidc deployment carries
    // SH_OIDC_CLIENT_ID instead, and requiring the github one would CrashLoop it at boot
    // (found on a real deployment: configFromEnv checked before identityProviderFromEnv ran).
    const { SH_GITHUB_CLIENT_ID: _gh, ...oidcEnv } = baseEnv;
    expect(() =>
      configFromEnv({ ...oidcEnv, SH_IDENTITY_PROVIDER: 'oidc' } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it('refuses to boot on a misspelled SH_IDENTITY_PROVIDER rather than serving github (#723)', () => {
    // Before: the misspelled name left the switch unset, and configFromEnv returned a github
    // deployment although the operator asked for oidc.
    expect(() =>
      configFromEnv({ ...baseEnv, SH_IDENTITY_PROVDER: 'oidc' } as NodeJS.ProcessEnv),
    ).toThrow(
      /unrecognised variable 'SH_IDENTITY_PROVDER': the identity switch is SH_IDENTITY_PROVIDER/,
    );
  });

  it('trusts no X-Forwarded-For entry by default and reads SH_TRUSTED_PROXY_HOPS strictly (#716)', () => {
    expect(configFromEnv(baseEnv).trustedProxyHops).toBe(0);
    expect(configFromEnv({ ...baseEnv, SH_TRUSTED_PROXY_HOPS: '1' }).trustedProxyHops).toBe(1);
    // A typo must fail the boot: silently trusting none lumps every client behind the Route into
    // one source, and the per-source bound then caps the whole deployment.
    expect(() => configFromEnv({ ...baseEnv, SH_TRUSTED_PROXY_HOPS: 'one' })).toThrow(
      'SH_TRUSTED_PROXY_HOPS',
    );
  });

  it('uses the spec`s defaults', () => {
    const c = configFromEnv(baseEnv);
    expect(c.apiTokenTtlSeconds).toBe(900); // B14: 15 minutes bounds revocation latency
    expect(c.sessionTokenTtlSeconds).toBe(300); // a session outlives a 5-minute token (spec §4.2)
    expect(c.refreshIdleTtlSeconds).toBe(2_592_000); // 30 days
    expect(c.refreshMaxTtlSeconds).toBe(7_776_000); // 90 days
    expect(c.refreshReuseGraceSeconds).toBe(30);
    expect(c.allowOperatorFallback).toBe(false); // spec §6.4: default false
    expect(c.injectorConfigured).toBe(false);
    expect(c.sandboxNamespace).toBe('default');
    expect(c.bundleSubjectBytes).toBe(16 * 1024 * 1024);
    expect(c.bundleTotalBytes).toBe(64 * 1024 * 1024);
  });

  it('reads the refresh limits and refuses ones that cannot work, naming the variable', () => {
    const c = configFromEnv({
      ...baseEnv,
      SH_REFRESH_IDLE_TTL_SECONDS: '3600',
      SH_REFRESH_MAX_TTL_SECONDS: '7200',
      SH_REFRESH_REUSE_GRACE_SECONDS: '5',
    });
    expect([c.refreshIdleTtlSeconds, c.refreshMaxTtlSeconds, c.refreshReuseGraceSeconds]).toEqual([
      3600, 7200, 5,
    ]);
    // An absolute cap below the idle limit would make the idle limit a lie.
    expect(() =>
      configFromEnv({
        ...baseEnv,
        SH_REFRESH_IDLE_TTL_SECONDS: '7200',
        SH_REFRESH_MAX_TTL_SECONDS: '3600',
      }),
    ).toThrow(/SH_REFRESH_MAX_TTL_SECONDS/);
    // A grace window long enough to matter is a second live token.
    expect(() => configFromEnv({ ...baseEnv, SH_REFRESH_REUSE_GRACE_SECONDS: '301' })).toThrow(
      /SH_REFRESH_REUSE_GRACE_SECONDS/,
    );
  });

  it('reads the config-bundle byte budgets and refuses a bad one, naming the variable', () => {
    const c = configFromEnv({
      ...baseEnv,
      SH_BUNDLE_SUBJECT_BYTES: '1000',
      SH_BUNDLE_TOTAL_BYTES: '5000',
    });
    expect([c.bundleSubjectBytes, c.bundleTotalBytes]).toEqual([1000, 5000]);
    for (const name of ['SH_BUNDLE_SUBJECT_BYTES', 'SH_BUNDLE_TOTAL_BYTES']) {
      for (const bad of ['0', '-5', 'abc', '1.5', '10MiB']) {
        expect(() => configFromEnv({ ...baseEnv, [name]: bad }), `${name}=${bad}`).toThrow(name);
      }
    }
  });

  it('reads the operator fallback only from an explicit true', () => {
    const on = {
      ...baseEnv,
      SH_OPERATOR_INFERENCE_TOKEN: 'op-gw', // notsecret
      SH_DEFAULT_INFERENCE_ENDPOINT: 'https://litellm.internal',
    };
    expect(configFromEnv({ ...on, SH_ALLOW_OPERATOR_FALLBACK: 'true' }).allowOperatorFallback).toBe(
      true,
    );
    for (const v of ['1', 'yes', 'TRUE', '', 'false']) {
      // Exactly 'true', because a typo must not silently switch on a fallback that lets one subject
      // spend the operator's key.
      expect(configFromEnv({ ...on, SH_ALLOW_OPERATOR_FALLBACK: v }).allowOperatorFallback, v).toBe(
        v === 'true',
      );
    }
  });

  it('carries the exchange token and the endpoints through', () => {
    const c = configFromEnv({
      ...baseEnv,
      SH_DEFAULT_INFERENCE_ENDPOINT: 'https://litellm/v1',
      SH_OPERATOR_INFERENCE_TOKEN: 'sk-op', // notsecret
      SH_INJECTOR_CONFIGURED: 'true',
      SH_SANDBOX_NAMESPACE: 'sandboxes',
    });
    expect(c).toMatchObject({
      exchangeToken: 'shared-abc', // notsecret
      defaultInferenceEndpoint: 'https://litellm/v1',
      operatorInferenceToken: 'sk-op', // notsecret
      injectorConfigured: true,
      sandboxNamespace: 'sandboxes',
    });
  });

  it('advertises SH_PUBLIC_HARNESS_URL without trailing slashes, and nothing when unset', () => {
    expect(configFromEnv(baseEnv).publicHarnessUrl).toBeUndefined();
    expect(
      configFromEnv({ ...baseEnv, SH_PUBLIC_HARNESS_URL: 'https://harness.example.com/' })
        .publicHarnessUrl,
    ).toBe('https://harness.example.com');
  });

  it('versions the deployment from MOCA_VERSION, reporting dev when nothing was baked in', () => {
    expect(configFromEnv({ ...baseEnv, MOCA_VERSION: 'v9.9.9-rc1' }).version).toBe('v9.9.9-rc1');
    // No package.json fallback: a bundled release asset does not ship one, so unset means dev.
    expect(configFromEnv(baseEnv).version).toBe('dev');
    expect(configFromEnv({ ...baseEnv, MOCA_VERSION: '' }).version).toBe('dev');
  });

  it('trims SH_PUBLIC_HARNESS_URL in one pass, even on a long run of slashes', () => {
    // The shape that made the old /\/+$/ quadratic (CodeQL js/polynomial-redos).
    const many = `https://h.example${'/'.repeat(100_000)}x`;
    expect(configFromEnv({ ...baseEnv, SH_PUBLIC_HARNESS_URL: many }).publicHarnessUrl).toBe(many);
    expect(
      configFromEnv({ ...baseEnv, SH_PUBLIC_HARNESS_URL: 'https://h.example///' }).publicHarnessUrl,
    ).toBe('https://h.example');
  });

  it('refuses to start with a SH_PUBLIC_HARNESS_URL no client could use', () => {
    for (const bad of ['harness.example.com', 'ftp://harness', 'not a url']) {
      expect(() => configFromEnv({ ...baseEnv, SH_PUBLIC_HARNESS_URL: bad }), bad).toThrow(
        /SH_PUBLIC_HARNESS_URL must be an absolute http\(s\) URL/,
      );
    }
  });

  // PR #540 review R1: the operator's extra catalog hosts, validated at boot like the rest.
  it('reads SH_MODEL_CATALOG_HOSTS as lower-case hostnames, empty when unset', () => {
    expect(configFromEnv(baseEnv).modelCatalogHosts).toEqual([]);
    expect(configFromEnv({ ...baseEnv, SH_MODEL_CATALOG_HOSTS: '' }).modelCatalogHosts).toEqual([]);
    expect(
      configFromEnv({
        ...baseEnv,
        SH_MODEL_CATALOG_HOSTS: ' LiteLLM.moca.svc , 10.0.0.5,gw.example,',
      }).modelCatalogHosts,
    ).toEqual(['litellm.moca.svc', '10.0.0.5', 'gw.example']);
  });

  it('refuses to boot on a SH_MODEL_CATALOG_HOSTS entry that is not a bare hostname', () => {
    for (const bad of ['https://gw.example', 'gw.example:4000', 'gw.example/v1', 'a b', 'u@gw']) {
      expect(() => configFromEnv({ ...baseEnv, SH_MODEL_CATALOG_HOSTS: bad }), bad).toThrow(
        /SH_MODEL_CATALOG_HOSTS/,
      );
    }
  });

  // #394: the notification allowlist is the ONLY SSRF control on a URL the control plane fetches
  // for a user, so its boot contract is tested like SH_MODEL_CATALOG_HOSTS above: off unless the
  // operator opts in, and a refusal to start rather than a surprise at first delivery.
  it('leaves MOCA_NOTIFY_ALLOW empty when unset, so notifications are off by default', () => {
    expect(configFromEnv(baseEnv).notify.allow).toEqual([]);
    expect(configFromEnv({ ...baseEnv, MOCA_NOTIFY_ALLOW: '' }).notify.allow).toEqual([]);
    expect(configFromEnv({ ...baseEnv, MOCA_NOTIFY_ALLOW: ' , ' }).notify.allow).toEqual([]);
  });

  it('parses MOCA_NOTIFY_ALLOW with the egress destination parser', () => {
    expect(
      configFromEnv({ ...baseEnv, MOCA_NOTIFY_ALLOW: ' ntfy.sh , Hooks.example:8443/moca ' }).notify
        .allow,
    ).toEqual([
      { host: 'ntfy.sh', port: 443, pathPrefix: '/' },
      { host: 'hooks.example', port: 8443, pathPrefix: '/moca' },
    ]);
  });

  it('refuses to boot on a MOCA_NOTIFY_ALLOW entry that is not host[:port][/prefix]', () => {
    for (const bad of ['https://ntfy.sh', 'ntfy.sh:0', 'ntfy sh', 'a:1:2', 'ntfy.sh/a/../b']) {
      expect(() => configFromEnv({ ...baseEnv, MOCA_NOTIFY_ALLOW: bad }), bad).toThrow(
        /MOCA_NOTIFY_ALLOW/,
      );
    }
  });

  it('trims trailing slashes off MOCA_NOTIFY_BASE_URL, and omits it when unset', () => {
    expect(configFromEnv(baseEnv).notify.baseUrl).toBeUndefined();
    expect(
      configFromEnv({ ...baseEnv, MOCA_NOTIFY_BASE_URL: 'https://moca.example//' }).notify.baseUrl,
    ).toBe('https://moca.example');
  });

  it('refuses to boot on a MOCA_NOTIFY_BASE_URL that is not an absolute https URL', () => {
    for (const bad of ['moca.example.com', 'http://moca.example.com', 'ftp://moca.example.com']) {
      expect(() => configFromEnv({ ...baseEnv, MOCA_NOTIFY_BASE_URL: bad }), bad).toThrow(
        /MOCA_NOTIFY_BASE_URL must be an absolute https URL/,
      );
    }
  });

  it('defaults the notification rate limits to 5s / 60 per hour / 10 failures', () => {
    expect(configFromEnv(baseEnv).notify).toMatchObject({
      minIntervalS: 5,
      perHour: 60,
      failMax: 10,
    });
    expect(
      configFromEnv({
        ...baseEnv,
        MOCA_NOTIFY_MIN_INTERVAL_S: '30',
        MOCA_NOTIFY_PER_HOUR: '12',
        MOCA_NOTIFY_FAIL_MAX: '3',
      }).notify,
    ).toMatchObject({ minIntervalS: 30, perHour: 12, failMax: 3 });
  });

  it('allows MOCA_NOTIFY_MIN_INTERVAL_S of 0 (no minimum spacing), but refuses 0 for the other two', () => {
    expect(configFromEnv({ ...baseEnv, MOCA_NOTIFY_MIN_INTERVAL_S: '0' }).notify.minIntervalS).toBe(
      0,
    );
    expect(() => configFromEnv({ ...baseEnv, MOCA_NOTIFY_PER_HOUR: '0' })).toThrow(
      /MOCA_NOTIFY_PER_HOUR must not be 0/,
    );
    expect(() => configFromEnv({ ...baseEnv, MOCA_NOTIFY_FAIL_MAX: '0' })).toThrow(
      /MOCA_NOTIFY_FAIL_MAX must not be 0/,
    );
  });

  it('reads SH_SANDBOX_TIERS, and refuses to boot on a tier list it cannot serve', () => {
    const base = baseEnv;
    expect(configFromEnv(base).sandboxTiers).toBeNull();
    expect(
      configFromEnv({
        ...base,
        SH_SANDBOX_TIERS: 'container,microvm',
        SH_SANDBOX_DEFAULT_TIER: 'microvm',
      }).sandboxTiers,
    ).toEqual({ names: ['container', 'microvm'], default: 'microvm' });
    expect(() => configFromEnv({ ...base, SH_SANDBOX_TIERS: 'container,microvm' })).toThrow(
      'SH_SANDBOX_DEFAULT_TIER is required',
    );
  });
});

describe('async turn settings (async fan-out spec §4.3, §5.1, §9)', () => {
  it('defaults the per-owner quota to 50 and the tenancy to single', () => {
    const c = configFromEnv(baseEnv);
    expect(c.asyncQueuedPerOwner).toBe(50);
    expect(c.tenancy).toBe('single');
  });

  it('reads MOCA_ASYNC_QUEUED_PER_OWNER', () => {
    expect(
      configFromEnv({ ...baseEnv, MOCA_ASYNC_QUEUED_PER_OWNER: '7' }).asyncQueuedPerOwner,
    ).toBe(7);
  });

  it('allows 0, which refuses every async submission', () => {
    // intEnv's `n > 0` guard would silently turn 0 into the default -- and an operator who sets 0
    // means "no async here", so silently serving 50 would be the opposite of what they asked.
    expect(
      configFromEnv({ ...baseEnv, MOCA_ASYNC_QUEUED_PER_OWNER: '0' }).asyncQueuedPerOwner,
    ).toBe(0);
  });

  it('refuses a non-integer quota at BOOT rather than falling back', () => {
    for (const bad of ['-1', '1.5', 'many', '1e3']) {
      expect(() => configFromEnv({ ...baseEnv, MOCA_ASYNC_QUEUED_PER_OWNER: bad }), bad).toThrow(
        'MOCA_ASYNC_QUEUED_PER_OWNER',
      );
    }
  });

  it('defaults the status read s summary cap to 2048 bytes and reads MOCA_TURN_SUMMARY_BYTES (#390)', () => {
    expect(configFromEnv(baseEnv).turnSummaryBytes).toBe(2048);
    expect(configFromEnv({ ...baseEnv, MOCA_TURN_SUMMARY_BYTES: '64' }).turnSummaryBytes).toBe(64);
    // 0 means "no summary at all", the same way the quota's 0 means "no async": a strict parse, so
    // a typo fails the boot rather than silently restoring 2048.
    expect(configFromEnv({ ...baseEnv, MOCA_TURN_SUMMARY_BYTES: '0' }).turnSummaryBytes).toBe(0);
    expect(() => configFromEnv({ ...baseEnv, MOCA_TURN_SUMMARY_BYTES: '2k' })).toThrow(
      'MOCA_TURN_SUMMARY_BYTES',
    );
  });

  it('reads MOCA_TENANCY, and refuses a near-miss NAME at boot', () => {
    expect(configFromEnv({ ...baseEnv, MOCA_TENANCY: 'multi' }).tenancy).toBe('multi');
    // readTenancy's near-miss check, now load-bearing in the control plane too: a misnamed tenancy
    // switch must fail to boot, not be silently ignored by a process that serves async turns.
    expect(() =>
      configFromEnv({ ...baseEnv, MOCA_TENANCEY: 'single' } as NodeJS.ProcessEnv),
    ).toThrow('MOCA_TENANCY');
    expect(() => configFromEnv({ ...baseEnv, MOCA_TENANCY: 'sngle' })).toThrow("must be 'single'");
  });

  it('derives the turn record TTL from LEAF_RESULT_TTL_SECONDS plus a margin', () => {
    // The record must outlive its own result, or a caller polling a finished turn would 404 a turn
    // that succeeded (§5.1). The margin is what makes "outlive" true rather than "expire together".
    const dflt = configFromEnv(baseEnv);
    expect(dflt.turnRecordTtlSeconds).toBeGreaterThan(86_400);
    expect(configFromEnv({ ...baseEnv, LEAF_RESULT_TTL_SECONDS: '600' }).turnRecordTtlSeconds).toBe(
      600 + 3_600,
    );
  });

  it('gives the sandbox profile the same fields, inert', () => {
    // CpConfig is one type across both profiles; the sandbox profile mounts no session routes, so
    // the values are inert -- but absent fields would not typecheck.
    const c = configFromEnv({
      ...baseEnv,
      SH_CREDENTIAL_KEK: undefined,
      SH_ROUTE_PROFILE: 'sandbox',
      SH_ALLOWED_SUBJECTS: 'github:1',
      SH_SANDBOX_TEMPLATES: JSON.stringify([
        { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
      ]),
      SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
    });
    expect(c.asyncQueuedPerOwner).toBe(0);
    expect(c.tenancy).toBe('single');
  });
});

describe('the settings variables set at boot (effective settings spec)', () => {
  it('records their names, never their values, for the read to tell a default', () => {
    const c = configFromEnv({
      ...baseEnv,
      SH_CREDENTIAL_KEK: undefined,
      SH_ROUTE_PROFILE: 'sandbox',
      SH_ALLOWED_SUBJECTS: 'github:1',
      SH_SANDBOX_TEMPLATES: JSON.stringify([
        { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
      ]),
      SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
      SH_SANDBOX_IDLE_CEILING_S: '600',
      SH_SANDBOX_MAX_TOTAL: '',
    });
    expect(c.settingsEnv).toEqual(
      expect.arrayContaining([
        'SH_ROUTE_PROFILE',
        'SH_ALLOWED_SUBJECTS',
        'SH_SANDBOX_TEMPLATES',
        'SH_SANDBOX_IDLE_CEILING_S',
      ]),
    );
    // Empty is unset, as the parsers read it.
    expect(c.settingsEnv).not.toContain('SH_SANDBOX_MAX_TOTAL');
    expect(c.settingsEnv).not.toContain('SH_SANDBOX_CACHE_DROP_CEILING_S');
    expect(JSON.stringify(c.settingsEnv)).not.toContain('600');
  });

  it('records whether REDIS_URL carries a credential, never the URL', () => {
    const pw = 'planted-redis-'.padEnd(30, 'p'); // notsecret
    const c = configFromEnv({
      ...baseEnv,
      REDIS_URL: `redis://default:${pw}@redis.example.invalid:6379`,
    });
    expect(c.redisCredential).toBe(true);
    expect(c.settingsEnv).toContain('REDIS_URL');
    expect(JSON.stringify(c)).not.toContain(pw);
    expect(configFromEnv(baseEnv).redisCredential).toBe(false);
  });
});

describe('worker token settings in every profile (self-serve templates §3.1)', () => {
  const sandboxEnv = {
    ...baseEnv,
    SH_CREDENTIAL_KEK: undefined,
    SH_ROUTE_PROFILE: 'sandbox',
    SH_ALLOWED_SUBJECTS: 'github:1',
    SH_SANDBOX_TEMPLATES: JSON.stringify([
      { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
    ]),
    SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
  };
  const on = { SH_WORKER_TOKENS: '1', SH_WORKER_TOKEN_TTL_SECONDS: '7200' };
  it.each([
    ['harness', baseEnv],
    ['sandbox', sandboxEnv],
    ['combined', { ...sandboxEnv, SH_CREDENTIAL_KEK: KEK, SH_ROUTE_PROFILE: 'combined' }],
  ] as const)('the %s profile carries SH_WORKER_TOKENS and its TTL', (_p, env) => {
    expect(configFromEnv(env as NodeJS.ProcessEnv)).toMatchObject({
      workerTokens: false,
      workerTokenTtlS: 604_800,
    });
    expect(configFromEnv({ ...env, ...on } as NodeJS.ProcessEnv)).toMatchObject({
      workerTokens: true,
      workerTokenTtlS: 7200,
    });
    expect(() => configFromEnv({ ...env, SH_WORKER_TOKENS: 'true' } as NodeJS.ProcessEnv)).toThrow(
      'SH_WORKER_TOKENS must be 1 or 0',
    );
  });
  it.each([
    ['harness', baseEnv],
    ['sandbox', sandboxEnv],
    ['combined', { ...sandboxEnv, SH_CREDENTIAL_KEK: KEK, SH_ROUTE_PROFILE: 'combined' }],
  ] as const)(
    'the %s profile carries SH_COPY_DISK_MARGIN_GB, default 10 (host failover §5)',
    (_p, env) => {
      const e = env as NodeJS.ProcessEnv;
      expect(configFromEnv(e).copyDiskMarginGb).toBe(10);
      expect(configFromEnv({ ...e, SH_COPY_DISK_MARGIN_GB: '0' }).copyDiskMarginGb).toBe(0);
      expect(configFromEnv({ ...e, SH_COPY_DISK_MARGIN_GB: '25' }).copyDiskMarginGb).toBe(25);
      for (const bad of ['-1', '1.5', 'ten', '010'])
        expect(() => configFromEnv({ ...e, SH_COPY_DISK_MARGIN_GB: bad })).toThrow(
          'SH_COPY_DISK_MARGIN_GB',
        );
    },
  );
});

describe('failover settings in every profile (host failover §6.4)', () => {
  const sandboxEnv = {
    ...baseEnv,
    SH_CREDENTIAL_KEK: undefined,
    SH_ROUTE_PROFILE: 'sandbox',
    SH_ALLOWED_SUBJECTS: 'github:1',
    SH_SANDBOX_TEMPLATES: JSON.stringify([
      { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
    ]),
    SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
  };
  const profiles = [
    ['harness', baseEnv],
    ['sandbox', sandboxEnv],
    ['combined', { ...sandboxEnv, SH_CREDENTIAL_KEK: KEK, SH_ROUTE_PROFILE: 'combined' }],
  ] as const;

  it.each(profiles)('the %s profile carries SH_FAILOVER, off by default', (_p, env) => {
    const e = env as NodeJS.ProcessEnv;
    expect(configFromEnv(e)).toMatchObject({
      failover: false,
      failoverMarginS: 30,
      ownerLiveS: 90,
    });
    for (const off of ['', '0'])
      expect(configFromEnv({ ...e, SH_FAILOVER: off }).failover).toBe(false);
    expect(configFromEnv({ ...e, SH_FAILOVER: '1', SH_WORKER_TOKENS: '1' }).failover).toBe(true);
    for (const bad of ['true', 'yes', '2'])
      expect(() => configFromEnv({ ...e, SH_FAILOVER: bad })).toThrow('SH_FAILOVER must be 1 or 0');
  });

  it.each(profiles)(
    'the %s profile refuses SH_FAILOVER=1 without SH_WORKER_TOKENS=1',
    (_p, env) => {
      const e = env as NodeJS.ProcessEnv;
      for (const tokens of [undefined, '', '0'])
        expect(() => configFromEnv({ ...e, SH_FAILOVER: '1', SH_WORKER_TOKENS: tokens })).toThrow(
          'SH_FAILOVER=1 needs SH_WORKER_TOKENS=1',
        );
    },
  );

  it.each(profiles)('the %s profile reads the margin and the live window', (_p, env) => {
    const e = env as NodeJS.ProcessEnv;
    expect(configFromEnv({ ...e, SH_FAILOVER_MARGIN_SECONDS: '0' }).failoverMarginS).toBe(0);
    expect(configFromEnv({ ...e, SH_FAILOVER_MARGIN_SECONDS: '45' }).failoverMarginS).toBe(45);
    expect(configFromEnv({ ...e, SH_OWNER_LIVE_SECONDS: '120' }).ownerLiveS).toBe(120);
    for (const bad of ['-1', '1.5', 'ten', '010'])
      expect(() => configFromEnv({ ...e, SH_FAILOVER_MARGIN_SECONDS: bad })).toThrow(
        'SH_FAILOVER_MARGIN_SECONDS',
      );
    for (const bad of ['0', '89', '-1', '1.5', 'ten', '010'])
      expect(() => configFromEnv({ ...e, SH_OWNER_LIVE_SECONDS: bad })).toThrow(
        'SH_OWNER_LIVE_SECONDS',
      );
    expect(() => configFromEnv({ ...e, SH_OWNER_LIVE_SECONDS: '89' })).toThrow(
      'the relay drops a session whose live writes fail only after 60 s',
    );
    expect(configFromEnv({ ...e, SH_OWNER_LIVE_SECONDS: '90' }).ownerLiveS).toBe(90);
  });
});

describe('egress on a template host with no curated worker (#1130)', () => {
  const egressEnv = {
    ...baseEnv,
    SH_CREDENTIAL_KEK: KEK,
    SH_ROUTE_PROFILE: 'sandbox',
    SH_ALLOWED_SUBJECTS: 'github:1',
    SH_SANDBOX_TEMPLATES: JSON.stringify([
      { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
    ]),
    SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
    SH_EGRESS_HOSTS: '[{"id":"kvm","workers":[]}]',
    SH_EGRESS_TOKEN_KVM: 'a'.repeat(64), // notsecret
  };
  const tpl = { SH_TEMPLATE_HOSTS: '[{"id":"kvm"}]', SH_HOST_TOKEN_KVM: 'b'.repeat(64) }; // notsecret
  it.each(['sandbox', 'combined'])(
    'the %s profile passes SH_TEMPLATE_HOSTS ids to the egress list',
    (p) => {
      const env = { ...egressEnv, SH_ROUTE_PROFILE: p };
      expect(configFromEnv({ ...env, ...tpl } as NodeJS.ProcessEnv).sandbox?.egress?.hosts).toEqual(
        [{ id: 'kvm', workers: [], token: 'a'.repeat(64) }],
      );
      expect(() => configFromEnv(env as NodeJS.ProcessEnv)).toThrow(
        'workers must be a non-empty list of strings',
      );
    },
  );
});

describe('verifyKeysFromEnv', () => {
  it('always includes the signer`s own public key', () => {
    const keys = verifyKeysFromEnv(baseEnv, publicKeyToBase64(publicKey));
    expect(keys.has(keyIdFor(publicKey))).toBe(true);
  });

  it('adds any extra published keys, so a rotation window verifies both', () => {
    const other = generateKeyPairSync('ed25519').publicKey;
    const keys = verifyKeysFromEnv(
      {
        ...baseEnv,
        SH_SESSION_TOKEN_PUBLIC_KEYS: `${keyIdFor(other)}:${publicKeyToBase64(other)}`,
      },
      publicKeyToBase64(publicKey),
    );
    expect(keys.size).toBe(2);
  });
});

describe('fail-fast on missing configuration', () => {
  it('refuses to start with no signing key, KEK, client id or exchange token', () => {
    for (const missing of [
      'SH_SESSION_TOKEN_PRIVATE_KEY',
      'SH_CREDENTIAL_KEK',
      'SH_GITHUB_CLIENT_ID',
      'SH_EXCHANGE_TOKEN',
    ]) {
      const env = { ...baseEnv };
      delete env[missing];
      // Fail at STARTUP, not on the first request: a control plane that boots without a KEK would
      // accept credential writes it cannot encrypt, and one without an exchange token would 401
      // every turn with a healthy-looking pod.
      expect(() => configFromEnv(env), missing).toThrow(new RegExp(missing));
    }
  });
});

describe('credentialStoreFromEnv (SH_CREDENTIAL_STORE)', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'cp-main-store-'));

  it('defaults to the Kubernetes store, so an existing deployment needs no new setting', () => {
    expect(credentialStoreFromEnv(baseEnv)).toBeInstanceOf(K8sSecretStore);
    expect(
      credentialStoreFromEnv({ ...baseEnv, SH_CREDENTIAL_STORE: 'kubernetes' }),
    ).toBeInstanceOf(K8sSecretStore);
  });

  it('selects the file store, which needs SH_CREDENTIAL_DIR', () => {
    expect(
      credentialStoreFromEnv({ ...baseEnv, SH_CREDENTIAL_STORE: 'file', SH_CREDENTIAL_DIR: dir() }),
    ).toBeInstanceOf(FileCredentialStore);
    expect(() => credentialStoreFromEnv({ ...baseEnv, SH_CREDENTIAL_STORE: 'file' })).toThrow(
      /SH_CREDENTIAL_DIR is required/,
    );
  });

  it('selects the Vault store, which needs VAULT_ADDR and a token', () => {
    const token = 'hvs.x'; // notsecret
    const vault = { ...baseEnv, SH_CREDENTIAL_STORE: 'vault', VAULT_ADDR: 'https://vault:8200' };
    expect(credentialStoreFromEnv({ ...vault, VAULT_TOKEN: token })).toBeInstanceOf(
      VaultCredentialStore,
    );
    expect(() => credentialStoreFromEnv(vault)).toThrow(/VAULT_TOKEN/);
    expect(() => credentialStoreFromEnv({ ...vault, VAULT_ADDR: '', VAULT_TOKEN: token })).toThrow(
      /VAULT_ADDR is required/,
    );
  });

  it('refuses an unknown store rather than falling back to the default', () => {
    for (const bad of ['vualt', 'k8s', 'File', 'redis']) {
      expect(() => credentialStoreFromEnv({ ...baseEnv, SH_CREDENTIAL_STORE: bad }), bad).toThrow(
        /SH_CREDENTIAL_STORE must be one of kubernetes, file, vault/,
      );
    }
  });

  it('refuses every store without a usable KEK', () => {
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      SH_CREDENTIAL_STORE: 'file',
      SH_CREDENTIAL_DIR: dir(),
    };
    delete env.SH_CREDENTIAL_KEK;
    expect(() => credentialStoreFromEnv(env)).toThrow(/SH_CREDENTIAL_KEK/);
  });
});

describe('the signing key as one line of base64 PKCS#8 DER (env-file form)', () => {
  it('builds the same signer as the PEM, so either form can be deployed', () => {
    const der = (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64');
    expect(makeSigner(der).kid).toBe(makeSigner(PRIVATE_PEM).kid);
    expect(makeSigner(der).kid).toBe(keyIdFor(publicKey));
  });

  it('still refuses a public key or garbage in the one-line form', () => {
    const spki = publicKeyToBase64(publicKey);
    expect(() => makeSigner(spki)).toThrow(/not a usable private key/);
    expect(() => makeSigner('not-base64-der')).toThrow(/not a usable private key/);
  });
});

describe('generateMu1Secrets (install.sh`s key generator)', () => {
  it('emits exactly the four secrets, each in the form its consumer parses', () => {
    const s = generateMu1Secrets();
    expect(Object.keys(s).sort()).toEqual([
      'SH_CREDENTIAL_KEK',
      'SH_EXCHANGE_TOKEN',
      'SH_SESSION_TOKEN_PRIVATE_KEY',
      'SH_SESSION_TOKEN_PUBLIC_KEYS',
    ]);
    // A control plane boots on them (with a client id, which is the operator's input) ...
    const env = { ...s, SH_GITHUB_CLIENT_ID: 'Iv1.fake' } as NodeJS.ProcessEnv; // notsecret
    expect(() => configFromEnv(env)).not.toThrow();
    // ... and the harness's published keyset verifies what that control plane mints.
    const signer = makeSigner(s.SH_SESSION_TOKEN_PRIVATE_KEY!);
    const token = signer.mint({
      sub: 'github:1',
      tenant: 't',
      roles: [],
      scope: ['api'],
      ttlSeconds: 60,
    });
    expect(verifyToken(token, parseKeyset(s.SH_SESSION_TOKEN_PUBLIC_KEYS)).sub).toBe('github:1');
    expect(s.SH_EXCHANGE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is single-line per secret, so each is one env-file assignment', () => {
    const lines = formatEnvLines(generateMu1Secrets()).split('\n').filter(Boolean);
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(l).toMatch(/^SH_[A-Z_]+=[^\s]+$/);
  });

  it('is fresh every run', () => {
    const a = generateMu1Secrets();
    const b = generateMu1Secrets();
    for (const k of Object.keys(a)) expect(a[k], k).not.toBe(b[k]);
  });
});

describe('hostFromEnv (SH_CONTROL_PLANE_HOST)', () => {
  it('is unset by default, so every existing deployment keeps listening on all interfaces', () => {
    expect(hostFromEnv({})).toBeUndefined();
    expect(hostFromEnv({ SH_CONTROL_PLANE_HOST: '' })).toBeUndefined();
    expect(hostFromEnv({ SH_CONTROL_PLANE_HOST: '127.0.0.1' })).toBe('127.0.0.1');
  });
});

describe('grantRingFromEnv (MI1 §6.1`s separate key ring)', () => {
  const sessionKeys = verifyKeysFromEnv({}, publicKeyToBase64(publicKey));
  const grantPem = generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();

  it('is undefined with no key, which is what unmounts both grant routes', () => {
    expect(grantRingFromEnv({}, sessionKeys)).toBeUndefined();
    expect(grantRingFromEnv({ MOCA_GRANT_SIGNING_KEY: '' }, sessionKeys)).toBeUndefined();
  });

  it('builds a ring whose own key verifies, from a key of its own', () => {
    const ring = grantRingFromEnv({ MOCA_GRANT_SIGNING_KEY: grantPem }, sessionKeys)!;
    expect(ring.grantVerifyKeys.has(ring.grantSigner.kid)).toBe(true);
    // The §6.1 property: no key in common with the session ring.
    expect([...ring.grantVerifyKeys.keys()].filter((k) => sessionKeys.has(k))).toEqual([]);
  });

  it('refuses to BOOT when the grant key is the session key', () => {
    // Nothing detects this at runtime -- every token verifies, and `typ` alone is left between a
    // session token and a grant. So it has to be a boot error, naming the variable to change.
    expect(() =>
      grantRingFromEnv({ MOCA_GRANT_SIGNING_KEY: PRIVATE_PEM }, sessionKeys),
    ).toThrowError(/shares key .* with the session token ring/);
  });

  it('refuses to BOOT when MOCA_GRANT_PUBLIC_KEYS lists a session ring key', () => {
    // The other half of the same hole: a separate signing key, but a published session key that
    // would verify a session token as a grant on the rotation path.
    const sessionPub = publicKeyToBase64(publicKey);
    expect(() =>
      grantRingFromEnv(
        {
          MOCA_GRANT_SIGNING_KEY: grantPem,
          MOCA_GRANT_PUBLIC_KEYS: `${keyIdFor(publicKey)}:${sessionPub}`,
        },
        sessionKeys,
      ),
    ).toThrowError(/shares key .* with the session token ring/);
  });
});

describe('the control plane`s secrets as systemd credentials (deploy/vm)', () => {
  it('names exactly the secrets main.ts reads, and nothing public', () => {
    expect([...CONTROL_PLANE_SECRETS].sort()).toEqual([
      // MI1 §6.1's grant ring, a SEPARATE private key from the session signer below -- and a file
      // like every other secret from S2 on (§6.7), never an env line.
      'MOCA_GRANT_SIGNING_KEY',
      // The relay control listener's release-only bearer (#338), a file like the rest.
      'MOCA_RELAY_RELEASE_TOKEN',
      'SH_CREDENTIAL_KEK',
      'SH_EXCHANGE_TOKEN',
      'SH_INSTALLER_TOKEN',
      'SH_JANITOR_TOKEN',
      'SH_OIDC_CLIENT_SECRET',
      'SH_OPERATOR_INFERENCE_TOKEN',
      'SH_SESSION_TOKEN_PRIVATE_KEY',
      // ADR-0045: a password on a login path, so it travels as a credential FILE like the rest --
      // never an env line a kubectl child could inherit.
      'SH_TEST_USER_SECRET',
    ]);
  });

  it('boots from credential files with none of the secrets in the environment', () => {
    const s = generateMu1Secrets();
    const dir = mkdtempSync(join(tmpdir(), 'sh-cp-creds-'));
    for (const n of ['SH_SESSION_TOKEN_PRIVATE_KEY', 'SH_CREDENTIAL_KEK', 'SH_EXCHANGE_TOKEN'])
      writeFileSync(join(dir, n), `${s[n]}\n`);
    const env = withCredentials(
      { CREDENTIALS_DIRECTORY: dir, SH_GITHUB_CLIENT_ID: 'Iv1.fake' }, // notsecret
      CONTROL_PLANE_SECRETS,
    );
    const cfg = configFromEnv(env);
    expect(cfg.exchangeToken).toBe(s.SH_EXCHANGE_TOKEN);
    // The signer built from the file verifies against the public half setup-vm.sh gives the supervisor.
    const signer = makeSigner(env.SH_SESSION_TOKEN_PRIVATE_KEY!);
    const token = signer.mint({
      sub: 'github:1',
      tenant: 't',
      roles: [],
      scope: ['api'],
      ttlSeconds: 60,
    });
    expect(verifyToken(token, parseKeyset(s.SH_SESSION_TOKEN_PUBLIC_KEYS)).sub).toBe('github:1');
  });
});

/** A port nothing listens on: bind an ephemeral one, read it, release it. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

describe('depsFromEnv: the relay release (#338)', () => {
  const RELEASE = 'r'.repeat(64); // notsecret
  const URL_ = 'http://sandbox-relay-control:9445';
  it('configures the release only with SH_RELAY_CONTROL_URL', async () => {
    const off = depsFromEnv({ ...baseEnv, MOCA_RELAY_RELEASE_TOKEN: RELEASE });
    const on = depsFromEnv({
      ...baseEnv,
      SH_RELAY_CONTROL_URL: URL_,
      MOCA_RELAY_RELEASE_TOKEN: RELEASE,
    });
    try {
      expect('relayRelease' in off.config).toBe(false);
      expect(on.config.relayRelease).toEqual({ url: URL_, token: RELEASE });
    } finally {
      await off.close?.();
      await on.close?.();
    }
  });

  it.each([
    ['SH_EXCHANGE_TOKEN', { SH_EXCHANGE_TOKEN: RELEASE }],
    ['SH_OPERATOR_INFERENCE_TOKEN', { SH_OPERATOR_INFERENCE_TOKEN: RELEASE }],
    ['SH_TEST_USER_SECRET', { SH_TEST_USERS: '1', SH_TEST_USER_SECRET: RELEASE }],
  ])('refuses to boot with a release bearer equal to %s', (_name, over) => {
    let msg = '';
    try {
      depsFromEnv({
        ...baseEnv,
        ...over,
        SH_RELAY_CONTROL_URL: URL_,
        MOCA_RELAY_RELEASE_TOKEN: RELEASE,
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(
      /MOCA_RELAY_RELEASE_TOKEN must differ from every other control-plane secret/,
    );
    expect(msg).not.toContain(RELEASE);
  });

  it('compares against every one of CONTROL_PLANE_SECRETS but itself', async () => {
    // Each secret in turn equal to the release bearer, through the same env depsFromEnv reads.
    for (const name of CONTROL_PLANE_SECRETS.filter((n) => n !== 'MOCA_RELAY_RELEASE_TOKEN')) {
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        SH_RELAY_CONTROL_URL: URL_,
        MOCA_RELAY_RELEASE_TOKEN: RELEASE,
      };
      env[name] = RELEASE;
      let msg = '';
      let deps: ReturnType<typeof depsFromEnv> | undefined;
      try {
        deps = depsFromEnv(env);
      } catch (e) {
        msg = (e as Error).message;
      }
      await deps?.close?.();
      // A secret whose own boot check refuses the value first refuses the boot all the same.
      expect(msg, name).not.toBe('');
    }
  });
});

describe('depsFromEnv: the hosts store at start (#1210, plan 4c D1)', () => {
  it("loads hosts.json's narrowings and drains into the host registry before any inventory", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-main-hosts-'));
    const drain = { graceSeconds: 60, reason: 'reboot', by: 'github:1', since: 1 };
    writeFileSync(
      join(dir, 'hosts.json'),
      JSON.stringify({
        hosts: {
          'kvm-1': { limits: { activeLimit: 1, by: 'github:1', since: 1 } },
          'kvm-2': { drain },
        },
      }),
    );
    const deps = depsFromEnv({ ...baseEnv, SH_PROVENANCE_DIR: dir });
    try {
      expect(deps.hosts!.narrowing('kvm-1')).toEqual({ activeLimit: 1 });
      expect(deps.hosts!.drain('kvm-2')).toEqual(drain);
      expect([...deps.hosts!.draining()]).toEqual(['kvm-2']);
    } finally {
      await deps.close?.();
    }
  });
});

describe('depsFromEnv against a Redis that starts AFTER the control plane (#423, spike finding F2)', () => {
  it('fails readyz fast, keeps reconnecting, and never logs the Redis password', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const port = await freePort();
    const deps = depsFromEnv({
      ...baseEnv,
      REDIS_URL: `redis://:topsecret@127.0.0.1:${port}`, // notsecret
    });
    let server: Server | undefined;
    const sockets = new Set<Socket>();
    try {
      // Refused at once, before the index is read: a readyz that read it would be answered by its
      // 500 ms probe bound instead, which the `get` spy rules out.
      const get = vi.spyOn(deps.index, 'get');
      expect(await codeOf(() => HANDLERS.readyz!(ctx(), deps))).toBe('redis_unavailable');
      expect(get).not.toHaveBeenCalled();
      get.mockRestore();
      expect(deps.redisReady?.()).toBe(false);

      // "Redis" comes up. It need not speak RESP: accepting and dropping every connection is enough
      // to count reconnect attempts, and two prove the client retries rather than giving up.
      let connections = 0;
      server = createServer((sock) => {
        connections++;
        sockets.add(sock);
        sock.destroy();
      });
      await new Promise<void>((resolve) => server!.listen(port, '127.0.0.1', resolve));
      await until(() => connections >= 2);

      const logged = errors.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
      expect(logged).toContain('[control-plane] redis client error');
      expect(logged).not.toContain('topsecret');
    } finally {
      await deps.close?.();
      for (const s of sockets) s.destroy();
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      errors.mockRestore();
    }
  });
});

describe('redisReconnectStrategy (#434)', () => {
  // The strategy is the whole difference between a control plane that recovers when Redis comes up
  // after it and one stuck failing /readyz until someone restarts the pod (#423, spike F2). node-redis
  // gives up on a refused FIRST connect under its default, and any strategy may give up by returning
  // an Error or false -- so pin both the shape of the backoff and that it is actually wired in.
  it('backs off 100 ms per retry up to 2 s, and never gives up', () => {
    expect(redisReconnectStrategy(0)).toBe(0);
    expect(redisReconnectStrategy(1)).toBe(100);
    expect(redisReconnectStrategy(5)).toBe(500);
    expect(redisReconnectStrategy(20)).toBe(2000);
    for (const retries of [21, 100, 10_000, 1_000_000]) {
      const delay = redisReconnectStrategy(retries);
      expect(typeof delay, `retries=${retries}`).toBe('number');
      expect(delay, `retries=${retries}`).toBe(2000);
    }
  });

  it('is the strategy the control plane`s client is built with, not node-redis`s default', () => {
    const opts = redisClientOptions('redis://127.0.0.1:6379');
    expect(opts.url).toBe('redis://127.0.0.1:6379');
    expect(opts.socket.reconnectStrategy).toBe(redisReconnectStrategy);
  });
});

describe('SH_TEST_USERS (ADR-0045)', () => {
  const SECRET = 'test-user-secret-0123456789'; // notsecret

  it('is 0 by default, so the test-login path is off', () => {
    expect(configFromEnv(baseEnv).testUsers).toBe(0);
  });

  it('is read with its secret', () => {
    const c = configFromEnv({ ...baseEnv, SH_TEST_USERS: '10', SH_TEST_USER_SECRET: SECRET });
    expect(c.testUsers).toBe(10);
  });

  // The whole feature is a login path for an arbitrary subject: without a secret it must not boot.
  it('refuses to boot with test users and no secret', () => {
    expect(() => configFromEnv({ ...baseEnv, SH_TEST_USERS: '10' })).toThrow(
      /SH_TEST_USER_SECRET is required/,
    );
  });

  it('refuses a short secret, and a secret with no test users', () => {
    expect(() =>
      configFromEnv({ ...baseEnv, SH_TEST_USERS: '2', SH_TEST_USER_SECRET: 'short' }),
    ).toThrow(/at least/);
    expect(() => configFromEnv({ ...baseEnv, SH_TEST_USER_SECRET: SECRET })).toThrow(
      /SH_TEST_USERS is not/,
    );
  });

  // ADR-0045 refused this pairing while a test:N subject could never be enrolled. That half
  // changed: SUBJECT_RE admits test:<n> and SH_SANDBOX_TEST_USERS_ENROLLED enrols the range, so
  // the profile can serve browser-free logins -- which is what an sbx-only dev stack wants.
  it('is carried on the sandbox profile, where enrollment is the login gate', () => {
    const sandboxEnv = {
      ...baseEnv,
      SH_CREDENTIAL_KEK: undefined,
      SH_ROUTE_PROFILE: 'sandbox',
      SH_ALLOWED_SUBJECTS: 'github:1',
      SH_SANDBOX_TEMPLATES: JSON.stringify([
        { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
      ]),
      SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
    };
    const enrolled = {
      ...sandboxEnv,
      SH_TEST_USERS: '10',
      SH_TEST_USER_SECRET: SECRET,
      SH_SANDBOX_TEST_USERS_ENROLLED: 'true',
    };
    const c = configFromEnv(enrolled);
    expect(c.routeProfile).toBe('sandbox');
    expect(c.testUsers).toBe(10);
    // Naming the subjects by hand is the other way in, and it must work for exactly the subjects
    // named: a count is not enrollment.
    const named = configFromEnv({
      ...sandboxEnv,
      SH_ALLOWED_SUBJECTS: 'github:1,test:1',
      SH_TEST_USERS: '10',
      SH_TEST_USER_SECRET: SECRET,
    });
    expect(named.testUsers).toBe(10);
    // The flag must not be silently inert here either: no count, no boot.
    expect(() => configFromEnv({ ...sandboxEnv, SH_SANDBOX_TEST_USERS_ENROLLED: 'true' })).toThrow(
      /needs SH_TEST_USERS/,
    );
  });

  // The converse of the flag check, and the reason ADR-0045 refused the pairing outright: on this
  // profile enrollment IS the login gate, so a count with nothing enrolling it mounts a route that
  // answers not_enrolled to every call. Refuse at boot instead, as the old rule did.
  it('refuses a count on the sandbox profile that nothing enrols', () => {
    const sandboxEnv = {
      ...baseEnv,
      SH_CREDENTIAL_KEK: undefined,
      SH_ROUTE_PROFILE: 'sandbox',
      SH_ALLOWED_SUBJECTS: 'github:1',
      SH_SANDBOX_TEMPLATES: JSON.stringify([
        { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
      ]),
      SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
    };
    expect(() =>
      configFromEnv({ ...sandboxEnv, SH_TEST_USERS: '10', SH_TEST_USER_SECRET: SECRET }),
    ).toThrow(/needs its subjects enrolled/);
    // Validated on this profile as on the harness one, rather than later in testUserProvider.
    expect(() =>
      configFromEnv({
        ...sandboxEnv,
        SH_TEST_USERS: '10',
        SH_TEST_USER_SECRET: undefined,
        SH_SANDBOX_TEST_USERS_ENROLLED: 'true',
      }),
    ).toThrow(/SH_TEST_USER_SECRET/);
    // An entry outside 1..N is not enrollment, because the login refuses it too: taking the `test:`
    // prefix for enrollment would boot a stack whose every test login answers not_enrolled, which
    // is the state this guard exists to prevent.
    // (`test:abc` is not one of these cases: SUBJECT_RE refuses it when the list is parsed, long
    // before this guard, with its own message.)
    // `test:01` is the same class and the one the regex lets through: Number('01') is 1, but
    // principalFor mints `test:1` and enrollment compares the list entry verbatim, so a stack
    // accepted on it would refuse every test login. Both lists are checked, since both enrol.
    for (const subjects of [
      'github:1,test:0',
      'github:1,test:11',
      'github:1,test:01',
      'github:1,test:007',
    ]) {
      expect(() =>
        configFromEnv({
          ...sandboxEnv,
          SH_ALLOWED_SUBJECTS: subjects,
          SH_TEST_USERS: '10',
          SH_TEST_USER_SECRET: SECRET,
        }),
      ).toThrow(/needs its subjects enrolled/);
    }
  });

  // The guard must ask about enrollment exactly as the login gate does, or it refuses a stack that
  // works. onAllowList admits the allow list OR an admin, and a test user's roles come from
  // SH_ADMIN_SUBJECTS -- a path users-and-roles.md documents -- so this pairing logs in today and
  // must still boot. Asserted against isEnrolled itself, not just the absence of a throw, so the
  // two cannot drift apart.
  it('accepts a sandbox-profile count enrolled only by SH_ADMIN_SUBJECTS', () => {
    const sandboxEnv = {
      ...baseEnv,
      SH_CREDENTIAL_KEK: undefined,
      SH_ROUTE_PROFILE: 'sandbox',
      SH_ALLOWED_SUBJECTS: 'github:1',
      SH_SANDBOX_TEMPLATES: JSON.stringify([
        { id: 'default', worker: 'sbx_default', description: 'bash', tools: ['bash'] },
      ]),
      SH_SANDBOX_EXEC_ENDPOINT: 'sbx-exec.apps.example.invalid:443',
      SH_TEST_USERS: '10',
      SH_TEST_USER_SECRET: SECRET,
    };
    const admin = { ...sandboxEnv, SH_ADMIN_SUBJECTS: 'test:1' };
    const c = configFromEnv(admin);
    expect(c.testUsers).toBe(10);
    // The login this boot now allows: roles come from SH_ADMIN_SUBJECTS, and isEnrolled says yes.
    const roles = rolesFor('test:1', ['test:1']);
    expect(roles).toEqual(['admin']);
    expect(isEnrolled('test:1', roles, c, false)).toBe(true);
    // Negative control: the same stack without the admin entry is refused, so the case above is
    // the admin path passing the guard and not the guard having stopped refusing.
    expect(() => configFromEnv(sandboxEnv)).toThrow(/needs its subjects enrolled/);
    // And an admin entry outside the count enrols nothing, as in the allow list.
    expect(() => configFromEnv({ ...sandboxEnv, SH_ADMIN_SUBJECTS: 'test:11' })).toThrow(
      /needs its subjects enrolled/,
    );
    // The refusal names the third way out, or an operator on this path cannot find it.
    expect(() => configFromEnv(sandboxEnv)).toThrow(/SH_ADMIN_SUBJECTS/);
  });
});

describe('the k8s credentials volume as the control plane sees it (ADR-0045)', () => {
  // The k8s-kind-e2e failure on #620: the test-user secret was projected from moca-mu1 as a
  // required item, so with test users OFF the key was written EMPTY -- and credentialValue returns
  // "unset" only for ENOENT, throwing on an empty file. The control plane crash-looped before
  // identity.ts ran. A setup.sh test cannot catch it (the mock starts no pod), so assert the
  // boundary here: a directory shaped like the mounted volume.
  const volume = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sh-cp-vol-'));
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), value);
    return dir;
  };
  const base = {
    SH_SESSION_TOKEN_PRIVATE_KEY: 'priv\n',
    SH_CREDENTIAL_KEK: 'kek\n',
    SH_EXCHANGE_TOKEN: 'xchg\n',
  };

  it('boots with test users OFF, when the secret is simply ABSENT', () => {
    const dir = volume(base);
    const env = withCredentials({ CREDENTIALS_DIRECTORY: dir }, CONTROL_PLANE_SECRETS);
    expect(env.SH_TEST_USER_SECRET).toBeUndefined();
    // ...and that absence is what configFromEnv reads as "no test users".
    expect(testUsersFromEnv(env.SH_TEST_USERS)).toBe(0);
  });

  // The regression itself: this is what the previous head mounted.
  it('refuses to boot when the secret is present but EMPTY', () => {
    const dir = volume({ ...base, SH_TEST_USER_SECRET: '' });
    expect(() => withCredentials({ CREDENTIALS_DIRECTORY: dir }, CONTROL_PLANE_SECRETS)).toThrow(
      /SH_TEST_USER_SECRET.*is empty/,
    );
  });

  it('reads the secret when test users are on', () => {
    const secret = 'a'.repeat(32); // notsecret
    const dir = volume({ ...base, SH_TEST_USER_SECRET: `${secret}\n` });
    const env = withCredentials({ CREDENTIALS_DIRECTORY: dir }, CONTROL_PLANE_SECRETS);
    expect(env.SH_TEST_USER_SECRET).toBe(secret);
    expect(testUserSecretFromEnv(env.SH_TEST_USER_SECRET, 10)).toBe(secret);
  });
});

describe('the inference listener`s env (MI1 §15, decision D1)', () => {
  // Only the two fields checkGrantRedemption reads: a full CpConfig fixture here would assert
  // against a config no deployment builds.
  const baseConfig = { tenancy: 'single' } as CpConfig;

  it('parses host:port and derives the URL a worker dials', () => {
    expect(inferenceAddrFromEnv({ MOCA_INFERENCE_ADDR: '127.0.0.1:3129' })).toEqual({
      host: '127.0.0.1',
      port: 3129,
    });
    expect(inferenceAddrFromEnv({})).toBeUndefined();
    expect(() => inferenceAddrFromEnv({ MOCA_INFERENCE_ADDR: '3129' })).toThrow(/host:port/);
    expect(inferenceUrlFromEnv({ MOCA_INFERENCE_ADDR: '127.0.0.1:3129' })).toBe(
      'http://127.0.0.1:3129',
    );
    // A wildcard bind cannot be dialled, so it derives nothing and the URL must be given.
    expect(inferenceUrlFromEnv({ MOCA_INFERENCE_ADDR: '0.0.0.0:3129' })).toBeUndefined();
    expect(
      inferenceUrlFromEnv({
        MOCA_INFERENCE_ADDR: '0.0.0.0:3129',
        MOCA_INFERENCE_URL: 'http://cp:3129',
      }),
    ).toBe('http://cp:3129');
  });

  it('refuses a URL carrying a path, which the listener would count twice', () => {
    expect(() => inferenceUrlFromEnv({ MOCA_INFERENCE_URL: 'http://cp:3129/v1' })).toThrow(/path/);
  });

  it('refuses multi tenancy without a ring or a URL, and a listener without a ring', () => {
    const multi = { ...baseConfig, tenancy: 'multi' as const, inferenceUrl: 'http://cp:3129' };
    expect(() => checkGrantRedemption(multi, false, true)).toThrow(/MOCA_GRANT_SIGNING_KEY/);
    expect(() => checkGrantRedemption({ ...multi, inferenceUrl: undefined }, true, true)).toThrow(
      /MOCA_INFERENCE_ADDR/,
    );
    expect(() => checkGrantRedemption({ ...baseConfig, tenancy: 'single' }, false, true)).toThrow(
      /MOCA_GRANT_SIGNING_KEY/,
    );
    // A URL with no ADDR: `inferenceUrlFromEnv` is satisfied by MOCA_INFERENCE_URL alone, but the
    // listener binds only when ADDR is set, so this would hand out grants aimed at nothing.
    expect(() => checkGrantRedemption(multi, true, false)).toThrow(/MOCA_INFERENCE_ADDR/);
    // Today's deployments: single tenancy, no ring, no listener -- nothing refuses.
    expect(() =>
      checkGrantRedemption({ ...baseConfig, tenancy: 'single' }, false, false),
    ).not.toThrow();
    expect(() => checkGrantRedemption(multi, true, true)).not.toThrow();
  });
});
