import { ProvenanceStore } from './provenance.js';
import { FilePolicyStore } from './template-policy-store.js';
import { HostRegistry } from './host-handlers.js';
import { RedisBuildOwners, type OwnerRedisLike } from './build-owner.js';
import { RedisHostFenceStore, type HostFenceRedisLike } from './host-fence.js';
import { templateHostsFromEnv, workerTokensEnabled, workerTokensFromEnv } from './host-config.js';
import { DEFAULT_COPY_DISK_MARGIN_GB } from './distribution.js';
import type { PolicyStore } from './template-policy.js';
import { MembersStore } from './members.js';
import { HostLimitsStore } from './host-limits.js';
import { resumeMigrations } from './migration-handlers.js';
import { MigrationStore } from './migrations.js';
import {
  FileTemplateCatalog,
  redisPresenceReader,
  type PresenceRedisLike,
  type TemplateCatalog,
} from './template-catalog.js';
import { createClient } from 'redis';
import type { BundleRedisLike } from '@moca/config-bundle';
import { fileURLToPath } from 'node:url';
import type { KeyObject } from 'node:crypto';
import { defaultAuditLog } from './audit-log.js';
import { defaultNewId } from './handler-util.js';
import type { BundleBudgetRedisLike } from './bundle-budget.js';
import { keksFromBase64 } from './envelope.js';
import {
  UnavailableCredentialStore,
  type CredentialStore,
  type InferenceAuthHeader,
} from './credential-store.js';
import { directModeMismatch } from './exchange.js';
import { FileCredentialStore } from './file-store.js';
import { startInferenceProxy } from './inference-proxy.js';
import {
  adminSubjectsFromEnv,
  INSTALLER_SUBJECT,
  GithubOAuthProvider,
  namesEnrolledTestUser,
  TestUserProvider,
  testUsersFromEnv,
  testUserSecretFromEnv,
  type IdentityProvider,
} from './identity.js';
import { MAX_PENDING_LOGINS_PER_SOURCE, OidcProvider } from './oidc.js';
import { K8sSecretStore } from './k8s-secret-store.js';
import { defaultRunKubectl } from './kubectl.js';
import { OwnershipIndex, type CpRedisLike } from './ownership.js';
import { RedisRefreshStore, type RefreshRedisLike } from './refresh-redis.js';
import { startControlPlane } from './server.js';
import type { CpConfig, CpDeps } from './handlers.js';
import { keyIdFor, makeSigner, parseKeyset, publicKeyFromBase64 } from './token.js';
import { resolveVersion } from './version.js';
import { VaultCredentialStore, vaultTokenSource } from './vault-store.js';
import { withCredentials } from './systemd-credentials.js';
import { relayReleaseFromEnv } from './relay-release.js';
import { mySettingsEnvSet } from './my-settings.js';
import { redisUrlHasCredential, settingsEnvSet } from './settings.js';
import { parseSandboxTiers } from './sandbox-tiers.js';
import {
  routeProfileFromEnv,
  sandboxConfigFromEnv,
  sessionTemplatesFromEnv,
} from './sandbox-config.js';
import { RedisSandboxStore, type SandboxRedisLike } from './sandbox-redis.js';
import { RedisEgressStore, type EgressRedisLike } from './egress-log.js';
import { readTenancy } from './tenancy.js';
import { refuseMisnamedIdentityProvider } from './identity-switch.js';
import { TurnStore } from './turn-store.js';
import { resultTtlSeconds, TURN_RECORD_TTL_MARGIN_SECONDS } from './turn-record.js';
import { RedisTurnQueue } from './turn-queue.js';
import { startGateSweep } from './gate-sweep.js';
import { guardSchemaVersion } from './schema-version.js';
import type { ResultRedisLike } from './turn-result.js';
import { parseDestination } from './egress-destination.js';
import { NotifyStore } from './notify-store.js';
import { startNotifySweep } from './notify-sweep.js';
import {
  DEFAULT_FAILOVER_MARGIN_S,
  DEFAULT_OWNER_LIVE_S,
  FailoverMemory,
  OWNER_LIVE_MIN_S,
  startFailoverSweep,
} from './failover.js';
import { WantedWake } from './wanted-wake.js';

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) {
    // Fail at STARTUP. A control plane that booted without a KEK would accept credential writes it
    // cannot encrypt; one without an exchange token would 401 every turn from a healthy-looking pod.
    throw new Error(`${name} is required`);
  }
  return v;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

/**
 * An optional absolute http(s) URL, trailing slashes dropped. A malformed value fails STARTUP: a
 * control plane advertising a harness URL no client can use would fail every user's first turn.
 */
function urlEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  protocols: readonly string[] = ['http:', 'https:'],
): string | undefined {
  const v = env[name];
  if (!v) return undefined;
  const label = protocols.length === 1 ? protocols[0]!.replace(':', '') : 'http(s)';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${name} must be an absolute ${label} URL, got "${v}"`);
  }
  if (!protocols.includes(u.protocol))
    throw new Error(`${name} must be an absolute ${label} URL, got "${v}"`);
  let end = v.length;
  // A loop, not /\/+$/: that regex is quadratic on a long run of slashes (CodeQL js/polynomial-redos).
  while (end > 0 && v.charCodeAt(end - 1) === 0x2f) end--;
  return v.slice(0, end);
}

/** A byte budget: unset means the default, anything but a positive integer refuses to boot. */
function byteBudgetEnv(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  if (!/^[1-9][0-9]*$/.test(v))
    throw new Error(`${name} must be a positive integer (bytes), got "${v}"`);
  return Number(v);
}

/**
 * A non-negative integer count. Unset means the default; anything else refuses to boot. Distinct
 * from intEnv because ZERO is meaningful for the async quota -- an operator who writes 0 means "no
 * async turns on this deployment", and silently serving 50 instead would be the opposite of the ask.
 */
function countEnv(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  if (!/^(0|[1-9][0-9]*)$/.test(v))
    throw new Error(`${name} must be a non-negative integer, got "${v}"`);
  return Number(v);
}

/**
 * Like countEnv, but 0 refuses to boot: unlike the async quota, 0 reads as "unlimited" to an
 * operator for these two notification settings, and taking it literally would silently mute every
 * owner forever.
 */
function positiveCountEnv(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const n = countEnv(env, name, def);
  if (n === 0) throw new Error(`${name} must not be 0: 0 would mute every subject permanently`);
  return n;
}

function turnRecordTtlFromEnv(env: NodeJS.ProcessEnv): number {
  // `resultTtlSeconds` is the one parse of this variable, shared with the worker that writes the
  // same results (`server.ts:52`): one deployment, one meaning.
  return resultTtlSeconds(env) + TURN_RECORD_TTL_MARGIN_SECONDS;
}

/**
 * `SH_TRUSTED_PROXY_HOPS`: how many reverse proxies in front of the control plane append the
 * address they saw to X-Forwarded-For (server.ts clientSource). 0, the default, trusts the header
 * not at all; behind an OpenShift Route it is 1. A malformed value refuses to boot: too high a
 * count would let a client choose its own source, too low would lump every client behind the proxy
 * into one.
 */
function trustedProxyHopsFromEnv(env: NodeJS.ProcessEnv): number {
  return countEnv(env, 'SH_TRUSTED_PROXY_HOPS', 0);
}

/**
 * `SH_COPY_DISK_MARGIN_GB` (host failover §5): the free disk, whole GiB, a host keeps above its
 * floor after a copy, or the copy is not assigned. A malformed value refuses to boot.
 */
function copyDiskMarginFromEnv(env: NodeJS.ProcessEnv): { copyDiskMarginGb: number } {
  return {
    copyDiskMarginGb: countEnv(env, 'SH_COPY_DISK_MARGIN_GB', DEFAULT_COPY_DISK_MARGIN_GB),
  };
}

/**
 * The crash takeover settings (host failover §6.4):
 *
 *   SH_FAILOVER                 1: orphaned builds move to another host once T_fence has passed.
 *                               Unset, 0 or empty: off (the hosts' fence reports are still kept).
 *                               1 needs SH_WORKER_TOKENS=1: the move rides on the token's epoch.
 *   SH_FAILOVER_MARGIN_SECONDS  added to the largest reported fence time; whole, default 30.
 *   SH_OWNER_LIVE_SECONDS       how long a relay's live marker holds off an orphan or a move; whole,
 *                               at least OWNER_LIVE_MIN_S (90), default 90.
 *
 * Any other value refuses the boot, so a typo never leaves failover silently off or unsafe.
 */

function failoverFromEnv(env: NodeJS.ProcessEnv): {
  failover: boolean;
  failoverMarginS: number;
  ownerLiveS: number;
} {
  const on = env.SH_FAILOVER ?? '';
  if (on !== '' && on !== '0' && on !== '1') throw new Error('SH_FAILOVER must be 1 or 0');
  if (on === '1' && !workerTokensEnabled(env))
    throw new Error(
      'SH_FAILOVER=1 needs SH_WORKER_TOKENS=1: a move rides on the worker token epoch',
    );
  const ownerLiveS = countEnv(env, 'SH_OWNER_LIVE_SECONDS', DEFAULT_OWNER_LIVE_S);
  // Must stay above the relay's RELAY_LIVE_LOST_MS (60 s, sandbox-relay relay.ts): a relay whose
  // live writes fail drops the session 60 s after its last landed write, so the marker must outlast
  // that, or a still-attached worker's build could be marked and moved.
  if (ownerLiveS < OWNER_LIVE_MIN_S)
    throw new Error(
      `SH_OWNER_LIVE_SECONDS must be at least ${OWNER_LIVE_MIN_S}, got "${ownerLiveS}": ` +
        'the relay drops a session whose live writes fail only after 60 s, and the marker must outlast that',
    );
  return {
    failover: on === '1',
    failoverMarginS: countEnv(env, 'SH_FAILOVER_MARGIN_SECONDS', DEFAULT_FAILOVER_MARGIN_S),
    ownerLiveS,
  };
}

/**
 * `SH_IDENTITY_PROVIDER`: `github` (the default, unchanged behavior) or `oidc`. A near-miss
 * refuses to boot, as routeProfileFromEnv refuses one, rather than silently serving GitHub.
 * The oidc client secret arrives through withCredentials (CONTROL_PLANE_SECRETS), so it is a
 * systemd credential or a K8s secret, never a committed value.
 */
function identityProviderFromEnv(env: NodeJS.ProcessEnv): IdentityProvider {
  const adminSubjects = adminSubjectsFromEnv(env.SH_ADMIN_SUBJECTS);
  const kind = env.SH_IDENTITY_PROVIDER || 'github';
  if (kind === 'github') {
    return new GithubOAuthProvider({
      clientId: required(env, 'SH_GITHUB_CLIENT_ID'),
      adminSubjects,
    });
  }
  if (kind !== 'oidc') {
    throw new Error(`SH_IDENTITY_PROVIDER must be exactly 'github' or 'oidc'`);
  }
  const redirectUri = urlEnv(env, 'SH_OIDC_REDIRECT_URI');
  if (!redirectUri) throw new Error('SH_OIDC_REDIRECT_URI is required for the oidc provider');
  return new OidcProvider({
    issuer: required(env, 'SH_OIDC_ISSUER'),
    clientId: required(env, 'SH_OIDC_CLIENT_ID'),
    clientSecret: required(env, 'SH_OIDC_CLIENT_SECRET'),
    // The callback route's public URL, as registered with the provider; a mismatch is the one
    // misconfiguration every OIDC deployment hits first, so it is caught at boot, not mid-login.
    redirectUri,
    adminSubjects,
    // Login-time enrollment from the id_token's group claim (#1282): w3id emits `groups2`.
    // The enroll group needs the claim named; the provider refuses one without the other at boot.
    ...(env.SH_OIDC_GROUP_CLAIM ? { groupClaim: env.SH_OIDC_GROUP_CLAIM } : {}),
    ...(env.SH_OIDC_ENROLL_GROUP ? { enrollGroup: env.SH_OIDC_ENROLL_GROUP } : {}),
    ...(env.SH_OIDC_SCOPE ? { scope: env.SH_OIDC_SCOPE } : {}),
    // Live login starts one client address may hold (#716); 0 turns the bound off, for a
    // deployment whose clients all arrive from one address. A malformed value refuses to boot.
    maxPendingPerSource: countEnv(
      env,
      'SH_OIDC_MAX_PENDING_PER_SOURCE',
      MAX_PENDING_LOGINS_PER_SOURCE,
    ),
  });
}

/**
 * `SH_MODEL_CATALOG_HOSTS`: the hosts the model catalog may contact besides api.anthropic.com and
 * SH_DEFAULT_INFERENCE_ENDPOINT's (per-session model spec §4.1). Comma-separated, case-insensitive,
 * exact hostnames: a URL, a port or a path is refused at BOOT rather than silently never matching.
 */
function catalogHostsEnv(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const raw of (env.SH_MODEL_CATALOG_HOSTS ?? '').split(',')) {
    const h = raw.trim().toLowerCase();
    if (h === '') continue;
    if (URL.parse(`http://${h}`)?.hostname !== h || h.includes('@')) {
      throw new Error(
        `SH_MODEL_CATALOG_HOSTS entries must be bare hostnames (no scheme, port or path), got "${h}"`,
      );
    }
    out.push(h);
  }
  return out;
}

/**
 * `MOCA_NOTIFY_ALLOW`: the destinations a subject's notification sink may point at (#394).
 * Comma-separated `host[:port][/prefix]`, parsed by the same `parseDestination` the egress
 * allowlist uses. UNSET MEANS NOTIFICATIONS ARE OFF, and `PUT /v1/notifications` says so by name:
 * this is the only SSRF control on a user-supplied URL the control plane fetches, so it is
 * fail-closed. A malformed entry refuses to boot.
 */
function notifyFromEnv(env: NodeJS.ProcessEnv): CpConfig['notify'] {
  const allow = (env.MOCA_NOTIFY_ALLOW ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map((entry) => {
      try {
        return parseDestination(entry);
      } catch (err) {
        throw new Error(
          `MOCA_NOTIFY_ALLOW entries must be host[:port][/prefix], got "${entry}": ${String(err)}`,
        );
      }
    });
  // https: only, and validated rather than merely trimmed: a scheme-less typo would otherwise ship
  // as a non-navigable link inside every notification. Unset = no link, which is correct for a
  // deployment the phone cannot reach.
  const baseUrl = urlEnv(env, 'MOCA_NOTIFY_BASE_URL', ['https:']);
  return {
    allow,
    ...(baseUrl ? { baseUrl } : {}),
    // 0 is meaningful here: no minimum spacing between deliveries.
    minIntervalS: countEnv(env, 'MOCA_NOTIFY_MIN_INTERVAL_S', 5),
    perHour: positiveCountEnv(env, 'MOCA_NOTIFY_PER_HOUR', 60),
    failMax: positiveCountEnv(env, 'MOCA_NOTIFY_FAIL_MAX', 10),
  };
}

export function portFromEnv(env: NodeJS.ProcessEnv): number {
  return intEnv(env, 'SH_CONTROL_PLANE_PORT', 8080);
}

/**
 * `SH_CONTROL_PLANE_HOST`: the address to bind. Unset listens on every interface, as every existing
 * deployment does (a Kubernetes pod IP, a compose container). deploy/vm ships 127.0.0.1: the control
 * plane speaks plain HTTP, so on a VM it is reached through an SSH tunnel, not a public interface.
 */
export function hostFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  return env.SH_CONTROL_PLANE_HOST || undefined;
}

