import { CpError } from './errors.js';
import { isOpen } from './migrations.js';
import { auditBestEffort, isAdmin, requireEnrolledPrincipal, seconds } from './handler-util.js';
import type { CpDeps, Handler, RequestCtx } from './handlers.js';
import type { BuildOwner } from './build-owner.js';
import { clearMove, hostLives, moveCheck } from './failover.js';
import type { HostRecords } from './host-fence.js';
import {
  drainOf,
  limitsLifted,
  limitsOf,
  moveOf,
  parseBuildMove,
  parseHostDrain,
  type BuildMove,
  type BuildMoveRecord,
  parseHostLimits,
  type HostDrain,
  type HostDrainRecord,
  type HostLimits,
  type HostLimitsRecord,
  type HostLimitsStore,
} from './host-limits.js';
import { buildByRef, type TemplateBuild, type TemplateDoc } from './template-catalog.js';
import type { TokenClaims } from './token.js';

/**
 * The template hosts and the limits an admin may narrow on them (#1210, part 1; host-limits.ts):
 *
 *   GET    /v1/hosts                every configured host, every host that reported, every host
 *                                  with a narrowing: what it reported, the narrowing, the result
 *   PUT    /v1/hosts/{host}/limits  sets the host's narrowing (the whole of it, as sent)
 *   DELETE /v1/hosts/{host}/limits  clears it: the host's own limits apply again
 *   PUT    /v1/hosts/{host}/drain   drains the host for maintenance (host failover §6.5, plan 4c
 *                                  D1): no new build is placed there, and it is no move target
 *   DELETE /v1/hosts/{host}/drain   undrains it
 *   PUT    /v1/admin/builds/{build}/move   moves one build off its owner (plan 5 D7): its
 *                                  worker drained as a draining host's, the build released to `to`
 *   DELETE /v1/admin/builds/{build}/move   cancels the move: the worker's drain is undone
 *
 * Any admin reads and narrows. Lifting a narrowing (raising or clearing a limit, auto-install no
 * longer off) needs an admin named in the settings, as widening the policy does; even then the
 * result is never above what the host itself reports. A drain, too, only takes capacity away: any
 * admin drains, and undraining needs an admin named in the settings. A move gives nothing back
 * when cancelled (its worker serves on where it was), so any admin asks one and cancels it.
 */

const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

function admin(ctx: RequestCtx, deps: CpDeps, what: string): TokenClaims {
  const p = requireEnrolledPrincipal(ctx, deps.config);
  if (!isAdmin(p)) throw new CpError('forbidden', `${what} requires the admin role`);
  return p;
}

function store(deps: CpDeps): HostLimitsStore {
  if (!deps.hostLimits)
    throw new CpError(
      'invalid_request',
      'this deployment does not store host limits (SH_PROVENANCE_DIR is unset): each host uses its own',
    );
  return deps.hostLimits;
}

function hostParam(ctx: RequestCtx): string {
  const h = ctx.params.host ?? '';
  if (!HOST_ID_RE.test(h)) throw new CpError('invalid_request', `host must match ${HOST_ID_RE}`);
  return h;
}

const configured = (deps: CpDeps): Set<string> =>
  new Set((deps.config.templateHosts ?? []).map((h) => h.id));

const narrowingView = (r: HostLimitsRecord | undefined) =>
  r ? { ...limitsOf(r), by: r.by, since: r.since } : null;

const drainView = (r: HostDrainRecord | undefined) =>
  r ? { ...drainOf(r), by: r.by, since: r.since } : null;

/** One host as GET /v1/hosts lists it. */
function hostView(deps: CpDeps, id: string) {
  const st = deps.hosts?.get(id);
  const reported = deps.hosts?.reportedLimits(id);
  return {
    id,
    configured: configured(deps).has(id),
    reportedAt: st?.at ?? null,
    reported: reported
      ? {
          activeLimit: reported.activeLimit,
          idleLimitSeconds: reported.idleLimitSeconds,
          agentInstall: reported.agentInstall,
        }
      : null,
    limits: narrowingView(deps.hostLimits?.get(id)),
    drain: drainView(deps.hostLimits?.drain(id)),
    effective: st
      ? {
          activeLimit: st.limits.activeLimit,
          idleLimitSeconds: st.limits.idleLimitSeconds,
          agentInstall: st.limits.agentInstall,
        }
      : null,
  };
}

