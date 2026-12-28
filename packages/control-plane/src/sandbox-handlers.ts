import { CpError } from './errors.js';
import {
  asRecord,
  auditBestEffort,
  isAdmin,
  membershipNow,
  requireEnrolledPrincipal,
  requireReader,
  seconds,
} from './handler-util.js';
import type { CpDeps, Handler, RequestCtx } from './handlers.js';
import {
  buildRecordOf,
  canonicalJson,
  LONE_SURROGATE_RE,
  sha256Hex,
  type AppendInput,
  type ProvenanceStore,
} from './provenance.js';
import { MEMBER_SUBJECT_FORMS, MEMBER_SUBJECT_RE, namesEnrolledTestUser } from './identity.js';
import {
  isEnrolledForSandbox,
  MIN_IDLE_TIMEOUT_S,
  MIN_CACHE_DROP_S,
  MIN_SANDBOX_LIFETIME_S,
  type SandboxConfig,
} from './sandbox-config.js';
import {
  alreadyCharged,
  chargeable,
  chargedTo,
  costMib,
  hostManaged,
  INSTALL_RETRY_S,
  isPersonal,
  keptActive,
  lastLeaseEnd,
  liveLeases,
  place,
  readinessOf,
  rejectedByAdmin,
  readinessReasonOf,
  startQueue,
  startRetryAfterS,
  type Charge,
  type HostView,
  type Placement,
  type StartQueue,
  type WorkerFailure,
} from './activation.js';
import { activationLock } from './activation-lock.js';
import {
  buildWaitReason,
  busyWorkers,
  type BuildWaitReason,
  freshHosts,
  heldBy,
  heldFresh,
  HOST_STALE_S,
  hostViewsOf,
  liveSnapshots,
  ownRegistryHashes,
  pinsAndOwnersOf,
  pinsOf,
  workerIdOf,
} from './host-handlers.js';
import {
  buildReuseKey,
  chooseReplica,
  idHex,
  inputsKey,
  REPLICA_HANDLE_TRIES,
  replicaKey,
  reuseKey,
  templateWorkers,
  workerOwnHandle,
} from './replica-set.js';
export { chooseReplica } from './replica-set.js';
import { planPreemption, type PreemptInputs } from './preemption.js';
import {
  DEFAULT_FAILOVER_MARGIN_S,
  DRAIN_RETRY_S,
  HOST_SILENT_S,
  isoOfMs,
  type FailoverState,
} from './failover.js';
import { isOpen, migratingError } from './migrations.js';
import { MalformedOwnerRecord, OWNER_KEY, relayCurrent, type BuildOwner } from './build-owner.js';
import { fenceOf, type Fence, type HostRecords } from './host-fence.js';
import { SubjectQueue } from './subject-document.js';
import { runtimeRead } from './runtime-read.js';
import { effectiveSettings, SETTINGS_SCHEMA } from './settings.js';
import {
  checkCreate,
  DEFAULT_GATE_RECORD_SCHEMA,
  memoryFor,
  normalizeOwnRegistry,
  normalizeSpec,
  ownRegistryHostOf,
  ownedSource,
  policyDigest,
  policyProblems,
  policyWriteProblems,
  profileRuleDescriptions,
  QUOTA_KEYS,
  quotaFor,
  registryHash,
  sandboxCapFor,
  sandboxCapProblems,
  TEMPLATE_ID_RE,
  type MemoryAllowance,
  type SandboxCap,
  type Policy,
  type PolicyStore,
  type Profile,
} from './template-policy.js';
import {
  TEMPLATE_DOC_SCHEMA,
  MemoryTemplateCatalog,
  buildById,
  buildByRef,
  resolveBuild,
  type TemplateBuild,
  type TemplateCatalog,
  type TemplateDoc,
} from './template-catalog.js';
import {
  isLive,
  isSandboxModeName,
  viewOf,
  type SandboxModeName,
  type SandboxRecord,
  type SandboxStore,
  type SandboxView,
} from './sandbox-store.js';
import {
  LEASE_HINT_TOKEN_TTL_S,
  SANDBOX_SCOPE_EXEC,
  SANDBOX_SCOPE_LEASE_HINT,
  mintSandboxToken,
  mintSetModeToken,
  type SandboxScope,
} from './sandbox-token.js';
import {
  allLines,
  EGRESS_GRACE_S,
  ENTRY_ID_RE,
  summarize,
  type EgressStore,
} from './egress-log.js';
import type { TokenClaims } from './token.js';
import { LABEL_KEY_RE, MAX_LABELS, MAX_LABEL_BYTES } from './sandbox-labels.js';
import {
  RELEASE_BOUND_MS,
  RELEASE_CLAIM_TTL_S,
  RELEASE_SWEEP_CONCURRENCY,
  inBackground,
  releaserOf,
  withinBound,
  type ReleaseAnswer,
} from './relay-release.js';

/**
 * The sandbox resource's handlers (SBX0 spec §5.1), mounted on the `sandbox` route profile only,
 * and the template routes (template lifecycle spec §4: reads, self-serve create, cancel, the policy
 * and the quota; §5.1-§5.2: tags, edits and owner transfer; §6.3: activation leases), mounted on
 * both.
 * Only TYPES come from handlers.ts, which spreads this table into HANDLERS: a runtime import back
 * would be a module cycle.
 */

/** `sbx-` plus 26 random lowercase hex characters (spec §5.1); also the workspace key. */
export const SANDBOX_ID_RE = /^sbx-[0-9a-f]{26}$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export { LABEL_KEY_RE };

function service(deps: CpDeps): { cfg: SandboxConfig; store: SandboxStore } {
  // The sandbox profile always has both (configFromEnv, depsFromEnv); a harness one never mounts
  // these routes. Either missing is a wiring bug.
  if (!deps.config.sandbox || !deps.sandboxes) {
    throw new CpError('internal_error', 'the sandbox service is not configured');
  }
  return { cfg: deps.config.sandbox, store: deps.sandboxes };
}

/** The id, from `deps.newId()`: `sbx-` and its first 26 RANDOM hex characters (idHex). */
const sandboxId = (raw: string): string => `sbx-${idHex(raw)}`;

const requireEnrolled = (ctx: RequestCtx, deps: CpDeps): TokenClaims =>
  requireEnrolledPrincipal(ctx, deps.config);

/**
 * The sandbox ownership choke point, as assertOwner is for sessions. Every `sandboxScoped` route
 * goes through it (route-authz-enumeration.test.ts). A non-owner gets 404, never 403, so an id
 * names nothing to anyone else (spec §5.1). `admin` may read and delete any sandbox; minting is
 * owner-only for admins too (spec §4.2), so an admin cannot exec into another user's code.
 */
async function assertSandboxOwner(
  ctx: RequestCtx,
  deps: CpDeps,
  opts: { admin: boolean },
): Promise<SandboxRecord> {
  const p = requireEnrolled(ctx, deps);
  const id = ctx.params.id ?? '';
  const rec = await service(deps).store.get(id, seconds(deps));
  if (!rec || (rec.owner !== p.sub && !(opts.admin && isAdmin(p)))) {
    throw new CpError('sandbox_not_found', 'no such sandbox');
  }
  return rec;
}

/** The wire `Sandbox` (spec §5.1): nulls, never absent fields, and no worker or tenant. */
function sandboxBody(v: SandboxView, cfg: SandboxConfig) {
  return {
    id: v.id,
    owner: v.owner,
    name: v.name || null,
    template: v.template,
    // The exact build it runs on (template lifecycle spec §9): its manifest hash when the build has
    // one; null on a record from before tracing.
    buildId: v.buildId ?? null,
    templateManifestHash: v.buildId?.startsWith('sha256:') ? v.buildId : null,
    state: v.state,
    reason: v.reason ?? null,
    createdAt: v.createdAt,
    expiresAt: v.expiresAt,
    terminatedAt: v.terminatedAt ?? null,
    dismissedAt: v.dismissedAt ?? null,
    labels: v.labels,
    mode: v.mode,
    idleTimeoutS: v.idleTimeoutS,
    cacheDropS: v.cacheDropS ?? 0,
    modeEpoch: v.modeEpoch,
    idleLifetimeS: lifetimeOf(cfg, v),
  };
}

/**
 * The mode a body asks for (lease-mode spec §8.1). `per-exec` is always allowed, whatever
 * SH_SANDBOX_MODES_ALLOWED lists, so going back to it is never refused by policy (ruling R7); the
 * list governs the lease modes.
 */
function parseMode(raw: unknown, cfg: SandboxConfig): SandboxModeName {
  if (!isSandboxModeName(raw)) {
    throw new CpError('invalid_request', 'mode must be one of per-exec, lease, lease+processes');
  }
  if (raw !== 'per-exec' && !cfg.modesAllowed.has(raw)) {
    throw new CpError('mode_not_allowed', `mode '${raw}' is not allowed on this deployment`);
  }
  return raw;
}

/**
 * The idle lifetime a sandbox slides its deadline by: its own, else the default, never more than
 * the maximum as it is now. The clamp keeps every NEW extension within the current maximum;
 * deadlines set under an older, higher maximum stand until they pass, which is why lowering the
 * maximum needs the hosts reinstalled only after the old maximum has passed (deploy/sbx README,
 * idle-lifetime spec §6.3).
 */
function lifetimeOf(cfg: SandboxConfig, rec: SandboxRecord): number {
  return Math.min(rec.idleLifetimeS ?? cfg.lifetimeS, cfg.maxLifetimeS);
}

/** The owner's idle lifetime: omitted is the default; given, an hour..the maximum. */
function parseLifetime(raw: unknown, cfg: SandboxConfig): number {
  if (raw === undefined) return cfg.lifetimeS;
  if (
    !Number.isSafeInteger(raw) ||
    (raw as number) < MIN_SANDBOX_LIFETIME_S ||
    (raw as number) > cfg.maxLifetimeS
  ) {
    throw new CpError(
      'invalid_request',
      `idleLifetimeS must be an integer from ${MIN_SANDBOX_LIFETIME_S} to ${cfg.maxLifetimeS}`,
    );
  }
  return raw as number;
}

/** The owner's lease idle timeout: omitted is 0 (the worker's default); given, 30..the ceiling. */
function parseIdleTimeout(raw: unknown, cfg: SandboxConfig): number {
  if (raw === undefined) return 0;
  if (
    !Number.isSafeInteger(raw) ||
    (raw as number) < MIN_IDLE_TIMEOUT_S ||
    (raw as number) > cfg.idleCeilingS
  ) {
    throw new CpError(
      'invalid_request',
      `idleTimeoutS must be an integer from ${MIN_IDLE_TIMEOUT_S} to ${cfg.idleCeilingS}`,
    );
  }
  return raw as number;
}

/** The owner's lease page-cache drop delay: omitted is 0 (the worker's); given, 30..the ceiling. */
function parseCacheDrop(raw: unknown, cfg: SandboxConfig): number {
  if (raw === undefined) return 0;
  if (
    !Number.isSafeInteger(raw) ||
    (raw as number) < MIN_CACHE_DROP_S ||
    (raw as number) > cfg.cacheDropCeilingS
  ) {
    throw new CpError(
      'invalid_request',
      `cacheDropS must be an integer from ${MIN_CACHE_DROP_S} to ${cfg.cacheDropCeilingS}`,
    );
  }
  return raw as number;
}

/**
 * Expiry is computed (spec §5.2): a sandbox past its expiresAt, or deleted, refuses here with no job
 * run. A record past its retention never gets here: the store's get has purged it (404).
 */
function requireLive(rec: SandboxRecord, now: number): void {
  const v = viewOf(rec, now);
  if (v.state === 'terminated') {
    const reason = v.reason ?? 'expired';
    const why = reason === 'deleted' ? 'sandbox was deleted' : 'sandbox has expired';
    throw new CpError('sandbox_terminated', why, undefined, { reason });
  }
}

/**
 * setMode gave undefined: the sandbox was deleted, expired or purged since the caller's read. Answer
 * as a read would now: 409 with the reason while it is retained, 404 once it is gone.
 */
async function refuseGone(store: SandboxStore, id: string, now: number): Promise<never> {
  const fresh = await store.get(id, now);
  if (fresh) requireLive(fresh, now);
  throw new CpError('sandbox_not_found', 'no such sandbox');
}

/**
 * The record as the policy allows it NOW, before a token is minted from it (lease-mode spec §8.1).
 * SH_SANDBOX_MODES_ALLOWED is the switch: create and PUT check it, but a sandbox outlives a policy
 * change, so a mint re-checks it too. A lease mode the policy no longer lists is downgraded to
 * per-exec through the store's atomic setMode, which raises the epoch: the next Exec, carrying the
 * new token, ends the live lease, where a same-epoch re-issue would read to the worker as a retry
 * (spec §8.2). Audited as a `sandbox_mode_changed` with reason `mode_not_allowed`, the policy's
 * change rather than the owner's. The owner's idle timeout is kept: per-exec does not use it.
 *
 * Two mints racing here may both downgrade, raising the epoch twice; each audits what it changed,
 * and both tokens are per-exec. An owner PUT to a mode still allowed, landing between this read and
 * the setMode, is overwritten with per-exec; the owner can PUT it again. Both are accepted rather
 * than closed with a conditional setMode, which the store does not have.
 */
async function underPolicy(
  deps: CpDeps,
  subject: string,
  rec: SandboxRecord,
  now: number,
): Promise<SandboxRecord> {
  const { cfg, store } = service(deps);
  if (rec.mode === 'per-exec' || cfg.modesAllowed.has(rec.mode)) return rec;
  const changed = await store.setMode(
    rec.id,
    'per-exec',
    rec.idleTimeoutS,
    rec.cacheDropS ?? 0,
    now,
  );
  if (!changed) return refuseGone(store, rec.id, now);
  const next = changed.record;
  await auditBestEffort(deps, 'sandbox_mode_changed', rec.id, {
    subject,
    sandboxId: rec.id,
    decision: 'sandbox_mode_changed',
    reason: 'mode_not_allowed',
    fromMode: changed.previousMode,
    toMode: next.mode,
    modeEpoch: next.modeEpoch,
  });
  return next;
}

/**
 * Whether a mint counts as activity (idle-lifetime spec §4.2): omitted is true, so today's clients,
 * which send no body, keep a sandbox alive. `false` is for a mint that runs no command, such as a
 * lease keepalive. Parsed before any write, so a refused body changes nothing.
 */
function parseActivity(raw: unknown): boolean {
  if (raw === undefined) return true;
  if (typeof raw !== 'boolean')
    throw new CpError('invalid_request', 'activity must be true or false');
  return raw;
}

/** The mint's scope (lease hints spec §7): omitted is exec, else ["exec"] or ["lease-hint"]. */
function parseScope(raw: unknown): SandboxScope {
  if (raw === undefined) return SANDBOX_SCOPE_EXEC;
  if (
    Array.isArray(raw) &&
    raw.length === 1 &&
    (raw[0] === SANDBOX_SCOPE_EXEC || raw[0] === SANDBOX_SCOPE_LEASE_HINT)
  )
    return raw[0];
  throw new CpError('invalid_request', 'scope must be ["exec"] or ["lease-hint"]');
}

/**
 * Slide the sandbox's deadline to at least now plus its idle lifetime (idle-lifetime spec §3.1),
 * atomically in the store, so a mint racing a delete or the deadline refuses rather than reviving
 * the record. Returns the record as moved; the token is signed from it, so it is capped at the NEW
 * deadline.
 */
async function extend(deps: CpDeps, rec: SandboxRecord, now: number): Promise<SandboxRecord> {
  const { cfg, store } = service(deps);
  // Sliding is off until the maximum is configured: only then are the workers sized for it (spec §6.1).
  if (!cfg.slideOnActivity) return rec;
  const moved = await store.touch(rec.id, now, lifetimeOf(cfg, rec), cfg.retentionS);
  if (!moved) return refuseGone(store, rec.id, now);
  return moved;
}

/**
 * The idle timeout a token carries: the record's, clamped to the ceiling as it is NOW. Lowering
 * SH_SANDBOX_IDLE_CEILING_S changes neither the record nor the epoch: the idle timeout travels on
 * every Exec (ruling R12), so the next token is enough. 0, the worker's default, stays 0.
 */
const idleClaim = (deps: CpDeps, rec: SandboxRecord): number =>
  Math.min(rec.idleTimeoutS, service(deps).cfg.idleCeilingS);

/** The cache drop a sandbox token carries, clamped to the ceiling as idleClaim is. 0 stays 0. */
const cacheDropClaim = (deps: CpDeps, rec: SandboxRecord): number =>
  Math.min(rec.cacheDropS ?? 0, service(deps).cfg.cacheDropCeilingS);

/** A set-mode token for the record's mode and epoch, as they are now (spec §8.2). */
function setModeTokenFor(deps: CpDeps, rec: SandboxRecord, now: number): string {
  return mintSetModeToken(deps.signer, {
    sub: rec.owner,
    sbx: rec.id,
    wrk: rec.worker,
    wsk: rec.wsk,
    mode: rec.mode,
    modeEpoch: rec.modeEpoch,
    idleTimeoutS: idleClaim(deps, rec),
    notAfter: rec.expiresAt,
    iss: service(deps).cfg.issuer,
    now,
  });
}

function parseLabels(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  const o = asRecord(raw);
  if (raw !== o || Object.keys(o).length > MAX_LABELS) {
    throw new CpError(
      'invalid_request',
      `labels must be an object of at most ${MAX_LABELS} entries`,
    );
  }
  for (const [k, v] of Object.entries(o)) {
    if (!LABEL_KEY_RE.test(k)) {
      throw new CpError('invalid_request', `label keys must match ${LABEL_KEY_RE}`);
    }
    if (typeof v !== 'string' || Buffer.byteLength(v) > MAX_LABEL_BYTES) {
      throw new CpError(
        'invalid_request',
        `label values must be strings of at most ${MAX_LABEL_BYTES} bytes`,
      );
    }
  }
  return { ...(o as Record<string, string>) };
}

/** Sandbox writes are audited best effort: the write already happened (handler-util.ts). */
const audit = (deps: CpDeps, subject: string, sandboxId: string, decision: string) =>
  auditBestEffort(deps, decision, sandboxId, { subject, sandboxId, decision });

/**
 * A sandbox's start on its template's chain (template lifecycle spec §7.1): the build its reference
 * resolved to, that build's manifest hash (null for a build imported from SH_SANDBOX_TEMPLATES,
 * which names no snapshot), and `lease`: the digest of the `activate` record that granted the
 * caller's live lease on the build (§6.3), or null with none (e.g. a deployment without host
 * agents). A no-op without a provenance store.
 */
async function sandboxCreated(
  deps: CpDeps,
  rec: SandboxRecord,
  subject: string,
  lease: string | null,
): Promise<void> {
  if (!deps.provenance) return;
  await deps.provenance.append({
    stream: `template/${rec.template}`,
    kind: 'sandbox',
    subject,
    body: {
      sandboxId: rec.id,
      buildId: rec.buildId ?? null,
      templateManifestHash: rec.buildId?.startsWith('sha256:') ? rec.buildId : null,
      lease,
      state: 'created',
      expiresAt: rec.expiresAt,
    },
  });
}

/**
 * Undoes a create whose start record could not be appended (createSandbox, #806): the record is
 * marked deleted with no retention, which frees its quota slot and its name at once (the store's
 * delete, atomic as create is) and drops the record itself (Redis: EXPIRE 0; memory: the next
 * purge), so GET /v1/sandboxes no longer lists it. Nothing else of a create needs undoing: create
 * does no worker I/O and mints no token, and its egress log is empty. A lease the create's first
 * use took (requireActive) is kept: it has its own `activate` record, a retry uses it, and it ends
 * by its own expiry. The `sandbox_created` audit line already written is answered by
 * `sandbox_create_rolled_back`, so the audit stream shows the record's whole life.
 *
 * Best effort: a delete that fails too (the store down) is logged with the id, and the sandbox
 * stays, as before this rollback, until its owner deletes it or it expires.
 */
async function rollBackCreate(
  deps: CpDeps,
  store: SandboxStore,
  rec: SandboxRecord,
  subject: string,
): Promise<void> {
  try {
    // 'already' (it expired, or its owner deleted it after listing it) leaves nothing to undo.
    if ((await store.markDeleted(rec.id, seconds(deps), 0)) === 'deleted')
      await audit(deps, subject, rec.id, 'sandbox_create_rolled_back');
  } catch (err) {
    console.error(
      `[control-plane] rolling back sandbox ${rec.id} after its start record failed: ` +
        `${(err as Error).message} -- it stays until deleted or expired`,
    );
  }
}

/**
 * A sandbox's end on its template's chain (§7.1): `deleted` when DELETE ends it, `expired` when it
 * is first seen past its expiresAt (expiry is computed, not an event, so that record comes when it
 * is noticed; its body's expiresAt is the true end).
 */
async function sandboxEnded(
  deps: CpDeps,
  rec: SandboxRecord,
  subject: string,
  reason: 'deleted' | 'expired',
  nowS: number,
): Promise<void> {
  if (!deps.provenance) return;
  await deps.provenance.append({
    stream: `template/${rec.template}`,
    kind: 'sandbox',
    subject,
    body: {
      sandboxId: rec.id,
      buildId: rec.buildId ?? null,
      state: 'terminated',
      reason,
      expiresAt: rec.expiresAt,
      ...(reason === 'deleted' ? { endedAt: nowS } : {}),
      ...(deps.egress ? { egress: await egressDigest(deps.egress, rec.id) } : {}),
    },
  });
}

/**
 * What a `sandbox` record names of the egress log: its digest, and its completeness
 * with the reasons (`droppedBy`: proxy, cap, budget, invalid).
 */
async function egressDigest(store: EgressStore, id: string) {
  const s = await summarize(store, id);
  return {
    events: s.total,
    sha256: s.sha256,
    dropped: s.dropped,
    droppedBy: s.droppedBy,
    complete: s.complete,
  };
}

/** The egress log's NDJSON export, a store page at a time: each line and its `\n`. */
async function* ndjson(store: EgressStore, id: string): AsyncGenerator<string> {
  let chunk = '';
  let n = 0;
  for await (const line of allLines(store, id)) {
    chunk += `${line}\n`;
    if (++n % EGRESS_STREAM_LINES === 0) {
      yield chunk;
      chunk = '';
    }
  }
  if (chunk) yield chunk;
}
const EGRESS_STREAM_LINES = 1000;

/**
 * Seals each ended sandbox's egress log once its grace has passed (egress-log.ts EGRESS_GRACE_S),
 * in the janitor's sweep after recordExpiries. A log that changed after its end record named it
 * (events that arrived in the grace) gets one more `sandbox` record, `state: 'egress'`, naming the
 * final log: the newest `sandbox` record of a sandbox that carries `egress` is its log's digest.
 *
 * The seal comes last, after the record is written: a sweep that fails before it (the chain, the
 * digest or the append) leaves the log unsealed, so the next sweep does the work again. Past the
 * grace the host post takes no events for the sandbox, so the log no longer changes, and the
 * compare with the chain's newest record keeps a repeated sweep from writing a second record.
 */
async function sealEgress(deps: CpDeps, recs: SandboxRecord[], nowS: number): Promise<void> {
  const store = deps.egress;
  const retentionS = deps.config.sandbox?.retentionS ?? 0;
  if (!store) return;
  const due = recs.filter(
    (r) => !isLive(r, nowS) && nowS >= (r.deletedAt ?? r.expiresAt) + EGRESS_GRACE_S,
  );
  const chains = new Map<string, Awaited<ReturnType<ProvenanceStore['chain']>>>();
  for (const r of due) {
    if ((await store.meta(r.id)).sealed) continue;
    if (deps.provenance) {
      const stream = `template/${r.template}`;
      if (!chains.has(stream)) chains.set(stream, await deps.provenance.chain(stream));
      const named = chains
        .get(stream)!
        .filter(
          (x) =>
            x.kind === 'sandbox' &&
            (x.body as { sandboxId?: string }).sandboxId === r.id &&
            (x.body as { egress?: unknown }).egress !== undefined,
        )
        .pop()?.body.egress as { sha256?: string; dropped?: number } | undefined;
      const now = await egressDigest(store, r.id);
      if (!named || named.sha256 !== now.sha256 || named.dropped !== now.dropped) {
        await deps.provenance.append({
          stream,
          kind: 'sandbox',
          subject: 'janitor',
          body: { sandboxId: r.id, buildId: r.buildId ?? null, state: 'egress', egress: now },
        });
      }
    }
    await store.seal(r.id, (r.deletedAt ?? r.expiresAt) + retentionS);
  }
}

/**
 * The `expired` end records (§7.1), written when expiry is first noticed: the janitor's sweep reads
 * every sandbox, so it is where an expired one is seen. Once per sandbox: a template chain already
 * holding this sandbox's terminated record is skipped (the chain is the marker, no store field).
 */
async function recordExpiries(deps: CpDeps, recs: SandboxRecord[], nowS: number): Promise<void> {
  if (!deps.provenance) return;
  const expired = recs.filter((r) => r.deletedAt === undefined && nowS >= r.expiresAt);
  const byTemplate = new Map<string, SandboxRecord[]>();
  for (const r of expired) byTemplate.set(r.template, [...(byTemplate.get(r.template) ?? []), r]);
  for (const [template, rs] of byTemplate) {
    const ended = new Set(
      (await deps.provenance.chain(`template/${template}`))
        .filter(
          (x) => x.kind === 'sandbox' && (x.body as { state?: string }).state === 'terminated',
        )
        .map((x) => (x.body as { sandboxId?: string }).sandboxId),
    );
    for (const r of rs)
      if (!ended.has(r.id)) await sandboxEnded(deps, r, 'janitor', 'expired', nowS);
  }
}

/**
 * One ended sandbox's workspace released on its worker (#338), through the relay's control
 * listener. `releasedAt` is written only on a TERMINAL answer (released, kept_busy, unknown_key,
 * unsupported), which is audited as `sandbox_workspace_release` with the answer as its outcome.
 * Anything else (the relay down, no live worker, a timeout, the bound) writes nothing and is
 * logged only, so the janitor's next sweep sends it again while the record is retained. Never
 * throws: the release is best-effort.
 *
 * Sent once: the sender first claims it (SandboxStore.claimRelease, atomic, RELEASE_CLAIM_TTL_S),
 * so a DELETE and a concurrent sweep, or two DELETEs, do not both send. An unanswered release drops
 * its claim for the next sweep; a crashed sender's lapses. The audit line comes after `releasedAt`
 * is written, so a failed write (which leaves the release to be sent again) is not audited twice.
 */
async function releaseSandbox(
  deps: CpDeps,
  store: SandboxStore,
  rec: SandboxRecord,
  subject: string,
  signal: AbortSignal,
): Promise<void> {
  const unclaim = () => store.unclaimRelease(rec.id).catch(() => {});
  try {
    if (!(await store.claimRelease(rec.id, seconds(deps), RELEASE_CLAIM_TTL_S))) return;
  } catch (err) {
    console.error(
      `[control-plane] the release of sandbox ${rec.id}'s workspace was not claimed: ` +
        `${(err as Error).message} -- the next janitor sweep tries again`,
    );
    return;
  }
  let answer: ReleaseAnswer;
  try {
    answer = await releaserOf(deps)!.release(rec.worker, rec.wsk, signal);
  } catch (err) {
    console.error(
      `[control-plane] the release of sandbox ${rec.id}'s workspace on ${rec.worker} was not ` +
        `answered: ${(err as Error).message} -- the next janitor sweep sends it again`,
    );
    await unclaim();
    return;
  }
  try {
    await store.markReleased(rec.id, seconds(deps));
  } catch (err) {
    console.error(
      `[control-plane] releasedAt not recorded for sandbox ${rec.id}: ${(err as Error).message}` +
        ' -- the next janitor sweep sends the release again',
    );
    await unclaim();
    return;
  }
  await auditBestEffort(deps, 'sandbox_workspace_release', rec.id, {
    subject,
    sandboxId: rec.id,
    decision: 'sandbox_workspace_release',
    outcome: answer,
  });
}

