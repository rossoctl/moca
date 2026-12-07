import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRelay } from '../src/relay.js';
import type { SandboxRecord, RecordStore } from '@moca/harness';
import { conditions } from './helpers/conditions.js';

/**
 * Defect A (#423, Task 16b): a presence put that failed once -- Redis not yet reachable when the
 * sandbox attached -- was dropped for good, so the attached sandbox never appeared in
 * sh:sandbox:records and no turn could lease it. These pin the retry: bounded exponential backoff,
 * for exactly as long as the SAME session stays attached, and never a put after teardown's remove.
 */

/** A store whose put fails `failures` times (Infinity: always), then lands. */
function flakyRecords(failures: number) {
  const map = new Map<string, SandboxRecord>();
  let calls = 0;
  const store: RecordStore = {
    put: vi.fn(async (r: SandboxRecord) => {
      calls += 1;
      if (calls <= failures) {
        // The shape RedisRecordStore rejects with: already redacted (Task 3).
        throw new Error('redis at redis://***@redis:6379 unreachable after 11 attempts');
      }
      map.set(r.sandboxId, r);
    }),
    remove: vi.fn(async (id: string) => void map.delete(id)),
    list: async () => [...map.values()],
  };
  return { store, map };
}

/**
 * Injected timers: nothing runs until the test fires it, and every requested delay is recorded.
 * A retry is armed when a put rejects, a microtask after the attempt: `armed` waits for that.
 */
function manualTimers() {
  let next = 0;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const delays: number[] = [];
  const seen = conditions();
  const timers = {
    setTimeout: (fn: () => void, ms: number) => {
      next += 1;
      pending.set(next, { fn, ms });
      delays.push(ms);
      seen.changed();
      return next;
    },
    clearTimeout: (h: unknown) => void pending.delete(h as number),
  };
  /** Resolves once `n` retries in all have been armed. */
  const armed = (n: number) => seen.until(() => delays.length >= n);
  /** Fire the single pending timer (there is never more than one per session). */
  const fire = () => {
    const [h, t] = [...pending][0]!;
    pending.delete(h);
    t.fn();
  };
  return { timers, pending, delays, fire, armed };
}

/** Fake bidi Attach stream, as in relay-attach.test.ts. */
function fakeAttach() {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: (k: string) => string[] };
    write: (f: unknown) => void;
    end: () => void;
    emitData: (f: unknown) => void;
  };
  s.metadata = { get: (k) => (k === 'authorization' ? ['Bearer good'] : []) };
  s.write = () => undefined;
  s.end = () => s.emit('end');
  s.emitData = (f) => s.emit('data', f);
  return s;
}

const hello = (sandboxId: string) => ({
  hello: { sandboxId, labels: {}, capabilities: [], capacityMax: 1 },
});

let errorLog: ReturnType<typeof vi.spyOn>;
let infoLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  infoLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  errorLog.mockRestore();
  infoLog.mockRestore();
});

