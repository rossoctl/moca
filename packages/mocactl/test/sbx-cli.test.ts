import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import {
  authLockPath,
  DEFAULT_CONFIG,
  loadAuth,
  loadConfig,
  saveAuth,
  saveConfig,
} from '../src/config.js';
import { cmdLogin, devicePrompt } from '../src/headless.js';
import { buildRuntime } from '../src/runtime.js';
import { SandboxApiClient } from '../src/sbx/api.js';
import {
  openSbxRuntime,
  SBX_COMMANDS,
  SBX_OVERVIEW,
  SBX_USAGE,
  sbxMain,
  sbxPaths,
} from '../src/sbx/cli.js';
import { conditions } from '../../sandbox-relay/test/helpers/conditions.js';
import { createWaitingForActivation } from '../src/sbx/commands.js';
import { readBoundSandbox } from '../src/sbx/state.js';
import { ExecMachineryError, LeaseControlError } from '@moca/sandbox-client';
import type { ExecFactory } from '../src/sbx/exec.js';
import {
  fakeCp,
  fakeLease,
  LOGIN,
  sandbox,
  SBX,
  setup,
  TOKEN,
  URL_,
  type Handler,
  MADE_UP_NAME,
} from './helpers/sbx.js';
import { nextTurn } from './helpers/until.js';

const MOCA_URL = 'https://moca-api.example.invalid';

const DEVICE = {
  deviceCode: 'dc',
  userCode: 'ABCD-EFGH',
  verificationUri: 'https://github.com/login/device',
  interval: 0,
  expiresIn: 900,
};
const loginBody = (token: string, subject: string) => ({
  token,
  subject,
  displayName: 'Ana',
  roles: [],
  expiresAt: 4_000_000_000,
  refreshToken: `mrt_${token}`,
  refreshExpiresAt: 4_000_000_000,
});
const SBX_DISCOVERY = { profile: 'sandbox', execEndpoint: 'sbx-exec.example.invalid:443' };

