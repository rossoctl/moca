import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  ExecAbortedError,
  ExecMachineryError,
  ExecRefusedError,
  LEASE_RULE,
  LeaseControlError,
  PROCESS_RULE,
  leaseNotice,
  MAX_STDIN_BYTES,
  RESET_ENDED_TEXT,
  SANDBOX_BUSY_TEXT,
  SandboxExecConn,
  TEMPLATE_BUSY_TEXT,
  TOKEN_EXPIRED_TEXT,
  writeFileCommand,
  type ExecConnOptions,
  type ExecResult,
  type LeaseEvent,
  type LeaseHint,
  type LeaseStatusView,
} from '@moca/sandbox-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/errors.js';
import { DEFAULT_CONFIG, saveAuth, saveConfig } from '../src/config.js';
import { SandboxApiClient, type SbxToken } from '../src/sbx/api.js';
import { sbxMain, sbxPaths } from '../src/sbx/cli.js';
import { hostUnavailableText, jwtMode, sandboxTokenFn, type ExecFactory } from '../src/sbx/exec.js';
import { DRAIN_HOLD, STUCK, takeoverText } from '../src/sbx/unavailable.js';
import { busyRetries } from '../src/sbx/run.js';
import { readImages } from '../src/sbx/mcp.js';
import { readRecords, recordCall } from '../src/sbx/recorder.js';
import type { ProcessProbe } from '../src/sbx/hint.js';
import { fakeExecRelay } from '../../sandbox-client/test/helpers/fake-relay.js';
import { conditions } from '../../sandbox-relay/test/helpers/conditions.js';
import {
  jwt,
  LOGIN,
  NO_LEASE,
  SBX,
  TOKEN,
  TOKEN_IAT,
  bound,
  cleanupTmp,
  fakeCp,
  leaseEnd,
  probeOf,
  sandbox,
  setup,
  URL_,
} from './helpers/sbx.js';
import { nextTurn, until } from './helpers/until.js';

afterEach(cleanupTmp);

const res = (over: Partial<ExecResult> = {}): ExecResult => ({
  stdout: Buffer.from('out\n'),
  stderr: Buffer.from('err\n'),
  exitCode: 0,
  truncated: false,
  lease: [],
  ...over,
});

/** An exec factory that records its options and every command, answering from `answer`. */
function fakeExec(answer: (command: string) => ExecResult | Error = () => res()) {
  const opened: ExecConnOptions[] = [];
  const sent: { command: string; stdin?: string; timeoutS?: number }[] = [];
  let closed = 0;
  const factory = (o: ExecConnOptions) => {
    opened.push(o);
    return {
      exec: async (command: string, x: { stdin?: Uint8Array; timeoutS?: number } = {}) => {
        await o.token({ force: false, minValidS: 60, activity: true });
        sent.push({
          command,
          stdin: x.stdin ? Buffer.from(x.stdin).toString() : undefined,
          timeoutS: x.timeoutS,
        });
        const a = answer(command);
        if (a instanceof Error) throw a;
        return a;
      },
      close: () => void closed++,
      ...NO_LEASE,
    };
  };
  return { factory, opened, sent, closed: () => closed };
}
const mint = () =>
  fakeCp({ [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }) });
/** The end a reset of a live lease leaves pending (the worker's answer to `reset`). */
const RESET_END = {
  reqId: 0,
  state: 'end',
  reason: 'reset',
  atUnixMs: 1_800_000_100_000,
  mode: 2, // SANDBOX_MODE_LEASE
  ageMs: 5_000,
  processes: [],
  endsByUnixMs: 0,
  tracked: [],
};

/** TOKEN's lifetime is 900 s: the default timeout and the cap are 840 s (spec §6.5). */
const CAP = 840;

