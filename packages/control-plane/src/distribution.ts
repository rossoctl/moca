/**
 * Template distribution (host failover spec §5): a build is built and sealed on one host, which
 * publishes the sealed snapshot to the shared filesystem (`$SBX_SHARED/dist/<snapshot>/`), and
 * every other eligible host copies it, checks it against the build's manifest hash and proves it
 * restores (a probe restore) before it reports the build held. The control plane keeps, on the
 * build (template-catalog.ts): `dist`, the published copy as its builder reported it, and
 * `copies`, the hosts it told to copy the build (the copy assignment, its own record, like the
 * claim), each with that host's last failure.
 *
 * The wanted answer (host-handlers.ts wantedAnswer) carries three lists from the rules below:
 * `publish` and `unpublish` to the builder, `copy` to an assigned host.
 */
import { hostManaged } from './activation.js';
import type { TemplateBuild, TemplateDoc } from './template-catalog.js';

/**
 * Why a host could not take its copy: `incompatible` (the probe restore failed on this host's
 * CPU, KVM or VMM: never assigned again), `hash_mismatch` (the copy does not verify against the
 * manifest hash), `copy_failed` (the copy itself, or a host problem), `disk` (no room).
 */
export type CopyFailure = 'incompatible' | 'hash_mismatch' | 'copy_failed' | 'disk';
export const COPY_FAILURES: readonly CopyFailure[] = [
  'incompatible',
  'hash_mismatch',
  'copy_failed',
  'disk',
];

/** The published copy of a build: its snapshot directory's name and on-disk size, and when. */
export interface DistCopy {
  snapshot: string;
  sizeBytes: number;
  /** Epoch seconds of the last `published` report. */
  at: number;
}

/** One host's copy assignment: when it was assigned (epoch seconds), and its last failure. */
export interface CopyAssignment {
  at: number;
  failed?: { code: CopyFailure; reason: string; at: number };
}

/**
 * A snapshot directory's name, as the agent publishes it under `dist/`: one path segment, never
 * `.`-led (so never `.` or `..`), at most a file name's 255 bytes.
 */
export const SNAPSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/** How long a failed copy (any code but `incompatible`) waits before it is listed again, seconds. */
export const COPY_RETRY_S = 600;

/** SH_COPY_DISK_MARGIN_GB's default: free disk kept above a host's floor after a copy. */
export const DEFAULT_COPY_DISK_MARGIN_GB = 10;

/** What the rules read of a host's last inventory (host-handlers.ts HostState). */
export interface DistHost {
  holds: Record<string, string>;
  limits: { shared?: boolean; diskFreeGb: number; diskFloorGb: number };
}

/**
 * A `publish` entry: the builder finds the snapshot from its own template record by the build id
 * and worker (as `remove` does), never from a name the control plane sends; the catalog keeps no
 * snapshot name until the build is published.
 */
export interface PublishEntry {
  template: string;
  buildId: string;
  worker: string;
}

/** A `copy` entry: the published copy to take, as its builder reported it (`dist`). */
export interface CopyEntry {
  template: string;
  buildId: string;
  worker: string;
  snapshot: string;
  sizeBytes: number;
}

/** An `unpublish` entry: the dist copy to delete (the builder's local record may be gone). */
export interface UnpublishEntry {
  buildId: string;
  snapshot: string;
}

/** A build's size in whole GiB, rounded up. */
export const sizeGbOf = (sizeBytes: number): number => Math.ceil(sizeBytes / 2 ** 30);

/**
 * The disk rule (spec §5): a host may be assigned a copy only if what is left after it and the
 * margin is at least its floor, `diskFreeGb - ceil(size / 2^30) - margin >= diskFloorGb`, both
 * figures from its last inventory. A copy never evicts anything.
 */
export function copyEligible(st: DistHost, sizeBytes: number, marginGb: number): boolean {
  return st.limits.diskFreeGb - sizeGbOf(sizeBytes) - marginGb >= st.limits.diskFloorGb;
}

/**
 * Whether an existing assignment is listed again: never after `incompatible` (the probe restore
 * failed on this host), and after any other failure only once COPY_RETRY_S has passed.
 */
