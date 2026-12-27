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
 * manifest hash), `copy_failed` (the copy itself, or a host problem, once bytes moved), `disk` (no
 * room), `refused` (the host refuses it before it can land, and will again until the host or the
 * build changes: its install bounds or egress CA, a name taken there, a worker without
 * -probe-restore, an instance type it cannot prove). Each but `incompatible` is listed again after
 * its backoff; only `copy_failed` and `hash_mismatch` count as pending disk meanwhile (copiesFor).
 */
export type CopyFailure = 'incompatible' | 'hash_mismatch' | 'copy_failed' | 'disk' | 'refused';
export const COPY_FAILURES: readonly CopyFailure[] = [
  'incompatible',
  'hash_mismatch',
  'copy_failed',
  'disk',
  'refused',
];

/**
 * Why an admin's clear of a host's `incompatible` copy assignment (#1454, clearCopyFailure) was not
 * made: `409 copy_refused`'s `reason`.
 */
export const COPY_REFUSALS = ['not_incompatible', 'build_retired', 'held'] as const;
export type CopyRefusal = (typeof COPY_REFUSALS)[number];

/** The published copy of a build: its snapshot directory's name and on-disk size, and when. */
export interface DistCopy {
  snapshot: string;
  sizeBytes: number;
  /** Epoch seconds of the last `published` report. */
  at: number;
}

/**
 * One host's copy assignment: when it was assigned (epoch seconds), and its last failure, with
 * `count`, the failures in a row (absent, from an older control plane: one), and `inPlace` when the
 * host probed a snapshot directory already there (no bytes moved, nor will a retry move any). The
 * wanted pass clears a failure other than `incompatible` once the host holds the build
 * (copiesToClear).
 */
export interface CopyAssignment {
  at: number;
  failed?: { code: CopyFailure; reason: string; at: number; count?: number; inPlace?: true };
}

/**
 * A snapshot directory's name, as the agent publishes it under `dist/`: one path segment, never
 * `.`-led (so never `.` or `..`), at most a file name's 255 bytes.
 */
export const SNAPSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/** How long a failed copy (any code but `incompatible`) waits before it is listed again, seconds. */
export const COPY_RETRY_S = 600;

/** The longest wait after failures in a row (copyRetryS), seconds: a day. */
export const COPY_RETRY_MAX_S = 86400;

/**
 * The wait after `count` failures in a row: COPY_RETRY_S, doubled per failure after the first,
 * capped at COPY_RETRY_MAX_S, so a host-side fault that fails every copy (the probe unable to run,
 * a bad verify setting) does not re-read the whole snapshot from the shared filesystem every
 * COPY_RETRY_S.
 */
export function copyRetryS(count: number): number {
  const n = Math.max(1, Math.floor(count));
  return n > 32 ? COPY_RETRY_MAX_S : Math.min(COPY_RETRY_S * 2 ** (n - 1), COPY_RETRY_MAX_S);
}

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
 * figures from its last inventory. A copy never evicts anything. `pendingGb`: the copies already
 * assigned to the host that have not landed, which the reported free disk does not count yet.
 */
export function copyEligible(
  st: DistHost,
  sizeBytes: number,
  marginGb: number,
  pendingGb = 0,
): boolean {
  return st.limits.diskFreeGb - pendingGb - sizeGbOf(sizeBytes) - marginGb >= st.limits.diskFloorGb;
}

/**
 * Whether an existing assignment is listed again: never after `incompatible` (the probe restore
 * failed on this host), and after any other failure only once copyRetryS of its count has passed.
 */
export function copyRelisted(a: CopyAssignment, nowS: number): boolean {
  if (!a.failed) return true;
  return a.failed.code !== 'incompatible' && nowS - a.failed.at >= copyRetryS(a.failed.count ?? 1);
}

/**
 * The registered, host-managed builds this host holds (its last inventory) whose assignment still
 * carries a failure other than `incompatible`: the copy landed, so the failures in a row end, and
 * the caller clears them, so a later failure (the copy removed, then taken again) waits COPY_RETRY_S
 * again. An `incompatible` failure is kept: it is never retried, nor issued a worker token.
 */
