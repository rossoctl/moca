import { onTestFailed, onTestFinished } from 'vitest';

/**
 * Resolves once `check`, a condition or an assertion, sync or async, returns anything but `false`
 * without throwing: a stray value (`arr.find(...)`, a body with no `return`) holds at once. Rechecks
 * each event-loop turn, then paced. At the test's timeout it prints where it waited and the last
 * failure. Not while `setImmediate` or `setTimeout` is faked, as a bare `vi.useFakeTimers()` does.
 */
export async function until(check: () => unknown): Promise<void> {
  let last: unknown;
  const holds = async () => {
    try {
      return (await check()) !== false;
    } catch (e) {
      last = e;
      return false;
    }
  };
  if (await holds()) return;
  let waiting = true;
  const at = new Error(`until: still waiting on ${String(check)}`);
  onTestFailed(() => {
    if (!waiting) return;
    console.error(at.stack + (last === undefined ? '' : `\nlast failure: ${String(last)}`));
  });
  // A test that timed out ends the wait by throwing, so neither this loop nor the rest of the
  // abandoned test runs on into the tests after it.
  let ended = false;
  onTestFinished(() => {
    ended = true;
  });
  for (let i = 0; !ended && !(await holds()); i++) {
    if (i < 100) await nextTurn();
    else await new Promise((r) => setTimeout(r, 1)); // timing: paces a long wait, with no deadline
  }
  if (ended) throw at;
  waiting = false;
}

/** One event-loop turn: what a handler, or the promise chain it starts, sets off has run by then. */
export const nextTurn = () => new Promise<void>((r) => setImmediate(r));
