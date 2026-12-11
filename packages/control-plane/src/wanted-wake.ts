/**
 * The in-process wake for held wanted reads (#1281): a catalog write (a lease taken or dropped, a
 * build registered, retired or rejected, a promotion) or a host's report fires it, and each held
 * read waiting on it re-reads the wanted state at once instead of at its next slow re-read. One
 * control-plane replica today, so the write and the held read meet in this process; a second
 * replica would need a shared signal (and a shared host registry first).
 */
export class WantedWake {
  private readonly waiters = new Set<() => void>();

  /** Wakes every waiting held read. */
  fire(): void {
    for (const w of [...this.waiters]) w();
  }

  /** How many held reads wait now. */
  get waiting(): number {
    return this.waiters.size;
  }

  /** Resolves on the next fire(), after `ms`, or when `signal` aborts, whichever comes first. */
  wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const settle = () => {
        clearTimeout(timer);
        this.waiters.delete(settle);
        signal?.removeEventListener('abort', settle);
        resolve();
      };
      const timer = setTimeout(settle, ms);
      this.waiters.add(settle);
      signal?.addEventListener('abort', settle, { once: true });
    });
  }
}
