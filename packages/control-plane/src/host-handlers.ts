import { CpError } from './errors.js';
import { DEFAULT_WORKER_TOKEN_TTL_S, HOST_ID_RE } from './host-config.js';
import {
  asRecord,
  auditBestEffort,
  isAdmin,
  membershipNow,
  requireEnrolledPrincipal,
  seconds,
} from './handler-util.js';
import type { BuildOwner, BuildOwners } from './build-owner.js';
import {
  inventorySharedRoot,
  parseFence,
  type HostRecords,
  type SharedRoot,
} from './host-fence.js';
import {
  DEFAULT_OWNER_LIVE_S,
  drainDecisions,
  drainReleasesFor,
  clearMove,
  liveMoves,
  HOST_SILENT_S,
  hostLives,
  type DrainDecision,
  type ReleaseRefusal,
} from './failover.js';
import type { CpDeps, Handler, RequestCtx } from './handlers.js';
import {
  buildRecordOf,
  canonicalJson,
  recordDigest,
  sha256Hex,
  type ProvenanceStore,
} from './provenance.js';
import {
  limitsOf,
  narrowLimits,
  type BuildMoveRecord,
  type HostDrainRecord,
  type HostLimits,
} from './host-limits.js';
import {
  buildById,
  buildByRef,
  LOG_MAX,
  type TemplateBuild,
  type TemplateDoc,
} from './template-catalog.js';
import { activationLock } from './activation-lock.js';
import { migrateEntries, migrationReport } from './migration-handlers.js';
import { setOwners, templateWorkers, workerIdOf, workerOwnHandle } from './replica-set.js';
import {
  copiesFor,
  copyRelisted,
  copiesToClear,
  COPY_FAILURES,
  DEFAULT_COPY_DISK_MARGIN_GB,
  publishFor,
  SNAPSHOT_NAME_RE,
  unpublishFor,
  type CopyAssignment,
  type CopyEntry,
  type CopyRefusal,
  type CopyFailure,
} from './distribution.js';
import {
  PREEMPT_ASK_TTL_S,
  PREEMPT_BUSY_S,
  PREEMPT_FLAP_S,
  planPreemption,
  type PreemptInputs,
} from './preemption.js';
import {
  hostManaged,
  INSTALL_RETRY_S,
  keptActive,
  liveLeases,
  place,
  rejectedByAdmin,
  REPORT_CODES,
  unattachedPlaced,
  wantedBuilds,
  type HostMemory,
  type HostRefusal,
  type HostStart,
  type HostView,
  type ReportCode,
} from './activation.js';
import { isEnrolledForSandbox } from './sandbox-config.js';
import { mintWorkerToken, TEMPLATE_WORKER_RE } from './sandbox-token.js';
import { isLive, type SandboxRecord } from './sandbox-store.js';
import {
  EGRESS_DROP_REPORT_MAX,
  EGRESS_DROP_WINDOW_S,
  EGRESS_GRACE_S,
  EGRESS_POST_MAX,
  egressLine,
  parseEgressEvent,
  type EgressGroup,
} from './egress-log.js';

/**
 * The template host agent's routes (template lifecycle spec §6.1): a KVM host's `sbx-host-agent`
 * polls these with its own bearer (`auth: 'host'`, SH_HOST_TOKEN_<ID>); the host named in the path
 * is the one whose token was presented, so a host reports only for itself.
 *
 *   POST /v1/hosts/{host}/inventory          what it holds (by manifest hash), its limits and, from
 *                                            an agent with memory-aware placement, its memory
 *   POST /v1/hosts/{host}/builds/claim       up to N queued builds, oldest first, subjects in turn
 *   GET  /v1/hosts/{host}/blobs/{digest}     a gate record a claimed build cites, byte for byte
 *   POST /v1/hosts/{host}/builds/{build}/log      log entries for a build it claimed
 *   POST /v1/hosts/{host}/builds/{build}/report   a step: building, probing, built (with T and S), failed
 *
 * The control plane never trusts a report it cannot tie to its chain: a report must answer a build
 * this host claimed. On `built` it checks the build record against the create's request and the
 * policy (§8.2) and registers or rejects the build, automatically, with a `check` record.
 *
 *   GET  /v1/hosts/{host}/wanted             the builds this host should run (leased and placed on
 *                                            it, system-wide first, then first leased first), those
 *                                            it holds that it should stop (no lease left, no live
 *                                            sandbox), of `run` those not attached yet
 *                                            (`starting`, for the start limit),
 *                                            those kept in its idle grace (`graced`), and the
 *                                            retired ones it should remove (worker and snapshot,
 *                                            no live sandbox)
 *   POST /v1/hosts/{host}/workers/report     {buildId, event: attached | refused | installed |
 *                                            install_failed | detached | removed, reason?, code?}
 *   POST /v1/hosts/{host}/egress             {events, cursor}: the egress proxy's audit events, as it
 *                                            wrote them, into each sandbox's egress log
 *   POST /v1/hosts/{host}/workers/{worker}/token  a worker token (self-serve templates §3.2) for
 *                                            a registered store build's worker, only to the host
 *                                            that built it and still holds it; SH_WORKER_TOKENS=1
 *   POST /v1/hosts/{host}/distribution       {buildId, event: published (snapshot, sizeBytes) |
 *                                            unpublished, from its builder | copy_failed (code,
 *                                            reason, inPlace?), from a host assigned its copy} (host
 *                                            failover §5)
 *
 * `active` is never taken from a report: it is the relay's attached record (§3.3). A `refused`
 * report's code can give an `unavailable` build its readiness reason (self-serve templates §4.3:
 * the host's last refusal, kept per build, says its worker won't start without someone acting).
 * The worker reports are also provenance: who ran what, where, when.
 */

const MANIFEST_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const CLAIM_MAX = 4;
/** The host agent's journal cursor, opaque here: printable ASCII, bounded. */
const CURSOR_RE = /^[\x21-\x7e]{1,512}$/;

/**
 * The spec a host agent hands template-build.sh for a claimed build. The API takes the guest's size as
 * `guest_mb` or `guest_ram_mb` (policy M7.guest reads either), but template-build.sh reads only
 * `guest_ram_mb`, so a create that named `guest_mb` passed the policy and then failed the build's own
 * spec check. The job always names `guest_ram_mb`, with the value the policy checked
 * (`guest_mb ?? guest_ram_mb`, as M7 and the build's S.guest_ram_mb check read it); `guest_mb` is
 * dropped from it. The job's `id` and `image` are always the template's and the
 * create's, whatever the spec carries.
 */
export function buildJobSpec(
  id: string,
  image: string,
  spec: Record<string, unknown>,
): Record<string, unknown> {
  const { guest_mb, ...rest } = spec;
  const guest = guest_mb ?? rest.guest_ram_mb;
  // The template's own id and the create's image come last, so a spec key of the same name (which
  // the create does not refuse) can't rename the build or swap its image in the job.
  return { ...rest, ...(guest !== undefined ? { guest_ram_mb: guest } : {}), id, image };
}

/**
 * The workers a host serves: whose sandboxes it may report. Three sources.
 *
 * The workers its agent reports running (the inventory's `memory.runningWorkers`, kept in
 * `HostState.memory.running`): every active `sbx-worker@` unit, which names a declared worker — one
 * imported from `SH_SANDBOX_TEMPLATES`, which has no build a host could hold — on every deployment,
 * credentials or not. Without it, a declared worker's sandboxes' events were counted as another
 * client's (#1267). The inventory is the host's own claim, as for `holds`: hosts are trusted.
 *
 * The declared workers `SH_EGRESS_HOSTS` gives this host (`config.sandbox.egress`), when egress
 * credentials are on: it keeps a declared worker whose unit has stopped since, so the last events
 * of a just-ended sandbox are taken through the grace, as a held build's are. The operator's map is
 * the per-host assignment used when credentials are on.
 *
 * The builds a host holds (its last inventory), for store-built workers. The inventory is the
 * host's own claim, not checked against placement or the attaching host: hosts are trusted, so a
 * host's events reach only its own sandboxes when its inventory is true, and a host that claims a
 * build it does not run can write into that build's sandboxes' egress logs.
 */
async function hostWorkers(deps: CpDeps, host: string): Promise<Set<string>> {
  const out = new Set<string>();
  const st = deps.hosts?.get(host);
  for (const w of st?.memory?.running ?? []) out.add(w);
  for (const h of deps.config.sandbox?.egress?.hosts ?? [])
    if (h.id === host) for (const w of h.workers) out.add(w);
  const holds = st?.holds ?? {};
  for (const d of (await deps.templates?.list()) ?? [])
    for (const b of d.builds) if (b.worker && holds[b.buildId] !== undefined) out.add(b.worker);
  return out;
}

const endOf = (r: SandboxRecord) => r.deletedAt ?? r.expiresAt;

/**
 * The sandboxes whose egress events this host may ship: every sandbox on a worker of
 * a build this host holds (hostSandboxes), live or ended less than EGRESS_GRACE_S ago
 * (egressAccepts). hostEgress accepts events for exactly these, and hostWanted hands their workspace
 * keys to the agent (`egressSids`), which sends nothing else, so the events of the proxy's other
 * clients (a Moca P6 session) never leave the host.
 */
async function hostSandboxes(deps: CpDeps, host: string, nowS: number): Promise<SandboxRecord[]> {
  if (!deps.sandboxes || !deps.egress) return [];
  const workers = await hostWorkers(deps, host);
  if (!workers.size) return [];
  return (await deps.sandboxes.listAll(nowS)).filter((r) => workers.has(r.worker));
}

/** Of a host's sandboxes, the ones whose events are taken now: live, or ended within the grace. */
const egressAccepts = (rs: SandboxRecord[], nowS: number): SandboxRecord[] =>
  rs.filter((r) => nowS < endOf(r) + EGRESS_GRACE_S);

/** An event's time in epoch seconds; `fallback` when it does not parse. */
function eventSeconds(e: Record<string, unknown>, fallback: number): number {
  const t = typeof e.time === 'string' ? Date.parse(e.time) : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : fallback;
}

export interface HostState {
  /** Epoch seconds of the host's last inventory. */
  at: number;
  /** manifest hash -> template id, what the host holds. */
  holds: Record<string, string>;
  /**
   * The build ids whose copy is in progress on the host (host failover §5), as its last inventory
   * listed them: a copy lands, or fails, before an inventory omits it. Absent from an older agent.
   */
  copying?: string[];
  /**
   * The held builds whose worker unit runs: as the last inventory said, then kept current by the
   * host's attached and detached reports, so placement counts what the host really runs.
   */
  running: string[];
  /**
   * buildId -> the last `refused` report (its reason, code and time) this host made for a build it
   * is still asked to run: a repeat (same reason, same code) is not recorded again, only its time
   * moves (hostWorkerReport); placement reads it for the readiness reason (self-serve templates
   * §4.3). Cleared once the build leaves the host's `run`, on any other report for it, or by an
   * inventory that lists it running.
   */
  refused?: Record<string, HostRefusal>;
  limits: {
    activeLimit: number;
    idleLimitSeconds: number;
    buildConcurrency: number;
    diskFreeGb: number;
    diskFloorGb: number;
    /**
     * The agent installs a missing worker itself (SBX_AGENT_INSTALL, self-serve templates §4.3);
     * false when the inventory says nothing (an older agent) or anything but `true`.
     */
    agentInstall: boolean;
    /**
     * The agent handles the wanted answer's `preempt` list: it calls drain-if-idle for each entry
     * and reports `detached {reason: preempted}` or `preempt_refused` (self-serve templates §7.3).
     * Sent as `limits.preempt: true`; false when the inventory says nothing (an older agent, which
     * ignores `preempt`, §8.2) or anything but `true`. Only such a host's workers are asked.
     */
    preempt?: boolean;
    /**
     * The host mounts the shared filesystem (`SBX_SHARED`, host failover §5): it can publish a
     * build it built and copy others' published builds. Sent as `limits.shared: true`; false when
     * the inventory says nothing (an older agent) or anything but `true`.
     */
    shared?: boolean;
    /**
     * The agent handles the wanted answer's `drain` list (host failover §6.5, plan 4c D4, D5): it
     * drains each listed worker over its control socket, stops it, checks it is gone and reports
     * `released` or `drain_failed`. Sent as `limits.drain: true`; false when the inventory says
     * nothing (an older agent, whose builds a drain holds `agent_too_old`) or anything but `true`.
     */
    drain?: boolean;
    /**
     * The agent handles the wanted answer's `migrate` list (host failover plan 5 D8): it drains a
     * declared worker, stops it, moves its workspaces into a store build's shared root and reports
     * `migrated`. Sent as `limits.migrate: true`; false when the inventory says nothing (an older
     * agent, whose host a migration refuses `agent_too_old`) or anything but `true`.
     */
    migrate?: boolean;
  };
  /**
   * The inventory's `memory` (memory-aware placement), as far as it is well-formed; absent from an
   * older agent, and then its host is placed by activeLimit alone.
   */
  memory?: HostMemory;
  /** The agent's start limit and measured start time (§6.5); absent from an older agent. */
  start?: HostStart;
  /**
   * SBX_IDLE_GRACE_S as its agent reports it (§6.5, the idle grace); absent from an older agent,
   * which is a grace of 0 (off).
   */
  idleGraceSeconds?: number;
  /**
   * sha256 of this host's `SBX_REGISTRY`, lower-cased (registryHash): the deployment's own
   * registry, which a create may write its image with (normalizeOwnRegistry, #1141). Absent from a
   * host with no registry configured, and from an older agent.
   */
  registrySha256?: string;
  /**
   * The moca commit the host's agent IS (the checkout its units hard-wire, /srv/sbx/src):
   * for `mocactl sbx hosts` to show a backend's version beside the control plane's, so a
   * version skew is a query. Absent from an older agent.
   */
  version?: string;
  /**
   * The shared root's state as the last inventory said it (plan 4b D11), as the host record keeps
   * it (inventorySharedRoot: `unknown` for a malformed value, or none beside `fence.freezeS`).
   * Absent from a host without SBX_SHARED and from an older agent. The failover sweep reads it when
   * this inventory is newer than the persisted record.
   */
  sharedRoot?: SharedRoot;
  /**
   * The limits as the agent reported them, when an admin's narrowing (#1210, host-limits.ts) is
   * set for the host: `limits` then holds the narrowed values every reader places by. Absent:
   * `limits` is what the agent reported.
   */
  reported?: HostState['limits'];
  /**
   * The admin's maintenance drain of the host (host failover §6.5, plan 4c D1), as the hosts store
   * holds it: applied here on every inventory and at once when it changes, as the narrowing is.
   * Absent: not draining.
   */
  drain?: HostDrainRecord;
  /**
   * buildId -> the agent's last `drain_failed` for it (plan 4c D5): its reason as sent (cut to
   * DRAIN_FAILED_MAX characters) and when. It holds the build (drainDecisions, `drain_failed`): back
   * in `run`, running, until the drain is set again. In this process only, as `refused` is: kept
   * across inventories while the host drains, dropped by any change of the drain (setDrain: an
   * undrain, an admin's edit); a control-plane restart forgets it, and the drain is tried again.
   * For the operator view; never provenance. A repeat moves its time.
   */
  drainFailed?: Record<string, { reason: string; at: number }>;
}

/** The longest `drain_failed` reason kept, in characters (code points). */
export const DRAIN_FAILED_MAX = 200;

/**
 * In-memory host state; the inventory is re-sent on every poll, so a restart loses nothing durable.
 * An admin's narrowing of a host's limits (#1210) is applied here, on every inventory and at once
 * when it changes, so placement, preemption, a lease's default length and the hosts block all
 * read the narrowed limits through `limits`, and none of them needs to know a narrowing exists.
 */
/** How often an unchanged `copy not assigned` line is logged again, seconds (logCopyRefusal). */
export const COPY_REFUSAL_LOG_S = 3600;

