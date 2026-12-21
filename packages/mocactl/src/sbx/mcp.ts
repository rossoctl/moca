import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  createSandboxMcpServer,
  LEASE_PROCESSES_RULE,
  LEASE_RULE,
  LeaseControlError,
  type Exec,
  type LeaseCall,
  type ProcessCall,
  type SandboxModeName,
  type SandboxMcpServer,
} from '@moca/sandbox-client';
import { sanitizeRemote } from '../core/sanitize.js';
import { VERSION } from '../version.js';
import type { SbxSandbox, SbxToken } from './api.js';
import type { SbxCtx } from './commands.js';
import {
  jwtMode,
  openExec,
  SHORT_MINT_WAIT_MS,
  type ExecFactory,
  type OpenedExec,
} from './exec.js';
import {
  agentName,
  monotonicUs,
  publishSession,
  realProbe,
  removeSession,
  type HintSessionRecord,
  type ProcessProbe,
} from './hint.js';
import { afterText } from './lifetime.js';
import { recordCall } from './recorder.js';

/** The lease keepalive's cadence (spec §8.3), while the current sandbox token is a lease mode's. */
const KEEPALIVE_MS = 30_000;
/** How long shutdown waits for its `session-end` hint: a lost one costs only a later lease end. */
const SESSION_END_MS = 2_000;
/** grpc-js's status.UNIMPLEMENTED: a relay that predates LeaseHint. */
const GRPC_UNIMPLEMENTED = 12;

/** `serveSbxMcp`'s session record and clock (tests pass fakes). */
export interface McpSessionOptions {
  /** The binding's root: the session record goes in its `.sbx/run/`. None: no record. */
  hintRoot?: string;
  probe?: ProcessProbe;
  /** The host's monotonic clock in µs: the `seq` of the hints this server sends. */
  monotonicUs?: () => bigint;
  /**
   * The repository opted in to lease hints (`leaseHints` in `.sbx/sandbox.json`, or
   * MOCACTL_SBX_LEASE_HINTS=1): on a lease record, the session starts at startup.
   */
  startupBeat?: boolean;
  /** session-end's bound (default 2 s); tests only. */
  sessionEndMs?: number;
}

/** MOCACTL_SBX_LEASE_HINTS=1: the interim opt-in to the startup beat, beside the binding's. */
export function leaseHintsEnv(env: NodeJS.ProcessEnv): boolean {
  return env.MOCACTL_SBX_LEASE_HINTS?.trim() === '1';
}

/** `p`, or the signal's reason once it aborts first. */
function untilAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** The record's mode: absent, or one this client does not know, reads as per-exec. */
const recordMode = (s: SbxSandbox): SandboxModeName =>
  s.mode === 'lease' || s.mode === 'lease+processes' ? s.mode : 'per-exec';

/**
 * MOCACTL_SBX_READ_IMAGES=0 turns `read`'s images off, for an agent whose model takes none (the
 * server cannot tell what the model takes); any other value, or none, leaves them on. The agent
 * starts `mocactl sbx mcp`, so it is set in the environment the agent is started from.
 */
export function readImages(env: NodeJS.ProcessEnv): boolean {
  return env.MOCACTL_SBX_READ_IMAGES?.trim() !== '0';
}

/**
 * The stdio transport, closed when stdin ends: the SDK's own one only stops on a read error, so a
 * client that just closes the pipe would leave the server (and its gRPC channel) running.
 */
export async function stdioTransport(): Promise<Transport> {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const t = new StdioServerTransport();
  const end = () => void t.close().catch(() => {});
  process.stdin.once('end', end);
  process.stdin.once('close', end);
  return t;
}

