import type { SandboxModeName } from '@moca/sandbox-client';
import { ControlPlaneClient } from '../api/control-plane.js';

/** The sandbox service's HTTP API (SBX0 §5.1), on top of the control-plane client's auth and retry. */
export interface SbxTemplate {
  id: string;
  description: string;
  tools: string[];
  /**
   * How far the template is from usable (template lifecycle spec §3.3): `registered` once any build
   * is, else its newest build's status; absent from an older control plane.
   */
  onboarding?: string | null;
  /** The default build's readiness (template lifecycle spec §3.3); absent from an older control plane. */
  readiness?: string | null;
  /** Why the default build is `unavailable` (template lifecycle spec §6.2); only then. */
  readinessReason?: SbxReadinessReason;
  /** tag -> build id; absent from an older control plane. */
  tags?: Record<string, string>;
  /** Its builds, each with its status and, for one that ended badly, why; absent from an older one. */
  builds?: SbxBuild[];
  /** Its owner's subject; null for a declared (built-in) template; absent from an older one. */
  owner?: string | null;
  /** Promoted by an admin to system-wide (self-serve spec §6.1); absent from an older one. */
  systemWide?: boolean;
  /** `built-in` (owner null), `system` (promoted) or `personal`; absent from an older one. */
  kind?: 'built-in' | 'system' | 'personal';
}

/** One owner in `GET /v1/template-owners` (self-serve spec §8.2, §13; admins). */
export interface SbxTemplateOwner {
  owner: string;
  /** Their templates with a registered default build. */
  templates: { id: string; kind: 'personal' | 'system'; buildId: string; costMib: number }[];
  /** The sum of costMib over the personal ones: the allowance that activates them all. */
  neededMib: number;
  /** Their memory allowance now; null where no allowance rule applies. */
  allowance: { limitMib: number; source: 'subject' | 'default' | 'unset' } | null;
}

/** The answer to a promote or a demote (self-serve spec §6.1). */
export interface SbxPromoted {
  templateId: string;
  systemWide: boolean;
  subject: string;
  /** The `promote` provenance record; null when nothing changed. */
  record: string | null;
}

export interface SbxSandbox {
  id: string;
  owner: string;
  name: string | null;
  template: string;
  /**
   * The build it was created from and keeps (template lifecycle spec §3.2): `sha256:<manifest
   * hash>`, or `imported:<12 hex>`; null on a sandbox from before builds were recorded, absent from
   * an older control plane.
   */
  buildId?: string | null;
  state: 'ready' | 'terminated';
  reason: 'deleted' | 'expired' | null;
  createdAt: number;
  expiresAt: number;
  terminatedAt: number | null;
  /**
   * When its owner deleted it after it had expired (`reason` stays `expired`); null otherwise, and
   * absent from an older control plane.
   */
  dismissedAt?: number | null;
  labels: Record<string, string>;
  /** The sandbox's mode (lease-mode spec §8.1). */
  mode: SandboxModeName;
  /** The lease idle timeout in seconds; 0 = the worker's default. */
  idleTimeoutS: number;
  /** The lease page-cache drop delay in seconds; 0 = the worker's. */
  cacheDropS: number;
  /** Raised by every accepted mode change; 0 for per-exec from create, 1 for a lease mode. */
  modeEpoch: number;
  /** The idle lifetime in seconds; absent from an older control plane. */
  idleLifetimeS?: number;
}

/** The mode fields as a control plane from before modes answers them: absent. */
type WireSandbox<T extends SbxSandbox> = Omit<
  T,
  'mode' | 'idleTimeoutS' | 'cacheDropS' | 'modeEpoch'
> &
  Partial<Pick<SbxSandbox, 'mode' | 'idleTimeoutS' | 'cacheDropS' | 'modeEpoch'>>;

/**
 * A sandbox with its mode fields: a control plane from before modes sends none, which is a per-exec
 * sandbox at epoch 0 with the worker's idle timeout (lease-mode spec §8.1).
 */
function withMode<T extends SbxSandbox>(s: WireSandbox<T>): T {
  return {
    ...s,
    mode: s.mode === 'lease' || s.mode === 'lease+processes' ? s.mode : 'per-exec',
    idleTimeoutS: s.idleTimeoutS ?? 0,
    cacheDropS: s.cacheDropS ?? 0,
    modeEpoch: s.modeEpoch ?? 0,
  } as T;
}

/** The body of a sandbox create (openapi `POST /v1/sandboxes`). */
export interface SbxSandboxCreate {
  template: string;
  name?: string;
  labels?: Record<string, string>;
  /** Default per-exec; a lease mode must be allowed by the deployment (403 `mode_not_allowed`). */
  mode?: SandboxModeName;
  /** Omitted: the worker's default (stored as 0). */
  idleTimeoutS?: number;
  /** Omitted: the worker's (stored as 0). */
  cacheDropS?: number;
  /** Omitted: the deployment's default; the control plane's 400 names the range. */
  idleLifetimeS?: number;
}

/** What a create answers: the sandbox, and the build it was served (template lifecycle spec §9). */
export type SbxCreated = SbxSandbox & {
  templateManifestHash?: string | null;
};

export interface SbxToken {
  token: string;
  expiresAt: number;
  execEndpoint: string;
  wrk: string;
  wsk: string;
  execCa: string | null;
  /** The sandbox's current deadline (epoch seconds); absent from an older control plane. */
  sandboxExpiresAt?: number;
  /** The scope minted (`["exec"]` or `["lease-hint"]`); absent from an older control plane: exec. */
  scope?: string[];
}