/** `MOCA_INFERENCE_ADDR` as `host:port`. Unset means the listener does not start at all. */
export function inferenceAddrFromEnv(
  env: NodeJS.ProcessEnv,
): { host: string; port: number } | undefined {
  const raw = env.MOCA_INFERENCE_ADDR;
  if (!raw) return undefined;
  const at = raw.lastIndexOf(':'); // lastIndexOf, so a bracketed IPv6 literal survives
  const port = at === -1 ? NaN : Number(raw.slice(at + 1));
  if (at < 1 || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`MOCA_INFERENCE_ADDR must be host:port, got "${raw}"`);
  }
  return { host: raw.slice(0, at), port };
}

/**
 * What a worker dials. Derived from the bind address when that names a concrete host, which covers
 * deploy/vm's loopback listener with no second setting; a wildcard bind cannot be dialled, so there
 * `MOCA_INFERENCE_URL` is the only answer.
 */
export function inferenceUrlFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.MOCA_INFERENCE_URL;
  if (explicit) {
    let path: string;
    try {
      path = new URL(explicit).pathname;
    } catch {
      throw new Error(`MOCA_INFERENCE_URL must be an absolute URL, got "${explicit}"`);
    }
    // A path here would be counted TWICE: the listener concatenates the credential's endpoint with
    // whatever path pi appends to this URL, so a prefix on this side lands in neither the right
    // place nor only once.
    if (path !== '/' && path !== '') {
      throw new Error(`MOCA_INFERENCE_URL must be an origin with no path, got "${explicit}"`);
    }
    return explicit;
  }
  const addr = inferenceAddrFromEnv(env);
  if (!addr || addr.host === '0.0.0.0' || addr.host === '::' || addr.host === '[::]') {
    return undefined;
  }
  return `http://${addr.host}:${addr.port}`;
}

/**
 * The boot contract that REPLACES ADR-0047's per-request `async_tenancy_unsupported` refusals.
 * Under `multi`, a real credential leaving the control plane must be structurally impossible rather
 * than refused case by case -- so a deployment either has a grant ring and somewhere to redeem, or
 * it does not boot. The precedent is `grantRingFromEnv` refusing a boot where the grant ring and the
 * session ring share a key id.
 */
export function checkGrantRedemption(
  config: CpConfig,
  hasGrantRing: boolean,
  addrSet: boolean,
): void {
  if (addrSet && !hasGrantRing) {
    throw new Error(
      'MOCA_INFERENCE_ADDR is set but MOCA_GRANT_SIGNING_KEY is not: the inference listener can ' +
        'verify nothing, so every request to it would be refused',
    );
  }
  if (config.tenancy !== 'multi') return;
  if (!hasGrantRing) {
    throw new Error(
      'MOCA_TENANCY=multi requires MOCA_GRANT_SIGNING_KEY: an async turn is handed grants rather ' +
        'than a credential (MI1 §6.6), and nothing can mint one without the ring',
    );
  }
  // ADDR as well as the url, and ADDR is the one that is never optional: the listener binds only
  // when ADDR is set, so MOCA_INFERENCE_URL alone would boot a deployment that hands every dequeue a
  // grant aimed at a port nothing in this process serves -- the same failure the bind-error exit
  // below refuses to run with, and nothing else implements the redeemer.
  if (!addrSet || !config.inferenceUrl) {
    throw new Error(
      'MOCA_TENANCY=multi requires MOCA_INFERENCE_ADDR (plus MOCA_INFERENCE_URL when the bind ' +
        'address is a wildcard): a worker holding a grant has nowhere to spend it',
    );
  }
}

/**
 * The settings that are secrets. On deploy/vm each arrives as a systemd credential
 * (`LoadCredential=`, MI1 §6.7) rather than an env line; everywhere else, as today, from the env.
 */
// prettier-ignore
export const CONTROL_PLANE_SECRETS = ['SH_SESSION_TOKEN_PRIVATE_KEY', 'SH_CREDENTIAL_KEK', 'SH_EXCHANGE_TOKEN', 'SH_OPERATOR_INFERENCE_TOKEN', 'SH_JANITOR_TOKEN', 'SH_INSTALLER_TOKEN', 'SH_TEST_USER_SECRET', 'SH_OIDC_CLIENT_SECRET', 'MOCA_GRANT_SIGNING_KEY', 'MOCA_RELAY_RELEASE_TOKEN'] as const;

/** The API, session and refresh token lifetimes, shared by both route profiles. */
function tokenTtlsFromEnv(
  env: NodeJS.ProcessEnv,
): Pick<
  CpConfig,
  | 'apiTokenTtlSeconds'
  | 'sessionTokenTtlSeconds'
  | 'refreshIdleTtlSeconds'
  | 'refreshMaxTtlSeconds'
  | 'refreshReuseGraceSeconds'
> {
  return {
    // 15 minutes: API tokens stay stateless, so their lifetime IS the revocation latency (B14 §2).
    apiTokenTtlSeconds: intEnv(env, 'SH_API_TOKEN_TTL_SECONDS', 900),
    // A session outlives a 5-minute token; POST /v1/sessions/{id}/token re-mints (spec §4.2).
    sessionTokenTtlSeconds: intEnv(env, 'SH_SESSION_TOKEN_TTL_SECONDS', 300),
    refreshIdleTtlSeconds: intEnv(env, 'SH_REFRESH_IDLE_TTL_SECONDS', 30 * 86_400),
    refreshMaxTtlSeconds: intEnv(env, 'SH_REFRESH_MAX_TTL_SECONDS', 90 * 86_400),
    refreshReuseGraceSeconds: intEnv(env, 'SH_REFRESH_REUSE_GRACE_SECONDS', 30),
  };
}

/**
 * MI1 §15's two grant lifetimes. Read on BOTH profiles -- the grant routes are harness-only, but
 * `CpConfig` is one type and a profile-specific default here would be a second place to keep the
 * numbers. Spread like `tokenTtlsFromEnv`, for the same reason.
 */
function grantTtlsFromEnv(env: NodeJS.ProcessEnv): Pick<CpConfig, 'grantTtlS' | 'turnMaxS'> {
  return {
    // 5 minutes. With no revocation list (§6.2 builds none deliberately), this IS the revocation
    // latency and the replay window of a stolen grant; the worker refreshes at half-life.
    grantTtlS: intEnv(env, 'MOCA_GRANT_TTL_S', 300),
    // 30 minutes, the deployment-wide ceiling on one turn. A turn's caps may ask for less; a caller
    // asking for more is clamped at mint rather than refused (async spec §5.4).
    turnMaxS: intEnv(env, 'MOCA_TURN_MAX_S', 1800),
  };
}

export function configFromEnv(env: NodeJS.ProcessEnv): CpConfig {
  // #338: the relay's control listener, on every profile; checked here, at boot, like the rest.
  const config = withRelayRelease(env, profileConfigFromEnv(env));
  // The effective-settings and my-settings reads' `default` source: which settings variables were
  // set (names only), the union of the two reads' lists.
  return {
    ...config,
    settingsEnv: [...new Set([...settingsEnvSet(env), ...mySettingsEnvSet(env)])],
    redisCredential: redisUrlHasCredential(env.REDIS_URL),
  };
}

/**
 * The `SH_TEMPLATE_HOSTS` ids, for the egress host list read before them (#1130: a template host
 * may list no curated worker). Parsed by templateHostsFromEnv, so a bad entry fails with its own
 * message; the token-distinctness check runs where the full list is read, with the other tokens.
 */
function templateHostIdsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return templateHostsFromEnv(env).map((h) => h.id);
}

