import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_DENY, SERVER } from '../src/sbx/agent-config.js';
import { claudeArgs, serverConfig } from '../src/sbx/claude.js';
import { sbxMain } from '../src/sbx/cli.js';
import { bound, cleanupTmp, fakeCp, repo, SBX, setup, tmp, TOKEN, URL_ } from './helpers/sbx.js';

afterEach(() => {
  cleanupTmp();
  vi.unstubAllEnvs();
});

/** The allow `sbx claude` passes: every tool of the one server the run loads (#1266). */
const ALLOW_VALUE = `mcp__${SERVER}__*`;
const ALLOW = ['--allowedTools', ALLOW_VALUE];

/** The deny `sbx claude` passes: up's list, as one value of the variadic flag (#702). */
const DENY = ['--disallowed-tools', CLAUDE_DENY.join(',')];

/** Puts `root` in Cortex mode, as `sbx up --cortex` records it in .sbx/agent-config.json. */
function cortexRepo(root: string): void {
  mkdirSync(join(root, '.sbx'), { recursive: true });
  writeFileSync(
    join(root, '.sbx', 'agent-config.json'),
    JSON.stringify({ version: 1, cortex: true, files: [], dirs: [], json: [], markdown: [] }),
  );
}

/** A stand-in for the `claude` child: records its argv, then reports an exit code or an error. */
function fakeClaude(outcome: { code?: number; err?: NodeJS.ErrnoException } = { code: 0 }) {
  const calls: string[][] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  return {
    calls,
    envs,
    deps: {
      spawnClaude: (args: string[], env?: NodeJS.ProcessEnv) => {
        calls.push(args);
        envs.push(env);
        const handlers: Record<string, (x: never) => void> = {};
        queueMicrotask(() => {
          if (outcome.err) handlers.error?.(outcome.err as never);
          else handlers.exit?.((outcome.code ?? 0) as never);
        });
        return {
          on(e: 'exit' | 'error', cb: (x: never) => void) {
            handlers[e] = cb;
            return this;
          },
        };
      },
    },
  };
}

const mint = () =>
  fakeCp({ [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }) });

/** What `sbx claude` and `sbx codex` share: each launches a TUI that starts `mocactl sbx mcp`. */
describe.each([
  {
    agent: 'claude',
    fake: () => {
      const c = fakeClaude();
      return { calls: c.calls, deps: { claude: c.deps } };
    },
  },
  {
    agent: 'codex',
    fake: () => {
      const c = fakeClaude();
      return { calls: c.calls, deps: { codex: { spawnCodex: c.deps.spawnClaude } } };
    },
  },
])('mocactl sbx $agent', ({ agent, fake }) => {
  it('refuses --json: a TUI prints none, and a caller parsing stdout would get the TUI', async () => {
    const { home, env, io } = setup();
    const c = fake();
    const code = await sbxMain([agent, '--sandbox', SBX, '--json'], env, io, {
      home,
      ...c.deps,
    });
    expect(code).toBe(2);
    // The CLI's own NO_JSON guard, before dispatch: the agent is never started.
    expect(io.errs.join('\n')).toContain(`${agent} has no --json output`);
    expect(c.calls).toEqual([]);
  });

  it('forwards --control-plane-url to the server, which cannot see the flag or the env var', async () => {
    const { home, env, io } = setup();
    const c = fake();
    await sbxMain([agent, '--sandbox', SBX, '--control-plane-url', URL_], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      ...c.deps,
    });
    expect(c.calls[0]?.[1]).toContain(`"--control-plane-url","${URL_}"`);
  });

  it('leaves --control-plane-url out when it was not given, so the server resolves it as usual', async () => {
    const { home, env, io } = setup();
    const c = fake();
    await sbxMain([agent, '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      ...c.deps,
    });
    expect(c.calls[0]?.[1]).not.toContain('--control-plane-url');
  });
});