describe('mocactl sbx run (SBX0 §6.1, §6.5)', () => {
  it("runs a command on the sandbox's worker and workspace, passing output and the exit code through", async () => {
    const { home, env, io } = setup();
    const x = fakeExec(() => res({ exitCode: 7 }));
    const code = await sbxMain(['run', '--sandbox', SBX, '--', 'npm', 'test'], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: x.factory,
    });
    expect(code).toBe(7);
    expect(x.opened[0]).toMatchObject({
      addr: TOKEN.execEndpoint,
      tls: true,
      sandboxId: TOKEN.wrk,
      workspaceKey: TOKEN.wsk,
    });
    expect(x.opened[0]!.caPem).toBeUndefined();
    // The default timeout is the token lifetime minus 60 s, derived from the token's iat/exp.
    // Each word quoted: exactly what was typed runs (R1 of the review).
    expect(x.sent).toEqual([{ command: "'npm' 'test'", stdin: undefined, timeoutS: CAP }]);
    expect(Buffer.concat(io.outB).toString()).toBe('out\n');
    expect(Buffer.concat(io.errB).toString()).toBe('err\n');
    expect(io.outs).toEqual([]);
    expect(x.closed()).toBe(1);
  });

  it('runs each argument as typed: a space stays inside its word, $HOME stays literal', async () => {
    const { home, env, io } = setup();
    const x = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--', 'grep', 'a b', 'f'], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: x.factory,
    });
    await sbxMain(['run', '--sandbox', SBX, '--', 'echo', '$HOME', "it's", '*'], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: x.factory,
    });
    expect(x.sent.map((s) => s.command)).toEqual([
      "'grep' 'a b' 'f'",
      `'echo' '$HOME' 'it'\\''s' '*'`,
    ]);
    // And through a real shell, those words come back unchanged.
    const words = execFileSync('sh', ['-c', `printf '%s\\n' ${x.sent[1]!.command.slice(7)}`])
      .toString()
      .split('\n');
    expect(words.slice(0, 3)).toEqual(['$HOME', "it's", '*']);
  });

  it("passes the command's output through byte for byte: no decoding, no newline added", async () => {
    const { home, env, io } = setup();
    const bin = Buffer.from([0xff, 0xfe, 0x00, 0xc3, 0x28, 0x0a, 0x80]); // not UTF-8
    const x = fakeExec(() => res({ stdout: bin, stderr: Buffer.from('warning: no newline') }));
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'cat', 'img'], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
      }),
    ).toBe(0);
    expect(Buffer.concat(io.outB).equals(bin)).toBe(true);
    expect(Buffer.concat(io.errB).toString()).toBe('warning: no newline');
    expect(io.outs).toEqual([]);
    expect(io.errs).toEqual([]);
  });

  it("starts mocactl's own note on a new line after stderr with no trailing newline", async () => {
    const { home, env, io } = setup();
    const x = fakeExec(() =>
      res({ stdout: Buffer.alloc(0), stderr: Buffer.from('partial'), exitCode: -9 }),
    );
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'x'], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
      }),
    ).toBe(124);
    expect(Buffer.concat(io.errB).toString()).toBe('partial\n');
    expect(io.errs.join('\n')).toMatch(/killed/);
  });

  it('runs the script on stdin when no command is given, and honours --timeout', async () => {
    const { home, env, io } = setup();
    const x = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--timeout', '30'], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: x.factory,
      stdinIsTTY: false,
      readStdin: async () => 'set -e\nmake\n',
    });
    expect(x.sent[0]).toEqual({ command: 'set -e\nmake\n', stdin: undefined, timeoutS: 30 });
  });

  it('near the sandbox end sends no negative timeout, leaving the exec client to say why (final re-review)', async () => {
    // A token cut to the sandbox's end: 50 s of life leaves no positive cap (life - 60).
    const short = { ...TOKEN, token: jwt({ iat: TOKEN_IAT, exp: TOKEN_IAT + 50 }) };
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: short }),
    });
    const { home, env, io } = setup();
    const x = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--', 'make'], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
    });
    expect(x.sent[0]!.timeoutS).toBeUndefined();
    expect(io.errs.join('\n')).not.toMatch(/positive number of seconds/);
  });

  it('clamps a --timeout over the cap to the cap, saying so on stderr', async () => {
    const { home, env, io } = setup();
    const x = fakeExec();
    const code = await sbxMain(
      ['run', '--sandbox', SBX, '--timeout', '1800', '--', 'make'],
      env,
      io,
      {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
      },
    );
    expect(code).toBe(0);
    expect(x.sent[0]!.timeoutS).toBe(CAP);
    expect(io.errs.join('\n')).toMatch(/--timeout 1800s is over .*840s/);
    expect(io.errs.join('\n')).toMatch(/in steps that save their progress under \/workspace/);
    expect(io.errs.join('\n')).toMatch(
      /as a tracked process \(mocactl sbx proc start, at lease\+processes\)/,
    );
    // At the cap exactly: no note.
    const y = fakeExec();
    const quiet = setup();
    await sbxMain(
      ['run', '--sandbox', SBX, '--timeout', String(CAP), '--', 'make'],
      quiet.env,
      quiet.io,
      {
        home: quiet.home,
        fetchImpl: mint().fetchImpl,
        execFactory: y.factory,
      },
    );
    expect(y.sent[0]!.timeoutS).toBe(CAP);
    expect(quiet.io.errs.join('\n')).not.toMatch(/--timeout/);
  });

  it.each(['0', '-5', '1.5', 'abc', ''])(
    'refuses --timeout %j before any request (exit 2)',
    async (t) => {
      const { home, env, io } = setup();
      const cp = mint();
      const x = fakeExec();
      expect(
        await sbxMain(['run', '--sandbox', SBX, '--timeout', t, '--', 'ls'], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory: x.factory,
        }),
      ).toBe(2);
      expect(cp.calls).toEqual([]);
    },
  );

  it('exits 124 for a timed-out or killed command, 125 for a sandbox failure, 75 for a refusal before start', async () => {
    const run = async (answer: ExecResult | Error) => {
      const { home, env: env0, io } = setup();
      // No retry here (the retry before start has its own tests below): every failure exits on the first try.
      const env = { ...env0, MOCACTL_SBX_BUSY_RETRIES: '0' };
      const x = fakeExec(() => answer);
      const code = await sbxMain(['run', '--sandbox', SBX, '--', 'sleep', '9'], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
      });
      return { code, err: io.errs.join('\n'), sent: x.sent.length };
    };
    // ExecError{"timeout:<n>"}: a result with timedOutS (spec §6.1, §10.3).
    const timedOut = await run(res({ exitCode: -1, timedOutS: 840 }));
    expect(timedOut.code).toBe(124);
    expect(timedOut.err).toMatch(/timed out after 840s/);
    const killed = await run(res({ exitCode: -9 }));
    expect(killed.code).toBe(124);
    expect(killed.err).toMatch(/killed/);
    const machinery = await run(new ExecMachineryError('sandbox failure: vm boot failed'));
    expect(machinery.code).toBe(125);
    expect(machinery.err).toContain('vm boot failed');
    // A failure is never retried here: the command went out once (a started one is never re-run).
    expect(machinery.sent).toBe(1);
    const refused = await run(new ExecRefusedError('workspace key mismatch', 7));
    expect(refused.code).toBe(125);
    expect(refused.err).toContain('workspace key mismatch');
    const busy = await run(
      new ExecMachineryError('sandbox busy: 4 Execs already in flight', 8, 'busy'),
    );
    // Refused before start: nothing ran, so its own exit (75), not a sandbox failure.
    expect(busy.code).toBe(75);
    expect(busy.err).toContain(SANDBOX_BUSY_TEXT);
    const full = await run(
      new ExecMachineryError('template busy: busy: queue full', 2, 'template_busy'),
    );
    expect(full.code).toBe(75);
    expect(full.err).toContain(TEMPLATE_BUSY_TEXT);
    // Cut mid-command: the CLI says it may have partly run (final review M2).
    const cut = await run(
      new ExecMachineryError(
        'sandbox failure: UNAVAILABLE: Connection dropped',
        14,
        'machinery',
        true,
      ),
    );
    expect(cut.code).toBe(125);
    expect(cut.err).toBe(
      'sbx: sandbox failure: UNAVAILABLE: Connection dropped; the command may have partly run',
    );
    const expired = await run(
      new ExecMachineryError('sandbox token expired during the Exec', 4, 'token_expired'),
    );
    expect(expired.code).toBe(125);
    expect(expired.err).toContain(TOKEN_EXPIRED_TEXT);
  });

  describe('a refusal before start is retried', () => {
    const memoryBudget = () =>
      new ExecMachineryError(
        'template busy: memory-budget: promoting a standby would re-price it',
        2,
        'template_busy',
      );
    /** Answers `failures` in order, then a clean result; records the waits. */
    async function runWith(
      failures: Error[],
      over: {
        env?: Record<string, string>;
        signal?: AbortSignal;
        abortOnSleep?: AbortController;
      } = {},
    ) {
      const { home, env, io } = setup();
      let n = 0;
      const x = fakeExec(() => (n < failures.length ? failures[n++]! : res({ exitCode: 3 })));
      const waits: number[] = [];
      const code = await sbxMain(
        ['run', '--sandbox', SBX, '--', 'git', 'status'],
        { ...env, ...over.env },
        io,
        {
          home,
          fetchImpl: mint().fetchImpl,
          execFactory: x.factory,
          random: () => 0.5,
          sleep: async (ms) => {
            waits.push(ms);
            over.abortOnSleep?.abort();
          },
          ...(over.signal ? { signal: over.signal } : {}),
        },
      );
      return {
        code,
        sent: x.sent.length,
        timeouts: x.sent.map((m) => m.timeoutS),
        waits,
        err: io.errs.join('\n'),
      };
    }

    it("sends it again after a backoff, and exits with the command's code once it runs", async () => {
      const r = await runWith([
        memoryBudget(),
        new ExecMachineryError('sandbox busy: 4 Execs already in flight', 8, 'busy'),
      ]);
      expect(r.code).toBe(3);
      expect(r.sent).toBe(3);
      expect(r.waits).toEqual([1000, 2000]);
      expect(r.err).toMatch(/nothing ran; retrying in 1\.0s \(1\/4\)/);
      expect(r.err).toMatch(/nothing ran; retrying in 2\.0s \(2\/4\)/);
    });

    it('exits 75 when every try is refused, the waits under 30 s in all', async () => {
      const r = await runWith(Array.from({ length: 9 }, memoryBudget));
      expect(r.code).toBe(75);
      expect(r.sent).toBe(5);
      expect(r.waits).toEqual([1000, 2000, 4000, 8000]);
      expect(r.err).toMatch(
        /refused the command 5 times before starting it; nothing ran \(exit 75\)/,
      );
    });

    it("re-caps each retry's timeout to what the token has left after the waits", async () => {
      // TOKEN's 900 s lifetime less the 60 s margin is 840 s; the waits (1, 2, 4, 8 s) spend it.
      const r = await runWith(Array.from({ length: 9 }, memoryBudget));
      expect(r.timeouts).toEqual([840, 839, 837, 833, 825]);
    });

    it('keeps the waits under 30 s at the most jitter', async () => {
      const { home, env, io } = setup();
      const x = fakeExec(() => memoryBudget());
      const waits: number[] = [];
      await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
        random: () => 1,
        sleep: async (ms) => void waits.push(ms),
      });
      expect(waits.reduce((a, b) => a + b, 0)).toBeLessThan(30_000);
    });

    it('never retries a machinery failure, a token expiry, or a failure after the command may have run', async () => {
      for (const err of [
        new ExecMachineryError('sandbox failure: vm boot failed'),
        new ExecMachineryError('sandbox token expired during the Exec', 4, 'token_expired'),
        new ExecMachineryError('template busy: max-runs: full', 2, 'template_busy', true),
      ]) {
        const r = await runWith([err]);
        expect(r.code).toBe(125);
        expect(r.sent).toBe(1);
        expect(r.waits).toEqual([]);
      }
    });

    it('stops with 130 when interrupted while waiting', async () => {
      const ac = new AbortController();
      const r = await runWith([memoryBudget(), memoryBudget()], {
        signal: ac.signal,
        abortOnSleep: ac,
      });
      expect(r.code).toBe(130);
      expect(r.sent).toBe(1);
    });

    it('MOCACTL_SBX_BUSY_RETRIES=0 turns it off (exit 75 on the first refusal), and sets the count', async () => {
      const off = await runWith([memoryBudget()], { env: { MOCACTL_SBX_BUSY_RETRIES: '0' } });
      expect(off.code).toBe(75);
      expect(off.sent).toBe(1);
      expect(off.waits).toEqual([]);
      const one = await runWith([memoryBudget(), memoryBudget()], {
        env: { MOCACTL_SBX_BUSY_RETRIES: '1' },
      });
      expect(one.code).toBe(75);
      expect(one.sent).toBe(2);
    });

    it('MOCACTL_SBX_BUSY_RETRIES: a whole number, at most 20; anything else is the default (4)', () => {
      expect(busyRetries({})).toBe(4);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: '' })).toBe(4);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: '-1' })).toBe(4);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: '2.5' })).toBe(4);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: 'many' })).toBe(4);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: ' 7 ' })).toBe(7);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: '20' })).toBe(20);
      expect(busyRetries({ MOCACTL_SBX_BUSY_RETRIES: '500' })).toBe(20);
    });
  });

  it('MOCACTL_SBX_READ_IMAGES: only 0 turns images off', () => {
    expect(readImages({})).toBe(true);
    expect(readImages({ MOCACTL_SBX_READ_IMAGES: '0' })).toBe(false);
    expect(readImages({ MOCACTL_SBX_READ_IMAGES: ' 0 ' })).toBe(false);
    expect(readImages({ MOCACTL_SBX_READ_IMAGES: '' })).toBe(true);
    expect(readImages({ MOCACTL_SBX_READ_IMAGES: '1' })).toBe(true);
    expect(readImages({ MOCACTL_SBX_READ_IMAGES: 'no' })).toBe(true);
  });

  it('says when the sandbox cut the output or the timeout', async () => {
    const { home, env, io } = setup();
    const x = fakeExec(() => res({ truncated: true, capped: true }));
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'cat', 'big'], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
      }),
    ).toBe(0);
    expect(io.errs.join('\n')).toMatch(/8 MiB/);
    expect(io.errs.join('\n')).toMatch(/timeout was cut/);
  });

  it('refuses to wait on a terminal for a script: no command and stdin is a TTY (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = mint();
    let read = false;
    expect(
      await sbxMain(['run', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        stdinIsTTY: true,
        readStdin: async () => ((read = true), 'ls'),
      }),
    ).toBe(2);
    expect(read).toBe(false);
    expect(cp.calls).toEqual([]);
    expect(io.errs.join('\n')).toMatch(/needs a command/);
  });

  it('refuses an empty script (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = mint();
    expect(
      await sbxMain(['run', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        stdinIsTTY: false,
        readStdin: async () => '  \n',
      }),
    ).toBe(2);
    expect(cp.calls).toEqual([]);
  });

  it('validates the sandbox id from --sandbox and from .sbx/sandbox.json before any use', async () => {
    const { home, env, io, paths } = setup();
    const cp = mint();
    expect(
      await sbxMain(['run', '--sandbox', '../../etc/x', '--', 'ls'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
      }),
    ).toBe(2);
    expect(io.errs.join('\n')).toMatch(/not a sandbox id/);
    const repo = mkdtempSync(join(tmpdir(), 'mocactl-sbx-repo-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.sbx'));
    writeFileSync(join(repo, '.sbx', 'sandbox.json'), JSON.stringify({ id: 'sbx-../../x' }));
    for (const argv of [['run', '--', 'ls'], ['mcp'], ['put', 'a.txt']]) {
      expect(await sbxMain(argv, env, io, { home, fetchImpl: cp.fetchImpl, cwd: repo })).toBe(2);
    }
    expect(cp.calls).toEqual([]);
    expect(existsSync(join(paths.stateDir, 'sbx'))).toBe(false);
  });

  it('needs a sandbox: --sandbox or a .sbx/sandbox.json (exit 2)', async () => {
    const { home, env, io } = setup();
    expect(
      await sbxMain(['run', '--', 'ls'], env, io, {
        home,
        cwd: mkdtempSync(join(tmpdir(), 'sbx-nobind-')),
      }),
    ).toBe(2);
    expect(io.errs.join('\n')).toMatch(/--sandbox SANDBOX/);
  });

  it('reports a terminated sandbox through the control-plane path, naming why', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 409,
        body: { error: 'sandbox_terminated', message: 'sandbox was deleted', reason: 'deleted' },
      }),
    });
    const x = fakeExec();
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'ls'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: x.factory,
      }),
    ).toBe(1);
    expect(io.errs.join('\n')).toMatch(/sandbox was deleted/);
    expect(x.opened).toEqual([]);
  });

  it("keeps 1b's real cause after a failed 401 retry: a refresh that cannot reach the control plane is exit 4", async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 401,
        body: { error: 'token_expired' },
      }),
      'POST /v1/auth/token': () => new TypeError('fetch failed'),
    });
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'ls'], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: fakeExec().factory,
      }),
    ).toBe(4);
    expect(io.errs.join('\n')).toMatch(/cannot reach the sandbox control plane/);
  });

  it('refuses options that do not apply (exit 2)', async () => {
    const { home, env, io } = setup();
    expect(await sbxMain(['list', '--sandbox', SBX], env, io, { home })).toBe(2);
    expect(await sbxMain(['put', 'a', '--sandbox', SBX, '--timeout', '9'], env, io, { home })).toBe(
      2,
    );
    expect(await sbxMain(['mcp', 'extra', '--sandbox', SBX], env, io, { home })).toBe(2);
  });
});

describe('mocactl sbx run lease notices (spec §5)', () => {
  const end = {
    reqId: 0,
    state: 'end',
    reason: 'idle',
    atUnixMs: 1_800_000_100_000,
    mode: 2,
    ageMs: 60_000,
    processes: [],
    endsByUnixMs: 0,
    tracked: [],
  };
  const start = { ...end, state: 'start', reason: '', atUnixMs: end.atUnixMs + 5 };
  const runIt = async (s: ReturnType<typeof setup>, answer: () => ExecResult | Error) => {
    s.io.errs.length = 0;
    s.io.errB.length = 0;
    return sbxMain(['run', '--sandbox', SBX, '--', 'true'], s.env, s.io, {
      home: s.home,
      fetchImpl: mint().fetchImpl,
      execFactory: fakeExec(answer).factory,
    });
  };

  it('run prints a lease end notice on stderr', async () => {
    const s = setup();
    expect(await runIt(s, () => res({ lease: [end, start] }))).toBe(0);
    const notice = leaseNotice(end, Date.now())!;
    expect(notice).toContain('[sandbox] guest restarted (idle, ');
    // The end, once; the start is not shown beside it.
    expect(s.io.errs).toEqual([notice]);
    expect(Buffer.concat(s.io.errB).toString()).toBe('err\n');
    // Seen: the same event on a later result is not shown again (the store in the sbx state dir).
    expect(await runIt(s, () => res({ lease: [end] }))).toBe(0);
    expect(s.io.errs).toEqual([]);
    // An event that came before a failure is shown before the failure's text.
    const later = { ...end, reason: 'memory_reclaim', atUnixMs: end.atUnixMs + 60_000 };
    const boom = new ExecMachineryError('sandbox failure: lease_ended(memory_reclaim)');
    boom.lease = [later];
    expect(await runIt(s, () => boom)).toBe(125);
    expect(s.io.errs[0]).toBe(leaseNotice(later, Date.now()));
    expect(s.io.errs[1]).toMatch(/^sbx: /);
    // A refused or aborted Exec carries the events it had received too (re-review New-2).
    const refusedEnd = { ...end, reason: 'grace_limit', atUnixMs: end.atUnixMs + 120_000 };
    expect(
      await runIt(s, () => new ExecRefusedError('token rejected', 16, [refusedEnd as LeaseEvent])),
    ).toBe(125);
    expect(s.io.errs[0]).toBe(leaseNotice(refusedEnd, Date.now()));
    expect(s.io.errs[1]).toMatch(/^sbx: /);
    const abortedEnd = { ...end, reason: 'reset', atUnixMs: end.atUnixMs + 180_000 };
    const ac = new AbortController();
    s.io.errs.length = 0;
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--', 'true'], s.env, s.io, {
        home: s.home,
        fetchImpl: mint().fetchImpl,
        signal: ac.signal,
        execFactory: fakeExec(() => {
          ac.abort(); // Ctrl-C while the command runs
          const e = new ExecAbortedError(ac.signal);
          e.lease = [abortedEnd as LeaseEvent];
          return e;
        }).factory,
      }),
    ).toBe(130);
    expect(s.io.errs).toEqual([leaseNotice(abortedEnd, Date.now())]);
    // An expiring event is shown on every result: it marks nothing seen. The notice counts down
    // from the clock, held here so the count is the same at every render.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const exp = {
      ...end,
      state: 'expiring',
      reason: 'max_duration',
      endsByUnixMs: now + 120_000,
    };
    try {
      for (let i = 0; i < 2; i++) {
        expect(await runIt(s, () => res({ lease: [exp] }))).toBe(0);
        expect(s.io.errs).toEqual(['[sandbox] guest restarts within 2 min (max_duration)']);
      }
    } finally {
      clock.mockRestore();
    }
  });
});

