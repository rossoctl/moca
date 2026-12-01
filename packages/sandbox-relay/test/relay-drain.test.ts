import { status } from '@grpc/grpc-js';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createRelay, type DetachMarks, type RelayTimers } from '../src/relay.js';
import type { RecordStore, SandboxRecord } from '@moca/harness';

// #453: a graceful relay stop must run every parked session's teardown -- remove its presence
// record and write its detach mark, both awaited -- so turns in the restart gap see an absent affine
// sandbox (503, pending) instead of leasing a stale record and failing inside the turn.

function fakeAttach() {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: (k: string) => string[] };
    write: (f: unknown) => void;
    end: ReturnType<typeof vi.fn>;
    emitData: (f: unknown) => void;
  };
  s.metadata = { get: (k) => (k === 'authorization' ? ['Bearer t'] : []) };
  s.write = () => {};
  s.end = vi.fn(() => s.emit('end'));
  s.emitData = (f) => s.emit('data', f);
  return s;
}

const hello = (sandboxId: string) => ({
  hello: {
    sandboxId,
    labels: {},
    capabilities: [],
    image: '',
    arch: 'amd64',
    capacityMax: 1,
    trust: 'trusted',
  },
});

/** `hold`: each remove and mark lands only when the test runs its entry in `held`. */
function harness(hold = false) {
  const calls: string[] = [];
  const held: Array<() => void> = [];
  const later = (s: string) =>
    new Promise<void>((r) => {
      const land = () => {
        calls.push(s);
        r();
      };
      if (hold) held.push(land);
      else land();
    });
  const records: RecordStore = {
    put: vi.fn(async (r: SandboxRecord) => void calls.push(`put:${r.sandboxId}`)),
    remove: vi.fn((id: string) => later(`remove:${id}`)),
    list: async () => [],
  };
  const detach: DetachMarks = {
    mark: vi.fn((id: string) => later(`mark:${id}`)),
    clear: vi.fn(async (id: string) => void calls.push(`clear:${id}`)),
  };
  return { calls, records, detach, held };
}

