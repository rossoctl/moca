import {
  assertValidDigest,
  BundleDigestMismatchError,
  BundleFormatError,
  bundleKey,
  DEFAULT_BUNDLE_TTL_SECONDS,
  MAX_BUNDLE_BYTES,
  prepareBundle,
  type BundleRedisLike,
} from '@moca/config-bundle';
import {
  admitBundle,
  bundleOwnerHash,
  dropBundleEntry,
  listBundlesByOwner,
  MIN_BUNDLE_CHARGE_BYTES,
  recordBundle,
  refreshBundle,
  touchBundle,
  unrecordBundle,
  withBundleLock,
  type BundleBudgetRedisLike,
} from './bundle-budget.js';
import { type AuditLog, defaultAuditLog } from './audit-log.js';
import { CpError, statusFor } from './errors.js';
import {
  asRecord,
  auditBestEffort,
  isAdmin,
  membershipNow,
  requireEnrolledPrincipal,
  seconds,
} from './handler-util.js';
import { subjectHash } from './subject-document.js';
import { asyncCounters } from './counters.js';
import {
  resolveInferenceName,
  parseCredentialBody,
  validateCredentialName,
  type CredentialDescriptor,
  type CredentialStore,
  type StoredCredential,
  type InferenceAuthHeader,
} from './credential-store.js';
import {
  exchangeCredential,
  OPERATOR_FALLBACK_NAME,
  refuseMisdirectedSecret,
  resolveInference,
  targetOf,
  viewTier,
} from './exchange.js';
import { MODEL_ID_RE } from './models.js';
import { exchangeTurnCredential } from './turn-exchange.js';
import { issueTurnGrants, refreshTurnGrants } from './grant-exchange.js';
import { isMintedTurnId } from './turn-record.js';
import {
  catalogAllowList,
  chooseModel,
  fetchModelCatalog,
  type ModelChoice,
} from './model-catalog.js';
import type { RunKubectl } from './kubectl.js';
import { DEFAULT_PAGE_SIZE, type OwnershipIndex, type SessionRecord } from './ownership.js';
import type { IdentityProvider, TestUserProvider } from './identity.js';
import type { KeyObject } from 'node:crypto';
import { DEFAULT_ISSUER, SANDBOX_API_ISSUER, type MintInput, type TokenClaims } from './token.js';
import { isRefreshTokenShape, type RefreshStore } from './refresh-store.js';
import { projectResources, resolveSandbox } from './resources.js';
import type { SandboxTiers } from './sandbox-tiers.js';
import type { RouteProfile } from './routes.js';
import {
  isEnrolled,
  isEnrolledForSandbox,
  notEnrolled,
  type SandboxConfig,
  type SandboxTemplate,
} from './sandbox-config.js';
import type { ProvenanceStore } from './provenance.js';
import type { PresenceReader, TemplateBuild, TemplateCatalog } from './template-catalog.js';
import type { PolicyStore } from './template-policy.js';
import { viewOf, type SandboxStore } from './sandbox-store.js';
import { formatScope, parseScope, type Scope } from './credential-scope.js';
import {
  egressConflict,
  normalizeStored,
  type EgressCandidate,
  type LiveSandbox,
} from './egress-conflict.js';
import {
  RELEASE_BOUND_MS,
  inBackground,
  releaserOf,
  withinBound,
  type RelayReleaser,
  type RelayReleaseTarget,
} from './relay-release.js';
import { SANDBOX_HANDLERS, requireActive, resolveForUse } from './sandbox-handlers.js';
import { MY_SETTINGS_HANDLERS } from './my-settings.js';
import type { TemplateHost } from './host-config.js';
import type { BuildOwners } from './build-owner.js';
import type { HostFenceStore } from './host-fence.js';
import type { FailoverMemory } from './failover.js';
import { HOST_HANDLERS, type HostRegistry } from './host-handlers.js';
import { MEMBER_HANDLERS } from './member-handlers.js';
import { FAILOVER_VIEW_HANDLERS } from './failover-view.js';
import { HOST_LIMITS_HANDLERS } from './host-limits-handlers.js';
import type { HostLimitsStore } from './host-limits.js';
import { MIGRATION_HANDLERS } from './migration-handlers.js';
import type { MigrationStore } from './migrations.js';
import type { MembersStore } from './members.js';
import { EGRESS_HANDLERS } from './egress-handlers.js';
import { TURN_HANDLERS } from './turn-handlers.js';
import type { Tenancy } from './tenancy.js';
import type { TurnQueue } from './turn-queue.js';
import type { ResultRedisLike } from './turn-result.js';
import type { TurnStore } from './turn-store.js';
import type { EgressHost } from './egress-config.js';
import type { EgressStore } from './egress-log.js';
import type { Destination } from './egress-destination.js';
import { NOTIFY_HANDLERS } from './notify-handlers.js';
import type { NotifyStore } from './notify-store.js';
import type { WantedWake } from './wanted-wake.js';

/** The profiles that serve sandboxes, where egress credentials conflict and scopes exist (#1411). */
function servesSandboxes(deps: Pick<CpDeps, 'config'>): boolean {
  return deps.config.routeProfile === 'sandbox' || deps.config.routeProfile === 'combined';
}

/**
 * A request's `scope` value, parsed canonical (`null` is unscoped). A scope other than `null` needs
 * a profile that serves sandboxes (spec §3.1); the caller refuses it on a non-egress credential, and
 * the store refuses one it has no place for (Kubernetes).
 */
function requestScope(deps: Pick<CpDeps, 'config'>, raw: unknown): Scope | null {
  const scope = parseScope(raw);
  if (scope !== null && !servesSandboxes(deps)) {
    throw new CpError(
      'invalid_request',
      'credential scopes apply only on a control plane that serves sandboxes',
    );
  }
  return scope;
}

const refuseNonEgressScope = (): never => {
  throw new CpError('invalid_request', 'a scope is only valid for consumer: sandbox-egress');
};

function setScope(cred: StoredCredential, scope: Scope | null): void {
  const { scope: _drop, ...rest } = cred.descriptor;
  cred.descriptor = scope === null ? rest : { ...rest, scope };
}

/**
 * Refuses `c` when it may not coexist with another of the subject's egress credentials (spec §3.4),
 * against the subject's sandboxes that are not terminated (a starting one counts). The message
 * names credentials and a sandbox id, never a label value.
 */
async function refuseEgressConflict(
  deps: Pick<CpDeps, 'sandboxes' | 'now'>,
  sub: string,
  c: EgressCandidate,
  others: readonly CredentialDescriptor[],
): Promise<void> {
  const now = seconds(deps);
  const live: LiveSandbox[] = deps.sandboxes
    ? (await deps.sandboxes.listByOwner(sub, now))
        .filter((rec) => viewOf(rec, now).state !== 'terminated')
        .map((rec) => ({ id: rec.id, labels: rec.labels }))
    : [];
  const hit = egressConflict(c, others, live);
  if (hit === null) return;
  throw new CpError(
    'destination_conflict',
    hit.sandbox === undefined
      ? `destination '${hit.destination}' is already held by credential '${hit.other}'`
      : `destination '${hit.destination}' is also held by credential '${hit.other}' for sandbox ${hit.sandbox}`,
  );
}

/**
 * A descriptor as `GET /v1/credentials` lists it, and `PATCH` answers it: metadata only. Every
 * sandbox-egress descriptor carries `scope` (`null` when unscoped), which is how a client tells a
 * control plane that knows scopes from one that does not (spec §3.1, §4.4); no other has the key.
 */
function wireDescriptor(d: CredentialDescriptor): Record<string, unknown> {
  return {
    name: d.name,
    kind: d.kind,
    consumer: d.consumer,
    destination: d.destination,
    binding: d.binding,
    endpoint: d.endpoint,
    ...(d.consumer === 'sandbox-egress' ? { scope: d.scope ?? null } : {}),
  };
}

/** The `iss` this control plane mints API tokens under and accepts on API routes. */
export function apiIssuer(config: Pick<CpConfig, 'routeProfile'>): string {
  return config.routeProfile === 'sandbox' ? SANDBOX_API_ISSUER : DEFAULT_ISSUER;
}