function profileConfigFromEnv(env: NodeJS.ProcessEnv): CpConfig {
  required(env, 'SH_SESSION_TOKEN_PRIVATE_KEY');
  // Before SH_IDENTITY_PROVIDER is read here or in identityProviderFromEnv: a misspelled name
  // would otherwise leave it unset and serve github (#723).
  refuseMisnamedIdentityProvider(env);
  // The github client id belongs to the github provider only; an oidc deployment has
  // SH_OIDC_CLIENT_ID instead, and identityProviderFromEnv enforces that one (main.ts).
  if ((env.SH_IDENTITY_PROVIDER || 'github') === 'github') {
    required(env, 'SH_GITHUB_CLIENT_ID');
  }
  const profile = routeProfileFromEnv(env);
  if (profile === 'sandbox') return sandboxProfileConfig(env);
  keksFromBase64(required(env, 'SH_CREDENTIAL_KEK'));
  const config: CpConfig = {
    ...tokenTtlsFromEnv(env),
    trustedProxyHops: trustedProxyHopsFromEnv(env),
    templateHosts: templateHostsFromEnv(env, [env.SH_EXCHANGE_TOKEN ?? ''].filter(Boolean)),
    ...workerTokensFromEnv(env),
    ...copyDiskMarginFromEnv(env),
    ...failoverFromEnv(env),
    ...grantTtlsFromEnv(env),
    exchangeToken: required(env, 'SH_EXCHANGE_TOKEN'),
    defaultInferenceEndpoint: env.SH_DEFAULT_INFERENCE_ENDPOINT || undefined,
    modelCatalogHosts: catalogHostsEnv(env),
    operatorInferenceToken: env.SH_OPERATOR_INFERENCE_TOKEN || undefined,
    operatorInferenceHeader: operatorHeaderFromEnv(env),
    // Exactly 'true'. A typo must not silently switch on a fallback that lets one subject spend the
    // operator's key (spec §6.4 defaults it off).
    allowOperatorFallback: env.SH_ALLOW_OPERATOR_FALLBACK === 'true',
    injectorConfigured: env.SH_INJECTOR_CONFIGURED === 'true',
    sandboxNamespace: env.SH_SANDBOX_NAMESPACE || 'default',
    publicHarnessUrl: urlEnv(env, 'SH_PUBLIC_HARNESS_URL'),
    sandboxTiers: parseSandboxTiers(env),
    sessionTemplates: sessionTemplatesFromEnv(env),
    // A quarter of the total: four subjects, not two, to fill it, and still room for one
    // incompressible max-size bundle (~10.7 MiB stored).
    bundleSubjectBytes: byteBudgetEnv(env, 'SH_BUNDLE_SUBJECT_BYTES', 16 * 1024 * 1024),
    bundleTotalBytes: byteBudgetEnv(env, 'SH_BUNDLE_TOTAL_BYTES', 64 * 1024 * 1024),
    version: resolveVersion(env),
    testUsers: testUsersFromEnv(env.SH_TEST_USERS),
    // Async fan-out: the only containment against unbounded fan-out in M1 (spec §4.3). Counts
    // NON-TERMINAL turns per owner, enforced before the enqueue.
    asyncQueuedPerOwner: countEnv(env, 'MOCA_ASYNC_QUEUED_PER_OWNER', 50),
    // 0 = no deadline (#393 §3). A gate that expires decides for the owner, so opting in is the
    // deployment's call; a submission may ask for a tighter one but never a longer.
    gateDeadlineS: countEnv(env, 'MOCA_GATE_DEADLINE_S', 0),
    // The control plane reads MOCA_TENANCY for the first time here. readTenancy throws on a
    // near-miss NAME, so a control-plane env with a misspelled switch now fails to boot -- the same
    // contract the worker has had, and the point of the check.
    tenancy: readTenancy(env),
    turnRecordTtlSeconds: turnRecordTtlFromEnv(env),
    turnSummaryBytes: countEnv(env, 'MOCA_TURN_SUMMARY_BYTES', 2048),
    // Where a worker spends an inference grant (MI1 §6.3). Only the harness profile reads it: the
    // sandbox profile returns above and serves no turns.
    inferenceUrl: inferenceUrlFromEnv(env),
    // #394: notifications stay off (fail-closed) until MOCA_NOTIFY_ALLOW is set.
    notify: notifyFromEnv(env),
  };
  // Validated at startup even though only the provider uses it: a deployment with
  // SH_TEST_USERS set and no secret must fail to boot, not serve an unguarded login path.
  testUserSecretFromEnv(env.SH_TEST_USER_SECRET, config.testUsers);
  checkInferenceConfig(config);
  checkRefreshConfig(config);
  return profile === 'combined' ? combinedProfileConfig(env, config) : config;
}

/**
 * Combined control plane spec §3.5: everything the harness profile requires (above) AND the sandbox
 * profile's own settings, each refusal naming what is missing. Test users may stay (they log in and
 * use sessions; the sandbox routes refuse them unless SH_SANDBOX_TEST_USERS_ENROLLED enrols the
 * range, §3.2). The template list is the one list both read.
 */
function combinedProfileConfig(env: NodeJS.ProcessEnv, harness: CpConfig): CpConfig {
  const sandbox = sandboxConfigFromEnv(env, {
    kekIsShared: true,
    templateHosts: templateHostIdsFromEnv(env),
  });
  // Enrolling a range nobody can log in as would be a silently dead setting: the sandbox routes
  // would admit test:1..N while /v1/auth/test-user refuses every one of them (ADR-0045). Name both
  // variables, neither value.
  if (sandbox.testUsersEnrolled && harness.testUsers <= 0) {
    throw new Error('SH_SANDBOX_TEST_USERS_ENROLLED needs SH_TEST_USERS: no test user can log in');
  }
  // The members routes are served on this profile too, so the installer's bearer is read as on
  // the sandbox profile (#938).
  const installerToken = installerTokenFromEnv(env);
  return {
    ...harness,
    routeProfile: 'combined',
    sandbox,
    sessionTemplates: sandbox.templates,
    installerToken,
    // Distinct from the exchange token, the janitor's, the installer's and every egress host's bearer.
    templateHosts: templateHostsFromEnv(env, [
      ...(harness.exchangeToken ? [harness.exchangeToken] : []),
      ...(sandbox.janitorToken ? [sandbox.janitorToken] : []),
      ...(installerToken ? [installerToken] : []),
      ...(sandbox.egress?.hosts.map((h) => h.token) ?? []),
    ]),
    ...workerTokensFromEnv(env),
    ...copyDiskMarginFromEnv(env),
    ...failoverFromEnv(env),
  };
}

/**
 * The installer's static bearer (SH_INSTALLER_TOKEN), read on the sandbox and combined profiles:
 * optional, but a configured one under 32 characters refuses the boot, exactly as the janitor's
 * does (it travels in an HTTP header).
 */
function installerTokenFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const installerToken = env.SH_INSTALLER_TOKEN || undefined;
  if (installerToken !== undefined && installerToken.length < 32) {
    throw new Error('SH_INSTALLER_TOKEN must be at least 32 characters');
  }
  return installerToken;
}

/**
 * ADR-0045: the test-user provider, as a spreadable fragment so `testUsers` is ABSENT (not
 * undefined) on a deployment that did not ask for it. Logs one line when enabled: an operator must
 * never have to wonder whether a cluster has password-gated test logins on.
 */
function testUserProvider(
  env: NodeJS.ProcessEnv,
  config: CpConfig,
): { testUsers?: TestUserProvider } {
  if (config.testUsers <= 0) return {};
  const provider = new TestUserProvider({
    count: config.testUsers,
    secret: testUserSecretFromEnv(env.SH_TEST_USER_SECRET, config.testUsers),
    adminSubjects: adminSubjectsFromEnv(env.SH_ADMIN_SUBJECTS),
  });
  console.warn(
    `[control-plane] SH_TEST_USERS=${config.testUsers}: test:1..test:${config.testUsers} ` +
      'can log in with SH_TEST_USER_SECRET (dev/test only, ADR-0045)',
  );
  return { testUsers: provider };
}

