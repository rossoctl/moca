import { hostname } from 'node:os';
import { relayCurrent, type AllOwners } from './build-owner.js';
import { CpError } from './errors.js';
import {
  DEFAULT_FAILOVER_MARGIN_S,
  DRAIN_CLOSE_S,
  failoverDecisions,
  HOST_SILENT_S,
  hostLives,
  lostRoot,
  rootOf,
  targetOf,
  unknownHosts,
  type DrainDecision,
  type DrainHold,
  type FailoverRefusal,
  type HostLive,
} from './failover.js';
import { isAdmin, requireEnrolledPrincipal } from './handler-util.js';
import type { CpDeps, Handler } from './handlers.js';
import {
  fenceOf,
  type FenceRefusal,
  type FenceReport,
  type HostRecord,
  type HostRecords,
  type SharedRoot,
} from './host-fence.js';
import type { HostDrainRecord } from './host-limits.js';
import type { TemplateDoc } from './template-catalog.js';

/**
 * The operator view of crash takeover and the maintenance drain (host failover plan 4c D10), for
 * `GET /v1/admin/failover`: per host and per build, who owns what, what waits or is stuck, what a
 * drain releases or holds, and why. One read of the ownership records and the hosts' fence records,
 * the in-memory hosts, the catalog and the sweep's memory, then the sweep's own decision functions
 * (failoverDecisions), so it shows what the sweep would decide now, on this replica (`replica`).
 * It writes nothing: no record, no mark, no memory, no lease. A Redis read that fails is `503
 * redis_unavailable`, never a partial view.
 *
 * Times are epoch seconds: past ones (liveAt, orphanAt, reportedAt) rounded down, `until` rounded
 * up, as the 503's `until` is.
 */

const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

/**
 * `undecided`: its owner has no readable fence record (none yet after a restart, or a malformed
 * one), so the sweep decides nothing for it (unknownHosts: it logs "no decision").
 */
export type BuildViewState =
  'owned' | 'orphaned' | 'stuck' | 'draining' | 'held' | 'malformed' | 'undecided';

export interface FailoverBuildView {
  buildId: string;
  template: string | null;
  worker: string | null;
  owner: string | null;
  epoch: number | null;
  liveAt: number | null;
  liveAgeS: number | null;
  relayCurrent: boolean | null;
  orphanAt: number | null;
  state: BuildViewState;
  /** The sweep's next write for it: mark it orphaned, clear its mark, or move it (`to`). */
  next: 'mark' | 'clear' | 'move' | null;
  /** An orphaned build's takeover time (orphanAt + T_fence), or a draining one's move due time. */
  until: number | null;
  waitRemainingS: number | null;
  /** The move target as decided now: an orphaned build's, or a released one's. */
  to: string | null;
  /** Why an orphaned build cannot move, or `drain_overdue` for a draining one past its until. */
  stuck: FailoverRefusal | 'drain_overdue' | null;
  overdue: boolean;
  hold: DrainHold | null;
  holdDetail: string | null;
  drainFailed: { reason: string; at: number } | null;
}

export interface FailoverHostView {
  id: string;
  configured: boolean;
  /** A stored host record that does not parse: its fence terms are unknown. */
  malformed: boolean;
  reportedAt: number | null;
  ageS: number | null;
  shared: boolean;
  /** By its newer report; `since` only when that report carried one. */
  sharedRoot: { state: SharedRoot['state']; since?: number; reason?: string } | null;
  fence: { terms: FenceReport; complete: boolean; missing: string[] } | null;
  lost: 'silent' | 'stale' | 'unreachable' | null;
  drain: HostDrainRecord | null;
  drainCapable: boolean;
  /**
   * Why a draining host's builds have no drain decision on this replica: `unheard` (no inventory
   * of it in this process yet) or `silent` (none for HOST_SILENT_S: the crash path has them).
   */
  drainUndecided: 'unheard' | 'silent' | null;
  owned: number;
  orphaned: number;
  stuck: string[];
  staticWorkers: number;
}