/** Timers the test fires by hand, so the drain's exec grace never waits in real time. */
function fakeTimers() {
  const pending: Array<{ fn: () => void; ms: number; cancelled?: boolean }> = [];
  const timers: RelayTimers = {
    setTimeout: (fn, ms) => {
      const t = { fn, ms };
      pending.push(t);
      return t;
    },
    clearTimeout: (h) => void ((h as { cancelled?: boolean }).cancelled = true),
  };
  return { timers, pending };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('relay drain (#453)', () => {
  it('removes every record and writes every mark BEFORE it resolves, then ends the streams', async () => {
    const { calls, records, detach, held } = harness(true);
    const relay = createRelay({ records, detach, validateToken: () => true });
    const a = fakeAttach();
    const b = fakeAttach();
    relay.onAttach(a as never);
    relay.onAttach(b as never);
    a.emitData(hello('sbx-a'));
    b.emitData(hello('sbx-b'));
    expect(records.put).toHaveBeenCalledTimes(2);

    let drained = false;
    const drain = relay.drain().then(() => void (drained = true));
    // Every remove and mark is issued at once; the drain waits for them all to land.
    expect(held).toHaveLength(4);
    for (const land of held) {
      await new Promise((r) => setImmediate(r));
      expect(drained).toBe(false);
      land();
    }
    await drain;

    expect(calls).toEqual(
      expect.arrayContaining(['remove:sbx-a', 'mark:sbx-a', 'remove:sbx-b', 'mark:sbx-b']),
    );
    expect(calls.indexOf('remove:sbx-a')).toBeLessThan(calls.indexOf('mark:sbx-a'));
    expect(calls.indexOf('remove:sbx-b')).toBeLessThan(calls.indexOf('mark:sbx-b'));
    expect(a.end).toHaveBeenCalled();
    expect(b.end).toHaveBeenCalled();
    expect(relay.parked()).toEqual([]);
    // The 'end' each stream emits re-enters teardown; the identity guard keeps it to one remove.
    expect(records.remove).toHaveBeenCalledTimes(2);
    expect(detach.mark).toHaveBeenCalledTimes(2);
  });

  it('fails in-flight execs instead of leaving them parked', async () => {
    const { records } = harness();
    const relay = createRelay({ records, validateToken: () => true });
    const a = fakeAttach();
    relay.onAttach(a as never);
    a.emitData(hello('sbx-x'));
    const it = relay.routeExec('sbx-x', { reqId: 7 } as never)[Symbol.asyncIterator]();
    const first = it.next();
    // No grace: the teardown is what this test is about.
    await relay.drain(0);
    const ev = await first;
    expect(ev.value?.error?.message).toBe('worker disconnected');
  });

  it('refuses a Hello once draining, so no record is written after the drain removed them', async () => {
    const { records } = harness();
    const relay = createRelay({ records, validateToken: () => true });
    await relay.drain();
    const late = fakeAttach();
    relay.onAttach(late as never);
    late.emitData(hello('sbx-late'));
    expect(late.end).toHaveBeenCalled();
    expect(records.put).not.toHaveBeenCalled();
    expect(relay.parked()).toEqual([]);
  });

  it('ends an attach stream that never sent a Hello, so a server stop is not held open by it', async () => {
    const { records } = harness();
    const relay = createRelay({ records, validateToken: () => true });
    const silent = fakeAttach();
    relay.onAttach(silent as never);
    await relay.drain();
    expect(silent.end).toHaveBeenCalled();
    expect(records.remove).not.toHaveBeenCalled();
  });

  it('does not end a stream that already closed', async () => {
    const { records } = harness();
    const relay = createRelay({ records, validateToken: () => true });
    const gone = fakeAttach();
    relay.onAttach(gone as never);
    gone.emit('end');
    gone.end.mockClear();
    await relay.drain();
    expect(gone.end).not.toHaveBeenCalled();
  });

  // #1066 step 3: the teardown fails an Exec in flight with `worker disconnected`, and a client
  // rightly does not retry a command that may already have run -- so the drain gives the ones in
  // flight its grace to answer, and refuses new ones for as long as it waits.
  it('waits for an exec in flight and lets it answer before the teardown', async () => {
    const { records } = harness();
    const { timers, pending } = fakeTimers();
    const relay = createRelay({ records, validateToken: () => true, timers });
    const a = fakeAttach();
    relay.onAttach(a as never);
    a.emitData(hello('sbx-w'));
    const it = relay.routeExec('sbx-w', { reqId: 1 } as never)[Symbol.asyncIterator]();
    const first = it.next();

    let drained = false;
    const drain = relay.drain().then(() => void (drained = true));
    await tick();
    expect(drained).toBe(false);
    expect(pending).toHaveLength(1); // the grace timer, still unfired

    // The worker answers, and the caller reads the terminal event, so the exec is no longer in flight.
    a.emitData({ end: { reqId: 1, exitCode: 0 } });
    expect((await first).value?.end?.exitCode).toBe(0);
    expect((await it.next()).done).toBe(true);

    await drain;
    expect(pending[0]!.cancelled).toBe(true); // nothing left to wait for; the grace timer went
    expect(a.end).toHaveBeenCalled();
    expect(relay.parked()).toEqual([]);
  });

  it('gives up at the grace and fails what is still in flight', async () => {
    const { records } = harness();
    const { timers, pending } = fakeTimers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const relay = createRelay({ records, validateToken: () => true, timers });
    const a = fakeAttach();
    relay.onAttach(a as never);
    a.emitData(hello('sbx-s'));
    const it = relay.routeExec('sbx-s', { reqId: 3 } as never)[Symbol.asyncIterator]();
    const first = it.next();

    let drained = false;
    const drain = relay.drain().then(() => void (drained = true));
    await tick();
    expect(drained).toBe(false);
    pending[0]!.fn(); // the grace elapses with the worker still silent
    await drain;

    expect((await first).value?.error?.message).toBe('worker disconnected');
    expect(err).toHaveBeenCalledWith(expect.stringContaining('1 exec(s) still in flight'));
    err.mockRestore();
  });

  it('refuses a new exec while draining, before a frame is written', async () => {
    const { records, held } = harness(true);
    const relay = createRelay({ records, validateToken: () => true });
    const a = fakeAttach();
    a.write = vi.fn();
    relay.onAttach(a as never);
    a.emitData(hello('sbx-n'));
    // Held removes, so the drain is still in progress when the exec arrives.
    const drain = relay.drain(0);
    await tick();

    const it = relay.routeExec('sbx-n', { reqId: 4 } as never)[Symbol.asyncIterator]();
    await expect(it.next()).rejects.toMatchObject({ code: status.UNAVAILABLE });
    expect(a.write).not.toHaveBeenCalled();

    for (const land of held) land();
    await drain;
  });

  it('a failing remove is logged and the drain still resolves', async () => {
    const records: RecordStore = {
      put: async () => {},
      remove: async () => {
        throw new Error('redis down');
      },
      list: async () => [],
    };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const relay = createRelay({ records, validateToken: () => true });
    const a = fakeAttach();
    relay.onAttach(a as never);
    a.emitData(hello('sbx-f'));
    await relay.drain();
    expect(err).toHaveBeenCalledWith(
      expect.stringContaining('presence remove failed'),
      expect.anything(),
    );
    err.mockRestore();
  });
});
