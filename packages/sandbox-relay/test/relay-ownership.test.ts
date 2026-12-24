import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTurn, until } from '@moca/test-utils';
import {
  MemoryBuildOwners,
  relayCurrent,
  type BuildOwner,
  type LiveResult,
  type WorkerTokenClaims,
} from '@moca/control-plane';
import {
  createRelay,
  RELAY_LIVE_LOST_MS,
  type DetachMarks,
  type RelayDeps,
  type RelayOwners,
  type RelayTimers,
} from '../src/relay.js';
import type { SandboxRecord, RecordStore } from '@moca/harness';
import { conditions } from './helpers/conditions.js';

// fakeRecords, fakeAttach and hello are copied from relay-welcome.test.ts, where they are file-local.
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
 * only records, as grpc-js's server-side end() does, rather than emitting 'end' as well.
 * `writeThrows`: every write throws that error.
 */
function fakeAttach(token?: string, opts: { quietEnd?: boolean; writeThrows?: Error } = {}) {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: (k: string) => string[] };
    write: (f: unknown) => void;
    end: () => void;
    written: unknown[];
    emitData: (f: unknown) => void;
    ended: boolean;
  };
  s.metadata = { get: (k) => (k === 'authorization' && token ? [`Bearer ${token}`] : []) };
  s.written = [];
  s.ended = false;
  s.write = (f) => {
    if (opts.writeThrows) throw opts.writeThrows;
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ID = 'sbx_store1_' + 'a'.repeat(12);
const BLD = 'sha256:' + '1'.repeat(64);
const WALL = 1_766_000_000_000;
const WELCOME = 'sbx:welcome-v1';

/** Worker-token claims for ID; `epoch: undefined` drops the claim. */
function claims(over: Partial<WorkerTokenClaims> = {}): WorkerTokenClaims {
  const c: WorkerTokenClaims = {
    iss: 'cp',
    aud: 'relay',
    sub: ID,
    host: 'h1',
    bld: BLD,
    epoch: 2,
    iat: 0,
    exp: 0,
    jti: 'j',
    ...over,
  };
  if ('epoch' in over && over.epoch === undefined) delete c.epoch;
  return c;
}

/**
 * A RelayOwners whose get and live each hand back a promise the test settles: `gets` and `lives`
 * hold one deferred per call, and `called` resolves at each call's arrival.
 */
function fakeOwners() {
  const gets: ReturnType<typeof deferred<BuildOwner | undefined>>[] = [];
  const lives: ReturnType<typeof deferred<LiveResult>>[] = [];
  let getCalled = deferred<void>();
  let liveCalled = deferred<void>();
  const owners = {
    get: vi.fn((_bld: string) => {
      const d = deferred<BuildOwner | undefined>();
      gets.push(d);
      getCalled.resolve();
      return d.promise;
    }),
    live: vi.fn((_bld: string, _host: string, _epoch: number, _atMs: number) => {
      const d = deferred<LiveResult>();
      lives.push(d);
      liveCalled.resolve();
      return d.promise;
    }),
    clearLive: vi.fn(async () => {}),
  } satisfies RelayOwners;
  return {
    owners,
    gets,
    lives,
    /** Resolves once get has been called since the last wait. */
    async getArrives() {
      await getCalled.promise;
      getCalled = deferred<void>();
    },
    async liveArrives() {
      await liveCalled.promise;
      liveCalled = deferred<void>();
    },
  };
}

/**
 * Injected timers, as in relay-presence-retry.test.ts: nothing runs until the test fires it, and
 * every requested delay is recorded. `armed(n)` resolves once `n` timers in all have been set.
 */
function manualTimers() {
  let next = 0;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const delays: number[] = [];
  // The live-lost timer (relay.ts's liveLost), kept apart from presence's: each arm's delay, and
  // the one pending.
  const lost = new Map<number, { fn: () => void; ms: number }>();
  const lostDelays: number[] = [];
  const seen = conditions();
  const timers: RelayTimers = {
    setTimeout: (fn, ms) => {
      next += 1;
      if (fn.name === 'liveLost') {
        lost.set(next, { fn, ms });
        lostDelays.push(ms);
      } else {
        pending.set(next, { fn, ms });
        delays.push(ms);
      }
      seen.changed();
      return next;
    },
    clearTimeout: (h) => {
      pending.delete(h as number);
      lost.delete(h as number);
    },
  };
  /** Fire the pending live-lost timer. */
  const fireLost = () => {
    expect(lost.size).toBe(1);
    const [h, t] = [...lost][0]!;
    lost.delete(h);
    t.fn();
  };
  const armed = (n: number) => seen.until(() => delays.length >= n);
  /** Fire the single pending timer (a checked session arms no expiry, so there is only presence's). */
  const fire = () => {
    expect(pending.size).toBe(1);
    const [h, t] = [...pending][0]!;
    pending.delete(h);
    t.fn();
  };
  return { timers, pending, delays, fire, armed, lost, lostDelays, fireLost };
}

/**
 * A relay with failover on: worker tokens 'wt-<n>' carry tokenClaims[n], 'static' is static.
 * `owners`: false turns failover off; a RelayOwners replaces the fake. `timers` replace the ones
 * that never fire; `wallNow` the fixed WALL.
 */
function setup(
  tokenClaims: WorkerTokenClaims[],
  opts: {
    owners?: false | RelayOwners;
    timers?: RelayTimers;
    wallNow?: () => number;
    now?: () => number;
    records?: RecordStore;
    detach?: DetachMarks;
  } = {},
) {
  const store = opts.records ?? fakeRecords().store;
  const fo = fakeOwners();
  const deps: RelayDeps = {
    records: store,
    ...(opts.detach ? { detach: opts.detach } : {}),
    validateToken: (t) => t === 'static',
    verifyWorker: (t) => {
      const n = t?.startsWith('wt-') ? Number(t.slice(3)) : NaN;
      const c = tokenClaims[n];
      return c ? { ok: true, claims: c } : { reason: 'bad worker token' };
    },
    // An hour, on timers that never fire: the refresh is not under test.
    presenceRefreshMs: 3_600_000,
    timers: opts.timers ?? { setTimeout: () => 0, clearTimeout: () => {} },
    wallNow: opts.wallNow ?? (() => WALL),
    // A clock that stands still unless the test moves it: the live-lost timer's delays are exact.
    now: opts.now ?? (() => 0),
    // No jitter: the refresh is armed at presenceRefreshMs exactly.
    random: () => 0,
    ...(opts.owners === false ? {} : { owners: opts.owners ?? fo.owners }),
  };
  const relay = createRelay(deps);
  return { relay, store, ...fo };
}

/**
 * Sends `s`'s Hello for ID and passes the check against record `rec`, `live` answering ok. With
 * `parks` (the default), the session parks and its first presence attempt's live write is answered
 * ok too; `parks: false` for a Hello refused after the check (a duplicate).
 */
async function checkedPark(
  t: ReturnType<typeof setup>,
  s: ReturnType<typeof fakeAttach>,
  rec: BuildOwner,
  opts: { parks?: boolean } = {},
) {
  const g = t.gets.length;
  const l = t.lives.length;
  t.relay.onAttach(s as never);
  s.emitData(hello(ID, ['python3', WELCOME]));
  await t.getArrives();
  t.gets[g]!.resolve(rec);
  await t.liveArrives();
  t.lives[l]!.resolve('ok');
  if (opts.parks === false) return;
  await t.liveArrives();
  t.lives[l + 1]!.resolve('ok');
}

let errors: ReturnType<typeof vi.spyOn>;
afterEach(() => vi.restoreAllMocks());
function spyErrors() {
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
}

describe('the checked attach (host failover §6.2)', () => {
  it('an owner at an equal or lower epoch is accepted', async () => {
    for (const epoch of [2, 3]) {
      const t = setup([claims({ epoch })]);
      const s = fakeAttach('wt-0');
      t.relay.onAttach(s as never);
      s.emitData(hello(ID, ['python3', WELCOME]));
      await t.getArrives();
      expect(t.owners.get).toHaveBeenCalledWith(BLD);
      // Nothing parks while the check is held.
      expect(t.relay.parked()).toEqual([]);
      t.gets[0]!.resolve({ host: 'h1', epoch: 2 });
      await t.liveArrives();
      expect(t.owners.live).toHaveBeenCalledWith(BLD, 'h1', epoch, WALL);
      expect(t.relay.parked()).toEqual([]);
      t.lives[0]!.resolve('ok');
      await until(() => s.written.length > 0);
      expect(t.relay.parked()).toEqual([ID]);
      expect(s.written).toEqual([{ welcome: { epochChecked: true, livenessIntervalMs: 0 } }]);
      expect(s.ended).toBe(false);
      // The first presence attempt writes the marker again, then puts.
      await t.liveArrives();
      expect(t.owners.live).toHaveBeenCalledTimes(2);
      expect(t.owners.live).toHaveBeenLastCalledWith(BLD, 'h1', epoch, WALL);
      expect(t.store.put).not.toHaveBeenCalled();
      t.lives[1]!.resolve('ok');
      await until(() => vi.mocked(t.store.put).mock.calls.length > 0);
      expect(t.store.put).toHaveBeenCalledTimes(1);
    }
  });

  it('each refusal parks nothing and writes nothing', async () => {
    type Case = {
      reason: string;
      tok?: Partial<WorkerTokenClaims>;
      get?: BuildOwner | undefined | 'reject';
      live?: LiveResult | 'reject';
    };
    const cases: Case[] = [
      { reason: 'worker token has no epoch', tok: { epoch: undefined } },
      { reason: 'ownership record unreadable', get: 'reject' },
      { reason: 'no ownership record for its build', get: undefined },
      { reason: "worker token host is not the build's owner", get: { host: 'h2', epoch: 2 } },
      {
        reason: "worker token epoch is below the ownership record's",
        get: { host: 'h1', epoch: 3 },
      },
      {
        reason: 'ownership record moved during the attach',
        get: { host: 'h1', epoch: 2 },
        live: 'stale',
      },
      {
        reason: 'ownership record moved during the attach',
        get: { host: 'h1', epoch: 2 },
        live: 'missing',
      },
      { reason: 'ownership record unreadable', get: { host: 'h1', epoch: 2 }, live: 'reject' },
    ];
    for (const c of cases) {
      spyErrors();
      const t = setup([claims(c.tok)]);
      const s = fakeAttach('wt-0');
      t.relay.onAttach(s as never);
      s.emitData(hello(ID, ['python3', WELCOME]));
      if ('get' in c) {
        await t.getArrives();
        if (c.get === 'reject') t.gets[0]!.reject(new Error('redis down'));
        else t.gets[0]!.resolve(c.get);
      }
      if ('live' in c) {
        await t.liveArrives();
        if (c.live === 'reject') t.lives[0]!.reject(new Error('redis down'));
        else t.lives[0]!.resolve(c.live!);
      }
      await until(() => s.ended);
      expect(t.relay.parked(), c.reason).toEqual([]);
      expect(t.store.put, c.reason).not.toHaveBeenCalled();
      expect(s.written, c.reason).toEqual([]);
      expect(errors, c.reason).toHaveBeenCalledWith(`attach refused for ${ID}: ${c.reason}`);
      if (!('get' in c)) expect(t.owners.get, c.reason).not.toHaveBeenCalled();
      if (!('live' in c)) expect(t.owners.live, c.reason).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it('a token with no epoch is refused only with failover on', () => {
    const t = setup([claims({ epoch: undefined })], { owners: false });
    const s = fakeAttach('wt-0');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    // Synchronous, as before failover.
    expect(t.relay.parked()).toEqual([ID]);
    expect(s.written).toEqual([{ welcome: { epochChecked: false, livenessIntervalMs: 0 } }]);
  });

  it('a static-token Hello is never checked', () => {
    const t = setup([]);
    const s = fakeAttach('static');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.owners.get).not.toHaveBeenCalled();
    expect(t.owners.live).not.toHaveBeenCalled();
    expect(s.written).toEqual([{ welcome: { epochChecked: false, livenessIntervalMs: 0 } }]);
  });

  it('a stream that ends during the check parks nothing', async () => {
    const t = setup([claims()]);
    const s = fakeAttach('wt-0');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await t.getArrives();
    s.emit('end');
    t.gets[0]!.resolve({ host: 'h1', epoch: 2 });
    await t.liveArrives();
    t.lives[0]!.resolve('ok');
    // Nothing announces a session not parked: the chain the resolve set off has run by now.
    await nextTurn();
    expect(t.relay.parked()).toEqual([]);
    expect(t.store.put).not.toHaveBeenCalled();
    expect(s.written).toEqual([]);
  });

  it('a drain during the check parks nothing', async () => {
    const t = setup([claims()]);
    const s = fakeAttach('wt-0');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await t.getArrives();
    t.gets[0]!.resolve({ host: 'h1', epoch: 2 });
    await t.liveArrives();
    await t.relay.drain(0);
    t.lives[0]!.resolve('ok');
    await nextTurn();
    expect(t.relay.parked()).toEqual([]);
    expect(t.store.put).not.toHaveBeenCalled();
    expect(s.written).toEqual([]);
    expect(s.ended).toBe(true);
  });

  it('a drain still waiting on an exec parks nothing from a check that ends meanwhile', async () => {
    // The drain's grace never fires, so the drain is held on the exec and has not yet closed the
    // checked stream: only `draining` keeps it from parking.
    const t = setup([claims()]);
    const other = fakeAttach('static');
    t.relay.onAttach(other as never);
    other.emitData(hello('sbx-static', ['python3']));
    const exec = t.relay.routeExec('sbx-static', { reqId: 1 } as never)[Symbol.asyncIterator]();
    const first = exec.next();

    const s = fakeAttach('wt-0');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await t.getArrives();
    t.gets[0]!.resolve({ host: 'h1', epoch: 2 });
    await t.liveArrives();
    void t.relay.drain();
    t.lives[0]!.resolve('ok');
    await until(() => s.ended);
    expect(t.relay.parked()).toEqual(['sbx-static']);
    expect(t.store.put).toHaveBeenCalledTimes(1); // the static session's
    expect(s.written).toEqual([]);
    other.emitData({ end: { reqId: 1, exitCode: 0 } });
    await first;
  });

  it('a second Hello while checking is ignored', async () => {
    const t = setup([claims()]);
    const s = fakeAttach('wt-0');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await t.getArrives();
    s.emitData(hello(ID, ['python3', WELCOME]));
    await nextTurn();
    expect(t.owners.get).toHaveBeenCalledTimes(1);
    t.gets[0]!.resolve({ host: 'h1', epoch: 2 });
    await t.liveArrives();
    t.lives[0]!.resolve('ok');
    await until(() => s.written.length > 0);
    await t.liveArrives();
    t.lives[1]!.resolve('ok');
    await until(() => vi.mocked(t.store.put).mock.calls.length > 0);
    await nextTurn();
    expect(t.owners.get).toHaveBeenCalledTimes(1);
    // The check's live write and the first presence attempt's.
    expect(t.owners.live).toHaveBeenCalledTimes(2);
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.store.put).toHaveBeenCalledTimes(1);
    expect(s.written).toEqual([{ welcome: { epochChecked: true, livenessIntervalMs: 0 } }]);
  });

  it('a higher epoch displaces a lower one', async () => {
    const t = setup([claims({ epoch: 1 }), claims({ epoch: 2 })]);
    // A's end() emits no 'end', as on grpc-js: the displacement must tear A down itself.
    const a = fakeAttach('wt-0', { quietEnd: true });
    await checkedPark(t, a, { host: 'h1', epoch: 1 });
    await until(() => a.written.length > 0);
    expect(t.relay.parked()).toEqual([ID]);

    const b = fakeAttach('wt-1');
    await checkedPark(t, b, { host: 'h1', epoch: 2 });
    await until(() => b.written.length > 0);
    expect(a.ended).toBe(true);
    expect(b.ended).toBe(false);
    expect(t.relay.parked()).toEqual([ID]);
    expect(b.written).toEqual([{ welcome: { epochChecked: true, livenessIntervalMs: 0 } }]);
    // The remaining session is B's: A's late end, guarded by identity, does not tear it down.
    a.emit('end');
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.relay.workerCapabilities(ID)).toEqual(['python3', WELCOME]);
    // A's remove came before B's put.
    await until(() => vi.mocked(t.store.put).mock.calls.length >= 2);
    const puts = vi.mocked(t.store.put).mock.invocationCallOrder;
    const removes = vi.mocked(t.store.remove).mock.invocationCallOrder;
    expect(puts).toHaveLength(2);
    expect(removes).toHaveLength(1);
    expect(removes[0]!).toBeGreaterThan(puts[0]!);
    expect(removes[0]!).toBeLessThan(puts[1]!);
  });

  it('an equal epoch is still a duplicate', async () => {
    const t = setup([claims({ epoch: 2 }), claims({ epoch: 2 })]);
    const a = fakeAttach('wt-0');
    await checkedPark(t, a, { host: 'h1', epoch: 2 });
    await until(() => a.written.length > 0);

    const b = fakeAttach('wt-1');
    await checkedPark(t, b, { host: 'h1', epoch: 2 }, { parks: false });
    await until(() => b.ended);
    expect(b.written).toEqual([]);
    expect(a.ended).toBe(false);
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.store.put).toHaveBeenCalledTimes(1);
    expect(t.store.remove).not.toHaveBeenCalled();
  });

  it('a static-token session is never displaced', async () => {
    const t = setup([claims({ epoch: 5 })]);
    const a = fakeAttach('static');
    t.relay.onAttach(a as never);
    a.emitData(hello(ID, ['python3', WELCOME]));
    expect(t.relay.parked()).toEqual([ID]);

    const b = fakeAttach('wt-0');
    await checkedPark(t, b, { host: 'h1', epoch: 5 }, { parks: false });
    await until(() => b.ended);
    expect(b.written).toEqual([]);
    expect(a.ended).toBe(false);
    expect(t.store.remove).not.toHaveBeenCalled();
  });

  it('a throw while parking tears the session down and logs only a fixed reason and the message', async () => {
    spyErrors();
    const t = setup([claims()]);
    const err = new Error('stream write failed');
    const s = fakeAttach('wt-0', { quietEnd: true, writeThrows: err });
    await checkedPark(t, s, { host: 'h1', epoch: 2 });
    await until(() => s.ended);
    await until(() => vi.mocked(t.store.remove).mock.calls.length > 0);
    // Parked, then torn down while its first presence attempt waited on its live write: the record
    // is removed, nothing is put and nothing stays parked.
    await nextTurn();
    expect(t.relay.parked()).toEqual([]);
    expect(t.store.put).not.toHaveBeenCalled();
    expect(t.store.remove).toHaveBeenCalledWith(ID);
    expect(errors).toHaveBeenCalledWith(
      `attach refused for ${ID}: ownership check failed: stream write failed`,
    );
    // One string argument per line: never the error object.
    for (const call of errors.mock.calls) {
      expect(call).toHaveLength(1);
      expect(typeof call[0]).toBe('string');
    }
  });

  it('a duplicate refusal on the checked path is logged', async () => {
    spyErrors();
    const t = setup([claims({ epoch: 2 }), claims({ epoch: 2 })]);
    const a = fakeAttach('wt-0');
    await checkedPark(t, a, { host: 'h1', epoch: 2 });
    await until(() => a.written.length > 0);
    const b = fakeAttach('wt-1');
    await checkedPark(t, b, { host: 'h1', epoch: 2 }, { parks: false });
    await until(() => b.ended);
    expect(errors).toHaveBeenCalledWith(
      `attach refused for ${ID}: another worker is attached for this sandbox`,
    );
  });
});