/**
 * Releases every ended sandbox in `recs` not yet answered (no `releasedAt`), RELEASE_SWEEP_CONCURRENCY
 * at a time, within the release bound: what is not sent or not answered by then waits for the next
 * call. Regardless of provenance: the janitor's sweep is where an expiry is first noticed, and a
 * delete's own release that went unanswered is retried here too. A no-op without a releaser.
 */
async function releaseEnded(
  deps: CpDeps,
  store: SandboxStore,
  recs: SandboxRecord[],
  nowS: number,
  subject: string,
): Promise<void> {
  if (!releaserOf(deps)) return;
  const due = recs.filter((r) => !isLive(r, nowS) && r.releasedAt === undefined);
  if (due.length === 0) return;
  await withinBound(deps.releaseBoundMs ?? RELEASE_BOUND_MS, async (signal) => {
    let next = 0;
    const lane = async () => {
      while (next < due.length && !signal.aborted) {
        await releaseSandbox(deps, store, due[next++]!, subject, signal);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RELEASE_SWEEP_CONCURRENCY, due.length) }, lane),
    );
  });
}

/**
 * The catalog (template lifecycle spec §3.1); built from the env list when none is wired: the
 * sandbox profile's SH_SANDBOX_TEMPLATES. A harness control plane without a store declares none, and
 * its catalog is empty.
 */
function catalog(deps: CpDeps): TemplateCatalog {
  return deps.templates ?? new MemoryTemplateCatalog(deps.config.sandbox?.templates ?? []);
}

/**
 * The trust a build's gate record has NOW (self-attestation): `deployment` when its sha256 is in the
 * current policy's trustedGateRecords, or the build names no gate record; `self` when it was
 * created on a selfAttest profile with a record the policy does not (or no longer) trust, whether
 * or not the record was trusted at create (`selfAttestProfile`; `selfAttested` implies it).
 * Recomputed on every read, never stored, so an admin's promotion or removal needs no rewrite.
 */
function attestationOf(b: TemplateBuild, trusted: ReadonlySet<string>): 'deployment' | 'self' {
  const g = b.request?.gateRecordSha256;
  const onSelfProfile = b.selfAttestProfile === true || b.selfAttested === true;
  return onSelfProfile && g !== undefined && !trusted.has(g) ? 'self' : 'deployment';
}

/**
 * A template's visibility in effect (self-attestation): `private` whenever any of its registered
 * builds is self-attested now, whatever is stored, so a record whose trust an admin removed narrows
 * its templates on the next read. Otherwise the stored visibility.
 */
function effectiveVisibility(
  d: TemplateDoc,
  trusted: ReadonlySet<string>,
): 'private' | 'deployment' {
  return d.visibility === 'deployment' &&
    d.builds.some((b) => b.status === 'registered' && attestationOf(b, trusted) === 'self')
    ? 'private'
    : d.visibility;
}

/** The current policy's trusted gate records, or none on a deployment without a policy store. */
async function trustedSet(deps: CpDeps): Promise<ReadonlySet<string>> {
  return new Set(deps.policy ? (await deps.policy.current()).policy.trustedGateRecords : []);
}

const canSee = (d: TemplateDoc, p: TokenClaims, trusted: ReadonlySet<string>): boolean =>
  effectiveVisibility(d, trusted) === 'deployment' || d.owner === p.sub || isAdmin(p);

async function visibleTemplates(deps: CpDeps, p: TokenClaims): Promise<TemplateDoc[]> {
  const trusted = await trustedSet(deps);
  return (await catalog(deps).list()).filter((d) => canSee(d, p, trusted));
}

/** 404 for a template the caller cannot see, as for one that does not exist (no existence oracle). */
async function visibleTemplate(deps: CpDeps, p: TokenClaims, id: string): Promise<TemplateDoc> {
  const d = await catalog(deps).get(id);
  if (!d || !canSee(d, p, await trustedSet(deps)))
    throw new CpError('template_not_found', 'no such template');
  return d;
}

/**
 * What readiness is derived from (§3.3): attached workers, and, where this control plane holds
 * sandbox records (the sandbox profile), the live sandboxes per worker and the latest creation
 * on each build. The harness profile's sessions name a template, not a worker, so there `inUse`
 * and `lastUsed` are null (not zero): unknown, until use records exist (spec §7.1 `use`).
 */
interface ReadinessFacts {
  /** worker sandbox id -> its advertised capacity; present = attached to the relay. */
  attached: Map<string, number> | null;
  inUse: Map<string, number> | null;
  /**
   * The newest sandbox creation, retained records included, in epoch seconds: per build id
   * (`byBuild`), and per worker (`byWorker`) for the records from before tracing, which carry no
   * buildId. A build's worker id is shared by every build of its template from one image, so a
   * per-worker time would report another build's use.
   */
  lastUsed: { byBuild: Map<string, number>; byWorker: Map<string, number> } | null;
  /**
   * Where wanted builds are placed (§6.2), when any host agent has reported; else null. With
   * preemption's plan (`waiting`, `preempt`) filled in (self-serve templates §7.2).
   */
  placement: Placement | null;
  /** The host registry's preemption marks the plan read (readinessReasonOf's `preempted`). */
  preempt: PreemptInputs | undefined;
  /**
   * The hosts' start lines (§6.5): placed, wanted builds not attached, per host that reports its
   * startConcurrency; null without placement or presence.
   */
  queue: StartQueue | null;
  /** The hosts as last reported (empty without host agents): a start line's Retry-After reads them. */
  hosts: HostView[];
  /** Placement's pins (pinsOf), when any host agent has reported. */
  pins: Map<string, string> | undefined;
  /**
   * Every host as last reported, stale ones too, for each build's `heldBy`: it is the snapshot
   * inventory, not placement, and a silent host still holds what it last reported (it is told to
   * stop a retired build once it reports again). Null without host agents.
   */
  holders: HostView[] | null;
  /**
   * Whether a build's snapshot or worker a build neither retired nor rejected shares
   * (liveSnapshots).
   */
  shared: (b: TemplateBuild) => boolean;
  nowS: number;
  /** The same instant in ms: a drained build is overdue from 1 ms past its due time. */
  nowMs: number;
  /** The current policy's trusted gate records (self-attestation: attestation and visibility in effect). */
  trusted: ReadonlySet<string>;
  /** Why a queued build waits, the same for every queued build (#1142, buildWaitReason). */
  buildWait: BuildWaitReason | undefined;
  /**
   * The failover sweep's wait or stuck state for an orphaned build (host failover §6.4), from
   * memory (deps.failover), never Redis; undefined with failover off.
   */
  orphan: (buildId: string) => FailoverState | undefined;
  /**
   * The ownership records the pins were read from (pinsAndOwnersOf), when any host agent has
   * reported and they could be read; create's choice reads their `orphanAt` (plan 5, D6).
   */
  owners: Map<string, BuildOwner> | undefined;
}

/** The host views, or null on a deployment without host agents (no `heldBy` to report). */
const viewsOrNull = (deps: CpDeps, hosts: HostView[]): HostView[] | null =>
  hosts.length > 0 || deps.config.templateHosts?.length ? hosts : null;

async function readinessFacts(deps: CpDeps, docs?: TemplateDoc[]): Promise<ReadinessFacts> {
  const trusted = await trustedSet(deps);
  const nowS = seconds(deps);
  const nowMs = deps.now();
  const hosts = hostViewsOf(deps);
  // The workers with a live sandbox: they drain and keep their slot, and are never graced (§6.5).
  const busy = await busyWorkers(deps, nowS);
  // Every template, not only those the caller sees: sharing is judged across the catalog.
  const all = docs ?? (await catalog(deps).list());
  const shared = liveSnapshots(all);
  const read = hosts.length > 0 ? await pinsAndOwnersOf(deps, all) : undefined;
  const pins = read?.pins;
  const owners = read?.owners;
  const placement = hosts.length > 0 ? place(all, hosts, nowS, busy, pins) : null;
  const preempt = placement ? deps.hosts!.preemptInputs(nowS) : undefined;
  if (placement) planPreemption(all, hosts, placement, nowS, preempt!, pins);
  // Fresh hosts only for placement (HOST_STALE_S); every reported host for `heldBy`.
  const holders = viewsOrNull(
    deps,
    (deps.hosts?.all() ?? []).map(([id, h]) => ({
      id,
      holds: h.holds,
      activeLimit: h.limits.activeLimit,
      running: h.running,
    })),
  );
  let attached: Map<string, number> | null = null;
  if (deps.presence) {
    try {
      attached = new Map((await deps.presence.list()).map((r) => [r.sandboxId, r.capacityMax]));
    } catch {
      // Presence unreadable: readiness is unknown, not inactive (a client must not act on a guess).
      attached = null;
    }
  }
  const queue = placement && attached ? startQueue(all, hosts, placement, attached, nowS) : null;
  const buildWait = buildWaitReason(deps, all);
  const orphan = (id: string) =>
    deps.config.failover === true ? deps.failover?.state(id) : undefined;
  if ((deps.config.routeProfile ?? 'harness') === 'harness' || !deps.sandboxes) {
    return {
      attached,
      inUse: null,
      lastUsed: null,
      placement,
      preempt,
      queue,
      hosts,
      pins,
      holders,
      shared,
      nowS,
      nowMs,
      trusted,
      buildWait,
      orphan,
      owners,
    };
  }
  const inUse = new Map<string, number>();
  const lastUsed = { byBuild: new Map<string, number>(), byWorker: new Map<string, number>() };
  const now = seconds(deps);
  for (const r of await deps.sandboxes.listAll(now)) {
    if (isLive(r, now)) inUse.set(r.worker, (inUse.get(r.worker) ?? 0) + 1);
    const [m, k] = r.buildId ? [lastUsed.byBuild, r.buildId] : [lastUsed.byWorker, r.worker];
    m.set(k, Math.max(m.get(k) ?? 0, r.createdAt));
  }
  return {
    attached,
    inUse,
    lastUsed,
    placement,
    preempt,
    queue,
    hosts,
    pins,
    holders,
    shared,
    nowS,
    nowMs,
    trusted,
    buildWait,
    orphan,
    owners,
  };
}

/**
 * A build's newest sandbox creation: its own records (by build id), or, for records from before
 * tracing that carry no build id, its worker's, whichever is later; null when neither has one.
 */
function lastUsedAt(
  b: TemplateBuild,
  lu: { byBuild: Map<string, number>; byWorker: Map<string, number> },
): number | null {
  const t = Math.max(lu.byBuild.get(b.buildId) ?? 0, lu.byWorker.get(b.worker) ?? 0);
  return t > 0 ? t : null;
}

/**
 * One build on the wire (openapi TemplateBuild), never its worker. Readiness, for a registered
 * build (§3.3, activation.ts readinessOf): from its leases, where it is placed and whether the
 * relay holds its worker's presence record; `unknown` when presence cannot be read; `retired` for
 * a retired build (§5.1); null for any other build that is not registered.
 */
function buildBody(
  d: TemplateDoc,
  b: TemplateBuild,
  f: ReadinessFacts,
  full: boolean,
  kept: ReadonlySet<string> = keptActive(d),
) {
  const shared = (b.status === 'retired' || rejectedByAdmin(b)) && f.shared(b);
  // A registered build orphaned on a lost host, waiting for a takeover (host failover §6.4):
  // `unavailable` with reason `host_unavailable`, whatever placement and presence still say, as
  // the mint and the create answer it (orphanRefusal). From the sweep's memory: no Redis read.
  const orphan = b.status === 'registered' ? f.orphan(b.buildId) : undefined;
  const readiness =
    b.status === 'retired'
      ? 'retired'
      : b.status !== 'registered'
        ? null
        : orphan
          ? 'unavailable'
          : readinessOf(b, f.nowS, f.placement, f.attached, kept.has(b.buildId));
  const readinessReason = readinessReasonOf(b, readiness, f.placement, f.preempt, orphan);
  // Waiting for a start slot on its host (§6.5): present only on an `activating` build.
  const line = readiness === 'activating' ? f.queue?.byBuild.get(b.buildId) : undefined;
  // A system-wide build waiting for room preemption is making (self-serve templates §7.1): a
  // queued start, with no place in a start line yet.
  const waiting = readiness === 'activating' && f.placement?.waiting.has(b.buildId) === true;
  // In its host's idle grace (§6.5): no lease, its worker kept running until gracedUntil.
  const grace = b.status === 'registered' ? f.placement?.graced.get(b.buildId) : undefined;
  return {
    buildId: b.buildId,
    status: b.status,
    profile: b.profile,
    readiness,
    // Why an `unavailable` build is: not placed, or placed with a worker its host can't start
    // (self-serve templates §4.3). Present only then.
    ...(readinessReason ? { readinessReason } : {}),
    // With `host_unavailable`: when another host is due to take it over (epoch s), or why none can;
    // drained off its host (plan 4c D7), when its move is due, and past that, that it is overdue.
    ...(orphan?.kind === 'wait'
      ? { takeoverAt: Math.ceil(orphan.until / 1000) }
      : orphan?.kind === 'stuck'
        ? { takeoverStuck: orphan.reason }
        : orphan?.kind === 'drain'
          ? {
              takeoverAt: Math.ceil(orphan.until / 1000),
              takeoverDraining: true,
              ...(f.nowMs > orphan.until ? { takeoverStuck: 'drain_overdue' } : {}),
            }
          : {}),
    // Why a `queued` build is still queued (#1142): no host could claim it now. Present only on a
    // queued build, and only when something blocks it; absent, it waits for a host's next poll.
    ...(b.status === 'queued' && f.buildWait ? { waitingReason: f.buildWait } : {}),
    ...(line
      ? { queued: line.queued, queuePosition: line.position }
      : waiting
        ? { queued: true }
        : {}),
    ...(grace ? { graced: true, gracedUntil: grace.until } : {}),
    // For an active build; and for a retired one whose worker still holds a presence record (it
    // runs until its host stops it), so a client sees the stop. For a retired build whose
    // presence cannot be read, `running: null`: not known to be stopped, so null capacity means
    // only "read, and not attached". A build retired before it registered has no worker
    // (`worker` empty), so nothing to stop: null capacity, presence read or not. Nor does one
    // whose snapshot or worker a build neither retired nor rejected shares (`shared`): its worker
    // is left running for that build, never stopped for the retire.
    capacity:
      readiness === 'active' ||
      (b.status === 'retired' &&
        b.worker !== '' &&
        !shared &&
        (f.attached === null || f.attached.has(b.worker)))
        ? {
            running: f.attached === null ? null : (f.attached.get(b.worker) ?? 0),
            inUse: f.inUse === null ? null : (f.inUse.get(b.worker) ?? 0),
          }
        : null,
    // A retired build whose snapshot or worker a build neither retired nor rejected shares: its
    // worker is kept for that build. False for every other build.
    shared,
    lastUsedAt: f.lastUsed === null ? null : lastUsedAt(b, f.lastUsed),
    // The hosts whose last inventory holds this build's snapshot (§6.1), a host silent past
    // HOST_STALE_S too: ids only, no paths, so a client sees which hosts still hold a retired
    // build. Null without host agents.
    heldBy:
      f.holders === null
        ? null
        : f.holders
            .filter((h) => h.holds[b.buildId] !== undefined)
            .map((h) => h.id)
            .sort(),
    // A tag names a build id; a superseded build keeps its id, retired, and its tags are the
    // build's that took it over (buildById).
    tags: Object.entries(d.tags)
      .filter(([, id]) => id === b.buildId && buildById(d.builds, id) === b)
      .map(([t]) => t)
      .sort(),
    createdAt: b.createdAt,
    provenance: b.provenance ?? null,
    // The handle a create answered (§4); equal to buildId until the build is built.
    handle: b.handle ?? b.buildId,
    // Its index in a replica set (plan 5, D2); absent for any other build.
    ...(b.replica !== undefined ? { replica: b.replica } : {}),
    // On failed or rejected: why, and the step or the rule (§4).
    reason: b.reason ?? null,
    // Self-attestation: whether its gate record is trusted deployment-wide now, or only by its submitter.
    attestation: attestationOf(b, f.trusted),
    // Its gate's floor checked offline (gate.floor_checked_offline); null with no gate record, and
    // true for a gate record created before the field (whose gates ran offline).
    gateFloorCheckedOffline:
      b.gateFloor?.checkedOffline ?? (b.request?.gateRecordSha256 ? true : null),
    // Only from a network_needed gate: whether its offline run met the floor anyway.
    ...(b.gateFloor?.metOffline !== undefined
      ? { gateFloorMetOffline: b.gateFloor.metOffline }
      : {}),
    ...(full ? { spec: b.spec } : {}),
  };
}

/** A template's kind (self-serve templates §6.1): declared (owner null), system-wide, or personal. */
function templateKind(d: TemplateDoc): 'built-in' | 'system' | 'personal' {
  return d.owner === null ? 'built-in' : d.systemWide === true ? 'system' : 'personal';
}

/** One template on the wire (openapi Template): today's three fields first, then its builds. */
function templateBody(d: TemplateDoc, f: ReadinessFacts, full: boolean) {
  const def = resolveBuild(d, {});
  // Kept active (plan 5, D5): read once for the template, not once per build.
  const kept = keptActive(d);
  const defBody = def ? buildBody(d, def, f, false, kept) : null;
  return {
    id: d.id,
    description: d.description,
    tools: def?.spec.tools ?? [],
    owner: d.owner,
    // In effect: private while any registered build is self-attested.
    visibility: effectiveVisibility(d, f.trusted),
    // Self-serve templates §6.1: promoted by an admin, and the kind that follows (owner null is
    // built-in, whatever the flag).
    systemWide: d.systemWide === true,
    kind: templateKind(d),
    // Self-attestation: `self` when any registered build is self-attested now.
    attestation: d.builds.some(
      (b) => b.status === 'registered' && attestationOf(b, f.trusted) === 'self',
    )
      ? 'self'
      : 'deployment',
    onboarding: d.builds.some((b) => b.status === 'registered')
      ? 'registered'
      : (d.builds[0]?.status ?? null),
    readiness: defBody?.readiness ?? null,
    ...(defBody?.readinessReason ? { readinessReason: defBody.readinessReason } : {}),
    tags: { ...d.tags },
    builds: d.builds.map((b) => buildBody(d, b, f, full, kept)),
  };
}

/**
 * A sandbox's template reference (§3.2, §4): `id`, `id:tag` or `id@<build id>`, resolved to one
 * registered build and its worker at creation, and kept for the sandbox's life. An unknown id, tag
 * or build, one the caller cannot see, or a build not registered is `400 unknown_template`, as an
 * unknown id always was; a retired build, or a template whose every build is retired, is `410
 * template_retired` (§5.1). Whether the build is active is requireActive's question (§6.4).
 *
 * `key`, the new sandbox's id (a session's, for its create): a bare id or a tag that names a
 * replica resolves to the member of its set chooseForUse picks for it (host failover plan 5, D6),
 * with the readiness facts it read (`facts`), which the create hands to requireActive so it reads
 * them once. Without it (no create), or with `id@build`, the build the reference names.
 */
export async function resolveForUse(
  deps: CpDeps,
  p: TokenClaims,
  ref: string,
  key?: string,
): Promise<ForUse> {
  const at = ref.indexOf('@');
  const colon = at < 0 ? ref.indexOf(':') : -1;
  const id = at >= 0 ? ref.slice(0, at) : colon >= 0 ? ref.slice(0, colon) : ref;
  const r =
    at >= 0 ? { build: ref.slice(at + 1) } : colon >= 0 ? { tag: ref.slice(colon + 1) } : {};
  const d = await catalog(deps).get(id);
  const seen = d !== null && canSee(d, p, await trustedSet(deps));
  const b = d && seen ? resolveBuild(d, r) : null;
  // A retired build, or a template whose every build is retired, is gone, not unknown (§5.1).
  if (
    d &&
    seen &&
    (b?.status === 'retired' ||
      (!b && d.builds.length > 0 && d.builds.every((x) => x.status === 'retired')))
  ) {
    const tag = 'build' in r ? undefined : (r.tag ?? 'default');
    // A declared build retired after its worker's migration (plan 5 Task 12, ruling 2's fold):
    // the answer says where its sandboxes went, so a user of `default-w2` learns to use `default`.
    const moved = b ? deps.migrations?.doneFrom(b.buildId) : undefined;
    if (moved) {
      const whole = d.builds.every((x) => x.status === 'retired');
      throw new CpError(
        'template_retired',
        `template '${d.id}'${whole ? '' : ` build ${b!.buildId}`} is retired: its worker was migrated to template '${moved.to.template}'; create with '${moved.to.template}'`,
      );
    }
    throw new CpError(
      'template_retired',
      b && tag !== undefined
        ? `template '${d.id}': its '${tag}' tag names retired build ${b.buildId}; tag another build ` +
            `(POST /v1/templates/${d.id}/tags) or pin one (${d.id}@<build id>)`
        : `template '${d.id}'${b ? ` build ${b.buildId}` : ''} is retired`,
    );
  }
  if (!d || !b || b.status !== 'registered' || !b.worker) {
    throw new CpError('unknown_template', 'no such template (GET /v1/templates lists them)');
  }
  const named: ForUse = {
    id: d.id,
    worker: b.worker,
    buildId: b.buildId,
    doc: d,
    build: b,
    ...('build' in r ? { pinned: true } : {}),
  };
  return key === undefined ? named : chooseForUse(deps, named, key);
}

/**
 * A resolved reference (resolveForUse): the build and its worker; `pinned` for `id@build`, which
 * no create's choice moves; `facts`, the readiness facts the choice read, for requireActive.
 */
export interface ForUse {
  id: string;
  worker: string;
  buildId: string;
  doc: TemplateDoc;
  build: TemplateBuild;
  pinned?: true;
  facts?: ReadinessFacts;
}

/**
 * The member of `t`'s replica set a create with id `key` goes to (plan 5, D6, chooseReplica): one
 * replicaRefusal does not refuse, `active` first, by the id's hash; with every member refused, the
 * one whose refusal is the most waitable (a drain's move before a takeover's wait, before a stuck
 * one, before a build unavailable), the named build first among equals, so the create answers that
 * member's 503 or 409 as a single build's. `t` itself for `id@build`, a build with no set, or a set
 * of one. The readiness facts are read once and returned with the choice, for requireActive (one
 * read per create, the sandbox store scans included); the refusals read the failover sweep's
 * memory, the host registry and the ownership records those facts hold, and nothing more.
 */
export async function chooseForUse(deps: CpDeps, t0: ForUse, key: string): Promise<ForUse> {
  const t = await migratedTarget(deps, t0);
  if (t.pinned || t.build.replica === undefined) return t;
  const members = replicaSet(t.doc, t.build);
  if (members.length < 2) return t;
  const facts = await readinessFacts(deps);
  const kept = keptActive(t.doc);
  const ready = new Map(
    members.map((m) => [
      m.buildId,
      readinessOf(m, facts.nowS, facts.placement, facts.attached, kept.has(m.buildId)),
    ]),
  );
  const c = chooseReplica(
    members,
    t.build,
    key,
    (m) => replicaRefusal(deps, m, ready.get(m.buildId)!, facts),
    (m) => ready.get(m.buildId) === 'active',
  );
  return { ...t, worker: c.worker, buildId: c.buildId, build: c, facts };
}

/**
 * A create that names a build whose worker a done migration moved (plan 5, Task 8 review S1): a
 * bare `default` whose tag still names the imported build before the flip, a folded per-host
 * template such as `default-w2`, or `id@<that build>`. Its old worker no longer serves, so the
 * create goes to the migration's target instead, unpinned, and from there to the member of its
 * replica set the choice picks (the template the target's, so a folded create reads `default`).
 * `t` itself when no done migration moved its build; `409 template_unavailable` when its target is
 * no longer registered (re-review F4), since the old worker does not serve either.
 */
async function migratedTarget(deps: CpDeps, t: ForUse): Promise<ForUse> {
  const m = deps.migrations?.doneFrom(t.buildId);
  if (!m) return t;
  const doc = m.to.template === t.doc.id ? t.doc : await catalog(deps).get(m.to.template);
  const b = doc?.builds.find((x) => x.buildId === m.to.buildId && x.status === 'registered');
  // Its target gone (retired, rejected), the old worker does not serve either (re-review F4).
  if (!doc || !b?.worker)
    throw new CpError(
      'template_unavailable',
      `template '${t.doc.id}' build ${t.buildId}'s worker was migrated to ${m.to.template}'s build ${m.to.buildId}, which is no longer registered: undo the migration, or name another build`,
      undefined,
      { readiness: 'unavailable' },
    );
  return { id: doc.id, worker: b.worker, buildId: b.buildId, doc, build: b };
}

/**
 * Whether, and how, a create on member `b` would be refused now, or soon, while another member may
 * serve (plan 5, D6): 0 when not; else a rank, the more waitable the lower, which picks the member
 * that answers when every member is refused (review S2: a client waits out a drain's move, and may
 * give up on a 409):
 * 1. its pin (its owner, else its builder) is draining, and nothing else refuses it: a held build
 *    there keeps running and serving, so a create there is answered as a single build's;
 * 2. the failover sweep's `drain` state (orphanRefusal's 503 draining), with failover on;
 * 3. its `wait` state, or, with none yet, its ownership record's `orphanAt` (a restart's first
 *    ticks, before the sweep has set a state: review S1), with failover on;
 * 4. its `stuck` state, with failover on; or its pin not heard within HOST_SILENT_S (lost, though
 *    its worker may still be listed; after a restart, a host not reported yet), and nothing else
 *    refuses it: that host may be dead, so it never answers before a drain's move;
 * 5. it reads `unavailable`: its worker won't start (goneOf's template_unavailable), its pin does
 *    not hold it, or no room is left for it (template_not_active with no start coming).
 * An open migration's target (draining, moved or undoing: not done) ranks 2, with a drain (plan 5
 * Task 8, ruling N1): a create on it answers 503 migrating.
 */
function replicaRefusal(
  deps: CpDeps,
  b: TemplateBuild,
  readiness: string,
  facts: ReadinessFacts,
): number {
  // An open migration's target (plan 5 N1): its worker is taking an old worker's keys (or giving
  // them back), and a create on it answers 503 migrating, as a drain's would: ranked with a drain.
  if (deps.migrations?.isTarget(b.buildId) === true) return 2;
  const failover = deps.config.failover === true;
  const state = failover ? deps.failover?.state(b.buildId) : undefined;
  if (state?.kind === 'drain') return 2;
  if (state?.kind === 'wait') return 3;
  if (state?.kind === 'stuck') return 4;
  if (failover && facts.owners?.get(b.buildId)?.orphanAt !== undefined) return 3;
  if (readiness === 'unavailable') return 5;
  const pin = facts.pins?.get(b.buildId);
  if (pin !== undefined) {
    const host = facts.hosts.find((h) => h.id === pin);
    if (!host || facts.nowS - (host.at ?? 0) > HOST_SILENT_S) return 4;
    if (host.draining === true) return 1;
  }
  return 0;
}

/**
 * Create (template lifecycle spec §4, §8.1): self-serve, any enrolled client. Needs the stored
 * catalog and policy (SH_PROVENANCE_DIR); without them the route says so rather than pretending.
 */
function writable(deps: CpDeps): {
  cat: TemplateCatalog & Required<Pick<TemplateCatalog, 'update'>>;
  policy: PolicyStore;
  prov: ProvenanceStore;
} {
  const cat = deps.templates;
  if (!cat?.update || !deps.policy || !deps.provenance) {
    throw new CpError(
      'invalid_request',
      'this deployment does not store templates (SH_PROVENANCE_DIR is unset)',
    );
  }
  return {
    cat: cat as TemplateCatalog & Required<Pick<TemplateCatalog, 'update'>>,
    policy: deps.policy,
    prov: deps.provenance,
  };
}