export interface CpConfig {
  /** Which routes this control plane mounts (SBX0 §4.1). Absent means `harness`. */
  routeProfile?: RouteProfile;
  /**
   * The settings variables (settings.ts SETTINGS_ENV_NAMES and my-settings.ts
   * MY_SETTINGS_ENV_NAMES) set at boot, by NAME only, so the effective-settings and my-settings
   * reads can say a value is the default. Absent: every row and entry names its variable.
   */
  settingsEnv?: string[];
  /** Whether REDIS_URL carries a user or password (settings.ts redisUrlHasCredential); never the URL. */
  redisCredential?: boolean;
  /** The template hosts (SH_TEMPLATE_HOSTS, template lifecycle spec §6.1); absent or empty: none. */
  templateHosts?: TemplateHost[];
  /**
   * The control plane signs worker tokens (self-serve templates spec §3.1): SH_WORKER_TOKENS=1,
   * parsed by workerTokensFromEnv (host-config.ts). Unset, 0 or empty: off, and the token route
   * answers worker_tokens_off; the W.id, W.declared and rebuild-by-rebuildOf rules run only on.
   */
  workerTokens?: boolean;
  /** The worker token's lifetime, SH_WORKER_TOKEN_TTL_SECONDS (3600-2592000; default 604800). */
  workerTokenTtlS?: number;
  /**
   * Free disk, whole GiB, a host keeps above its `diskFloorGb` after a copy, or the copy is not
   * assigned (host failover §5): SH_COPY_DISK_MARGIN_GB, a non-negative whole number; default 10.
   */
  copyDiskMarginGb?: number;
  /**
   * Crash takeover (host failover §6.4), parsed by failoverFromEnv (main.ts): SH_FAILOVER=1 (needs
   * SH_WORKER_TOKENS=1); unset, 0 or empty off, the hosts' fence reports still kept.
   */
  failover?: boolean;
  /** Added to the largest reported fence time: SH_FAILOVER_MARGIN_SECONDS, whole; default 30. */
  failoverMarginS?: number;
  /** How long a live marker holds off an orphan or a move: SH_OWNER_LIVE_SECONDS; default 90. */
  ownerLiveS?: number;
  /**
   * The relay's control listener and its release-only bearer (#338, relay-release.ts), from
   * SH_RELAY_CONTROL_URL and MOCA_RELAY_RELEASE_TOKEN. Absent, nothing is released and no record
   * changes; idle reclaim on the worker frees the workspace, as before.
   */
  relayRelease?: RelayReleaseTarget;
  /**
   * How many reverse proxies in front of the control plane append to X-Forwarded-For
   * (`SH_TRUSTED_PROXY_HOPS`); absent or 0 means none, and the socket peer is the source.
   */
  trustedProxyHops?: number;
  apiTokenTtlSeconds: number;
  sessionTokenTtlSeconds: number;
  /** A refresh family dies this long after its last use (`SH_REFRESH_IDLE_TTL_SECONDS`, B14). */
  refreshIdleTtlSeconds: number;
  /** ...and this long after login, however often it is used (`SH_REFRESH_MAX_TTL_SECONDS`). */
  refreshMaxTtlSeconds: number;
  /** How long a just-superseded refresh token still gets its successor back (spec §4.3 step 4). */
  refreshReuseGraceSeconds: number;
  /** The shared bearer the data plane presents to /internal/credentials (spec §5.3.1). */
  exchangeToken?: string;
  /**
   * `SH_INSTALLER_TOKEN` (a credential, at least 32 characters): a static operator bearer that
   * acts as the synthetic `installer` subject on the members routes (enrollment and roles) and
   * nowhere else. Absent refuses it everywhere -- fail-closed, like the janitor's.
   */
  installerToken?: string;
  /** Deployment-level gateway origin, used when a credential carries no `endpoint` (spec §6.2). */
  defaultInferenceEndpoint?: string;
  /**
   * Hosts the model catalog may contact besides api.anthropic.com and defaultInferenceEndpoint's
   * host (`SH_MODEL_CATALOG_HOSTS`, per-session model spec §4.1): exact, lower-case hostnames.
   */
  modelCatalogHosts?: string[];
  /** The operator's own key, resolved at EXCHANGE time behind allowOperatorFallback (spec §6.4). */
  operatorInferenceToken?: string;
  /**
   * The header the operator's token travels in, in direct mode (#368): `authorization` (Bearer, a
   * gateway token) or `x-api-key` (a raw Anthropic key). Absent means `authorization`.
   */
  operatorInferenceHeader?: InferenceAuthHeader;
  allowOperatorFallback: boolean;
  /** Placeholder mode wins whenever the deployment has an injector (spec §3.6). */
  injectorConfigured: boolean;
  sandboxNamespace: string;
  /**
   * The harness base URL as a CLIENT reaches it, advertised by GET /v1/discovery so a client needs
   * only this control plane's URL. Unset means the deployment advertises none.
   */
  publicHarnessUrl?: string;
  /**
   * The declared sandbox tiers (P6.3), or null when the deployment declares none. Read once at boot:
   * configFromEnv refuses a list it cannot serve, so a session is never validated against a typo.
   */
  sandboxTiers: SandboxTiers | null;
  /**
   * The declared session templates (session-templates spec §3.3), harness profile only: absent or
   * null when the deployment declares none, and then sessions are exactly as before.
   */
  sessionTemplates?: SandboxTemplate[] | null;
  /** Stored config-bundle bytes one subject may hold (`SH_BUNDLE_SUBJECT_BYTES`). */
  bundleSubjectBytes: number;
  /** Stored config-bundle bytes the whole deployment may hold (`SH_BUNDLE_TOTAL_BYTES`). */
  bundleTotalBytes: number;
  /** Advertised alongside harnessUrl; null when the deployment reports none (predates MOCA_VERSION). */
  version?: string;
  /** ADR-0045: how many `test:N` logins `SH_TEST_USERS` enabled; 0 means the path is off. */
  testUsers: number;
  /** The sandbox profile's settings (SBX0 §4, §5); configFromEnv sets it on that profile only. */
  sandbox?: SandboxConfig;
  /**
   * Non-terminal async turns one owner may hold (`MOCA_ASYNC_QUEUED_PER_OWNER`, default 50; async
   * spec §4.3). The only containment against unbounded fan-out in M1, which is why it ships with
   * the submission route rather than after it. Distinct from the worker's SH_TURNS_PER_SUBJECT
   * (#360): that counts turns EXECUTING, in one process; this counts turns WAITING, per deployment.
   */
  asyncQueuedPerOwner: number;
  /**
   * `MOCA_GATE_DEADLINE_S`, default 0 = never (#393 §3): the deployment ceiling on how long a turn
   * may sit paused at a gate before the sweep answers it with the turn's `onTimeout`. Off by
   * default because expiring a gate SPENDS the owner's decision for them -- a deployment opts in.
   */
  gateDeadlineS: number;
  /**
   * `MOCA_TENANCY` (async spec §9). Async submission is refused by name under `multi` until M2:
   * M1 resolves the credential from the turn record at dequeue, which MI1 S2's interim allows under
   * `single` only.
   */
  tenancy: Tenancy;
  /**
   * How long a TERMINAL turn record lives: `LEAF_RESULT_TTL_SECONDS` plus a margin (async spec
   * §5.1). A non-terminal record has no TTL at all, which is the invariant TurnStore owns.
   */
  turnRecordTtlSeconds: number;
  /**
   * `MOCA_TURN_SUMMARY_BYTES`, default 2048 (#390): the byte cap on the `summary` an async status
   * read carries. Mirrors the worker's SH_TURN_STREAM_TOOL_RESULT_PREVIEW_BYTES, for the same
   * reason -- a polled route must not return whatever a model happened to write.
   */
  turnSummaryBytes: number;
  /**
   * `MOCA_GRANT_TTL_S`, default 300 (MI1 §15): how long a session grant lives before the worker
   * must refresh it. Short on purpose -- with no revocation list, this IS the revocation latency.
   */
  grantTtlS: number;
  /**
   * `MOCA_TURN_MAX_S`, default 1800 (MI1 §15): the deployment-wide ceiling on one turn. A turn may
   * ask for less through its caps and never for more; the clamp is at mint (`grant.ts`'s `turnExp`).
   */
  turnMaxS: number;
  /**
   * `MOCA_INFERENCE_URL`: the inference listener as a WORKER dials it, handed out as
   * `anthropicBaseUrl` in grant mode. Distinct from the bind address, which only `main()` reads:
   * compose and Kubernetes bind a wildcard and are dialled by service name. Required under
   * `MOCA_TENANCY=multi` (`checkGrantRedemption`), absent in every single-tenant deployment.
   */
  inferenceUrl?: string;
  /**
   * #394. `allow` is the SSRF control and is fail-closed: empty means notifications are off, and
   * `PUT /v1/notifications` says so by name. The rest are the per-subject rate limits.
   */
  notify: {
    allow: Destination[];
    /** Public base url for the approval deep link. Absent means the link is omitted. */
    baseUrl?: string;
    minIntervalS: number;
    perHour: number;
    failMax: number;
  };
}