describe('relay presence put retry (#423 Task 16b, defect A)', () => {
  it('retries a rejected put with exponential backoff until it lands, exactly once', async () => {
    const { store, map } = flakyRecords(2);
    const t = manualTimers();
    const landed = new Promise<void>((r) =>
      infoLog.mockImplementation((line: unknown) => {
        if (String(line).includes('landed after')) r();
      }),
    );
    const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));

    await t.armed(1);
    expect(t.pending.size).toBe(1);
    t.fire();
    await t.armed(2);
    expect(t.pending.size).toBe(1);
    expect(store.put).toHaveBeenCalledTimes(2);
    t.fire();
    expect(map.get('sbx-1')).toBeTruthy();

    expect(store.put).toHaveBeenCalledTimes(3);
    expect(t.delays).toEqual([250, 500]);
    expect(t.pending.size).toBe(0); // landed: nothing more is scheduled
    // One line per failed attempt, and only the (already redacted) message.
    expect(errorLog).toHaveBeenCalledTimes(2);
    for (const call of errorLog.mock.calls) {
      expect(call).toHaveLength(1);
      expect(String(call[0])).not.toContain('\n');
      expect(String(call[0])).toContain('sbx-1');
    }
    // The recovery line follows the put's settlement, a tick after the write itself.
    await landed;
    expect(infoLog).toHaveBeenCalledWith('presence put for sbx-1 landed after 2 failed attempt(s)');
  });

  it('stops retrying at teardown, and never puts after the remove', async () => {
    const { store, map } = flakyRecords(Infinity);
    const t = manualTimers();
    const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    await t.armed(1);
    // Hold the pending retry, so it can be run even if the relay forgot to cancel it.
    const stale = [...t.pending.values()][0]!.fn;

    s.end();
    expect(store.remove).toHaveBeenCalledTimes(1);
    expect(t.pending.size).toBe(0); // teardown cancelled the retry

    stale(); // and a retry that fires anyway is a no-op: identity guard
    await new Promise((r) => setImmediate(r));
    expect(store.put).toHaveBeenCalledTimes(1);
    const removeOrder = vi.mocked(store.remove).mock.invocationCallOrder[0]!;
    for (const order of vi.mocked(store.put).mock.invocationCallOrder) {
      expect(order).toBeLessThan(removeOrder);
    }
    expect(map.size).toBe(0);
  });

  it('a stale retry does not write for a new session that reattached under the same id', async () => {
    const { store } = flakyRecords(1);
    const t = manualTimers();
    const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
    const s1 = fakeAttach();
    relay.onAttach(s1 as never);
    s1.emitData(hello('sbx-1'));
    await t.armed(1);
    const stale = [...t.pending.values()][0]!.fn;
    s1.end();
    expect(store.remove).toHaveBeenCalledTimes(1);

    // The worker reconnects: a NEW session for the same sandboxId, whose own put lands.
    const s2 = fakeAttach();
    relay.onAttach(s2 as never);
    s2.emitData(hello('sbx-1'));
    expect(store.put).toHaveBeenCalledTimes(2);

    stale(); // the first session's retry: the session map holds a different object now
    await new Promise((r) => setImmediate(r));
    expect(store.put).toHaveBeenCalledTimes(2);
    s2.end();
  });

  it.each(['rejects', 'resolves'] as const)(
    'a put in flight when teardown runs, then %s: no further put and no timer left (#433)',
    async (outcome) => {
      // The other teardown tests catch the retry WAITING on a timer; this one catches the attempt
      // itself still out at Redis. Its settlement must not schedule a retry for a gone session.
      const settle: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
      const store: RecordStore = {
        put: vi.fn(() => new Promise<void>((resolve, reject) => settle.push({ resolve, reject }))),
        remove: vi.fn(async () => undefined),
        list: async () => [],
      };
      const t = manualTimers();
      const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
      const s = fakeAttach();
      relay.onAttach(s as never);
      s.emitData(hello('sbx-1'));
      expect(store.put).toHaveBeenCalledTimes(1);

      s.end();
      expect(store.remove).toHaveBeenCalledTimes(1);

      if (outcome === 'rejects') settle[0]!.reject(new Error('redis unreachable'));
      else settle[0]!.resolve();
      await new Promise((r) => setImmediate(r));

      expect(store.put).toHaveBeenCalledTimes(1);
      expect(t.delays).toEqual([]); // nothing was ever scheduled ...
      expect(t.pending.size).toBe(0); // ... so nothing is left to fire
      expect(errorLog).not.toHaveBeenCalled(); // and no failure is reported for a gone session
      expect(infoLog).not.toHaveBeenCalled();
    },
  );

  it('a second teardown from the old stream (end, then error) leaves a same-id reattach alone (#434)', async () => {
    // teardown is registered for both 'end' and 'error', and a gRPC stream can emit both. If the
    // worker reattached in between, the old stream's second teardown found the NEW session under the
    // same id: it cancelled that session's presence retry, failed its execs, evicted it from the
    // session map and removed its record.
    const { store, map } = flakyRecords(2);
    const t = manualTimers();
    const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
    const s1 = fakeAttach();
    relay.onAttach(s1 as never);
    s1.emitData(hello('sbx-1'));
    await t.armed(1);
    s1.emit('end');
    expect(store.remove).toHaveBeenCalledTimes(1);

    // The worker reattaches; its first put fails too, so it has a retry pending.
    const s2 = fakeAttach();
    relay.onAttach(s2 as never);
    s2.emitData(hello('sbx-1'));
    await t.armed(2);
    expect(t.pending.size).toBe(1);

    s1.emit('error', new Error('stream reset')); // the old stream's late second event
    await new Promise((r) => setImmediate(r));
    expect(relay.parked()).toEqual(['sbx-1']);
    expect(store.remove).toHaveBeenCalledTimes(1);
    expect(t.pending.size).toBe(1); // the new session's retry survives

    t.fire();
    expect(map.has('sbx-1')).toBe(true);
    s2.end();
  });

  it('a store that keeps rejecting never throws unhandled; the loop backs off to 10 s until teardown', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { store } = flakyRecords(Infinity);
      const t = manualTimers();
      const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
      const s = fakeAttach();
      relay.onAttach(s as never);
      s.emitData(hello('sbx-1'));

      for (let i = 1; i <= 10; i += 1) {
        await t.armed(i);
        expect(t.pending.size).toBe(1);
        expect(store.put).toHaveBeenCalledTimes(i);
        t.fire();
      }
      await t.armed(11);
      expect(t.pending.size).toBe(1);
      expect(store.put).toHaveBeenCalledTimes(11);
      expect(t.delays).toEqual([
        250, 500, 1000, 2000, 4000, 8000, 10000, 10000, 10000, 10000, 10000,
      ]);

      s.end();
      expect(store.remove).toHaveBeenCalledTimes(1);
      expect(t.pending.size).toBe(0);
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('relay presence refresh (#1105)', () => {
  it('re-writes a landed record on the refresh interval, so a Redis that lost it gets it back', async () => {
    const { store, map } = flakyRecords(0);
    const t = manualTimers();
    const relay = createRelay({
      records: store,
      validateToken: () => true,
      timers: t.timers,
      presenceRefreshMs: 30_000, // timing: injected timers
      random: () => 0,
    });
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    await t.armed(1);
    expect(map.has('sbx-1')).toBe(true);
    expect(t.delays).toEqual([30_000]);

    map.clear(); // Redis restarted empty under the running relay
    t.fire();
    await t.armed(2);
    expect(map.get('sbx-1')).toEqual(expect.objectContaining({ sandboxId: 'sbx-1' }));
    expect(store.put).toHaveBeenCalledTimes(2);
    expect(t.pending.size).toBe(1); // and the next refresh is armed

    s.end();
    expect(t.pending.size).toBe(0); // teardown cancels it
    expect(map.size).toBe(0);
  });

  it('a refresh that fails backs off from the base, then returns to the refresh interval', async () => {
    let fail = false;
    const map = new Map<string, SandboxRecord>();
    const store: RecordStore = {
      put: vi.fn(async (r: SandboxRecord) => {
        if (fail) throw new Error('redis unreachable');
        map.set(r.sandboxId, r);
      }),
      remove: vi.fn(async (id: string) => void map.delete(id)),
      list: async () => [...map.values()],
    };
    const t = manualTimers();
    const relay = createRelay({
      records: store,
      validateToken: () => true,
      timers: t.timers,
      presenceRefreshMs: 30_000, // timing: injected timers
      random: () => 0,
    });
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    await t.armed(1);

    fail = true;
    map.clear();
    t.fire(); // refresh fails
    await t.armed(2);
    t.fire(); // retry fails
    await t.armed(3);
    fail = false;
    t.fire(); // retry lands
    await t.armed(4);
    expect(map.has('sbx-1')).toBe(true);
    expect(t.delays).toEqual([30_000, 250, 500, 30_000]);

    // A second failure after recovery starts from the base again.
    fail = true;
    t.fire();
    await t.armed(5);
    expect(t.delays.at(-1)).toBe(250);
    s.end();
    expect(t.pending.size).toBe(0);
  });

  it('each session takes its interval once, up to a tenth below the base, never above', async () => {
    const { store } = flakyRecords(0);
    const t = manualTimers();
    const draws = [0.5, 0.999];
    const relay = createRelay({
      records: store,
      validateToken: () => true,
      timers: t.timers,
      presenceRefreshMs: 30_000, // timing: injected timers
      random: () => draws.shift() ?? 0,
    });
    const s1 = fakeAttach();
    const s2 = fakeAttach();
    relay.onAttach(s1 as never);
    relay.onAttach(s2 as never);
    s1.emitData(hello('sbx-1'));
    s2.emitData(hello('sbx-2'));
    await t.armed(2);
    expect(t.delays).toEqual([28_500, 27_003]);

    t.fire(); // sbx-1's refresh keeps its own interval: no new draw
    await t.armed(3);
    expect(t.delays.at(-1)).toBe(28_500);
    s1.end();
    s2.end();
  });

  it.each([0, -1, 1.5, 2 ** 31, Number.NaN])(
    'refuses presenceRefreshMs %s, which would put on every turn',
    (ms) => {
      const { store } = flakyRecords(0);
      expect(() =>
        createRelay({ records: store, validateToken: () => true, presenceRefreshMs: ms }),
      ).toThrow(RangeError);
    },
  );

  it('without presenceRefreshMs a landed record is written once and nothing stays armed', async () => {
    const { store } = flakyRecords(0);
    const t = manualTimers();
    const relay = createRelay({ records: store, validateToken: () => true, timers: t.timers });
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    await new Promise((r) => setImmediate(r));
    expect(store.put).toHaveBeenCalledTimes(1);
    expect(t.pending.size).toBe(0);
    s.end();
  });
});
