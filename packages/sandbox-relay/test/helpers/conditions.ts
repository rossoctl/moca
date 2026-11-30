import { expect, onTestFailed } from 'vitest';

/** Re-checks waiting predicates each time `changed` is called: a wait on events, never on time. */
export function conditions() {
  const waiting: Array<() => boolean> = [];
  /** Resolves once `pred` holds: now, or at the first `changed` after which it does. */
  const until = (pred: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (!pred()) return false;
        resolve();
        return true;
      };
      if (check()) return;
      waiting.push(check);
      // A wait that never ends fails at the test timeout; this names the wait and where it was.
      const at = new Error(`still waiting on ${String(pred)}`);
      onTestFailed(() => {
        if (waiting.includes(check)) console.error(at.stack);
      });
    });
  return {
    changed: () => {
      for (const check of waiting.splice(0)) if (!check()) waiting.push(check);
    },
    until,
    /** Resolves once `items` holds `n` or more, and fails unless it holds exactly `n`. */
    untilLength: async (items: readonly unknown[], n: number) => {
      await until(() => items.length >= n);
      expect(items).toHaveLength(n);
    },
  };
}
