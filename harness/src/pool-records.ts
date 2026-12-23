import { createClient, type RedisClientType } from 'redis';
import { detachedKey } from './sandbox-affinity.js';
import { redactUrl } from './redact-url.js';

export interface SandboxRecord {
  sandboxId: string;
  labels: Record<string, string>;
  capabilities: string[];
  capacityMax: number;
  transport: 'grpc';
}

export interface RecordStore {
  put(rec: SandboxRecord): Promise<void>;
  remove(sandboxId: string): Promise<void>;
  list(): Promise<SandboxRecord[]>;
}

/** Redis hash of grpc presence records: field = sandboxId, value = JSON(SandboxRecord). */
export function recordsKey(): string {
  return 'sh:sandbox:records';
}

/**
 * node-redis-backed record store. Connects lazily; reuses REDIS_URL.
 *
 * Two things here are load-bearing and were each a real failure:
 *
 * 1. THE `error` LISTENER. A node-redis client is an EventEmitter, and an `'error'` event with
 *    no listener kills the process. A *rejected* `connect()` is safe on the pinned redis ^6
 *    (probed), which is why most of this repo omits the listener — but a socket that connected
 *    and LATER closes emits `'error'` on the client, and that is fatal. Observed twice: once
 *    when a redis container was recreated under a running relay, and again on an E11 density
 *    run, where the relay bound its port, a worker attached, and then the relay died on
 *    `SocketClosedUnexpectedlyError` from `RedisSocket.#onSocketError`. The E11 case is the
 *    one that made this worth fixing rather than documenting: those drivers start the relay
 *    themselves and nothing restarts it, so a redis blip is a lost measurement run, and the
 *    driver saw only a client-side timeout minutes later.
 *
 *    The listener deliberately does NOT swallow failure. node-redis rejects in-flight and
 *    queued commands when the socket drops, so `put`/`remove`/`list` still reject and their
 *    callers still see the error — the listener only stops the process-level crash while the
 *    client's own reconnect brings the socket back.
 *
 * 2. THE CONNECT IS RETRYABLE. `ready` used to be one memoised promise from a single
 *    `connect()`, so if that first attempt failed the promise stayed rejected for the life of
 *    the process and every later call failed even after redis came back. That is a live race
 *    for the experiment drivers, which start redis with `docker run -d` (returns as soon as
 *    the container exists, not when it accepts) and then immediately start the relay. Now a
 *    failed attempt clears the memo so the next call reconnects.
 *
 * 3. THE CONNECT RE-ARMS AFTER AN ESTABLISHED SOCKET GIVES UP. Past the reconnect bound node-redis
 *    sets `isOpen` false and stops for good, rejecting every later command with
 *    `ClientClosedError`. The connect before the outage SUCCEEDED, so `ready` stays resolved and
 *    point 2 cannot see it. The relay holds one store for its whole life, so a Redis restart left
 *    it unable to write or remove presence ever again (#423). `connectOnce` now clears `ready`
 *    when the client is no longer open and reconnects the SAME client (the same
 *    connect-and-reopen-on-give-up pattern session-backend uses). One client means one command
 *    queue, so a put issued before a remove still reaches Redis first. A store `close()`d on
 *    purpose (select-sandbox's dropMemo)
 *    is never reopened: its calls reject instead.
 */