export function copyRelisted(a: CopyAssignment, nowS: number): boolean {
  if (!a.failed) return true;
  return a.failed.code !== 'incompatible' && nowS - a.failed.at >= COPY_RETRY_S;
}

const registered = (b: TemplateBuild) => b.status === 'registered' && hostManaged(b);

/**
 * `publish`: the registered, host-managed builds this host built (`claim.host`) and holds, with no
 * dist copy yet; nothing to a host that is not `shared`. One entry per build id.
 */
export function publishFor(
  docs: readonly TemplateDoc[],
  host: string,
  st: DistHost,
): PublishEntry[] {
  if (st.limits.shared !== true) return [];
  const out = new Map<string, PublishEntry>();
  for (const d of docs)
    for (const b of d.builds)
      if (
        registered(b) &&
        b.claim?.host === host &&
        st.holds[b.buildId] !== undefined &&
        !b.dist &&
        !out.has(b.buildId)
      )
        out.set(b.buildId, { template: d.id, buildId: b.buildId, worker: b.worker });
  return [...out.values()];
}

/**
 * `copy`, for a shared host that is not the builder and does not hold the build, of each
 * registered, host-managed build with a dist copy:
 * - `listed`: the build has an assignment for this host that is listed again (copyRelisted);
 * - `assign`: it has none and the host is eligible (copyEligible): the caller writes the
 *   assignment, then lists it;
 * - `notAssigned`: it has none and the host is not eligible: one log line each, retried next pass.
 * A retired build gets nothing (an assignment made before it retired is not copied), and a host
 * that is not `shared` gets nothing, though its assignments are kept.
 */
export function copiesFor(
  docs: readonly TemplateDoc[],
  host: string,
  st: DistHost,
  nowS: number,
  marginGb: number,
): { listed: CopyEntry[]; assign: CopyEntry[]; notAssigned: string[] } {
  const out = { listed: [] as CopyEntry[], assign: [] as CopyEntry[], notAssigned: [] as string[] };
  if (st.limits.shared !== true) return out;
  const seen = new Set<string>();
  for (const d of docs) {
    for (const b of d.builds) {
      if (!registered(b) || !b.dist || b.claim?.host === host || seen.has(b.buildId)) continue;
      if (st.holds[b.buildId] !== undefined) continue;
      seen.add(b.buildId);
      const entry: CopyEntry = {
        template: d.id,
        buildId: b.buildId,
        worker: b.worker,
        snapshot: b.dist.snapshot,
        sizeBytes: b.dist.sizeBytes,
      };
      const a = b.copies && Object.hasOwn(b.copies, host) ? b.copies[host] : undefined;
      if (a) {
        if (copyRelisted(a, nowS)) out.listed.push(entry);
      } else if (copyEligible(st, b.dist.sizeBytes, marginGb)) {
        out.assign.push(entry);
      } else {
        out.notAssigned.push(
          `copy not assigned: build ${b.buildId} to host ${host}: ${st.limits.diskFreeGb} GiB free, ` +
            `${sizeGbOf(b.dist.sizeBytes)} GiB build, floor ${st.limits.diskFloorGb} + margin ${marginGb}`,
        );
      }
    }
  }
  return out;
}

/**
 * `unpublish`, to the builder: a retired, host-managed build with a dist copy, held by no host in
 * `holders` (every host's last inventory, stale ones included), and with no registered build of the
 * same build id (a rebuild of the same bytes, whose copies the dist copy still serves).
 */
export function unpublishFor(
  docs: readonly TemplateDoc[],
  host: string,
  holders: Iterable<Record<string, string>>,
): UnpublishEntry[] {
  const live = new Set<string>();
  for (const d of docs) for (const b of d.builds) if (registered(b)) live.add(b.buildId);
  const held = new Set<string>();
  for (const h of holders) for (const id of Object.keys(h)) held.add(id);
  const out = new Map<string, UnpublishEntry>();
  for (const d of docs)
    for (const b of d.builds)
      if (
        b.status === 'retired' &&
        hostManaged(b) &&
        b.dist &&
        b.claim?.host === host &&
        !live.has(b.buildId) &&
        !held.has(b.buildId)
      )
        out.set(`${b.buildId} ${b.dist.snapshot}`, {
          buildId: b.buildId,
          snapshot: b.dist.snapshot,
        });
  return [...out.values()];
}