export class HostRegistry {
  private readonly hosts = new Map<string, HostState>();
  /** host id -> the admin's narrowing (host-limits.ts), as the hosts store holds it. */
  private readonly narrowed = new Map<string, HostLimits>();
  /** host id -> the admin's drain (host-limits.ts), as the hosts store holds it. */
  private readonly drained = new Map<string, HostDrainRecord>();
  /**
   * `startedAtS`: when this control plane started (epoch s), from which an unseen host may be
   * copying for HOST_STALE_S (mayBeCopying); absent, the first mayBeCopying call's time, which is no
   * earlier, so the window only grows. `drains`: the hosts store's drains, so a draining host is
   * one before its first inventory. `moves`: the hosts store's move requests (plan 5 D7), so a
   * restart forgets none.
   */
  constructor(
    narrowings: Iterable<[string, HostLimits]> = [],
    private startedAtS?: number,
    drains: Iterable<[string, HostDrainRecord]> = [],
    moves: Iterable<[string, BuildMoveRecord]> = [],
  ) {
    for (const [id, n] of narrowings) this.narrowed.set(id, limitsOf(n));
    for (const [id, dr] of drains) this.drained.set(id, { ...dr });
    for (const [id, m] of moves) this.moveReqs.set(id, { ...m });
  }
  /** buildId -> an admin's move request (plan 5 D7), as the hosts store holds it. */
  private readonly moveReqs = new Map<string, BuildMoveRecord>();
  /** Sets (or clears, undefined) a build's move request, as the hosts store now holds it. */
  setMove(buildId: string, m: BuildMoveRecord | undefined): void {
    if (m) this.moveReqs.set(buildId, { ...m });
    else this.moveReqs.delete(buildId);
  }
  /** A build's move request, if any. */
  move(buildId: string): BuildMoveRecord | undefined {
    const m = this.moveReqs.get(buildId);
    return m && { ...m };
  }
  /** Every move request, by build id; of those asked of `host` alone when given. */
  moves(host?: string): Map<string, BuildMoveRecord> {
    return new Map(
      [...this.moveReqs]
        .filter(([, m]) => host === undefined || m.host === host)
        .map(([id, m]) => [id, { ...m }]),
    );
  }
  /**
   * Forgets the agent's drain failures of these builds on `host` (a move asked again or cancelled:
   * the worker is tried afresh, as any change of a host's drain does for all of them).
   */
  forgetDrainFailed(host: string, buildIds: Iterable<string>): void {
    const st = this.hosts.get(host);
    if (!st?.drainFailed) return;
    const f = { ...st.drainFailed };
    for (const id of buildIds) delete f[id];
    const { drainFailed: _f, ...rest } = st;
    this.hosts.set(host, Object.keys(f).length ? { ...rest, drainFailed: f } : rest);
  }
  /**
   * buildId -> its worker, and until when (epoch s) a turn of a session pinned to it keeps that
   * worker as a live sandbox does (busyWorkers): set by each turn's credential exchange
   * (holdPinnedWorker). In memory, as the host state: a restart forgets it until the next turn.
   */
  private readonly sessionUse = new Map<string, { worker: string; until: number; pin?: string }>();
  /** `${host} ${buildId}` -> the last `copy not assigned` line logged, and when (logCopyRefusal). */
  private readonly copyRefusals = new Map<string, { line: string; at: number }>();
  /**
   * Whether the host may be copying the build (unpublishFor), for HOST_STALE_S at most: its last
   * inventory, at most HOST_STALE_S old, lists the build in `copying`; or it has not reported since
   * this control plane started (in memory, as all host state: a host copying across a restart says
   * so in its first inventory), less than HOST_STALE_S ago. A live agent reports far more often than
   * that, mid-copy too, so a host silent longer (gone, decommissioned, renamed) no longer holds a
   * retired build's dist copy for good. A dist copy deleted under a straggler's copy costs that copy,
   * never its integrity: the agent compares the dist copy's manifest after copying, and the probe
   * restore hashes every file.
   */
  /**
   * When this control plane started (epoch s): `startedAtS`, else the first call's time (no
   * earlier, so a window measured from it only grows). A replica's build host unheard since is
   * still its build host for HOST_SILENT_S from it (replicaClaimable).
   */
  startTime(nowS: number): number {
    return (this.startedAtS ??= nowS);
  }
  mayBeCopying(host: string, buildId: string, nowS: number): boolean {
    const st = this.hosts.get(host);
    if (st === undefined) return nowS - this.startTime(nowS) < HOST_STALE_S;
    return nowS - st.at <= HOST_STALE_S && (st.copying ?? []).includes(buildId);
  }
  /**
   * Whether to log this `copy not assigned` line: when it differs from the last one logged for its
   * (host, build), or COPY_REFUSAL_LOG_S after it. The held wanted reads re-read every few seconds,
   * and an ineligible host stays so for long: the same figures are logged once an hour at most.
   */
  logCopyRefusal(host: string, buildId: string, line: string, nowS: number): boolean {
    const key = `${host} ${buildId}`;
    const last = this.copyRefusals.get(key);
    if (last && last.line === line && nowS - last.at < COPY_REFUSAL_LOG_S) return false;
    this.copyRefusals.set(key, { line, at: nowS });
    return true;
  }
  /** Stores a host's state from its inventory: `st.limits` as reported, narrowed here. */
  set(id: string, st: HostState): void {
    const { reported: _old, ...rest } = st;
    this.hosts.set(id, this.withDrain(id, this.narrow(id, rest)));
  }
  /** Sets (or clears, undefined) a host's narrowing, and applies it to its state at once. */
  setNarrowing(id: string, n: HostLimits | undefined): void {
    if (n && Object.keys(limitsOf(n)).length) this.narrowed.set(id, limitsOf(n));
    else this.narrowed.delete(id);
    const st = this.hosts.get(id);
    if (!st) return;
    const { reported, ...rest } = st;
    this.hosts.set(id, this.narrow(id, { ...rest, limits: reported ?? st.limits }));
  }
  /** Sets (or clears, undefined) a host's drain, and applies it to its state at once. */
  setDrain(id: string, dr: HostDrainRecord | undefined): void {
    if (dr) this.drained.set(id, { ...dr });
    else this.drained.delete(id);
    this.lastReleases.delete(id);
    const st = this.hosts.get(id);
    if (!st) return;
    // Any change of the drain (an undrain, a new drain, an admin's edit of its grace or reason)
    // forgets the agent's drain failures: the builds they held are tried again (plan 4c ruling 3).
    const { drainFailed: _f, ...rest } = st;
    this.hosts.set(id, this.withDrain(id, rest));
  }
  /**
   * host id -> the releases its last decided wanted answer listed in `drain` (drainReleasesOf), so
   * an answer that cannot decide lists them again rather than put them back in `run` (final review
   * M4). Forgotten at any change of the drain, and per build when its release moves it or is held.
   */
  private readonly lastReleases = new Map<
    string,
    Map<string, Extract<DrainDecision, { kind: 'release' }>>
  >();
  keepReleases(id: string, rs: Map<string, Extract<DrainDecision, { kind: 'release' }>>): void {
    this.lastReleases.set(id, new Map(rs));
  }
  keptReleases(id: string): Map<string, Extract<DrainDecision, { kind: 'release' }>> {
    return new Map(this.lastReleases.get(id));
  }
  forgetRelease(id: string, buildId: string): void {
    this.lastReleases.get(id)?.delete(buildId);
  }
  /** A host's drain, if it is draining: known before its first inventory, from the hosts store. */
  drain(id: string): HostDrainRecord | undefined {
    const dr = this.drained.get(id);
    return dr && { ...dr };
  }
  /** The draining hosts' ids. */
  draining(): Set<string> {
    return new Set(this.drained.keys());
  }
  private withDrain(id: string, st: HostState): HostState {
    const { drain: _old, ...rest } = st;
    const dr = this.drained.get(id);
    return dr ? { ...rest, drain: { ...dr } } : rest;
  }
  /** A host's narrowing, if one is set. */
  narrowing(id: string): HostLimits | undefined {
    return this.narrowed.get(id);
  }
  /** The limits as the host's agent last reported them, before any narrowing. */
  reportedLimits(id: string): HostState['limits'] | undefined {
    const st = this.hosts.get(id);
    return st ? (st.reported ?? st.limits) : undefined;
  }
  private narrow(id: string, st: HostState): HostState {
    const n = this.narrowed.get(id);
    if (!n) return st;
    return { ...st, limits: narrowLimits(st.limits, n), reported: st.limits };
  }
  get(id: string): HostState | undefined {
    return this.hosts.get(id);
  }
  all(): [string, HostState][] {
    return [...this.hosts.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  }
  /**
   * How long a pinned session's turn keeps its build's worker: the largest idle limit of the fresh
   * hosts holding the build as placement judges it (heldBy: the build's `pin` alone when it has
   * one, any holder when unpinned), 3600 s when none reports one, clamped to 60-86400 s (the same
   * rule as a lease's default length, takeLease).
   */
  sessionHoldSeconds(buildId: string, nowS: number, pin?: string): number {
    const fresh = [...this.hosts.entries()]
      .filter(([, h]) => nowS - h.at <= HOST_STALE_S)
      .map(([id, h]) => ({ id, holds: h.holds, idle: h.limits.idleLimitSeconds }));
    const idle = heldBy(fresh, buildId, pin).map((h) => h.idle);
    return Math.min(86_400, Math.max(60, Math.max(0, ...idle) || 3600));
  }
  /**
   * The worker a pinned session's turn last kept for `buildId`, and the build's pin then, if that
   * hold has not run out.
   */
  sessionWorker(buildId: string, nowS: number): { worker: string; pin?: string } | undefined {
    const u = this.sessionUse.get(buildId);
    return u && u.until > nowS
      ? { worker: u.worker, ...(u.pin !== undefined ? { pin: u.pin } : {}) }
      : undefined;
  }
  markSessionUse(buildId: string, worker: string, until: number, pin?: string): void {
    this.sessionUse.set(buildId, { worker, until, ...(pin !== undefined ? { pin } : {}) });
  }
  /** The workers a pinned session's turn keeps now; the holds that ran out are dropped. */
  sessionWorkers(nowS: number): string[] {
    const out: string[] = [];
    for (const [b, u] of this.sessionUse) {
      if (u.until > nowS) out.push(u.worker);
      else this.sessionUse.delete(b);
    }
    return out;
  }
  /**
   * Preemption's marks (self-serve templates §7.2), by worker, in memory as the host state is: a
   * restart forgets them, which at worst lets one worker be asked again early. `startedAt`: its
   * last attach (the `attached` report); `preemptedAt`: when preemption stopped it; `busyUntil`:
   * not asked again before (a `preempt_refused`); `asked`: the pending ask, so the `detached`
   * record can name the build it made room for.
   */
  private readonly startedAt = new Map<string, number>();
  private readonly preemptedAt = new Map<string, number>();
  private readonly busyUntil = new Map<string, number>();
  private readonly asked = new Map<
    string,
    { for: string; host: string; at: number; expired?: boolean }
  >();
  /**
   * What planPreemption reads now; the marks past their window are dropped. A preemption mark is
   * kept, past its window, until its worker attaches again: until then its build reads
   * `preempted` (readinessReasonOf, self-serve templates §7.3).
   */
  preemptInputs(nowS: number): PreemptInputs {
    this.expireAsks(nowS);
    for (const [w, t] of this.preemptedAt)
      if (nowS - t >= PREEMPT_FLAP_S && (this.startedAt.get(w) ?? -Infinity) > t)
        this.preemptedAt.delete(w);
    for (const [w, t] of this.busyUntil) if (t <= nowS) this.busyUntil.delete(w);
    return {
      sessionWorkers: new Set(this.sessionWorkers(nowS)),
      startedAt: this.startedAt,
      preemptedAt: this.preemptedAt,
      busyUntil: this.busyUntil,
    };
  }
  markAttached(worker: string, nowS: number): void {
    this.startedAt.set(worker, nowS);
  }
  markPreempted(worker: string, nowS: number): void {
    this.preemptedAt.set(worker, nowS);
  }
  /** A busy answer: not asked again for PREEMPT_BUSY_S. */
  markBusy(worker: string, nowS: number): void {
    this.busyUntil.set(worker, nowS + PREEMPT_BUSY_S);
  }
  /**
   * Asks `worker` to make room. An ask ages from its FIRST ask: the wanted answer re-asks each
   * poll, and a re-ask for the same build keeps the original `at`, so an ask an agent never
   * answers (an older agent ignores `preempt`) ages out (expireAsks).
   */
  ask(worker: string, a: { for: string; host: string; at: number }): void {
    const cur = this.asked.get(worker);
    if (cur && !cur.expired && cur.for === a.for) {
      cur.host = a.host;
      return;
    }
    this.asked.set(worker, { ...a });
  }
  /**
   * An ask older than PREEMPT_ASK_TTL_S with no answer: a current agent answers within its run
   * (`detached`, or `preempt_refused` for a busy, unreachable or silent worker; §7.3), so this one
   * never will. It stops counting, and the worker is backed off as a busy one is (markBusy), so
   * planPreemption tries other candidates rather than asking it again at once. The ask is kept
   * (expired) only so that a slow `detached` still names the build it made room for.
   */
  private expireAsks(nowS: number): void {
    for (const [w, a] of this.asked) {
      if (a.expired || nowS - a.at <= PREEMPT_ASK_TTL_S) continue;
      a.expired = true;
      this.markBusy(w, nowS);
    }
  }
  /**
   * The system-wide build `worker` is asked to make room for, while its ask counts: not answered
   * and at most PREEMPT_ASK_TTL_S old (from its first ask).
   */
  askedFor(worker: string, nowS: number): string | undefined {
    this.expireAsks(nowS);
    const a = this.asked.get(worker);
    return a && !a.expired ? a.for : undefined;
  }
  /** The build `worker`'s last ask was for, expired or not: what its `detached` record names. */
  madeRoomFor(worker: string): string | undefined {
    return this.asked.get(worker)?.for;
  }
  /**
   * `host`'s live asks the current plan no longer lists (the system-wide build cancelled, placed
   * elsewhere, or its lease gone) are dropped: `keep` is the plan's workers for that host. An
   * expired ask is kept for its `detached` record (it counts for nothing).
   */
  dropAsksNotIn(host: string, keep: ReadonlySet<string>): void {
    for (const [w, a] of this.asked)
      if (a.host === host && !a.expired && !keep.has(w)) this.asked.delete(w);
  }
  /** The ask is answered (stopped, or refused busy): no longer pending. */
  answered(worker: string): void {
    this.asked.delete(worker);
  }
  /**
   * A worker stopped other than by preemption: its start and its pending ask are dropped, and its
   * preemption mark if it re-attached since. Removed from its host (`removed`), all its marks are.
   */
  forget(worker: string, removed = false): void {
    // A preemption mark ends once its worker re-attached after it: the start is dropped here, so
    // the mark would never prune, and the build would read `preempted` for an unrelated stop.
    const stopped = this.preemptedAt.get(worker);
    if (stopped !== undefined && (this.startedAt.get(worker) ?? -Infinity) > stopped)
      this.preemptedAt.delete(worker);
    this.startedAt.delete(worker);
    this.asked.delete(worker);
    if (removed) {
      this.preemptedAt.delete(worker);
      this.busyUntil.delete(worker);
    }
  }
}

/**
 * A host whose last inventory is older than this is left out of placement, of the hosts block and of
 * the default lease until it reports again: three of the build poll's two-minute intervals (the
 * --wanted-only timer re-sends it every 15 s). A host whose agent died or was removed then takes no
 * new placement and no activeLimit slot, and a deployment whose every host is silent reads
 * readiness from the workers' presence alone, as before any host reported.
 *
 * Two steps with activation.ts's memoryStaleS (60 s): after about 60 s without an inventory, the
 * memory brake (`stale`) already stops new starts on a host that reports its memory, while it keeps
 * what it runs; at HOST_STALE_S the host leaves placement entirely.
 */
export const HOST_STALE_S = 360;

/** The hosts as their agents last reported (§6.1), as placement reads them: fresh ones only, with memory. */
export function hostViewsOf(deps: CpDeps): HostView[] {
  return freshHosts(deps).map(([id, h]) => ({
    id,
    ...(h.version ? { version: h.version } : {}),
    holds: h.holds,
    activeLimit: h.limits.activeLimit,
    at: h.at,
    running: h.running,
    ...(h.memory ? { memory: h.memory } : {}),
    ...(h.start ? { start: h.start } : {}),
    ...(h.idleGraceSeconds ? { idleGraceSeconds: h.idleGraceSeconds } : {}),
    // Auto-install is on for a host only when its agent installs and this control plane can hand
    // it a worker token (self-serve templates §8.1).
    autoInstall: h.limits.agentInstall && deps.config.workerTokens === true,
    preempt: h.limits.preempt === true,
    refused: h.refused ?? {},
    // A draining host takes no new unpinned build (plan 4c D2).
    draining: h.drain !== undefined,
  }));
}

/**
 * The workers with a live sandbox, or with a recent turn of a session pinned to their build
 * (HostRegistry.sessionUse): never stopped under one, so they drain and keep their slot. A session
 * keeps a worker that runs; it never starts one (only a lease does).
 */
export async function busyWorkers(deps: CpDeps, nowS: number): Promise<Set<string>> {
  const busy = new Set<string>();
  if (deps.sandboxes) {
    for (const r of await deps.sandboxes.listAll(nowS)) if (isLive(r, nowS)) busy.add(r.worker);
  }
  for (const w of deps.hosts?.sessionWorkers(nowS) ?? []) busy.add(w);
  return busy;
}

/**
 * A turn of a session pinned to a host-managed build (its credential exchange) keeps that build's
 * worker for the hold (sessionHoldSeconds) from now, as a live sandbox keeps its worker, so the
 * worker outlives the first-use lease while the session is in use. Only when the session's owner
 * is enrolled for sandboxes (the rule first-use leases follow, combined spec §3.4): a turn of a
 * subject who is not runs while the worker is up but extends nothing, so it cannot keep a build
 * running after every lease on it has gone (deactivate, the host's capacity). Best effort: a
 * failure is logged and never fails the turn. Reads the catalog only for the first turn of a hold.
 */
export async function holdPinnedWorker(
  rec: { owner: string; sandboxBuildId?: string },
  deps: CpDeps,
): Promise<void> {
  const build = rec.sandboxBuildId;
  const hosts = deps.hosts;
  if (!hosts || !deps.templates || !build?.startsWith('sha256:')) return;
  try {
    // The owner's roles and store enrollment now, as a request of theirs would be evaluated.
    const m = await membershipNow(deps, rec.owner, deps.identity.rolesFor(rec.owner));
    if (!isEnrolledForSandbox(rec.owner, m.roles, deps.config, m.enrolled)) return;
    const nowS = seconds(deps);
    // The hold's length is its pin's idle limit (sessionHoldSeconds), the pin read with the
    // catalog at the hold's first turn and kept with it.
    let use = hosts.sessionWorker(build, nowS);
    if (use === undefined) {
      const docs = await deps.templates.list();
      const worker = docs
        .flatMap((d) => d.builds)
        .find((b) => b.buildId === build && b.status === 'registered')?.worker;
      const pin = worker ? (await pinsOf(deps, docs)).get(build) : undefined;
      use = worker ? { worker, ...(pin !== undefined ? { pin } : {}) } : undefined;
    }
    if (use)
      hosts.markSessionUse(
        build,
        use.worker,
        nowS + hosts.sessionHoldSeconds(build, nowS, use.pin),
        use.pin,
      );
  } catch (err) {
    console.error(
      `[control-plane] holding the worker of build ${build} for a session turn failed: ` +
        `${(err as Error)?.message ?? String(err)}`,
    );
  }
}

/** The hosts whose last inventory is at most HOST_STALE_S old, by id. */
export function freshHosts(deps: CpDeps): [string, HostState][] {
  const nowS = seconds(deps);
  return (deps.hosts?.all() ?? []).filter(([, h]) => nowS - h.at <= HOST_STALE_S);
}

/**
 * The hashes of the registries the hosts call their own (`registrySha256`), for
 * normalizeOwnRegistry at create (#1141). Every host that ever reported one, not freshHosts: a
 * host's registry is its installed configuration, and it does not stop being the deployment's
 * while the host is silent -- the image a user writes is admitted or refused the same either way.
 */
export const ownRegistryHashes = (deps: CpDeps): Set<string> =>
  new Set(
    (deps.hosts?.all() ?? [])
      .map(([, h]) => h.registrySha256)
      .filter((h): h is string => h !== undefined),
  );

/**
 * Why a queued build waits (#1142), the same for every queued build, so one read answers all:
 * - `no_build_host`: no template host is configured (SH_TEMPLATE_HOSTS), so nothing will ever claim
 *   it; a create is refused then, so only a build queued before the hosts were removed reads this;
 * - `no_fresh_host`: hosts are configured, but none has reported within HOST_STALE_S (its agent is
 *   not installed, stopped, or the control plane has just started and none has polled yet);
 * - `disk_floor`: every fresh host is below its disk floor, where its agent claims nothing;
 * - `hosts_busy`: every fresh host above its floor has as many claimed builds in flight (`building`
 *   or `probing`) as its build concurrency, so none asks for another until one ends.
 * Undefined when some fresh host can claim it: it waits for that host's next poll, in claim order.
 */
export type BuildWaitReason = 'no_build_host' | 'no_fresh_host' | 'disk_floor' | 'hosts_busy';
export function buildWaitReason(
  deps: CpDeps,
  docs: readonly TemplateDoc[],
): BuildWaitReason | undefined {
  if (!deps.config.templateHosts?.length) return 'no_build_host';
  const fresh = freshHosts(deps);
  if (fresh.length === 0) return 'no_fresh_host';
  const room = fresh.filter(([, h]) => h.limits.diskFreeGb >= h.limits.diskFloorGb);
  if (room.length === 0) return 'disk_floor';
  const inFlight = new Map<string, number>();
  for (const d of docs)
    for (const b of d.builds)
      if ((b.status === 'building' || b.status === 'probing') && b.claim)
        inFlight.set(b.claim.host, (inFlight.get(b.claim.host) ?? 0) + 1);
  return room.every(([id, h]) => (inFlight.get(id) ?? 0) >= h.limits.buildConcurrency)
    ? 'hosts_busy'
    : undefined;
}

/**
 * Whether a fresh host's last inventory (freshHosts) holds this snapshot, by its manifest hash:
 * the hosts placement reads, so a host gone silent past HOST_STALE_S does not count. Held as
 * placement judges it (host failover §6.2): a build pinned to a host (`pin`, pinsOf) is held only
 * when that host holds it, never by another holder (a copy, which placement never starts it on);
 * an unpinned one by any fresh host.
 */
export const heldFresh = (deps: CpDeps, buildId: string, pin?: string): boolean =>
  heldBy(
    freshHosts(deps).map(([id, h]) => ({ id, holds: h.holds })),
    buildId,
    pin,
  ).length > 0;

/** The hosts that hold a build as placement judges it: its pin (pinsOf), when it has one, or any. */
export const heldBy = <H extends { id: string; holds: Record<string, string> }>(
  hosts: readonly H[],
  buildId: string,
  pin: string | undefined,
): H[] =>
  hosts.filter((h) => h.holds[buildId] !== undefined && (pin === undefined || h.id === pin));

/**
 * heldFresh, leaving one host out: at registration, the host reporting `built` is expected to
 * hold the snapshot it has just built (its inventory may list it before the report arrives).
 */
const heldFreshElsewhere = (deps: CpDeps, buildId: string, host: string, pin?: string): boolean =>
  heldBy(
    freshHosts(deps)
      .filter(([id]) => id !== host)
      .map(([id, h]) => ({ id, holds: h.holds })),
    buildId,
    pin,
  ).length > 0;

/**
 * sbx_<template id, - as _>_<first 12 hex after "b-">: a store build's worker with a build tag
 * (§3.3). Defined in replica-set.ts beside the handle it is named from; exported here as before.
 */
export { workerIdOf };

/** The workers of declared templates: imported builds (not hostManaged) and SH_SANDBOX_TEMPLATES. */
export function declaredWorkers(deps: CpDeps, docs: TemplateDoc[]): Set<string> {
  const out = new Set<string>();
  for (const t of deps.config.sandbox?.templates ?? []) if (t.worker) out.add(t.worker);
  for (const d of docs)
    for (const b of d.builds) if (!hostManaged(b) && b.worker) out.add(b.worker);
  return out;
}

function catalogOf(deps: CpDeps) {
  const cat = deps.templates;
  if (!cat?.update || !deps.provenance || !deps.policy) {
    throw new CpError(
      'invalid_request',
      'this deployment does not store templates (SH_PROVENANCE_DIR is unset)',
    );
  }
  return { cat: cat as Required<typeof cat>, prov: deps.provenance, policy: deps.policy };
}

const hostOf = (ctx: RequestCtx): string => {
  if (!ctx.host) throw new CpError('unauthorized', 'host authentication failed');
  return ctx.host;
};

const nonNeg = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/** The most a start limit or a start time is taken at (a malformed figure is dropped). */
const START_MAX = 1_000_000;

/**
 * The inventory limits' startConcurrency and startSeconds (§6.5): a concurrency of at least 1, and
 * seconds only beside it. Neither from an older agent: then no start line for its host.
 */
export function parseHostStart(l: Record<string, unknown>): HostStart | undefined {
  const c = nonNeg(l.startConcurrency);
  if (c === undefined || c < 1 || c > START_MAX) return undefined;
  const sec = nonNegNum(l.startSeconds);
  return { concurrency: c, ...(sec !== undefined && sec <= START_MAX ? { seconds: sec } : {}) };
}

/** The most an idle grace is taken at: a day (a malformed or larger figure is dropped). */
const GRACE_MAX = 86_400;

/** The inventory limits' idleGraceSeconds (§6.5): a whole number 0..GRACE_MAX, else none. */
function parseIdleGrace(l: Record<string, unknown>): number | undefined {
  const g = nonNeg(l.idleGraceSeconds);
  return g !== undefined && g <= GRACE_MAX ? g : undefined;
}

const WORKER_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MEM_LIST_MAX = 1024;

/** A non-negative finite number (PSI is a percentage with decimals). */
const nonNegNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

/**
 * The inventory's `memory` object, field by field: what is malformed is dropped, never guessed.
 * MemTotal, MemAvailable and the floor are kept only all three together (the memory test needs
 * each); the lists keep only well-formed worker ids and manifest hashes.
 */
export function parseHostMemory(raw: unknown): HostMemory | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return undefined;
  const m = raw as Record<string, unknown>;
  const out: HostMemory = {};
  const total = nonNeg(m.memTotalMib);
  const avail = nonNeg(m.memAvailableMib);
  const floor = nonNeg(m.memFloorMib);
  if (total !== undefined && total > 0 && avail !== undefined && floor !== undefined) {
    out.totalMib = total;
    out.availableMib = avail;
    out.floorMib = floor;
  }
  const psi = nonNegNum(m.memPressureFull10);
  if (psi !== undefined) out.pressureFull10 = psi;
  const limit = nonNegNum(m.memPressureLimit);
  if (limit !== undefined && limit > 0) out.pressureLimit = limit;
  if (Array.isArray(m.runningWorkers)) {
    out.running = m.runningWorkers
      .filter((w): w is string => typeof w === 'string' && WORKER_ID_RE.test(w))
      .slice(0, MEM_LIST_MAX);
  }
  const vc = m.vmCommittedMib;
  if (vc && typeof vc === 'object' && !Array.isArray(vc)) {
    out.vmCommittedMib = {};
    for (const [w, v] of Object.entries(vc as Record<string, unknown>).slice(0, MEM_LIST_MAX)) {
      const n = nonNeg(v);
      if (WORKER_ID_RE.test(w) && n !== undefined) out.vmCommittedMib[w] = n;
    }
  }
  if (Array.isArray(m.memfileMismatch)) {
    out.memfileMismatch = m.memfileMismatch
      .filter((h): h is string => typeof h === 'string' && MANIFEST_HASH_RE.test(h))
      .slice(0, MEM_LIST_MAX);
  }
  return out;
}

