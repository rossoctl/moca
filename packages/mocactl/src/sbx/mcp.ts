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
import { afterText } from './lifetime.js';
import { recordCall } from './recorder.js';

/** The lease keepalive's cadence (spec §8.3), while the current sandbox token is a lease mode's. */
const KEEPALIVE_MS = 30_000;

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
 */
export async function serveSbxMcp(
  c: SbxCtx,
  id: string,
  transport: Transport,
  factory?: ExecFactory,
  images = true,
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
  const stopBeat = () => {
    clearInterval(beat);
    beat = undefined;
  };
  const keepalive = () => {
    const opened = conn;
    if (!opened || closed) return;
    opened
      .then((x) => x.leaseKeepalive())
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
    else if (!beat && !closed) beat = setInterval(keepalive, KEEPALIVE_MS);
    server?.tokenMinted(tokenMode);
  };
  /** The connection, opened at the first call; `signal` aborts that opening's requests. */
  const open = (signal?: AbortSignal) =>
    // No execRecord: this server records each call, its Execs listed in the call's line.
    (conn ??= openExec({ api: c.api }, id, factory, {
      sandboxExpiresAt: s.expiresAt,
      onToken,
      keepalive: () => leased,
      // A tool call waits at most a minute at the mint for its worker (§7.4), never silently
      // for ten: its client sees the refusal and may call again.
      waitBudgetMs: SHORT_MINT_WAIT_MS,
      sleep: c.sleep ?? c.rt.sleep,
      ...(signal ? { signal } : {}),
    }).catch((err: unknown) => {
      conn = undefined; // the next call asks again; this one fails as it is
      throw err;
    }));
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
    ...(c.execRecord?.run !== undefined ? { runId: c.execRecord.run } : {}),
    expiresAt: () => deadline,
    version: VERSION,
    images,
  });
  const served = server;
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
    // Best effort: a SIGKILL or a crash writes none, so a reader takes a missing end as unknown.
    try {
      recordCall(c.rt.paths.stateDir, id, {
        v: 2,
        event: 'session_end',
        ts: new Date().toISOString(),
        mcp_session: served.mcpSession,
        sbx: id,
        why: c.signal?.aborted ? 'signal' : 'eof',
      });
    } catch {
      // The flight recorder is diagnostics.
    }
    c.signal?.removeEventListener('abort', stop);
    if (conn) (await conn.catch(() => undefined))?.close();
  }
}