/** The policy store, for the policy routes; absent without SH_PROVENANCE_DIR. */
function policyStore(deps: CpDeps): PolicyStore {
  if (!deps.policy)
    throw new CpError(
      'invalid_request',
      'this deployment does not store templates (SH_PROVENANCE_DIR is unset)',
    );
  return deps.policy;
}

/** The back-off a maintenance refusal asks for: the flag has no end time, so it is a plain retry. */
const MAINTENANCE_RETRY_S = 30;

/**
 * Refuses new work while an admin holds the policy's `maintenance` (#1066): a new sandbox and a new
 * activation lease, which together are everything that puts work on a host, so an operator drains
 * to 0 live sandboxes (`GET /v1/sandboxes?all=1`) and restarts without a create landing just after
 * the count. Execs, deletes, releases and every read go on, so nothing already running is
 * disturbed. A deployment with no policy store (SH_PROVENANCE_DIR unset) has no flag to hold and is
 * never in maintenance.
 */
async function refuseInMaintenance(deps: CpDeps, what: string): Promise<void> {
  if (!deps.policy) return;
  if ((await deps.policy.current()).policy.maintenance !== true) return;
  throw new CpError(
    'maintenance',
    `the sandbox service is in maintenance: ${what} until an admin clears it (live sandboxes keep running)`,
    undefined,
    undefined,
    MAINTENANCE_RETRY_S,
  );
}

/**
 * The quota counters for one subject (§6.2). `templates`: the templates it owns with a build
 * registered or on its way there (a template whose builds all failed, were cancelled or were
 * retired holds no slot, so a failure never locks a subject out). `buildsQueued`: its builds not
 * yet built (queued, building or probing), the host work it has in flight. `owned`: the template
 * ids it owns in any status, the catalog documents and provenance streams it holds.
 */
async function usage(
  cat: TemplateCatalog,
  subject: string,
): Promise<{ templates: number; buildsQueued: number; owned: number }> {
  let templates = 0;
  let buildsQueued = 0;
  let owned = 0;
  for (const d of await cat.list()) {
    if (d.owner !== subject) continue;
    owned++;
    if (d.builds.some((b) => REUSABLE.has(b.status))) templates++;
    buildsQueued += d.builds.filter((b) => CANCELLABLE.has(b.status)).length;
  }
  return { templates, buildsQueued, owned };
}

/**
 * One quota check and write at a time per subject (§6.2), per catalog. The catalog serializes
 * per template id only, and the quota counts across every id a subject owns: without this, two
 * creates for different ids would both read the same use and both pass. Taken outside the
 * catalog's id lock, always in that order.
 */
const quotaLocks = new WeakMap<TemplateCatalog, SubjectQueue>();
function quotaLock(cat: TemplateCatalog): SubjectQueue {
  let q = quotaLocks.get(cat);
  if (!q) quotaLocks.set(cat, (q = new SubjectQueue()));
  return q;
}

/**
 * One PUT /v1/policy at a time per policy store, within this process: its read, its widening check
 * and its write run as one step, so two PUTs never both start from the same policy. The store
 * serializes each call, not a read and a later write; a deployment runs one control plane. A quota
 * write (PUT /v1/quota/{subject}) takes the same lock, so it never lands between a PUT's read and
 * its write.
 */
const policyLocks = new WeakMap<PolicyStore, SubjectQueue>();
function policyLock(store: PolicyStore): SubjectQueue {
  let q = policyLocks.get(store);
  if (!q) policyLocks.set(store, (q = new SubjectQueue()));
  return q;
}

/** Thrown inside a create's write when the template changed owner since it was read. */
const OWNER_MOVED = new Error('the template changed owner');

/**
 * Thrown inside a create's write when the template's system-wide state is not the one the create
 * gate judged (a promote or demote landed in between): the whole admission runs again, gate first.
 */
const GATE_MOVED = new Error("the template's system-wide state changed");

/**
 * One create at a time per gate record sha256, per catalog, within this process: X1.self.scope's
 * lookup (who already self-attested the record) and the create's write run as one step, so two
 * subjects sending the same untrusted record at once can't both claim it. The catalog serializes
 * its own writes per id the same way, in this process; a deployment runs one control plane.
 */
/** The build statuses that release a self-attested claim (X1.self.scope): ended without a template. */
const CLAIM_RELEASED = new Set<TemplateBuild['status']>(['failed']);

const gateClaimQueues = new WeakMap<TemplateCatalog, SubjectQueue>();
function gateClaimQueue(cat: TemplateCatalog): SubjectQueue {
  let q = gateClaimQueues.get(cat);
  if (!q) gateClaimQueues.set(cat, (q = new SubjectQueue()));
  return q;
}

/**
 * The shared body of both create routes. `existing`: true for POST /v1/templates/{id}/builds (the
 * template must exist and be the caller's), false for POST /v1/templates (a new id, or the
 * caller's own existing one).
 */
async function createBuild(ctx: RequestCtx, deps: CpDeps, existing: boolean) {
  const p = requireEnrolled(ctx, deps);
  const { cat } = writable(deps);
  const b = asRecord(ctx.body);
  // A replica set (host failover plan 5, D2) is an admin's: anyone else is refused before the body
  // is judged further.
  if (b.replicas !== undefined && !isAdmin(p))
    throw new CpError('forbidden', 'replicas are made by an admin');
  const replicas = b.replicas === undefined ? undefined : replicasAsk(deps, b.replicas);
  // Without worker tokens a store build's worker is installed and named by its host from its image
  // digest, so N replicas of one image would be one worker: refused, as the deployment is set.
  if (replicas && deps.config.workerTokens !== true)
    throw new CpError(
      'invalid_request',
      'replicas need worker tokens (SH_WORKER_TOKENS=1): without them the replicas of one image would share one worker',
    );
  const id = existing ? (ctx.params.id ?? '') : typeof b.id === 'string' ? b.id.toLowerCase() : '';
  const spec = asRecord(b.spec);
  let gateRecordBytes: Buffer | undefined;
  if (b.gateRecord !== undefined) {
    if (typeof b.gateRecord !== 'string') {
      throw new CpError(
        'invalid_request',
        'gateRecord must be the gate record file as a string, byte for byte (its sha256 is what is trusted)',
      );
    }
    gateRecordBytes = Buffer.from(b.gateRecord, 'utf8');
  }
  if (b.visibility !== undefined && b.visibility !== 'private' && b.visibility !== 'deployment') {
    throw new CpError('invalid_request', "visibility must be 'private' or 'deployment'");
  }
  const gateSha = gateRecordBytes ? `sha256:${sha256Hex(gateRecordBytes)}` : undefined;
  // A promote or demote between the create gate's read and the write runs the admission again,
  // so the gate judges the state the write lands on (GATE_MOVED).
  const admit = async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await admitBuild(deps, existing, p, b, id, spec, gateRecordBytes, gateSha, replicas);
      } catch (err) {
        if (err !== GATE_MOVED) throw err;
        if (attempt >= 3)
          throw new CpError(
            'internal_error',
            "the template's system-wide state kept changing; retry the create",
          );
      }
    }
  };
  return gateSha ? gateClaimQueue(cat).run(gateSha, admit) : admit();
}

/** createBuild's checks and write, under the gate record's claim queue when it sends one. */
async function admitBuild(
  deps: CpDeps,
  existing: boolean,
  p: TokenClaims,
  b: Record<string, unknown>,
  id: string,
  spec: Record<string, unknown>,
  gateRecordBytes: Buffer | undefined,
  gateSha: string | undefined,
  replicas: ReplicasAsk | undefined,
) {
  const { cat, policy, prov } = writable(deps);
  const { policy: pol, record: policyRecord } = await policy.current();
  // The create gate (§5.1), before any other check: an owner whose memory allowance is 0 may not
  // make templates, a new build of an existing one included. It judges the template's owner, so
  // an admin adding a build to another subject's template is gated by that owner's allowance. A
  // template with no owner (declared or imported) is never gated for an admin. A caller who is
  // neither the owner nor an admin is judged himself, so the gate is never an existence oracle for
  // a private template: the checks below answer for one he may not see.
  // The gate's owner is judged again inside the write: a transfer that lands in between makes the
  // write throw OWNER_MOVED, and the create comes back through the gate under the new owner.
  const judgedOwner = (cur: TemplateDoc | null | undefined): string | null =>
    cur && (cur.owner === p.sub || isAdmin(p)) ? cur.owner : p.sub;
  // A new build of a system-wide template is charged to nobody, so it is not gated (§5.1, §6.2),
  // on either create route (POST /v1/templates on an existing id included). A system-wide template
  // is deployment-visible, so skipping is no existence oracle either. `stored` is the template as
  // read for this attempt; a promote or demote before the write throws GATE_MOVED there.
  const gate = async (owner: string | null, stored: TemplateDoc | null): Promise<void> => {
    if (
      stored?.systemWide === true ||
      owner === null ||
      memoryFor(pol, owner, deps.config.workerTokens === true)?.limitMib !== 0
    )
      return;
    // No stream is written for a refused create: one audit line, as a policy refusal on a new id.
    if (TEMPLATE_ID_RE.test(id))
      await auditBestEffort(deps, 'template_create_refused', id, {
        subject: p.sub,
        templateId: id,
        decision: 'template_create_refused',
        reason: 'templates_not_enabled',
      });
    // An admin refused because of the owner's allowance is told whose it is.
    throw new CpError(
      'templates_not_enabled',
      owner === p.sub
        ? "making templates isn't enabled for you on this deployment; ask an admin"
        : `making templates isn't enabled for ${owner} on this deployment; ask an admin to give them a memory allowance`,
    );
  };
  const current = existing ? await cat.get(id) : null;
  let stored = existing ? current : TEMPLATE_ID_RE.test(id) ? await cat.get(id) : null;
  let gateOwner = judgedOwner(current);
  await gate(gateOwner, stored);
  // No host could ever claim the build (#1142): refused here, after the create gate and before
  // anything is checked, queued or counted, so the answer says who can fix it. The configured hosts
  // decide (SH_TEMPLATE_HOSTS), not the reported ones: a host that hasn't reported yet, after a
  // restart say, may still claim it, and its queued build says so (waitingReason).
  if (!deps.config.templateHosts?.length)
    throw new CpError(
      'no_build_host',
      'this deployment has no host that builds templates, so a new template could never be built; ask your operator to add a template host',
    );
  // Replicas are the deployment's own builds: of a built-in or system-wide template, never a
  // personal one (a new id would be one). Judged again inside the write.
  if (replicas && !replicable(stored)) throw notReplicable();
  // Self-attestation: the subject a self-attested record counts for is the template's owner (the
  // gate record's `scope` and X1.self.scope's key alike). An admin adding a build to another
  // subject's template attests for that owner; an imported template (owner null) has none, so a
  // self-attested record is refused there (X1.trusted).
  const prior = existing && isAdmin(p) ? current : null;
  const attester = prior && prior.owner !== p.sub ? prior.owner : p.sub;
  // Who already self-attested this record (keyed by subject and sha256), from the catalog: a build
  // self-attested at create (selfAttested) names its record's sha256, and its template the owner it
  // counts for. A claim is made by an admitted self-attested create and held while its build is
  // queued, building, probing, built, registered, rejected or retired (a real use, or an admin's
  // decision). It is released when the build ends `failed`, which never admitted a template, so no
  // one holds a published record with a build that fails. A refused create claims nothing.
  const gateSelfSubmitters =
    gateSha && !pol.trustedGateRecords.includes(gateSha)
      ? [
          ...new Set(
            (await cat.list())
              .filter(
                (d) =>
                  d.owner !== null &&
                  d.builds.some(
                    (x) =>
                      x.selfAttested === true &&
                      x.request?.gateRecordSha256 === gateSha &&
                      !CLAIM_RELEASED.has(x.status),
                  ),
              )
              .map((d) => d.owner as string),
          ),
        ]
      : [];
  // The deployment's own registry host, written out, is the same image as one with no host at all,
  // and only the host-less form can be stored: the agent refuses to send a template record naming
  // its registry (`leak_refused`), so an admitted create would build and fail at the report. It is
  // dropped here, before the policy reads the image and before anything keeps it (#1141). The
  // spec's own copy too (M7.spec_image compares them, and the build host writes the spec's into
  // the template record), so the two forms are one create however the user writes them. The host
  // itself is kept for the policy: the pull still comes from that registry, so the keys written
  // for its name -- an allowlist entry, a repository list -- keep binding the image.
  const own = ownRegistryHashes(deps);
  const ownHost = typeof b.image === 'string' ? ownRegistryHostOf(b.image, own) : undefined;
  const image = typeof b.image === 'string' ? normalizeOwnRegistry(b.image, own) : '';
  const asked =
    typeof spec.image === 'string'
      ? { ...spec, image: normalizeOwnRegistry(spec.image, own) }
      : spec;
  const result = checkCreate(
    {
      id,
      image,
      spec: asked,
      ...(typeof b.profile === 'string' ? { profile: b.profile } : {}),
      ...(gateRecordBytes ? { gateRecordBytes } : {}),
      ...(attester ? { subject: attester } : {}),
      gateSelfSubmitters,
    },
    pol,
    {
      ...(deps.config.sandbox?.gateRecordSchema
        ? { gateRecordSchema: deps.config.sandbox.gateRecordSchema }
        : {}),
      ...(ownHost !== undefined ? { ownRegistryHost: ownHost } : {}),
      ownRegistryHashes: own,
    },
  );
  const stream = `template/${id}`;
  const checkBody = {
    policy: policyRecord,
    profile: result.profile,
    at: 'create',
    outcome: result.passed ? 'admitted' : 'refused',
    results: result.results as unknown as Record<string, unknown>[],
  };
  if (!result.passed) {
    // A refusal is recorded on its template's stream only when the template exists and the caller
    // may write its stream: its own, or (adding a build) any as an admin. A refusal on an id no
    // template holds writes one audit line instead (the capped audit stream), naming the subject,
    // the id and the failed rules: a provenance record would let any enrolled subject open
    // streams without bound, which no quota counts. A refusal on someone else's id is only
    // answered, so no subject grows another's stream; and an id the rule refuses has no stream
    // to record on.
    if (TEMPLATE_ID_RE.test(id)) {
      const cur = await cat.get(id);
      if (cur && (cur.owner === p.sub || (existing && isAdmin(p))))
        await prov.append({ stream, kind: 'check', subject: 'policy', body: checkBody });
      else if (!cur)
        await auditBestEffort(deps, 'template_create_refused', id, {
          subject: p.sub,
          templateId: id,
          decision: 'template_create_refused',
          reason: 'policy_refused',
          rules: result.results
            .filter((r) => !r.passed)
            .map((r) => r.rule)
            .join(','),
        });
    }
    const f = result.failed!;
    throw new CpError('policy_refused', f.message ?? f.rule, undefined, { rule: f.rule });
  }
  // A self-attested create never makes its template deployment-visible.
  const selfAttestedCreate =
    result.gateTrust === 'self' && pol.profiles[result.profile]?.selfAttest === true;
  if (selfAttestedCreate && b.visibility === 'deployment')
    throw new CpError(
      'self_attested',
      'a self-attested template is private until an admin trusts its gate record (trustedGateRecords)',
    );
  const now = seconds(deps);
  const built = normalizeSpec(asked);
  const want = reuseKey(image, built, result.profile, result.gateRecordSha256);
  // One slot per index asked; a create without replicas is one slot with no index.
  const indexes: (number | undefined)[] = replicas
    ? Array.from({ length: replicas.n }, (_, k) => k)
    : [undefined];
  // What the create answers, per slot in index order: the build reused, or the one queued.
  let answered: { k: number | undefined; build: TemplateBuild; reused: boolean }[] = [];
  // The quota is the template's owner's: an admin adding a build to another's template uses the
  // owner's buildsQueued, not its own. The owner's lock is held around the check and the write
  // (quotaLock); a new id another subject takes meanwhile is refused inside, before any quota is
  // read. The owner is read before the lock, and an admin's transfer (PUT …/owner) can move it in
  // between: the write sees another owner, writes nothing, and the step runs again under the new
  // owner's lock.
  let doc: TemplateDoc | undefined;
  for (let attempt = 1; !doc; attempt++) {
    const charged = (await cat.get(id))?.owner ?? p.sub;
    // The owner's quota: its admin-set override, else the deployment default (quotaFor).
    const quota = quotaFor(pol, charged);
    try {
      doc = await quotaLock(cat).run(charged, () =>
        cat.update(id, async (cur) => {
          if (existing && !cur) throw new CpError('template_not_found', 'no such template');
          if (cur && cur.owner !== p.sub && !(existing && isAdmin(p))) {
            // 404 for a private template, 409 for a visible one: never an existence oracle for
            // private.
            throw cur.visibility === 'private' && !isAdmin(p)
              ? new CpError('template_not_found', 'no such template')
              : new CpError('template_exists', `template '${id}' belongs to another subject`);
          }
          // The owner charged is the one read before the lock; a transfer meanwhile runs it again.
          if ((cur?.owner ?? p.sub) !== charged) throw OWNER_MOVED;
          // The gate judged the owner read before the write; a transfer since judges it again.
          if (judgedOwner(cur) !== gateOwner) throw OWNER_MOVED;
          // The create gate was judged on `stored`: skipped for a system-wide template. A promote
          // or demote meanwhile runs the admission again through the gate.
          if ((cur?.systemWide === true) !== (stored?.systemWide === true)) throw GATE_MOVED;
          // A self-attested build on a template others can see would reach them on its owner's own
          // gate (self-attestation): refused; the template must be private, or an admin trusts the
          // record.
          if (selfAttestedCreate && cur && cur.visibility === 'deployment')
            throw new CpError(
              'self_attested',
              `template '${id}' is deployment-visible: it must be private before a self-attested build is added`,
            );
          // The record was checked as attested for `attester`; the template's owner must still be
          // it (an admin's transfer meanwhile refuses the create, to be sent again).
          if (selfAttestedCreate && (cur ? cur.owner : p.sub) !== attester)
            throw new CpError(
              'self_attested',
              `template '${id}' changed owner during the create; send it again`,
            );
          if (replicas && !replicable(cur)) throw notReplicable();
          answered = [];
          // §3.2: the same inputs are the same build. One registered, or still on its way there,
          // is answered instead of a second build (two creates would otherwise queue two builds
          // that register under one manifest hash). A registered one counts only while a host
          // holds its snapshot (stillHeld). A replica's index is part of its inputs (plan 5, D2):
          // each index is reused or queued on its own, and never as a build without one.
          const pins = await pinsOf(deps, cur ? [cur] : []);
          const missing: { k: number | undefined; rebuilds: TemplateBuild | undefined }[] = [];
          for (const k of indexes) {
            const key = replicaKey(want, k);
            const hit = cur?.builds.find(
              (x) => REUSABLE.has(x.status) && buildReuseKey(x) === key && stillHeld(deps, x, pins),
            );
            if (hit) {
              answered.push({ k, build: hit, reused: true });
              continue;
            }
            // The registered build of the same inputs that was skipped because no fresh host holds
            // its snapshot: this build rebuilds it, and only such a rebuild may supersede it at
            // registration (host-handlers.ts, rule T.unique).
            const rebuilds = cur?.builds.find(
              (x) =>
                x.status === 'registered' && buildReuseKey(x) === key && !stillHeld(deps, x, pins),
            );
            missing.push({ k, rebuilds });
          }
          if (missing.length === 0) return cur!;
          const u = await usage(cat, charged);
          // A template takes a slot when it holds none yet: a new id, or one whose builds all
          // failed, were cancelled or were retired (usage does not count it). Checking only new
          // ids would let a subject bring such templates back past the quota.
          const holdsSlot = cur?.builds.some((x) => REUSABLE.has(x.status)) ?? false;
          if (!holdsSlot && u.templates >= quota.templates) {
            throw new CpError(
              'quota_exceeded',
              `at most ${quota.templates} templates per subject`,
              undefined,
              { quota: 'templates' },
            );
          }
          // A new id is one more document and stream for good: a create-then-cancel loop frees
          // its templates and buildsQueued slots, never this one. The owner's: its override's, else
          // the default's (quotaFor).
          if (!cur && u.owned >= quota.owned) {
            throw new CpError(
              'quota_exceeded',
              `at most ${quota.owned} template ids owned per subject, in any status`,
              undefined,
              { quota: 'owned' },
            );
          }
          if (u.buildsQueued + missing.length > quota.buildsQueued) {
            throw new CpError(
              'quota_exceeded',
              `at most ${quota.buildsQueued} builds queued per subject`,
              undefined,
              { quota: 'buildsQueued' },
            );
          }
          // A new replica's handle names a worker no build of the template has, and a new build's
          // none a replica has (plan 5, D2), so no replica shares a worker and each is its own
          // crash and drain unit. Drawn before anything is written: running out of draws writes
          // nothing.
          const taken = templateWorkers(id, cur, replicas === undefined);
          const handles = missing.map(() => workerOwnHandle(() => deps.newId(), id, taken));
          const claimHosts = replicas
            ? replicaHosts(
                deps,
                cur,
                replicas,
                missing.map((m) => m.k!),
                pins,
              )
            : undefined;
          if (gateRecordBytes) await prov.putBlob(gateRecordBytes);
          const queued: TemplateBuild[] = [];
          for (const [i, { k, rebuilds }] of missing.entries()) {
            const handle = handles[i]!;
            const created = await prov.append({
              stream,
              kind: 'create',
              subject: p.sub,
              body: {
                image,
                // A round trip through JSON: what the client sent, as the wire carries it (no
                // undefined), with the guest size under the key the build reads (normalizeSpec).
                spec: JSON.parse(JSON.stringify(built)) as Record<string, unknown>,
                profile: result.profile,
                handle,
                ...(k !== undefined ? { replica: k } : {}),
                ...(result.gateRecordSha256 ? { gate_record_sha256: result.gateRecordSha256 } : {}),
              },
            });
            if (result.gateRecordSha256) {
              await prov.append({
                stream,
                kind: 'gate',
                subject: p.sub,
                body: {
                  record_sha256: result.gateRecordSha256,
                  // `trusted`: in trustedGateRecords. `self` (self-attestation): trusted only for the
                  // template owner's templates, on a selfAttest profile, which `scope` names (the
                  // submitter, or the owner an admin added the build for). `client`: any other (a profile
                  // that does not require X1). The policy record in force names what the trust was at
                  // create, after any later change.
                  source:
                    result.gateTrust === 'trusted'
                      ? 'trusted'
                      : selfAttestedCreate
                        ? 'self'
                        : 'client',
                  ...(selfAttestedCreate ? { scope: attester } : {}),
                  policy: policyRecord,
                },
              });
            }
            await prov.append({ stream, kind: 'check', subject: 'policy', body: checkBody });
            const claimHost = k !== undefined ? claimHosts?.get(k) : undefined;
            const build: TemplateBuild = {
              buildId: handle,
              handle,
              status: 'queued',
              profile: result.profile,
              worker: '',
              spec: buildSpec(built),
              createdAt: now,
              queuedAtMs: deps.now(),
              provenance: created.digest,
              request: {
                image,
                spec: JSON.parse(JSON.stringify(built)) as Record<string, unknown>,
                ...(result.gateRecordSha256 ? { gateRecordSha256: result.gateRecordSha256 } : {}),
              },
              ...(selfAttestedCreate ? { selfAttested: true } : {}),
              // On a selfAttest profile, the record's trust is the policy's at each read, not at create.
              ...(result.gateRecordSha256 && pol.profiles[result.profile]?.selfAttest === true
                ? { selfAttestProfile: true }
                : {}),
              ...(result.gateFloor ? { gateFloor: result.gateFloor } : {}),
              ...(rebuilds ? { rebuildOf: rebuilds.handle ?? rebuilds.buildId } : {}),
              ...(k !== undefined ? { replica: k } : {}),
              ...(claimHost !== undefined ? { claimHost } : {}),
            };
            queued.push(build);
            answered.push({ k, build, reused: false });
          }
          answered.sort((x, y) => (x.k ?? 0) - (y.k ?? 0));
          const base: TemplateDoc = cur ?? {
            schema: TEMPLATE_DOC_SCHEMA,
            id,
            owner: p.sub,
            visibility: selfAttestedCreate
              ? 'private'
              : ((b.visibility as 'private' | 'deployment' | undefined) ?? 'deployment'),
            description: String(built.description ?? ''),
            tags: {},
            builds: [],
            createdAt: now,
          };
          return { ...base, builds: [...queued, ...base.builds] };
        }),
      );
    } catch (err) {
      if (err !== OWNER_MOVED) throw err;
      if (attempt >= 3)
        throw new CpError('internal_error', "the template's owner kept changing; retry the create");
      const again = TEMPLATE_ID_RE.test(id) ? await cat.get(id) : null;
      stored = again;
      gateOwner = judgedOwner(existing ? again : null);
      await gate(gateOwner, stored);
    }
  }
  for (const a of answered)
    await auditBestEffort(deps, a.reused ? 'template_build_reused' : 'template_build_queued', id, {
      subject: p.sub,
      decision: a.reused ? 'template_build_reused' : 'template_build_queued',
    });
  const entries = answered.map(({ k, build: x, reused }) => {
    const done = x.status === 'registered';
    return {
      ...(k !== undefined ? { replica: k, handle: x.handle ?? x.buildId } : {}),
      buildId: done ? x.buildId : null,
      build: `/v1/templates/${doc.id}/builds/${done ? x.buildId : (x.handle ?? x.buildId)}`,
      status: x.status,
      ...(reused ? { reused: true } : {}),
    };
  });
  const status = answered.every((a) => a.reused && a.build.status === 'registered') ? 200 : 202;
  if (!replicas) return { status, body: { templateId: doc.id, ...entries[0]! } };
  // A replica set's answer: every replica, in index order; the top-level fields are replica 0's.
  const { replica: _r, handle: _h, ...first } = entries[0]!;
  return { status, body: { templateId: doc.id, ...first, replicas: entries } };
}

/** A replica set's size bound (plan 5, D2). */
export const REPLICAS_MAX = 8;
export { REPLICA_HANDLE_TRIES };

/** A create's `replicas` (plan 5, D2): N builds of the inputs, optionally one host to build each on. */
export interface ReplicasAsk {
  n: number;
  hosts?: string[];
}

/** `replicas` as the body sent it: `n` 1 to REPLICAS_MAX; `hosts` n distinct configured template hosts. */
function replicasAsk(deps: CpDeps, v: unknown): ReplicasAsk {
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new CpError('invalid_request', 'replicas must be an object {n, hosts?}');
  const r = v as Record<string, unknown>;
  const n = r.n;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > REPLICAS_MAX)
    throw new CpError(
      'invalid_request',
      `replicas.n must be a whole number from 1 to ${REPLICAS_MAX}`,
    );
  if (r.hosts === undefined) return { n };
  const configured = new Set((deps.config.templateHosts ?? []).map((h) => h.id));
  const hosts = r.hosts;
  if (
    !Array.isArray(hosts) ||
    hosts.length !== n ||
    hosts.some((h) => typeof h !== 'string' || !configured.has(h)) ||
    new Set(hosts).size !== n
  )
    throw new CpError(
      'invalid_request',
      `replicas.hosts must name ${n} distinct template hosts of this deployment, one per replica`,
    );
  // A build host must be one that can build a replica (controller ruling, plan 5 Task 2): heard by
  // this process installing workers itself, so it names the snapshot by the handle, on the shared
  // filesystem. Heard at any time: one silent since is the claim's to hand over (D3), as limits
  // that change after the create are.
  for (const h of hosts as string[]) {
    const lim = deps.hosts?.get(h)?.limits;
    if (lim?.agentInstall !== true || lim.shared !== true)
      throw new CpError(
        'invalid_request',
        `replicas.hosts: host ${h} has not been heard installing workers itself (limits.agentInstall) on the shared filesystem (limits.shared)`,
      );
  }
  return { n, hosts: hosts as string[] };
}

