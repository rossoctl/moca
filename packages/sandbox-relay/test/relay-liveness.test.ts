import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { until } from '@moca/test-utils';
import type { BuildOwner, WorkerTokenClaims } from '@moca/control-plane';
import {
  createRelay,
  RELAY_LIVENESS_CAPABILITY,
  RELAY_LIVENESS_MS,
  WELCOME_CAPABILITY,
  type RelayDeps,
  type RelayOwners,
  type RelayTimers,
} from '../src/relay.js';
import type { SandboxRecord, RecordStore } from '@moca/harness';

// fakeRecords, fakeAttach and hello are copied from relay-ownership.test.ts, where they are file-local.
function fakeRecords() {
  const map = new Map<string, SandboxRecord>();
  const store: RecordStore = {
    put: vi.fn(async (r) => void map.set(r.sandboxId, r)),
    remove: vi.fn(async (id) => void map.delete(id)),
    list: async () => [...map.values()],
  };
  return { store, map };
}

/**
 * Fake bidi Attach stream. Worker writes via emitData; relay writes via .write. `quietEnd`: end()
 * only records, as grpc-js's server-side end() does. Setting `writeThrows` makes every later write
 * throw it.
 */
function fakeAttach(token?: string, opts: { quietEnd?: boolean } = {}) {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: (k: string) => string[] };
    write: (f: unknown) => void;
    end: () => void;
    written: unknown[];
    emitData: (f: unknown) => void;
    ended: boolean;
    writeThrows?: Error;
  };
  s.metadata = { get: (k) => (k === 'authorization' && token ? [`Bearer ${token}`] : []) };
  s.written = [];
  s.ended = false;
  s.write = (f) => {
    if (s.writeThrows) throw s.writeThrows;
    s.written.push(f);
  };
  s.end = () => (opts.quietEnd ? (s.ended = true) : s.emit('end'));
  s.on('end', () => (s.ended = true));
  s.emitData = (f) => s.emit('data', f);
  return s;
}

const hello = (sandboxId: string, capabilities: string[]) => ({
  hello: {
    sandboxId,
    labels: { team: 't1' },
    capabilities,
    image: 'img',
    arch: 'amd64',
    capacityMax: 4,
    trust: 'trusted',
  },
});

const BOTH = ['python3', WELCOME_CAPABILITY, RELAY_LIVENESS_CAPABILITY];
const LIVENESS = { liveness: {} };

/**
 * Injected timers: nothing runs until the test fires it. The liveness timers (relay.ts's `liveness`)
 * are kept apart from the rest, every one ever armed in `armed`, in order, cleared or not, and the
 * uncleared ones in `pending`.
 */
function manualTimers() {
  let next = 0;
  const armed: { handle: number; fn: () => void; ms: number }[] = [];
  const pending = new Set<number>();
  const timers: RelayTimers = {
    setTimeout: (fn, ms) => {
      next += 1;
      if (fn.name === 'liveness') {
        armed.push({ handle: next, fn, ms });
        pending.add(next);
      }
      return next;
    },
    clearTimeout: (h) => void pending.delete(h as number),
  };
  /** Fire the single pending liveness timer. */
  const fire = () => {
    expect(pending.size).toBe(1);
    const t = armed.find((a) => pending.has(a.handle))!;
    pending.delete(t.handle);
    t.fn();
  };
  return { timers, armed, pending, fire };
}

function staticRelay(timers: RelayTimers) {
  const { store } = fakeRecords();
  return createRelay({ records: store, validateToken: () => true, timers } as never);
}

afterEach(() => vi.restoreAllMocks());

