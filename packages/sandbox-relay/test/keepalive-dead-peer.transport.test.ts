import { createServer, connect, type Server as NetServer, type Socket } from 'node:net';
import {
  credentials,
  makeGenericClientConstructor,
  connectivityState,
  type Client,
  type ClientDuplexStream,
} from '@grpc/grpc-js';
import { afterEach, describe, expect, it } from 'vitest';
import { SandboxWorkerService, type ServerFrame, type WorkerFrame } from '@moca/k8s-sandbox';
import type { RecordStore, SandboxRecord } from '@moca/harness';
import { startRelay, type Keepalive } from '../src/main.js';
import { conditions } from './helpers/conditions.js';
import { H2_ACK, H2_GOAWAY, H2_PING, h2Frames } from './helpers/h2-frames.js';

// #439: a P4 host whose network drops without a TCP close (a NAT or security-group change, a reboot,
// a cable pull) leaves the relay holding its Attach stream. Until that stream ends, the host's
// reconnect is refused as a duplicate sandbox id and presence still points at it. The relay's server
// keepalive is what ends it: a PING the peer never acks destroys the connection within
// keepalive time + timeout. This suite freezes a worker's connection mid-attach -- every byte in
// both directions is swallowed and no FIN or RST is sent, which is what a dropped network looks like
// from the relay -- and checks the session is torn down, presence removed, and the same id can
// attach again. The negative control runs the same freeze with keepalive off.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const WorkerClient = makeGenericClientConstructor(SandboxWorkerService, 'SandboxWorker');

/** A presence store that records each id put and removed. */
function store() {
  const puts: string[] = [];
  const removes: string[] = [];
  const seen = conditions();
  const records: RecordStore = {
    put: async (r: SandboxRecord) => {
      puts.push(r.sandboxId);
      seen.changed();
    },
    remove: async (id: string) => {
      removes.push(id);
      seen.changed();
    },
    list: async () => [],
  };
  return { puts, removes, records, until: seen.until, untilLength: seen.untilLength };
}

/**
 * A TCP proxy whose `freeze()` turns every open connection into a black hole: bytes either way are
 * dropped and the sockets stay open, so neither side sees a close. It reads the HTTP/2 frame
 * headers both ways, frozen or not, and counts the PINGs, their ACKs and any GOAWAY. `forwardedAcks`
 * counts the client's ACKs that reached the relay.
 */
