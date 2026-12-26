import { scopeApplies } from './credential-scope.js';
import { CpError } from './errors.js';
import { hostMatches, parseDestination } from './egress-destination.js';
import { resolverFor } from './egress-resolver.js';
import { asRecord, auditBestEffort, membershipNow, seconds } from './handler-util.js';
import type { Handler } from './handlers.js';
import { isEnrolledForSandbox } from './sandbox-config.js';
import { SANDBOX_ID_RE } from './sandbox-handlers.js';
import { viewOf, type SandboxRecord } from './sandbox-store.js';
import { hostManaged } from './activation.js';
import { MalformedOwnerRecord } from './build-owner.js';
import { buildById } from './template-catalog.js';

/**
 * `POST /v1/egress/credential` (SBX0.2b spec §4.2): the owner lookup moca-egress calls. Only TYPES
 * come from handlers.ts, which spreads this table into HANDLERS. No header value ever reaches the
 * audit or a log line.
 */

const HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;
const MIN_TTL_S = 5;

interface Element {
  name: string;
  port: number;
  pathPrefix: string;
  /** The credential carries a scope (a dormant `[]` never gets this far). */
  scoped: boolean;
  descriptor: Parameters<ReturnType<typeof resolverFor>>[1];
}

/**
 * Whether a store-built sandbox is the calling host's (self-serve templates spec §4.4, #1146): the
 * calling egress host is also a template host, still listed in SH_TEMPLATE_HOSTS (dropping a host
 * from it is revocation, §3.5); the sandbox's build is host-managed, asks for egress (the spec as
 * the client sent it, `request.spec`; the build's kept `spec` holds no egress field), and is served
 * by this host. Not behind SH_WORKER_TOKENS: an operator-installed store build needs it as much.
 *
 * The serving host (host failover D13) is the one the build's ownership record names, at whatever
 * epoch: a crash or drain move rewrites the record, so the host the build moved to is admitted and
 * the one it moved from, its builder included, is not. The request carries no epoch (an egress
 * host's token is static), and needs none: a host is the owner or it is not. A host that only holds
 * a copy runs nothing of the build, so holding admits nothing. With no record (worker tokens off,
 * or no token minted yet) the builder, `claim.host`, is the owner, as the heal makes it: no move
 * happens without a record. The records unreadable: 503 redis_unavailable, with one log line (the
 * build may have moved since its builder owned it). A malformed record: no host, as nothing says
 * who owns the build, with one log line.
 *
 * There is no status check on the build: a ready sandbox on a build retired since keeps its egress
 * until it ends, as its running worker does (§3.5).
 */
async function servedHere(
  deps: Parameters<Handler>[1],
  rec: SandboxRecord,
  hostId: string,
): Promise<boolean> {
  if (!rec.buildId || !deps.templates) return false;
  if (!deps.config.templateHosts?.some((h) => h.id === hostId)) return false;
  const doc = await deps.templates.get(rec.template);
  const build = doc ? buildById(doc.builds, rec.buildId) : undefined;
  if (build === undefined || !hostManaged(build) || build.request?.spec.egress !== true) {
    return false;
  }
  return (await servingHost(deps, build.buildId, build.claim?.host)) === hostId;
}

/**
 * The host a store build's sandboxes run on (servedHere): its record's, else its builder; undefined
 * for a malformed record. Throws redis_unavailable when the record cannot be read.
 */
