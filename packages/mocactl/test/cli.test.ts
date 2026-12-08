import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SUMMARY, USAGE, main } from '../src/cli.js';
import type { Io } from '../src/headless.js';
import type { Runtime } from '../src/runtime.js';
import { ApiError } from '../src/api/errors.js';
import { loadAuth, saveAuth } from '../src/config.js';
import { fakeControlPlane } from './helpers/fakes.js';
import { testRuntime } from './helpers/runtime.js';
import { nextTurn } from './helpers/until.js';

const io = (): Io & { outs: string[]; errs: string[] } => {
  const o = {
    outs: [] as string[],
    errs: [] as string[],
    out: (s: string) => void o.outs.push(s),
    err: (s: string) => void o.errs.push(s),
  };
  return o;
};
// `vi.fn` infers its mock's `.mock.calls` element type from the wrapped function's own
// parameter list. `buildRuntime`/`startInteractive` fakes below take rest params (rather than
// matching the real multi-arg signatures) purely so `.mock.calls[n][i]` type-checks when tests
// index into a specific call argument; the real call sites still pass their normal arguments.
const fakeBuild = (..._args: unknown[]) =>
  ({ endpoints: {}, config: {}, auth: null }) as unknown as Runtime;

describe('main', () => {
  it('prints the summary for --help and for bare mocactl, reading no config', async () => {
    for (const argv of [['--help'], []]) {
      const o = io();
      const build = vi.fn(fakeBuild);
      const start = vi.fn((..._args: unknown[]) => Promise.resolve(0));
      expect(await main(argv, {}, o, { buildRuntime: build, startInteractive: start })).toBe(0);
      const out = o.outs.join('');
      expect(out).toContain(SUMMARY);
      expect(out).toMatch(/^mocactl provides a harness service and a sandbox service/);
      expect(out).not.toContain('--endpoint URL'); // one line per command, not every flag
      expect(build).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    }
  });

  it('lists every top-level command of USAGE in the summary', () => {
    const commands = new Set(
      [...USAGE.matchAll(/^ {2}mocactl ([a-z][a-z-]*)/gm)].map((m) => m[1]!),
    );
    for (const c of commands) expect(SUMMARY).toMatch(new RegExp(`^ {2}${c} `, 'm'));
  });

  it('refuses a command-only flag on bare mocactl, as before the summary', async () => {
    for (const argv of [
      ['--all'],
      ['--json'],
      ['--record', 'F'],
      ['--config', 'd'],
      ['--tag', 't'],
    ]) {
      const o = io();
      const build = vi.fn(fakeBuild);
      expect(await main(argv, {}, o, { buildRuntime: build })).toBe(2);
      expect(o.errs.join('\n')).toContain(`${argv[0]} needs a command`);
      expect(o.outs).toEqual([]);
      expect(build).not.toHaveBeenCalled();
    }
    // The URLs every command takes are not refused: bare mocactl still prints the summary.
    const o = io();
    expect(
      await main(['--control-plane-url', 'http://cp'], {}, o, { buildRuntime: fakeBuild }),
    ).toBe(0);
    expect(o.outs.join('')).toContain(SUMMARY);
  });

  // #404: the flag is the env var in flag form, and resolvePaths is the one place that reads it.
  it('passes --profile to the runtime as MOCACTL_PROFILE', async () => {
    const o = io();
    const build = vi.fn(fakeBuild);
    await main(['--profile', 'alice', 'sessions'], {}, o, { buildRuntime: build });
    expect((build.mock.calls[0]![1] as NodeJS.ProcessEnv).MOCACTL_PROFILE).toBe('alice');
  });

  it('refuses an unusable profile name instead of using the default profile', async () => {
    const o = io();
    const build = vi.fn(fakeBuild);
    expect(await main(['--profile', '../other', 'sessions'], {}, o, { buildRuntime: build })).toBe(
      2,
    );
    expect(o.errs.join('\n')).toContain('invalid profile name');
    expect(build).not.toHaveBeenCalled();
  });

  // `mocactl sbx` is dispatched before the flag table, and MOCACTL_PROFILE is how it picks a
  // profile, so the name has to be refused before that -- resolvePaths would throw inside it.
  it('refuses an unusable MOCACTL_PROFILE before the sbx dispatch', async () => {
    for (const argv of [['sbx', 'list'], ['sessions'], []]) {
      const o = io();
      const build = vi.fn(fakeBuild);
      expect(await main(argv, { MOCACTL_PROFILE: '../bad' }, o, { buildRuntime: build })).toBe(2);
      expect(o.errs.join('\n')).toContain('invalid profile name "../bad"');
      expect(o.outs).toEqual([]);
      expect(build).not.toHaveBeenCalled();
    }
  });

  it('says where the flag goes when sbx follows a global flag', async () => {
    const o = io();
    expect(
      await main(['--profile', 'alice', 'sbx', 'ls'], {}, o, { buildRuntime: fakeBuild }),
    ).toBe(2);
    expect(o.errs.join('\n')).toContain('flags before `sbx` are not supported');
    expect(o.errs.join('\n')).toContain('MOCACTL_PROFILE=NAME');
  });

  it('points --setup and --no-animation without harness at mocactl harness', async () => {
    for (const argv of [['--setup'], ['--no-animation'], ['sessions', '--setup']]) {
      const o = io();
      const start = vi.fn((..._args: unknown[]) => Promise.resolve(0));
      expect(await main(argv, {}, o, { buildRuntime: fakeBuild, startInteractive: start })).toBe(2);
      expect(o.errs.join('\n')).toContain('only applies to `mocactl harness`');
      expect(start).not.toHaveBeenCalled();
    }
  });

  it('COMMAND --help prints only that command, with the flags every command takes', async () => {
    const help = async (...argv: string[]) => {
      const o = io();
      const build = vi.fn(fakeBuild);
      expect(await main([...argv, '--help'], {}, o, { buildRuntime: build })).toBe(0);
      expect(build).not.toHaveBeenCalled();
      return o.outs.join('');
    };
    const creds = await help('credentials');
    expect(creds).toContain('mocactl credentials add NAME');
    expect(creds).toContain('[--endpoint URL] [--json]'); // a wrapped head stays with its entry
    expect(creds).toContain('mocactl credentials delete NAME');
    expect(creds).not.toContain('mocactl sessions');
    expect(creds).toContain('flags for every command: --control-plane-url URL');
    expect(creds).toContain('mocactl --help');
    const add = await help('credentials', 'add');
    expect(add).toContain('mocactl credentials add NAME');
    expect(add).not.toContain('mocactl credentials delete');
    // A prompt is not a subcommand: every run form.
    const run = await help('run', 'hello');
    expect(run).toContain('mocactl run "prompt" --record F');
    expect(run).not.toContain('mocactl spawn');
    // Nothing named: the summary.
    expect(await help('nonsense')).toContain(SUMMARY);
    expect(await help('harness')).toContain('mocactl harness [--setup] [--no-animation]');
  });

  it("a usage error shows the failed command's help, not every command's", async () => {
    const o = io();
    expect(await main(['credentials', '--jsn'], {}, o, { buildRuntime: fakeBuild })).toBe(2);
    expect(o.errs.join('\n')).toMatch(/--jsn/);
    expect(o.errs.join('\n')).toContain('mocactl credentials add NAME');
    expect(o.errs.join('\n')).not.toContain('mocactl sessions');
    const o2 = io();
    expect(await main(['sessions', 'bogus'], {}, o2, { buildRuntime: fakeBuild })).toBe(2);
    expect(o2.errs.join('\n')).toContain('unknown sessions command "bogus"');
    expect(o2.errs.join('\n')).toContain('mocactl sessions delete ID');
    expect(o2.errs.join('\n')).not.toContain('mocactl credentials');
  });

  it('prints only the version for --version and -V when no control plane is configured', async () => {
    const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'mocactl-version-')) };
    for (const flag of ['--version', '-V']) {
      const o = io();
      const fetchImpl = vi.fn(() => Promise.reject(new Error('no network expected')));
      expect(await main([flag], env, o, { fetchImpl: fetchImpl as typeof fetch })).toBe(0);
      // Under vitest (as under tsx) no build defined MOCACTL_VERSION: a source checkout names its
      // commit, and plain `dev` is left where git can't say (a source tarball).
      expect(o.outs.join('')).toMatch(/^CLI version: dev(-[0-9a-f]{8}(-dirty)?)?\n$/);
      expect(o.errs).toEqual([]);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("adds each configured control plane's version and URL, or unreachable", async () => {
    const env = {
      XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'mocactl-version-')),
      SH_CONTROL_PLANE_URL: 'http://cp.example.invalid',
      MOCACTL_SBX_URL: 'http://sbx.example.invalid',
    };
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'http://cp.example.invalid/v1/discovery') {
        return Response.json({ harnessUrl: null, sandboxTiers: null, version: 'v1.2.3' });
      }
      throw new TypeError('fetch failed');
    });
    const o = io();
    expect(await main(['--version'], env, o, { fetchImpl: fetchImpl as typeof fetch })).toBe(0);
    const lines = o.outs.join('').split('\n');
    expect(lines[0]).toMatch(/^CLI version: dev(-[0-9a-f]{8}(-dirty)?)?$/);
    expect(lines.slice(1)).toEqual([
      'control plane:         v1.2.3 (http://cp.example.invalid)',
      'sandbox control plane: unreachable (http://sbx.example.invalid)',
      '',
    ]);
    expect(o.errs).toEqual([]);
  });

  it('says so when a control plane answers without a version', async () => {
    const env = {
      XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'mocactl-version-')),
      MOCACTL_SBX_URL: 'http://sbx.example.invalid',
    };
    const fetchImpl = vi.fn(async () =>
      Response.json({ profile: 'sandbox', execEndpoint: 'x:443' }),
    );
    const o = io();
    expect(await main(['-V'], env, o, { fetchImpl: fetchImpl as typeof fetch })).toBe(0);
    expect(o.outs.join('').split('\n').slice(1)).toEqual([
      'sandbox control plane: version unknown (http://sbx.example.invalid)',
      '',
    ]);
  });

  it('lists --version in the usage', () => {
    expect(USAGE).toContain('mocactl --version');
  });

  it('rejects an unknown command and an unknown flag', async () => {
    expect(await main(['frobnicate'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['--nope'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
  });

  it('requires a prompt for run and validates --option', async () => {
    expect(await main(['run'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    const o = io();
    expect(await main(['run', 'hi', '--option', 'oops'], {}, o, { buildRuntime: fakeBuild })).toBe(
      2,
    );
    expect(o.errs.join('\n')).toContain('--option expects key=value');
  });

  it('accepts run --new, and rejects it together with --session', async () => {
    const run = vi.fn(async (..._args: unknown[]) => 0);
    const headless = await import('../src/headless.js');
    const spy = vi.spyOn(headless, 'cmdRun').mockImplementation(run);
    onTestFinished(() => spy.mockRestore());
    expect(await main(['run', 'hi', '--new'], {}, io(), { buildRuntime: fakeBuild })).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][2]).toMatchObject({ prompt: 'hi', session: undefined });
    const o = io();
    expect(
      await main(['run', 'hi', '--new', '--session', 's1'], {}, o, { buildRuntime: fakeBuild }),
    ).toBe(2);
    expect(o.errs.join('\n')).toContain('--new and --session cannot be used together');
    expect(run).toHaveBeenCalledTimes(1);
  });

  // #419. The flag only reaches cmdRun as a boolean, so this is where the wiring is checked;
  // what it PRINTS is headless.test.ts's.
  it('passes run --show-tools through, and defaults it to false', async () => {
    const run = vi.fn(async (..._args: unknown[]) => 0);
    const headless = await import('../src/headless.js');
    const spy = vi.spyOn(headless, 'cmdRun').mockImplementation(run);
    onTestFinished(() => spy.mockRestore());
    expect(await main(['run', 'hi', '--show-tools'], {}, io(), { buildRuntime: fakeBuild })).toBe(
      0,
    );
    expect(run.mock.calls[0][2]).toMatchObject({ showTools: true });
    // Absent must be false, not undefined: `opts.showTools && ...` would pass either way, but a
    // caller that forwards the option object (the TUI, a future wrapper) should see a boolean.
    expect(await main(['run', 'hi'], {}, io(), { buildRuntime: fakeBuild })).toBe(0);
    expect(run.mock.calls[1][2]).toMatchObject({ showTools: false });
  });

  // Refused rather than ignored: --json already carries every tool frame, and a script whose flag
  // is silently dropped learns nothing.
  it('rejects --show-tools together with --json, running no turn', async () => {
    const run = vi.fn(async (..._args: unknown[]) => 0);
    const headless = await import('../src/headless.js');
    const spy = vi.spyOn(headless, 'cmdRun').mockImplementation(run);
    onTestFinished(() => spy.mockRestore());
    const o = io();
    expect(
      await main(['run', 'hi', '--show-tools', '--json'], {}, o, { buildRuntime: fakeBuild }),
    ).toBe(2);
    expect(o.errs.join('\n')).toContain('--show-tools is redundant with --json');
    expect(run).not.toHaveBeenCalled();
  });

  it('documents --show-tools in the usage, so --help stays the one source of truth', () => {
    expect(USAGE).toContain('--show-tools');
  });

  it('passes flags to the runtime builder', async () => {
    const build = vi.fn(fakeBuild);
    await main(
      ['doctor', '--control-plane-url', 'http://cp', '--harness-url', 'http://h'],
      {},
      io(),
      { buildRuntime: build },
    );
    expect(build.mock.calls[0][0]).toEqual({
      controlPlaneUrl: 'http://cp',
      harnessUrl: 'http://h',
    });
  });

  it('hands mocactl harness to startInteractive', async () => {
    const start = vi.fn((..._args: unknown[]) => Promise.resolve(0));
    expect(
      await main(['harness', '--setup'], {}, io(), {
        buildRuntime: fakeBuild,
        startInteractive: start,
      }),
    ).toBe(0);
    expect(start.mock.calls[0][1]).toEqual({ setup: true, noAnimation: false });
    expect(
      await main(['harness', 'extra'], {}, io(), {
        buildRuntime: fakeBuild,
        startInteractive: start,
      }),
    ).toBe(2);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('refuses the interactive UI without a terminal, pointing at run', async () => {
    const start = vi.fn((..._args: unknown[]) => Promise.resolve(0));
    const o = io();
    expect(
      await main(['harness'], {}, o, {
        buildRuntime: fakeBuild,
        startInteractive: start,
        stdinIsTTY: false,
      }),
    ).toBe(2);
    expect(start).not.toHaveBeenCalled();
    expect(o.errs.join('\n')).toContain('mocactl run');
  });

  // Each management command, spied on its headless function: [argv, function, the options it gets].
  it.each([
    [['sessions'], 'cmdSessions', { json: false }],
    [['sessions', '--json'], 'cmdSessions', { json: true }],
    [['sessions', 'delete', 's-1'], 'cmdSessionDelete', { id: 's-1', json: false }],
    [['credentials', '--json'], 'cmdCredentials', { json: true }],
    [['credentials', 'delete', 'gh'], 'cmdCredentialDelete', { name: 'gh', json: false }],
    [
      ['credentials', 'add', 'anthropic', '--kind', 'api-key', '--host', 'a.example,b.example'],
      'cmdCredentialAdd',
      {
        name: 'anthropic',
        kind: 'api-key',
        consumer: 'inference',
        hosts: ['a.example', 'b.example'],
        endpoint: undefined,
        stdinIsTTY: false,
      },
    ],
    [
      [
        'credentials',
        'add',
        'gh',
        '--consumer',
        'sandbox-egress',
        '--host',
        'github.com',
        '--host',
        'api.github.com',
      ],
      'cmdCredentialAdd',
      {
        name: 'gh',
        kind: 'bearer',
        consumer: 'sandbox-egress',
        hosts: ['github.com', 'api.github.com'],
        endpoint: undefined,
      },
    ],
  ] as Array<[string[], string, Record<string, unknown>]>)(
    'routes %j to %s',
    async (argv, fn, expected) => {
      const cmd = vi.fn(async (..._args: unknown[]) => 0);
      const headless = await import('../src/headless.js');
      const spy = vi.spyOn(headless, fn as 'cmdSessions').mockImplementation(cmd);
      onTestFinished(() => spy.mockRestore());
      const readStdin = async () => 'secret';
      expect(
        await main(argv, {}, io(), { buildRuntime: fakeBuild, readStdin, stdinIsTTY: false }),
      ).toBe(0);
      expect(cmd).toHaveBeenCalledTimes(1);
      expect(cmd.mock.calls[0][2]).toMatchObject(expected);
    },
  );

  it.each([
    [['sessions', 'delete'], 'usage'],
    [['sessions', 'rename', 's-1'], 'unknown sessions command "rename"'],
    [['sessions', 'delete', 's-1', 's-2'], 'usage'],
    [['credentials', 'add'], 'usage'],
    [['credentials', 'delete'], 'usage'],
    [['credentials', 'show', 'x'], 'unknown credentials command "show"'],
    [['run', 'hi', '--kind', 'bearer'], '--kind only applies to `mocactl credentials add`'],
    [['sessions', '--host', 'x'], '--host only applies to `mocactl credentials add`'],
    [['sessions', '--no-browser'], '--no-browser only applies to `mocactl login`'],
  ])('rejects %j with exit 2', async (argv, message) => {
    const o = io();
    expect(await main(argv, {}, o, { buildRuntime: fakeBuild })).toBe(2);
    expect(o.errs.join('\n')).toContain(message);
  });

  // Through the real cmdCredentialAdd, with a logged-in runtime, so only its own checks refuse.
  it.each([
    [
      'a terminal on stdin',
      ['credentials', 'add', 'gh', '--host', 'github.com'],
      true,
      'pipe the secret',
    ],
    [
      '--endpoint for another consumer',
      [
        'credentials',
        'add',
        'gh',
        '--consumer',
        'sandbox-egress',
        '--host',
        'github.com',
        '--endpoint',
        'https://x.example',
      ],
      false,
      '--endpoint only applies to --consumer inference',
    ],
  ] as Array<[string, string[], boolean, string]>)(
    'refuses credentials add with %s, before reading stdin',
    async (_label, argv, stdinIsTTY, message) => {
      const readStdin = vi.fn(async () => 'secret');
      const o = io();
      const build = () => testRuntime();
      expect(await main(argv, {}, o, { buildRuntime: build, readStdin, stdinIsTTY })).toBe(2);
      expect(readStdin).not.toHaveBeenCalled();
      expect(o.errs.join('\n')).toContain(message);
    },
  );

  it('prints the config warning', async () => {
    const o = io();
    const build = () => ({ ...fakeBuild(), configWarning: 'ignoring unreadable x' }) as Runtime;
    await main(['frobnicate'], {}, o, { buildRuntime: build });
    expect(o.errs[0]).toBe('ignoring unreadable x');
  });

  it('promote --dry-run builds and prints without a login or a control plane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-cli-promote-'));
    mkdirSync(join(dir, '.claude/commands'), { recursive: true });
    writeFileSync(join(dir, '.claude/commands/go.md'), 'go');
    const o = io();
    expect(await main(['promote', dir, '--dry-run'], {}, o, { buildRuntime: fakeBuild })).toBe(0);
    expect(o.outs.join('')).toContain('dry run: not uploaded');
    expect(USAGE).toContain('mocactl promote DIR [--dry-run] [--json]');
  });

  it('bundles delete needs exactly one digest, and bundles has no third subcommand', async () => {
    expect(await main(['bundles', 'delete'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['bundles', 'delete', 'a', 'b'], {}, io(), { buildRuntime: fakeBuild })).toBe(
      2,
    );
    const o = io();
    expect(await main(['bundles', 'promote'], {}, o, { buildRuntime: fakeBuild })).toBe(2);
    expect(o.errs.join('')).toContain('unknown bundles command "promote"');
    expect(USAGE).toContain('mocactl bundles delete DIGEST [--json]');
  });

  it('routes bundles list to the listing, and refuses a digest with it (#559)', async () => {
    const listConfigBundles = vi.fn(async () => ({ bundles: [] }));
    const build = () => testRuntime({ cp: fakeControlPlane({ listConfigBundles }) });
    const o = io();
    expect(await main(['bundles', 'list'], {}, o, { buildRuntime: build })).toBe(0);
    expect(listConfigBundles).toHaveBeenCalledOnce();
    expect(o.errs.join('')).toContain('no config bundles');
    // The listing is how you FIND a digest, so taking one would be nonsense.
    const d = io();
    expect(
      await main(['bundles', 'list', 'sha256:' + 'a'.repeat(64)], {}, d, { buildRuntime: build }),
    ).toBe(2);
    expect(listConfigBundles).toHaveBeenCalledOnce();
    expect(USAGE).toContain('mocactl bundles list [--json]');
  });

  it('promote needs exactly one directory', async () => {
    expect(await main(['promote'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['promote', 'a', 'b'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
  });

  it('rejects --config together with --session, and --config outside run', async () => {
    const o = io();
    expect(
      await main(['run', 'hi', '--session', 's1', '--config', 'sha256:x'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(o.errs.join('')).toContain('fixed when it is created');
    const o2 = io();
    expect(
      await main(['sessions', '--config', 'sha256:x'], {}, o2, { buildRuntime: fakeBuild }),
    ).toBe(2);
    expect(o2.errs.join('')).toContain('only applies to');
  });

  it('rejects an empty or blank --config rather than running without the bundle', async () => {
    for (const blank of ['', '   ']) {
      const o = io();
      expect(await main(['run', 'hi', '--config', blank], {}, o, { buildRuntime: fakeBuild })).toBe(
        2,
      );
      expect(o.errs.join('')).toContain('--config');
    }
  });
});

describe('login --no-browser', () => {
  const run = async (argv: string[]) => {
    const steps: string[] = [];
    const rt = testRuntime({
      auth: null,
      cp: fakeControlPlane({
        pollDeviceAuth: async () => ({
          token: 'new-api',
          subject: 'github:9',
          roles: [],
          expiresAt: 4_000_000_000,
        }),
      }),
    });
    const loginHelpers = {
      copy: async (t: string) => void steps.push(`copy ${t}`),
      openUrl: (u: string) => void steps.push(`open ${u}`),
    };
    const code = await main(argv, {}, io(), { buildRuntime: () => rt, loginHelpers });
    await nextTurn();
    return { code, steps };
  };

  it('copies the code and opens the browser without the flag', async () => {
    expect(await run(['login'])).toEqual({
      code: 0,
      steps: ['copy ABCD-1234', 'open https://github.com/login/device'],
    });
  });

  it('touches neither the clipboard nor the browser with it', async () => {
    expect(await run(['login', '--no-browser'])).toEqual({ code: 0, steps: [] });
  });
});

describe('B14: an expired login is refreshed before a command runs', () => {
  it('refreshes once, then lists sessions with the new token', async () => {
    const rt = testRuntime();
    const expired = { ...rt.auth!, expiresAt: 1, refreshToken: 'mrt_old' };
    saveAuth(rt.paths, expired);
    rt.auth = expired;
    const seen: string[] = [];
    rt.cp = fakeControlPlane({
      refreshAuth: async () => ({
        token: 'api-new',
        subject: 'github:1',
        roles: [],
        expiresAt: 4_000_000_000,
        refreshToken: 'mrt_new',
      }),
      listSessions: async () => {
        seen.push(rt.auth!.apiToken);
        return { sessions: [], nextCursor: null };
      },
    });
    expect(await main(['sessions'], {}, io(), { buildRuntime: () => rt })).toBe(0);
    expect(seen).toEqual(['api-new']);
    expect(loadAuth(rt.paths, 'http://cp')?.refreshToken).toBe('mrt_new');
  });

  it('says the login could not be refreshed, rather than "not logged in", when the control plane is down', async () => {
    const rt = testRuntime();
    const expired = { ...rt.auth!, expiresAt: 1, refreshToken: 'mrt_old' };
    saveAuth(rt.paths, expired);
    rt.auth = expired;
    rt.cp = fakeControlPlane({
      refreshAuth: async () => {
        throw new ApiError('control-plane', 0, 'network_error', 'ECONNREFUSED');
      },
    });
    const o = io();
    expect(await main(['sessions'], {}, o, { buildRuntime: () => rt })).toBe(2);
    expect(o.errs.join('')).toMatch(/could not be refreshed/);
  });

  it('says "not logged in" once the control plane refused the refresh token', async () => {
    const rt = testRuntime();
    const expired = { ...rt.auth!, expiresAt: 1, refreshToken: 'mrt_old' };
    saveAuth(rt.paths, expired);
    rt.auth = expired;
    rt.cp = fakeControlPlane(); // refreshAuth: invalid_grant by default
    const o = io();
    expect(await main(['sessions'], {}, o, { buildRuntime: () => rt })).toBe(2);
    expect(o.errs.join('')).toMatch(/not logged in/);
    expect(rt.auth).not.toHaveProperty('refreshToken');
  });
});

describe('B14 commands', () => {
  it('routes auth token and logout, and refuses their misuse', async () => {
    expect(await main(['auth'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['auth', 'nope'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['logout', 'extra'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['sessions', '--all'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(USAGE).toContain('mocactl auth token');
    expect(USAGE).toContain('mocactl logout [--all]');
  });
});

/* ---------------- spawn / subagents / get ---------------- */

describe('spawn / subagents / get', () => {
  it('spawn routes --config, --kind, --repo, --ref, --tag through to cmdSpawn', async () => {
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    const DIGEST = 'sha256:' + 'a'.repeat(64);
    expect(
      await main(
        [
          'spawn',
          'do a thing',
          '--config',
          DIGEST,
          '--kind',
          'solve',
          '--repo',
          'https://x',
          '--ref',
          'main',
          '--tag',
          'parent-1',
        ],
        {},
        io(),
        { buildRuntime: fakeBuild },
      ),
    ).toBe(0);
    expect(stub).toHaveBeenCalledTimes(1);
    expect(stub.mock.calls[0][2]).toMatchObject({
      prompt: 'do a thing',
      kind: 'solve',
      configRef: DIGEST,
      repoUrl: 'https://x',
      ref: 'main',
      tag: 'parent-1',
    });
  });

  it('approve / reject route the sessionId, --gate and --feedback through to cmdDecide', async () => {
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdDecide').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(
      await main(['approve', 'sess-1', '--gate', '0'], {}, io(), { buildRuntime: fakeBuild }),
    ).toBe(0);
    // Gate ids count from 0, so `--gate 0` must survive the parse.
    expect(stub.mock.calls[0][2]).toMatchObject({
      sessionId: 'sess-1',
      action: 'approve',
      gateId: 0,
    });
    expect(
      await main(['reject', 'sess-1', '--feedback', 'use git log'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub.mock.calls[1][2]).toMatchObject({
      sessionId: 'sess-1',
      action: 'reject',
      feedback: 'use git log',
    });
    expect(stub.mock.calls[1][2]).not.toHaveProperty('gateId');
  });

  it('refuses a non-numeric --gate, a missing sessionId, and --gate outside approve/reject', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdDecide');
    onTestFinished(() => spy.mockRestore());
    const o = io();
    expect(
      await main(['approve', 'sess-1', '--gate', 'first'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(o.errs.join('\n')).toContain('--gate must be a whole gate number');
    expect(await main(['approve'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['approve', 'a', 'b'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    const o2 = io();
    expect(await main(['get', 's', '--gate', '1'], {}, o2, { buildRuntime: fakeBuild })).toBe(2);
    expect(o2.errs.join('\n')).toContain('--gate only applies to');
    expect(spy).not.toHaveBeenCalled();
  });

  it('follow-up routes both positionals and --out through to cmdFollowUp', async () => {
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdFollowUp').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(
      await main(['follow-up', 'sess-1', 'and now this', '--out', '/tmp/x'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({
      sessionId: 'sess-1',
      prompt: 'and now this',
      outDir: '/tmp/x',
    });
    // The prompt is the second positional, so a missing one is usage, not an empty follow-up.
    expect(await main(['follow-up', 'sess-1'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['follow-up', 'a', 'b', 'c'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it('--out applies to get and follow-up, and nothing else', async () => {
    const o = io();
    expect(await main(['subagents', '--out', '/tmp/x'], {}, o, { buildRuntime: fakeBuild })).toBe(
      2,
    );
    expect(o.errs.join('\n')).toContain(
      '--out only applies to `mocactl get` and `mocactl follow-up`',
    );
  });

  it('--require-approval reaches cmdSpawn, and only on spawn', async () => {
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(
      await main(['spawn', 'p', '--kind', 'prompt', '--require-approval'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ requireApproval: true });
    const o = io();
    expect(await main(['run', 'p', '--require-approval'], {}, o, { buildRuntime: fakeBuild })).toBe(
      2,
    );
    expect(o.errs.join('\n')).toContain('--require-approval only applies to');
  });

  it('spawn refuses an invalid --kind at the CLI level (never reaches cmdSpawn)', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const o = io();
    expect(
      await main(['spawn', 'p', '--kind', 'converge'], {}, o, { buildRuntime: fakeBuild }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    expect(o.errs.join('\n')).toContain('--kind must be prompt or solve');
  });

  it('rejects --repo / --ref outside spawn, and --tag outside spawn/subagents/watch', async () => {
    for (const extra of [
      ['--repo', 'u'],
      ['--ref', 'r'],
    ]) {
      expect(await main(['sessions', ...extra], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    }
    expect(await main(['run', 'p', '--tag', 't'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    // --tag on subagents is allowed.
    const sub = await import('../src/subagent.js');
    const spy = vi.spyOn(sub, 'cmdSubagents').mockImplementation(async () => 0);
    onTestFinished(() => spy.mockRestore());
    expect(await main(['subagents', '--tag', 't'], {}, io(), { buildRuntime: fakeBuild })).toBe(0);
  });

  it('--config is accepted on both run and spawn, rejected elsewhere', async () => {
    const sub = await import('../src/subagent.js');
    const spawnStub = vi.spyOn(sub, 'cmdSpawn').mockImplementation(async () => 0);
    onTestFinished(() => spawnStub.mockRestore());
    const run = await import('../src/headless.js');
    const runStub = vi.spyOn(run, 'cmdRun').mockImplementation(async () => 0);
    onTestFinished(() => runStub.mockRestore());
    const DIGEST = 'sha256:' + 'b'.repeat(64);
    expect(
      await main(['spawn', 'p', '--config', DIGEST, '--kind', 'prompt'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(
      await main(['run', 'p', '--config', DIGEST], {}, io(), { buildRuntime: fakeBuild }),
    ).toBe(0);
    expect(
      await main(['sessions', '--config', DIGEST], {}, io(), { buildRuntime: fakeBuild }),
    ).toBe(2);
  });

  it('subagents refuses extra positionals and routes --json through', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSubagents').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(await main(['subagents', 'extra'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(stub).not.toHaveBeenCalled();
    expect(await main(['subagents', '--json'], {}, io(), { buildRuntime: fakeBuild })).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ json: true });
  });

  it('watch refuses extra positionals and routes --tag/--json through', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdWatch').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(await main(['watch', 'extra'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(stub).not.toHaveBeenCalled();
    expect(
      await main(['watch', '--tag', 'batch-1', '--json'], {}, io(), { buildRuntime: fakeBuild }),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ tag: 'batch-1', json: true });
  });

  it('get needs exactly one sessionId and threads --out through', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdGet').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(await main(['get'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    expect(await main(['get', 'a', 'b'], {}, io(), { buildRuntime: fakeBuild })).toBe(2);
    // --out only on get.
    expect(await main(['sessions', '--out', '/tmp'], {}, io(), { buildRuntime: fakeBuild })).toBe(
      2,
    );
    expect(
      await main(['get', 'sess1', '--out', '/tmp/x'], {}, io(), { buildRuntime: fakeBuild }),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ sessionId: 'sess1', outDir: '/tmp/x' });
  });

  it('USAGE documents every subagent command so --help remains the one source of truth', () => {
    expect(USAGE).toContain('mocactl spawn');
    expect(USAGE).toContain('mocactl subagents');
    expect(USAGE).toContain('mocactl watch');
    expect(USAGE).toContain('mocactl get');
  });

  it('spawn --prompt-file reads the prompt from the file (UTF-8, trimmed)', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const path = join(dir, 'prompt.txt');
    // Trailing newline + leading whitespace must be trimmed; the body is a multi-line
    // string with '#' and '$(…)' — exactly the shape that an inline argv would be refused for.
    writeFileSync(path, '\n# diagnosis\nthe failure is in $(cat broken)\n');
    expect(
      await main(['spawn', '--prompt-file', path, '--kind', 'prompt'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub).toHaveBeenCalledTimes(1);
    expect(stub.mock.calls[0][2]).toMatchObject({
      prompt: '# diagnosis\nthe failure is in $(cat broken)',
      kind: 'prompt',
    });
  });

  it('spawn --prompt-file with an inline prompt is refused (mutex, exit 2)', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const path = join(dir, 'prompt.txt');
    writeFileSync(path, 'from file');
    const o = io();
    expect(
      await main(['spawn', '--prompt-file', path, 'and', 'inline', '--kind', 'prompt'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    expect(o.errs.join('\n')).toContain('cannot be used together');
  });

  it('spawn --prompt-file on a missing file exits 2 with a clear read error', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const path = join(tmpdir(), 'mocactl-prompt-file-does-not-exist-' + Date.now());
    const o = io();
    expect(
      await main(['spawn', '--prompt-file', path, '--kind', 'prompt'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    expect(o.errs.join('\n')).toContain('--prompt-file: cannot read');
    expect(o.errs.join('\n')).toContain(path);
  });

  it('spawn --prompt-file on an empty file exits 2 and names the file', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const path = join(dir, 'empty.txt');
    writeFileSync(path, '   \n\n\t\n');
    const o = io();
    expect(
      await main(['spawn', '--prompt-file', path, '--kind', 'prompt'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    const errs = o.errs.join('\n');
    expect(errs).toContain('has no prompt content');
    expect(errs).toContain(path);
  });

  it('spawn --prompt-file on a directory exits 2 (not a regular file)', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const o = io();
    expect(
      await main(['spawn', '--prompt-file', dir, '--kind', 'prompt'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    expect(o.errs.join('\n')).toContain('is not a regular file');
  });

  it('spawn --prompt-file refuses a symlink with a deliberate message (not raw ELOOP)', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const real = join(dir, 'real.txt');
    const link = join(dir, 'link.txt');
    writeFileSync(real, 'hi');
    symlinkSync(real, link);
    const o = io();
    expect(
      await main(['spawn', '--prompt-file', link, '--kind', 'prompt'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    const errs = o.errs.join('\n');
    expect(errs).toContain('is a symlink');
    expect(errs).not.toContain('ELOOP');
  });

  it.skipIf(process.platform === 'win32')(
    'spawn --prompt-file refuses a FIFO without blocking on open',
    async () => {
      const mod = await import('../src/subagent.js');
      const spy = vi.spyOn(mod, 'cmdSpawn');
      onTestFinished(() => spy.mockRestore());
      const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
      const path = join(dir, 'fifo');
      execFileSync('mkfifo', [path]);
      const o = io();
      // Without O_NONBLOCK, open(2) would park waiting for a writer and this test would hang.
      expect(
        await main(['spawn', '--prompt-file', path, '--kind', 'prompt'], {}, o, {
          buildRuntime: fakeBuild,
        }),
      ).toBe(2);
      expect(spy).not.toHaveBeenCalled();
      expect(o.errs.join('\n')).toContain('is not a regular file');
    },
  );

  it('spawn --prompt-file refuses an oversized file via fstat before reading it', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const path = join(dir, 'big.txt');
    // One byte over the 64 KiB cap; the fstat short-circuit must fire regardless of content shape.
    writeFileSync(path, 'x'.repeat(64 * 1024 + 1));
    const o = io();
    expect(
      await main(['spawn', '--prompt-file', path, '--kind', 'prompt'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(spy).not.toHaveBeenCalled();
    const errs = o.errs.join('\n');
    expect(errs).toContain('bytes; max is');
    expect(errs).toContain(path);
  });

  it('spawn --prompt-file composes with --kind solve + --repo/--ref', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-prompt-file-'));
    const path = join(dir, 'prompt.txt');
    writeFileSync(path, 'solve this');
    expect(
      await main(
        ['spawn', '--prompt-file', path, '--kind', 'solve', '--repo', 'https://x', '--ref', 'main'],
        {},
        io(),
        { buildRuntime: fakeBuild },
      ),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({
      prompt: 'solve this',
      kind: 'solve',
      repoUrl: 'https://x',
      ref: 'main',
    });
  });

  it('--prompt-file is refused outside spawn', async () => {
    const o = io();
    expect(await main(['run', '--prompt-file', '/tmp/x'], {}, o, { buildRuntime: fakeBuild })).toBe(
      2,
    );
    expect(o.errs.join('\n')).toContain('--prompt-file only applies to `mocactl spawn`');
  });
});

/* ---------------- workloads ---------------- */

describe('workloads and spawn --workload', () => {
  it('spawn routes --workload through to cmdSpawn; --workload is refused elsewhere', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(
      await main(['spawn', 'p', '--kind', 'prompt', '--workload', 'demo'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ kind: 'prompt', workloadId: 'demo' });
    const o = io();
    expect(await main(['run', 'p', '--workload', 'demo'], {}, o, { buildRuntime: fakeBuild })).toBe(
      2,
    );
    expect(o.errs.join('\n')).toContain('--workload only applies to `mocactl spawn`');
  });

  it('spawn routes --writable through to cmdSpawn; --writable is refused elsewhere', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    const argv = ['spawn', 'p', '--kind', 'prompt', '--workload', 'demo', '--writable'];
    expect(await main(argv, {}, io(), { buildRuntime: fakeBuild })).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ workloadId: 'demo', writable: true });
    expect(
      await main(['spawn', 'p', '--kind', 'prompt', '--workload', 'demo'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub.mock.calls[1][2]).toMatchObject({ writable: false });
    const o = io();
    expect(await main(['run', 'p', '--writable'], {}, o, { buildRuntime: fakeBuild })).toBe(2);
    expect(o.errs.join('\n')).toContain('--writable only applies to `mocactl spawn`');
  });

  it('spawn routes --async through to cmdSpawn; --async is refused elsewhere', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    expect(
      await main(['spawn', 'p', '--kind', 'prompt', '--async'], {}, io(), {
        buildRuntime: fakeBuild,
      }),
    ).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ async: true });
    const o = io();
    expect(await main(['run', 'p', '--async'], {}, o, { buildRuntime: fakeBuild })).toBe(2);
    expect(o.errs.join('\n')).toContain('--async only applies to `mocactl spawn`');
  });

  it('spawn routes --label through to cmdSpawn; --label is refused elsewhere', async () => {
    const mod = await import('../src/subagent.js');
    const stub = vi.fn(async (..._a: unknown[]) => 0);
    const spy = vi.spyOn(mod, 'cmdSpawn').mockImplementation(stub);
    onTestFinished(() => spy.mockRestore());
    const argv = ['spawn', 'p', '--kind', 'prompt', '--label', 'diagnose'];
    expect(await main(argv, {}, io(), { buildRuntime: fakeBuild })).toBe(0);
    expect(stub.mock.calls[0][2]).toMatchObject({ label: 'diagnose' });
    const o = io();
    expect(
      await main(['subagents', '--label', 'diagnose'], {}, o, { buildRuntime: fakeBuild }),
    ).toBe(2);
    expect(o.errs.join('\n')).toContain('--label only applies to `mocactl spawn`');
  });

  it('spawn --writable without --workload exits 2 before spawning', async () => {
    const mod = await import('../src/subagent.js');
    const spy = vi.spyOn(mod, 'cmdSpawn');
    onTestFinished(() => spy.mockRestore());
    const o = io();
    expect(
      await main(['spawn', 'p', '--kind', 'prompt', '--writable'], {}, o, {
        buildRuntime: fakeBuild,
      }),
    ).toBe(2);
    expect(o.errs.join('\n')).toContain('--writable needs --workload ID');
    expect(spy).not.toHaveBeenCalled();
  });

  it('routes workloads create, list, get and delete; --context and --name only on create', async () => {
    const mod = await import('../src/workloads.js');
    const create = vi.fn(async (..._a: unknown[]) => 0);
    const get = vi.fn(async (..._a: unknown[]) => 0);
    const del = vi.fn(async (..._a: unknown[]) => 0);
    const list = vi.fn(async (..._a: unknown[]) => 0);
    const spies = [
      vi.spyOn(mod, 'cmdWorkloadCreate').mockImplementation(create),
      vi.spyOn(mod, 'cmdWorkloadGet').mockImplementation(get),
      vi.spyOn(mod, 'cmdWorkloadDelete').mockImplementation(del),
      vi.spyOn(mod, 'cmdWorkloadList').mockImplementation(list),
    ];
    onTestFinished(() => spies.forEach((s) => s.mockRestore()));
    const run = (argv: string[], o = io()) => main(argv, {}, o, { buildRuntime: fakeBuild });

    expect(
      await run(['workloads', 'create', '--context', 'ctx.context', '--name', 'demo', '--json']),
    ).toBe(0);
    expect(create.mock.calls[0][2]).toMatchObject({
      contextPath: 'ctx.context',
      name: 'demo',
      json: true,
    });
    expect(await run(['workloads', 'get', 'demo', '--json'])).toBe(0);
    expect(get.mock.calls[0][2]).toMatchObject({ id: 'demo', json: true });
    expect(await run(['workloads', 'delete', 'demo'])).toBe(0);
    expect(del.mock.calls[0][2]).toMatchObject({ id: 'demo', json: false });
    // `list` takes no id, so it never reaches the id-required branch the others share (#552).
    expect(await run(['workloads', 'list', '--json'])).toBe(0);
    expect(list.mock.calls[0][2]).toMatchObject({ json: true });

    expect(
      await run([
        'workloads',
        'create',
        '--context',
        'ctx.context',
        '--sandboxes',
        '2',
        '--mount',
        'writable',
      ]),
    ).toBe(0);
    expect(create.mock.calls[1][2]).toMatchObject({ sandboxes: 2, mount: 'writable' });
    for (const bad of [
      ['--sandboxes', '0'],
      ['--sandboxes', 'x'],
      ['--sandboxes', '1.5'],
      ['--sandboxes', '1', '--mount', 'rw'],
    ]) {
      const o = io();
      expect(await run(['workloads', 'create', '--context', 'c', ...bad], o)).toBe(2);
      expect(o.errs.join('\n')).toMatch(/--(sandboxes|mount) must be/);
    }
    expect(await run(['workloads', 'get', 'demo', '--sandboxes', '1'])).toBe(2);
    expect(await run(['spawn', 'p', '--mount', 'writable'])).toBe(2);
    const noContext = io();
    expect(await run(['workloads', 'create'], noContext)).toBe(2);
    expect(noContext.errs.join('\n')).toContain('needs --context FILE');
    const noSub = io();
    expect(await run(['workloads'], noSub)).toBe(2);
    expect(noSub.errs.join('\n')).toContain('needs create, list, get or delete');
    // An id on the listing is a mistake, not a filter.
    expect(await run(['workloads', 'list', 'demo'])).toBe(2);
    expect(await run(['workloads', 'get'])).toBe(2);
    expect(await run(['workloads', 'delete', 'a', 'b'])).toBe(2);
    expect(await run(['workloads', 'get', 'demo', '--context', 'x'])).toBe(2);
    expect(await run(['sessions', '--name', 'x'])).toBe(2);
    expect(create).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(USAGE).toContain('mocactl workloads create --context FILE');
    expect(USAGE).toContain('mocactl workloads list');
    expect(USAGE).toContain('--workload ID');
  });
});