describe('mocactl sbx (SBX0 §6.1, 1b subset)', () => {
  it('is reached from the top-level CLI', async () => {
    const { env, io } = setup();
    expect(await main(['sbx', '--help'], env, io)).toBe(0);
    expect(io.outs.join('')).toContain('mocactl sbx login');
  });

  it('opens its usage with what an sbx sandbox is, on --help and bare (#599)', async () => {
    const help = setup();
    expect(await sbxMain(['--help'], help.env, help.io, { home: help.home })).toBe(0);
    const bare = setup();
    expect(await sbxMain([], bare.env, bare.io, { home: bare.home })).toBe(2);
    for (const text of [help.io.outs.join(''), bare.io.errs.join('\n')]) {
      expect(
        text.startsWith(
          'An sbx sandbox is a workspace on the sandbox service, made from a template',
        ),
      ).toBe(true);
      const about = text.slice(0, text.indexOf('usage (the sandbox service):'));
      const flat = about.replace(/\s+/g, ' ');
      // What the commands really do: copies made by up and push, the configuration up writes,
      // Bob's local tools left live, the agent's edits back by pull, how long a sandbox lasts,
      // and not the sandbox a `mocactl harness` session's tools run in.
      expect(flat).toContain(
        'In a git repository, `mocactl sbx up` creates or reuses one, copies the working tree',
      );
      // No repository needed: a sandbox from a template, used by ID.
      expect(flat).toContain(
        '`mocactl sbx create` makes one (from the default template, or `--template ID`)',
      );
      expect(flat).toContain('`proc` needs one made with `--mode lease+processes`');
      expect(flat).toContain("not on this machine (Bob's local tools stay available");
      expect(flat).toContain('apart from the agent configuration `up` adds');
      expect(flat).toContain(
        'The copy is not kept in sync: `mocactl sbx push` sends later local edits',
      );
      expect(flat).toContain(
        "`mocactl sbx pull --apply` applies the agent's edits here as a patch",
      );
      expect(flat).toContain('the sandbox ends after a period without use (7 days by default)');
      expect(flat).toContain('SH_CONTROL_PLANE_URL: these commands do not see it');
    }
  });

  it('keeps the definition out of a usage error, which shows the error and the usage (#599)', async () => {
    for (const argv of [['nope'], ['list', '--bogus'], ['egress', '--json', '--ndjson']]) {
      const { env, io, home } = setup();
      expect(await sbxMain(argv, env, io, { home })).toBe(2);
      const text = io.errs.join('\n');
      expect(text).toMatch(/^sbx: |^Unknown option/);
      // The whole usage for an unknown command, the command's own for a misused one (#867).
      expect(text).toMatch(/\nusage( \(the sandbox service\))?:\n/);
      expect(text).not.toContain('An sbx sandbox is');
    }
  });

  it('lists its commands in the order a user reaches for them, every one present (#599)', async () => {
    const { env, io, home } = setup();
    expect(await sbxMain(['--help'], env, io, { home })).toBe(0);
    const words = [...io.outs.join('').matchAll(/^ {2}mocactl sbx (\S+)/gm)].map((m) => m[1]);
    const order = words.filter((w, i) => w !== words[i - 1]);
    expect(order).toEqual([
      // A repository's sandbox, from login to logout.
      ...[
        'login',
        'up',
        'claude',
        'codex',
        'mcp',
        'hint',
        'hook',
        'run',
        'put',
        'status',
        'pull',
        'push',
        'list',
      ],
      ...['doctor', 'rm', 'logout'],
      // By hand, credentials, templates, then the admins' commands.
      ...[
        'create',
        'get',
        'mode',
        'reset',
        'proc',
        'token',
        'auth',
        'env',
        'egress',
        'credentials',
      ],
      // (the admins' `templates transfer` and `quota` are in the one templates line).
      ...['templates', 'quota', 'settings', 'policy', 'hosts', 'admin'],
    ]);
  });

  it('lists every command on one line, with no flags, on --help and bare', async () => {
    const help = setup();
    expect(await sbxMain(['--help'], help.env, help.io, { home: help.home })).toBe(0);
    const bare = setup();
    expect(await sbxMain([], bare.env, bare.io, { home: bare.home })).toBe(2);
    // Every command of the full usage, once, each with its one-line summary.
    const all = new Set(
      [...SBX_USAGE.matchAll(/^ {2}mocactl sbx ([a-z][a-z+|-]*)/gm)].map((m) => m[1]),
    );
    expect(new Set(SBX_COMMANDS())).toEqual(all);
    expect(SBX_COMMANDS().length).toBe(all.size);
    for (const line of SBX_OVERVIEW.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(100);
      if (line.startsWith('  mocactl sbx ')) expect(line).toMatch(/^ {2}mocactl sbx \S+ {2,}\S/);
    }
    for (const text of [help.io.outs.join(''), bare.io.errs.join('\n')]) {
      expect(text).toContain(SBX_OVERVIEW);
      expect(text).toMatch(/^ {2}mocactl sbx login {2,}log in$/m);
      // No flag explanations, and no login code talk: those are `COMMAND --help`'s.
      expect(SBX_OVERVIEW).not.toMatch(/--(?!help)[a-z]/);
      expect(text).not.toContain('copies the code');
      expect(text).toContain('admins only:');
      expect(text).toContain('Run `mocactl sbx COMMAND --help`');
    }
  });

  it("login --help: the sandbox service's URL, and no clipboard or browser talk", async () => {
    const { env, io } = setup();
    expect(await main(['sbx', 'login', '--help'], env, io)).toBe(0);
    const out = io.outs.join('');
    expect(out).toContain("--control-plane-url: the sandbox service's URL;");
    expect(out).toContain('--no-browser: only print the sign-in URL and code');
    expect(out).not.toMatch(/copies|clipboard|opens the browser/);
    expect(out).toContain('The control plane comes from --control-plane-url, MOCACTL_SBX_URL');
    // login takes no --record (it would record a secret); list does.
    expect(out).not.toContain('--record F');
    const ls = setup();
    expect(await main(['sbx', 'list', '--help'], ls.env, ls.io)).toBe(0);
    expect(ls.io.outs.join('')).toContain('--record F: append one NDJSON line');
  });

  describe('COMMAND --help shows that command, not every command', () => {
    const help = async (...argv: string[]) => {
      const { env, io } = setup();
      expect(await main(['sbx', ...argv, '--help'], env, io)).toBe(0);
      return io.outs.join('');
    };

    it('credentials --help: every credentials form, and nothing else', async () => {
      const out = await help('credentials');
      for (const form of [
        'credentials list',
        'credentials add NAME',
        'credentials presets',
        'credentials delete NAME',
      ])
        expect(out).toContain(`mocactl sbx ${form}`);
      expect(out).not.toContain('mocactl sbx up');
      expect(out).not.toContain('mocactl sbx login');
      expect(out).toContain('mocactl sbx --help');
      // --preset ID is not a sandbox ID.
      expect(out).not.toContain('.sbx/sandbox.json');
    });

    it('a subcommand narrows it further: templates create, proc logs', async () => {
      const create = await help('templates', 'create');
      expect(create).toContain('mocactl sbx templates create --spec F');
      expect(create).toContain('--dry-run: reads the policy'); // its whole description
      expect(create).not.toContain('mocactl sbx templates build');
      const logs = await help('proc', 'logs');
      expect(logs).toContain('mocactl sbx proc logs (NAME|ID)');
      expect(logs).not.toContain('mocactl sbx proc start');
      expect(logs).toContain('.sbx/sandbox.json'); // its [SANDBOX] is the sandbox's
    });

    it('two forms that share one description stay together (templates quota)', async () => {
      const out = await help('templates', 'quota');
      expect(out).toContain('mocactl sbx templates quota TARGET [--templates N]');
      expect(out).toContain('mocactl sbx templates quota TARGET --clear');
      expect(out).toContain("set a subject's template quotas");
      expect(out).not.toContain('mocactl sbx quota [--json]');
    });

    it('a subcommand narrows too, by list or its old name ls (#1183)', async () => {
      for (const sub of ['list', 'ls']) {
        const list = await help('credentials', sub);
        expect(list).toContain('mocactl sbx credentials list [--json]');
        expect(list).not.toContain('mocactl sbx credentials add');
        expect(list).not.toContain('mocactl sbx credentials delete');
      }
    });

    it('a word that is not a subcommand is ignored: run -- CMD, an id', async () => {
      expect(await help('rm', 'sbx-123')).toContain('mocactl sbx rm [SANDBOX]');
      const { env, io } = setup();
      expect(await main(['sbx', 'run', '--help', '--', 'ls'], env, io)).toBe(0);
      expect(io.outs.join('')).toContain('mocactl sbx run [--sandbox SANDBOX]');
      expect(io.outs.join('')).not.toContain('mocactl sbx put');
    });

    it("a usage error shows the failed command's help, not every command's", async () => {
      const { env, io } = setup();
      // An unknown flag: the parse fails, yet the help is still the command's own.
      expect(await main(['sbx', 'credentials', 'list', '--jsn'], env, io)).toBe(2);
      const err = io.errs.join('\n');
      expect(err).toMatch(/--jsn/);
      expect(err).toContain('mocactl sbx credentials list [--json]');
      expect(err).not.toContain('mocactl sbx credentials add');
      expect(err).not.toContain('mocactl sbx up');
      // The error is the exit code: no list of the others, no Ctrl-C.
      expect(err).not.toMatch(/exit codes|Ctrl-C/);
      expect(err).toContain('Run `mocactl sbx --help` for the list of all commands.');
      // --help keeps them: there they are reference.
      expect(await help('credentials', 'ls')).toMatch(/exit codes: 0 ok/);
      // A misused flag after a parse that succeeded, with a string flag's value before the word.
      const { io: io2 } = setup();
      expect(await main(['sbx', '--sandbox', SBX, 'ls', '--timeout', '5'], env, io2)).toBe(2);
      expect(io2.errs.join('\n')).toContain(
        'mocactl sbx list [--all] [--include-deleted] [--json]',
      );
      expect(io2.errs.join('\n')).not.toContain('mocactl sbx run');
      // No command, or an unknown one: the whole usage, as before.
      const { io: io3 } = setup();
      expect(await main(['sbx', 'bogus'], env, io3)).toBe(2);
      expect(io3.errs.join('\n')).toContain('mocactl sbx up');
    });

    it('every command has its own help; bare --help still lists them all', async () => {
      const all = await help();
      for (const command of all.matchAll(/^ {2}mocactl sbx ([a-z]+)/gm)) {
        const out = await help(command[1]!);
        expect(out, command[1]).not.toBe(all);
        expect(out, command[1]).toContain(`mocactl sbx ${command[1]}`);
      }
      expect(all).toContain('mocactl sbx login');
      expect(all).toContain('mocactl sbx up');
    });
  });

  it('passes the terminal check and stdin through from the top-level CLI to sbx run', async () => {
    const { env, io } = setup();
    let read = 0;
    const readStdin = async () => (read++, '');
    expect(
      await main(['sbx', 'run', '--sandbox', SBX], env, io, { stdinIsTTY: true, readStdin }),
    ).toBe(2);
    expect(read).toBe(0);
    expect(
      await main(['sbx', 'run', '--sandbox', SBX], env, io, { stdinIsTTY: false, readStdin }),
    ).toBe(2);
    expect(read).toBe(1);
  });

  it('run: reports a mint refused template_unavailable once, without retrying', async () => {
    const { home, env, io } = setup();
    const M =
      "template 't1' build sha256:1 cannot start: its worker is not installed on host host-1; an operator installs it";
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 409,
        body: {
          error: 'template_unavailable',
          message: M,
          readiness: 'unavailable',
          reason: 'not_installed',
        },
      }),
    });
    let sent = 0;
    const { leaseControl, leaseKeepalive } = fakeLease();
    const execFactory: ExecFactory = (o) => ({
      exec: async () => {
        await o.token({ force: false, minValidS: 60, activity: true });
        sent++;
        throw new Error('the command never runs: the mint is refused');
      },
      close: () => {},
      leaseControl,
      leaseKeepalive,
    });
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory,
      }),
    ).toBe(1);
    expect(io.errs.join('\n')).toContain(M);
    expect(cp.calls.filter((x) => x.path === `/v1/sandboxes/${SBX}/token`)).toHaveLength(1);
    expect(sent).toBe(0);
  });

  describe('the token mint waits for a worker that is not attached (§7.4)', () => {
    const MINT = `POST /v1/sandboxes/${SBX}/token`;
    /** grpc-js's status.UNAVAILABLE. */
    const GRPC_UNAVAILABLE = 14;
    const GRPC_UNKNOWN = 2;
    const ACTIVATING = "template 't1' is activating; its worker is starting";
    /** A mint answered by `answers` in turn (the last one repeats), counted. */
    function minting(
      answers: (() => { status: number; body: unknown; headers?: Record<string, string> })[],
    ) {
      let n = 0;
      const cp = fakeCp({ [MINT]: () => answers[Math.min(n++, answers.length - 1)]!() });
      return { cp, mints: () => n };
    }
    const refused = (error: string, message: string, retryAfter?: string) => () => ({
      status: 409,
      body: { error, message, readiness: 'activating' },
      ...(retryAfter !== undefined ? { headers: { 'retry-after': retryAfter } } : {}),
    });
    const minted = () => ({ status: 200, body: TOKEN });
    /** An Exec that asks for its token, then runs (or does as `run` says), counted. */
    function execs(run?: (n: number) => Promise<unknown>) {
      let sent = 0;
      const callIds: (string | undefined)[] = [];
      const { leaseControl, leaseKeepalive } = fakeLease();
      const execFactory: ExecFactory = (o) => ({
        exec: async (_command, opts) => {
          await o.token({ force: false, minValidS: 60, activity: true });
          sent++;
          callIds.push(opts?.callId);
          if (run) return (await run(sent)) as never;
          return {
            stdout: Buffer.from('ran\n'),
            stderr: Buffer.alloc(0),
            exitCode: 0,
            truncated: false,
            lease: [],
          };
        },
        close: () => {},
        leaseControl,
        leaseKeepalive,
      });
      return { execFactory, sent: () => sent, callIds };
    }
    function clock() {
      const slept: number[] = [];
      let t = 0;
      return {
        slept,
        sleep: async (ms: number) => {
          slept.push(ms);
          t += ms;
        },
        now: () => t,
      };
    }

    it("run waits out a mint's template_not_active, saying why, then runs", async () => {
      const { home, env, io } = setup();
      const m = minting([
        refused('template_not_active', ACTIVATING, '20'),
        refused('template_not_active', ACTIVATING, '20'),
        minted,
      ]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      expect(m.mints()).toBe(3);
      expect(k.slept).toEqual([20_000, 20_000]);
      expect(x.sent()).toBe(1);
      expect(Buffer.concat(io.outB).toString()).toBe('ran\n');
      expect(
        io.errs.filter((e) => e === `sbx: ${ACTIVATING}; waiting 20 s for the template's worker`),
      ).toHaveLength(2);
    });

    it('waits out no_active_slot the same way', async () => {
      const { home, env, io } = setup();
      const FULL = "template 't1' has no active slot: every host holding it is at its limit";
      const m = minting([refused('no_active_slot', FULL), minted]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      // No Retry-After: 30 s.
      expect(k.slept).toEqual([30_000]);
      expect(io.errs).toContain(`sbx: ${FULL}; waiting 30 s for the template's worker`);
      expect(x.sent()).toBe(1);
    });

    it("says the refusal's reason while it waits: memory short, or stopped for a system-wide template", async () => {
      const { home, env, io } = setup();
      const NA = "template 't1' is unavailable: retry after the wait";
      const why = (reason: string) => () => ({
        status: 409,
        body: { error: 'template_not_active', message: NA, readiness: 'unavailable', reason },
        headers: { 'retry-after': '5' },
      });
      const m = minting([why('memory'), why('preempted'), why('no_such_reason'), minted]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      const waits = io.errs.filter((e) => e.endsWith("waiting 5 s for the template's worker"));
      expect(waits).toEqual([
        `sbx: ${NA} (no host holding it has the memory for its worker now); waiting 5 s for the template's worker`,
        `sbx: ${NA} (stopped to make room for a system-wide template; it starts again when there is room); waiting 5 s for the template's worker`,
        `sbx: ${NA}; waiting 5 s for the template's worker`,
      ]);
    });

    /** A mint refused 503 host_unavailable (host failover §6.4): a takeover at `until`, or stuck. */
    const lost =
      (
        extra: { until?: number; stuck?: string; draining?: boolean; migrating?: boolean },
        retryAfter: string,
        error = 'host_unavailable',
      ) =>
      () => ({
        status: 503,
        body: {
          error,
          message: "template 't1' build b1's host is unavailable",
          readiness: 'unavailable',
          reason: 'host_unavailable',
          ...extra,
        },
        headers: { 'retry-after': retryAfter },
      });

    it('waits out a 503 host_unavailable, saying when the takeover is due or why none comes, then runs', async () => {
      const { home, env, io } = setup();
      const m = minting([
        // 2100-01-01: due. The mint's clock is the real one, so a time in 1970 is overdue.
        lost({ until: 4102444800 }, '330'),
        lost({ until: 300 }, '31'),
        lost({ stuck: 'no_failover_target' }, '30'),
        lost({ stuck: 'fsync_not_below_timeout' }, '30'),
        lost({ stuck: 'relay_too_old' }, '30'),
        lost({ stuck: 'target_shared_root_not_ok' }, '30'),
        minted,
      ]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      expect(k.slept).toEqual([330_000, 31_000, 30_000, 30_000, 30_000, 30_000]);
      expect(x.sent()).toBe(1);
      expect(io.errs.filter((e) => e.includes('host is unavailable'))).toEqual([
        "sbx: the sandbox's host is unavailable; another host is due to take it over at 2100-01-01T00:00:00Z; waiting 330 s for the template's worker",
        "sbx: the sandbox's host is unavailable; its takeover by another host, due at 1970-01-01T00:05:00Z, is overdue; waiting 31 s for the template's worker",
        "sbx: the sandbox's host is unavailable, and no other host can take it over yet: no other host holds a verified copy; waiting 30 s for the template's worker",
        "sbx: the sandbox's host is unavailable, and no other host can take it over yet: a host's fsync bound is not below its CephFS session timeout; waiting 30 s for the template's worker",
        "sbx: the sandbox's host is unavailable, and no other host can take it over yet: the build's record shows no live write from a relay at this release since it was written (most likely an un-upgraded relay: upgrade it first); waiting 30 s for the template's worker",
        "sbx: the sandbox's host is unavailable, and no other host can take it over yet: every other host holding a verified copy reports its shared root not ok (stale, unreachable, recovering or unknown); waiting 30 s for the template's worker",
      ]);
    });

    it("waits out a drained build's 503 at the mint, saying it moves rather than that it is taken over", async () => {
      const { home, env, io } = setup();
      const m = minting([lost({ draining: true, until: 4102444800 }, '5'), minted]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      expect(k.slept).toEqual([5_000]);
      expect(io.errs).toContain(
        "sbx: the sandbox's host is being drained for maintenance; it moves to another host by 2100-01-01T00:00:00Z; waiting 5 s for the template's worker",
      );
    });

    it("waits out a migrating worker's 503 at the mint, saying it is being migrated (plan 5 D8)", async () => {
      const { home, env, io } = setup();
      const m = minting([lost({ migrating: true, until: 4102444800 }, '5'), minted]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      expect(k.slept).toEqual([5_000]);
      expect(io.errs).toContain(
        "sbx: the sandbox's worker is being migrated (or moved back); it serves again by 2100-01-01T00:00:00Z; waiting 5 s for the template's worker",
      );
    });

    it("words the 503 of an undo draining the replica the sandbox is on as the migration's, never its host's (plan 5 D10)", async () => {
      const { home, env, io } = setup();
      const m = minting([
        () => ({
          status: 503,
          body: {
            error: 'host_unavailable',
            message:
              "template 'default': worker sbx_default_b is draining to move hf5_default_2's workspaces back",
            readiness: 'unavailable',
            reason: 'host_unavailable',
            migrating: true,
            until: 4102444800,
          },
          headers: { 'retry-after': '5' },
        }),
        minted,
      ]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      expect(io.errs).toContain(
        "sbx: the sandbox's worker is being migrated (or moved back); it serves again by 2100-01-01T00:00:00Z; waiting 5 s for the template's worker",
      );
      expect(io.errs.join('\n')).not.toMatch(/host is (unavailable|being drained)/);
    });

    it('gives up on host_unavailable at the same 10-minute bound', async () => {
      const { home, env, io } = setup();
      const m = minting([lost({ until: 1000 }, '360')]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(1);
      expect(k.slept).toEqual([360_000, 240_000]);
      expect(m.mints()).toBe(3);
      // Its own line after the full wait: no "retry after the wait", no milliseconds.
      expect(io.errs.at(-1)).toBe(
        "sbx: the sandbox's host is unavailable; its takeover by another host, due at 1970-01-01T00:16:40Z, is overdue",
      );
      expect(x.sent()).toBe(0);
    });

    it('throws any other 503 at once', async () => {
      const { home, env, io } = setup();
      const m = minting([lost({ until: 300 }, '30', 'maintenance'), minted]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(1);
      expect(k.slept).toEqual([]);
      expect(m.mints()).toBe(1);
      expect(x.sent()).toBe(0);
    });

    it('gives up after 10 minutes with the last refusal', async () => {
      const { home, env, io } = setup();
      const m = minting([refused('template_not_active', ACTIVATING, '90')]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(1);
      // 6 x 90 s, then the 60 s left: 600 s, and the mint after it is the last.
      expect(k.slept).toEqual([90_000, 90_000, 90_000, 90_000, 90_000, 90_000, 60_000]);
      expect(m.mints()).toBe(8);
      expect(io.errs.at(-1)).toContain(ACTIVATING);
      expect(io.errs.at(-1)).not.toContain('waiting');
      expect(x.sent()).toBe(0);
    });

    it("rm's check before the delete waits at most 60 s, then refuses the delete", async () => {
      const { home, env, io } = setup();
      const m = minting([refused('template_not_active', ACTIVATING, '30')]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['rm', SBX], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(1);
      expect(k.slept).toEqual([30_000, 30_000]);
      expect(io.errs.at(-1)).toContain('nothing was deleted');
      expect(x.sent()).toBe(0);
    });

    it('Ctrl-C during the wait ends it: exit 130, no Exec sent', async () => {
      const { home, env, io } = setup();
      const m = minting([refused('template_not_active', ACTIVATING, '30')]);
      const x = execs();
      const ac = new AbortController();
      const slept: number[] = [];
      // The user presses Ctrl-C while the command waits: a long sleep that only its signal ends.
      const sleep = (ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          slept.push(ms);
          signal?.addEventListener('abort', () => resolve(), { once: true });
          ac.abort();
        });
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep,
          signal: ac.signal,
        }),
      ).toBe(130);
      expect(slept).toEqual([30_000]);
      expect(m.mints()).toBe(1);
      expect(x.sent()).toBe(0);
    });

    // sbx get's mint says activity: false, which the control plane never answers with a wait
    // (§7.4): the minute's budget only bounds a control plane that does, and stays.
    it('sbx get (a read) waits a minute at most', async () => {
      const { home, env, io } = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'lease' }) }),
        [MINT]: refused('template_not_active', ACTIVATING, '25'),
      });
      const x = execs();
      const k = clock();
      await sbxMain(['get', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: x.execFactory,
        sleep: k.sleep,
        now: k.now,
      });
      expect(k.slept).toEqual([25_000, 25_000, 10_000]);
      // Its mints are activity: false ones.
      const mints = cp.calls.filter((c) => c.path === `/v1/sandboxes/${SBX}/token`);
      expect(mints.length).toBeGreaterThan(0);
      expect(mints.every((c) => (c.body as { activity?: unknown })?.activity === false)).toBe(true);
    });

    it('sbx env prints its exports when the worker is stopped', async () => {
      const { home, env, io } = setup();
      // As the control plane answers a stopped worker's sandbox: an activity mint waits, an
      // activity: false one mints.
      const cp = fakeCp({
        [MINT]: (req) =>
          (req.body as { activity?: unknown } | undefined)?.activity === false
            ? minted()
            : refused('template_not_active', ACTIVATING, '30')(),
      });
      const k = clock();
      expect(
        await sbxMain(['env', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(0);
      expect(io.outs.join('')).toContain("export SBX_SANDBOX_ID='sbx_node22'");
      expect(k.slept).toEqual([]);
      expect(cp.calls.filter((c) => c.path === `/v1/sandboxes/${SBX}/token`)).toHaveLength(1);
    });

    it('still does not retry template_unavailable', async () => {
      const { home, env, io } = setup();
      const m = minting([refused('template_unavailable', 'its worker is not installed', '5')]);
      const x = execs();
      const k = clock();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
          sleep: k.sleep,
          now: k.now,
        }),
      ).toBe(1);
      expect(m.mints()).toBe(1);
      expect(k.slept).toEqual([]);
      expect(x.sent()).toBe(0);
    });

    it('retries an Exec refused worker_stopping once, after a fresh mint', async () => {
      const STOPPING = 'worker_stopping: this worker is stopping; retry';
      const stopping = () =>
        new ExecMachineryError(
          `sandbox failure: ${STOPPING}`,
          GRPC_UNAVAILABLE,
          'machinery',
          false,
          STOPPING,
        );
      // Refused once: the fresh mint is the wait the control plane answers while the drained
      // worker is still attached (its preempt ask pending), then a token once it is back.
      {
        const { home, env, io } = setup();
        const m = minting([minted, refused('template_not_active', ACTIVATING, '10'), minted]);
        const x = execs(async (n) => {
          if (n === 1) throw stopping();
          return {
            stdout: Buffer.from('ran\n'),
            stderr: Buffer.alloc(0),
            exitCode: 0,
            truncated: false,
            lease: [],
          };
        });
        const k = clock();
        expect(
          await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
            home,
            fetchImpl: m.cp.fetchImpl,
            execFactory: x.execFactory,
            sleep: k.sleep,
            now: k.now,
          }),
        ).toBe(0);
        expect(x.sent()).toBe(2);
        expect(m.mints()).toBe(3);
        expect(k.slept).toEqual([10_000]);
        expect(io.errs).toContain(`sbx: ${ACTIVATING}; waiting 10 s for the template's worker`);
        // One Exec of the command's: both tries under one correlation id.
        expect(x.callIds).toHaveLength(2);
        expect(x.callIds[0]).toBeDefined();
        expect(x.callIds[1]).toBe(x.callIds[0]);
        expect(Buffer.concat(io.outB).toString()).toBe('ran\n');
      }
      // Refused twice: once only, then the refusal is the failure (125).
      {
        const { home, env, io } = setup();
        const m = minting([minted]);
        const x = execs(async () => {
          throw stopping();
        });
        expect(
          await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
            home,
            fetchImpl: m.cp.fetchImpl,
            execFactory: x.execFactory,
          }),
        ).toBe(125);
        expect(x.sent()).toBe(2);
        expect(m.mints()).toBe(2);
        expect(io.errs.join('\n')).toContain('worker_stopping');
      }
      // Any other UNAVAILABLE (a lost connection; the command may have run) is never sent again.
      {
        const { home, env, io } = setup();
        const m = minting([minted]);
        const x = execs(async () => {
          throw new ExecMachineryError(
            'sandbox failure: UNAVAILABLE: connection reset',
            GRPC_UNAVAILABLE,
            'machinery',
            true,
            'connection reset',
          );
        });
        expect(
          await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
            home,
            fetchImpl: m.cp.fetchImpl,
            execFactory: x.execFactory,
          }),
        ).toBe(125);
        expect(x.sent()).toBe(1);
        expect(m.mints()).toBe(1);
      }
    });

    // A shared-workspace worker refuses every Exec until its Adopt returns (host failover §6.2):
    // nothing ran, so it is retried once, after a fresh mint, as worker_stopping is.
    it('retries an Exec refused worker_starting once, after a fresh mint', async () => {
      const STARTING = 'worker_starting: this worker has not attached to a relay yet';
      const { home, env, io } = setup();
      const m = minting([minted]);
      const x = execs(async (n) => {
        if (n === 1)
          throw new ExecMachineryError(
            `sandbox failure: ${STARTING}`,
            GRPC_UNAVAILABLE,
            'machinery',
            false,
            STARTING,
          );
        return {
          stdout: Buffer.from('ran\n'),
          stderr: Buffer.alloc(0),
          exitCode: 0,
          truncated: false,
          lease: [],
        };
      });
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
          home,
          fetchImpl: m.cp.fetchImpl,
          execFactory: x.execFactory,
        }),
      ).toBe(0);
      expect(x.sent()).toBe(2);
      expect(m.mints()).toBe(2);
      expect(x.callIds[1]).toBe(x.callIds[0]);
      expect(Buffer.concat(io.outB).toString()).toBe('ran\n');
    });

    // The relay's own refusal for a sandbox with no worker attached (an undo's restart, a
    // takeover's start; #1471): it routes nothing, so nothing ran, and the fresh mint waits for
    // the worker to be attached. Only as sent before any event (UNKNOWN, not may-have-run).
    it('retries an Exec the relay refused with no live worker once, after a mint that waits for the worker', async () => {
      const NO_WORKER = "no live worker for sandbox 'sbx_w'";
      const noWorker = (mayHaveRun = false, code = GRPC_UNKNOWN) =>
        new ExecMachineryError(
          `sandbox failure: UNKNOWN: ${NO_WORKER}`,
          code,
          'machinery',
          mayHaveRun,
          NO_WORKER,
        );
      {
        const { home, env, io } = setup();
        const m = minting([minted, refused('template_not_active', ACTIVATING, '2'), minted]);
        const x = execs(async (n) => {
          if (n === 1) throw noWorker();
          return {
            stdout: Buffer.from('ran\n'),
            stderr: Buffer.alloc(0),
            exitCode: 0,
            truncated: false,
            lease: [],
          };
        });
        const k = clock();
        expect(
          await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
            home,
            fetchImpl: m.cp.fetchImpl,
            execFactory: x.execFactory,
            sleep: k.sleep,
            now: k.now,
          }),
        ).toBe(0);
        expect(x.sent()).toBe(2);
        expect(m.mints()).toBe(3);
        expect(k.slept).toEqual([2_000]);
        expect(x.callIds[1]).toBe(x.callIds[0]);
        expect(Buffer.concat(io.outB).toString()).toBe('ran\n');
      }
      // Not after the command may have run, nor as another code: sent once.
      for (const err of [noWorker(true), noWorker(false, GRPC_UNAVAILABLE)]) {
        const { home, env, io } = setup();
        const m = minting([minted]);
        const x = execs(async () => {
          throw err;
        });
        expect(
          await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
            home,
            fetchImpl: m.cp.fetchImpl,
            execFactory: x.execFactory,
          }),
        ).toBe(125);
        expect(x.sent()).toBe(1);
        expect(m.mints()).toBe(1);
      }
    });
  });

  it('needs a control plane URL, and says how to give one', async () => {
    // No login either: a login's own controlPlaneUrl is the last fallback (a login file alone).
    const { home, io } = setup({ loggedIn: false });
    expect(await sbxMain(['list'], { HOME: home }, io, { home })).toBe(2);
    expect(io.errs.join('\n')).toMatch(/--control-plane-url|MOCACTL_SBX_URL/);
  });

  it("falls back to the login's own control plane when nothing else names one", async () => {
    // sbx-auth.json alone, no MOCACTL_SBX_URL, no config (a login file copied without config.json).
    const { home, io } = setup();
    const cp = fakeCp({ 'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [] } }) });
    expect(await sbxMain(['list'], { HOME: home }, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(cp.calls.map((c) => `${c.method} ${c.path}`)).toContain('GET /v1/sandboxes');
  });

  it('asks for a login first (exit 3)', async () => {
    const { home, env, io } = setup({ loggedIn: false });
    const cp = fakeCp({});
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(3);
    expect(io.errs.join('\n')).toContain('mocactl sbx login');
    expect(cp.calls).toEqual([]);
  });

  it('logs in by device flow, stores the login in sbx-auth.json, and remembers the URL given by flag', async () => {
    const { home, paths, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
      'POST /v1/auth/device': () => ({ status: 200, body: DEVICE }),
      'POST /v1/auth/device/token': () => ({
        status: 200,
        body: loginBody('api-new', 'github:7'),
      }),
    });
    expect(
      await sbxMain(['login', '--control-plane-url', URL_], { HOME: home }, io, {
        home,
        fetchImpl: cp.fetchImpl,
      }),
    ).toBe(0);
    expect(io.errs.join('\n')).toContain('ABCD-EFGH');
    expect(loadAuth(sbxPaths(paths), URL_)?.apiToken).toBe('api-new');
    expect(existsSync(paths.authFile)).toBe(false); // MOCA's auth.json is not touched
    expect(loadConfig(paths).config.sbxControlPlaneUrl).toBe(URL_);
    // Nothing was configured before, so there is no change to announce.
    expect(io.errs.join('\n')).not.toMatch(/is changing from/);
  });

  describe('sbx login --test-user N (ADR-0045)', () => {
    const COMBINED = { profile: 'combined', execEndpoint: 'sbx-exec.example.invalid:443' };
    const SECRET = 's'.repeat(32); // notsecret

    it('logs in with no browser, stores it in sbx-auth.json, and remembers the URL', async () => {
      const { home, paths, io } = setup({ loggedIn: false });
      const cp = fakeCp({
        'GET /v1/discovery': () => ({ status: 200, body: COMBINED }),
        'POST /v1/auth/test-token': () => ({ status: 200, body: loginBody('api-t', 'test:7') }),
      });
      expect(
        await sbxMain(
          ['login', '--test-user', '7', '--control-plane-url', URL_],
          { HOME: home, MOCA_TEST_USER_SECRET: SECRET },
          io,
          { home, fetchImpl: cp.fetchImpl },
        ),
      ).toBe(0);
      expect(loadAuth(sbxPaths(paths), URL_)?.apiToken).toBe('api-t');
      expect(existsSync(paths.authFile)).toBe(false); // MOCA's auth.json is not touched
      expect(loadConfig(paths).config.sbxControlPlaneUrl).toBe(URL_);
      // No device code was printed: that is the whole point of the flag.
      expect(io.errs.join('\n')).not.toContain('ABCD-EFGH');
      const token = cp.calls.find((c) => c.path === '/v1/auth/test-token');
      expect(token?.body).toMatchObject({ index: 7, secret: SECRET });
      // The secret travels in the body, never in a URL a proxy log would keep.
      expect(cp.calls.every((c) => !c.path.includes(SECRET))).toBe(true);
    });

    // A sandbox-only stack is the configuration this flag exists for: the control plane mounts
    // /v1/auth/test-token on `sandbox` too (ADR-0045), where enrollment is the login gate, so the
    // client must send the secret rather than refuse the profile before asking anything.
    it('logs in against a sandbox-profile control plane too', async () => {
      const { home, paths, io } = setup({ loggedIn: false });
      const cp = fakeCp({
        'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
        'POST /v1/auth/test-token': () => ({ status: 200, body: loginBody('api-t', 'test:3') }),
      });
      expect(
        await sbxMain(
          ['login', '--test-user', '3'],
          { HOME: home, MOCACTL_SBX_URL: URL_, MOCA_TEST_USER_SECRET: SECRET },
          io,
          { home, fetchImpl: cp.fetchImpl },
        ),
      ).toBe(0);
      expect(cp.calls.find((c) => c.path === '/v1/auth/test-token')?.body).toMatchObject({
        index: 3,
        secret: SECRET,
      });
      expect(loadAuth(sbxPaths(paths), URL_)?.apiToken).toBe('api-t');
      expect(io.errs.join('\n')).not.toContain('serves no test users');
    });

    // Still refused: a MOCA control plane, whose discovery has no sandbox profile at all.
    it('refuses a control plane that is not the sandbox service, before sending the secret', async () => {
      const { home, paths, io } = setup({ loggedIn: false });
      const cp = fakeCp({ 'GET /v1/discovery': () => ({ status: 404, body: {} }) });
      expect(
        await sbxMain(
          ['login', '--test-user', '1'],
          { HOME: home, MOCACTL_SBX_URL: URL_, MOCA_TEST_USER_SECRET: SECRET },
          io,
          { home, fetchImpl: cp.fetchImpl },
        ),
      ).toBe(2);
      expect(io.errs.join('\n')).toContain('is not the sandbox service');
      expect(cp.calls.some((c) => c.path === '/v1/auth/test-token')).toBe(false);
      expect(loadAuth(sbxPaths(paths), URL_)).toBeNull();
    });

    it('needs the secret in the environment, and asks no control plane without it', async () => {
      const { home, io } = setup({ loggedIn: false });
      const cp = fakeCp({ 'GET /v1/discovery': () => ({ status: 200, body: COMBINED }) });
      expect(
        await sbxMain(['login', '--test-user', '1'], { HOME: home, MOCACTL_SBX_URL: URL_ }, io, {
          home,
          fetchImpl: cp.fetchImpl,
        }),
      ).toBe(2);
      expect(io.errs.join('\n')).toContain('MOCA_TEST_USER_SECRET');
      expect(cp.calls).toEqual([]);
    });

    it('names the two misconfigurations: test users off, and a secret that does not match', async () => {
      for (const [reply, says] of [
        [{ status: 404, body: { error: 'not_found' } }, 'has no test users'],
        [{ status: 401, body: { error: 'unauthorized' } }, 'secret was refused'],
      ] as const) {
        const { home, io } = setup({ loggedIn: false });
        const cp = fakeCp({
          'GET /v1/discovery': () => ({ status: 200, body: COMBINED }),
          'POST /v1/auth/test-token': () => reply,
        });
        expect(
          await sbxMain(
            ['login', '--test-user', '1'],
            { HOME: home, MOCACTL_SBX_URL: URL_, MOCA_TEST_USER_SECRET: SECRET },
            io,
            { home, fetchImpl: cp.fetchImpl },
          ),
          says,
        ).toBe(1);
        expect(io.errs.join('\n'), says).toContain(says);
      }
    });

    it('refuses an index that is not a whole number from 1, before any network call', async () => {
      // `--test-user=<v>`, not two words: node's parseArgs rejects a leading dash itself, with its
      // own message, so the `=` form is what puts every value in front of the check below.
      for (const raw of ['0', 'abc', '-1', '1.5', '']) {
        const { home, io } = setup({ loggedIn: false });
        const cp = fakeCp({});
        expect(
          await sbxMain(
            ['login', `--test-user=${raw}`],
            { HOME: home, MOCACTL_SBX_URL: URL_, MOCA_TEST_USER_SECRET: SECRET },
            io,
            { home, fetchImpl: cp.fetchImpl },
          ),
          raw,
        ).toBe(2);
        expect(io.errs.join('\n'), raw).toContain('--test-user needs a whole number from 1');
        expect(cp.calls, raw).toEqual([]);
      }
    });

    it('applies to login only', async () => {
      const { home, io } = setup();
      expect(
        await sbxMain(['list', '--test-user', '1'], { HOME: home, MOCACTL_SBX_URL: URL_ }, io, {
          home,
        }),
      ).toBe(2);
      expect(io.errs.join('\n')).toContain('--test-user only applies to login');
    });
  });

  describe('sbx login --control-plane-url remembers the URL even when the login fails', () => {
    const NEW = 'https://sbx-new.example.com';
    const OLD = 'https://sbx-old.example.com';
    const configured = () => {
      const s = setup({ loggedIn: false });
      saveConfig(s.paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: OLD });
      return s;
    };

    it('not enrolled: saves the new URL, says it changed, and later commands use it', async () => {
      const { home, paths, io } = configured();
      const cp = fakeCp({
        'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
        'POST /v1/auth/device': () => ({ status: 200, body: DEVICE }),
        'POST /v1/auth/device/token': () => ({
          status: 403,
          body: { error: 'not_enrolled', message: 'github:7 is not enrolled' },
        }),
      });
      expect(
        await sbxMain(['login', '--control-plane-url', NEW], { HOME: home }, io, {
          home,
          fetchImpl: cp.fetchImpl,
        }),
      ).toBe(1);
      expect(io.errs.join('\n')).toContain(
        `sbx: mocactl's sandbox control plane URL is changing from ${OLD} to ${NEW}`,
      );
      expect(loadConfig(paths).config.sbxControlPlaneUrl).toBe(NEW);
      // The next command targets the new URL (and asks for a login there).
      const next = setup({ loggedIn: false }).io;
      expect(await sbxMain(['list'], { HOME: home }, next, { home, fetchImpl: cp.fetchImpl })).toBe(
        3,
      );
    });

    it('unreachable: saves the new URL so `sbx doctor` checks it', async () => {
      const { home, paths, io } = configured();
      const cp = fakeCp({ 'GET /v1/discovery': () => new TypeError('fetch failed') });
      expect(
        await sbxMain(['login', '--control-plane-url', NEW], { HOME: home }, io, {
          home,
          fetchImpl: cp.fetchImpl,
        }),
      ).toBe(4);
      expect(io.errs.join('\n')).toMatch(/is changing from/);
      expect(loadConfig(paths).config.sbxControlPlaneUrl).toBe(NEW);
    });

    it('not a sandbox service: keeps the old URL', async () => {
      const { home, paths, io } = configured();
      const cp = fakeCp({
        'GET /v1/discovery': () => ({
          status: 200,
          body: { profile: 'harness', harnessUrl: 'https://h', sandboxTiers: [], version: '1' },
        }),
      });
      expect(
        await sbxMain(['login', '--control-plane-url', NEW], { HOME: home }, io, {
          home,
          fetchImpl: cp.fetchImpl,
        }),
      ).toBe(2);
      expect(io.errs.join('\n')).not.toMatch(/is changing from/);
      expect(loadConfig(paths).config.sbxControlPlaneUrl).toBe(OLD);
    });

    // The same control plane as loadAuth means it (sameControlPlane): spelling alone is no change.
    it.each([`${OLD}/`, 'HTTPS://SBX-OLD.example.com:443'])(
      'the same control plane again (%s): no change announced',
      async (again) => {
        const { home, io } = configured();
        const cp = fakeCp({ 'GET /v1/discovery': () => new TypeError('fetch failed') });
        await sbxMain(['login', '--control-plane-url', again], { HOME: home }, io, {
          home,
          fetchImpl: cp.fetchImpl,
        });
        expect(io.errs.join('\n')).not.toMatch(/is changing from/);
      },
    );
  });

  it.each([
    [[], ['copy ABCD-EFGH', 'open https://github.com/login/device']],
    [['--no-browser'], []],
  ])('sbx login %j: copies and opens unless --no-browser', async (flags, expected) => {
    const { home, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
      'POST /v1/auth/device': () => ({ status: 200, body: DEVICE }),
      'POST /v1/auth/device/token': () => ({
        status: 200,
        body: loginBody('api-new', 'github:7'),
      }),
    });
    const steps: string[] = [];
    const loginHelpers = {
      copy: async (t: string) => void steps.push(`copy ${t}`),
      openUrl: (u: string) => void steps.push(`open ${u}`),
    };
    expect(
      await sbxMain(['login', '--control-plane-url', URL_, ...flags], { HOME: home }, io, {
        home,
        fetchImpl: cp.fetchImpl,
        loginHelpers,
      }),
    ).toBe(0);
    await nextTurn();
    expect(steps).toEqual(expected);
  });

  it('refuses --no-browser on a command other than login', async () => {
    const { env, io } = setup();
    expect(await sbxMain(['templates', '--no-browser'], env, io)).toBe(2);
    expect(io.errs.join('\n')).toContain('--no-browser');
  });

  it('keeps a MOCA login and an sbx login side by side, neither overwriting the other', async () => {
    const { home, paths, io } = setup({ loggedIn: false });
    const env = { HOME: home };
    const cpFor = (token: string) =>
      fakeCp({
        'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
        'POST /v1/auth/device': () => ({ status: 200, body: DEVICE }),
        'POST /v1/auth/device/token': () => ({ status: 200, body: loginBody(token, 'github:1') }),
      });
    const mocaLogin = async (token: string) => {
      const rt = buildRuntime({ controlPlaneUrl: MOCA_URL }, env, home, cpFor(token).fetchImpl);
      rt.sleep = async () => {};
      expect(await cmdLogin(rt, io)).toBe(0);
    };
    // MOCA first, then sbx: the sbx login must not replace the MOCA one.
    await mocaLogin('api-moca');
    expect(
      await sbxMain(['login', '--control-plane-url', URL_], env, io, {
        home,
        fetchImpl: cpFor('api-sbx').fetchImpl,
      }),
    ).toBe(0);
    expect(loadAuth(paths, MOCA_URL)?.apiToken).toBe('api-moca');
    expect(loadAuth(sbxPaths(paths), URL_)?.apiToken).toBe('api-sbx');
    // And the other way round: a MOCA login after it leaves the sbx one alone.
    await mocaLogin('api-moca-2');
    expect(loadAuth(sbxPaths(paths), URL_)?.apiToken).toBe('api-sbx');
    expect(loadAuth(paths, MOCA_URL)?.apiToken).toBe('api-moca-2');
    // The MOCA config keeps its own URL: the sbx one is a separate key.
    expect(loadConfig(paths).config.controlPlaneUrl).toBeUndefined();
    // Separate files, so separate refresh locks: neither refresh waits on (or spends) the other's.
    expect(sbxPaths(paths).authFile).toBe(join(paths.configDir, 'sbx-auth.json'));
    expect(authLockPath(sbxPaths(paths))).toBe(join(paths.configDir, 'sbx-auth.json.lock'));
    // A command sends the sbx login, never MOCA's.
    const ls = fakeCp({ 'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [] } }) });
    expect(
      await sbxMain(['list'], { HOME: home, MOCACTL_SBX_URL: URL_ }, io, {
        home,
        fetchImpl: ls.fetchImpl,
      }),
    ).toBe(0);
    expect(ls.calls[0]!.auth).toBe('Bearer api-sbx');
  });

  it('refuses to log in to a control plane that is not the sandbox service', async () => {
    const { home, env, paths, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({
        status: 200,
        body: { profile: 'harness', harnessUrl: 'https://h', sandboxTiers: [], version: '1' },
      }),
    });
    expect(await sbxMain(['login'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(2);
    expect(io.errs.join('\n')).toMatch(/not the sandbox service/);
    expect(cp.calls.map((c) => c.path)).toEqual(['/v1/discovery']);
    expect(existsSync(sbxPaths(paths).authFile)).toBe(false);
  });

  it('logs in to a combined control plane, which serves sandboxes too (combined spec §3.1)', async () => {
    const { home, env, paths, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({
        status: 200,
        body: { ...SBX_DISCOVERY, profile: 'combined', harnessUrl: 'https://h' },
      }),
      'POST /v1/auth/device': () => ({ status: 200, body: { ...DEVICE, userCode: 'X' } }),
      'POST /v1/auth/device/token': () => ({ status: 200, body: loginBody('api-c', 'github:1') }),
    });
    expect(await sbxMain(['login'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(loadAuth(sbxPaths(paths), URL_)?.apiToken).toBe('api-c');
  });

  // #700: which control plane, and what came back, for each kind of failure.
  it('names the control plane and the API error when a login step answers a 5xx (exit 1)', async () => {
    const { home, env, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
      'POST /v1/auth/device': () => ({
        status: 503,
        body: { error: 'credential_unavailable', message: 'the GitHub app is not configured' },
      }),
    });
    expect(await sbxMain(['login'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.at(-1)).toBe(
      `sbx: login failed: the control plane at ${URL_} is unavailable ` +
        '(HTTP 503 credential_unavailable: the GitHub app is not configured) — try again shortly',
    );
  });

  it('says a non-JSON 5xx is not an API answer, with the control plane tried', async () => {
    const { home, env, io } = setup({ loggedIn: false });
    const fetchImpl = (async () =>
      new Response('<html>Bad Gateway</html>', { status: 502 })) as typeof fetch;
    expect(await sbxMain(['login'], env, io, { home, fetchImpl })).toBe(1);
    expect(io.errs.at(-1)).toBe(
      `sbx: login failed: the control plane at ${URL_} is unavailable ` +
        '(HTTP 502, not an API answer: a proxy?) — try again shortly',
    );
  });

  it('names the control plane for a failure that is not an API error: a 200 that is not JSON', async () => {
    // A captive portal or a proxy's page answering 200: res.json() throws, no ApiError is made,
    // and before the review fix this one printed `sbx: <message>` with no control plane named.
    const { home, env, io } = setup({ loggedIn: false });
    const fetchImpl = (async () =>
      new Response('<html>Sign in to the network</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as typeof fetch;
    expect(await sbxMain(['login'], env, io, { home, fetchImpl })).toBe(1);
    expect(io.errs.at(-1)).toMatch(/^sbx: login failed: /);
    expect(io.errs.at(-1)).toContain(`(from the control plane at ${URL_})`);
  });

  it('names the control plane and the network error when it cannot be reached (exit 4)', async () => {
    const { home, env, io } = setup({ loggedIn: false });
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    const cp = fakeCp({
      'GET /v1/discovery': () => new TypeError('fetch failed', { cause }),
    });
    expect(await sbxMain(['login'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(4);
    expect(io.errs.at(-1)).toBe(
      `sbx: login failed: cannot reach the control plane at ${URL_}: fetch failed (ENOTFOUND)`,
    );
  });

  it('explains a not-enrolled login', async () => {
    const { home, env, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
      'POST /v1/auth/device': () => ({ status: 200, body: { ...DEVICE, userCode: 'X' } }),
      'POST /v1/auth/device/token': () => ({
        status: 403,
        body: {
          error: 'not_enrolled',
          message: 'this account (github:777) is not enrolled in the sandbox service',
        },
      }),
    });
    expect(await sbxMain(['login'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toMatch(/(not|no longer) enrolled.*operator/s);
    // The server's message is passed through, subject included, for the user to hand on.
    expect(io.errs.join('\n')).toContain('this account (github:777) is not enrolled');
  });

  it('tells a user de-enrolled since login so, at refresh (exit 1, not 4)', async () => {
    const { home, env, io, paths } = setup({ expired: true });
    const cp = fakeCp({
      'POST /v1/auth/token': () => ({
        status: 403,
        body: {
          error: 'not_enrolled',
          message: 'this account (github:1) is no longer enrolled in the sandbox service',
        },
      }),
    });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toMatch(/(not|no longer) enrolled.*operator/s);
    expect(io.errs.join('\n')).not.toMatch(/cannot reach/);
    expect(cp.calls.map((c) => c.path)).toEqual(['/v1/auth/token']);
    // The server revoked the login; sbx-auth.json must never present that refresh token again.
    expect(readFileSync(sbxPaths(paths).authFile, 'utf8')).not.toContain('refreshToken');
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(3);
    expect(cp.calls.map((c) => c.path)).toEqual(['/v1/auth/token']);
  });

  it('says the control plane is unreachable only for a network failure (exit 4)', async () => {
    const { home, env, io } = setup({ expired: true });
    const cp = fakeCp({ 'POST /v1/auth/token': () => new TypeError('fetch failed') });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(4);
    expect(io.errs.join('\n')).toMatch(/cannot reach the sandbox control plane/);
  });

  it('names the control plane tried and suggests `sbx doctor` when a call cannot reach it', async () => {
    const { home, env, io } = setup();
    const cause = Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    const cp = fakeCp({ 'GET /v1/sandboxes': () => new TypeError('fetch failed', { cause }) });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(4);
    expect(io.errs.at(-1)).toBe(
      `sbx: cannot reach the sandbox control plane at ${URL_}: fetch failed ` +
        '(UND_ERR_CONNECT_TIMEOUT); run `mocactl sbx doctor` to diagnose',
    );
  });

  it('lists templates, as a table and as JSON', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/templates': () => ({
        status: 200,
        body: { templates: [{ id: 'node22', description: 'Node 22', tools: ['node'] }] },
      }),
    });
    expect(await sbxMain(['templates', 'list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    // An older control plane sends no readiness or tags: those columns are left out.
    expect(io.outs.join('')).toBe('ID      DESCRIPTION\nnode22  Node 22\n');
    expect(cp.calls[0]!.auth).toBe('Bearer api-1');
    io.outs.length = 0;
    expect(
      await sbxMain(['templates', 'list', '--json'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(0);
    expect(JSON.parse(io.outs.join(''))).toEqual([
      { id: 'node22', description: 'Node 22', tools: ['node'] },
    ]);
  });

  it('bare templates prints its subcommands, and makes no request', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    expect(await sbxMain(['templates'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(2);
    const err = io.errs.join('');
    // A pointer for an old script or habit first: bare `templates` once listed the templates.
    expect(err).toMatch(
      /^sbx: templates needs a subcommand; to list the templates, use 'mocactl sbx templates list'\nusage:\n/,
    );
    expect(err).toContain('mocactl sbx templates list [--mine | --owner SUBJECT] [--all] [--json]');
    expect(err).toContain('mocactl sbx templates create --spec F');
    expect(err).not.toContain('mocactl sbx credentials');
    expect(io.outs.join('')).toBe('');
    expect(cp.calls).toEqual([]);
    io.errs.length = 0;
    expect(await sbxMain(['templates', '--json'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      2,
    );
    expect(io.errs.join('')).toContain("use 'mocactl sbx templates list'");
    expect(io.outs.join('')).toBe('');
    expect(cp.calls).toEqual([]);
    expect(
      await sbxMain(['templates', 'list', 'x'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(2);
    expect(io.errs.join('')).toContain('sbx: templates list takes no argument');
  });

  it('moves tags onto a build and removes one, saying what changed (lifecycle §5.1)', async () => {
    const { home, env, io } = setup();
    const b2 = `sha256:${'2'.repeat(64)}`;
    const b1 = `sha256:${'1'.repeat(64)}`;
    const cp = fakeCp({
      'POST /v1/templates/node22/tags': () => ({
        status: 200,
        body: {
          templateId: 'node22',
          subject: 'github:1',
          buildId: b2,
          tags: [
            { tag: 'default', buildId: b2, before: b1, record: `sha256:${'a'.repeat(64)}` },
            { tag: 'stable', buildId: b2, before: null, record: `sha256:${'b'.repeat(64)}` },
            { tag: 'v2', buildId: b2, before: b2, record: null },
          ],
        },
      }),
      'DELETE /v1/templates/node22/tags/stable': () => ({
        status: 200,
        body: {
          templateId: 'node22',
          subject: 'github:1',
          tag: 'stable',
          buildId: null,
          before: b2,
          record: `sha256:${'c'.repeat(64)}`,
        },
      }),
    });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(
      await sbxMain(
        ['templates', 'tag', 'node22', 'default', 'stable', 'v2', '--build', b2],
        env,
        io,
        opts,
      ),
    ).toBe(0);
    expect(cp.calls.at(-1)).toMatchObject({
      method: 'POST',
      body: { tags: ['default', 'stable', 'v2'], build: b2 },
    });
    const out = io.outs.join('');
    expect(out).toContain(`node22:default -> ${b2} (was ${b1})`);
    expect(out).toContain(`node22:stable -> ${b2} (new)`);
    expect(out).toContain(`node22:v2 -> ${b2} (unchanged)`);
    io.outs.length = 0;
    expect(await sbxMain(['templates', 'untag', 'node22', 'stable'], env, io, opts)).toBe(0);
    expect(cp.calls.at(-1)!.method).toBe('DELETE');
    expect(io.outs.join('')).toContain(`removed node22:stable (was ${b2})`);
    io.outs.length = 0;
    expect(await sbxMain(['templates', 'untag', 'node22', 'stable', '--json'], env, io, opts)).toBe(
      0,
    );
    expect(JSON.parse(io.outs.join(''))).toMatchObject({ tag: 'stable', before: b2 });
    // Usage errors, before any request.
    const n = cp.calls.length;
    expect(await sbxMain(['templates', 'tag', 'node22', 'x'], env, io, opts)).toBe(2);
    expect(io.errs.join('\n')).toMatch(/templates tag needs --build BUILD/);
    expect(await sbxMain(['templates', 'tag', 'node22', '--build', b2], env, io, opts)).toBe(2);
    expect(await sbxMain(['templates', 'untag', 'node22'], env, io, opts)).toBe(2);
    expect(await sbxMain(['templates', 'untag', 'node22', 'a', 'b'], env, io, opts)).toBe(2);
    expect(await sbxMain(['templates', 'untag', 'node22', 'a', '--build', b2], env, io, opts)).toBe(
      2,
    );
    expect(io.errs.join('\n')).toMatch(
      /--build only applies to templates show, follow, cancel, tag/,
    );
    expect(cp.calls.length).toBe(n);
  });

  it('edits a template and transfers it, saying what changed (lifecycle §5.1, §5.2)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'PATCH /v1/templates/node22': (req) => ({
        status: 200,
        body: {
          templateId: 'node22',
          subject: 'github:1',
          visibility: 'private',
          description: 'Node',
          changes: (req.body as { visibility?: string } | undefined)?.visibility
            ? [
                {
                  field: 'visibility',
                  value: 'private',
                  before: 'deployment',
                  record: `sha256:${'a'.repeat(64)}`,
                },
              ]
            : [],
        },
      }),
      'PUT /v1/templates/node22/owner': () => ({
        status: 200,
        body: {
          templateId: 'node22',
          subject: 'github:1',
          owner: 'github:9',
          before: 'github:1',
          record: `sha256:${'b'.repeat(64)}`,
        },
      }),
      'PUT /v1/templates/other/owner': () => ({
        status: 403,
        body: { error: 'forbidden', message: 'transferring a template requires the admin role' },
      }),
    });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(
      await sbxMain(['templates', 'edit', 'node22', '--visibility', 'private'], env, io, opts),
    ).toBe(0);
    expect(cp.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { visibility: 'private' } });
    expect(io.outs.join('')).toContain('node22: visibility changed');
    io.outs.length = 0;
    expect(
      await sbxMain(['templates', 'edit', 'node22', '--description', 'Node'], env, io, opts),
    ).toBe(0);
    expect(cp.calls.at(-1)).toMatchObject({ body: { description: 'Node' } });
    expect(io.outs.join('')).toContain('node22: unchanged');
    io.outs.length = 0;
    expect(await sbxMain(['templates', 'transfer', 'node22', 'github:9'], env, io, opts)).toBe(0);
    expect(cp.calls.at(-1)).toMatchObject({ method: 'PUT', body: { owner: 'github:9' } });
    expect(io.outs.join('')).toContain('node22: owner github:9 (was github:1)');
    // A refusal is reported with its code (exit 1).
    expect(await sbxMain(['templates', 'transfer', 'other', 'github:9'], env, io, opts)).toBe(1);
    expect(io.errs.join('\n')).toMatch(/forbidden|admin role/);
    // Usage errors, before any request.
    const n = cp.calls.length;
    expect(await sbxMain(['templates', 'edit', 'node22'], env, io, opts)).toBe(2);
    expect(io.errs.join('\n')).toMatch(/templates edit needs --visibility or --description/);
    expect(
      await sbxMain(['templates', 'edit', 'node22', '--visibility', 'public'], env, io, opts),
    ).toBe(2);
    expect(io.errs.join('\n')).toMatch(/--visibility must be private or deployment/);
    expect(await sbxMain(['list', '--visibility', 'private'], env, io, opts)).toBe(2);
    expect(await sbxMain(['templates', 'show', 'x', '--description', 'd'], env, io, opts)).toBe(2);
    expect(await sbxMain(['templates', 'transfer', 'node22'], env, io, opts)).toBe(2);
    expect(
      await sbxMain(['templates', 'edit', 'a', 'b', '--description', 'd'], env, io, opts),
    ).toBe(2);
    expect(cp.calls.length).toBe(n);
  });

  it('creates a sandbox with a template, a name and labels, and prints its id and expiry', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: sandbox() }) });
    expect(
      await sbxMain(
        [
          'create',
          '--template',
          'node22',
          '--name',
          'web',
          '--label',
          'project=p',
          '--label',
          'team=t',
        ],
        env,
        io,
        { home, fetchImpl: cp.fetchImpl },
      ),
    ).toBe(0);
    expect(cp.calls[0]!.body).toEqual({
      template: 'node22',
      name: 'web',
      labels: { project: 'p', team: 't' },
    });
    expect(io.outs.join('')).toContain(SBX);
    expect(io.errs.join('')).toContain(new Date(1_800_604_800 * 1000).toISOString());
  });

  it('waits while the template activates (§6.4): retries a 409 template_not_active after its Retry-After', async () => {
    const { home, env, io } = setup();
    let n = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () =>
        ++n < 3
          ? {
              status: 409,
              body: {
                error: 'template_not_active',
                message: "template 'node22' is activating; its activation has started",
                readiness: 'activating',
              },
              headers: { 'retry-after': '30' },
            }
          : { status: 201, body: sandbox() },
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    const s = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    );
    expect(s.id).toBe(SBX);
    expect(n).toBe(3);
    expect(slept).toEqual([30_000, 30_000]);
    expect(io.errs.join('')).toContain(
      "sbx: template 'node22' is activating; its activation has started; retrying in 30 s",
    );
  });

  it("waits out no_active_slot as well, and says a template_not_active wait's reason", async () => {
    const { home, env, io } = setup();
    const NOT_ACTIVE = "template 'node22' is unavailable: retry after the wait";
    const NOT_LISTED = "its host has not listed this build's snapshot yet";
    let n = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () =>
        ++n === 1
          ? {
              status: 409,
              body: {
                error: 'template_not_active',
                message: NOT_ACTIVE,
                readiness: 'unavailable',
                reason: 'memory',
              },
              headers: { 'retry-after': '15' },
            }
          : n === 2
            ? {
                status: 409,
                body: {
                  error: 'no_active_slot',
                  message: NOT_LISTED,
                  readiness: 'unavailable',
                  reason: 'not_held',
                },
                headers: { 'retry-after': '15' },
              }
            : { status: 201, body: sandbox() },
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    const s = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    );
    expect(s.id).toBe(SBX);
    expect(slept).toEqual([15_000, 15_000]);
    const errs = io.errs.join('');
    expect(errs).toContain(
      `sbx: ${NOT_ACTIVE} (no host holding it has the memory for its worker now); retrying in 15 s`,
    );
    // no_active_slot's own message says why: nothing is added to it.
    expect(errs).toContain(`sbx: ${NOT_LISTED}; retrying in 15 s`);
  });

  it('gives up waiting for an activation after 10 minutes, with the refusal', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({
        status: 409,
        body: { error: 'template_not_active', message: 'activating', readiness: 'activating' },
        headers: { 'retry-after': '30' },
      }),
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    let t = 0;
    rt.sleep = async (ms: number) => {
      t += ms;
    };
    rt.now = () => t;
    const err = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, code: 'template_not_active' });
    // 10 minutes of 30 s waits: the first try and 20 retries.
    expect(cp.calls.length).toBe(21);
  });

  /** A create refused 503 host_unavailable (host failover §6.4, §6.5): drained, or taken over. */
  const hostUnavailable = (extra: Record<string, unknown>, retryAfter?: string) => ({
    status: 503,
    body: {
      error: 'host_unavailable',
      message: "template 'node22' build b1's host is unavailable: retry after the wait",
      readiness: 'unavailable',
      reason: 'host_unavailable',
      ...extra,
    },
    ...(retryAfter !== undefined ? { headers: { 'retry-after': retryAfter } } : {}),
  });

  it('waits out a 503 host_unavailable at the create, sleeping each Retry-After and saying why', async () => {
    const { home, env, io } = setup();
    const answers = [
      hostUnavailable({ draining: true, until: 600 }, '5'),
      hostUnavailable({ until: 900 }, '7'),
      // No Retry-After: 30 s; 0: at least 1 s.
      hostUnavailable({ stuck: 'no_failover_target' }),
      hostUnavailable({ draining: true, until: 600, stuck: 'drain_overdue' }, '0'),
    ];
    let n = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () => answers[n++] ?? { status: 201, body: sandbox() },
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    const s = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    );
    expect(s.id).toBe(SBX);
    expect(n).toBe(5);
    expect(slept).toEqual([5_000, 7_000, 30_000, 1_000]);
    expect(io.errs.filter((e) => e.startsWith('sbx: the sandbox'))).toEqual([
      "sbx: the sandbox's host is being drained for maintenance; it moves to another host by 1970-01-01T00:10:00Z; retrying in 5 s",
      "sbx: the sandbox's host is unavailable; another host is due to take it over at 1970-01-01T00:15:00Z; retrying in 7 s",
      "sbx: the sandbox's host is unavailable, and no other host can take it over yet: no other host holds a verified copy; retrying in 30 s",
      "sbx: the sandbox's host is being drained for maintenance; its move, due at 1970-01-01T00:10:00Z, is overdue; retrying in 1 s",
    ]);
  });

  it("waits a takeover's 503 to its `until`, then 5 s for 60 s, not the server's `until` plus 30 (#1471)", async () => {
    const { home, env, io } = setup();
    const answers = [
      // At 0 s: due at 300 s, the server's Retry-After 300 + 30.
      hostUnavailable({ until: 300 }, '330'),
      // At 300 s and 305 s: just due, Retry-After 1 + 30.
      hostUnavailable({ until: 300 }, '31'),
      hostUnavailable({ until: 300 }, '31'),
      // At 310 s, one due at 200 s: 110 s overdue, past the window, so its Retry-After.
      hostUnavailable({ until: 200 }, '31'),
      // A drain's and a migration's `until` are not a takeover's: their Retry-After as sent.
      hostUnavailable({ draining: true, until: 2000 }, '5'),
      hostUnavailable({ migrating: true, until: 2000 }, '5'),
    ];
    let n = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () => answers[n++] ?? { status: 201, body: sandbox() },
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    const s = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    );
    expect(s.id).toBe(SBX);
    expect(slept).toEqual([300_000, 5_000, 5_000, 31_000, 5_000, 5_000]);
    // Inside the 60 s past `until` it is being taken over now (said once); past them, overdue.
    expect(io.errs.filter((e) => e.startsWith('sbx: the sandbox')).slice(0, 3)).toEqual([
      "sbx: the sandbox's host is unavailable; another host is due to take it over at 1970-01-01T00:05:00Z; retrying in 300 s",
      "sbx: the sandbox's host is unavailable; another host is taking it over now (due at 1970-01-01T00:05:00Z); retrying in 5 s",
      "sbx: the sandbox's host is unavailable; its takeover by another host, due at 1970-01-01T00:03:20Z, is overdue; retrying in 31 s",
    ]);
  });

  it("waits out a migrating worker's 503 at the create, in the migration's words, never a takeover's (plan 5 D8)", async () => {
    const { home, env, io } = setup();
    const answers = [
      hostUnavailable({ migrating: true, until: 600 }, '5'),
      hostUnavailable({ migrating: true, until: 600, stuck: 'migration_overdue' }, '30'),
    ];
    let n = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () => answers[n++] ?? { status: 201, body: sandbox() },
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'default' },
    );
    expect(slept).toEqual([5_000, 30_000]);
    const said = io.errs.filter((e) => e.startsWith('sbx: template'));
    expect(said).toEqual([
      "sbx: template default's worker is being migrated (or moved back), or a migration is moving sandboxes onto it; it serves again by 1970-01-01T00:10:00Z; retrying in 5 s",
      "sbx: template default's worker is being migrated (or moved back), or a migration is moving sandboxes onto it; it was due to serve again by 1970-01-01T00:10:00Z, and is overdue (its host's agent may still be moving files); retrying in 30 s",
    ]);
    for (const l of said) expect(l).not.toMatch(/taken over|unavailable|drained|replicas/);
  });

  it("gives up on a migrating worker's 503 at the create keeping migrating, in the migration's words", async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => hostUnavailable({ migrating: true, until: 1000 }, '360'),
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    rt.sleep = async () => {};
    rt.now = () => 0;
    const err = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'default' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'host_unavailable',
      until: 1000,
      migrating: true,
      message:
        "template default's worker is being migrated (or moved back), or a migration is moving sandboxes onto it; it serves again by 1970-01-01T00:16:40Z",
    });
  });

  it("says a create's wait once while it does not change, as activate does", async () => {
    const { home, env, io } = setup();
    const answers = [
      hostUnavailable({ draining: true, until: 600 }, '5'),
      hostUnavailable({ draining: true, until: 600 }, '5'),
      hostUnavailable({ draining: true, until: 600 }, '5'),
      hostUnavailable({ until: 900 }, '7'),
    ];
    let n = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () => answers[n++] ?? { status: 201, body: sandbox() },
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    );
    expect(slept).toEqual([5_000, 5_000, 5_000, 7_000]);
    expect(io.errs.filter((e) => e.startsWith('sbx: the sandbox'))).toEqual([
      "sbx: the sandbox's host is being drained for maintenance; it moves to another host by 1970-01-01T00:10:00Z; retrying in 5 s",
      "sbx: the sandbox's host is unavailable; another host is due to take it over at 1970-01-01T00:15:00Z; retrying in 7 s",
    ]);
  });

  it('gives up on host_unavailable at the create after 10 minutes, with the takeover in words', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => hostUnavailable({ until: 1000 }, '360'),
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    rt.sleep = async (ms: number) => void slept.push(ms);
    // A sleep that moves no clock still spends the budget.
    rt.now = () => 0;
    const err = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    ).catch((e: unknown) => e);
    expect(slept).toEqual([360_000, 240_000]);
    expect(cp.calls.length).toBe(3);
    expect(err).toMatchObject({
      status: 503,
      code: 'host_unavailable',
      until: 1000,
      message:
        "the sandbox's host is unavailable; another host is due to take it over at 1970-01-01T00:16:40Z",
    });
  });

  it("gives up on a drained build's 503 at the create keeping draining, in the drain's words", async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => hostUnavailable({ draining: true, until: 1000 }, '360'),
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    rt.sleep = async () => {};
    rt.now = () => 0;
    const err = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'host_unavailable',
      until: 1000,
      draining: true,
      message:
        "the sandbox's host is being drained for maintenance; it moves to another host by 1970-01-01T00:16:40Z",
    });
  });

  it('a Ctrl-C during a host_unavailable wait ends the create', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => hostUnavailable({ draining: true, until: 600 }, '5'),
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const ac = new AbortController();
    rt.sleep = async () => ac.abort();
    rt.now = () => 0;
    const err = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false, signal: ac.signal },
      { template: 'node22' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'host_unavailable' });
    expect(cp.calls.length).toBe(1);
  });

  it('does not wait on any other refusal of a create', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({
        status: 409,
        body: {
          error: 'template_unavailable',
          message: 'its worker is not installed',
          readiness: 'unavailable',
          reason: 'not_installed',
        },
        headers: { 'retry-after': '60' },
      }),
    });
    const { rt, api } = openSbxRuntime(URL_, env, { home, fetchImpl: cp.fetchImpl });
    const err = await createWaitingForActivation(
      { rt, api, url: URL_, io, json: false },
      { template: 'node22' },
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, code: 'template_unavailable' });
    expect(cp.calls.length).toBe(1);
  });

  const conflict = () => ({
    status: 409,
    body: { error: 'name_conflict', message: 'you already have a live sandbox named that' },
  });

  it('create without --name makes one up, and tries another on name_conflict', async () => {
    const { home, env, io } = setup();
    let posts = 0;
    const cp = fakeCp({
      'POST /v1/sandboxes': () => (++posts < 3 ? conflict() : { status: 201, body: sandbox() }),
    });
    // 0, then 0.5, then 0.999: the first and last of each list, then the middle, then the last.
    const picks = [0, 0, 0.5, 0.5, 0.999, 0.999];
    const random = () => picks.shift()!;
    expect(await sbxMain(['create'], env, io, { home, fetchImpl: cp.fetchImpl, random })).toBe(0);
    const names = cp.calls.map((c) => (c.body as { name: string }).name);
    expect(names).toHaveLength(3);
    expect(names[0]).toBe('admiring-agnesi');
    for (const n of names) expect(n).toMatch(MADE_UP_NAME);
    expect(new Set(names).size).toBe(3);
    expect(io.errs.join('\n')).toContain(`created ${SBX} named web (node22)`);
  });

  it('create gives up on made-up names after 5 conflicts', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': conflict });
    expect(await sbxMain(['create'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(cp.calls).toHaveLength(5);
    expect(io.errs.join('\n')).toContain('already have a live sandbox named');
  });

  it('create --name N sends N, and its name_conflict is not retried', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': conflict });
    expect(
      await sbxMain(['create', '--name', 'mine'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(1);
    expect(cp.calls.map((c) => c.body)).toEqual([{ template: 'default', name: 'mine' }]);
  });

  it('creates from the default template without --template (spec §6.1), and refuses a malformed --label', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: sandbox() }) });
    expect(await sbxMain(['create'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(cp.calls[0]!.body).toEqual({
      template: 'default',
      name: expect.stringMatching(MADE_UP_NAME),
    });
    expect(
      await sbxMain(['create', '--template', 'x', '--label', 'nope'], env, io, {
        home,
        fetchImpl: fakeCp({}).fetchImpl,
      }),
    ).toBe(2);
  });

  it('create refuses a repeated --label key and a bad key, sending nothing (#1411)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: sandbox() }) });
    expect(
      await sbxMain(['create', '--label', 'team=a', '--label', 'team=b'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
      }),
    ).toBe(2);
    expect(io.errs.join('')).toContain("sbx: --label gives key 'team' twice");
    expect(
      await sbxMain(['create', '--label', '__proto__=x'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
      }),
    ).toBe(2);
    expect(io.errs.join('')).toContain('sbx: --label keys must match');
    expect(cp.calls).toEqual([]);
  });

  it('create --lifetime sends idleLifetimeS and prints the lifetime (#770)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({
        status: 201,
        body: sandbox({ idleLifetimeS: 604_800 }),
      }),
    });
    expect(
      await sbxMain(['create', '--lifetime', '14d'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(0);
    expect(cp.calls[0]!.body).toEqual({
      template: 'default',
      name: expect.stringMatching(MADE_UP_NAME),
      idleLifetimeS: 1_209_600,
    });
    expect(io.errs.join('\n')).toContain(
      `created ${SBX} named web (node22), expires ${new Date(1_800_604_800 * 1000).toISOString()}, after 7 d without use`,
    );
  });

  it('create --lifetime against a control plane that ignores it says so, exit 0 (#770)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: sandbox() }) });
    expect(
      await sbxMain(['create', '--lifetime', '14d'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(0);
    expect(io.errs.join('\n')).toContain(
      `sbx: ${SBX} ends after the deployment's default lifetime without use: the control plane did not take --lifetime`,
    );
    // One that answers a different lifetime names it.
    const t = setup();
    const cp2 = fakeCp({
      'POST /v1/sandboxes': () => ({ status: 201, body: sandbox({ idleLifetimeS: 604_800 }) }),
    });
    expect(
      await sbxMain(['create', '--lifetime', '14d'], t.env, t.io, {
        home: t.home,
        fetchImpl: cp2.fetchImpl,
      }),
    ).toBe(0);
    expect(t.io.errs.join('\n')).toContain(
      `sbx: ${SBX} ends after 7 d without use: the control plane did not take --lifetime`,
    );
  });

  it('create --lifetime with a malformed value is a usage error and sends nothing (#770)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: sandbox() }) });
    expect(
      await sbxMain(['create', '--lifetime', 'soon'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(2);
    expect(io.errs.join('\n')).toContain(
      "sbx: --lifetime must be a duration such as 36h or 14d, or whole seconds (got 'soon')",
    );
    expect(cp.calls.length).toBe(0);
  });

  it("create --lifetime shows the control plane's 400 text (#770)", async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({
        status: 400,
        body: {
          error: 'invalid_request',
          message: 'idleLifetimeS must be an integer from 3600 to 2592000',
        },
      }),
    });
    expect(
      await sbxMain(['create', '--lifetime', '30m'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(1);
    expect(io.errs.join('\n')).toContain('idleLifetimeS must be an integer from 3600 to 2592000');
  });

  it('--lifetime is not a flag of list (#770)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    expect(
      await sbxMain(['list', '--lifetime', '7d'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(2);
    expect(io.errs.join('\n')).toContain('--lifetime only applies to create and up');
  });

  it('reports a refusal from the control plane with its code (exit 1)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({
        status: 429,
        body: { error: 'quota_exceeded', message: 'at most 3 live sandboxes per user' },
      }),
    });
    expect(
      await sbxMain(['create', '--template', 'node22'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(1);
    expect(io.errs.join('\n')).toContain('at most 3 live sandboxes per user');
  });

  it('says so when the URL is a control plane without sandbox routes', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({}); // every route 404 not_found, as on a MOCA (harness profile) control plane
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toMatch(/no sandbox routes/);
  });

  // The fixture's sandbox is created at 1_800_000_000 and expires 7 days later; "now" is a day in.
  const LS_NOW_MS = 1_800_086_400 * 1000;

  it('lists sandboxes with state and a relative expiry; --all passes all=1', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: {
          sandboxes: [
            sandbox({ idleLifetimeS: 604_800 }),
            sandbox({
              id: 'sbx-old',
              name: null,
              state: 'terminated',
              reason: 'expired',
              terminatedAt: 1_800_086_400 - 7200,
            }),
          ],
        },
      }),
    });
    const deps = { home, fetchImpl: cp.fetchImpl, now: () => LS_NOW_MS };
    expect(await sbxMain(['list'], env, io, deps)).toBe(0);
    const lines = io.outs.join('').trimEnd().split('\n');
    expect(lines[0]).toMatch(/^ID\s+NAME\s+TEMPLATE\s+MODE\s+STATE\s+EXPIRES$/);
    expect(lines[1]).toMatch(
      new RegExp(`^${SBX}\\s+web\\s+node22\\s+per-exec\\s+ready\\s+in 6 d$`),
    );
    expect(lines[2]).toMatch(
      /^sbx-old\s+-\s+node22\s+per-exec\s+terminated \(expired\)\s+ended 2 h ago$/,
    );
    expect(lines[1]!.indexOf('web')).toBe(lines[0]!.indexOf('NAME'));
    expect(lines[1]!.indexOf('in 6 d')).toBe(lines[0]!.indexOf('EXPIRES'));
    // No ISO timestamp, and no idle lifetime: that is sbx get's.
    expect(io.outs.join('')).not.toMatch(/\d{4}-\d\d-\d\dT|\(7 d\)/);
    await sbxMain(['list', '--all'], env, io, deps);
    expect(cp.calls.at(-1)!.path).toBe('/v1/sandboxes?all=1');
  });

  it('ls, the old name of list, still lists, with no notice (#1183)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [] } }),
      'GET /v1/templates': () => ({
        status: 200,
        body: { templates: [{ id: 'node22', description: 'Node 22', tools: ['node'] }] },
      }),
    });
    expect(await sbxMain(['ls', '--json'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(JSON.parse(io.outs.join(''))).toEqual([]);
    io.outs.length = 0;
    expect(await sbxMain(['templates', 'ls'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.outs.join('')).toBe('ID      DESCRIPTION\nnode22  Node 22\n');
    expect(io.errs).toEqual([]);
    // Its flags and usage errors are list's.
    expect(await sbxMain(['ls', '--timeout', '5'], env, io, { home })).toBe(2);
    expect(io.errs.join('\n')).toContain('mocactl sbx list [--all] [--include-deleted] [--json]');
  });

  it('ls prints no header for an empty list', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [] } }) });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.outs.join('')).toBe('');
  });

  it('ls leaves out deleted sandboxes unless --include-deleted, in --json too', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: {
          sandboxes: [
            sandbox(),
            sandbox({
              id: 'sbx-gone',
              state: 'terminated',
              reason: 'deleted',
              terminatedAt: 1_800_000_100,
            }),
            sandbox({
              id: 'sbx-old',
              state: 'terminated',
              reason: 'expired',
              terminatedAt: 1_800_000_100,
            }),
          ],
        },
      }),
    });
    const deps = { home, fetchImpl: cp.fetchImpl, now: () => LS_NOW_MS };
    expect(await sbxMain(['list'], env, io, deps)).toBe(0);
    expect(io.outs.join('')).not.toContain('sbx-gone');
    expect(io.outs.join('')).toContain('sbx-old');
    io.outs.length = 0;
    expect(await sbxMain(['list', '--json'], env, io, deps)).toBe(0);
    expect(JSON.parse(io.outs.join('')).map((s: { id: string }) => s.id)).toEqual([SBX, 'sbx-old']);
    io.outs.length = 0;
    expect(await sbxMain(['list', '--include-deleted'], env, io, deps)).toBe(0);
    expect(io.outs.join('')).toMatch(
      /sbx-gone\s+web\s+node22\s+per-exec\s+terminated \(deleted\)\s+ended 23 h ago/,
    );
    io.outs.length = 0;
    expect(await sbxMain(['list', '--include-deleted', '--json'], env, io, deps)).toBe(0);
    expect(JSON.parse(io.outs.join(''))).toHaveLength(3);
  });

  it('refuses --include-deleted on any command but list', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    expect(
      await sbxMain(['hosts', '--include-deleted'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(2);
    expect(io.errs.join('\n')).toContain('--include-deleted only applies to list');
    expect(cp.calls).toEqual([]);
  });

  it('--all and --mine apply only to the commands that take them', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    const opts = { home, fetchImpl: cp.fetchImpl };
    for (const argv of [
      ['hosts', '--all'],
      ['quota', '--all'],
      ['templates', 'activate', 'my-python', '--all'],
      ['templates', 'show', 'my-python', '--all'],
    ]) {
      expect(await sbxMain(argv, env, io, opts), argv.join(' ')).toBe(2);
    }
    expect(io.errs.join('\n')).toContain(
      '--all only applies to list, templates list, templates deactivate and credentials scope',
    );
    for (const [argv, said] of [
      [['templates', 'show', 'my-python', '--mine'], '--mine only applies to templates list'],
      [
        ['templates', 'show', 'my-python', '--owner', 'github:2'],
        '--owner only applies to templates list',
      ],
      [['templates', 'list', '--mine', '--owner', 'github:2'], 'give --mine or --owner, not both'],
      [['templates', 'list', '--owner', ' '], '--owner needs a subject'],
    ] as const) {
      io.errs.length = 0;
      expect(await sbxMain([...argv], env, io, opts), argv.join(' ')).toBe(2);
      expect(io.errs.join('\n')).toContain(said);
    }
    expect(cp.calls).toEqual([]);
  });

  it('ls widens a column for a long name or template id, so every column still lines up', async () => {
    const { home, env, io } = setup();
    const long = 'a-name-well-over-sixteen-characters';
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: {
          sandboxes: [
            sandbox({ name: long, template: 'python312-slim-bookworm' }),
            sandbox({ id: 'sbx-b' }),
          ],
        },
      }),
    });
    await sbxMain(['list', '--all'], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      now: () => LS_NOW_MS,
    });
    const lines = io.outs.join('').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    for (const [col, cells] of [
      ['NAME', [long, 'web']],
      ['TEMPLATE', ['python312-slim-bookworm', 'node22']],
      ['MODE', ['per-exec', 'per-exec']],
      ['EXPIRES', ['in 6 d', 'in 6 d']],
      ['OWNER', ['github:1', 'github:1']],
    ] as const) {
      const at = lines[0]!.indexOf(col);
      expect(lines[1]!.indexOf(cells[0], 30)).toBe(at);
      expect(lines[2]!.indexOf(cells[1], 30)).toBe(at);
    }
    for (const l of lines) expect(l).not.toMatch(/ $/);
  });

  it('ls --all aligns the owner column whatever the expiry text', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: {
          sandboxes: [
            sandbox({ owner: 'owner-a' }),
            sandbox({ id: 'sbx-soon', owner: 'owner-b', expiresAt: 1_800_086_400 + 30 }),
            sandbox({
              id: 'sbx-old',
              owner: 'owner-c',
              state: 'terminated',
              reason: 'expired',
              terminatedAt: 1_800_086_400 - 365 * 86_400,
            }),
          ],
        },
      }),
    });
    await sbxMain(['list', '--all'], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      now: () => LS_NOW_MS,
    });
    const [header, ...lines] = io.outs.join('').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('in <1 min');
    expect(lines[2]).toContain('ended 365 d ago');
    const col = lines.map((l, i) => l.indexOf(`owner-${'abc'[i]}`));
    expect(col[0]).toBeGreaterThan(0);
    expect(new Set([...col, header!.indexOf('OWNER')]).size).toBe(1);
  });

  it('deletes a sandbox', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      ['DELETE /v1/sandboxes/' + SBX]: () => ({
        status: 200,
        body: { id: SBX, state: 'terminated', reason: 'deleted' },
      }),
    });
    // --force: this control plane mints no token, so the unpulled check (sbx-up.test.ts) is skipped.
    expect(await sbxMain(['rm', '--force', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    // Delete is not immediate (SBX0 §5.4): the line says how long issued tokens keep working.
    expect(io.errs.join('\n')).toBe(
      `deleted ${SBX}; tokens already issued stop working within one token lifetime plus 30 s ` +
        '(15.5 minutes by default)',
    );
  });

  it('rm sends sandbox_deleted (a lease sandbox), then release (every sandbox), before DELETE', async () => {
    for (const mode of ['lease', 'lease+processes', 'per-exec']) {
      const { home, env, io } = setup();
      const order: string[] = [];
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode }) }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => {
          order.push('DELETE');
          return { status: 200, body: { id: SBX, state: 'terminated', reason: 'deleted' } };
        },
      });
      const lease = fakeLease((op) => {
        order.push(op);
        return { mode: 'lease', epochKnown: true, state: 'none', ageMs: 0, idleTimeoutS: 0 };
      });
      let closed = 0;
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => void closed++,
        leaseControl: lease.leaseControl,
        leaseKeepalive: lease.leaseKeepalive,
        release: async () => {
          order.push('release');
          return 'released';
        },
      });
      expect(
        await sbxMain(['rm', '--force', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory,
        }),
      ).toBe(0);
      expect(order).toEqual(
        mode === 'per-exec' ? ['release', 'DELETE'] : ['sandbox_deleted', 'release', 'DELETE'],
      );
      expect(closed).toBe(1);
    }
    // Best effort: a release that fails (a worker that predates it), a lease call that fails, or a
    // record that cannot be read, still deletes.
    {
      const { home, env, io } = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'per-exec' }) }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => ({
          status: 200,
          body: { id: SBX, state: 'terminated', reason: 'deleted' },
        }),
      });
      const lease = fakeLease(() => new LeaseControlError('unavailable', 'no worker'));
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        ...lease,
        release: async () => {
          throw new LeaseControlError(
            'failed',
            "release_unsupported: this sandbox's worker does not support release",
          );
        },
      });
      expect(
        await sbxMain(['rm', '--force', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory,
        }),
      ).toBe(0);
      expect(cp.calls.at(-1)).toMatchObject({ method: 'DELETE' });
    }
    // A DELETE that fails after the worker took the release: the workspace takes no more Execs, so
    // rm says the sandbox still exists and to re-run it. Nothing to say when nothing was released.
    for (const outcome of ['released', 'kept_busy', 'unknown_key'] as const) {
      const { home, env, io } = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'per-exec' }) }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => ({
          status: 500,
          body: { error: 'internal', message: 'boom' },
        }),
      });
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        ...fakeLease(() => new LeaseControlError('unavailable', 'no worker')),
        release: async () => outcome,
      });
      expect(
        await sbxMain(['rm', '--force', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory,
        }),
      ).not.toBe(0);
      const note =
        `sbx: ${SBX}'s workspace was released on its worker but the sandbox still exists: ` +
        `re-run \`mocactl sbx rm ${SBX}\``;
      if (outcome === 'unknown_key') expect(io.errs).not.toContain(note);
      else expect(io.errs.at(-1)).toBe(note);
    }
    // A release that got no answer (cancelled, timed out, unavailable) may still have reached the
    // worker: the relay writes the frame before it waits (#951 review). Before a failed DELETE, rm
    // says the workspace may have been released; a refused or unsupported release says nothing.
    for (const code of ['cancelled', 'timeout', 'unavailable', 'failed', 'denied'] as const) {
      const { home, env, io } = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'per-exec' }) }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => ({
          status: 500,
          body: { error: 'internal', message: 'boom' },
        }),
      });
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        ...fakeLease(() => new LeaseControlError('unavailable', 'no worker')),
        release: async () => {
          throw new LeaseControlError(code, `release ${code}`);
        },
      });
      expect(
        await sbxMain(['rm', '--force', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory,
        }),
      ).not.toBe(0);
      const maybe =
        `sbx: ${SBX}'s workspace may have been released on its worker (the release got no answer); ` +
        `if it was, the sandbox takes no more commands until it is deleted: re-run \`mocactl sbx rm ${SBX}\``;
      if (code === 'failed' || code === 'denied') expect(io.errs).not.toContain(maybe);
      else expect(io.errs.at(-1)).toBe(maybe);
    }
    for (const broken of ['lease', 'get'] as const) {
      const { home, env, io } = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () =>
          broken === 'get'
            ? { status: 500, body: { error: 'internal', message: 'boom' } }
            : { status: 200, body: sandbox({ mode: 'lease' }) },
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => ({
          status: 200,
          body: { id: SBX, state: 'terminated', reason: 'deleted' },
        }),
      });
      const lease = fakeLease(() => new LeaseControlError('unavailable', 'no worker'));
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        ...lease,
      });
      expect(
        await sbxMain(['rm', '--force', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory,
        }),
      ).toBe(0);
      expect(cp.calls.at(-1)).toMatchObject({ method: 'DELETE' });
      expect(io.errs.join('\n')).toMatch(/^deleted /);
    }
  });

  it("rm bounds sandbox_deleted's wait at 15 s, then deletes; Ctrl-C during it deletes nothing", async () => {
    const world = () => {
      const s = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'lease' }) }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => ({
          status: 200,
          body: { id: SBX, state: 'terminated', reason: 'deleted' },
        }),
      });
      const leaseCalls: string[] = [];
      const seen = conditions();
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        // The worker blocks sandbox_deleted (up to grace_limit): only an abort ends this call.
        leaseControl: (op, _t, o) =>
          new Promise((_res, rej) => {
            leaseCalls.push(op);
            seen.changed();
            o?.signal?.addEventListener('abort', () =>
              rej(new LeaseControlError('cancelled', 'cancelled on client')),
            );
          }),
        leaseKeepalive: async () => {},
      });
      return { ...s, cp, leaseCalls, called: () => seen.untilLength(leaseCalls, 1), execFactory };
    };
    // The bound passes (the sleep seam answers once the call is waiting): the DELETE goes ahead.
    const w = world();
    const slept: number[] = [];
    expect(
      await sbxMain(['rm', '--force', SBX], w.env, w.io, {
        home: w.home,
        fetchImpl: w.cp.fetchImpl,
        execFactory: w.execFactory,
        sleep: async (ms) => {
          slept.push(ms);
          await w.called();
        },
      }),
    ).toBe(0);
    expect(slept).toEqual([15_000]);
    expect(w.leaseCalls).toEqual(['sandbox_deleted']);
    expect(w.cp.calls.at(-1)).toMatchObject({ method: 'DELETE' });
    // Ctrl-C while it waits: no DELETE, said so, exit 130.
    const x = world();
    const ac = new AbortController();
    const p = sbxMain(['rm', '--force', SBX], x.env, x.io, {
      home: x.home,
      fetchImpl: x.cp.fetchImpl,
      execFactory: x.execFactory,
      signal: ac.signal,
      sleep: () => new Promise(() => {}), // the 15 s bound is out of play
    });
    await x.called();
    ac.abort();
    expect(await p).toBe(130);
    expect(x.cp.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(x.io.errs.join('\n')).toContain('nothing was deleted');
    // Ctrl-C while the RELEASE waits (#951 review): the frame may be on the worker's stream, so
    // besides "nothing was deleted" rm says the workspace may have been released.
    const r = setup();
    const rcp = fakeCp({
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'per-exec' }) }),
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      [`DELETE /v1/sandboxes/${SBX}`]: () => ({
        status: 200,
        body: { id: SBX, state: 'terminated', reason: 'deleted' },
      }),
    });
    let releasing = 0;
    let released!: () => void;
    const waiting = new Promise<void>((r) => (released = r));
    const rFactory: ExecFactory = () => ({
      exec: async () => {
        throw new Error('no command runs in this test');
      },
      close: () => {},
      leaseControl: async () => ({}) as never,
      leaseKeepalive: async () => {},
      release: (o) =>
        new Promise((_res, rej) => {
          releasing += 1;
          o?.signal?.addEventListener('abort', () =>
            rej(new LeaseControlError('cancelled', 'the release was cancelled')),
          );
          released();
        }),
    });
    const rac = new AbortController();
    const rp = sbxMain(['rm', '--force', SBX], r.env, r.io, {
      home: r.home,
      fetchImpl: rcp.fetchImpl,
      execFactory: rFactory,
      signal: rac.signal,
      sleep: () => new Promise(() => {}),
    });
    await waiting;
    expect(releasing).toBe(1);
    rac.abort();
    expect(await rp).toBe(130);
    expect(rcp.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(r.io.errs.join('\n')).toContain('nothing was deleted');
    expect(r.io.errs.at(-1)).toContain('may have been released on its worker');
  });

  it("rm's 15 s bound covers the record read and the token mint too; Ctrl-C there deletes nothing (review #4569829061)", async () => {
    const world = (hang: 'get' | 'token') => {
      const s = setup();
      const cp = fakeCp({
        [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'lease' }) }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
        [`DELETE /v1/sandboxes/${SBX}`]: () => ({
          status: 200,
          body: { id: SBX, state: 'terminated', reason: 'deleted' },
        }),
      });
      const hung: string[] = [];
      const seen = conditions();
      // A control plane that never answers the record read (or the mint): only an abort ends it.
      const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const method = init?.method ?? 'GET';
        const slow =
          hang === 'get'
            ? method === 'GET' && u.pathname === `/v1/sandboxes/${SBX}`
            : method === 'POST' && u.pathname === `/v1/sandboxes/${SBX}/token`;
        if (!slow) return cp.fetchImpl(input, init);
        hung.push(`${method} ${u.pathname}`);
        seen.changed();
        return new Promise<Response>((_res, rej) => {
          const stop = () => rej(new DOMException('aborted', 'AbortError'));
          if (init?.signal?.aborted) stop();
          init?.signal?.addEventListener('abort', stop, { once: true });
        });
      }) as typeof fetch;
      const execFactory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        ...fakeLease(() => ({
          mode: 'lease',
          epochKnown: true,
          state: 'none',
          ageMs: 0,
          idleTimeoutS: 0,
        })),
      });
      return { ...s, cp, fetchImpl, hung, hanging: () => seen.untilLength(hung, 1), execFactory };
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const hang of ['get', 'token'] as const) {
        const w = world(hang);
        const p = sbxMain(['rm', '--force', SBX], w.env, w.io, {
          home: w.home,
          fetchImpl: w.fetchImpl,
          execFactory: w.execFactory,
        });
        await w.hanging();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await p, hang).toBe(0);
        expect(w.cp.calls.at(-1), hang).toMatchObject({ method: 'DELETE' });
        expect(w.io.errs.join('\n')).toMatch(/^deleted /);
      }
      // Ctrl-C while the record read hangs: no DELETE, said so, exit 130.
      const x = world('get');
      const ac = new AbortController();
      const p = sbxMain(['rm', '--force', SBX], x.env, x.io, {
        home: x.home,
        fetchImpl: x.fetchImpl,
        execFactory: x.execFactory,
        signal: ac.signal,
      });
      await x.hanging();
      ac.abort();
      expect(await p).toBe(130);
      expect(x.cp.calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(x.io.errs.join('\n')).toContain('nothing was deleted');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rm forgets the sandbox\'s seen notices, the "already gone" path too', async () => {
    for (const gone of [false, true]) {
      const s = setup();
      const file = join(s.paths.stateDir, 'sbx', 'notices.json');
      mkdirSync(join(s.paths.stateDir, 'sbx'), { recursive: true });
      writeFileSync(file, JSON.stringify({ [SBX]: 1, 'sbx-other': 2 }));
      const cp = fakeCp({
        [`DELETE /v1/sandboxes/${SBX}`]: () =>
          gone
            ? { status: 404, body: { error: 'sandbox_not_found', message: 'no such sandbox' } }
            : { status: 200, body: { id: SBX, state: 'terminated', reason: 'deleted' } },
      });
      // Bound here, from this control plane: its 404 is "already gone".
      const r = mkdtempSync(join(tmpdir(), 'sbx-rm-'));
      mkdirSync(join(r, '.sbx'));
      writeFileSync(
        join(r, '.sbx/sandbox.json'),
        JSON.stringify({ id: SBX, controlPlaneUrl: URL_ }),
      );
      expect(
        await sbxMain(['rm', '--force', '--keep-config', SBX], s.env, s.io, {
          home: s.home,
          fetchImpl: cp.fetchImpl,
          cwd: r,
        }),
      ).toBe(0);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'sbx-other': 2 });
    }
  });

  it('ls shows MODE', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: {
          sandboxes: [
            sandbox(),
            sandbox({ id: 'sbx-lease', name: 'l', mode: 'lease+processes', modeEpoch: 2 }),
          ],
        },
      }),
    });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    const lines = io.outs.join('').split('\n').slice(1);
    expect(lines[0]).toMatch(new RegExp(`^${SBX}\\s+web\\s+node22\\s+per-exec\\s+ready\\s`));
    expect(lines[1]).toMatch(/^sbx-lease\s+l\s+node22\s+lease\+processes\s+ready\s/);
  });

  it('refuses a malformed sandbox id before any request', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    expect(await sbxMain(['env', '../../etc'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(2);
    expect(cp.calls.filter((c) => c.path.startsWith('/v1/sandboxes'))).toEqual([]);
  });

  it('prints only the token, for scripts', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    expect(await sbxMain(['token', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.outs.join('')).toBe(`${TOKEN.token}\n`);
  });

  it("token --json: the token's expiresAt and the sandbox's sandboxExpiresAt, as sent", async () => {
    const { home, env, io } = setup();
    // The sandbox ends before its token does: the line must say so, not just the token's exp.
    // As the control plane mints them: the token is capped at the sandbox's deadline, so the
    // sandbox ends at or after the token (a 900 s token on a sandbox with an hour left).
    const sandboxExpiresAt = TOKEN.expiresAt + 2700;
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 200,
        body: { ...TOKEN, sandboxExpiresAt },
      }),
    });
    const d = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['token', SBX, '--json'], env, io, d)).toBe(0);
    expect(JSON.parse(io.outs.join(''))).toEqual({
      token: TOKEN.token,
      expiresAt: TOKEN.expiresAt,
      sandboxExpiresAt,
    });
  });

  it('token --json from a control plane before sandboxExpiresAt: the field is left out', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    const d = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['token', SBX, '--json'], env, io, d)).toBe(0);
    const line = JSON.parse(io.outs.join('')) as Record<string, unknown>;
    expect(line).toEqual({ token: TOKEN.token, expiresAt: TOKEN.expiresAt });
    expect('sandboxExpiresAt' in line).toBe(false);
  });

  it('token --renew-every: a fresh token per period, one line each, until stopped', async () => {
    const { home, env, io } = setup();
    let n = 0;
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 200,
        body: { ...TOKEN, token: `${TOKEN.token}${n++}` },
      }),
    });
    const ac = new AbortController();
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
      if (slept.length === 2) ac.abort();
    };
    const deps = { home, fetchImpl: cp.fetchImpl, sleep, signal: ac.signal };
    expect(await sbxMain(['token', SBX, '--renew-every', '600'], env, io, deps)).toBe(0);
    expect(io.outs.join('')).toBe(`${TOKEN.token}0\n${TOKEN.token}1\n`);
    expect(slept).toEqual([600_000, 600_000]);
    // Only on token, and only a whole number of seconds, at least 1: refused before any request.
    const calls = cp.calls.length;
    const d = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['list', '--renew-every', '5'], env, io, d)).toBe(2);
    expect(await sbxMain(['token', SBX, '--renew-every', '0'], env, io, d)).toBe(2);
    expect(await sbxMain(['token', SBX, '--renew-every', '1.5'], env, io, d)).toBe(2);
    expect(io.errs.join('\n')).toContain('--renew-every must be a whole number of seconds');
    expect(cp.calls.length).toBe(calls);
  });

  it('says why a terminated sandbox gives no token', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 409,
        body: { error: 'sandbox_terminated', message: 'sandbox was deleted', reason: 'deleted' },
      }),
    });
    expect(await sbxMain(['token', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toMatch(/sandbox was deleted/);
  });

  it('prints shell exports for the gRPC API, writing a self-issued CA to a 0600 file', async () => {
    const { home, env, io, paths } = setup();
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: { ...TOKEN, execCa: pem } }),
    });
    expect(await sbxMain(['env', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    const out = io.outs.join('');
    expect(out).toContain("export SBX_ADDR='sbx-exec.example.invalid:443'");
    expect(out).toContain("export SBX_TLS='1'");
    expect(out).toContain("export SBX_SANDBOX_ID='sbx_node22'");
    expect(out).toContain(`export SBX_WORKSPACE_KEY='${SBX}'`);
    // The URL came from MOCACTL_SBX_URL, so the command names it (quoted inside the quoted value).
    expect(out).toContain(
      `export SBX_TOKEN_CMD='mocactl sbx token --control-plane-url '\\''${URL_}'\\'' ${SBX}'`,
    );
    expect(out).not.toContain(TOKEN.token); // never the token itself: it lives 15 minutes
    // env runs no command and prints no token: its mint is not the owner's use (#770).
    expect(
      cp.calls.filter((c) => c.path === `/v1/sandboxes/${SBX}/token`).map((c) => c.body),
    ).toEqual([{ activity: false }]);
    const ca = join(paths.stateDir, 'sbx', `${SBX}-exec-ca.crt`);
    expect(isAbsolute(ca)).toBe(true);
    expect(out).toContain(`export SBX_CA_FILE='${ca}'`);
    expect(readFileSync(ca, 'utf8')).toBe(pem);
    expect(statSync(ca).mode & 0o777).toBe(0o600);
    // A second run over an existing file still leaves it 0600 with the new contents.
    expect(await sbxMain(['env', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(statSync(ca).mode & 0o777).toBe(0o600);
  });

  it('prints no SBX_CA_FILE when the exec certificate is publicly trusted', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    expect(await sbxMain(['env', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.outs.join('')).not.toContain('SBX_CA_FILE');
  });

  it('writes the CA under an absolute path even with a relative XDG_STATE_HOME', async () => {
    const { home, io } = setup();
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const cwd = mkdtempSync(join(tmpdir(), 'mocactl-sbx-cwd-'));
    const prev = process.cwd();
    process.chdir(cwd);
    try {
      const cp = fakeCp({
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({
          status: 200,
          body: { ...TOKEN, execCa: pem },
        }),
      });
      const env = { HOME: home, MOCACTL_SBX_URL: URL_, XDG_STATE_HOME: 'rel-state' };
      expect(await sbxMain(['env', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
      const line = io.outs.join('').match(/^export SBX_CA_FILE='(.*)'$/m);
      expect(line).not.toBeNull();
      expect(isAbsolute(line![1]!)).toBe(true);
      expect(readFileSync(line![1]!, 'utf8')).toBe(pem);
    } finally {
      process.chdir(prev);
    }
  });

  it('takes the id from the nearest .sbx/sandbox.json when none is given', async () => {
    const { home, env, io } = setup();
    const repo = mkdtempSync(join(tmpdir(), 'mocactl-sbx-repo-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.sbx'));
    writeFileSync(join(repo, '.sbx', 'sandbox.json'), JSON.stringify({ id: SBX }));
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    expect(
      await sbxMain(['token'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        cwd: join(repo, 'src', 'deep'),
      }),
    ).toBe(0);
    expect(
      await sbxMain(['token'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        cwd: mkdtempSync(join(tmpdir(), 'sbx-nobind-')),
      }),
    ).toBe(2);
  });

  it('stops looking for .sbx/sandbox.json at the repository root', () => {
    const outer = mkdtempSync(join(tmpdir(), 'mocactl-sbx-outer-'));
    mkdirSync(join(outer, '.sbx'));
    writeFileSync(join(outer, '.sbx', 'sandbox.json'), JSON.stringify({ id: SBX }));
    const repo = join(outer, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(readBoundSandbox(repo)).toBeUndefined();
    expect(readBoundSandbox(outer)).toBe(SBX);
  });

  describe('SBX_TOKEN_CMD names the control plane unless config.json does', () => {
    const tokenCmdLine = (out: string) => out.match(/^export SBX_TOKEN_CMD=(.*)$/m)?.[1];
    const evalSh = (quoted: string) => execFileSync('sh', ['-c', `printf %s ${quoted}`]).toString();

    it('from config.json: the bare command', async () => {
      const { home, paths, io } = setup();
      saveConfig(paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ });
      const cp = fakeCp({
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      });
      expect(
        await sbxMain(['env', SBX], { HOME: home }, io, { home, fetchImpl: cp.fetchImpl }),
      ).toBe(0);
      expect(evalSh(tokenCmdLine(io.outs.join(''))!)).toBe(`mocactl sbx token ${SBX}`);
    });

    it('from --control-plane-url: the URL, shell-safe even with a quote in it', async () => {
      const { home, paths, io } = setup({ loggedIn: false });
      const odd = "https://sbx.example.invalid/it's";
      saveAuth(sbxPaths(paths), { ...LOGIN, controlPlaneUrl: odd });
      saveConfig(paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ }); // the flag wins
      const cp = fakeCp({
        [`POST /it's/v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      });
      expect(
        await sbxMain(['env', '--control-plane-url', odd, SBX], { HOME: home }, io, {
          home,
          fetchImpl: cp.fetchImpl,
        }),
      ).toBe(0);
      const cmd = evalSh(tokenCmdLine(io.outs.join(''))!);
      expect(cmd).toBe(
        `mocactl sbx token --control-plane-url '${odd.replace(/'/g, `'\\''`)}' ${SBX}`,
      );
      // Run as a shell command line, it hands mocactl exactly these arguments.
      const argv = execFileSync('sh', ['-c', `printf '%s\\n' ${cmd.slice('mocactl '.length)}`])
        .toString()
        .trimEnd()
        .split('\n');
      expect(argv).toEqual(['sbx', 'token', '--control-plane-url', odd, SBX]);
    });
  });

  describe('a 401 whose retry refresh fails reports what the refresh hit', () => {
    // A fresh-looking login the control plane rejects: the client refreshes once (forced), and
    // that refresh is what fails.
    const rejectedThenRefresh = (refresh: Handler) =>
      fakeCp({
        'GET /v1/sandboxes': () => ({
          status: 401,
          body: { error: 'token_expired', message: 'token expired' },
        }),
        'POST /v1/auth/token': refresh,
      });

    it('a network failure: exit 4', async () => {
      const { home, env, io } = setup();
      const cp = rejectedThenRefresh(() => new TypeError('fetch failed'));
      expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(4);
      expect(io.errs.join('\n')).toMatch(/cannot reach the sandbox control plane/);
      expect(cp.calls.map((c) => c.path)).toEqual(['/v1/sandboxes', '/v1/auth/token']);
    });

    it('not_enrolled: exit 1, with the operator message', async () => {
      const { home, env, io } = setup();
      const cp = rejectedThenRefresh(() => ({
        status: 403,
        body: { error: 'not_enrolled', message: 'this account (github:1) is no longer enrolled' },
      }));
      expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
      expect(io.errs.join('\n')).toMatch(/(not|no longer) enrolled.*operator/s);
      expect(io.errs.join('\n')).toContain('(github:1)');
    });

    it('a refused refresh token: exit 3, log in again', async () => {
      const { home, env, io } = setup();
      const cp = rejectedThenRefresh(() => ({
        status: 400,
        body: { error: 'invalid_grant', message: 'refresh token refused: revoked' },
      }));
      expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(3);
      expect(io.errs.join('\n')).toContain('mocactl sbx login');
    });

    it('a refresh that works: the retry succeeds', async () => {
      const { home, env, io } = setup();
      let n = 0;
      const cp = fakeCp({
        'GET /v1/sandboxes': () =>
          n++ === 0
            ? { status: 401, body: { error: 'token_expired' } }
            : { status: 200, body: { sandboxes: [] } },
        'POST /v1/auth/token': () => ({ status: 200, body: loginBody('api-2', 'github:1') }),
      });
      expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
      expect(cp.calls.at(-1)!.auth).toBe('Bearer api-2');
    });
  });

  describe('one runtime, one client (R5i)', () => {
    it("the runtime's control-plane client is the SandboxApiClient, and it reads no harness URL", async () => {
      const { home, paths } = setup();
      saveConfig(paths, { ...DEFAULT_CONFIG, harnessUrl: 'https://h-config.example.invalid' });
      const { rt, api } = openSbxRuntime(
        URL_,
        { HOME: home, SH_HARNESS_URL: 'https://h-env.example.invalid' },
        { home },
      );
      expect(rt.cp).toBe(api);
      expect(api).toBeInstanceOf(SandboxApiClient);
      expect(rt.endpoints).toEqual({ controlPlaneUrl: URL_ });
      expect(rt.harness).toBeUndefined();
      expect(rt.transcripts).toBeUndefined();
    });

    it('logout revokes the refresh token and deletes sbx-auth.json, leaving auth.json alone', async () => {
      const { home, env, paths, io } = setup();
      saveAuth(paths, { ...LOGIN, controlPlaneUrl: MOCA_URL, apiToken: 'api-moca' });
      const cp = fakeCp({ 'POST /v1/auth/revoke': () => ({ status: 200, body: {} }) });
      expect(await sbxMain(['logout'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
      expect(cp.calls).toEqual([
        expect.objectContaining({ path: '/v1/auth/revoke', body: { token: 'mrt_x' } }),
      ]);
      expect(existsSync(sbxPaths(paths).authFile)).toBe(false);
      expect(loadAuth(paths, MOCA_URL)?.apiToken).toBe('api-moca');
      expect(io.errs.join('\n')).toContain('logged out of the sandbox service');
    });

    it('logout still deletes the local login when the control plane cannot be told (exit 1)', async () => {
      const { home, env, paths, io } = setup();
      const cp = fakeCp({ 'POST /v1/auth/revoke': () => new TypeError('fetch failed') });
      expect(await sbxMain(['logout'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
      expect(existsSync(sbxPaths(paths).authFile)).toBe(false);
      expect(io.errs.join('\n')).toMatch(/did not confirm/);
    });

    it("logout leaves another control plane's login in place and names it", async () => {
      const { home, env, paths, io } = setup({ loggedIn: false });
      const OTHER = 'https://sbx-other.example.invalid';
      saveAuth(sbxPaths(paths), { ...LOGIN, controlPlaneUrl: OTHER });
      const cp = fakeCp({});
      expect(await sbxMain(['logout'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
      expect(cp.calls).toEqual([]);
      expect(loadAuth(sbxPaths(paths), OTHER)?.apiToken).toBe('api-1'); // untouched
      const msg = io.errs.join('\n');
      expect(msg).toContain(`not logged in to ${URL_}`);
      expect(msg).toContain(`is for ${OTHER}, left in place`);
      expect(msg).toContain(`mocactl sbx logout --control-plane-url '${OTHER}'`);
    });

    it("auth token prints sbx-auth.json's API token, not auth.json's (--json: token, expiresAt, subject)", async () => {
      const { home, env, paths, io } = setup();
      saveAuth(paths, { ...LOGIN, controlPlaneUrl: MOCA_URL, apiToken: 'api-moca' });
      const cp = fakeCp({});
      const deps = { home, fetchImpl: cp.fetchImpl };
      expect(await sbxMain(['auth', 'token'], env, io, deps)).toBe(0);
      expect(await sbxMain(['auth', 'token', '--json'], env, io, deps)).toBe(0);
      expect(io.outs).toEqual([
        'api-1\n',
        JSON.stringify({ token: 'api-1', expiresAt: LOGIN.expiresAt, subject: 'github:1' }) + '\n',
      ]);
      expect(cp.calls).toEqual([]);
    });

    it('auth token refreshes an expired login first, keeping the rotated refresh token', async () => {
      const { home, env, paths, io } = setup({ expired: true });
      const cp = fakeCp({
        'POST /v1/auth/token': () => ({ status: 200, body: loginBody('api-2', 'github:1') }),
      });
      expect(await sbxMain(['auth', 'token'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
      expect(io.outs).toEqual(['api-2\n']);
      expect(loadAuth(sbxPaths(paths), URL_)?.refreshToken).toBe('mrt_api-2');
    });

    it('auth token exits 3 with no login, printing nothing', async () => {
      const { home, env, io } = setup({ loggedIn: false });
      expect(await sbxMain(['auth', 'token'], env, io, { home })).toBe(3);
      expect(io.errs.join('\n')).toContain('run `mocactl sbx login`');
      expect(io.outs).toEqual([]);
    });

    it.each<[string, number, Handler]>([
      [
        'a refused refresh (403 not_enrolled)',
        1,
        () => ({ status: 403, body: { error: 'not_enrolled', message: 'not enrolled' } }),
      ],
      ['an unreachable control plane', 4, () => new TypeError('fetch failed')],
    ])('auth token on %s exits %i, printing nothing', async (_what, code, answer) => {
      const { home, env, io } = setup({ expired: true });
      const cp = fakeCp({ 'POST /v1/auth/token': answer });
      expect(await sbxMain(['auth', 'token'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
        code,
      );
      expect(io.outs).toEqual([]);
    });

    it.each([[['auth']], [['auth', 'nope']], [['auth', 'token', 'x']]])(
      'refuses %j (exit 2), before any request',
      async (argv) => {
        const { home, env, io } = setup();
        const cp = fakeCp({});
        expect(await sbxMain(argv, env, io, { home, fetchImpl: cp.fetchImpl })).toBe(2);
        expect(io.errs[0]).toContain('sbx: auth takes one subcommand, token');
        expect(cp.calls).toEqual([]);
      },
    );

    it('logout with no login says so and exits 0, asking nothing', async () => {
      const { home, env, io } = setup({ loggedIn: false });
      const cp = fakeCp({});
      expect(await sbxMain(['logout'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
      expect(cp.calls).toEqual([]);
      expect(io.errs.join('\n')).toContain('not logged in to the sandbox service');
    });

    it.each(['login', 'logout', 'env'])(
      'refuses --json on %s (exit 2), before any request',
      async (cmd) => {
        const { home, env, io } = setup();
        const cp = fakeCp({});
        const argv = cmd === 'env' ? [cmd, SBX, '--json'] : [cmd, '--json'];
        expect(await sbxMain(argv, env, io, { home, fetchImpl: cp.fetchImpl })).toBe(2);
        expect(io.errs.join('\n')).toContain(`${cmd} has no --json output`);
        expect(cp.calls).toEqual([]);
      },
    );

    it('the device prompt is the one mocactl login shows', async () => {
      const { home, io } = setup({ loggedIn: false });
      const cp = fakeCp({
        'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
        'POST /v1/auth/device': () => ({ status: 200, body: DEVICE }),
        'POST /v1/auth/device/token': () => ({ status: 200, body: loginBody('api-n', 'github:7') }),
      });
      await sbxMain(['login', '--control-plane-url', URL_], { HOME: home }, io, {
        home,
        fetchImpl: cp.fetchImpl,
      });
      const expected: string[] = [];
      devicePrompt({ out: () => {}, err: (s) => expected.push(s) })(DEVICE, 1);
      expect(io.errs).toContain(expected[0]);
    });
  });

  it('shows a terminated sandbox with no reason as just terminated', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: { sandboxes: [sandbox({ state: 'terminated', reason: null })] },
      }),
    });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    const out = io.outs.join('');
    // No terminatedAt and a deadline still ahead: it ended, but when is not known.
    expect(out).toMatch(/node22\s+per-exec\s+terminated\s+ended\n/);
    expect(out).not.toMatch(/expired|\(|ended in/);
  });

  it('sanitizes before padding, so the columns still line up', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/sandboxes': () => ({
        status: 200,
        body: {
          sandboxes: [sandbox({ name: 'w\u001b[31meb' }), sandbox({ id: 'sbx-b', name: 'web' })],
        },
      }),
    });
    expect(await sbxMain(['list'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    const [h, a, b] = io.outs.join('').trimEnd().split('\n');
    expect(a).not.toContain('\u001b');
    expect(a!.indexOf('node22')).toBe(b!.indexOf('node22'));
    expect(a!.indexOf('node22')).toBe(h!.indexOf('TEMPLATE'));
  });
});

describe('mocactl sbx templates quota (template lifecycle §5.2; admins)', () => {
  const policyView = (over: Record<string, unknown> = {}) => ({
    policy: { quota: { templates: 100, buildsQueued: 10, active: 8 }, ...over },
    digest: `sha256:${'1'.repeat(64)}`,
    record: `sha256:${'2'.repeat(64)}`,
  });
  const answer = (target: string, quota: unknown, before: unknown) => ({
    status: 200,
    body: {
      target,
      subject: 'github:1',
      quota,
      before,
      policy: `sha256:${'5'.repeat(64)}`,
      record: `sha256:${'6'.repeat(64)}`,
    },
  });
  const ARGS = [
    'templates',
    'quota',
    'github:9',
    '--templates',
    '5',
    '--builds-queued',
    '2',
    '--active',
    '1',
  ];
  const Q = { templates: 5, buildsQueued: 2, active: 1 };
  const OLD = { templates: 3, buildsQueued: 1, active: 1 };
  // The compare-and-set's query: the value the command read.
  const ifRead = (v: unknown) => `?${new URLSearchParams({ expect: JSON.stringify(v) })}`;

  it('reads, writes and prints old -> new with the policy digest; names the control plane', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ quotaBySubject: { 'github:9': OLD } }),
      }),
      'PUT /v1/quota/github%3A9': (req) => answer('github:9', req.body, OLD),
    });
    expect(await sbxMain(ARGS, env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(cp.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/policy',
      `PUT /v1/quota/github%3A9${ifRead(OLD)}`,
    ]);
    expect(cp.calls.at(-1)!.body).toEqual(Q);
    expect(io.outs.join('')).toBe(
      'github:9: templates 3, builds queued 1, active 1 -> templates 5, builds queued 2, active 1 ' +
        `(policy sha256:${'5'.repeat(64)}, record sha256:${'6'.repeat(64)})\n`,
    );
    expect(io.errs.join('\n')).toContain(`admin write to ${URL_}`);
  });

  it('--clear sends null and prints the return to the default; the default is set the same way', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ quotaBySubject: { 'github:9': OLD } }),
      }),
      'PUT /v1/quota/github%3A9': () => answer('github:9', null, OLD),
      'PUT /v1/quota/default': (req) =>
        answer('default', req.body, { templates: 100, buildsQueued: 10, active: 8 }),
    });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['templates', 'quota', 'github:9', '--clear'], env, io, opts)).toBe(0);
    expect(cp.calls.at(-1)).toMatchObject({
      method: 'PUT',
      path: `/v1/quota/github%3A9${ifRead(OLD)}`,
    });
    expect(cp.calls.at(-1)!.body).toBeNull();
    expect(io.outs.join('')).toContain(
      'github:9: templates 3, builds queued 1, active 1 -> the default',
    );
    io.outs.length = 0;
    expect(await sbxMain(['templates', 'quota', 'default', ...ARGS.slice(3)], env, io, opts)).toBe(
      0,
    );
    expect(io.outs.join('')).toContain(
      'default: templates 100, builds queued 10, active 8 -> templates 5, builds queued 2, active 1',
    );
  });

  it('writes nothing when the quota changed after its read, and reports the value now (exit 1)', async () => {
    const { home, env, io } = setup();
    let reads = 0;
    const cp = fakeCp({
      // The first read sees OLD; another admin then writes, so the second read sees theirs.
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({
          quotaBySubject: { 'github:9': reads++ === 0 ? OLD : { ...OLD, templates: 4 } },
        }),
      }),
      'PUT /v1/quota/github%3A9': () => ({
        status: 409,
        body: { error: 'quota_changed', message: "github:9's quota changed since it was read" },
      }),
    });
    expect(await sbxMain(ARGS, env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(cp.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/policy',
      `PUT /v1/quota/github%3A9${ifRead(OLD)}`,
      'GET /v1/policy',
    ]);
    expect(io.errs.join('\n')).toContain(
      "nothing written: github:9's quota was changed by someone else after this command read it (read templates 3, builds queued 1, active 1, now templates 4, builds queued 1, active 1)",
    );
    expect(io.outs.join('')).toBe('');
  });

  it('--owned sets the fourth counter; without it, the target keeps its own and new shows it', async () => {
    const { home, env, io } = setup();
    const OLD4 = { ...OLD, owned: 7 };
    const cp = fakeCp({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ quotaBySubject: { 'github:9': OLD4 } }),
      }),
      // As the control plane stores it: a body without owned keeps the target's.
      'PUT /v1/quota/github%3A9': (req) =>
        answer('github:9', { owned: 7, ...(req.body as object) }, OLD4),
    });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain([...ARGS, '--owned', '3'], env, io, opts)).toBe(0);
    expect(cp.calls.at(-1)!.path).toBe(`/v1/quota/github%3A9${ifRead(OLD4)}`);
    expect(cp.calls.at(-1)!.body).toEqual({ ...Q, owned: 3 });
    expect(io.outs.join('')).toContain(
      'github:9: templates 3, builds queued 1, active 1, owned 7 -> templates 5, builds queued 2, active 1, owned 3 ',
    );
    io.outs.length = 0;
    expect(await sbxMain(ARGS, env, io, opts)).toBe(0);
    expect(cp.calls.at(-1)!.body).toEqual(Q);
    expect(io.outs.join('')).toContain('-> templates 5, builds queued 2, active 1, owned 7 ');
    for (const bad of ['-1', '1.5', 'x'])
      expect(await sbxMain([...ARGS, '--owned', bad], env, io, opts)).toBe(2);
    expect(io.errs.join('\n')).toMatch(/--owned must be a whole number/);
    expect(
      await sbxMain(['templates', 'quota', 'github:9', '--clear', '--owned', '1'], env, io, opts),
    ).toBe(2);
    expect(await sbxMain(['list', '--owned', '1'], env, io, opts)).toBe(2);
  });

  it('expects no override when the subject has none', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/policy': () => ({ status: 200, body: policyView() }),
      'PUT /v1/quota/github%3A9': (req) => answer('github:9', req.body, null),
    });
    expect(await sbxMain(ARGS, env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(cp.calls.at(-1)!.path).toBe(`/v1/quota/github%3A9${ifRead(null)}`);
    expect(io.outs.join('')).toContain('github:9: the default -> templates 5');
  });

  it('expects only the counters read, when the stored quota carries another key', async () => {
    const { home, env, io } = setup();
    // A deployment-wide quota stored through PUT /v1/policy may hold a key the control plane's
    // expect refuses; the command sends the counters alone.
    const STORED = { ...OLD, owned: 7, note: 'set by hand' };
    const cp = fakeCp({
      'GET /v1/policy': () => ({ status: 200, body: policyView({ quota: STORED }) }),
      'PUT /v1/quota/default': (req) => answer('default', req.body, STORED),
    });
    expect(
      await sbxMain(['templates', 'quota', 'default', ...ARGS.slice(3)], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
      }),
    ).toBe(0);
    expect(cp.calls.at(-1)!.path).toBe(`/v1/quota/default${ifRead({ ...OLD, owned: 7 })}`);
  });

  it('templates quota: --memory-mib alone sends only memoryMib', async () => {
    const { home, env, io } = setup();
    const OLD5 = { ...OLD, memoryMib: 1024 };
    const cp = fakeCp({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ quotaBySubject: { 'github:9': OLD5 } }),
      }),
      // As the control plane stores it: the counters left out keep the target's.
      'PUT /v1/quota/github%3A9': (req) =>
        answer('github:9', { ...OLD, ...(req.body as object) }, OLD5),
    });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(
      await sbxMain(['templates', 'quota', 'github:9', '--memory-mib', '4096'], env, io, opts),
    ).toBe(0);
    expect(cp.calls.at(-1)!.path).toBe(`/v1/quota/github%3A9${ifRead(OLD5)}`);
    expect(cp.calls.at(-1)!.body).toEqual({ memoryMib: 4096 });
    expect(io.outs.join('')).toContain(
      'github:9: templates 3, builds queued 1, active 1, memoryMib 1024 -> templates 3, builds queued 1, active 1, memoryMib 4096 ',
    );
    // Any one counter is enough, and only it is sent.
    expect(await sbxMain(['templates', 'quota', 'github:9', '--active', '2'], env, io, opts)).toBe(
      0,
    );
    expect(cp.calls.at(-1)!.body).toEqual({ active: 2 });
  });

  it('templates quota: --sandboxes sends only sandboxes, and reads it back in the expect (#1208)', async () => {
    const { home, env, io } = setup();
    const OLD6 = { ...OLD, sandboxes: 1 };
    const cp = fakeCp({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ quotaBySubject: { 'github:9': OLD6 } }),
      }),
      'PUT /v1/quota/github%3A9': (req) =>
        answer('github:9', { ...OLD, ...(req.body as object) }, OLD6),
    });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(
      await sbxMain(['templates', 'quota', 'github:9', '--sandboxes', '2'], env, io, opts),
    ).toBe(0);
    // The expect carries sandboxes as read, or the control plane would answer quota_changed.
    expect(cp.calls.at(-1)!.path).toBe(`/v1/quota/github%3A9${ifRead(OLD6)}`);
    expect(cp.calls.at(-1)!.body).toEqual({ sandboxes: 2 });
    expect(io.outs.join('')).toContain(
      'github:9: templates 3, builds queued 1, active 1, sandboxes 1 -> templates 3, builds queued 1, active 1, sandboxes 2 ',
    );
    expect(
      await sbxMain(['templates', 'quota', 'github:9', '--sandboxes', '1.5'], env, io, opts),
    ).toBe(2);
    expect(io.errs.join('\n')).toMatch(/--sandboxes must be a whole number/);
  });

  it('refuses a quota write with no flag', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    expect(
      await sbxMain(['templates', 'quota', 'github:9'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(2);
    expect(io.errs.join('\n')).toContain(
      'templates quota needs at least one of --templates, --builds-queued, --active, --owned, --memory-mib, --sandboxes, or --clear',
    );
    expect(cp.calls).toEqual([]);
  });

  it("refuses a login another deployment's control plane issued, before any read or write", async () => {
    const { home, env, io, paths } = setup();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const other = `${b64({ alg: 'EdDSA' })}.${b64({ iss: 'sh-control-plane', sub: 'github:1' })}.sig`;
    saveAuth(sbxPaths(paths), { ...LOGIN, apiToken: other });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
    });
    expect(await sbxMain(ARGS, env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toContain(
      `refused: the login was issued by 'sh-control-plane', but ${URL_} (profile sandbox) issues 'sbx-control-plane-api'`,
    );
    expect(cp.calls.map((c) => c.path)).toEqual(['/v1/discovery']);
  });

  it('refuses bad flags before any request (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(
      await sbxMain(['templates', 'quota', 'github:9', '--memory-mib', '1.5'], env, io, opts),
    ).toBe(2);
    expect(io.errs.join('\n')).toMatch(/--memory-mib must be a whole number/);
    expect(await sbxMain(['list', '--memory-mib', '1'], env, io, opts)).toBe(2);
    expect(
      await sbxMain(
        ['templates', 'quota', 'github:9', '--clear', '--memory-mib', '1'],
        env,
        io,
        opts,
      ),
    ).toBe(2);
    expect(
      await sbxMain(['templates', 'quota', 'github:9', '--clear', '--active', '1'], env, io, opts),
    ).toBe(2);
    expect(await sbxMain(['templates', 'quota', 'default', '--clear'], env, io, opts)).toBe(2);
    expect(await sbxMain([...ARGS.slice(0, 2), ...ARGS.slice(3)], env, io, opts)).toBe(2);
    expect(await sbxMain(['list', '--active', '1'], env, io, opts)).toBe(2);
    expect(
      await sbxMain([...ARGS.slice(0, 3), '--templates', '-1', ...ARGS.slice(5)], env, io, opts),
    ).toBe(2);
    expect(cp.calls).toEqual([]);
  });
});
