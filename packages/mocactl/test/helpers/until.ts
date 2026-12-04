import { onTestFailed, onTestFinished } from 'vitest';

/**
 * Resolves once `condition` holds, rechecking it after each event-loop turn (renders, timers and
 * I/O land between turns), so it waits on no clock. A wait that never holds fails at the test's
 * timeout, which then prints where it was and `lastFrame`. Not for use under `vi.useFakeTimers()`,
 * which fakes `setImmediate` too.
 *
 * Why this exists instead of a fixed `tick()` before writing a key: a fixed delay can't tell
 * the difference between "the view hasn't mounted yet" (e.g. `SelectList` behind an async
 * `listSessions()` call that's still pending under load) and "mounted, ready for input" — it
 * either under-waits and flakes, or over-waits and is slow. Waiting on observable frame
 * content instead fixes the first problem. It does NOT by itself fix the second: see
 * `inputReady` below, which every condition preceding a `stdin.write(...)` must also include.
 */
export async function until(
  condition: () => boolean,
  lastFrame?: () => string | undefined,
): Promise<void> {
  if (condition()) return;
  let waiting = true;
  const at = new Error(`until: still waiting on ${String(condition)}`);
  onTestFailed(() => {
    if (!waiting) return;
    const frame = lastFrame?.();
    console.error(
      at.stack + (frame === undefined ? '' : `\n--- last frame ---\n${frame}\n------------------`),
    );
  });
  // A test that timed out ends the wait by throwing, so neither this loop nor the rest of the
  // abandoned test runs on into the tests after it.
  let ended = false;
  onTestFinished(() => {
    ended = true;
  });
  while (!ended && !condition()) await new Promise<void>((r) => setImmediate(r));
  if (ended) throw at;
  waiting = false;
}

/** One event-loop turn: what a key's handler, or the promise chain it starts, sets off has run by
 * then. */
export const nextTurn = () => new Promise<void>((r) => setImmediate(r));

/** A rendered Ink tree's input and output, as ink-testing-library's `render` returns them. */
export type Rendered = {
  stdin: { write: (s: string) => void };
  frames: string[];
  lastFrame: () => string | undefined;
};

/** Writes `key` and waits for the frame it draws: the next key is otherwise handled against the
 * state from before this one. Only for a key that changes the view. */
export async function typed(r: Rendered, key: string): Promise<void> {
  const n = r.frames.length;
  r.stdin.write(key);
  await until(() => r.frames.length > n, r.lastFrame);
}
