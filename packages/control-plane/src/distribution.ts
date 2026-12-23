/**
 * Template distribution (host failover spec §5): a build is built and sealed on one host, which
 * publishes the sealed snapshot to the shared filesystem (`$SBX_SHARED/dist/<snapshot>/`), and
 * every other eligible host copies it, checks it against the build's manifest hash and proves it
 * restores (a probe restore) before it reports the build held. The control plane keeps, on the
 * build (template-catalog.ts): `dist`, the published copy as its builder reported it, and
 * `copies`, the hosts it told to copy the build (the copy assignment, its own record, like the
 * claim), each with that host's last failure.
 */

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