describe('mocactl sbx put (SBX0 §6.1)', () => {
  it('put says the lease events its Exec carried, on stderr, a failure too (plan-4 M2)', async () => {
    const end = leaseEnd({ reason: 'idle' });
    const { home, env, io } = setup();
    const ok = fakeExec(() =>
      res({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), lease: [end] }),
    );
    const put = (factory: ReturnType<typeof fakeExec>['factory']) =>
      sbxMain(['put', 'a.txt', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: factory,
        stdinIsTTY: false,
        readStdinBytes: async () => Buffer.from('x'),
      });
    expect(await put(ok.factory)).toBe(0);
    expect(io.errs).toEqual([leaseNotice(end, Date.now())]);
    io.errs.length = 0;
    const later = leaseEnd({ reason: 'memory_reclaim', atUnixMs: end.atUnixMs + 60_000 });
    const boom = new ExecMachineryError('sandbox failure: lease_ended(memory_reclaim)');
    boom.lease = [later];
    expect(await put(fakeExec(() => boom).factory)).toBe(125);
    expect(io.errs[0]).toBe(leaseNotice(later, Date.now()));
    expect(io.errs[1]).toMatch(/^sbx: /);
  });

  it('puts stdin, byte for byte, at a workspace path, with the atomic write command', async () => {
    const { home, env, io } = setup();
    const x = fakeExec(() => res({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }));
    const code = await sbxMain(['put', 'src/a b.txt', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: x.factory,
      stdinIsTTY: false,
      readStdinBytes: async () => Buffer.from('héllo\n'),
    });
    expect(code).toBe(0);
    expect(x.sent).toEqual([
      { command: writeFileCommand('/workspace/src/a b.txt'), stdin: 'héllo\n', timeoutS: 120 },
    ]);
    expect(io.outs).toEqual([]);
  });

  it('reports a write the sandbox refused (exit 1)', async () => {
    const { home, env, io } = setup();
    const x = fakeExec(() =>
      res({
        exitCode: 1,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('/workspace/ro: Permission denied\x1b]52;c;cGF5bG9hZA==\x07\n'),
      }),
    );
    expect(
      await sbxMain(['put', 'ro', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
        stdinIsTTY: false,
        readStdinBytes: async () => Buffer.from('x'),
      }),
    ).toBe(1);
    expect(io.errs.join('\n')).toContain('put failed: /workspace/ro: Permission denied');
    expect(io.errs.join('\n')).not.toContain('\x1b'); // remote stderr cannot drive the terminal
  });

  it('refuses stdin over what one Exec can carry, before any request (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = mint();
    expect(
      await sbxMain(['put', 'big.bin', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: fakeExec().factory,
        stdinIsTTY: false,
        readStdinBytes: async () => Buffer.alloc(MAX_STDIN_BYTES + 1),
      }),
    ).toBe(2);
    expect(io.errs.join('\n')).toMatch(/over the 14 MiB/);
    expect(cp.calls).toEqual([]);
  });

  it('refuses a PATH outside /workspace, before any request (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = mint();
    for (const p of ['/etc/passwd', '../outside', '/workspace']) {
      expect(
        await sbxMain(['put', p, '--sandbox', SBX], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory: fakeExec().factory,
          stdinIsTTY: false,
          readStdinBytes: async () => Buffer.from('x'),
        }),
      ).toBe(2);
    }
    expect(io.errs.join('\n')).toMatch(/not under it/);
    expect(cp.calls).toEqual([]);
  });

  it('reads stdin only up to one byte past the cap', async () => {
    const { home, env, io } = setup();
    const limits: (number | undefined)[] = [];
    await sbxMain(['put', 'a', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: fakeExec().factory,
      stdinIsTTY: false,
      readStdinBytes: async (limit) => (limits.push(limit), Buffer.from('x')),
    });
    expect(limits).toEqual([MAX_STDIN_BYTES + 1]);
  });

  it('refuses when stdin is a terminal, reading nothing (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = mint();
    let read = false;
    expect(
      await sbxMain(['put', 'a', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        stdinIsTTY: true,
        readStdinBytes: async () => ((read = true), Buffer.from('x')),
      }),
    ).toBe(2);
    expect(read).toBe(false);
    expect(cp.calls).toEqual([]);
    expect(io.errs.join('\n')).toMatch(/pipe or redirect/);
  });

  it('takes exactly one PATH (exit 2)', async () => {
    const { home, env, io } = setup();
    expect(await sbxMain(['put', '--sandbox', SBX], env, io, { home })).toBe(2);
    expect(await sbxMain(['put', 'a', 'b', '--sandbox', SBX], env, io, { home })).toBe(2);
  });
});