/**
 * SBX0 §4.1: the sandbox profile needs no credential store, KEK, exchange token or inference
 * settings, so none is required; the harness-only fields take inert values that no mounted route reads.
 */
function sandboxProfileConfig(env: NodeJS.ProcessEnv): CpConfig {
  // ADR-0045 originally refused test users here, on the grounds that this profile admits only
  // ENROLLED subjects and a synthetic test:<n> could never be one. That second half is what
  // changed: SH_ALLOWED_SUBJECTS validates with SUBJECT_RE, which admits test:<n>, and
  // SH_SANDBOX_TEST_USERS_ENROLLED enrols the whole range, so a test user CAN be enrolled here --
  // and an sbx-only stack is exactly where browser-free multi-user testing is wanted.
  //
  // What did not change is the gate: enrollment is this profile's only authentication, so a test
  // login that is not enrolled is refused at login, not merely at the sandbox routes
  // (isEnrolled, sandbox-config.ts). Turning the range on therefore hands every holder of
  // SH_TEST_USER_SECRET a working account, which is why it stays opt-in and dev/test only.
  const sandbox = sandboxConfigFromEnv(env, { templateHosts: templateHostIdsFromEnv(env) });
  const installerToken = installerTokenFromEnv(env);
  const config: CpConfig = {
    routeProfile: 'sandbox',
    sandbox,
    installerToken,
    // Distinct from the janitor's, the installer's and every egress host's bearer.
    templateHosts: templateHostsFromEnv(env, [
      ...(sandbox.janitorToken ? [sandbox.janitorToken] : []),
      ...(installerToken ? [installerToken] : []),
      ...(sandbox.egress?.hosts.map((h) => h.token) ?? []),
    ]),
    ...workerTokensFromEnv(env),
    ...copyDiskMarginFromEnv(env),
    ...failoverFromEnv(env),
    ...tokenTtlsFromEnv(env),
    ...grantTtlsFromEnv(env),
    // The sandbox profile serves the login routes too, so its login starts are bounded per source.
    trustedProxyHops: trustedProxyHopsFromEnv(env),
    allowOperatorFallback: false,
    injectorConfigured: false,
    sandboxNamespace: 'default',
    sandboxTiers: null,
    bundleSubjectBytes: 0,
    bundleTotalBytes: 0,
    version: resolveVersion(env),
    // ADR-0045 on this profile too: the count mounts the login route (routes.ts `feature`) and
    // bounds which test:<n> subjects exist. The secret is required once the count is positive --
    // testUserProvider throws without it, at boot.
    testUsers: testUsersFromEnv(env.SH_TEST_USERS),
    asyncQueuedPerOwner: 0,
    // The sandbox profile serves no turns, so it gates nothing and sweeps nothing.
    gateDeadlineS: 0,
    tenancy: 'single',
    turnRecordTtlSeconds: turnRecordTtlFromEnv(env),
    turnSummaryBytes: countEnv(env, 'MOCA_TURN_SUMMARY_BYTES', 2048),
    // #394: the sandbox profile mounts no notification routes, but still reads the env so a
    // misconfigured allowlist fails the boot rather than being silently ignored.
    notify: notifyFromEnv(env),
  };
  // As on the combined profile (above): a flag that enrols test:1..N means nothing without a
  // positive count, and silently doing nothing is the failure mode ADR-0045's opt-in exists to
  // avoid. Named here too rather than only there, because this profile reaches it by another path.
  if (sandbox.testUsersEnrolled && config.testUsers <= 0) {
    throw new Error('SH_SANDBOX_TEST_USERS_ENROLLED needs SH_TEST_USERS: no test user can log in');
  }
  // And the converse, which is what ADR-0045 refused this pairing OUTRIGHT to avoid: enrollment is
  // this profile's only authentication, so test users that nothing enrols cannot log in at all --
  // the route would mount and answer not_enrolled to every call. Carrying test users here is the
  // change; serving a login path that always refuses is not, and it is the failure that reads as a
  // broken stack rather than a misconfigured one. Every way out is named, no value is.
  //
  // It must ask about enrollment exactly as isEnrolled does, or it refuses a stack that works:
  // onAllowList admits the allow list OR an admin (sandbox-config.ts), and a test user's roles come
  // from SH_ADMIN_SUBJECTS (TestUserProvider.principalFor -> rolesFor), so SH_ADMIN_SUBJECTS=test:1
  // is a third enrolment path -- one users-and-roles.md documents. Hence namesEnrolledTestUser over
  // both lists, which also bounds the index to 1..N rather than matching the `test:` prefix: a
  // `test:0` entry enrols nothing, so taking it as enrolment would boot a stack whose every test
  // login is refused -- the state this guard exists to prevent.
  const adminSubjects = adminSubjectsFromEnv(env.SH_ADMIN_SUBJECTS);
  if (
    config.testUsers > 0 &&
    !sandbox.testUsersEnrolled &&
    !namesEnrolledTestUser(sandbox.allowedSubjects, config.testUsers) &&
    !namesEnrolledTestUser(adminSubjects, config.testUsers)
  ) {
    throw new Error(
      'SH_TEST_USERS on the sandbox profile needs its subjects enrolled, since enrollment is ' +
        "this profile's login gate: set SH_SANDBOX_TEST_USERS_ENROLLED=true for the whole " +
        'range, or name test:<n> subjects within the count in SH_ALLOWED_SUBJECTS or ' +
        'SH_ADMIN_SUBJECTS',
    );
  }
  // Validated here as on the harness profile (configFromEnv above), even though only the provider
  // reads it: a stack with SH_TEST_USERS and no secret must fail at the same point on both
  // profiles, not later and elsewhere when testUserProvider is constructed.
  testUserSecretFromEnv(env.SH_TEST_USER_SECRET, config.testUsers);
  checkRefreshConfig(config);
  return config;
}

/** `SH_OPERATOR_INFERENCE_HEADER`: exactly one of the two inference headers; unset means Bearer. */
function operatorHeaderFromEnv(env: NodeJS.ProcessEnv): InferenceAuthHeader {
  const v = env.SH_OPERATOR_INFERENCE_HEADER || 'authorization';
  if (v !== 'authorization' && v !== 'x-api-key') {
    // Exact, lower-case: a near-miss must fail startup, not send the operator's key in a header
    // nothing upstream reads.
    throw new Error(
      `SH_OPERATOR_INFERENCE_HEADER must be 'authorization' or 'x-api-key', got "${v}"`,
    );
  }
  return v;
}

/** Refuse at BOOT refresh limits that contradict each other (B14 spec §4.6). Names, never values. */
export function checkRefreshConfig(c: CpConfig): void {
  if (c.refreshMaxTtlSeconds < c.refreshIdleTtlSeconds) {
    throw new Error('SH_REFRESH_MAX_TTL_SECONDS must be at least SH_REFRESH_IDLE_TTL_SECONDS');
  }
  if (c.refreshReuseGraceSeconds > 300) {
    throw new Error('SH_REFRESH_REUSE_GRACE_SECONDS must be at most 300');
  }
}

/**
 * Refuse at BOOT the inference settings that cannot work (#368). The operator fallback's token,
 * header and endpoint are all deployment settings, so a mismatch is knowable before any turn -- and
 * refused here it reaches the operator, not a user as "control plane returned 503". Messages name
 * settings and key prefixes, never values.
 */