describe('mocactl sbx claude (#577)', () => {
  it('registers the sandbox MCP server with --mcp-config, strictly, and writes no config', async () => {
    const { home, env, io } = setup();
    const c = fakeClaude({ code: 0 });
    const code = await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      claude: c.deps,
    });
    expect(code).toBe(0);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toEqual([
      '--mcp-config',
      serverConfig(SBX),
      ...ALLOW,
      ...DENY,
      '--strict-mcp-config',
    ]);
    // --sandbox is forwarded to the mcp server claude starts, not dropped.
    expect(c.calls[0]?.[1]).toContain(`"--sandbox","${SBX}"`);
  });

  it("passes the caller's own arguments through, after ours", async () => {
    const { home, env, io } = setup();
    const c = fakeClaude();
    await sbxMain(
      ['claude', '--sandbox', SBX, '--', '--model', 'sonnet', 'fix the test'],
      env,
      io,
      {
        home,
        fetchImpl: mint().fetchImpl,
        claude: c.deps,
      },
    );
    expect(c.calls[0]).toEqual([
      '--mcp-config',
      serverConfig(SBX),
      ...ALLOW,
      ...DENY,
      '--strict-mcp-config',
      '--model',
      'sonnet',
      'fix the test',
    ]);
  });

  it("exits with claude's own exit code", async () => {
    const { home, env, io } = setup();
    const c = fakeClaude({ code: 3 });
    const code = await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      claude: c.deps,
    });
    expect(code).toBe(3);
  });

  it('says how to install Claude Code, and the command to run by hand, when it is not on PATH', async () => {
    const { home, env, io } = setup();
    const err: NodeJS.ErrnoException = new Error('spawn claude ENOENT');
    err.code = 'ENOENT';
    const c = fakeClaude({ err });
    const code = await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      claude: c.deps,
    });
    expect(code).toBe(1);
    const said = io.errs.join('\n');
    expect(said).toMatch(/claude is not on PATH/);
    expect(said).toMatch(/@anthropic-ai\/claude-code/);
    // The escape hatch is the real command, so it can be copied: the deny included, or running it
    // by hand would hand the agent the laptop again (#702).
    expect(said).toContain(serverConfig(SBX));
    // Quoted: a bare `*` would glob in the caller's shell before claude sees it.
    expect(said).toContain(`--allowedTools '${ALLOW_VALUE}'`);
    expect(said).toContain(`--disallowed-tools ${CLAUDE_DENY.join(',')} --strict-mcp-config`);
    expect(said).toContain('run it yourself with: CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 claude ');
  });

  it("turns auto-memory off for the run, over the caller's own value", async () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_AUTO_MEMORY', '0');
    const { home, env, io } = setup();
    const c = fakeClaude();
    await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      cwd: tmp('sbx-not-a-repo-'),
      claude: c.deps,
    });
    expect(c.envs[0]?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  });

  it("names its server's sandbox and control plane to the hooks, and drops an inherited MOCACTL_SBX_HOOK_SANDBOX", async () => {
    vi.stubEnv('MOCACTL_SBX_HOOK_SANDBOX', 'sbx-stale');
    const { home, env, io } = setup();
    const c = fakeClaude();
    const deps = { home, fetchImpl: mint().fetchImpl, cwd: tmp('sbx-not-a-repo-'), claude: c.deps };
    await sbxMain(['claude', '--sandbox', SBX, '--control-plane-url', URL_], env, io, deps);
    expect(c.envs[0]).toMatchObject({ MOCACTL_SBX_HOOK_SANDBOX: SBX, MOCACTL_SBX_URL: URL_ });
    await sbxMain(['claude'], env, io, { ...deps, cwd: bound() });
    expect(c.envs[1]).not.toHaveProperty('MOCACTL_SBX_HOOK_SANDBOX');
  });

  it('builds the config as the JSON --mcp-config takes, naming the mcp server it starts', () => {
    // With no id, `mocactl sbx mcp` resolves the binding itself: none is baked in.
    expect(JSON.parse(serverConfig())).toEqual({
      mcpServers: { sandbox: { command: 'mocactl', args: ['sbx', 'mcp'] } },
    });
    expect(JSON.parse(serverConfig(SBX)).mcpServers.sandbox?.args).toContain(SBX);
    expect(claudeArgs([])).toEqual([
      '--mcp-config',
      serverConfig(),
      ...ALLOW,
      ...DENY,
      '--strict-mcp-config',
    ]);
  });
});