describe('the live marker refresh and clear (host failover §6.2)', () => {
  /** A checked session for ID parked on manual timers, its first presence put landed. */
  async function refreshed(opts: { quietEnd?: boolean } = {}) {
    spyErrors();
    const mt = manualTimers();
    let wall = WALL;
    const t = setup([claims()], { timers: mt.timers, wallNow: () => wall });
    const s = fakeAttach('wt-0', opts);
    await checkedPark(t, s, { host: 'h1', epoch: 2 });
    // The put landed: the refresh is armed.
    await mt.armed(1);
    expect(mt.delays).toEqual([3_600_000]);
    // The first attempt wrote the marker again, after the check's write, then put.
    expect(t.owners.live).toHaveBeenCalledTimes(2);
    expect(t.store.put).toHaveBeenCalledTimes(1);
    const live = vi.mocked(t.owners.live).mock.invocationCallOrder[1]!;
    expect(live).toBeLessThan(vi.mocked(t.store.put).mock.invocationCallOrder[0]!);
    return { t, s, mt, setWall: (ms: number) => (wall = ms) };
  }

  it('a refresh writes the marker, then presence', async () => {
    const { t, mt, setWall } = await refreshed();
    setWall(WALL + 1);
    mt.fire();
    await t.liveArrives();
    expect(t.owners.live).toHaveBeenLastCalledWith(BLD, 'h1', 2, WALL + 1);
    // Presence waits on the marker.
    expect(t.store.put).toHaveBeenCalledTimes(1);
    t.lives[2]!.resolve('ok');
    await mt.armed(2);
    expect(t.store.put).toHaveBeenCalledTimes(2);
    const live = vi.mocked(t.owners.live).mock.invocationCallOrder[2]!;
    const put = vi.mocked(t.store.put).mock.invocationCallOrder[1]!;
    expect(live).toBeLessThan(put);
    expect(mt.delays).toEqual([3_600_000, 3_600_000]);
  });

  it('a stale refresh closes the attach', async () => {
    // end() emits no 'end', as on grpc-js: the relay must tear the session down itself.
    const { t, s, mt } = await refreshed({ quietEnd: true });
    mt.fire();
    await t.liveArrives();
    t.lives[2]!.resolve('stale');
    await until(() => s.ended);
    expect(errors).toHaveBeenCalledWith(
      `attach for ${ID} closed: its build moved to another owner`,
    );
    expect(t.relay.parked()).toEqual([]);
    expect(t.store.remove).toHaveBeenCalledWith(ID);
    // Nothing more is put or armed.
    await nextTurn();
    expect(t.store.put).toHaveBeenCalledTimes(1);
    expect(mt.pending.size).toBe(0);
  });

  it('a stale refresh ends the stream though teardown hangs on Redis', async () => {
    spyErrors();
    const mt = manualTimers();
    const never = () => new Promise<void>(() => {});
    const records: RecordStore = {
      put: vi.fn(async () => {}),
      remove: vi.fn(never),
      list: async () => [],
    };
    const t = setup([claims()], {
      timers: mt.timers,
      records,
      detach: { mark: vi.fn(never), clear: vi.fn(async () => {}) },
    });
    const s = fakeAttach('wt-0', { quietEnd: true });
    await checkedPark(t, s, { host: 'h1', epoch: 2 });
    await mt.armed(1);
    mt.fire();
    await t.liveArrives();
    t.lives[2]!.resolve('stale');
    // A hang here is the failure: the old close waited on the remove that never settles.
    await until(() => s.ended);
    expect(t.relay.parked()).toEqual([]);
    expect(records.remove).toHaveBeenCalledWith(ID);
  });

  it('a stream whose end emits end tears down once when dropped', async () => {
    spyErrors();
    const mt = manualTimers();
    const t = setup([claims()], { timers: mt.timers });
    const s = fakeAttach('wt-0');
    await checkedPark(t, s, { host: 'h1', epoch: 2 });
    await mt.armed(1);
    mt.fireLost();
    expect(s.ended).toBe(true);
    await until(() => vi.mocked(t.owners.clearLive).mock.calls.length > 0);
    await nextTurn();
    expect(t.store.remove).toHaveBeenCalledTimes(1);
    expect(t.owners.clearLive).toHaveBeenCalledTimes(1);
  });

  it('a missing record keeps the attach', async () => {
    const { t, s, mt } = await refreshed();
    mt.fire();
    await t.liveArrives();
    t.lives[2]!.resolve('missing');
    await mt.armed(2);
    expect(errors).toHaveBeenCalledWith(
      `ownership record for ${BLD} is missing; keeping the attach until the wanted pass rewrites it`,
    );
    expect(t.store.put).toHaveBeenCalledTimes(2);
    expect(t.relay.parked()).toEqual([ID]);
    expect(s.ended).toBe(false);
    expect(mt.delays).toEqual([3_600_000, 3_600_000]);
  });

  it('a rejected refresh is retried', async () => {
    const { t, s, mt } = await refreshed();
    mt.fire();
    await t.liveArrives();
    t.lives[2]!.reject(new Error('redis down'));
    // PRESENCE_RETRY_BASE_MS.
    await mt.armed(2);
    expect(mt.delays).toEqual([3_600_000, 250]);
    expect(t.store.put).toHaveBeenCalledTimes(1);
    expect(s.ended).toBe(false);
    // The retry writes the marker again, then presence.
    mt.fire();
    await t.liveArrives();
    t.lives[3]!.resolve('ok');
    await mt.armed(3);
    expect(t.store.put).toHaveBeenCalledTimes(2);
    expect(mt.delays).toEqual([3_600_000, 250, 3_600_000]);
  });

  describe('a session whose live writes stop landing (RELAY_LIVE_LOST_MS)', () => {
    /** A checked session on manual timers and a clock the test moves, parked at clock 0. */
    async function parkedAt0() {
      spyErrors();
      const mt = manualTimers();
      const clock = { ms: 0 };
      const t = setup([claims()], { timers: mt.timers, now: () => clock.ms });
      const s = fakeAttach('wt-0', { quietEnd: true });
      await checkedPark(t, s, { host: 'h1', epoch: 2 });
      await mt.armed(1);
      return { t, s, mt, clock };
    }
    const dropped = `attach for ${ID} closed: its ownership live marker could not be refreshed for 60 s`;

    it('is dropped 60 s after its last landed write while the refreshes fail', async () => {
      const { t, s, mt, clock } = await parkedAt0();
      // Armed at the park from the check's write, re-armed by the first attempt's.
      expect(mt.lostDelays).toEqual([RELAY_LIVE_LOST_MS, RELAY_LIVE_LOST_MS]);
      clock.ms = 30_000;
      mt.fire();
      await t.liveArrives();
      t.lives[2]!.reject(new Error('redis down'));
      await mt.armed(2);
      // A failed write does not re-arm it.
      expect(mt.lostDelays).toHaveLength(2);
      expect(s.ended).toBe(false);
      clock.ms = 60_000;
      mt.fireLost();
      await until(() => s.ended);
      expect(errors).toHaveBeenCalledWith(dropped);
      expect(t.relay.parked()).toEqual([]);
      expect(t.store.remove).toHaveBeenCalledWith(ID);
      // The pending retry went with the session.
      expect(mt.pending.size).toBe(0);
    });

    it('a hung write counts as well: the timer runs while the write is pending', async () => {
      const { t, s, mt, clock } = await parkedAt0();
      clock.ms = 30_000;
      mt.fire();
      await t.liveArrives();
      // Never answered.
      clock.ms = 60_000;
      mt.fireLost();
      await until(() => s.ended);
      expect(errors).toHaveBeenCalledWith(dropped);
    });

    it('each landed write re-arms it from the time the write was issued', async () => {
      const { t, s, mt, clock } = await parkedAt0();
      clock.ms = 30_000;
      mt.fire();
      await t.liveArrives();
      clock.ms = 35_000;
      t.lives[2]!.resolve('ok');
      await mt.armed(2);
      expect(mt.lostDelays.at(-1)).toBe(RELAY_LIVE_LOST_MS - 5_000);
      // 'missing' is the store answering: it re-arms too, and keeps the attach.
      clock.ms = 40_000;
      mt.fire();
      await t.liveArrives();
      t.lives[3]!.resolve('missing');
      await mt.armed(3);
      expect(mt.lostDelays.at(-1)).toBe(RELAY_LIVE_LOST_MS);
      expect(mt.lost.size).toBe(1);
      expect(s.ended).toBe(false);
    });

    it("starts from the attach check's write, not the park", async () => {
      spyErrors();
      const mt = manualTimers();
      const clock = { ms: 0 };
      const t = setup([claims()], { timers: mt.timers, now: () => clock.ms });
      const s = fakeAttach('wt-0', { quietEnd: true });
      t.relay.onAttach(s as never);
      s.emitData(hello(ID, ['python3', WELCOME]));
      await t.getArrives();
      t.gets[0]!.resolve({ host: 'h1', epoch: 2 });
      await t.liveArrives();
      // The check's write, issued at 0, lands at 10 s: the session parks.
      clock.ms = 10_000;
      t.lives[0]!.resolve('ok');
      await t.liveArrives();
      expect(mt.lostDelays).toEqual([RELAY_LIVE_LOST_MS - 10_000]);
    });

    /**
     * A Redis that hangs: the presence put lands (the session parks), then every remove and detach
     * mark never settles, as a command on a wedged connection with an offline queue never does.
     */
    function hungRedis() {
      const never = () => new Promise<void>(() => {});
      const records: RecordStore = {
        put: vi.fn(async () => {}),
        remove: vi.fn(never),
        list: async () => [],
      };
      const detach: DetachMarks = { mark: vi.fn(never), clear: vi.fn(async () => {}) };
      return { records, detach };
    }

    it('ends the stream at once though teardown hangs on Redis', async () => {
      spyErrors();
      const mt = manualTimers();
      const t = setup([claims()], { timers: mt.timers, ...hungRedis() });
      const s = fakeAttach('wt-0', { quietEnd: true });
      await checkedPark(t, s, { host: 'h1', epoch: 2 });
      await mt.armed(1);
      mt.fire();
      await t.liveArrives(); // the refresh's live write: never answered
      mt.fireLost();
      expect(s.ended).toBe(true);
      expect(t.relay.parked()).toEqual([]);
      expect(t.store.remove).toHaveBeenCalledWith(ID);
    });

    it('a teardown cancels it', async () => {
      const { s, mt } = await parkedAt0();
      expect(mt.lost.size).toBe(1);
      s.emit('end');
      expect(mt.lost.size).toBe(0);
    });

    it('a session without an owner arms none', async () => {
      const mt = manualTimers();
      const t = setup([], { timers: mt.timers, owners: false });
      const s = fakeAttach('static');
      t.relay.onAttach(s as never);
      s.emitData(hello(ID, ['python3']));
      await until(() => vi.mocked(t.store.put).mock.calls.length === 1);
      expect(mt.lostDelays).toEqual([]);
    });
  });

  it('a stream end clears its own marker, after the record remove', async () => {
    const { t, s } = await refreshed();
    s.emit('end');
    await until(() => t.owners.clearLive.mock.calls.length > 0);
    expect(t.owners.clearLive).toHaveBeenCalledTimes(1);
    expect(t.owners.clearLive).toHaveBeenCalledWith(BLD, 'h1', 2);
    const remove = vi.mocked(t.store.remove).mock.invocationCallOrder[0]!;
    const clear = t.owners.clearLive.mock.invocationCallOrder[0]!;
    expect(remove).toBeLessThan(clear);
  });

  it("an attach marks the record with the relay's version, which a clean detach keeps: the sweep reads its relay as current", async () => {
    // host failover §6.4: a control plane moves a build only when its record shows the relay that
    // last attached it has the live-lost drop (relayCurrent, liveV 2 beside its liveAt).
    const store = new MemoryBuildOwners();
    await store.ensure(BLD, 'h1');
    const t = setup([claims({ host: 'h1', epoch: 0 })], { owners: store });
    const s = fakeAttach('wt-0');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await until(() => s.written.length > 0);
    const attached = (await store.get(BLD))!;
    expect(attached).toMatchObject({ liveAt: WALL, liveV: 2, liveVAt: WALL });
    expect(relayCurrent(attached)).toBe(true);
    s.emit('end');
    await until(async () => (await store.get(BLD))!.liveAt === undefined);
    const detached = (await store.get(BLD))!;
    expect(detached).toEqual({ host: 'h1', epoch: 0, liveV: 2, liveVAt: WALL });
    expect(relayCurrent(detached)).toBe(true);
  });

  it("a displaced session's clear carries its old epoch and leaves the new marker alone", async () => {
    // On the real model: A attaches on h1 at epoch 0, the build moves to h2 (epoch 1), B attaches
    // there and displaces A, whose teardown then clears with (h1, 0) after B's live write.
    const store = new MemoryBuildOwners();
    await store.ensure(BLD, 'h1');
    const clearLive = vi.spyOn(store, 'clearLive');
    const t = setup([claims({ host: 'h1', epoch: 0 }), claims({ host: 'h2', epoch: 1 })], {
      owners: store,
    });
    const a = fakeAttach('wt-0', { quietEnd: true });
    t.relay.onAttach(a as never);
    a.emitData(hello(ID, ['python3', WELCOME]));
    await until(() => a.written.length > 0);
    // The sweep's move: marked orphaned, then moved against that orphanAt.
    await store.markOrphan(BLD, 0, WALL, 0);
    expect(await store.move(BLD, 0, 'h2', WALL, 0, WALL)).toBe('moved');
    expect((await store.get(BLD))!.liveAt).toBeUndefined();

    const b = fakeAttach('wt-1');
    t.relay.onAttach(b as never);
    b.emitData(hello(ID, ['python3', WELCOME]));
    await until(() => b.written.length > 0);
    expect(a.ended).toBe(true);
    await until(() => clearLive.mock.calls.length > 0);
    expect(clearLive).toHaveBeenCalledTimes(1);
    expect(clearLive).toHaveBeenCalledWith(BLD, 'h1', 0);
    await nextTurn();
    // B's marker stands.
    expect(await store.get(BLD)).toEqual({
      host: 'h2',
      epoch: 1,
      liveAt: WALL,
      liveEpoch: 1,
      liveV: 2,
      liveVAt: WALL,
    });
  });

  it("a same-host displacement after a heal leaves the displacing session's marker", async () => {
    // A heal rewrote the record at {h1, 0}. A (h1, epoch 1) attaches, B (h1, epoch 2) displaces it
    // and writes live; A's teardown clears with epoch 1 and must leave B's marker standing.
    const store = new MemoryBuildOwners();
    await store.ensure(BLD, 'h1');
    const clearLive = vi.spyOn(store, 'clearLive');
    let wall = WALL;
    const t = setup([claims({ host: 'h1', epoch: 1 }), claims({ host: 'h1', epoch: 2 })], {
      owners: store,
      wallNow: () => wall,
    });
    const a = fakeAttach('wt-0', { quietEnd: true });
    t.relay.onAttach(a as never);
    a.emitData(hello(ID, ['python3', WELCOME]));
    await until(() => a.written.length > 0);
    expect(await store.get(BLD)).toEqual({
      host: 'h1',
      epoch: 0,
      liveAt: WALL,
      liveEpoch: 1,
      liveV: 2,
      liveVAt: WALL,
    });

    wall = WALL + 1;
    const b = fakeAttach('wt-1');
    t.relay.onAttach(b as never);
    b.emitData(hello(ID, ['python3', WELCOME]));
    await until(() => b.written.length > 0);
    expect(a.ended).toBe(true);
    await until(() => clearLive.mock.calls.length > 0);
    expect(clearLive).toHaveBeenCalledWith(BLD, 'h1', 1);
    await nextTurn();
    expect(await store.get(BLD)).toEqual({
      host: 'h1',
      epoch: 0,
      liveAt: WALL + 1,
      liveEpoch: 2,
      liveV: 2,
      liveVAt: WALL + 1,
    });
  });

  it("a displaced session's late refresh and clear leave the displacing session's marker", async () => {
    // On the real model, ordered as one FIFO Redis client orders it: each call runs on the store when
    // issued, and only its reply can be held. A heal left {h1, 0}. A (h1, epoch 1) is attached; B
    // (h1, epoch 2) writes live in its check, and while B's reply is held A's refresh writes live
    // again (liveEpoch 1). B's reply then displaces A, whose clear (epoch 1) matches and deletes the
    // marker. B's first presence attempt must write it back.
    const store = new MemoryBuildOwners();
    await store.ensure(BLD, 'h1');
    let hold = false;
    const held: { reply: Promise<LiveResult>; release: () => void }[] = [];
    const heldArrived = conditions();
    const owners: RelayOwners = {
      get: (bld) => store.get(bld),
      live: (bld, host, epoch, atMs) => {
        const reply = store.live(bld, host, epoch, atMs);
        if (!hold) return reply;
        const gate = deferred<void>();
        held.push({ reply, release: () => gate.resolve() });
        heldArrived.changed();
        return gate.promise.then(() => reply);
      },
      clearLive: (bld, host, epoch) => store.clearLive(bld, host, epoch),
    };
    const clearLive = vi.spyOn(owners, 'clearLive');
    const mt = manualTimers();
    const t = setup([claims({ host: 'h1', epoch: 1 }), claims({ host: 'h1', epoch: 2 })], {
      owners,
      timers: mt.timers,
    });
    const a = fakeAttach('wt-0', { quietEnd: true });
    t.relay.onAttach(a as never);
    a.emitData(hello(ID, ['python3', WELCOME]));
    await until(() => a.written.length > 0);
    // A's presence put landed: its refresh is armed.
    await mt.armed(1);

    hold = true;
    const b = fakeAttach('wt-1');
    t.relay.onAttach(b as never);
    b.emitData(hello(ID, ['python3', WELCOME]));
    await heldArrived.until(() => held.length >= 1);
    expect((await store.get(BLD))!.liveEpoch).toBe(2);
    // A's refresh lands after B's live write.
    mt.fire();
    await heldArrived.until(() => held.length >= 2);
    expect((await store.get(BLD))!.liveEpoch).toBe(1);

    hold = false;
    held[0]!.release();
    await until(() => b.written.length > 0);
    expect(a.ended).toBe(true);
    expect(clearLive).toHaveBeenCalledWith(BLD, 'h1', 1);
    held[1]!.release();
    // B's first presence put landed: its refresh is armed.
    await mt.armed(2);
    expect(t.relay.parked()).toEqual([ID]);
    expect(await store.get(BLD)).toEqual({
      host: 'h1',
      epoch: 0,
      liveAt: WALL,
      liveEpoch: 2,
      liveV: 2,
      liveVAt: WALL,
    });
  });

  it('an unchecked session never touches the store', async () => {
    const mt = manualTimers();
    const t = setup([], { timers: mt.timers });
    const s = fakeAttach('static');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await mt.armed(1);
    mt.fire();
    await mt.armed(2);
    expect(t.store.put).toHaveBeenCalledTimes(2);
    s.emit('end');
    await until(() => vi.mocked(t.store.remove).mock.calls.length > 0);
    await nextTurn();
    expect(t.owners.get).not.toHaveBeenCalled();
    expect(t.owners.live).not.toHaveBeenCalled();
    expect(t.owners.clearLive).not.toHaveBeenCalled();
  });
});
