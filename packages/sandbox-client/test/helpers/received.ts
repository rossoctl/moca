import { onTestFinished, vi } from 'vitest';
import { ExecEvent } from '../../src/gen/sandbox/v1/sandbox.js';

/** Set while a wait is pending. */
let pending = false;

/**
 * Resolves once the client has decoded `n` more ExecEvents and its Exec has seen them: grpc-js hands
 * a decoded event on at once or on a later tick, which the setImmediate waits out. One at a time: a
 * second spy on `decode` would replace the first and leave it hanging, so a second throws.
 */
export function received(n: number): Promise<void> {
  if (pending) throw new Error('received: one wait at a time');
  pending = true;
  const decode = ExecEvent.decode;
  let got = 0;
  return new Promise<void>((resolve) => {
    const spy = vi.spyOn(ExecEvent, 'decode').mockImplementation((...a) => {
      if (++got === n) {
        restore();
        setImmediate(resolve);
      }
      return decode(...a);
    });
    const restore = () => {
      spy.mockRestore();
      pending = false;
    };
    onTestFinished(restore);
  });
}
