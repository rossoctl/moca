import { CpError } from './errors.js';
import { auditBestEffort, isAdmin, requireEnrolledPrincipal, seconds } from './handler-util.js';
import type { CpDeps, Handler, RequestCtx } from './handlers.js';
import {
  drainOf,
  limitsLifted,
  limitsOf,
  parseHostDrain,
  parseHostLimits,
  type HostDrain,
  type HostDrainRecord,
  type HostLimits,
  type HostLimitsRecord,
  type HostLimitsStore,
} from './host-limits.js';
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
 *
 * Any admin reads and narrows. Lifting a narrowing (raising or clearing a limit, auto-install no
 * longer off) needs an admin named in the settings, as widening the policy does; even then the
 * result is never above what the host itself reports. A drain, too, only takes capacity away: any
 * admin drains, and undraining needs an admin named in the settings.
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
};
