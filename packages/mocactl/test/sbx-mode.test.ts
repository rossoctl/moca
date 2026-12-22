import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  LeaseControlError,
  leaseNotice,
  type LeaseEvent,
  type LeaseOpName,
  type LeaseStatusView,
  type TrackedProcessView,
} from '@moca/sandbox-client';
import { afterEach, describe, expect, it } from 'vitest';
import { conditions } from '../../sandbox-relay/test/helpers/conditions.js';
import { sbxMain } from '../src/sbx/cli.js';
import type { ExecFactory } from '../src/sbx/exec.js';
import { modeRank, sendSetMode } from '../src/sbx/mode.js';
import {
  cleanupTmp,
  fakeCp,
  fakeLease,
  jwt,
  sandbox,
  SBX,
  setup,
  tmp,
  TOKEN,
  TOKEN_IAT,
  MADE_UP_NAME,
} from './helpers/sbx.js';

afterEach(cleanupTmp);

/** What the worker answers once a lease mode's epoch is known (spec §8.3). */
const APPLIED: LeaseStatusView = {
  mode: 'lease',
  epochKnown: true,
  state: 'none',
  ageMs: 0,
  idleTimeoutS: 0,
};

/**
 * `sbx create`'s world: a control plane whose create stores the body's mode (epoch 1 for a lease
 * mode, as the control plane does), mints numbered set-mode tokens, and a connection whose lease
 * calls answer `setMode`.
 */
