import { EventEmitter } from 'node:events';
import {
  credentials,
  makeGenericClientConstructor,
  type Client,
  type ClientDuplexStream,
} from '@grpc/grpc-js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SandboxWorkerService, type ServerFrame, type WorkerFrame } from '@moca/k8s-sandbox';
import type { RecordStore, SandboxRecord } from '@moca/harness';
import { installShutdownSignals, startRelay } from '../src/main.js';
import type { DetachMarks } from '../src/relay.js';
import { conditions } from './helpers/conditions.js';

// #453 acceptance: a graceful stop with two attached workers removes both presence records and writes
// both detach marks BEFORE the relay is down. Real grpc-js transport, so tryShutdown's wait on the
// long-lived Attach streams is exercised too: without the drain ending them, shutdown never returns.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const WorkerClient = makeGenericClientConstructor(SandboxWorkerService, 'SandboxWorker');

type AttachClient = Client & { attach: () => ClientDuplexStream<WorkerFrame, ServerFrame> };

function attach(
  addr: string,
  sandboxId: string,
  client = new WorkerClient(addr, credentials.createInsecure()) as unknown as AttachClient,
): { ended: Promise<void> } {
  const stream = client.attach();
  const ended = new Promise<void>((r) => {
    stream.on('end', () => r());
    stream.on('error', () => r());
  });
  stream.on('data', () => {});
  stream.write({
    hello: {
      sandboxId,
      labels: {},
      capabilities: [],
      image: '',
      arch: 'amd64',
      capacityMax: 1,
      trust: 'trusted',
    },
  } as WorkerFrame);
  closers.push(() => {
    stream.cancel();
    client.close();
  });
  return { ended };
}

/** Presence and detach stores whose removes and marks land only when `land` is called. */
function store() {
  const live = new Set<string>();
  const marked = new Set<string>();
  const held: Array<{ id: string; land: () => void }> = [];
  const seen = conditions();
  const hold = (id: string, fn: () => void) =>
    new Promise<void>((r) => {
      held.push({ id, land: () => r(fn()) });
      seen.changed();
    });
  const records: RecordStore = {
    put: async (r: SandboxRecord) => {
      live.add(r.sandboxId);
      seen.changed();
    },
    remove: (id: string) => hold(id, () => void live.delete(id)),
    list: async () => [],
  };
  const detach: DetachMarks = {
    mark: (id: string) => hold(id, () => void marked.add(id)),
    clear: async () => {},
  };
  /** Lands the held removes and marks for `id`, or every one. */
  const land = (id?: string) => {
    for (const h of held.filter((x) => id === undefined || x.id === id)) {
      held.splice(held.indexOf(h), 1);
      h.land();
    }
  };
  return {
    live,
    marked,
    records,
    detach,
    held,
    land,
    until: seen.until,
    untilLength: seen.untilLength,
  };
}

const settled = (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => (done = true));
  return () => done;
};
/** Lets every pending callback run, so a settle that is due has happened. */
const flush = () => new Promise((r) => setImmediate(r));

