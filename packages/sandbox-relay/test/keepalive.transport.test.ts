import { createServer, connect, type Server as NetServer, type Socket } from 'node:net';
import {
  Metadata,
  credentials,
  makeGenericClientConstructor,
  status,
  type Client,
  type ClientDuplexStream,
} from '@grpc/grpc-js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Exec,
  SandboxExecClient,
  SandboxWorkerService,
  type ExecEvent,
  type ServerFrame,
  type WorkerFrame,
} from '@moca/k8s-sandbox';
import {
  MIN_KEEPALIVE_MS,
  RELAY_KEEPALIVE,
  relayKeepalive,
  relayServerOptions,
  startRelay,
} from '../src/main.js';
import { conditions } from './helpers/conditions.js';
import { H2_ACK, H2_PING, h2Frames } from './helpers/h2-frames.js';
import { announcing, nextPresence } from './helpers/sandbox-relay.js';

// SBX0 §3.4: some load balancers in front of a cluster router close a TCP connection after a short
// idle period (one measured at 50 s), so an Exec whose command prints nothing would die. The relay's
// servers ping every connection; this suite proves the pings flow while a command is silent, on
// both listeners (the client's Exec connection and the worker's Attach connection), and -- the
// negative control -- that with keepalive off neither connection carries a PING at all. The proxies
// read the HTTP/2 frame headers, so what they count is the servers' PINGs and nothing else.

const records = announcing({ put: async () => {}, remove: async () => {}, list: async () => [] });
const EXEC_TOKEN = 'keepalive-exec-token'; // notsecret
const deps = {
  records,
  validateToken: () => true,
  validateExecToken: (p: string | undefined) => p === EXEC_TOKEN,
};

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const WorkerClient = makeGenericClientConstructor(SandboxWorkerService, 'SandboxWorker');

/**
 * A worker that answers each Exec only when `answer()` is called: a command that prints nothing
 * until then. Resolves once the relay has parked it, or has closed the stream instead.
 */
async function attachSilentWorker(addr: string, sandboxId: string) {
  const client = new WorkerClient(addr, credentials.createInsecure()) as unknown as Client & {
    attach: () => ClientDuplexStream<WorkerFrame, ServerFrame>;
  };
  const stream = client.attach();
  const pending: number[] = [];
  const seen = conditions();
  stream.on('error', () => {});
  const closed = new Promise<void>((r) => stream.on('status', () => r()));
  stream.on('data', (frame: ServerFrame) => {
    if (!frame.exec) return;
    pending.push(frame.exec.reqId);
    seen.changed();
  });
  const parked = nextPresence('put', sandboxId, closed);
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
  await parked;
  return {
    /** Resolves once an Exec has reached the worker. */
    received: () => seen.until(() => pending.length > 0),
    answer: () => {
      for (const reqId of pending.splice(0)) {
        stream.write({ chunk: { reqId, data: Buffer.from('done'), stream: 1 } } as WorkerFrame);
        stream.write({ end: { reqId, exitCode: 0 } } as WorkerFrame);
      }
    },
  };
}