/**
 * `/v1/discovery` as the sandbox service reads it (SBX0 §4.1). Only `profile` is relied on: a
 * control plane that predates profiles omits it and is a harness (MOCA) one.
 */
export interface SbxDiscovery {
  profile?: string;
}

/**
 * A template quota (openapi Quota, template lifecycle spec §6.2). As read from the policy the three
 * counters are set; a quota write may name only the counters it changes (self-serve spec §5.1).
 */
export type SbxQuota = {
  templates?: number;
  buildsQueued?: number;
  active?: number;
  owned?: number;
  /** The owner's memory allowance for personal templates' active builds (self-serve spec §5.1). */
  memoryMib?: number;
  /** Live sandboxes the subject may hold at once, within the deployment's per-user cap (#1208). */
  sandboxes?: number;
};

/** A subject as `GET /v1/subjects` lists it (enrollment and roles through the API). */
export interface SbxSubject {
  subject: string;
  enrolled: boolean;
  source: 'env' | 'api';
  /** Whether the API's store itself enrolls it (apart from the settings and any role). */
  storeEnrolled: boolean;
  roles: { role: string; source: 'env' | 'api'; until: number | null; by: string | null }[];
}

/**
 * One setting as `GET /v1/admin/settings` answers it (effective settings spec): `value` for a public
 * setting, `set` for a token, key or CA, whose value is never sent.
 */
export interface SbxSetting {
  key: string;
  scope: 'deployment' | 'policy' | 'host';
  value?: unknown;
  set?: boolean;
  /**
   * `env:<NAME>`, `default`, `policy:<field>`, `host-report:<host id>` (as this replica last heard
   * from each host; empty until each host's next inventory after a restart; `reportedAt` shows
   * the age) or `no-report:<host id>` (a configured host that never reported).
   */
  source: string;
  writeRole: string;
  writer: string;
}

/**
 * The answering replica's heap and cgroup memory (openapi RuntimeRead, API 1.58.0, #1332): bytes,
 * measured at `readAt` (epoch seconds), not settings. `memoryMax` is `'max'` for no limit;
 * `memoryCurrent` is the cgroup's whole charge (page cache and kernel memory included), not the
 * process's RSS; a cgroup value is null when the control plane could not read it.
 */
export interface SbxRuntimeRead {
  heap: { heapSizeLimit: number; usedHeapSize: number; totalHeapSize: number };
  cgroup: { memoryMax: number | 'max' | null; memoryCurrent: number | null };
  readAt: number;
}

/** A host's maintenance drain (host failover §6.5), as GET /v1/hosts and the drain routes answer it. */
export interface SbxHostDrain {
  graceSeconds: number;
  reason?: string;
  by: string;
  since: number;
}

/** PUT/DELETE /v1/hosts/{host}/drain's answer: the host, with its drain, and the record written. */
export interface SbxHostDrainChange {
  id: string;
  drain: SbxHostDrain | null;
  record: string | null;
}

/** One host of the operator view (GET /v1/admin/failover, plan 4c D10). Times: epoch seconds. */
export interface SbxFailoverHost {
  id: string;
  configured: boolean;
  malformed: boolean;
  reportedAt: number | null;
  ageS: number | null;
  shared: boolean;
  sharedRoot: { state: string; since?: number; reason?: string } | null;
  fence: { terms: Record<string, unknown>; complete: boolean; missing: string[] } | null;
  lost: string | null;
  drain: SbxHostDrain | null;
  drainCapable: boolean;
  /** Why a draining host's builds have no drain decision on this replica. */
  drainUndecided?: 'unheard' | 'silent' | null;
  owned: number;
  orphaned: number;
  stuck: string[];
  staticWorkers: number;
}

/** One build of the operator view: its owner, its state and why. */
export interface SbxFailoverBuild {
  buildId: string;
  template: string | null;
  worker: string | null;
  owner: string | null;
  epoch: number | null;
  liveAt: number | null;
  liveAgeS: number | null;
  relayCurrent: boolean | null;
  orphanAt: number | null;
  state: string;
  next: string | null;
  until: number | null;
  waitRemainingS: number | null;
  to: string | null;
  stuck: string | null;
  overdue: boolean;
  hold: string | null;
  holdDetail: string | null;
  drainFailed: { reason: string; at: number } | null;
}

/** An admin's one-build move as the view decides it now (plan 5 D7); `to` is provisional. */
export interface SbxFailoverMove {
  buildId: string;
  template: string | null;
  worker: string | null;
  host: string;
  epoch: number;
  asked: string | null;
  graceSeconds: number;
  by: string;
  since: number;
  state: string;
  to: string | null;
  hold: string | null;
  holdDetail: string | null;
}

/** A replica set (plan 5 D2) with each member's owner; `coLocated` when two share one. */
export interface SbxReplicaSet {
  template: string;
  members: { buildId: string; replica: number; worker: string; owner: string | null }[];
  coLocated: boolean;
}

/** A migration as the operator view lists it (plan 5 D8, D10). */
export interface SbxFailoverMigration {
  worker: string;
  host: string;
  from: { template: string; buildId: string };
  to: { template: string; buildId: string; worker: string };
  state: string;
  attempt: number;
  since: number;
  ageS: number;
  until: number | null;
  overdue: boolean;
  endedAt: number | null;
  keyCount: number;
  reason: string | null;
  undoEnded: boolean;
}

