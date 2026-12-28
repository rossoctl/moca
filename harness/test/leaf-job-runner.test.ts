import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClaimWaitError,
  processOne,
  type ClaimedTurn,
  type LeafJobDeps,
} from '../src/leaf-job-runner.js';
import type { ClaimedEntry, WorkQueue } from '@moca/work-queue';
import type { LeafEnvelope, LeafResult } from '../src/run-leaf.js';
import type { TurnConfig } from '../src/run-turn.js';
import { DEADLINE_ABORT } from '../src/stop-reason.js';
import { nextTurn } from '@moca/test-utils';

const ENV = {
  sessionId: 'c0ffee00-0000-4000-8000-000000000001',
  prompt: 'go',
  owner: 'alice',
} as unknown as LeafEnvelope;

const CONFIG = { redisUrl: 'redis://127.0.0.1:6379', serverMode: true } as unknown as TurnConfig;

class FakeQueue implements WorkQueue {
  next: ClaimedEntry | null = null;
  acked: string[] = [];
  deferred: Array<[string, string, number]> = [];
  touched: string[] = [];
  /** Set false to play a heartbeat that finds the entry reclaimed by another worker. */
  stillOwned = true;
  async ensureGroup() {}
  async claim() {
    const n = this.next;
    this.next = null;
    return n;
  }
  async ack(id: string) {
    this.acked.push(id);
  }
  async defer(id: string, consumerId: string, retryCount: number) {
    this.deferred.push([id, consumerId, retryCount]);
  }
  async touch(id: string) {
    this.touched.push(id);
    return this.stillOwned;
  }
  async pending() {
    return 0;
  }
  async depth() {
    return { depth: 0, oldestAgeMs: 0 };
  }
  async deleteConsumer() {}
  async gcIdleConsumers() {
    return 0;
  }
  async reapDeadLetters() {
    return [];
  }
}

let queue: FakeQueue;
let store: Map<string, string>;
let finalized: Array<[string, string]>;
let deadLettered: string[];
let timers: Array<() => void>;

function deps(over: Partial<LeafJobDeps> = {}): LeafJobDeps {
  return {
    queue,
    consumerId: 'moca-host-w0',
    claimTurn: async () => ({ envelope: ENV, sessionId: 'sess-1', attempts: 1, config: CONFIG }),
    runLeaf: async () => ({ status: 'done' }) as LeafResult,
    finalize: async (turnId, status) => {
      finalized.push([turnId, status]);
    },
    deadLetter: async (turnId) => {
      deadLettered.push(turnId);
    },
    resultStore: {
      set: async (k: string, v: string) => void store.set(k, v),
      get: async (k: string) => store.get(k) ?? null,
    },
    ttlSeconds: 60,
    now: () => '2026-11-10T00:00:00.000Z',
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length - 1;
    },
    clearTimer: () => {},
    ...over,
  };
}

beforeEach(() => {
  queue = new FakeQueue();
  store = new Map();
  finalized = [];
  deadLettered = [];
  timers = [];
});

const entry = (over: Partial<ClaimedEntry> = {}): ClaimedEntry => ({
  entryId: '1-0',
  turnId: 't-1',
  deliveryCount: 1,
  reclaimed: false,
  ...over,
});