/** A TCP proxy in front of a relay listener that counts the server's PING frames to its peer. */
async function pingProxy(targetPort: number) {
  let pings = 0;
  const seen = conditions();
  const server: NetServer = createServer((client: Socket) => {
    const upstream = connect(targetPort, '127.0.0.1');
    client.pipe(upstream);
    const frames = h2Frames((type, flags) => {
      if (type !== H2_PING || flags & H2_ACK) return;
      pings += 1;
      seen.changed();
    }, false);
    upstream.on('data', (b: Buffer) => {
      frames(b);
      client.write(b);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end);
    upstream.on('error', end);
    client.on('close', end);
    upstream.on('close', end);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    pings: () => pings,
    /** Resolves once the server has sent `n` more PINGs than it had when this was called. */
    more: (n: number) => {
      const from = pings;
      return seen.until(() => pings >= from + n);
    },
  };
}

function exec(addr: string, sandboxId: string) {
  const client = new SandboxExecClient(addr, credentials.createInsecure());
  const md = new Metadata();
  md.set('authorization', `Bearer ${EXEC_TOKEN}`);
  const call = client.exec(
    {
      sandboxId,
      workload: '',
      exec: Exec.fromPartial({
        reqId: 7,
        command: 'sleep 2',
        stdin: new Uint8Array(),
        timeoutS: 30,
        streaming: true,
        workspaceKey: 'k',
      }),
    },
    md,
  );
  const events: ExecEvent[] = [];
  call.on('data', (ev: ExecEvent) => events.push(ev));
  call.on('error', () => {});
  return new Promise<{ code: number; events: ExecEvent[] }>((resolve) =>
    call.on('status', (s: { code: number }) => resolve({ code: s.code, events })),
  ).finally(() => client.close());
}

/** grpc-js's own "keepalive off" value (KEEPALIVE_MAX_TIME_MS in its server.ts). */
// timing: grpc-js's own keepalive pings over real sockets are what these tests exercise
const KEEPALIVE_OFF = { timeMs: 2 ** 31 - 1, timeoutMs: 2_000 };
const KEEPALIVE_ON = { timeMs: 250, timeoutMs: 2_000 }; // timing: as above

/**
 * One Exec whose command stays silent until `answer()`, with the worker attached through one ping
 * proxy and the client calling through another. Resolves once the Exec has reached the worker.
 */
async function silentExec(keepalive: { timeMs: number; timeoutMs: number }, sandboxId: string) {
  const relay = await startRelay({ port: 0, execAddr: '127.0.0.1:0', deps, keepalive });
  closers.push(relay.shutdown);
  const attachProxy = await pingProxy(relay.port);
  const execProxy = await pingProxy(relay.execPort!);
  const w = await attachSilentWorker(`127.0.0.1:${attachProxy.port}`, sandboxId);
  const done = exec(`127.0.0.1:${execProxy.port}`, sandboxId);
  await w.received();
  return { done, answer: w.answer, attachProxy, execProxy };
}

describe('relay keepalive (SBX0 §3.4)', () => {
  it('sets the two keepalive options grpc-js reads, plus the message ceiling', () => {
    const o = relayServerOptions();
    expect(o['grpc.keepalive_time_ms']).toBe(20_000);
    expect(o['grpc.keepalive_timeout_ms']).toBe(10_000);
    expect(o['grpc.max_receive_message_length']).toBeGreaterThan(4 * 1024 * 1024);
    expect(RELAY_KEEPALIVE).toEqual({ timeMs: 20_000, timeoutMs: 10_000 });
  });

  it('reads MOCA_RELAY_KEEPALIVE_TIME_MS and _TIMEOUT_MS, unset or empty being the default (#439)', () => {
    expect(relayKeepalive({})).toEqual(RELAY_KEEPALIVE);
    expect(
      relayKeepalive({ MOCA_RELAY_KEEPALIVE_TIME_MS: '', MOCA_RELAY_KEEPALIVE_TIMEOUT_MS: ' ' }),
    ).toEqual(RELAY_KEEPALIVE);
    expect(
      relayKeepalive({
        MOCA_RELAY_KEEPALIVE_TIME_MS: ' 15000 ', // timing: parsed, never waited on
        MOCA_RELAY_KEEPALIVE_TIMEOUT_MS: '5000', // timing: parsed, never waited on
      }),
    ).toEqual({ timeMs: 15_000, timeoutMs: 5_000 });
    // timing: parsed, never waited on
    expect(relayKeepalive({ MOCA_RELAY_KEEPALIVE_TIMEOUT_MS: '3000' })).toEqual({
      timeMs: 20_000,
      timeoutMs: 3_000,
    });
  });

  for (const name of ['MOCA_RELAY_KEEPALIVE_TIME_MS', 'MOCA_RELAY_KEEPALIVE_TIMEOUT_MS']) {
    for (const bad of ['0', '-1', '1.5', '1e4', '20s', '0x10', '012', 'off', String(2 ** 31 - 1)]) {
      it(`refuses ${name}=${JSON.stringify(bad)}, naming the variable and not the value`, () => {
        expect(() => relayKeepalive({ [name]: bad })).toThrow(
          new RegExp(`^${name} must be a positive integer`),
        );
        try {
          relayKeepalive({ [name]: bad });
        } catch (e) {
          expect((e as Error).message).not.toContain(`=${bad}`);
        }
      });
    }
  }

  for (const name of ['MOCA_RELAY_KEEPALIVE_TIME_MS', 'MOCA_RELAY_KEEPALIVE_TIMEOUT_MS']) {
    for (const low of ['1', '20', '999']) {
      it(`refuses ${name}=${low} as below the 1 s floor, naming the variable and the unit`, () => {
        expect(() => relayKeepalive({ [name]: low })).toThrow(
          new RegExp(`^${name} is in milliseconds and must be at least 1000`),
        );
      });
    }
    it(`accepts ${name} at the floor`, () => {
      const k = relayKeepalive({ [name]: String(MIN_KEEPALIVE_MS) });
      expect(name.endsWith('TIMEOUT_MS') ? k.timeoutMs : k.timeMs).toBe(MIN_KEEPALIVE_MS);
    });
  }

  it('a bad keepalive value refuses the boot before anything binds or touches Redis', async () => {
    await expect(
      startRelay({ port: 0, env: { MOCA_RELAY_KEEPALIVE_TIME_MS: 'off' }, deps }),
    ).rejects.toThrow(/MOCA_RELAY_KEEPALIVE_TIME_MS must be a positive integer/);
  });

  it('startRelay takes the keepalive from the env when no override is passed', async () => {
    // Only the env sets keepalive here, at the 1 s floor. With it unread, the relay would keep the
    // 20 s default, and no PING would come within this test's timeout.
    const relay = await startRelay({
      port: 0,
      deps,
      // timing: grpc-js's keepalive at its 1 s floor; only a real PING shows the env was read
      env: { MOCA_RELAY_KEEPALIVE_TIME_MS: '1000', MOCA_RELAY_KEEPALIVE_TIMEOUT_MS: '2000' },
    });
    closers.push(relay.shutdown);
    const attachProxy = await pingProxy(relay.port);
    const pinged = attachProxy.more(1);
    await attachSilentWorker(`127.0.0.1:${attachProxy.port}`, 'sbx_keepalive_env');
    await pinged;
  }, 15_000);

  it('pings both connections while the command prints nothing, and the Exec still completes', async () => {
    const k = await silentExec(KEEPALIVE_ON, 'sbx_keepalive');
    // From here until answer() the command is silent: the servers' PINGs on the exec listener and
    // on the attach listener.
    await Promise.all([k.execProxy.more(1), k.attachProxy.more(1)]);
    k.answer();

    const r = await k.done;
    expect(r.code).toBe(status.OK);
    expect(r.events.at(-1)?.end?.exitCode).toBe(0);
  }, 15_000);

  it('negative control: with keepalive off, the same silent window carries no PING on either connection', async () => {
    const off = await silentExec(KEEPALIVE_OFF, 'sbx_keepalive_off');
    // The window: a relay with keepalive on, silent alongside, pings each connection twice.
    const on = await silentExec(KEEPALIVE_ON, 'sbx_keepalive_on');
    await Promise.all([on.execProxy.more(2), on.attachProxy.more(2)]);
    expect(off.execProxy.pings()).toBe(0);
    expect(off.attachProxy.pings()).toBe(0);
    on.answer();
    off.answer();

    const r = await off.done;
    expect(r.code).toBe(status.OK);
    expect(r.events.at(-1)?.end?.exitCode).toBe(0);
    expect((await on.done).code).toBe(status.OK);
  }, 15_000);
});
