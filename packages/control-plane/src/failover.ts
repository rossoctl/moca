import { hostManaged } from './activation.js';
import { relayCurrent, type BuildOwner } from './build-owner.js';
import { auditBestEffort, seconds } from './handler-util.js';
import type { CpDeps } from './handlers.js';
import {
  FENCE_REFUSALS,
  fenceOf,
  sharedRootState,
  type HostRecord,
  type HostRecords,
  type SharedRoot,
  type SharedRootState,
} from './host-fence.js';
import { heldBy, workerIdOf } from './host-handlers.js';
import type { BuildMoveRecord, HostDrainRecord } from './host-limits.js';
import { inputsKey } from './replica-set.js';
import type { TemplateBuild, TemplateDoc } from './template-catalog.js';

/**
 * Crash takeover (host failover spec §6.4, plan 4): a sweep marks a build orphaned when its owner's
 * agent is silent, or reports its shared root stale, unreachable or recovering (plan 4b D12), and no relay
 * holds a live marker for it, waits T_fence from that first sighting, then moves its ownership to
 * a fresh host whose shared root is ok, holding a verified copy. Every unknown fails closed: a
 * host with no persisted report is never read as silent, and any doubt about the fence terms keeps
 * the build where it is.
 */

/** How often the sweep runs, ms: a mark's orphanAt is at most this late after the condition began. */
export const FAILOVER_SWEEP_MS = 15_000;

/**
 * An owner whose persisted last inventory is older than this, seconds, is silent; a target must be
 * fresher. The agent polls every few seconds, so a minute of silence is a lost host, not a slow one.
 */
export const HOST_SILENT_S = 60;

/** SH_FAILOVER_MARGIN_SECONDS's default: added to the largest reported fence time. */
export const DEFAULT_FAILOVER_MARGIN_S = 30;

/**
 * SH_OWNER_LIVE_SECONDS's default and its floor. Must stay above the relay's RELAY_LIVE_LOST_MS
 * (60 s, sandbox-relay relay.ts), which drops a session whose live writes have not landed for that
 * long: the marker must outlast the drop, so a build is never marked while its worker is attached.
 */
export const DEFAULT_OWNER_LIVE_S = 90;
export const OWNER_LIVE_MIN_S = 90;

/**
 * Why an orphaned build does not move: a fence refusal; `relay_too_old`, no sign that the relay
 * that last attached the build drops a session whose live writes fail (relayCurrent); no host to
 * move it to (`no_failover_target`); or hosts that would be one, had they not reported their shared
 * root other than ok (`target_shared_root_not_ok`, plan 4b D12). The API's `stuck` enum, in full.
 */
export const FAILOVER_REFUSALS = [
  ...FENCE_REFUSALS,
  'relay_too_old',
  'no_failover_target',
  'target_shared_root_not_ok',
] as const;
export type FailoverRefusal = (typeof FAILOVER_REFUSALS)[number];

/**
 * A drain's close bound past its grace, s (plan 4c D7): the leases' sync (20), the shared root's
 * syncfs (30), the unit's stop (30) and an agent pass (10). A released build's move is due by the
 * drain's since + graceSeconds + this.
 */
export const DRAIN_CLOSE_S = 90;
/** The Retry-After of a draining build's 503, s: the move usually lands within an agent pass. */
export const DRAIN_RETRY_S = 5;
/**
 * Every `stuck` of a `503 host_unavailable` and every `takeoverStuck`: the sweep's refusals, and
 * `drain_overdue`, a drained build whose move is past its due time with no release (plan 4c D7).
 */
export const HOST_UNAVAILABLE_STUCK = [...FAILOVER_REFUSALS, 'drain_overdue'] as const;

export type Decision =
  /** `root`: the owner is lost by its own report (stale, unreachable or recovering), not by its silence. */
  | { kind: 'mark'; buildId: string; epoch: number; root?: SharedRootState }
  | { kind: 'clear'; buildId: string; epoch: number }
  /** `orphanAt`: the mark the wait ran from; the move lands only while the record still has it. */
  | { kind: 'move'; buildId: string; epoch: number; to: string; orphanAt: number }
  /** Orphaned, T_fence not yet passed: `until` is orphanAt + T_fence, epoch ms. */
  | { kind: 'wait'; buildId: string; until: number }
  | { kind: 'stuck'; buildId: string; reason: FailoverRefusal };

/**
 * What readiness and the mint's 503 read for a build: its last wait or stuck decision; or `drain`,
 * released by its draining `host` (plan 4c D7), its move due by `until` (epoch ms: grace +
 * DRAIN_CLOSE_S past the drain's since or this process's first release of it, the later; setDrain).
 * A held build has none.
 */
export type FailoverState =
  | { kind: 'wait'; until: number }
  | { kind: 'stuck'; reason: FailoverRefusal }
  | { kind: 'drain'; until: number; host: string };

/**
 * A fresh-host view as the target rule reads it, from the in-memory registry (deps.hosts): its last
 * inventory time (epoch s), what it holds, how many workers it runs, whether it is shared, and its
 * shared root as that inventory said it (HostState.sharedRoot).
 */
export interface HostLive {
  at: number;
  holds: Record<string, string>;
  running: number;
  shared: boolean;
  sharedRoot?: SharedRoot;
}

/**
 * A host's shared-root state from its newer report, by `at` (plan 4b D12): the in-memory view's
 * when it is strictly newer than the persisted record (a failed Redis write must not hide a later
 * report), the record's otherwise (another replica may have heard a later one), read as
 * sharedRootState does.
 */
export function rootOf(
  rec: HostRecord | undefined,
  live: HostLive | undefined,
): SharedRootState | undefined {
  if (rec === undefined) return live?.sharedRoot?.state;
  return live !== undefined && live.at > rec.at ? live.sharedRoot?.state : sharedRootState(rec);
}

/**
 * A shared root its own host reports it cannot write through: the host is lost (D12). `recovering`
 * too (release gate 2026-12-28): its gate is closed and its workers stopped, and a recovery whose
 * remount keeps failing is asked again every SBX_SHARED_RETRY_S, so a host that lost its storage
 * alternates `unreachable` and `recovering`; were `recovering` not lost, each one would clear the
 * mark and T_fence would never run out. A recovery that succeeds ends within its own bounds (at
 * most 300 s at the defaults: the lock 20, the cut 30, the writers' stop 60, the wait for the
 * watch's cuts 30, the detach 30, the remount 120 and the probe 10), inside T_fence (336 s), so it
 * opens the gate before any move.
 */
export const lostRoot = (s: SharedRootState | undefined): boolean =>
  s === 'stale' || s === 'unreachable' || s === 'recovering';

/**
 * The sweep's process memory, held in deps.failover: each build's last wait or stuck decision, and
 * what was already logged, so a condition that holds for hours is logged once per process.
 */
export class FailoverMemory {
  private readonly states = new Map<string, FailoverState>();
  /** Hosts logged as unknown (no record, or a malformed one), and malformed owner records. */
  readonly loggedHosts = new Set<string>();
  readonly loggedOwners = new Set<string>();
  /** Drained builds logged overdue (past their until with no release), while their state stands. */
  readonly loggedOverdue = new Set<string>();
  /**
   * When this process's sweep started, epoch ms (startFailoverSweep, or the first tick): no host
   * reads as silent until HOST_SILENT_S after it, since this process could not hear the hosts before.
   */
  startedMs?: number;
  /**
   * True once a tick past that grace has completed (sweepFailover): from then on every build marked
   * in Redis has its state here, within a tick. Until then orphanRefusal reads the ownership record
   * even for a build presence lists (#1453).
   */
  settled = false;