export interface CpDeps {
  index: OwnershipIndex;
  credentials: CredentialStore;
  /** Content-addressed config bundles (ADR-0038); the same Redis the ownership index uses. */
  bundles: BundleRedisLike & BundleBudgetRedisLike;
  identity: IdentityProvider;
  /** ADR-0045: present only when SH_TEST_USERS > 0; its absence is what 404s the test-login route. */
  testUsers?: TestUserProvider;
  signer: {
    kid: string;
    mint(input: MintInput): string;
    signJws(typ: string, claims: object): string;
  };
  /** Refresh-token families (B14). RedisRefreshStore in production; MemoryRefreshStore in tests. */
  refresh: RefreshStore;
  /**
   * The public halves used to VERIFY a presented token at the exchange (Task 12). Normally just the
   * signer's own public key; a list during a rotation window.
   */
  verifyKeys: Map<string, KeyObject>;
  config: CpConfig;
  /** Epoch MILLISECONDS. Injectable so no test depends on the wall clock. */
  now(): number;
  /** randomUUID by default. A control-plane-minted id is always its own leafSessionId (gap #10). */
  newId(): string;
  runKubectl?: RunKubectl;
  /** The model catalog's fetch (per-session model spec §4.1); global fetch when absent. A test seam. */
  fetchImpl?: typeof fetch;
  /**
   * Whether the Redis client is connected and ready (main.ts: `client.isReady`). A command issued
   * while it is not ready waits in node-redis's offline queue for as long as the outage lasts, so
   * readyz consults this first rather than awaiting a probe that cannot fail (#423, spike F2).
   * Absent means "do not know", and readyz falls back to asking the index.
   */
  redisReady?: () => boolean;
  /**
   * How long readyz waits on the index before calling Redis unavailable; 500 ms by default. Below
   * the kubelet's 1 s default probe timeout, so a connected-but-wedged Redis answers 503 rather
   * than timing the probe out (#434). A test seam, not a setting.
   */
  readyzTimeoutMs?: number;
  /** Release the Redis client. A test that builds deps through depsFromEnv must call it. */
  close?: () => Promise<void>;
  /** The sandbox resource (SBX0 §5); present on the sandbox profile only. */
  sandboxes?: SandboxStore;
  /**
   * A releaser to use instead of the relay's control listener (`config.relayRelease`, #338): a
   * test seam. Production leaves it absent and releaserOf builds the listener's from the config.
   */
  relayRelease?: RelayReleaser;
  /** How long a release may hold up a DELETE or the sweep; RELEASE_BOUND_MS. A test seam. */
  releaseBoundMs?: number;
  /**
   * Where the admin settings read's `runtime` block finds the cgroup filesystem (runtime-read.ts,
   * #1332); `/sys/fs/cgroup` when absent. A test seam, not a setting.
   */
  cgroupDir?: string;
  /**
   * Where that read finds procfs, for the process's own cgroup (`self/cgroup`) and the cgroup
   * mounts (`self/mountinfo`); `/proc` when absent. A test seam, not a setting.
   */
  procDir?: string;
  /**
   * How a held wanted read (`GET /v1/hosts/{host}/wanted?since=…&wait=…`, #1281) waits between
   * its re-reads: a test seam, so a test steps the hold on its own clock. Production leaves it
   * absent: a real timer of WANTED_RECHECK_MS, cut short by the request's end.
   */
  wantedSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Wakes held wanted reads on a catalog write or a host report (#1281). Absent, a held read
   * re-reads only on its slow timer (WANTED_RECHECK_MS).
   */
  wantedWake?: WantedWake;
  /** Per-sandbox egress logs, beside `sandboxes`; absent, the routes store nothing. */
  egress?: EgressStore;
  /**
   * The template provenance store (template lifecycle spec §7). Absent, nothing is recorded and no
   * handler's behavior changes; when present, a sandbox's create and end are recorded on its
   * template's chain.
   */
  provenance?: ProvenanceStore;
  /**
   * The template catalog (template lifecycle spec §3.1), opened with `provenance` when
   * SH_PROVENANCE_DIR is set. Absent: built from the sandbox profile's SH_SANDBOX_TEMPLATES, as
   * before the catalog existed.
   */
  templates?: TemplateCatalog;
  /** The relay's presence records, which template readiness is derived from (§3.3). */
  presence?: PresenceReader;
  /**
   * The deployment's template policy (§8), stored with the catalog and recorded in `provenance`;
   * absent without SH_PROVENANCE_DIR, where templates cannot be created through the API.
   */
  policy?: PolicyStore;
  /** The template hosts' inventories and limits (§6.1), as their agents last reported them. */
  hosts?: HostRegistry;
  /** The per-build ownership records (host failover §6.2), whose epoch worker tokens carry. */
  buildOwners?: BuildOwners;
  /** Each template host's last inventory time and fence report (host failover §6.4), in Redis. */
  hostFence?: HostFenceStore;
  /**
   * The failover sweep's memory (failover.ts): each build's last wait or stuck decision, for
   * readiness and the mint's 503. In memory: the next tick after a restart recomputes it.
   */
  failover?: FailoverMemory;
  /**
   * The limits an admin narrowed per template host (#1210, host-limits.ts), opened with
   * `provenance`: absent without SH_PROVENANCE_DIR, and then each host uses its own limits.
   */
  hostLimits?: HostLimitsStore;
  /**
   * The declared workers' migrations to store builds (host failover plan 5 D8, migrations.ts),
   * opened with `provenance`: absent without SH_PROVENANCE_DIR, and then nothing is migrated.
   */
  migrations?: MigrationStore;
  /**
   * Enrollment and roles through the API, opened with `provenance`: absent without
   * SH_PROVENANCE_DIR, when roles and enrollment come from the settings alone, as before.
   */
  members?: MembersStore;
  /** Stdout mirror of audit decisions; defaults to `defaultAuditLog` in depsFromEnv. */
  log?: AuditLog;
  /** The async turn record store (async spec §5.1); absent only in suites that never submit. */
  turns?: TurnStore;
  /** #394's config store. Absent on a profile with no Redis, as `turns` is. */
  notify?: NotifyStore;
  /** The leaf queue, holding turn ids and nothing else (§5.1). */
  turnQueue?: TurnQueue;
  /** Reads `leaf:result:<sid>:<turnId>` for the status route (§4.4); absent means no result. */
  leafResults?: ResultRedisLike;
  /**
   * The GRANT ring's private half (MI1 §6.1), a SEPARATE key from `signer` so a session token can
   * never pass as a grant. Present only when `MOCA_GRANT_SIGNING_KEY` is set, and its absence is
   * what 404s both grant routes (ADR-0045's shape, `server.ts`'s `grants` feature).
   */
  grantSigner?: { kid: string; signJws(typ: string, claims: object): string };
  /**
   * The public halves used to verify a grant presented at `/internal/grants/refresh`: the grant
   * signer's own key, plus `MOCA_GRANT_PUBLIC_KEYS` during a rotation window. Set together with
   * `grantSigner`; the refresh route is the control plane's only grant verifier, since workers
   * receive grants over the authenticated exchange and never verify them.
   */
  grantVerifyKeys?: Map<string, KeyObject>;
}

/**
 * A deleted session's workspace released on its worker (#338), keyed by its session id. The worker
 * is the session's `sandboxPod`, else the `sandboxId` its last leased turn ran on (both
 * self-reported into the runtime hash, read before the cascade); with neither there is nothing to
 * send, and the audit says so (`no_worker`).
 *
 * The session id is the key of every turn that writes those fields: the harness's `/turn` paths
 * (server.ts, through runtimeFieldsForTurn) lease with `workspace_key` = the session id
 * (select-sandbox.ts). One case runs under another key: an internal leaf run whose agent writes in
 * its context view on a worker with the workspace-subdir capability leases with `workspace_key: ''`
 * (run-leaf.ts `agentWritesInContext`), the worker's shared workspace. That path writes no runtime
 * fields, and `''` is not releasable (both worker tiers refuse an empty key, and it is not the
 * session's alone), so that workspace is not sent here and falls back to the worker's idle reclaim.
 *
 * One `session_workspace_release` audit line either way, its outcome the worker's answer or
 * `not_answered`, the worker under `worker` (it is a worker id, not a sandbox record, so not
 * `sandboxId`): the session record is gone, so nothing retries it, and the worker's idle reclaim is
 * the backstop. Never throws; the DELETE does not wait for it.
 */
async function releaseSessionWorkspace(
  deps: CpDeps,
  rec: SessionRecord,
  runtime: Record<string, string>,
): Promise<void> {
  const worker = runtime.sandboxPod || runtime.sandboxId || '';
  const line = (outcome: string) =>
    auditBestEffort(deps, 'session_workspace_release', rec.sessionId, {
      subject: rec.owner,
      sessionId: rec.sessionId,
      decision: 'session_workspace_release',
      outcome,
      ...(worker ? { worker } : {}),
    });
  if (!worker) {
    await line('no_worker');
    return;
  }
  await withinBound(deps.releaseBoundMs ?? RELEASE_BOUND_MS, async (signal) => {
    let outcome: string;
    try {
      outcome = await releaserOf(deps)!.release(worker, rec.sessionId, signal);
    } catch (err) {
      console.error(
        `[control-plane] the release of session ${rec.sessionId}'s workspace on ${worker} was not ` +
          `answered: ${(err as Error).message} -- idle reclaim on the worker frees it`,
      );
      outcome = 'not_answered';
    }
    await line(outcome);
  });
}

/** `deps.log` with the production default; keeps the field optional on `CpDeps`. */
export const resolveAuditLog = (deps: Pick<CpDeps, 'log'>): AuditLog => deps.log ?? defaultAuditLog;

export interface RequestCtx {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  /** Set by the router for `auth: 'api'` routes. */
  principal?: TokenClaims;
  /** Set by the router for `auth: 'exchange'` routes. */
  exchangeAuthorized?: boolean;
  /** Set by the router for `auth: 'janitor'` routes. */
  janitorAuthorized?: boolean;
  /** Set by the router for `auth: 'egress'` routes: the host whose token was presented. */
  egressHost?: EgressHost;
  /** Set by the router for `auth: 'host'` routes: the template host whose token was presented. */
  host?: string;
  /**
   * The client's address, as server.ts's clientSource derives it (the socket peer, or the
   * X-Forwarded-For entry SH_TRUSTED_PROXY_HOPS trusts). A bound on unauthenticated work keys by
   * it (the oidc login start, #716); it is not an identity, so nothing authorizes by it.
   */
  source?: string;
  /** Optional `Idempotency-Key` request header (#1094). */
  idempotencyKey?: string;
  /**
   * Aborted when the client goes away before the answer is written (server.ts). Only a handler
   * that holds a request (the long-poll wanted read, #1281) reads it.
   */
  signal?: AbortSignal;
}

export type Handler = (
  ctx: RequestCtx,
  deps: CpDeps,
) => Promise<{
  status: number;
  body: unknown;
  contentType?: string;
  /** Extra response headers (the oidc page's cache/frame policy); nothing by default. */
  headers?: Record<string, string>;
}>;

export function requirePrincipal(ctx: RequestCtx): TokenClaims {
  if (!ctx.principal) throw new CpError('token_required', 'this route requires a token');
  return ctx.principal;
}

/**
 * The single ownership choke point (spec §5.4). Every session-scoped handler goes through it, and
 * Task 13's enumeration test proves that claim rather than trusting it.
 *
 * A non-owner gets 404, NOT 403: a 403 is an existence oracle. Session ids are unguessable UUIDs so
 * the leak is small, but 404 is the standard answer and the one we would otherwise have to change
 * later (spec §8.1). An unknown session and someone else's session are therefore indistinguishable.
 *
 * `admin` deliberately does NOT bypass this. The role gates `?owner=` on the LIST route only; the
 * privilege to read another user's session body is a separate one MU1 does not grant, and folding it
 * in here would make every later authz rule ambiguous.
 */
export async function assertOwner(
  sessionId: string,
  principal: TokenClaims | undefined,
  deps: CpDeps,
): Promise<SessionRecord> {
  if (!principal) throw new CpError('token_required', 'this route requires a token');
  const rec = await deps.index.get(sessionId);
  if (!rec || rec.owner !== principal.sub) {
    throw new CpError('session_not_found', undefined, sessionId);
  }
  return rec;
}

/** A query integer must be rejected, not coerced: `parseInt('abc')` is NaN and pages by nothing. */
function intQuery(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new CpError('invalid_request', `${name} must be a number`);
  return n;
}

/**
 * The body both grants answer with (device flow and refresh, B14 §4.3): an API token now, and the
 * refresh token behind it. Roles are the CALLER's current ones -- never replayed from a record.
 */
function loginBody(
  deps: CpDeps,
  who: { subject: string; displayName: string; roles: string[]; idpEnrolled?: boolean },
  refresh: { refreshToken: string; absExpS: number },
) {
  const iat = seconds(deps);
  return {
    token: deps.signer.mint({
      sub: who.subject,
      tenant: who.subject, // one subject is one tenant in MU1 (spec §11.2)
      roles: who.roles,
      scope: ['api'],
      // The login's IdP-group mark (#1282): a signed claim, so the routes and the
      // refresh honor what the verified id_token said until the next login.
      ...(who.idpEnrolled ? { idpEnrolled: true } : {}),
      ttlSeconds: deps.config.apiTokenTtlSeconds,
      iss: apiIssuer(deps.config),
      now: iat,
    }),
    subject: who.subject,
    displayName: who.displayName,
    roles: who.roles,
    expiresAt: iat + deps.config.apiTokenTtlSeconds,
    refreshToken: refresh.refreshToken,
    refreshExpiresAt: refresh.absExpS,
  };
}

/**
 * A `session` record on its build's chain (lifecycle spec §7.1), written BEST EFFORT: it records a
 * create or delete that has already happened, so a failed append is logged and the write stands, as
 * the audit mirroring does (auditBestEffort). Throwing would answer 500 for a session that exists,
 * or is gone, and a client retrying that create would make a second session.
 */
async function appendSessionRecord(
  deps: CpDeps,
  stream: string,
  subject: string,
  body: Record<string, unknown>,
): Promise<void> {
  try {
    await deps.provenance!.append({ stream, kind: 'session', subject, body });
  } catch (err) {
    console.error(
      `[control-plane] session record write failed for ${String(body.sessionId)} (${String(body.state)}): ` +
        `${(err as Error)?.message ?? String(err)} -- the write itself SUCCEEDED`,
    );
  }
}

async function turnInFlight(sessionId: string, deps: CpDeps): Promise<boolean> {
  const runtime = await deps.index.getRuntime(sessionId);
  const started = Number(runtime.turnStartedAt ?? 0);
  const ended = Number(runtime.turnEndedAt ?? 0);
  return started > 0 && started > ended;
}

/** The body of putConfigBundle; `seen` collects what the refusal audit row can name. */
async function storeConfigBundle(
  p: TokenClaims,
  body: Record<string, unknown>,
  deps: CpDeps,
  seen: { configRef?: string; bytes?: number },
): Promise<{ status: number; body: unknown }> {
  const digest = body.digest;
  if (typeof digest !== 'string') throw new CpError('invalid_request', 'digest must be a string');
  try {
    assertValidDigest(digest);
  } catch {
    throw new CpError('invalid_request', 'digest must be sha256:<64 lowercase hex>');
  }
  seen.configRef = digest;
  if (typeof body.tar !== 'string' || body.tar.length === 0) {
    throw new CpError('invalid_request', 'tar must be a non-empty base64 string');
  }
  // Buffer.from skips invalid characters, which would surface a garbled upload as digest_mismatch.
  if (body.tar.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.tar)) {
    throw new CpError('invalid_request', 'tar must be strict base64');
  }
  const tar = Buffer.from(body.tar, 'base64');
  seen.bytes = tar.length;
  if (tar.length > MAX_BUNDLE_BYTES) {
    throw new CpError(
      'invalid_request',
      `bundle is ${tar.length} bytes; the limit is ${MAX_BUNDLE_BYTES} bytes`,
    );
  }
  let uploaded: boolean;
  const nowMs = deps.now();
  const limits = {
    subjectBytes: deps.config.bundleSubjectBytes,
    totalBytes: deps.config.bundleTotalBytes,
  };
  const key = bundleKey(digest);
  /** A stored digest is free: refresh it and report it unchanged. */
  const refreshed = async () => {
    if ((await deps.bundles.exists(key)) === 0) return false;
    await deps.bundles.expire(key, DEFAULT_BUNDLE_TTL_SECONDS);
    await refreshBundle(deps.bundles, digest, nowMs);
    return true;
  };
  try {
    const value = prepareBundle(digest, tar);
    uploaded =
      !(await refreshed()) &&
      (await withBundleLock(async () => {
        if (await refreshed()) return false; // stored by a concurrent upload while we queued
        const charged = Math.max(value.length, MIN_BUNDLE_CHARGE_BYTES);
        await admitBundle(deps.bundles, limits, p.sub, digest, charged, nowMs);
        // Charged before the SET, so a stored bundle is never left uncharged. A record that fails
        // partway is rolled back too, so it leaves no phantom charge on the budget.
        try {
          await recordBundle(deps.bundles, p.sub, digest, charged, nowMs);
          await deps.bundles.set(key, value, { EX: DEFAULT_BUNDLE_TTL_SECONDS });
        } catch (err) {
          await unrecordBundle(deps.bundles, p.sub, digest).catch(() => undefined);
          throw err;
        }
        return true;
      }));
  } catch (err) {
    if (err instanceof CpError) throw err;
    if (err instanceof BundleDigestMismatchError) throw new CpError('digest_mismatch', err.message);
    // A format this release cannot read (#510): refused here, where the client that built it hears
    // why, instead of stored for every turn that names it to fail on. No new error code: the
    // request is one this control plane cannot accept, and the message says what to upgrade.
    if (err instanceof BundleFormatError) throw new CpError('invalid_request', err.message);
    console.error(
      `[control-plane] putConfigBundle configRef=${digest}: ${(err as Error)?.message ?? String(err)}`,
    );
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
  await auditBestEffort(deps, 'putConfigBundle', `configRef=${digest}`, {
    subject: p.sub,
    configRef: digest,
    bytes: tar.length,
    decision: uploaded ? 'config_bundle_uploaded' : 'config_bundle_unchanged',
  });
  return { status: 201, body: { digest, uploaded } };
}

/** Public view of a session record. `turns` comes from the display-only runtime hash. */
async function sessionView(rec: SessionRecord, deps: CpDeps) {
  const runtime = await deps.index.getRuntime(rec.sessionId);
  // The tier the session actually runs in: what it was created with, or -- for '' or a record that
  // predates P6.3 -- today's default, which the exchange names for it. Null only when untiered.
  const tier = viewTier(rec, deps.config.sandboxTiers);
  return {
    sessionId: rec.sessionId,
    owner: rec.owner,
    tenant: rec.tenant,
    createdAt: rec.createdAt,
    state: rec.state,
    configRef: rec.configRef,
    lastTurnAt: runtime.lastTurnAt ? Number(runtime.lastTurnAt) : null,
    turns: runtime.turns ? Number(runtime.turns) : 0,
    sandboxTier: tier,
    // Shown on a deployment that declares templates, and wherever the session named one, so a
    // dropped template is visible too (it fails closed); a view elsewhere is unchanged.
    ...(deps.config.sessionTemplates || rec.sandboxTemplate
      ? {
          sandboxTemplate: rec.sandboxTemplate || null,
          // The build the template resolved to at creation (combined control plane spec §3.4),
          // which its turns run on; its manifest hash, null for an imported build.
          sandboxBuildId: rec.sandboxBuildId || null,
          templateManifestHash: rec.sandboxBuildId?.startsWith('sha256:')
            ? rec.sandboxBuildId
            : null,
        }
      : {}),
    model: rec.model || null,
  };
}

/**
 * The credential a session created now would record: the named one, or -- for a subject with no
 * inference credential of its own -- '' for the operator fallback (spec §6.4). Shared by
 * createSession and the catalog route, which must list for exactly the credential a session would use.
 */
export function newSessionCredential(
  descriptors: CredentialDescriptor[],
  requested: string | undefined,
  deps: CpDeps,
): string {
  const fallback =
    requested === undefined &&
    deps.config.allowOperatorFallback &&
    !!deps.config.operatorInferenceToken &&
    !descriptors.some((d) => d.consumer === 'inference');
  return fallback ? '' : resolveInferenceName(descriptors, requested);
}

/** A requested model id, validated: undefined when absent (spec §4.2). */
function modelParam(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !MODEL_ID_RE.test(raw)) {
    throw new CpError(
      'invalid_request',
      'model must be a model id: 1-256 printable ASCII characters, no spaces',
    );
  }
  return raw;
}