describe('processOne', () => {
  it('is idle when there is nothing to claim', async () => {
    expect(await processOne(deps())).toEqual({ kind: 'idle' });
  });

  it('runs the leaf, writes the result under the TURN session id and turn id, finalizes, acks', async () => {
    queue.next = entry();
    const out = await processOne(deps());
    expect(out).toEqual({ kind: 'completed', turnId: 't-1', status: 'done', reclaimed: false });
    expect([...store.keys()]).toEqual(['leaf:result:sess-1:t-1']);
    expect(finalized).toEqual([['t-1', 'done']]);
    expect(queue.acked).toEqual(['1-0']);
  });

  it('keys two turns on one session apart, so neither overwrites the other (§4.3)', async () => {
    queue.next = entry({ entryId: '1-0', turnId: 't-1' });
    await processOne(deps());
    queue.next = entry({ entryId: '2-0', turnId: 't-2' });
    await processOne(deps());
    expect([...store.keys()].sort()).toEqual(['leaf:result:sess-1:t-1', 'leaf:result:sess-1:t-2']);
  });

  it('records the envelope session id on the result for caller correlation', async () => {
    queue.next = entry();
    await processOne(deps());
    const rec = JSON.parse(store.get('leaf:result:sess-1:t-1')!);
    expect(rec.sessionId).toBe(ENV.sessionId);
    expect(rec.status).toBe('done');
  });

  it('reports reclaimed so the loop can count a redelivery', async () => {
    queue.next = entry({ reclaimed: true, deliveryCount: 2 });
    expect(await processOne(deps())).toMatchObject({ kind: 'completed', reclaimed: true });
  });

  it('passes the delivery count to the claim so attempts is stamped from it', async () => {
    queue.next = entry({ deliveryCount: 3 });
    const claimTurn = vi.fn(async () => ({
      envelope: ENV,
      sessionId: 'sess-1',
      attempts: 3,
      config: CONFIG,
    }));
    await processOne(deps({ claimTurn }));
    expect(claimTurn).toHaveBeenCalledWith('t-1', 3);
  });

  it('runs the leaf with the config from THIS claim, not a loop-wide one', async () => {
    queue.next = entry();
    const runLeaf = vi.fn(async () => ({ status: 'done' }) as LeafResult);
    await processOne(deps({ runLeaf }));
    expect(runLeaf).toHaveBeenCalledWith(ENV, CONFIG, expect.any(AbortSignal));
  });

  it('dead-letters past maxAttempts without claiming a credential or running the leaf', async () => {
    queue.next = entry({ deliveryCount: 4 });
    const claimTurn = vi.fn();
    const runLeaf = vi.fn();
    const out = await processOne(deps({ claimTurn, runLeaf, maxAttempts: 3 }));
    expect(out).toEqual({ kind: 'dead_lettered', turnId: 't-1', reclaimed: false });
    expect(claimTurn).not.toHaveBeenCalled();
    expect(runLeaf).not.toHaveBeenCalled();
    expect(deadLettered).toEqual(['t-1']);
    expect(queue.acked).toEqual(['1-0']);
  });

  it('acks and drops a malformed entry with no turn id', async () => {
    queue.next = entry({ turnId: '' });
    const out = await processOne(deps());
    expect(out).toEqual({ kind: 'dead_lettered', turnId: '', reclaimed: false });
    expect(deadLettered).toEqual([]); // no record to finalize
    expect(queue.acked).toEqual(['1-0']);
  });

  it('reports reclaimed on a dead letter too: a reclaimed entry that dies is the signal', async () => {
    queue.next = entry({ deliveryCount: 4, reclaimed: true });
    const out = await processOne(deps({ maxAttempts: 3 }));
    expect(out).toMatchObject({ kind: 'dead_lettered', reclaimed: true });
  });

  it('acks and refuses when the turn is cancelled or already terminal', async () => {
    queue.next = entry();
    const runLeaf = vi.fn();
    const out = await processOne(deps({ claimTurn: async () => null, runLeaf }));
    expect(out).toEqual({ kind: 'refused', turnId: 't-1', reclaimed: false });
    expect(runLeaf).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(finalized).toEqual([]);
    expect(queue.acked).toEqual(['1-0']); // not left pending: re-reading it forever is the bug
  });

  it('redelivers a retryable failure with no result, no finalize and no ack', async () => {
    queue.next = entry();
    const runLeaf = async () => ({ status: 'failed', reason: 'saturated' }) as LeafResult;
    const out = await processOne(deps({ runLeaf }));
    expect(out).toEqual({ kind: 'redelivered', turnId: 't-1', reclaimed: false });
    expect(store.size).toBe(0);
    expect(finalized).toEqual([]);
    expect(queue.acked).toEqual([]);
  });

  it('completes a non-retryable failure: result, finalize, ack', async () => {
    queue.next = entry();
    const runLeaf = async () => ({ status: 'failed', reason: 'bad_inputs' }) as LeafResult;
    const out = await processOne(deps({ runLeaf }));
    expect(out).toMatchObject({ kind: 'completed', status: 'failed' });
    expect(finalized).toEqual([['t-1', 'failed']]);
    expect(queue.acked).toEqual(['1-0']);
  });

  // #392: the finalize dep is handed the leaf's reason and gate summary, because the owner's event
  // stream is the only place a client reads them without a second request -- and the dep's own
  // status argument cannot say why a turn failed.
  it.each([
    [
      { status: 'failed', reason: 'workload_sandbox_unavailable' },
      { reason: 'workload_sandbox_unavailable' },
    ],
    [
      { status: 'paused', gateId: 1, gate: { summary: 'rm -rf /', proposed_action: 'refuse' } },
      { gate: 'rm -rf /' },
    ],
    [{ status: 'done', verdict: {} }, undefined],
  ] as const)('hands finalize the detail of a %o leaf', async (result, detail) => {
    queue.next = entry();
    const detailed: Array<unknown> = [];
    await processOne(
      deps({
        runLeaf: async () => result as unknown as LeafResult,
        finalize: async (_t, _s, d) => void detailed.push(d),
      }),
    );
    expect(detailed).toEqual([detail]);
  });

  it('writes the result before finalizing, so no terminal record lacks a result', async () => {
    queue.next = entry();
    const order: string[] = [];
    const d = deps({
      resultStore: {
        set: async (k: string, v: string) => {
          order.push('result');
          store.set(k, v);
        },
        get: async () => null,
      },
      finalize: async () => void order.push('finalize'),
    });
    await processOne(d);
    expect(order).toEqual(['result', 'finalize']);
  });

  it('touches the entry on each heartbeat tick while the leaf runs', async () => {
    queue.next = entry();
    await processOne(deps());
    expect(timers).toHaveLength(1);
    timers[0]!();
    await Promise.resolve();
    expect(queue.touched).toEqual(['1-0']);
  });

  // `touch` refuses to steal an entry back once another worker has reclaimed it, so a false return
  // means this leaf is a duplicate. Nothing can abort runLeaf, so the log is the only trace.
  it('logs loudly when a heartbeat finds the entry no longer this worker s', async () => {
    queue.next = entry();
    queue.stillOwned = false;
    const log = vi.fn();
    await processOne(deps({ log }));
    timers[0]!();
    for (let i = 0; i < 3; i++) await nextTurn();
    expect(log.mock.calls.flat().join(' ')).toContain('1-0');
  });

  // The duplicate's output must not reach the owner's turn: the result SET is unconditional (so
  // finishing second would pair the owner's `done` with this body), and XACK takes no consumer (so
  // acking would retire the OWNER's pending entry and with it the redelivery that covers its death).
  it('discards a run whose entry was reclaimed mid-leaf: no result, no finalize, no ack', async () => {
    queue.next = entry();
    queue.stillOwned = false;
    const out = await processOne(
      deps({
        log: vi.fn(),
        // The beat the real loop fires on its timer, fired from inside the leaf instead: the loss
        // has to be discovered while runLeaf is still running for the flag to matter.
        runLeaf: async () => {
          timers[0]!();
          for (let i = 0; i < 3; i++) await nextTurn();
          return { status: 'done' } as LeafResult;
        },
      }),
    );
    expect(out).toEqual({ kind: 'lost', turnId: 't-1', reclaimed: false });
    expect([...store.keys()]).toEqual([]);
    expect(finalized).toEqual([]);
    expect(queue.acked).toEqual([]);
  });

  it('says nothing on a heartbeat that still owns the entry', async () => {
    queue.next = entry();
    const log = vi.fn();
    await processOne(deps({ log }));
    timers[0]!();
    for (let i = 0; i < 3; i++) await nextTurn();
    expect(log).not.toHaveBeenCalled();
  });

  it('swallows a touch rejection on a heartbeat tick: a destroyed-client heartbeat must not kill the process', async () => {
    // Reproduces stop() racing an in-flight leaf: the queue client can be destroyed while this
    // leaf's heartbeat is still armed, so the next tick's touch() rejects ClientClosedError. The
    // tick is a bare `void`, so an unguarded rejection here becomes an unhandled rejection, which
    // ends the process under Node's default --unhandled-rejections=throw -- taking down healthy
    // sync traffic with it. A missed touch is safe to swallow: the entry simply becomes
    // reclaimable after minIdleMs.
    queue.next = entry();
    queue.touch = async () => {
      throw new Error('ClientClosedError: The client is closed');
    };
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await processOne(deps());
      expect(timers).toHaveLength(1);
      timers[0]!();
      // Flush several microtask turns: an unguarded rejection surfaces as 'unhandledRejection'
      // once nothing has attached a handler by the end of the current tick.
      for (let i = 0; i < 5; i++) await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('clears the heartbeat and rethrows when the leaf throws, leaving the entry pending', async () => {
    queue.next = entry();
    const clearTimer = vi.fn();
    const runLeaf = async () => {
      throw new Error('sandbox gone');
    };
    await expect(processOne(deps({ runLeaf, clearTimer }))).rejects.toThrow('sandbox gone');
    expect(clearTimer).toHaveBeenCalledTimes(1);
    expect(queue.acked).toEqual([]);
    expect(store.size).toBe(0);
  });

  // Per-owner fairness (#391).
  describe('admitOwner', () => {
    it('defers an entry whose owner is at cap: no credential, no run, no ack', async () => {
      // A CURRENT stream id, because the defer ceiling reads the id's millisecond part: the shared
      // fixture's '1-0' is an entry enqueued at the epoch, which is the next test's case.
      const fresh = `${Date.now()}-0`;
      queue.next = entry({ entryId: fresh, deliveryCount: 2 });
      const claimTurn = vi.fn();
      const runLeaf = vi.fn();
      const out = await processOne(deps({ admitOwner: async () => null, claimTurn, runLeaf }));
      expect(out).toEqual({ kind: 'deferred', turnId: 't-1', reclaimed: false });
      expect(claimTurn).not.toHaveBeenCalled();
      expect(runLeaf).not.toHaveBeenCalled();
      expect(queue.acked).toEqual([]); // acking would lose the turn outright
      expect(finalized).toEqual([]);
      // deliveryCount - 1: the counter goes back to what it read BEFORE this delivery, so three
      // deferrals cannot dead-letter a turn whose only sin is a busy owner.
      expect(queue.deferred).toEqual([[fresh, 'moca-host-w0', 1]]);
    });

    // Nothing else bounds the number of deferrals -- each one refunds the attempt budget -- so an
    // owner who never frees a slot would starve their own queued turns forever.
    it("runs an entry deferred past the ceiling, over its owner's share", async () => {
      queue.next = entry(); // entryId '1-0': enqueued at the epoch, so older than any ceiling
      const logged: string[] = [];
      const out = await processOne(
        deps({ admitOwner: async () => null, log: (m) => logged.push(m) }),
      );
      expect(out).toMatchObject({ kind: 'completed', turnId: 't-1' });
      expect(queue.deferred).toEqual([]);
      expect(queue.acked).toEqual(['1-0']);
      expect(logged.join('\n')).toContain('deferred past the ceiling');
    });

    // A Redis blip mid-hand-back used to propagate out of processOne, so the drain loop saw the
    // whole claim fail. The entry is in this consumer's PEL either way and comes back via
    // XAUTOCLAIM, so the outcome is still `deferred` -- but the attempt refund is lost, which is
    // why it is logged rather than swallowed.
    it('survives a hand-back that throws: still deferred, logged, no run, no ack', async () => {
      const fresh = `${Date.now()}-0`;
      queue.next = entry({ entryId: fresh, deliveryCount: 2 });
      queue.defer = async () => {
        throw new Error('READONLY You can’t write against a read only replica');
      };
      const logged: string[] = [];
      const runLeaf = vi.fn();
      const out = await processOne(
        deps({ admitOwner: async () => null, runLeaf, log: (m) => logged.push(m) }),
      );
      expect(out).toEqual({ kind: 'deferred', turnId: 't-1', reclaimed: false });
      expect(runLeaf).not.toHaveBeenCalled();
      expect(queue.acked).toEqual([]); // acking would lose the turn outright
      expect(finalized).toEqual([]);
      expect(logged.join('\n')).toContain('hand-back failed');
      expect(logged.join('\n')).toContain('this delivery charged');
    });

    it('keeps deferring while the entry is younger than the ceiling', async () => {
      queue.next = entry();
      const out = await processOne(
        deps({ admitOwner: async () => null, deferCeilingMs: Infinity }),
      );
      expect(out).toMatchObject({ kind: 'deferred' });
    });

    it('holds the owner slot across the run and releases it once', async () => {
      queue.next = entry();
      const release = vi.fn();
      let heldDuringRun = false;
      const out = await processOne(
        deps({
          admitOwner: async () => release,
          runLeaf: async () => {
            heldDuringRun = release.mock.calls.length === 0;
            return { status: 'done' } as LeafResult;
          },
        }),
      );
      expect(out).toMatchObject({ kind: 'completed' });
      expect(heldDuringRun).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
    });

    // A leaked slot is permanent: the counter is in-process, so an owner whose turns throw would
    // lose their async concurrency for the life of the worker.
    it('releases the owner slot when the leaf throws', async () => {
      queue.next = entry();
      const release = vi.fn();
      const d = deps({
        admitOwner: async () => release,
        runLeaf: async () => {
          throw new Error('sandbox gone');
        },
      });
      await expect(processOne(d)).rejects.toThrow('sandbox gone');
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('never asks for a slot for an entry that is already dead-lettered', async () => {
      queue.next = entry({ deliveryCount: 4 });
      const admitOwner = vi.fn();
      await processOne(deps({ admitOwner, maxAttempts: 3 }));
      expect(admitOwner).not.toHaveBeenCalled();
    });
  });

  // The watchdog (#391). `timers[0]` is the touch beat; `timers[1]` is the watchdog, armed
  // only when there is something for it to watch.
  describe('cancel and deadline', () => {
    const claimedWith =
      (over: Partial<ClaimedTurn> = {}) =>
      async () => ({
        envelope: ENV,
        sessionId: 'sess-1',
        attempts: 1,
        config: CONFIG,
        ...over,
      });

    /** The real loop's tick, fired by hand, then its fire-and-forget poll flushed. */
    const tick = async (i: number) => {
      timers[i]!();
      for (let n = 0; n < 3; n++) await nextTurn();
    };

    it('arms no watchdog when nothing can abort the leaf', async () => {
      queue.next = entry();
      await processOne(deps());
      expect(timers).toHaveLength(1);
    });

    it('aborts the running leaf when a watchdog tick finds a cancel request', async () => {
      queue.next = entry();
      let asked = false; // false for the pre-run check, true from the first tick on
      let seen: AbortSignal | undefined;
      const out = await processOne(
        deps({
          cancelRequested: async () => asked,
          runLeaf: async (_env, _config, signal) => {
            seen = signal;
            asked = true;
            await tick(1);
            return (signal.aborted ? { status: 'aborted' } : { status: 'done' }) as LeafResult;
          },
        }),
      );
      expect(seen!.reason).toBe('cancelled');
      expect(out).toMatchObject({ kind: 'completed', status: 'aborted' });
      // 'aborted' has no turn state of its own: `asyncFinalizeState` maps it to `cancelled`.
      expect(finalized).toEqual([['t-1', 'aborted']]);
      expect(queue.acked).toEqual(['1-0']);
    });

    // A record that already carries the flag is retired BEFORE the claim handshake: no credential is
    // minted, no sandbox is leased, no timer is armed, and the owner's fairness slot is never taken.
    it('finalizes a turn that already carries the flag without claiming or running it', async () => {
      queue.next = entry();
      const claimTurn = vi.fn(async () => ({
        envelope: ENV,
        sessionId: 'sess-1',
        attempts: 1,
        config: CONFIG,
      }));
      const runLeaf = vi.fn(async () => ({ status: 'done' }) as LeafResult);
      const admitOwner = vi.fn(async () => () => {});
      const out = await processOne(
        deps({ cancelRequested: async () => true, claimTurn, runLeaf, admitOwner }),
      );
      expect(out).toEqual({ kind: 'refused', turnId: 't-1', reclaimed: false });
      expect(claimTurn).not.toHaveBeenCalled();
      expect(runLeaf).not.toHaveBeenCalled();
      expect(admitOwner).not.toHaveBeenCalled();
      expect(timers).toHaveLength(0);
      // `asyncFinalizeState` maps 'aborted' to `cancelled`, and the entry leaves the PEL for good.
      expect(finalized).toEqual([['t-1', 'aborted']]);
      expect(queue.acked).toEqual(['1-0']);
      expect([...store.keys()]).toEqual([]);
    });

    it('keeps running when the cancel poll itself fails: a Redis blip must not cancel a turn', async () => {
      queue.next = entry();
      let seen: AbortSignal | undefined;
      const out = await processOne(
        deps({
          cancelRequested: async () => {
            throw new Error('ClientClosedError: The client is closed');
          },
          runLeaf: async (_env, _config, signal) => {
            seen = signal;
            await tick(1);
            return { status: 'done' } as LeafResult;
          },
        }),
      );
      expect(seen!.aborted).toBe(false);
      expect(out).toMatchObject({ kind: 'completed', status: 'done' });
    });

    it('aborts with the deadline reason once turnExp has passed, so the leaf fails budget not cancelled', async () => {
      queue.next = entry();
      const runLeaf = vi.fn(async (_e: LeafEnvelope, _c: TurnConfig, signal: AbortSignal) => {
        expect(signal.reason).toBe(DEADLINE_ABORT);
        return { status: 'failed', reason: 'budget' } as LeafResult;
      });
      const out = await processOne(
        deps({ claimTurn: claimedWith({ turnExp: Math.floor(Date.now() / 1000) - 1 }), runLeaf }),
      );
      expect(runLeaf).toHaveBeenCalledTimes(1);
      expect(out).toMatchObject({ kind: 'completed', status: 'failed' });
      expect(finalized).toEqual([['t-1', 'failed']]);
    });

    it('aborts mid-leaf on the tick that crosses turnExp', async () => {
      queue.next = entry();
      let seen: AbortSignal | undefined;
      // One second out: the pre-run check passes, so the watchdog is armed, and the tick below runs
      // after the fake clock has moved past it.
      const turnExp = Math.floor(Date.now() / 1000) + 1;
      const nowSpy = vi.spyOn(Date, 'now');
      try {
        await processOne(
          deps({
            claimTurn: claimedWith({ turnExp }),
            runLeaf: async (_env, _config, signal) => {
              seen = signal;
              nowSpy.mockReturnValue(turnExp * 1000 + 1);
              await tick(1);
              return { status: 'failed', reason: 'budget' } as LeafResult;
            },
          }),
        );
      } finally {
        nowSpy.mockRestore();
      }
      expect(seen!.reason).toBe(DEADLINE_ABORT);
    });

    it('clears both timers when the leaf throws', async () => {
      queue.next = entry();
      const clearTimer = vi.fn();
      const d = deps({
        cancelRequested: async () => false,
        clearTimer,
        runLeaf: async () => {
          throw new Error('sandbox gone');
        },
      });
      await expect(processOne(d)).rejects.toThrow('sandbox gone');
      expect(timers).toHaveLength(2);
      expect(clearTimer).toHaveBeenCalledTimes(2);
    });
  });
});

// A claim the control plane refuses with a wait (503 host_unavailable while the session's worker is
// migrated or its build drained, host failover plan 5 Task 8 re-review): the turn waits it out
// rather than spend its attempts, so a migration up to the copy bound does not dead-letter it.
describe('a claim refused with a wait (ClaimWaitError)', () => {
  beforeEach(() => {
    queue = new FakeQueue();
    store = new Map();
    finalized = [];
    deadLettered = [];
    timers = [];
  });

  it('hands the entry back with its attempt refunded: not run, not acked, not dead-lettered', async () => {
    const fresh = `${Date.now()}-0`;
    queue.next = entry({ entryId: fresh, deliveryCount: 3 });
    const runLeaf = vi.fn();
    const out = await processOne(
      deps({
        claimTurn: async () => {
          throw new ClaimWaitError('migrating', 5);
        },
        runLeaf,
      }),
    );
    expect(out).toEqual({ kind: 'deferred', turnId: 't-1', reclaimed: false });
    expect(queue.deferred).toEqual([[fresh, 'moca-host-w0', 2]]);
    expect(queue.acked).toEqual([]);
    expect(runLeaf).not.toHaveBeenCalled();
    expect(deadLettered).toEqual([]);
  });

  it('past the ceiling it is charged as any failed claim: rethrown, the entry left pending', async () => {
    queue.next = entry(); // '1-0': enqueued at the epoch, older than any ceiling
    await expect(
      processOne(
        deps({
          claimTurn: async () => {
            throw new ClaimWaitError('migrating', 5);
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ClaimWaitError);
    expect(queue.deferred).toEqual([]);
    expect(queue.acked).toEqual([]);
  });

  it('another claim failure is still charged: rethrown, no hand-back', async () => {
    queue.next = entry({ entryId: `${Date.now()}-0` });
    await expect(
      processOne(
        deps({
          claimTurn: async () => {
            throw new Error('control plane unreachable');
          },
        }),
      ),
    ).rejects.toThrow('unreachable');
    expect(queue.deferred).toEqual([]);
  });
});