async function change(
  ctx: RequestCtx,
  deps: CpDeps,
  limits: HostLimits | undefined,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'narrowing a host’s limits');
  const s = store(deps);
  const id = hostParam(ctx);
  // A narrowing is set only on a host this control plane accepts; one left from a host since
  // removed from SH_TEMPLATE_HOSTS may still be cleared.
  if (limits && !configured(deps).has(id))
    throw new CpError(
      'not_found',
      `host '${id}' is not a configured template host (SH_TEMPLATE_HOSTS)`,
    );
  const { record } = await s.change(
    id,
    limits,
    p.sub,
    seconds(deps),
    (before) => {
      // Checked under the store's lock, on the narrowing the change replaces, so a narrowing that
      // lands just before cannot be lifted unseen.
      const lifted = limitsLifted(before, limits);
      if (lifted.length && deps.members && !deps.members.bootstrap.admins.includes(p.sub))
        throw new CpError(
          'forbidden',
          `lifting ${lifted.join(', ')} requires an admin named in the settings (SH_ADMIN_SUBJECTS)`,
        );
    },
    (next) => deps.hosts?.setNarrowing(id, next),
  );
  if (record) {
    // A held wanted read (#1281) answers again, with the placement the new limits give.
    deps.wantedWake?.fire();
    await auditBestEffort(deps, limits ? 'putHostLimits' : 'deleteHostLimits', `host=${id}`, {
      subject: p.sub,
      host: id,
      decision: limits ? 'host_limits_set' : 'host_limits_cleared',
    });
  }
  return { status: 200, body: { ...hostView(deps, id), record } };
}

async function changeDrain(
  ctx: RequestCtx,
  deps: CpDeps,
  drain: HostDrain | undefined,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'draining a host');
  const s = store(deps);
  const id = hostParam(ctx);
  // As a narrowing: set only on a configured host; one left from a removed host may be cleared.
  if (drain && !configured(deps).has(id))
    throw new CpError(
      'not_found',
      `host '${id}' is not a configured template host (SH_TEMPLATE_HOSTS)`,
    );
  // A migration open on the host (plan 5, Task 8 review S3): its target is owned here, and a drain
  // would release it mid-move, making the migration stale. Wait for it, or cancel it.
  const migrating = drain
    ? deps.migrations?.all().find((m) => m.host === id && isOpen(m))
    : undefined;
  if (migrating)
    throw new CpError(
      'migration_refused',
      `host ${id} is not drained: it migrates ${migrating.worker} (${migrating.state}); wait for it, or cancel it (POST /v1/admin/migrations/${migrating.worker}/cancel)`,
      undefined,
      { reason: 'migration_open' },
    );
  const { record } = await s.changeDrain(
    id,
    drain,
    p.sub,
    seconds(deps),
    (before) => {
      // Under the store's lock, on the drain the change replaces (limitsLifted's rule): an undrain
      // gives the host's capacity back, so it needs an admin named in the settings.
      if (before && !drain && deps.members && !deps.members.bootstrap.admins.includes(p.sub))
        throw new CpError(
          'forbidden',
          'undraining a host requires an admin named in the settings (SH_ADMIN_SUBJECTS)',
        );
    },
    (next) => {
      deps.hosts?.setDrain(id, next);
      // An undrain: its builds answer as before at once, not at the sweep's next tick (plan 4c D7).
      // An edit keeps them draining; the sweep and the wanted answer recompute their due time.
      if (!next) deps.failover?.dropDrains(id);
    },
  );
  if (record) {
    // A held wanted read (#1281) answers again, with the placement the drain gives.
    deps.wantedWake?.fire();
    await auditBestEffort(deps, drain ? 'putHostDrain' : 'deleteHostDrain', `host=${id}`, {
      subject: p.sub,
      host: id,
      decision: drain ? 'host_drain_set' : 'host_drain_cleared',
    });
  }
  return { status: 200, body: { ...hostView(deps, id), record } };
}

const moveView = (id: string, r: BuildMoveRecord | undefined) =>
  r
    ? {
        buildId: id,
        ...moveOf(r),
        to: r.to ?? null,
        host: r.host,
        epoch: r.epoch,
        by: r.by,
        since: r.since,
      }
    : null;

/** The registered build `ref` (a build id or a handle) names in any template, with its template. */
function registeredBuild(
  docs: readonly TemplateDoc[],
  ref: string,
): { doc: TemplateDoc; b: TemplateBuild } | undefined {
  for (const doc of docs) {
    const b = buildByRef(doc.builds, ref);
    if (b?.status === 'registered') return { doc, b };
  }
  return undefined;
}

