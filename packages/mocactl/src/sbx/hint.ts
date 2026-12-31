import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { LeaseControlError, type LeaseHint, type LeaseHintKindName } from '@moca/sandbox-client';
import { describeError } from '../core/messages.js';
import { sanitizeCell, sanitizeRemote } from '../core/sanitize.js';
import type { SandboxApiClient } from './api.js';
import { defaultExecFactory, grantOf, type ExecFactory } from './exec.js';
import { recordCall } from './recorder.js';

/**
 * Lease hints' senders (lease hints spec §3.3): the MCP server's session record in
 * `<binding root>/.sbx/run/<session>.json`, and `mocactl sbx hint`, the direct path, which names
 * the session of the one live record. Every function here takes a root `findSandboxFile` already
 * vouched for (an untracked, unlinked `.sbx/`): none runs git itself.
 */

/** A session id as it names a record file: what the relay accepts, and no path. */
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** The record format this mocactl writes and reads. */
export const RECORD_V = 1;
/** A record file larger than this is not read. */
const RECORD_MAX_BYTES = 4096;

/** An MCP server's record, 0600 in a 0700 `.sbx/run/` (snake_case on disk, `v: 1`). */
export interface HintSessionRecord {
  sessionId: string;
  agent?: string;
  sessionKind?: string;
  pid: number;
  ppid: number;
  /** The process's start as `ProcessProbe.startTime` read it, for a PID-reuse check. */
  startTime: string;
  sandboxId: string;
  /** ISO time the record was first written. */
  createdAt: string;
}

/** Whether a process runs, and when it started: the record's liveness check. */
export interface ProcessProbe {
  /** The process exists and is this user's. */
  alive(pid: number): boolean;
  /** Its start, or undefined when it cannot be read. */
  startTime(pid: number): string | undefined;
}

/** What the real probe uses (tests pass fakes). */
export interface ProbeDeps {
  platform: NodeJS.Platform;
  readFile(path: string): string;
  run(cmd: string, args: string[], env: NodeJS.ProcessEnv): string;
  /** `process.kill(pid, 0)`: throws for a process that is gone or not this user's. */
  signal0(pid: number): void;
}

/**
 * The probe: on Linux, `/proc/<pid>/stat`'s start time in clock ticks (field 22, counted after the
 * last `)`, since the command name may hold spaces and parentheses); elsewhere `ps -o lstart=`
 * with LC_ALL=C and TZ=UTC, so every caller reads the same text.
 */
export function makeProbe(d: ProbeDeps): ProcessProbe {
  return {
    alive(pid) {
      try {
        d.signal0(pid);
        return true;
      } catch {
        return false;
      }
    },
    startTime(pid) {
      try {
        if (d.platform === 'linux') {
          const stat = d.readFile(`/proc/${pid}/stat`);
          const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
          return ticks && /^\d+$/.test(ticks) ? `proc:${ticks}` : undefined;
        }
        const out = d
          .run('ps', ['-o', 'lstart=', '-p', String(pid)], {
            ...process.env,
            LC_ALL: 'C',
            TZ: 'UTC',
          })
          .trim();
        return out || undefined;
      } catch {
        return undefined;
      }
    },
  };
}

export const realProbe: ProcessProbe = makeProbe({
  platform: process.platform,
  readFile: (p) => readFileSync(p, 'utf8'),
  run: (cmd, args, env) =>
    execFileSync(cmd, args, {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_000,
    }),
  signal0: (pid) => void process.kill(pid, 0),
});

/** A process's parent and command name. */
export interface ProcInfo {
  ppid: number;
  comm: string;
}
/** Reads a process's `ProcInfo`, or undefined when it cannot (tests pass fakes). */
export type ProcOf = (pid: number) => ProcInfo | undefined;

/**
 * On Linux `/proc/<pid>/stat` (the name in its parentheses, the parent after the last `)`);
 * elsewhere one `ps -A -o pid=,ppid=,comm=`, read at the first lookup and kept.
 */
export function makeProcOf(d: Pick<ProbeDeps, 'platform' | 'readFile' | 'run'>): ProcOf {
  let table: Map<number, ProcInfo> | undefined;
  return (pid) => {
    try {
      if (d.platform === 'linux') {
        const stat = d.readFile(`/proc/${pid}/stat`);
        const close = stat.lastIndexOf(')');
        const ppid = stat.slice(close + 2).split(' ')[1] ?? '';
        if (!/^\d+$/.test(ppid)) return undefined;
        return { ppid: Number(ppid), comm: stat.slice(stat.indexOf('(') + 1, close) };
      }
      if (!table) {
        table = new Map();
        for (const line of d.run('ps', ['-A', '-o', 'pid=,ppid=,comm='], process.env).split('\n')) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (m) table.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3]!.trim() });
        }
      }
      return table.get(pid);
    } catch {
      return undefined;
    }
  };
}

