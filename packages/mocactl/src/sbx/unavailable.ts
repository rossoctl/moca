import type { SbxReadinessReason } from './api.js';

/** Why an `unavailable` build waits, by its readinessReason (template lifecycle spec §6.2). */
export const UNAVAILABLE: Record<SbxReadinessReason, string> = {
  not_held: 'unavailable: no host that reports holds its snapshot',
  no_slot: 'unavailable: every host holding it is at its active limit',
  memory: 'unavailable: no host holding it has the memory for its worker now',
  memfile_mismatch:
    "unavailable: every host holding it reports its memory file missing or not the guest's size (rebuild it)",
  not_installed: 'unavailable: its worker is not installed on its host (an operator installs it)',
  start_failed:
    'unavailable: its worker failed to start on its host (an operator must look at the host)',
  install_failed: 'unavailable: installing its worker failed; the host tries again every 5 minutes',
  preempted:
    'unavailable: stopped to make room for a system-wide template; it starts again when there is room',
  host_unavailable: 'unavailable: its host is lost; another host takes it over once that is safe',
};

/**
 * A wait's why, from a refusal's `reason` (a readinessReason): the sentence `activate --wait` says,
 * without its `unavailable: `, or '' for a reason it does not know.
 */
export function whyUnavailable(reason: string | undefined): string {
  const s = reason !== undefined ? UNAVAILABLE[reason as SbxReadinessReason] : undefined;
  return s ? s.replace(/^unavailable: /, '') : '';
}