/** Finds the build a host refers to by handle or build id, in a template it claimed it for. */
async function claimedBuild(
  deps: CpDeps,
  host: string,
  handle: string,
): Promise<{ doc: TemplateDoc; build: TemplateBuild }> {
  const { cat } = catalogOf(deps);
  for (const doc of await cat.list()) {
    const build = buildByRef(doc.builds, handle);
    if (build) {
      if (build.claim?.host !== host)
        throw new CpError('not_found', 'no such build claimed by this host');
      return { doc, build };
    }
  }
  throw new CpError('not_found', 'no such build claimed by this host');
}

/** What a built report's records must say about the request (§8.2): the registration check. */
function registrationResults(
  build: TemplateBuild,
  t: Record<string, unknown>,
  sManifest: Record<string, unknown>,
  opts: { workerTokens: boolean; templateId: string; handle: string; declared: Set<string> },
) {
  const req = build.request!;
  const spec = req.spec;
  const out: { rule: string; passed: boolean; message?: string }[] = [];
  const rule = (id: string, ok: boolean, message: string) =>
    out.push(ok ? { rule: id, passed: true } : { rule: id, passed: false, message });
  rule(
    'T.schema',
    t.schema === 'moca-sbx-template/1',
    'the template record is not moca-sbx-template/1',
  );
  rule('T.image', t.image === req.image, 'the template record names another image than the create');
  const hash = t.manifest_hash;
  rule(
    'T.manifest_hash',
    typeof hash === 'string' && MANIFEST_HASH_RE.test(hash),
    'the template record has no manifest_hash',
  );
  rule(
    'S.hash',
    sManifest.hash === hash,
    "the manifest's hash is not the template record's manifest_hash",
  );
  rule(
    'S.hash_version',
    sManifest.hash_version === 2,
    'the manifest is not hash version 2 (PV2-PV3): rebuild with the current build-snapshot.sh',
  );
  const digest = req.image.slice(req.image.indexOf('@') + 1);
  rule(
    'S.source_image_digest',
    sManifest.source_image_digest === digest,
    "the snapshot's rootfs is not from the create's image (R)",
  );
  const guest = spec.guest_mb ?? spec.guest_ram_mb;
  rule(
    'S.guest_ram_mb',
    sManifest.guest_ram_mb === guest && t.guest_ram_mb === guest,
    "the guest size is not the spec's",
  );
  rule('S.vcpus', sManifest.vcpus === spec.vcpus, "the vCPU count is not the spec's");
  rule(
    'T.probe',
    t.probe_status === undefined || t.probe_status === spec.probe_status,
    'the probe status differs from the spec',
  );
  if (req.gateRecordSha256) {
    const g = (t.gate_record as Record<string, unknown> | undefined)?.sha256;
    rule(
      'T.gate_record',
      g === req.gateRecordSha256,
      'the template record cites another gate record than the create (X10)',
    );
  }
  if (spec.skip_git_identity_check === true) {
    rule(
      'T.X12',
      t.skip_git_identity_check === true,
      'the template record does not carry skip_git_identity_check (X12)',
    );
  }
  // With worker tokens on (self-serve templates §3.3): each store build has its own worker, named
  // from its handle (template-build.sh --build-tag), and never a declared template's worker, which
  // the token route would refuse. With the feature off, neither runs: digest-named workers register.
  if (opts.workerTokens) {
    const expected = workerIdOf(opts.templateId, opts.handle);
    const hex12 = opts.handle.slice('b-'.length, 'b-'.length + 12);
    rule(
      'W.id',
      t.worker === expected,
      `the template record's worker is not ${expected}: build it with template-build.sh --build-tag ${hex12}`,
    );
    rule(
      'W.declared',
      !opts.declared.has(String(t.worker)),
      "the template record's worker is a declared template's worker",
    );
  }
  return out;
}

/** The statuses a host may still report on: claimed, and not yet registered, rejected or failed. */
const REPORTABLE = new Set<TemplateBuild['status']>(['building', 'probing', 'built']);

/**
 * The build ids and workers of every build that is neither retired nor rejected, in every template.
 * A retired or admin-rejected build that shares either with one (the same snapshot built again, a
 * twin in another template, a worker id reused, or one worker id two builds from one image share)
 * names a snapshot or worker still needed: it is never stopped or removed for the retire or the
 * reject (that build's own entries decide whether the worker runs), a retired one's `removed` is
 * refused, and it reports no capacity to wait out (sandbox-handlers.ts buildBody). A rejected build
 * (by policy or by an admin) keeps nothing: a retired build that shares its snapshot only with one
 * is removed as any retired build is, though the rejected build itself is never in `remove`.
 */
export function liveSnapshots(docs: { builds: TemplateBuild[] }[]): (b: TemplateBuild) => boolean {
  const ids = new Set<string>();
  const workers = new Set<string>();
  for (const d of docs)
    for (const b of d.builds) {
      // A rejected build (by policy or by an admin) needs its snapshot no more than a retired one.
      if (b.status === 'retired' || b.status === 'rejected') continue;
      ids.add(b.buildId);
      if (b.worker) workers.add(b.worker);
    }
  return (b) => ids.has(b.buildId) || (b.worker !== '' && workers.has(b.worker));
}

/** Refuses a report on a build that is not this host's, or that takes no more reports. */
function reportable(y: TemplateBuild, host: string): void {
  if (y.claim?.host !== host) throw new CpError('not_found', 'no such build claimed by this host');
  if (!REPORTABLE.has(y.status))
    throw new CpError('invalid_request', `the build is ${y.status}; it takes no more reports`);
}

/**
 * A draining host's `released` report (host failover §6.5, plan 4c D5): its agent drained the
 * build's worker, saw it stop cleanly and its cgroups empty (or, `idle`, found no unit running and
 * the gate ok), so nothing of the build runs on the host. Every condition is checked here, on the
 * report, never from an earlier answer: the record still names this host at `ownerEpoch` (else
 * `missing` or `stale`: the agent forgets the entry); the host drains (`not_draining`) and this
 * process heard its inventory within HOST_SILENT_S (`host_silent`: a silent host's builds follow the
 * crash path, and it may release once it reports again); then drainDecisions, as the wanted answer
 * decides, its hold the refusal's reason; then the ownership store's epoch-checked release, which
 * refuses while a relay holds a fresh live marker (`live`). Moved: the build no longer runs here,
 * as after `detached`; logged, audited `build_moved` with `cause: drain`, a `deactivate` record
 * (`event: released`, `to`); the report's wake lets the new owner's held read answer.
 */
