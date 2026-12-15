import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * #1357: after a pull of some paths, `pull --apply` says the sandbox has other changes still to
 * pull, and it must say so even when listing the applied patch fails. That listing runs inside
 * the pull, so the failure is simulated here, in a file of its own, by mocking it.
 */

const fail = vi.hoisted(() => ({ armed: false }));
vi.mock('../src/sbx/push.js', async (importOriginal) => {
  const push = await importOriginal<typeof import('../src/sbx/push.js')>();
  return {
    ...push,
    patchChanges: async (patch: Buffer) => {
      if (fail.armed) throw new push.PushError('simulated: listing the patch failed');
      return push.patchChanges(patch);
    },
  };
});

const { NEW, cleanupTmp, harness } = await import('./helpers/sbx.js');

afterEach(() => {
  fail.armed = false;
  cleanupTmp();
});

describe('a pull of some paths whose listing fails (#1357)', () => {
  it('still says the sandbox has other changes to pull', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
    writeFileSync(join(ws, 'todo.txt'), 'new\n');
    fail.armed = true;
    expect(await h.run(['pull', '--apply', 'src'])).toBe(0);
    expect(h.err()).toBe(
      "applied the sandbox's changes (listing them failed: simulated: listing the patch " +
        'failed)\nthe sandbox has other changes still to pull; mocactl sbx status lists them',
    );
  });
});