/**
 * `mocactl sbx mcp` (SBX0 §6.4): the sandbox MCP server bound to one sandbox, on the given transport
 * (stdio in production). Resolves when the transport closes or `c.signal` aborts. Writes nothing to
 * stdout itself.
 *
 * The sandbox is looked up first, so a wrong id fails at start; its mode then picks the tool and
 * rule texts. The Exec connection opens at the first call, so a sandbox that has expired or was
 * deleted still serves, and every call says so ("sandbox expired on …; run `mocactl sbx up`")
 * instead of the server failing to start.
 *
 * Keepalive (spec §4, §8.3): while the `mode` claim of the latest sandbox token minted is a lease
 * mode, Execs set `keepalive` and a 30 s interval sends `leaseKeepalive()`. A mint that says
 * per-exec (the owner downgraded) stops it; closing the server clears it.
 *
 * The tool list follows the same claim (plan 5): the process tools are listed at lease+processes
 * only, and the server tells the client (`notifications/tools/list_changed`) when a mint changes
 * the mode (`tokenMinted`).
 *
 * The session (lease hints spec §3.3) is the server's `mcp_session`: its keepalives (with the
 * agent, from the client's `initialize`) and Execs carry it. On a lease record the connection
 * opens at startup, with an `activity: false` mint, and the first keepalive goes at once; a refused
 * mint leaves it to the first call. With a binding root it publishes its record in `.sbx/run/`
 * for `sbx hint`, and as it shuts down (stdin closed, or `c.signal`) sends `session-end` on a
 * lease, bounded, then removes the record.
 */