async function releaseOwnership(
  deps: CpDeps,
  host: string,
  docs: readonly TemplateDoc[],
  doc: TemplateDoc,
  target: TemplateBuild,
  ownerEpoch: number,
  idle: boolean,
): Promise<{ status: number; body: unknown }> {
  const buildId = target.buildId;
  const refuse = (reason: ReleaseRefusal, why: string): never => {
    throw new CpError('release_refused', `build ${buildId} not released: ${why}`, undefined, {
      reason,
    });
  };
  const owners = deps.buildOwners;
  const fence = deps.hostFence;
  if (!owners || !fence) return refuse('failover_off', 'this control plane keeps no ownership');
  const rec = await owners.get(buildId);
  if (!rec) return refuse('missing', 'it has no ownership record');
  if (rec.host !== host || rec.epoch !== ownerEpoch)
    return refuse('stale', `its record names ${rec.host} at epoch ${rec.epoch}`);
  const st = deps.hosts!.get(host)!;
  // A host that does not drain releases only the workers of the builds an admin moves off it (plan
  // 5 D7), decided below as a drain's (drainDecisions with liveMoves).
  if (!st.drain && deps.hosts!.moves(host).size === 0)
    return refuse('not_draining', `host ${host} is not draining, and no move off it is asked`);
  const nowMs = deps.now();
  const hosts = await fence.all();
  const lastS = Math.max(st.at, hosts.records.get(host)?.at ?? -Infinity);
  if (nowMs - lastS * 1000 > HOST_SILENT_S * 1000)
    return refuse('host_silent', `host ${host} has sent no inventory for ${HOST_SILENT_S} s`);
  // Every record: a sibling carrying the same worker is judged by its own, as the wanted answer
  // judges it (worker_shared), and released with this build. This build's may differ from `rec` if
  // it moved between the reads; the release script's epoch check decides then.
  const all = (await owners.all()).owners;
  const ds = drainDecisions({
    host,
    ...(st.drain ? { drain: st.drain } : { moves: liveMoves(deps, host, all) }),
    owners: all,
    hosts,
    docs,
    live: hostLives(deps),
    draining: deps.hosts!.draining(),
    nowMs,
    silentS: HOST_SILENT_S,
    failover: deps.config.failover === true,
    workerTokens: deps.config.workerTokens === true,
    drainCapable: st.limits.drain === true,
    drainFailed: st.drainFailed ?? {},
  });
  const d = ds.find((x) => x.buildId === buildId);
  // Not reached: the build is registered, its record names this host and the host holds it (an
  // inventory holds manifest hashes only, so it is host-managed), which is all drainDecisions lists
  // a build for. Refused rather than assumed.
  if (!d && !st.drain)
    return refuse(
      'not_draining',
      `host ${host} is not draining, and no move of this build is asked`,
    );
  if (!d)
    return refuse('missing', 'no release decision for it: not a host-managed build held here');
  if (d.kind === 'hold') {
    // Held: back in `run` at its next answer, served as before from now on (ruling 2).
    if (deps.failover?.state(buildId)?.kind === 'drain') deps.failover.delete(buildId);
    deps.hosts!.forgetRelease(host, buildId);
    return refuse(d.reason, `held (${d.reason}${d.detail ? `: ${d.detail}` : ''})`);
  }
  // The worker's whole unit (final review C1): every build it carries is released with this one, to
  // the one target drainDecisions chose for all of them, or none is. The agent stopped the worker
  // once for all of them; its reports for the others then find their records moved (`stale`) and
  // forget them. drainDecisions releases a worker only when every build carrying it is released.
  const unit = ds.filter(
    (x): x is Extract<DrainDecision, { kind: 'release' }> =>
      x.kind === 'release' && x.worker === d.worker,
  );
  const liveMs = (deps.config.ownerLiveS ?? DEFAULT_OWNER_LIVE_S) * 1000;
  const r = await owners.releaseMany(
    unit.map((x) => ({
      buildId: x.buildId,
      fromHost: host,
      epoch: x.buildId === buildId ? ownerEpoch : x.epoch,
    })),
    d.to,
    nowMs,
    liveMs,
  );
  if (r.result !== 'moved') {
    if (r.buildId === buildId)
      return refuse(r.result, `the ownership release answered ${r.result}`);
    // A sibling's record refused it: this build is not released either. Not its own `stale` or
    // `missing`, which would have the agent forget a build that still names this host.
    return refuse(
      r.result === 'live' ? 'live' : 'worker_shared',
      `build ${r.buildId}, which shares its worker ${d.worker}, answered ${r.result}`,
    );
  }
  // Read again, as the `detached` path does (review 5060982375): an inventory or a drain change
  // during the awaits above replaced the registry's entry, and `st` is the old one.
  const cur = deps.hosts!.get(host) ?? st;
  const w = target.worker;
  if (w) {
    if (cur.memory?.running?.includes(w))
      cur.memory = { ...cur.memory, running: cur.memory.running.filter((x) => x !== w) };
    deps.hosts!.forget(w);
  }
  const epochOf = (id: string, x: { epoch: number }) => (id === buildId ? ownerEpoch : x.epoch) + 1;
  // Every build's in-memory state first, so a failed write below (a provenance append) leaves no
  // moved sibling answering `503 draining`.
  for (const x of unit) {
    const id = x.buildId;
    // Moved: no longer draining. It answers as any build of its new owner's at once (the target
    // starting it), not at the sweep's next tick, and a tick that read the record before the move
    // sets no drain state for it again (FailoverMemory.released).
    deps.failover?.delete(id);
    deps.failover?.released(id, epochOf(id, x) - 1);
    deps.hosts!.forgetRelease(host, id);
    // It no longer runs here, as after `detached`, in both views placement reads.
    cur.running = cur.running.filter((y) => y !== id);
    if (cur.refused) delete cur.refused[id];
  }
  // A host's drain, or an admin's move of the worker (plan 5 D7) when it does not drain.
  const cause = st.drain ? 'drain' : 'move';
  for (const x of unit) {
    const id = x.buildId;
    const epoch = epochOf(id, x);
    console.error(
      `${cause}: build ${id} released by ${host} and moved to ${d.to} at epoch ${epoch}${idle ? ' (idle)' : ''}${id === buildId ? '' : ` (with ${buildId}: one worker)`}`,
    );
    // The control plane's decision, as the sweep's crash move is; `cause` tells the two apart.
    await auditBestEffort(deps, 'failover', id, {
      subject: 'control-plane',
      decision: 'build_moved',
      buildId: id,
      host: d.to,
      fromHost: host,
      ownerEpoch: epoch,
      cause,
    });
    const xd =
      id === buildId
        ? doc
        : (docs.find((y) => y.builds.some((b) => b.buildId === id && b.status === 'registered')) ??
          doc);
    await catalogOf(deps).prov.append({
      stream: `template/${xd.id}`,
      kind: 'deactivate',
      subject: `host:${host}`,
      body: {
        buildId: id,
        event: 'released',
        to: d.to,
        ownerEpoch: epoch,
        ...(idle ? { idle } : {}),
      },
    });
  }
  // The unit's move requests are done (a host drain's release spends them too): dropped, best
  // effort; one left by a failed write is spent (its record moved), and the sweep drops it.
  for (const x of unit) {
    if (!deps.hosts!.move(x.buildId)) continue;
    try {
      await clearMove(deps, x.buildId, 'moved', 'control-plane', {
        host,
        epoch: epochOf(x.buildId, x) - 1,
      });
    } catch (e) {
      console.error(
        `move: build ${x.buildId}'s move request not cleared: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return { status: 200, body: { moved: d.to, ownerEpoch: ownerEpoch + 1 } };
}

/**
 * A handle for a replica queued once more after a T.unique clash (plan 5, D2), naming a worker no
 * build of the template has, as the create draws one; none when every draw collides (logged), and
 * the replica is then left rejected as any other build.
 */
function requeueHandle(deps: CpDeps, doc: TemplateDoc): string | undefined {
  try {
    return workerOwnHandle(() => deps.newId(), doc.id, templateWorkers(doc.id, doc, false));
  } catch (e) {
    console.error(
      `replica of ${doc.id} not queued again: ${e instanceof Error ? e.message : String(e)}`,
    );
    return undefined;
  }
}

/**
 * The build a replica's T.unique clash queues once more (plan 5, D2): the same inputs, index and
 * build host under a new handle, with `requeueOf` naming the rejected build, and its own `create`
 * record by the policy (no person asked for it), which names that build too.
 */
async function requeuedBuild(
  deps: CpDeps,
  prov: ProvenanceStore,
  stream: string,
  y: TemplateBuild,
  handle: string,
): Promise<TemplateBuild> {
  const req = y.request!;
  const created = await prov.append({
    stream,
    kind: 'create',
    subject: 'policy',
    body: {
      image: req.image,
      spec: req.spec,
      profile: y.profile,
      handle,
      replica: y.replica!,
      requeueOf: y.handle!,
      ...(req.gateRecordSha256 ? { gate_record_sha256: req.gateRecordSha256 } : {}),
    },
  });
  return {
    buildId: handle,
    handle,
    status: 'queued',
    profile: y.profile,
    worker: '',
    spec: y.spec,
    createdAt: seconds(deps),
    queuedAtMs: deps.now(),
    provenance: created.digest,
    request: req,
    ...(y.selfAttested ? { selfAttested: true } : {}),
    ...(y.selfAttestProfile ? { selfAttestProfile: true } : {}),
    ...(y.gateFloor ? { gateFloor: y.gateFloor } : {}),
    ...(y.rebuildOf ? { rebuildOf: y.rebuildOf } : {}),
    replica: y.replica!,
    ...(y.claimHost !== undefined ? { claimHost: y.claimHost } : {}),
    requeueOf: y.handle!,
  };
}

/**
 * Whether `host` may claim queued build `b` now (host failover plan 5, D3). A build with no replica
 * index: any host, as before. A replica only to a host that installs workers itself
 * (`agentInstall`: it names the snapshot by the handle, so a second replica of one image on the
 * host is not found "already built"), and then:
 *   - while its build host (`claimHost`) is heard, to that host alone. Heard: within HOST_SILENT_S
 *     by the later of this process's inventory time and the host's fence record (`fence`, which
 *     outlives a restart), as releaseOwnership judges a host; and installing workers itself, when
 *     this process has its inventory. One this process has not heard since it started is its build
 *     host for HOST_SILENT_S from the start, as mayBeCopying waits for an unseen host: after a
 *     restart every host's state is empty until its next inventory, and the first host to ask
 *     must not take every replica;
 *   - else to a heard, shared host that owns no build of the set (setOwners);
 *   - else, once no configured template host is such a host (nor, within HOST_SILENT_S of the
 *     start, one not heard yet, which may be), to any of them.
 * The builder becomes the owner at its first token (`ensure`) and placement pins the build to it,
 * so replicas claimed by distinct hosts run on distinct hosts.
 */
function replicaClaimable(
  deps: CpDeps,
  doc: TemplateDoc,
  b: TemplateBuild,
  host: string,
  pins: ReadonlyMap<string, string>,
  fence: ReadonlyMap<string, { at: number }>,
  nowS: number,
): boolean {
  if (b.replica === undefined) return true;
  const stateOf = (h: string) => deps.hosts?.get(h);
  if (stateOf(host)?.limits.agentInstall !== true) return false;
  const builds = (h: string) => {
    const st = stateOf(h);
    return st !== undefined && nowS - st.at <= HOST_SILENT_S && st.limits.agentInstall;
  };
  // Within HOST_SILENT_S of this process's start, a host it has not heard yet may still report.
  const starting = nowS - (deps.hosts?.startTime(nowS) ?? nowS) <= HOST_SILENT_S;
  if (b.claimHost !== undefined) {
    const st = stateOf(b.claimHost);
    const lastS = Math.max(st?.at ?? -Infinity, fence.get(b.claimHost)?.at ?? -Infinity);
    const bound =
      st === undefined
        ? nowS - lastS <= HOST_SILENT_S || starting
        : nowS - lastS <= HOST_SILENT_S && st.limits.agentInstall;
    if (bound) return host === b.claimHost;
  }
  const owners = setOwners(doc, b, pins);
  const free = (h: string) => builds(h) && stateOf(h)!.limits.shared === true && !owners.has(h);
  if (free(host)) return true;
  // Any host, once no configured template host is free, nor (while starting) yet unheard.
  return !(deps.config.templateHosts ?? []).some(
    (h) => free(h.id) || (starting && stateOf(h.id) === undefined),
  );
}

export const HOST_HANDLERS: Record<string, Handler> = {
  /**
   * The egress proxy's audit events from this host's journal. An event is stored in
   * a sandbox's log only when its `sid` is the workspace key (`wsk`) of a sandbox on a worker of a
   * build this host holds, and the sandbox has not ended more than EGRESS_GRACE_S ago; every other
   * event is refused and counted. An event naming such a sandbox that is not exactly a proxy Event
   * is not stored, and counted as dropped in that sandbox's log, as is each `oversized` sid (an event
   * the agent kept back for its size). An `audit_dropped` event (no VM)
   * is charged to every sandbox on this host's workers live within EGRESS_DROP_WINDOW_S before it
   * (egress-log.ts). Idempotent by (host, cursor): the agent's retry of a post repeats its cursor.
   */
  hostEgress: async (ctx, deps) => {
    const host = hostOf(ctx);
    const b = asRecord(ctx.body);
    if (typeof b.cursor !== 'string' || !CURSOR_RE.test(b.cursor))
      throw new CpError('invalid_request', 'cursor must be the journal cursor, printable ASCII');
    const oversized = b.oversized ?? [];
    if (
      !Array.isArray(b.events) ||
      !Array.isArray(oversized) ||
      b.events.length + oversized.length > EGRESS_POST_MAX
    )
      throw new CpError(
        'invalid_request',
        `events and oversized must be arrays of at most ${EGRESS_POST_MAX} in all`,
      );
    const nowS = seconds(deps);
    const retentionS = deps.config.sandbox?.retentionS ?? 0;
    // Every sandbox of the host's workers for the drop rule; only egressAccepts' for events.
    const mine = await hostSandboxes(deps, host, nowS);
    const byWsk = new Map(egressAccepts(mine, nowS).map((r) => [r.wsk, r]));
    const groups = new Map<string, EgressGroup>();
    const group = (r: SandboxRecord) => {
      let g = groups.get(r.id);
      if (!g) {
        g = {
          sandboxId: r.id,
          lines: [],
          proxyDropped: 0,
          invalid: 0,
          expireAtS: endOf(r) + retentionS,
        };
        groups.set(r.id, g);
      }
      return g;
    };
    let refused = 0;
    let dropped = 0;
    for (const raw of b.events) {
      const o = asRecord(raw);
      if (raw === o && o.decision === 'audit_dropped' && !o.sid) {
        const n = Math.min(nonNeg(o.dropped) ?? 0, EGRESS_DROP_REPORT_MAX);
        const t = eventSeconds(o, nowS);
        dropped += n;
        for (const r of mine)
          if (r.createdAt <= t && endOf(r) >= t - EGRESS_DROP_WINDOW_S) group(r).proxyDropped += n;
        continue;
      }
      const r = typeof o.sid === 'string' ? byWsk.get(o.sid) : undefined;
      if (!r) {
        refused += 1;
        continue;
      }
      const e = parseEgressEvent(raw);
      const line = e && egressLine(e);
      if (line) group(r).lines.push(line);
      else group(r).invalid += 1;
    }
    // Events the agent did not send because they were too long (over 8 KiB): only their sid comes,
    // and each is counted as dropped in its sandbox's log, as an event that is not an Event.
    for (const sid of oversized) {
      const r = typeof sid === 'string' ? byWsk.get(sid) : undefined;
      if (!r) refused += 1;
      else group(r).invalid += 1;
    }
    if (!deps.egress) {
      return {
        status: 200,
        body: {
          accepted: 0,
          refused,
          capped: 0,
          overBudget: 0,
          invalid: 0,
          dropped,
          cursor: b.cursor,
        },
      };
    }
    const answer = await deps.egress.append(host, b.cursor, [...groups.values()], refused, dropped);
    return { status: 200, body: answer };
  },

  /**
   * The wanted state (§6.3, §6.5): `run`, the registered builds this host holds that are leased
   * and placed on it (the same placement activate judges by), in start order; `stop`, the ones it
   * holds with no live lease and no idle grace, or that it runs while placement keeps them on
   * another host; `starting`, those placed but not yet attached; and `graced`, those kept running
   * through their idle grace (see wantedAnswer). `stop` also lists the retired builds it holds
   * (§5.1: no longer wanted, never run again), and the ones an admin rejected after the fact
   * (§5.2), which are stopped as retired ones are, except one whose snapshot or worker a build that
   * is neither retired nor rejected shares (liveSnapshots): that build's entries decide. A worker in
   * `run` for one build is never in `stop` for another that shares its worker id. A worker is never
   * stopped under a live sandbox: it drains first, so a build with one is in no stop list. `remove`
   * (§6.1 step 7): the retired builds it holds with no live sandbox, listed in `stop` too, so the
   * agent stops a running worker before it uninstalls it and deletes the snapshot. A build an admin
   * rejected is in `stop` only, never in `remove`. A build imported from SH_SANDBOX_TEMPLATES (not
   * hostManaged) is in no list, retired, rejected or not: the deployment runs its worker.
   * `egressSids`: the workspace keys of the sandboxes whose egress events the agent ships
   * (hostSandboxes), and no others.
   */
  hostWanted: async (ctx, deps) => {
    const host = hostOf(ctx);
    const { since, waitS } = wantedWaitOf(ctx);
    // The hold's budget counts from the request's arrival, reads included (#1315): each read
    // lists the catalog and the sandboxes, which can take seconds under load.
    const arrived = deps.now();
    /** The longest read of this request so far, in ms: what one more read is expected to take. */
    let readMs = 0;
    const read = async () => {
      const t0 = deps.now();
      const nowS = seconds(deps);
      const grace = (deps.hosts?.get(host)?.idleGraceSeconds ?? 0) > 0;
      const answer = await wantedAnswer(deps, host, nowS, hostViewsOf(deps), grace);
      const egressSids = egressAccepts(await hostSandboxes(deps, host, nowS), nowS)
        .map((r) => r.wsk)
        .sort();
      readMs = Math.max(readMs, deps.now() - t0);
      return { ...answer, body: { ...answer.body, egressSids } };
    };
    let answer = await read();
    // Without `wait` the answer is today's, at once, and carries no `version`, so an older agent
    // sees nothing new. With `wait` it carries the wanted state's version; with `since` equal to
    // it, the request is held until the state changes or `wait` runs out (#1281).
    if (waitS === undefined) return answer;
    let version = wantedVersion(answer.body);
    if (since === version && waitS > 0) {
      // The wanted state is computed on every read, and part of it changes with time alone (a
      // lease running out, an idle grace ending, a preempt ask's TTL, the egress grace), so the
      // held read re-reads it rather than waiting on a write. Each re-read is the read an agent's
      // poll makes: wantedAnswer's side effects on the host registry (the preempt asks, a stored
      // refusal cleared) are idempotent across reads (an ask keeps its first time), so re-reading
      // applies nothing a sequence of polls would not. One control-plane replica today: the
      // activate and the held request meet in this process, so no change signal is shared.
      // The answer ends within `wait` of the request's arrival, whatever the read time (#1315):
      // a re-read is started only while the time left covers the longest read so far, so it
      // finishes by the deadline; past that point the last answer is the one given.
      const deadline = arrived + waitS * 1000;
      const left = () => deadline - deps.now() - readMs;
      const wake = deps.wantedWake;
      const sleep =
        deps.wantedSleep ??
        ((ms: number, signal?: AbortSignal) =>
          wake ? wake.wait(ms, signal) : realSleep(ms, signal));
      while (version === since && left() > 0 && !ctx.signal?.aborted) {
        await sleep(Math.min(WANTED_RECHECK_MS, left()), ctx.signal);
        if (ctx.signal?.aborted || left() < 0) break;
        answer = await read();
        version = wantedVersion(answer.body);
      }
    }
    return { ...answer, body: { ...answer.body, version } };
  },

  /**
   * A worker started (`attached`: its unit is running), not started (`refused`, with why: not
   * installed, or the start failed, and from a newer agent a machine-readable `code`, one of
   * REPORT_CODES; another code is dropped and the report still taken) or stopped (`detached`), for
   * a registered build this host
   * holds (`detached` also for a retired or admin-rejected one, whose worker `stop` lists). From an
   * agent that installs workers (self-serve templates §4.3): `installed`, which clears the host's
   * stored refusal as `attached` does, or `install_failed` with a required reason, stored as a
   * refusal with code `install_failed` and repeated as one. Each is an
   * `activate` or `deactivate` record by the host, except a refusal repeating the host's last one
   * for a build still in its `run` (answered `recorded: null`). Or a retired build's worker and
   * snapshot removed from the host (`removed`, §6.1 step 7; not taken for an admin-rejected build,
   * which `remove` never lists): a `retire` record by the host citing the build record, and the
   * host no longer holds it (its `heldBy` drops the host at once; the next inventory says the
   * same). `active` still comes from the relay only; the host's last refusal, kept with its code
   * and time, can give an `unavailable` build its reason (activation.ts failureOfRefusal).
   */
  hostWorkerReport: withWake(async (ctx, deps) => {
    const host = hostOf(ctx);
    const { cat, prov } = catalogOf(deps);
    const b = asRecord(ctx.body);
    const event = b.event;
    if (
      event !== 'attached' &&
      event !== 'refused' &&
      event !== 'installed' &&
      event !== 'install_failed' &&
      event !== 'detached' &&
      event !== 'removed' &&
      event !== 'preempt_refused' &&
      event !== 'released' &&
      event !== 'drain_failed' &&
      event !== 'migrate_drained' &&
      event !== 'migrated' &&
      event !== 'migrate_failed' &&
      event !== 'migrate_ack'
    ) {
      throw new CpError(
        'invalid_request',
        'event must be attached, refused, installed, install_failed, detached, removed, preempt_refused, released, drain_failed, migrate_drained, migrated, migrate_failed or migrate_ack',
      );
    }
    // A migration's reports (plan 5 D8) name the old, declared worker, which no host holds as a
    // build: judged by the migration asked of this host, not by a held build.
    if (
      event === 'migrate_drained' ||
      event === 'migrated' ||
      event === 'migrate_failed' ||
      event === 'migrate_ack'
    )
      return migrationReport(deps, host, b);
    // A failed install says why (install-host.sh's last error line): the reason is what readiness
    // and the mint pass on, and what a repeat is judged by.
    if (event === 'install_failed' && (typeof b.reason !== 'string' || b.reason === ''))
      throw new CpError('invalid_request', 'an install_failed report carries a reason');
    // A drain's reports (plan 4c D5): a release names the owner epoch the host was asked at, a
    // failure says why.
    if (event === 'drain_failed' && (typeof b.reason !== 'string' || b.reason === ''))
      throw new CpError('invalid_request', 'a drain_failed report carries a reason');
    if (
      event === 'released' &&
      (typeof b.ownerEpoch !== 'number' || !Number.isSafeInteger(b.ownerEpoch) || b.ownerEpoch < 0)
    )
      throw new CpError('invalid_request', 'a released report carries ownerEpoch, a whole number');
    const buildId = typeof b.buildId === 'string' ? b.buildId : '';
    // A retired build's worker is stopped (§5.1), so `detached` is taken for one too, and for a
    // build an admin rejected after the fact (§5.2), whose worker is stopped as a retired one's.
    // `removed` is taken for a retired build only: an admin-rejected build is never in `remove`.
    const ok = (x: TemplateBuild) =>
      event === 'removed'
        ? x.status === 'retired'
        : x.status === 'registered' ||
          (event === 'detached' && (x.status === 'retired' || rejectedByAdmin(x)));
    const docs = await cat.list();
    // A build id names one build in use; a superseded build keeps it, retired (buildById): of the
    // builds this event is taken for, the one not ended is meant.
    const doc = docs.find((d) => d.builds.some((x) => x.buildId === buildId && ok(x)));
    if (!doc || deps.hosts?.get(host)?.holds[buildId] === undefined) {
      throw new CpError(
        'not_found',
        event === 'removed'
          ? 'no retired build this host holds'
          : event === 'detached'
            ? 'no registered, retired or rejected build this host holds'
            : 'no registered build this host holds',
      );
    }
    const target = buildById(doc.builds.filter(ok), buildId)!;
    // The wanted state never asks for this one's removal; a report of it would drop the live
    // build's host from its heldBy.
    if (event === 'removed' && liveSnapshots(docs)(target)) {
      throw new CpError(
        'build_in_use',
        'a build neither retired nor rejected shares this snapshot or worker; it is not removed',
      );
    }
    const reason = typeof b.reason === 'string' ? b.reason.slice(0, 1024) : undefined;
    const nowS = seconds(deps);
    // The agent could not drain, stop or check the worker (plan 4c D5): kept for the view, as sent,
    // and nothing else changes (the build is held where it is). Re-sent once per state: no record.
    if (event === 'drain_failed') {
      const st = deps.hosts!.get(host)!;
      st.drainFailed = {
        ...st.drainFailed,
        [buildId]: { reason: [...String(b.reason)].slice(0, DRAIN_FAILED_MAX).join(''), at: nowS },
      };
      // Held running from now on: its drain state goes at once, so it never answers 503 (ruling 2).
      if (deps.failover?.state(buildId)?.kind === 'drain') deps.failover.delete(buildId);
      return { status: 200, body: { recorded: null } };
    }
    if (event === 'released')
      return releaseOwnership(
        deps,
        host,
        docs,
        doc,
        target,
        b.ownerEpoch as number,
        b.idle === true,
      );
    // The worker answered busy to a preemption's drain-if-idle (self-serve templates §7.3): it
    // runs on, nothing moves, and it is not asked again for PREEMPT_BUSY_S. No lifecycle event, and
    // the agent re-sends it each run for a busy worker: no record (decision 4).
    if (event === 'preempt_refused') {
      if (target.worker) {
        deps.hosts!.markBusy(target.worker, nowS);
        deps.hosts!.answered(target.worker);
      }
      return { status: 200, body: { recorded: null } };
    }
    // Stopped to make room for a system-wide build (§7.3): its leases stay, and the record names
    // the build it made room for (the pending ask; none after a control-plane restart).
    const preempted = event === 'detached' && b.reason === 'preempted';
    const madeRoomFor =
      preempted && target.worker ? deps.hosts!.madeRoomFor(target.worker) : undefined;
    // A code is kept for a refusal only, and only one this control plane knows (§4.3); an
    // unknown one is dropped, so a newer agent's report still lands.
    // An install_failed is stored as a refusal with its own code (§4.3).
    const code: ReportCode | undefined =
      event === 'install_failed'
        ? 'install_failed'
        : event === 'refused' &&
            typeof b.code === 'string' &&
            (REPORT_CODES as readonly string[]).includes(b.code)
          ? (b.code as ReportCode)
          : undefined;
    // What the host runs, as placement counts it, without waiting for its next inventory: started
    // (attached) runs; stopped (detached) and not started (refused) do not.
    const st = deps.hosts!.get(host)!;
    // An install changes nothing of what runs: `attached` follows when the unit starts (installed),
    // and a failed install started nothing.
    if (event !== 'installed' && event !== 'install_failed') {
      const others = st.running.filter((x) => x !== buildId);
      st.running = event === 'attached' ? [...others, buildId] : others;
    }
    // Its start time, for preemption's most-recently-started-first and its no-flapping rule (§7.2).
    if (event === 'attached' && target.worker) deps.hosts!.markAttached(target.worker, nowS);
    if (preempted && target.worker) {
      deps.hosts!.markPreempted(target.worker, nowS);
      deps.hosts!.answered(target.worker);
      // Stopped at once in placement too: a memory report older than the stop still lists the
      // worker running, and runningOnHosts would add its build back to what runs, keeping it in
      // `run` for the agent to start again before its next inventory. Its figures stay.
      const w = target.worker;
      if (st.memory?.running?.includes(w))
        st.memory = { ...st.memory, running: st.memory.running.filter((x) => x !== w) };
    } else if ((event === 'detached' || event === 'removed') && target.worker) {
      deps.hosts!.forget(target.worker, event === 'removed');
    }
    // Otherwise the memory report's runningWorkers stay as the inventory said: they are what its
    // MemAvailable reflects. A worker started since is pending on that side until the next
    // inventory (place()).
    // A refusal the same as this host's last one for a build it is still asked to run (the agent
    // retries every 15 s: a worker not installed, a unit whose start keeps failing) is not appended
    // again: the template's stream is append-only provenance, and would grow by one record a poll.
    // A repeat is judged by reason and code; its time moves, so the refusal's age stays current.
    // Except install_failed's: its time is the failed attempt's, which Retry-After counts down from
    // to the agent's next attempt (INSTALL_RETRY_S later); a failure that late is a new attempt's.
    // An install_failed is stored and repeated as a refusal is; `installed` is progress, and
    // clears it as `attached` does.
    st.refused ??= {};
    if (event === 'refused' || event === 'install_failed') {
      const prev = st.refused[buildId];
      if (prev && prev.reason === (reason ?? '') && prev.code === code) {
        if (code !== 'install_failed' || nowS >= prev.at + INSTALL_RETRY_S) prev.at = nowS;
        return { status: 200, body: { recorded: null } };
      }
      st.refused[buildId] = { reason: reason ?? '', ...(code ? { code } : {}), at: nowS };
    } else {
      delete st.refused[buildId];
    }
    await prov.append({
      stream: `template/${doc.id}`,
      kind: event === 'removed' ? 'retire' : event === 'detached' ? 'deactivate' : 'activate',
      subject: `host:${host}`,
      body: preempted
        ? { buildId, event: 'preempted', ...(madeRoomFor ? { for: madeRoomFor } : {}) }
        : {
            buildId,
            event,
            ...(event === 'removed'
              ? {
                  buildRecord: await buildRecordOf(prov, doc.id, target),
                }
              : {}),
            ...(reason ? { reason } : {}),
            ...(code ? { code } : {}),
          },
    });
    // The snapshot is gone from the host: it no longer holds the build, so `heldBy` drops it now
    // rather than at the agent's next inventory.
    if (event === 'removed') {
      const holds = { ...st.holds };
      delete holds[buildId];
      st.holds = holds;
    }
    return { status: 200, body: { recorded: event } };
  }),

  /**
   * The host's distribution report (host failover §5), for a host-managed build named by its build
   * id. From the host that built it (`claim.host`): `published` (it published the sealed snapshot
   * to the shared filesystem: `dist` is stored, a repeat moving its time and size) for a registered
   * build, `unpublished` (it removed that copy: `dist` is dropped) for any. From a host the control
   * plane told to copy it (`copies[host]`, the wanted pass's own record): `copy_failed`, its code
   * and reason stored on that assignment, the reason as sent (the agent redacts it), as an
   * install_failed's. The snapshot name is not matched against anything the catalog holds (it
   * keeps none): a copy is verified against the manifest hash, the build id, on the copying host,
   * so a wrong name can only make a copy fail. Each is a catalog update under the activation lock,
   * as the wanted pass's copy assignment is, so an assignment and its failure never cross; no
   * provenance record (distribution moves bytes, not a lifecycle event).
   */
  hostDistributionReport: withWake(async (ctx, deps) => {
    const host = hostOf(ctx);
    const { cat } = catalogOf(deps);
    const b = asRecord(ctx.body);
    const event = b.event;
    if (event !== 'published' && event !== 'copy_failed' && event !== 'unpublished')
      throw new CpError('invalid_request', 'event must be published, copy_failed or unpublished');
    const buildId = typeof b.buildId === 'string' ? b.buildId : '';
    if (!MANIFEST_HASH_RE.test(buildId))
      throw new CpError('invalid_request', 'buildId must be sha256:<64 hex>');
    let patch: (y: TemplateBuild, nowS: number) => TemplateBuild;
    if (event === 'published') {
      const { snapshot, sizeBytes } = b;
      if (typeof snapshot !== 'string' || !SNAPSHOT_NAME_RE.test(snapshot))
        throw new CpError('invalid_request', 'snapshot must be a snapshot directory name');
      if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1)
        throw new CpError('invalid_request', 'sizeBytes must be a positive whole number');
      patch = (y, nowS) => ({ ...y, dist: { snapshot, sizeBytes, at: nowS } });
    } else if (event === 'copy_failed') {
      const code = b.code;
      if (typeof code !== 'string' || !(COPY_FAILURES as readonly string[]).includes(code))
        throw new CpError('invalid_request', `code must be one of ${COPY_FAILURES.join(', ')}`);
      if (typeof b.reason !== 'string' || b.reason === '')
        throw new CpError('invalid_request', 'a copy_failed report carries a reason');
      const reason = b.reason.slice(0, 1024);
      if (b.inPlace !== undefined && typeof b.inPlace !== 'boolean')
        throw new CpError('invalid_request', 'inPlace must be a boolean');
      const inPlace = b.inPlace === true ? { inPlace: true as const } : {};
      // `count`: the failures in a row (copyRetryS doubles the wait per one); the wanted pass
      // clears the failure once the host holds the build (copiesToClear). `inPlace`: the host
      // probed a snapshot directory already there, so its retry moves no bytes (copiesFor).
      // An `incompatible` failure stays one, its reason (and inPlace) with it: the probe restore
      // failed on this host, and a later failure of another kind must not make the copy retried
      // or token-worthy.
      patch = (y, nowS) => {
        const a = y.copies![host]!;
        const count = (a.failed ? (a.failed.count ?? 1) : 0) + 1;
        const sticky = a.failed?.code === 'incompatible' ? a.failed : undefined;
        const failed = sticky
          ? { ...sticky, at: nowS, count }
          : { code: code as CopyFailure, reason, at: nowS, count, ...inPlace };
        return { ...y, copies: { ...y.copies, [host]: { ...a, failed } } };
      };
    } else {
      patch = ({ dist: _dist, ...y }) => y;
    }
    // A build id names one build in use (buildById); `published` and `copy_failed` are for a
    // registered build, `unpublished` also for a retired one (the copy goes after the build ends).
    // One build id can name a retired build and its registered rebuild: `unpublished` acts on the
    // ended build, which carries the dist copy (`ok`; the wanted pass lists `unpublish` only for a
    // retired build), before the rebuild; `copy_failed` reaches only the registered one.
    const ok = (x: TemplateBuild) =>
      hostManaged(x) && (x.status === 'registered' || (event === 'unpublished' && x.dist));
    const find = (docs: TemplateDoc[]) => {
      for (const doc of docs) {
        const all = doc.builds.filter(ok);
        const y =
          (event === 'unpublished'
            ? all.find((x) => x.buildId === buildId && x.status !== 'registered')
            : undefined) ?? buildById(all, buildId);
        if (y) return { doc, y };
      }
      return undefined;
    };
    const allowed = (y: TemplateBuild) => {
      if (event === 'copy_failed') {
        if (!y.copies || !Object.hasOwn(y.copies, host))
          throw new CpError('forbidden', 'this host was not assigned a copy of this build');
      } else if (y.claim?.host !== host) {
        throw new CpError('forbidden', 'this host did not build this build');
      }
    };
    const found = find(await cat.list());
    if (!found) throw new CpError('unknown_build', 'no such host-managed build');
    allowed(found.y);
    // Checked again inside the write, under the lock: the build can change in between.
    await activationLock(cat).run('activation', () =>
      cat.update(found.doc.id, async (cur) => {
        const again = cur ? find([cur]) : undefined;
        if (!cur || !again) throw new CpError('unknown_build', 'no such host-managed build');
        allowed(again.y);
        const nowS = seconds(deps);
        return {
          ...cur,
          builds: cur.builds.map((x) => (x === again.y ? patch(x, nowS) : x)),
        };
      }),
    );
    return { status: 200, body: { recorded: event } };
  }),

  /**
   * An admin clears one host's sticky `incompatible` copy assignment of a build (#1454): the probe
   * restore failed there once (another egress CA, instance type or VMM), which nothing retries, and
   * a host fix (a shared CA, a kernel) makes it worth probing again. The assignment is dropped
   * whole, not only its failure: the next wanted pass assigns the copy afresh (copiesFor, the disk
   * rule judged again) only while the host does not hold the build, and lists it; the agent copies
   * and probes it, and only a copy it then holds makes the host a move target (targetsOf) or gets
   * its worker a token. So a cleared mark never makes a target of a host on its own, and a host
   * listing the build meanwhile is assigned nothing. Refusals: an unknown template (404
   * template_not_found) or build (404 unknown_build; a host-managed one, by handle or build id),
   * an unknown host (404 not_found, `reason: unknown_host`: not configured, not heard, never
   * assigned), and 409 copy_refused with `reason` `build_retired` (retired or rejected),
   * `not_incompatible` (no assignment, or one with no or another failure) or `held` (the host's
   * last inventory lists the build: it would get no fresh probe; remove its snapshot there).
   * Under the activation lock, as the wanted pass's assignment and the host's copy_failed are, and
   * checked again there; a `copy` record on the template's stream (the failure cleared) inside
   * the update, so no clear lands without one; audited `copy_cleared`.
   */
  clearCopyFailure: withWake(async (ctx, deps) => {
    const p = requireEnrolledPrincipal(ctx, deps.config);
    if (!isAdmin(p))
      throw new CpError('forbidden', 'clearing a copy failure requires the admin role');
    const host = ctx.params.host ?? '';
    if (!HOST_ID_RE.test(host))
      throw new CpError('invalid_request', `host must match ${HOST_ID_RE}`);
    const { cat, prov } = catalogOf(deps);
    const id = ctx.params.id ?? '';
    const ref = ctx.params.build ?? '';
    const refuse = (reason: CopyRefusal, why: string): never => {
      throw new CpError('copy_refused', why, undefined, { reason });
    };
    const check = (doc: TemplateDoc | null) => {
      if (!doc) throw new CpError('template_not_found', 'no such template');
      const b = buildByRef(doc.builds, ref);
      if (!b || !hostManaged(b))
        throw new CpError('unknown_build', `no host-managed build ${ref} of template ${id}`);
      const a = b.copies && Object.hasOwn(b.copies, host) ? b.copies[host] : undefined;
      const known =
        a !== undefined ||
        deps.hosts?.get(host) !== undefined ||
        (deps.config.templateHosts ?? []).some((h) => h.id === host);
      if (!known)
        throw new CpError('not_found', `no template host ${host}`, undefined, {
          reason: 'unknown_host',
        });
      if (b.status === 'retired' || b.status === 'rejected')
        refuse('build_retired', `build ${b.buildId} is ${b.status}: its copies are not assigned`);
      if (a?.failed?.code !== 'incompatible')
        refuse(
          'not_incompatible',
          a === undefined
            ? `host ${host} has no copy assignment of build ${b.buildId}`
            : `host ${host}'s copy of build ${b.buildId} is not marked incompatible`,
        );
      if (deps.hosts?.get(host)?.holds[b.buildId] !== undefined)
        refuse(
          'held',
          `host ${host} lists build ${b.buildId} in its inventory: a cleared mark would get it no ` +
            'fresh probe; remove its snapshot there first',
        );
      return { b, failed: a!.failed! };
    };
    check(await cat.get(id));
    let out: { b: TemplateBuild; failed: NonNullable<CopyAssignment['failed']> } | undefined;
    let record = '';
    await activationLock(cat).run('activation', () =>
      cat.update(id, async (cur) => {
        const c = check(cur);
        const { [host]: _gone, ...copies } = c.b.copies!;
        const rec = await prov.append({
          stream: `template/${id}`,
          kind: 'copy',
          subject: p.sub,
          body: { build: c.b.handle ?? c.b.buildId, buildId: c.b.buildId, host, cleared: c.failed },
        });
        out = c;
        record = rec.digest;
        return {
          ...cur!,
          builds: cur!.builds.map((x) => (x === c.b ? { ...x, copies } : x)),
        };
      }),
    );
    const { b, failed } = out!;
    console.error(
      `copy: build ${b.buildId}'s incompatible mark on host ${host} cleared by ${p.sub}; the next probe decides`,
    );
    await auditBestEffort(deps, 'clearCopyFailure', b.buildId, {
      subject: p.sub,
      decision: 'copy_cleared',
      templateId: id,
      buildId: b.buildId,
      host,
    });
    return {
      status: 200,
      body: {
        templateId: id,
        buildId: b.buildId,
        host,
        cleared: { code: failed.code, reason: failed.reason, at: failed.at },
        record,
      },
    };
  }),

  /**
   * A worker token (self-serve templates §3.2) for the worker of a registered, host-managed build,
   * issued only to the host that built it (`claim.host`, the control plane's own record, so listing
   * another host's build in an inventory gets nothing), while it still holds the snapshot: its last
   * inventory lists it, or it reported the build `built` after that inventory (a host with no
   * inventory since the control plane started gets nothing until it sends one), and, with an
   * ownership store, while the build's ownership record names it: the token then carries the
   * record's epoch (host failover §6.2). Never for a declared template's worker, nor one not named
   * from the build's handle (`W.id`). Each refusal issues nothing and has a fixed message; an issue
   * is audited by its jti, never the token, and writes no provenance record (a token is a
   * credential, not a lifecycle event).
   */
  hostWorkerToken: async (ctx, deps) => {
    const host = hostOf(ctx);
    const sandbox = deps.config.sandbox;
    if (deps.config.workerTokens !== true || !sandbox)
      throw new CpError('worker_tokens_off', 'this deployment does not issue worker tokens');
    const worker = ctx.params.worker ?? '';
    const docs = (await deps.templates?.list()) ?? [];
    if (!TEMPLATE_WORKER_RE.test(worker) || declaredWorkers(deps, docs).has(worker))
      throw new CpError('forbidden', 'no worker token is issued for this worker id');
    // The registered, host-managed builds carrying this worker id; of those, the one whose handle
    // names it (W.id). A build registered with the feature off may carry the same id (it was never
    // checked), and must not stand in front of the build the id is named from.
    const carrying = docs.flatMap((doc) =>
      doc.builds
        .filter((b) => b.status === 'registered' && hostManaged(b) && b.worker === worker)
        .map((build) => ({ doc, build })),
    );
    if (carrying.length === 0)
      throw new CpError('unknown_build', 'no registered build has this worker');
    const found = carrying.find(
      ({ doc, build }) => worker === workerIdOf(doc.id, build.handle ?? ''),
    );
    if (!found)
      throw new CpError('forbidden', "the worker is not named from its build's handle (W.id)");
    const { build } = found;
    // The host that built it (claim.host), or one the control plane told to copy it (copies, its
    // own record, as the claim is; host failover §5): never one that only says it holds the build.
    // A copy's `failed` is the last failure, kept after a retry that succeeds until the wanted pass
    // clears it (the held report below is what shows a copy landed), so it does not refuse, except `incompatible`, which is
    // never retried: a host whose probe restore failed holds no copy it may run.
    const builder = build.claim?.host === host;
    const copy = build.copies && Object.hasOwn(build.copies, host) ? build.copies[host] : undefined;
    if (!builder && (copy === undefined || copy.failed?.code === 'incompatible'))
      throw new CpError(
        'forbidden',
        'this host did not build this build and was not assigned a copy',
      );
    // Held: the host's last inventory lists it, or (the builder only) it reported the build built
    // after that inventory. Fail closed with no inventory at all: host state is in memory and
    // builtAt is durable, so after a control-plane restart "no inventory" must not read as "built
    // after it" (the agent's next poll sends one). Both times are whole seconds, and the
    // comparison is inclusive: a build reported built in the same second as the last inventory
    // counts as built after it (a fast build's report can land in the inventory's second; that
    // inventory, sent before the snapshot existed, does not list it). A copying host shows a copy
    // held only by listing it: the built report is the builder's.
    const st = deps.hosts?.get(host);
    const builtSince =
      builder && build.builtAt !== undefined && st !== undefined && build.builtAt >= st.at;
    if (st?.holds[build.buildId] === undefined && !builtSince)
      throw new CpError('forbidden', "this host's last inventory does not hold this build");
    // The ownership record (host failover §6.2): a build moved to another host is no longer this
    // host's to run. The builder's first issue writes it {host, 0}; an assigned host's never does
    // (it runs the build only once a move names it), so with no record it is refused. A store
    // error propagates, so the route fails and the agent asks again at its next poll.
    const owner = builder
      ? await deps.buildOwners?.ensure(build.buildId, host)
      : await deps.buildOwners?.get(build.buildId);
    if (deps.buildOwners && owner?.host !== host)
      throw new CpError('forbidden', 'this host does not own this build');
    const { token, exp, jti } = mintWorkerToken(deps.signer, {
      iss: sandbox.issuer,
      worker,
      host,
      buildId: build.buildId,
      ...(owner ? { epoch: owner.epoch } : {}),
      ttlSeconds: deps.config.workerTokenTtlS ?? DEFAULT_WORKER_TOKEN_TTL_S,
      now: seconds(deps),
    });
    await auditBestEffort(deps, 'worker_token_issued', worker, {
      subject: `host:${host}`,
      decision: 'worker_token_issued',
      worker,
      buildId: build.buildId,
      jti,
    });
    return { status: 200, body: { token, expiresAt: exp } };
  },

  hostInventory: withWake(async (ctx, deps) => {
    const host = hostOf(ctx);
    const b = asRecord(ctx.body);
    const holds: Record<string, string> = {};
    const running: string[] = [];
    const inv = Array.isArray(b.holds) ? b.holds : [];
    for (const h of inv) {
      const r = asRecord(h);
      if (
        typeof r.manifestHash === 'string' &&
        MANIFEST_HASH_RE.test(r.manifestHash) &&
        typeof r.template === 'string'
      ) {
        holds[r.manifestHash] = r.template;
        if (r.running === true) running.push(r.manifestHash);
      }
    }
    // The copies in progress (host failover §5): valid build ids only, anything else dropped.
    const copying = Array.isArray(b.copying)
      ? [
          ...new Set(
            b.copying.filter((x): x is string => typeof x === 'string' && MANIFEST_HASH_RE.test(x)),
          ),
        ]
      : [];
    const l = asRecord(b.limits);
    const limits = {
      activeLimit: nonNeg(l.activeLimit) ?? 0,
      idleLimitSeconds: nonNeg(l.idleLimitSeconds) ?? 0,
      buildConcurrency: nonNeg(l.buildConcurrency) ?? 1,
      diskFreeGb: nonNeg(l.diskFreeGb) ?? 0,
      diskFloorGb: nonNeg(l.diskFloorGb) ?? 0,
      agentInstall: l.agentInstall === true,
      preempt: l.preempt === true,
      shared: l.shared === true,
      drain: l.drain === true,
      migrate: l.migrate === true,
    };
    const memory = parseHostMemory(b.memory);
    const start = parseHostStart(l);
    const grace = parseIdleGrace(l);
    // The hash of the host's own registry, never its name (#1141): a value that is not one is
    // dropped, so a malformed report leaves the deployment with no own registry rather than one
    // no image can match.
    const reg =
      typeof b.registrySha256 === 'string' && /^[0-9a-f]{64}$/.test(b.registrySha256)
        ? b.registrySha256
        : undefined;
    // The agent's own version: a git sha (short or full), or nothing from an older agent.
    const ver =
      typeof b.version === 'string' && /^[0-9a-f]{7,40}$/.test(b.version) ? b.version : undefined;
    // A host's unrepeated refusals outlive its inventories (each poll replaces the rest), except
    // for a build the inventory lists running: its unit is installed and started, whatever the
    // refusal said (install-host.sh starts it itself, so the agent never reports it attached).
    const refused = { ...(deps.hosts?.get(host)?.refused ?? {}) };
    for (const id of running) delete refused[id];
    // The agent's drain failures outlive its inventories while the host drains, or while a build's
    // move is asked of it (plan 5 D7): they hold the build, and the view reads them.
    const drainFailed =
      deps.hosts?.drain(host) || (deps.hosts?.moves(host).size ?? 0) > 0
        ? deps.hosts!.get(host)?.drainFailed
        : undefined;
    const at = seconds(deps);
    // The fence block (§6.4) only a host with SBX_SHARED sends; kept with the inventory time and
    // `shared` in Redis, every inventory, so the orphan wait and T_fence survive a control-plane
    // restart, and a shared host's inventory without its block reads as unknown terms, not none.
    // With it, the shared root's state (plan 4b D11): a host that reports it stale, unreachable or recovering is
    // lost, one not ok is no target, and a restart must not forget either.
    const fence = parseFence(b.fence);
    const sharedRoot = inventorySharedRoot(b.sharedRoot, fence, at);
    if (deps.hostFence) {
      try {
        await deps.hostFence.put(host, {
          at,
          ...(limits.shared ? { shared: true as const } : {}),
          ...(fence ? { fence } : {}),
          ...(sharedRoot ? { sharedRoot } : {}),
        });
      } catch (e) {
        console.error(
          `host fence record write failed for ${host}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    deps.hosts?.set(host, {
      at,
      holds,
      copying,
      running,
      refused,
      limits,
      ...(memory ? { memory } : {}),
      ...(start ? { start } : {}),
      ...(grace !== undefined ? { idleGraceSeconds: grace } : {}),
      ...(reg ? { registrySha256: reg } : {}),
      ...(ver ? { version: ver } : {}),
      ...(sharedRoot ? { sharedRoot } : {}),
      ...(drainFailed ? { drainFailed } : {}),
    });
    return { status: 200, body: { host, holds: Object.keys(holds).length } };
  }),

  hostClaimBuilds: async (ctx, deps) => {
    const host = hostOf(ctx);
    const { cat } = catalogOf(deps);
    const b = asRecord(ctx.body);
    const want = Math.min(nonNeg(b.max) ?? 1, CLAIM_MAX);
    const now = seconds(deps);
    // Oldest first, one subject's at a time in turn (§6.1 step 2), so one batch holds no host.
    const listed = await cat.list();
    // The hosts' fence records, for a replica's build host (replicaClaimable): read once per claim,
    // and only when a replica is queued. Unreadable: judged by this process's inventories alone.
    let fence: ReadonlyMap<string, { at: number }> = new Map();
    if (
      deps.hostFence &&
      listed.some((d) => d.builds.some((x) => x.status === 'queued' && x.replica !== undefined))
    ) {
      try {
        fence = (await deps.hostFence.all({ quiet: true })).records;
      } catch (e) {
        console.error(
          `host fence read failed: ${e instanceof Error ? e.message : String(e)}; replica build hosts judged by inventories`,
        );
      }
    }
    const queued = listed
      .flatMap((d) =>
        d.builds.filter((x) => x.status === 'queued' && x.request).map((x) => ({ d, x })),
      )
      .sort(
        (p, q) =>
          (p.x.queuedAtMs ?? p.x.createdAt * 1000) - (q.x.queuedAtMs ?? q.x.createdAt * 1000) ||
          (p.x.handle! < q.x.handle! ? -1 : 1),
      );
    const order: typeof queued = [];
    const bySubject = new Map<string, typeof queued>();
    for (const e of queued) {
      const k = e.d.owner ?? '';
      if (!bySubject.has(k)) bySubject.set(k, []);
      bySubject.get(k)!.push(e);
    }
    while (order.length < queued.length) {
      for (const list of bySubject.values()) if (list.length) order.push(list.shift()!);
    }
    const claimed: Record<string, unknown>[] = [];
    for (const { d, x } of order) {
      if (claimed.length >= want) break;
      let got = false;
      await cat.update(d.id, async (cur) => {
        const doc = cur!;
        const build = doc.builds.find((y) => y.handle === x.handle);
        if (!build || build.status !== 'queued') return doc; // another host took it
        const of = build.rebuildOf
          ? doc.builds.find((z) => (z.handle ?? z.buildId) === build.rebuildOf)
          : undefined;
        // Read only when a rule below needs them: a replica's siblings, a rebuild's old build.
        const pins =
          build.replica !== undefined || of !== undefined
            ? await pinsOf(deps, [doc])
            : new Map<string, string>();
        // Judged on the build as it is now, in its template's update queue: two hosts claiming at
        // once each see the other's claim of a sibling (D3).
        if (!replicaClaimable(deps, doc, build, host, pins, fence, now)) return doc;
        got = true;
        // A rebuild claimed by a host that already holds the snapshot it rebuilds: the host will
        // find it already built, so this is no rebuild, and its report supersedes nothing. Held as
        // placement judges it (heldBy): by the old build's pin when it has one, so a host holding
        // only a copy of a build pinned elsewhere is no holder, and its report supersedes the
        // build and moves the pin to it, the host with the bytes.
        const holds = deps.hosts?.get(host)?.holds ?? {};
        const held =
          of !== undefined &&
          heldBy([{ id: host, holds }], of.buildId, pins.get(of.buildId)).length > 0;
        return {
          ...doc,
          builds: doc.builds.map((y) =>
            y === build
              ? {
                  ...y,
                  status: 'building' as const,
                  claim: { host, at: now, ...(held ? { held: true as const } : {}) },
                }
              : y,
          ),
        };
      });
      if (!got) continue;
      claimed.push({
        template: d.id,
        build: x.handle,
        image: x.request!.image,
        spec: buildJobSpec(d.id, x.request!.image, x.request!.spec),
        ...(x.request!.gateRecordSha256
          ? { gateRecord: `/v1/hosts/${host}/blobs/${x.request!.gateRecordSha256}` }
          : {}),
      });
    }
    return { status: 200, body: { builds: claimed } };
  },

  hostBlob: async (ctx, deps) => {
    hostOf(ctx);
    const { prov } = catalogOf(deps);
    const blob = await prov.getBlob(ctx.params.digest ?? '').catch(() => null);
    if (!blob) throw new CpError('not_found', 'no such document');
    return { status: 200, body: { sha256: ctx.params.digest, base64: blob.toString('base64') } };
  },

  hostBuildLog: async (ctx, deps) => {
    const host = hostOf(ctx);
    const { cat } = catalogOf(deps);
    const { doc, build } = await claimedBuild(deps, host, ctx.params.build ?? '');
    const b = asRecord(ctx.body);
    const now = seconds(deps);
    const entries = (Array.isArray(b.entries) ? b.entries : []).slice(0, 200).flatMap((e) => {
      const r = asRecord(e);
      const level = r.level === 'warn' || r.level === 'error' ? r.level : 'info';
      return typeof r.message === 'string'
        ? [
            {
              at: now,
              level: level as 'info' | 'warn' | 'error',
              step: typeof r.step === 'string' ? r.step.slice(0, 64) : '',
              message: r.message.slice(0, 4096),
            },
          ]
        : [];
    });
    await cat.update(doc.id, async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((y) =>
        y.handle === build.handle
          ? { ...y, log: [...(y.log ?? []), ...entries].slice(-LOG_MAX) }
          : y,
      ),
    }));
    return { status: 200, body: { appended: entries.length } };
  },

  hostBuildReport: async (ctx, deps) => {
    const host = hostOf(ctx);
    const { cat, prov, policy } = catalogOf(deps);
    const { doc, build } = await claimedBuild(deps, host, ctx.params.build ?? '');
    const b = asRecord(ctx.body);
    const event = b.event;
    const stream = `template/${doc.id}`;
    // A quick refusal on what this request read; the same check runs again inside every write
    // below, in the template's update queue, because the build can change in between (an owner's
    // cancel), and a report never overwrites a build the host may no longer report on.
    reportable(build, host);
    const withBuild = (mutate: (y: TemplateBuild, c: TemplateDoc) => Promise<TemplateDoc>) =>
      cat.update(doc.id, async (cur) => {
        const y = cur?.builds.find((x) => x.handle === build.handle);
        if (!cur || !y) throw new CpError('not_found', 'no such build claimed by this host');
        reportable(y, host);
        return mutate(y, cur);
      });
    const patched = (c: TemplateDoc, y: TemplateBuild, patch: Partial<TemplateBuild>) => ({
      ...c,
      builds: c.builds.map((x) => (x === y ? { ...x, ...patch } : x)),
    });
    if (event === 'building' || event === 'probing') {
      await withBuild(async (y, c) => patched(c, y, { status: event }));
      return { status: 200, body: { status: event } };
    }
    if (event === 'failed') {
      const step = typeof b.step === 'string' ? b.step.slice(0, 64) : 'unknown';
      const message = typeof b.message === 'string' ? b.message.slice(0, 4096) : 'the build failed';
      // The record is written inside the update, so a refused report leaves none.
      await withBuild(async (y, c) => {
        await prov.append({
          stream,
          kind: 'build',
          subject: `host:${host}`,
          body: { handle: build.handle!, outcome: 'failed', step, message },
        });
        return patched(c, y, { status: 'failed', reason: { message, step } });
      });
      return { status: 200, body: { status: 'failed' } };
    }
    if (event !== 'built')
      throw new CpError('invalid_request', 'event must be building, probing, built or failed');
    // The build record (T) and the manifest (S), as the host's files: kept in the store byte for
    // byte, so an offline check can read exactly what was reported.
    if (typeof b.templateRecord !== 'string' || typeof b.manifest !== 'string') {
      throw new CpError(
        'invalid_request',
        'a built report carries templateRecord and manifest, each its file as a string',
      );
    }
    let t: Record<string, unknown>;
    let sm: Record<string, unknown>;
    try {
      t = asRecord(JSON.parse(b.templateRecord));
      sm = asRecord(JSON.parse(b.manifest));
    } catch {
      throw new CpError('invalid_request', 'templateRecord and manifest must be JSON');
    }
    const tSha = await prov.putBlob(Buffer.from(b.templateRecord, 'utf8'));
    const sSha = await prov.putBlob(Buffer.from(b.manifest, 'utf8'));
    const { record: policyRecord } = await policy.current();
    const manifestHash = String(t.manifest_hash);
    // Set inside the update (a closure TypeScript's narrowing does not follow).
    const verdict: { failed?: { rule: string; message?: string } } = {};
    let retook = false;
    // The replica build this report's T.unique clash queued once more (plan 5, D2), for the audit.
    let requeued: string | undefined;
    // For W.declared: the declared templates' workers (read once, outside the update queue).
    const others = deps.config.workerTokens === true ? await cat.list() : [];
    // The status re-check, the registration check and both records happen inside the update, so
    // a cancel either lands first (this report is refused, and no record says it registered) or
    // after (it finds the build registered or rejected, and refuses).
    await withBuild(async (y, c) => {
      // Reset per run: a re-run of the update must not keep an earlier run's move.
      retook = false;
      requeued = undefined;
      const buildRec = await prov.append({
        stream,
        kind: 'build',
        subject: `host:${host}`,
        body: {
          handle: build.handle!,
          outcome: 'built',
          manifest_hash: String(t.manifest_hash ?? ''),
          template_record_sha256: tSha,
          manifest_sha256: sSha,
          worker: String(t.worker ?? ''),
          snapshot: String(t.snapshot ?? ''),
        },
      });
      // Registration (§8.2): automatic, by policy, never a person.
      const results = registrationResults(y, t, sm, {
        workerTokens: deps.config.workerTokens === true,
        templateId: c.id,
        handle: y.handle ?? '',
        // The other templates as read before this update, this one as it is now.
        declared: declaredWorkers(deps, [...others.filter((o) => o.id !== c.id), c]),
      });
      // A build id names one build in use of a template: a second build of the same snapshot (the
      // same image and spec, created again with another gate record or profile, which the host
      // finds already built) is not registered beside the first. Except the rebuild of a
      // registered twin: a create of the twin's own inputs, admitted because fresh hosts reported
      // and none held its snapshot (`rebuildOf` names the twin, sandbox-handlers.ts admitBuild).
      // It supersedes the twin in this same update when the twin is still registered, this host
      // did not hold the snapshot when it claimed the build (`claim.held`: the "already built"
      // short cut is no rebuild), and no fresh host but this one holds it (heldFreshElsewhere).
      // This host is left out then: it has just built the snapshot, and its inventory may list it
      // before this report. The twin becomes retired, keeping its id; its live leases move to this
      // build, the tags naming that id (`default` among them) then resolve to this build
      // (buildById), and a `retire` record by the policy names both builds.
      const twin = buildById(
        c.builds.filter((x) => x !== y),
        manifestHash,
      );
      // With worker tokens on, each build's name (so its manifest hash) is its own (self-serve
      // templates §3.3): a rebuild supersedes the build its `rebuildOf` names, by that link, on the
      // same conditions otherwise. No fresh host may hold the old snapshot, this one included: the
      // hashes differ, so this host's inventory no longer stands in for the new snapshot. The tags
      // naming the old id then move to the new one (below). A rebuild of a still-registered build
      // that fails those conditions is rejected (`unsuperseded`), never registered beside it.
      const byLink = deps.config.workerTokens === true;
      // Held as placement judges it: by the build's pin (heldFresh), so a copy elsewhere of a build
      // whose pinned host is gone does not stand in the way of the rebuild that recovers it.
      const pins = await pinsOf(deps, [c]);
      const old = byLink
        ? c.builds.find((x) => x !== y && (x.handle ?? x.buildId) === y.rebuildOf)
        : undefined;
      const supersedes = byLink
        ? old?.status === 'registered' &&
          y.claim?.held !== true &&
          !heldFresh(deps, old.buildId, pins.get(old.buildId))
          ? old
          : undefined
        : twin?.status === 'registered' &&
            y.rebuildOf !== undefined &&
            y.rebuildOf === (twin.handle ?? twin.buildId) &&
            y.claim?.held !== true &&
            !heldFreshElsewhere(deps, manifestHash, host, pins.get(manifestHash))
          ? twin
          : undefined;
      // By the link, a rebuild of a registered build that cannot supersede it is no rebuild
      // (lifecycle §6.1): the host held the old snapshot when it claimed, or a fresh host still
      // holds it (so the old build is usable there). It is rejected, not registered beside it.
      // A retired (or otherwise ended) old build is no registered twin: the rebuild registers.
      const oldName = old ? (old.handle ?? old.buildId) : '';
      const unsuperseded =
        byLink && old?.status === 'registered' && !supersedes
          ? y.claim?.held === true
            ? `the host already held the snapshot of build ${oldName} when it claimed this rebuild: it is no rebuild`
            : `build ${oldName} is still held by a fresh host: it is usable there, so this rebuild is not registered`
          : undefined;
      results.push(
        // By the link, a build of this one's hash besides is still a T.unique clash.
        supersedes && (!byLink || twin === undefined)
          ? {
              rule: 'T.unique',
              passed: true,
              // By the link no fresh host may hold it, this one included (heldFresh).
              message: `supersedes registered build ${supersedes.handle ?? supersedes.buildId}, whose snapshot ${byLink ? 'no fresh host' : 'no other host'} holds`,
            }
          : twin
            ? {
                rule: 'T.unique',
                passed: false,
                // A retired twin is the host's "already built" short cut reporting a snapshot that
                // removal has not reached (or keeps, being shared): say how to get a new build.
                message:
                  twin.status === 'retired'
                    ? `the same snapshot as retired build ${twin.handle ?? twin.buildId}: change the spec, or create again after its snapshot is removed from the host`
                    : `another build of this template (${twin.handle ?? twin.buildId}, ${twin.status}) already has this manifest hash`,
              }
            : unsuperseded
              ? { rule: 'T.unique', passed: false, message: unsuperseded }
              : { rule: 'T.unique', passed: true },
      );
      const failed = results.find((r) => !r.passed);
      verdict.failed = failed;
      // A replica whose snapshot clashes with another build's manifest hash (T.unique, by `twin`)
      // is queued once more with a new handle, so a new worker name and so a new manifest hash, for
      // the same build host (plan 5, D2). Once: the build it queues carries `requeueOf`, and a
      // clash of that one is left rejected (a snapshot build that is byte-reproducible would clash
      // every time). Its reason names the build queued, so the rejection says what follows it.
      const again =
        failed?.rule === 'T.unique' &&
        twin !== undefined &&
        y.replica !== undefined &&
        y.requeueOf === undefined
          ? requeueHandle(deps, c)
          : undefined;
      await prov.append({
        stream,
        kind: 'check',
        subject: 'policy',
        body: {
          policy: policyRecord,
          profile: y.profile,
          at: 'registration',
          build: recordDigest(buildRec.record),
          outcome: failed ? 'rejected' : 'registered',
          results: results as unknown as Record<string, unknown>[],
        },
      });
      // The twin this build supersedes: retired, its leases gone (a retire's), with why. Its record
      // is written in this update too, so a twin is never retired without one, nor one written for
      // a build that did not register.
      const superseded =
        !failed && supersedes
          ? {
              ...supersedes,
              status: 'retired' as const,
              leases: [],
              reason: {
                message: `superseded by build ${build.handle}: ${byLink ? 'rebuilt, held by no fresh host' : 'the same snapshot built again, held by no other host'}`,
                step: 'superseded',
              },
            }
          : undefined;
      // The twin's live leases move to this build, as its tags do: each holder's activation (and
      // the worker it keeps running) carries on, on the build that now has the id. By the link the
      // new build has its own id and worker instead: a moved lease makes it the wanted build, so
      // each holder's activation carries on, on the new build and the worker placement starts for
      // it (the old build, retired, is wanted no more). Each lease keeps its `since` and the
      // `activate` record it cites.
      const nowS = seconds(deps);
      const moved = superseded ? (supersedes!.leases ?? []).filter((l) => l.until > nowS) : [];
      if (superseded) {
        await prov.append({
          stream,
          kind: 'retire',
          subject: 'policy',
          body: {
            build: supersedes!.handle ?? supersedes!.buildId,
            buildId: supersedes!.buildId,
            buildRecord: await buildRecordOf(prov, doc.id, supersedes!),
            from: 'registered',
            reason: superseded.reason.message,
            supersededBy: build.handle!,
            supersededByRecord: recordDigest(buildRec.record),
            leasesMoved: moved.length,
            tags: Object.entries(c.tags)
              .filter(([, id]) => id === supersedes!.buildId)
              .map(([tag]) => tag)
              .sort(),
          },
        });
      }
      // By the link, the superseded build keeps its own id, so the tags naming it move to this
      // build's: a `tag` record by the policy for each, after the retire that moves them.
      let tags = c.tags;
      let tagsMeta = c.tagsMeta;
      if (superseded && byLink) {
        const from = supersedes!.buildId;
        const moving = Object.entries(c.tags)
          .filter(([, id]) => id === from)
          .map(([tag]) => tag)
          .sort();
        if (moving.length > 0) {
          tags = { ...c.tags };
          tagsMeta = { ...(c.tagsMeta ?? {}) };
          for (const tag of moving) {
            await prov.append({
              stream,
              kind: 'tag',
              subject: 'policy',
              body: { tag, buildId: manifestHash, before: from },
            });
            tags[tag] = manifestHash;
            tagsMeta[tag] = { at: nowS, by: null };
          }
          retook = true;
        }
      }
      const next = failed
        ? patched(c, y, {
            status: 'rejected',
            reason: {
              message: `${failed.message ?? failed.rule}${
                again
                  ? `; queued once more as build ${again}`
                  : failed.rule === 'T.unique' && twin !== undefined && y.requeueOf !== undefined
                    ? `; not queued again: it re-queues build ${y.requeueOf}`
                    : ''
              }`,
              rule: failed.rule,
            },
          })
        : {
            ...c,
            ...(tags !== c.tags ? { tags, tagsMeta } : {}),
            builds: c.builds.map((x) =>
              x === y
                ? {
                    ...x,
                    status: 'registered' as const,
                    buildId: manifestHash,
                    worker: String(t.worker ?? ''),
                    builtAt: nowS,
                    ...(moved.length > 0 ? { leases: [...(x.leases ?? []), ...moved] } : {}),
                  }
                : x === supersedes && superseded
                  ? superseded
                  : x,
            ),
          };
      // A first registered build of a template takes `default` (§3.2); later ones are tagged by the
      // owner. So does a build registering while `default` names an ended build (retired or
      // rejected, or none at all), so a bare id resolves again (#909): a `tag` record, as a retire's
      // move writes. A superseding rebuild keeps the twin's id, so its tags already follow; one by
      // the link has moved them above (`tags`).
      if (failed && again) {
        requeued = again;
        return {
          ...next,
          builds: [await requeuedBuild(deps, prov, stream, y, again), ...next.builds],
        };
      }
      if (failed) return next;
      const def = Object.hasOwn(tags, 'default') ? tags.default : undefined;
      if (def === undefined) return { ...next, tags: { ...tags, default: manifestHash } };
      const named = buildById(c.builds, def);
      if (
        def === manifestHash ||
        (named && named.status !== 'retired' && named.status !== 'rejected')
      )
        return next;
      await prov.append({
        stream,
        kind: 'tag',
        subject: `host:${host}`,
        body: { tag: 'default', buildId: manifestHash, before: def },
      });
      retook = true;
      return {
        ...next,
        tags: { ...tags, default: manifestHash },
        tagsMeta: { ...(tagsMeta ?? {}), default: { at: seconds(deps), by: null } },
      };
    });
    if (requeued)
      // By the policy, as the `create` record of the build it queued: no person asked for it.
      await auditBestEffort(deps, 'template_build_requeued', doc.id, {
        subject: 'policy',
        decision: 'template_build_requeued',
        templateId: doc.id,
        buildId: requeued,
        requeueOf: build.handle!,
        rules: 'T.unique',
      });
    if (retook)
      await auditBestEffort(deps, 'template_tags_moved', doc.id, {
        subject: `host:${host}`,
        decision: 'template_tags_moved',
      });
    const { failed } = verdict;
    const outcome = failed ? 'rejected' : 'registered';
    return {
      status: 200,
      body: { status: outcome, ...(failed ? { rule: failed.rule } : { buildId: manifestHash }) },
    };
  },
};

/**
 * The longest a held wanted read takes (#1281), from the request's arrival to its answer, the
 * reads included (#1315): under the routes' and proxies' idle timeouts.
 */
export const WANTED_WAIT_MAX_S = 25;
/**
 * How often a held wanted read re-reads the wanted state with nothing to wake it (#1281): the
 * changes no write is behind (a lease, idle grace, preempt ask or egress grace running out, a
 * worker attaching to the relay). A re-read lists the whole catalog, so not more often; a write
 * or a host report wakes it at once (WantedWake).
 */
export const WANTED_RECHECK_MS = 3000;
/** A version is the digest's prefix: `w1:` and 32 hex characters. */
const WANTED_VERSION_RE = /^w1:[0-9a-f]{32}$/;

/**
 * The long-poll parameters of a wanted read (#1281): `wait` (whole seconds, 0 to 25; above 25 is
 * held to 25) and `since` (a version an earlier answer carried). Absent `wait`: no version, no hold.
 */
function wantedWaitOf(ctx: RequestCtx): { since?: string; waitS?: number } {
  const w = ctx.query.get('wait');
  const s = ctx.query.get('since');
  if (w === null) {
    if (s !== null) throw new CpError('invalid_request', 'since needs wait');
    return {};
  }
  if (!/^\d{1,6}$/.test(w)) throw new CpError('invalid_request', 'wait must be whole seconds');
  if (s !== null && !WANTED_VERSION_RE.test(s))
    throw new CpError('invalid_request', 'since must be a version a wanted answer carried');
  return { waitS: Math.min(Number(w), WANTED_WAIT_MAX_S), ...(s !== null ? { since: s } : {}) };
}

/**
 * The wanted state's version (#1281): a digest of what the agent acts on (`run`, `stop`, `remove`,
 * `preempt`, `starting`, `graced`), not of `egressSids`, which changes with every sandbox and
 * would wake the agent for nothing it starts or stops. None of these carries a per-read field.
 */
export function wantedVersion(body: Record<string, unknown>): string {
  // Each list sorted (by each entry's canonical JSON): the lists follow the catalog's order in
  // places, which is not stable across reads, and a reordering is no change the agent acts on.
  const sorted = (v: unknown) =>
    Array.isArray(v) ? v.map((x) => canonicalJson(x)).sort() : (v ?? null);
  const { run, stop, remove, preempt, starting, graced, publish, copy, unpublish, drain, migrate } =
    body;
  // The distribution lists (host failover §5) only when present, so an answer without them keeps
  // the version it had before they existed.
  const extra = (name: string, v: unknown) => (v === undefined ? {} : { [name]: sorted(v) });
  const key = JSON.stringify({
    run: sorted(run),
    stop: sorted(stop),
    remove: sorted(remove),
    preempt: sorted(preempt),
    starting: sorted(starting),
    graced: sorted(graced),
    ...extra('publish', publish),
    ...extra('copy', copy),
    ...extra('unpublish', unpublish),
    ...extra('drain', drain),
    ...extra('migrate', migrate),
  });
  return `w1:${sha256Hex(key).slice(0, 32)}`;
}

/** Fires the held wanted reads' wake after a host report, whatever its answer (#1281). */
function withWake(h: Handler): Handler {
  return async (ctx, deps) => {
    try {
      return await h(ctx, deps);
    } finally {
      deps.wantedWake?.fire();
    }
  };
}

/** A real wait of `ms`, ended early by `signal`. */
function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Placement's pins (host failover §6.2): each registered, host-managed build to the one host
 * place() may put it on, the owner its record names, else its builder (claim.host); a build with
 * neither is unpinned (placed on any holder, as before). The records are read only with worker
 * tokens on: only a token carries the epoch that fences a move, so with tokens off nothing moves a
 * record, and the heal's `{builder, 0}` (written with tokens on or off) is never moved either, not
 * by a twin supersede that makes another host the builder of the same build id. So with tokens off,
 * and without an ownership store, every build is pinned to its builder. A failed read of the
 * records pins every build to its builder, logged once per call: placement stands, as on a
 * deployment without the records, and the next pass reads them again.
 * A malformed record costs only its own build, pinned to its builder, and the ids are logged
 * once per call.
 */
export async function pinsOf(
  deps: CpDeps,
  docs: readonly TemplateDoc[],
): Promise<Map<string, string>> {
  return (await pinsAndOwnersOf(deps, docs)).pins;
}

/**
 * pinsOf's pins, and the ownership records it read them from (with their epochs, for the wanted
 * answer's `drain`): undefined when it read none (worker tokens off, no store, a failed read).
 */
export async function pinsAndOwnersOf(
  deps: CpDeps,
  docs: readonly TemplateDoc[],
): Promise<{ pins: Map<string, string>; owners: Map<string, BuildOwner> | undefined }> {
  let owners: Map<string, BuildOwner> | undefined;
  if (deps.buildOwners && deps.config.workerTokens === true) {
    try {
      const read = await deps.buildOwners.all();
      owners = read.owners;
      if (read.malformed.length > 0) {
        console.error(
          `build owner record malformed: ${read.malformed.join(', ')}; pinned to builders`,
        );
      }
    } catch (e) {
      console.error(
        `build owner read failed: ${e instanceof Error ? e.message : String(e)}; placing on builders`,
      );
    }
  }
  const pins = new Map<string, string>();
  for (const d of docs)
    for (const b of d.builds) {
      if (b.status !== 'registered' || !hostManaged(b) || pins.has(b.buildId)) continue;
      const host = owners?.get(b.buildId)?.host ?? b.claim?.host;
      if (host !== undefined) pins.set(b.buildId, host);
    }
  return { pins, owners };
}

/**
 * The releases a draining host is asked for (plan 4c D3, D4): drainDecisions' `release`s for this
 * host, by build id. None unless the host drains, this process heard its inventory within
 * HOST_SILENT_S (a silent host's builds follow the crash path) and the ownership records were read
 * (`owners`). Every hold leaves its build where placement puts it. `decided`: false when a read
 * failed (the ownership records, with worker tokens on, or the host records; logged), so the answer
 * cannot tell a release from a hold this pass: the releases are then the last decided answer's
 * (HostRegistry.keptReleases) still held here, registered and not failed since, so the agent goes
 * on with a drain rather than undo it (final review M4), and the caller keeps the drain states it
 * has rather than reopen the mint to a worker that may be draining.
 */
async function drainReleasesOf(
  deps: CpDeps,
  host: string,
  mine: HostState | undefined,
  docs: readonly TemplateDoc[],
  owners: Map<string, BuildOwner> | undefined,
): Promise<{
  releases: Map<string, Extract<DrainDecision, { kind: 'release' }>>;
  decided: boolean;
}> {
  const out = new Map<string, Extract<DrainDecision, { kind: 'release' }>>();
  const none = { releases: out, decided: true };
  const nowMs = deps.now();
  // A host that does not drain is asked only for the builds an admin moves off it (plan 5 D7).
  if (!mine || !deps.hostFence || !deps.hosts) return none;
  if (!mine.drain && deps.hosts.moves(host).size === 0) return none;
  const registry = deps.hosts;
  // Not decided: the last decided answer's releases, those still held here, registered and not
  // failed since, so the agent goes on with its drain rather than undo it (final review M4).
  const undecided = () => {
    const registered = new Set(
      docs.flatMap((d) => d.builds.filter((b) => b.status === 'registered').map((b) => b.buildId)),
    );
    for (const [id, r] of registry.keptReleases(host))
      if (registered.has(id) && mine.holds[id] !== undefined && !mine.drainFailed?.[id])
        out.set(id, r);
    return { releases: out, decided: false };
  };
  if (!owners) return deps.buildOwners && deps.config.workerTokens === true ? undecided() : none;
  if (nowMs - mine.at * 1000 > HOST_SILENT_S * 1000) return none;
  let hosts: HostRecords;
  try {
    hosts = await deps.hostFence.all();
  } catch (e) {
    console.error(
      `drain: host records read failed: ${e instanceof Error ? e.message : String(e)}; the last decided releases stand this pass`,
    );
    return undecided();
  }
  for (const d of drainReleasesFor(deps, host, {
    owners,
    hosts,
    docs,
    live: hostLives(deps),
    nowMs,
  }))
    out.set(d.buildId, d);
  return none;
}

/**
 * The wanted pass's heal (host failover §6.2): each build's own ensure, which writes {host, 0} when
 * the build has no ownership record and nothing when it has one, so no record but these is read.
 * A failure costs only its own build: a malformed record (ensure parses the stored value) would
 * otherwise stop every build after it on every poll. The failures are logged in one line.
 */
export async function healOwners(owners: BuildOwners, buildIds: string[], host: string) {
  const failed: string[] = [];
  for (const id of buildIds) {
    try {
      await owners.ensure(id, host);
    } catch (e) {
      failed.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failed.length > 0) console.error(`build owner heal failed: ${failed.join('; ')}`);
}

/**
 * The wanted answer (§6.3), for GET /v1/hosts/{host}/wanted: `run` in the wanted order (first
 * leased first, the order the agent starts them in), `stop`, `starting` (§6.5), `remove`
 * (§6.1 step 7) and `preempt` (self-serve templates §7.2). `grace`: the
 * host has an idle grace (§6.5): its graced builds stay in `run` and are listed in `graced`, and a
 * graced worker displaced for a wanted build is re-checked for a lease at stop time, under the
 * activation lock (so a lease being taken is written, or not yet begun).
 */
async function wantedAnswer(
  deps: CpDeps,
  host: string,
  nowS: number,
  views: HostView[],
  grace: boolean,
) {
  const { cat } = catalogOf(deps);
  const docs = await cat.list();
  const mine = deps.hosts?.get(host);
  // A worker is never stopped under a live sandbox (§6.3): it drains first, and keeps its slot.
  const busy = await busyWorkers(deps, nowS);
  // Read-only: the same placement takeLease judges by (hostViewsOf). With a grace on any host it
  // also says which unleased builds keep their running worker there (`graced`).
  const { pins, owners } = await pinsAndOwnersOf(deps, docs);
  const p = place(docs, views, nowS, busy, pins);
  // A draining host's builds it can move (plan 4c D3): listed in `drain` instead of any other list.
  const { releases, decided } = await drainReleasesOf(deps, host, mine, docs, owners);
  // From the answer that asks for a release on, the mint, the create and the activation answer the
  // build 503 host_unavailable with `draining` (plan 4c D7): set here, before the agent can act on
  // it, not only at the sweep's next tick. A build this answer puts back in `run` (held again)
  // answers as before at once (ruling 2); an answer that could not decide drops nothing.
  for (const r of releases.values()) deps.failover?.setDrain(r.buildId, host, r, deps.now());
  if (decided) {
    deps.failover?.dropDrains(host, new Set(releases.keys()));
    deps.hosts?.keepReleases(host, releases);
  }
  // Preemption (self-serve templates §7.2): the idle personal workers this host is asked to stop
  // for a system-wide build waiting for room. Each stays in `run` until its `detached`
  // (`preempted`); the build it makes room for is not placed, so not in `run`, until the room shows.
  // Only a host whose agent reports `limits.preempt: true` is asked (planPreemption): on any other
  // (an older agent, which would ignore the list) nothing is stopped, and a system-wide build only
  // such a host could make room for is not waiting, so its lease is refused no_active_slot.
  if (deps.hosts) planPreemption(docs, views, p, nowS, deps.hosts.preemptInputs(nowS), pins);
  const preempt = p.preempt.get(host) ?? [];
  // The plan is the asks: one it no longer lists ends now, and each one it lists is asked again,
  // keeping its first ask's time (HostRegistry.ask), so one unanswered PREEMPT_ASK_TTL_S expires.
  deps.hosts?.dropAsksNotIn(host, new Set(preempt.map((a) => a.worker)));
  for (const a of preempt) deps.hosts!.ask(a.worker, { for: a.for, host, at: nowS });
  const run: Record<string, unknown>[] = [];
  const stop: Record<string, unknown>[] = [];
  const remove: Record<string, unknown>[] = [];
  // The unleased builds this host keeps running in its idle grace, after `run`'s wanted ones (the
  // agent starts nothing for them: their units run).
  const keep: Record<string, unknown>[] = [];
  const displaced: Record<string, unknown>[] = [];
  const shared = liveSnapshots(docs);
  // The workers with a sandbox whose egress events this host may still ship (live, or ended less
  // than EGRESS_GRACE_S ago: egressAccepts). A retired build's worker among them is stopped but not
  // yet removed: its `removed` drops the build from the host's holds, and with it the host's right
  // to ship those sandboxes' last events (hostSandboxes), which the agent sends after the removal.
  const egressOpen = new Set(
    egressAccepts(await hostSandboxes(deps, host, nowS), nowS).map((r) => r.worker),
  );
  // The held builds this host built (claim.host): the only ones its poll heals a record for.
  const builtHere = new Set<string>();
  for (const d of docs) {
    // Wanted with no lease (plan 5, D5): stopped here only as a leased build is.
    const kept = keptActive(d);
    for (const b of d.builds) {
      if (!mine || mine.holds[b.buildId] === undefined || !hostManaged(b)) continue;
      if (b.claim?.host === host) builtHere.add(b.buildId);
      const entry = { template: d.id, buildId: b.buildId, worker: b.worker };
      // A retired build has no lease and is never placed or graced: once its worker is idle (no
      // live sandbox, no pinned session's hold) it is stopped, then removed from the host with its
      // snapshot. A build an admin rejected after the fact (§5.2) is stopped as a retired one is,
      // but is never removed: it is in `stop` only.
      if (b.status === 'retired' || rejectedByAdmin(b)) {
        // Its snapshot or worker serves a build that is not ended: left alone (that build's own
        // entries decide whether its worker runs).
        if (shared(b)) continue;
        if (mine.refused) delete mine.refused[b.buildId];
        if (b.worker && !busy.has(b.worker)) {
          stop.push(entry);
          if (b.status === 'retired' && !egressOpen.has(b.worker)) remove.push(entry);
        }
        continue;
      }
      if (b.status !== 'registered') continue;
      // Released (plan 4c D4): in `drain` only, never in `run` or `stop`, whether it runs or not.
      if (releases.has(b.buildId)) continue;
      if (p.placed.get(b.buildId) === host) {
        run.push(entry);
        continue;
      }
      if (grace && p.graced.get(b.buildId)?.host === host) {
        keep.push(entry);
        continue;
      }
      if (mine.refused) delete mine.refused[b.buildId];
      // "Runs here" is the union placement reads: a held build marked running, or its worker in
      // the memory report's runningWorkers.
      const runsHere =
        mine.running.includes(b.buildId) ||
        (b.worker !== '' && (mine.memory?.running ?? []).includes(b.worker));
      // Owned by another host (a takeover or a move, §6.4): this host's copy serves nothing, the
      // relay refusing its epoch, and a fenced one restarted by systemd re-attaches, refused, until
      // stopped (release gate 2026-12-28, #1471). Stopped busy or not: the busy worker id is the
      // owner's copy serving the sandbox.
      const owner = owners?.get(b.buildId)?.host;
      if (owner !== undefined && owner !== host && runsHere) {
        stop.push(entry);
        continue;
      }
      if (busy.has(b.worker)) continue;
      // Stopped when no lease is left and it is not kept active (a displaced graced worker
      // re-checked below), or when it runs here while placement keeps it on another host (one
      // worker id on two hosts): this host's copy stops.
      if (!kept.has(b.buildId) && liveLeases(b, nowS).length === 0) {
        if (p.displaced.get(b.buildId) === host) displaced.push(entry);
        else stop.push(entry);
        continue;
      }
      if (runsHere) stop.push(entry);
    }
  }
  // A graced worker displaced for a wanted build is the one stop nobody asked for: at stop time,
  // the catalog is read again under the activation lock (no lease half-written), and a build
  // leased since keeps its worker running.
  if (displaced.length > 0) {
    await activationLock(cat).run('activation', async () => {
      const t = seconds(deps);
      for (const e of displaced) {
        const cur = await cat.get(e.template as string);
        const now = cur ? buildById(cur.builds, e.buildId as string) : undefined;
        if (
          now &&
          now.status === 'registered' &&
          !keptActive(cur!).has(now.buildId) &&
          liveLeases(now, t).length === 0
        )
          stop.push(e);
      }
    });
  }
  // The agent starts `run` in order, as many as its start limit allows: the order placement uses
  // (system-wide builds first, then personal ones, first leased first within each).
  const order = new Map(wantedBuilds(docs, nowS).map((w, i) => [w.build.buildId, i]));
  run.sort((a, b) => order.get(a.buildId as string)! - order.get(b.buildId as string)!);
  // The graced builds stay in `run` (their units keep running), soonest grace end first, and are
  // listed in `graced` so the agent counts them without guessing.
  keep.sort(
    (a, b) =>
      p.graced.get(a.buildId as string)!.until - p.graced.get(b.buildId as string)!.until ||
      ((a.buildId as string) < (b.buildId as string) ? -1 : 1),
  );
  run.push(...keep);
  // Every build this poll keeps on this host (placed here, or graced here) and that this host built
  // (its claim.host, the worker-token route's own rule) has an ownership record (host failover
  // §6.2): a missing one is written {host, 0}. A build another host built, or one with no claim, is
  // left to its builder: with worker tokens off, several hosts can hold one build, and a record
  // naming one that did not build it would refuse the builder's token once tokens are on. Placement
  // is sticky to the host running a worker, so placed here is the host whose inventory shows it
  // running, else placement's choice.
  // Best effort, per build (healOwners): the answer, which never reads the records, stands.
  // Not the `drain` builds: each was released for a record that names this host, so none is missing.
  if (deps.buildOwners) {
    await healOwners(
      deps.buildOwners,
      run.map((e) => e.buildId as string).filter((id) => builtHere.has(id)),
      host,
    );
  }
  // One worker id can serve two builds (two builds of one template from one image): a worker in
  // `run` for one (wanted or graced) is never in `stop` for the other, or every poll would stop and
  // restart it. A retired build in `remove` shares no worker with a build in `run` (liveSnapshots).
  // A `drain` worker is in no `stop` either: drainDecisions releases a worker only with every
  // build it carries (`worker_shared`), so no other build's entry names it.
  const runs = new Set(run.map((e) => e.worker));
  const stops = stop.filter((e) => !runs.has(e.worker));
  const drain = [...releases.values()].map((r) => ({
    worker: r.worker,
    buildId: r.buildId,
    ownerEpoch: r.epoch,
    graceSeconds: r.graceS,
    since: r.since,
  }));
  // Of `run`, the builds whose worker is not attached to the relay (its presence, as readiness
  // reads it); the agent counts those whose unit it runs as starting. Absent when the presence
  // cannot be read: the agent then counts its own recent starts.
  let starting: string[] | undefined;
  if (deps.presence) {
    try {
      const attached = new Map(
        (await deps.presence.list()).map((r) => [r.sandboxId, r.capacityMax]),
      );
      starting = unattachedPlaced(docs, p, attached, nowS)
        .filter((x) => x.host === host)
        .map((x) => x.buildId);
    } catch {
      starting = undefined;
    }
  }
  const { publish, copy, unpublish } = mine
    ? await distributionOf(deps, cat, docs, host, mine, views, nowS)
    : { publish: [], copy: [], unpublish: [] };
  // A declared worker this host migrates (plan 5 D8, D10), from the migrations store's memory: its
  // worker is in no other list (a declared worker never is: not hostManaged).
  const migrate = await migrateEntries(deps, host);
  return {
    status: 200,
    body: {
      run,
      stop: stops,
      remove,
      preempt,
      ...(starting ? { starting } : {}),
      ...(grace ? { graced: keep.map((x) => x.buildId as string) } : {}),
      ...(publish.length > 0 ? { publish } : {}),
      ...(copy.length > 0 ? { copy } : {}),
      ...(unpublish.length > 0 ? { unpublish } : {}),
      ...(drain.length > 0 ? { drain } : {}),
      ...(migrate.length > 0 ? { migrate } : {}),
    },
  };
}

/**
 * The wanted answer's distribution lists (host failover §5; the rules are distribution.ts's):
 * `publish` and `unpublish` to the builder, `copy` to an assigned host. `unpublish` waits for every
 * host's last inventory, stale ones included. A copy is listed and assigned only to a host placement
 * reads (fresh, `views`), by its last inventory's figures. A new assignment, `copies[host] =
 * {at}`, is written before it is listed: in one activation-lock section per pass, as the host's
 * `copy_failed` is (hostDistributionReport), and only if the build, read again there, is still
 * registered, published and unassigned to this host; an assignment found there is listed as an
 * existing one is (copyRelisted). The same section clears the failure of a copy the host now holds
 * (copiesToClear). A failed write is logged and lists nothing for its template: the rest of the
 * answer stands, and the next pass tries again.
 */
async function distributionOf(
  deps: CpDeps,
  cat: Required<NonNullable<CpDeps['templates']>>,
  docs: TemplateDoc[],
  host: string,
  mine: HostState,
  views: HostView[],
  nowS: number,
) {
  const publish = publishFor(docs, host, mine);
  const unpublish = unpublishFor(
    docs,
    host,
    (deps.hosts?.all() ?? []).map(([, h]) => h.holds),
    (h, id) => deps.hosts?.mayBeCopying(h, id, nowS) ?? true,
  );
  const copy: CopyEntry[] = [];
  if (!views.some((v) => v.id === host)) return { publish, copy, unpublish };
  const margin = deps.config.copyDiskMarginGb ?? DEFAULT_COPY_DISK_MARGIN_GB;
  const c = copiesFor(docs, host, mine, nowS, margin);
  copy.push(...c.listed);
  for (const n of c.notAssigned)
    if (deps.hosts?.logCopyRefusal(host, n.buildId, n.line, nowS) ?? true) console.error(n.line);
  const clear = copiesToClear(docs, host, mine);
  if (c.assign.length === 0 && clear.length === 0) return { publish, copy, unpublish };
  const byDoc = new Map<string, { entries: CopyEntry[]; clear: Set<string> }>();
  const docOf = (id: string) => {
    let v = byDoc.get(id);
    if (!v) byDoc.set(id, (v = { entries: [], clear: new Set() }));
    return v;
  };
  for (const e of c.assign) docOf(e.template).entries.push(e);
  for (const e of clear) docOf(e.template).clear.add(e.buildId);
  await activationLock(cat).run('activation', async () => {
    const t = seconds(deps);
    for (const [id, { entries, clear: held }] of byDoc) {
      let got: CopyEntry[] = [];
      try {
        await cat.update(id, async (cur) => {
          got = [];
          if (!cur) throw new CpError('unknown_build', `template ${id} is gone`);
          const want = new Set(entries.map((e) => e.buildId));
          const done = new Set<string>();
          const builds = cur.builds.map((b) => {
            // A copy the host holds: its failures in a row end (copiesToClear), unless incompatible.
            const was = b.copies && Object.hasOwn(b.copies, host) ? b.copies[host] : undefined;
            if (
              held.has(b.buildId) &&
              b.status === 'registered' &&
              was?.failed !== undefined &&
              was.failed.code !== 'incompatible'
            )
              return { ...b, copies: { ...b.copies, [host]: { at: was.at } } };
            if (
              !want.has(b.buildId) ||
              done.has(b.buildId) ||
              b.status !== 'registered' ||
              !hostManaged(b) ||
              !b.dist
            )
              return b;
            done.add(b.buildId);
            const entry: CopyEntry = {
              template: id,
              buildId: b.buildId,
              worker: b.worker,
              snapshot: b.dist.snapshot,
              sizeBytes: b.dist.sizeBytes,
            };
            const a = b.copies && Object.hasOwn(b.copies, host) ? b.copies[host] : undefined;
            if (a) {
              // Found here, written by another pass: listed as copiesFor lists one, but a `disk`
              // failure, whose relisting needs the room copiesFor judges, waits for the next pass.
              if (copyRelisted(a, t) && a.failed?.code !== 'disk') got.push(entry);
              return b;
            }
            got.push(entry);
            return { ...b, copies: { ...b.copies, [host]: { at: t } } };
          });
          return { ...cur, builds };
        });
        copy.push(...got);
      } catch (err) {
        console.error(
          `copy assignment failed: template ${id} to host ${host}: ${(err as Error)?.message ?? String(err)}`,
        );
      }
    }
  });
  return { publish, copy, unpublish };
}
