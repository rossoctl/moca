import { spawn } from 'node:child_process';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import type { LeaseHintKindName } from '@moca/sandbox-client';
import { sanitizeRemote } from '../core/sanitize.js';
import type { Io } from '../headless.js';
import { bounded, monotonicUs, nearestAgent, SESSION_ID_RE } from './hint.js';

/**
 * `mocactl sbx hook EVENT --agent claude-code` (lease hints spec §3.3): an agent hook's command. It
 * maps the event to a hint kind, stamps `seq` and `at_unix_ms`, and starts `sbx hint` detached
 * with them, so the agent never waits on a mint. Always exits 0, with nothing on stdout (Claude
 * Code adds a `UserPromptSubmit` hook's stdout to the context, and exit 2 blocks).
 */

/** The most hook input read: over it, nothing is sent. */
export const HOOK_STDIN_MAX = 1 << 20;
/** How long the hook waits for its input to end. */
export const HOOK_STDIN_MS = 2_000;

/** The agents `sbx hook` has a table for. */
export const HOOK_AGENTS = ['claude-code'] as const;

/** A hook's JSON input. */
type HookInput = Record<string, unknown>;

/** The Notification types that wait on the user: a permission prompt, an MCP elicitation. */
const WAITING_TYPES = ['permission_prompt', 'elicitation_dialog'];

/** The hint a Claude Code hook event means, or undefined for none (spec §3.3's table). */
export function claudeCodeKind(event: string, input: HookInput): LeaseHintKindName | undefined {
  switch (event) {
    case 'Stop':
    case 'StopFailure':
    case 'Interrupt':
      return 'turn-end';
    case 'UserPromptSubmit':
      return 'turn-start';
    case 'Notification':
      return WAITING_TYPES.includes(input.notification_type as string)
        ? 'waiting-on-user'
        : undefined;
    default:
      return undefined;
  }
}

export interface ClaudeHookEvent {
  event: string;
  matcher?: string;
  /** The first Claude Code version with the event (its changelog). */
  since?: string;
}

/** Every Claude Code event `sbx up --lease-hints` may install, each with its matcher if any. */
export const CLAUDE_HOOK_EVENTS: readonly ClaudeHookEvent[] = Object.freeze([
  { event: 'UserPromptSubmit' },
  { event: 'Stop' },
  { event: 'StopFailure', since: '2.1.78' },
  { event: 'Interrupt', since: '2.1.335' },
  { event: 'Notification', matcher: WAITING_TYPES.join('|') },
]);

