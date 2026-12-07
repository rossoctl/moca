import { describe, expect, it, vi } from 'vitest';
import { nextTurn, until } from '../src/index.js';

describe('until', () => {
  it('waits for a condition that holds later, boolean or assertion, sync or async', async () => {
    let n = 0;
    const bump = async () => {
      for (let i = 0; i < 3; i++) {
        await nextTurn();
        n++;
      }
    };
    const ran = bump();
    await until(() => n >= 1);
    await until(() => expect(n).toBeGreaterThanOrEqual(2));
    await until(async () => n === 3);
    await ran;
    expect(n).toBe(3);
  });

  it('holds on anything but `false`: an assertion returns its Assertion, not `true`', async () => {
    await until(() => true);
    await until(() => undefined);
    await until(() => expect(1).toBe(1));
    let n = 0;
    const later = (async () => {
      for (let i = 0; i < 3; i++) await nextTurn();
      n = 1;
    })();
    await until(() => n === 1); // `false` until the update lands
    await later;
  });

  let polls = 0;
  it.fails(
    'fails at the test timeout, and ends the abandoned test there',
    { timeout: 100 }, // timing: the test timeout is what this test exercises
    async () => {
      await until(() => (polls++, false));
    },
  );

  // Runs after the timed-out test above, whose `polls` it reads: alone, it has nothing to check.
  it('stops checking once its test has timed out', async () => {
    const at = polls;
    for (let i = 0; i < 100; i++) await nextTurn();
    expect(polls).toBe(at);
  });

  // A wait that never holds prints where it was and the frame it was given, once its test fails.
  const printed: unknown[][] = [];
  it.fails(
    'prints the last frame when its test fails',
    { timeout: 100 }, // timing: the test timeout is what this test exercises
    async () => {
      vi.spyOn(console, 'error').mockImplementation((...args) => void printed.push(args));
      await until(
        () => false,
        () => 'the view as drawn',
      );
    },
  );

  // Runs after the test above, whose diagnostic it reads.
  it('the diagnostic names the wait and carries the frame', () => {
    vi.restoreAllMocks();
    const text = printed.flat().join('\n');
    expect(text).toContain('until: still waiting on');
    expect(text).toContain('the view as drawn');
  });
});