/** A declared worker's migration to a store build, as stored (openapi Migration, plan 5 D8). */
export interface SbxMigration {
  worker: string;
  host: string;
  from: { template: string; buildId: string };
  to: { template: string; buildId: string; worker: string; ownerEpoch: number };
  graceSeconds: number;
  since: number;
  by: string;
  state: string;
  keys: string[] | null;
  reason: string | null;
  drainedAt: number | null;
  attempt: number;
  movedBack?: true;
  undoEnded?: true;
  /** The attempt whose outcome its host's agent has acknowledged. */
  acked?: number;
  endedAt?: number;
  /** An admin's abandon: its host was lost, and it was ended without its agent (final review I4). */
  abandoned?: { at: number; by: string; movedBack?: string[] };
}

/** An admin's move request for one build, as stored (openapi BuildMove). */
export interface SbxBuildMove {
  buildId: string;
  graceSeconds: number;
  to: string | null;
  host: string;
  epoch: number;
  by: string;
  since: number;
}

export interface SbxFailoverView {
  replica: string;
  now: number;
  failover: boolean;
  workerTokens: boolean;
  sweep: { startedAt: number; settled: boolean } | null;
  fence:
    { ok: true; seconds: number; terms: Record<string, unknown> } | { ok: false; reason: string };
  hosts: SbxFailoverHost[];
  builds: SbxFailoverBuild[];
  /** 1.68.0 (plan 5); absent from an older control plane. */
  moves?: SbxFailoverMove[];
  replicaSets?: SbxReplicaSet[];
  migrations?: SbxFailoverMigration[];
  malformed: { owners: string[]; hosts: string[] };
}

/** `GET /v1/admin/settings`: the settings, with the policy's digest and record (null: no store). */
export interface SbxSettingsView {
  schema: string;
  /**
   * The control plane's version, as GET /v1/discovery advertises it (API 1.59.0, #1345): `dev`
   * for a build without a release version, null where it reports none. Absent before 1.59.0.
   */
  version?: string | null;
  policy: { digest: string; record: string } | null;
  settings: SbxSetting[];
  /** Absent from a control plane before API 1.58.0. */
  runtime?: SbxRuntimeRead;
}

/** Why placement left a wanted build waiting (openapi ReadinessReason, template lifecycle spec §6.2). */
export type SbxReadinessReason =
  | 'not_held'
  | 'no_slot'
  | 'memory'
  | 'memfile_mismatch'
  /** Every host holding it is draining for maintenance (host failover spec §6.5; API 1.67.0). */
  | 'holders_draining'
  | 'not_installed'
  | 'start_failed'
  | 'install_failed'
  /** Stopped to make room for a system-wide build (template auto-install spec §7.3). */
  | 'preempted'
  /** Its host is lost; it waits for another host to take it over (host failover spec §6.4). */
  | 'host_unavailable';

/** A sandbox's egress log, a page at a time: the proxy's events as it wrote them. */
export interface SbxEgressPage {
  events: Record<string, unknown>[];
  next: string | null;
  /** On the first page only (it reads the whole log); null on the pages after `after`. */
  summary: SbxEgressSummary | null;
}

/** The log's summary (openapi EgressSummary): per destination host, completeness and digest. */
interface SbxEgressSummary {
  byHost: Record<
    string,
    { count: number; decisions: Record<string, number>; bytesUp: number; bytesDown: number }
  >;
  total: number;
  dropped: number;
  droppedBy?: { proxy: number; cap: number; budget?: number; invalid: number };
  complete: boolean;
  sealed?: boolean;
  sha256: string;
}

/** Why a queued build waits (openapi TemplateBuild.waitingReason, #1142). */
export type SbxBuildWaitReason = 'no_build_host' | 'no_fresh_host' | 'disk_floor' | 'hosts_busy';

/** One build of a template (openapi TemplateBuild, template lifecycle spec §3.2, §3.3). */
export interface SbxBuild {
  buildId: string;
  /** The `b-<26 hex>` handle its create answered (its buildId for an imported build). */
  handle?: string;
  status: string;
  profile: string;
  readiness: string | null;
  /** Present only with readiness `unavailable`: why it is not placed. */
  readinessReason?: SbxReadinessReason;
  /**
   * With `readinessReason: host_unavailable` (host failover §6.4): when another host is due to take
   * it over, or (with `takeoverDraining`, plan 4c D7) when its drained host's move is due, epoch s.
   */
  takeoverAt?: number;
  /** With `host_unavailable`: why no other host can take it over, or `drain_overdue`. */
  takeoverStuck?: string;
  /** With `host_unavailable`: its host is being drained, and it moves by `takeoverAt`. */
  takeoverDraining?: boolean;
  /**
   * Only on a `queued` build that no host could claim now (#1142): no host configured, none fresh,
   * every one below its disk floor, or every one busy. Absent from an older control plane.
   */
  waitingReason?: SbxBuildWaitReason;
  /** Only while `activating` on a host that reports its start limit (§6.5): waiting for a start slot. */
  queued?: boolean;
  /** With `queued`: its 1-based place in the host's start line. */
  queuePosition?: number;
  /** Only while in its host's idle grace (§6.5), until `gracedUntil` (epoch seconds). */
  graced?: true;
  gracedUntil?: number;
  capacity: { running: number | null; inUse: number | null } | null;
  lastUsedAt: number | null;
  /**
   * The hosts whose last inventory holds its snapshot (template lifecycle spec §6.1); null without
   * host agents; absent from an older control plane.
   */
  heldBy?: string[] | null;
  /**
   * A retired build whose snapshot or worker a build neither retired nor rejected shares: its
   * worker is kept for that build, never stopped for the retire. Absent from an older control
   * plane.
   */
  shared?: boolean;
  tags: string[];
  createdAt: number;
  provenance: string | null;
  /** On a `failed` or `rejected` build, why (`step` `cancelled` for a cancel); null otherwise. */
  reason?: { message: string; step?: string; rule?: string } | null;
  /** Its index in a replica set (host failover plan 5 D2); absent for any other build. */
  replica?: number;
  /** On GET /v1/templates/{id} and the builds routes. */
  spec?: {
    guest_mb?: number;
    vcpus?: number;
    workspace_mb?: number;
    seed?: string;
    tools?: string[];
  };
}

