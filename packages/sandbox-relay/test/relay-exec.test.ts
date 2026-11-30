import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Exec, ExecKind } from '@moca/k8s-sandbox';
import { createRelay, LEASE_PROCESSES_CAPABILITY, WORKER_WITHOUT_PROCESSES } from '../src/relay.js';
import type { RecordStore } from '@moca/harness';
import { conditions } from './helpers/conditions.js';

const records: RecordStore = { put: async () => {}, remove: async () => {}, list: async () => [] };

/** Fake bidi Attach stream; `until` resolves once `pred` holds, re-checked at each relay write. */
function fakeAttach() {
  const seen = conditions();
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: () => string[] };
    write: (f: any) => void;
    end: () => void;
    written: any[];
    emitData: (f: any) => void;
    until: (pred: () => boolean) => Promise<void>;
  };
  s.metadata = { get: () => [] };
  s.written = [];
  s.write = (f) => {
    s.written.push(f);
    seen.changed();
  };
  s.until = seen.until;
  s.end = () => s.emit('end');
  s.emitData = (f) => s.emit('data', f);
  return s;
}

describe('relay Exec/Abort routing', () => {
  it("routes Exec to the worker and yields the worker's ExecEvents back", async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData({
      hello: {
        sandboxId: 'sbx-1',
        labels: {},
        capabilities: [],
        image: '',
        arch: 'amd64',
        capacityMax: 1,
        trust: 'trusted',
      },
    });

    const events: any[] = [];
    const pump = (async () => {
      for await (const ev of relay.routeExec(
        'sbx-1',
        Exec.fromPartial({
          reqId: 1,
          command: 'echo hi',
          stdin: new Uint8Array(),
          timeoutS: 0,
          streaming: true,
          workspaceKey: '',
        }),
      ))
        events.push(ev);
    })();

    // The relay should have sent a ServerFrame{exec} to the worker.
    await s.until(() => s.written.at(-1)?.exec?.reqId === 1);
    // Worker replies with a chunk then end.
    s.emitData({ chunk: { reqId: 1, data: Buffer.from('hi'), stream: 1 } });
    s.emitData({ end: { reqId: 1, exitCode: 0 } });
    await pump;
    expect(
      events.map((e) => e.chunk?.data && Buffer.from(e.chunk.data).toString()).filter(Boolean),
    ).toContain('hi');
    expect(events.at(-1).end.exitCode).toBe(0);
  });

  it('Abort sends ServerFrame{abort} to the worker', async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData({
      hello: {
        sandboxId: 'sbx-1',
        labels: {},
        capabilities: [],
        image: '',
        arch: 'amd64',
        capacityMax: 1,
        trust: 'trusted',
      },
    });
    relay.routeAbort('sbx-1', 5);
    expect(s.written.at(-1)?.abort?.reqId).toBe(5);
  });

  it('Exec for an absent sandboxId throws', async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    await expect(async () => {
      for await (const _ of relay.routeExec(
        'ghost',
        Exec.fromPartial({
          reqId: 1,
          command: 'x',
          stdin: new Uint8Array(),
          timeoutS: 0,
          streaming: true,
          workspaceKey: '',
        }),
      ))
        void _;
    }).rejects.toThrow(/no live worker/);
  });

  it('worker disconnect mid-exec fails the in-flight routeExec generator fast', async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData({
      hello: {
        sandboxId: 'sbx-1',
        labels: {},
        capabilities: [],
        image: '',
        arch: 'amd64',
        capacityMax: 1,
        trust: 'trusted',
      },
    });

    const events: any[] = [];
    let finished = false;
    const pump = (async () => {
      for await (const ev of relay.routeExec(
        'sbx-1',
        Exec.fromPartial({
          reqId: 1,
          command: 'sleep 100',
          stdin: new Uint8Array(),
          timeoutS: 0,
          streaming: true,
          workspaceKey: '',
        }),
      ))
        events.push(ev);
      finished = true;
    })();

    // Wait until routeExec has registered its sink and written the ServerFrame{exec}
    // to the worker -- i.e. the exec is genuinely in-flight and parked awaiting frames.
    await s.until(() => s.written.at(-1)?.exec?.reqId === 1);

    // Worker disconnects (stream "end") before ever sending a chunk/end/error frame.
    s.end();

    // Without the fix, nothing ever notifies the parked generator's internal
    // await, so this would hang until the test's own timeout.
    await pump;
    expect(finished).toBe(true);

    expect(events.at(-1)?.error?.message).toBe('worker disconnected');
    // The sink must have been cleaned up (routeExec's finally ran) -- no leak.
    expect(relay.parked()).not.toContain('sbx-1');
  });

  it('refuses a second in-flight exec with the same req_id instead of overwriting the first', async () => {
    // Sinks are keyed by req_id per parked session, so an overwrite silently detaches
    // the first caller (it then hangs to its own deadline) and hands its frames to the
    // second. Failing loudly is strictly better than cross-talk (#179).
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData({
      hello: {
        sandboxId: 'sbx-1',
        labels: {},
        capabilities: [],
        image: '',
        arch: 'amd64',
        capacityMax: 1,
        trust: 'trusted',
      },
    });

    const events: any[] = [];
    const pump = (async () => {
      for await (const ev of relay.routeExec(
        'sbx-1',
        Exec.fromPartial({
          reqId: 7,
          command: 'sleep 5',
          stdin: new Uint8Array(),
          timeoutS: 0,
          streaming: true,
          workspaceKey: '',
        }),
      ))
        events.push(ev);
    })();

    // Wait until the first exec's sink is registered and its ServerFrame{exec} written,
    // i.e. it is genuinely in-flight, before the duplicate arrives.
    await s.until(() => s.written.at(-1)?.exec?.reqId === 7);

    await expect(
      (async () => {
        for await (const _ of relay.routeExec(
          'sbx-1',
          Exec.fromPartial({
            reqId: 7,
            command: 'echo hi',
            stdin: new Uint8Array(),
            timeoutS: 0,
            streaming: true,
            workspaceKey: '',
          }),
        ))
          void _;
      })(),
    ).rejects.toThrow(/req_id 7 already in flight/);

    // Clean up the first generator so the test doesn't leak a pending pump.
    s.emitData({ end: { reqId: 7, exitCode: 0 } });
    await pump;
  });

  it('forwards workspace_key to the worker unchanged', async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData({
      hello: {
        sandboxId: 'sbx-1',
        labels: {},
        capabilities: [],
        image: '',
        arch: 'amd64',
        capacityMax: 1,
        trust: 'trusted',
      },
    });

    const events: any[] = [];
    const pump = (async () => {
      for await (const ev of relay.routeExec(
        'sbx-1',
        Exec.fromPartial({
          reqId: 11,
          command: 'cat /workspace/README.md',
          stdin: new Uint8Array(),
          timeoutS: 0,
          streaming: true,
          workspaceKey: 'leaf-abc123',
        }),
      ))
        events.push(ev);
    })();

    // The relay is a bridge, not a translator: whatever the harness put on Exec must
    // reach the worker byte-identical, because microvm-worker keys a per-run
    // workspace on it and an altered key is a cross-run bleed (spec §3.4, §6).
    await s.until(() => s.written.at(-1)?.exec !== undefined);
    expect((s.written.at(-1) as { exec?: { workspaceKey?: string } })?.exec?.workspaceKey).toBe(
      'leaf-abc123',
    );
    s.emitData({ end: { reqId: 11, exitCode: 0, truncated: false } });
    await pump;
    expect(events.at(-1)?.end?.exitCode).toBe(0);
  });
});