// The relay accepts a static-token Hello synchronously inside the stream's data event, so the
// welcome and the first timer are asserted as soon as the Hello is emitted.
describe('relay liveness frame', () => {
  it('a capable Hello gets the interval in its welcome and one frame per timer fired', () => {
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', BOTH));
    expect(s.written).toEqual([
      { welcome: { epochChecked: false, livenessIntervalMs: RELAY_LIVENESS_MS } },
    ]);
    expect(RELAY_LIVENESS_MS).toBe(5_000);
    expect(t.armed.map((a) => a.ms)).toEqual([RELAY_LIVENESS_MS]);
    t.fire();
    expect(s.written.slice(1)).toEqual([LIVENESS]);
    t.fire();
    t.fire();
    expect(s.written.slice(1)).toEqual([LIVENESS, LIVENESS, LIVENESS]);
    expect(t.armed.map((a) => a.ms)).toEqual(Array(4).fill(RELAY_LIVENESS_MS));
  });

  it('a Hello with only the welcome capability gets interval 0 and no frame', () => {
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', ['python3', WELCOME_CAPABILITY]));
    expect(relay.parked()).toContain('sbx-1');
    expect(s.written).toEqual([{ welcome: { epochChecked: false, livenessIntervalMs: 0 } }]);
    expect(t.armed).toEqual([]);
  });

  it('a Hello without the welcome capability gets neither', () => {
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', ['python3', RELAY_LIVENESS_CAPABILITY]));
    expect(relay.parked()).toContain('sbx-1');
    expect(s.written).toEqual([]);
    expect(t.armed).toEqual([]);
  });

  it('an unchecked session (no owners) gets frames too', () => {
    // staticRelay has no owners: the session is never epoch-checked.
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', BOTH));
    t.fire();
    expect(s.written).toEqual([
      { welcome: { epochChecked: false, livenessIntervalMs: RELAY_LIVENESS_MS } },
      LIVENESS,
    ]);
  });

  it('after teardown the timer is cancelled and firing the last-armed one writes nothing', () => {
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good', { quietEnd: true });
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', BOTH));
    t.fire();
    const before = s.written.length;
    s.emit('end');
    expect(relay.parked()).not.toContain('sbx-1');
    expect(t.pending.size).toBe(0);
    // As a timer that raced its clear would.
    t.armed.at(-1)!.fn();
    expect(s.written).toHaveLength(before);
    expect(t.armed).toHaveLength(2);
  });

  it('a write that tears the session down re-arms nothing', () => {
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good', { quietEnd: true });
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', BOTH));
    // As a stream whose write runs its own end path before returning.
    const write = s.write;
    s.write = (f) => {
      write(f);
      s.emit('end');
    };
    t.fire();
    expect(relay.parked()).not.toContain('sbx-1');
    expect(t.pending.size).toBe(0);
    expect(t.armed).toHaveLength(1);
  });

  it('a write that throws is logged once and stops the frames', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = manualTimers();
    const relay = staticRelay(t.timers);
    const s = fakeAttach('good', { quietEnd: true });
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', BOTH));
    s.writeThrows = new Error('stream closed');
    t.fire();
    expect(t.pending.size).toBe(0);
    expect(t.armed).toHaveLength(1);
    const lines = errors.mock.calls.filter((c: unknown[]) => String(c[0]).includes('liveness'));
    expect(lines).toHaveLength(1);
    expect(String(lines[0]![0])).toContain('sbx-1');
    // The stream's own error path tears the session down; the frames alone do not.
    expect(relay.parked()).toContain('sbx-1');
  });

  it("a displaced session's timer writes nothing once the higher-epoch attach replaced it", async () => {
    const ID = 'sbx_store1_' + 'a'.repeat(12);
    const BLD = 'sha256:' + '1'.repeat(64);
    const claims = (epoch: number): WorkerTokenClaims => ({
      iss: 'cp',
      aud: 'relay',
      sub: ID,
      host: 'h1',
      bld: BLD,
      epoch,
      iat: 0,
      exp: 0,
      jti: 'j',
    });
    const tokenClaims = [claims(1), claims(2)];
    let rec: BuildOwner = { host: 'h1', epoch: 1 };
    const owners = {
      get: vi.fn(async () => rec),
      live: vi.fn(async () => 'ok' as const),
      clearLive: vi.fn(async () => {}),
    } satisfies RelayOwners;
    const t = manualTimers();
    const deps: RelayDeps = {
      records: fakeRecords().store,
      validateToken: () => false,
      verifyWorker: (tok) => {
        const c = tokenClaims[Number(tok?.slice(3))];
        return c ? { ok: true, claims: c } : { reason: 'bad worker token' };
      },
      // An hour: the refresh is not under test, and manualTimers never fires it.
      presenceRefreshMs: 3_600_000,
      timers: t.timers,
      wallNow: () => 0,
      now: () => 0,
      random: () => 0,
      owners,
    };
    const relay = createRelay(deps);
    const a = fakeAttach('wt-0', { quietEnd: true });
    relay.onAttach(a as never);
    a.emitData(hello(ID, BOTH));
    await until(() => a.written.length > 0);
    expect(a.written).toEqual([
      { welcome: { epochChecked: true, livenessIntervalMs: RELAY_LIVENESS_MS } },
    ]);
    t.fire();
    expect(a.written.slice(1)).toEqual([LIVENESS]);
    const aLast = t.armed.at(-1)!;

    rec = { host: 'h1', epoch: 2 };
    const b = fakeAttach('wt-1');
    relay.onAttach(b as never);
    b.emitData(hello(ID, BOTH));
    await until(() => b.written.length > 0);
    expect(a.ended).toBe(true);
    // A's timer was cancelled by its teardown; only B's is pending.
    expect(t.pending.size).toBe(1);
    expect(t.pending.has(aLast.handle)).toBe(false);
    const aCount = a.written.length;
    // As A's timer would if it raced its clear: B's session is under the id now.
    aLast.fn();
    expect(a.written).toHaveLength(aCount);
    t.fire();
    expect(b.written.slice(1)).toEqual([LIVENESS]);
    expect(a.written).toHaveLength(aCount);
  });
});