export function checkInferenceConfig(c: CpConfig): void {
  const dflt = c.defaultInferenceEndpoint;
  if (dflt) {
    const url = URL.parse(dflt);
    if (!url) {
      throw new Error(
        'SH_DEFAULT_INFERENCE_ENDPOINT is not a URL (want an origin, e.g. https://gateway.example)',
      );
    }
    // The Anthropic client appends /v1/messages itself; `.../v1` becomes /v1/v1/messages (a 404).
    if (url.hostname === 'api.anthropic.com' && (url.pathname !== '/' || url.search !== '')) {
      throw new Error(
        'SH_DEFAULT_INFERENCE_ENDPOINT for api.anthropic.com is the bare origin ' +
          'https://api.anthropic.com (no /v1): the client adds /v1/messages itself',
      );
    }
  }
  if (!c.allowOperatorFallback) return;
  const token = c.operatorInferenceToken;
  if (!token) {
    throw new Error(
      'SH_ALLOW_OPERATOR_FALLBACK=true needs SH_OPERATOR_INFERENCE_TOKEN (on deploy/vm, the file ' +
        '/etc/serverless-harness/credentials/operator-inference-token, then re-run setup-vm.sh)',
    );
  }
  if (!dflt) {
    throw new Error(
      'SH_ALLOW_OPERATOR_FALLBACK=true needs SH_DEFAULT_INFERENCE_ENDPOINT: the operator token has ' +
        'no endpoint of its own',
    );
  }
  // A caller's OWN sk-ant-oat credential is a working shape (#595), but the operator fallback is
  // shared by every caller, and spending one person's Claude Pro/Max subscription on all of them
  // is account sharing on a personal plan (PR #658 review). Refused in every mode, including
  // placeholder, because this is policy rather than a wire-shape check.
  if (token.startsWith('sk-ant-oat')) {
    throw new Error(
      'SH_OPERATOR_INFERENCE_TOKEN is an Anthropic OAuth token (sk-ant-oat…), which cannot be the ' +
        'shared operator fallback: one subscription must not serve every caller. Use a gateway ' +
        'token or an Anthropic API key (sk-ant-api…); callers may store their own OAuth token as ' +
        'an inference credential',
    );
  }
  // Placeholder mode: the injector, not the harness, picks the upstream header (exchange.ts).
  if (c.injectorConfigured) return;
  const mismatch = directModeMismatch(c.operatorInferenceHeader ?? 'authorization', token, dflt);
  if (mismatch === 'bearer-to-anthropic') {
    throw new Error(
      'SH_OPERATOR_INFERENCE_TOKEN would go as Bearer to api.anthropic.com, which reads API keys ' +
        'from x-api-key: set SH_OPERATOR_INFERENCE_HEADER=x-api-key for an Anthropic API key, or ' +
        'point SH_DEFAULT_INFERENCE_ENDPOINT at a gateway',
    );
  }
  if (mismatch === 'raw-key-elsewhere') {
    throw new Error(
      'SH_OPERATOR_INFERENCE_TOKEN is an Anthropic API key (sk-ant-api…), but ' +
        'SH_DEFAULT_INFERENCE_ENDPOINT is not https://api.anthropic.com: set it to ' +
        'https://api.anthropic.com with SH_OPERATOR_INFERENCE_HEADER=x-api-key, or use a gateway token',
    );
  }
  if (mismatch === 'oauth-token-elsewhere') {
    throw new Error(
      'SH_OPERATOR_INFERENCE_TOKEN is an Anthropic OAuth token (sk-ant-oat…), but ' +
        'SH_DEFAULT_INFERENCE_ENDPOINT is not https://api.anthropic.com, which is the only host ' +
        'that reads it: point SH_DEFAULT_INFERENCE_ENDPOINT at https://api.anthropic.com, or use ' +
        'a gateway token',
    );
  }
}

/** The signer's own public key, plus any extra published ones so a rotation window verifies both. */
export function verifyKeysFromEnv(
  env: NodeJS.ProcessEnv,
  signerPublicKeyBase64: string,
): Map<string, KeyObject> {
  const keys = parseKeyset(env.SH_SESSION_TOKEN_PUBLIC_KEYS);
  const own = publicKeyFromBase64(signerPublicKeyBase64);
  keys.set(keyIdFor(own), own);
  return keys;
}

/**
 * The GRANT ring (MI1 §6.1), built only when `MOCA_GRANT_SIGNING_KEY` is set. A SEPARATE key from
 * the session signer, which is the §6.1 property that a session token can never pass as a grant even
 * where an `aud` check is forgotten -- sharing one key would leave `typ` as the only thing between
 * them.
 *
 * Undefined when no key is configured, and that absence is load-bearing: it is what unmounts both
 * grant routes (`server.ts`'s `grants` gate), so an existing deployment boots and behaves exactly as
 * before. Nothing redeems a grant yet, so there is nothing for it to turn on.
 *
 * The signer's label is its own variable name, so a bad key is a boot error naming
 * `MOCA_GRANT_SIGNING_KEY` rather than sending an operator to edit the session key that is fine.
 *
 * `sessionVerifyKeys` is taken so SEPARATENESS is enforced here rather than left to operator
 * discipline: a kid in both rings means one key signs both tokens, and the §6.1 property this whole
 * slice leans on is gone with only `typ` left between a session token and a grant. A kid is a sha256
 * of the SPKI (`keyIdFor`), so equal kid is equal key -- no false positive is possible. The session
 * map already holds the session signer's own key, so this one check covers both ways an operator
 * gets there: reusing `SH_SESSION_TOKEN_PRIVATE_KEY` as the grant key, and listing a session public
 * key in `MOCA_GRANT_PUBLIC_KEYS`. Refusing to boot is right for the reason `makeSigner` refuses a
 * public key: a deployment cannot discover this at runtime -- every token verifies.
 */
export function grantRingFromEnv(
  env: NodeJS.ProcessEnv,
  sessionVerifyKeys: Map<string, KeyObject>,
):
  | {
      grantSigner: ReturnType<typeof makeSigner>;
      grantVerifyKeys: Map<string, KeyObject>;
    }
  | undefined {
  const raw = env.MOCA_GRANT_SIGNING_KEY;
  if (!raw) return undefined;
  const grantSigner = makeSigner(raw, 'MOCA_GRANT_SIGNING_KEY');
  const grantVerifyKeys = parseKeyset(env.MOCA_GRANT_PUBLIC_KEYS, 'MOCA_GRANT_PUBLIC_KEYS');
  const own = publicKeyFromBase64(grantSigner.publicKeyBase64);
  grantVerifyKeys.set(keyIdFor(own), own);
  const shared = [...grantVerifyKeys.keys()].filter((kid) => sessionVerifyKeys.has(kid));
  if (shared.length > 0) {
    throw new Error(
      `the grant key ring shares key ${shared.join(', ')} with the session token ring, which ` +
        'would let a session token be signed by a grant key (MI1 §6.1 requires separate rings): ' +
        'generate a new keypair for MOCA_GRANT_SIGNING_KEY, and keep MOCA_GRANT_PUBLIC_KEYS and ' +
        'SH_SESSION_TOKEN_PUBLIC_KEYS disjoint',
    );
  }
  return { grantSigner, grantVerifyKeys };
}

export const CREDENTIAL_STORES = ['kubernetes', 'file', 'vault'] as const;
export type CredentialStoreKind = (typeof CREDENTIAL_STORES)[number];

