import { nextTurn } from '@moca/test-utils';

/**
 * Resolves once `activity` (a count of the fakes' calls) has not moved for three event-loop turns.
 * The fakes answer each call a turn later (setImmediate), so work running beside a held operation
 * shows up here; once quiet, what is left is waiting on something, not still running.
 */
export async function quiet(activity: () => number): Promise<void> {
  let last = activity();
  for (let still = 0; still < 3;) {
    await nextTurn();
    const n = activity();
    still = n === last ? still + 1 : 0;
    last = n;
  }
}