async function freezableProxy(targetPort: number) {
  let frozen = false;
  const n = { relayPings: 0, relayAcks: 0, relayGoaways: 0, clientPings: 0, forwardedAcks: 0 };
  /** The relay's PINGs sent and client ACKs it received when it closed its side, once it has. */
  let closedAfter: { pings: number; acks: number } | undefined;
  const seen = conditions();
  const sockets: Socket[] = [];
  const server: NetServer = createServer((client: Socket) => {
    const upstream = connect(targetPort, '127.0.0.1');
    sockets.push(client, upstream);
    const fromRelay = h2Frames((type, flags) => {
      if (type === H2_PING) n[flags & H2_ACK ? 'relayAcks' : 'relayPings'] += 1;
      if (type === H2_GOAWAY) n.relayGoaways += 1;
      seen.changed();
    }, false);
    const fromClient = h2Frames((type, flags) => {
      if (type === H2_PING && !(flags & H2_ACK)) n.clientPings += 1;
      if (type === H2_PING && flags & H2_ACK && !frozen) n.forwardedAcks += 1;
      seen.changed();
    }, true);
    client.on('data', (b: Buffer) => {
      fromClient(b);
      if (!frozen) upstream.write(b);
    });
    upstream.on('data', (b: Buffer) => {
      fromRelay(b);
      if (!frozen) client.write(b);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end);
    upstream.on('error', end);
    // Before the freeze a close passes through; after it, the black hole swallows closes too.
    client.on('close', () => void (frozen || end()));
    upstream.on('close', () => {
      closedAfter ??= { pings: n.relayPings, acks: n.forwardedAcks };
      seen.changed();
      if (!frozen) end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  closers.push(() => {
    for (const s of sockets) s.destroy();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return {
    port: (server.address() as { port: number }).port,
    freeze: () => void (frozen = true),
    n,
    closedAfter: () => closedAfter,
    until: seen.until,
  };
}

function attach(addr: string, sandboxId: string, channelOptions: Record<string, number> = {}) {
  const client = new WorkerClient(
    addr,
    credentials.createInsecure(),
    channelOptions,
  ) as unknown as Client & { attach: () => ClientDuplexStream<WorkerFrame, ServerFrame> };
  const stream = client.attach();
  let failed = false;
  stream.on('error', () => void (failed = true));
  stream.on('data', () => {});
  const closed = new Promise<void>((r) => stream.on('status', () => r()));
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
  return { client, failed: () => failed, closed };
}

// timing: grpc-js's real keepalive pings over a real HTTP/2 socket are what is under test.
const KEEPALIVE: Keepalive = { timeMs: 300, timeoutMs: 300 };
/** grpc-js's own "keepalive off" value (KEEPALIVE_MAX_TIME_MS in its server.ts). */
const KEEPALIVE_OFF: Keepalive = { timeMs: 2 ** 31 - 1, timeoutMs: 300 }; // timing: as above

async function frozenWorker(keepalive: Keepalive) {
  const s = store();
  const relay = await startRelay({
    port: 0,
    deps: { records: s.records, validateToken: () => true, validateExecToken: () => false },
    keepalive,
  });
  closers.push(relay.shutdown);
  const proxy = await freezableProxy(relay.port);
  attach(`127.0.0.1:${proxy.port}`, 'sbx_dead_peer');
  await s.untilLength(s.puts, 1);
  proxy.freeze();
  return { s, relay, proxy };
}

describe('relay keepalive detects a dead peer (#439)', () => {
  it('tears a frozen worker down once its keepalive PING goes unanswered, and the same id attaches again', async () => {
    const { s, relay, proxy } = await frozenWorker(KEEPALIVE);

    // The relay sends a PING into the black hole and, with no ACK by its timeout, closes the
    // connection: when it does, a PING of its own is still unacked.
    await proxy.until(() => proxy.closedAfter() !== undefined);
    const { pings, acks } = proxy.closedAfter()!;
    expect(pings).toBeGreaterThan(acks);
    await s.untilLength(s.removes, 1);
    expect(s.removes).toEqual(['sbx_dead_peer']);

    // The reconnect the stale stream used to refuse as a duplicate sandbox id.
    attach(`127.0.0.1:${relay.port}`, 'sbx_dead_peer');
    await s.untilLength(s.puts, 2);
  }, 15_000);

  it('negative control: with keepalive off, the frozen worker is still held after the same window', async () => {
    const { s, relay, proxy } = await frozenWorker(KEEPALIVE_OFF);
    // The window: a relay with keepalive on, frozen after this one, tears its worker down.
    const on = await frozenWorker(KEEPALIVE);
    await on.s.untilLength(on.s.removes, 1);

    expect(s.removes).toEqual([]);
    expect(proxy.n.relayPings).toBe(0);
    expect(proxy.closedAfter()).toBeUndefined();
    // The issue's symptom: the host's reconnect is refused as a duplicate sandbox id.
    await attach(`127.0.0.1:${relay.port}`, 'sbx_dead_peer').closed;
    expect(s.puts).toEqual(['sbx_dead_peer']);
  }, 15_000);

  it("accepts a worker's own frequent pings: no GOAWAY too_many_pings, the connection stays up", async () => {
    // The Go worker pings every 30 s while its Attach stream is open (remote-worker/internal/session/
    // dial.go). grpc-js's server polices no client ping rate, so it never answers a ping with GOAWAY
    // ENHANCE_YOUR_CALM; this pins that with a client pinging 300 times faster, so a grpc-js upgrade
    // that starts enforcing a minimum interval fails here instead of in the field. A server that
    // did would answer with GOAWAY and stop acking, so the wait for the ACKs below would hang.
    const s = store();
    const relay = await startRelay({
      port: 0,
      deps: { records: s.records, validateToken: () => true, validateExecToken: () => false },
      keepalive: KEEPALIVE_OFF,
    });
    closers.push(relay.shutdown);
    const proxy = await freezableProxy(relay.port);
    const w = attach(`127.0.0.1:${proxy.port}`, 'sbx_pinger', {
      'grpc.keepalive_time_ms': 100, // timing: the worker's real keepalive pings, the thing under test
      'grpc.keepalive_timeout_ms': 1_000,
      'grpc.keepalive_permit_without_calls': 1,
    });
    await s.untilLength(s.puts, 1);
    const channel = w.client.getChannel();
    const states: connectivityState[] = [];
    let watching = true;
    const watch = () =>
      channel.watchConnectivityState(channel.getConnectivityState(false), Infinity, () => {
        if (!watching) return;
        states.push(channel.getConnectivityState(false));
        watch();
      });
    watch();
    closers.push(() => void (watching = false));

    // Twenty of the client's PINGs, every one acked.
    const acked = proxy.n.relayAcks;
    await proxy.until(() => proxy.n.relayAcks >= acked + 20);
    watching = false;
    expect(proxy.n.clientPings).toBeGreaterThanOrEqual(20);
    expect(proxy.n.relayGoaways).toBe(0);
    // A GOAWAY would move the channel off READY and end the Attach stream with an error.
    expect(states).toEqual([]);
    expect(channel.getConnectivityState(false)).toBe(connectivityState.READY);
    expect(w.failed()).toBe(false);
    expect(s.removes).toEqual([]);
  }, 15_000);
});
