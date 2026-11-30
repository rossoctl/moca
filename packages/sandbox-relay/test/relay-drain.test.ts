import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createRelay, type DetachMarks } from '../src/relay.js';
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
    await relay.drain();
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