/**
 * `SH_CREDENTIAL_STORE`: where credentials live, behind the one CredentialStore interface (spec §6.6).
 *
 *   kubernetes (default) -- per-user Secrets via kubectl (k8s-secret-store.ts). Unchanged, so every
 *                           existing Kubernetes deployment keeps its store without a new setting.
 *   file                 -- one file per subject under SH_CREDENTIAL_DIR (file-store.ts). The Docker
 *                           Compose trial, on a named volume, and deploy/k8s --target ocp-single with
 *                           SH_CREDENTIAL_STORE=file, on an RWO PVC: one writer either way (one
 *                           replica, rolled with Recreate), which is all file-store.ts supports.
 *   vault                -- HashiCorp Vault KV v2 (vault-store.ts). For a VM deployment with no
 *                           Kubernetes: test, staging, production.
 *
 * All three seal under the same SH_CREDENTIAL_KEK ring. An unknown value fails STARTUP rather than
 * falling back to the default: a typo'd `vualt` silently writing Secrets through a kubectl that is not
 * there would 503 every credential call from a healthy-looking process.
 */
export function credentialStoreFromEnv(env: NodeJS.ProcessEnv): CredentialStore {
  const kind = env.SH_CREDENTIAL_STORE || 'kubernetes';
  if (!(CREDENTIAL_STORES as readonly string[]).includes(kind)) {
    throw new Error(
      `SH_CREDENTIAL_STORE must be one of ${CREDENTIAL_STORES.join(', ')}, got "${kind}"`,
    );
  }
  const keks = keksFromBase64(env.SH_CREDENTIAL_KEK);
  switch (kind as CredentialStoreKind) {
    case 'file':
      return new FileCredentialStore({ dir: required(env, 'SH_CREDENTIAL_DIR'), keks });
    case 'vault':
      return new VaultCredentialStore({
        addr: required(env, 'VAULT_ADDR'),
        token: vaultTokenSource(env),
        namespace: env.VAULT_NAMESPACE,
        mount: env.SH_VAULT_KV_MOUNT || 'secret',
        prefix: env.SH_VAULT_PATH || 'moca/credentials',
        keks,
      });
    case 'kubernetes':
      return new K8sSecretStore({
        namespace: env.SH_CREDENTIAL_NAMESPACE ?? 'sh-credentials',
        keks,
        run: defaultRunKubectl,
      });
  }
}

/**
 * Retry FOREVER, backing off to 2 s. This is a long-running server, and on Kubernetes it is
 * routinely up before Redis (setup.sh applies every workload at once): a client that gave up -- as
 * node-redis does on a refused FIRST connect -- left /readyz failing until someone restarted the
 * pod, while /healthz kept the kubelet from doing so (#423, spike F2). RedisRecordStore's bounded
 * give-up is right for its callers, which re-arm; nothing here would. Exported, with the options
 * below, so a test pins both the backoff and that the client is built with it (#434).
 */
export function redisReconnectStrategy(retries: number): number {
  return Math.min(retries * 100, 2000);
}

export function redisClientOptions(url: string) {
  return { url, socket: { reconnectStrategy: redisReconnectStrategy } };
}

/**
 * `SH_PROVENANCE_DIR` (template lifecycle spec §3.1, §7.2), either profile: a directory on the
 * control plane's persistent volume holding the provenance store, the template catalog and the
 * template policy (policy.json) and the members store (enrollment and roles through the API),
 * opened together. Set, the catalog is the store (SH_SANDBOX_TEMPLATES imported into it once, each import
 * a provenance `create` record); unset, templates come from SH_SANDBOX_TEMPLATES at every start, as
 * before, and nothing is recorded. Each store checks its directory writable here, so a missing or
 * read-only volume fails the start, not the first write.
 */
export function templateCatalogFromEnv(
  env: NodeJS.ProcessEnv,
  config: CpConfig,
): {
  templates?: TemplateCatalog;
  policy?: PolicyStore;
  provenance?: ProvenanceStore;
  members?: MembersStore;
  hostLimits?: HostLimitsStore;
  migrations?: MigrationStore;
  wantedWake?: WantedWake;
} {
  const dir = env.SH_PROVENANCE_DIR;
  if (!dir) return {};
  if (!dir.startsWith('/')) throw new Error('SH_PROVENANCE_DIR must be an absolute path');
  const provenance = new ProvenanceStore({ dir });
  const wantedWake = new WantedWake();
  return {
    wantedWake,
    templates: new FileTemplateCatalog({
      dir,
      declared: config.sandbox?.templates ?? [],
      provenance,
      onWrite: () => wantedWake.fire(),
    }),
    policy: new FilePolicyStore({ dir, provenance }),
    // The limits an admin narrowed per template host (#1210): read here, at start, and kept in
    // memory (this control plane is the file's only writer); a malformed hosts.json fails the start.
    hostLimits: new HostLimitsStore({ dir, provenance }),
    // The declared workers' migrations (plan 5 D8): read here, at start, as hosts.json is; a
    // malformed migrations.json fails the start.
    migrations: new MigrationStore({ dir, provenance }),
    provenance,
    // Enrollment and roles through the API, beside the catalog; the settings' lists are its
    // bootstrap, never edited by it.
    members: new MembersStore({
      dir,
      provenance,
      bootstrap: {
        allowed: config.sandbox?.allowedSubjects ?? [],
        // The installer acts as a settings-named admin: changing enrollment and roles is exactly
        // what its bearer is for, and settingsAdmin (member-handlers.ts) admits settings admins
        // alone so the API never widens access beyond them.
        admins: [
          ...adminSubjectsFromEnv(env.SH_ADMIN_SUBJECTS),
          ...(config.installerToken ? [INSTALLER_SUBJECT] : []),
        ],
      },
    }),
  };
}

