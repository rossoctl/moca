import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTurn, until } from '@moca/test-utils';
import type { BuildOwner, LiveResult, WorkerTokenClaims } from '@moca/control-plane';
import { createRelay, type RelayDeps, type RelayOwners } from '../src/relay.js';
import type { SandboxRecord, RecordStore } from '@moca/harness';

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

/** A relay with failover on: worker tokens 'wt-<n>' carry tokenClaims[n], 'static' is static. */
function setup(tokenClaims: WorkerTokenClaims[], opts: { owners?: boolean } = {}) {
  const { store } = fakeRecords();
  const fo = fakeOwners();
  const deps: RelayDeps = {
    records: store,
    validateToken: (t) => t === 'static',
    verifyWorker: (t) => {
      const n = t?.startsWith('wt-') ? Number(t.slice(3)) : NaN;
      const c = tokenClaims[n];
      return c ? { ok: true, claims: c } : { reason: 'bad worker token' };
    },
    // An hour, on timers that never fire: the refresh is not under test.
    presenceRefreshMs: 3_600_000,
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    wallNow: () => WALL,
    ...(opts.owners === false ? {} : { owners: fo.owners }),
  };
  const relay = createRelay(deps);
  return { relay, store, ...fo };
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
      expect(t.store.put).toHaveBeenCalledTimes(1);
      expect(s.written).toEqual([{ welcome: { epochChecked: true } }]);
      expect(s.ended).toBe(false);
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
    expect(s.written).toEqual([{ welcome: { epochChecked: false } }]);
  });

  it('a static-token Hello is never checked', () => {
    const t = setup([]);
    const s = fakeAttach('static');
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.owners.get).not.toHaveBeenCalled();
    expect(t.owners.live).not.toHaveBeenCalled();
    expect(s.written).toEqual([{ welcome: { epochChecked: false } }]);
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
    await nextTurn();
    expect(t.owners.get).toHaveBeenCalledTimes(1);
    expect(t.owners.live).toHaveBeenCalledTimes(1);
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.store.put).toHaveBeenCalledTimes(1);
    expect(s.written).toEqual([{ welcome: { epochChecked: true } }]);
  });

  /** Sends `s`'s Hello for ID and passes the check against record `rec`, `live` answering ok. */
  async function checkedPark(
    t: ReturnType<typeof setup>,
    s: ReturnType<typeof fakeAttach>,
    rec: BuildOwner,
  ) {
    const g = t.gets.length;
    const l = t.lives.length;
    t.relay.onAttach(s as never);
    s.emitData(hello(ID, ['python3', WELCOME]));
    await t.getArrives();
    t.gets[g]!.resolve(rec);
    await t.liveArrives();
    t.lives[l]!.resolve('ok');
  }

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
    expect(b.written).toEqual([{ welcome: { epochChecked: true } }]);
    // The remaining session is B's: A's late end, guarded by identity, does not tear it down.
    a.emit('end');
    expect(t.relay.parked()).toEqual([ID]);
    expect(t.relay.workerCapabilities(ID)).toEqual(['python3', WELCOME]);
    // A's remove came before B's put.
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
    await checkedPark(t, b, { host: 'h1', epoch: 2 });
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
    await checkedPark(t, b, { host: 'h1', epoch: 5 });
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
    // Parked, its presence put, then torn down: the record is removed and nothing stays parked.
    expect(t.relay.parked()).toEqual([]);
    expect(t.store.put).toHaveBeenCalledTimes(1);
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
    await checkedPark(t, b, { host: 'h1', epoch: 2 });
    await until(() => b.ended);
    expect(errors).toHaveBeenCalledWith(
      `attach refused for ${ID}: another worker is attached for this sandbox`,
    );
  });
});
