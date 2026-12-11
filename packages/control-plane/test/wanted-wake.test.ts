import { describe, expect, it } from 'vitest';
import { WantedWake } from '../src/wanted-wake.js';

// An hour: none of these waits is meant to run out (the wake or the abort ends each).
const NEVER_MS = 3_600_000;

describe('WantedWake (#1281)', () => {
  it('ends every wait on fire, and forgets them', async () => {
    const w = new WantedWake();
    const a = w.wait(NEVER_MS);
    const b = w.wait(NEVER_MS);
    expect(w.waiting).toBe(2);
    w.fire();
    await Promise.all([a, b]);
    expect(w.waiting).toBe(0);
  });

  it('ends a wait when its signal aborts, and leaves the others waiting', async () => {
    const w = new WantedWake();
    const gone = new AbortController();
    const a = w.wait(NEVER_MS, gone.signal);
    const b = w.wait(NEVER_MS);
    gone.abort();
    await a;
    expect(w.waiting).toBe(1);
    w.fire();
    await b;
    expect(w.waiting).toBe(0);
  });

  it('does not wait on an aborted signal', async () => {
    const w = new WantedWake();
    const gone = new AbortController();
    gone.abort();
    await w.wait(NEVER_MS, gone.signal);
    expect(w.waiting).toBe(0);
  });

  it('a fire with nobody waiting is a no-op, and a later wait waits for the next', async () => {
    const w = new WantedWake();
    w.fire();
    const a = w.wait(NEVER_MS);
    expect(w.waiting).toBe(1);
    w.fire();
    await a;
  });
});