// P5-R37: routeExec itself never writes a process kind to a worker whose Hello lacks the
// capability -- the backstop for a worker that attached after the sandbox caller looked, so
// the check and the write see the same worker.
describe('relay routeExec and the lease-processes capability', () => {
  const hello = (capabilities: string[]) => ({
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
  const start = Exec.fromPartial({
    reqId: 1,
    command: 'npm run dev',
    stdin: new Uint8Array(),
    streaming: true,
    kind: ExecKind.EXEC_KIND_PROCESS_START,
  });
  const drain = async (it: AsyncIterable<unknown>) => {
    for await (const _ of it) void _;
  };

  it('refuses a process kind FAILED_PRECONDITION before writing it to a worker without it', async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello(['bash']));
    await expect(drain(relay.routeExec('sbx-1', start))).rejects.toMatchObject({
      code: 9,
      details: WORKER_WITHOUT_PROCESSES,
    });
    expect(s.written.filter((f) => f.exec)).toEqual([]);
    expect(relay.workerCapabilities('sbx-1')).toEqual(['bash']);
    expect(relay.workerCapabilities('sbx-none')).toBeUndefined();
  });

  it('writes a process kind to a worker that advertises it, and a command to any worker', async () => {
    const relay = createRelay({ records, validateToken: () => true } as never);
    const s = fakeAttach();
    relay.onAttach(s as never);
    s.emitData(hello([LEASE_PROCESSES_CAPABILITY]));
    const pump = drain(relay.routeExec('sbx-1', start));
    await s.until(() => s.written.at(-1)?.exec !== undefined);
    expect(s.written.at(-1)?.exec?.kind).toBe(ExecKind.EXEC_KIND_PROCESS_START);
    s.emitData({ end: { reqId: 1, exitCode: 0 } });
    await pump;

    const t = createRelay({ records, validateToken: () => true } as never);
    const u = fakeAttach();
    t.onAttach(u as never);
    u.emitData(hello([]));
    const cmd = drain(t.routeExec('sbx-1', Exec.fromPartial({ reqId: 2, command: 'true' })));
    await u.until(() => u.written.at(-1)?.exec?.reqId === 2);
    u.emitData({ end: { reqId: 2, exitCode: 0 } });
    await cmd;
  });
});