/** What a move decides from: the ownership records, the host records, the hosts in memory. */
async function moveInputs(deps: CpDeps): Promise<{
  owners: Map<string, BuildOwner>;
  hosts: HostRecords;
}> {
  if (!deps.buildOwners || !deps.hostFence)
    throw new CpError('move_refused', 'this control plane keeps no ownership records', undefined, {
      reason: 'failover_off',
    });
  try {
    return { owners: (await deps.buildOwners.all()).owners, hosts: await deps.hostFence.all() };
  } catch {
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
}

/**
 * An admin's move of one build (plan 5 D7): checked as the wanted answer would decide it
 * (moveCheck), then stored (hosts.json, so a restart keeps it) for the owner and epoch it was asked
 * of. The owner's next wanted answer lists the build's worker in `drain`; its `released` moves it.
 * A request asked again for the same ownership keeps its `since`, unless the agent reported a
 * drain failure for the worker: then it is written again with a fresh `since`, with every live
 * request of the worker, and the failures are cleared, so the agent tries afresh (review S1).
 */
async function putMove(
  ctx: RequestCtx,
  deps: CpDeps,
  move: BuildMove,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'moving a build');
  const s = store(deps);
  const ref = ctx.params.build ?? '';
  const docs = (await deps.templates?.list()) ?? [];
  const found = registeredBuild(docs, ref);
  if (!found) throw new CpError('not_found', `no registered build ${ref}`);
  const { b } = found;
  // An open migration's target (plan 5, Task 8 review S3): a move would make the migration stale.
  if (deps.migrations?.isTarget(b.buildId) === true)
    throw new CpError(
      'move_refused',
      `build ${b.buildId} not moved: it is an open migration's target; wait for the migration`,
      undefined,
      { reason: 'migration_open' },
    );
  const { owners, hosts } = await moveInputs(deps);
  const nowMs = deps.now();
  const o = owners.get(b.buildId);
  // The agent reported a drain failure for the worker (any build of it): the request, identical
  // or not, is renewed with a fresh since, every live request of the worker with it, so the agent
  // sees a new drain and tries again (review S1).
  const unitIds = docs.flatMap((d) =>
    d.builds.filter((x) => x.worker === b.worker).map((x) => x.buildId),
  );
  const failedHere = o ? deps.hosts?.get(o.host)?.drainFailed : undefined;
  const renew = unitIds.some((id) => failedHere?.[id] !== undefined);
  const c = moveCheck(
    deps,
    b,
    // The check reads no since (only the release it would list carries one): the store keeps or
    // renews the stored one (changeMove).
    {
      ...(move.to !== undefined ? { to: move.to } : {}),
      graceS: move.graceSeconds,
      since: seconds(deps),
    },
    { owners, hosts, docs, live: hostLives(deps), nowMs },
  );
  if ('refused' in c)
    throw new CpError('move_refused', `build ${b.buildId} not moved: ${c.why}`, undefined, {
      reason: c.refused,
    });
  // The worker's other live requests (a plain build sharing it): the unit moves to one target, so
  // a request naming another `to` than theirs is refused rather than left to the order of asking.
  const others = [...(deps.hosts?.moves(c.host) ?? [])].filter(
    ([id, m]) => id !== b.buildId && c.unit.includes(id) && owners.get(id)?.epoch === m.epoch,
  );
  const clash = others.find(([, m]) => m.to !== move.to);
  if (clash)
    throw new CpError(
      'move_refused',
      `build ${b.buildId} not moved: ${clash[0]}, which shares its worker, is asked to ${clash[1].to ?? 'the best target'}`,
      undefined,
      { reason: 'to_conflict' },
    );
  const { record, move: stored } = await s.changeMove(
    b.buildId,
    { ...move, host: c.host, epoch: c.epoch },
    p.sub,
    seconds(deps),
    undefined,
    (next) => deps.hosts?.setMove(b.buildId, next),
    renew,
  );
  if (renew)
    for (const [id, m] of others)
      await s.changeMove(
        id,
        { ...moveOf(m), host: m.host, epoch: m.epoch },
        p.sub,
        seconds(deps),
        undefined,
        (next) => deps.hosts?.setMove(id, next),
        true,
      );
  if (record) {
    // A new request is tried afresh: no earlier drain failure of its worker holds it.
    deps.hosts?.forgetDrainFailed(c.host, c.unit);
    deps.wantedWake?.fire();
    await auditBestEffort(deps, 'putBuildMove', b.buildId, {
      subject: p.sub,
      decision: 'build_move_set',
      buildId: b.buildId,
      fromHost: c.host,
      ...(move.to !== undefined ? { host: move.to } : {}),
    });
  }
  return { status: 200, body: { move: moveView(b.buildId, stored), record } };
}