  state(buildId: string): FailoverState | undefined {
    const s = this.states.get(buildId);
    return s && { ...s };
  }
  /** Sets the build's state; true when it differs from the one held (a change worth a log line). */
  set(buildId: string, s: FailoverState): boolean {
    const old = this.states.get(buildId);
    this.states.set(buildId, s);
    if (s.kind !== 'drain') this.firstReleaseS.delete(buildId);
    return (
      !old ||
      old.kind !== s.kind ||
      (s.kind === 'stuck' && old.kind === 'stuck' && old.reason !== s.reason)
    );
  }
  delete(buildId: string): void {
    this.states.delete(buildId);
    this.loggedOverdue.delete(buildId);
    this.firstReleaseS.delete(buildId);
  }
  /**
   * The drain's release moved the build off its owner at `fromEpoch` (releaseOwnership): setDrain
   * sets no drain state for a release decided at that epoch (a sweep tick or a wanted answer that
   * read the record before the move), so the moved build does not answer `503 draining` until the
   * next tick. Kept until a tick reads the record at another epoch (prune) or the record goes.
   */
  released(buildId: string, fromEpoch: number): void {
    this.releasedFrom.set(buildId, fromEpoch);
  }
  /** Forgets the release marks a read of the records (owners) has caught up with. */
  prune(owners: ReadonlyMap<string, { epoch: number }>): void {
    for (const [id, e] of [...this.releasedFrom])
      if (owners.get(id)?.epoch !== e) this.releasedFrom.delete(id);
  }
  /** Forgets every build but these: one whose record is gone has no state. */
  retain(buildIds: ReadonlySet<string>): void {
    for (const id of [...this.states.keys()]) if (!buildIds.has(id)) this.delete(id);
    for (const id of [...this.releasedFrom.keys()])
      if (!buildIds.has(id)) this.releasedFrom.delete(id);
  }
  /**
   * Forgets every drain state of `host`'s but `keep`'s: all of them at its undrain, so its builds
   * answer as before at once; those its wanted answer no longer releases (held again, moved).
   */
  dropDrains(host: string, keep: ReadonlySet<string> = new Set()): void {
    for (const [id, s] of [...this.states])
      if (s.kind === 'drain' && s.host === host && !keep.has(id)) this.delete(id);
  }
  /**
   * Sets a released build's drain state (plan 4c D7). Its move is due DRAIN_CLOSE_S past the grace
   * from when the worker can first have been asked: the drain's since, or, later, when this process
   * first released the build (a build held, then released late, or a drain failure retried by an
   * edit, is not born overdue). That first release is kept while the state stays `drain`, and
   * forgotten with it (moved, held, undrained, drain_failed, orphaned); a restart forgets it too,
   * and the new process counts from its own first release. `force`: the sweep's own decision,
   * which replaces a wait or stuck the crash path no longer holds; else (the wanted answer) the
   * crash path's state wins until the sweep decides again. Nothing, false, for a release decided at
   * `r.epoch` when the build was released off that epoch since (released). True when the kind
   * changed.
   */
  setDrain(
    buildId: string,
    host: string,
    r: { since: number; graceS: number; epoch?: number },
    nowMs: number,
    force = false,
  ): boolean {
    if (r.epoch !== undefined && this.releasedFrom.get(buildId) === r.epoch) return false;
    const old = this.states.get(buildId);
    if (!force && old && old.kind !== 'drain') return false;
    const first = this.firstReleaseS.get(buildId) ?? Math.floor(nowMs / 1000);
    const changed = this.set(buildId, {
      kind: 'drain',
      until: this.drainUntil(buildId, r, nowMs),
      host,
    });
    this.firstReleaseS.set(buildId, first);
    return changed;
  }
  /**
   * The `until` setDrain would set for a released build now, epoch ms, writing nothing (the
   * operator view's): DRAIN_CLOSE_S past the grace from the later of the drain's since and this
   * process's first release of the build (now, if none).
   */
  drainUntil(buildId: string, r: { since: number; graceS: number }, nowMs: number): number {
    const first = this.firstReleaseS.get(buildId) ?? Math.floor(nowMs / 1000);
    return (Math.max(r.since, first) + r.graceS + DRAIN_CLOSE_S) * 1000;
  }
  /** buildId -> when this process first released it, epoch s, while its state is `drain`. */
  private readonly firstReleaseS = new Map<string, number>();
  /** buildId -> the owner epoch a drain's release moved it off (released). */
  private readonly releasedFrom = new Map<string, number>();
}

/**
 * The owners whose host has no persisted record, or a malformed one: unknown, so their builds get
 * no decision (Review Focus 1: after a restart, a host whose report has not come back must not read
 * as silent).
 */
export function unknownHosts(owners: Map<string, BuildOwner>, hosts: HostRecords): Set<string> {
  const bad = new Set(hosts.malformed);
  const out = new Set<string>();
  for (const o of owners.values())
    if (bad.has(o.host) || !hosts.records.has(o.host)) out.add(o.host);
  return out;
}

/**
 * The move target for a build: a host other than the owner, fresh (inventory under silentS old) and
 * shared in its in-memory view, whose persisted record is shared with a fence block, that holds
 * the build (heldBy, unpinned) and either built it (`claim.host`) or was assigned a copy
 * (`copies[host]`) without an `incompatible` failure: hostWorkerToken's rule, so the target can be
 * issued its worker token. A copy still in progress, or failed and not landed, is not held, so
 * the host is no target. Of those, only one whose shared root is ok by its newer report (rootOf;
 * plan 4b D12): recovering, stale, unreachable and unknown are not, nor no sharedRoot beside
 * `freezeS`. A draining host (`draining`, plan 4c D2) is never one: it is giving its builds away.
 * Ties: fewest workers running, then the host id. `target_shared_root_not_ok` when
 * some host qualifies but for its shared root, `no_failover_target` when none does.
 */
export function targetOf(
  ...a: Parameters<typeof targetsOf>
): { to: string } | { stuck: 'no_failover_target' | 'target_shared_root_not_ok' } {
  const t = targetsOf(...a);
  return 'stuck' in t ? t : { to: t.to[0]! };
}

/**
 * Every move target targetOf could pick, best first (targetOf's is the first): the rules and the
 * order are targetOf's, and the order is the same for every build (fewest workers running, then the
 * host id), so the targets of several builds keep it when intersected (drainDecisions). `avoid`
 * (plan 5 D4, siblingsOwned) ranks first when given: fewest siblings, then that order. The callers
 * that move a unit rank the unit's common targets by its own `avoid` (apart), which is the same.
 */
