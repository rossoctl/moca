import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { LeaseControlError, type ExecConnOptions, type LeaseHint } from '@moca/sandbox-client';
import { afterEach, describe, expect, it } from 'vitest';
import { sbxMain } from '../src/sbx/cli.js';
import type { ExecFactory } from '../src/sbx/exec.js';
import {
  ANCESTRY_MAX_DEPTH,
  agentName,
  hintSessions,
  makeProcOf,
  nearestAgent,
  type ProcInfo,
  type ProcOf,
  liveSessions,
  makeProbe,
  publishSession,
  type HintSessionRecord,
  type ProcessProbe,
} from '../src/sbx/hint.js';
import { sbxDirProblem } from '../src/sbx/state.js';
import { readRecords } from '../src/sbx/recorder.js';
import {
  NO_LEASE,
  OTHER,
  SBX,
  TOKEN,
  URL_,
  bound,
  cleanupTmp,
  fakeCp,
  git,
  probeOf,
  sandbox,
  setup,
  tmp,
  type Handler,
} from './helpers/sbx.js';

afterEach(cleanupTmp);

const S1 = `ms_${'1'.repeat(32)}`;
const S2 = `ms_${'2'.repeat(32)}`;
const HINT_TOKEN = { ...TOKEN, token: 'hint.jwt', scope: ['lease-hint'] };

const rec = (sessionId: string, over: Partial<HintSessionRecord> = {}): HintSessionRecord => ({
  sessionId,
  pid: 4242,
  ppid: 4000,
  startTime: 'Mon Dec 21 09:00:00 2026',
  sandboxId: SBX,
  createdAt: '2026-12-21T09:00:00.000Z',
  ...over,
});

const RUNNING = probeOf({ 4242: 'Mon Dec 21 09:00:00 2026', 4343: 'Mon Dec 21 09:05:00 2026' });

/** A connection that records each hint and the token it went under, answering `answer`'s error or OK. */
function fakeConn(answer: () => Error | undefined = () => undefined) {
  const hints: LeaseHint[] = [];
  const opened: ExecConnOptions[] = [];
  const tokens: string[] = [];
  let closed = 0;
  const factory: ExecFactory = (o) => {
    opened.push(o);
    return {
      exec: async () => {
        throw new Error('a hint runs no Exec');
      },
      close: () => void closed++,
      ...NO_LEASE,
      leaseHint: async (h) => {
        tokens.push((await o.token({ force: false, minValidS: 60, activity: false })).token);
        hints.push(h);
        const e = answer();
        if (e) throw e;
      },
    };
  };
  return { factory, hints, opened, tokens, closed: () => closed };
}

function world(
  o: {
    records?: HintSessionRecord[];
    probe?: ProcessProbe;
    /** Each process's current parent (default: each record's `ppid`). */
    procOf?: ProcOf;
    mint?: Handler;
    answer?: () => Error | undefined;
    loggedIn?: boolean;
    /** Wraps the control plane's fetch (one that hangs, say). */
    fetchWrap?: (f: typeof fetch) => typeof fetch;
    /** The budget: aborted by the test (default: none ends). */
    budget?: AbortSignal;
  } = {},
) {
  const s = setup({ loggedIn: o.loggedIn !== false });
  const root = bound({ records: o.records ?? [] });
  const cp = fakeCp({
    [`POST /v1/sandboxes/${SBX}/token`]: o.mint ?? (() => ({ status: 200, body: HINT_TOKEN })),
    [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ mode: 'lease' }) }),
  });
  const conn = fakeConn(o.answer);
  // Each read of the clock is a millisecond on: the first is the command's start.
  let clock = 1_800_000_000_500;
  const budget = o.budget ?? new AbortController().signal;
  let pending = 0;
  const deps = {
    home: s.home,
    cwd: root,
    fetchImpl: o.fetchWrap ? o.fetchWrap(cp.fetchImpl) : cp.fetchImpl,
    execFactory: conn.factory,
    probe: o.probe ?? RUNNING,
    procOf:
      o.procOf ??
      ((pid: number) => {
        const r = o.records?.find((x) => x.pid === pid);
        return r && { ppid: r.ppid, comm: 'mocactl' };
      }),
    monotonicUs: () => 123_456_789_000n,
    now: () => clock++,
    hintBudget: () => budget,
    leftPending: () => void pending++,
  };
  const mints = () => cp.calls.filter((c) => c.path === `/v1/sandboxes/${SBX}/token`);
  const run = (args: string[]) => sbxMain(args, s.env, s.io, deps);
  const hintLines = () =>
    readRecords(s.paths.stateDir, SBX).filter((r) => r.event === 'hint') as Record<
      string,
      unknown
    >[];
  return { ...s, root, cp, conn, deps, run, mints, hintLines, pending: () => pending };
}

