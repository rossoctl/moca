import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LeaseControlError,
  type ExecConnOptions,
  type LeaseHint,
  type TokenRequest,
} from '@moca/sandbox-client';
import { afterEach, describe, expect, it } from 'vitest';
import { sbxMain } from '../src/sbx/cli.js';
import type { ExecFactory } from '../src/sbx/exec.js';
import {
  agentName,
  hintSessions,
  liveSessions,
  makeProbe,
  publishSession,
  type HintSessionRecord,
  type ProcessProbe,
} from '../src/sbx/hint.js';
import { readRecords } from '../src/sbx/recorder.js';
import {
  NO_LEASE,
  SBX,
  TOKEN,
  URL_,
  cleanupTmp,
  fakeCp,
  git,
  sandbox,
  setup,
  tmp,
  type Handler,
} from './helpers/sbx.js';

afterEach(cleanupTmp);

const S1 = `ms_${'1'.repeat(32)}`;
const S2 = `ms_${'2'.repeat(32)}`;
const HINT_TOKEN = { ...TOKEN, token: 'hint.jwt', scope: ['lease-hint'] };

/** A repository bound to SBX, with these MCP servers' records in `.sbx/run/`. */
function bound(records: HintSessionRecord[] = []) {
  const root = tmp('mocactl-hint-');
  mkdirSync(join(root, '.sbx'), { recursive: true });
  writeFileSync(join(root, '.sbx', 'sandbox.json'), JSON.stringify({ id: SBX }));
  for (const r of records) publishSession(root, r);
  return root;
}
const rec = (sessionId: string, over: Partial<HintSessionRecord> = {}): HintSessionRecord => ({
  sessionId,
  pid: 4242,
  ppid: 4000,
  startTime: 'Mon Dec 21 09:00:00 2026',
  sandboxId: SBX,
  createdAt: '2026-12-21T09:00:00.000Z',
  ...over,
});

/** Processes by pid: their start time; absent is not running. */
const probeOf = (procs: Record<number, string>): ProcessProbe => ({
  alive: (pid) => pid in procs,
  startTime: (pid) => procs[pid],
});
const RUNNING = probeOf({ 4242: 'Mon Dec 21 09:00:00 2026', 4343: 'Mon Dec 21 09:05:00 2026' });

/** A connection that records each hint and its token asks, answering `answer`'s error or OK. */
function fakeConn(answer: () => Error | undefined = () => undefined) {
  const hints: LeaseHint[] = [];
  const opened: ExecConnOptions[] = [];
  const asks: TokenRequest[] = [];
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
        const ask = { force: false, minValidS: 60, activity: false };
        asks.push(ask);
        tokens.push((await o.token(ask)).token);
        hints.push(h);
        const e = answer();
        if (e) throw e;
      },
    };
  };
  return { factory, hints, opened, asks, tokens, closed: () => closed };
}