/** An activation lease (POST /v1/templates/{id}/activate, template lifecycle spec §6.3). */
export interface SbxLease {
  templateId: string;
  buildId: string;
  /** Epoch seconds. */
  leaseUntil: number;
  /** The host it is placed on; null while no host agent has reported. */
  host: string | null;
}

/** One build a retire answered for (openapi RetiredBuild, template lifecycle spec §5.1). */
interface SbxRetiredBuild {
  /** The build's handle. */
  build: string;
  /** Null for a build retired before it registered. */
  buildId: string | null;
  readiness: 'retired';
  /** The retire record written now; null when it was already retired. */
  record: string | null;
}

/** What a retire answers: a whole template's (`builds`), or one build's (its fields inline). */
export interface SbxRetired extends Partial<SbxRetiredBuild> {
  templateId: string;
  subject: string;
  status: 'retired';
  builds?: SbxRetiredBuild[];
}

/** A template with its builds (openapi Template). */
export interface SbxTemplateFull extends SbxTemplate {
  owner: string | null;
  visibility: 'private' | 'deployment';
  onboarding: string | null;
  readiness: string | null;
  tags: Record<string, string>;
  builds: SbxBuild[];
}

/** POST /v1/templates/{id}/tags's answer (template lifecycle spec §5.1). */
export interface SbxTagsMoved {
  templateId: string;
  subject: string;
  buildId: string;
  /** `before`: the build the tag named until now (null: new); `record`: null when unchanged. */
  tags: { tag: string; buildId: string; before: string | null; record: string | null }[];
}

/** One KVM host as `GET /v1/templates` reports it (template lifecycle spec §6.2). */
export interface SbxHost {
  id: string;
  /**
   * The moca commit this host's agent IS (its inventory's version): beside the control
   * plane's own /v1/discovery version, a version skew is a query. Absent from an older agent.
   */
  version?: string;
  active: { limit: number; used: number };
  idleLimitSeconds: number;
  /**
   * An admin narrowed this host's limits (#1210, API 1.57.0): `active.limit` and
   * `idleLimitSeconds` are the narrowed values. Absent from an older control plane.
   */
  narrowed?: true;
  disk: { freeGb: number; floorGb: number };
  /** Only from a host agent that reports its memory: placement's figures, in MiB. */
  memory?: {
    totalMib: number;
    availableMib: number;
    floorMib: number;
    usedMib: number;
    headroomMib: number;
    pressureFull10: number | null;
    pressureLimit: number | null;
    brake: 'pressure' | 'stale' | null;
    runningWorkers: number;
    memfileMismatch: string[];
    reportedAt: number;
  };
  /** Only from a host agent that reports its start limit (§6.5): the limit, start time, start line. */
  start?: {
    concurrency: number;
    seconds: number | null;
    starting: number | null;
    queued: number | null;
  };
  /** Only from a host agent that sets an idle grace (§6.5): its length, and the builds in it now. */
  idleGraceSeconds?: number;
  graced?: number;
}

/** What a create answers (openapi TemplateQueued): the build to follow. */
export interface SbxQueued {
  templateId: string;
  buildId: string | null;
  /** The build's path, `/v1/templates/{id}/builds/{handle}` (or its buildId once registered). */
  build: string;
  status: string;
  reused?: boolean;
  /** With `replicas` (plan 5): every replica by index; the top-level fields are replica 0's. */
  replicas?: {
    replica: number;
    handle: string;
    buildId: string | null;
    build: string;
    status: string;
    reused?: boolean;
  }[];
}

/** The body of a template create (openapi TemplateCreate). */
export interface SbxTemplateCreate {
  id?: string;
  image: string;
  spec: Record<string, unknown>;
  profile?: string;
  /** The gate record file as sent, byte for byte. */
  gateRecord?: string;
  visibility?: string;
  /** An admin's replica set of `n` builds, each built on `hosts[i]` when given (plan 5 D2, D3). */
  replicas?: { n: number; hosts?: string[] };
}

type SbxLimitUse = { limit: number; used: number };