describe('mocactl sbx hint (lease hints spec §3.3)', () => {
  it("names the one live MCP server's session, on a hint-only token minted for it", async () => {
    const w = world({ records: [rec(S1, { agent: 'claude-code' })] });
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(w.io.errs).toEqual([]);
    // Its own mint, scope lease-hint and never activity; the Exec token source is not asked.
    expect(w.mints().map((c) => c.body)).toEqual([{ scope: ['lease-hint'], activity: false }]);
    expect(w.conn.hints).toEqual([
      {
        sessionId: S1,
        kind: 'turn-end',
        seq: 123_456_789_000,
        agent: 'claude-code',
        // Stamped as the command starts, beside seq.
        atUnixMs: 1_800_000_000_500,
      },
    ]);
    expect(w.conn.tokens).toEqual(['hint.jwt']);
    expect(w.conn.opened[0]).toMatchObject({
      addr: TOKEN.execEndpoint,
      sandboxId: TOKEN.wrk,
      workspaceKey: TOKEN.wsk,
    });
    expect(w.conn.closed()).toBe(1);
    expect(w.hintLines()).toMatchObject([
      {
        v: 2,
        event: 'hint',
        sbx: SBX,
        kind: 'turn-end',
        session: S1,
        seq: 123_456_789_000,
        at_unix_ms: 1_800_000_000_500,
        outcome: 'sent',
        mint_ms: expect.any(Number),
        call_ms: expect.any(Number),
      },
    ]);
  });

  it('--session names one of two live sessions', async () => {
    const w = world({
      records: [rec(S1), rec(S2, { pid: 4343, startTime: 'Mon Dec 21 09:05:00 2026' })],
    });
    expect(await w.run(['hint', 'turn-start', '--session', S2])).toBe(0);
    expect(w.conn.hints).toMatchObject([{ sessionId: S2, kind: 'turn-start' }]);
  });

  it("sends with a hook's seq, at_ms, agent and conversation", async () => {
    const w = world({ records: [rec(S1, { agent: 'claude' })] });
    const handed = ['--seq', '42', '--at-ms', '1700000000000', '--agent', 'claude-code'];
    expect(await w.run(['hint', 'turn-end', ...handed, '--conversation', 'c-1'])).toBe(0);
    expect(w.conn.hints).toEqual([
      {
        sessionId: S1,
        kind: 'turn-end',
        seq: 42,
        agent: 'claude-code',
        atUnixMs: 1_700_000_000_000,
        conversationId: 'c-1',
      },
    ]);
  });

  it("of two live sessions, names its agent's; none with no match or several", async () => {
    const two = [
      rec(S1),
      rec(S2, { pid: 4343, ppid: 5000, startTime: 'Mon Dec 21 09:05:00 2026' }),
    ];
    const w = world({ records: two });
    const hookRun = ['hint', 'turn-end', '--agent-pid', '5000', '--hook-event'];
    expect(await w.run([...hookRun, 'Interrupt'])).toBe(0);
    expect(w.conn.hints).toMatchObject([{ sessionId: S2 }]);
    expect(w.hintLines().at(-1)).toMatchObject({
      via: 'hook',
      hook_event: 'Interrupt',
      outcome: 'sent',
    });
    // A name that is not one word is left out of the line.
    expect(await w.run([...hookRun, 'Stop\nx'])).toBe(0);
    expect(w.hintLines().at(-1)).not.toHaveProperty('hook_event');
    expect(await w.run(['hint', 'turn-end', '--session', S2, '--hook-event', 'Stop'])).toBe(0);
    expect(w.hintLines().at(-1)).not.toHaveProperty('hook_event');
    w.io.errs.length = 0;
    const both = world({ records: [rec(S1), { ...two[1]!, ppid: 4000 }] });
    expect(
      await both.run(['hint', 'turn-end', '--agent-pid', '4000', '--hook-event', 'Stop']),
    ).toBe(0);
    expect(both.io.errs).toEqual([
      expect.stringMatching(/process 4000 has 2 live `sbx mcp` here$/),
    ]);
  });

  it("a hook's hint never reaches the one live session of another agent", async () => {
    const w = world({ records: [rec(S1)] });
    const cases: [string, RegExp][] = [
      ['900', /process 900 has no live `sbx mcp` here$/],
      ['0', /the hook found no agent process$/],
    ];
    for (const [pid, why] of cases) {
      w.io.errs.length = 0;
      expect(await w.run(['hint', 'turn-end', '--agent-pid', pid, '--hook-event', 'Stop'])).toBe(0);
      expect(w.io.errs).toEqual([expect.stringMatching(why)]);
      expect(w.hintLines().at(-1)).toMatchObject({ via: 'hook', outcome: 'skipped' });
    }
    expect(w.conn.hints).toEqual([]);
  });

  it("--agent-pid, from a sender outside the agent, names the session of that process's sbx mcp", async () => {
    const w = world({
      records: [rec(S1), rec(S2, { pid: 4343, ppid: 5000, startTime: 'Mon Dec 21 09:05:00 2026' })],
    });
    expect(await w.run(['hint', 'turn-start', '--agent-pid', '5000'])).toBe(0);
    expect(w.conn.hints).toMatchObject([{ sessionId: S2, kind: 'turn-start' }]);
    // Not the hook's: doctor's last hook hint does not count it.
    expect(w.hintLines().at(-1)).toMatchObject({ session: S2, outcome: 'sent', via: 'agent-pid' });
    const one = world({ records: [rec(S1)] });
    expect(await one.run(['hint', 'turn-end', '--agent-pid', '900'])).toBe(0);
    expect(one.io.errs).toEqual([
      'sbx hint: turn-end not sent: process 900 has no live `sbx mcp` here',
    ]);
    expect(one.hintLines().at(-1)).toMatchObject({ via: 'agent-pid', outcome: 'skipped' });
    expect(one.conn.hints).toEqual([]);
  });

  it('--agent-pid matches nothing once its sbx mcp has another parent (its agent gone)', async () => {
    const w = world({ records: [rec(S1)], procOf: () => ({ ppid: 1, comm: 'mocactl' }) });
    expect(await w.run(['hint', 'turn-end', '--agent-pid', '4000'])).toBe(0);
    expect(w.io.errs).toEqual([expect.stringMatching(/process 4000 has no live `sbx mcp` here$/)]);
    expect(w.conn.hints).toEqual([]);
    // doctor names the current parent beside the recorded one, so the miss is explained.
    w.io.outs.length = 0;
    await w.run(['doctor', '--sandbox', SBX, '--json']);
    const d = JSON.parse(w.io.outs.join('')) as { checks: { name: string; detail: string }[] };
    expect(d.checks.find((c) => c.name === 'hint sessions')!.detail).toContain(
      `${S1} (parent 4000, now 1)`,
    );
  });

  const nothing: [string, Partial<Parameters<typeof world>[0]>, string[], RegExp][] = [
    ['no record', {}, [], /no live `sbx mcp` here$/],
    [
      'two live records',
      { records: [rec(S1), rec(S2, { pid: 4343, startTime: 'Mon Dec 21 09:05:00 2026' })] },
      [],
      /2 live `sbx mcp` sessions here; name one with --session or --agent-pid$/,
    ],
    [
      'a reused pid (another start time)',
      { records: [rec(S1, { startTime: 'Sun Dec 20 08:00:00 2026' })] },
      [],
      /no live `sbx mcp` here$/,
    ],
    [
      'a --session that is not live',
      { records: [rec(S1)] },
      ['--session', S2],
      new RegExp(`no live \`sbx mcp\` has session ${S2}$`),
    ],
  ];
  for (const [what, o, args, why] of nothing) {
    it(`sends nothing, and exits 0, for ${what}`, async () => {
      const w = world(o);
      expect(await w.run(['hint', 'turn-end', ...args])).toBe(0);
      expect(w.io.errs).toHaveLength(1);
      expect(w.io.errs[0]).toMatch(/^sbx hint: turn-end not sent: /);
      expect(w.io.errs[0]).toMatch(why);
      // Decided locally: no request at all.
      expect(w.cp.calls).toEqual([]);
      expect(w.conn.hints).toEqual([]);
      expect(w.hintLines()).toMatchObject([
        { kind: 'turn-end', session: null, outcome: 'skipped', live: expect.any(Number) },
      ]);
    });
  }

  it("skips a dead process's record and never removes it (another PID namespace reads as gone)", async () => {
    const w = world({ records: [rec(S1, { pid: 9999 }), rec(S2)] });
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(existsSync(join(w.root, '.sbx', 'run', `${S1}.json`))).toBe(true);
    expect(w.conn.hints).toMatchObject([{ sessionId: S2 }]);
  });

  it('probes only running processes of this sandbox', () => {
    const probed: number[] = [];
    const root = bound({
      records: [rec(S1, { pid: 9999 }), rec(S2, { pid: 4343, sandboxId: OTHER })],
    });
    const probe: ProcessProbe = {
      alive: (pid) => pid !== 9999,
      startTime: (pid) => (probed.push(pid), undefined),
    };
    expect(hintSessions(root, SBX, probe)).toEqual({ live: [], stale: 1 });
    expect(probed).toEqual([]);
  });

  const lost: [string, Partial<Parameters<typeof world>[0]>, RegExp, number][] = [
    [
      "the relay's UNIMPLEMENTED (an older relay)",
      { answer: () => LeaseControlError.fromStatus(12, 'unknown method LeaseHint') },
      /not sent: the relay does not take lease hints yet \(it predates them\)$/,
      1,
    ],
    [
      'a refused mint (a deleted sandbox)',
      {
        mint: () => ({
          status: 409,
          body: { error: 'sandbox_terminated', message: 'sandbox has gone' },
        }),
      },
      /not sent: .*sandbox has gone/,
      0,
    ],
    [
      'an unreachable control plane',
      { mint: () => new TypeError('fetch failed') },
      /not sent: /,
      0,
    ],
    [
      'a 401 on the mint (not refreshed and retried)',
      { mint: () => ({ status: 401, body: { error: 'token_expired', message: 'token expired' } }) },
      /not sent: .*login has expired/,
      0,
    ],
  ];
  for (const [what, o, why, sent] of lost) {
    it(`a lost hint, ${what}: said once, recorded, never retried, exit 0`, async () => {
      const w = world({ records: [rec(S1)], ...o });
      expect(await w.run(['hint', 'turn-end'])).toBe(0);
      expect(w.io.errs).toHaveLength(1);
      expect(w.io.errs[0]).toMatch(/^sbx hint: turn-end not sent/);
      expect(w.io.errs[0]).toMatch(why);
      // One mint, one hint at most: no re-mint, no retry, no login refresh.
      expect(w.mints()).toHaveLength(1);
      expect(w.cp.calls.filter((c) => c.path.startsWith('/v1/auth'))).toEqual([]);
      expect(w.conn.hints).toHaveLength(sent);
      expect(w.hintLines()).toMatchObject([{ kind: 'turn-end', session: S1, outcome: 'lost' }]);
    });
  }

  it('the budget ends a mint that hangs: lost, exit 0, told to exit at once', async () => {
    const ac = new AbortController();
    let reached!: () => void;
    const atMint = new Promise<void>((r) => (reached = r));
    const w = world({
      records: [rec(S1)],
      budget: ac.signal,
      fetchWrap: (f) =>
        (async (input: string | URL, init?: RequestInit) => {
          if (!String(input).endsWith('/token')) return f(input, init);
          reached();
          return new Promise<Response>(() => {}); // never answers, even when aborted
        }) as typeof fetch,
    });
    const code = w.run(['hint', 'turn-end']);
    await atMint;
    ac.abort();
    expect(await code).toBe(0);
    expect(w.io.errs).toEqual(['sbx hint: turn-end not sent: no answer within 5 s']);
    expect(w.conn.hints).toEqual([]);
    expect(w.pending()).toBe(1);
    expect(w.hintLines()).toMatchObject([{ session: S1, outcome: 'lost' }]);
  });

  it('the budget ends a hint call that hangs', async () => {
    const ac = new AbortController();
    const w = world({ records: [rec(S1)], budget: ac.signal });
    const hang = w.conn.factory;
    w.deps.execFactory = (o) => ({
      ...hang(o),
      leaseHint: () => (ac.abort(), new Promise<void>(() => {})),
    });
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(w.io.errs).toEqual(['sbx hint: turn-end not sent: no answer within 5 s']);
    expect(w.mints()).toHaveLength(1);
  });

  it('not logged in: exit 0, the login line only, nothing minted', async () => {
    const w = world({ records: [rec(S1)], loggedIn: false });
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(w.io.errs).toHaveLength(1);
    expect(w.io.errs[0]).toMatch(/not logged in/);
    expect(w.mints()).toEqual([]);
    expect(w.hintLines()).toMatchObject([{ session: S1, outcome: 'lost' }]);
  });

  it('exits 0 on every usage error, with one stderr line, sending nothing', async () => {
    const w = world({ records: [rec(S1)] });
    const cases: [string[], RegExp][] = [
      [['hint', 'turn-over'], /hint takes one KIND: turn-start, turn-end.*\(got 'turn-over'\)$/],
      [['hint'], /hint takes one KIND/],
      [['hint', 'turn-end', '--json'], /Unknown option '--json'/],
      [['hint', 'turn-end', '--seq', '1e3'], /--seq and --at-ms take a whole number$/],
      [['hint', 'turn-end', '--at-ms', '1.5'], /--seq and --at-ms take a whole number$/],
      ...['4,5', '0'].map((pid): [string[], RegExp] => [
        ['hint', 'turn-end', '--agent-pid', pid],
        /--agent-pid takes a process id \(1 or more\)$/,
      ]),
      [
        ['hint', 'turn-end', '--session', S1, '--agent-pid', '4000'],
        /pass --session or --agent-pid, not both$/,
      ],
    ];
    for (const [args, why] of cases) {
      w.io.errs.length = 0;
      expect(await w.run(args)).toBe(0);
      expect(w.io.errs).toHaveLength(1);
      expect(w.io.errs[0]).toMatch(/^sbx hint: \S+ not sent: /);
      expect(w.io.errs[0]).toMatch(why);
    }
    expect(w.cp.calls).toEqual([]);
    // Elsewhere --session is still refused.
    expect(await w.run(['run', '--session', S1, '--', 'true'])).toBe(2);
    expect(w.io.errs.at(-1)).toMatch(/--session only applies to hint/);
  });

  it('a bad bound id exits 0, sending nothing', async () => {
    const w = world({ records: [rec(S1)] });
    writeFileSync(join(w.root, '.sbx', 'sandbox.json'), JSON.stringify({ id: 'not an id!' }));
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(w.io.errs).toEqual([
      "sbx hint: turn-end not sent: 'not an id!' is not a sandbox id (sbx-…) or name",
    ]);
    expect(w.cp.calls).toEqual([]);
  });

  it('a .sbx whose git check runs out of time is not trusted', () => {
    const root = bound();
    let given: number | undefined;
    const slow = (_root: string, timeoutMs?: number): string => {
      given = timeoutMs;
      throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { signal: 'SIGTERM' });
    };
    expect(sbxDirProblem(root, { timeoutMs: 3_600_000, lsFiles: slow })).toBe(
      'could not be checked in time',
    );
    expect(given).toBe(3_600_000);
    // Not a repository (git fails on its own): nothing can be tracked.
    const notRepo = () => {
      throw new Error('not a git repository');
    };
    expect(sbxDirProblem(root, { lsFiles: notRepo })).toBeUndefined();
  });

  it('a tracked .sbx is no binding: nothing sent', async () => {
    const w = world({ records: [rec(S1)] });
    git(w.root, 'init', '-q');
    git(w.root, 'add', '-f', '.sbx/sandbox.json');
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(w.io.errs).toEqual(['sbx hint: turn-end not sent: no sandbox is bound here']);
    expect(w.cp.calls).toEqual([]);
  });
});