/** Check a model against the catalog of the credential `rec` runs on (spec §4.2, §4.3). */
async function chooseFor(
  rec: { owner: string; credentialName: string; sessionId?: string },
  model: string,
  deps: CpDeps,
): Promise<ModelChoice> {
  const r = await resolveInference(rec, deps);
  // The catalog sends the real secret in every mode, so the exchange's direct-mode refusal applies
  // here unconditionally: a misdirected secret must not leave even to list models (final review F1).
  refuseMisdirectedSecret(r, rec.sessionId);
  return chooseModel(targetOf(r), model, r.credentialName, catalogHostsOf(deps), deps.fetchImpl);
}

/** The hosts the catalog may contact (spec §4.1): never a user-chosen endpoint unvetted (R1). */
const catalogHostsOf = (deps: CpDeps) =>
  catalogAllowList(deps.config.modelCatalogHosts ?? [], deps.config.defaultInferenceEndpoint);

/** The catalog body for the credential `rec` runs on (per-session model spec §4.1). */
async function catalogFor(
  rec: { owner: string; credentialName: string; sessionId?: string },
  deps: CpDeps,
) {
  const r = await resolveInference(rec, deps);
  refuseMisdirectedSecret(r, rec.sessionId); // as in chooseFor
  return {
    status: 200,
    body: {
      credential: r.credentialName,
      // Wildcard routes are not models (final review F8): the body keeps its `{ credential, models }`.
      models: (await fetchModelCatalog(targetOf(r), catalogHostsOf(deps), deps.fetchImpl)).models,
    },
  };
}

/**
 * Escape everything HTML-significant in a value that came from a query string (the callback's
 * `state`, an error message) before it is placed in the page: the page is served to a browser on
 * the strength of a URL a forger can construct, so a `<script>` in a parameter must render as
 * text, never execute.
 */
function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * The callback page: one inline-styled HTML document, no external resources, no scripts. The
 * headers make it un-frameable, uncached and referer-silent: a framed confirmation form is a
 * clickjacking surface, and the page's URLs and tokens must not live in a cache or leak onward.
 */
function htmlPage(
  title: string,
  bodyHtml: string,
  status = 200,
): {
  status: number;
  body: string;
  contentType: string;
  headers: Record<string, string>;
} {
  const page =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>moca — ${escapeHtml(title)}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:28em;margin:4em auto;padding:0 1em">` +
    `<h2>moca</h2>${bodyHtml}</body></html>`;
  return {
    status,
    body: page,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'",
      'Referrer-Policy': 'no-referrer',
    },
  };
}

/** The OIDC callback's two rounds, shared by the GET (query) and POST (form) routes. */
async function oidcCallbackImpl(
  deps: CpDeps,
  field: (k: string) => string | null,
): Promise<{ status: number; body: string; contentType: string; headers: Record<string, string> }> {
  if (!deps.identity.handleCallback) {
    return {
      status: 400,
      body: 'this control plane has no oidc identity provider: set SH_IDENTITY_PROVIDER=oidc',
      contentType: 'text/plain',
      headers: {},
    };
  }
  const state = field('state') ?? undefined;
  try {
    const { outcome, confirmToken } = await deps.identity.handleCallback({
      code: field('code') ?? undefined,
      state,
      error: field('error') ?? undefined,
      confirm: field('confirm') ?? undefined,
      token: field('ct') ?? undefined,
    });
    if (outcome === 'confirmed') {
      return htmlPage('Sign-in confirmed', '<p>Sign-in confirmed — return to your terminal.</p>');
    }
    if (outcome === 'refused') {
      return htmlPage(
        'Sign-in refused',
        '<p>The sign-in was refused. Return to your terminal for the reason, and start again there.</p>',
      );
    }
    const wrong = outcome === 'wrong_code';
    // A wrong-code re-render echoes back the ct THIS request carried: the sender already holds
    // it, so echoing exposes nothing, while omitting it would ship ct="" and make every retry
    // fail the token check -- four more submits and the login is refused even with the right
    // code (review round 3). Only round 1 ever introduces a NEW token.
    const ct = confirmToken ?? field('ct') ?? '';
    // The one case neither source covers: a reload of, or Back to, the round-1 page. That re-GETs
    // the provider's redirect; the spent code is refused, the login is left parked, and there is
    // no token to put in a form. Rendering a form with ct="" would burn a try per submit until
    // the login is denied -- so render an explanation instead, and never a form that cannot work.
    if (ct === '') {
      return htmlPage(
        'Sign-in page expired',
        '<p>This page is no longer valid — use the tab that opened from the sign-in, or start' +
          ' again in your terminal.</p>',
      );
    }
    return htmlPage(
      'Confirm your sign-in',
      `${wrong ? '<p style="color:#b00">That code is not right — try again.</p>' : ''}` +
        '<p>Enter the code shown in your terminal to finish signing in.</p>' +
        `<form method="POST" action="/v1/auth/oidc/callback">` +
        `<input type="hidden" name="state" value="${escapeHtml(state ?? '')}">` +
        // The browser-bound half of the binding (oidc.ts): minted in the round-1 response this
        // browser received, invisible to whoever started the login, required in round 2.
        `<input type="hidden" name="ct" value="${escapeHtml(ct)}">` +
        `<input name="confirm" autocomplete="off" autofocus required maxlength="9" ` +
        `placeholder="XXXX-XXXX" style="font-size:1.2em;padding:.4em;letter-spacing:.15em">` +
        `<button style="font-size:1.1em;padding:.4em .8em">Confirm</button></form>`,
    );
  } catch (err) {
    const status = err instanceof CpError ? statusFor(err.code) : 500;
    const message =
      err instanceof CpError && err.message ? err.message : 'the sign-in could not be completed';
    return htmlPage('Sign-in failed', `<p>${escapeHtml(message)}</p>`, status);
  }
}

const INSTALL_MOCACTL =
  'curl -fsSL https://raw.githubusercontent.com/rossoctl/moca/main/scripts/install-mocactl.sh | sh';
const GUIDE = 'https://github.com/rossoctl/moca/blob/main/docs';

/**
 * GET /'s text (#779): what this URL is, where its API is, how to get the client, and whom to ask
 * for more egress. Plain text, so `curl` reads it as well as a browser does. It names no URL of the
 * deployment: the page is the same wherever it is served or pasted, and echoing the request's Host
 * would hand a caller its own input back. The URLs it does name are the project's public ones.
 */