export function depsFromEnv(env: NodeJS.ProcessEnv): CpDeps {
  const config = configFromEnv(env);
  const signer = makeSigner(env.SH_SESSION_TOKEN_PRIVATE_KEY!);
  // Named rather than inlined below: the grant ring is checked against it for a shared key.
  const verifyKeys = verifyKeysFromEnv(env, signer.publicKeyBase64);
  // Named for the same reason, and checked before anything connects: a deployment that cannot mint
  // or redeem a grant must not reach the first request under `multi`.
  const grantRing = grantRingFromEnv(env, verifyKeys);
  checkGrantRedemption(config, grantRing !== undefined, env.MOCA_INFERENCE_ADDR !== undefined);
  const client = createClient(redisClientOptions(env.REDIS_URL ?? 'redis://127.0.0.1:6379'));
  const sandboxProfile = config.routeProfile === 'sandbox';
  // The sandbox stores, on the sandbox profile and on combined (combined control plane spec §3.5).
  const servesSandboxes = config.routeProfile === 'sandbox' || config.routeProfile === 'combined';
  if (
    sandboxProfile &&
    config.sandbox?.egress &&
    (!env.SH_CREDENTIAL_STORE || env.SH_CREDENTIAL_STORE === 'kubernetes')
  ) {
    throw new Error(
      'SH_CREDENTIAL_STORE must be file or vault on the sandbox profile with egress credentials (it has no Kubernetes API access)',
    );
  }
  // Without a listener an 'error' event is an uncaught exception and the process exits. The message
  // only: node-redis socket errors name host:port, never userinfo, and the error object itself is not
  // logged in case some future one carries the URL (the test checks the password never appears).
  client.on('error', (err: unknown) =>
    console.error('[control-plane] redis client error:', (err as Error)?.message ?? String(err)),
  );
  // Connect eagerly. With the strategy above this settles only once connected (or on close); readyz
  // reports the outage meanwhile, so it is visible rather than an opaque 500 on every session route.
  void client
    .connect()
    .catch((err: unknown) =>
      console.error(
        '[control-plane] redis connect failed:',
        (err as Error)?.message ?? String(err),
      ),
    );
  const stores = templateCatalogFromEnv(env, config);
  return {
    redisReady: () => client.isReady,
    // destroy, not close: close() waits on queued commands, which never drain while disconnected.
    close: async () => {
      if (client.isOpen) client.destroy();
    },
    index: new OwnershipIndex(client as unknown as CpRedisLike),
    turns: new TurnStore(client as unknown as CpRedisLike, {
      resultTtlSeconds: config.turnRecordTtlSeconds - TURN_RECORD_TTL_MARGIN_SECONDS,
      ttlMarginSeconds: TURN_RECORD_TTL_MARGIN_SECONDS,
    }),
    turnQueue: new RedisTurnQueue(client as unknown as CpRedisLike),
    notify: new NotifyStore(client as unknown as CpRedisLike),
    // The leaf result store's reader (§4.4). The same client, narrowed to one method: the control
    // plane reads this key and never writes it -- the worker writes it, the cascade deletes it.
    leafResults: client as unknown as ResultRedisLike,
    bundles: client as unknown as BundleRedisLike & BundleBudgetRedisLike,
    refresh: new RedisRefreshStore(
      client as unknown as RefreshRedisLike,
      {
        idleTtlS: config.refreshIdleTtlSeconds,
        maxTtlS: config.refreshMaxTtlSeconds,
        graceS: config.refreshReuseGraceSeconds,
      },
      undefined,
      defaultAuditLog,
    ),
    // The sandbox profile stores credentials only when egress is configured (SBX0.2b).
    credentials:
      sandboxProfile && !config.sandbox?.egress
        ? new UnavailableCredentialStore()
        : credentialStoreFromEnv(env),
    ...(servesSandboxes
      ? {
          // Its egress prefix default must equal RedisEgressStore's below: touch moves those keys.
          sandboxes: new RedisSandboxStore(client as unknown as SandboxRedisLike),
          // A host's last post is kept for the replay check as long as a sandbox record is.
          egress: new RedisEgressStore(
            client as unknown as EgressRedisLike,
            config.sandbox?.retentionS ?? 14 * 86_400,
          ),
        }
      : {}),
    // Readiness (template lifecycle spec §3.3) from the relay's presence records, which the relay
    // writes into this same Redis on either profile.
    presence: redisPresenceReader(client as unknown as PresenceRedisLike),
    // Kept with failover off too (host failover spec §6.2), so turning it on finds every record.
    buildOwners: new RedisBuildOwners(client as unknown as OwnerRedisLike),
    // Each host's last inventory time and fence report (§6.4), kept across a restart.
    hostFence: new RedisHostFenceStore(client as unknown as HostFenceRedisLike),
    // The failover sweep's per-build wait or stuck state (§6.4), empty while SH_FAILOVER is off.
    failover: new FailoverMemory(),
    ...stores,
    // Each host's narrowing (#1210) applies from its first inventory after the start.
    // Its start time bounds how long an unseen host may be copying (mayBeCopying).
    hosts: new HostRegistry(
      stores.hostLimits?.all(),
      Math.floor(Date.now() / 1000),
      stores.hostLimits?.allDrains(),
      stores.hostLimits?.allMoves(),
    ),
    // github or oidc, per SH_IDENTITY_PROVIDER (identityProviderFromEnv above); the oidc
    // provider additionally carries the browser-callback half the seam defines.
    identity: identityProviderFromEnv(env),
    // ADR-0045: constructed ONLY when SH_TEST_USERS > 0. Its absence is what makes the
    // test-login route 404, so an ordinary deployment gains no new code path at all.
    ...testUserProvider(env, config),
    signer,
    verifyKeys,
    // MI1 §6.1's grant ring, or nothing when no key is configured -- and nothing is what unmounts
    // both grant routes, so this costs an existing deployment no new code path. Takes the session
    // ring to refuse a boot where the two share a key, which would collapse §6.1's separation.
    ...grantRing,
    config,
    now: () => Date.now(),
    // A UUID, so a control-plane-minted id is always identical to its leafSessionId sanitisation
    // and the cascade needs no sanitising helper (plan gap #10). Named rather than inlined because
    // three consumers depend on its SHAPE and the turn one fails silently if it drifts --
    // handler-util.ts says which, and the tests inject this same binding.
    newId: defaultNewId,
    runKubectl: defaultRunKubectl,
    log: defaultAuditLog,
  };
}

/**
 * The relay control listener's settings (#338), into the config beside the other secrets, on every
 * profile; absent without SH_RELAY_CONTROL_URL. Its bearer must differ from every other secret this
 * control plane holds: each of CONTROL_PLANE_SECRETS but itself (so a secret added there is covered
 * without a change here), and every egress and template host bearer from the config.
 */
function withRelayRelease(env: NodeJS.ProcessEnv, config: CpConfig): CpConfig {
  const relayRelease = relayReleaseFromEnv(env, [
    ...CONTROL_PLANE_SECRETS.filter((n) => n !== 'MOCA_RELAY_RELEASE_TOKEN')
      .map((n) => env[n])
      .filter((v): v is string => !!v),
    ...(config.sandbox?.egress?.hosts.map((h) => h.token) ?? []),
    ...(config.templateHosts?.map((h) => h.token) ?? []),
  ]);
  return relayRelease ? { ...config, relayRelease } : config;
}

const isMainModule = process.argv[1] === fileURLToPath(import.meta.url);
if (isMainModule) {
  // Resolved once, into a copy: the secrets never enter process.env, which every kubectl child inherits.
  const env = withCredentials(process.env, CONTROL_PLANE_SECRETS);
  const deps = depsFromEnv(env);
  startControlPlane(deps, portFromEnv(env), hostFromEnv(env));
  // #393 §3: answers gates nobody answered. Unconditional -- a per-submission `gateDeadlineS` works
  // with MOCA_GATE_DEADLINE_S unset, so the sweep cannot be gated on the config value. Costs one
  // ZRANGEBYSCORE per 30 s when no gate is open.
  startGateSweep(deps);
  // #394: pushes paused and finished turns to the owner's sinks. With MOCA_NOTIFY_ALLOW unset the
  // pass returns before it reads the owner index, so an un-opted deployment pays nothing per tick.
  startNotifySweep(deps);
  // Host failover §6.4: marks a build orphaned when its owner is silent, and moves it after
  // T_fence. Only with SH_FAILOVER=1; off, no build is ever marked or moved.
  if (deps.config.failover === true) startFailoverSweep(deps);
  // A migration whose agent reported every key moved (`moved`) has its records' rewrite finished
  // (plan 5 D8): best effort, in the background, as Redis may not answer yet; the agent's next
  // `migrated` finishes it otherwise.
  void resumeMigrations(deps);
  // The Redis schema version (#509): written if absent, and the process exits on a newer one once
  // Redis answers. In the background, because this server starts before Redis and waits for it.
  void guardSchemaVersion({
    component: 'control-plane',
    url: env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  });
  const addr = inferenceAddrFromEnv(env);
  // Not started without the address, so every existing deployment still opens exactly one port.
  if (addr) {
    const inference = startInferenceProxy(deps, addr.port, addr.host);
    // Exit rather than run on: a control plane in `multi` whose redeemer never bound answers every
    // dequeue with a grant and an inferenceUrl nothing is listening on, so each turn fails at its
    // first completion. Failing the boot is how `checkGrantRedemption` already treats a missing
    // redeemer; a bind that cannot happen is the same deployment mistake, found a moment later.
    // The error itself names the address and the port it could not take, and `env` here holds
    // RESOLVED SECRETS -- nothing read out of it belongs in a log line.
    inference.on('error', (err) => {
      console.error('[inference] cannot bind MOCA_INFERENCE_ADDR:', err);
      process.exit(1);
    });
    // Its own SIGTERM rather than a second server inside `startControlPlane`: the API listener's
    // drain releases Redis when IT finishes, so a request in flight past that point fails on
    // redemption. That is correct for a drain -- the turns it served are going away with the worker
    // -- and bounded, because this listener stops accepting at the same moment.
    process.on('SIGTERM', () => {
      inference.close();
      inference.closeIdleConnections();
    });
  }
}
