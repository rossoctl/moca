/** Re-checks waiting predicates each time `changed` is called: a wait on events, never on time. */
export function conditions() {
  const waiting: Array<() => boolean> = [];
  return {
    changed: () => {
      for (const check of waiting.splice(0)) if (!check()) waiting.push(check);
    },
    /** Resolves once `pred` holds: now, or at the first `changed` after which it does. */
    until: (pred: () => boolean) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (!pred()) return false;
          resolve();
          return true;
        };
        if (!check()) waiting.push(check);
      }),
  };
}