describe('relay graceful shutdown (#453)', () => {
  for (const split of [false, true]) {
    it(`removes both records and writes both marks before shutdown resolves (${split ? 'split' : 'one'} listener)`, async () => {
      const { live, marked, records, detach, held, land, until, untilLength } = store();
      const relay = await startRelay({
        port: 0,
        execAddr: split ? '127.0.0.1:0' : undefined,
        env: {},
        deps: { records, detach, validateToken: () => true, validateExecToken: () => true },
      });
      const addr = `127.0.0.1:${relay.port}`;
      // One connection, so the relay's ends of the two streams reach the workers in order.
      const client = new WorkerClient(
        addr,
        credentials.createInsecure(),
      ) as unknown as AttachClient;
      const w1 = attach(addr, 'sbx-1', client);
      const w2 = attach(addr, 'sbx-2', client);
      await until(() => live.size === 2);
      expect([...live].sort()).toEqual(['sbx-1', 'sbx-2']);

      const stopped = relay.shutdown();
      const done = settled(stopped);
      let w1Ended = false;
      void w1.ended.then(() => (w1Ended = true));
      // Two removes and two marks, held: the stop waits on them.
      await untilLength(held, 4);
      await flush();
      expect(done()).toBe(false);
      // sbx-2's land and its stream ends; sbx-1's stream, its writes still held, is still open.
      // Ended before its writes landed, it would have ended first.
      land('sbx-2');
      await w2.ended;
      expect(w1Ended).toBe(false);
      expect(done()).toBe(false);
      land('sbx-1');
      await stopped;

      expect(live.size).toBe(0);
      expect([...marked].sort()).toEqual(['sbx-1', 'sbx-2']);
      // The workers see their streams end, which is what sends them off to re-Hello.
      await w1.ended;
      await w2.ended;
    });
  }
});

describe('relay graceful shutdown with an attach stream that never sent a Hello (#462 review)', () => {
  it('still resolves promptly instead of waiting on the open stream', async () => {
    const { live, records, detach, held, land, until, untilLength } = store();
    const relay = await startRelay({
      port: 0,
      env: {},
      deps: { records, detach, validateToken: () => true, validateExecToken: () => true },
    });
    const addr = `127.0.0.1:${relay.port}`;
    const client = new WorkerClient(addr, credentials.createInsecure()) as unknown as AttachClient;
    const silent = client.attach();
    silent.on('error', () => {});
    silent.on('data', () => {});
    closers.push(() => {
      silent.cancel();
      client.close();
    });
    // A stream that has not arrived yet cannot hold the stop open. The server takes a connection's
    // calls in order, so the silent call has arrived once a later call on it is parked.
    attach(addr, 'sbx-later', client);
    await until(() => live.has('sbx-later'));

    // Held open by the silent stream, the stop would never resolve.
    const stopped = relay.shutdown();
    await untilLength(held, 2);
    land();
    await stopped;
  });
});

describe('installShutdownSignals', () => {
  function proc() {
    return new EventEmitter() as EventEmitter & NodeJS.Process;
  }
  /** An exit spy, and a promise of its first code. */
  function exitSpy() {
    let code!: (c: number) => void;
    const exited = new Promise<number>((r) => (code = r));
    return { exit: vi.fn((c: number) => code(c)), exited };
  }
  // The deadline is a global setTimeout, so the timers are faked.
  function fakeTimers() {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
  }

  it('on SIGTERM runs shutdown once and exits 0 after it settles, clearing the deadline', async () => {
    fakeTimers();
    const p = proc();
    let finish!: () => void;
    const shutdown = vi.fn(() => new Promise<void>((r) => (finish = r)));
    const { exit, exited } = exitSpy();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    installShutdownSignals(shutdown, { proc: p, exit, deadlineMs: 3_600_000 }); // never reached
    p.emit('SIGTERM');
    p.emit('SIGTERM');
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    finish();
    expect(await exited).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    log.mockRestore();
  });

  it('SIGINT works the same way', async () => {
    fakeTimers();
    const p = proc();
    const { exit, exited } = exitSpy();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    installShutdownSignals(async () => {}, { proc: p, exit, deadlineMs: 3_600_000 }); // never reached
    p.emit('SIGINT');
    expect(await exited).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    log.mockRestore();
  });

  it('exits 1 at the deadline when shutdown hangs', async () => {
    fakeTimers();
    const p = proc();
    const { exit, exited } = exitSpy();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    installShutdownSignals(() => new Promise(() => {}), { proc: p, exit, deadlineMs: 20 }); // timing: a fake timer's deadline
    p.emit('SIGTERM');
    vi.advanceTimersByTime(19);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(await exited).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('deadline'));
    log.mockRestore();
    err.mockRestore();
  });
});