/** A template replicas may be made for: built-in (no owner) or system-wide (plan 5, D2). */
const replicable = (d: TemplateDoc | null | undefined): boolean =>
  !!d && (d.owner === null || d.systemWide === true);

const notReplicable = () =>
  new CpError('invalid_request', 'replicas are for a built-in or system-wide template');

/**
 * The host each missing replica index is to be built on (plan 5, D2): the asked `hosts[k]`; else
 * the configured template hosts heard within HOST_SILENT_S that install workers themselves (`agentInstall`) and mount
 * the shared filesystem, fewest builds of the template first (a registered build where it is
 * pinned, one on its way where it is to be built), then by id, repeated in that order when fewer
 * than the indexes. None qualifying: no build host, and the claim's own rule decides (Task 2).
 */
function replicaHosts(
  deps: CpDeps,
  cur: TemplateDoc | null | undefined,
  ask: ReplicasAsk,
  ks: number[],
  pins: ReadonlyMap<string, string>,
): Map<number, string> {
  const out = new Map<number, string>();
  if (ask.hosts) {
    for (const k of ks) out.set(k, ask.hosts[k]!);
    return out;
  }
  const owns = new Map<string, number>();
  for (const x of cur?.builds ?? []) {
    const host =
      x.status === 'registered'
        ? pins.get(x.buildId)
        : REUSABLE.has(x.status)
          ? (x.claim?.host ?? x.claimHost)
          : undefined;
    if (host !== undefined) owns.set(host, (owns.get(host) ?? 0) + 1);
  }
  const configured = new Set((deps.config.templateHosts ?? []).map((h) => h.id));
  // Fresh as the claim judges a replica's host (D3): heard within HOST_SILENT_S.
  const nowS = seconds(deps);
  const order = (deps.hosts?.all() ?? [])
    .filter(
      ([h, st]) =>
        nowS - st.at <= HOST_SILENT_S &&
        configured.has(h) &&
        st.limits.agentInstall &&
        st.limits.shared === true,
    )
    .map(([h]) => h)
    .sort((a, b) => (owns.get(a) ?? 0) - (owns.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
  if (order.length === 0) return out;
  ks.forEach((k, i) => out.set(k, order[i % order.length]!));
  return out;
}

/**
 * The registered builds of `b`'s replica set in `doc`, by replica index (plan 5, D2): the builds
 * with a replica index whose inputs, the index aside, are `b`'s. [b] for a build with no index.
 */
export function replicaSet(doc: TemplateDoc, b: TemplateBuild): TemplateBuild[] {
  if (b.replica === undefined) return [b];
  const inputs = inputsKey(b);
  if (inputs === undefined) return [b];
  return doc.builds
    .filter((x) => x.status === 'registered' && x.replica !== undefined && inputsKey(x) === inputs)
    .sort((x, y) => x.replica! - y.replica!);
}

/** The statuses a build is reused from: registered, or on its way there (§3.2). */
const REUSABLE = new Set<TemplateBuild['status']>([
  'queued',
  'building',
  'probing',
  'built',
  'registered',
]);

/**
 * Whether a registered build's snapshot still exists somewhere (lifecycle spec §4, Reuse): on a
 * deployment with host agents, when fresh hosts report (freshHosts: the hosts placement and a
 * sandbox create read, so a host silent past HOST_STALE_S does not count), one of them must hold
 * it, or a create would be answered with a build no sandbox can be created on (its snapshot removed
 * from every host). When no fresh host reports at all (right after a restart, or the only host
 * silent), holding is unknown and the build is reused as before. A build on its way has no snapshot
 * yet and is reused as before. A create admitted because fresh hosts hold nothing of it is its
 * rebuild (rebuildOf), which may supersede it at registration (host-handlers.ts, rule T.unique).
 * Held as placement judges it (heldFresh): by the build's pin (`pins`, pinsOf) when it has one, so a
 * copy on another host does not keep a build reused that placement would never start.
 */
function stillHeld(deps: CpDeps, x: TemplateBuild, pins: ReadonlyMap<string, string>): boolean {
  if (x.status !== 'registered' || !deps.hosts) return true;
  // No fresh host reports at all (a control-plane restart, the only host silent): whether the
  // snapshot is held is unknown, so the build is reused as before. Only hosts that report and
  // hold nothing of it say it is gone.
  if (freshHosts(deps).length === 0) return true;
  return heldFresh(deps, x.buildId, pins.get(x.buildId));
}

/** What a build keeps of its spec: the fields a client reads back (§4). */
function buildSpec(spec: Record<string, unknown>): TemplateBuild['spec'] {
  const n = (v: unknown) => (typeof v === 'number' ? v : undefined);
  const guest = n(spec.guest_ram_mb); // normalizeSpec has put the alias guest_mb here
  return {
    ...(guest !== undefined ? { guest_mb: guest } : {}),
    ...(n(spec.vcpus) !== undefined ? { vcpus: n(spec.vcpus) } : {}),
    ...(n(spec.workspace_mb) !== undefined ? { workspace_mb: n(spec.workspace_mb) } : {}),
    ...(typeof spec.seed === 'string' ? { seed: spec.seed } : {}),
    tools: Array.isArray(spec.tools) ? (spec.tools as string[]) : [],
  };
}

/**
 * A change's records (§7.1), appended inside the catalog's write, as create does: the write
 * happens only after they are on the chain, so a change is never stored without its record. Every
 * body is checked as canonical JSON before the first append, so a body the chain refuses refuses
 * the change and writes nothing. A failed write after the appends leaves records of a change not
 * stored, which a reader sees against the catalog; never the reverse. Returns their digests.
 */
async function appendRecords(prov: ProvenanceStore, inputs: AppendInput[]): Promise<string[]> {
  for (const x of inputs) canonicalJson(x.body);
  const digests: string[] = [];
  for (const x of inputs) digests.push((await prov.append(x)).digest);
  return digests;
}

/** The statuses an owner may cancel (§5.1): not yet built. */
const CANCELLABLE = new Set<TemplateBuild['status']>(['queued', 'building', 'probing']);

/**
 * Cancel (§5.1): the owner (or an admin) withdraws a build not yet built; it becomes `failed`
 * with step `cancelled`, and a `build` record says who cancelled it. A failed build takes no
 * further report from a build host, so it never registers.
 */
async function cancelBuild(ctx: RequestCtx, deps: CpDeps) {
  const { p, cat, prov, d0, own } = await ownTemplate(ctx, deps, 'cancels its builds');
  const ref = ctx.params.build ?? '';
  let cancelled: TemplateBuild | undefined;
  await cat.update(d0.id, async (c) => {
    const cur = own(c);
    const x = buildByRef(cur.builds, ref);
    if (!x) throw new CpError('template_not_found', 'no such build of this template');
    if (!CANCELLABLE.has(x.status))
      throw new CpError(
        'invalid_request',
        `the build is ${x.status}; only a queued, building or probing build is cancelled`,
      );
    cancelled = {
      ...x,
      status: 'failed',
      reason: { message: `cancelled by ${p.sub}`, step: 'cancelled' },
    };
    await appendRecords(prov, [
      {
        stream: `template/${d0.id}`,
        kind: 'build',
        subject: p.sub,
        body: { handle: cancelled.handle ?? cancelled.buildId, outcome: 'cancelled' },
      },
    ]);
    return { ...cur, builds: cur.builds.map((y) => (y === x ? cancelled! : y)) };
  });
  await auditBestEffort(deps, 'template_build_cancelled', d0.id, {
    subject: p.sub,
    decision: 'template_build_cancelled',
  });
  return {
    status: 200,
    body: { templateId: d0.id, build: cancelled!.handle ?? cancelled!.buildId, status: 'failed' },
  };
}

/**
 * Per host: its limits, its use (the workers placement counts on it: placed, running, draining) and
 * its disk (§4, §6.2), as its agent last reported them, and, from an agent that reports it, its
 * memory: the figures, the effective floor, the use and headroom placement counts, and the brake
 * (pressure or a stale inventory) that stops new starts; from an agent that reports them, its start
 * limit, measured start time and start line, and its idle grace with the builds in it (§6.5, apart
 * from `used`). Empty when no host has reported, never meaning "no limit"; a host silent for over
 * HOST_STALE_S is left out, as placement leaves it out.
 */
function hostsBlock(deps: CpDeps, f: ReadinessFacts) {
  const used = f.placement?.used ?? new Map<string, number>();
  const graced = new Map<string, number>();
  for (const g of f.placement?.graced.values() ?? [])
    graced.set(g.host, (graced.get(g.host) ?? 0) + 1);
  return freshHosts(deps).map(([id, h]) => {
    const q = f.queue?.byHost.get(id);
    const start = h.start
      ? {
          concurrency: h.start.concurrency,
          seconds: h.start.seconds ?? null,
          starting: q?.starting ?? null,
          queued: q?.queued ?? null,
        }
      : undefined;
    const m = h.memory;
    const u = f.placement?.memory.get(id);
    const memory =
      m && m.totalMib !== undefined && u
        ? {
            totalMib: m.totalMib,
            availableMib: m.availableMib!,
            floorMib: m.floorMib!,
            usedMib: u.usedMib,
            headroomMib: u.headroomMib,
            pressureFull10: m.pressureFull10 ?? null,
            pressureLimit: m.pressureLimit ?? null,
            brake: u.brake,
            runningWorkers: (m.running ?? []).length,
            memfileMismatch: [...(m.memfileMismatch ?? [])].sort(),
            reportedAt: h.at,
          }
        : undefined;
    return {
      id,
      // The moca commit this host's agent IS (from its inventory; absent from an older
      // agent), so a control plane / backend version skew shows in `mocactl sbx hosts`.
      ...(h.version ? { version: h.version } : {}),
      active: { limit: h.limits.activeLimit, used: used.get(id) ?? 0 },
      idleLimitSeconds: h.limits.idleLimitSeconds,
      // An admin narrowed this host's limits (#1210): the values above are the narrowed ones;
      // GET /v1/hosts shows what the host reported beside them.
      ...(deps.hosts?.narrowing(id) ? { narrowed: true } : {}),
      disk: { freeGb: h.limits.diskFreeGb, floorGb: h.limits.diskFloorGb },
      ...(memory ? { memory } : {}),
      ...(start ? { start } : {}),
      // Its idle grace and the builds in it now, only from an agent that sets one.
      ...(h.idleGraceSeconds
        ? { idleGraceSeconds: h.idleGraceSeconds, graced: graced.get(id) ?? 0 }
        : {}),
    };
  });
}

/**
 * The builds `subject` holds a live lease on (§6.3) that its `active` quota bounds: those of a
 * personal template whose owner has no memory allowance rule (self-serve templates §5.2). A lease
 * on a build its owner's allowance is charged with, or on a declared template's (charged to nobody,
 * checked against no quota), takes no `active` slot, so every lease is bounded by one rule at most.
 */
const leasedBy = (
  docs: TemplateDoc[],
  subject: string,
  nowS: number,
  pol: Policy,
  autoInstall: boolean,
): TemplateBuild[] =>
  docs
    .filter((d) => isPersonal(d) && memoryFor(pol, d.owner!, autoInstall) === null)
    .flatMap((d) => d.builds)
    // Only a registered build's lease counts: a retire or a reject drops its leases, and none is
    // written after (takeLeaseLocked), but a lease on an ended build never holds a quota slot.
    .filter(
      (x) => x.status === 'registered' && liveLeases(x, nowS).some((l) => l.subject === subject),
    );

/**
 * Activate (§6.3): take or renew this subject's lease on a registered build, by `tag` (default
 * `default`) or `build` (its handle or build id), `leaseSeconds` long (default the largest idle limit of the hosts that hold it as
 * placement judges it, heldBy: its pin's alone when pinned; clamped to 60-86400, else 3600; at most a day per grant, renewals unlimited). Refused with template_unavailable when no
 * registered build or no host holds it, no_active_slot (Retry-After) when every holder is full,
 * quota_exceeded over the subject's active quota; on a refusal no lease is kept.
 */
async function activate(ctx: RequestCtx, deps: CpDeps) {
  const p = requireEnrolled(ctx, deps);
  writable(deps);
  const d0 = await visibleTemplate(deps, p, ctx.params.id ?? '');
  const b = asRecord(ctx.body);
  // `build` is the build's handle or its build id (buildByRef), as on every route that names a build.
  const target =
    typeof b.build === 'string'
      ? (buildByRef(d0.builds, b.build) ?? null)
      : resolveBuild(d0, { tag: typeof b.tag === 'string' ? b.tag : 'default' });
  if (target?.status === 'retired')
    throw new CpError('template_retired', `template '${d0.id}' build ${target.buildId} is retired`);
  if (!target || target.status !== 'registered') {
    throw new CpError(
      'template_unavailable',
      'no registered build of this template under that reference',
      undefined,
      { readiness: 'unavailable' },
    );
  }
  // Its worker being migrated (plan 5 D8): 503 migrating first, an imported build's included.
  const migrating = migrationRefusal(deps, {
    template: d0.id,
    worker: target.worker,
    buildId: target.buildId,
  });
  if (migrating) throw migrating;
  if (!hostManaged(target)) throw deploymentRun(d0.id);
  // A build orphaned on a lost host takes no lease: it would point placement at the lost pin
  // (orphanRefusal, host failover §6.4). Not a hot path: the record is read whatever presence says.
  const lost = await orphanRefusal(deps, d0.id, target.buildId, true);
  if (lost) throw lost;
  const r = await takeLease(deps, p, d0, target, b.leaseSeconds, 'owner');
  return {
    status: 200,
    body: {
      templateId: d0.id,
      buildId: target.buildId,
      leaseUntil: r.until,
      host: r.host,
      // Kept while room is made for it (self-serve templates §7.1): a queued start.
      ...(r.queued ? { readiness: 'activating', queued: true } : {}),
    },
  };
}

/**
 * The refusal of a lease on a build no host can hold (activation.ts hostManaged): one imported from
 * SH_SANDBOX_TEMPLATES, whose worker the deployment runs. It needs no activation: a sandbox is
 * created on it whenever its worker is attached, as on a deployment without host agents.
 */
const deploymentRun = (id: string) =>
  new CpError(
    'invalid_request',
    `template '${id}' is run by the deployment (SH_SANDBOX_TEMPLATES); it takes no activation lease`,
  );

/**
 * The per-template use lock, keyed by template id: a sandbox create's last status read and its
 * store write (createUnlessEnded) against a retire's or a reject's in-use check and catalog write
 * (retireBuilds), on that template only, so creates on different templates never wait on each
 * other. A retire or reject takes it inside the activation lock, always in that order (activation,
 * then template); a create takes only this one, and holds no other lock while it does, so no cycle.
 * Process-local, as the activation lock is.
 */
const TEMPLATE_USE_LOCKS = new WeakMap<TemplateCatalog, SubjectQueue>();
export function templateUseLock(cat: TemplateCatalog): SubjectQueue {
  let q = TEMPLATE_USE_LOCKS.get(cat);
  if (!q) TEMPLATE_USE_LOCKS.set(cat, (q = new SubjectQueue()));
  return q;
}

/**
 * Takes or renews `p`'s lease on `target` (§6.3) and records it, or refuses with no lease kept:
 * template_unavailable, no_active_slot (Retry-After), quota_exceeded. Shared by activate and by
 * activation on first use (§6.4); `reason` is the record's (§7.1). Runs under activationLock.
 */
async function takeLease(
  deps: CpDeps,
  p: TokenClaims,
  d0: TemplateDoc,
  target: TemplateBuild,
  leaseSeconds: unknown,
  reason: 'owner' | 'first_use',
): Promise<{ until: number; host: string | null; queued?: true }> {
  if (!hostManaged(target)) throw deploymentRun(d0.id);
  // Every lease -- the activate route's, and the one a sandbox or session create takes on first use
  // (requireActive) -- so maintenance stops a build being started on a host by any path.
  await refuseInMaintenance(deps, 'no activation is taken');
  const { cat } = writable(deps);
  return activationLock(cat).run('activation', () =>
    takeLeaseLocked(deps, p, d0, target, leaseSeconds, reason),
  );
}

/** takeLease's body: run only under activationLock. */
async function takeLeaseLocked(
  deps: CpDeps,
  p: TokenClaims,
  d0: TemplateDoc,
  target: TemplateBuild,
  leaseSeconds: unknown,
  reason: 'owner' | 'first_use',
): Promise<{ until: number; host: string | null; queued?: true }> {
  const { cat, policy, prov } = writable(deps);
  const nowS = seconds(deps);
  const DAY = 86_400;
  const hosts = hostViewsOf(deps);
  // An explicit leaseSeconds is the client's, range-checked. The default is the largest idle limit
  // of the hosts that hold this build as placement judges it (heldBy: its pin alone when it has
  // one, so not a host holding a copy it is never placed on; any holder when unpinned), 3600 when
  // none reports one, clamped into the range: a host's SBX_IDLE_LIMIT_S outside it never refuses a
  // request that named no lease. Set below, once the pins are read.
  let want: number | undefined;
  if (leaseSeconds !== undefined && leaseSeconds !== null) {
    if (
      typeof leaseSeconds !== 'number' ||
      !Number.isSafeInteger(leaseSeconds) ||
      leaseSeconds < 60 ||
      leaseSeconds > DAY
    ) {
      throw new CpError('invalid_request', 'leaseSeconds must be 60-86400 (renew to hold longer)');
    }
    want = leaseSeconds;
  }
  const { policy: pol } = await policy.current();
  const docs = await cat.list();
  // Placement's pins, read once: the default lease's holders, and both placements below (the trial
  // adds a lease, which moves no owner).
  const pins = await pinsOf(deps, docs);
  if (want === undefined) {
    const idle = heldBy(hosts, target.buildId, pins.get(target.buildId)).map(
      (h) => deps.hosts!.get(h.id)!.limits.idleLimitSeconds,
    );
    want = Math.min(DAY, Math.max(60, Math.max(0, ...idle) || 3600));
  }
  const leaseS = want;
  // `target` was resolved before the lock; a retire, and an admin's reject after the fact, take the
  // lock too, so this read is current. A build retired or rejected since is refused here (retired:
  // template_retired; rejected, as any build no longer registered: template_unavailable), so no
  // lease (none counting against the quota) is written onto it.
  const mineNow = docs.find((d) => d.id === d0.id);
  const fresh = mineNow ? buildById(mineNow.builds, target.buildId) : undefined;
  if (fresh?.status === 'retired')
    throw new CpError('template_retired', `template '${d0.id}' build ${target.buildId} is retired`);
  if (fresh?.status !== 'registered')
    throw new CpError('template_unavailable', 'this build is no longer registered', undefined, {
      readiness: 'unavailable',
    });
  // A graced worker gives its slot up to this lease (it is not `placed`, so never "displaced"
  // below); the workers with a live sandbox drain, keep their slot, and are never graced. Also what
  // the memory allowance counts as charged (chargeable, alreadyCharged).
  const busy = await busyWorkers(deps, nowS);
  const autoInstall = deps.config.workerTokens === true;
  // One rule per lease (self-serve templates §5.2): the owner's memory allowance when the owner's
  // effective quota has one (the 0 it reads as with auto-install on included), else the caller's
  // `active`, as before. A declared template (no owner) is charged to nobody and checks neither.
  const owner = isPersonal(mineNow!) ? mineNow!.owner : null;
  const allowance = owner ? memoryFor(pol, owner, autoInstall) : null;
  if (owner && allowance) {
    // A lease on a build already charged adds nothing: never refused, even over the allowance.
    if (!alreadyCharged(fresh, docs, owner, nowS, hosts, busy)) {
      const heldBy = chargedTo(docs, owner, nowS, hosts, busy);
      const used = heldBy.reduce((n, x) => n + x.costMib, 0);
      const cost = costMib(fresh);
      if (used + cost > allowance.limitMib) {
        // usedMib is the whole figure; heldBy names only the owner's templates the caller can see
        // (canSee, as the catalog reads answer), so a refusal never discloses a private template.
        const trusted = new Set(pol.trustedGateRecords);
        const byId = new Map(docs.map((d) => [d.id, d]));
        const shown =
          owner === p.sub
            ? heldBy
            : heldBy.filter((x) => canSee(byId.get(x.template)!, p, trusted));
        throw new CpError(
          'quota_exceeded',
          // A build over the whole allowance would fit at nothing held: say that, not "is full".
          owner === p.sub
            ? cost > allowance.limitMib
              ? `this build takes ${cost} MiB, more than your whole memory allowance (${allowance.limitMib} MiB)`
              : `your memory allowance (${allowance.limitMib} MiB) is full: this build takes ${cost} MiB, and your active templates hold ${used} MiB`
            : cost > allowance.limitMib
              ? `this build takes ${cost} MiB, more than ${owner}'s whole memory allowance (${allowance.limitMib} MiB)`
              : `the owner's memory allowance is full (${owner}: this build takes ${cost} MiB, and their active templates hold ${used} of ${allowance.limitMib} MiB)`,
          undefined,
          {
            quota: 'memory',
            owner,
            limitMib: allowance.limitMib,
            usedMib: used,
            costMib: cost,
            heldBy: shown,
          },
        );
      }
    }
  } else if (owner) {
    // A renewal does not count against itself.
    const held = leasedBy(docs, p.sub, nowS, pol, autoInstall).filter(
      (x) => x.buildId !== target.buildId,
    );
    const activeLimit = quotaFor(pol, p.sub).active;
    if (held.length >= activeLimit) {
      throw new CpError(
        'quota_exceeded',
        `at most ${activeLimit} active templates per subject`,
        undefined,
        { quota: 'active' },
      );
    }
  }
  const withLease = (x: TemplateBuild, record?: string): TemplateBuild => {
    const others = (x.leases ?? []).filter((l) => l.subject !== p.sub && l.until > nowS);
    const mine = (x.leases ?? []).find((l) => l.subject === p.sub && l.until > nowS);
    return {
      ...x,
      leases: [
        ...others,
        {
          subject: p.sub,
          until: nowS + leaseS,
          since: mine?.since ?? nowS,
          ...(record ? { record } : {}),
        },
      ],
    };
  };
  // Would it be placed? Judge with this lease added, before keeping it.
  const trial = docs.map((d) =>
    d.id !== d0.id ? d : { ...d, builds: d.builds.map((x) => (x === fresh ? withLease(x) : x)) },
  );
  // Both judged on the same pins (read above).
  const pl = place(trial, hosts, nowS, busy, pins);
  // A held build is never evicted to make room (§6.3): placement breaks a tie of equal `since` (whole
  // seconds) by buildId, so a lease taken in the same second as a placed one could otherwise sort
  // ahead of it and push it off its host. Such a lease waits, as one that does not fit.
  const before = place(docs, hosts, nowS, busy, pins);
  // A system-wide lease (self-serve templates §7.1) takes a placed personal build's place, which
  // only a personal build not started yet can lose (a running one is sticky), and is kept when it
  // doesn't fit while preemption can make room for it. A personal lease never displaces anything.
  const systemWide = !isPersonal(mineNow!);
  const personalIds = new Set(
    docs.filter(isPersonal).flatMap((d) => d.builds.map((x) => x.buildId)),
  );
  const displaced = [...before.placed.keys()].find(
    (x) => x !== target.buildId && !pl.placed.has(x) && !(systemWide && personalIds.has(x)),
  );
  const displaces = displaced !== undefined;
  // Displacing, the refusal's reason is the displaced build's: what would push it off.
  const why =
    displaced !== undefined ? pl.unplaced.get(displaced) : pl.unplaced.get(target.buildId);
  if (hosts.length > 0 && why === 'not_held') {
    // Registered since its builder's last inventory: the host lists the snapshot at its next one
    // (every wanted-state run, 15 s), so it is a wait, not a refusal, and `activate --wait` retries
    // it. No lease is kept. Bounded by HOST_STALE_S from the registration: a snapshot still not
    // listed by then is refused as below.
    // The host it is pinned to (pinsOf: its owner, else its builder) is the one to list it.
    const pin = pins.get(target.buildId) ?? fresh?.claim?.host;
    const builder = pin !== undefined ? hosts.find((h) => h.id === pin) : undefined;
    if (
      !displaces &&
      builder !== undefined &&
      fresh?.builtAt !== undefined &&
      builder.at !== undefined &&
      builder.at <= fresh.builtAt &&
      nowS - fresh.builtAt < HOST_STALE_S
    ) {
      throw new CpError(
        'no_active_slot',
        `its host has not listed this build's snapshot yet: it does at its next inventory`,
        undefined,
        { readiness: 'unavailable', reason: 'not_held' },
        NOT_LISTED_RETRY_S,
      );
    }
    throw new CpError('template_unavailable', "no host holds this build's snapshot", undefined, {
      readiness: 'unavailable',
    });
  }
  // Every holder reports this build's memory file wrong: no wait clears it, a rebuild does.
  if (!displaces && why === 'memfile_mismatch') {
    throw new CpError('template_unavailable', MEMFILE_MISMATCH_MESSAGE, undefined, {
      readiness: 'unavailable',
      reason: 'memfile_mismatch',
    });
  }
  // Every host holding an unpinned build is draining (host failover §6.5): no lease's end frees a
  // slot for it, and no room is made on a draining host; an undrain places it.
  if (!displaces && why === 'holders_draining') {
    throw new CpError(
      'no_active_slot',
      'every host holding this build is draining for maintenance: it is placed again once an operator undrains one',
      undefined,
      { readiness: 'unavailable', reason: 'holders_draining' },
      60,
    );
  }
  // Kept while room is made: a system-wide build that doesn't fit, which stopping idle personal
  // workers on its holders would let fit (planPreemption's `waiting`). Placed later, by itself.
  let queued = false;
  if (systemWide && !displaces && (why === 'no_slot' || why === 'memory')) {
    planPreemption(trial, hosts, pl, nowS, deps.hosts!.preemptInputs(nowS), pins);
    queued = pl.waiting.has(target.buildId);
  }
  if (!queued && (why === 'no_slot' || why === 'memory' || displaces)) {
    // Retry-After: the soonest a slot (or the memory) on one of this build's holders can free, that
    // is the soonest another build placed on one of them loses its last live lease. Other hosts'
    // builds, other subjects' leases on a build that stays leased, and a build kept active (plan 5
    // D5: no lease ends it) free nothing here. 60 s when no leased build holds those slots
    // (draining workers, whose end no lease tells, and kept builds).
    // Held as placement judges it: by the build's pin, when it has one (heldBy).
    const holders = new Set(
      heldBy(hosts, target.buildId, pins.get(target.buildId)).map((h) => h.id),
    );
    const free = Math.min(
      ...trial
        .flatMap((d) => {
          const kept = keptActive(d);
          return d.builds.filter((x) => !kept.has(x.buildId));
        })
        .filter((x) => x.buildId !== target.buildId && holders.has(pl.placed.get(x.buildId) ?? ''))
        .map((x) => Math.max(...liveLeases(x, nowS).map((l) => l.until)) - nowS),
    );
    // A memory refusal says so; one at the active limit answers exactly as before, except that a
    // limit of 0 on every holder (SBX_ACTIVE_LIMIT unset) is named: no wait clears it.
    const zero = hosts.every((h) => !holders.has(h.id) || h.activeLimit === 0);
    throw new CpError(
      'no_active_slot',
      why === 'memory'
        ? 'no host holding this build has the memory for its worker now (memory-aware placement)'
        : zero
          ? 'every host holding this build has an active limit of 0 (SBX_ACTIVE_LIMIT unset in its host-agent.env), so it runs no template worker: an operator sets it'
          : 'every host holding this build is at its active limit with leased builds or builds kept active',
      undefined,
      why === 'memory'
        ? { readiness: 'unavailable', reason: 'memory' }
        : { readiness: 'unavailable' },
      Number.isFinite(free) ? Math.max(1, free) : 60,
    );
  }
  // The record first, so the lease can name it (a sandbox under this lease cites it, §7.1), and no
  // lease is ever stored without its record.
  const host = pl.placed.get(target.buildId) ?? null;
  const rec = await prov.append({
    stream: `template/${d0.id}`,
    kind: 'activate',
    subject: p.sub,
    body: {
      buildId: target.buildId,
      leaseSeconds: leaseS,
      until: nowS + leaseS,
      ...(host ? { host } : {}),
      ...(reason === 'first_use' ? { reason } : {}),
    },
  });
  // Onto the one build the id names now (buildById), never a superseded twin that keeps it.
  await cat.update(d0.id, async (cur) => {
    const into = buildById(cur!.builds, target.buildId);
    return {
      ...cur!,
      builds: cur!.builds.map((x) => (x === into ? withLease(x, rec.digest) : x)),
    };
  });
  return { until: nowS + leaseS, host, ...(queued ? { queued: true as const } : {}) };
}

/**
 * Deactivate (§6.3): drop this subject's leases on the template's builds (with `all: true`, an
 * admin's or the template's owner's, everyone's; anyone else's `all: true` is forbidden); a build
 * stays wanted while another subject's lease stands. A drop is
 * a `deactivate` record; one that drops nothing writes none. When none is left, the time is kept
 * as the build's lastLeaseEnd, from which a host's idle grace runs (§6.5). `stopNow: true` skips
 * that grace: a build left with no lease is stopped at the next wanted answer (forced cold), and
 * the `deactivate` record says `stopNow: true`.
 */
async function deactivate(ctx: RequestCtx, deps: CpDeps) {
  const p = requireEnrolled(ctx, deps);
  const { cat, prov } = writable(deps);
  const d0 = await visibleTemplate(deps, p, ctx.params.id ?? '');
  const b = asRecord(ctx.body);
  if (b.stopNow !== undefined && typeof b.stopNow !== 'boolean')
    throw new CpError('invalid_request', 'stopNow must be a boolean');
  const stopNow = b.stopNow === true;
  if (b.all !== undefined && typeof b.all !== 'boolean')
    throw new CpError('invalid_request', 'all must be a boolean');
  const all = b.all === true;
  const nowS = seconds(deps);
  let dropped = 0;
  // Builds whose idle grace this stopNow ends: unleased, with a lease end it had not covered yet.
  let ended = 0;
  await cat.update(d0.id, async (cur) => {
    // Everyone's leases: an admin's release, or the owner's on their own template, whose memory
    // allowance other users' leases hold (self-serve templates §5.2). The owner is read here, in
    // the write, so a transfer since the read above is judged as it now stands. The record names
    // the caller.
    if (all && !isAdmin(p) && cur!.owner !== p.sub)
      throw new CpError('forbidden', "only the template's owner or an admin releases every lease");
    return {
      ...cur!,
      builds: cur!.builds.map((x) => {
        const live = (x.leases ?? []).filter((l) => l.until > nowS);
        const keep = live.filter((l) => !(all || l.subject === p.sub));
        dropped += live.length - keep.length;
        // The end of its last lease: now when this drop leaves none, else what the expired leases
        // this write clears said (lastLeaseEnd reads them before they go).
        const prior = lastLeaseEnd(x, nowS);
        const end = keep.length === 0 && live.length > 0 ? nowS : prior;
        const out: TemplateBuild = {
          ...x,
          leases: keep,
          ...(end !== undefined ? { lastLeaseEnd: end } : {}),
        };
        if (stopNow && keep.length === 0 && x.status === 'registered' && end !== undefined) {
          if (x.stopNowAt === undefined || end > x.stopNowAt) ended += 1;
          out.stopNowAt = nowS;
        }
        return out;
      }),
    };
  });
  if (dropped > 0 || ended > 0) {
    await prov.append({
      stream: `template/${d0.id}`,
      kind: 'deactivate',
      subject: p.sub,
      body: { leases: dropped, all, ...(stopNow ? { stopNow: true } : {}) },
    });
  }
  return { status: 200, body: { templateId: d0.id, released: dropped } };
}

/**
 * Why each build is in use now (§5.1): a live sandbox runs on it, or an active Moca Pi session is
 * pinned to it (its next turn needs the build's worker). A retire is refused while any
 * build it names is in use, so it never cuts off running work. A sandbox names the build it
 * resolved to (`buildId`), so it counts for that build only: two builds of one template from one
 * image can share a worker id, and a sandbox on one must not block retiring the other. A record
 * from before builds were traced (no `buildId`) counts for every build on its worker. A session
 * counts through the index of the sessions pinned to each build (hasActiveSessionOnBuild); a
 * deployment whose index has no such check counts sandboxes only.
 */
async function buildsInUse(
  deps: CpDeps,
  builds: TemplateBuild[],
  nowS: number,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (deps.sandboxes) {
    const busyBuilds = new Set<string>();
    const legacyWorkers = new Set<string>();
    for (const r of await deps.sandboxes.listAll(nowS)) {
      if (!isLive(r, nowS)) continue;
      if (r.buildId) busyBuilds.add(r.buildId);
      else legacyWorkers.add(r.worker);
    }
    for (const x of builds) {
      if (busyBuilds.has(x.buildId) || (x.worker !== '' && legacyWorkers.has(x.worker)))
        out.set(x.buildId, 'still serves a live sandbox');
    }
  }
  if (typeof deps.index?.hasActiveSessionOnBuild === 'function') {
    for (const x of builds) {
      if (out.has(x.buildId) || !x.buildId) continue;
      // An `imported:` pin selects no worker (exchange.ts sends only a manifest-hash build id), so
      // once that build's worker is migrated (done and acknowledged) a session still pinned to it
      // (one whose key the migration did not move) holds nothing there (plan 5 Task 12 review S2).
      if (x.buildId.startsWith('imported:') && migratedAway(deps, x.buildId)) continue;
      if (await deps.index.hasActiveSessionOnBuild(x.buildId))
        out.set(x.buildId, 'is pinned by an active session');
    }
  }
  return out;
}

/** Whether a declared build's worker was migrated away: a migration from it is done and acked. */
const migratedAway = (deps: CpDeps, buildId: string): boolean =>
  (deps.migrations?.all() ?? []).some(
    (m) => m.from.buildId === buildId && m.state === 'done' && m.acked === m.attempt,
  );

/**
 * Refuses (`409 build_in_use`) to end a build a declared worker's migration still works on (host
 * failover plan 5, Task 12; D9 step 7 is the point of no return, D10): its old build until the
 * migration is `done` and the agent acknowledged it (an undo is possible until then, and the agent
 * may still be rolling its files forward), reason `migration_open`; or that has a failed or undone
 * migration, whose sandboxes are back on the old worker, reason `migration_not_done`; and a target
 * while a migration into it (or its undo) is open or awaits its acknowledgement, `migration_open`.
 */
function migrationHold(deps: CpDeps, b: TemplateBuild): void {
  for (const m of deps.migrations?.all() ?? []) {
    const unacked = (m.state === 'done' || m.state === 'undone') && m.acked !== m.attempt;
    if (m.from.buildId === b.buildId) {
      if (m.state === 'done' && !unacked) continue;
      const open = isOpen(m) || unacked;
      throw new CpError(
        'build_in_use',
        open
          ? `build ${b.buildId}'s worker ${m.worker} is being migrated (${m.state}${unacked ? ', not yet acknowledged by its host' : ''}): finish it, then retire`
          : `build ${b.buildId}'s worker ${m.worker}'s migration is ${m.state}: migrate it again (POST /v1/admin/migrations), then retire`,
        undefined,
        { reason: open ? 'migration_open' : 'migration_not_done' },
      );
    }
    if (m.to.buildId === b.buildId && (isOpen(m) || unacked))
      throw new CpError(
        'build_in_use',
        `build ${b.buildId} is the target of ${m.worker}'s migration (${m.state}): finish it, then retire`,
        undefined,
        { reason: 'migration_open' },
      );
  }
}

/** One build a retire answered for (openapi RetiredBuild). */
interface RetiredBuild {
  build: string;
  buildId: string | null;
  readiness: 'retired';
  record: string | null;
}

/**
 * The admin's actions on a template (§5.2), such as a reject after the fact: an admin only, on a
 * template it can see (404 otherwise, as on the reads). An admin's right does not depend on the
 * template's owner, so `own` under the lock checks only that the template still exists.
 */
async function adminTemplate(ctx: RequestCtx, deps: CpDeps) {
  const p = requireEnrolled(ctx, deps);
  const w = writable(deps);
  const d0 = await visibleTemplate(deps, p, ctx.params.id ?? '');
  if (!isAdmin(p))
    throw new CpError('forbidden', 'rejecting a build after the fact requires the admin role');
  const own = (d: TemplateDoc | null): TemplateDoc => {
    if (!d) throw new CpError('template_not_found', 'no such template');
    return d;
  };
  return { p, ...w, d0, own };
}

/**
 * Retire (§5.1): the owner, or an admin, retires a whole template (every build not yet retired) or
 * one build. A retired build is never used again (a sandbox or an activation naming it answers
 * `410 template_retired`) and its leases go, so it is no longer wanted: a host holding it is told
 * to stop its worker (`GET /v1/hosts/{host}/wanted` `stop`). Refused while a live sandbox runs on
 * a build it names (`409 build_in_use`). Its records stay, and each build retired writes a
 * `retire` record naming the caller, the status before (`from`) and the build's `build` record
 * (`buildRecord`). Idempotent: an already retired build is answered with `record: null`.
 *
 * A retire (or a reject) that ends the build the template's `default` tag names moves `default` to
 * the newest registered build it leaves (#909), so a bare id keeps resolving; the move is a `tag`
 * record, as an owner's tag is, and the answer names it (`default`). With no such build, `default`
 * stays, and a bare id answers `410 template_retired` naming the tag; the next build to register
 * takes `default` (hostBuildReport).
 *
 * Reject after the fact (§5.2, `mode: 'reject'`) takes the same path: an admin only, with a
 * reason, on a registered build. The build becomes `rejected` (`reason.rule: admin`) rather than
 * `retired`, and the record is a `reject` one; the rest (leases, the host's stop, the refusal under
 * live use, idempotence) is retire's.
 */
async function retireBuilds(
  ctx: RequestCtx,
  deps: CpDeps,
  which: (b: TemplateBuild, builds: readonly TemplateBuild[]) => boolean,
  mode: 'retire' | 'reject' = 'retire',
): Promise<{
  templateId: string;
  subject: string;
  builds: RetiredBuild[];
  default: { buildId: string; before: string; record: string } | null;
}> {
  // Retire: the owner, or an admin; the owner's check is made on the template as read and again
  // under its lock (ownerCheck), so a retire by an owner it was transferred away from meanwhile is
  // refused. Reject: an admin only, whoever owns the template (adminTemplate).
  const { p, cat, prov, d0, own } =
    mode === 'reject' ? await adminTemplate(ctx, deps) : await ownTemplate(ctx, deps, 'retires it');
  const reason = asRecord(ctx.body).reason;
  if (mode === 'reject' && (typeof reason !== 'string' || !reason.trim()))
    throw new CpError('invalid_request', 'a reject needs a reason: the rule found broken, and why');
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 1024))
    throw new CpError('invalid_request', 'reason must be a string of at most 1024 characters');
  // Already in the end state this call asks for: answered, with no second record. A retired
  // build is not rejected (it is not registered), and a rejected one may still be retired.
  const ended = (x: TemplateBuild): boolean =>
    mode === 'reject' ? rejectedByAdmin(x) : x.status === 'retired';
  const done: TemplateBuild[] = [];
  const records = new Map<string, string>();
  let movedDefault: { buildId: string; before: string; record: string } | null = null;
  // Under the activation lock, so an activation never writes a lease onto a build retired or
  // rejected after it resolved the build: it re-reads the build's status under the same lock
  // (takeLeaseLocked).
  // And under this template's use lock, inside it (activation, then template), so a sandbox create
  // on this template either is stored before the in-use check or sees the build ended
  // (createUnlessEnded).
  await activationLock(cat).run('activation', () =>
    templateUseLock(cat).run(d0.id, async () => {
      // Read before the catalog update, so no store lookup runs inside it, and from the template
      // as it is now, under the use lock: d0 was read before the locks, and a build it saw still
      // building may have registered (taking its buildId, then a sandbox) while this waited. A
      // build that registers after this read has no sandbox, and gets none while the lock is held.
      const now = await cat.get(d0.id);
      if (!now) throw new CpError('template_not_found', 'no such template');
      const inUse = await buildsInUse(
        deps,
        now.builds.filter((x) => which(x, now.builds)),
        seconds(deps),
      );
      await cat.update(d0.id, async (c) => {
        const cur = own(c);
        done.length = 0;
        records.clear();
        movedDefault = null;
        const targets = cur.builds.filter((x) => which(x, cur.builds));
        if (targets.length === 0)
          throw new CpError('template_not_found', 'no such build of this template');
        if (mode === 'reject' && targets.some((x) => x.status !== 'registered' && !ended(x)))
          throw new CpError(
            'invalid_request',
            'only a registered build is rejected after the fact',
          );
        // A build a migration still works on (plan 5 Task 12): read from memory here, under the
        // template's use lock, which a migration's start and undo take for their own check of the
        // old build (migration-handlers.ts oldBuildLive), so neither lands between this and the write.
        for (const x of targets) if (!ended(x)) migrationHold(deps, x);
        const busy = targets.find((x) => !ended(x) && inUse.has(x.buildId));
        if (busy)
          throw new CpError(
            'build_in_use',
            `build ${busy.handle ?? busy.buildId} ${inUse.get(busy.buildId)}: delete it, then ${mode}`,
          );
        done.push(...targets.filter((x) => !ended(x)));
        // Each record is written inside the update, as a host's build report writes its own: a
        // record that cannot be written leaves the build as it was, so a retry ends it with its
        // record, and no build is retired or rejected without one.
        for (const x of done) {
          const rec = await prov.append({
            stream: `template/${d0.id}`,
            kind: mode,
            subject: p.sub,
            body: {
              build: x.handle ?? x.buildId,
              ...(x.status === 'registered' ? { buildId: x.buildId } : {}),
              buildRecord: await buildRecordOf(prov, d0.id, x),
              from: x.status,
              ...(typeof reason === 'string' ? { reason } : {}),
            },
          });
          records.set(x.handle ?? x.buildId, rec.digest);
        }
        // #909: a retire or a reject that ends the build `default` names moves `default` to the
        // newest registered build left (builds are newest first; createdAt orders them, the list
        // order breaks a tie), so a bare id keeps resolving. Newest registered, not newest active:
        // active is per request (leases), so `default` would flap with it. A replica's tag moves to
        // a member of its own set left, when one is (plan 5, D5): the newest build may be a staged
        // set's, and naming it would supersede the set the tag named (keptActive).
        let tags = cur.tags;
        let tagsMeta = cur.tagsMeta;
        const def = Object.hasOwn(cur.tags, 'default') ? cur.tags.default : undefined;
        const defBuild = done.find((x) => x.buildId === def);
        if (def !== undefined && defBuild) {
          const left = cur.builds.filter(
            (x) => x.status === 'registered' && !done.includes(x) && x.buildId !== def,
          );
          const setOf = defBuild.replica === undefined ? undefined : inputsKey(defBuild);
          const sameSet = left.filter((x) => x.replica !== undefined && inputsKey(x) === setOf);
          const next = (setOf !== undefined && sameSet.length > 0 ? sameSet : left).reduce<
            TemplateBuild | undefined
          >((a, x) => (a && a.createdAt >= x.createdAt ? a : x), undefined);
          if (next) {
            const [rec] = await appendRecords(prov, [
              {
                stream: `template/${d0.id}`,
                kind: 'tag',
                subject: p.sub,
                body: { tag: 'default', buildId: next.buildId, before: def },
              },
            ]);
            movedDefault = { buildId: next.buildId, before: def, record: rec! };
            tags = { ...cur.tags, default: next.buildId };
            tagsMeta = { ...(cur.tagsMeta ?? {}), default: { at: seconds(deps), by: p.sub } };
          }
        }
        return {
          ...cur,
          tags,
          ...(tagsMeta !== undefined ? { tagsMeta } : {}),
          builds: cur.builds.map((x) =>
            done.includes(x)
              ? mode === 'reject'
                ? {
                    ...x,
                    status: 'rejected' as const,
                    leases: [],
                    reason: { message: String(reason), rule: 'admin', step: 'rejected' },
                  }
                : { ...x, status: 'retired' as const, leases: [] }
              : x,
          ),
        };
      });
    }),
  );
  const decision = mode === 'reject' ? 'template_build_rejected' : 'template_retired';
  if (done.length > 0) await auditBestEffort(deps, decision, d0.id, { subject: p.sub, decision });
  if (movedDefault)
    await auditBestEffort(deps, 'template_tags_moved', d0.id, {
      subject: p.sub,
      decision: 'template_tags_moved',
    });
  // Each build, its id, its readiness and the record written now (null for one already retired),
  // so a client can tie the answer to the template's chain.
  const after = (await cat.get(d0.id))!;
  return {
    templateId: d0.id,
    subject: p.sub,
    builds: after.builds
      .filter(
        (x) =>
          (mode === 'reject' ? rejectedByAdmin(x) : x.status === 'retired') &&
          which(x, after.builds),
      )
      .map((x) => ({
        build: x.handle ?? x.buildId,
        // A build retired before it registered has only its handle.
        buildId: x.buildId.startsWith('b-') ? null : x.buildId,
        readiness: 'retired' as const,
        record: records.get(x.handle ?? x.buildId) ?? null,
      })),
    default: movedDefault,
  };
}

