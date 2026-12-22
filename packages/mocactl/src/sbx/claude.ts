import { spawn } from 'node:child_process';
import { q } from '@moca/sandbox-client';
import { SBX_EXIT, type SbxCtx } from './commands.js';
import { CLAUDE_DENY, SERVER } from './agent-config.js';
import { CORTEX_NOTE } from './sync.js';

/**
 * `mocactl sbx claude` (#577): Claude Code pointed at this sandbox for one run, with the
 * first-session approval question taken out of the way.
 *
 * Why a launcher, when `up` already writes `.mcp.json` and `enabledMcpjsonServers`: those keys
 * pre-approve the server only once Claude Code also trusts the folder, and that trust lives in
 * `~/.claude.json`, where only the user's own answer to the dialog puts it — `up` cannot and
 * should not write there. Both gates are also recorded against the directory `claude` was
 * started **in**, while `.mcp.json` is found by searching upwards, so a session started below
 * the root asks every time, whatever `up` wrote. `--mcp-config` carries the server for this one
 * run instead: flag-scoped, so no approval is asked, nothing is written anywhere (not even the
 * sticky `disabledMcpjsonServers` rejection a past decline left — the flag-scoped server is not
 * the project-scoped one that key disables), and the JSON names the server explicitly, so the
 * directory `claude` was started in no longer matters. `--strict-mcp-config` keeps the
 * project-scoped copy in `.mcp.json` from being loaded and asked about as well (verified
 * against claude 2.1.308, from the root, from a subdirectory, and over a past decline).
 *
 * The one question no flag takes away is the folder trust itself: a folder Claude Code has
 * never trusted gets its trust dialog once, whatever is passed (the default exits; answering
 * yes records the trust for the folder, and subdirectories inherit it). Harmless, but not
 * nothing — the messages and docs say "asks nothing about the server", not "asks nothing".
 * Until that folder is trusted, Claude Code also ignores the allow rules in its
 * `.claude/settings.json` — and a `--print` run, which cannot answer the question, then denies
 * every tool the agent calls (#1266). `--allowedTools` carries the one server's tools for the
 * run instead, so a headless session keeps them wherever it starts; it widens nothing, since
 * `--strict-mcp-config` leaves that server the only one loaded.
 *
 * `--strict-mcp-config` also means the session loads no MCP server but this one. Run `claude`
 * yourself when you want your other servers, and answer its questions.
 *
 * Neither flag touches Claude Code's built-in tools, which act on the laptop: only a deny does.
 * `up`'s deny list is in the repository's `.claude/settings.json`, so it is missing from any
 * other directory, `--sandbox ID` from outside a repository included (#702). `--disallowed-tools`
 * carries the same list for this one run instead, so the agent works through the sandbox wherever
 * it is started. The exception is a repository `up --cortex` set up: there Cortex blocks the local
 * tools in every session with the sandbox's tools, this one included, and a `Read` deny would stop
 * Claude Code loading the project's CLAUDE.md, which is what that mode is for (#568).
 */

/**
 * The `--mcp-config` value: this sandbox's MCP server as the JSON Claude Code documents for the
 * flag (it takes a file path or an inline string; inline leaves nothing behind to clean up).
 *
 * With no `id`, `mocactl sbx mcp` resolves the binding itself, as it does for Claude Code and
 * OpenCode, so the agent follows `up`'s binding rather than a copy of it. An explicit
 * `--sandbox ID` is passed on, so it reaches the server that is actually started; so is an
 * explicit `--control-plane-url`, which otherwise would steer only the launcher — Claude Code
 * passes its whole environment to a stdio server (unlike Codex, #639), so the env-var case
 * arrives without help, but a flag is not the environment.
 */
export function serverConfig(id?: string, url?: string): string {
  const args = ['sbx', 'mcp'];
  if (id) args.push('--sandbox', id);
  if (url) args.push('--control-plane-url', url);
  return JSON.stringify({ mcpServers: { [SERVER]: { command: 'mocactl', args } } });
}

