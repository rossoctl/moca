import { generateKeyPairSync } from 'node:crypto';
import { bundleKey } from '@moca/config-bundle';
import { InMemoryCredentialStore, parseCredentialBody } from '../../src/credential-store.js';
import type { CpConfig, CpDeps, RequestCtx } from '../../src/handlers.js';
import { OwnershipIndex } from '../../src/ownership.js';
import { MemorySandboxStore } from '../../src/sandbox-store.js';
import { MemoryEgressStore } from '../../src/egress-log.js';
import { MemoryRefreshStore, type AuditFields } from '../../src/refresh-store.js';
import { makeSigner, publicKeyFromBase64, type TokenClaims } from '../../src/token.js';
import { MemoryTurnQueue } from '../../src/turn-queue.js';
import { NotifyStore } from '../../src/notify-store.js';
import { TurnStore } from '../../src/turn-store.js';
import { fakeBundleRedis, fakeRedis } from './fake-redis.js';
import { StubIdentity } from './stub-identity.js';

/** Fixed epoch ms, so nothing in these suites depends on the wall clock. */
export const NOW_MS = 1_757_000_000_000;

/**
 * One configured template host (SH_TEMPLATE_HOSTS), for the suites that create templates: a
 * deployment with none refuses a create (no_build_host, #1142). No test reports as it, so it adds
 * no placement and no egress host of its own.
 */
export const BUILD_HOST = [{ id: 'build-host', token: 'e'.repeat(64) }];

/**
 * A paused leaf result EXACTLY as the harness stores one: `toResultRecord`
 * (`harness/src/leaf-result-store.ts`) nests the gate id under `gate`, and nothing writes a
 * top-level `gateId`. One helper rather than a literal per suite, because a fixture that invented
 * the top-level shape is what let `pausedGateId` read `null` for every real paused turn with every
 * test green.
 */
export const pausedResult = (gateId: number, summary = 's', proposedAction = 'p'): string =>
  JSON.stringify({
    status: 'paused',
    gate: { gateId, summary, proposed_action: proposedAction },
  });

export type TestDeps = CpDeps & {
  publicKeyBase64: string;
  /** The fake's audit-stream map, for asserting what was audited. */
  streams: Map<string, Record<string, string>[]>;
  /** The memory refresh store's audit array, for asserting what was audited (B14). */
  refreshAudit: AuditFields[];
  /** ...and its separate stream for refusals of a token nobody issued. */
  refreshAnonAudit: AuditFields[];
  /** Captured audit log lines; land here instead of stdout under tests. */
  logLines: Array<Record<string, unknown>>;
  /** The fake's plain string keys (a session's data-plane affinity, a leaf result). */
  kv: Map<string, string>;
};

/**
 * A CpDeps wired entirely to in-memory fakes. `config` is MERGED over the defaults, so a caller
 * overrides one field without restating the rest -- restating it is how a test ends up asserting
 * against a config the deployment would never have.
 *
 * The signing keypair is GENERATED per call, never embedded: a committed Ed25519 private key would be
 * a gitleaks finding on the blob, which no later `# notsecret` comment can retract.
 */