/**
 * A quota write's body (§5.1, §5.2): any of `templates`, `buildsQueued`, `active`, `owned` and
 * `memoryMib`, at least one, returned as a new object of those given, so nothing else the request
 * carried reaches the policy. A counter left out is putQuota's to fill; the values are
 * policyProblems' to judge.
 */
function quotaBody(v: unknown): Partial<Policy['quota']> {
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new CpError('invalid_request', `a quota is an object of any of ${QUOTA_KEYS.join(', ')}`);
  const extra = Object.keys(v).filter((k) => !(QUOTA_KEYS as readonly string[]).includes(k));
  if (extra.length > 0)
    throw new CpError(
      'invalid_request',
      `a quota holds only ${QUOTA_KEYS.join(', ')} (not ${extra.join(', ')})`,
    );
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of QUOTA_KEYS) if (o[k] !== undefined) out[k] = o[k];
  if (Object.keys(out).length === 0)
    throw new CpError(
      'invalid_request',
      `a quota write names at least one of ${QUOTA_KEYS.join(', ')}`,
    );
  return out as Partial<Policy['quota']>;
}

/**
 * Whether two quotas (or two absent overrides, null) hold the same counters, owned and memoryMib
 * unset alike.
 */
const sameQuota = (a: Policy['quota'] | null, b: Policy['quota'] | null): boolean =>
  a === null || b === null
    ? a === b
    : a.templates === b.templates &&
      a.buildsQueued === b.buildsQueued &&
      a.active === b.active &&
      a.owned === b.owned &&
      a.memoryMib === b.memoryMib &&
      a.sandboxes === b.sandboxes;

/** POST /v1/templates/{id}/retire (§5.1): every build of the template not yet retired. */
async function retireTemplate(ctx: RequestCtx, deps: CpDeps) {
  const r = await retireBuilds(ctx, deps, () => true);
  return { status: 200, body: { ...r, status: 'retired' } };
}

/** DELETE /v1/templates/{id}/builds/{build} (§5.1): one build, by its build id or handle. */
async function retireTemplateBuild(ctx: RequestCtx, deps: CpDeps) {
  const ref = ctx.params.build ?? '';
  // One build: the one its handle or build id names (buildByRef), never a superseded twin beside it.
  const r = await retireBuilds(ctx, deps, (x, all) => x === buildByRef(all, ref));
  return {
    status: 200,
    body: {
      templateId: r.templateId,
      subject: r.subject,
      ...r.builds[0],
      status: 'retired',
      default: r.default,
    },
  };
}

/**
 * POST /v1/templates/{id}/builds/{build}/reject (§5.2): an admin rejects a registered build after
 * the fact (a rule found broken), with the reason, on retire's path. A create naming it then
 * answers `400 unknown_template`, as for a build policy rejected at registration.
 */
async function rejectTemplateBuild(ctx: RequestCtx, deps: CpDeps) {
  const ref = ctx.params.build ?? '';
  const r = await retireBuilds(ctx, deps, (x, all) => x === buildByRef(all, ref), 'reject');
  const b = r.builds[0];
  return {
    status: 200,
    body: {
      templateId: r.templateId,
      subject: r.subject,
      build: b?.build ?? ref,
      buildId: b?.buildId ?? null,
      record: b?.record ?? null,
      status: 'rejected',
      default: r.default,
    },
  };
}

/** How long a client waits before retrying a create on a template still activating (§6.4). */
const FIRST_USE_RETRY_S = 30;
/** The wait for a build registered since its host's last inventory (the agent's next run). */
const NOT_LISTED_RETRY_S = 15;

/**
 * The refusal of a build every holder reports a wrong memory file for (its size, or its snapshot
 * gone from the host, #1401): a rebuild clears it, not a wait.
 */
const MEMFILE_MISMATCH_MESSAGE =
  "every host holding this build reports its memory file missing or not the guest's size (rebuild it)";

/**
 * Why an `unavailable` build's worker won't start without someone acting: its placing host's
 * failure (Placement.failed), or every holder reporting a wrong memory file (unplaced
 * memfile_mismatch, as {reason: 'memfile_mismatch', host: '', detail: '', at: nowS}); else null.
 */
function goneOf(
  build: TemplateBuild,
  readiness: string,
  p: Placement | null,
  nowS: number,
): WorkerFailure | null {
  if (readiness !== 'unavailable' || !p) return null;
  const failed = p.failed.get(build.buildId);
  if (failed) return failed;
  if (p.unplaced.get(build.buildId) === 'memfile_mismatch')
    return { reason: 'memfile_mismatch', host: '', detail: '', at: nowS };
  return null;
}

/**
 * 409 template_unavailable for a build whose worker won't start without someone acting
 * (self-serve templates §7.4): `readiness: unavailable` and the reason; for `install_failed`,
 * Retry-After to the agent's next attempt (INSTALL_RETRY_S after the failed one, at least 1 s).
 * The host's `detail` is its report's reason as sent (host-agent.sh's worker_report redacts it).
 */
function workerGone(id: string, buildId: string, f: WorkerFailure, nowS: number): CpError {
  const retryAfter =
    f.reason === 'install_failed' ? Math.max(1, f.at + INSTALL_RETRY_S - nowS) : undefined;
  const head = `template '${id}' build ${buildId}`;
  const message =
    f.reason === 'not_installed'
      ? `${head} cannot start: its worker is not installed on host ${f.host}; an operator installs it`
      : f.reason === 'start_failed'
        ? `${head} cannot start: its worker failed to start on host ${f.host} (${f.detail}); an operator must look at the host`
        : f.reason === 'install_failed'
          ? `${head} cannot start yet: installing its worker on host ${f.host} failed (${f.detail}); the host tries again in ${retryAfter} s`
          : MEMFILE_MISMATCH_MESSAGE;
  return new CpError(
    'template_unavailable',
    message,
    undefined,
    { readiness: 'unavailable', reason: f.reason },
    retryAfter,
  );
}

/**
 * The token mint's refusal of a sandbox whose worker won't come back (self-serve templates §7.4):
 * throws workerGone for a sandbox whose build is placed, its worker not attached, and failed (or
 * unplaced for a wrong memory file); else returns, and the mint goes on as today. Cheapest first,
 * it returns on the first of these that does not hold: the deployment has template hosts
 * (configured, or reported); the record names its build; the relay's presence can be read and does
 * not list the record's worker (unreadable: no refusal on what cannot be read), so an attached
 * worker's mint costs one presence read and no catalog read; that build is registered and a host's
 * (not imported); its readiness has a failure (goneOf). A build a rebuild superseded by its link
 * is refused 410 template_retired: the rebuild runs under a new worker id. Writes nothing.
 */
async function refuseWorkerGone(
  deps: CpDeps,
  t: { doc: TemplateDoc; build: TemplateBuild },
  nowS: number,
): Promise<void> {
  const { doc, build } = t;
  const facts = await readinessFacts(deps);
  const readiness = readinessOf(
    build,
    facts.nowS,
    facts.placement,
    facts.attached,
    keptActive(doc).has(build.buildId),
  );
  const gone = goneOf(build, readiness, facts.placement, facts.nowS);
  if (gone) throw workerGone(doc.id, build.buildId, gone, nowS);
}

/**
 * The token mint's sandbox build, when the mint is gated at all (self-serve templates §7.4): the
 * deployment has template hosts (configured, or reported), the record names its build, the relay's
 * presence can be read and does not list the record's worker, and that build is registered and a
 * host's (not imported). Else null: the mint goes on as today. Cheapest first, so an attached
 * worker's mint costs one presence read and no catalog read.
 */
async function unattachedBuild(
  deps: CpDeps,
  rec: SandboxRecord,
): Promise<{ doc: TemplateDoc; build: TemplateBuild; asked: boolean } | null> {
  if (hostViewsOf(deps).length === 0 && !deps.config.templateHosts?.length) return null;
  if (!rec.buildId) return null;
  if (!deps.presence) return null;
  let listed: { sandboxId: string }[];
  try {
    listed = await deps.presence.list();
  } catch {
    return null;
  }
  // A worker asked to make room (a pending preempt ask, §7.2) is not attached for the mint: it
  // may have drained already, and refuses every new Exec (`worker_stopping:`) until it detaches,
  // so a token now would only send the caller's retry to the same refusal. preempt_refused and
  // the `detached` report end the ask; so does PREEMPT_ASK_TTL_S from its first ask, unanswered
  // (re-asks keep the first time, and its worker is then backed off PREEMPT_BUSY_S), and a wanted
  // answer whose plan no longer lists it.
  const asked = deps.hosts?.askedFor(rec.worker, seconds(deps)) !== undefined;
  if (!asked && listed.some((r) => r.sandboxId === rec.worker)) return null;
  const doc = await catalog(deps).get(rec.template);
  const build = doc ? buildById(doc.builds, rec.buildId) : undefined;
  // A rebuild that superseded this build by its link (after the build's snapshot was lost from
  // every host) has its own worker id: this sandbox's worker won't come back, and its files stay
  // in that worker's workspace root on its host. Refused at once rather than left to wait.
  const by =
    doc && build?.status === 'retired' && build.reason?.step === 'superseded'
      ? doc.builds.find(
          (x) => x.rebuildOf === (build.handle ?? build.buildId) && x.worker !== build.worker,
        )
      : undefined;
  if (doc && build && by)
    throw new CpError(
      'template_retired',
      `template '${doc.id}' build ${build.buildId} was superseded by build ${by.buildId} after its ` +
        `snapshot was lost from every host, so this sandbox's worker (${rec.worker}) won't come ` +
        `back: create a new sandbox (its files stay on the old worker's host)`,
    );
  if (!doc || !build || build.status !== 'registered' || !hostManaged(build)) return null;
  return { doc, build, asked };
}