export interface FailoverView {
  replica: string;
  now: number;
  failover: boolean;
  workerTokens: boolean;
  sweep: { startedAt: number; settled: boolean } | null;
  fence:
    | { ok: true; seconds: number; terms: Required<FenceReport> }
    | { ok: false; reason: FenceRefusal };
  hosts: FailoverHostView[];
  builds: FailoverBuildView[];
  malformed: { owners: string[]; hosts: string[] };
}

/** Every term of a fence block (FenceReport), in the inventory's order, for `missing`. */
const FENCE_TERMS = [
  'sessionTimeoutS',
  'sessionAutocloseS',
  'blocklistOnTimeout',
  'selfFenceS',
  'fsyncS',
  'detectS',
  'flushS',
  'freezeS',
  'stopWatchS',
] as const satisfies readonly (keyof FenceReport)[];

const missingTerms = (f: FenceReport): string[] => FENCE_TERMS.filter((k) => f[k] === undefined);

const secs = (ms: number) => Math.floor(ms / 1000);

/** The view, of every host or of `host` alone (its builds: those its records name). */
export async function failoverView(deps: CpDeps, host?: string): Promise<FailoverView> {
  if (!deps.buildOwners || !deps.hostFence)
    throw new CpError('invalid_request', 'this control plane keeps no ownership records');
  let all: AllOwners;
  let records: HostRecords;
  try {
    all = await deps.buildOwners.all();
    // Quiet: the sweep, not the view, spends the store's once-per-process malformed log.
    records = await deps.hostFence.all({ quiet: true });
  } catch {
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
  const docs = (await deps.templates?.list()) ?? [];
  const nowMs = deps.now();
  const mem = deps.failover;
  const live = hostLives(deps);
  const unknown = unknownHosts(all.owners, records);
  const { orphans, drains } = failoverDecisions(deps, {
    owners: all.owners,
    hosts: records,
    docs,
    live,
    nowMs,
    // The sweep's start: before its first tick, it would start now.
    startedMs: mem?.startedMs ?? nowMs,
  });
  const fence = fenceOf(records, deps.config.failoverMarginS ?? DEFAULT_FAILOVER_MARGIN_S);

  const docOf = new Map<string, { doc: TemplateDoc; worker: string }>();
  for (const d of docs)
    for (const b of d.builds)
      if (!docOf.has(b.buildId)) docOf.set(b.buildId, { doc: d, worker: b.worker });
  const drainOf = new Map<string, { host: string; d: DrainDecision }>();
  for (const [h, ds] of drains) for (const d of ds) drainOf.set(d.buildId, { host: h, d });

  const builds: FailoverBuildView[] = [];
  for (const [buildId, o] of all.owners) {
    const at = docOf.get(buildId);
    const base: FailoverBuildView = {
      buildId,
      template: at?.doc.id ?? null,
      worker: at?.worker ?? null,
      owner: o.host,
      epoch: o.epoch,
      liveAt: o.liveAt !== undefined ? secs(o.liveAt) : null,
      liveAgeS: o.liveAt !== undefined ? Math.max(0, secs(nowMs - o.liveAt)) : null,
      relayCurrent: relayCurrent(o),
      orphanAt: o.orphanAt !== undefined ? secs(o.orphanAt) : null,
      state: 'owned',
      next: null,
      until: null,
      waitRemainingS: null,
      to: null,
      stuck: null,
      overdue: false,
      hold: null,
      holdDetail: null,
      drainFailed: deps.hosts?.get(o.host)?.drainFailed?.[buildId] ?? null,
    };
    const wait = (untilMs: number) => ({
      until: Math.ceil(untilMs / 1000),
      waitRemainingS: Math.max(0, Math.ceil((untilMs - nowMs) / 1000)),
    });
    // The crash path's decisions first, in the sweep's order (failoverDecisions).
    for (const d of orphans) {
      if (d.buildId !== buildId) continue;
      if (d.kind === 'mark' || d.kind === 'clear') base.next = d.kind;
      else if (d.kind === 'wait') Object.assign(base, { state: 'orphaned' }, wait(d.until));
      else if (d.kind === 'stuck') Object.assign(base, { state: 'stuck', stuck: d.reason });
      else if (fence.ok)
        Object.assign(
          base,
          { state: 'orphaned', next: 'move', to: d.to },
          wait(d.orphanAt + fence.fenceS * 1000),
        );
    }
    // A wait's target, as its move would take it now (orphanDecisions' own targetOf; in the
    // start-up grace it answers a wait without one).
    if (base.state === 'orphaned' && base.to === null) {
      const t = targetOf(
        buildId,
        o.host,
        docs,
        live,
        records.records,
        nowMs,
        HOST_SILENT_S,
        deps.hosts?.draining() ?? new Set(),
      );
      if ('to' in t) base.to = t.to;
    }
    const dr = drainOf.get(buildId);
    if (dr && dr.d.kind === 'release') {
      const untilMs =
        mem?.drainUntil(buildId, dr.d, nowMs) ??
        (Math.max(dr.d.since, secs(nowMs)) + dr.d.graceS + DRAIN_CLOSE_S) * 1000;
      const overdue = nowMs > untilMs;
      Object.assign(base, { state: 'draining', to: dr.d.to, overdue }, wait(untilMs));
      if (overdue) base.stuck = 'drain_overdue';
    } else if (dr && dr.d.kind === 'hold') {
      Object.assign(base, { state: 'held', hold: dr.d.reason, holdDetail: dr.d.detail ?? null });
    }
    if (base.state === 'owned' && base.next === null && unknown.has(o.host))
      base.state = 'undecided';
    builds.push(base);
  }
  for (const buildId of all.malformed) {
    const at = docOf.get(buildId);
    builds.push({
      buildId,
      template: at?.doc.id ?? null,
      worker: at?.worker ?? null,
      owner: null,
      epoch: null,
      liveAt: null,
      liveAgeS: null,
      relayCurrent: null,
      orphanAt: null,
      state: 'malformed',
      next: null,
      until: null,
      waitRemainingS: null,
      to: null,
      stuck: null,
      overdue: false,
      hold: null,
      holdDetail: null,
      drainFailed: null,
    });
  }
  builds.sort((a, b) => (a.buildId < b.buildId ? -1 : a.buildId > b.buildId ? 1 : 0));

  const configured = new Set((deps.config.templateHosts ?? []).map((h) => h.id));
  const ids = new Set<string>([
    ...configured,
    ...live.keys(),
    ...records.records.keys(),
    ...records.malformed,
    ...[...all.owners.values()].map((o) => o.host),
    ...(deps.hosts?.draining() ?? []),
  ]);
  const hosts = [...ids].sort().map((id) =>
    hostView(deps, id, {
      configured: configured.has(id),
      rec: records.records.get(id),
      malformed: records.malformed.includes(id),
      live: live.get(id),
      builds: builds.filter((b) => b.owner === id),
      owners: all,
      nowMs,
    }),
  );

  const startedAt = mem?.startedMs;
  return {
    replica: hostname(),
    now: secs(nowMs),
    failover: deps.config.failover === true,
    workerTokens: deps.config.workerTokens === true,
    sweep:
      mem && startedAt !== undefined ? { startedAt: secs(startedAt), settled: mem.settled } : null,
    fence: fence.ok
      ? { ok: true, seconds: fence.fenceS, terms: maxTerms(records) }
      : { ok: false, reason: fence.reason },
    hosts: host === undefined ? hosts : hosts.filter((h) => h.id === host),
    builds: host === undefined ? builds : builds.filter((b) => b.owner === host),
    malformed: { owners: [...all.malformed].sort(), hosts: [...records.malformed].sort() },
  };
}

/** Each fence term's maximum over the counted hosts, as fenceOf reads them (called when ok). */
function maxTerms(records: HostRecords): Required<FenceReport> {
  const fs = [...records.records.values()]
    .filter((r) => r.shared || r.fence)
    .map((r) => r.fence as Required<FenceReport>);
  const max = (k: keyof FenceReport) => Math.max(...fs.map((f) => f[k] as number));
  return {
    sessionTimeoutS: max('sessionTimeoutS'),
    sessionAutocloseS: max('sessionAutocloseS'),
    blocklistOnTimeout: true,
    selfFenceS: max('selfFenceS'),
    fsyncS: max('fsyncS'),
    detectS: max('detectS'),
    flushS: max('flushS'),
    freezeS: max('freezeS'),
    stopWatchS: max('stopWatchS'),
  };
}

/** Whether fenceOf, judging this host's record alone, finds its block complete. */
function completeFence(id: string, rec: HostRecord): boolean {
  const f = fenceOf({ records: new Map([[id, rec]]), malformed: [] }, 0);
  return f.ok || f.reason !== 'incomplete';
}

function hostView(
  deps: CpDeps,
  id: string,
  i: {
    configured: boolean;
    rec: HostRecord | undefined;
    malformed: boolean;
    live: HostLive | undefined;
    builds: FailoverBuildView[];
    owners: AllOwners;
    nowMs: number;
  },
): FailoverHostView {
  const st = deps.hosts?.get(id);
  const lastS = Math.max(i.rec?.at ?? -Infinity, i.live?.at ?? -Infinity);
  const reported = Number.isFinite(lastS);
  const silent = reported && i.nowMs - lastS * 1000 > HOST_SILENT_S * 1000;
  const state = i.rec || i.live ? rootOf(i.rec, i.live) : undefined;
  // The report rootOf read the state from: the in-memory one when strictly newer.
  const root =
    i.rec === undefined || (i.live !== undefined && i.live.at > i.rec.at)
      ? i.live?.sharedRoot
      : i.rec.sharedRoot;
  const stuck = [...new Set(i.builds.flatMap((b) => (b.stuck ? [b.stuck] : [])))].sort();
  return {
    id,
    configured: i.configured,
    malformed: i.malformed,
    reportedAt: reported ? Math.floor(lastS) : null,
    ageS: reported ? Math.max(0, Math.floor(i.nowMs / 1000 - lastS)) : null,
    shared: i.rec?.shared === true || i.live?.shared === true,
    sharedRoot: state ? { ...(root ?? {}), state } : null,
    // A counted host (shared, or with a block) is judged; a shared one with no block lacks every term.
    fence:
      i.rec && (i.rec.fence || i.rec.shared)
        ? {
            terms: i.rec.fence ?? {},
            // fenceOf's own judgement of this host's block alone.
            complete: completeFence(id, i.rec),
            missing: missingTerms(i.rec.fence ?? {}),
          }
        : null,
    // orphanDecisions' rule: silent by its last report, or lost by its shared root's state.
    lost:
      i.rec === undefined ? null : silent ? 'silent' : lostRoot(state) ? (state as 'stale') : null,
    drain: deps.hosts?.drain(id) ?? null,
    drainCapable: st?.limits.drain === true,
    // drainDecisionsFor's own conditions for deciding nothing on a draining host.
    drainUndecided: !deps.hosts?.drain(id)
      ? null
      : !st
        ? 'unheard'
        : i.nowMs - st.at * 1000 > HOST_SILENT_S * 1000
          ? 'silent'
          : null,
    owned: i.builds.length,
    orphaned: i.builds.filter((b) => b.state === 'orphaned').length,
    stuck,
    // Workers it runs that have no ownership record (declared templates): a drain leaves them.
    staticWorkers: (st?.running ?? []).filter((b) => !i.owners.owners.has(b)).length,
  };
}

export const FAILOVER_VIEW_HANDLERS: Record<string, Handler> = {
  getFailoverView: async (ctx, deps) => {
    const p = requireEnrolledPrincipal(ctx, deps.config);
    if (!isAdmin(p))
      throw new CpError('forbidden', 'reading the failover view requires the admin role');
    const host = ctx.query.get('host') ?? undefined;
    if (host !== undefined && !HOST_ID_RE.test(host))
      throw new CpError('invalid_request', `host must match ${HOST_ID_RE}`);
    return { status: 200, body: await failoverView(deps, host) };
  },
};
