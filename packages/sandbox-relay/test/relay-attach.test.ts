import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createRelay } from '../src/relay.js';
import type { SandboxRecord, RecordStore } from '@moca/harness';
import { mintWorkerToken } from '@moca/control-plane';
import { makeWorkerTokenVerifier } from '../src/sandbox-auth.js';
import { ISS, K } from './helpers/sandbox-relay.js';

function fakeRecords() {
  const map = new Map<string, SandboxRecord>();
  const store: RecordStore = {
    put: vi.fn(async (r) => void map.set(r.sandboxId, r)),
    remove: vi.fn(async (id) => void map.delete(id)),
    list: async () => [...map.values()],
  };
  return { store, map };
}

/** Fake bidi Attach stream. Worker writes via emitData; relay writes via .write. */
function fakeAttach(token?: string) {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: (k: string) => string[] };
    write: (f: unknown) => void;
    end: () => void;
    written: unknown[];
    emitData: (f: unknown) => void;
  };
  s.metadata = { get: (k) => (k === 'authorization' && token ? [`Bearer ${token}`] : []) };
  s.written = [];
  s.write = (f) => s.written.push(f);
  s.end = () => s.emit('end');
  s.emitData = (f) => s.emit('data', f);
  return s;
}

const hello = (sandboxId: string) => ({
  hello: {
    sandboxId,
    labels: { team: 't1' },
    capabilities: ['python3'],
    image: 'img',
    arch: 'amd64',
    capacityMax: 4,
    trust: 'trusted',
  },
});

// The relay parks a Hello, puts its presence and tears a closed stream down synchronously, inside
// the stream's own events, so each effect is asserted as soon as the event is emitted.
describe('relay Attach + presence', () => {
  it('parks the stream and mirrors presence on Hello', async () => {
    const { store, map } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => true } as never);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    expect(map.get('sbx-1')).toBeTruthy();
    expect(map.get('sbx-1')!.transport).toBe('grpc');
    expect(relay.parked()).toContain('sbx-1');
  });

  it('removes presence when the stream closes', async () => {
    const { store, map } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => true } as never);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    expect(map.get('sbx-1')).toBeTruthy();
    s.end();
    expect(map.get('sbx-1')).toBeUndefined();
    expect(relay.parked()).not.toContain('sbx-1');
  });

  it('rejects a bad token before parking (no presence written)', async () => {
    const { store, map } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => false } as never);
    const s = fakeAttach('bad');
    let ended = false;
    s.on('end', () => (ended = true));
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1'));
    expect(ended).toBe(true);
    expect(store.put).not.toHaveBeenCalled();
    expect(map.get('sbx-1')).toBeUndefined();
    expect(relay.parked()).not.toContain('sbx-1');
  });

  it('rejects a duplicate Attach for an already-parked sandboxId without evicting the first session', async () => {
    const { store, map } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => true } as never);

    const s1 = fakeAttach('good');
    relay.onAttach(s1 as never);
    s1.emitData(hello('sbx-1'));
    expect(map.get('sbx-1')).toBeTruthy();
    const presenceAfterFirst = map.get('sbx-1');

    // A second worker tries to claim the same sandboxId while worker-1 is still live.
    const s2 = fakeAttach('good');
    let s2Ended = false;
    s2.end = () => {
      s2Ended = true;
      s2.emit('end');
    };
    relay.onAttach(s2 as never);
    s2.emitData(hello('sbx-1'));

    // The duplicate is rejected: its stream is ended, no session replacement, presence untouched.
    expect(s2Ended).toBe(true);
    expect(relay.parked()).toContain('sbx-1');
    expect(map.get('sbx-1')).toBe(presenceAfterFirst);

    // Worker-1's teardown (its own "end") still removes the (only, original) session —
    // proof that worker-2's Hello never replaced it.
    s1.end();
    expect(map.get('sbx-1')).toBeUndefined();
    expect(relay.parked()).not.toContain('sbx-1');
  });
});

