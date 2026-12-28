import { CpError } from './errors.js';
import { canonicalJson } from './provenance.js';
import type { TemplateBuild, TemplateDoc } from './template-catalog.js';

/**
 * What a build's identity is made of, shared by the create (sandbox-handlers.ts) and the host routes
 * (host-handlers.ts), which a T.unique re-queue of a replica draws a new handle in (host failover
 * plan 5, D2): the random part of an id, a build's handle and its worker, the reuse key, and the
 * replica set it follows. Here, and not in either handler module, because sandbox-handlers.ts
 * imports host-handlers.ts: a runtime import back would be a module cycle.
 */

/** The random hex characters an id keeps (spec §5.1): a sandbox id's, and a build handle's. */
const ID_HEX = 26;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The first 26 RANDOM hex characters of `raw`, from `deps.newId()`. In production newId is
 * randomUUID, whose version nibble is fixed and whose variant nibble is half fixed, so both are
 * dropped (30 random hex remain). Fewer than 26 would make ids collide, so that is refused.
 */
export function idHex(raw: string): string {
  let hex = raw.toLowerCase();
  if (UUID_RE.test(hex)) {
    const h = hex.replace(/-/g, '');
    hex = h.slice(0, 12) + h.slice(13, 16) + h.slice(17);
  }
  hex = hex.replace(/[^0-9a-f]/g, '');
  if (hex.length < ID_HEX) throw new CpError('internal_error', 'id source is too short');
  return hex.slice(0, ID_HEX);
}

/** `b-` and the same 26 random hex characters a sandbox id takes (idHex). */
export const buildHandle = (raw: string): string => `b-${idHex(raw)}`;

/** A store build's worker id: from its template and the first 12 hex of its handle (W.id). */
export function workerIdOf(templateId: string, handle: string): string {
  return `sbx_${templateId.replace(/-/g, '_')}_${handle.slice('b-'.length, 'b-'.length + 12)}`;
}

/** Draws of a build handle before a create gives up on one naming a worker of its own (plan 5, D2). */
export const REPLICA_HANDLE_TRIES = 8;

/**
 * The workers a template's builds have or will have, any status: each build's, and its handle's.
 * `replicasOnly`: of its replicas alone (a build without an index may share a worker with another
 * such build, as before plan 5; host failover's `worker_shared` holds them).
 */
export function templateWorkers(
  id: string,
  d: TemplateDoc | null | undefined,
  replicasOnly: boolean,
): Set<string> {
  const out = new Set<string>();
  for (const x of d?.builds ?? []) {
    if (replicasOnly && x.replica === undefined) continue;
    if (x.worker) out.add(x.worker);
    if (x.handle) out.add(workerIdOf(id, x.handle));
  }
  return out;
}

/**
 * A new build handle whose worker is in no build of the template (`taken`, which it joins): drawn
 * again up to REPLICA_HANDLE_TRIES times (plan 5, D2), then a 500, before anything is written.
 */
export function workerOwnHandle(newId: () => string, id: string, taken: Set<string>): string {
  for (let i = 0; i < REPLICA_HANDLE_TRIES; i++) {
    const handle = buildHandle(newId());
    const worker = workerIdOf(id, handle);
    if (taken.has(worker)) continue;
    taken.add(worker);
    return handle;
  }
  throw new CpError(
    'internal_error',
    `no build handle naming a worker of its own in ${REPLICA_HANDLE_TRIES} draws; retry the create`,
  );
}

/**
 * What makes two creates the same build (§3.2): the image, the spec as sent, the profile and the
 * gate record's sha256. The builder (Moca commit, kernel) is the host's, unknown at create, so it
 * is not part of it: one deployment's hosts build with one builder.
 */
export function reuseKey(
  image: string,
  spec: Record<string, unknown>,
  profile: string,
  gateRecordSha256: string | undefined,
): string {
  return canonicalJson({
    image,
    spec: JSON.parse(JSON.stringify(spec)),
    profile,
    gate: gateRecordSha256 ?? null,
  });
}

/** A replica's reuse key: its index after the inputs' (plan 5, D2); the inputs' alone without one. */
export const replicaKey = (inputs: string, k: number | undefined): string =>
  k === undefined ? inputs : `${inputs}#r${k}`;

/** A stored build's inputs, its index aside; none for an imported build (it has no request). */
export function inputsKey(x: TemplateBuild): string | undefined {
  if (!x.request) return undefined;
  return reuseKey(x.request.image, x.request.spec, x.profile, x.request.gateRecordSha256);
}

/** A stored build's reuse key; none for an imported build (it has no request). */
export function buildReuseKey(x: TemplateBuild): string | undefined {
  const inputs = inputsKey(x);
  return inputs === undefined ? undefined : replicaKey(inputs, x.replica);
}

/** The statuses a build is on its way to registration in (the create's reuse statuses, but one). */
const ON_ITS_WAY = new Set<TemplateBuild['status']>(['queued', 'building', 'probing', 'built']);

/**
 * The hosts that own a build of `b`'s replica set other than `b` (plan 5, D3): a registered member
 * where it is pinned (`pins`, pinsOf: its ownership record, else its builder), one on its way where
 * it is claimed (`claim.host`) or is to be built (`claimHost`). A failed, rejected or retired member
 * owns nothing. Empty for a build with no index.
 */
export function setOwners(
  doc: TemplateDoc,
  b: TemplateBuild,
  pins: ReadonlyMap<string, string>,
): Set<string> {
  const out = new Set<string>();
  if (b.replica === undefined) return out;
  const inputs = inputsKey(b);
  if (inputs === undefined) return out;
  for (const x of doc.builds) {
    if (x === b || x.handle === b.handle || x.replica === undefined) continue;
    if (inputsKey(x) !== inputs) continue;
    const host =
      x.status === 'registered'
        ? pins.get(x.buildId)
        : ON_ITS_WAY.has(x.status)
          ? (x.claim?.host ?? x.claimHost)
          : undefined;
    if (host !== undefined) out.add(host);
  }
  return out;
}

/** FNV-1a, 32 bits, over `s`'s UTF-16 code units: create's spread over a set (plan 5, D6). */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * The member of a replica set a new sandbox goes to (plan 5, D6): of `members` (replicaSet's),
 * those `refusal` ranks 0 (not refused), the `active` ones among them when there are any, picked
 * by fnv1a(`key`, the new sandbox's id) over them by index, then build id. So the same id gives
 * the same member while the set and its states are unchanged. With every member refused, the one
 * with the lowest rank (the most waitable refusal), `named` first among equals, else the first of
 * them by index: its answer is the create's. A set of one: `named`.
 */
export function chooseReplica(
  members: TemplateBuild[],
  named: TemplateBuild,
  key: string,
  refusal: (b: TemplateBuild) => number,
  active: (b: TemplateBuild) => boolean,
): TemplateBuild {
  if (members.length < 2) return named;
  const byIndex = [...members].sort(
    (x, y) =>
      (x.replica ?? 0) - (y.replica ?? 0) ||
      (x.buildId < y.buildId ? -1 : x.buildId > y.buildId ? 1 : 0),
  );
  const rank = new Map(byIndex.map((b) => [b.buildId, refusal(b)]));
  const open = byIndex.filter((b) => rank.get(b.buildId) === 0);
  if (open.length === 0) {
    const least = Math.min(...rank.values());
    if (rank.get(named.buildId) === least) return named;
    return byIndex.find((b) => rank.get(b.buildId) === least)!;
  }
  const live = open.filter(active);
  const pool = live.length > 0 ? live : open;
  return pool[fnv1a(key) % pool.length]!;
}