export function indexPage(profile: RouteProfile, version?: string): string {
  const sandbox = profile !== 'harness';
  const harness = profile !== 'sandbox';
  const what = profile === 'sandbox' ? ' (the sandbox service)' : '';
  const lines = [
    `This is a Moca control plane${what}${version ? `, version ${version}` : ''}.`,
    '',
    "It is Moca's API, not a website. Its routes are under /v1 at this URL, and",
    'GET /v1/discovery (public, JSON) describes this deployment.',
    '',
    "Use mocactl, Moca's client. To install it:",
    `  ${INSTALL_MOCACTL}`,
    ...(sandbox
      ? [
          'For sandboxes, log in with:',
          '  mocactl sbx login --control-plane-url <this URL>',
          `  (guide: ${GUIDE}/sandbox/user-guide.md)`,
        ]
      : []),
    ...(harness
      ? [
          'For sessions, log in with:',
          '  SH_CONTROL_PLANE_URL=<this URL> mocactl login',
          `  (guide: ${GUIDE}/guides/manage-multi-user-sessions.md)`,
        ]
      : []),
    '',
    'A sandbox reaches only the hosts on its egress allowlist; any other host answers',
    '403 destination_denied. To have a host added, or your account enrolled,',
    'ask the operator of this deployment.',
  ];
  return lines.join('\n') + '\n';
}

/**
 * Discovery's session templates: each declared entry's id, description and tools. A retired entry
 * (plan 5 Task 12) is kept for the catalog, and offered only while its id still has a registered
 * build there: `default` stays offered after its imported worker retires (its replicas serve it),
 * a folded `default-w2` does not (review S1).
 */
async function offeredTemplates(
  deps: CpDeps,
  templates: SandboxTemplate[],
): Promise<{ id: string; description: string; tools: string[] }[]> {
  const out = [];
  for (const t of templates) {
    if (t.retired) {
      const doc = await deps.templates?.get(t.id);
      if (!doc?.builds.some((b) => b.status === 'registered')) continue;
    }
    out.push({ id: t.id, description: t.description, tools: t.tools });
  }
  return out;
}

