import { EventEmitter } from 'node:events';
import { status } from '@grpc/grpc-js';
import { describe, expect, it, vi } from 'vitest';
import { LeaseOp, SandboxMode } from '@moca/k8s-sandbox';
import type { RecordStore } from '@moca/harness';
import {
  LEASE_HINTS_CAPABILITY,
  LEASE_HINTS_PER_WINDOW,
  LEASE_HINT_LOG_MS,
  LEASE_HINT_WINDOW_MS,
  LEASE_KEEPALIVE_MAX_SESSIONS,
  createRelay,
} from '../src/relay.js';

// Relay.routeLeaseControl's bookkeeping against a hand-driven attach stream: every way a call
// settles removes its pending entry at once, so nothing waits for the per-op timeout to be cleaned.

const records: RecordStore = { put: async () => {}, remove: async () => {}, list: async () => [] };

function fakeAttach(write: (f: any) => void = () => {}) {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: () => string[] };
    write: (f: any) => void;
    end: () => void;
    written: any[];
  };
  s.metadata = { get: () => [] };
  s.written = [];
  s.write = (f) => {
    s.written.push(f);
    write(f);
  };
  s.end = () => s.emit('end');
  return s;
}

interface Held {
  fn: () => void;
  ms: number;
  unrefd: boolean;
  unref: () => void;
}

/** Timers that never fire on their own, so a test sees what settles without the timeout. */
function heldTimers() {
  const live = new Set<Held>();
  return {
    live,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const h: Held = { fn, ms, unrefd: false, unref: () => void (h.unrefd = true) };
        live.add(h);
        return h;
      },
      clearTimeout: (h: unknown) => void live.delete(h as Held),
    },
  };
}

/** Fires every held timer armed now. */
function fireAll(live: Set<Held>): void {
  for (const h of [...live]) {
    live.delete(h);
    h.fn();
  }
}

function parked(
  write?: (f: any) => void,
  now?: () => number,
  capabilities: string[] = [],
  wallNow?: () => number,
) {
  const t = heldTimers();
  const relay = createRelay({
    records,
    validateToken: () => true,
    timers: t.timers,
    ...(now ? { now } : {}),
    ...(wallNow ? { wallNow } : {}),
  } as never);
  const s = fakeAttach(write);
  relay.onAttach(s as never);
  s.emit('data', {
    hello: {
      sandboxId: 'sbx-1',
      labels: {},
      capabilities,
      image: '',
      arch: 'amd64',
      capacityMax: 1,
      trust: 'trusted',
    },
  });
  return { relay, s, live: t.live };
}

const STATUS = {
  workspaceKey: 'wsk',
  op: LeaseOp.LEASE_OP_STATUS,
  mode: SandboxMode.SANDBOX_MODE_UNSPECIFIED,
  modeEpoch: 0,
};

describe('relay routeLeaseControl bookkeeping', () => {
  it('a write that throws rejects at once and leaves no pending entry or timer', async () => {
    const { relay, live } = parked((f) => {
      if (f.leaseControl) throw new Error('write after end');
    });
    await expect(relay.routeLeaseControl('sbx-1', STATUS, 60_000)).rejects.toMatchObject({
      code: status.UNAVAILABLE,
    });
    expect(live.size).toBe(0);
  });

  it('an aborted signal rejects CANCELLED at once and drops the late answer', async () => {
    const { relay, s, live } = parked();
    const ac = new AbortController();
    const p = relay.routeLeaseControl('sbx-1', STATUS, 60_000, ac.signal);
    const ctlId = s.written.at(-1).leaseControl.ctlId;
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: status.CANCELLED });
    expect(live.size).toBe(0);
    // The worker's answer for the withdrawn id finds no waiter.
    expect(() => s.emit('data', { leaseResult: { ctlId, error: '' } })).not.toThrow();
  });

  it('an already-aborted signal sends nothing', async () => {
    const { relay, s } = parked();
    const ac = new AbortController();
    ac.abort();
    const before = s.written.length;
    await expect(relay.routeLeaseControl('sbx-1', STATUS, 60_000, ac.signal)).rejects.toMatchObject(
      { code: status.CANCELLED },
    );
    expect(s.written.length).toBe(before);
  });

  it('a duplicate answer is dropped and does not touch a later call', async () => {
    const { relay, s, live } = parked();
    const first = relay.routeLeaseControl('sbx-1', STATUS, 60_000);
    const a = s.written.at(-1).leaseControl.ctlId;
    s.emit('data', { leaseResult: { ctlId: a, error: '' } });
    await expect(first).resolves.toMatchObject({ ctlId: a });
    const second = relay.routeLeaseControl('sbx-1', STATUS, 60_000);
    const b = s.written.at(-1).leaseControl.ctlId;
    s.emit('data', { leaseResult: { ctlId: a, error: 'duplicate' } });
    s.emit('data', { leaseResult: { ctlId: b, error: '' } });
    await expect(second).resolves.toMatchObject({ ctlId: b, error: '' });
    expect(live.size).toBe(0);
  });
});