export function copiesToClear(
  docs: readonly TemplateDoc[],
  host: string,
  st: DistHost,
): { template: string; buildId: string }[] {
  const out = new Map<string, { template: string; buildId: string }>();
  for (const d of docs)
    for (const b of d.builds) {
      const a = b.copies && Object.hasOwn(b.copies, host) ? b.copies[host] : undefined;
      if (
        registered(b) &&
        st.holds[b.buildId] !== undefined &&
        a?.failed !== undefined &&
        a.failed.code !== 'incompatible' &&
        !out.has(b.buildId)
      )
        out.set(b.buildId, { template: d.id, buildId: b.buildId });
    }
  return [...out.values()];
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

/** A copy the host was not assigned for lack of disk: the build, and the line to log. */
export interface NotAssigned {
  buildId: string;
  line: string;
}

/**
 * `copy`, for a shared host that is not the builder and does not hold the build, of each
 * registered, host-managed build with a dist copy:
 * - `listed`: the build has an assignment for this host that is listed again (copyRelisted), and,
 *   after a `disk` failure, only while the host is eligible again (copyEligible, the other pending
 *   copies counted): the host had no room for it, and the backoff alone does not make room;
 * - `assign`: it has none and the host is eligible (copyEligible): the caller writes the
 *   assignment, then lists it;
 * - `notAssigned`: it has none and the host is not eligible: one log line each, retried next pass.
 * Eligibility counts the copies pending on the host, which the reported free disk does not count
 * yet: every assignment of a build it does not hold that will land on disk once listed, now or once
 * its backoff passes (no failure; or `copy_failed` or `hash_mismatch`, failures after bytes moved,
 * not in place), a `disk` failure once it is listed again, and those assigned earlier in this pass.
 * Not `incompatible` (never listed again), `refused` (refused again before any bytes move until the
 * host or the build changes, so counting it would starve the host of every other copy for good),
 * nor a failure in place (a retry probes the directory there, copying nothing). So several copies
 * judged against one reported free figure never overcommit the disk together, a failed copy's
 * retry included.
 * Existing assignments are judged before new ones. A retired build gets nothing (an assignment
 * made before it retired is not copied), and a host that is not `shared` gets nothing, though its
 * assignments are kept.
 */
export function copiesFor(
  docs: readonly TemplateDoc[],
  host: string,
  st: DistHost,
  nowS: number,
  marginGb: number,
): { listed: CopyEntry[]; assign: CopyEntry[]; notAssigned: NotAssigned[] } {
  const out = {
    listed: [] as CopyEntry[],
    assign: [] as CopyEntry[],
    notAssigned: [] as NotAssigned[],
  };
  if (st.limits.shared !== true) return out;
  const candidates: { entry: CopyEntry; a: CopyAssignment | undefined }[] = [];
  const seen = new Set<string>();
  for (const d of docs) {
    for (const b of d.builds) {
      if (!registered(b) || !b.dist || b.claim?.host === host || seen.has(b.buildId)) continue;
      if (st.holds[b.buildId] !== undefined) continue;
      seen.add(b.buildId);
      const a = b.copies && Object.hasOwn(b.copies, host) ? b.copies[host] : undefined;
      candidates.push({
        a,
        entry: {
          template: d.id,
          buildId: b.buildId,
          worker: b.worker,
          snapshot: b.dist.snapshot,
          sizeBytes: b.dist.sizeBytes,
        },
      });
    }
  }
  // Lands on disk once listed (now, or on its backoff alone): no failure, or a failure after bytes
  // moved, not in place. A `disk` failure is counted once listed, below.
  const pendingOf = (a: CopyAssignment) =>
    a.failed === undefined ||
    ((a.failed.code === 'copy_failed' || a.failed.code === 'hash_mismatch') &&
      a.failed.inPlace !== true);
  let pendingGb = 0;
  for (const { entry, a } of candidates)
    if (a && pendingOf(a)) pendingGb += sizeGbOf(entry.sizeBytes);
  for (const { entry, a } of candidates) {
    if (!a || !copyRelisted(a, nowS)) continue;
    if (a.failed?.code === 'disk') {
      if (!copyEligible(st, entry.sizeBytes, marginGb, pendingGb)) continue;
      pendingGb += sizeGbOf(entry.sizeBytes);
    }
    out.listed.push(entry);
  }
  for (const { entry, a } of candidates) {
    if (a) continue;
    if (copyEligible(st, entry.sizeBytes, marginGb, pendingGb)) {
      out.assign.push(entry);
      pendingGb += sizeGbOf(entry.sizeBytes);
    } else {
      const pending = pendingGb > 0 ? `, ${pendingGb} GiB pending` : '';
      out.notAssigned.push({
        buildId: entry.buildId,
        line:
          `copy not assigned: build ${entry.buildId} to host ${host}: ${st.limits.diskFreeGb} GiB free${pending}, ` +
          `${sizeGbOf(entry.sizeBytes)} GiB build, floor ${st.limits.diskFloorGb} + margin ${marginGb}`,
      });
    }
  }
  return out;
}

/**
 * `unpublish`, to the builder: a retired, host-managed build with a dist copy, held by no host in
 * `holders` (every host's last inventory, stale ones included), with no registered build of the
 * same build id (a rebuild of the same bytes, whose copies the dist copy still serves), and copied
 * by no assigned host (`copies`) for which `copying` says it may be (its inventory's `copying`, a
 * retry of a failed copy included), so the dist copy is not deleted under a running copy. An
 * assignment that ended `incompatible` is never listed again, so it copies nothing and waits for
 * nothing.
 */
export function unpublishFor(
  docs: readonly TemplateDoc[],
  host: string,
  holders: Iterable<Record<string, string>>,
  copying: (host: string, buildId: string) => boolean = () => false,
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
        !held.has(b.buildId) &&
        !Object.entries(b.copies ?? {}).some(
          ([h, a]) => a.failed?.code !== 'incompatible' && copying(h, b.buildId),
        )
      )
        out.set(`${b.buildId} ${b.dist.snapshot}`, {
          buildId: b.buildId,
          snapshot: b.dist.snapshot,
        });
  return [...out.values()];
}