function world(
  o: {
    tty?: boolean;
    setMode?: (op: LeaseOpName, token?: string) => LeaseStatusView | Error;
  } = {},
) {
  const s = setup();
  let modeMints = 0;
  const cp = fakeCp({
    'POST /v1/sandboxes': (req) => {
      const b = req.body as { mode?: string; idleTimeoutS?: number; cacheDropS?: number };
      const mode = b.mode ?? 'per-exec';
      return {
        status: 201,
        body: sandbox({
          mode,
          modeEpoch: mode === 'per-exec' ? 0 : 1,
          idleTimeoutS: b.idleTimeoutS ?? 0,
          cacheDropS: b.cacheDropS ?? 0,
        }),
      };
    },
    [`POST /v1/sandboxes/${SBX}/mode-token`]: () => ({
      status: 200,
      body: { setModeToken: `smt-${++modeMints}` },
    }),
    [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
  });
  const lease = fakeLease(o.setMode ?? (() => APPLIED));
  let opened = 0;
  let closed = 0;
  const factory: ExecFactory = () => {
    opened++;
    return {
      exec: async () => {
        throw new Error('no command runs in these tests');
      },
      close: () => void closed++,
      leaseControl: lease.leaseControl,
      leaseKeepalive: lease.leaseKeepalive,
    };
  };
  const run = (argv: string[]) => {
    s.io.outs.length = 0;
    s.io.errs.length = 0;
    return sbxMain(argv, s.env, s.io, {
      home: s.home,
      fetchImpl: cp.fetchImpl,
      execFactory: factory,
      stdinIsTTY: o.tty ?? true,
    });
  };
  return {
    ...s,
    cp,
    lease,
    run,
    err: () => s.io.errs.join('\n'),
    out: () => s.io.outs.join(''),
    conns: () => ({ opened, closed }),
    createBody: () => cp.calls.find((c) => c.path === '/v1/sandboxes')?.body,
    modeMints: () => cp.calls.filter((c) => c.path.endsWith('/mode-token')).length,
  };
}

describe('mocactl sbx create --mode (lease-mode spec §8.1, §8.2)', () => {
  it('create --mode lease sends set_mode with the minted token', async () => {
    const w = world();
    expect(await w.run(['create', '--template', 'node22', '--mode', 'lease'])).toBe(0);
    expect(w.createBody()).toEqual({
      name: expect.stringMatching(MADE_UP_NAME),
      template: 'node22',
      mode: 'lease',
    });
    // The create answers no set-mode token: one is minted, then sent once, on its own connection.
    expect(w.modeMints()).toBe(1);
    expect(w.lease.calls).toEqual([{ op: 'set_mode', token: 'smt-1' }]);
    expect(w.conns()).toEqual({ opened: 1, closed: 1 });
    expect(w.out()).toBe(`${SBX}\n`);
    expect(w.err()).toContain('mode lease (epoch 1)');
  });

  it('create --mode lease, set_mode UNAVAILABLE → pending warning, exit 0', async () => {
    const w = world({ setMode: () => new LeaseControlError('unavailable', 'no live worker') });
    expect(await w.run(['create', '--mode', 'lease'])).toBe(0);
    expect(w.lease.calls).toEqual([{ op: 'set_mode', token: 'smt-1' }]);
    expect(w.err()).toContain(
      `lease pending (unavailable): the sandbox runs per-Exec until "mocactl sbx get ${SBX}" re-sends the mode`,
    );
    expect(w.out()).toBe(`${SBX}\n`);
  });

  it('create --mode lease+processes, set_mode DEADLINE_EXCEEDED is pending too', async () => {
    const w = world({ setMode: () => new LeaseControlError('timeout', 'deadline exceeded') });
    expect(await w.run(['create', '--mode', 'lease+processes'])).toBe(0);
    expect(w.err()).toContain('lease pending (timeout)');
  });

  it('create --mode lease or lease+processes refused without a TTY (exit 2)', async () => {
    for (const mode of ['lease', 'lease+processes']) {
      const w = world({ tty: false });
      expect(await w.run(['create', '--mode', mode])).toBe(2);
      expect(w.err()).toContain('an upgrade needs a terminal: run it yourself');
      // Refused before any request: nothing was created.
      expect(w.cp.calls).toEqual([]);
      expect(w.lease.calls).toEqual([]);
    }
  });

  it('create --json says whether set_mode was applied or is pending', async () => {
    const w = world();
    expect(await w.run(['create', '--mode', 'lease', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toMatchObject({ id: SBX, setMode: { outcome: 'applied' } });
    const p = world({ setMode: () => new LeaseControlError('unavailable', 'no live worker') });
    expect(await p.run(['create', '--mode', 'lease', '--json'])).toBe(0);
    expect(JSON.parse(p.out())).toMatchObject({
      id: SBX,
      setMode: { outcome: 'pending', code: 'unavailable' },
    });
    // A per-exec create has no set_mode, and says nothing of one.
    const e = world();
    expect(await e.run(['create', '--json'])).toBe(0);
    expect(JSON.parse(e.out())).not.toHaveProperty('setMode');
  });

  it("Ctrl-C during a lease create's set_mode prints the pending line, exit 130 (P4-R12)", async () => {
    const s = setup();
    const ac = new AbortController();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({ status: 201, body: sandbox({ mode: 'lease', modeEpoch: 1 }) }),
      [`POST /v1/sandboxes/${SBX}/mode-token`]: () => ({
        status: 200,
        body: { setModeToken: 'smt-1' },
      }),
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    let sent = 0;
    let closed = 0;
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    const factory: ExecFactory = () => ({
      exec: async () => {
        throw new Error('no command runs in this test');
      },
      close: () => void closed++,
      leaseControl: (op, t, o) => {
        sent++;
        const p = untilAborted(op, t, o);
        reached();
        return p;
      },
      leaseKeepalive: async () => {},
    });
    const p = sbxMain(['create', '--mode', 'lease', '--seed'], s.env, s.io, {
      home: s.home,
      fetchImpl: cp.fetchImpl,
      execFactory: factory,
      stdinIsTTY: true,
      signal: ac.signal,
    });
    await waiting;
    expect(sent).toBe(1);
    ac.abort();
    expect(await p).toBe(130);
    expect(s.io.outs.join('')).toBe(`${SBX}\n`);
    expect(s.io.errs.join('\n')).toContain(`sbx: lease pending (cancelled)`);
    expect(closed).toBe(1);
  });

  it('create --mode per-exec needs no TTY and sends no set_mode', async () => {
    const w = world({ tty: false });
    expect(await w.run(['create', '--mode', 'per-exec'])).toBe(0);
    expect(w.createBody()).toEqual({
      name: expect.stringMatching(MADE_UP_NAME),
      template: 'default',
      mode: 'per-exec',
    });
    expect(w.modeMints()).toBe(0);
    expect(w.lease.calls).toEqual([]);
    expect(w.conns().opened).toBe(0);
  });

  for (const [flag, field] of [
    ['--idle-timeout', 'idleTimeoutS'],
    ['--cache-drop', 'cacheDropS'],
  ] as const) {
    it(`${flag} 900 reaches the body`, async () => {
      const w = world();
      expect(await w.run(['create', '--mode', 'lease', flag, '900'])).toBe(0);
      expect(w.createBody()).toEqual({
        name: expect.stringMatching(MADE_UP_NAME),
        template: 'default',
        mode: 'lease',
        [field]: 900,
      });
    });

    it(`${flag} must be a whole number of seconds, and only applies to create and mode`, async () => {
      for (const bad of ['0', '-5', '1.5', 'soon', '']) {
        const w = world();
        expect(await w.run(['create', '--mode', 'lease', flag, bad])).toBe(2);
        expect(w.err()).toContain(flag);
        expect(w.cp.calls).toEqual([]);
        const m = leaseWorld();
        expect(await m.run(['mode', 'lease', SBX, flag, bad])).toBe(2);
        expect(m.puts()).toEqual([]);
      }
      const w = world();
      expect(await w.run(['list', flag, '900'])).toBe(2);
      expect(w.err()).toContain(`${flag} only applies to create and mode`);
    });
  }

  it('--mode bogus is a usage error (exit 2)', async () => {
    const w = world();
    expect(await w.run(['create', '--mode', 'bogus'])).toBe(2);
    expect(w.err()).toContain('--mode must be one of per-exec, lease, lease+processes');
    expect(w.cp.calls).toEqual([]);
    expect(await w.run(['list', '--mode', 'lease'])).toBe(2);
    expect(w.err()).toContain('--mode only applies to create');
  });

  it('--json adds mode, modeEpoch, idleTimeoutS and cacheDropS', async () => {
    const w = world();
    expect(
      await w.run([
        'create',
        '--mode',
        'lease',
        '--idle-timeout',
        '600',
        '--cache-drop',
        '120',
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(w.out())).toMatchObject({
      id: SBX,
      mode: 'lease',
      modeEpoch: 1,
      idleTimeoutS: 600,
      cacheDropS: 120,
    });
  });

  it('a set_mode the worker refuses is exit 1, naming the sandbox that was created', async () => {
    const w = world({
      setMode: () => new LeaseControlError('failed', 'stale_mode: epoch 2 > 1', 'stale_mode: ...'),
    });
    expect(await w.run(['create', '--mode', 'lease'])).toBe(1);
    expect(w.out()).toBe(`${SBX}\n`);
    expect(w.err()).toContain(`sbx: ${SBX}: created, but its mode was not sent`);
    expect(w.err()).toContain('set_mode failed (failed): stale_mode: epoch 2 > 1');
    expect(w.err()).not.toContain('seed');
    expect(w.conns()).toEqual({ opened: 1, closed: 1 });
  });

  it('a hard set_mode failure on create --seed says the seed was not run', async () => {
    const w = world({
      setMode: () => new LeaseControlError('failed', 'stale_mode: epoch 2 > 1', 'stale_mode: ...'),
    });
    expect(await w.run(['create', '--mode', 'lease', '--seed'])).toBe(1);
    expect(w.out()).toBe(`${SBX}\n`);
    expect(w.io.errs).toContain(
      `sbx: ${SBX}: created, but its mode was not sent; the seed was not run`,
    );
    // No seed Exec went out: the factory's exec throws if one does.
    expect(w.err()).not.toContain('no command runs');
  });

  it("create --json says a refused set_mode's error, exit 1 (plan-4 Task 7 m2)", async () => {
    const w = world({
      setMode: () => new LeaseControlError('failed', 'stale_mode: epoch 2 > 1', 'stale_mode: ...'),
    });
    expect(await w.run(['create', '--mode', 'lease', '--json'])).toBe(1);
    expect(JSON.parse(w.out())).toMatchObject({
      id: SBX,
      mode: 'lease',
      setMode: { error: 'set_mode failed (failed): stale_mode: epoch 2 > 1' },
    });
    expect(w.err()).toContain(`sbx: ${SBX}: created, but its mode was not sent`);
  });

  it("a lease create whose set-mode token mint fails is the control plane's answer, exit 1, the sandbox named (plan-4 Task 7 m2)", async () => {
    for (const json of [false, true]) {
      const s = setup();
      const cp = fakeCp({
        'POST /v1/sandboxes': () => ({
          status: 201,
          body: sandbox({ mode: 'lease', modeEpoch: 1 }),
        }),
        [`POST /v1/sandboxes/${SBX}/mode-token`]: () => ({
          status: 403,
          body: { error: 'mode_not_allowed', message: "mode 'lease' is no longer allowed" },
        }),
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      });
      const lease = fakeLease(() => APPLIED);
      const factory: ExecFactory = () => ({
        exec: async () => {
          throw new Error('no command runs in this test');
        },
        close: () => {},
        ...lease,
      });
      expect(
        await sbxMain(['create', '--mode', 'lease', ...(json ? ['--json'] : [])], s.env, s.io, {
          home: s.home,
          fetchImpl: cp.fetchImpl,
          execFactory: factory,
          stdinIsTTY: true,
        }),
      ).toBe(1);
      const out = s.io.outs.join('');
      if (json) {
        expect(JSON.parse(out)).toMatchObject({
          id: SBX,
          setMode: { error: expect.stringContaining("mode 'lease' is no longer allowed") },
        });
      } else expect(out).toBe(`${SBX}\n`);
      const err = s.io.errs.join('\n');
      expect(err).toContain(`sbx: ${SBX}: created, but its mode was not sent`);
      expect(err).toContain("mode 'lease' is no longer allowed");
      // No set_mode went out without its token.
      expect(lease.calls).toEqual([]);
    }
  });

  it('a control plane that ignores the mode is said so, and no set_mode is sent', async () => {
    const s = setup();
    const cp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: sandbox() }) });
    const old = sandbox() as Record<string, unknown>;
    delete old.mode;
    delete old.modeEpoch;
    delete old.idleTimeoutS;
    const oldCp = fakeCp({ 'POST /v1/sandboxes': () => ({ status: 201, body: old }) });
    for (const fetchImpl of [cp.fetchImpl, oldCp.fetchImpl]) {
      s.io.errs.length = 0;
      s.io.outs.length = 0;
      expect(
        await sbxMain(['create', '--mode', 'lease', '--json'], s.env, s.io, {
          home: s.home,
          fetchImpl,
          stdinIsTTY: true,
        }),
      ).toBe(0);
      expect(s.io.errs.join('\n')).toContain(
        `sbx: ${SBX} is per-exec, not lease: the control plane did not take the mode`,
      );
      // An answer without the mode fields reads as per-exec at epoch 0 (api.ts withMode).
      expect(JSON.parse(s.io.outs.join(''))).toMatchObject({
        mode: 'per-exec',
        modeEpoch: 0,
        idleTimeoutS: 0,
      });
    }
    expect([...cp.calls, ...oldCp.calls].map((c) => c.path)).toEqual([
      '/v1/sandboxes',
      '/v1/sandboxes',
    ]);
  });

  it("a lease mode the deployment does not allow is the control plane's 403, exit 1", async () => {
    const s = setup();
    const cp = fakeCp({
      'POST /v1/sandboxes': () => ({
        status: 403,
        body: {
          error: 'mode_not_allowed',
          message: "mode 'lease' is not allowed on this deployment",
        },
      }),
    });
    expect(
      await sbxMain(['create', '--mode', 'lease'], s.env, s.io, {
        home: s.home,
        fetchImpl: cp.fetchImpl,
        stdinIsTTY: true,
      }),
    ).toBe(1);
    expect(s.io.errs.join('\n')).toContain("mode 'lease' is not allowed on this deployment");
  });
});

describe('sendSetMode (spec §8.2, ruling R11)', () => {
  /** A control plane minting fresh set-mode tokens, and a connection answering `answers` in turn. */
  function parts(answers: Array<LeaseStatusView | Error>) {
    let mints = 0;
    const cp = {
      mintSandboxModeToken: async (id: string) => {
        expect(id).toBe(SBX);
        return { setModeToken: `fresh-${++mints}` };
      },
    };
    const lease = fakeLease(() => answers.shift() ?? new Error('no more answers'));
    return { cp, lease, mints: () => mints };
  }

  it('applied: the status after the op', async () => {
    const p = parts([APPLIED]);
    expect(await sendSetMode(p.lease, p.cp, SBX, 'smt')).toEqual({
      outcome: 'applied',
      status: APPLIED,
    });
    expect(p.lease.calls).toEqual([{ op: 'set_mode', token: 'smt' }]);
    expect(p.mints()).toBe(0);
  });

  it('sendSetMode retries once with a fresh mode token on PERMISSION_DENIED', async () => {
    const p = parts([new LeaseControlError('denied', 'set-mode token expired'), APPLIED]);
    expect(await sendSetMode(p.lease, p.cp, SBX, 'smt')).toEqual({
      outcome: 'applied',
      status: APPLIED,
    });
    expect(p.lease.calls).toEqual([
      { op: 'set_mode', token: 'smt' },
      { op: 'set_mode', token: 'fresh-1' },
    ]);
    expect(p.mints()).toBe(1);
  });

  it('fails on the second denial', async () => {
    const p = parts([
      new LeaseControlError('denied', 'first'),
      new LeaseControlError('denied', 'second'),
    ]);
    await expect(sendSetMode(p.lease, p.cp, SBX, 'smt')).rejects.toMatchObject({
      code: 'denied',
      message: 'second',
    });
    expect(p.lease.calls).toHaveLength(2);
    expect(p.mints()).toBe(1);
  });

  it('UNAVAILABLE or DEADLINE_EXCEEDED is pending, on the first send or the retry', async () => {
    for (const code of ['unavailable', 'timeout'] as const) {
      const p = parts([new LeaseControlError(code, 'x')]);
      expect(await sendSetMode(p.lease, p.cp, SBX, 'smt')).toEqual({ outcome: 'pending', code });
    }
    const p = parts([new LeaseControlError('denied', 'x'), new LeaseControlError('timeout', 'y')]);
    expect(await sendSetMode(p.lease, p.cp, SBX, 'smt')).toEqual({
      outcome: 'pending',
      code: 'timeout',
    });
  });

  it('every other error throws, with no retry', async () => {
    for (const code of ['invalid', 'busy', 'failed', 'cancelled', 'unauthenticated'] as const) {
      const p = parts([new LeaseControlError(code, 'x')]);
      await expect(sendSetMode(p.lease, p.cp, SBX, 'smt')).rejects.toMatchObject({ code });
      expect(p.lease.calls).toHaveLength(1);
      expect(p.mints()).toBe(0);
    }
  });

  it('modeRank: per-exec < lease < lease+processes', () => {
    expect([modeRank('per-exec'), modeRank('lease'), modeRank('lease+processes')]).toEqual([
      0, 1, 2,
    ]);
  });
});

/** A lease event as the worker sends it (spec §5). */
const ev = (over: Partial<LeaseEvent>): LeaseEvent => ({
  reqId: 0,
  state: 'end',
  reason: 'idle',
  atUnixMs: 1_800_000_100_000,
  mode: 2, // SANDBOX_MODE_LEASE
  ageMs: 60_000,
  processes: [],
  endsByUnixMs: 0,
  tracked: [],
  ...over,
});
const ACTIVE: LeaseStatusView = { ...APPLIED, state: 'active', ageMs: 42_000 };
/** A tracked process as the worker's status gives it (plan 5). */
const proc = (over: Partial<TrackedProcessView> = {}): TrackedProcessView => ({
  id: '3',
  name: 'web',
  pid: 412,
  state: 'running',
  code: 0,
  ageMs: 130_400,
  memoryBytes: 12.5 * 1024 * 1024,
  ...over,
});
/** A lease call that waits until its signal aborts, then fails as the relay's CANCELLED does. */
const untilAborted = (_op: LeaseOpName, _t?: string, o: { signal?: AbortSignal } = {}) =>
  new Promise<LeaseStatusView>((_res, rej) => {
    const stop = () => rej(new LeaseControlError('cancelled', 'cancelled on client'));
    if (o.signal?.aborted) stop();
    o.signal?.addEventListener('abort', stop, { once: true });
  });

/** The build leaseWorld's record was created from, and what its lookup answers (#1260). */
const BUILD = `sha256:${'ab'.repeat(32)}`;
const BUILD_HANDLE = `b-${'fd'.repeat(13)}`;
const BUILD_BODY = {
  buildId: BUILD,
  handle: BUILD_HANDLE,
  status: 'registered',
  profile: 'sandbox',
  readiness: 'active',
  capacity: null,
  lastUsedAt: null,
  tags: ['default'],
  createdAt: 1_799_900_000,
  provenance: null,
  spec: { guest_mb: 2048, vcpus: 2, workspace_mb: 4096 },
};

/** leaseWorld's clock: two days after the record's createdAt (1_800_000_000), five before its expiresAt. */
const GET_NOW_S = 1_800_172_800;

/**
 * `sbx mode`, `reset` and `get`'s world: a control plane holding one sandbox record (GET, PUT
 * …/mode raising the epoch, mode-token, token carrying the record's mode claim, DELETE), and a
 * connection whose lease calls answer `lease`.
 */
function leaseWorld(
  o: {
    record?: Record<string, unknown>;
    tty?: boolean;
    /** The working directory sbxMain sees (default: the test process's). */
    cwd?: string;
    /** The clock sbxMain sees, epoch ms (default: GET_NOW_S, two days after the record's createdAt). */
    now?: number;
    /**
     * The field of a PUT body the control plane refuses with 400 invalid_request, named in its
     * message as the control plane's is; undefined accepts the body.
     */
    putRefuses?: (body: {
      mode: string;
      idleTimeoutS?: number;
      cacheDropS?: number;
    }) => 'idleTimeoutS' | 'cacheDropS' | undefined;
    lease?: (
      op: LeaseOpName,
      token?: string,
      opts?: { signal?: AbortSignal; activity?: boolean },
    ) => LeaseStatusView | Error | Promise<LeaseStatusView>;
    /** What `GET /v1/templates/node22/builds/{BUILD}` answers (default: BUILD_BODY). */
    build?: () => { status: number; body?: unknown } | Error;
  } = {},
) {
  const s = setup();
  let rec = sandbox({ mode: 'lease', modeEpoch: 1, buildId: BUILD, ...o.record });
  let modeMints = 0;
  const ac = new AbortController();
  const cp = fakeCp({
    [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: rec }),
    [`PUT /v1/sandboxes/${SBX}/mode`]: (req) => {
      const b = req.body as { mode: string; idleTimeoutS?: number; cacheDropS?: number };
      const refused = o.putRefuses?.(b);
      if (refused) {
        return {
          status: 400,
          body: { error: 'invalid_request', message: `${refused} must be 30..600` },
        };
      }
      rec = {
        ...rec,
        mode: b.mode,
        idleTimeoutS: b.idleTimeoutS ?? 0,
        cacheDropS: b.cacheDropS ?? 0,
        modeEpoch: rec.modeEpoch + 1,
      };
      return { status: 200, body: { sandbox: rec, setModeToken: 'smt-put' } };
    },
    [`POST /v1/sandboxes/${SBX}/mode-token`]: () => ({
      status: 200,
      body: { setModeToken: `smt-${++modeMints}` },
    }),
    [`POST /v1/sandboxes/${SBX}/token`]: () => ({
      status: 200,
      body: { ...TOKEN, token: jwt({ iat: TOKEN_IAT, exp: TOKEN_IAT + 900, mode: rec.mode }) },
    }),
    [`DELETE /v1/sandboxes/${SBX}`]: () => ({
      status: 200,
      body: { id: SBX, state: 'terminated', reason: 'deleted' },
    }),
    [`GET /v1/templates/node22/builds/${encodeURIComponent(BUILD)}`]:
      o.build ?? (() => ({ status: 200, body: BUILD_BODY })),
  });
  const calls: { op: LeaseOpName; token?: string; signal: boolean }[] = [];
  const seen = conditions();
  const answer = o.lease ?? (() => ACTIVE);
  let opened = 0;
  let closed = 0;
  const factory: ExecFactory = (conn) => {
    opened++;
    return {
      exec: async () => {
        throw new Error('no command runs in these tests');
      },
      close: () => void closed++,
      leaseControl: async (op, token, opts) => {
        // As the real connection does: the call's token ask carries its activity.
        await conn.token({
          force: false,
          minValidS: 60,
          activity: opts?.activity ?? op !== 'status',
        });
        calls.push({ op, ...(token !== undefined ? { token } : {}), signal: !!opts?.signal });
        seen.changed();
        const a = await answer(op, token, opts);
        if (a instanceof Error) throw a;
        return a;
      },
      leaseKeepalive: async () => {},
    };
  };
  const run = (argv: string[]) => {
    s.io.outs.length = 0;
    s.io.errs.length = 0;
    return sbxMain(argv, s.env, s.io, {
      home: s.home,
      fetchImpl: cp.fetchImpl,
      execFactory: factory,
      stdinIsTTY: o.tty ?? true,
      signal: ac.signal,
      now: () => o.now ?? GET_NOW_S * 1000,
      ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
    });
  };
  return {
    ...s,
    cp,
    calls,
    /** Resolves once `n` lease calls have been made. */
    called: (n: number) => seen.untilLength(calls, n),
    ac,
    run,
    rec: () => rec,
    err: () => s.io.errs.join('\n'),
    out: () => s.io.outs.join(''),
    conns: () => ({ opened, closed }),
    puts: () => cp.calls.filter((c) => c.method === 'PUT').map((c) => c.body),
    modeMints: () => modeMints,
  };
}

describe('mocactl sbx mode (lease-mode spec §8.1, §8.2)', () => {
  it('mode upgrade refused without a TTY; downgrade allowed', async () => {
    for (const mode of ['lease', 'lease+processes']) {
      const w = leaseWorld({ tty: false, record: { mode: 'per-exec', modeEpoch: 0 } });
      expect(await w.run(['mode', mode, SBX])).toBe(2);
      expect(w.err()).toContain('sbx: an upgrade needs a terminal: run it yourself');
      // The GET came first (the current mode decides), and nothing was changed.
      expect(w.cp.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /v1/sandboxes/${SBX}`]);
      expect(w.calls).toEqual([]);
    }
    const up = leaseWorld({ tty: false, record: { mode: 'lease' } });
    expect(await up.run(['mode', 'lease+processes', SBX])).toBe(2);
    expect(up.puts()).toEqual([]);
    expect(up.calls).toEqual([]);
    // A downgrade, and a same-rank change, need no terminal.
    for (const mode of ['per-exec', 'lease']) {
      const w = leaseWorld({ tty: false, record: { mode: 'lease' } });
      expect(await w.run(['mode', mode, SBX])).toBe(0);
      expect(w.puts()).toEqual([{ mode }]);
    }
  });

  it('mode tells a bound repository to run sbx up when the agent rules change (review #4569829055)', async () => {
    const HINT = 'run "mocactl sbx up" to update the agent rules';
    const bound = () => {
      const d = tmp('sbx-mode-bound-');
      mkdirSync(join(d, '.sbx'));
      writeFileSync(join(d, '.sbx', 'sandbox.json'), JSON.stringify({ id: SBX }));
      return d;
    };
    const w = leaseWorld({ record: { mode: 'lease' }, cwd: bound() });
    expect(await w.run(['mode', 'per-exec'])).toBe(0);
    expect(w.err()).toContain(HINT);
    // Not bound here: no hint.
    const other = leaseWorld({ record: { mode: 'lease' }, cwd: tmp('sbx-mode-unbound-') });
    expect(await other.run(['mode', 'per-exec', SBX])).toBe(0);
    expect(other.err()).not.toContain(HINT);
    // lease+processes has its own rules block (plan 5: the process tools): it changes too.
    const l2 = leaseWorld({ record: { mode: 'lease' }, cwd: bound() });
    expect(await l2.run(['mode', 'lease+processes'])).toBe(0);
    expect(l2.err()).toContain(HINT);
    // A mode the control plane refused changed nothing.
    const refused = leaseWorld({ tty: false, record: { mode: 'per-exec' }, cwd: bound() });
    expect(await refused.run(['mode', 'lease'])).toBe(2);
    expect(refused.err()).not.toContain(HINT);
  });

  it('mode keeps the current idle timeout and cache drop', async () => {
    const record = { mode: 'lease', idleTimeoutS: 900, cacheDropS: 300 };
    const w = leaseWorld({ record });
    expect(await w.run(['mode', 'lease+processes', SBX])).toBe(0);
    expect(w.puts()).toEqual([{ mode: 'lease+processes', idleTimeoutS: 900, cacheDropS: 300 }]);
    // A flag wins over the record's; the other setting is still kept.
    const x = leaseWorld({ record });
    expect(await x.run(['mode', 'lease', SBX, '--idle-timeout', '120'])).toBe(0);
    expect(x.puts()).toEqual([{ mode: 'lease', idleTimeoutS: 120, cacheDropS: 300 }]);
    const y = leaseWorld({ record });
    expect(await y.run(['mode', 'lease', SBX, '--cache-drop', '60'])).toBe(0);
    expect(y.puts()).toEqual([{ mode: 'lease', idleTimeoutS: 900, cacheDropS: 60 }]);
  });

  it("mode sends set_mode with the PUT's token and prints the new epoch", async () => {
    const w = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0 } });
    expect(await w.run(['mode', 'lease', SBX])).toBe(0);
    expect(w.calls).toEqual([{ op: 'set_mode', token: 'smt-put', signal: true }]);
    expect(w.out()).toBe('mode lease (epoch 1)\n');
    expect(w.conns()).toEqual({ opened: 1, closed: 1 });
  });

  it('mode downgrade prints lease ended (mode_change)', async () => {
    const end = ev({ reason: 'mode_change' });
    const w = leaseWorld({
      record: { mode: 'lease', modeEpoch: 2 },
      lease: () => ({ ...APPLIED, mode: 'per-exec', pending: end }),
    });
    expect(await w.run(['mode', 'per-exec', SBX])).toBe(0);
    expect(w.out()).toBe('mode per-exec (epoch 3)\nlease ended (mode_change)\n');
    // The stdout line is the report: the end is marked seen, with no notice line (P4-R17).
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([]);
    expect(await w.run(['mode', 'per-exec', SBX])).toBe(0);
    expect(w.out()).toBe('mode per-exec (epoch 4)\n');
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([]);
  });

  it('mode lease+processes → lease prints the processes the downgrade stopped (plan 5, P5-R30)', async () => {
    const stopped = [
      proc({ state: 'killed', code: 15 }),
      proc({ id: '4', name: '', pid: 9, state: 'exited', code: 0 }),
    ];
    const w = leaseWorld({
      record: { mode: 'lease+processes', modeEpoch: 2 },
      lease: () => ({ ...ACTIVE, stopped }),
    });
    expect(await w.run(['mode', 'lease', SBX])).toBe(0);
    expect(w.out()).toBe(
      'mode lease (epoch 3)\nstopped 2 tracked processes: web (pid 412), p4 (pid 9)\n',
    );
    // A racing lease Exec did the stop (P5-R21): set_mode stopped nothing, and says nothing of it.
    const r = leaseWorld({
      record: { mode: 'lease+processes', modeEpoch: 2 },
      lease: () => ACTIVE,
    });
    expect(await r.run(['mode', 'lease', SBX])).toBe(0);
    expect(r.out()).toBe('mode lease (epoch 3)\n');
    // One stopped: singular (fix round 1).
    const one = leaseWorld({
      record: { mode: 'lease+processes', modeEpoch: 2 },
      lease: () => ({ ...ACTIVE, stopped: [proc()] }),
    });
    expect(await one.run(['mode', 'lease', SBX])).toBe(0);
    expect(one.out()).toBe('mode lease (epoch 3)\nstopped 1 tracked process: web (pid 412)\n');
    // The worker's names are sanitized.
    const x = leaseWorld({
      record: { mode: 'lease+processes' },
      lease: () => ({ ...ACTIVE, stopped: [proc({ name: 'w\u001b[2Jb' })] }),
    });
    expect(await x.run(['mode', 'lease', SBX])).toBe(0);
    expect(x.out()).not.toContain('\u001b');
  });

  it('mode whose connection cannot be opened says the mode is stored, but set_mode was not sent, exit 1 (plan-4 Task 8 m4)', async () => {
    // The token mint fails: the control plane's answer.
    const s = setup();
    const rec = sandbox({ mode: 'lease', modeEpoch: 1 });
    const cp = fakeCp({
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: rec }),
      [`PUT /v1/sandboxes/${SBX}/mode`]: () => ({
        status: 200,
        body: { sandbox: { ...rec, mode: 'per-exec', modeEpoch: 2 }, setModeToken: 'smt-put' },
      }),
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({
        status: 409,
        body: { error: 'sandbox_terminated', message: 'sandbox has expired', reason: 'expired' },
      }),
    });
    let opened = 0;
    expect(
      await sbxMain(['mode', 'per-exec', SBX], s.env, s.io, {
        home: s.home,
        fetchImpl: cp.fetchImpl,
        execFactory: () => {
          opened++;
          throw new Error('not dialled');
        },
      }),
    ).toBe(1);
    expect(opened).toBe(0);
    expect(s.io.errs.join('\n')).toContain(
      'sbx: mode per-exec stored (epoch 2), but set_mode was not sent',
    );
    expect(s.io.errs.join('\n')).toContain('sandbox has expired');
    expect(s.io.outs.join('')).toBe('');
    // The dial fails: the sandbox failure text.
    const f = setup();
    const cp2 = fakeCp({
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: rec }),
      [`PUT /v1/sandboxes/${SBX}/mode`]: () => ({
        status: 200,
        body: { sandbox: { ...rec, mode: 'per-exec', modeEpoch: 2 }, setModeToken: 'smt-put' },
      }),
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    expect(
      await sbxMain(['mode', 'per-exec', SBX], f.env, f.io, {
        home: f.home,
        fetchImpl: cp2.fetchImpl,
        execFactory: () => {
          throw new Error('bad exec endpoint');
        },
      }),
    ).toBe(1);
    expect(f.io.errs).toEqual([
      'sbx: mode per-exec stored (epoch 2), but set_mode was not sent',
      'sbx: sandbox failure: bad exec endpoint',
    ]);
  });

  it('mode retries without a carried idle timeout the deployment no longer allows (P4-R18)', async () => {
    const w = leaseWorld({
      record: { mode: 'lease', idleTimeoutS: 900 },
      putRefuses: (b) => (b.idleTimeoutS !== undefined ? 'idleTimeoutS' : undefined),
    });
    expect(await w.run(['mode', 'per-exec', SBX])).toBe(0);
    expect(w.puts()).toEqual([{ mode: 'per-exec', idleTimeoutS: 900 }, { mode: 'per-exec' }]);
    expect(w.err()).toContain(
      "idle timeout reset to the worker default: the deployment's ceiling no longer allows 900 s",
    );
    expect(w.out()).toBe('mode per-exec (epoch 2)\n');
    // One the user gave is the user's: refused, not retried.
    const x = leaseWorld({
      record: { mode: 'lease', idleTimeoutS: 900 },
      putRefuses: (b) => (b.idleTimeoutS !== undefined ? 'idleTimeoutS' : undefined),
    });
    expect(await x.run(['mode', 'per-exec', SBX, '--idle-timeout', '900'])).toBe(1);
    expect(x.puts()).toHaveLength(1);
    expect(x.err()).toContain('idleTimeoutS must be 30..600');
  });

  it('mode retries without only the carried setting the 400 names, keeping the others', async () => {
    const record = { mode: 'lease', idleTimeoutS: 900, cacheDropS: 1800 };
    const overCacheCeiling = (b: { cacheDropS?: number }) =>
      b.cacheDropS !== undefined && b.cacheDropS > 600 ? ('cacheDropS' as const) : undefined;
    // Both carried, only the cache drop above its lowered ceiling: the idle timeout is kept.
    const w = leaseWorld({ record, putRefuses: overCacheCeiling });
    expect(await w.run(['mode', 'lease', SBX])).toBe(0);
    expect(w.puts()).toEqual([
      { mode: 'lease', idleTimeoutS: 900, cacheDropS: 1800 },
      { mode: 'lease', idleTimeoutS: 900 },
    ]);
    expect(w.err()).toContain(
      "cache drop reset to the worker default: the deployment's ceiling no longer allows 1800 s",
    );
    expect(w.err()).not.toContain('idle timeout reset');
    // A given idle timeout is sent on the retry as given.
    const x = leaseWorld({ record, putRefuses: overCacheCeiling });
    expect(await x.run(['mode', 'lease', SBX, '--idle-timeout', '600'])).toBe(0);
    expect(x.puts()).toEqual([
      { mode: 'lease', idleTimeoutS: 600, cacheDropS: 1800 },
      { mode: 'lease', idleTimeoutS: 600 },
    ]);
    // Both above their ceilings: each is dropped in turn, and each is said.
    const y = leaseWorld({
      record,
      putRefuses: (b) =>
        b.idleTimeoutS !== undefined
          ? 'idleTimeoutS'
          : b.cacheDropS !== undefined
            ? 'cacheDropS'
            : undefined,
    });
    expect(await y.run(['mode', 'lease', SBX])).toBe(0);
    expect(y.puts()).toEqual([
      { mode: 'lease', idleTimeoutS: 900, cacheDropS: 1800 },
      { mode: 'lease', cacheDropS: 1800 },
      { mode: 'lease' },
    ]);
    expect(y.err()).toContain('idle timeout reset to the worker default');
    expect(y.err()).toContain('cache drop reset to the worker default');
    // A given cache drop the 400 names is the user's: refused, not retried.
    const z = leaseWorld({ record, putRefuses: overCacheCeiling });
    expect(await z.run(['mode', 'lease', SBX, '--cache-drop', '900'])).toBe(1);
    expect(z.puts()).toHaveLength(1);
    expect(z.err()).toContain('cacheDropS must be 30..600');
  });

  it('mode with an unreachable worker prints the pending line, exit 0', async () => {
    for (const code of ['unavailable', 'timeout'] as const) {
      const w = leaseWorld({
        record: { mode: 'per-exec', modeEpoch: 4 },
        lease: () => new LeaseControlError(code, 'no live worker'),
      });
      expect(await w.run(['mode', 'lease', SBX])).toBe(0);
      expect(w.out()).toBe(
        `mode lease stored (epoch 5); the worker could not be reached (${code}): it applies at the next command\n`,
      );
    }
  });

  it('mode retries a denied set_mode once with a minted token (R11)', async () => {
    let n = 0;
    const w = leaseWorld({
      record: { mode: 'lease' },
      lease: () => (n++ === 0 ? new LeaseControlError('denied', 'expired') : APPLIED),
    });
    expect(await w.run(['mode', 'per-exec', SBX])).toBe(0);
    expect(w.calls.map((c) => c.token)).toEqual(['smt-put', 'smt-1']);
  });

  it('a refused set_mode is exit 1: the mode is stored, and said so', async () => {
    const w = leaseWorld({
      record: { mode: 'lease' },
      lease: () => new LeaseControlError('failed', 'stale_mode: epoch 1 < 2', 'stale_mode: ...'),
    });
    expect(await w.run(['mode', 'per-exec', SBX])).toBe(1);
    expect(w.err()).toContain('sbx: mode per-exec stored (epoch 2), but set_mode failed (failed)');
  });

  it('Ctrl-C during set_mode prints the pending line and exits 130 (P4-R12)', async () => {
    const w = leaseWorld({ record: { mode: 'lease' }, lease: untilAborted });
    const p = w.run(['mode', 'per-exec', SBX]);
    await w.called(1);
    w.ac.abort();
    expect(await p).toBe(130);
    expect(w.out()).toBe(
      'mode per-exec stored (epoch 2); the worker could not be reached (cancelled): it applies at the next command\n',
    );
    expect(w.conns()).toEqual({ opened: 1, closed: 1 });
  });

  it('mode is a usage error without a valid mode, or with too many arguments', async () => {
    const w = leaseWorld();
    expect(await w.run(['mode'])).toBe(2);
    expect(w.err()).toContain('sbx: mode needs a mode: per-exec, lease or lease+processes');
    expect(await w.run(['mode', 'bogus', SBX])).toBe(2);
    expect(w.err()).toContain(
      "sbx: the mode must be one of per-exec, lease, lease+processes (got 'bogus')",
    );
    expect(await w.run(['mode', 'lease', SBX, 'extra'])).toBe(2);
    expect(await w.run(['mode', 'lease', SBX, '--json'])).toBe(2);
    expect(w.cp.calls).toEqual([]);
  });
});

describe('mocactl sbx reset (spec §8.3)', () => {
  it('reset ends the lease', async () => {
    const start = ev({ state: 'start', atUnixMs: 1_800_000_000_000 });
    const resetEnd = ev({ reason: 'reset' });
    let reset = false;
    const w = leaseWorld({
      lease: (op) => {
        if (op === 'reset') reset = true;
        return reset ? { ...APPLIED, pending: resetEnd } : { ...ACTIVE, pending: start };
      },
    });
    expect(await w.run(['reset', SBX])).toBe(0);
    expect(w.calls.map((c) => c.op)).toEqual(['status', 'reset']);
    expect(w.calls.every((c) => c.signal)).toBe(true);
    expect(w.out()).toBe('lease ended (reset)\n');
    // The stdout line reports the end: no notice for it, nor for the start beside it (P4-R17).
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([]);
    // Marked seen: a later get does not show it either.
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([]);
  });

  it('reset hides only the end it reports: another end of the same reason and minute still prints', async () => {
    // Two different events (their at_unix_ms differ), with the same reason and the same HH:MM.
    const earlier = ev({ reason: 'reset', atUnixMs: 1_800_000_100_000 });
    const own = ev({ reason: 'reset', atUnixMs: earlier.atUnixMs + 1000 });
    expect(leaseNotice(own, Date.now())).toBe(leaseNotice(earlier, Date.now()));
    const w = leaseWorld({
      lease: (op) =>
        op === 'status' ? { ...ACTIVE, pending: earlier } : { ...APPLIED, pending: own },
    });
    expect(await w.run(['reset', SBX])).toBe(0);
    expect(w.out()).toBe('lease ended (reset)\n');
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([
      leaseNotice(earlier, Date.now()),
    ]);
    // Both marked seen: neither prints again.
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([]);
  });

  it('get shows the idle lifetime row only when the record carries one (#770)', async () => {
    const w = leaseWorld({ lease: () => APPLIED, record: { idleLifetimeS: 604_800 } });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toMatch(/^lifetime {6}7 d without use$/m);
    const o = leaseWorld({ lease: () => APPLIED });
    expect(await o.run(['get', SBX])).toBe(0);
    expect(o.out()).not.toContain('lifetime');
    expect(o.out()).not.toContain('undefined');
  });

  it('reset with no lease', async () => {
    const w = leaseWorld({ lease: () => APPLIED });
    expect(await w.run(['reset', SBX])).toBe(0);
    expect(w.calls.map((c) => c.op)).toEqual(['status']);
    expect(w.out()).toBe('no lease\n');
    // A per-exec sandbox has no lease to ask about: no lease call at all (P4-R9).
    const p = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0 } });
    expect(await p.run(['reset', SBX])).toBe(0);
    expect(p.calls).toEqual([]);
    expect(p.out()).toBe('no lease\n');
  });

  it('a reset the worker refuses is exit 1, with its code', async () => {
    const w = leaseWorld({
      lease: (op) => (op === 'status' ? ACTIVE : new LeaseControlError('busy', 'busy: in flight')),
    });
    expect(await w.run(['reset', SBX])).toBe(1);
    expect(w.err()).toContain('sbx: reset failed (busy): busy: in flight');
  });

  it('Ctrl-C during reset exits 130 (P4-R12)', async () => {
    const w = leaseWorld({
      lease: (op, t, o) => (op === 'status' ? ACTIVE : untilAborted(op, t, o)),
    });
    const p = w.run(['reset', SBX]);
    await w.called(2);
    w.ac.abort();
    expect(await p).toBe(130);
    expect(w.out()).toBe('');
    expect(w.conns()).toEqual({ opened: 1, closed: 1 });
  });
});

describe('mocactl sbx get (spec §5, §8.2)', () => {
  /** The rows before the mode, for the fixture's live sandbox at GET_NOW_S. */
  const HEAD_ROWS = [
    `id            ${SBX}`,
    'name          web',
    'owner         github:1',
    'template      node22',
    `build         ${BUILD} (${BUILD_HANDLE}, default)`,
    'memory        2048 MiB',
    'vcpus         2',
    'state         ready',
    'created       2027-01-15T08:00:00Z (2 d ago)',
    'expires       2027-01-22T08:00:00Z (in 5 d)',
  ].join('\n');

  it('get shows mode and lease state', async () => {
    const w = leaseWorld({ record: { mode: 'lease', modeEpoch: 3, idleTimeoutS: 900 } });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toBe(
      [
        HEAD_ROWS,
        'mode          lease (one VM kept between commands until the idle timeout)',
        'epoch         3 (raised by each accepted mode change)',
        'idle timeout  900 s',
        'cache drop    worker default',
        'lease         active (age 42 s)',
        '',
      ].join('\n'),
    );
    expect(w.calls.map((c) => c.op)).toEqual(['status']);
    const c = leaseWorld({ record: { mode: 'lease', cacheDropS: 120 } });
    expect(await c.run(['get', SBX])).toBe(0);
    expect(c.out()).toContain('cache drop    120 s\n');
    const d = leaseWorld({ record: { mode: 'lease' }, lease: () => APPLIED });
    expect(await d.run(['get', SBX])).toBe(0);
    expect(d.out()).toContain('idle timeout  worker default\n');
    expect(d.out()).toContain('lease         none\n');
    // A status that fails is shown, not a failed get.
    const u = leaseWorld({ lease: () => new LeaseControlError('unavailable', 'no worker') });
    expect(await u.run(['get', SBX])).toBe(0);
    expect(u.out()).toContain('lease         unknown (unavailable)\n');
    // A per-exec sandbox: no lease call (P4-R9).
    const p = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0 } });
    expect(await p.run(['get', SBX])).toBe(0);
    expect(p.out()).toContain('lease         none (per-exec sandboxes have no lease)\n');
    expect(p.calls).toEqual([]);
    expect(p.conns().opened).toBe(0);
  });

  it('get shows the effective idle timeout and cache drop of a live lease (#1254)', async () => {
    // The record stores 0 (worker default); the live lease carries the resolved values.
    const w = leaseWorld({
      record: { mode: 'lease', idleTimeoutS: 0, cacheDropS: 0 },
      lease: () => ({ ...ACTIVE, idleTimeoutS: 300, effectiveCacheDropS: 30 }),
    });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toContain('idle timeout  300 s\n');
    expect(w.out()).toContain('cache drop    30 s\n');
    // The worker clamps an owner's stored value: the effective one wins.
    const c = leaseWorld({
      record: { mode: 'lease', idleTimeoutS: 900, cacheDropS: 1800 },
      lease: () => ({ ...ACTIVE, idleTimeoutS: 600, effectiveCacheDropS: 30 }),
    });
    expect(await c.run(['get', SBX])).toBe(0);
    expect(c.out()).toContain('idle timeout  600 s\n');
    expect(c.out()).toContain('cache drop    30 s\n');
  });

  it('get of a per-exec sandbox explains its mode and shows no lease settings (#1255)', async () => {
    // Stored values too: a per-exec sandbox keeps them for a later upgrade, unused until then.
    const p = leaseWorld({
      record: { mode: 'per-exec', modeEpoch: 0, idleTimeoutS: 900, cacheDropS: 120 },
    });
    expect(await p.run(['get', SBX])).toBe(0);
    expect(p.out()).toBe(
      [
        HEAD_ROWS,
        'mode          per-exec (a fresh VM for every command; only /workspace is kept)',
        'epoch         0 (raised by each accepted mode change)',
        'idle timeout  900 s (used once in a lease mode)',
        'cache drop    120 s (used once in a lease mode)',
        'lease         none (per-exec sandboxes have no lease)',
        '',
      ].join('\n'),
    );
  });

  it('get prints (unknown) for a time the record leaves out or that is not a date (#1257)', async () => {
    // An older control plane may leave createdAt out: get worked before it printed times. NaN goes
    // over the wire as null, as JSON has no NaN.
    for (const bad of [undefined, null, Number.NaN, 1e20]) {
      const w = leaseWorld({ record: { mode: 'per-exec', createdAt: bad, expiresAt: bad } });
      expect(await w.run(['get', SBX])).toBe(0);
      expect(w.out()).toContain('created       (unknown)\nexpires       (unknown)\n');
    }
    // An older control plane that leaves out owner and state: (unknown), not a TypeError.
    const o = leaseWorld({ record: { mode: 'per-exec', owner: undefined, state: undefined } });
    expect(await o.run(['get', SBX])).toBe(0);
    expect(o.out()).toContain('owner         (unknown)\n');
    expect(o.out()).toContain('state         (unknown)\n');
    // An end time that is not a date falls back to a deadline that has passed...
    const t = leaseWorld({
      record: {
        mode: 'per-exec',
        state: 'terminated',
        reason: 'expired',
        terminatedAt: 1e20,
        expiresAt: GET_NOW_S - 3600,
      },
    });
    expect(await t.run(['get', SBX])).toBe(0);
    expect(t.out()).toContain('ended         2027-01-17T07:00:00Z (1 h ago)\n');
    // ...and with neither a valid end time nor a deadline (null counts as 0 in `<=`), no ended row.
    for (const terminatedAt of [null, 1e20]) {
      const n = leaseWorld({
        record: {
          mode: 'per-exec',
          state: 'terminated',
          reason: 'deleted',
          terminatedAt,
          expiresAt: null,
        },
      });
      expect(await n.run(['get', SBX])).toBe(0);
      expect(n.out()).not.toMatch(/^(ended|expires) /m);
    }
  });

  it('get keeps each server string on its own row, so a name cannot forge one (#1257)', async () => {
    const w = leaseWorld({
      record: {
        mode: 'per-exec',
        // A terminal escape too: sanitizeCell strips it (it is sanitizeRemote, then one line).
        name: 'x\nlease         none\x1b]0;pwned\x07\x1b[2J',
        owner: 'github:1\tx',
        template: 'node22\nmode          lease',
      },
    });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toContain('name          x lease         none\nowner         github:1 x\n');
    expect(w.out()).toContain('template      node22 mode          lease\n');
    expect(w.out().match(/^lease /gm)).toHaveLength(1);
    expect(w.out().match(/^mode /gm)).toHaveLength(1);
  });

  it('get shows an unnamed sandbox, and an ended one by its end rather than its deadline (#1255)', async () => {
    const n = leaseWorld({ record: { mode: 'per-exec', name: null } });
    expect(await n.run(['get', SBX])).toBe(0);
    expect(n.out()).toContain('name          (none)\n');
    // Deleted a day ago: the end, never the deadline still ahead.
    const d = leaseWorld({
      record: {
        mode: 'per-exec',
        state: 'terminated',
        reason: 'deleted',
        terminatedAt: GET_NOW_S - 86_400,
      },
    });
    expect(await d.run(['get', SBX])).toBe(0);
    expect(d.out()).toContain(
      'state         terminated (deleted)\n' +
        'created       2027-01-15T08:00:00Z (2 d ago)\n' +
        'ended         2027-01-16T08:00:00Z (1 d ago)\n' +
        'mode ',
    );
    expect(d.out()).not.toContain('expires');
    // Expired, with no terminatedAt: it ended at its deadline.
    const e = leaseWorld({
      record: {
        mode: 'per-exec',
        state: 'terminated',
        reason: 'expired',
        expiresAt: GET_NOW_S - 3600,
      },
      now: GET_NOW_S * 1000,
    });
    expect(await e.run(['get', SBX])).toBe(0);
    expect(e.out()).toContain('state         terminated (expired)\n');
    expect(e.out()).toContain('ended         2027-01-17T07:00:00Z (1 h ago)\n');
    // Ended with no end time and a deadline still ahead: no time it cannot know.
    const u = leaseWorld({ record: { mode: 'per-exec', state: 'terminated', reason: 'deleted' } });
    expect(await u.run(['get', SBX])).toBe(0);
    expect(u.out()).not.toMatch(/^(ended|expires) /m);
    // A live record past its deadline is clock skew: still live, the relative text matching the time.
    const k = leaseWorld({ record: { mode: 'per-exec', expiresAt: GET_NOW_S - 3600 } });
    expect(await k.run(['get', SBX])).toBe(0);
    expect(k.out()).toContain('state         ready\n');
    expect(k.out()).toContain('expires       2027-01-17T07:00:00Z (1 h ago)\n');
  });

  it("get shows the sandbox's build, and its memory and vCPUs from the build (#1260)", async () => {
    const w = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0 } });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toContain(
      `template      node22\nbuild         ${BUILD} (${BUILD_HANDLE}, default)\n` +
        'memory        2048 MiB\nvcpus         2\nstate ',
    );
    // One lookup, of the sandbox's own build (not the template's default).
    expect(
      w.cp.calls.filter((c) => c.path.startsWith('/v1/templates/')).map((c) => c.path),
    ).toEqual([`/v1/templates/node22/builds/${encodeURIComponent(BUILD)}`]);
    // A build no tag names, and an imported one (its handle is its build id): the id alone.
    const u = leaseWorld({
      record: { mode: 'per-exec', modeEpoch: 0 },
      build: () => ({
        status: 200,
        body: { ...BUILD_BODY, tags: [], spec: { guest_mb: 4096, vcpus: 4 } },
      }),
    });
    expect(await u.run(['get', SBX])).toBe(0);
    expect(u.out()).toContain(
      `build         ${BUILD} (${BUILD_HANDLE})\nmemory        4096 MiB\nvcpus         4\n`,
    );
    const i = leaseWorld({
      record: { mode: 'per-exec', modeEpoch: 0 },
      build: () => ({ status: 200, body: { ...BUILD_BODY, handle: BUILD, tags: [] } }),
    });
    expect(await i.run(['get', SBX])).toBe(0);
    expect(i.out()).toContain(`build         ${BUILD}\nmemory        2048 MiB\n`);
    // A build string from the server is one cell: it cannot forge a row.
    const f = leaseWorld({
      record: { mode: 'per-exec', modeEpoch: 0 },
      build: () => ({ status: 200, body: { ...BUILD_BODY, tags: ['x\nmode          lease'] } }),
    });
    expect(await f.run(['get', SBX])).toBe(0);
    expect(f.out().match(/^mode /gm)).toHaveLength(1);
  });

  it('get prints (unknown) for the size when the build lookup fails, and still exits 0 (#1260)', async () => {
    for (const build of [
      () => ({ status: 404, body: { error: 'not_found', message: 'no such build' } }),
      () => ({ status: 500, body: { error: 'internal' } }),
      () => new TypeError('fetch failed'),
      // A build without a spec (an older control plane): its size is not known.
      () => ({ status: 200, body: { ...BUILD_BODY, spec: undefined } }),
    ]) {
      const w = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0 }, build });
      expect(await w.run(['get', SBX])).toBe(0);
      expect(w.out()).toMatch(
        new RegExp(`^build         ${BUILD}(?: \\(${BUILD_HANDLE}, default\\))?\n`, 'm'),
      );
      expect(w.out()).toContain('memory        (unknown)\nvcpus         (unknown)\n');
      expect(w.out()).toContain('lease         none (per-exec sandboxes have no lease)\n');
    }
    // A sandbox from before builds were recorded (null), or an older control plane (absent): no
    // lookup.
    for (const buildId of [null, undefined]) {
      const n = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0, buildId } });
      expect(await n.run(['get', SBX])).toBe(0);
      expect(n.out()).toContain(
        'build         (not recorded)\nmemory        (unknown)\nvcpus         (unknown)\n',
      );
      expect(n.cp.calls.some((c) => c.path.startsWith('/v1/templates/'))).toBe(false);
    }
  });

  it('get --json', async () => {
    const w = leaseWorld({ record: { mode: 'lease', modeEpoch: 3 } });
    expect(await w.run(['get', SBX, '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual({
      sandbox: { ...w.rec() },
      lease: ACTIVE,
    });
    const p = leaseWorld({ record: { mode: 'per-exec', modeEpoch: 0 } });
    expect(await p.run(['get', SBX, '--json'])).toBe(0);
    expect(JSON.parse(p.out())).toEqual({ sandbox: p.rec(), lease: null });
    const u = leaseWorld({ lease: () => new LeaseControlError('timeout', 'slow') });
    expect(await u.run(['get', SBX, '--json'])).toBe(0);
    expect(JSON.parse(u.out()).lease).toEqual({ error: 'timeout' });
    // --json is the record as the API answers it, buildId included: no build lookup (#1260).
    expect(JSON.parse(w.out()).sandbox.buildId).toBe(BUILD);
    for (const x of [w, p, u]) {
      expect(x.cp.calls.some((c) => c.path.startsWith('/v1/templates/'))).toBe(false);
    }
  });

  it('get lists the tracked processes of a lease+processes sandbox (plan 5)', async () => {
    const processes = [
      proc(),
      proc({ id: '4', name: 'p4', pid: 9, state: 'exited', code: 1, ageMs: 4_999, memoryBytes: 0 }),
    ];
    const w = leaseWorld({
      record: { mode: 'lease+processes', modeEpoch: 3 },
      lease: () => ({ ...ACTIVE, mode: 'lease+processes', processes }),
    });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toBe(
      [
        HEAD_ROWS,
        'mode          lease+processes (one VM kept between commands, background processes too)',
        'epoch         3 (raised by each accepted mode change)',
        'idle timeout  worker default',
        'cache drop    worker default',
        'lease         active (age 42 s)',
        'processes     p3 web (pid 412): running, 2m10s, 12.5 MiB',
        '              p4 (pid 9): exited(1), 0.0 MiB',
        // The worker's mirror, refreshed by each call (P5-R38): a status touches no guest.
        '              (as of the last call)',
        '',
      ].join('\n'),
    );
    expect(await w.run(['get', SBX, '--json'])).toBe(0);
    expect(JSON.parse(w.out()).lease.processes).toEqual(processes);
    // None tracked: said so, at lease+processes only.
    const n = leaseWorld({ record: { mode: 'lease+processes' } });
    expect(await n.run(['get', SBX])).toBe(0);
    expect(n.out()).toContain('lease         active (age 42 s)\nprocesses     none\n');
    const l = leaseWorld({ record: { mode: 'lease' } });
    expect(await l.run(['get', SBX])).toBe(0);
    expect(l.out()).not.toContain('processes    ');
    // A failed status: the processes are as unknown as the lease.
    const u = leaseWorld({
      record: { mode: 'lease+processes' },
      lease: () => new LeaseControlError('unavailable', 'no worker'),
    });
    expect(await u.run(['get', SBX])).toBe(0);
    expect(u.out()).toContain('lease         unknown (unavailable)\n');
    expect(u.out()).not.toContain('processes    ');
  });

  it("get lists the live lease's sessions, and nothing from a worker that sends none", async () => {
    const idle = { in_turn: 'lease_idle', after_turn: 'default', waiting: 'lease_idle' };
    const sessions = [
      {
        sessionId: '',
        state: 'unknown',
        inTurnS: 300,
        afterTurnS: 60,
        waitingS: 300,
        source: idle,
      },
      {
        sessionId: 'mcp-1\nforged',
        state: 'after_turn',
        inTurnS: 120,
        afterTurnS: 0,
        waitingS: 300,
        source: { ...idle, in_turn: 'default' },
      },
    ];
    const w = leaseWorld({ record: { mode: 'lease' }, lease: () => ({ ...ACTIVE, sessions }) });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.out()).toContain(
      [
        'lease         active (age 42 s)',
        'sessions      (untagged) unknown: in_turn idle timeout, after_turn 60 s, waiting idle timeout',
        '              mcp-1 forged after_turn: in_turn 120 s, after_turn off, waiting idle timeout',
        '',
      ].join('\n'),
    );
    const old = leaseWorld({ record: { mode: 'lease' } });
    expect(await old.run(['get', SBX])).toBe(0);
    expect(old.out()).not.toContain('sessions');
  });

  it('get on a lease sandbox mints with activity: false, its set-mode re-send too', async () => {
    const w = leaseWorld({
      record: { mode: 'lease', modeEpoch: 1 },
      lease: (op) => (op === 'status' ? { ...APPLIED, epochKnown: false } : ACTIVE),
    });
    expect(await w.run(['get', SBX])).toBe(0);
    const mints = w.cp.calls.filter(
      (c) =>
        c.path === `/v1/sandboxes/${SBX}/token` || c.path === `/v1/sandboxes/${SBX}/mode-token`,
    );
    expect(mints.map((c) => c.path.split('/').pop())).toEqual(['token', 'mode-token']);
    // On the wire: the body the control plane received.
    expect(mints.map((c) => c.body)).toEqual([{ activity: false }, { activity: false }]);
  });

  it('get mints no activity anywhere, on the denied retry of its set_mode too', async () => {
    let sent = 0;
    const w = leaseWorld({
      record: { mode: 'lease', modeEpoch: 1 },
      lease: (op) => {
        if (op === 'status') return { ...APPLIED, epochKnown: false };
        return ++sent === 1 ? new LeaseControlError('denied', 'stale') : ACTIVE;
      },
    });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.modeMints()).toBe(2);
    const mints = w.cp.calls.filter(
      (c) =>
        c.path === `/v1/sandboxes/${SBX}/token` || c.path === `/v1/sandboxes/${SBX}/mode-token`,
    );
    expect(mints.length).toBeGreaterThanOrEqual(3);
    for (const m of mints) expect(m.body).toEqual({ activity: false });
  });

  it('get re-sends set_mode on an unknown epoch', async () => {
    const w = leaseWorld({
      record: { mode: 'lease', modeEpoch: 1 },
      lease: (op) => (op === 'status' ? { ...APPLIED, epochKnown: false } : ACTIVE),
    });
    expect(await w.run(['get', SBX])).toBe(0);
    // A token for the record's mode and epoch, minted now and sent once (M8).
    expect(w.modeMints()).toBe(1);
    expect(w.calls.map((c) => [c.op, c.token])).toEqual([
      ['status', undefined],
      ['set_mode', 'smt-1'],
    ]);
    expect(w.err()).toContain('re-sent mode lease: applied');
    // The status shown is the one after the re-send.
    expect(w.out()).toContain('lease         active (age 42 s)\n');
    const p = leaseWorld({
      lease: (op) =>
        op === 'status'
          ? { ...APPLIED, epochKnown: false }
          : new LeaseControlError('unavailable', 'gone'),
    });
    expect(await p.run(['get', SBX])).toBe(0);
    // The pending line is create's (review #4569829068).
    expect(p.err()).toContain(
      `sbx: lease pending (unavailable): the sandbox runs per-Exec until "mocactl sbx get ${SBX}" re-sends the mode`,
    );
    expect(p.err()).not.toContain('re-sent mode lease: pending');
    // A known epoch is not re-sent.
    const k = leaseWorld();
    expect(await k.run(['get', SBX])).toBe(0);
    expect(k.modeMints()).toBe(0);
    expect(k.calls.map((c) => c.op)).toEqual(['status']);
  });

  it("get --json says a re-sent set_mode's hard failure, as create --json does (review #4569829068)", async () => {
    const w = leaseWorld({
      lease: (op) =>
        op === 'status'
          ? { ...APPLIED, epochKnown: false }
          : new LeaseControlError(
              'failed',
              'stale_mode: epoch 1 is below the stored 2',
              'stale_mode: x',
            ),
    });
    expect(await w.run(['get', SBX, '--json'])).toBe(1);
    const j = JSON.parse(w.out());
    expect(j.setMode).toEqual({
      error: 'set_mode failed (failed): stale_mode: epoch 1 is below the stored 2',
    });
    expect(j.lease).toMatchObject({ epochKnown: false });
    // Pending and applied keep their outcome.
    const p = leaseWorld({
      lease: (op) =>
        op === 'status'
          ? { ...APPLIED, epochKnown: false }
          : new LeaseControlError('unavailable', 'gone'),
    });
    expect(await p.run(['get', SBX, '--json'])).toBe(0);
    expect(JSON.parse(p.out()).setMode).toEqual({ outcome: 'pending', code: 'unavailable' });
  });

  it('an unseen notice prints once across two get calls', async () => {
    const end = ev({ reason: 'idle' });
    let pending = end;
    const w = leaseWorld({ lease: () => ({ ...ACTIVE, pending }) });
    expect(await w.run(['get', SBX])).toBe(0);
    const notice = leaseNotice(end, Date.now())!;
    expect(notice).toContain('[sandbox] guest restarted (idle, ');
    expect(w.io.errs).toContain(notice);
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.io.errs).not.toContain(notice);
    // Stored per sandbox, in the sbx state directory.
    const store = JSON.parse(
      readFileSync(join(w.paths.stateDir, 'sbx', 'notices.json'), 'utf8'),
    ) as Record<string, number>;
    expect(store).toEqual({ [SBX]: end.atUnixMs });
    // A newer event prints again.
    pending = ev({ atUnixMs: end.atUnixMs + 60_000, reason: 'memory_reclaim' });
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.io.errs.filter((l) => l.startsWith('[sandbox]'))).toEqual([
      leaseNotice(pending, Date.now()),
    ]);
  });

  it('a corrupt notices.json does not fail get: it reads as empty', async () => {
    const end = ev({ reason: 'idle' });
    const w = leaseWorld({ lease: () => ({ ...ACTIVE, pending: end }) });
    const file = join(w.paths.stateDir, 'sbx', 'notices.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{not json');
    expect(await w.run(['get', SBX])).toBe(0);
    expect(w.io.errs).toContain(leaseNotice(end, Date.now()));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ [SBX]: end.atUnixMs });
  });
});