/**
 * sbx-1's keepalive coalescing map (Parked.keepaliveAtMs), caught as the Map that a first, written
 * keepalive for key sets the key on: routeKeepalive's only Map writes are to that map, so the relay
 * needs no test hook for it to be watched.
 */
/** A coalescing map key: the workspace and the session (empty for a client that sends none). */
const K = (workspaceKey: string, sessionId = '') => `${workspaceKey}\u0000${sessionId}`;

function keepaliveMap(relay: ReturnType<typeof createRelay>, key: string): Map<string, number> {
  const set = vi.spyOn(Map.prototype, 'set');
  let map: Map<string, number> | undefined;
  try {
    relay.routeKeepalive('sbx-1', key);
    const i = set.mock.calls.findIndex(([k]) => k === K(key));
    map = set.mock.contexts[i] as unknown as Map<string, number> | undefined;
  } finally {
    set.mockRestore();
  }
  if (!map) throw new Error(`routeKeepalive set no Map entry for ${key}`);
  return map;
}

describe('relay routeKeepalive', () => {
  it('a failed write opens no coalescing window: the next keepalive within 1 s is written (review #4569829045)', () => {
    let t = 10_000;
    let failNext = true;
    const { relay, s } = parked(
      (f) => {
        if (f.keepalive && failNext) {
          failNext = false;
          throw new Error('write after end');
        }
      },
      () => t,
    );
    const keepalives = () => s.written.filter((f) => f.keepalive).length;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      relay.routeKeepalive('sbx-1', 'wsk'); // tried, and failed
      expect(keepalives()).toBe(1);
      t += 300;
      relay.routeKeepalive('sbx-1', 'wsk'); // within 1 s of the failure: written
      expect(keepalives()).toBe(2);
      expect(err).toHaveBeenCalledTimes(1);
      t += 300;
      relay.routeKeepalive('sbx-1', 'wsk'); // within 1 s of the written one: coalesced
      expect(keepalives()).toBe(2);
      t += 1_000;
      relay.routeKeepalive('sbx-1', 'wsk'); // its window is over
      expect(keepalives()).toBe(3);
    } finally {
      err.mockRestore();
    }
  });

  it('the coalescing map prunes: a written keepalive drops every entry past its window', () => {
    let t = 10_000;
    const { relay } = parked(undefined, () => t);
    const map = keepaliveMap(relay, 'ws-a');
    expect([...map]).toEqual([[K('ws-a'), 10_000]]);

    t += 500;
    relay.routeKeepalive('sbx-1', 'ws-b');
    expect([...map.keys()]).toEqual([K('ws-a'), K('ws-b')]); // ws-a is 500 ms old: inside its window
    t += 200;
    relay.routeKeepalive('sbx-1', 'ws-a'); // coalesced: nothing written, so nothing pruned or moved
    expect([...map]).toEqual([
      [K('ws-a'), 10_000],
      [K('ws-b'), 10_500],
    ]);
    t += 300;
    relay.routeKeepalive('sbx-1', 'ws-c'); // ws-a is 1 000 ms old, past its window; ws-b is not
    expect([...map]).toEqual([
      [K('ws-b'), 10_500],
      [K('ws-c'), 11_000],
    ]);
    t += 5_000;
    relay.routeKeepalive('sbx-1', 'ws-d'); // both left long ago: the map holds only the last
    expect([...map]).toEqual([[K('ws-d'), 16_000]]);
  });

  it('a failed write puts no entry in the coalescing map: it opens no window', () => {
    let t = 10_000;
    let fail = false;
    const { relay } = parked(
      (f) => {
        if (f.keepalive && fail) throw new Error('write after end');
      },
      () => t,
    );
    const map = keepaliveMap(relay, 'ws-a');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fail = true;
      t += 2_000;
      relay.routeKeepalive('sbx-1', 'ws-b'); // tried, and failed
      expect(err).toHaveBeenCalledTimes(1);
      expect(map.has(K('ws-b'))).toBe(false);
    } finally {
      err.mockRestore();
    }
  });

  it('a write that throws is caught: fire-and-forget, the caller still answers OK', () => {
    const { relay, s } = parked((f) => {
      if (f.keepalive) throw new Error('write after end');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => relay.routeKeepalive('sbx-1', 'wsk')).not.toThrow();
      expect(err).toHaveBeenCalledTimes(1);
    } finally {
      err.mockRestore();
    }
    // The stream is left as it was: the next frame still goes out.
    const p = relay.routeLeaseControl('sbx-1', STATUS, 60_000);
    const ctlId = s.written.at(-1).leaseControl.ctlId;
    s.emit('data', { leaseResult: { ctlId, error: '' } });
    return expect(p).resolves.toMatchObject({ ctlId });
  });
});

