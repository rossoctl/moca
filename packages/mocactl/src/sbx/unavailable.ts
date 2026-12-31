import type { SbxReadinessReason } from './api.js';

/** Why an `unavailable` build waits, by its readinessReason (template lifecycle spec §6.2). */
export const UNAVAILABLE: Record<SbxReadinessReason, string> = {
  not_held: 'unavailable: no host that reports holds its snapshot',
  no_slot: 'unavailable: every host holding it is at its active limit',
  memory: 'unavailable: no host holding it has the memory for its worker now',
  memfile_mismatch:
    "unavailable: every host holding it reports its memory file missing or not the guest's size (rebuild it)",
  holders_draining:
    'unavailable: every host holding it is draining for maintenance; it starts once an operator undrains one',
  not_installed: 'unavailable: its worker is not installed on its host (an operator installs it)',
  start_failed:
    'unavailable: its worker failed to start on its host (an operator must look at the host)',
  install_failed: 'unavailable: installing its worker failed; the host tries again every 5 minutes',
  preempted:
    'unavailable: stopped to make room for a system-wide template; it starts again when there is room',
  host_unavailable:
    'unavailable: its host is lost or being drained; it moves to another host once that is safe',
};

/**
 * A wait's why, from a refusal's `reason` (a readinessReason): the sentence `activate --wait` says,
 * without its `unavailable: `, or '' for a reason it does not know.
 */
export function whyUnavailable(reason: string | undefined): string {
  const s = reason !== undefined ? UNAVAILABLE[reason as SbxReadinessReason] : undefined;
  return s ? s.replace(/^unavailable: /, '') : '';
}

/**
 * Why no other host can take a build over, in words: `503 host_unavailable`'s `stuck` and a build's
 * `takeoverStuck` (host failover §6.4), and `drain_overdue`, a drained build whose move is past its
 * due time (plan 4c D7).
 */
export const STUCK: Record<string, string> = {
  no_failover_target: 'no other host holds a verified copy',
  no_report: 'no host has reported its fence terms',
  incomplete: "a host's fence report is incomplete",
  blocklist_off: "a host reports CephFS's blocklist on session timeout off",
  fsync_not_below_timeout: "a host's fsync bound is not below its CephFS session timeout",
  relay_too_old:
    "the build's record shows no live write from a relay at this release since it was written (most likely an un-upgraded relay: upgrade it first)",
  target_shared_root_not_ok:
    'every other host holding a verified copy reports its shared root not ok (stale, unreachable, recovering or unknown)',
  drain_overdue:
    'its host is being drained, but has not released it by the time its move was due (an operator must look at the host)',
  migration_overdue:
    "its worker's migration is past its due time (its host's agent may still be moving files, or failing to: see mocactl sbx admin migrations)",
};

/**
 * Why a draining host keeps a build running instead of releasing it (plan 4c D3, the hold reasons
 * of the drain list and of `409 release_refused`), in words, for the operator view. A drain never
 * stops a build it cannot move.
 */
export const DRAIN_HOLD: Record<string, string> = {
  failover_off: 'crash takeover is off (SH_FAILOVER): nothing can move',
  worker_tokens_off: "worker tokens are off: no owner epoch fences the old host's attach",
  static_worker:
    'its worker is not the one its handle names (registered on a static token): no epoch fences it',
  relay_unchecked:
    'no relay at this release has epoch-checked an attach of it since its record was made or moved (its next attach checks it)',
  drain_failed:
    "the host's agent reported its drain failed: it runs on; set the drain again to retry",
  not_shared: 'the host has no shared workspace root: its builds cannot move',
  agent_too_old: "the host's agent cannot drain (upgrade the host bundle)",
  shared_root_not_ok: 'the host reports its own shared root not ok',
  no_failover_target: STUCK.no_failover_target!,
  target_shared_root_not_ok: STUCK.target_shared_root_not_ok!,
  worker_shared: 'another build shares its worker and cannot move with it',
  no_common_target: 'the builds sharing its worker have no move target in common',
};

/** `2027-01-15T08:10:00Z`: an epoch-seconds time, to the second. */
/**
 * How long past a crash takeover's `until` it is still landing, s, not overdue: the move lands at
 * the sweep after it (up to 15 s), the new host starts the worker at its next wanted pass (up to
 * 15 s), then the worker attaches. Inside it the waits ask every 5 s (exec.ts retryWaitMs).
 */
export const TAKEOVER_DUE_WINDOW_S = 60;

const isoS = (s: number): string => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * A build waiting on its host (`503 host_unavailable`'s `until`, `stuck`, `draining` and `migrating`, or a
 * build's `takeoverAt`, `takeoverStuck` and `takeoverDraining`), in words, `subject` naming the
 * host ("the sandbox's host", "its host"):
 * - migrated (plan 5 D8, D10): its worker is being migrated, or moved back, or is a migration's
 *   target (`template`, when the caller knows it, is named), and serves again by `until` (overdue
 *   past it, or once the server says `migration_overdue`);
 * - drained for maintenance (plan 4c D7): the move is due by `until`, and overdue past it or once
 *   the server says `drain_overdue`. Never "taken over": the build moves, its host is not lost;
 * - lost (host failover §6.4): another host is due to take it over at `until`, is taking it over
 *   for TAKEOVER_DUE_WINDOW_S after it (the move lands at the sweep's next tick, then the worker
 *   starts), and that is overdue past the window;
 * - stuck: why no other host can take it over (STUCK; a reason not known here is named as sent).
 */
export function takeoverText(
  t: {
    until?: number | undefined;
    stuck?: string | undefined;
    draining?: boolean | undefined;
    migrating?: boolean | undefined;
  },
  nowMs: number,
  subject: string,
  template?: string,
): string {
  // Migrated (plan 5 D8, D10): its worker, not its host, is away, and comes back by `until`. With
  // the template known (a create, an activation), named, and the target's side said too: an undo
  // drains the replica, and a create on an open migration's target waits for it.
  if (t.migrating) {
    const head =
      template !== undefined
        ? `template ${template}'s worker is being migrated (or moved back), or a migration is moving sandboxes onto it`
        : `${subject.replace(/host$/, 'worker')} is being migrated (or moved back)`;
    if (t.until === undefined) return head;
    return t.stuck === 'migration_overdue' || t.until * 1000 <= nowMs
      ? `${head}; it was due to serve again by ${isoS(t.until)}, and is overdue (its host's agent may still be moving files)`
      : `${head}; it serves again by ${isoS(t.until)}`;
  }
  if (t.draining) {
    const head = `${subject} is being drained for maintenance`;
    if (t.until === undefined) return head;
    return t.stuck === 'drain_overdue' || t.until * 1000 <= nowMs
      ? `${head}; its move, due at ${isoS(t.until)}, is overdue`
      : `${head}; it moves to another host by ${isoS(t.until)}`;
  }
  const head = `${subject} is unavailable`;
  if (t.until !== undefined)
    return t.until * 1000 > nowMs
      ? `${head}; another host is due to take it over at ${isoS(t.until)}`
      : nowMs - t.until * 1000 < TAKEOVER_DUE_WINDOW_S * 1000
        ? `${head}; another host is taking it over now (due at ${isoS(t.until)})`
        : `${head}; its takeover by another host, due at ${isoS(t.until)}, is overdue`;
  if (t.stuck === undefined) return head;
  return `${head}, and no other host can take it over yet: ${STUCK[t.stuck] ?? t.stuck}`;
}