/**
 * Cancels a build's move (plan 5 D7): the request goes, and with it the worker's entry in its
 * owner's `drain`; the agent undoes the drain (DELETE /drain on the worker) or starts it again, as
 * for an undrain. A build already released has moved, and its request is gone with the move: the
 * cancel then finds none (`move: null`, record null). Its 503 draining ends at once.
 */
async function deleteMove(
  ctx: RequestCtx,
  deps: CpDeps,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'cancelling a build’s move');
  store(deps);
  const ref = ctx.params.build ?? '';
  const docs = (await deps.templates?.list()) ?? [];
  // A request for a build since retired is still cancelled by its id.
  const buildId = registeredBuild(docs, ref)?.b.buildId ?? ref;
  const { record, before } = await clearMove(deps, buildId, 'cancelled', p.sub);
  if (before) {
    const worker = docs.flatMap((d) => d.builds).find((x) => x.buildId === buildId)?.worker;
    const unit = docs.flatMap((d) =>
      d.builds.filter((x) => worker !== undefined && x.worker === worker).map((x) => x.buildId),
    );
    // Another request still moves the worker (a plain build sharing it, review S2): the unit's
    // state is that request's, and stays. Only the last request's cancel ends it.
    if ([...(deps.hosts?.moves(before.host).keys() ?? [])].some((id) => unit.includes(id))) {
      deps.wantedWake?.fire();
      return { status: 200, body: { move: null, record } };
    }
    for (const id of new Set([buildId, ...unit])) {
      // Its 503 draining ends now, not at the sweep's next tick; the next answer puts it in `run`.
      const st = deps.failover?.state(id);
      if (st?.kind === 'drain' && st.host === before.host) deps.failover!.delete(id);
      deps.hosts?.forgetRelease(before.host, id);
    }
    deps.hosts?.forgetDrainFailed(before.host, [buildId, ...unit]);
    deps.wantedWake?.fire();
  }
  return { status: 200, body: { move: null, record } };
}

export const HOST_LIMITS_HANDLERS: Record<string, Handler> = {
  listTemplateHosts: async (ctx, deps) => {
    admin(ctx, deps, 'listing the template hosts');
    const ids = new Set([
      ...configured(deps),
      ...(deps.hosts?.all() ?? []).map(([id]) => id),
      ...(deps.hostLimits?.all() ?? []).map(([id]) => id),
      ...(deps.hostLimits?.allDrains() ?? []).map(([id]) => id),
    ]);
    return {
      status: 200,
      body: { hosts: [...ids].sort().map((id) => hostView(deps, id)) },
    };
  },

  putHostLimits: async (ctx, deps) => {
    const { limits, problems } = parseHostLimits(ctx.body);
    if (problems.length) {
      // The caller's role is checked before its body is judged, so a non-admin learns nothing.
      admin(ctx, deps, 'narrowing a host’s limits');
      throw new CpError('invalid_request', problems.join('; '));
    }
    return change(ctx, deps, limits);
  },

  deleteHostLimits: async (ctx, deps) => change(ctx, deps, undefined),

  putHostDrain: async (ctx, deps) => {
    const { drain, problems } = parseHostDrain(ctx.body);
    if (problems.length) {
      // The caller's role is checked before its body is judged, so a non-admin learns nothing.
      admin(ctx, deps, 'draining a host');
      throw new CpError('invalid_request', problems.join('; '));
    }
    return changeDrain(ctx, deps, drain);
  },

  deleteHostDrain: async (ctx, deps) => changeDrain(ctx, deps, undefined),

  putBuildMove: async (ctx, deps) => {
    const { move, problems } = parseBuildMove(ctx.body);
    if (problems.length) {
      // The caller's role is checked before its body is judged, so a non-admin learns nothing.
      admin(ctx, deps, 'moving a build');
      throw new CpError('invalid_request', problems.join('; '));
    }
    return putMove(ctx, deps, move!);
  },

  deleteBuildMove: async (ctx, deps) => deleteMove(ctx, deps),
};