export const HANDLERS: Record<string, Handler> = {
  healthz: async () => ({ status: 200, body: 'ok' }),

  getIndex: async (_ctx, deps) => ({
    status: 200,
    body: indexPage(deps.config.routeProfile ?? 'harness', deps.config.version),
    contentType: 'text/plain; charset=utf-8',
  }),

  /**
   * §7's `async_quota_refusals`. Process-local and reset by a restart, like every count in the
   * supervisor's own /metrics: with more than one replica a scraper sees one replica's share per
   * request. That is the right trade for a rate signal -- a shared counter would put a Redis write
   * on the refusal path, which is the one path already shedding load.
   */
  getMetrics: async (ctx) => {
    const p = requirePrincipal(ctx);
    if (!isAdmin(p)) throw new CpError('forbidden', '/metrics requires the admin role');
    return { status: 200, body: { counters: asyncCounters() } };
  },
  // `null`, not a 404, when unset: the client can tell "this deployment advertises no harness" from
  // "this control plane predates discovery" and name the right fix for each.
  // SBX0 §4.1 (v1.1): the sandbox profile answers only where clients send Exec, and the CA to trust
  // when its certificate is self-issued (absent otherwise); templates are at the fixed /v1/templates.
  getDiscovery: async (_ctx, deps) => {
    const profile = deps.config.routeProfile ?? 'harness';
    let sandboxFields: Record<string, string> = {};
    if (profile !== 'harness') {
      const sbx = deps.config.sandbox;
      // Never fall through to the harness body: a sandbox profile without its config is a bug.
      if (!sbx) throw new CpError('internal_error', `the ${profile} profile has no sandbox config`);
      sandboxFields = {
        execEndpoint: sbx.execEndpoint,
        ...(sbx.execCa ? { execCa: sbx.execCa } : {}),
      };
    }
    if (profile === 'sandbox') {
      return {
        status: 200,
        body: { profile: 'sandbox', ...sandboxFields, version: deps.config.version ?? null },
      };
    }
    // harness, and combined (combined control plane spec §3.1): the harness fields, plus the
    // sandbox ones on combined.
    return {
      status: 200,
      body: {
        harnessUrl: deps.config.publicHarnessUrl ?? null,
        sandboxTiers: deps.config.sandboxTiers,
        // Only when declared (session-templates spec §3.3), so discovery elsewhere is byte-identical.
        // The seed is the harness's business: clients see what they choose between.
        ...(deps.config.sessionTemplates
          ? { sandboxTemplates: await offeredTemplates(deps, deps.config.sessionTemplates) }
          : {}),
        version: deps.config.version ?? null,
        profile,
        ...sandboxFields,
      },
    };
  },

  startDeviceAuth: async (ctx, deps) => ({
    status: 200,
    body: await deps.identity.startDeviceAuth(ctx.source),
  }),

  completeDeviceAuth: async (ctx, deps) => {
    const deviceCode = asRecord(ctx.body).deviceCode;
    if (typeof deviceCode !== 'string' || deviceCode.length === 0) {
      throw new CpError('invalid_request', 'deviceCode is required');
    }
    // A pending authorization propagates as authorization_pending (428) -- the client polls.
    const fromIdp = await deps.identity.completeDeviceAuth(deviceCode);
    // Roles and store enrollment now: an API grant counts at login as at every request.
    const m = await membershipNow(deps, fromIdp.subject, fromIdp.roles);
    const principal = { ...fromIdp, roles: m.roles };
    // SBX0 §4.2: on the sandbox profile only enrolled subjects (and admins) get a login, and the
    // refusal comes BEFORE a refresh family is issued, so nothing is left behind for them.
    // idpEnrolled: the oidc provider's group claim marked this subject at login (#1282) —
    // this gate serves the oidc device-style logins as well as GitHub's.
    if (
      !isEnrolled(
        principal.subject,
        principal.roles,
        deps.config,
        m.enrolled,
        principal.idpEnrolled === true,
      )
    ) {
      throw notEnrolled(principal.subject);
    }
    const label = asRecord(ctx.body).label;
    const issued = await deps.refresh.issue({
      subject: principal.subject,
      displayName: principal.displayName,
      // The refresh family keeps the mark (#1282): a refresh has no id_token, so the
      // family carries the login's group decision to the next token. (The test-user
      // login below takes the same spread harmlessly: a test principal has no mark.)
      ...(principal.idpEnrolled ? { idpEnrolled: true } : {}),
      label: typeof label === 'string' ? label : '',
      nowMs: deps.now(),
    });
    return { status: 200, body: loginBody(deps, principal, issued) };
  },

  /**
   * A test-user login (ADR-0045). Deliberately the same two calls as completeDeviceAuth -- issue a
   * refresh family, return loginBody -- so a test user is indistinguishable from a GitHub user
   * everywhere downstream: token TTLs, rotation, roles, ownership, audit, credentials.
   *
   * Order matters. The 404 comes first, so a deployment without test users reveals nothing; the
   * secret check comes before the index is even looked at, so an unauthenticated caller cannot
   * learn how many test users exist by probing indexes.
   */
  testUserToken: async (ctx, deps) => {
    const provider = deps.testUsers;
    // Belt and braces: routes.ts leaves this route UNMOUNTED when test users are off, so what a
    // caller actually sees is an unrouted 404 -- before server.ts reads the body, which would
    // otherwise answer 400 to an empty one and reveal that the route exists. This guard only
    // matters if a future wiring mistake mounts the route without a provider.
    if (!provider) throw new CpError('not_found', 'not_found');
    const body = asRecord(ctx.body);
    const secret = body.secret;
    if (typeof secret !== 'string' || !provider.authenticates(secret)) {
      // Audited, because this endpoint mints a real login -- an admin one, if SH_ADMIN_SUBJECTS
      // names the subject -- so a brute-force attempt must leave a trace an operator can find.
      // The presented value is NEVER recorded; the subject is '-' because the caller proved nothing.
      resolveAuditLog(deps)({
        event: 'audit',
        ts: String(deps.now()),
        subject: '-',
        decision: 'test_user_login_refused',
        reason: typeof secret === 'string' ? 'wrong_secret' : 'no_secret',
      });
      // One code for a missing and a wrong secret alike: distinguishing them tells a prober which
      // half of the problem to work on.
      throw new CpError('unauthorized', 'test-user login refused: wrong or missing secret');
    }
    const index = body.index;
    if (typeof index !== 'number' || !provider.has(index)) {
      throw new CpError('invalid_request', `index must be a whole number in 1..${provider.count}`);
    }
    const fromProvider = provider.principalFor(index);
    const m = await membershipNow(deps, fromProvider.subject, fromProvider.roles);
    const principal = { ...fromProvider, roles: m.roles };
    // SBX0 §4.2's enrolment gate applies to a test login as to any other, and on the sandbox
    // profile it IS the authentication: a test user that nothing enrols is refused HERE, at login,
    // rather than later at the sandbox routes. main.ts refuses to boot a positive SH_TEST_USERS
    // that nothing enrols, so this answers a stack whose enrolment changed under it.
    if (!isEnrolled(principal.subject, principal.roles, deps.config, m.enrolled)) {
      throw notEnrolled(principal.subject);
    }
    const label = body.label;
    const issued = await deps.refresh.issue({
      subject: principal.subject,
      displayName: principal.displayName,
      // The refresh family keeps the mark (#1282): a refresh has no id_token, so the
      // family carries the login's group decision to the next token. (The test-user
      // login below takes the same spread harmlessly: a test principal has no mark.)
      ...(principal.idpEnrolled ? { idpEnrolled: true } : {}),
      label: typeof label === 'string' ? label : '',
      nowMs: deps.now(),
    });
    return { status: 200, body: loginBody(deps, principal, issued) };
  },

  // The OIDC callback is the one route answered by a BROWSER, not by mocactl, so it answers HTML
  // (escapeHtml escapes everything a provider or a forger can put in a query or a form field).
  // Two rounds share the path (oidc.ts): the provider's redirect (GET ?code=) renders the
  // confirmation form that asks for the terminal's user code -- the browser-to-terminal binding
  // -- and the form's submission (POST, urlencoded) completes the sign-in, keeping the code and
  // the browser token out of URLs, access logs and browser history. The refusal for a provider
  // that holds its own flow (GitHub) names the setting to change, as the device-flow refusals do.
  // GET is the provider's redirect target only; the confirmation submits by POST, so a confirm
  // attempt over GET (an old bookmarked form, a hand-built link) is refused rather than run --
  // the code and the browser token must never ride a URL, an access log, or browser history.
  oidcCallback: async (ctx, deps) => {
    if (ctx.query.get('confirm') !== null || ctx.query.get('ct') !== null) {
      return htmlPage(
        'Confirm your sign-in',
        '<p>This link only receives the sign-in redirect. Use the form on the sign-in page to' +
          ' enter your code.</p>',
        400,
      );
    }
    return oidcCallbackImpl(deps, (k) => ctx.query.get(k));
  },

  oidcCallbackSubmit: (ctx, deps) => {
    const form = asRecord(ctx.body);
    return oidcCallbackImpl(deps, (k) => {
      const v = form[k];
      return typeof v === 'string' ? v : null;
    });
  },

  refreshAuth: async (ctx, deps) => {
    const body = asRecord(ctx.body);
    // RFC 6749 §6's shape, so a standard OAuth client library can drive it.
    if (body.grant_type !== 'refresh_token') {
      throw new CpError('invalid_request', "grant_type must be 'refresh_token'");
    }
    const token = body.refresh_token;
    if (typeof token !== 'string')
      throw new CpError('invalid_request', 'refresh_token is required');
    // The wrong shape is refused before it is hashed or looked up (B14 Review Focus 3).
    if (!isRefreshTokenShape(token)) throw new CpError('invalid_grant', 'refresh token refused');
    const r = await deps.refresh.rotate(token, deps.now());
    // One code for every refusal: the client's only move is to log in again (errors.ts).
    if (!r.ok) throw new CpError('invalid_grant', `refresh token refused: ${r.reason}`);
    const m = await membershipNow(deps, r.subject, deps.identity.rolesFor(r.subject));
    const roles = m.roles;
    // A subject removed from SH_ALLOWED_SUBJECTS (or unenrolled through the API) loses access at
    // its next refresh, not its next login.
    // rotate() has already stored a successor the client never sees, so the token it still holds is
    // superseded: presented again after the grace window it would read as reuse, revoke the family
    // as theft and audit refresh_reuse_detected. Revoke the family here, under a reason of its own,
    // so that token is a plain `revoked` refusal instead.
    // The revoke is best effort: a store failure here must not turn the answer into a 503, which a
    // client reads as "unreachable" and so keeps the superseded token. The refusal is the 403.
    // The IdP-group mark (#1282) rides the FAMILY, not any token: a refresh has no id_token,
    // so this is what keeps a group-enrolled session alive until its next login — which is the
    // stated "leaving the group takes effect at the next login" semantics.
    if (!isEnrolled(r.subject, roles, deps.config, m.enrolled, r.idpEnrolled === true)) {
      try {
        await deps.refresh.revoke(r.refreshToken, deps.now(), 'not_enrolled');
      } catch (err) {
        console.error(
          `[control-plane] refreshAuth: revoking a de-enrolled family failed: ${(err as Error)?.message ?? String(err)}`,
        );
      }
      throw notEnrolled(r.subject, 'no longer');
    }
    return {
      status: 200,
      body: loginBody(
        deps,
        {
          subject: r.subject,
          displayName: r.displayName,
          roles,
          ...(r.idpEnrolled ? { idpEnrolled: true } : {}),
        },
        r,
      ),
    };
  },

  revokeAuth: async (ctx, deps) => {
    const token = asRecord(ctx.body).token;
    if (typeof token !== 'string') throw new CpError('invalid_request', 'token is required');
    // RFC 7009 §2.2: 200 whether or not the token named anything, so the answer is no oracle.
    if (isRefreshTokenShape(token)) await deps.refresh.revoke(token, deps.now());
    return { status: 200, body: {} };
  },

  revokeAllAuth: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    return { status: 200, body: { revoked: await deps.refresh.revokeAllFor(p.sub, deps.now()) } };
  },

  getMe: async (ctx) => {
    const p = requirePrincipal(ctx);
    return { status: 200, body: { subject: p.sub, tenant: p.tenant, roles: p.roles ?? [] } };
  },

  listModels: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    const requested = ctx.query.get('credential') ?? undefined;
    const descriptors = await deps.credentials.list(p.sub);
    return catalogFor(
      { owner: p.sub, credentialName: newSessionCredential(descriptors, requested, deps) },
      deps,
    );
  },

  createSession: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    const body = asRecord(ctx.body);
    const requested = asRecord(body.credentials).inference;
    if (requested !== undefined && typeof requested !== 'string') {
      throw new CpError('invalid_request', 'credentials.inference must be a string');
    }
    let configRef: string | null = null;
    if (body.configRef !== undefined) {
      if (typeof body.configRef !== 'string') {
        throw new CpError('configRef_invalid', 'configRef must be a string');
      }
      try {
        configRef = assertValidDigest(body.configRef);
      } catch {
        throw new CpError('configRef_invalid', 'configRef must be sha256:<64 lowercase hex>');
      }
    }
    // Resolved HERE, at creation, and recorded -- so a missing key fails now rather than three turns
    // in, and a credential added later cannot turn a running session ambiguous (spec §6.4, gap #4).
    // This is also the first of the two policy points that make MU1 fail closed before P5's sentinel
    // exists (spec §3.5): the deployment's own ANTHROPIC_AUTH_TOKEN is not consulted, so a
    // credential-less subject gets a session only through the operator fallback below.
    const descriptors = await deps.credentials.list(p.sub);
    // The operator fallback (spec §6.4) is for a subject with no inference credential of its own: such
    // a session records NO credential name, and the exchange resolves the operator's key per turn,
    // attributably. A session that names a credential never falls back, here or at exchange: a typo
    // must 400, and a credential deleted mid-session ends its turns (exchange.ts).
    const credentialName = newSessionCredential(descriptors, requested, deps);
    const requestedModel = modelParam(body.model);

    // The sandbox tier (P6.3 spec §3.3), resolved and RECORDED here like the credential: a later change
    // to the deployment default must not move an existing session between tiers.
    const sandbox = body.sandbox;
    if (
      sandbox !== undefined &&
      (typeof sandbox !== 'object' || sandbox === null || Array.isArray(sandbox))
    ) {
      throw new CpError('invalid_request', 'sandbox must be an object');
    }
    const requestedTier = asRecord(sandbox).tier;
    if (requestedTier !== undefined && typeof requestedTier !== 'string') {
      throw new CpError('invalid_request', 'sandbox.tier must be a string');
    }
    const tiers = deps.config.sandboxTiers;
    if (requestedTier !== undefined && !tiers) {
      throw new CpError('invalid_request', 'this deployment declares no sandbox tiers');
    }
    if (requestedTier !== undefined && tiers && !tiers.names.includes(requestedTier)) {
      throw new CpError(
        'invalid_request',
        `unknown sandbox tier '${requestedTier}': this deployment declares ${tiers.names.join(', ')}`,
      );
    }
    const sandboxTier = requestedTier ?? tiers?.default ?? '';
    // The sandbox template (session-templates spec §3.3), recorded like the tier. Omitted: none, and
    // the session runs only on untemplated workers (§4).
    const requestedTemplate = asRecord(sandbox).template;
    if (requestedTemplate !== undefined && typeof requestedTemplate !== 'string') {
      throw new CpError('invalid_request', 'sandbox.template must be a string');
    }
    const activateField = asRecord(sandbox).activate;
    if (activateField !== undefined && typeof activateField !== 'boolean') {
      throw new CpError('invalid_request', 'sandbox.activate must be true or false');
    }
    // With a template store, a session's template resolves through the catalog as a sandbox's does
    // (combined control plane spec §3.4): `id`, `id:tag` or `id@sha256:…`, a registered build the
    // caller may see. Its activation on first use (§6.4) comes last, below, once nothing else can
    // refuse the create.
    let resolved: { id: string; buildId: string; build: TemplateBuild } | undefined;
    let forUse: Awaited<ReturnType<typeof resolveForUse>> | undefined;
    // Drawn before the resolution: a replica set's member is chosen by it (plan 5, D6).
    const sessionId = deps.newId();
    if (requestedTemplate !== undefined && deps.templates && deps.provenance) {
      forUse = await resolveForUse(deps, p, requestedTemplate, sessionId);
      resolved = { id: forUse.id, buildId: forUse.buildId, build: forUse.build };
    }
    const templates = deps.config.sessionTemplates;
    if (requestedTemplate !== undefined && !resolved && !templates) {
      throw new CpError('invalid_request', 'this deployment declares no sandbox templates');
    }
    if (
      requestedTemplate !== undefined &&
      !resolved &&
      templates &&
      !templates.some((t) => t.id === requestedTemplate)
    ) {
      throw new CpError(
        'invalid_request',
        `unknown sandbox template '${requestedTemplate}': this deployment declares ${templates.map((t) => t.id).join(', ')}`,
      );
    }
    const sandboxTemplate = resolved?.id ?? requestedTemplate ?? '';
    // The build the reference resolved to, kept for the session's life; none without a store.
    const sandboxBuildId = resolved?.buildId ?? '';

    if (configRef) {
      let found: boolean;
      try {
        found = (await deps.bundles.exists(bundleKey(configRef))) > 0;
        if (found) await touchBundle(deps.bundles, configRef, deps.now());
      } catch (err) {
        console.error(
          `[control-plane] createSession configRef=${configRef}: ${(err as Error)?.message ?? String(err)}`,
        );
        throw new CpError('redis_unavailable', 'redis is not answering');
      }
      // Fail at creation: a session on a missing bundle would 410 every turn.
      if (!found) {
        throw new CpError(
          'config_bundle_not_found',
          'no config bundle with that digest — promote the directory first',
        );
      }
    }

    // Checked against the catalog of the credential just resolved (per-session model spec §4.2).
    const choice = requestedModel
      ? await chooseFor({ owner: p.sub, credentialName }, requestedModel, deps)
      : undefined;

    // Activation on first use, after every other check, so a create refused for another reason
    // holds no lease. Only a subject enrolled for sandboxes takes one: on `combined` any login may
    // create a session, but activation is enrolled-only, as on the activate route (spec §3.2).
    if (forUse) {
      await requireActive(
        deps,
        p,
        forUse,
        activateField !== false,
        // The request's own enrollment (server.ts sets it per request, from the members store),
        // plus the login's signed IdP-group mark (#1282), as requireEnrolledPrincipal applies it.
        isEnrolledForSandbox(
          p.sub,
          p.roles ?? [],
          deps.config,
          p.enrolled === true || p.idpEnrolled === true,
        ),
      );
    }

    const rec: SessionRecord = {
      sessionId,
      owner: p.sub,
      tenant: p.tenant ?? p.sub,
      createdAt: deps.now(),
      state: 'active',
      poolSelector: null, // MU2's tenant-labelled partition fills this (spec §8.2)
      credentialName,
      configRef,
      sandboxTier,
      ...(sandboxTemplate ? { sandboxTemplate } : {}),
      ...(sandboxBuildId ? { sandboxBuildId } : {}),
      tombstone: false,
      model: choice?.model ?? '',
      ...(choice?.limits ? { modelLimits: choice.limits } : {}),
    };
    await deps.index.create(rec);
    const sessionCreatedEntry = {
      subject: p.sub,
      sessionId,
      credential: credentialName || OPERATOR_FALLBACK_NAME,
      decision: 'session_created' as const,
      ...(choice ? { model: choice.model } : {}),
    };
    resolveAuditLog(deps)({ event: 'audit', ...sessionCreatedEntry });
    await deps.index.audit(sessionCreatedEntry);
    const iat = seconds(deps);
    // The session on its build's chain (lifecycle spec §7.1), as a sandbox is: its lease is the
    // caller's live lease on the build, as the digest of the activate record that granted it (null:
    // no lease, e.g. no host agents). Written after the session is stored, so a create that any check
    // refuses, its activation on first use included, writes no `created` record.
    if (resolved && deps.provenance) {
      const live = (resolved.build.leases ?? []).find((l) => l.subject === p.sub && l.until > iat);
      await appendSessionRecord(deps, `template/${resolved.id}`, p.sub, {
        sessionId,
        buildId: resolved.buildId,
        // Null for a build imported from SH_SANDBOX_TEMPLATES, which names no snapshot, as on a
        // sandbox's record: resolveForUse returns only registered builds, imported ones included.
        templateManifestHash: resolved.buildId.startsWith('sha256:') ? resolved.buildId : null,
        lease: live?.record ?? null,
        state: 'created',
      });
    }
    return {
      status: 201,
      body: {
        sessionId,
        token: deps.signer.mint({
          sub: p.sub,
          tenant: rec.tenant,
          roles: p.roles ?? [],
          scope: ['turn:write'],
          ttlSeconds: deps.config.sessionTokenTtlSeconds,
          sid: sessionId,
          now: iat,
        }),
        expiresAt: iat + deps.config.sessionTokenTtlSeconds,
        ...(choice ? { model: choice.model, modelVerified: choice.verified } : {}),
      },
    };
  },

  listSessions: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    const requestedOwner = ctx.query.get('owner');
    let owner = p.sub;
    if (requestedOwner !== null && requestedOwner !== p.sub) {
      // 403, not 404: "authenticated but insufficiently privileged on a resource you may know
      // exists" is exactly what 403 is reserved for (spec §8.1).
      if (!isAdmin(p)) {
        throw new CpError('forbidden', '?owner= requires the admin role');
      }
      owner = requestedOwner;
    }
    const page = await deps.index.listByOwner(owner, {
      limit: intQuery(ctx.query, 'limit') ?? DEFAULT_PAGE_SIZE,
      cursor: intQuery(ctx.query, 'cursor'),
    });
    return {
      status: 200,
      body: {
        sessions: await Promise.all(page.sessions.map((rec) => sessionView(rec, deps))),
        nextCursor: page.nextCursor,
      },
    };
  },

  getSession: async (ctx, deps) => {
    const rec = await assertOwner(ctx.params.id!, ctx.principal, deps);
    return { status: 200, body: await sessionView(rec, deps) };
  },

  /**
   * Switch the session's model (per-session model spec §4.3). A turn in flight read its model at
   * its exchange and keeps it; the next turn's exchange returns the new one -- so there is no
   * turn-in-progress refusal. `null` returns the session to the deployment default.
   */
  updateSession: async (ctx, deps) => {
    const rec = await assertOwner(ctx.params.id!, ctx.principal, deps);
    if (rec.tombstone) throw new CpError('session_not_found', undefined, rec.sessionId);
    const body = asRecord(ctx.body);
    const extra = Object.keys(body).filter((k) => k !== 'model');
    if (extra.length > 0) {
      throw new CpError('invalid_request', `only model can be changed (got ${extra.join(', ')})`);
    }
    if (!('model' in body)) {
      throw new CpError(
        'invalid_request',
        'model is required: a model id, or null for the deployment default',
      );
    }
    const choice: ModelChoice =
      body.model === null
        ? { model: '', verified: true }
        : await chooseFor(rec, modelParam(body.model)!, deps);
    // The catalog can take seconds (R8): a DELETE in that window must not be undone by an HSET
    // that recreates `session:<id>` with only model fields -- a key nothing reads and nothing
    // cleans up -- and an overlapping PATCH must not audit a stale `fromModel`. So re-read here.
    const fresh = await deps.index.get(rec.sessionId);
    if (!fresh || fresh.owner !== rec.owner || fresh.tombstone) {
      throw new CpError('session_not_found', undefined, rec.sessionId);
    }
    await deps.index.setModel(rec.sessionId, choice.model, choice.limits);
    const modelChangedEntry = {
      subject: rec.owner,
      sessionId: rec.sessionId,
      decision: 'model_changed' as const,
      model: choice.model || 'default',
      fromModel: fresh.model || 'default',
    };
    resolveAuditLog(deps)({ event: 'audit', ...modelChangedEntry });
    await deps.index.audit(modelChangedEntry);
    const updated: SessionRecord = { ...fresh, model: choice.model, modelLimits: choice.limits };
    return {
      status: 200,
      body: { ...(await sessionView(updated, deps)), modelVerified: choice.verified },
    };
  },

  mintSessionToken: async (ctx, deps) => {
    const rec = await assertOwner(ctx.params.id!, ctx.principal, deps);
    // A tombstoned session must not be handed a fresh capability: the exchange would refuse it
    // anyway, but issuing one invites a client to retry a turn that can never run.
    if (rec.tombstone) throw new CpError('session_not_found', undefined, rec.sessionId);
    const iat = seconds(deps);
    return {
      status: 200,
      body: {
        token: deps.signer.mint({
          sub: rec.owner,
          tenant: rec.tenant,
          roles: ctx.principal!.roles ?? [],
          scope: ['turn:write'],
          ttlSeconds: deps.config.sessionTokenTtlSeconds,
          sid: rec.sessionId,
          now: iat,
        }),
        expiresAt: iat + deps.config.sessionTokenTtlSeconds,
      },
    };
  },

  deleteSession: async (ctx, deps) => {
    const rec = await assertOwner(ctx.params.id!, ctx.principal, deps);
    const inFlight = await turnInFlight(rec.sessionId, deps);
    // #338: where the session's workspace lives, read BEFORE the cascade deletes the runtime hash.
    const runtime = releaserOf(deps) ? await deps.index.getRuntime(rec.sessionId) : undefined;
    await deps.index.cascadeDelete(rec);
    // Released only now that the delete has committed: a released key refuses new Execs, so a
    // release before a delete that then failed would strand a live session. In the background,
    // never awaited: it neither fails nor delays this DELETE, and has its own bound.
    if (runtime) {
      inBackground(`the release of session ${rec.sessionId}'s workspace`, () =>
        releaseSessionWorkspace(deps, rec, runtime),
      );
    }
    // Reclaim this session's open async turns and their quota slots (F2): nothing else in the
    // design will ever move an orphaned queued/running turn to terminal, so without this a
    // submit-then-delete cycle burns a slot forever. `deps.turns` is absent on the sandbox profile,
    // which mounts no turn routes and so can never have created one.
    await deps.turns?.deleteSessionTurns(rec.sessionId, rec.owner);
    const deletedEntry = {
      subject: rec.owner,
      sessionId: rec.sessionId,
      decision: (inFlight ? 'session_deleted_in_flight' : 'session_deleted') as
        'session_deleted' | 'session_deleted_in_flight',
    };
    resolveAuditLog(deps)({ event: 'audit', ...deletedEntry });
    await deps.index.audit(deletedEntry);
    // Its end on the build's chain (§7.1): a session has a build id only when its template resolved
    // through the store at creation, which wrote its `created` record, so the same gate on both
    // sides gives every `created` its end, an `imported:` build's included.
    if (deps.provenance && rec.sandboxTemplate && rec.sandboxBuildId) {
      await appendSessionRecord(
        deps,
        `template/${rec.sandboxTemplate}`,
        ctx.principal?.sub ?? rec.owner,
        {
          sessionId: rec.sessionId,
          buildId: rec.sandboxBuildId,
          state: 'terminated',
          reason: 'deleted',
          endedAt: seconds(deps),
        },
      );
    }
    // 202 rather than pretending a synchronous delete happened; a sweeper reaps what the in-flight
    // turn writes on its way out (spec §7.3).
    return { status: inFlight ? 202 : 204, body: undefined };
  },

  /**
   * Write-only. There is deliberately no read-back path anywhere in /v1 (spec §4.2): the value goes
   * in and is never returned, so a compromised api token cannot exfiltrate a stored provider key.
   * The subject comes from the TOKEN, never from the path or the body -- the principal is never in a
   * path (spec §4.1), which is what stops the URL and the token being two sources of truth for one
   * fact.
   */
  putCredential: async (ctx, deps) => {
    const sandbox = deps.config.routeProfile === 'sandbox';
    const p = sandbox ? requireEnrolledPrincipal(ctx, deps.config) : requirePrincipal(ctx);
    const name = validateCredentialName(ctx.params.name ?? '');
    if (name === OPERATOR_FALLBACK_NAME) {
      // The audit names the operator's key this way (exchange.ts, createSession): a subject's own
      // credential under the same name would make the two indistinguishable in the audit.
      throw new CpError('invalid_request', `credential name '${name}' is reserved`);
    }
    const cred = parseCredentialBody(name, ctx.body);
    if (sandbox && cred.descriptor.consumer !== 'sandbox-egress') {
      throw new CpError(
        'invalid_request',
        'the sandbox service stores only consumer: sandbox-egress credentials',
      );
    }
    // A body without a `scope` key is a rotation (an older client, or one not changing the scope):
    // the store keeps the stored scope inside its write, so it cannot undo a concurrent revoke
    // (spec §3.1, §3.2). `null` is unscoped; a list is parsed and stored canonical.
    const keepScope = !Object.hasOwn(asRecord(ctx.body), 'scope');
    if (!keepScope) {
      const scope = requestScope(deps, asRecord(ctx.body).scope);
      if (scope !== null && cred.descriptor.consumer !== 'sandbox-egress') refuseNonEgressScope();
      setScope(cred, scope);
    }
    // Two egress credentials of one subject never hold one destination for one sandbox: keyed on
    // the consumer, so it holds on `combined` (whose credential routes keep the harness behaviour)
    // as on `sandbox`.
    if (servesSandboxes(deps) && cred.descriptor.consumer === 'sandbox-egress') {
      const others = await deps.credentials.list(p.sub);
      // In keep mode the write carries the STORED scope, so that is the one to check. A concurrent
      // PATCH may change it, so this is best effort: the lookup fails closed on any overlap (§3.4).
      const scope = keepScope ? others.find((o) => o.name === name)?.scope : cred.descriptor.scope;
      await refuseEgressConflict(
        deps,
        p.sub,
        { name, hosts: cred.descriptor.destination.hosts, scope },
        others,
      );
    }
    await deps.credentials.put(p.sub, cred, { keepScope });
    await auditBestEffort(deps, 'putCredential', `credential=${name}`, {
      subject: p.sub,
      credential: name,
      decision: 'credential_written',
    });
    return { status: 204, body: undefined };
  },

  /** Metadata only, and it decrypts nothing: the descriptor lives in annotations (spec §6.2). */
  listCredentials: async (ctx, deps) => {
    const sandbox = deps.config.routeProfile === 'sandbox';
    const p = sandbox ? requireEnrolledPrincipal(ctx, deps.config) : requirePrincipal(ctx);
    // No ?owner= is read here. Listing another user's credential NAMES is not a privilege MU1
    // grants, and not reading the parameter is what stops it becoming one by accident.
    const all = await deps.credentials.list(p.sub);
    const descriptors = sandbox ? all.filter((d) => d.consumer === 'sandbox-egress') : all;
    return {
      status: 200,
      body: {
        credentials: descriptors.map(wireDescriptor),
      },
    };
  },

  /**
   * Sets (or, with `null`, clears) a sandbox-egress credential's scope without its secret (spec
   * §3.1). `expect` is the scope the caller read: the store compares it with the stored one
   * atomically with the write, so two grant/revoke runs cannot silently undo each other.
   */
  updateCredentialScope: async (ctx, deps) => {
    const sandbox = deps.config.routeProfile === 'sandbox';
    const p = sandbox ? requireEnrolledPrincipal(ctx, deps.config) : requirePrincipal(ctx);
    const name = validateCredentialName(ctx.params.name ?? '');
    const body = asRecord(ctx.body);
    if (!Object.hasOwn(body, 'scope') || !Object.hasOwn(body, 'expect')) {
      throw new CpError(
        'invalid_request',
        'scope and expect are both required (null for unscoped)',
      );
    }
    // Without sandboxes the conflict check cannot run and a scope means nothing. A 400, never a
    // 404 credential_not_found: a client probing for the route reads that as "supported".
    if (!servesSandboxes(deps)) {
      throw new CpError(
        'invalid_request',
        'credential scopes apply only on a control plane that serves sandboxes',
      );
    }
    const scope = requestScope(deps, body.scope);
    const expect = parseScope(body.expect);
    // Read for the conflict check; the store's write re-checks existence, consumer and `expect`.
    const all = await deps.credentials.list(p.sub);
    const stored = all.find((d) => d.name === name);
    if (!stored) throw new CpError('credential_not_found', `no credential named '${name}'`);
    if (stored.consumer !== 'sandbox-egress') refuseNonEgressScope();
    await refuseEgressConflict(
      deps,
      p.sub,
      {
        name,
        hosts: stored.destination.hosts.map(normalizeStored),
        scope: scope ?? undefined,
      },
      all,
    );
    const updated = await deps.credentials.updateScope(p.sub, name, expect, scope);
    await auditBestEffort(deps, 'updateCredentialScope', `credential=${name}`, {
      subject: p.sub,
      credential: name,
      decision: 'credential_scope_written',
      scope: formatScope(scope),
    });
    return { status: 200, body: wireDescriptor(updated) };
  },

  deleteCredential: async (ctx, deps) => {
    const p =
      deps.config.routeProfile === 'sandbox'
        ? requireEnrolledPrincipal(ctx, deps.config)
        : requirePrincipal(ctx);
    const name = validateCredentialName(ctx.params.name ?? '');
    await deps.credentials.delete(p.sub, name);
    await auditBestEffort(deps, 'deleteCredential', `credential=${name}`, {
      subject: p.sub,
      credential: name,
      decision: 'credential_deleted',
    });
    // 204 whether or not it existed: a 404 here would be an existence oracle over credential names.
    return { status: 204, body: undefined };
  },

  putConfigBundle: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    const seen: { configRef?: string; bytes?: number } = {};
    try {
      return await storeConfigBundle(p, asRecord(ctx.body), deps, seen);
    } catch (err) {
      if (err instanceof CpError && err.code !== 'redis_unavailable') {
        await auditBestEffort(deps, 'putConfigBundle', `refused=${err.code}`, {
          subject: p.sub,
          ...seen,
          decision: 'config_bundle_refused',
          reason: err.code,
        });
      }
      throw err;
    }
  },

  /**
   * The caller's own live bundles, newest first (rossoctl/moca#559). Without it a digest lost between
   * `promote` returning and whatever wrote it down was an orphan holding budget for its whole TTL,
   * findable only by an admin's keyspace scan.
   *
   * No `withBundleLock`: this writes nothing, and a listing that races a concurrent upload may simply
   * miss or include that one digest. Taking the lock would queue every listing behind every upload.
   */
  listConfigBundles: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    try {
      return {
        status: 200,
        body: { bundles: await listBundlesByOwner(deps.bundles, p.sub, deps.now()) },
      };
    } catch (err) {
      console.error(`[control-plane] listConfigBundles: ${(err as Error)?.message ?? String(err)}`);
      throw new CpError('redis_unavailable', 'redis is not answering');
    }
  },

  /**
   * Frees budget: the subject the digest is charged to, or an admin, may delete it. Sessions still
   * naming it get 410 on their next turn, as for an expired bundle. A 403 for someone else's digest
   * reveals nothing an upload does not: re-uploading any digest already says whether it is stored.
   */
  deleteConfigBundle: async (ctx, deps) => {
    const p = requirePrincipal(ctx);
    const digest = ctx.params.digest ?? '';
    try {
      assertValidDigest(digest);
    } catch {
      throw new CpError('invalid_request', 'digest must be sha256:<64 lowercase hex>');
    }
    const key = bundleKey(digest);
    try {
      await withBundleLock(async () => {
        const stored = (await deps.bundles.exists(key)) > 0;
        const owner = await bundleOwnerHash(deps.bundles, digest);
        if (!stored && owner === null) {
          throw new CpError('config_bundle_not_found', 'no config bundle with that digest');
        }
        // A bundle with no budget entry was stored by /promote straight into Redis: nobody's to delete.
        if (!isAdmin(p) && owner !== subjectHash(p.sub)) {
          throw new CpError(
            'forbidden',
            'only the subject that uploaded this bundle, or an admin, may delete it',
          );
        }
        await deps.bundles.del(key);
        await dropBundleEntry(deps.bundles, digest);
      });
    } catch (err) {
      if (err instanceof CpError) throw err;
      console.error(
        `[control-plane] deleteConfigBundle configRef=${digest}: ${(err as Error)?.message ?? String(err)}`,
      );
      throw new CpError('redis_unavailable', 'redis is not answering');
    }
    await auditBestEffort(deps, 'deleteConfigBundle', `configRef=${digest}`, {
      subject: p.sub,
      configRef: digest,
      decision: 'config_bundle_deleted',
    });
    return { status: 204, body: undefined };
  },

  getSessionResources: async (ctx, deps) => {
    const rec = await assertOwner(ctx.params.id!, ctx.principal, deps);
    const runtime = await deps.index.getRuntime(rec.sessionId);
    const sandbox = await resolveSandbox(
      runtime,
      deps.config.sandboxNamespace,
      deps.runKubectl,
      rec.tenant,
    );
    return { status: 200, body: projectResources(rec, runtime, sandbox, deps.config.sandboxTiers) };
  },

  listSessionModels: async (ctx, deps) => {
    const rec = await assertOwner(ctx.params.id!, ctx.principal, deps);
    if (rec.tombstone) throw new CpError('session_not_found', undefined, rec.sessionId);
    return catalogFor(rec, deps);
  },

  exchangeCredential: async (ctx, deps) => {
    // The router performs the shared-bearer check (it is the only layer that sees headers) and marks
    // the request. A handler reached without that mark is a routing bug, and 401 is the safe answer.
    if (!ctx.exchangeAuthorized) {
      throw new CpError('unauthorized', 'exchange authentication failed');
    }
    const token = asRecord(ctx.body).token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new CpError('invalid_request', 'token is required');
    }
    return { status: 200, body: await exchangeCredential(token, deps) };
  },

  exchangeTurnCredential: async (ctx, deps) => {
    // The router performs the shared-bearer check (it is the only layer that sees headers) and marks
    // the request. A handler reached without that mark is a routing bug, and 401 is the safe answer.
    if (!ctx.exchangeAuthorized) {
      throw new CpError('unauthorized', 'exchange authentication failed');
    }
    const turnId = asRecord(ctx.body).turnId;
    if (typeof turnId !== 'string' || turnId.length === 0) {
      throw new CpError('invalid_request', 'turnId is required');
    }
    // Refused BEFORE Redis, so caller input cannot pick the key shape this route reads. `submitTurn`
    // is the only minter and its ids are always `t-<uuid>`, so a well-formed id that has no record
    // still answers 404 `turn_not_found` -- the shape check only removes ids no submission could
    // have produced. 400 rather than 404 deliberately, for the reason openapi.yaml's 404 description
    // gives: nothing this route refuses tells its caller anything a success would not.
    if (!isMintedTurnId(turnId)) {
      throw new CpError('invalid_request', 'turnId is not a turn id this control plane minted');
    }
    // `turnId` ALONE. No deliveryCount, no caps, no envelope: everything else comes from the record
    // the control plane wrote at the authenticated enqueue, which is what makes a queue entry
    // carrying one id sufficient (§5.1) and a queue entry carrying a credential unnecessary (§6.5).
    return { status: 200, body: await exchangeTurnCredential(turnId, deps) };
  },

  issueTurnGrants: async (ctx, deps) => {
    // Same shape as the two exchanges above: the router is the only layer that sees headers, so a
    // handler reached without its mark is a routing bug and 401 is the safe answer.
    if (!ctx.exchangeAuthorized) {
      throw new CpError('unauthorized', 'exchange authentication failed');
    }
    const token = asRecord(ctx.body).token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new CpError('invalid_request', 'token is required');
    }
    return { status: 200, body: await issueTurnGrants(token, deps) };
  },

  refreshTurnGrants: async (ctx, deps) => {
    if (!ctx.exchangeAuthorized) {
      throw new CpError('unauthorized', 'exchange authentication failed');
    }
    // `grant`, not `token`: the two fields carry different credentials to different verifiers, and a
    // worker that sent a session token here would otherwise get a confusing grant_invalid instead of
    // being told it used the wrong field.
    const grant = asRecord(ctx.body).grant;
    if (typeof grant !== 'string' || grant.length === 0) {
      throw new CpError('invalid_request', 'grant is required');
    }
    return { status: 200, body: await refreshTurnGrants(grant, deps) };
  },

  /**
   * Readiness is "can I serve session routes", i.e. is Redis answering. Credentials live in
   * Kubernetes Secrets, so they stay up while Redis is down (spec §7.1, §9.2) -- which is why this
   * probe checks only the index. A client that is not ready fails at once: awaiting the index then
   * would park the probe in the offline queue until Redis came back, a timeout rather than a 503.
   */
  readyz: async (_ctx, deps) => {
    if (deps.redisReady?.() === false) {
      throw new CpError('redis_unavailable', 'redis is not answering');
    }
    // Ready is not the same as answering: a client node-redis reports ready can sit on a GET that
    // never returns (a wedged server, a half-open socket), so the probe is bounded too (#434).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('readyz probe timed out')),
        deps.readyzTimeoutMs ?? 500,
      );
    });
    try {
      await Promise.race([deps.index.get('__readyz__'), timeout]);
    } catch {
      throw new CpError('redis_unavailable', 'redis is not answering');
    } finally {
      clearTimeout(timer);
    }
    return { status: 200, body: 'ok' };
  },

  // SBX0 §5.1: the sandbox resource (sandbox-handlers.ts), mounted on the sandbox profile only.
  ...SANDBOX_HANDLERS,
  ...MY_SETTINGS_HANDLERS,
  ...HOST_HANDLERS,
  ...MEMBER_HANDLERS,
  ...HOST_LIMITS_HANDLERS,
  ...MIGRATION_HANDLERS,
  ...FAILOVER_VIEW_HANDLERS,
  ...EGRESS_HANDLERS,
  ...TURN_HANDLERS,
  ...NOTIFY_HANDLERS,
};