describe('mocactl sbx claude allows the sandbox tools (#1266)', () => {
  it('allows every tool of the one server it loads, so a headless run works in an untrusted folder', () => {
    // Claude Code ignores .claude/settings.json's allow entries until the folder is trusted, and a
    // --print run cannot answer the trust question: without a flag-scoped allow it denies every
    // sandbox tool. --strict-mcp-config leaves this server the only one the allow can reach.
    const args = claudeArgs(['-p', 'fix the test']);
    const at = args.indexOf('--allowedTools');
    expect(at).toBeGreaterThan(0);
    expect(args[at + 1]).toBe(ALLOW_VALUE);
    // --allowedTools takes several values: the switch after its one value ends it, so the
    // caller's prompt is a prompt, not one more tool to allow.
    expect(args[at + 2]).toBe('--disallowed-tools');
    expect(args.at(-1)).toBe('fix the test');
  });

  it('allows them in Cortex mode too, where the sandbox server is the only tool source', () => {
    const args = claudeArgs(['fix the test'], undefined, undefined, true);
    expect(args).toEqual(expect.arrayContaining(ALLOW));
  });
});

describe("mocactl sbx claude denies Claude Code's local tools (#702)", () => {
  it('denies every built-in up denies, as one value, before the switch that ends the list', () => {
    const args = claudeArgs(['fix the test']);
    const at = args.indexOf('--disallowed-tools');
    expect(at).toBeGreaterThan(0);
    expect(args[at + 1]!.split(',')).toEqual([...CLAUDE_DENY]);
    // --disallowed-tools takes several values: the switch after its one value ends it, so the
    // caller's prompt is a prompt, not one more tool to deny.
    expect(args[at + 2]).toBe('--strict-mcp-config');
    expect(args.at(-1)).toBe('fix the test');
  });

  it('denies them outside a repository, where no settings.json of up can', async () => {
    const { home, env, io } = setup();
    const c = fakeClaude();
    const outside = tmp('sbx-not-a-repo-');
    const code = await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      cwd: outside,
      claude: c.deps,
    });
    expect(code).toBe(0);
    expect(c.calls[0]).toEqual(expect.arrayContaining(DENY));
  });

  it('denies them in a repository up has not set up', async () => {
    const { home, env, io } = setup();
    const c = fakeClaude();
    await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      cwd: repo(),
      claude: c.deps,
    });
    expect(c.calls[0]).toEqual(expect.arrayContaining(DENY));
  });

  it('leaves them to Cortex in a repository up --cortex set up, and says so', async () => {
    const { home, env, io } = setup();
    const c = fakeClaude();
    const r = repo();
    cortexRepo(r);
    // From a subdirectory as well: the mode belongs to the repository, as up's binding does.
    const sub = join(r, 'deep', 'er');
    mkdirSync(sub, { recursive: true });
    await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      cwd: sub,
      claude: c.deps,
    });
    expect(c.calls[0]).toEqual([
      '--mcp-config',
      serverConfig(SBX),
      ...ALLOW,
      '--strict-mcp-config',
    ]);
    expect(io.errs.join('\n')).toMatch(/Cortex blocks local tools/);
  });

  it('denies them when the Cortex record cannot be read: not knowing is not Cortex mode', async () => {
    const { home, env, io } = setup();
    const c = fakeClaude();
    const r = repo();
    mkdirSync(join(r, '.sbx'), { recursive: true });
    writeFileSync(join(r, '.sbx', 'agent-config.json'), '{ "version": 1, "cortex": true');
    await sbxMain(['claude', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      cwd: r,
      claude: c.deps,
    });
    expect(c.calls[0]).toEqual(expect.arrayContaining(DENY));
    expect(io.errs.join('\n')).not.toMatch(/Cortex/);
  });
});