export function makeDeps(
  over: Partial<Omit<CpDeps, 'config'>> & {
    config?: Partial<CpConfig>;
    withStreams?: boolean;
    /**
     * Overridable because a caller-supplied `index` brings its OWN fake Redis: left at the default
     * this would point at a different fake than the one `index` writes to, so every audit-stream
     * assertion would read a permanently empty map and could never fail. See the note at the end of
     * this function.
     */
    streams?: Map<string, Record<string, string>[]>;
  } = {},
): TestDeps {
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = makeSigner(privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
  const fake = fakeRedis();
  const { config: configOver, withStreams: _withStreams, ...rest } = over;
  const config: CpConfig = {
    apiTokenTtlSeconds: 3600,
    sessionTokenTtlSeconds: 300,
    refreshIdleTtlSeconds: 30 * 86_400,
    refreshMaxTtlSeconds: 90 * 86_400,
    refreshReuseGraceSeconds: 30,
    allowOperatorFallback: false,
    injectorConfigured: false,
    testUsers: 0,
    sandboxNamespace: 'default',
    sandboxTiers: null,
    bundleSubjectBytes: 16 * 1024 * 1024,
    bundleTotalBytes: 64 * 1024 * 1024,
    asyncQueuedPerOwner: 50,
    gateDeadlineS: 0,
    tenancy: 'single',
    turnRecordTtlSeconds: 86_400 + 3_600,
    turnSummaryBytes: 2048,
    grantTtlS: 300,
    turnMaxS: 1800,
    // Empty allow = notifications off, which is what every suite that is not about them wants.
    notify: { allow: [], minIntervalS: 5, perHour: 60, failMax: 10 },
    sandbox: {
      // Off by default: the suites that want the test-user range enrolled say so (sandbox-config,
      // combined-enrollment).
      testUsersEnrolled: false,
      templates: [
        {
          id: 'default',
          worker: 'sbx_default',
          description: 'bash, git, Python 3',
          tools: ['bash', 'git', 'python3'],
        },
        { id: 'node22', worker: 'sbx_node22', description: 'Node 22', tools: ['node'] },
      ],
      allowedSubjects: ['github:1234', 'github:9999'],
      lifetimeS: 7 * 86_400,
      maxLifetimeS: 30 * 86_400,
      slideOnActivity: true,
      retentionS: 14 * 86_400,
      tokenTtlS: 900,
      maxPerSubject: 3,
      maxTotal: 40,
      maxConcurrentCreates: 16,
      issuer: 'sbx-control-plane',
      execEndpoint: 'sbx-exec.apps.example.invalid:443',
      modesAllowed: new Set(['per-exec', 'lease'] as const),
      idleCeilingS: 1800,
      cacheDropCeilingS: 1800,
    },
    ...configOver,
  };
  const refresh = new MemoryRefreshStore({
    idleTtlS: config.refreshIdleTtlSeconds,
    maxTtlS: config.refreshMaxTtlSeconds,
    graceS: config.refreshReuseGraceSeconds,
  });
  const logLines: Array<Record<string, unknown>> = [];
  const base: TestDeps = {
    index: new OwnershipIndex(fake.redis),
    credentials: new InMemoryCredentialStore(),
    bundles: fakeBundleRedis(),
    sandboxes: new MemorySandboxStore(),
    egress: new MemoryEgressStore(),
    identity: new StubIdentity({ subject: 'github:1234', displayName: 'Alice', roles: [] }),
    signer,
    refresh,
    refreshAudit: refresh.audit,
    refreshAnonAudit: refresh.anonAudit,
    publicKeyBase64: signer.publicKeyBase64,
    verifyKeys: new Map([[signer.kid, publicKeyFromBase64(signer.publicKeyBase64)]]),
    streams: fake.streams,
    kv: fake.strings,
    config,
    now: () => NOW_MS,
    newId: () => 'sid-fixed',
    log: (line) => logLines.push(line),
    logLines,
    turns: new TurnStore(fake.redis, { resultTtlSeconds: 86_400, ttlMarginSeconds: 3_600 }),
    notify: new NotifyStore(fake.redis),
    turnQueue: new MemoryTurnQueue(),
    leafResults: { get: async (k: string) => fake.strings.get(k) ?? null },
  };
  // A caller-supplied `index` brings its own fake, so `streams` must follow it or an audit assertion
  // would read the wrong map.
  return { ...base, ...rest };
}

export const ctx = (over: Partial<RequestCtx> = {}): RequestCtx => ({
  params: {},
  query: new URLSearchParams(),
  body: undefined,
  ...over,
});

// Only the claims a handler reads. The double assertion is deliberate: a partial literal is a TS2352
// error against the full TokenClaims, and filling in iss/aud/iat/exp/jti here would imply these
// principals came from a verified token, which they did not -- the router is what produces those.
export const alice = {
  sub: 'github:1234',
  tenant: 'github:1234',
  roles: [],
  scope: ['api'],
} as unknown as TokenClaims;
export const bob = {
  sub: 'github:9999',
  tenant: 'github:9999',
  roles: [],
  scope: ['api'],
} as unknown as TokenClaims;
export const admin = {
  sub: 'github:1',
  tenant: 'github:1',
  roles: ['admin'],
  scope: ['api'],
} as unknown as TokenClaims;

/** Return the CpError code a call throws. Fails loudly if it does not throw at all. */
export async function codeOf(fn: () => Promise<unknown> | unknown): Promise<string> {
  try {
    await fn();
  } catch (e) {
    return (e as { code: string }).code;
  }
  throw new Error('expected a throw');
}

/** Make a digest exist in the fake bundle store, as a prior POST /v1/config-bundles would. */
export function seedBundle(deps: CpDeps, digest: string): void {
  (deps.bundles as ReturnType<typeof fakeBundleRedis>).store.set(bundleKey(digest), 'stored');
}

/** Store an inference credential. Defaults are the ones every suite here assumes. */
export async function seedCredential(
  deps: CpDeps,
  subject = 'github:1234',
  name = 'my-anthropic',
  over: Record<string, unknown> = {},
): Promise<void> {
  await deps.credentials.put(
    subject,
    parseCredentialBody(name, {
      kind: 'bearer',
      consumer: 'inference',
      destination: { hosts: ['litellm.internal'] },
      endpoint: 'https://litellm.internal/v1',
      secret: { token: 'sk-fake' }, // notsecret
      ...over,
    }),
  );
}