async function servingHost(
  deps: Parameters<Handler>[1],
  buildId: string,
  builder: string | undefined,
): Promise<string | undefined> {
  if (!deps.buildOwners) return builder;
  try {
    return (await deps.buildOwners.get(buildId))?.host ?? builder;
  } catch (e) {
    if (e instanceof MalformedOwnerRecord) {
      console.error(
        `egress credential refused: the build owner record for ${buildId} is malformed`,
      );
      return undefined;
    }
    // Fail closed, as orphanRefusal maps it: the build may have moved since its builder owned it.
    console.error(
      `egress credential refused: the build owner record for ${buildId} could not be read: ` +
        (e instanceof Error ? e.message : String(e)),
    );
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
}

export const EGRESS_HANDLERS: Record<string, Handler> = {
  lookupEgressCredential: async (ctx, deps) => {
    // 1. Caller: the router resolved the host from its token; without one this is a routing bug.
    const host = ctx.egressHost;
    if (!host) throw new CpError('unauthorized', 'egress authentication failed');
    const cfg = deps.config.sandbox;
    if (!cfg?.egress || !deps.sandboxes) {
      throw new CpError('internal_error', 'the sandbox service is not configured');
    }
    const b = asRecord(ctx.body);
    if (typeof b.sandbox !== 'string' || !SANDBOX_ID_RE.test(b.sandbox)) {
      throw new CpError('invalid_request', 'sandbox must be a sandbox id');
    }
    if (typeof b.host !== 'string' || !HOST_RE.test(b.host)) {
      throw new CpError('invalid_request', 'host must be a hostname');
    }
    const sandboxId = b.sandbox;
    const requested = b.host;
    const now = seconds(deps);

    // 2. Sandbox: live and on this host; one code for unknown, terminated and another host's.
    const rec = await deps.sandboxes.get(sandboxId, now);
    // A curated worker is listed in the host's `workers`; a store-built one is in no list, and is
    // this host's when its build's owner is (servedHere, #1146, host failover D13).
    if (
      !rec ||
      viewOf(rec, now).state !== 'ready' ||
      !(host.workers.includes(rec.worker) || (await servedHere(deps, rec, host.id)))
    ) {
      throw new CpError('sandbox_not_found', 'no such sandbox');
    }
    const owner = rec.owner;
    const none = async (): Promise<never> => {
      await auditBestEffort(deps, 'lookupEgressCredential', sandboxId, {
        subject: owner,
        sandboxId,
        decision: 'egress_credential_none',
        destination: requested,
        egressHost: host.id,
      });
      throw new CpError('no_credential', 'no credential for this destination');
    };
    // Distinct from `none` (the owner has no credential for this destination): the owner is not
    // enrolled, so their credentials are not even consulted. The wire answer is the same
    // `no_credential` -- moca-egress treats both as an uncovered destination -- but the audit
    // says which it was, because "no credential" for an enrolled owner with a stored credential
    // and "not enrolled" for a group-enrolled one read identically otherwise, and that cost a
    // very real misdiagnosis (credentials re-added over days against a refusal no store could
    // lift).
    const notEnrolled = async (): Promise<never> => {
      await auditBestEffort(deps, 'lookupEgressCredential', sandboxId, {
        subject: owner,
        sandboxId,
        decision: 'egress_not_enrolled',
        destination: requested,
        egressHost: host.id,
      });
      throw new CpError('no_credential', 'no credential for this destination');
    };
    // A 500 is the lookup refusing what it found, which `none` must not hide: it is audited with the
    // error code and the credential names involved (never a value), then thrown unchanged.
    const refused = async (err: CpError, names: string[]): Promise<never> => {
      await auditBestEffort(deps, 'lookupEgressCredential', sandboxId, {
        subject: owner,
        sandboxId,
        decision: 'egress_credential_refused',
        reason: err.code,
        credential: [...new Set(names)].sort().join(','),
        destination: requested,
        egressHost: host.id,
      });
      throw err;
    };
    // The route gate, not the login gate: on `combined` login is open, the sandbox service is not.
    // Roles and store enrollment now, as a request of the owner's would be -- plus the record's
    // creation-time claim (`ownerIdpEnrolled`): a sandbox can only be created by an enrolled
    // principal (requireEnrolledPrincipal accepts the IdP group mark, #1282), and that mark rides
    // the owner's LOGIN token only. This lookup is machine-to-machine (moca-egress's token; the
    // owner is read off the record), so the mark is otherwise invisible here and a group-enrolled
    // owner -- enrolled for login, create and every token-carried gate -- would be refused.
    //
    // The stamp is deliberately STICKY: once set, it answers this gate for the record's whole
    // life, even after a durable source that once enrolled the owner stops doing so. Unenrolling
    // the owner therefore stops injection at the next lookup only for records WITHOUT the stamp
    // (created under allow-list/store/admin enrollment); a stamped sandbox keeps injection until
    // it is deleted -- the same lifetime its commands and workspace already have, so deleting
    // the sandbox is the documented revoke path (docs/reference/users-and-roles.md, "When a user
    // leaves"). Absence from the allow list is NOT a denial (the group and the list are parallel
    // enrollment sources; a group-only deployment has users who are on neither), so it cannot
    // win against the stamp.
    //
    // The stamp is read first: the members store fails closed (throws) for a subject the settings
    // do not name when members.json is unreadable -- the group-enrolled-only owner the stamp
    // serves -- so the sticky answer must not depend on it.
    if (rec.ownerIdpEnrolled !== true) {
      const m = await membershipNow(deps, owner, deps.identity.rolesFor(owner));
      if (!isEnrolledForSandbox(owner, m.roles, deps.config, m.enrolled)) return notEnrolled();
    }

    // 3. Credentials: one element per (credential, matching destination entry).
    const elements: Element[] = [];
    for (const d of await deps.credentials.list(owner)) {
      if (d.consumer !== 'sandbox-egress') continue;
      // Scope (spec §3.3): a scoped credential is for the sandboxes whose labels match; `[]` for none.
      if (!scopeApplies(d.scope, rec.labels)) continue;
      for (const entry of d.destination.hosts) {
        let dest;
        try {
          dest = parseDestination(entry);
        } catch {
          continue; // an unparseable stored entry never matches; it must not fail the lookup
        }
        if (!hostMatches(dest.host, requested)) continue;
        elements.push({
          name: d.name,
          port: dest.port,
          pathPrefix: dest.pathPrefix,
          scoped: d.scope != null,
          descriptor: d,
        });
      }
    }
    if (elements.length === 0) return none();
    // Order: port asc, prefix length desc, prefix string asc, name asc (fully deterministic).
    const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
    elements.sort(
      (x, y) =>
        x.port - y.port ||
        y.pathPrefix.length - x.pathPrefix.length ||
        cmp(x.pathPrefix, y.pathPrefix) ||
        cmp(x.name, y.name),
    );
    // Precedence (spec §2): per (port, path prefix), a scoped credential that applies displaces the
    // unscoped ones, which stay the fallback for the sandboxes it does not match.
    const scopedKeys = new Set(
      elements.filter((e) => e.scoped).map((e) => `${e.port} ${e.pathPrefix}`),
    );
    const live = elements.filter((e) => e.scoped || !scopedKeys.has(`${e.port} ${e.pathPrefix}`));
    // Detection must not depend on sort order: a same-length prefix can sort between duplicates.
    const seen = new Map<string, string>();
    for (const e of live) {
      const key = `${e.port} ${e.pathPrefix}`;
      const other = seen.get(key);
      if (other !== undefined) {
        return refused(
          new CpError('destination_ambiguous', 'two credentials hold the same destination'),
          [other, e.name],
        );
      }
      seen.set(key, e.name);
    }

    // 4. Resolve and render (the seam).
    let earliest: number | null = null;
    const credentials = [];
    const resolved = new Map<string, Awaited<ReturnType<ReturnType<typeof resolverFor>>>>();
    const kept: Element[] = [];
    for (const e of live) {
      // One decrypt per credential per lookup, however many entries of it match the host.
      if (!resolved.has(e.name)) {
        try {
          resolved.set(e.name, await resolverFor(e.descriptor)(owner, e.descriptor, deps));
        } catch (err) {
          // credential_unsafe: a stored value that cannot render. Other failures (the store being
          // down) are not this credential's doing and pass through unaudited, as before.
          if (err instanceof CpError && err.code === 'credential_unsafe')
            return refused(err, [e.name]);
          throw err;
        }
      }
      const r = resolved.get(e.name);
      if (!r) continue; // deleted between list and get: omit this element
      kept.push(e);
      if (r.expiresAt !== null && (earliest === null || r.expiresAt < earliest)) {
        earliest = r.expiresAt;
      }
      credentials.push({
        name: e.name,
        port: e.port,
        pathPrefix: e.pathPrefix,
        headers: r.headers,
        expiresAt: r.expiresAt === null ? null : new Date(r.expiresAt * 1000).toISOString(),
      });
    }
    if (kept.length === 0) return none();
    const ttlSeconds = Math.max(
      MIN_TTL_S,
      earliest === null
        ? cfg.egress.ttlSeconds
        : Math.min(cfg.egress.ttlSeconds, Math.floor(earliest - now)),
    );

    // 5. Audit names only.
    await auditBestEffort(deps, 'lookupEgressCredential', sandboxId, {
      subject: owner,
      sandboxId,
      decision: 'egress_credential_issued',
      credential: [...new Set(kept.map((e) => e.name))].join(','),
      destination: requested,
      egressHost: host.id,
    });
    return { status: 200, body: { subject: owner, ttlSeconds, credentials } };
  },
};
