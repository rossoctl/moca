import { onTestFailed, onTestFinished } from 'vitest';

/**
 * Resolves once `check` holds: it returns anything but `false` without throwing, so it takes a
 * boolean condition or an assertion (`() => expect(x).toBe(1)`, which returns its Assertion) alike,
 * sync or async. So a check must return a boolean or assert: a stray value, such as
 * `arr.find(...)` or a block body with no `return`, holds at once. It rechecks after each event-loop
 * turn, or once an async check settles, for its first checks, then paces them, so a long wait does
 * not take the CPU from the tests running beside it. A wait that never holds fails at the test's
 * timeout, which then prints where it was, the last failure and `lastFrame` (a rendered view, say).
 * Not for use while `setImmediate` or `setTimeout` is faked (a bare `vi.useFakeTimers()` fakes
 * both); faking only `setInterval` is fine.
 */
export async function until(
  check: () => unknown,
  lastFrame?: () => string | undefined,
): Promise<void> {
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
    const frame = lastFrame?.();
    console.error(
      at.stack +
        (last === undefined ? '' : `\nlast failure: ${String(last)}`) +
        (frame === undefined ? '' : `\n--- last frame ---\n${frame}\n------------------`),
    );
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