export function targetsOf(
  buildId: string,
  owner: string,
  docs: readonly TemplateDoc[],
  live: ReadonlyMap<string, HostLive>,
  records: Map<string, HostRecord>,
  nowMs: number,
  silentS: number,
  draining: ReadonlySet<string>,
  avoid: ReadonlyMap<string, number> = new Map(),
): { to: string[] } | { stuck: 'no_failover_target' | 'target_shared_root_not_ok' } {
  const builds = docs.flatMap((d) =>
    d.builds.filter((b) => b.buildId === buildId && b.status === 'registered' && hostManaged(b)),
  );
  const eligible = (h: string) =>
    builds.some((b) => {
      if (b.claim?.host === h) return true;
      const c = b.copies && Object.hasOwn(b.copies, h) ? b.copies[h] : undefined;
      return c !== undefined && c.failed?.code !== 'incompatible';
    });
  const fresh = [...live]
    .filter(([id, h]) => {
      const rec = records.get(id);
      return (
        id !== owner &&
        !draining.has(id) &&
        h.shared &&
        nowMs - h.at * 1000 < silentS * 1000 &&
        rec?.shared === true &&
        rec.fence !== undefined &&
        eligible(id)
      );
    })
    .map(([id, h]) => ({ id, holds: h.holds, running: h.running }));
  const held = heldBy(fresh, buildId, undefined);
  if (held.length === 0) return { stuck: 'no_failover_target' };
  const ok = held.filter((h) => rootOf(records.get(h.id)!, live.get(h.id)) === 'ok');
  if (ok.length === 0) return { stuck: 'target_shared_root_not_ok' };
  ok.sort((a, b) => a.running - b.running || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const to = ok.map((h) => h.id);
  return { to: apart(to, avoid) };
}

/**
 * `hosts`, in targetsOf's order, ranked again by `avoid` first (plan 5 D4): fewest siblings, then
 * the order they came in (a stable sort). Never drops a host: anti-affinity is a preference, never a
 * hold, so a host that owns a sibling is still a target, last among equals.
 */
export const apart = (hosts: readonly string[], avoid: ReadonlyMap<string, number>): string[] =>
  [...hosts].sort((a, b) => (avoid.get(a) ?? 0) - (avoid.get(b) ?? 0));

/**
 * A move unit's siblings per host (plan 5 D4), its `avoid`: of the replica sets its registered
 * builds (`unit`, by build id) belong to, the other registered members, counted once per worker (a
 * replica's worker is its own, D2), at the host this pass decided to move it to (`decided`, by build
 * id) or else where its ownership record names. A member with no record counts nowhere; a build
 * with no index has no siblings. Computed once per unit, never per build, so every build of one
 * unit ranks its targets alike and their intersection keeps the order (plan 4c's common target).
 */
export function siblingsOwned(
  unit: readonly string[],
  owners: ReadonlyMap<string, BuildOwner>,
  docs: readonly TemplateDoc[],
  decided: ReadonlyMap<string, string>,
): Map<string, number> {
  const mine = new Set(unit);
  const sets = new Set<string>();
  for (const d of docs)
    for (const b of d.builds) {
      if (b.status !== 'registered' || !mine.has(b.buildId)) continue;
      const inputs = b.replica === undefined ? undefined : inputsKey(b);
      if (inputs !== undefined) sets.add(`${d.id}\n${inputs}`);
    }
  const at = new Map<string, string>();
  if (sets.size > 0)
    for (const d of docs)
      for (const b of d.builds) {
        if (b.status !== 'registered' || b.replica === undefined) continue;
        if (mine.has(b.buildId)) continue;
        const inputs = inputsKey(b);
        if (inputs === undefined || !sets.has(`${d.id}\n${inputs}`)) continue;
        const host = decided.get(b.buildId) ?? owners.get(b.buildId)?.host;
        if (host !== undefined) at.set(b.worker, host);
      }
  const out = new Map<string, number>();
  for (const h of at.values()) out.set(h, (out.get(h) ?? 0) + 1);
  return out;
}

/**
 * The crash path's unit of a build: its owner and the worker a registered build of it names (the
 * first such), so the builds one worker carries on one owner share it; a build with no registered
 * entry is its own.
 */
export function unitsOf(
  docs: readonly TemplateDoc[],
  owners: Map<string, BuildOwner>,
): (buildId: string) => string {
  const workerOf = new Map<string, string>();
  for (const d of docs)
    for (const b of d.builds)
      if (b.status === 'registered' && !workerOf.has(b.buildId)) workerOf.set(b.buildId, b.worker);
  return (buildId) => {
    const w = workerOf.get(buildId);
    return w === undefined ? `build ${buildId}` : `${owners.get(buildId)?.host} ${w}`;
  };
}

/**
 * Each build's decision this tick, from its ownership record (owners), every host's persisted
 * record (hosts), the catalog (docs) and the fresh-host views (live). Times: nowMs and the
 * records' orphanAt and liveAt are epoch ms; HostRecord.at and HostLive.at are epoch s.
 *
 * A build is orphaned iff its owner's record is shared, the owner is lost, and its live marker is
 * absent or at least liveS old (markOrphan's and move's guard). Lost: its last inventory is older
 * than silentS, or that report says its shared root is `stale`, `unreachable` or `recovering`
 * (plan 4b D12, lostRoot: its gated workers have detached, so the marker lapses; the wait is still
 * the full T_fence from the mark). `unknown` and none are lost only by silence. The last inventory is the later
 * of the persisted HostRecord.at and the in-memory view's at (a failed Redis write must not make a
 * reporting host silent); its shared root is the newer report's (rootOf).
 * - Owner unknown (no record, or a malformed one): no decision.
 * - Owner silent by its reports, but this process's sweep started (startedMs) at most silentS ago:
 *   no mark and no move. After a control-plane outage every persisted `at` is old because nobody
 *   listened, not because the hosts were silent; their next inventory comes within the grace. The
 *   grace answers silence only: a fresh `stale`, `unreachable` or `recovering` report is marked at once, and waits
 *   the full T_fence from the mark. A mark already set is kept, neither cleared (the wait would
 *   restart) nor acted on, but its wait or stuck is decided as below, so the mint and the create
 *   answer it from the start (#1453); without the target check, since no host has reported to this
 *   process yet: a wait, never `no_failover_target`. Neither is ever a move in the grace.
 * - Not orphaned: `clear`, only when orphanAt is set (clearOrphan writes even when it is absent).
 * - Orphaned, no orphanAt: `mark`, then this tick's wait or stuck as though orphanAt were nowMs (the
 *   state readiness reads at once; the sweep keeps it only when the mark lands). Never a move.
 * - Orphaned, orphanAt set: the fence over every record first, `stuck` with its reason when it
 *   refuses; then the owner's relay, `stuck` `relay_too_old` unless relayCurrent (a build with no
 *   live write from this release, one that never attached included, fails closed); then the
 *   target, `stuck` `no_failover_target` with none, or `target_shared_root_not_ok` when the only
 *   candidates' shared roots are not ok; then `wait` until orphanAt + T_fence, or
 *   `move` once nowMs has reached it.
 * - The builds one worker carries on one owner are decided as one (final review I1): stuck together,
 *   waiting together until each one's wait is over, and moving together to one target they all
 *   have (`no_failover_target` when there is none), which the sweep moves in one step (moveMany).
 */
export function orphanDecisions(i: Parameters<typeof orphanPlan>[0]): Decision[] {
  return orphanPlan(i).decisions;
}

/**
 * orphanDecisions, with `targets`: for each orphaned build whose wait or move found targets, the
 * target its worker's builds would move to now, the best they all have (null when they have none in
 * common), as the sweep's moveMany would take them; in the start-up grace, as it would once the
 * grace ends. The operator view shows it (failover-view.ts).
 */
export function orphanPlan(i: {
  owners: Map<string, BuildOwner>;
  hosts: HostRecords;
  docs: TemplateDoc[];
  live: ReadonlyMap<string, HostLive>;
  nowMs: number;
  silentS: number;
  liveS: number;
  marginS: number;
  startedMs: number;
  /** The draining hosts (HostRegistry.draining): none is a move target. */
  draining: ReadonlySet<string>;
}): { decisions: Decision[]; targets: Map<string, string | null> } {
  const out: Decision[] = [];
  const unknown = unknownHosts(i.owners, i.hosts);
  // Every target-found orphaned build's targets, in the grace too: the view's target per unit.
  const found = new Map<string, string[]>();
  const noTarget = new Set<string>();
  const fence = fenceOf(i.hosts, i.marginS);
  // The builds whose target was found: their wait or move is decided per worker, below.
  const pending: {
    at: number;
    buildId: string;
    epoch: number;
    orphanAt?: number;
    until: number;
  }[] = [];
  // A build's stuck reason in the orphaned branch, for its worker's other builds.
  const stuckOf = new Map<string, FailoverRefusal>();
  const stuck = (buildId: string, reason: FailoverRefusal) => {
    out.push({ kind: 'stuck', buildId, reason });
    stuckOf.set(buildId, reason);
  };
  for (const [buildId, o] of i.owners) {
    if (unknown.has(o.host)) continue;
    const rec = i.hosts.records.get(o.host)!;
    const lastS = Math.max(rec.at, i.live.get(o.host)?.at ?? -Infinity);
    const silent = i.nowMs - lastS * 1000 > i.silentS * 1000;
    const root = rootOf(rec, i.live.get(o.host));
    const graced = i.nowMs - i.startedMs <= i.silentS * 1000;
    const liveGone = o.liveAt === undefined || i.nowMs - o.liveAt >= i.liveS * 1000;
    if (!(rec.shared === true && (silent || lostRoot(root)) && liveGone)) {
      if (o.orphanAt !== undefined) out.push({ kind: 'clear', buildId, epoch: o.epoch });
      continue;
    }
    if (silent && graced && o.orphanAt === undefined) continue;
    if (o.orphanAt === undefined)
      out.push({ kind: 'mark', buildId, epoch: o.epoch, ...(silent ? {} : { root }) });
    const orphanAt = o.orphanAt ?? i.nowMs;
    if (!fence.ok) {
      stuck(buildId, fence.reason);
      continue;
    }
    // A lapsed marker means the old worker was dropped only if its relay has the live-lost drop.
    if (!relayCurrent(o)) {
      stuck(buildId, 'relay_too_old');
      continue;
    }
    const until = orphanAt + fence.fenceS * 1000;
    const target = targetsOf(
      buildId,
      o.host,
      i.docs,
      i.live,
      i.hosts.records,
      i.nowMs,
      i.silentS,
      i.draining,
    );
    if ('stuck' in target) noTarget.add(buildId);
    else found.set(buildId, target.to);
    if (graced) {
      out.push({ kind: 'wait', buildId, until });
      continue;
    }
    if ('stuck' in target) {
      stuck(buildId, target.stuck);
      continue;
    }
    // A placeholder, replaced below.
    pending.push({
      at: out.push({ kind: 'wait', buildId, until }) - 1,
      buildId,
      epoch: o.epoch,
      ...(o.orphanAt !== undefined ? { orphanAt: o.orphanAt } : {}),
      until,
    });
  }
  // One worker can carry two builds (drainDecisions): they move together, to one host, in one step
  // (the sweep's moveMany), or the worker could run on two hosts with no epoch between them. So the
  // builds one worker carries on one owner: any stuck, all stuck with its reason; no target they all
  // have, all `no_failover_target`; any not ready (its own T_fence wait not over, just marked, or not
  // orphaned at all: its worker may still be attached), all wait, to the latest wait among them;
  // else all move to the best common target, each against its own epoch and orphanAt.
  const unitOf = unitsOf(i.docs, i.owners);
  const members = new Map<string, string[]>();
  for (const [buildId, o] of i.owners)
    if (!unknown.has(o.host)) {
      const u = unitOf(buildId);
      members.set(u, [...(members.get(u) ?? []), buildId]);
    }
  const byUnit = new Map<string, typeof pending>();
  for (const p of pending) {
    const u = unitOf(p.buildId);
    byUnit.set(u, [...(byUnit.get(u) ?? []), p]);
  }
  // A unit is ready when every build it carries is pending and each one's wait is over (none just
  // marked): with a target, it moves this tick.
  const readyOf = (u: string) => {
    const ps = byUnit.get(u);
    return (
      ps !== undefined &&
      members.get(u)!.length === ps.length &&
      ps.every((p) => p.orphanAt !== undefined && i.nowMs >= p.until)
    );
  };
  // Each unit's target, the best of the targets its builds all have, ranked by its replica siblings
  // (plan 5 D4, siblingsOwned), counting the targets of the units chosen before it in this pass, so
  // replicas lost together go to different hosts when they can. The units that move this tick
  // choose first, in id order, then the waiting ones (review S1: a wait must not keep the better
  // host from a move, which is for good); a waiting unit's target counts too: it is the view's, and
  // where its move goes once the wait is over, unless a later pass decides otherwise.
  // One build of the unit stuck, or with no target of its own: the unit moves nowhere.
  const foundBy = new Map<string, string[]>();
  for (const id of found.keys()) foundBy.set(unitOf(id), [...(foundBy.get(unitOf(id)) ?? []), id]);
  const sorted = [...foundBy.keys()].sort();
  const decided = new Map<string, string>();
  const chosen = new Map<string, string | null>();
  for (const u of [...sorted.filter(readyOf), ...sorted.filter((u) => !readyOf(u))]) {
    const ids = foundBy.get(u)!;
    const blocked = members.get(u)!.some((id) => stuckOf.has(id) || noTarget.has(id));
    let common = blocked ? [] : found.get(ids[0]!)!;
    for (const id of ids) common = common.filter((h) => found.get(id)!.includes(h));
    const to = apart(common, siblingsOwned(members.get(u)!, i.owners, i.docs, decided))[0] ?? null;
    chosen.set(u, to);
    if (to !== null) for (const id of members.get(u)!) decided.set(id, to);
  }
  for (const [u, ps] of byUnit) {
    const all = members.get(u)!;
    const held = all.map((id) => stuckOf.get(id)).find((r) => r !== undefined);
    // Not held: every member's targets were found (one with none is stuck), so the unit's is chosen.
    const to = chosen.get(u) ?? null;
    const ready = readyOf(u);
    const until = Math.max(...ps.map((p) => p.until));
    for (const p of ps)
      out[p.at] =
        held !== undefined
          ? { kind: 'stuck', buildId: p.buildId, reason: held }
          : to === null
            ? { kind: 'stuck', buildId: p.buildId, reason: 'no_failover_target' }
            : ready
              ? {
                  kind: 'move',
                  buildId: p.buildId,
                  epoch: p.epoch,
                  to,
                  orphanAt: p.orphanAt!,
                }
              : { kind: 'wait', buildId: p.buildId, until };
  }
  const targets = new Map<string, string | null>();
  for (const [u, ids] of foundBy) for (const id of ids) targets.set(id, chosen.get(u)!);
  return { decisions: out, targets };
}

/**
 * Why a build on a draining host is held running rather than released (plan 4c D3), in the order
 * drainDecisions checks them: crash takeover off (SH_FAILOVER) or worker tokens off (only an
 * epoch-carrying token fences the old host's attach); the build's worker not the one its handle
 * names (`static_worker`: registered with tokens off); no attach of the build epoch-checked by a
 * relay of this release since its record was made or moved (`relay_unchecked`, relayCurrent, as
 * the crash path's `relay_too_old`): an operator-installed worker on a static relay token is named
 * from its handle too, but the relay admits it by that token with no epoch, so it would not refuse
 * the old host's attach after the move, and a static session writes no liveV mark; the agent's
 * `drain_failed` for it since the drain was last set; the host
 * not shared, or its agent unable to drain (no `limits.drain`); the host's own shared root not ok
 * by its newer report; no move target, or targets whose shared root is not ok (targetOf). Last,
 * after every build's own decision, `worker_shared`: another build carries the same worker and is
 * not released with it, so draining the worker would stop that build too; then `no_common_target`:
 * the builds one worker carries each have a target, but no host is a target of all of them, and
 * they move together or not at all (one worker id never runs on two hosts). A drain never stops a
 * build it cannot move.
 */
export const DRAIN_HOLDS = [
  'failover_off',
  'worker_tokens_off',
  'static_worker',
  'relay_unchecked',
  'drain_failed',
  'not_shared',
  'agent_too_old',
  'shared_root_not_ok',
  'no_failover_target',
  'target_shared_root_not_ok',
  'worker_shared',
  'no_common_target',
] as const;
export type DrainHold = (typeof DRAIN_HOLDS)[number];

/**
 * Every `reason` of a `409 release_refused` (plan 4c D5): a hold (DRAIN_HOLDS), the host not
 * draining or silent to this process, a fresh live marker, or a record that is not the one the
 * agent was asked to release (`stale`, `missing`).
 */
export const RELEASE_REFUSALS = [
  ...DRAIN_HOLDS,
  'not_draining',
  'host_silent',
  'live',
  'stale',
  'missing',
] as const;
export type ReleaseRefusal = (typeof RELEASE_REFUSALS)[number];

export type DrainDecision =
  /**
   * Released: the agent drains `worker` and reports `released` at `epoch`, the record's owner epoch
   * as read; `to` is the target as decided now, provisional (the handler decides again on the
   * report, from the records then, so a replica set's spread can put it elsewhere), the same
   * for every build of `worker`;
   * `graceS` and `since` (epoch s) are the drain's.
   */
  | {
      kind: 'release';
      buildId: string;
      worker: string;
      epoch: number;
      to: string;
      graceS: number;
      since: number;
    }
  /** Held: `detail` is the agent's own reason, for a `drain_failed`. */
  | { kind: 'hold'; buildId: string; reason: DrainHold; detail?: string };

/**
 * Release or hold (plan 4c D3), for each registered, host-managed build whose ownership record
 * names the draining `host` and that the host holds (its in-memory view's `holds`): released iff
 * failover and worker tokens are on, the host is shared and its agent can drain, its shared root is
 * ok by its newer report (rootOf; no persisted record: the view's), and a move target exists
 * (targetOf, never a draining host). Otherwise held, with the first condition that fails. Pure:
 * the wanted answer (for the asking host), the `released` report and the view decide with it. A
 * silent host gets no decision: its callers never call it for one (its builds follow the crash
 * path).
 */
export function drainDecisions(i: {
  host: string;
  /** The host's drain; absent: only `moves`' workers are decided (plan 5 D7). */
  drain?: HostDrainRecord;
  /**
   * The builds an admin asked to move off `host` (plan 5 D7, liveMoves), by build id, when the host
   * does not drain (a drain decides every build, with its own grace: these are then not read). Each
   * one's worker is decided as a draining host's is, with every hold, and every build that worker
   * carries with it, one unit: the request of its first build by `since`, then id, gives the unit's
   * grace, since and `to`, which is its target when it is one of the unit's common targets, else
   * D4's best.
   */
  moves?: ReadonlyMap<string, { to?: string; graceS: number; since: number }>;
  owners: Map<string, BuildOwner>;
  hosts: HostRecords;
  docs: readonly TemplateDoc[];
  live: ReadonlyMap<string, HostLive>;
  draining: ReadonlySet<string>;
  nowMs: number;
  silentS: number;
  failover: boolean;
  workerTokens: boolean;
  drainCapable: boolean;
  /** The agent's `drain_failed` reports since the drain was last set (HostState.drainFailed). */
  drainFailed: Readonly<Record<string, { reason: string }>>;
}): DrainDecision[] {
  const out: DrainDecision[] = [];
  const mine = i.live.get(i.host);
  const seen = new Set<string>();
  const targets = new Map<string, string[]>();
  const ours = (b: TemplateBuild) =>
    b.status === 'registered' &&
    hostManaged(b) &&
    i.owners.get(b.buildId)?.host === i.host &&
    mine?.holds[b.buildId] !== undefined;
  // Not draining: the moved builds' workers, each with its unit's request (the first by since).
  const asked = new Map<string, { to?: string; graceS: number; since: number; id: string }>();
  if (!i.drain)
    for (const d of i.docs)
      for (const b of d.builds) {
        const m = i.moves?.get(b.buildId);
        if (!m || !ours(b)) continue;
        const cur = asked.get(b.worker);
        if (!cur || m.since < cur.since || (m.since === cur.since && b.buildId < cur.id))
          asked.set(b.worker, { ...m, id: b.buildId });
      }
  const grace = (w: string) =>
    i.drain ? { graceS: i.drain.graceSeconds, since: i.drain.since } : asked.get(w)!;
  for (const d of i.docs)
    for (const b of d.builds) {
      const buildId = b.buildId;
      if (!ours(b) || seen.has(buildId)) continue;
      if (!i.drain && !asked.has(b.worker)) continue;
      const o = i.owners.get(buildId)!;
      seen.add(buildId);
      const hold = (reason: DrainHold) => out.push({ kind: 'hold', buildId, reason });
      const failed = i.drainFailed[buildId];
      if (!i.failover) hold('failover_off');
      else if (!i.workerTokens) hold('worker_tokens_off');
      else if (b.handle === undefined || b.worker !== workerIdOf(d.id, b.handle))
        hold('static_worker');
      else if (!relayCurrent(o)) hold('relay_unchecked');
      else if (failed)
        out.push({ kind: 'hold', buildId, reason: 'drain_failed', detail: failed.reason });
      else if (!mine!.shared) hold('not_shared');
      else if (!i.drainCapable) hold('agent_too_old');
      else if (rootOf(i.hosts.records.get(i.host), mine) !== 'ok') hold('shared_root_not_ok');
      else {
        const t = targetsOf(
          buildId,
          i.host,
          i.docs,
          i.live,
          i.hosts.records,
          i.nowMs,
          i.silentS,
          i.draining,
        );
        if ('stuck' in t) hold(t.stuck);
        else {
          targets.set(buildId, t.to);
          out.push({
            kind: 'release',
            buildId,
            worker: b.worker,
            epoch: o.epoch,
            to: t.to[0]!,
            graceS: grace(b.worker).graceS,
            since: grace(b.worker).since,
          });
        }
      }
    }
  // One worker can carry two builds (two of one template whose handles agree in the characters
  // its id keeps): it is drained only when every build it carries, in any state, is released with
  // it, or the drain would stop a held build under its sandboxes (and its id could then run on two
  // hosts with no epoch between them).
  const released = new Set(out.filter((x) => x.kind === 'release').map((x) => x.buildId));
  const tainted = new Set<string>();
  for (const d of i.docs)
    for (const b of d.builds) if (!released.has(b.buildId)) tainted.add(b.worker);
  const kept = out.map((x): DrainDecision =>
    x.kind === 'release' && tainted.has(x.worker)
      ? { kind: 'hold', buildId: x.buildId, reason: 'worker_shared' }
      : x,
  );
  // A worker's builds are released as one unit (the report releases them together, releaseMany), so
  // to one host: the best of the targets they all have, in targetsOf's order; none in common, all
  // held. Workers in id order, each ranked by its replica siblings (plan 5 D4, siblingsOwned),
  // counting the releases decided before it, so a host's replicas go to different hosts when they
  // can. A release's `to` is provisional: each `released` report decides again from the records as
  // they are then, a sibling released already counted where its record now names. With no more of
  // a set's replicas than free targets that is where this pass sent it; with more, which replica
  // lands where can follow the reports' order (review S2), but the split over the targets cannot.
  const common = new Map<string, string[]>();
  const unitOf = new Map<string, string[]>();
  for (const x of kept)
    if (x.kind === 'release') {
      const t = targets.get(x.buildId)!;
      const c = common.get(x.worker);
      common.set(x.worker, c ? c.filter((h) => t.includes(h)) : t);
      unitOf.set(x.worker, [...(unitOf.get(x.worker) ?? []), x.buildId]);
    }
  const decided = new Map<string, string>();
  const toOf = new Map<string, string | undefined>();
  for (const w of [...common.keys()].sort()) {
    const unit = unitOf.get(w)!;
    const c = common.get(w)!;
    // An admin's `to`, while it is a target of the whole unit; else the best, as for a drain.
    const want = asked.get(w)?.to;
    const to =
      want !== undefined && c.includes(want)
        ? want
        : apart(c, siblingsOwned(unit, i.owners, i.docs, decided))[0];
    toOf.set(w, to);
    if (to !== undefined) for (const id of unit) decided.set(id, to);
  }
  return kept.map((x): DrainDecision => {
    if (x.kind !== 'release') return x;
    const to = toOf.get(x.worker);
    return to === undefined
      ? { kind: 'hold', buildId: x.buildId, reason: 'no_common_target' }
      : { ...x, to };
  });
}

/**
 * The move requests (plan 5 D7) asked of `host` that its ownership records still match, by build
 * id, as drainDecisions reads them: a request whose build's record names another host or epoch is
 * spent (spentMoves), and asks nothing.
 */
export function liveMoves(
  deps: CpDeps,
  host: string,
  owners: ReadonlyMap<string, BuildOwner>,
): Map<string, { to?: string; graceS: number; since: number }> {
  const out = new Map<string, { to?: string; graceS: number; since: number }>();
  for (const [id, m] of deps.hosts?.moves(host) ?? []) {
    const o = owners.get(id);
    if (o?.host !== host || o.epoch !== m.epoch) continue;
    out.set(id, {
      ...(m.to !== undefined ? { to: m.to } : {}),
      graceS: m.graceSeconds,
      since: m.since,
    });
  }
  return out;
}

/**
 * The move requests nothing is left to do for (plan 5 D7), by build id, with why: `owner_changed`,
 * the build's record names another host or epoch than the one asked of (its move, a host drain's
 * release or a crash takeover moved it; or the record is gone); `build_gone`, no registered build
 * has the id. Read from a full read of the records (owners.all), so a malformed record spends none.
 */
export function spentMoves(
  deps: CpDeps,
  owners: ReadonlyMap<string, BuildOwner>,
  malformed: readonly string[],
  docs: readonly TemplateDoc[],
): Map<string, 'owner_changed' | 'build_gone'> {
  const out = new Map<string, 'owner_changed' | 'build_gone'>();
  const registered = new Set(
    docs.flatMap((d) => d.builds.filter((b) => b.status === 'registered').map((b) => b.buildId)),
  );
  for (const [id, m] of deps.hosts?.moves() ?? []) {
    if (malformed.includes(id)) continue;
    const o = owners.get(id);
    if (!registered.has(id)) out.set(id, 'build_gone');
    else if (o?.host !== m.host || o.epoch !== m.epoch) out.set(id, 'owner_changed');
  }
  return out;
}

/**
 * Draining `host`'s decisions now (plan 4c D3), from what this process knows: none unless it drains
 * or has a live move request (liveMoves, plan 5 D7), and this process heard its inventory within
 * HOST_SILENT_S (a silent host's builds follow the crash path); else drainDecisions', each build
 * released or held: all its builds when it drains, the moved builds' workers when not. The sweep, the wanted answer
 * (drainReleasesFor) and the operator view decide with it, so all three say the same.
 */
export function drainDecisionsFor(
  deps: CpDeps,
  host: string,
  i: {
    owners: Map<string, BuildOwner>;
    hosts: HostRecords;
    docs: readonly TemplateDoc[];
    live: ReadonlyMap<string, HostLive>;
    nowMs: number;
  },
): DrainDecision[] {
  const st = deps.hosts?.get(host);
  if (!st || !deps.hosts) return [];
  const moves = st.drain ? new Map() : liveMoves(deps, host, i.owners);
  if (!st.drain && moves.size === 0) return [];
  if (i.nowMs - st.at * 1000 > HOST_SILENT_S * 1000) return [];
  return drainDecisions({
    host,
    ...(st.drain ? { drain: st.drain } : { moves }),
    ...i,
    draining: deps.hosts.draining(),
    silentS: HOST_SILENT_S,
    failover: deps.config.failover === true,
    workerTokens: deps.config.workerTokens === true,
    drainCapable: st.limits.drain === true,
    drainFailed: st.drainFailed ?? {},
  });
}

/**
 * Every `reason` of a `409 move_refused` (plan 5 D7): an imported build (`not_host_managed`: no
 * ownership, no failover); no ownership record, or an owner that does not hold it (`no_owner`); an
 * owner that drains (`draining`: its drain moves the build) or that this process has not heard
 * within HOST_SILENT_S (`host_silent`: a silent host's builds follow the crash path); a `to` that is
 * not a target of the build's worker (`to_not_target`), or that differs from another live request's
 * on the same worker, which moves as one unit to one target (`to_conflict`); an open migration's
 * target (`migration_open`, plan 5 Task 8 review S3); or any drain hold (DRAIN_HOLDS), as a
 * draining host's build would be held now.
 */
export const MOVE_REFUSALS = [
  'not_host_managed',
  'no_owner',
  'draining',
  'host_silent',
  'to_not_target',
  'to_conflict',
  // The build is an open migration's target (plan 5, Task 8 review S3): its owner is taking an old
  // worker's keys, and a move would make the migration stale.
  'migration_open',
  ...DRAIN_HOLDS,
] as const;
export type MoveRefusal = (typeof MOVE_REFUSALS)[number];

/**
 * Whether an admin's move of `buildId` (plan 5 D7) would release it now, decided as the wanted
 * answer would once it is asked: drainDecisions on its owner with this one request (and none of the
 * agent's earlier drain failures for its worker's builds, which a new request clears). Refused with
 * the first reason that applies (MOVE_REFUSALS), or the owner and its epoch the request is for, and
 * the builds its worker carries, moved with it (`unit`). A `to` must be in targetsOf's list for
 * every build of the unit, ranked by the unit's siblings (siblingsOwned, as drainDecisions ranks).
 */
export function moveCheck(
  deps: CpDeps,
  b: TemplateBuild,
  move: { to?: string; graceS: number; since: number },
  i: {
    owners: Map<string, BuildOwner>;
    hosts: HostRecords;
    docs: readonly TemplateDoc[];
    live: ReadonlyMap<string, HostLive>;
    nowMs: number;
  },
): { refused: MoveRefusal; why: string } | { host: string; epoch: number; unit: string[] } {
  const buildId = b.buildId;
  if (!hostManaged(b))
    return { refused: 'not_host_managed', why: 'an imported build has no ownership to move' };
  const o = i.owners.get(buildId);
  if (!o) return { refused: 'no_owner', why: 'it has no ownership record' };
  if (deps.hosts?.drain(o.host))
    return { refused: 'draining', why: `its owner ${o.host} drains: the drain moves it` };
  const st = deps.hosts?.get(o.host);
  if (!st || i.nowMs - st.at * 1000 > HOST_SILENT_S * 1000)
    return {
      refused: 'host_silent',
      why: `its owner ${o.host} has sent no inventory for ${HOST_SILENT_S} s`,
    };
  const unitOf = (w: string) =>
    i.docs.flatMap((d) => d.builds.filter((x) => x.worker === w).map((x) => x.buildId));
  const failed = { ...(st.drainFailed ?? {}) };
  for (const id of unitOf(b.worker)) delete failed[id];
  const ds = drainDecisions({
    host: o.host,
    moves: new Map([[buildId, move]]),
    ...i,
    draining: deps.hosts!.draining(),
    silentS: HOST_SILENT_S,
    failover: deps.config.failover === true,
    workerTokens: deps.config.workerTokens === true,
    drainCapable: st.limits.drain === true,
    drainFailed: failed,
  });
  const d = ds.find((x) => x.buildId === buildId);
  if (!d) return { refused: 'no_owner', why: `its owner ${o.host} does not hold it` };
  if (d.kind === 'hold')
    return { refused: d.reason, why: `held (${d.reason}${d.detail ? `: ${d.detail}` : ''})` };
  const unit = ds
    .filter((x) => x.kind === 'release' && x.worker === d.worker)
    .map((x) => x.buildId);
  if (move.to !== undefined) {
    const avoid = siblingsOwned(unit, i.owners, i.docs, new Map());
    let common: string[] | undefined;
    for (const id of unit) {
      const t = targetsOf(
        id,
        o.host,
        i.docs,
        i.live,
        i.hosts.records,
        i.nowMs,
        HOST_SILENT_S,
        deps.hosts!.draining(),
        avoid,
      );
      const to = 'stuck' in t ? [] : t.to;
      common = common ? common.filter((h) => to.includes(h)) : to;
    }
    if (!(common ?? []).includes(move.to))
      return {
        refused: 'to_not_target',
        why: `${move.to} is not a move target of it now (targets: ${(common ?? []).join(', ') || 'none'})`,
      };
  }
  return { host: o.host, epoch: o.epoch, unit };
}

/**
 * Clears `buildId`'s move request (plan 5 D7), as `subject`, and audits `build_move_cleared` with
 * `cause` (`cancelled`, `moved`, `owner_changed`, `build_gone`). `expect`: only the request asked of
 * that ownership, judged under the store's lock, so a request asked again since is kept. Answers
 * the request cleared, if any.
 */
export async function clearMove(
  deps: CpDeps,
  buildId: string,
  cause: 'cancelled' | 'moved' | 'owner_changed' | 'build_gone',
  subject: string,
  expect?: { host: string; epoch: number },
): Promise<{ record: string | null; before?: BuildMoveRecord }> {
  const store = deps.hostLimits;
  const before = store?.move(buildId) ?? deps.hosts?.move(buildId);
  if (!before) return { record: null };
  if (expect && (before.host !== expect.host || before.epoch !== expect.epoch))
    return { record: null };
  let record: string | null = null;
  if (store) {
    let other = false;
    ({ record } = await store
      .changeMove(
        buildId,
        undefined,
        subject,
        seconds(deps),
        (b) => {
          other =
            expect !== undefined &&
            b !== undefined &&
            (b.host !== expect.host || b.epoch !== expect.epoch);
          if (other) throw new MoveKept();
        },
        (now) => deps.hosts?.setMove(buildId, now),
      )
      .catch((e: unknown) => {
        if (e instanceof MoveKept) return { record: null };
        throw e;
      }));
    // Asked again since, or cleared by another caller first (who audits it): nothing to say.
    if (other || record === null) return { record: null };
  } else deps.hosts?.setMove(buildId, undefined);
  console.error(`move: build ${buildId}'s move off ${before.host} cleared (${cause})`);
  await auditBestEffort(deps, 'failover', buildId, {
    subject,
    decision: 'build_move_cleared',
    buildId,
    fromHost: before.host,
    cause,
  });
  return { record, before };
}

/** A clear that found the request asked again under the lock: it is kept (clearMove). */
class MoveKept extends Error {}

/**
 * Drops each spent move request (spentMoves), best effort: a failed write is logged, and the next
 * tick tries again (a spent request asks for nothing meanwhile: liveMoves skips it).
 */
async function dropSpentMoves(
  deps: CpDeps,
  owners: ReadonlyMap<string, BuildOwner>,
  malformed: readonly string[],
  docs: readonly TemplateDoc[],
): Promise<void> {
  let now: readonly TemplateDoc[] | undefined;
  for (const [id, cause] of spentMoves(deps, owners, malformed, docs)) {
    const m = deps.hosts!.move(id)!;
    try {
      // Judged again on a fresh read (review S3): the tick's read can predate a request asked of
      // the record as it is now (a move landed since), which is not spent.
      if (cause === 'owner_changed') {
        const o = await deps.buildOwners!.get(id);
        if (o?.host === m.host && o.epoch === m.epoch) continue;
      } else {
        now ??= (await deps.templates?.list()) ?? [];
        if (now.some((d) => d.builds.some((b) => b.buildId === id && b.status === 'registered')))
          continue;
      }
      await clearMove(deps, id, cause, 'control-plane', { host: m.host, epoch: m.epoch });
    } catch (e) {
      console.error(`move: build ${id}'s spent move request not cleared: ${errText(e)}`);
    }
  }
}

/**
 * The releases draining `host` is asked for now: drainDecisionsFor's `release`s. The wanted answer
 * and the sweep decide with it, so both list the same builds.
 */
export function drainReleasesFor(
  deps: CpDeps,
  host: string,
  i: Parameters<typeof drainDecisionsFor>[2],
): Extract<DrainDecision, { kind: 'release' }>[] {
  return drainDecisionsFor(deps, host, i).filter((d) => d.kind === 'release');
}

/**
 * One tick's decisions, as the sweep makes them and the operator view shows them (plan 4c D10),
 * pure on what was read: the crash path's (orphanDecisions; none with SH_FAILOVER off, as the
 * sweep then decides nothing), and every draining host's (drainDecisionsFor), by host. `orphaned`:
 * the builds the crash path decides (any decision but a clear); its decisions win, so no drain
 * decision applies to them (plan 4c D7). Unreachable together today (a draining host that is
 * silent or lost by its report releases nothing), so kept as the rule, not left to that.
 * `startedMs`: the sweep's start (FailoverMemory.startedMs), from which its start-up grace runs.
 */
export function failoverDecisions(
  deps: CpDeps,
  i: {
    owners: Map<string, BuildOwner>;
    hosts: HostRecords;
    docs: TemplateDoc[];
    live: ReadonlyMap<string, HostLive>;
    nowMs: number;
    startedMs: number;
  },
): {
  orphans: Decision[];
  orphaned: Set<string>;
  drains: Map<string, DrainDecision[]>;
  /** orphanPlan's targets: each orphaned build's unit target now. */
  targets: Map<string, string | null>;
} {
  const plan =
    deps.config.failover === true
      ? orphanPlan({
          ...i,
          silentS: HOST_SILENT_S,
          liveS: deps.config.ownerLiveS ?? DEFAULT_OWNER_LIVE_S,
          marginS: deps.config.failoverMarginS ?? DEFAULT_FAILOVER_MARGIN_S,
          draining: deps.hosts?.draining() ?? new Set(),
        })
      : { decisions: [], targets: new Map<string, string | null>() };
  const orphans = plan.decisions;
  const orphaned = new Set(orphans.filter((d) => d.kind !== 'clear').map((d) => d.buildId));
  const drains = new Map<string, DrainDecision[]>();
  // The draining hosts, and those with a build an admin asked to move (plan 5 D7).
  const asked = new Set([...(deps.hosts?.moves().values() ?? [])].map((m) => m.host));
  for (const host of new Set([...(deps.hosts?.draining() ?? []), ...asked]))
    drains.set(
      host,
      drainDecisionsFor(deps, host, i).filter((d) => !orphaned.has(d.buildId)),
    );
  return { orphans, orphaned, drains, targets: plan.targets };
}

/** The fresh-host views the failover rules read (HostLive), from the in-memory host registry. */
export function hostLives(deps: CpDeps): Map<string, HostLive> {
  return new Map<string, HostLive>(
    (deps.hosts?.all() ?? []).map(([id, h]) => [
      id,
      {
        at: h.at,
        holds: h.holds,
        running: h.running.length,
        shared: h.limits.shared === true,
        ...(h.sharedRoot ? { sharedRoot: h.sharedRoot } : {}),
      },
    ]),
  );
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Epoch ms as an ISO time to the second, as the 503s and the sweep's lines write it. */
export const isoOfMs = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * One sweep tick: read the owners, the host records and the catalog, decide, and apply each
 * decision through the ownership store's guarded scripts, which settle a race with a live write or
 * another replica's sweep (only one move lands; the first mark stands). A store error costs only
 * its build; it is logged and the next tick retries. Nothing when failover is off or a store is
 * missing.
 */
export async function sweepFailover(deps: CpDeps): Promise<void> {
  const owners = deps.buildOwners;
  const fenceStore = deps.hostFence;
  const mem = deps.failover;
  if (deps.config.failover !== true || !owners || !fenceStore || !mem) return;
  const nowMs = deps.now();
  mem.startedMs ??= nowMs;
  const liveS = deps.config.ownerLiveS ?? DEFAULT_OWNER_LIVE_S;
  const liveMs = liveS * 1000;
  const all = await owners.all();
  for (const id of all.malformed)
    if (!mem.loggedOwners.has(id)) {
      mem.loggedOwners.add(id);
      console.error(`failover: build owner record ${id} is malformed; no failover for it`);
    }
  const hosts = await fenceStore.all();
  const docs = (await deps.templates?.list()) ?? [];
  const live = hostLives(deps);
  for (const h of unknownHosts(all.owners, hosts))
    if (!mem.loggedHosts.has(h)) {
      mem.loggedHosts.add(h);
      console.error(`failover: host ${h} has no readable report; no decision for its builds`);
    }
  mem.retain(new Set(all.owners.keys()));
  mem.prune(all.owners);
  // A move request done, or overtaken by a host drain's release or a crash takeover (plan 5 D7).
  await dropSpentMoves(deps, all.owners, all.malformed, docs);
  // The crash path's decisions win: a build it marks, waits on, finds stuck or moves is not drained
  // (plan 4c D7, failoverDecisions).
  const {
    orphans: decisions,
    orphaned,
    drains: byHost,
  } = failoverDecisions(deps, {
    owners: all.owners,
    hosts,
    docs,
    live,
    nowMs,
    startedMs: mem.startedMs,
  });
  const drains = new Map<string, Extract<DrainDecision, { kind: 'release' }> & { host: string }>();
  for (const [host, ds] of byHost)
    for (const r of ds) if (r.kind === 'release') drains.set(r.buildId, { ...r, host });
  for (const id of all.owners.keys()) if (!orphaned.has(id) && !drains.has(id)) mem.delete(id);
  // Set before any write below, never deleted and set again: a mint between two awaits of this tick
  // must still find the state.
  for (const [buildId, r] of drains) {
    // The sweep's own decision: it replaces a wait or stuck the crash path no longer holds.
    const changed = mem.setDrain(buildId, r.host, r, nowMs, true);
    const s = mem.state(buildId);
    // None: released since this tick read its record (FailoverMemory.released).
    if (s?.kind !== 'drain') continue;
    const until = s.until;
    if (changed)
      console.error(
        `failover: build ${buildId} is being drained off ${r.host}; due to move by ${isoOfMs(until)}`,
      );
    if (nowMs > until && !mem.loggedOverdue.has(buildId)) {
      mem.loggedOverdue.add(buildId);
      console.error(
        `failover: build ${buildId}'s drain off ${r.host} is overdue: due by ${isoOfMs(until)}, not released`,
      );
    }
  }
  // A build whose mark this tick did not land (owner live again, record moved) keeps no state.
  const unmarked = new Set<string>();
  // A worker's moves are one step (orphanDecisions decides them together, to one target).
  const unitOf = unitsOf(docs, all.owners);
  const moves = new Map<string, Extract<Decision, { kind: 'move' }>[]>();
  for (const d of decisions)
    if (d.kind === 'move')
      moves.set(unitOf(d.buildId), [...(moves.get(unitOf(d.buildId)) ?? []), d]);
  for (const d of decisions) {
    const group = d.kind === 'move' ? moves.get(unitOf(d.buildId)) : undefined;
    if (group && group[0] !== d) continue;
    try {
      if (group) await moveUnit(deps, mem, group, all.owners.get(d.buildId)!.host, nowMs, liveMs);
      else await apply(deps, mem, d, all.owners.get(d.buildId)!, nowMs, liveMs, unmarked);
    } catch (e) {
      console.error(`failover: build ${d.buildId}: ${d.kind} failed: ${errText(e)}`);
      if (d.kind === 'mark') unmarked.add(d.buildId);
    }
  }
  // orphanDecisions' grace, inverted: this tick saw every marked build with the hosts heard.
  if (nowMs - mem.startedMs > HOST_SILENT_S * 1000) mem.settled = true;
}

async function apply(
  deps: CpDeps,
  mem: FailoverMemory,
  d: Decision,
  o: BuildOwner,
  nowMs: number,
  liveMs: number,
  unmarked: Set<string>,
): Promise<void> {
  const owners = deps.buildOwners!;
  switch (d.kind) {
    case 'mark': {
      // The time of the write, not the tick's: orphanAt is never before a detach that landed
      // while this tick worked through the builds before this one.
      const r = await owners.markOrphan(d.buildId, d.epoch, deps.now(), liveMs);
      if (r === 'marked')
        console.error(
          `failover: build ${d.buildId} orphaned: owner ${o.host} ${d.root ? `reports its shared root ${d.root}` : 'silent'}, no live worker`,
        );
      else if (r !== 'already') unmarked.add(d.buildId);
      return;
    }
    case 'clear':
      await owners.clearOrphan(d.buildId, d.epoch);
      // A build the drain released keeps its drain state (set by the tick before this write).
      if (mem.state(d.buildId)?.kind !== 'drain') mem.delete(d.buildId);
      console.error(`failover: build ${d.buildId} no longer orphaned (owner ${o.host})`);
      return;
    case 'wait':
    case 'stuck': {
      if (unmarked.has(d.buildId)) {
        mem.delete(d.buildId);
        return;
      }
      const s: FailoverState =
        d.kind === 'wait' ? { kind: 'wait', until: d.until } : { kind: 'stuck', reason: d.reason };
      if (mem.set(d.buildId, s) && s.kind === 'stuck')
        console.error(`failover: build ${d.buildId} cannot fail over: ${s.reason}`);
      return;
    }
  }
}

/**
 * One worker's crash moves (orphanDecisions: all ready, one target), in one moveMany: each record
 * against its own epoch and the orphanAt its wait ran from, all moved or none. A re-attach and a
 * clean detach since this tick's read leave no marker but no orphanAt either, and the store answers
 * 'reset' (nothing moves). Any answer but 'moved' means a record is not the one decided on: the next
 * tick recomputes every state from the records as they are, so none is kept.
 */
async function moveUnit(
  deps: CpDeps,
  mem: FailoverMemory,
  ds: Extract<Decision, { kind: 'move' }>[],
  fromHost: string,
  nowMs: number,
  liveMs: number,
): Promise<void> {
  const to = ds[0]!.to;
  const r = await deps.buildOwners!.moveMany(
    ds.map((d) => ({ buildId: d.buildId, fromEpoch: d.epoch, expectOrphanAt: d.orphanAt })),
    to,
    nowMs,
    liveMs,
  );
  for (const d of ds) mem.delete(d.buildId);
  if (r.result !== 'moved') {
    const also = ds.length > 1 ? ` (with ${ds.length - 1} other build(s) of its worker)` : '';
    console.error(
      r.result === 'reset'
        ? `failover: build ${r.buildId} not moved${also}: its orphan mark was cleared since it was read; the wait starts again`
        : `failover: build ${r.buildId} move to ${to}${also} answered ${r.result}; retrying next tick`,
    );
    return;
  }
  for (const d of ds) {
    const afterS = Math.floor((nowMs - d.orphanAt) / 1000);
    console.error(
      `failover: build ${d.buildId} moved from ${fromHost} to ${to} at epoch ${d.epoch + 1} after ${afterS} s`,
    );
    await auditBestEffort(deps, 'failover', d.buildId, {
      subject: 'control-plane',
      decision: 'build_moved',
      buildId: d.buildId,
      host: to,
      fromHost,
      ownerEpoch: d.epoch + 1,
    });
  }
}

/**
 * Starts the sweep: one tick every everyMs, and a tick starts only after the previous one ends (a
 * slow Redis skips intervals, it never runs two at once). Unref'ed, as startGateSweep is. Returns
 * stop.
 */
export function startFailoverSweep(deps: CpDeps, everyMs = FAILOVER_SWEEP_MS): () => void {
  if (deps.failover) deps.failover.startedMs ??= deps.now();
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    // Nothing may reject out of a setInterval callback on Node 22 (notify-sweep.ts).
    void sweepFailover(deps)
      .catch((e) => console.error(`failover: sweep failed: ${errText(e)}`))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
