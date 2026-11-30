import { onTestFinished, vi } from 'vitest';
import { ExecEvent } from '../../src/gen/sandbox/v1/sandbox.js';

/**
 * Resolves once the client has decoded `n` more ExecEvents and its Exec has seen them: grpc-js hands
 * a decoded event on at once or on a later tick, which the setImmediate waits out. One at a time: a
 * second spy on `decode` replaces the first.
 */
export function received(n: number): Promise<void> {
  const decode = ExecEvent.decode;
  let got = 0;
  return new Promise<void>((resolve) => {
    const spy = vi.spyOn(ExecEvent, 'decode').mockImplementation((...a) => {
      if (++got === n) {
        spy.mockRestore();
        setImmediate(resolve);
      }
      return decode(...a);
    });
    onTestFinished(() => spy.mockRestore());
  });
}