/** `GET /v1/quota`: the caller's template quotas and use, and on the sandbox profile its live-sandbox cap. */
export interface SbxQuotaView {
  subject: string;
  templates: SbxLimitUse;
  buildsQueued: SbxLimitUse;
  active: SbxLimitUse;
  /** Template ids owned in any status (a lifetime cap); absent from an older control plane. */
  owned?: SbxLimitUse;
  ownedSource?: 'subject' | 'default';
  /**
   * The memory allowance (self-serve spec §5.2): null when no allowance rule applies; absent from
   * an older control plane. `unset`: none is set, so it reads as 0.
   */
  memory?: {
    limitMib: number;
    usedMib: number;
    source: 'subject' | 'default' | 'unset';
    charged: { template: string; buildId: string; costMib: number }[];
  } | null;
  /**
   * The live-sandbox cap and use; `source` (absent from an older control plane): the subject's
   * quota, the default quota, or the deployment's setting (#1208).
   */
  sandboxes?: SbxLimitUse & { source?: 'subject' | 'default' | 'settings' };
}

/** One entry of `GET /v1/me/settings`: a value that applies to the caller, and who changes it. */
export interface SbxMySetting {
  key: string;
  /** `user` (the caller's own), `policy` or `deployment`. */
  scope: string;
  value: unknown;
  /**
   * `policy:quotaBySubject`, `policy:quota`, `policy:<field>`, `env:<KEY>`, `default` (its variable
   * unset, so the built-in default applies), `unset` or `none`.
   */
  source: string;
  writeRole: string;
  /** The mocactl command and the role, or "set by your admin/operator". */
  writer: string;
}

/** `GET /v1/me/settings` (template lifecycle spec §6.2.1): the caller's own settings, no one else's. */
export interface SbxMySettingsView {
  schema: string;
  subject: string;
  policy: { digest: string; record: string } | null;
  settings: SbxMySetting[];
}

/** A policy profile (openapi Policy.profiles). */
interface SbxProfile {
  requires: string[];
  /** A gate record the policy does not trust passes for its submitter's own, private templates. */
  selfAttest?: boolean;
  /** On a self-attested record: whether spec.egress may be true. */
  selfAttestEgress?: boolean;
  envelope: {
    maxGuestMb: number;
    maxVcpus: number;
    maxWorkspaceMb: number;
    exact?: { guestMb: number; vcpus: number };
  };
}

/** `GET /v1/policy` (openapi PolicyView): profiles for a dry run, quotas for a quota write. */
export interface SbxPolicyView {
  policy: {
    schema: string;
    profiles: Record<string, SbxProfile>;
    defaultProfile: string;
    allowedRegistries: string[];
    /** Per registry (`<default>` too), the only repositories it admits; absent, every one. */
    allowedRepositories?: Record<string, string[]>;
    trustedGateRecords: string[];
    quota: SbxQuota;
    /** The per-subject overrides (a quota write reads them, §5.2). */
    quotaBySubject?: Record<string, SbxQuota>;
    /** Maintenance: new sandboxes and activations are refused (503 `maintenance`). */
    maintenance?: boolean;
  };
  digest: string;
  record: string;
  /**
   * What each rule a profile can require means (#1131), beside the policy: `sbx policy` prints the
   * server's line for a rule over its own. Absent from an older control plane; read as untrusted
   * text (a summary that is not a string is ignored).
   */
  rules?: Record<string, { summary?: unknown }>;
}

export class SandboxApiClient extends ControlPlaneClient {
  sandboxDiscovery(): Promise<SbxDiscovery> {
    return this.json('GET', '/v1/discovery', { auth: false });
  }

  async listTemplates(): Promise<SbxTemplate[]> {
    return (await this.json<{ templates: SbxTemplate[] }>('GET', '/v1/templates')).templates;
  }

  /** The KVM hosts' limits and use: the `hosts` block of `GET /v1/templates` (§6.2). */
  async listHosts(): Promise<SbxHost[]> {
    return (await this.json<{ hosts?: SbxHost[] }>('GET', '/v1/templates')).hosts ?? [];
  }

  /** One template with its builds and their specs (`GET /v1/templates/{id}`). */
  getTemplate(id: string): Promise<SbxTemplateFull> {
    return this.json('GET', `/v1/templates/${encodeURIComponent(id)}`);
  }

  /** One build, by build id or by the create's handle (`GET /v1/templates/{id}/builds/{b}`). */
  getTemplateBuild(id: string, build: string): Promise<SbxBuild> {
    return this.json(
      'GET',
      `/v1/templates/${encodeURIComponent(id)}/builds/${encodeURIComponent(build)}`,
    );
  }

  /** Move tags onto a registered build (lifecycle spec §5.1): `POST /v1/templates/{id}/tags`. */
  moveTemplateTags(id: string, tags: string[], build: string): Promise<SbxTagsMoved> {
    return this.json('POST', `/v1/templates/${encodeURIComponent(id)}/tags`, {
      body: { tags, build },
    });
  }

  /** Remove a tag; its build stays (lifecycle spec §5.1). */
  removeTemplateTag(
    id: string,
    tag: string,
  ): Promise<{ templateId: string; tag: string; before: string; record: string }> {
    return this.json(
      'DELETE',
      `/v1/templates/${encodeURIComponent(id)}/tags/${encodeURIComponent(tag)}`,
    );
  }

  /** Change a template's description or visibility (lifecycle spec §5.1). */
  updateTemplate(
    id: string,
    body: { visibility?: string; description?: string },
  ): Promise<{
    templateId: string;
    visibility: string;
    description: string;
    changes: { field: string; value: string; before: string; record: string }[];
  }> {
    return this.json('PATCH', `/v1/templates/${encodeURIComponent(id)}`, { body });
  }