export async function serveSbxMcp(
  c: SbxCtx,
  id: string,
  transport: Transport,
  factory?: ExecFactory,
  images = true,
  so: McpSessionOptions = {},
): Promise<void> {
  const s = await c.api.getSandbox(id);
  const mode = recordMode(s);
  let conn: Promise<OpenedExec> | undefined;
  /** The latest minted token's mode claim (undefined before the first mint). */
  let tokenMode: SandboxModeName | undefined;
  /** That claim is a lease mode. */
  let leased = false;
  let beat: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  /** The sandbox's deadline: each grant moves it (the owner's use extends a lifetime). */
  let deadline = s.expiresAt;
  let warned = false;
  /** Set once the server exists, before any connection opens. */
  let session = '';
  /** The client's name, from its `initialize`. */
  let agent: string | undefined;
  /** Aborted at shutdown: ends any opening still pending, the startup one included. */
  const life = new AbortController();
  /** The startup opening (opt-in), while it may still give the connection. */
  let starting: Promise<unknown> | undefined;
  /** Where the keepalives started from, once they have. */
  let beatFrom: 'startup' | 'first call' | undefined;
  /** A flight-recorder line of this session; diagnostics, never failing anything. */
  const note = (r: Record<string, unknown>) => {
    try {
      recordCall(c.rt.paths.stateDir, id, {
        v: 2,
        ts: new Date().toISOString(),
        mcp_session: session,
        sbx: id,
        ...r,
      });
    } catch {
      // The flight recorder is diagnostics.
    }
  };
  const stopBeat = () => {
    clearInterval(beat);
    beat = undefined;
  };
  const keepalive = () => {
    const opened = conn;
    if (!opened || closed) return;
    opened
      .then((x) => x.leaseKeepalive({ sessionId: session, ...(agent ? { agent } : {}) }))
      .catch((err: unknown) => {
        // A lost keepalive only risks the lease's keepalive_lost end; say so once, not every 30 s.
        if (warned || closed) return;
        warned = true;
        const why =
          err instanceof LeaseControlError
            ? `(${err.code}): ${err.message}`
            : `: ${err instanceof Error ? err.message : String(err)}`;
        c.io.err(
          `sbx mcp: lease keepalive failed ${sanitizeRemote(why)}; further failures are not logged`,
        );
      });
  };
  /** Set once created: a mint happens only during a call, after the server exists. */
  let server: SandboxMcpServer | undefined;
  const onToken = (t: SbxToken) => {
    deadline = t.sandboxExpiresAt ?? deadline;
    tokenMode = jwtMode(t.token);
    leased = tokenMode !== 'per-exec';
    if (!leased) stopBeat();
    else if (!beat && !closed) {
      beat = setInterval(keepalive, KEEPALIVE_MS);
      if (!beatFrom) {
        beatFrom = starting ? 'startup' : 'first call';
        note({ event: 'keepalive_start', from: beatFrom });
      }
    }
    server?.tokenMinted(tokenMode);
  };
  /** One opening; `signal` and shutdown abort its requests, `activity` is its first mint's. */
  const opening = (signal: AbortSignal | undefined, activity: boolean) =>
    // No execRecord: this server records each call, its Execs listed in the call's line.
    openExec({ api: c.api }, id, factory, {
      sandboxExpiresAt: s.expiresAt,
      onToken,
      keepalive: () => leased,
      sessionId: session,
      activity,
      // A tool call waits at most a minute at the mint for its worker (§7.4), never silently
      // for ten: its client sees the refusal and may call again.
      waitBudgetMs: SHORT_MINT_WAIT_MS,
      sleep: c.sleep ?? c.rt.sleep,
      signal: signal ? AbortSignal.any([signal, life.signal]) : life.signal,
    });
  /**
   * The connection, opened at the first call. A call during the startup opening waits for it under
   * its own cancel, and opens on its own if that opening fails.
   */
  const open = async (signal?: AbortSignal): Promise<OpenedExec> => {
    if (!conn && starting) await untilAbort(starting, signal);
    return (conn ??= opening(signal, true).catch((err: unknown) => {
      conn = undefined; // the next call asks again; this one fails as it is
      throw err;
    }));
  };
  // The tool call's cancel signal reaches the opening (its first mint and that mint's wait).
  const exec: Exec = async (command, opts) => (await open(opts?.signal)).exec(command, opts);
  // The tool call's cancel signal reaches the lease call: a cancelled `reset` stops waiting.
  const lease: LeaseCall = async (op, opts) =>
    (await open(opts?.signal)).leaseControl(op, undefined, opts);
  const processCall: ProcessCall = async (op, args, opts) =>
    (await open(opts?.signal)).process(op, args, opts);
  /**
   * A fresh token's mode, for the process tools' gate (P5-R29): the connection's first mint if it
   * is not open yet, else one forced re-mint. `onToken` sees it, so the list follows it too. The
   * tool call's signal reaches both, so a cancelled call stops its mint (PR #814 review).
   */
  const refreshMode = async (signal?: AbortSignal) => {
    const first = conn === undefined;
    const opened = await open(signal);
    if (!first) await opened.remint(signal);
    return tokenMode;
  };
  const info = async () => {
    const now = await c.api.getSandbox(id);
    const current = recordMode(now);
    const calls =
      current === 'per-exec'
        ? 'every call is a fresh VM, so no process survives it'
        : current === 'lease'
          ? LEASE_RULE
          : `${LEASE_PROCESSES_RULE}; a process started with process_start survives calls`;
    return {
      text:
        `Sandbox ${now.id}${now.name ? ` (${now.name})` : ''}: template ${now.template}, ${now.state}, expires ` +
        `${new Date(now.expiresAt * 1000).toISOString()}${afterText(now)}. Files live under /workspace and persist; ${calls}; ` +
        'use https:// URLs, for git remotes too; with HTTPS_PROXY set, HTTP and HTTPS go through ' +
        'that egress proxy to the hosts the operator allows, SSH has no route, and GH_TOKEN is a ' +
        "placeholder the proxy replaces with the sandbox owner's stored credential; a host the proxy " +
        'refuses answers 403 destination_denied, and 502 egress_unreachable means no network at ' +
        'all; calls run one at a time.',
      mode: current,
    };
  };
  server = createSandboxMcpServer({
    exec,
    process: processCall,
    refreshMode,
    sandboxId: id,
    info,
    lease,
    mode,
    leaseMode: () => tokenMode,
    record: (r) => recordCall(c.rt.paths.stateDir, id, r),
    initialized: () => {
      agent = agentName(server?.getClientVersion()?.name);
      if (!agent) return;
      note({ event: 'agent', agent });
      if (rec) publish({ ...rec, agent });
    },
    ...(c.execRecord?.run !== undefined ? { runId: c.execRecord.run } : {}),
    expiresAt: () => deadline,
    version: VERSION,
    images,
  });
  const served = server;
  session = served.mcpSession;
  const probe = so.probe ?? realProbe;
  const clock = so.monotonicUs ?? monotonicUs;
  let rec: HintSessionRecord | undefined;
  let recordWarned = false;
  const noRecord = (why: string) => {
    if (recordWarned) return;
    recordWarned = true;
    c.io.err(`sbx mcp: no session record for \`sbx hint\`: ${sanitizeRemote(why)}`);
  };
  /** Writes the record; a failure is said once, and the server serves on without one. */
  const publish = (r: HintSessionRecord) => {
    if (so.hintRoot === undefined) return;
    try {
      publishSession(so.hintRoot, r);
      rec = r;
    } catch (err) {
      noRecord(err instanceof Error ? err.message : String(err));
    }
  };
  if (so.hintRoot !== undefined) {
    // The probe `sbx hint` compares with: a record it cannot check is not written.
    const startTime = probe.startTime(process.pid);
    if (startTime === undefined) {
      noRecord("this process's start time is unreadable");
    } else {
      publish({
        sessionId: session,
        pid: process.pid,
        ppid: process.ppid,
        startTime,
        sandboxId: id,
        createdAt: new Date().toISOString(),
      });
    }
  }
  // Opted in, on a lease record: the session starts now, with a mint that is not use (§3.3).
  // Refused (an expired or deleted sandbox, the control plane unreachable), the first call opens.
  if (so.startupBeat && mode !== 'per-exec') {
    starting = opening(undefined, false).then(
      (x) => {
        if (conn || closed) x.close();
        else {
          conn = Promise.resolve(x);
          if (leased) keepalive();
        }
      },
      () => {},
    );
    void starting.finally(() => (starting = undefined));
  }
  const stop = () => void served.close().catch(() => {});
  try {
    await new Promise<void>((resolve, reject) => {
      // Protocol.onclose is the SDK's own close hook; the transport's callbacks belong to the SDK.
      served.onclose = () => resolve();
      served.connect(transport).catch(reject);
      if (c.signal?.aborted) stop();
      else c.signal?.addEventListener('abort', stop, { once: true });
    });
  } finally {
    closed = true;
    stopBeat();
    // The record first: `sbx hint` must not name a session that is leaving.
    if (rec && so.hintRoot !== undefined) removeSession(so.hintRoot, session);
    life.abort(); // a pending opening ends now
    await starting;
    const x = conn ? await conn.catch(() => undefined) : undefined;
    const hint = x && leased ? await sessionEnd(x) : 'none';
    // Best effort: a SIGKILL or a crash writes none, so a reader takes a missing end as unknown.
    try {
      recordCall(c.rt.paths.stateDir, id, {
        v: 2,
        event: 'session_end',
        ts: new Date().toISOString(),
        mcp_session: served.mcpSession,
        sbx: id,
        why: c.signal?.aborted ? 'signal' : 'eof',
        hint,
      });
    } catch {
      // The flight recorder is diagnostics.
    }
    c.signal?.removeEventListener('abort', stop);
    x?.close();
  }

  /**
   * `session-end` for this session, once, within SESSION_END_MS (the token ask and the call both
   * end then). A failure is a lost hint, said on stderr, except an older relay's UNIMPLEMENTED,
   * which only the recorder's end line notes.
   */
  async function sessionEnd(x: OpenedExec): Promise<'sent' | 'unsupported' | 'lost'> {
    const ms = so.sessionEndMs ?? SESSION_END_MS;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    try {
      await untilAbort(
        x.leaseHint(
          {
            sessionId: session,
            kind: 'session-end',
            seq: Number(clock()),
            ...(agent ? { agent } : {}),
            atUnixMs: Date.now(),
          },
          { signal: ac.signal, deadlineMs: ms },
        ),
        ac.signal,
      );
      return 'sent';
    } catch (err) {
      if (err instanceof LeaseControlError && err.grpcCode === GRPC_UNIMPLEMENTED) {
        return 'unsupported';
      }
      const why = ac.signal.aborted
        ? ': no answer in time'
        : err instanceof LeaseControlError
          ? ` (${err.code}): ${err.message}`
          : `: ${err instanceof Error ? err.message : String(err)}`;
      c.io.err(`sbx mcp: session-end hint not sent${sanitizeRemote(why)}`);
      return 'lost';
    } finally {
      clearTimeout(timer);
    }
  }
}