/**
 * `503 host_unavailable` for a build orphaned while it waits for a takeover (host failover §6.4),
 * or null. Only with failover on (SH_FAILOVER=1), and only when the build's ownership record has
 * `orphanAt`. Checked before every other answer about the build's worker:
 * - before template_unavailable: the lost host's last placement failure (start_failed, say) is
 *   about a host now known to be lost; a takeover follows, and a failure of the build's own comes
 *   back from the new owner;
 * - before the presence shortcut: a relay that died without its teardown can leave the worker
 *   listed, and a token would only meet "no live worker" at the relay;
 * - before any lease: a lease would point placement at the build's pin, the lost host, which
 *   cannot run it.
 *
 * The sweep's state for the build (deps.failover, in memory; every replica's sweep fills it) is
 * read first. A `drain` state (plan 4c D7) is answered from memory at once (drainRefusal), with no
 * read, before any other: only a build the drain released has one, never a held one. With a wait
 * or stuck state, or for a build not attached (`unattached`) without one (another
 * replica's sweep marked it within the last tick), the record is read to confirm `orphanAt`. An
 * attached build with no state, the hot path, reads no record once this process's sweep has
 * settled (FailoverMemory.settled); before that, in the first ~75 s after a start, it is read too:
 * a relay that died with the host leaves its worker listed by presence (#1453). With
 * no state, the takeover time is orphanAt plus T_fence over the persisted fence reports; or, in the
 * sweep's order, the fence's refusal is the stuck reason, then `relay_too_old` for a record with no
 * live write from a relay at this release (relayCurrent). That fallback checks no move target: a
 * build with none reads as a wait until its sweep state says `no_failover_target` or
 * `target_shared_root_not_ok`. A record that cannot be read, the ownership record or the fence
 * reports, is `503 redis_unavailable`: going on could take the lease this check exists to prevent. A malformed ownership record is refused the same
 * way, with a message naming the record rather than Redis.
 */
async function orphanRefusal(
  deps: CpDeps,
  templateId: string,
  buildId: string,
  unattached: boolean,
): Promise<CpError | null> {
  if (deps.config.failover !== true || !deps.buildOwners) return null;
  let state = deps.failover?.state(buildId);
  if (state?.kind === 'drain') return drainRefusal(deps, templateId, buildId, state.until);
  if (!state && !unattached && deps.failover?.settled === true) return null;
  let owner: BuildOwner | undefined;
  try {
    owner = await deps.buildOwners.get(buildId);
  } catch (e) {
    // Still fail closed, but a bad record is not a Redis outage: say which, so the operator looks
    // at the record (the sweep logs it too).
    if (e instanceof MalformedOwnerRecord)
      throw new CpError(
        'redis_unavailable',
        `the build owner record for ${buildId} in ${OWNER_KEY} is malformed (redis is answering)`,
      );
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
  const orphanAt = owner?.orphanAt;
  if (owner === undefined || orphanAt === undefined) return null;
  if (!state) {
    let fence: Fence = { ok: false, reason: 'no_report' };
    if (deps.hostFence) {
      let records: HostRecords;
      try {
        records = await deps.hostFence.all();
      } catch {
        throw new CpError('redis_unavailable', 'redis is not answering');
      }
      fence = fenceOf(records, deps.config.failoverMarginS ?? DEFAULT_FAILOVER_MARGIN_S);
    }
    state = !fence.ok
      ? { kind: 'stuck', reason: fence.reason }
      : !relayCurrent(owner)
        ? { kind: 'stuck', reason: 'relay_too_old' }
        : { kind: 'wait', until: orphanAt + fence.fenceS * 1000 };
  }
  const head = `template '${templateId}' build ${buildId}'s host is unavailable`;
  if (state.kind === 'stuck')
    return new CpError(
      'host_unavailable',
      `${head}, and it cannot move to another host (${state.reason}): retry after the wait`,
      undefined,
      { readiness: 'unavailable', reason: 'host_unavailable', stuck: state.reason },
      FIRST_USE_RETRY_S,
    );
  const until = Math.ceil(state.until / 1000);
  const at = isoOfMs(until * 1000);
  return new CpError(
    'host_unavailable',
    `${head}; another host is due to take it over at ${at}: retry after the wait`,
    undefined,
    { readiness: 'unavailable', reason: 'host_unavailable', until },
    Math.max(1, Math.ceil((state.until - deps.now()) / 1000)) + FIRST_USE_RETRY_S,
  );
}

/**
 * `503 host_unavailable` with `draining: true` for a build its host's drain released (plan 4c D7),
 * from the sweep's memory alone: no record is read, so it answers before any Redis outage would.
 * Due by `until` (epoch ms), Retry-After DRAIN_RETRY_S; past it with no release, also `stuck:
 * drain_overdue` and the stuck builds' Retry-After, so a client neither waits forever on a promise
 * nor polls every few seconds a move that is not coming soon.
 */
function drainRefusal(deps: CpDeps, templateId: string, buildId: string, untilMs: number): CpError {
  const until = Math.ceil(untilMs / 1000);
  const head = `template '${templateId}' build ${buildId}'s host is being drained for maintenance`;
  const body = { readiness: 'unavailable', reason: 'host_unavailable', draining: true, until };
  if (deps.now() > untilMs)
    return new CpError(
      'host_unavailable',
      `${head}; its move, due at ${isoOfMs(until * 1000)}, is overdue: retry after the wait`,
      undefined,
      { ...body, stuck: 'drain_overdue' },
      FIRST_USE_RETRY_S,
    );
  return new CpError(
    'host_unavailable',
    `${head}; it moves to another host by ${isoOfMs(until * 1000)}: retry after the wait`,
    undefined,
    body,
    DRAIN_RETRY_S,
  );
}

/**
 * `503 host_unavailable` with `migrating: true` (plan 5 D8, D10), or null: a sandbox record (`wsk`
 * given) on a worker being migrated, or on the target an undo drains; a build (a create,
 * an activation) whose worker is being migrated, or an open migration's target. From the migrations
 * store's memory alone (refusalFor): no Redis read, so it answers before any outage would, and
 * whatever SH_FAILOVER says (a migration needs worker tokens, not failover). Due by `until`, its
 * since + grace + MIGRATE_CLOSE_S, Retry-After MIGRATE_RETRY_S; past it, also `stuck:
 * migration_overdue` and the stuck builds' Retry-After, as drainRefusal does.
 */
export function migrationRefusal(
  deps: CpDeps,
  x: { template: string; worker: string; wsk?: string; buildId?: string },
): CpError | null {
  const m = deps.migrations?.refusalFor(x);
  if (!m) return null;
  const head =
    m.state === 'undoing'
      ? `template '${x.template}': worker ${m.to.worker} is draining to move ${m.worker}'s workspaces back`
      : x.worker === m.worker
        ? `template '${x.template}': its worker ${m.worker} is being migrated to ${m.to.template}'s build ${m.to.buildId}`
        : `template '${x.template}' build ${m.to.buildId} is taking over ${m.worker}'s sandboxes`;
  return migratingError(m, head, seconds(deps));
}

/**
 * The token mint's wait for a worker expected back (self-serve templates §7.4): on a sandbox whose
 * build is host-managed and whose worker is not attached, or is asked to make room for a
 * system-wide build (unattachedBuild), and which
 * refuseWorkerGone did not refuse, no token: the caller's lease is taken as on first use
 * (`reason: first_use`, takeLease's refusals and charge: `no_active_slot` with Retry-After for a
 * personal build that can't be placed, `quota_exceeded` over the owner's allowance), so the host
 * starts the worker, and the mint answers `409 template_not_active` with the readiness and
 * Retry-After (firstUseWait). A caller already holding a live lease on the build is only answered
 * the wait (no renewal, no record). A build no fresh host holds (`not_held`, right after a build,
 * until the next inventory lists the snapshot) is a wait too, with no lease taken: none could be
 * placed yet. Presence unreadable: unattachedBuild returns null, and the mint goes on as today.
 * A kept-active build (plan 5, D5) is a wait with no lease taken: it is wanted with none.
 */
async function waitForWorker(
  deps: CpDeps,
  p: TokenClaims,
  t: { doc: TemplateDoc; build: TemplateBuild; asked: boolean },
  nowS: number,
): Promise<void> {
  let facts = await readinessFacts(deps);
  // A kept-active build (plan 5, D5) is wanted with no lease: the mint only waits on its start, as
  // requireActive's create does, and takes none.
  const kept = keptActive(t.doc).has(t.build.buildId);
  let now = readinessOf(t.build, facts.nowS, facts.placement, facts.attached, kept);
  // A worker asked to make room still reads active (it is attached and in `run`) until it
  // detaches: a wait, for the start that follows (unattachedBuild).
  if (t.asked && now === 'active') now = 'activating';
  // Attached since the presence read, or presence unreadable now: as today.
  if (now === 'active' || now === 'unknown') return;
  const leased = liveLeases(t.build, nowS).some((l) => l.subject === p.sub);
  // No fresh host holds its snapshot (placement's `not_held`, whether or not it is wanted).
  // Held as placement judges it: by the build's pin, when it has one (heldBy).
  const notHeld =
    facts.placement !== null &&
    heldBy(facts.hosts, t.build.buildId, facts.pins?.get(t.build.buildId)).length === 0;
  let started = false;
  if (!leased && !notHeld && !kept) {
    await takeLease(deps, p, t.doc, t.build, undefined, 'first_use');
    // Placed, or kept waiting for room: its start line is read after the lease (§6.5).
    now = 'activating';
    started = true;
    facts = await readinessFacts(deps);
  }
  const reason = readinessReasonOf(t.build, now, facts.placement, facts.preempt);
  throw new CpError(
    'template_not_active',
    started
      ? `template '${t.doc.id}' is ${now}; its activation has started: retry after the wait`
      : `template '${t.doc.id}' is ${now}: retry after the wait`,
    undefined,
    { readiness: now, ...(reason ? { reason } : {}) },
    now === 'activating' ? firstUseWait(facts, t.build) : FIRST_USE_RETRY_S,
  );
}

/**
 * Retry-After for a build `activating` (§6.5): on a host whose agent reports its start limit and
 * time, the wait its place in the host's start line implies; else FIRST_USE_RETRY_S.
 */
function firstUseWait(facts: ReadinessFacts, build: TemplateBuild): number {
  const line = facts.queue?.byBuild.get(build.buildId);
  const estimate = line
    ? startRetryAfterS(
        line,
        facts.hosts.find((h) => h.id === line.host),
      )
    : null;
  return estimate ?? FIRST_USE_RETRY_S;
}

/**
 * Activation on first use (§6.4): on a deployment with host agents, a sandbox is created only on
 * an `active` build. One not active is refused with `409 template_not_active` and Retry-After, and,
 * unless the client sent `activate: false`, the caller's lease on it is taken first, so the host
 * agent starts its worker; the retry succeeds once it is attached. No sandbox record is kept while
 * waiting, so a wait never uses the caller's live-sandbox cap. Without host agents (workers run
 * by the deployment, SH_TEMPLATE_HOSTS unset) nothing changes: the create succeeds as before.
 * With hosts configured but none reported within HOST_STALE_S (a fresh deploy, a restart, every
 * host down), readiness is the worker's presence alone: an attached worker serves, and an absent one is refused rather
 * than left to wait at the relay. A build imported from SH_SANDBOX_TEMPLATES (no snapshot, so no
 * host ever holds it) is never gated: the deployment runs its worker.
 *
 * A build whose worker won't start without someone acting (its placing host refused it as not
 * installed, failed to start or failed to install, or every holder reports a wrong memory file) is
 * refused at once with `409 template_unavailable`, as the token mint refuses it (workerGone,
 * self-serve templates §7.4): no wait would clear it, so no lease is taken and nothing is stored.
 *
 * `mayActivate` false (a session's create by a subject not enrolled for sandboxes, combined spec
 * §3.4) never takes a lease: activation is enrolled-only, as on the activate route. Such a caller
 * waits (409) on a build another subject's lease is starting, and is refused (403 not_enrolled) one
 * nobody is starting, which only an enrolled subject can.
 */
export async function requireActive(
  deps: CpDeps,
  p: TokenClaims,
  t: { doc: TemplateDoc; build: TemplateBuild; facts?: ReadinessFacts },
  activate: boolean,
  mayActivate = true,
): Promise<void> {
  // A build whose worker is being migrated, or an open migration's target: 503 migrating first,
  // from memory, before any other gate (an imported build's included) and whatever SH_FAILOVER
  // says (plan 5 D8).
  const migrating = migrationRefusal(deps, {
    template: t.doc.id,
    worker: t.build.worker,
    buildId: t.build.buildId,
  });
  if (migrating) throw migrating;
  if (hostViewsOf(deps).length === 0 && !deps.config.templateHosts?.length) return;
  // A build imported from SH_SANDBOX_TEMPLATES is the deployment's to run, never a host's: no gate,
  // as on a deployment without host agents.
  if (!hostManaged(t.build)) return;
  // The facts a replica set's choice read for this create (chooseForUse), else read here: once.
  let facts = t.facts ?? (await readinessFacts(deps));
  // A kept-active build (plan 5, D5) is wanted with no lease: its worker is starting, or waits for
  // room, whoever asks, so a create only waits on it and takes none (review S4).
  const kept = keptActive(t.doc).has(t.build.buildId);
  const readiness = readinessOf(t.build, facts.nowS, facts.placement, facts.attached, kept);
  // A build orphaned while it waits for a takeover: 503 first, before the active shortcut, the
  // lost host's placement failure and the first-use lease (orphanRefusal, host failover §6.4).
  const lost = await orphanRefusal(deps, t.doc.id, t.build.buildId, readiness !== 'active');
  if (lost) throw lost;
  if (readiness === 'active') return;
  // A worker its host can't start without someone acting (or a build every holder reports a
  // wrong memory file for) is refused at once, not waited for: no lease, no sandbox stored.
  const gone = goneOf(t.build, readiness, facts.placement, facts.nowS);
  if (gone) throw workerGone(t.doc.id, t.build.buildId, gone, facts.nowS);
  let now = readiness;
  let started = false;
  // A caller that already holds a live lease on the build (a retry of its own first use, say) is
  // only told to wait: no renewal and no new `activate` record on every retry.
  const leased = liveLeases(t.build, facts.nowS).some((l) => l.subject === p.sub);
  if (activate && !mayActivate && !leased && readiness !== 'activating') {
    throw new CpError(
      'not_enrolled',
      `template '${t.doc.id}' is ${readiness}, and this account (${p.sub}) is not enrolled in the ` +
        'sandbox service, so it cannot activate it: an enrolled user must activate it first',
      undefined,
      { readiness },
    );
  }
  if (
    activate &&
    mayActivate &&
    !leased &&
    !kept &&
    (readiness === 'inactive' || readiness === 'deactivating' || readiness === 'activating')
  ) {
    // Its refusals (no_active_slot, quota_exceeded, template_unavailable) answer as activate's.
    const lease = await takeLease(deps, p, t.doc, t.build, undefined, 'first_use');
    // A build in its idle grace has its worker attached, and the lease keeps it there (placement
    // prefers the host running it): it serves now, with no wait (§6.5).
    const graced = facts.placement?.graced.get(t.build.buildId);
    if (graced && lease.host === graced.host && readiness === 'deactivating') return;
    now = 'activating';
    started = true;
    // The lease may have placed it just now: its start line is read after it (§6.5).
    if (readiness !== 'activating') facts = await readinessFacts(deps);
  }
  throw new CpError(
    'template_not_active',
    started
      ? `template '${t.doc.id}' is ${now}; its activation has started: retry after the wait`
      : activate
        ? `template '${t.doc.id}' is ${now}: retry after the wait`
        : `template '${t.doc.id}' is ${now}; activate it (POST /v1/templates/${t.doc.id}/activate) or retry without activate: false`,
    undefined,
    {
      readiness: now,
      ...(now === 'unavailable' && facts.placement?.unplaced.get(t.build.buildId)
        ? { reason: facts.placement.unplaced.get(t.build.buildId)! }
        : {}),
    },
    // On a host whose agent reports its start limit and time, the wait its place in the host's
    // start line implies (§6.5); else FIRST_USE_RETRY_S, as before.
    now === 'activating' ? firstUseWait(facts, t.build) : FIRST_USE_RETRY_S,
  );
}

/**
 * Stores a new sandbox (`create`) unless its build was retired (§5.1) or rejected after the fact
 * (§5.2) since resolveForUse read it: the build's status is re-read and the sandbox stored under
 * the template's use lock (templateUseLock), which a retire and a reject hold around their in-use
 * check and their write. Keyed by template id, so creates on other templates run meanwhile.
 * So either the sandbox is stored first, and the retire or reject sees it live (`409
 * build_in_use`), or the build has ended first, and the create is refused with nothing stored
 * (`410 template_retired`, or `400 unknown_template` for a rejected build, as resolveForUse
 * answers). A deployment whose catalog takes no writes (no retire, no reject) needs no lock.
 */
async function createUnlessEnded<T>(
  deps: CpDeps,
  t: { id: string; buildId: string },
  create: () => Promise<T>,
): Promise<T> {
  const cat = deps.templates;
  if (!cat?.update) return create();
  return templateUseLock(cat).run(t.id, async () => {
    const d = await cat.get(t.id);
    const b = d ? buildById(d.builds, t.buildId) : undefined;
    if (b?.status === 'retired')
      throw new CpError('template_retired', `template '${t.id}' build ${t.buildId} is retired`);
    if (b?.status !== 'registered')
      throw new CpError('unknown_template', 'no such template (GET /v1/templates lists them)');
    return create();
  });
}

/**
 * The owner's actions (§5.1): the template's owner, or an admin (every owner action is open to
 * admins, on any template, §5.2). A caller who cannot see the template gets 404, as on the reads.
 */
async function ownTemplate(ctx: RequestCtx, deps: CpDeps, verb: string) {
  const p = requireEnrolled(ctx, deps);
  const w = writable(deps);
  const trusted = await trustedSet(deps);
  const own = (d: TemplateDoc | null): TemplateDoc => ownerCheck(d, p, verb, trusted);
  const d0 = own(await catalog(deps).get(ctx.params.id ?? ''));
  return { p, ...w, d0, own, trusted };
}

/**
 * The owner's check on a document: 404 for one the caller cannot see (or none), 403 for one that
 * is neither theirs nor an admin's to act on. `ownTemplate` makes it on the document as read, for
 * an early answer; each write makes it again on the document under the template's lock, so an
 * owner transfer (or a change to private) between the two is seen and the old owner's change
 * refused.
 */
function ownerCheck(
  d: TemplateDoc | null,
  p: TokenClaims,
  verb: string,
  trusted: ReadonlySet<string>,
): TemplateDoc {
  if (!d || !canSee(d, p, trusted)) throw new CpError('template_not_found', 'no such template');
  if (d.owner !== p.sub && !isAdmin(p))
    throw new CpError('forbidden', `only the template's owner, or an admin, ${verb}`);
  return d;
}

/**
 * Tags (§3.2, §5.1): the owner, or an admin, moves tags onto a registered build without rebuilding;
 * a reference `id:tag` (and `id` for `default`) then resolves to the new build for new sandboxes
 * and sessions, and those already created keep theirs. Each tag that changes is a `tag` record with
 * the new build and the one before (§7.1); a tag already on the build writes nothing.
 */
async function moveTemplateTags(ctx: RequestCtx, deps: CpDeps) {
  const { p, cat, prov, d0, own } = await ownTemplate(ctx, deps, 'moves its tags');
  const b = asRecord(ctx.body);
  const tags = b.tags;
  if (!Array.isArray(tags) || tags.length === 0 || tags.length > 16)
    throw new CpError('invalid_request', 'tags must be a list of 1-16 tag names');
  for (const t of tags)
    if (typeof t !== 'string' || !TEMPLATE_ID_RE.test(t))
      throw new CpError(
        'invalid_request',
        `tag '${String(t)}' must match ${TEMPLATE_ID_RE.source}`,
      );
  if (new Set(tags).size !== tags.length)
    throw new CpError('invalid_request', 'a tag is listed twice');
  const ref = typeof b.build === 'string' ? b.build : '';
  const nowS = seconds(deps);
  let buildId = '';
  let moved: { tag: string; from: string | null }[] = [];
  const records: Record<string, string> = {};
  // The build is checked under the template's write lock, so it is still registered when tagged.
  await cat.update(d0.id, async (c) => {
    const cur = own(c);
    moved = [];
    const target = buildByRef(cur.builds, ref);
    if (!target) throw new CpError('template_not_found', 'no such build of this template');
    if (target.status !== 'registered')
      throw new CpError(
        'invalid_request',
        `the build is ${target.status}; only a registered build is tagged`,
      );
    buildId = target.buildId;
    const next = { ...cur.tags };
    const meta = { ...(cur.tagsMeta ?? {}) };
    for (const t of tags as string[]) {
      // An own property only: a tag such as `constructor` is not Object.prototype's.
      const from = Object.hasOwn(next, t) ? next[t]! : null;
      if (from === buildId) continue;
      moved.push({ tag: t, from });
      next[t] = buildId;
      meta[t] = { at: nowS, by: p.sub };
    }
    const digests = await appendRecords(
      prov,
      moved.map((m) => ({
        stream: `template/${d0.id}`,
        kind: 'tag' as const,
        subject: p.sub,
        body: { tag: m.tag, buildId, before: m.from },
      })),
    );
    moved.forEach((m, i) => (records[m.tag] = digests[i]!));
    return { ...cur, tags: next, tagsMeta: meta };
  });
  if (moved.length > 0)
    await auditBestEffort(deps, 'template_tags_moved', d0.id, {
      subject: p.sub,
      decision: 'template_tags_moved',
    });
  return {
    status: 200,
    body: {
      templateId: d0.id,
      subject: p.sub,
      buildId,
      // `before`: what the tag named until now (null: it is new); an unchanged tag names its build.
      tags: (tags as string[]).map((t) => {
        const m = moved.find((x) => x.tag === t);
        return { tag: t, buildId, before: m ? m.from : buildId, record: records[t] ?? null };
      }),
    },
  };
}

/**
 * Remove a tag (§5.1): its build is never deleted and stays addressable by its build id. `default`
 * is moved, never removed: the bare id must resolve. A `tag` record with `buildId: null`.
 */
async function removeTemplateTag(ctx: RequestCtx, deps: CpDeps) {
  const { p, cat, prov, d0, own } = await ownTemplate(ctx, deps, 'removes its tags');
  const tag = ctx.params.tag ?? '';
  if (!TEMPLATE_ID_RE.test(tag))
    throw new CpError('invalid_request', `tag '${tag}' must match ${TEMPLATE_ID_RE.source}`);
  if (tag === 'default')
    throw new CpError(
      'invalid_request',
      'the default tag is moved (POST …/tags), never removed: the bare id must resolve',
    );
  let before = '';
  let record = '';
  await cat.update(d0.id, async (c) => {
    const cur = own(c);
    const b = Object.hasOwn(cur.tags, tag) ? cur.tags[tag] : undefined;
    if (b === undefined)
      throw new CpError('template_not_found', `no tag '${tag}' on this template`);
    before = b;
    const next = { ...cur.tags };
    const meta = { ...(cur.tagsMeta ?? {}) };
    delete next[tag];
    delete meta[tag];
    [record] = await appendRecords(prov, [
      {
        stream: `template/${d0.id}`,
        kind: 'tag',
        subject: p.sub,
        body: { tag, buildId: null, before },
      },
    ]);
    return { ...cur, tags: next, tagsMeta: meta };
  });
  await auditBestEffort(deps, 'template_tag_removed', d0.id, {
    subject: p.sub,
    decision: 'template_tag_removed',
  });
  return {
    status: 200,
    body: { templateId: d0.id, subject: p.sub, tag, buildId: null, before, record },
  };
}

type TemplateEdit = { field: 'visibility' | 'description'; value: string; before: string };

/**
 * Edit (§5.1): the owner, or an admin, changes a template's description or visibility. `private`
 * hides it from other subjects (they get 404, as for an id that does not exist) and refuses their
 * new use; their sandboxes and sessions already created keep running. Each field that changes is a
 * `visibility` record (the field, the new value and the one before), so every edit is on the chain.
 */
async function updateTemplate(ctx: RequestCtx, deps: CpDeps) {
  const { p, cat, prov, d0, own, trusted } = await ownTemplate(ctx, deps, 'edits it');
  const b = asRecord(ctx.body);
  if (b.visibility === undefined && b.description === undefined)
    throw new CpError('invalid_request', 'nothing to change: send visibility or description');
  if (b.visibility !== undefined && b.visibility !== 'private' && b.visibility !== 'deployment')
    throw new CpError('invalid_request', "visibility must be 'private' or 'deployment'");
  if (
    b.description !== undefined &&
    (typeof b.description !== 'string' || b.description.length > 1024)
  )
    throw new CpError('invalid_request', 'description must be a string of at most 1024 characters');
  // A JSON body can carry a lone surrogate (`"\ud800"`), which a provenance record cannot hold.
  if (typeof b.description === 'string' && LONE_SURROGATE_RE.test(b.description))
    throw new CpError('invalid_request', 'description must not hold a lone surrogate');
  const visibility = b.visibility as 'private' | 'deployment' | undefined;
  const description = b.description as string | undefined;
  let changes: TemplateEdit[] = [];
  const records: Record<string, string> = {};
  const after = await cat.update(d0.id, async (c) => {
    const cur = own(c);
    // A system-wide template stays deployment-visible until an admin demotes it (§6.1).
    if (visibility === 'private' && cur.systemWide === true)
      throw new CpError('system_wide', 'demote it first');
    // Self-attestation (subject-trust spec §6): a template with a self-attested build, registered
    // or on its way there, stays private until an admin trusts the record; refused as at create.
    if (
      visibility === 'deployment' &&
      cur.visibility !== 'deployment' &&
      cur.builds.some((x) => REUSABLE.has(x.status) && attestationOf(x, trusted) === 'self')
    )
      throw new CpError(
        'self_attested',
        'a self-attested template is private until an admin trusts its gate record (trustedGateRecords)',
      );
    changes = [];
    if (visibility !== undefined && visibility !== cur.visibility)
      changes.push({ field: 'visibility', value: visibility, before: cur.visibility });
    if (description !== undefined && description !== cur.description)
      changes.push({ field: 'description', value: description, before: cur.description });
    const digests = await appendRecords(
      prov,
      changes.map((c) => ({
        stream: `template/${d0.id}`,
        kind: 'visibility' as const,
        subject: p.sub,
        body: { field: c.field, value: c.value, before: c.before },
      })),
    );
    changes.forEach((c, i) => (records[c.field] = digests[i]!));
    return {
      ...cur,
      ...(visibility !== undefined ? { visibility } : {}),
      ...(description !== undefined ? { description } : {}),
    };
  });
  if (changes.length > 0)
    await auditBestEffort(deps, 'template_updated', d0.id, {
      subject: p.sub,
      decision: 'template_updated',
    });
  return {
    status: 200,
    body: {
      templateId: d0.id,
      subject: p.sub,
      visibility: after.visibility,
      description: after.description,
      changes: changes.map((c) => ({ ...c, record: records[c.field]! })),
    },
  };
}

/**
 * Transfer ownership (§5.2): an admin makes another enrolled subject the template's owner, for
 * example when its creator leaves. The new owner gets every owner action, and the quotas count it
 * as theirs from now on; sandboxes and sessions already made keep their own subjects. An `owner`
 * record names the admin, the new owner and the one before.
 *
 * A template the deployment declared (imported from SH_SANDBOX_TEMPLATES, owner null) is handed to
 * a subject the same way, `before: null`: its id otherwise blocks every self-serve create under it
 * (`409 template_exists`). The import runs once, into an empty catalog, so a restart does not take
 * it back.
 */
async function transferTemplateOwner(ctx: RequestCtx, deps: CpDeps) {
  const p = requireEnrolled(ctx, deps);
  if (!isAdmin(p))
    throw new CpError('forbidden', 'transferring a template requires the admin role');
  const { cat, prov } = writable(deps);
  const d0 = await visibleTemplate(deps, p, ctx.params.id ?? '');
  const owner = asRecord(ctx.body).owner;
  if (typeof owner !== 'string' || !MEMBER_SUBJECT_RE.test(owner))
    throw new CpError('invalid_request', `owner must be a subject, ${MEMBER_SUBJECT_FORMS}`);
  // The new owner must be able to act on it: enrolled now (the allow list, an admin, or the
  // members store), evaluated as a request of theirs would be.
  const m = await membershipNow(deps, owner, deps.identity.rolesFor(owner));
  if (!isEnrolledForSandbox(owner, m.roles, deps.config, m.enrolled))
    throw new CpError(
      'invalid_request',
      `${owner} is not enrolled: add them to SH_ALLOWED_SUBJECTS, or enroll them through /v1/subjects, first`,
    );
  let before = null as string | null;
  let record: string | null = null;
  const trusted = await trustedSet(deps);
  await cat.update(d0.id, async (cur) => {
    if (!cur) throw new CpError('template_not_found', 'no such template');
    before = cur.owner;
    if (before === owner) return cur;
    // Self-attestation (subject-trust spec §6): a subject's own gate record counts for that subject's
    // own templates only, so a template with a self-attested build, registered or on its way there,
    // is not handed to another subject until an admin trusts the record.
    if (cur.builds.some((x) => REUSABLE.has(x.status) && attestationOf(x, trusted) === 'self'))
      throw new CpError(
        'self_attested',
        "a self-attested template keeps its owner until an admin trusts its gate record (trustedGateRecords): the record counts for its submitter's own templates only",
      );
    [record] = await appendRecords(prov, [
      { stream: `template/${d0.id}`, kind: 'owner', subject: p.sub, body: { owner, before } },
    ]);
    return { ...cur, owner };
  });
  if (owner !== before) {
    await auditBestEffort(deps, 'template_owner_transferred', d0.id, {
      subject: p.sub,
      decision: 'template_owner_transferred',
    });
  }
  return { status: 200, body: { templateId: d0.id, subject: p.sub, owner, before, record } };
}

/**
 * POST /v1/templates/{id}/promote | demote (§6.1): admins only, idempotent, a `promote` record.
 *
 * A promotion covers every build of the template, later ones too (§6.2): its builds are charged to
 * nobody, and a new build of it is not gated by its owner's allowance. The owner keeps every owner
 * action. Only a template others can already use is promoted: deployment-visible in effect, and no
 * build on its way to use self-attested now. A demotion is refused for nothing (§13): running
 * leases stay, and the owner's next activation is judged against their allowance.
 */
async function setSystemWide(ctx: RequestCtx, deps: CpDeps, to: boolean) {
  const p = requireEnrolled(ctx, deps);
  if (!isAdmin(p))
    throw new CpError(
      'forbidden',
      "changing a template's system-wide state requires the admin role",
    );
  const { cat, prov } = writable(deps);
  const d0 = await visibleTemplate(deps, p, ctx.params.id ?? '');
  const trusted = await trustedSet(deps);
  let from = false;
  let record: string | null = null;
  await cat.update(d0.id, async (cur) => {
    if (!cur) throw new CpError('template_not_found', 'no such template');
    if (cur.owner === null)
      throw new CpError('invalid_request', 'a built-in template is already for everyone');
    from = cur.systemWide === true;
    if (from === to) return cur;
    if (
      to &&
      (effectiveVisibility(cur, trusted) !== 'deployment' ||
        cur.builds.some((x) => REUSABLE.has(x.status) && attestationOf(x, trusted) === 'self'))
    )
      throw new CpError(
        'not_shareable',
        'a system-wide template must be deployment-visible and deployment-attested',
      );
    [record] = await appendRecords(prov, [
      { stream: `template/${d0.id}`, kind: 'promote', subject: p.sub, body: { from, to } },
    ]);
    return { ...cur, systemWide: to };
  });
  if (record !== null) {
    const decision = to ? 'template_promoted' : 'template_demoted';
    await auditBestEffort(deps, decision, d0.id, { subject: p.sub, decision });
  }
  return {
    status: 200 as const,
    body: { templateId: d0.id, systemWide: to, subject: p.sub, record },
  };
}

/**
 * GET /v1/template-owners (self-serve templates §8.2, §13): for admins, each owner's templates that
 * have a registered default build, their kind and cost, and the memory allowance the owner needs
 * to activate all of them (the sum over the personal ones: a system-wide template is charged to
 * nobody). `allowance` is the owner's memoryFor now, or null where no allowance rule applies.
 * Declared templates (no owner) are not listed, nor an owner with nothing to activate.
 */
async function listTemplateOwners(ctx: RequestCtx, deps: CpDeps) {
  const p = requireEnrolled(ctx, deps);
  if (!isAdmin(p))
    throw new CpError('forbidden', 'listing template owners requires the admin role');
  const { cat, policy } = writable(deps);
  const { policy: pol } = await policy.current();
  const autoInstall = deps.config.workerTokens === true;
  type Owned = { id: string; kind: 'system' | 'personal'; buildId: string; costMib: number };
  const byOwner = new Map<string, Owned[]>();
  // neededMib (§8.2): what an allowance must cover so that --enable never writes one the owner
  // already exceeds. It is the union of each personal template's registered default build and
  // every personal build of the owner's that is chargeable now (a superseded one still leased or
  // running included), each worker once (a build with no worker yet, once per template and build
  // id), at its costMib.
  const nowS = seconds(deps);
  const hosts = hostViewsOf(deps);
  const busy = await busyWorkers(deps, nowS);
  const needed = new Map<string, Map<string, number>>();
  const need = (owner: string, d: TemplateDoc, b: TemplateBuild) => {
    const m = needed.get(owner) ?? new Map<string, number>();
    m.set(b.worker !== '' ? `w:${b.worker}` : `b:${d.id}/${b.buildId}`, costMib(b));
    needed.set(owner, m);
  };
  for (const d of await cat.list()) {
    if (d.owner === null) continue;
    if (isPersonal(d))
      for (const b of d.builds)
        if (hostManaged(b) && chargeable(b, nowS, hosts, busy)) need(d.owner, d, b);
    const def = resolveBuild(d, {});
    if (!def || def.status !== 'registered') continue;
    // Agrees with templateKind: the owner-null (built-in) templates were skipped above.
    const kind = isPersonal(d) ? 'personal' : 'system';
    if (kind === 'personal') need(d.owner, d, def);
    const list = byOwner.get(d.owner) ?? [];
    list.push({ id: d.id, kind, buildId: def.buildId, costMib: costMib(def) });
    byOwner.set(d.owner, list);
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const owners = [...byOwner.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([owner, templates]) => ({
      owner,
      templates: templates.sort((a, b) => cmp(a.id, b.id)),
      neededMib: [...(needed.get(owner)?.values() ?? [])].reduce((n, c) => n + c, 0),
      allowance: memoryFor(pol, owner, autoInstall),
    }));
  return { status: 200, body: { owners } };
}

/**
 * How `next` accepts more than `cur`, as one profile: a rule dropped from `requires`, the offline
 * gate no longer required, self-attestation (or its egress) turned on, an envelope bound raised or
 * removed, or the exact size changed or removed. Empty: `next` accepts no more than `cur`.
 */
function profileWidens(cur: Profile, next: Profile): string[] {
  const out: string[] = [];
  const req = new Set(next.requires);
  if (cur.requires.some((r) => !req.has(r))) out.push('requires');
  // As checkCreate reads it: absent means the offline gate is required.
  if (cur.requireOfflineGate !== false && next.requireOfflineGate === false)
    out.push('requireOfflineGate');
  if (cur.selfAttest !== true && next.selfAttest === true) out.push('selfAttest');
  if (cur.selfAttestEgress !== true && next.selfAttestEgress === true) out.push('selfAttestEgress');
  const a = cur.envelope;
  const b = next.envelope;
  if (
    b.maxGuestMb > a.maxGuestMb ||
    b.maxVcpus > a.maxVcpus ||
    b.maxWorkspaceMb > a.maxWorkspaceMb ||
    (a.exact !== undefined &&
      (b.exact === undefined ||
        b.exact.guestMb !== a.exact.guestMb ||
        b.exact.vcpus !== a.exact.vcpus))
  )
    out.push('envelope');
  return out;
}

/**
 * The policy fields a change widens: a gate record trusted that was not, a registry allowed that
 * was not, a registry's repository list that gains an entry or is dropped (no list allows every
 * repository), a profile added or loosened (profileWidens), or a default profile that accepts more
 * than the one it replaces. Registries and their keys compare case-insensitively, as the policy
 * reads them. A profile removed, and every quota change, is not a widening.
 */
function policyWidens(cur: Policy, next: Policy, own: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const [name, n] of Object.entries(next.profiles)) {
    const c = Object.hasOwn(cur.profiles, name) ? cur.profiles[name] : undefined;
    if (!c) out.push(`profiles.${name} (new)`);
    else for (const f of profileWidens(c, n)) out.push(`profiles.${name}.${f}`);
  }
  // Nothing ranks profiles: a new default must accept no more than the old one did.
  if (next.defaultProfile !== cur.defaultProfile) {
    const oldDefault = Object.hasOwn(cur.profiles, cur.defaultProfile)
      ? cur.profiles[cur.defaultProfile]
      : undefined;
    const newDefault = next.profiles[next.defaultProfile]!;
    if (!oldDefault || profileWidens(oldDefault, newDefault).length) out.push('defaultProfile');
  }
  const trusted = new Set(cur.trustedGateRecords);
  if (next.trustedGateRecords.some((g) => !trusted.has(g))) out.push('trustedGateRecords');
  const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
  const regs = lower(cur.allowedRegistries);
  if (next.allowedRegistries.some((r) => !regs.has(r.toLowerCase()))) out.push('allowedRegistries');
  // Each registry's effective list, as admitBuild reads it: the union of the lists of every key
  // that names it in any case, so a second key in another case can't widen it unseen.
  const repos = (m: Record<string, string[]> | undefined) => {
    const out = new Map<string, Set<string>>();
    for (const [k, v] of Object.entries(m ?? {})) {
      const reg = k.toLowerCase();
      const set = out.get(reg) ?? new Set<string>();
      for (const x of v) set.add(x);
      out.set(reg, set);
    }
    return out;
  };
  const was = repos(cur.allowedRepositories);
  const now = repos(next.allowedRepositories);
  const nextRegs = lower(next.allowedRegistries);
  for (const [reg, list] of was) {
    // A registry dropped from allowedRegistries takes its list with it (policyProblems requires
    // the key's registry to be allowed), and the list keeps binding only where a host owns the
    // registry (`own`, by hash): its images are admitted as `<default>` (#1141), so the list is
    // all that restricts them. With no host owning it -- or `<default>` itself no longer allowed
    // -- dropping both is a pure narrowing.
    if (!nextRegs.has(reg) && (!nextRegs.has('<default>') || !own.has(registryHash(reg)))) continue;
    const n = now.get(reg);
    if (!n || [...n].some((x) => !list.has(x))) {
      out.push('allowedRepositories');
      break;
    }
  }
  return out;
}

/**
 * Per-store count of in-flight `createSandbox` calls within this process (#1094). A burst of
 * concurrent creates otherwise piles up policy reads, readiness scans, activation simulations and
 * store writes in the V8 heap simultaneously; excess requests fail fast with 503 `server_busy`
 * and `Retry-After: 1` instead of queueing unboundedly in memory.
 */
const inFlightCreates = new WeakMap<SandboxStore, number>();
const CREATE_BUSY_RETRY_S = 1;

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,255}$/;
/** How long a completed key replays its sandbox. */
const IDEMPOTENCY_TTL_S = 86_400;
/**
 * How long a `pending` claim holds its key past its holder's last heartbeat (#1094). Only a live
 * process completes or releases a claim, so a replica that dies mid-create (the exit-139 crash in
 * #1094) leaves the key pending; with the full TTL every retry would answer
 * `idempotency_in_flight` for a day. A live holder renews the claim every
 * IDEMPOTENCY_HEARTBEAT_MS for as long as its create runs -- one queued behind the template's
 * other creates included -- so only a holder that stopped beating loses the key. Like
 * CLAIM_GRACE_MS for turns, not a setting.
 */
