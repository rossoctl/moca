import { afterEach, describe, expect, it } from 'vitest';
import {
  closeAll,
  manualTimers,
  nextPresence,
  records,
  relay,
  worker,
} from './helpers/sandbox-relay.js';

afterEach(closeAll);

// The transport kit's own fakes: each test that leans on them assumes these.

describe('manualTimers', () => {
  it('fireAll skips a timer an earlier callback cleared in the same pass, as real timers would', () => {
    const t = manualTimers();
    const { setTimeout: arm, clearTimeout: disarm } = t.timers;
    const fired: string[] = [];
    let second: unknown;
    arm(() => {
      fired.push('first');
      disarm(second as never);
    }, 1);
    second = arm(() => fired.push('second'), 1);
    t.fireAll();
    expect(fired).toEqual(['first']);
    expect(t.armed.size).toBe(0);
  });
});

describe('nextPresence', () => {
  it('resolves at the put, or when `unless` settles first', async () => {
    const put = nextPresence('put', 'sbx-helpers');
    await records.put({ sandboxId: 'sbx-helpers' } as never);
    await put;
    let settle!: () => void;
    await Promise.all([
      nextPresence('put', 'sbx-helpers', new Promise<void>((r) => (settle = r))),
      settle(),
    ]);
  });
});

describe('worker', () => {
  it('resolves when the relay refuses its Hello instead of parking it', async () => {
    const r = await relay({}, { validateToken: () => false });
    const w = await worker(r.attach, 'sbx-refused');
    await w.closed;
    expect(w.execs).toEqual([]);
  });
});