describe('mocactl sbx put --fromfile FILE (#1140)', () => {
  /** A local file with `content`, in a fresh directory. */
  const localFile = (content: Buffer | string) => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-put-'));
    const path = join(dir, 'input.bin');
    writeFileSync(path, content);
    return path;
  };
  /** An exec that runs each command in a local shell, /workspace being `ws`. */
  const shellExec = (ws: string) => {
    const sent: { command: string; stdin?: string }[] = [];
    const factory = (o: ExecConnOptions) => ({
      exec: async (command: string, x: { stdin?: Uint8Array } = {}) => {
        await o.token({ force: false, minValidS: 60, activity: true });
        sent.push({ command, stdin: x.stdin ? Buffer.from(x.stdin).toString() : undefined });
        try {
          execFileSync('sh', ['-c', command.replaceAll('/workspace', ws)], {
            input: x.stdin ?? Buffer.alloc(0),
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          return res({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
        } catch (err) {
          const e = err as { status: number; stderr: Buffer };
          return res({ exitCode: e.status, stdout: Buffer.alloc(0), stderr: e.stderr });
        }
      },
      close: () => {},
      ...NO_LEASE,
    });
    return { factory, sent };
  };

  it('writes a small file in one Exec, with the atomic write command, without reading stdin', async () => {
    const { home, env, io } = setup();
    const x = fakeExec(() => res({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }));
    let read = false;
    const code = await sbxMain(
      ['put', 'out/b.txt', '--sandbox', SBX, '--fromfile', localFile('héllo\n')],
      env,
      io,
      {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: x.factory,
        stdinIsTTY: true,
        readStdinBytes: async () => ((read = true), Buffer.from('x')),
      },
    );
    expect(code).toBe(0);
    expect(read).toBe(false);
    expect(x.sent).toEqual([
      { command: writeFileCommand('/workspace/out/b.txt'), stdin: 'héllo\n', timeoutS: 120 },
    ]);
    expect(io.errs).toEqual([]);
  });

  it('sends a file over one Exec in parts, and the target appears whole, with no staging file left', async () => {
    const { home, env, io } = setup();
    const ws = mkdtempSync(join(tmpdir(), 'sbx-ws-'));
    const body = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const x = shellExec(ws);
    const code = await sbxMain(
      ['put', 'deep/dir/c.bin', '--sandbox', SBX, '--fromfile', localFile(body)],
      env,
      io,
      { home, fetchImpl: mint().fetchImpl, execFactory: x.factory, putPartBytes: 10 },
    );
    expect(io.errs.filter((l) => !/part \d of 4$/.test(l))).toEqual([]);
    expect(code).toBe(0);
    expect(x.sent.map((s) => s.stdin)).toEqual([
      'abcdefghij',
      'klmnopqrst',
      'uvwxyz0123',
      '456789',
    ]);
    expect(readFileSync(join(ws, 'deep/dir/c.bin'), 'utf8')).toBe(body);
    expect(execFileSync('ls', ['-A', join(ws, 'deep/dir')]).toString()).toBe('c.bin\n');
    expect(io.errs).toHaveLength(4);
    expect(io.errs[3]).toBe('sbx: put /workspace/deep/dir/c.bin: part 4 of 4');
  });

  it('a part that fails exits 1, names the part, leaves the target alone, and removes the staging file', async () => {
    const { home, env, io } = setup();
    const ws = mkdtempSync(join(tmpdir(), 'sbx-ws-'));
    mkdirSync(join(ws, 'd'));
    writeFileSync(join(ws, 'd/t.bin'), 'old');
    const inner = shellExec(ws);
    let n = 0;
    const factory = (o: ExecConnOptions) => {
      const c = inner.factory(o);
      return {
        ...c,
        exec: async (command: string, x: { stdin?: Uint8Array } = {}) =>
          ++n === 2 ? res({ exitCode: 1, stderr: Buffer.from('disk full\n') }) : c.exec(command, x),
      };
    };
    const code = await sbxMain(
      ['put', 'd/t.bin', '--sandbox', SBX, '--fromfile', localFile('0123456789abcdef')],
      env,
      io,
      { home, fetchImpl: mint().fetchImpl, execFactory: factory, putPartBytes: 6 },
    );
    expect(code).toBe(1);
    expect(io.errs.join('\n')).toContain('put failed (part 2 of 3): disk full');
    expect(readFileSync(join(ws, 'd/t.bin'), 'utf8')).toBe('old');
    expect(execFileSync('ls', ['-A', join(ws, 'd')]).toString()).toBe('t.bin\n');
  });

  it('refuses a FILE that is missing or not a regular file, before any request (exit 2)', async () => {
    const { home, env, io } = setup();
    const cp = mint();
    for (const f of ['/nonexistent/input.bin', mkdtempSync(join(tmpdir(), 'sbx-put-dir-'))]) {
      expect(
        await sbxMain(['put', 'a', '--sandbox', SBX, '--fromfile', f], env, io, {
          home,
          fetchImpl: cp.fetchImpl,
          execFactory: fakeExec().factory,
        }),
      ).toBe(2);
    }
    expect(io.errs.join('\n')).toMatch(/no such file/);
    expect(io.errs.join('\n')).toMatch(/not a regular file/);
    expect(cp.calls).toEqual([]);
  });

  it('is refused on any command but put (exit 2)', async () => {
    const { home, env, io } = setup();
    expect(
      await sbxMain(['run', '--sandbox', SBX, '--fromfile', 'x', '--', 'ls'], env, io, { home }),
    ).toBe(2);
    expect(io.errs.join('\n')).toContain('--fromfile only applies to put');
  });

  it('stdin over the cap points at --fromfile', async () => {
    const { home, env, io } = setup();
    expect(
      await sbxMain(['put', 'big.bin', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: fakeExec().factory,
        stdinIsTTY: false,
        readStdinBytes: async () => Buffer.alloc(MAX_STDIN_BYTES + 1),
      }),
    ).toBe(2);
    expect(io.errs.join('\n')).toContain('--fromfile FILE');
  });
});

describe('mocactl sbx put: a refusal before start', () => {
  it("is retried as run's, and the write goes out once it is accepted", async () => {
    const { home, env, io } = setup();
    let n = 0;
    const x = fakeExec(() =>
      n++ === 0
        ? new ExecMachineryError('template busy: busy: queue full', 2, 'template_busy')
        : res({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    );
    const waits: number[] = [];
    const code = await sbxMain(['put', 'a.txt', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: mint().fetchImpl,
      execFactory: x.factory,
      stdinIsTTY: false,
      readStdinBytes: async () => Buffer.from('x'),
      random: () => 0.5,
      sleep: async (ms) => void waits.push(ms),
    });
    expect(code).toBe(0);
    expect(x.sent).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });
});

describe('the sandbox token source (SBX0 §6.5)', () => {
  const at = (s: number) => s * 1000;

  it('mints once, and reuses the token while it has max(60, minValidS) seconds left', async () => {
    const cp = mint();
    let now = at(TOKEN_IAT);
    const api = new SandboxApiClient(URL_, () => 'api-1', cp.fetchImpl);
    const t = sandboxTokenFn(api, SBX, () => now);
    const g = await t.token({ force: false, minValidS: 60, activity: true });
    expect(g).toEqual({ token: TOKEN.token, expiresAt: TOKEN.expiresAt, lifetimeS: 900 });
    await t.token({ force: false, minValidS: 60, activity: true });
    // A token minted this instant has its whole lifetime left, so it covers a defaulted timeout.
    await t.token({ force: false, minValidS: 900, activity: true });
    expect(cp.calls).toHaveLength(1);
    now = at(TOKEN_IAT + 500); // 400 s left
    await t.token({ force: false, minValidS: 400, activity: true });
    expect(cp.calls).toHaveLength(1);
    await t.token({ force: false, minValidS: 401, activity: true }); // a timeout the token cannot cover
    expect(cp.calls).toHaveLength(2);
    now = at(TOKEN.expiresAt - 30); // within 60 s of exp
    await t.token({ force: false, minValidS: 1, activity: true });
    expect(cp.calls).toHaveLength(3);
    await t.token({ force: true, minValidS: 60, activity: true });
    expect(cp.calls).toHaveLength(4);
  });

  describe('an ask whose signal is already aborted (#770)', () => {
    const run = async (
      call: (t: ReturnType<typeof sandboxTokenFn>, s: AbortSignal) => Promise<unknown>,
    ) => {
      const seen: unknown[] = [];
      const on = (e: unknown) => seen.push(e);
      process.on('unhandledRejection', on);
      try {
        const calls: unknown[] = [];
        const api = {
          mintSandboxToken: async (...a: unknown[]) => {
            calls.push(a);
            return TOKEN;
          },
        } as unknown as SandboxApiClient;
        const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
        const reason = new Error('cancelled');
        const ac = new AbortController();
        ac.abort(reason);
        await expect(call(t, ac.signal)).rejects.toBe(reason);
        await nextTurn();
        await nextTurn();
        expect(calls).toHaveLength(0);
        expect(seen).toEqual([]);
      } finally {
        process.off('unhandledRejection', on);
      }
    };

    it('force rejects with the reason, starts no mint, leaks no rejection', async () => {
      await run((t, s) => t.force(s));
    });

    it('first rejects with the reason, starts no mint, leaks no rejection', async () => {
      await run((t, s) => t.first(s));
    });
  });

  describe('the activity hint', () => {
    const fakeApi = (answer: (n: number) => Promise<SbxToken> | SbxToken = () => TOKEN) => {
      const calls: (boolean | undefined)[] = [];
      const seen = conditions();
      const api = {
        mintSandboxToken: async (_id: string, o: { activity?: boolean } = {}) => {
          calls.push(o.activity);
          seen.changed();
          return answer(calls.length);
        },
      } as unknown as SandboxApiClient;
      /** Resolves once `n` mints have started. */
      const minted = (n: number) => seen.untilLength(calls, n);
      return { api, calls, minted };
    };
    const ask = (activity: boolean) => ({ force: false, minValidS: 60, activity });

    it('reuses a no-activity token for a no-activity ask, and re-mints for an activity ask', async () => {
      const { api, calls } = fakeApi();
      const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
      await t.token(ask(false));
      expect(calls).toEqual([false]);
      await t.token(ask(false));
      expect(calls).toHaveLength(1);
      await t.token(ask(true));
      expect(calls).toHaveLength(2);
      expect(calls[1]).not.toBe(false);
      await t.token(ask(true));
      expect(calls).toHaveLength(2);
    });

    it('an activity token serves a no-activity ask', async () => {
      const { api, calls } = fakeApi();
      const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
      await t.token(ask(true));
      await t.token(ask(false));
      expect(calls).toHaveLength(1);
    });

    it('an activity ask does not share a no-activity mint in flight', async () => {
      const gates: ((t: SbxToken) => void)[] = [];
      const { api, calls, minted } = fakeApi(() => new Promise<SbxToken>((r) => gates.push(r)));
      const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
      const quiet = t.token(ask(false));
      const busy = t.token(ask(true));
      await Promise.resolve();
      expect(calls).toEqual([false]);
      gates[0]!({ ...TOKEN, token: 'quiet' });
      expect((await quiet).token).toBe('quiet');
      await minted(2);
      expect(calls[1]).not.toBe(false);
      gates[1]!({ ...TOKEN, token: 'busy' });
      expect((await busy).token).toBe('busy');
    });

    it('an activity ask aborted while it waits out a no-activity mint starts no mint', async () => {
      const gates: ((t: SbxToken) => void)[] = [];
      const { api, calls, minted } = fakeApi(() => new Promise<SbxToken>((r) => gates.push(r)));
      const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
      const quiet = t.first(undefined, false);
      const ac = new AbortController();
      const busy = t.force(ac.signal);
      const settled = expect(busy).rejects.toBe('stop');
      await Promise.resolve();
      ac.abort('stop');
      await settled;
      gates[0]!({ ...TOKEN, token: 'quiet' });
      await quiet;
      // Let the abandoned waiter run on, if it is going to: it waits on promises only.
      await nextTurn();
      expect(calls).toEqual([false]);
      // An unrelated ask mints normally.
      const next = t.force();
      await minted(2);
      gates[1]!({ ...TOKEN, token: 'next' });
      expect((await next).token).toBe('next');
    });

    it('passes sandboxExpiresAt through to the grant', async () => {
      const a = fakeApi(() => ({ ...TOKEN, sandboxExpiresAt: 123 }));
      const g = await sandboxTokenFn(a.api, SBX, () => at(TOKEN_IAT)).token(ask(true));
      expect(g.sandboxExpiresAt).toBe(123);
      const b = fakeApi();
      const h = await sandboxTokenFn(b.api, SBX, () => at(TOKEN_IAT)).token(ask(true));
      expect('sandboxExpiresAt' in h).toBe(false);
    });
  });

  it('first() is the held grant: the connection reuses it', async () => {
    const cp = mint();
    const api = new SandboxApiClient(URL_, () => 'api-1', cp.fetchImpl);
    const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
    expect((await t.first()).execEndpoint).toBe(TOKEN.execEndpoint);
    await t.token({ force: false, minValidS: 900, activity: true });
    expect(cp.calls).toHaveLength(1);
  });

  it('reads no lifetime from a token that is not a readable JWT (0), keeping the API expiry', async () => {
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 200,
        body: { ...TOKEN, token: 'opaque' },
      }),
    });
    const api = new SandboxApiClient(URL_, () => 'api-1', cp.fetchImpl);
    const t = sandboxTokenFn(api, SBX, () => at(TOKEN_IAT));
    expect(await t.token({ force: false, minValidS: 60, activity: true })).toEqual({
      token: 'opaque',
      expiresAt: TOKEN.expiresAt,
      lifetimeS: 0,
    });
  });

  it('a run with an unreadable lifetime sends no timeout of its own (the connection defaults it)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 200,
        body: { ...TOKEN, token: jwt({ iat: 0, exp: 0 }) },
      }),
    });
    const x = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--', 'ls'], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
    });
    expect(x.sent[0]!.timeoutS).toBeUndefined();
  });

  it("passes the sandbox's expiry to the connection when the first token is short (final review M1)", async () => {
    const { home, env, io } = setup();
    // 90 s left of the sandbox's life: the token is cut to its expiry, so the sandbox is looked up.
    const short = {
      ...TOKEN,
      token: jwt({ iat: TOKEN_IAT, exp: TOKEN_IAT + 90 }),
      expiresAt: TOKEN_IAT + 90,
    };
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: short }),
      [`GET /v1/sandboxes/${SBX}`]: () => ({
        status: 200,
        body: sandbox({ expiresAt: TOKEN_IAT + 90 }),
      }),
    });
    const x = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
    });
    expect(x.opened[0]!.sandboxExpiresAt).toBe(TOKEN_IAT + 90);
    // A full-length first token needs no lookup.
    const cp2 = mint();
    const y = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--', 'true'], env, io, {
      home,
      fetchImpl: cp2.fetchImpl,
      execFactory: y.factory,
    });
    expect(cp2.calls.some((c) => c.method === 'GET')).toBe(false);
    expect(y.opened[0]!.sandboxExpiresAt).toBeUndefined();
  });

  it('passes a self-issued exec CA to the connection', async () => {
    const { home, env, io } = setup();
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: { ...TOKEN, execCa: pem } }),
    });
    const x = fakeExec();
    await sbxMain(['run', '--sandbox', SBX, '--', 'ls'], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
    });
    expect(x.opened[0]!.caPem).toBe(pem);
  });
});