export const realProcOf: ProcOf = makeProcOf({
  platform: process.platform,
  readFile: (p) => readFileSync(p, 'utf8'),
  run: (cmd, args, env) =>
    execFileSync(cmd, args, {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1_000,
      maxBuffer: 16 << 20,
    }),
});

/** The shells a hook's command runs under: walked through to the agent. */
export const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'fish']);
const isShell = (comm: string) => SHELLS.has(basename(comm).replace(/^-/, ''));

/** How far `nearestAgent` walks up. */
export const ANCESTRY_MAX_DEPTH = 16;

/**
 * The nearest ancestor that is not a shell, from `pid` (the hook's parent) up, pid 1 included:
 * the agent that ran the hook. Undefined when a process cannot be read, or after
 * ANCESTRY_MAX_DEPTH shells.
 */
export function nearestAgent(pid: number, procOf: ProcOf = realProcOf): number | undefined {
  let p = pid;
  for (let i = 0; i < ANCESTRY_MAX_DEPTH && p >= 1; i++) {
    const info = procOf(p);
    if (!info) return undefined;
    if (!isShell(info.comm)) return p;
    if (p === 1) return undefined;
    p = info.ppid;
  }
  return undefined;
}

/** The host's monotonic clock in microseconds: each sender's `seq`, exact as a JS number. */
export const monotonicUs = (): bigint => process.hrtime.bigint() / 1000n;

/** MCP clientInfo names that differ from the agent's short name. */
const AGENT_SHORT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'codex-mcp-client': 'codex',
});

/**
 * The agent's name from MCP clientInfo: its short name where known; otherwise as sent, with C0 and
 * C1 controls, DEL, U+2028 and U+2029 removed, then cut to at most 128 bytes of UTF-8 at a
 * character boundary.
 */
export function agentName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (Object.hasOwn(AGENT_SHORT_NAMES, raw)) return AGENT_SHORT_NAMES[raw];
  const s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '');
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > 128) break;
    out += ch;
    bytes += n;
  }
  return out || undefined;
}

const runDir = (root: string) => join(root, '.sbx', 'run');
const recordFile = (root: string, session: string) => join(runDir(root), `${session}.json`);

/** Why `.sbx/run/` cannot be used, or undefined when it can (missing is fine). */
function runDirProblem(root: string): string | undefined {
  try {
    const sbx = lstatSync(join(root, '.sbx'));
    if (sbx.isSymbolicLink() || !sbx.isDirectory()) return '.sbx is not a directory';
    const st = lstatSync(runDir(root));
    if (st.isSymbolicLink() || !st.isDirectory()) return '.sbx/run is not a directory';
  } catch {
    return undefined;
  }
  return undefined;
}

const toDisk = (r: HintSessionRecord) => ({
  v: RECORD_V,
  session_id: r.sessionId,
  ...(r.agent !== undefined ? { agent: r.agent } : {}),
  ...(r.sessionKind !== undefined ? { session_kind: r.sessionKind } : {}),
  pid: r.pid,
  ppid: r.ppid,
  start_time: r.startTime,
  sandbox_id: r.sandboxId,
  created_at: r.createdAt,
});

/**
 * Writes the record (atomically: a temporary file renamed over it), the directory 0700 and the
 * file 0600. Throws when `.sbx/` or `.sbx/run/` is not a plain directory, or the write fails.
 */