  /** Transfer a template to another subject (lifecycle spec §5.2; admins). */
  transferTemplateOwner(
    id: string,
    owner: string,
  ): Promise<{ templateId: string; owner: string; before: string | null; record: string | null }> {
    return this.json('PUT', `/v1/templates/${encodeURIComponent(id)}/owner`, { body: { owner } });
  }

  /**
   * Promote a template to system-wide (self-serve spec §6.1; admins): `POST
   * /v1/templates/{id}/promote`. `record` is null when it already was.
   */
  promoteTemplate(id: string): Promise<SbxPromoted> {
    return this.json('POST', `/v1/templates/${encodeURIComponent(id)}/promote`);
  }

  /** Demote a system-wide template to personal again (§6.1; admins); `record` null: it was not. */
  demoteTemplate(id: string): Promise<SbxPromoted> {
    return this.json('POST', `/v1/templates/${encodeURIComponent(id)}/demote`);
  }

  /** Who owns templates, at what cost, and the allowance each needs (§8.2; admins). */
  async listTemplateOwners(): Promise<SbxTemplateOwner[]> {
    return (await this.json<{ owners: SbxTemplateOwner[] }>('GET', '/v1/template-owners')).owners;
  }

  /** Take or renew the caller's activation lease on a build (`POST /v1/templates/{id}/activate`). */
  activateTemplate(
    id: string,
    body: { tag?: string; build?: string; leaseSeconds?: number },
  ): Promise<SbxLease> {
    return this.json('POST', `/v1/templates/${encodeURIComponent(id)}/activate`, { body });
  }

  /**
   * Release the caller's activation leases on a template (`POST /v1/templates/{id}/deactivate`);
   * `stopNow` skips the host's idle grace; `all` releases everyone's (the owner's or an admin's).
   */
  deactivateTemplate(
    id: string,
    body: { stopNow?: boolean; all?: boolean } = {},
  ): Promise<{ templateId: string; released: number }> {
    return this.json('POST', `/v1/templates/${encodeURIComponent(id)}/deactivate`, { body });
  }

  /**
   * Retire a template (`POST /v1/templates/{id}/retire`), or one build of it (`DELETE
   * /v1/templates/{id}/builds/{build}`, which takes no reason).
   */
  retireTemplate(id: string, opts: { build?: string; reason?: string } = {}): Promise<SbxRetired> {
    const t = encodeURIComponent(id);
    return opts.build !== undefined
      ? this.json('DELETE', `/v1/templates/${t}/builds/${encodeURIComponent(opts.build)}`)
      : this.json('POST', `/v1/templates/${t}/retire`, {
          body: opts.reason !== undefined ? { reason: opts.reason } : {},
        });
  }

  /** Create a template, or a new build of one's own (lifecycle spec §4): `POST /v1/templates`. */
  createTemplate(body: SbxTemplateCreate): Promise<SbxQueued> {
    return this.json('POST', '/v1/templates', { body });
  }

  /** A new build of one's own template: `POST /v1/templates/{id}/builds` (the body's id ignored). */
  createTemplateBuild(id: string, body: SbxTemplateCreate): Promise<SbxQueued> {
    return this.json('POST', `/v1/templates/${encodeURIComponent(id)}/builds`, { body });
  }

  /** Withdraw a queued, building or probing build (the owner, or an admin). */
  cancelTemplateBuild(
    id: string,
    build: string,
  ): Promise<{ templateId: string; build: string; status: 'failed' }> {
    return this.json(
      'POST',
      `/v1/templates/${encodeURIComponent(id)}/builds/${encodeURIComponent(build)}/cancel`,
    );
  }

  /** The caller's template quotas and use, and the live-sandbox cap (§6.2). */
  getQuota(): Promise<SbxQuotaView> {
    return this.json('GET', '/v1/quota');
  }

  /** The settings that apply to the caller, with who may change each (§6.2.1). */
  getMySettings(): Promise<SbxMySettingsView> {
    return this.json('GET', '/v1/me/settings');
  }

  /** The deployment's template policy (§8): profiles, registries, quotas, and its digest. */
  getPolicy(): Promise<SbxPolicyView> {
    return this.json('GET', '/v1/policy');
  }

  /**
   * Set the whole policy (§8; admins), always as a compare-and-set: `expect` is the digest the
   * policy was read with (`?expect=`). If the policy changed since, the control plane writes
   * nothing (`409 policy_changed`). The answer is the policy as set, and `narrowed`: the builds
   * a trust removal made private.
   */
  putPolicy(
    policy: SbxPolicyView['policy'],
    expect: string,
  ): Promise<SbxPolicyView & { narrowed?: { template: string; buildId: string }[] }> {
    return this.json('PUT', '/v1/policy', { body: policy, query: { expect } });
  }

  /**
   * PUT /v1/policy's dry run (#1206; admins): `POST /v1/policy/dry-run`, the same body and
   * `?expect=`. The control plane makes the write's checks, stores or changes no policy and adds
   * no audit entry (on a deployment that has never stored a policy, the first read records the
   * default policy, as GET /v1/policy does): the answer is the digest the write would store the
   * policy under and the builds it would make private, or the refusal the write would give (an
   * ApiError, as putPolicy's). A control plane without the route (before API 1.55.0) answers 404.
   */
  dryRunPolicy(
    policy: SbxPolicyView['policy'],
    expect: string,
  ): Promise<{
    dryRun: true;
    policy: SbxPolicyView['policy'];
    digest: string;
    narrowed?: { template: string; buildId: string }[];
  }> {
    return this.json('POST', '/v1/policy/dry-run', { body: policy, query: { expect } });
  }