/**
 * The tools `--allowedTools` allows: every tool of the one server this run loads. Claude Code
 * ignores `.claude/settings.json` allow entries until the folder is trusted, and a headless
 * `--print` run cannot answer the trust question, so without this flag it denies the sandbox
 * tools (#1266). `--strict-mcp-config` keeps that server the only one the pattern can reach.
 */
export const CLAUDE_ALLOW = `mcp__${SERVER}__*`;

/**
 * What `claude` is run with: the server, its tools allowed, the local tools denied (unless
 * Cortex blocks them), then `--strict-mcp-config`, then the caller's own arguments, so a user's
 * `--mcp-config` (the flag takes several), `--allowedTools` or model choice wins by coming later.
 * `--mcp-config`, `--allowedTools` and `--disallowed-tools` all take several values; the switch
 * after each one ends it, so a prompt in `rest` is never read as a server or a tool. The allow
 * and deny lists are one value each for the same reason.
 */
export function claudeArgs(
  rest: readonly string[],
  id?: string,
  url?: string,
  cortex = false,
): string[] {
  return [
    '--mcp-config',
    serverConfig(id, url),
    '--allowedTools',
    CLAUDE_ALLOW,
    ...(cortex ? [] : ['--disallowed-tools', CLAUDE_DENY.join(',')]),
    '--strict-mcp-config',
    ...rest,
  ];
}

/** `args` as a shell would take them back: a word with anything but `[\w,./:=-]` is quoted. */
const shellArgs = (args: readonly string[]): string =>
  args.map((a) => (/^[\w,./:=-]+$/.test(a) ? a : q(a))).join(' ');

/** What `cmdClaude` needs of a child process: its exit code, or why it could not start. */
interface ClaudeChild {
  on(event: 'exit', cb: (code: number | null) => void): unknown;
  on(event: 'error', cb: (err: NodeJS.ErrnoException) => void): unknown;
}

export interface ClaudeDeps {
  /** Injected in tests; spawns the real `claude` otherwise. */
  spawnClaude?: (args: string[], env: NodeJS.ProcessEnv) => ClaudeChild;
}

/**
 * Keeps this machine's auto-memory out of the session where no settings.json of `up` is read.
 * `1` beats both a settings `autoMemoryEnabled: true` and the caller's own `0`.
 */
const NO_MEMORY = 'CLAUDE_CODE_DISABLE_AUTO_MEMORY=1';

/**
 * Runs `claude` with this sandbox's MCP server, inheriting the terminal (Claude Code is a TUI),
 * and exits with its code. `sandboxId` is only set when the user named one with `--sandbox`;
 * `cortex` only when the repository it was started in is in Cortex mode.
 */
export async function cmdClaude(
  c: SbxCtx,
  rest: readonly string[],
  deps: ClaudeDeps = {},
  sandboxId?: string,
  urlFromFlag?: string,
  cortex = false,
): Promise<number> {
  // `--json` is refused before dispatch: `claude` is in the CLI's NO_JSON set, since a TUI
  // prints none and a caller parsing stdout would get the TUI.
  const args = claudeArgs(rest, sandboxId, urlFromFlag, cortex);
  if (cortex) c.io.err(`sbx: ${CORTEX_NOTE}`);
  // The hooks `up --lease-hints` installs name the server's sandbox and control plane from these.
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  delete env.MOCACTL_SBX_HOOK_SANDBOX;
  if (sandboxId) env.MOCACTL_SBX_HOOK_SANDBOX = sandboxId;
  if (urlFromFlag) env.MOCACTL_SBX_URL = urlFromFlag;
  const child: ClaudeChild = deps.spawnClaude
    ? deps.spawnClaude(args, env)
    : spawn('claude', args, { stdio: 'inherit', env });
  return new Promise<number>((resolve) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      c.io.err(
        err.code === 'ENOENT'
          ? 'sbx: claude is not on PATH: install Claude Code (npm i -g @anthropic-ai/claude-code), ' +
              `or run it yourself with: ${NO_MEMORY} claude ${shellArgs(claudeArgs([], sandboxId, urlFromFlag, cortex))}`
          : `sbx: could not run claude: ${err.message}`,
      );
      resolve(SBX_EXIT.failed);
    });
    child.on('exit', (code: number | null) => resolve(code ?? SBX_EXIT.failed));
  });
}