describe('mocactl sbx mcp (SBX0 §6.4)', () => {
  const cpWithSandbox = (over: Record<string, unknown> = {}) =>
    fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox(over) }),
    });

  it('serves the tools over MCP, recording each call to the flight recorder', async () => {
    const { home, env, io, paths } = setup();
    const cp = cpWithSandbox();
    const x = fakeExec(() => res({ stdout: Buffer.from('hi\n'), stderr: Buffer.alloc(0) }));
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
      mcpTransport: serverSide,
    });
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'bash', arguments: { command: 'echo hi' } })) as {
      content: { text: string }[];
    };
    expect(r.content[0]!.text).toBe('hi\n');
    const info = (await client.callTool({ name: 'sandbox_info', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(info.content[0]!.text).toMatch(/template node22.*expires/s);
    // #1244: the same network facts as the server's instructions.
    for (const fact of [
      'use https:// URLs, for git remotes too',
      'with HTTPS_PROXY set, HTTP and HTTPS go through that egress proxy',
      "GH_TOKEN is a placeholder the proxy replaces with the sandbox owner's stored credential",
      '403 destination_denied',
      '502 egress_unreachable means no network at all',
    ]) {
      expect(info.content[0]!.text).toContain(fact);
    }
    // A per-exec record: no lease call (P4-R9), so the fake's missing lease calls never show.
    expect(info.content[0]!.text).toContain('\nmode: per-exec\nlease: none (per-exec)\n');
    await client.close();
    expect(await served).toBe(0);
    expect(io.outs).toEqual([]); // stdout belongs to MCP frames only
    expect(x.closed()).toBe(1);
    const recs = readRecords(paths.stateDir, SBX);
    expect(recs).toMatchObject([
      { v: 2, event: 'session', sbx: SBX, client: { name: 't', version: '0' }, run: null },
      { v: 2, event: 'agent', sbx: SBX, agent: 't' },
      { v: 2, event: 'call', tool: 'bash', execs: 1, ok: true, n: 1 },
      { v: 2, event: 'call', tool: 'sandbox_info', execs: 0, n: 2, exec: [] },
      { v: 2, event: 'session_end', sbx: SBX, why: 'eof' },
    ]);
    const session = recs[0]!.mcp_session;
    expect(session).toMatch(/^ms_[0-9a-f]{32}$/);
    expect(recs.every((r) => r.mcp_session === session)).toBe(true);
    const file = join(paths.stateDir, 'sbx', `${SBX}.log`);
    // Never command text, command output or a token. Read first, then its mode.
    const raw = readFileSync(file, 'utf8');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.stateDir, 'sbx')).mode & 0o777).toBe(0o700);
    expect(raw).not.toContain('echo');
    expect(raw).not.toContain('hi\\n');
    expect(raw).not.toContain(TOKEN.token);
  });

  it('read sends an image by default; MOCACTL_SBX_READ_IMAGES=0 has it describe one (#1355)', async () => {
    // A PNG as far as read checks one: signature, IHDR (1x1) and IEND. Nothing decodes it.
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write('IHDR', 4, 'latin1');
    ihdr.writeUInt32BE(1, 8);
    ihdr.writeUInt32BE(1, 12);
    const pngFile = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ihdr,
      Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
    ]);
    const readPng = async (
      env: NodeJS.ProcessEnv,
      home: string,
      io: ReturnType<typeof setup>['io'],
    ) => {
      const cp = cpWithSandbox();
      const x = fakeExec(() => res({ stdout: pngFile, stderr: Buffer.alloc(0) }));
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: x.factory,
        mcpTransport: serverSide,
      });
      const client = new Client({ name: 't', version: '0' });
      await client.connect(clientSide);
      const r = await client.callTool({ name: 'read', arguments: { path: 'p.png' } });
      await client.close();
      expect(await served).toBe(0);
      return r.content as { type: string; text?: string }[];
    };
    const on = setup();
    const sent = await readPng(on.env, on.home, on.io);
    expect(sent.map((c) => c.type)).toEqual(['text', 'image']);
    const off = setup();
    const described = await readPng({ ...off.env, MOCACTL_SBX_READ_IMAGES: '0' }, off.home, off.io);
    expect(described).toEqual([
      {
        type: 'text',
        text:
          `/workspace/p.png is an image/png image (${pngFile.length}B); not shown, since ` +
          'images are turned off for this server',
      },
    ]);
  });

  it('a tool call waits a minute at most at the mint for its worker (§7.4)', async () => {
    const { home, env, io } = setup();
    const M = "template 'node22' is activating; its activation has started: retry after the wait";
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 409,
        body: { error: 'template_not_active', message: M, readiness: 'activating' },
        headers: { 'retry-after': '25' },
      }),
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox() }),
    });
    const x = fakeExec(() => res({ stdout: Buffer.from('hi\n'), stderr: Buffer.alloc(0) }));
    const slept: number[] = [];
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
      mcpTransport: serverSide,
      sleep: async (ms: number) => void slept.push(ms),
    });
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'bash', arguments: { command: 'echo hi' } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain('activating');
    expect(slept).toEqual([25_000, 25_000, 10_000]);
    await client.close();
    expect(await served).toBe(0);
  });

  it("names the sandbox's expiry when the sandbox turns out to have expired (reason carried)", async () => {
    const { home, env, io } = setup();
    const cp = cpWithSandbox();
    const gone = new ApiError(
      'control-plane',
      409,
      'sandbox_terminated',
      'sandbox has gone', // neither "deleted" nor "expired": only `reason` can say which
      undefined,
      undefined,
      'expired',
    );
    const x = fakeExec(() => gone);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
      mcpTransport: serverSide,
    });
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'bash', arguments: { command: 'ls' } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain(
      `sandbox expired on ${new Date(sandbox().expiresAt * 1000).toISOString()}`,
    );
    await client.close();
    await served;
  });

  it('refuses to start on a sandbox the control plane does not have, naming it on stderr', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`GET /v1/sandboxes/${SBX}`]: () => ({
        status: 404,
        body: { error: 'sandbox_not_found', message: 'no such sandbox' },
      }),
    });
    const [serverSide] = InMemoryTransport.createLinkedPair();
    expect(
      await sbxMain(['mcp', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: fakeExec().factory,
        mcpTransport: serverSide,
      }),
    ).toBe(1);
    expect(io.errs.join('\n')).toContain('no such sandbox');
    expect(io.outs).toEqual([]);
  });

  /** A sandbox token whose (unverified) payload carries a `mode` claim. */
  const modeJwt = (mode: string) => {
    const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b({ alg: 'EdDSA' })}.${b({ sbx: SBX, iat: TOKEN_IAT, exp: TOKEN.expiresAt, mode })}.sig`;
  };
  const ACTIVE: LeaseStatusView = {
    mode: 'lease',
    epochKnown: true,
    state: 'active',
    ageMs: 5_000,
    idleTimeoutS: 0,
  };
  /**
   * A lease sandbox's MCP session: each token mint takes the next of `modes` (the last repeats);
   * with `optIn`, the startup mint comes first and also takes `modes[0]`. A `remint` command forces
   * a mint, as the exec client's retry does. `started()` waits for the first keepalive.
   */
  function leaseSession(
    modes: string[],
    over: {
      keepalive?: () => Promise<void>;
      record?: () => string;
      /** Answers `reset` in place of the default; gets the call's signal. */
      reset?: (signal?: AbortSignal) => Promise<LeaseStatusView>;
      /** Wraps the control plane's fetch (a mint that hangs, say). */
      fetchWrap?: (f: typeof fetch) => typeof fetch;
      /** The keepalive asks the token source for a token, as exec-conn's does (activity: false). */
      keepaliveAsks?: boolean;
      /** Extra fields on each minted token. */
      token?: Record<string, unknown>;
      /** Extra fields on the sandbox record. */
      sandbox?: Record<string, unknown>;
      /** The lease hint's answer (default OK). */
      hint?: () => Promise<void>;
      /** The working directory: a binding there gets the session record. */
      cwd?: string;
      /** The SIGTERM seam: the test calls the handler it is given. */
      onTerminate?: (fn: () => void) => () => void;
      probe?: ProcessProbe;
      /** MOCACTL_SBX_LEASE_HINTS=1: the startup beat. */
      optIn?: boolean;
      /** session-end's bound. */
      sessionEndMs?: number;
      /** Sees each hint's signal. */
      onHint?: (signal?: AbortSignal) => void;
    } = {},
  ) {
    const s0 = setup();
    const { home, io, paths } = s0;
    const env = over.optIn ? { ...s0.env, MOCACTL_SBX_LEASE_HINTS: '1' } : s0.env;
    let minted = 0;
    const startup = over.optIn === true && (over.record?.() ?? 'lease') !== 'per-exec';
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => {
        const n = minted++;
        const k = startup ? Math.max(0, n - 1) : n;
        return {
          status: 200,
          body: { ...TOKEN, ...over.token, token: modeJwt(modes[Math.min(k, modes.length - 1)]!) },
        };
      },
      [`GET /v1/sandboxes/${SBX}`]: () => ({
        status: 200,
        body: sandbox({ mode: over.record?.() ?? 'lease', ...over.sandbox }),
      }),
    });
    const flags: boolean[] = [];
    const ops: string[] = [];
    const processOps: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    let keepalives = 0;
    const keepaliveArgs: unknown[] = [];
    const hints: { h: LeaseHint; deadlineMs?: number }[] = [];
    const conns: ExecConnOptions[] = [];
    const factory: ExecFactory = (o) => (
      conns.push(o),
      {
        exec: async (command) => {
          await o.token({ force: command === 'remint', minValidS: 60, activity: true });
          flags.push(typeof o.keepalive === 'function' ? o.keepalive() : Boolean(o.keepalive));
          return res({ stderr: Buffer.alloc(0) });
        },
        close: () => {},
        leaseControl: async (op, _token, x) => {
          ops.push(op);
          signals.push(x?.signal);
          if (op === 'reset' && over.reset) return over.reset(x?.signal);
          // A reset of the live lease leaves its end pending, as the worker does (spec §5).
          return op === 'reset' ? { ...ACTIVE, state: 'none', pending: RESET_END } : ACTIVE;
        },
        leaseKeepalive: async (s) => {
          keepalives++;
          keepaliveArgs.push(s);
          if (over.keepaliveAsks) await o.token({ force: false, minValidS: 60, activity: false });
          await over.keepalive?.();
        },
        process: (async (op: string) => {
          await o.token({ force: false, minValidS: 60, activity: true });
          processOps.push(op);
          return { result: [], lease: [] };
        }) as never,
        leaseHint: async (h, x) => {
          hints.push({ h, ...(x?.deadlineMs !== undefined ? { deadlineMs: x.deadlineMs } : {}) });
          over.onHint?.(x?.signal);
          await over.hint?.();
        },
      }
    );
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: over.fetchWrap ? over.fetchWrap(cp.fetchImpl) : cp.fetchImpl,
      execFactory: factory,
      mcpTransport: serverSide,
      ...(over.cwd !== undefined ? { cwd: over.cwd } : {}),
      ...(over.onTerminate ? { onTerminate: over.onTerminate } : {}),
      ...(over.probe ? { probe: over.probe } : {}),
      ...(over.sessionEndMs !== undefined ? { mcpSessionEndMs: over.sessionEndMs } : {}),
      monotonicUs: () => 987_654_321n,
    });
    const client = new Client({ name: 't', version: '0' });
    const bash = (command: string) =>
      client.callTool({ name: 'bash', arguments: { command } }) as Promise<{
        content: { text: string }[];
      }>;
    return {
      io,
      paths,
      served,
      client,
      bash,
      flags,
      ops,
      processOps,
      signals,
      keepalives: () => keepalives,
      keepaliveArgs,
      hints,
      conns,
      started: () => until(() => keepalives > 0),
      mints: () => minted,
      mintBodies: () =>
        cp.calls.filter((c) => c.path === `/v1/sandboxes/${SBX}/token`).map((c) => c.body),
      connect: () => client.connect(clientSide),
    };
  }

  it("keepalive follows the token's mode; stops on close", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const m = leaseSession(['lease', 'per-exec', 'lease']);
      await m.connect();
      await m.bash('echo'); // the first mint: lease
      expect(m.keepalives()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(m.keepalives()).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(m.keepalives()).toBe(2);
      await m.bash('remint'); // the owner downgraded: the next mint says per-exec
      await vi.advanceTimersByTimeAsync(90_000);
      expect(m.keepalives()).toBe(2);
      await m.bash('remint'); // and back to lease
      await vi.advanceTimersByTimeAsync(30_000);
      expect(m.keepalives()).toBe(3);
      // Exec.keepalive follows each Exec's token.
      expect(m.flags).toEqual([true, false, true]);
      await m.client.close();
      expect(await m.served).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(m.keepalives()).toBe(3);
      expect(m.io.errs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** This process, as the session record's probe reads it. */
  const SELF = probeOf({ [process.pid]: 'Mon Dec 21 09:00:00 2026' });

  it('opted in, starts its session at startup: a no-activity mint, a keepalive at once, the agent once known (lease hints §3.3)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const m = leaseSession(['lease'], { optIn: true });
      await m.started(); // before any client: the startup mint and its keepalive
      expect(m.mintBodies()).toEqual([{ activity: false }]);
      const session = m.conns[0]!.sessionId!;
      expect(session).toMatch(/^ms_[0-9a-f]{32}$/);
      expect(m.keepaliveArgs).toEqual([{ sessionId: session }]);
      await m.connect(); // clientInfo: { name: 't' }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(m.keepaliveArgs.at(-1)).toEqual({ sessionId: session, agent: 't' });
      await m.bash('echo'); // a command never runs on the no-activity token: one activity mint
      expect(m.mintBodies()).toEqual([{ activity: false }, undefined]);
      expect(m.conns).toHaveLength(1);
      await m.client.close();
      expect(await m.served).toBe(0);
      expect(m.io.errs).toEqual([]);
      const recs = readRecords(m.paths.stateDir, SBX);
      expect(recs.find((r) => r.event === 'keepalive_start')).toMatchObject({
        mcp_session: session,
        from: 'startup',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('not opted in, the session starts at the first call, as before; Execs and keepalives carry it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const m = leaseSession(['lease']);
      await m.connect();
      await m.client.ping();
      expect(m.mintBodies()).toEqual([]);
      await m.bash('echo');
      expect(m.mintBodies()).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(m.keepaliveArgs).toEqual([{ sessionId: m.conns[0]!.sessionId, agent: 't' }]);
      await m.client.close();
      await m.served;
      expect(
        readRecords(m.paths.stateDir, SBX).find((r) => r.event === 'keepalive_start'),
      ).toMatchObject({ from: 'first call' });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the binding's leaseHints opts in too", async () => {
    const root = bound({ extra: { leaseHints: true } });
    const m = leaseSession(['lease'], { cwd: root, probe: SELF });
    await m.started();
    expect(m.mintBodies()).toEqual([{ activity: false }]);
    await m.connect();
    await m.client.close();
    await m.served;
  });

  it('a call during a startup opening that fails waits for it, opens on its own, and starts the session', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let fail!: () => void;
      let reached!: () => void;
      const atMint = new Promise<void>((r) => (reached = r));
      let n = 0;
      const m = leaseSession(['lease'], {
        optIn: true,
        fetchWrap: (f) =>
          (async (input: string | URL, init?: RequestInit) => {
            const mint = init?.method === 'POST' && String(input).endsWith('/token');
            if (mint && n++ === 0) {
              reached();
              return new Promise<Response>(
                (_, reject) => (fail = () => reject(new TypeError('fetch failed'))),
              );
            }
            return f(input, init);
          }) as typeof fetch,
      });
      await m.connect();
      await atMint;
      const call = m.bash('echo');
      await m.client.ping();
      expect(n).toBe(1); // the call waits on the startup opening
      fail();
      expect((await call).content[0]!.text).toBe('out\n');
      expect(n).toBe(2);
      expect(m.keepalives()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(m.keepalives()).toBe(1);
      expect(m.keepaliveArgs[0]).toMatchObject({ sessionId: m.conns[0]!.sessionId });
      await m.client.close();
      await m.served;
      expect(m.io.errs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes a v1 record under .sbx/run; at stdin close removes it, then sends session-end', async () => {
    const root = bound();
    let present: boolean | undefined;
    let f = '';
    const m = leaseSession(['lease'], {
      cwd: root,
      probe: SELF,
      hint: async () => {
        present = existsSync(f);
      },
    });
    await m.connect();
    await m.client.ping();
    await m.bash('echo');
    const session = m.conns[0]!.sessionId!;
    f = join(root, '.sbx', 'run', `${session}.json`);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({
      v: 1,
      session_id: session,
      agent: 't',
      pid: process.pid,
      ppid: process.ppid,
      start_time: 'Mon Dec 21 09:00:00 2026',
      sandbox_id: SBX,
      created_at: expect.any(String),
    });
    expect(m.hints).toEqual([]);
    await m.client.close(); // stdin closed
    expect(await m.served).toBe(0);
    expect(m.hints).toEqual([
      {
        h: {
          sessionId: session,
          kind: 'session-end',
          seq: 987_654_321,
          agent: 't',
          atUnixMs: expect.any(Number),
        },
        deadlineMs: 2_000,
      },
    ]);
    expect(present).toBe(false); // the record went first
    expect(existsSync(f)).toBe(false);
    expect(m.io.errs).toEqual([]);
    expect(readRecords(m.paths.stateDir, SBX).at(-1)).toMatchObject({
      event: 'session_end',
      hint: 'sent',
    });
  });

  it('a probe that cannot read writes no record, said once', async () => {
    const root = bound();
    const m = leaseSession(['lease'], {
      cwd: root,
      probe: { alive: () => true, startTime: () => undefined },
    });
    await m.connect();
    await m.bash('echo');
    await m.client.close();
    await m.served;
    expect(existsSync(join(root, '.sbx', 'run'))).toBe(false);
    expect(m.io.errs).toEqual([
      "sbx mcp: no session record for `sbx hint`: this process's start time is unreadable",
    ]);
  });

  it('sends session-end on SIGTERM, and stops serving', async () => {
    let term: (() => void) | undefined;
    let off = 0;
    const m = leaseSession(['lease'], {
      onTerminate: (fn) => {
        term = fn;
        return () => void off++;
      },
    });
    await m.connect();
    await m.bash('echo');
    term!();
    expect(await m.served).toBe(0);
    expect(m.hints.map((x) => x.h.kind)).toEqual(['session-end']);
    expect(off).toBe(1);
    const recs = readRecords(m.paths.stateDir, SBX);
    expect(recs.at(-1)).toMatchObject({ event: 'session_end', why: 'signal' });
  });

  it.each([
    {
      what: "an older relay's UNIMPLEMENTED is quiet",
      err: () => LeaseControlError.fromStatus(12, 'unknown method LeaseHint'),
      errs: [],
      hint: 'unsupported',
    },
    {
      what: 'another failure is said once',
      err: () => new LeaseControlError('unavailable', 'relay down'),
      errs: ['sbx mcp: session-end hint not sent (unavailable): relay down'],
      hint: 'lost',
    },
  ])('session-end: $what, and shutdown goes on', async ({ err, errs, hint }) => {
    const m = leaseSession(['lease'], {
      hint: async () => {
        throw err();
      },
    });
    await m.connect();
    await m.bash('echo');
    await m.client.close();
    expect(await m.served).toBe(0);
    expect(m.hints).toHaveLength(1);
    expect(m.io.errs).toEqual(errs);
    expect(readRecords(m.paths.stateDir, SBX).at(-1)).toMatchObject({ event: 'session_end', hint });
  });

  it('a per-exec record sends no session-end; its Execs still carry the session', async () => {
    const p = leaseSession(['per-exec'], { record: () => 'per-exec' });
    await p.connect();
    await p.bash('echo');
    await p.client.close();
    await p.served;
    expect(p.mintBodies()).toEqual([undefined]);
    expect(p.hints).toEqual([]);
    expect(p.conns[0]!.sessionId).toMatch(/^ms_/);
  });

  it("session-end's bound lets shutdown go on when it never answers", async () => {
    let signal: AbortSignal | undefined;
    const m = leaseSession(['lease'], {
      sessionEndMs: 0,
      hint: () => new Promise<void>(() => {}),
      onHint: (x) => (signal = x),
    });
    await m.connect();
    await m.bash('echo');
    await m.client.close();
    expect(await m.served).toBe(0);
    expect(signal?.aborted).toBe(true);
    expect(m.io.errs).toEqual(['sbx mcp: session-end hint not sent: no answer in time']);
  });

  it('a failing keepalive is ignored and logged once', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const m = leaseSession(['lease'], {
        keepalive: async () => {
          throw new LeaseControlError('unavailable', 'relay down');
        },
      });
      await m.connect();
      await m.bash('echo');
      await vi.advanceTimersByTimeAsync(90_000);
      expect(m.keepalives()).toBe(3);
      expect(m.io.errs).toEqual([
        'sbx mcp: lease keepalive failed (unavailable): relay down; further failures are not logged',
      ]);
      await m.client.close();
      await m.served;
    } finally {
      vi.useRealTimers();
    }
  });

  it('an idle MCP server on a lease sandbox keeps the lease alive with no-activity mints only', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(TOKEN_IAT * 1000);
    try {
      const m = leaseSession(['lease'], { keepaliveAsks: true });
      await m.connect();
      await m.bash('echo'); // the first mint: an activity mint
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(m.keepalives()).toBe(60);
      const idle = m.mintBodies();
      expect(idle.length).toBeGreaterThan(1); // the 15-minute token ran out and was re-minted
      expect(idle[0]).toBeUndefined();
      expect(idle.slice(1).every((b) => (b as { activity?: boolean })?.activity === false)).toBe(
        true,
      );
      await m.bash('echo'); // a command never runs on a no-activity token
      const all = m.mintBodies();
      expect(all).toHaveLength(idle.length + 1);
      expect(all[all.length - 1]).toBeUndefined();
      await m.client.close();
      await m.served;
    } finally {
      vi.useRealTimers();
    }
  });

  it('the MCP server follows the moved deadline in its expired text and its info', async () => {
    const T2 = sandbox().expiresAt + 7200;
    const gone = new ApiError(
      'control-plane',
      409,
      'sandbox_terminated',
      'sandbox has gone',
      undefined,
      undefined,
      'expired',
    );
    const run = async (sbx: Record<string, unknown>, token: Record<string, unknown>) => {
      const m = leaseSession(['lease'], { token, sandbox: sbx });
      await m.connect();
      return m;
    };
    const m = await run({}, { sandboxExpiresAt: T2 });
    await m.bash('echo'); // the first mint moves the deadline to T2
    const info = (await m.client.callTool({ name: 'sandbox_info', arguments: {} })) as {
      content: { text: string }[];
    };
    const rec = sandbox().expiresAt;
    expect(info.content[0]!.text).toContain(`expires ${new Date(rec * 1000).toISOString()}.`);
    expect(info.content[0]!.text).not.toContain('without use');
    await m.client.close();
    await m.served;

    const w = await run({ idleLifetimeS: 604800 }, {});
    await w.bash('echo');
    const wi = (await w.client.callTool({ name: 'sandbox_info', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(wi.content[0]!.text).toContain(
      `expires ${new Date(rec * 1000).toISOString()}, after 7 d without use.`,
    );
    await w.client.close();
    await w.served;

    // The refusal names the moved deadline.
    const { home, env, io } = setup();
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 200,
        body: { ...TOKEN, sandboxExpiresAt: T2 },
      }),
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox() }),
    });
    const x = fakeExec(() => gone);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: cp.fetchImpl,
      execFactory: x.factory,
      mcpTransport: serverSide,
    });
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    const r = (await client.callTool({ name: 'bash', arguments: { command: 'ls' } })) as {
      content: { text: string }[];
    };
    expect(r.content[0]!.text).toContain(`sandbox expired on ${new Date(T2 * 1000).toISOString()}`);
    await client.close();
    await served;
  });

  it("a lease sandbox gets the lease texts; reset and sandbox_info reach the connection's lease calls", async () => {
    const m = leaseSession(['lease']);
    await m.connect();
    expect(m.client.getInstructions()).toContain(LEASE_RULE);
    expect(m.client.getInstructions()).not.toMatch(/fresh VM/);
    const { tools } = await m.client.listTools();
    expect(tools.find((t) => t.name === 'bash')!.description).toContain(LEASE_RULE);
    const info = (await m.client.callTool({ name: 'sandbox_info', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(info.content[0]!.text).toContain(LEASE_RULE);
    expect(info.content[0]!.text).not.toMatch(/fresh VM/);
    expect(info.content[0]!.text).toMatch(/\nmode: lease\nlease: active\nage: 5s\n/);
    const reset = (await m.client.callTool({ name: 'reset', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(reset.content[0]!.text).toBe(RESET_ENDED_TEXT);
    expect(m.ops).toEqual(['status', 'reset']);
    await m.client.close();
    await m.served;
  });

  it("the reset tool passes its call's cancel signal to the lease calls (M1)", async () => {
    let reached!: () => void;
    const resetting = new Promise<void>((r) => (reached = r));
    const m = leaseSession(['lease'], {
      // Held behind another client's Exec until the call is cancelled.
      reset: (signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new LeaseControlError('cancelled', 'the lease call was cancelled')),
          );
          reached();
        }),
    });
    await m.connect();
    const ac = new AbortController();
    const p = m.client.callTool({ name: 'reset', arguments: {} }, undefined, {
      signal: ac.signal,
    });
    await resetting;
    expect(m.ops).toEqual(['reset']);
    ac.abort();
    await expect(p).rejects.toThrow();
    expect(m.signals.every((x) => x instanceof AbortSignal && x.aborted)).toBe(true);
    // The server's call queue is free again: the next call runs.
    expect((await m.bash('echo')).content[0]!.text).toBe('out\n');
    await m.client.close();
    await m.served;
  });

  it("reset and sandbox_info follow the latest minted token's mode over the start record", async () => {
    // The owner upgraded after the server started: the record it read said per-exec.
    const m = leaseSession(['lease'], { record: () => 'per-exec' });
    await m.connect();
    const reset = async () =>
      (
        (await m.client.callTool({ name: 'reset', arguments: {} })) as {
          content: { text: string }[];
        }
      ).content[0]!.text;
    expect(await reset()).toBe('no lease to reset'); // no token yet: the record decides
    expect(m.ops).toEqual([]);
    await m.bash('echo'); // the first mint carries lease
    expect(await reset()).toBe(RESET_ENDED_TEXT);
    expect(m.ops).toEqual(['reset']);
    const info = (await m.client.callTool({ name: 'sandbox_info', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(info.content[0]!.text).toContain('\nmode: lease\nlease: active\n');
    expect(m.ops).toEqual(['reset', 'status']);
    await m.client.close();
    await m.served;
  });

  it('reset before any mint re-reads the record: upgraded since start, it resets', async () => {
    let record = 'per-exec';
    const m = leaseSession(['lease'], { record: () => record });
    await m.connect(); // the server read per-exec at start
    record = 'lease'; // the owner upgrades; no call has minted a token yet
    const r = (await m.client.callTool({ name: 'reset', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(r.content[0]!.text).toBe(RESET_ENDED_TEXT);
    expect(m.ops).toEqual(['reset']);
    await m.client.close();
    await m.served;
  });

  it('after a mode change, the next file tool call succeeds: the exec client re-mints on stale_mode (P4-R21)', async () => {
    // Review Focus 5, the Exec half: the owner downgrades while the MCP session runs. The held
    // token (900 s) still covers a file tool's 120 s ask, so the next `read` goes out under the old
    // epoch; the worker refuses it stale_mode, and the real exec client re-mints and retries.
    const { home, env, io } = setup();
    const epochJwt = (mode: string, mode_epoch: number) => {
      const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const claims = { sbx: SBX, iat: TOKEN_IAT, exp: TOKEN.expiresAt, mode, mode_epoch };
      return `${b({ alg: 'EdDSA' })}.${b(claims)}.sig`;
    };
    let current = { mode: 'lease', epoch: 1 };
    let mints = 0;
    const cp = fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => (
        mints++,
        { status: 200, body: { ...TOKEN, token: epochJwt(current.mode, current.epoch) } }
      ),
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'lease' }) }),
    });
    type Claims = { mode_epoch: number };
    const epochOf = (bearer: string) =>
      (JSON.parse(Buffer.from(bearer.split('.')[1]!, 'base64url').toString()) as Claims).mode_epoch;
    const relay = await fakeExecRelay((_req, bearer) =>
      epochOf(bearer) < current.epoch
        ? {
            refuse: `stale_mode: workspace_key ${SBX} Exec mode_epoch ${epochOf(bearer)} is below the stored ${current.epoch}`,
          }
        : { stdout: `file at epoch ${current.epoch}\n` },
    );
    try {
      // The real connection, dialed at the fake relay in plain text.
      const factory: ExecFactory = (o) => {
        const c = new SandboxExecConn({ ...o, addr: relay.addr, tls: false, caPem: undefined });
        return {
          exec: c.exec,
          close: c.close,
          leaseControl: c.leaseControl,
          leaseKeepalive: c.leaseKeepalive,
        };
      };
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: factory,
        mcpTransport: serverSide,
      });
      const client = new Client({ name: 't', version: '0' });
      await client.connect(clientSide);
      const read = () =>
        client.callTool({ name: 'read', arguments: { path: 'f' } }) as Promise<{
          content: { text: string }[];
          isError?: boolean;
        }>;
      const before = await read();
      expect(before.isError).toBeFalsy();
      expect(before.content[0]!.text).toBe('file at epoch 1\n');
      current = { mode: 'per-exec', epoch: 2 }; // `mocactl sbx mode per-exec` in another terminal
      const after = await read();
      expect(after.isError).toBeFalsy();
      expect(after.content[0]!.text).toBe('file at epoch 2\n');
      expect(mints).toBe(2); // the first token, then the retry's forced mint
      expect(relay.seen.map((s) => epochOf(s.bearer))).toEqual([1, 1, 2]);
      // Exec.keepalive follows the re-minted per-exec token.
      expect(relay.seen.map((s) => s.req.exec!.keepalive)).toEqual([true, true, false]);
      await client.close();
      expect(await served).toBe(0);
    } finally {
      relay.close();
    }
  });

  it("the tool list follows the minted token's mode: list_changed on a change, the process tools at lease+processes (P5-R27)", async () => {
    const m = leaseSession(['lease', 'lease+processes', 'lease+processes', 'lease']);
    let changed = 0;
    m.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed++;
    });
    await m.connect();
    expect(m.client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    const names = async () => (await m.client.listTools()).tools.map((t) => t.name);
    expect(await names()).not.toContain('process_start'); // the lease record, no token yet
    await m.bash('echo'); // the first mint: lease, as listed
    await m.bash('remint'); // the owner upgraded: lease+processes
    await m.client.ping(); // a notice sent before the ping's answer has been handled
    expect(changed).toBe(1);
    expect(await names()).toEqual(expect.arrayContaining(['process_start', 'process_stop']));
    const bash = (await m.client.listTools()).tools.find((t) => t.name === 'bash')!;
    expect(bash.description).toContain(PROCESS_RULE);
    const r = (await m.client.callTool({ name: 'process_list', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(r.content[0]!.text).toBe('no tracked processes');
    expect(m.processOps).toEqual(['list']);
    await m.bash('remint'); // the same mode again: nothing to tell
    await m.bash('remint'); // a downgrade
    await m.client.ping();
    expect(changed).toBe(2);
    expect(await names()).not.toContain('process_start');
    await m.client.close();
    await m.served;
  });

  it('an upgrade since the held token: the process call re-mints once and goes through (P5-R29)', async () => {
    // The user ran `mocactl sbx mode lease+processes <id>` after the held token was minted.
    const m = leaseSession(['lease', 'lease+processes'], { record: () => 'lease+processes' });
    let changed = 0;
    m.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed++;
    });
    await m.connect();
    expect((await m.client.listTools()).tools.map((t) => t.name)).toContain('process_start');
    const info = (await m.client.callTool({ name: 'sandbox_info', arguments: {} })) as {
      content: { text: string }[];
    };
    expect(info.content[0]!.text).toContain('process_start');
    expect(info.content[0]!.text).not.toContain('no process survives');
    await m.bash('echo'); // the held token: lease, unlike the list: the client is told
    await m.client.ping();
    expect(changed).toBe(1);
    expect(m.mints()).toBe(1);
    const r = (await m.client.callTool({
      name: 'process_start',
      arguments: { command: 'python3 -m http.server' },
    })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).toBeFalsy();
    expect(m.processOps).toEqual(['start']);
    expect(m.mints()).toBe(2); // exactly one re-mint, which says lease+processes
    // The next process call needs no re-mint.
    await m.client.callTool({ name: 'process_list', arguments: {} });
    expect(m.mints()).toBe(2);
    expect(m.processOps).toEqual(['start', 'list']);
    await m.client.close();
    await m.served;
  });

  // PR #814 review: the gate's forced re-mint gets the tool call's AbortSignal, so a cancelled
  // process tool call stops its mint rather than leaving it to run on.
  it("a cancelled process call aborts the gate's forced re-mint", async () => {
    let tokenPosts = 0;
    let mintSignal: AbortSignal | undefined;
    let markReached!: () => void;
    const reached = new Promise<void>((r) => (markReached = r));
    let markAborted!: () => void;
    const aborted = new Promise<void>((r) => (markAborted = r));
    const m = leaseSession(['lease', 'lease+processes'], {
      record: () => 'lease+processes',
      fetchWrap: (f) =>
        (async (input: string | URL, init?: RequestInit) => {
          const isMint = init?.method === 'POST' && String(input).endsWith('/token');
          if (!isMint || ++tokenPosts === 1) return f(input, init);
          // The re-mint hangs until its request is aborted.
          mintSignal = init?.signal ?? undefined;
          markReached();
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                reject(init.signal!.reason);
                markAborted();
              },
              { once: true },
            );
          });
        }) as typeof fetch,
    });
    await m.connect();
    await m.bash('echo'); // the held token: lease
    const ac = new AbortController();
    const call = m.client.callTool({ name: 'process_list', arguments: {} }, undefined, {
      signal: ac.signal,
    });
    await reached;
    expect(mintSignal).toBeDefined();
    ac.abort();
    await expect(call).rejects.toThrow();
    await aborted;
    expect(mintSignal!.aborted).toBe(true);
    expect(m.processOps).toEqual([]);
    await m.client.close();
    await m.served;
  });

  it('a record still below lease+processes: the §7 refusal naming the sandbox, after one re-mint, sending nothing', async () => {
    const REFUSAL = `processes not enabled for this sandbox; ask the user to run: mocactl sbx mode lease+processes ${SBX}`;
    const m = leaseSession(['lease'], { record: () => 'lease' });
    await m.connect();
    await m.bash('echo'); // the held token
    expect(m.mints()).toBe(1);
    const r = (await m.client.callTool({
      name: 'process_start',
      arguments: { command: 'python3 -m http.server' },
    })) as { content: { text: string }[]; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe(REFUSAL);
    expect(m.mints()).toBe(2); // one re-mint per refused call, no more
    expect(m.processOps).toEqual([]);
    await m.client.close();
    await m.served;
    // No token held yet: the call's own first mint is the fresh one, and is not repeated.
    const first = leaseSession(['lease'], { record: () => 'lease' });
    await first.connect();
    const r2 = (await first.client.callTool({ name: 'process_list', arguments: {} })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r2.content[0]!.text).toBe(REFUSAL);
    expect(first.mints()).toBe(1);
    expect(first.processOps).toEqual([]);
    await first.client.close();
    await first.served;
  });

  it('jwtMode reads the mode claim; anything else is per-exec', () => {
    expect(jwtMode(modeJwt('lease+processes'))).toBe('lease+processes');
    expect(jwtMode(modeJwt('bogus'))).toBe('per-exec');
    expect(jwtMode(TOKEN.token)).toBe('per-exec');
    expect(jwtMode('not-a-jwt')).toBe('per-exec');
  });

  it('stops serving when the signal aborts', async () => {
    const { home, env, io } = setup();
    const ac = new AbortController();
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
      home,
      fetchImpl: cpWithSandbox().fetchImpl,
      execFactory: fakeExec().factory,
      mcpTransport: serverSide,
      signal: ac.signal,
    });
    const client = new Client({ name: 't', version: '0' });
    await client.connect(clientSide);
    ac.abort();
    expect(await served).toBe(0);
  });
});

describe('the flight recorder', () => {
  it('appends JSON lines, skipping a torn line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-rec-'));
    recordCall(dir, SBX, { tool: 'ls', ms: 3 });
    writeFileSync(join(dir, 'sbx', `${SBX}.log`), '{"to\n', { flag: 'a' }); // a torn line
    recordCall(dir, SBX, { tool: 'read', ms: 4 });
    expect(readRecords(dir, SBX)).toEqual([
      { tool: 'ls', ms: 3 },
      { tool: 'read', ms: 4 },
    ]);
    expect(readRecords(dir, 'sbx-none')).toEqual([]);
  });

  it('refuses an id that is not a sandbox id, so no path can be named', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mocactl-rec-'));
    expect(() => recordCall(dir, '../x', { tool: 'ls' })).toThrow(/not a sandbox id/);
    expect(() => readRecords(dir, '../x')).toThrow(/not a sandbox id/);
  });
});

describe("a bound sandbox's control plane (R5j)", () => {
  const MCP_URL = 'https://sbx-bound.example.invalid';
  const repoBoundTo = (controlPlaneUrl: string) => {
    const repo = mkdtempSync(join(tmpdir(), 'mocactl-sbx-repo-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.sbx'));
    writeFileSync(
      join(repo, '.sbx', 'sandbox.json'),
      JSON.stringify({ id: SBX, controlPlaneUrl, template: 'node22' }),
    );
    return repo;
  };
  /** Records which host each request went to. */
  const hosts = () => {
    const seen: string[] = [];
    const inner = mint().fetchImpl;
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      seen.push(new URL(String(input)).origin);
      return inner(input, init);
    }) as typeof fetch;
    return { seen, fetchImpl };
  };

  it("uses the binding's controlPlaneUrl when neither the flag nor MOCACTL_SBX_URL gives one", async () => {
    const { home, paths, io } = setup({ loggedIn: false });
    saveConfig(paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ }); // remembered: another one
    saveAuth(sbxPaths(paths), { ...LOGIN, controlPlaneUrl: MCP_URL });
    const h = hosts();
    const code = await sbxMain(['run', '--', 'ls'], { HOME: home }, io, {
      home,
      fetchImpl: h.fetchImpl,
      execFactory: fakeExec().factory,
      cwd: repoBoundTo(MCP_URL),
    });
    expect(code).toBe(0);
    expect(h.seen).toEqual([MCP_URL]);
  });

  it("with no login for the binding's control plane, says how to log in to that one (exit 3)", async () => {
    const { home, io } = setup(); // logged in to URL_, not MCP_URL
    const h = hosts();
    expect(
      await sbxMain(['mcp'], { HOME: home }, io, {
        home,
        fetchImpl: h.fetchImpl,
        cwd: repoBoundTo(MCP_URL),
      }),
    ).toBe(3);
    expect(io.errs.join('\n')).toContain(`mocactl sbx login --control-plane-url '${MCP_URL}'`);
    expect(io.errs.join('\n')).toContain(`at ${MCP_URL} (from .sbx/sandbox.json)`);
    expect(h.seen).toEqual([]);
  });

  it('warns when the binding names another control plane than the one logged in to', async () => {
    const { home, paths, io } = setup();
    saveConfig(paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ });
    const h = hosts();
    expect(
      await sbxMain(['mcp'], { HOME: home }, io, {
        home,
        fetchImpl: h.fetchImpl,
        cwd: repoBoundTo(MCP_URL),
      }),
    ).toBe(3);
    expect(io.errs.join('\n')).toContain(
      `that is not the control plane you logged in to (${URL_}): log in there only if you trust it`,
    );
    expect(io.errs.join('\n')).toContain(
      'or run `mocactl sbx up` to bind this repository to a sandbox there',
    );
  });

  it('ignores a binding URL with a control character or a space, and never prints the escape', async () => {
    const { home, paths, io } = setup();
    saveConfig(paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ });
    for (const bad of [
      'https://x.example.invalid/\u001b]52;c;aGk=\u0007',
      'https://a b.example.invalid',
    ]) {
      const h = hosts();
      await sbxMain(['run', '--', 'ls'], { HOME: home }, io, {
        home,
        fetchImpl: h.fetchImpl,
        execFactory: fakeExec().factory,
        cwd: repoBoundTo(bad),
      });
      expect(h.seen).toEqual([URL_]); // the remembered one, not the bad binding
    }
    expect(io.errs.join('\n')).not.toContain('\u001b');
  });

  it('prints a bad bound id without its terminal escapes', async () => {
    const { home, env, io } = setup();
    const repo = mkdtempSync(join(tmpdir(), 'mocactl-sbx-repo-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.sbx'));
    writeFileSync(join(repo, '.sbx', 'sandbox.json'), JSON.stringify({ id: 'sbx-\u001b[2Jx' }));
    expect(await sbxMain(['run', '--', 'ls'], env, io, { home, cwd: repo })).toBe(2);
    expect(io.errs.join('\n')).toContain("'sbx-x' is not a sandbox id");
    expect(io.errs.join('\n')).not.toContain('\u001b');
  });

  it('a flag or MOCACTL_SBX_URL still wins over the binding', async () => {
    const { home, env, io } = setup();
    const h = hosts();
    await sbxMain(['run', '--', 'ls'], env, io, {
      home,
      fetchImpl: h.fetchImpl,
      execFactory: fakeExec().factory,
      cwd: repoBoundTo(MCP_URL),
    });
    expect(h.seen).toEqual([URL_]);
  });

  it('an explicit --sandbox id does not take the binding URL', async () => {
    const { home, paths, io } = setup();
    saveConfig(paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ });
    const h = hosts();
    await sbxMain(['run', '--sandbox', SBX, '--', 'ls'], { HOME: home }, io, {
      home,
      fetchImpl: h.fetchImpl,
      execFactory: fakeExec().factory,
      cwd: repoBoundTo(MCP_URL),
    });
    expect(h.seen).toEqual([URL_]);
  });
});

describe('the flight recorder, format 2 (TRAJECTORY-JOINER §9)', () => {
  const cpWithSandbox = () =>
    fakeCp({
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox() }),
    });
  /** The real connection, dialed at a fake relay in plain text. */
  const realFactory =
    (addr: string): ExecFactory =>
    (o) => {
      const c = new SandboxExecConn({ ...o, addr, tls: false, caPem: undefined });
      return {
        exec: c.exec,
        close: c.close,
        leaseControl: c.leaseControl,
        leaseKeepalive: c.leaseKeepalive,
      };
    };

  it('`sbx run` writes an exec line per attempt, joined to the relay by req_id and call id', async () => {
    const { home, env, io, paths } = setup();
    const relay = await fakeExecRelay(() => ({ stdout: 'SECRET-OUTPUT\n', exitCode: 3 }));
    try {
      const code = await sbxMain(
        ['run', '--sandbox', SBX, '--', 'echo', 'SECRET-CMD'],
        { ...env, MOCACTL_SBX_RUN_ID: 'rep-7' },
        io,
        { home, fetchImpl: mint().fetchImpl, execFactory: realFactory(relay.addr) },
      );
      expect(code).toBe(3);
    } finally {
      relay.close();
    }
    const recs = readRecords(paths.stateDir, SBX);
    expect(recs).toHaveLength(1);
    const [line] = recs;
    expect(line).toMatchObject({
      v: 2,
      event: 'exec',
      sbx: SBX,
      command: 'sbx run',
      req_id: relay.seen[0]!.req.exec!.reqId,
      exit: 3,
      outcome: 'ok',
      // 'SECRET-OUTPUT\n': its byte count, never its bytes.
      out_bytes: 14,
      err_bytes: 0,
      grpc_status: null,
      wire_code: null,
      run: 'rep-7',
    });
    expect(line!.start).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(relay.seen[0]!.callId).toBe(`${String(line!.invocation)}:1`);
    const raw = readFileSync(join(paths.stateDir, 'sbx', `${SBX}.log`), 'utf8');
    expect(raw).not.toContain('SECRET-CMD');
    expect(raw).not.toContain('SECRET-OUTPUT');
    expect(raw).not.toContain(TOKEN.token);
  });

  it("shares --record's invocation id, so both records of one command join", async () => {
    const { home, env, io, paths } = setup();
    const relay = await fakeExecRelay(() => ({ stdout: 'x\n' }));
    const rec = join(mkdtempSync(join(tmpdir(), 'rec-')), 'calls.ndjson');
    try {
      await sbxMain(['run', '--sandbox', SBX, '--record', rec, '--', 'true'], env, io, {
        home,
        fetchImpl: mint().fetchImpl,
        execFactory: realFactory(relay.addr),
      });
    } finally {
      relay.close();
    }
    const httpLines = readFileSync(rec, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const [exec] = readRecords(paths.stateDir, SBX);
    expect(exec!.invocation).toBe(httpLines[0].invocation);
  });

  it('ignores a MOCACTL_SBX_RUN_ID that is not an id, saying so once', async () => {
    const { home, env, io, paths } = setup();
    const relay = await fakeExecRelay(() => ({ stdout: 'x\n' }));
    try {
      const code = await sbxMain(
        ['run', '--sandbox', SBX, '--', 'true'],
        { ...env, MOCACTL_SBX_RUN_ID: 'not an id' },
        io,
        { home, fetchImpl: mint().fetchImpl, execFactory: realFactory(relay.addr) },
      );
      expect(code).toBe(0);
    } finally {
      relay.close();
    }
    expect(io.errs.join('')).toMatch(/MOCACTL_SBX_RUN_ID is not an id/);
    expect(readRecords(paths.stateDir, SBX)[0]!.run).toBeNull();
  });

  it('`sbx mcp` lists each Exec on its call line, and sends the call id the line names', async () => {
    const { home, env, io, paths } = setup();
    const cp = cpWithSandbox();
    const relay = await fakeExecRelay(() => ({ stdout: 'hi\n' }));
    try {
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      const served = sbxMain(['mcp', '--sandbox', SBX], env, io, {
        home,
        fetchImpl: cp.fetchImpl,
        execFactory: realFactory(relay.addr),
        mcpTransport: serverSide,
      });
      const client = new Client({ name: 'opencode', version: '1.2.3' });
      await client.connect(clientSide);
      await client.callTool({ name: 'bash', arguments: { command: 'echo hi' } });
      await client.close();
      expect(await served).toBe(0);
    } finally {
      relay.close();
    }
    const recs = readRecords(paths.stateDir, SBX);
    const call = recs.find((r) => r.event === 'call')!;
    const exec = call.exec as { req_id: number; outcome: string; exit: number }[];
    expect(exec).toHaveLength(1);
    expect(exec[0]).toMatchObject({
      req_id: relay.seen[0]!.req.exec!.reqId,
      exit: 0,
      outcome: 'ok',
    });
    expect(relay.seen[0]!.callId).toBe(`${String(call.mcp_session)}:1`);
    expect(recs.find((r) => r.event === 'session')!.client).toEqual({
      name: 'opencode',
      version: '1.2.3',
    });
    // The server's own Execs are on its call lines only: no separate exec lines.
    expect(recs.filter((r) => r.event === 'exec')).toEqual([]);
  });
});

describe('host_unavailable in words (host failover §6.4, §6.5)', () => {
  const at = 1_800_000_600; // 2027-01-15T08:10:00Z
  const AT = new Date(at * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const before = (at - 60) * 1000;
  const after = (at + 60) * 1000;
  const lost = (d: { until?: number; stuck?: string; draining?: boolean }) =>
    new ApiError(
      'control-plane',
      503,
      'host_unavailable',
      'server words',
      5,
      undefined,
      'host_unavailable',
      d,
    );

  it('a drain: the move is due by until, and overdue past it or once the server says drain_overdue', () => {
    expect(hostUnavailableText(lost({ draining: true, until: at }), before)).toBe(
      `the sandbox's host is being drained for maintenance; it moves to another host by ${AT}`,
    );
    expect(hostUnavailableText(lost({ draining: true, until: at }), after)).toBe(
      `the sandbox's host is being drained for maintenance; its move, due at ${AT}, is overdue`,
    );
    // The server's clock said overdue first: its word wins over ours.
    expect(
      hostUnavailableText(lost({ draining: true, until: at, stuck: 'drain_overdue' }), before),
    ).toBe(
      `the sandbox's host is being drained for maintenance; its move, due at ${AT}, is overdue`,
    );
    // Never "another host is due to take it over": that is the crash takeover's promise.
    expect(hostUnavailableText(lost({ draining: true, until: at }), before)).not.toContain(
      'take it over',
    );
  });

  it('a crash takeover keeps its wording; a stuck one says why through the moved map', () => {
    expect(hostUnavailableText(lost({ until: at }), before)).toBe(
      `the sandbox's host is unavailable; another host is due to take it over at ${AT}`,
    );
    expect(hostUnavailableText(lost({ until: at }), after)).toBe(
      `the sandbox's host is unavailable; its takeover by another host, due at ${AT}, is overdue`,
    );
    expect(hostUnavailableText(lost({ stuck: 'incomplete' }), before)).toBe(
      `the sandbox's host is unavailable, and no other host can take it over yet: ${STUCK.incomplete}`,
    );
    expect(STUCK.incomplete).toBe("a host's fence report is incomplete");
    expect(hostUnavailableText(lost({ stuck: 'drain_overdue' }), before)).toBe(
      `the sandbox's host is unavailable, and no other host can take it over yet: ${STUCK.drain_overdue}`,
    );
    expect(hostUnavailableText(lost({}), before)).toBe("the sandbox's host is unavailable");
  });

  it('a build reads the same, from its readiness fields, about its host', () => {
    expect(takeoverText({ until: at, draining: true }, before, 'its host')).toBe(
      `its host is being drained for maintenance; it moves to another host by ${AT}`,
    );
    // A reason this mocactl does not know is named as sent.
    expect(takeoverText({ stuck: 'some_new_reason' }, before, 'its host')).toBe(
      `its host is unavailable, and no other host can take it over yet: some_new_reason`,
    );
  });

  it('words every drain hold, for the operator view', () => {
    for (const k of [
      'failover_off',
      'worker_tokens_off',
      'static_worker',
      'relay_unchecked',
      'drain_failed',
      'not_shared',
      'agent_too_old',
      'shared_root_not_ok',
      'no_failover_target',
      'target_shared_root_not_ok',
      'worker_shared',
      'no_common_target',
    ])
      expect(DRAIN_HOLD[k], k).toMatch(/^[a-z].{10,}/);
    expect(DRAIN_HOLD.no_failover_target).toBe(STUCK.no_failover_target);
    expect(DRAIN_HOLD.target_shared_root_not_ok).toBe(STUCK.target_shared_root_not_ok);
  });
});