  /**
   * Set a subject's quota, or the default; null removes a subject's override (§5.2; admins).
   * `expect`, when given, is the value read before: the control plane writes only if the target's
   * quota is that now, else `409 quota_changed` with nothing written. It goes as `?expect=` its
   * JSON (`null` for no override), percent-encoded by the URL's searchParams.
   */
  putQuota(
    target: string,
    quota: SbxQuota | null,
    expect?: SbxQuota | null,
  ): Promise<{
    target: string;
    subject: string;
    quota: SbxQuota | null;
    before: SbxQuota | null;
    policy: string;
    record: string;
  }> {
    return this.json('PUT', `/v1/quota/${encodeURIComponent(target)}`, {
      body: quota,
      query: { expect: expect === undefined ? undefined : JSON.stringify(expect) },
    });
  }

  async createSandbox(
    body: SbxSandboxCreate,
    opts: { idempotencyKey?: string } = {},
  ): Promise<SbxCreated> {
    return withMode(
      await this.json<WireSandbox<SbxCreated>>('POST', '/v1/sandboxes', {
        body,
        headers: opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : undefined,
      }),
    );
  }

  async listSandboxes(opts: { all?: boolean } = {}): Promise<SbxSandbox[]> {
    return (
      await this.json<{ sandboxes: WireSandbox<SbxSandbox>[] }>('GET', '/v1/sandboxes', {
        query: { all: opts.all ? '1' : undefined },
      })
    ).sandboxes.map(withMode);
  }

  /** `signal` aborts the request (`rm`'s bounded lease step). */
  async getSandbox(id: string, opts: { signal?: AbortSignal } = {}): Promise<SbxSandbox> {
    return withMode(
      await this.json<WireSandbox<SbxSandbox>>('GET', `/v1/sandboxes/${encodeURIComponent(id)}`, {
        signal: opts.signal,
      }),
    );
  }