// Self-serve templates spec §3.4: the third attach check, a control-plane-signed worker token.
describe('relay Attach with a worker token (self-serve templates §3.4)', () => {
  const TW = 'sbx_store1_' + 'e'.repeat(12);
  const TW2 = 'sbx_store1_' + 'f'.repeat(12);
  const env = {
    SH_WORKER_TOKENS: '1',
    SH_SANDBOX_TOKEN_PUBLIC_KEYS: K.keyset,
    SH_SANDBOX_TOKEN_ISSUER: ISS,
  };
  const mint = (worker: string, ttlSeconds = 3600) =>
    mintWorkerToken(K.signer, {
      iss: ISS,
      worker,
      host: 'kvm',
      buildId: 'sha256:' + '1'.repeat(64),
      ttlSeconds,
      now: Math.floor(Date.now() / 1000),
    });
  function relayWith(over: Record<string, unknown> = {}) {
    const { store, map } = fakeRecords();
    const relay = createRelay({
      records: store,
      validateToken: () => false,
      verifyWorker: makeWorkerTokenVerifier(env, () => false),
      ...over,
    } as never);
    return { relay, store, map };
  }
  function attach(r: ReturnType<typeof relayWith>, id: string, token?: string) {
    const s = fakeAttach(token);
    let ended = false;
    s.on('end', () => (ended = true));
    r.relay.onAttach(s as never);
    s.emitData(hello(id));
    return { s, ended: () => ended };
  }

  it('parks a worker that presents its worker token, writing presence', () => {
    const r = relayWith();
    const a = attach(r, TW, mint(TW).token);
    expect(a.ended()).toBe(false);
    expect(r.relay.parked()).toContain(TW);
    expect(r.map.get(TW)?.transport).toBe('grpc');
  });

  it('strips the workload and owner labels a worker-token worker sent, with attach keys configured', () => {
    const verifyAttach = vi.fn(() => ({ reason: 'not used' }));
    const r = relayWith({ verifyAttach });
    const s = fakeAttach(mint(TW).token);
    r.relay.onAttach(s as never);
    const frame = hello(TW);
    frame.hello.labels = {
      team: 't1',
      'moca.dev/workload': `w-${'a'.repeat(32)}`,
      'moca.dev/owner': 'b'.repeat(32),
    } as typeof frame.hello.labels;
    s.emitData(frame);
    expect(r.relay.parked()).toContain(TW);
    // Admitted by its worker token, not an attach token: no binding, so trustedLabels drops both.
    expect(verifyAttach).not.toHaveBeenCalled();
    expect(r.map.get(TW)?.labels).toEqual({ team: 't1' });
  });

  it("refuses a worker token in another worker's Hello", () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = relayWith();
      const a = attach(r, TW2, mint(TW).token);
      expect(a.ended()).toBe(true);
      expect(r.store.put).not.toHaveBeenCalled();
      expect(r.relay.parked()).toEqual([]);
      expect(err).toHaveBeenCalledWith(`attach refused for ${TW2}: token is for another worker`);
    } finally {
      err.mockRestore();
    }
  });

  it("keeps the stream past the token's exp", async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      const r = relayWith();
      const { token, exp } = mint(TW, 3600);
      const a = attach(r, TW, token);
      await vi.advanceTimersByTimeAsync(0);
      expect(r.map.has(TW)).toBe(true);
      // Past exp and the 30 s leeway, by a margin: no timer closes a worker token's stream.
      const pastMs = (exp - Math.floor(Date.now() / 1000) + 3600) * 1000;
      await vi.advanceTimersByTimeAsync(pastMs);
      expect(Math.floor(Date.now() / 1000)).toBeGreaterThan(exp + 30);
      expect(a.ended()).toBe(false);
      expect(r.relay.parked()).toContain(TW);
      expect(r.map.has(TW)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs a fixed reason, never the token', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = relayWith();
      const expired = mintWorkerToken(K.signer, {
        iss: ISS,
        worker: TW,
        host: 'kvm',
        buildId: 'sha256:' + '1'.repeat(64),
        ttlSeconds: 3600,
        now: Math.floor(Date.now() / 1000) - 7200,
      }).token;
      for (const token of [expired, 'not-a-jwt-value', mint(TW2).token]) attach(r, TW, token);
      expect(r.relay.parked()).toEqual([]);
      const logged = err.mock.calls.map((c) => String(c[0]));
      expect(logged).toHaveLength(3);
      for (const line of logged) {
        expect(line).toMatch(new RegExp(`^attach refused for ${TW}: [a-z ]+$`));
        expect(line).not.toContain(expired);
      }
      // No token: the ordinary bad-token path, not logged.
      err.mockClear();
      expect(attach(r, TW, undefined).ended()).toBe(true);
      expect(err).not.toHaveBeenCalled();
      // An id outside the template-worker shape never reaches the worker-token check.
      expect(attach(r, 'sbx_default', mint('sbx_default').token).ended()).toBe(true);
      expect(err).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });
});