export class RedisRecordStore implements RecordStore {
  private client: RedisClientType;
  private ready: Promise<void> | undefined;
  private closed = false;
  private readonly url: string;
  private readonly maxReconnectAttempts: number;
  /**
   * maxReconnectAttempts is an optional seam, not a knob anyone is expected to set: the default
   * gives up after about six seconds, which comfortably covers a redis container starting or
   * being recreated while still failing loudly and soon. Tests pass a tiny value so they can
   * pin the "rejects rather than hangs" property in milliseconds instead of waiting out the
   * real backoff.
   */
  constructor(url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', maxReconnectAttempts = 10) {
    this.url = url;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.client = this.build();
  }
  private build(): RedisClientType {
    // The reconnect bound is not tuning, it is the other half of the error listener below.
    // Probed directly on the pinned redis ^6: WITHOUT a listener, a connect() to a dead port
    // surfaces the failure as a rejection; WITH one, the listener consumes that error and
    // connect() stays pending, retrying, indefinitely (still pending at 15s). So adding the
    // listener alone would trade the crash it fixes for a silent hang -- worse to diagnose,
    // because the relay binds its port before any record call, so the hang shows up much
    // later as a client-side timeout with nothing in the relay's log.
    //
    // Bounded retry keeps both properties: a transient blip (a redis container recreated, or
    // `docker run -d` returning before redis accepts) reconnects on its own, while a redis
    // that is genuinely absent gives up and REJECTS, so the caller fails loudly and soon.
    const c = createClient({
      url: this.url,
      socket: {
        reconnectStrategy: (retries: number) =>
          retries > this.maxReconnectAttempts
            ? new Error(`redis at ${redactUrl(this.url)} unreachable after ${retries} attempts`)
            : Math.min(retries * 100, 1000),
      },
    }) as RedisClientType;
    // Never rethrow from here: this handler exists precisely because an unhandled 'error'
    // exits the process. The failure still reaches callers through their own rejected
    // command, so logging is the whole job.
    c.on('error', (err: unknown) => {
      console.error(
        `RedisRecordStore: redis client error (commands will reject until it reconnects): ${String(err).split(this.url).join(redactUrl(this.url))}`,
      );
    });
    return c;
  }
  /**
   * Connect once, but do not memoise a FAILURE. On rejection the memo is cleared so the next
   * caller retries, instead of the store being permanently dead after one transient blip. A
   * resolved memo whose client node-redis has since closed for good (past the reconnect bound) is
   * cleared too, and the same client reconnects. `connect()` throws only while `isOpen` is true,
   * which this branch excludes; node-redis clears `isOpen` synchronously inside the give-up, and
   * sets it synchronously inside `connect()`, so concurrent callers still share one attempt.
   *
   * A failed attempt clears the memo only if it is still ITS memo (#428). `isOpen` goes false at
   * the give-up, but the rejection reaches this `.catch` several microtasks later; a call in that
   * window has already re-armed with a newer attempt, and wiping that one would send the next
   * caller into a second `connect()` on an open socket (`Socket already opened`).
   */
  private connectOnce(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('RedisRecordStore is closed'));
    if (this.ready && !this.client.isOpen) this.ready = undefined;
    if (!this.ready) {
      const p: Promise<void> = this.client
        .connect()
        .then(() => undefined)
        .catch((err: unknown) => {
          if (this.ready === p) this.ready = undefined;
          throw err;
        });
      this.ready = p;
    }
    return this.ready;
  }
  async put(rec: SandboxRecord): Promise<void> {
    await this.connectOnce();
    await this.client.hSet(recordsKey(), rec.sandboxId, JSON.stringify(rec));
  }
  async remove(sandboxId: string): Promise<void> {
    await this.connectOnce();
    await this.client.hDel(recordsKey(), sandboxId);
  }
  /**
   * The relay's detach mark (P6.3 spec §3.2): a plain SET, overwriting. The relay knows the true
   * detach time; the harness's own mark (`detachedSince`, SET-if-absent) only stands in when the relay
   * wrote none. Through THIS client, so it is queued after the same teardown's hDel.
   */
  async markDetached(sandboxId: string, atMs: number, ttlMs: number): Promise<void> {
    await this.connectOnce();
    await this.client.set(detachedKey(sandboxId), String(atMs), { PX: ttlMs });
  }
  /** Cleared on a successful Hello, queued ahead of the presence put. */
  async clearDetached(sandboxId: string): Promise<void> {
    await this.connectOnce();
    await this.client.del(detachedKey(sandboxId));
  }
  async list(): Promise<SandboxRecord[]> {
    await this.connectOnce();
    const all = await this.client.hGetAll(recordsKey());
    return Object.values(all).map((v) => JSON.parse(v) as SandboxRecord);
  }
  /**
   * One Lua script on this store's client. The relay's ownership calls (host failover §6.2) share it,
   * so they queue FIFO with the presence writes, as the detach marks do.
   */
  async eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown> {
    await this.connectOnce();
    return this.client.eval(script, opts);
  }
  async close(): Promise<void> {
    // close() must not resurrect a connection just to shut it down, and must not throw when
    // nothing was ever connected — a caller tearing down after a failed start is the normal
    // path, not an error. It is idempotent, and it marks the store closed so no later call
    // reopens it (connectOnce re-arms a client that is not open, which would otherwise include
    // one closed here).
    this.closed = true;
    if (!this.ready) return;
    try {
      await this.ready;
    } catch {
      return;
    }
    // A client node-redis already gave up on, or a second close(), has nothing left to close.
    if (!this.client.isOpen) return;
    await this.client.close();
  }
}