const IDEMPOTENCY_PENDING_TTL_S = 60;
/** A third of the pending TTL, so two beats in a row can be lost before the claim lapses. */
const IDEMPOTENCY_HEARTBEAT_MS = 20_000;
const IDEMPOTENCY_IN_FLIGHT_RETRY_S = 1;

function parseIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw new CpError(
      'invalid_request',
      'Idempotency-Key must be 1..255 ASCII characters matching [A-Za-z0-9._:-]',
    );
  }
  return trimmed;
}

function sandboxCreateFingerprint(input: {
  template: string;
  activate: boolean;
  name: string;
  labels: Record<string, string>;
  mode: SandboxModeName;
  idleTimeoutS: number;
  cacheDropS: number;
  idleLifetimeS: number;
}): string {
  return sha256Hex(canonicalJson(input));
}

/** `GET /v1/quota`'s answer (template lifecycle spec §6.2; self-serve templates §5.2). */
export interface QuotaView {
  subject: string;
  templates: { limit: number; used: number };
  buildsQueued: { limit: number; used: number };
  active: { limit: number; used: number };
  owned: { limit: number; used: number };
  quotaSource: 'subject' | 'default';
  ownedSource: 'subject' | 'default';
  memory: {
    limitMib: number;
    usedMib: number;
    source: MemoryAllowance['source'];
    charged: Charge[];
  } | null;
  sandboxes?: { limit: number; used: number; source: SandboxCap['source'] };
}

/**
 * SBX0's live-sandbox cap for `sub` and its live sandboxes: shown where it applies (the sandbox
 * profile), so a client sees it before a create is refused by it; undefined elsewhere. The cap is
 * the one a create enforces (#1208): `sub`'s quota `sandboxes` under `pol`, else the default's,
 * within the deployment's SH_SANDBOX_MAX_PER_SUBJECT; without a policy, that setting alone.
 */
export async function liveSandboxCap(
  deps: CpDeps,
  sub: string,
  pol?: Policy,
): Promise<QuotaView['sandboxes']> {
  if (!deps.config.sandbox || !deps.sandboxes) return undefined;
  const nowS = seconds(deps);
  const live = (await deps.sandboxes.listByOwner(sub, nowS)).filter((r) => isLive(r, nowS));
  const ceiling = deps.config.sandbox.maxPerSubject;
  const cap: SandboxCap = pol
    ? sandboxCapFor(pol, sub, ceiling)
    : { limit: ceiling, source: 'settings' };
  return { limit: cap.limit, used: live.length, source: cap.source };
}

/**
 * One subject's quotas and their use under the policy `pol`: what `GET /v1/quota` answers, and
 * what `GET /v1/me/settings` reads its quota entries from, so the two never disagree. Only `sub`'s
 * own values: its override (if any) is resolved here, and no other subject's is read out.
 */
export async function quotaView(deps: CpDeps, sub: string, pol: Policy): Promise<QuotaView> {
  const { cat } = writable(deps);
  const quota = quotaFor(pol, sub);
  const u = await usage(cat, sub);
  const nowS = seconds(deps);
  const docs = await cat.list();
  const autoInstall = deps.config.workerTokens === true;
  // The builds this subject holds a live lease on (§6.3) that `active` bounds, as activate counts.
  const active = leasedBy(docs, sub, nowS, pol, autoInstall).length;
  // The memory allowance (self-serve templates §5.2): null when no allowance rule applies.
  const allowance = memoryFor(pol, sub, autoInstall);
  let memory: QuotaView['memory'] = null;
  if (allowance) {
    const charged = chargedTo(docs, sub, nowS, hostViewsOf(deps), await busyWorkers(deps, nowS));
    memory = {
      limitMib: allowance.limitMib,
      usedMib: charged.reduce((n, x) => n + x.costMib, 0),
      source: allowance.source,
      charged,
    };
  }
  const sandboxes = await liveSandboxCap(deps, sub, pol);
  return {
    subject: sub,
    templates: { limit: quota.templates, used: u.templates },
    buildsQueued: { limit: quota.buildsQueued, used: u.buildsQueued },
    active: { limit: quota.active, used: active },
    owned: { limit: quota.owned, used: u.owned },
    // Whether this subject has an admin-set quota (§5.2) or the deployment default; owned has
    // its own, as an override may leave it to the default.
    quotaSource: pol.quotaBySubject?.[sub] ? 'subject' : 'default',
    ownedSource: ownedSource(pol, sub),
    memory,
    ...(sandboxes ? { sandboxes } : {}),
  };
}

/**
 * `PUT /v1/policy` (`dryRun` false) and `POST /v1/policy/dry-run` (`dryRun` true, #1206): one
 * path, so a dry run makes every check the write makes, in its order (the admin role, validation,
 * `expect`'s form, then under the policy lock the compare-and-set, the live-sandbox caps within
 * the deployment's (#1208), the widening check and the system-wide trust check) and refuses
 * exactly as the write would. Past the checks the write stores the policy, records it and audits
 * it; the dry run does none of these, and answers the digest the write would produce and the
 * builds it would narrow to private.
 */
async function writePolicy(ctx: RequestCtx, deps: CpDeps, dryRun: boolean) {
  const p = requireEnrolled(ctx, deps);
  if (!isAdmin(p)) throw new CpError('forbidden', 'setting the policy requires the admin role');
  const store = policyStore(deps);
  // policyWriteProblems: policyProblems, and the checks a new policy must pass that a stored one
  // need not (a profile requiring X15 sets envelope.exact, #1081; envelope.exact within the
  // profile's maximums, #1206).
  const bad = policyWriteProblems(ctx.body);
  if (bad.length) throw new CpError('invalid_request', bad.join('; '));
  // A compare-and-set (`?expect=`, the `digest` GET /v1/policy answered): the policy is written
  // only if it is still the one the client read, else 409 policy_changed with nothing written or
  // recorded, so a quota or policy another admin wrote meanwhile is never replaced unseen.
  // Without it, the policy is stored as sent.
  const expectRaw = ctx.query.get('expect');
  if (expectRaw !== null && !/^sha256:[0-9a-f]{64}$/.test(expectRaw))
    throw new CpError('invalid_request', "expect must be a policy digest, 'sha256:<64 hex>'");
  // The check and the write are one step (policyLock): a PUT built from an older policy can't
  // pass the widening check against it and then land after a settings admin's narrowing,
  // re-adding the trust that removed.
  const { policy, record, narrowed } = await policyLock(store).run('policy', async () => {
    const before = (await store.current()).policy;
    const now = policyDigest(before);
    if (expectRaw !== null && expectRaw !== now)
      throw new CpError(
        'policy_changed',
        'the policy changed since it was read: nothing written; read it again, then write',
        undefined,
        { digest: now },
      );
    // The live-sandbox caps (#1208) within the deployment's, as PUT /v1/quota checks them: after
    // the compare-and-set, so they are checked against the policy the client read.
    if (deps.config.sandbox) {
      const over = sandboxCapProblems(
        ctx.body as Policy,
        before,
        deps.config.sandbox.maxPerSubject,
      );
      if (over.length) throw new CpError('invalid_request', over.join('; '));
    }
    // Widening what the policy trusts is the same kind of act as widening access (enrollment and
    // roles spec, decision 1): an admin by an API grant may narrow the policy and change its
    // quotas, but adding a trusted gate record, a registry or a repository needs an admin named
    // in the settings. Without a members store every admin is one.
    const widened = policyWidens(before, ctx.body as Policy, ownRegistryHashes(deps));
    if (widened.length && deps.members && !deps.members.bootstrap.admins.includes(p.sub))
      throw new CpError(
        'forbidden',
        `widening ${widened.join(', ')} requires an admin named in the settings (SH_ADMIN_SUBJECTS)`,
      );
    // Self-attestation: a record whose trust this removes narrows its deployment-visible
    // templates to private on read. Name each narrowed build in the policy record, so nothing is
    // silent. The policy itself is what the admin sent, every field kept as sent.
    const was = new Set(before.trustedGateRecords);
    const after = new Set((ctx.body as Policy).trustedGateRecords);
    // A system-wide template stays deployment-visible and deployment-attested, as its promotion
    // required (#1168): a trust removal that would make one of its builds self-attested would
    // leave it private in effect while charged to nobody. Refused, nothing written: demote it
    // first.
    if ([...was].some((g) => !after.has(g)) && deps.templates) {
      const pinned = (await deps.templates.list())
        .filter(
          (d) =>
            d.systemWide === true &&
            d.builds.some(
              (x) =>
                REUSABLE.has(x.status) &&
                attestationOf(x, was) !== 'self' &&
                attestationOf(x, after) === 'self',
            ),
        )
        .map((d) => d.id)
        .sort();
      if (pinned.length)
        throw new CpError(
          'system_wide',
          `removing that trust would make system-wide template${pinned.length > 1 ? 's' : ''} ` +
            `${pinned.join(', ')} self-attested: demote ${pinned.length > 1 ? 'them' : 'it'} first`,
          undefined,
          { templates: pinned },
        );
    }
    const narrowed: { template: string; buildId: string }[] = [];
    if ([...was].some((g) => !after.has(g)) && deps.templates)
      for (const d of await deps.templates.list())
        if (effectiveVisibility(d, was) === 'deployment')
          for (const x of d.builds)
            if (
              x.status === 'registered' &&
              attestationOf(x, was) === 'deployment' &&
              attestationOf(x, after) === 'self'
            )
              narrowed.push({ template: d.id, buildId: x.buildId });
    // A dry run stops here, every check made: the sent policy is not stored, recorded or audited.
    // (On a deployment that has never stored one, store.current() above recorded the default, as
    // GET's does.)
    if (dryRun) return { policy: ctx.body as Policy, record: undefined, narrowed };
    const set = await store.set(
      ctx.body as Policy,
      p.sub,
      narrowed.length ? { narrowed } : undefined,
    );
    return { ...set, narrowed };
  });
  if (dryRun)
    return {
      status: 200,
      body: {
        dryRun: true,
        policy,
        digest: policyDigest(policy),
        ...(narrowed.length ? { narrowed } : {}),
      },
    };
  await auditBestEffort(deps, 'policy_set', 'policy', { subject: p.sub, decision: 'policy_set' });
  return {
    status: 200,
    body: {
      policy,
      digest: policyDigest(policy),
      record,
      ...(narrowed.length ? { narrowed } : {}),
    },
  };
}