// Relay.routeHint: where a hint goes, and what hintCounts says about the ones that went nowhere
// (lease hints spec §3.1, "drops and counts").
const REQUEST = Uint8Array.from([0x0a, 0x01, 0x73, 0x98, 0x06, 0x01]);

describe('relay routeHint', () => {
  it('writes one frame with the given workspace and the request bytes, and counts it', () => {
    const { relay, s } = parked(undefined, undefined, [LEASE_HINTS_CAPABILITY]);
    relay.routeHint('sbx-1', 'sbx-aaaa', REQUEST, 'exec');
    expect(s.written.filter((f) => f.hint)).toEqual([
      { hint: { workspaceKey: 'sbx-aaaa', hint: REQUEST } },
    ]);
    expect(relay.hintCounts()).toEqual({
      receivedExec: 1,
      receivedLeaseHint: 0,
      forwarded: 1,
      noWorker: 0,
      noCapability: 0,
      writeFailed: 0,
      rateLimited: 0,
    });
  });

  it('drops and counts a hint for a worker without the capability, or for no worker', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { relay, s } = parked(undefined, undefined, ['sbx:release-v1']);
      relay.routeHint('sbx-1', 'sbx-aaaa', REQUEST, 'exec');
      relay.routeHint('sbx-1', 'sbx-aaaa', REQUEST, 'exec');
      relay.routeHint('sbx-unattached', 'sbx-bbbb', REQUEST, 'exec');
      expect(s.written.filter((f) => f.hint)).toEqual([]);
      expect(relay.hintCounts()).toMatchObject({ forwarded: 0, noCapability: 2, noWorker: 1 });
      // Said once per attach, not once per hint.
      expect(err.mock.calls.map((c) => String(c[0]))).toEqual([
        "lease hints for sandbox 'sbx-1' dropped: its worker does not advertise sbx:lease-hints-v1",
      ]);
    } finally {
      err.mockRestore();
    }
  });

  it(`passes at most ${LEASE_HINTS_PER_WINDOW} hints a window per workspace; the rest are counted`, () => {
    let t = 10_000;
    const { relay, s } = parked(undefined, () => t, [LEASE_HINTS_CAPABILITY]);
    const hints = (ws: string) => s.written.filter((f) => f.hint?.workspaceKey === ws).length;
    for (let i = 0; i <= LEASE_HINTS_PER_WINDOW; i++)
      relay.routeHint('sbx-1', 'ws', REQUEST, 'exec');
    expect(hints('ws')).toBe(LEASE_HINTS_PER_WINDOW);
    expect(relay.hintCounts()).toMatchObject({ forwarded: LEASE_HINTS_PER_WINDOW, rateLimited: 1 });
    // Another workspace on the same worker has its own budget.
    relay.routeHint('sbx-1', 'ws-other', REQUEST, 'exec');
    expect(hints('ws-other')).toBe(1);
    // A new window, a new budget.
    t += LEASE_HINT_WINDOW_MS;
    relay.routeHint('sbx-1', 'ws', REQUEST, 'exec');
    expect(hints('ws')).toBe(LEASE_HINTS_PER_WINDOW + 1);
  });

  it('a write that throws is counted and not thrown: the caller is answered OK either way', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { relay } = parked(
      (f) => {
        if (f.hint) throw new Error('write after end');
      },
      undefined,
      [LEASE_HINTS_CAPABILITY],
    );
    try {
      expect(() => relay.routeHint('sbx-1', 'sbx-aaaa', REQUEST, 'exec')).not.toThrow();
      expect(relay.hintCounts()).toMatchObject({ forwarded: 0, writeFailed: 1 });
    } finally {
      err.mockRestore();
    }
  });

  it('logs the totals since start, by token scope, one timer per window', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      let wall = 1_000;
      const { relay, live } = parked(undefined, undefined, [LEASE_HINTS_CAPABILITY], () => wall);
      wall = 5_000;
      relay.routeHint('sbx-1', 'ws', REQUEST, 'exec');
      relay.routeHint('sbx-1', 'ws', REQUEST, 'lease-hint');
      relay.routeHint('sbx-gone', 'ws', REQUEST, 'lease-hint');
      // One timer for the window, not one per hint, and it does not hold the process up.
      expect([...live].map((h) => [h.ms, h.unrefd])).toEqual([[LEASE_HINT_LOG_MS, true]]);
      expect(log).not.toHaveBeenCalled();
      wall = 61_000;
      fireAll(live);
      relay.routeHint('sbx-gone', 'ws', REQUEST, 'exec');
      wall = 121_000;
      fireAll(live);
      // Nothing since the last line: no timer, and no line, drain's included.
      expect(live.size).toBe(0);
      await relay.drain(0);
      expect(log.mock.calls.map((c) => String(c[0]))).toEqual([
        'lease hint counts: started_ms=1000 now_ms=61000 received_exec=1 received_lease_hint=2 forwarded=2 no_worker=1 no_capability=0 rate_limited=0 write_failed=0',
        'lease hint counts: started_ms=1000 now_ms=121000 received_exec=2 received_lease_hint=2 forwarded=2 no_worker=2 no_capability=0 rate_limited=0 write_failed=0',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('drain logs the totals before its teardown, and nothing after', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { relay, live } = parked(undefined, undefined, [LEASE_HINTS_CAPABILITY], () => 7);
      relay.routeHint('sbx-1', 'ws', REQUEST, 'exec');
      const drained = relay.drain(0);
      expect(log).toHaveBeenCalledTimes(1);
      await drained;
      expect(live.size).toBe(0);
      relay.routeHint('sbx-1', 'ws', REQUEST, 'exec');
      expect(live.size).toBe(0);
      expect(log.mock.calls.map((c) => String(c[0]))).toEqual([
        'lease hint counts: started_ms=7 now_ms=7 received_exec=1 received_lease_hint=0 forwarded=1 no_worker=0 no_capability=0 rate_limited=0 write_failed=0',
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe('relay routeKeepalive session cap', () => {
  it(`coalesces apart at most ${LEASE_KEEPALIVE_MAX_SESSIONS} sessions a window per workspace; the rest share one`, () => {
    let t = 10_000;
    const { relay, s } = parked(undefined, () => t);
    const frames = () => s.written.filter((f) => f.keepalive).length;
    for (let i = 0; i < LEASE_KEEPALIVE_MAX_SESSIONS + 50; i++)
      relay.routeKeepalive('sbx-1', 'ws', `s${i}`);
    // The first 64 sessions each get a frame; the 50 past them share the overflow, which gets one.
    expect(frames()).toBe(LEASE_KEEPALIVE_MAX_SESSIONS + 1);
    // Another workspace on the same worker has its own allowance.
    relay.routeKeepalive('sbx-1', 'ws-other', 's0');
    expect(frames()).toBe(LEASE_KEEPALIVE_MAX_SESSIONS + 2);
    // Next window: the old entries are past it, so new sessions get through again.
    t += 1_000;
    relay.routeKeepalive('sbx-1', 'ws', 'fresh');
    expect(frames()).toBe(LEASE_KEEPALIVE_MAX_SESSIONS + 3);
  });
});
