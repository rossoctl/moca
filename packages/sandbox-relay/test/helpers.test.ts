import { afterEach, describe, expect, it } from 'vitest';
import { conditions } from './helpers/conditions.js';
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

describe('conditions', () => {
  it('untilLength resolves at exactly n, and fails when the items pass n in one step', async () => {
    const c = conditions();
    const items: number[] = [];
    const exact = c.untilLength(items, 1);
    items.push(1);
    c.changed();
    await exact;
    const over = c.untilLength(items, 2);
    items.push(2, 3);
    c.changed();
    await expect(over).rejects.toThrow(/length/);
  });
});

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