function world(
  o: {
    records?: HintSessionRecord[];
    probe?: ProcessProbe;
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
  const root = bound(o.records ?? []);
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

  it('sends on an exec token from a control plane that predates scope', async () => {
    const w = world({
      records: [rec(S1)],
      mint: () => ({ status: 200, body: TOKEN }),
    });
    expect(await w.run(['hint', 'waiting-on-user'])).toBe(0);
    expect(w.conn.hints).toMatchObject([{ sessionId: S1, kind: 'waiting-on-user' }]);
    expect(w.conn.tokens).toEqual([TOKEN.token]);
    expect(w.mints()).toHaveLength(1);
    expect(w.io.errs).toEqual([]);
  });

  it('--session names one of two live sessions', async () => {
    const w = world({
      records: [rec(S1), rec(S2, { pid: 4343, startTime: 'Mon Dec 21 09:05:00 2026' })],
    });
    expect(await w.run(['hint', 'turn-start', '--session', S2])).toBe(0);
    expect(w.conn.hints).toMatchObject([{ sessionId: S2, kind: 'turn-start' }]);
  });

  const nothing: [string, Partial<Parameters<typeof world>[0]>, string[], RegExp][] = [
    ['no record', {}, [], /no live `sbx mcp` here$/],
    [
      'two live records',
      { records: [rec(S1), rec(S2, { pid: 4343, startTime: 'Mon Dec 21 09:05:00 2026' })] },
      [],
      /2 live `sbx mcp` sessions here; name one with --session$/,
    ],
    ['a dead process', { records: [rec(S1, { pid: 9999 })] }, [], /no live `sbx mcp` here$/],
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
    [
      "another sandbox's record",
      { records: [rec(S1, { sandboxId: 'sbx-fedcba9876543210fedcba9876' })] },
      [],
      /no live `sbx mcp` here$/,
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
    const root = bound([
      rec(S1, { pid: 9999 }),
      rec(S2, { pid: 4343, sandboxId: 'sbx-fedcba9876543210fedcba9876' }),
    ]);
    const probe: ProcessProbe = {
      alive: (pid) => pid !== 9999,
      startTime: (pid) => (probed.push(pid), undefined),
    };
    expect(hintSessions(root, SBX, probe)).toEqual({ live: [], stale: 1 });
    expect(probed).toEqual([]);
  });

  it('a hint with no sandbox bound sends nothing and exits 0', async () => {
    const s = setup();
    const cp = fakeCp({});
    const code = await sbxMain(['hint', 'turn-end'], s.env, s.io, {
      home: s.home,
      cwd: tmp('mocactl-hint-none-'),
      fetchImpl: cp.fetchImpl,
    });
    expect(code).toBe(0);
    expect(s.io.errs).toEqual(['sbx hint: turn-end not sent: no sandbox is bound here']);
    expect(cp.calls).toEqual([]);
  });

  const lost: [string, Partial<Parameters<typeof world>[0]>, RegExp, number][] = [
    [
      "the relay's UNIMPLEMENTED (an older relay)",
      { answer: () => LeaseControlError.fromStatus(12, 'unknown method LeaseHint') },
      /not sent \(failed\): unknown method LeaseHint$/,
      1,
    ],
    [
      "the relay's UNAUTHENTICATED (a relay before hint-only tokens)",
      { answer: () => LeaseControlError.fromStatus(16, 'lease authentication failed') },
      /not sent \(unauthenticated\): lease authentication failed$/,
      1,
    ],
    [
      "the relay's PERMISSION_DENIED",
      { answer: () => LeaseControlError.fromStatus(7, 'not yours') },
      /not sent \(denied\): not yours$/,
      1,
    ],
    [
      'a deadline',
      { answer: () => LeaseControlError.fromStatus(4, 'Deadline exceeded') },
      /not sent \(timeout\): Deadline exceeded$/,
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
  ];
  for (const [what, o, why, sent] of lost) {
    it(`a lost hint, ${what}: said once, recorded, never retried, exit 0`, async () => {
      const w = world({ records: [rec(S1)], ...o });
      expect(await w.run(['hint', 'turn-end'])).toBe(0);
      expect(w.io.errs).toHaveLength(1);
      expect(w.io.errs[0]).toMatch(/^sbx hint: turn-end not sent/);
      expect(w.io.errs[0]).toMatch(why);
      // One mint, one hint at most: no re-mint, no retry.
      expect(w.mints()).toHaveLength(1);
      expect(w.conn.hints).toHaveLength(sent);
      expect(w.conn.asks).toHaveLength(sent);
      expect(w.hintLines()).toMatchObject([{ kind: 'turn-end', session: S1, outcome: 'lost' }]);
    });
  }

  it('a 401 on the hint mint is a lost hint: one POST, no login refresh, exit 0', async () => {
    const w = world({
      records: [rec(S1)],
      mint: () => ({ status: 401, body: { error: 'token_expired', message: 'token expired' } }),
    });
    expect(await w.run(['hint', 'turn-end'])).toBe(0);
    expect(w.mints()).toHaveLength(1);
    expect(w.cp.calls.filter((c) => c.path.startsWith('/v1/auth'))).toEqual([]);
    expect(w.io.errs).toHaveLength(1);
    expect(w.io.errs[0]).toMatch(/^sbx hint: turn-end not sent: .*login has expired/);
  });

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
      [['hint', 'turn-end', 'extra'], /hint takes one KIND/],
      [['hint', 'turn-end', '--json'], /Unknown option '--json'/],
      [['hint', 'turn-end', '--bogus'], /Unknown option '--bogus'/],
      [['hint', 'turn-end', '--session'], /--session/],
      [['hint', 'turn-end', '--sandbox', '../x'], /'\.\.\/x' is not a sandbox id/],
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
    const root = bound([rec(S1, { agent: 'claude-code' })]);
    const f = join(root, '.sbx', 'run', `${S1}.json`);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, '.sbx', 'run')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({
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
    const root = bound([rec(S1)]);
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

  it('clips the agent to 128 bytes of UTF-8 at a character boundary, with no control character', () => {
    expect(agentName('claude-code')).toBe('claude-code');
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
    ['one', [rec(S1, { agent: 'claude-code' })], new RegExp(`${S1} \\(claude-code\\)`), false],
    [
      'two',
      [rec(S1), rec(S2, { pid: 4343, startTime: 'Mon Dec 21 09:05:00 2026' })],
      /2 live \(.*\): `sbx hint` sends nothing unless --session names one/,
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
    expect(check.detail).toMatch(new RegExp(`^${S1}; 1 stale record in \\.sbx/run`));
    expect(check.warn).toBe(true);
  });
});