describe('the session records (lease hints spec §3.3)', () => {
  it('are v1, snake_case, 0600 in a 0700 .sbx/run', () => {
    const root = bound({ records: [rec(S1, { agent: 'claude-code' })] });
    const fd = openSync(join(root, '.sbx', 'run', `${S1}.json`), 'r');
    let body: string;
    try {
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      body = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    expect(statSync(join(root, '.sbx', 'run')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(body)).toEqual({
      v: 1,
      session_id: S1,
      agent: 'claude-code',
      pid: 4242,
      ppid: 4000,
      start_time: 'Mon Dec 21 09:00:00 2026',
      sandbox_id: SBX,
      created_at: '2026-12-21T09:00:00.000Z',
    });
    expect(liveSessions(root, SBX, RUNNING).map((r) => r.sessionId)).toEqual([S1]);
    expect(() => publishSession(root, rec('../x'))).toThrow(/not a session id/);
  });

  it('a record of another v, a bad shape, or too large is ignored', () => {
    const root = bound({ records: [rec(S1)] });
    const f = join(root, '.sbx', 'run', `${S1}.json`);
    const good = JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;
    for (const bad of [
      { ...good, v: 2 },
      { ...good, pid: '4242' },
      { ...good, sessionId: S1, session_id: undefined },
      { ...good, agent: 'x'.repeat(5000) },
    ]) {
      writeFileSync(f, JSON.stringify(bad));
      expect(hintSessions(root, SBX, RUNNING)).toEqual({ live: [], stale: 0 });
    }
    // A record that is a symlink is not followed, even to a good record.
    const copy = join(tmp('mocactl-hint-copy-'), `${S1}.json`);
    writeFileSync(copy, JSON.stringify(good));
    rmSync(f);
    symlinkSync(copy, f);
    expect(hintSessions(root, SBX, RUNNING)).toEqual({ live: [], stale: 0 });
    rmSync(f);
    writeFileSync(f, JSON.stringify(good));
    expect(hintSessions(root, SBX, RUNNING).live).toHaveLength(1);
  });

  it('are refused under a symlinked .sbx/run or .sbx', () => {
    const root = bound();
    const elsewhere = tmp('mocactl-hint-elsewhere-');
    symlinkSync(elsewhere, join(root, '.sbx', 'run'));
    expect(() => publishSession(root, rec(S1))).toThrow(/\.sbx\/run is not a directory/);
    const linked = tmp('mocactl-hint-linked-');
    symlinkSync(join(root, '.sbx'), join(linked, '.sbx'));
    expect(() => publishSession(linked, rec(S1))).toThrow(/\.sbx is not a directory/);
    expect(hintSessions(linked, SBX, RUNNING)).toEqual({ live: [], stale: 0 });
  });

  it('the probe: /proc start ticks on Linux, ps with LC_ALL=C and TZ=UTC elsewhere', () => {
    const read: string[] = [];
    const ran: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const deps = {
      readFile: (p: string) => (
        read.push(p),
        '42 (a b) c) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 777 19'
      ),
      run: (_c: string, args: string[], env: NodeJS.ProcessEnv) => (
        ran.push({ args, env }),
        'Mon Dec 21 09:00:00 2026\n'
      ),
      signal0: () => {},
    };
    expect(makeProbe({ ...deps, platform: 'linux' }).startTime(42)).toBe('proc:777');
    expect(read).toEqual(['/proc/42/stat']);
    expect(ran).toEqual([]);
    expect(makeProbe({ ...deps, platform: 'darwin' }).startTime(42)).toBe(
      'Mon Dec 21 09:00:00 2026',
    );
    expect(ran[0]!.args).toEqual(['-o', 'lstart=', '-p', '42']);
    expect(ran[0]!.env).toMatchObject({ LC_ALL: 'C', TZ: 'UTC' });
    const gone = makeProbe({
      ...deps,
      platform: 'linux',
      signal0: () => {
        throw new Error('ESRCH');
      },
      readFile: () => {
        throw new Error('ENOENT');
      },
    });
    expect(gone.alive(42)).toBe(false);
    expect(gone.startTime(42)).toBeUndefined();
  });

  it('reads processes from /proc on Linux, from one ps elsewhere', () => {
    const read: string[] = [];
    const ran: string[][] = [];
    const linux = makeProcOf({
      platform: 'linux',
      readFile: (p) => (read.push(p), '42 (a) b) S 7 2 3'),
      run: () => '',
    });
    expect(linux(42)).toEqual({ ppid: 7, comm: 'a) b' });
    expect(read).toEqual(['/proc/42/stat']);
    const ps = makeProcOf({
      platform: 'darwin',
      readFile: () => '',
      run: (_c, args) => (ran.push(args), '   42     7 /bin/zsh\n    7     1 /opt/my app\n'),
    });
    expect([ps(42), ps(7), ps(9)]).toEqual([
      { ppid: 7, comm: '/bin/zsh' },
      { ppid: 1, comm: '/opt/my app' },
      undefined,
    ]);
    expect(ran).toEqual([['-A', '-o', 'pid=,ppid=,comm=']]);
  });

  it('finds the nearest agent: the first ancestor not a shell, pid 1 included', () => {
    const of = (t: Record<number, ProcInfo>) => (p: number) => t[p];
    // A nested agent (claude B run from window A's bash) is the nearest, not A.
    expect(
      nearestAgent(
        10,
        of({
          10: { ppid: 20, comm: 'sh' },
          20: { ppid: 30, comm: 'claude' },
          30: { ppid: 40, comm: 'bash' },
          40: { ppid: 1, comm: 'claude' },
        }),
      ),
    ).toBe(20);
    expect(
      nearestAgent(10, of({ 10: { ppid: 1, comm: '/bin/sh' }, 1: { ppid: 0, comm: 'node' } })),
    ).toBe(1);
    expect(
      nearestAgent(10, of({ 10: { ppid: 1, comm: 'zsh' }, 1: { ppid: 0, comm: 'sh' } })),
    ).toBeUndefined();
    expect(nearestAgent(10, of({ 10: { ppid: 20, comm: 'sh' } }))).toBeUndefined();
    let reads = 0;
    expect(nearestAgent(1000, (p) => (reads++, { ppid: p - 1, comm: 'fish' }))).toBeUndefined();
    expect(reads).toBe(ANCESTRY_MAX_DEPTH);
  });

  it('clips the agent to 128 bytes of UTF-8 at a character boundary, with no control character', () => {
    expect(agentName('claude-code')).toBe('claude-code');
    expect(agentName('codex-mcp-client')).toBe('codex');
    expect(agentName(undefined)).toBeUndefined();
    expect(agentName('a\u0000b\nc\u0085d\u2028e\u2029f')).toBe('abcdef');
    const long = agentName('é'.repeat(100))!;
    expect(Buffer.byteLength(long)).toBe(128);
    expect(agentName('x'.repeat(127) + 'é')).toBe('x'.repeat(127));
    // A genuine U+FFFD is kept.
    expect(agentName('a\uFFFD')).toBe('a\uFFFD');
  });
});

describe('sbx get and sbx doctor name the live hint sessions', () => {
  const cases: [string, HintSessionRecord[], RegExp, boolean][] = [
    ['none', [], /none \(no live `sbx mcp` here: `sbx hint` sends nothing\)/, false],
    ['one', [rec(S1, { agent: 'claude-code' })], new RegExp(`${S1} \\(claude-code`), false],
    [
      'two',
      [rec(S1), rec(S2, { pid: 4343, startTime: 'Mon Dec 21 09:05:00 2026' })],
      /2 live \(.*\): `sbx hint` sends nothing unless --session or --agent-pid names one/,
      true,
    ],
  ];
  for (const [what, records, text, warn] of cases) {
    it(`${what}`, async () => {
      const w = world({ records });
      expect(await w.run(['get', SBX])).toBe(0);
      const row = w.io.outs
        .join('')
        .split('\n')
        .find((l) => l.startsWith('hint session'));
      expect(row).toMatch(text);
      expect(row).not.toMatch(/parent/);
      w.io.outs.length = 0;
      expect(await w.run(['get', SBX, '--json'])).toBe(0);
      const j = JSON.parse(w.io.outs.join('')) as { hintSessions: { sessionId: string }[] };
      expect(j.hintSessions.map((s) => s.sessionId)).toEqual(records.map((r) => r.sessionId));
      w.io.outs.length = 0;
      // Outside a git repository: --sandbox, the binding found from here.
      await w.run(['doctor', '--sandbox', SBX, '--json']);
      const d = JSON.parse(w.io.outs.join('')) as {
        checks: { name: string; ok: boolean; warn?: boolean; detail: string }[];
      };
      const check = d.checks.find((c) => c.name === 'hint sessions')!;
      expect(check).toMatchObject({ ok: true });
      expect(check.detail).toMatch(text);
      // Each sbx mcp's parent, for a sender's --agent-pid.
      for (const r of records) {
        expect(check.detail).toMatch(new RegExp(`${r.sessionId} \\([^)]*parent ${r.ppid}\\)`));
      }
      expect(check.warn === true).toBe(warn);
    });
  }

  it('doctor counts a stale record, with a warning', async () => {
    const w = world({ records: [rec(S1), rec(S2, { pid: 9999 })] });
    await w.run(['doctor', '--sandbox', SBX, '--json']);
    const d = JSON.parse(w.io.outs.join('')) as {
      checks: { name: string; warn?: boolean; detail: string }[];
    };
    const check = d.checks.find((c) => c.name === 'hint sessions')!;
    expect(check.detail).toMatch(
      new RegExp(`^${S1} \\(parent 4000\\); 1 stale record in \\.sbx/run`),
    );
    expect(check.warn).toBe(true);
  });
});