  /** `dismissedAt` is absent from a control plane before 1.55.0. */
  deleteSandbox(
    id: string,
  ): Promise<{ id: string; state: 'terminated'; reason: string; dismissedAt?: number | null }> {
    return this.json('DELETE', `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  /** One page of a sandbox's egress log (owner or admin), from `after` (a page's `next`). */
  sandboxEgress(id: string, opts: { after?: string; limit?: number } = {}): Promise<SbxEgressPage> {
    return this.json('GET', `/v1/sandboxes/${encodeURIComponent(id)}/egress`, {
      query: { after: opts.after, limit: opts.limit },
    });
  }

  /**
   * The whole log as NDJSON, byte for byte as served: its sha256 is the summary's. The bytes, never
   * a decoded string, so neither a UTF-8 decoder's replacements nor a BOM's removal can change them.
   */
  async sandboxEgressNdjson(id: string): Promise<Buffer> {
    const res = await this.request('GET', `/v1/sandboxes/${encodeURIComponent(id)}/egress`, {
      query: { format: 'ndjson' },
    });
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * `signal` aborts the request (`rm`'s bounded lease step). `activity: false` asks the control
   * plane not to count the mint as use; an activity mint sends no body (older control planes).
   * `scope: 'lease-hint'` mints a hint-only token, always with `activity: false`, which an older
   * control plane that ignores `scope` still reads; a 401 is not refreshed and retried.
   */
  mintSandboxToken(
    id: string,
    opts: { signal?: AbortSignal; activity?: boolean; scope?: 'exec' | 'lease-hint' } = {},
  ): Promise<SbxToken> {
    const body =
      opts.scope === 'lease-hint'
        ? { scope: ['lease-hint'], activity: false }
        : opts.activity === false
          ? { activity: false }
          : undefined;
    return this.json('POST', `/v1/sandboxes/${encodeURIComponent(id)}/token`, {
      signal: opts.signal,
      ...(body ? { body } : {}),
      ...(opts.scope === 'lease-hint' ? { retried: true } : {}),
    });
  }

  /**
   * Change the mode (lease-mode spec §8.1): `PUT /v1/sandboxes/{id}/mode`. Every accepted call
   * raises the epoch. An omitted `idleTimeoutS` or `cacheDropS` is stored as 0, not kept. The set-mode token is for
   * one `LeaseControl set_mode`, never cached (M8).
   */
  async setSandboxMode(
    id: string,
    body: { mode: SandboxModeName; idleTimeoutS?: number; cacheDropS?: number },
  ): Promise<{ sandbox: SbxSandbox; setModeToken: string }> {
    const r = await this.json<{ sandbox: WireSandbox<SbxSandbox>; setModeToken: string }>(
      'PUT',
      `/v1/sandboxes/${encodeURIComponent(id)}/mode`,
      { body },
    );
    return { sandbox: withMode(r.sandbox), setModeToken: r.setModeToken };
  }

  /**
   * A set-mode token for the mode and epoch the record holds now, raising nothing (spec §8.2):
   * `POST /v1/sandboxes/{id}/mode-token`. What a lease create sends, since the create answers none.
   */
  mintSandboxModeToken(
    id: string,
    opts: { activity?: boolean } = {},
  ): Promise<{ setModeToken: string }> {
    return this.json('POST', `/v1/sandboxes/${encodeURIComponent(id)}/mode-token`, {
      ...(opts.activity === false ? { body: { activity: false } } : {}),
    });
  }

  /** The settings the control plane runs with, their sources and writers (admins). */
  getAdminSettings(): Promise<SbxSettingsView> {
    return this.json('GET', '/v1/admin/settings');
  }

  /** The operator view of crash takeover and the drain, of every host or of `host` (admins). */
  getFailoverView(host?: string): Promise<SbxFailoverView> {
    const q = host === undefined ? '' : `?host=${encodeURIComponent(host)}`;
    return this.json('GET', `/v1/admin/failover${q}`);
  }

  /** Drain a template host for maintenance (any admin). */
  putHostDrain(
    host: string,
    body: { graceSeconds?: number; reason?: string },
  ): Promise<SbxHostDrainChange> {
    return this.json('PUT', `/v1/hosts/${encodeURIComponent(host)}/drain`, { body });
  }

  /** Undrain a template host (an admin named in the settings, or the installer bearer). */
  deleteHostDrain(host: string): Promise<SbxHostDrainChange> {
    return this.json('DELETE', `/v1/hosts/${encodeURIComponent(host)}/drain`);
  }

  /** Start a declared worker's migration to a store build (plan 5 D8; admins). */
  startMigration(body: {
    worker: string;
    to?: string;
    host?: string;
    graceSeconds?: number;
  }): Promise<{ migration: SbxMigration; record: string | null }> {
    return this.json('POST', '/v1/admin/migrations', { body });
  }

  /** Every migration, by old worker (admins). */
  listMigrations(): Promise<{ migrations: SbxMigration[] }> {
    return this.json('GET', '/v1/admin/migrations');
  }

  /** Undo a done migration: its keys move back to the old worker (plan 5 D10; admins). */
  undoMigration(worker: string): Promise<{ migration: SbxMigration; record: string | null }> {
    return this.json('POST', `/v1/admin/migrations/${encodeURIComponent(worker)}/undo`);
  }

  /** Cancel a migration, or an undo, before its files are reported moved (admins). */
  cancelMigration(worker: string): Promise<{ migration: SbxMigration }> {
    return this.json('POST', `/v1/admin/migrations/${encodeURIComponent(worker)}/cancel`);
  }

  /**
   * End a migration, or an undo, whose host was lost for good, without its agent (final review
   * I4; admins): `movedBack`, an undo's keys found moved back; `check`, the keys left to check.
   */
  abandonMigration(
    worker: string,
    body: { movedBack?: string[] },
  ): Promise<{ migration: SbxMigration; check: string[] | null; note: string }> {
    return this.json('POST', `/v1/admin/migrations/${encodeURIComponent(worker)}/abandon`, {
      body,
    });
  }

  /** Move one build off its owner, as a drain of its worker (plan 5 D7; admins). */
  putBuildMove(
    build: string,
    body: { to?: string; graceSeconds?: number },
  ): Promise<{ move: SbxBuildMove; record: string | null }> {
    return this.json('PUT', `/v1/admin/builds/${encodeURIComponent(build)}/move`, { body });
  }

  /** Cancel a build's move (admins). */
  deleteBuildMove(build: string): Promise<{ move: null; record: string | null }> {
    return this.json('DELETE', `/v1/admin/builds/${encodeURIComponent(build)}/move`);
  }

  /** Clear one host's sticky incompatible copy of a build (#1454; admins). */
  clearCopyFailure(
    id: string,
    build: string,
    host: string,
  ): Promise<{
    templateId: string;
    buildId: string;
    host: string;
    cleared: { code: string; reason: string; at: number };
    record: string;
  }> {
    const p = [id, build, host].map(encodeURIComponent);
    return this.json('DELETE', `/v1/templates/${p[0]}/builds/${p[1]}/copies/${p[2]}/failure`);
  }

  /** Every enrolled subject, with its roles (enrollment and roles spec §4; admins). */
  async listSubjects(): Promise<SbxSubject[]> {
    return (await this.json<{ subjects: SbxSubject[] }>('GET', '/v1/subjects')).subjects;
  }

  /** Enroll a subject (an admin named in the settings). */
  enrollSubject(subject: string): Promise<SbxSubject & { record: string | null }> {
    return this.json('PUT', `/v1/subjects/${encodeURIComponent(subject)}`, {
      body: { enrolled: true },
    });
  }

  /** Unenroll a subject enrolled through the API (an admin named in the settings). */
  unenrollSubject(subject: string): Promise<SbxSubject & { record: string | null }> {
    return this.json('DELETE', `/v1/subjects/${encodeURIComponent(subject)}`);
  }

  /** Grant the admin role, optionally until an epoch second (an admin named in the settings). */
  grantAdmin(subject: string, until?: number): Promise<SbxSubject & { record: string | null }> {
    return this.json('PUT', `/v1/subjects/${encodeURIComponent(subject)}/roles/admin`, {
      body: until === undefined ? {} : { until },
    });
  }

  /** Revoke an API-granted admin role (an admin named in the settings). */
  revokeAdmin(subject: string): Promise<SbxSubject & { record: string | null }> {
    return this.json('DELETE', `/v1/subjects/${encodeURIComponent(subject)}/roles/admin`);
  }
}