export function publishSession(root: string, rec: HintSessionRecord): void {
  if (!SESSION_ID_RE.test(rec.sessionId)) throw new Error('not a session id');
  const bad = runDirProblem(root);
  if (bad) throw new Error(bad);
  const dir = runDir(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const f = recordFile(root, rec.sessionId);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(toDisk(rec)) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
}

/** Removes the record; best effort. */
export function removeSession(root: string, session: string): void {
  if (!SESSION_ID_RE.test(session) || runDirProblem(root)) return;
  try {
    rmSync(recordFile(root, session), { force: true });
  } catch {
    // A record left behind fails the liveness check once its process is gone.
  }
}

const str = (x: unknown): x is string => typeof x === 'string';
const pidOk = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;

/** A record file, or undefined for one too large, of another `v`, or of a bad shape. */
function readRecord(f: string, session: string): HintSessionRecord | undefined {
  let fd: number | undefined;
  try {
    // One open, never through a symlink: the checks and the read are of the same file.
    fd = openSync(f, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > RECORD_MAX_BYTES) return undefined;
    const r = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
    if (
      r.v !== RECORD_V ||
      r.session_id !== session ||
      !pidOk(r.pid) ||
      !(r.ppid === 0 || pidOk(r.ppid)) ||
      !str(r.start_time) ||
      !str(r.sandbox_id) ||
      !str(r.created_at) ||
      (r.agent !== undefined && !str(r.agent)) ||
      (r.session_kind !== undefined && !str(r.session_kind))
    ) {
      return undefined;
    }
    return {
      sessionId: session,
      ...(str(r.agent) ? { agent: r.agent } : {}),
      ...(str(r.session_kind) ? { sessionKind: r.session_kind } : {}),
      pid: r.pid,
      ppid: r.ppid as number,
      startTime: r.start_time,
      sandboxId: r.sandbox_id,
      createdAt: r.created_at,
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The records for `sandboxId` under `root`: `live` while the PID runs and that process's start is
 * the one recorded (a reused PID is not); `stale` the rest. Nothing is removed: a PID from another
 * PID namespace (a container) would read as gone. Only the running ones are probed.
 */
export function hintSessions(
  root: string,
  sandboxId: string,
  probe: ProcessProbe,
): { live: HintSessionRecord[]; stale: number } {
  const none = { live: [], stale: 0 };
  if (runDirProblem(root)) return none;
  let names: string[];
  try {
    names = readdirSync(runDir(root));
  } catch {
    return none;
  }
  const live: HintSessionRecord[] = [];
  let stale = 0;
  for (const n of names.sort()) {
    const m = /^(.+)\.json$/.exec(n);
    if (!m || !SESSION_ID_RE.test(m[1]!)) continue;
    const r = readRecord(join(runDir(root), n), m[1]!);
    if (!r || r.sandboxId !== sandboxId) continue;
    if (probe.alive(r.pid) && probe.startTime(r.pid) === r.startTime) live.push(r);
    else stale++;
  }
  return { live, stale };
}

/** The live records only. */
export const liveSessions = (root: string, sandboxId: string, probe: ProcessProbe) =>
  hintSessions(root, sandboxId, probe).live;

/**
 * `sbx get`'s row and `sbx doctor`'s detail for the live sessions (`procOf`: each record's `ppid`,
 * and its current parent, `now N`, when they differ).
 */
export function hintSessionsText(live: HintSessionRecord[], procOf?: ProcOf): string {
  const parent = (r: HintSessionRecord, now = procOf?.(r.pid)?.ppid) =>
    now === undefined || now === r.ppid ? `parent ${r.ppid}` : `parent ${r.ppid}, now ${now}`;
  const one = (r: HintSessionRecord) => {
    const notes = [r.agent ? sanitizeCell(r.agent) : '', procOf ? parent(r) : ''];
    const note = notes.filter(Boolean).join(', ');
    return `${r.sessionId}${note ? ` (${note})` : ''}`;
  };
  if (live.length === 0) return 'none (no live `sbx mcp` here: `sbx hint` sends nothing)';
  if (live.length === 1) return one(live[0]!);
  return `${live.length} live (${live.map(one).join(', ')}): \`sbx hint\` sends nothing unless --session or --agent-pid names one`;
}

/** The sessions as `sbx get --json` has them. */
export const hintSessionsJson = (live: HintSessionRecord[]) =>
  live.map((r) => ({ sessionId: r.sessionId, ...(r.agent ? { agent: r.agent } : {}) }));

/** `sbx hint`'s whole budget, from the command's start: a hook must not hang. */
export const HINT_BUDGET_MS = 5_000;

/**
 * Which session `sbx hint` names, or why it names none. With `agentPid` (the agent's process; the
 * hook passes 0 when it found none), only the live record whose current parent it is, even the only
 * live one (spec §3.3).
 */
export function pickSession(
  live: HintSessionRecord[],
  session: string | undefined,
  agentPid?: number,
  procOf: ProcOf = realProcOf,
): HintSessionRecord | string {
  if (session !== undefined) {
    const r = live.find((x) => x.sessionId === session);
    return r ?? `no live \`sbx mcp\` has session ${sanitizeRemote(session)}`;
  }
  if (agentPid !== undefined) {
    if (agentPid === 0) return 'the hook found no agent process';
    // The current parent too: an `sbx mcp` its agent left behind is reparented.
    const mine = live.filter((r) => r.ppid === agentPid && procOf(r.pid)?.ppid === agentPid);
    if (mine.length === 1) return mine[0]!;
    return mine.length === 0
      ? `process ${agentPid} has no live \`sbx mcp\` here`
      : `process ${agentPid} has ${mine.length} live \`sbx mcp\` here`;
  }
  if (live.length === 1) return live[0]!;
  if (live.length === 0) return 'no live `sbx mcp` here';
  return `${live.length} live \`sbx mcp\` sessions here; name one with --session or --agent-pid`;
}

/** `p`, or a rejection once `signal` aborts first (what `p` was doing is left to finish). */
export function bounded<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** The facts a sender may add. */
export type HintExtras = Pick<
  LeaseHint,
  'conversationId' | 'backgroundTasks' | 'endsWithQuestion' | 'sessionKind'
>;

export interface HintArgs {
  kind: LeaseHintKindName;
  sandboxId: string;
  session: HintSessionRecord;
  /** The `seq` and the sender's clock, both stamped at the command's start. */
  seq: bigint;
  atUnixMs: number;
  /** The command's budget, and its cancel: ends the mint and the call. */
  signal: AbortSignal;
  /** When `signal`'s budget ends (epoch ms), for the gRPC deadline. */
  deadlineAt: number;
  factory?: ExecFactory;
  extras?: HintExtras;
  /** Epoch ms, for the durations recorded. */
  now?: () => number;
}

/** One flight-recorder line for `sbx hint`; diagnostics, never failing the command. */
export function recordHint(
  stateDir: string,
  sandboxId: string,
  rec: {
    kind: string;
    session: string | null;
    seq: number;
    at_unix_ms: number;
    outcome: 'sent' | 'skipped' | 'lost';
    /** `hook`: sent for `sbx hook`, which passed its agent; `agent-pid`: another sender's. */
    via?: 'hook' | 'agent-pid';
    /** The agent's hook event that sent it (`Stop`, `Interrupt`). */
    hook_event?: string;
    error?: string;
    live?: number;
    mint_ms?: number;
    call_ms?: number;
  },
  now: () => number = Date.now,
): void {
  try {
    recordCall(stateDir, sandboxId, {
      v: 2,
      event: 'hint',
      ts: new Date(now()).toISOString(),
      sbx: sandboxId,
      ...rec,
    });
  } catch {
    // The flight recorder is diagnostics.
  }
}

/** What `sendHint` did: the error text of a lost hint (undefined: sent), and its durations. */
export interface HintSent {
  error?: string;
  mintMs?: number;
  callMs?: number;
}

/**
 * Sends one hint on the direct path: a hint-only token minted for it (never the Exec token
 * source, and never retried after a login refresh), one LeaseHint, no retry and no re-mint.
 */
export async function sendHint(api: SandboxApiClient, a: HintArgs): Promise<HintSent> {
  const now = a.now ?? Date.now;
  const out: HintSent = {};
  let conn: ReturnType<ExecFactory> | undefined;
  try {
    const t0 = now();
    const t = await bounded(
      api.mintSandboxToken(a.sandboxId, { scope: 'lease-hint', signal: a.signal }),
      a.signal,
    );
    out.mintMs = now() - t0;
    // A reply without `scope` is an older control plane's exec token, which LeaseHint takes too.
    conn = (a.factory ?? defaultExecFactory)({
      addr: t.execEndpoint,
      tls: true,
      ...(t.execCa ? { caPem: t.execCa } : {}),
      sandboxId: t.wrk,
      workspaceKey: t.wsk,
      token: async () => grantOf(t),
    });
    if (!conn.leaseHint) throw new Error('this connection has no lease hints');
    const t1 = now();
    await bounded(
      conn.leaseHint(
        {
          ...a.extras,
          sessionId: a.session.sessionId,
          kind: a.kind,
          // uint64 on the wire; a number here, as the generated client has it.
          seq: Number(a.seq),
          ...(a.session.agent ? { agent: a.session.agent } : {}),
          atUnixMs: a.atUnixMs,
        },
        { signal: a.signal, deadlineMs: Math.max(0, a.deadlineAt - Date.now()) },
      ),
      a.signal,
    );
    out.callMs = now() - t1;
  } catch (err) {
    out.error = lostText(err, a.signal, HINT_BUDGET_MS);
  } finally {
    conn?.close();
  }
  return out;
}

/** gRPC UNIMPLEMENTED: a relay that predates lease hints. */
export const GRPC_UNIMPLEMENTED = 12;

/**
 * ` (code): message` or `: message` for a lost hint; for UNIMPLEMENTED, that the relay predates
 * lease hints; once `signal` (its bound) has aborted, no answer within `withinMs`, or in time.
 */
export function lostText(err: unknown, signal?: AbortSignal, withinMs?: number): string {
  if (signal?.aborted) {
    return withinMs !== undefined
      ? `: no answer within ${withinMs / 1000} s`
      : ': no answer in time';
  }
  if (err instanceof LeaseControlError && err.grpcCode === GRPC_UNIMPLEMENTED) {
    return ': the relay does not take lease hints yet (it predates them)';
  }
  if (err instanceof LeaseControlError) return ` (${err.code}): ${err.message}`;
  return `: ${describeError(err)}`;
}