export const SANDBOX_HANDLERS: Record<string, Handler> = {
  // The template reads (template lifecycle spec §4), on every route profile (§4.1): on `harness`
  // and `combined` requireReader admits any logged-in subject. The worker id is deployment
  // plumbing; a client names a template, never a worker.
  listTemplates: async (ctx, deps) => {
    const p = requireReader(ctx, deps.config);
    const docs = await visibleTemplates(deps, p);
    const live = await readinessFacts(deps);
    const templates = docs.map((d) => templateBody(d, live, false));
    // Per-host limits and use (§4, §6.2), from the host agents' inventories (host-handlers.ts): an
    // empty list means "no host reports", never "no limit".
    return { status: 200, body: { templates, hosts: hostsBlock(deps, live) } };
  },

  listTemplateTags: async (ctx, deps) => {
    const p = requireReader(ctx, deps.config);
    const d = await visibleTemplate(deps, p, ctx.params.id ?? '');
    const tags = Object.entries(d.tags)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tag, buildId]) => {
        const m = d.tagsMeta && Object.hasOwn(d.tagsMeta, tag) ? d.tagsMeta[tag] : undefined;
        return { tag, buildId, assignedAt: m?.at ?? d.createdAt, assignedBy: m?.by ?? d.owner };
      });
    return { status: 200, body: { tags } };
  },

  getTemplate: async (ctx, deps) => {
    const p = requireReader(ctx, deps.config);
    const d = await visibleTemplate(deps, p, ctx.params.id ?? '');
    return { status: 200, body: templateBody(d, await readinessFacts(deps), true) };
  },

  listTemplateBuilds: async (ctx, deps) => {
    const p = requireReader(ctx, deps.config);
    const d = await visibleTemplate(deps, p, ctx.params.id ?? '');
    const live = await readinessFacts(deps);
    const kept = keptActive(d);
    return {
      status: 200,
      body: { builds: d.builds.map((b) => buildBody(d, b, live, true, kept)) },
    };
  },

  getTemplateBuild: async (ctx, deps) => {
    const p = requireReader(ctx, deps.config);
    const d = await visibleTemplate(deps, p, ctx.params.id ?? '');
    const ref = ctx.params.build ?? '';
    const b = buildByRef(d.builds, ref);
    if (!b) throw new CpError('template_not_found', 'no such build of this template');
    return { status: 200, body: buildBody(d, b, await readinessFacts(deps), true) };
  },

  // Self-serve create (§4, §8.1), a new build of one's own template, and cancel (§5.1).
  createTemplate: (ctx, deps) => createBuild(ctx, deps, false),
  createTemplateBuild: (ctx, deps) => createBuild(ctx, deps, true),
  cancelTemplateBuild: cancelBuild,
  retireTemplate,
  retireTemplateBuild,
  rejectTemplateBuild,

  // The owner's and the admin's actions (§5.1-§5.2): tags, edits and owner transfer.
  moveTemplateTags,
  removeTemplateTag,
  updateTemplate,
  transferTemplateOwner,
  promoteTemplate: (ctx, deps) => setSystemWide(ctx, deps, true),
  demoteTemplate: (ctx, deps) => setSystemWide(ctx, deps, false),
  listTemplateOwners,

  // Activation leases (§6.3): take or renew, and release.
  activateTemplate: activate,
  deactivateTemplate: deactivate,

  // The policy (§8): any enrolled client reads it; only an admin sets it, and each set is a
  // `policy` record naming who.
  getPolicy: async (ctx, deps) => {
    requireReader(ctx, deps.config);
    const { policy, record } = await policyStore(deps).current();
    // The general-gate schema rides along, so a client's dry run applies X1.offline as this
    // deployment does. So do the rules a profile can require, each with what it means (#1131):
    // beside the policy, not in it, so its digest is unchanged.
    const gateRecordSchema = deps.config.sandbox?.gateRecordSchema ?? DEFAULT_GATE_RECORD_SCHEMA;
    return {
      status: 200,
      body: {
        policy,
        digest: policyDigest(policy),
        record,
        gateRecordSchema,
        rules: profileRuleDescriptions(),
      },
    };
  },

  // Effective settings spec §2: admins only, on both profiles. The policy is read as getPolicy reads
  // it (its digest and record), only where a template store is kept; the hosts as their agents last
  // reported to this replica. Every value goes through effectiveSettings' secret rule. `version`
  // (#1345) is the value GET /v1/discovery advertises, null included, so a saved answer names the
  // control plane that gave it; not a setting, so not an entry of `settings`. The `runtime` block
  // (#1332) is this replica's heap and own cgroup's memory, measured now: beside the settings, not
  // among them, so no secret rule, settings hash or policy digest is involved.
  getAdminSettings: async (ctx, deps) => {
    const p = requireEnrolled(ctx, deps);
    if (!isAdmin(p)) throw new CpError('forbidden', 'reading the settings requires the admin role');
    const cur = deps.policy ? await deps.policy.current() : undefined;
    const settings = effectiveSettings({
      config: deps.config,
      stored: deps.policy !== undefined && deps.provenance !== undefined,
      ...(cur ? { policy: cur.policy } : {}),
      hosts: deps.hosts?.all() ?? [],
      ...(deps.hostLimits ? { hostLimits: deps.hostLimits.all() } : {}),
    });
    return {
      status: 200,
      body: {
        schema: SETTINGS_SCHEMA,
        version: deps.config.version ?? null,
        policy: cur ? { digest: policyDigest(cur.policy), record: cur.record } : null,
        settings,
        runtime: await runtimeRead(seconds(deps), deps.cgroupDir, deps.procDir),
      },
    };
  },

  putPolicy: (ctx, deps) => writePolicy(ctx, deps, false),
  dryRunPolicy: (ctx, deps) => writePolicy(ctx, deps, true),

  /**
   * Admin quotas (§5.2): `PUT /v1/quota/default` sets the deployment default, `PUT
   * /v1/quota/{subject}` one subject's override; a body of `null` for a subject removes its
   * override. Each is a policy change: a new `policy` record (the whole policy, as `PUT /v1/policy`
   * writes), so the chain shows who set which quota when. Enforced at once.
   */
  putQuota: async (ctx, deps) => {
    const p = requireEnrolled(ctx, deps);
    if (!isAdmin(p)) throw new CpError('forbidden', 'setting quotas requires the admin role');
    const store = policyStore(deps);
    const subject = ctx.params.subject ?? '';
    const isDefault = subject === 'default';
    // A test user (SH_TEST_USERS, ADR-0045) is a target too, on a deployment that mints it: so
    // per-user quotas can be tried there (#1170). Elsewhere `test:<n>` is refused as before.
    const testUsers = deps.config.testUsers ?? 0;
    if (
      !isDefault &&
      !MEMBER_SUBJECT_RE.test(subject) &&
      !namesEnrolledTestUser([subject], testUsers)
    )
      throw new CpError(
        'invalid_request',
        `the quota's target is 'default' or a subject, ${MEMBER_SUBJECT_FORMS}` +
          (testUsers > 0 ? `, or a test user, test:1 to test:${testUsers}` : ''),
      );
    if (isDefault && ctx.body === null)
      throw new CpError('invalid_request', 'the default quota is set, never removed');
    // Stored as the counters alone: a key beyond them is refused, never kept in the policy. A
    // body may name only some (§5.1); change fills the others.
    const body = ctx.body === null ? null : quotaBody(ctx.body);
    // A compare-and-set (`?expect=`, JSON: the quota the client read, null for no override): the
    // write is made only if the target's quota is that value now, else 409 quota_changed with
    // nothing written, so another admin's change in between is never overwritten unseen.
    const expectRaw = ctx.query.get('expect');
    let expected: Policy['quota'] | null | undefined;
    if (expectRaw !== null) {
      let v: unknown;
      try {
        v = JSON.parse(expectRaw);
      } catch {
        throw new CpError('invalid_request', 'expect must be a quota, or null, as JSON');
      }
      // Still a full quota, as read: the three counters, owned and memoryMib when set.
      expected = v === null ? null : (quotaBody(v) as Policy['quota']);
      const whole = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
      if (
        expected !== null &&
        (![expected.templates, expected.buildsQueued, expected.active].every(whole) ||
          (expected.owned !== undefined && !whole(expected.owned)) ||
          (expected.memoryMib !== undefined && !whole(expected.memoryMib)))
      )
        throw new CpError('invalid_request', 'expect must hold whole numbers, as a quota does');
    }
    // The read, the change and the write are one step of the policy store (update), so a quota or
    // policy another admin writes meanwhile is never dropped by this write.
    let before: unknown;
    let next!: Policy;
    const change = (cur: Policy): Policy => {
      next = { ...cur, quotaBySubject: { ...(cur.quotaBySubject ?? {}) } };
      // A counter the body leaves out (§5.1): templates, buildsQueued and active keep the target's
      // override's, else, for a subject with no override yet, the default's. owned, memoryMib and
      // sandboxes keep the target's own only, so a new override never copies the default's: they
      // go on falling back to it.
      const target = isDefault ? cur.quota : cur.quotaBySubject?.[subject];
      const fill = (b: Partial<Policy['quota']>): Policy['quota'] => {
        const base = target ?? cur.quota;
        // Given means present, a bad value (null too) included: policyProblems refuses it.
        const or = <K extends keyof Policy['quota']>(k: K, from: Partial<Policy['quota']> = {}) =>
          k in b ? b[k] : from[k];
        const owned = or('owned', target);
        const memoryMib = or('memoryMib', target);
        const sandboxes = or('sandboxes', target);
        return {
          templates: or('templates', base) as number,
          buildsQueued: or('buildsQueued', base) as number,
          active: or('active', base) as number,
          ...(owned !== undefined ? { owned } : {}),
          ...(memoryMib !== undefined ? { memoryMib } : {}),
          ...(sandboxes !== undefined ? { sandboxes } : {}),
        };
      };
      if (isDefault) {
        before = cur.quota;
        next.quota = fill(body!);
      } else {
        before = target ?? null;
        if (body === null) delete next.quotaBySubject![subject];
        else next.quotaBySubject![subject] = fill(body);
      }
      if (expected !== undefined && !sameQuota(before as Policy['quota'] | null, expected))
        throw new CpError(
          'quota_changed',
          `${subject}'s quota changed since it was read: nothing written; read it again, then write`,
        );
      if (Object.keys(next.quotaBySubject!).length === 0) delete next.quotaBySubject;
      const bad = policyProblems(next);
      // A live-sandbox cap (#1208) stays within the deployment's: SH_SANDBOX_MAX_PER_SUBJECT is the
      // most any user may have, and only the operator raises it.
      if (!bad.length && deps.config.sandbox)
        bad.push(...sandboxCapProblems(next, cur, deps.config.sandbox.maxPerSubject));
      if (bad.length) throw new CpError('invalid_request', bad.join('; '));
      return next;
    };
    // It also takes PUT /v1/policy's lock (policyLock): that PUT reads, checks and writes as
    // separate store calls, and a quota written between its read and its write would be replaced,
    // unseen, by the policy it sends.
    const { record } = await policyLock(store).run('policy', () => store.update(change, p.sub));
    await auditBestEffort(deps, 'quota_set', subject, { subject: p.sub, decision: 'quota_set' });
    return {
      status: 200,
      body: {
        target: subject,
        subject: p.sub,
        quota: isDefault ? next.quota : (next.quotaBySubject?.[subject] ?? null),
        before,
        policy: policyDigest(next),
        record,
      },
    };
  },

  getQuota: async (ctx, deps) => {
    const p = requireReader(ctx, deps.config);
    const { policy } = writable(deps);
    const { policy: pol } = await policy.current();
    return { status: 200, body: await quotaView(deps, p.sub, pol) };
  },

  createSandbox: async (ctx, deps) => {
    const p = requireEnrolled(ctx, deps);
    const { cfg, store } = service(deps);
    const idempotencyKey = parseIdempotencyKey(ctx.idempotencyKey);
    // Before anything is read or written: a create on an already-active build takes no lease, so
    // this is what maintenance stops (#1066). It runs ahead of the busy gate, so a burst during
    // maintenance gets the actionable `maintenance` answer rather than `server_busy`.
    await refuseInMaintenance(deps, 'no sandbox is created');
    // No await between this read and the increment below, so concurrent creates cannot race past
    // the bound. The gate comes before the Idempotency-Key claim, so a busy answer takes no claim.
    const activeCreates = inFlightCreates.get(store) ?? 0;
    if (activeCreates >= cfg.maxConcurrentCreates) {
      throw new CpError(
        'server_busy',
        'too many concurrent sandbox creations are in flight; retry after the wait',
        undefined,
        undefined,
        CREATE_BUSY_RETRY_S,
      );
    }
    inFlightCreates.set(store, activeCreates + 1);
    try {
      const b = asRecord(ctx.body);
      if (typeof b.template !== 'string')
        throw new CpError('invalid_request', 'template is required');
      if (b.activate !== undefined && typeof b.activate !== 'boolean')
        throw new CpError('invalid_request', 'activate must be true or false');
      // The reference as named; a replica set's member is chosen below, by the new id (plan 5, D6).
      const named = await resolveForUse(deps, p, b.template);
      if (b.name !== undefined && (typeof b.name !== 'string' || !NAME_RE.test(b.name))) {
        throw new CpError('invalid_request', `name must match ${NAME_RE}`);
      }
      const labels = parseLabels(b.labels);
      const mode = b.mode === undefined ? 'per-exec' : parseMode(b.mode, cfg);
      const idleTimeoutS = parseIdleTimeout(b.idleTimeoutS, cfg);
      const cacheDropS = parseCacheDrop(b.cacheDropS, cfg);
      const idleLifetimeS = parseLifetime(b.idleLifetimeS, cfg);
      const name = (b.name as string | undefined) ?? '';
      const activate = b.activate !== false;
      let now = seconds(deps);

      let fingerprint: string | undefined;
      if (idempotencyKey !== undefined) {
        fingerprint = sandboxCreateFingerprint({
          template: b.template,
          activate,
          name,
          labels,
          mode,
          idleTimeoutS,
          cacheDropS,
          idleLifetimeS,
        });
        const claim = await store.claimIdempotency(
          p.sub,
          idempotencyKey,
          fingerprint,
          now,
          IDEMPOTENCY_PENDING_TTL_S,
        );
        if (claim.outcome === 'conflict') {
          throw new CpError(
            'idempotency_conflict',
            'Idempotency-Key was already used with different request parameters',
          );
        }
        if (claim.outcome === 'in_flight') {
          throw new CpError(
            'idempotency_in_flight',
            'a request with this Idempotency-Key is already in progress',
            undefined,
            undefined,
            IDEMPOTENCY_IN_FLIGHT_RETRY_S,
          );
        }
        if (claim.outcome === 'replay') {
          const existing = await store.get(claim.sandboxId, now);
          // A replay answers the create it repeats: a sandbox that has since ended (deleted or
          // expired) is not one, and a 201 naming it would read as a fresh, ready sandbox.
          if (!existing || existing.owner !== p.sub || !isLive(existing, now)) {
            throw new CpError(
              'idempotency_conflict',
              'the sandbox created for this Idempotency-Key has ended; send the create with a new key',
            );
          }
          return {
            status: 201,
            headers: { 'Idempotency-Replayed': 'true' },
            body: sandboxBody(viewOf(existing, now), cfg),
          };
        }
      }

      // The claim's heartbeat: while this create runs, however long it queues, its key stays
      // in flight; it stops with the create, so a holder that dies stops renewing (#1094).
      const heartbeat =
        idempotencyKey !== undefined && fingerprint !== undefined
          ? setInterval(() => {
              void store
                .refreshIdempotency(
                  p.sub,
                  idempotencyKey,
                  fingerprint,
                  seconds(deps),
                  IDEMPOTENCY_PENDING_TTL_S,
                )
                .catch(() => {});
            }, IDEMPOTENCY_HEARTBEAT_MS)
          : undefined;
      heartbeat?.unref();
      // Set once the record is stored and not rolled back: from then on a sandbox exists, so a
      // failure must not release the claim -- a retry with the key would create a second one.
      let stored = false;
      try {
        // Drawn after the Idempotency-Key claim, so a replay reads nothing more (review N5), and
        // before the choice, which it keys (plan 5, D6); requireActive reads the choice's facts.
        const id = sandboxId(deps.newId());
        const template = await chooseForUse(deps, named, id);
        await requireActive(deps, p, template, activate);
        // The record's clock reads after activation, as it did before the claim moved ahead of it.
        now = seconds(deps);
        // Create does no I/O to the worker: the first Exec creates the workspace, and wsk being the
        // sandbox's own id is what makes a new sandbox always start empty (spec §5.1).
        const rec: SandboxRecord = {
          id,
          owner: p.sub,
          tenant: p.tenant,
          name,
          template: template.id,
          worker: template.worker,
          buildId: template.buildId,
          wsk: id,
          labels,
          createdAt: now,
          expiresAt: now + idleLifetimeS,
          idleLifetimeS,
          // The login's group mark (#1282), stamped where the owner's token cannot go: the
          // egress credential lookup re-evaluates the owner server-side and would otherwise
          // refuse a group-enrolled owner whose only enrollment is this claim.
          ...(p.idpEnrolled === true ? { ownerIdpEnrolled: true } : {}),
          mode,
          idleTimeoutS,
          ...(cacheDropS ? { cacheDropS } : {}),
          // Per-exec is epoch 0, as every sandbox made before modes existed is. A lease mode starts at
          // 1 (ruling R8): the worker serves every epoch-0 Exec as unversioned per-Exec, so a lease at
          // 0 could never be served. At 1 it is served per-Exec only until the first set_mode makes
          // the workspace's epoch known (spec §8.2), which the client sends right after create.
          modeEpoch: mode === 'per-exec' ? 0 : 1,
        };
        // The caller's live-sandbox cap (#1208): its quota's `sandboxes`, else the default's,
        // within the deployment's SH_SANDBOX_MAX_PER_SUBJECT; that setting alone without a policy.
        const perSubject = deps.policy
          ? sandboxCapFor((await deps.policy.current()).policy, p.sub, cfg.maxPerSubject).limit
          : cfg.maxPerSubject;
        const outcome = await createUnlessEnded(deps, template, () =>
          store.create(rec, { perSubject, total: cfg.maxTotal, retentionS: cfg.retentionS }, now),
        );
        if (outcome === 'quota_subject') {
          throw new CpError('quota_exceeded', `at most ${perSubject} live sandboxes per user`);
        }
        if (outcome === 'quota_total') {
          throw new CpError('quota_exceeded', 'the sandbox service is at capacity');
        }
        if (outcome === 'name_conflict') {
          throw new CpError('name_conflict', `you already have a live sandbox named '${rec.name}'`);
        }
        stored = true;
        await audit(deps, p.sub, id, 'sandbox_created');
        // Its lease (§7.1): the caller's live lease on the build, by the activate record that granted it.
        const lease = liveLeases(template.build, now).find((l) => l.subject === p.sub);
        // Every sandbox has its start record (§7.1): one whose record could not be written is undone
        // before the error answers (500, as a failed append answers on every route), so the client,
        // which never learned the id, is left nothing to clean up and may simply retry (#806).
        try {
          await sandboxCreated(deps, rec, p.sub, lease?.record ?? null);
        } catch (err) {
          await rollBackCreate(deps, store, rec, p.sub);
          stored = false;
          throw err;
        }
        if (idempotencyKey !== undefined && fingerprint !== undefined) {
          // The sandbox exists and is recorded, so the answer is 201 even if this write fails: a
          // lost completion only means a retry after the pending grace creates again, where failing
          // here would lose this answer -- the very case the key is for.
          await store
            .completeIdempotency(p.sub, idempotencyKey, fingerprint, rec.id, now, IDEMPOTENCY_TTL_S)
            .catch((err: unknown) =>
              console.error(
                `[control-plane] recording sandbox ${rec.id} against its Idempotency-Key failed: ` +
                  (err as Error).message,
              ),
            );
        }
        return { status: 201, body: sandboxBody(viewOf(rec, now), cfg) };
      } catch (err) {
        if (!stored && idempotencyKey !== undefined && fingerprint !== undefined) {
          await store.releaseIdempotency(p.sub, idempotencyKey, fingerprint).catch(() => {});
        }
        throw err;
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      const remaining = (inFlightCreates.get(store) ?? 1) - 1;
      if (remaining <= 0) inFlightCreates.delete(store);
      else inFlightCreates.set(store, remaining);
    }
  },

  listSandboxes: async (ctx, deps) => {
    const p = requireEnrolled(ctx, deps);
    const { cfg, store } = service(deps);
    // Presence, not value, is what needs the role (RouteSpec.adminOnlyQuery), as with ?owner=.
    const all = ctx.query.get('all');
    if (all !== null && !isAdmin(p))
      throw new CpError('forbidden', '?all= requires the admin role');
    if (all !== null && all !== '1') throw new CpError('invalid_request', "all must be '1'");
    const state = ctx.query.get('state');
    if (state !== null && state !== 'ready' && state !== 'terminated') {
      throw new CpError('invalid_request', "state must be 'ready' or 'terminated'");
    }
    const now = seconds(deps);
    const recs = all ? await store.listAll(now) : await store.listByOwner(p.sub, now);
    const sandboxes = recs
      .map((r) => viewOf(r, now))
      .filter((v) => state === null || v.state === state)
      .map((v) => sandboxBody(v, cfg));
    return { status: 200, body: { sandboxes } };
  },

  getSandbox: async (ctx, deps) => {
    const rec = await assertSandboxOwner(ctx, deps, { admin: true });
    return { status: 200, body: sandboxBody(viewOf(rec, seconds(deps)), service(deps).cfg) };
  },

  deleteSandbox: async (ctx, deps) => {
    const rec = await assertSandboxOwner(ctx, deps, { admin: true });
    const { cfg, store } = service(deps);
    const now = seconds(deps);
    const outcome = await store.markDeleted(rec.id, now, cfg.retentionS);
    // Retention ran out between the read and the delete: it is gone, as it would read now.
    if (outcome === 'not_found') throw new CpError('sandbox_not_found', 'no such sandbox');
    // #338: its workspace released on its worker, only now that the record has ended -- a released
    // key refuses new Execs, so a release before a delete that then failed would strand a live
    // sandbox. Also after a delete that found it ended already ('already'), when no release was
    // answered yet. In the background, never awaited: it neither fails nor delays this DELETE, it
    // has its own bound, and unanswered, the janitor's sweep sends it again.
    if (rec.releasedAt === undefined && releaserOf(deps)) {
      const ended = { ...rec, deletedAt: rec.deletedAt ?? now };
      const sub = ctx.principal!.sub;
      inBackground(`the release of sandbox ${rec.id}'s workspace`, () =>
        releaseEnded(deps, store, [ended], now, sub),
      );
    }
    if (outcome === 'deleted') {
      await audit(deps, ctx.principal!.sub, rec.id, 'sandbox_deleted');
      // The egress log is kept as long as the record, whose retention now runs from the delete.
      await deps.egress?.expireAt(rec.id, now + cfg.retentionS);
      await sandboxEnded(deps, rec, ctx.principal!.sub, 'deleted', now);
    }
    // The owner's delete of an expired sandbox dismisses it from their list; `reason` stays
    // `expired`. An admin's delete of someone else's leaves the owner's list as it is.
    let last = outcome === 'deleted' ? { ...rec, deletedAt: now } : rec;
    if (outcome === 'already' && rec.owner === ctx.principal!.sub && rec.deletedAt === undefined) {
      const dismissed = await store.markDismissed(rec.id, now);
      if (dismissed) {
        if (dismissed.set) await audit(deps, ctx.principal!.sub, rec.id, 'sandbox_dismissed');
        last = dismissed.record;
      } else {
        // A concurrent delete ended it after the read (not expired: nothing to dismiss), or
        // retention purged it: answer as it reads now.
        const fresh = await store.get(rec.id, now);
        if (!fresh) throw new CpError('sandbox_not_found', 'no such sandbox');
        last = fresh;
      }
    }
    // Idempotent: a second delete, or a delete after expiry, reports how it actually ended.
    const ended = viewOf(last, now);
    return {
      status: 200,
      body: {
        id: rec.id,
        state: 'terminated',
        reason: ended.reason ?? 'deleted',
        dismissedAt: last.dismissedAt ?? null,
      },
    };
  },

  /**
   * A sandbox's egress log, for whoever may read the sandbox (GET /v1/sandboxes/{id}):
   * `{events, next, summary}` a page at a time (`after` is the last page's `next`; `summary` on the
   * first page, null after it), or with
   * `format=ndjson` the whole log, whose sha256 is `summary.sha256` and the end record's.
   */
  getSandboxEgress: async (ctx, deps) => {
    const rec = await assertSandboxOwner(ctx, deps, { admin: true });
    if (!deps.egress) throw new CpError('internal_error', 'the egress log is not configured');
    const format = ctx.query.get('format');
    if (format !== null && format !== 'json' && format !== 'ndjson')
      throw new CpError('invalid_request', "format must be 'json' or 'ndjson'");
    if (format === 'ndjson') {
      // Streamed a store page at a time (server.ts writeStream), never built whole in memory.
      return {
        status: 200,
        body: ndjson(deps.egress, rec.id),
        contentType: 'application/x-ndjson',
      };
    }
    const after = ctx.query.get('after');
    if (after !== null && !ENTRY_ID_RE.test(after))
      throw new CpError('invalid_request', "after must be a page's next");
    const rawLimit = ctx.query.get('limit');
    const limit = rawLimit === null ? 100 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new CpError('invalid_request', 'limit must be 1-1000');
    const page = await deps.egress.page(rec.id, after, limit);
    return {
      status: 200,
      body: {
        events: page.map((e) => JSON.parse(e.line) as unknown),
        next: page.length === limit ? page[page.length - 1]!.id : null,
        // On the first page only: the summary reads the whole log, so a page after it (`after`)
        // costs that page alone, and paging a log through is linear in its length.
        summary: after === null ? await summarize(deps.egress, rec.id) : null,
      },
    };
  },

  /**
   * Mint a sandbox token. An activity mint (the default; `activity: false` opts out) first slides
   * the sandbox's deadline to at least now plus its idle lifetime (idle-lifetime spec §4.2), and the
   * token is capped at that moved deadline, which the response reports as `sandboxExpiresAt`.
   * Only an activity mint waits for a worker that is not attached (self-serve templates §7.4).
   * A `scope: ["lease-hint"]` mint runs no command: it is never activity (`activity: true` is
   * refused) and lives at most LEASE_HINT_TOKEN_TTL_S.
   */
  mintSandboxToken: async (ctx, deps) => {
    const read = await assertSandboxOwner(ctx, deps, { admin: false });
    const { cfg } = service(deps);
    const now = seconds(deps);
    const body = asRecord(ctx.body);
    const scope = parseScope(body.scope);
    const hintOnly = scope === SANDBOX_SCOPE_LEASE_HINT;
    // A lease-hint mint is never activity: omitted reads as false, and true is refused.
    const activity = parseActivity(hintOnly && body.activity === undefined ? false : body.activity);
    if (hintOnly && activity)
      throw new CpError('invalid_request', 'a lease-hint token is never activity');
    requireLive(read, now);
    // The sandbox's worker is being migrated (plan 5 D8), or its key moved back: 503 migrating,
    // from memory, before any other check and whatever SH_FAILOVER says. Every mint, activity or
    // not: a token would name a worker that is stopping, or a workspace that is moving.
    const migrating = migrationRefusal(deps, read);
    if (migrating) throw migrating;
    // The sandbox's build when its worker is not attached (null: attached, or not gated).
    const t = await unattachedBuild(deps, read);
    // An activity mint on a build orphaned on a lost host: 503 host_unavailable first, attached by
    // presence or not, before the refusals and the wait below (orphanRefusal, host failover §6.4).
    if (activity && read.buildId) {
      const lost = await orphanRefusal(deps, read.template, read.buildId, t !== null);
      if (lost) throw lost;
    }
    // A worker that won't come back without someone acting: refused before any write (§7.4).
    if (t) await refuseWorkerGone(deps, t, now);
    // One expected back (preempted, a host restart, a stop after its leases ended): a wait, its
    // lease taken as on first use, and no token for an Exec the relay could not route (§7.4).
    // An activity: false mint (sbx get, rm's end-on-worker step, sbx env) is not use: it takes no
    // lease and never waits, and mints as it did before priority and preemption.
    if (activity && t) await waitForWorker(deps, ctx.principal!, t, now);
    let rec = await underPolicy(deps, ctx.principal!.sub, read, now);
    if (activity) rec = await extend(deps, rec, now);
    const { token, exp } = mintSandboxToken(deps.signer, {
      sub: rec.owner,
      tenant: rec.tenant,
      sbx: rec.id,
      wrk: rec.worker,
      wsk: rec.wsk,
      mode: rec.mode,
      modeEpoch: rec.modeEpoch,
      idleTimeoutS: idleClaim(deps, rec),
      cacheDropS: cacheDropClaim(deps, rec),
      scope,
      ttlSeconds: hintOnly ? Math.min(cfg.tokenTtlS, LEASE_HINT_TOKEN_TTL_S) : cfg.tokenTtlS,
      notAfter: rec.expiresAt,
      iss: cfg.issuer,
      now,
    });
    return {
      status: 200,
      body: {
        token,
        scope: [scope],
        expiresAt: exp,
        sandboxExpiresAt: rec.expiresAt,
        execEndpoint: cfg.execEndpoint,
        wrk: rec.worker,
        wsk: rec.wsk,
        execCa: cfg.execCa ?? null,
      },
    };
  },

  /**
   * Change the mode (lease-mode spec §8.1). Owner only, as minting is: an admin calling it on
   * another user's sandbox gets the same 404 as anyone else, since a mode is what the owner's Execs
   * may do. Every accepted call raises the epoch, the same mode included, and
   * returns a set-mode token for that epoch, for the client's `LeaseControl set_mode`: a downgrade
   * takes effect at once only through it (spec §8.2). A mode change always counts as activity: it
   * slides the deadline (idle-lifetime spec §4.2), and a body naming `activity` is refused.
   */
  setSandboxMode: async (ctx, deps) => {
    const rec = await assertSandboxOwner(ctx, deps, { admin: false });
    const { cfg, store } = service(deps);
    const now = seconds(deps);
    requireLive(rec, now);
    const b = asRecord(ctx.body);
    if ('activity' in b)
      throw new CpError(
        'invalid_request',
        'activity is not taken here: a mode change always counts as activity',
      );
    const mode = parseMode(b.mode, cfg);
    const idleTimeoutS = parseIdleTimeout(b.idleTimeoutS, cfg);
    const cacheDropS = parseCacheDrop(b.cacheDropS, cfg);
    // A mode change is activity: slide the deadline first, so a refusal (a delete that landed since
    // the read) or a Redis failure leaves the epoch alone; setMode's read-back carries the move.
    await extend(deps, rec, now);
    const changed = await store.setMode(rec.id, mode, idleTimeoutS, cacheDropS, now);
    // Deleted, expired or past retention since the read above.
    if (!changed) return refuseGone(store, rec.id, now);
    const next = changed.record;
    await auditBestEffort(deps, 'sandbox_mode_changed', rec.id, {
      subject: ctx.principal!.sub,
      sandboxId: rec.id,
      decision: 'sandbox_mode_changed',
      // From the atomic update, not `rec`: another PUT may have landed since that read (ruling R9).
      fromMode: changed.previousMode,
      toMode: next.mode,
      modeEpoch: next.modeEpoch,
    });
    return {
      status: 200,
      body: {
        sandbox: sandboxBody(viewOf(next, now), cfg),
        setModeToken: setModeTokenFor(deps, next, now),
      },
    };
  },

  /**
   * A set-mode token for the mode and epoch the record holds now, raising nothing: what `mocactl sbx
   * get` re-sends when the worker reports the epoch unknown (spec §8.2). Owner only, as above. The
   * one exception is a mode the policy no longer allows, downgraded first (underPolicy). Like a
   * token mint it slides the deadline unless the body says `activity: false` (idle-lifetime spec
   * §4.2), which a lease keepalive sends.
   */
  mintSandboxModeToken: async (ctx, deps) => {
    const read = await assertSandboxOwner(ctx, deps, { admin: false });
    const now = seconds(deps);
    const activity = parseActivity(asRecord(ctx.body).activity);
    requireLive(read, now);
    let rec = await underPolicy(deps, ctx.principal!.sub, read, now);
    if (activity) rec = await extend(deps, rec, now);
    return { status: 200, body: { setModeToken: setModeTokenFor(deps, rec, now) } };
  },

  /**
   * The host janitor's read (spec §8.3): every live sandbox, and every terminated one still
   * retained, with only what it needs to find a workspace tree. The router admits only the
   * SH_JANITOR_TOKEN bearer; a handler reached without that mark is a routing bug.
   */
  janitorSandboxes: async (ctx, deps) => {
    if (!ctx.janitorAuthorized) throw new CpError('unauthorized', 'janitor authentication failed');
    const { store } = service(deps);
    const now = seconds(deps);
    const live: { wsk: string; wrk: string }[] = [];
    const terminated: { wsk: string; wrk: string; terminatedAt: number }[] = [];
    const all = await store.listAll(now);
    for (const rec of all) {
      const v = viewOf(rec, now);
      if (v.state === 'ready') live.push({ wsk: v.wsk, wrk: v.worker });
      else terminated.push({ wsk: v.wsk, wrk: v.worker, terminatedAt: v.terminatedAt! });
    }
    // The releases first (#338), regardless of provenance, so a provenance failure below cannot
    // hold them back; within the release bound, so the janitor's read waits at most that long.
    await releaseEnded(deps, store, all, now, 'janitor');
    await recordExpiries(deps, all, now);
    await sealEgress(deps, all, now);
    return { status: 200, body: { live, terminated } };
  },
};