const versionParts = (v: string) => (/(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);

/** The events `claude --version`'s `version` has: without one it reads, those every version has. */
export function claudeHookEvents(version: string | undefined): ClaudeHookEvent[] {
  const have = versionParts(version ?? '');
  const atLeast = (min: string) => {
    if (have.length !== 3) return false;
    const floor = versionParts(min);
    for (let i = 0; i < 3; i++) if (have[i] !== floor[i]) return have[i]! > floor[i]!;
    return true;
  };
  return CLAUDE_HOOK_EVENTS.filter((h) => h.since === undefined || atLeast(h.since));
}

/**
 * A hook's command: `|| true`, so a missing or failing mocactl never blocks the agent. Its argv,
 * `sbx hook EVENT --agent AGENT`, is a contract: later versions keep accepting it.
 */
export const claudeHookCommand = (mocactl: string, event: string) =>
  `${mocactl} sbx hook ${event} --agent claude-code || true`;

/** Whether a `hooks.<event>` entry is one `sbx up --lease-hints` wrote, of any version. */
export function isOurClaudeHook(entry: unknown, mocactl: string): boolean {
  const hooks = (entry as { hooks?: unknown } | null)?.hooks;
  return (
    Array.isArray(hooks) &&
    hooks.some(
      (h) =>
        typeof (h as { command?: unknown })?.command === 'string' &&
        (h as { command: string }).command.startsWith(`${mocactl} sbx hook `) &&
        (h as { command: string }).command.includes(' --agent claude-code'),
    )
  );
}

/** One `hooks.<event>` entry of Claude Code's settings. */
export function claudeHookEntry(mocactl: string, h: { event: string; matcher?: string }) {
  return {
    ...(h.matcher !== undefined ? { matcher: h.matcher } : {}),
    hooks: [{ type: 'command', command: claudeHookCommand(mocactl, h.event) }],
  };
}

export interface HookDeps {
  cwd?: string;
  stdinIsTTY?: boolean;
  readStdinBytes?: (limit?: number) => Promise<Buffer>;
  monotonicUs?: () => bigint;
  now?: () => number;
  /** The agent that ran the hook (default: the nearest non-shell from this process's parent). */
  agentPid?: () => number | undefined;
  /** Starts `mocactl ARGS` detached, holding none of this process's stdio (tests record it). */
  spawnHint?: (args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => void;
  /** The wait for the hook's input (default HOOK_STDIN_MS); tests abort their own. */
  stdinBudget?: () => AbortSignal;
  /** Told when the hook returns with its input still being read: exit at once. */
  leftPending?: () => void;
}

/** `mocactl ARGS` again (this script, under this node and its flags), detached, stdio closed. */
export function spawnDetached(
  args: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv },
  spawnFn: typeof spawn = spawn,
): void {
  const child = spawnFn(process.execPath, [...process.execArgv, process.argv[1]!, ...args], {
    cwd: o.cwd,
    env: o.env,
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', () => undefined);
  child.unref();
}

const HOOK_OPTIONS = {
  agent: { type: 'string' },
  sandbox: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} satisfies ParseArgsConfig['options'];

/** `sbx hook`; `usage` is its help. */
export async function cmdHook(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: Io,
  deps: HookDeps,
  usage: string,
): Promise<number> {
  const seq = (deps.monotonicUs ?? monotonicUs)();
  const atMs = (deps.now ?? Date.now)();
  const skip = (why: string) => {
    io.err(`sbx hook: nothing sent: ${why}`);
    return 0;
  };
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: HOOK_OPTIONS,
      });
    } catch (err) {
      return skip(sanitizeRemote((err as Error).message));
    }
    const { values, positionals } = parsed;
    if (values.help) {
      io.out(usage + '\n');
      return 0;
    }
    if (positionals.length !== 2) return skip('hook takes one EVENT');
    const event = positionals[1]!;
    if (!(HOOK_AGENTS as readonly string[]).includes(values.agent ?? '')) {
      return skip(`--agent takes ${HOOK_AGENTS.join(', ')}`);
    }
    let input: unknown;
    if (deps.stdinIsTTY !== true && deps.readStdinBytes) {
      let buf: Buffer;
      const budget = deps.stdinBudget?.() ?? AbortSignal.timeout(HOOK_STDIN_MS);
      try {
        buf = await bounded(deps.readStdinBytes(HOOK_STDIN_MAX + 1), budget);
      } catch {
        if (!budget.aborted) return skip('the hook input could not be read');
        deps.leftPending?.();
        return skip(`the hook input did not end within ${HOOK_STDIN_MS / 1000} s`);
      }
      if (buf.length > HOOK_STDIN_MAX) {
        return skip(`the hook input is over ${HOOK_STDIN_MAX} bytes`);
      }
      try {
        input = JSON.parse(buf.toString('utf8'));
      } catch {
        input = undefined;
      }
    }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return skip('the hook input is not a JSON object');
    }
    const kind = claudeCodeKind(event, input as HookInput);
    if (kind === undefined) return 0;
    const sid = (input as HookInput).session_id;
    const sandbox = values.sandbox ?? (env.MOCACTL_SBX_HOOK_SANDBOX?.trim() || undefined);
    // Always passed, 0 when not found: the child then sends nothing rather than guess.
    const agentPid = (deps.agentPid ?? (() => nearestAgent(process.ppid)))() ?? 0;
    const args = [
      'sbx',
      'hint',
      kind,
      '--seq',
      String(seq),
      '--at-ms',
      String(atMs),
      '--agent',
      values.agent!,
      '--agent-pid',
      String(agentPid),
      '--hook-event',
      event,
      ...(sandbox !== undefined ? [`--sandbox=${sandbox}`] : []),
      ...(typeof sid === 'string' && SESSION_ID_RE.test(sid) ? ['--conversation', sid] : []),
    ];
    (deps.spawnHint ?? spawnDetached)(args, { cwd: deps.cwd ?? process.cwd(), env });
    return 0;
  } catch (err) {
    return skip(sanitizeRemote(err instanceof Error ? err.message : String(err)));
  }
}
