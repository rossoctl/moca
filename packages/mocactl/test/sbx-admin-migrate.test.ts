import { describe, expect, it } from 'vitest';
import { sbxMain, sbxPaths } from '../src/sbx/cli.js';
import { COPY_REFUSED, MIGRATION_REFUSED, MOVE_REFUSED } from '../src/sbx/admin-migrate.js';
import { DRAIN_HOLD } from '../src/sbx/unavailable.js';
import { saveAuth } from '../src/config.js';
import { fakeCp, LOGIN, setup, URL_ } from './helpers/sbx.js';

// `mocactl sbx admin migrate|migrations|move|clear-copy` (host failover plan 5 D7, D8, D10, #1454):
// a declared worker's migration to a store build, its undo and cancel; one build's move; and the
// clear of a host's sticky incompatible copy.

const NOW = 1_757_000_000;
const id = (c: string) => `sha256:${c.repeat(64)}`;
const enc = encodeURIComponent;
const RECORD = `sha256:${'r'.repeat(64)}`;
const SBX_DISCOVERY = { profile: 'sandbox', execEndpoint: 'sbx-exec.example.invalid:443' };

const migration = (over: Record<string, unknown> = {}) => ({
  worker: 'hf5_default_2',
  host: 'hf5-b',
  from: { template: 'default-b', buildId: 'imported:hf5_default_2' },
  to: { template: 'default', buildId: id('b'), worker: 'sbx_default_bbbbbbbbbbbb', ownerEpoch: 3 },
  graceSeconds: 60,
  since: NOW - 30,
  by: 'github:1',
  state: 'draining',
  keys: null,
  reason: null,
  drainedAt: null,
  attempt: 1,
  ...over,
});

/** A fake clock the waits run on: each sleep advances it, and is recorded. */
function clock() {
  let t = NOW * 1000;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    slept,
  };
}

const run = async (argv: string[], routes: Parameters<typeof fakeCp>[0]) => {
  const { home, env, io } = setup();
  const cp = fakeCp(routes);
  const k = clock();
  const code = await sbxMain(argv, env, io, {
    home,
    fetchImpl: cp.fetchImpl,
    sleep: k.sleep,
    now: k.now,
  });
  return {
    code,
    out: io.outs.join(''),
    err: io.errs.join('\n'),
    calls: cp.calls,
    slept: k.slept,
  };
};

/** GET /v1/admin/migrations answering each list in turn, the last one for good. */
const listing = (...lists: Record<string, unknown>[][]) => {
  let n = 0;
  return {
    'GET /v1/admin/migrations': () => ({
      status: 200,
      body: { migrations: lists[Math.min(n++, lists.length - 1)] },
    }),
  };
};

const refusal =
  (error: string, reason: string, message = 'refused') =>
  () => ({
    status: 409,
    body: { error, reason, message },
  });

describe('mocactl sbx admin migrate', () => {
  it('sends the worker, and --to, --host and --grace when given; prints the migration', async () => {
    const { code, out, err, calls } = await run(
      [
        'admin',
        'migrate',
        'hf5_default_2',
        '--to',
        'b-x',
        '--host',
        'hf5-b',
        '--grace',
        '90',
        '--yes',
      ],
      {
        'POST /v1/admin/migrations': () => ({
          status: 200,
          body: { migration: migration({ graceSeconds: 90 }), record: RECORD },
        }),
      },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/v1/admin/migrations',
        body: { worker: 'hf5_default_2', to: 'b-x', host: 'hf5-b', graceSeconds: 90 },
      }),
    ]);
    expect(err).toContain('sbx: admin write to https://sbx-api.example.invalid');
    expect(out).toBe(
      'hf5_default_2: migrating on hf5-b to default build sha256:bbbbbbbbbbbb (worker sbx_default_bbbbbbbbbbbb), attempt 1, grace 90 s; ' +
        'its sandboxes wait (503 migrating) until it is done\n' +
        "follow it with 'mocactl sbx admin migrations', or run it with --wait\n",
    );
  });

  it('with no flag sends the worker alone (the default target and grace); --json prints the answer', async () => {
    const body = { migration: migration(), record: RECORD };
    const { code, out, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--yes', '--json'],
      {
        'POST /v1/admin/migrations': () => ({ status: 200, body }),
      },
    );
    expect(code).toBe(0);
    expect(calls[0]!.body).toEqual({ worker: 'hf5_default_2' });
    expect(JSON.parse(out)).toEqual(body);
  });

  it('--wait follows the migration to done, saying each step, on the fake API (no clock)', async () => {
    const { code, out, err, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--yes', '--wait'],
      {
        'POST /v1/admin/migrations': () => ({
          status: 200,
          body: { migration: migration(), record: RECORD },
        }),
        ...listing(
          [migration()],
          [migration({ drainedAt: NOW })],
          [migration({ drainedAt: NOW })],
          [migration({ state: 'moved', drainedAt: NOW, keys: ['k1', 'k2'] })],
          [migration({ state: 'done', drainedAt: NOW, keys: ['k1', 'k2'], endedAt: NOW + 9 })],
        ),
      },
    );
    expect(code).toBe(0);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(5);
    expect(err.split('\n').filter((l) => l.startsWith('hf5_default_2:'))).toEqual([
      "hf5_default_2: draining: its host's agent drains, stops and disables the old worker",
      'hf5_default_2: drained and stopped at 2025-09-04T15:33:20Z: its workspaces are moving',
      'hf5_default_2: its 2 workspaces moved: the records are being rewritten',
    ]);
    expect(out).toContain(
      'hf5_default_2: done: its sandboxes run on sbx_default_bbbbbbbbbbbb (default build sha256:bbbbbbbbbbbb)\n',
    );
  });

  it('without --yes previews the start (it drains a live worker), and posts nothing', async () => {
    const { code, out, err, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--host', 'hf5-b', '--grace', '90'],
      { 'POST /v1/admin/migrations': () => ({ status: 200, body: {} }) },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(out).toBe(
      "would migrate hf5_default_2 on hf5-b to the kept-active replica of its template, else of default, that its host owns: its host's agent drains, stops and disables hf5_default_2 (commands in flight get 90 s), then moves each workspace into the target's shared root\n" +
        "meanwhile its sandboxes wait (503 migrating); each one's record names the target once its files are moved, and a failure moves them back and starts hf5_default_2 again\n",
    );
    expect(err).toContain('sbx: preview: nothing changed: run again with --yes to start it');
    const j = await run(['admin', 'migrate', 'hf5_default_2', '--to', 'b-x', '--json'], {});
    expect(JSON.parse(j.out)).toEqual({
      preview: true,
      worker: 'hf5_default_2',
      to: 'b-x',
    });
  });

  it('--wait reads again after a 5xx or a lost control plane, sleeping its Retry-After (default 30 s)', async () => {
    let n = 0;
    const answers: (() => unknown)[] = [
      () => ({
        status: 503,
        body: { error: 'redis_unavailable' },
        headers: { 'retry-after': '7' },
      }),
      () => new TypeError('fetch failed'),
      () => ({ status: 200, body: { migrations: [migration({ state: 'done', keys: ['k'] })] } }),
    ];
    const { code, slept, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--yes', '--wait'],
      {
        'POST /v1/admin/migrations': () => ({
          status: 200,
          body: { migration: migration(), record: RECORD },
        }),
        'GET /v1/admin/migrations': () => answers[Math.min(n++, 2)]!() as never,
      },
    );
    expect(code).toBe(0);
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(3);
    expect(slept.slice(0, 2)).toEqual([7_000, 30_000]);
  });

  it('--wait --json prints one final document, as templates activate --wait --json does', async () => {
    const final = migration({ state: 'done', keys: ['k1'], drainedAt: NOW, endedAt: NOW + 9 });
    const { code, out } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--yes', '--wait', '--json'],
      {
        'POST /v1/admin/migrations': () => ({
          status: 200,
          body: { migration: migration(), record: RECORD },
        }),
        ...listing([migration()], [final]),
      },
    );
    expect(code).toBe(0);
    expect(out.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(out)).toEqual({ migration: final, record: RECORD });
  });

  it('--wait ends 1 on failed, with the reason; the old worker serves again', async () => {
    const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--yes', '--wait'], {
      'POST /v1/admin/migrations': () => ({
        status: 200,
        body: { migration: migration(), record: RECORD },
      }),
      ...listing([migration({ state: 'failed', reason: 'worker_too_old' })]),
    });
    expect(code).toBe(1);
    expect(err).toContain(
      'sbx: hf5_default_2: failed: worker_too_old; the old worker serves again (nothing moved stays moved)',
    );
  });

  it('--wait names a refusal reason in words when the migration failed with one', async () => {
    const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--yes', '--wait'], {
      'POST /v1/admin/migrations': () => ({
        status: 200,
        body: { migration: migration(), record: RECORD },
      }),
      ...listing([migration({ state: 'failed', reason: 'stale' })]),
    });
    expect(code).toBe(1);
    expect(err).toContain(`failed: stale (${MIGRATION_REFUSED.stale})`);
  });

  it('--wait gives up past --timeout (exit 5), the migration going on', async () => {
    const { code, err, slept } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--yes', '--wait', '--timeout', '12'],
      {
        'POST /v1/admin/migrations': () => ({
          status: 200,
          body: { migration: migration(), record: RECORD },
        }),
        ...listing([migration()]),
      },
    );
    expect(code).toBe(5);
    expect(slept).toEqual([5_000, 5_000, 2_000]);
    expect(err).toContain('sbx: timed out after 12 s waiting for hf5_default_2 to be migrated');
  });

  it('--wait stops, exit 1, when another attempt replaces the one it follows', async () => {
    const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--yes', '--wait'], {
      'POST /v1/admin/migrations': () => ({
        status: 200,
        body: { migration: migration(), record: RECORD },
      }),
      ...listing([migration({ attempt: 2, state: 'undoing' })]),
    });
    expect(code).toBe(1);
    expect(err).toContain(
      'sbx: hf5_default_2: now attempt 2 (undoing): another start or undo replaced the one followed here',
    );
  });

  it('--wait fails when the migration is no longer listed', async () => {
    const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--yes', '--wait'], {
      'POST /v1/admin/migrations': () => ({
        status: 200,
        body: { migration: migration(), record: RECORD },
      }),
      ...listing([]),
    });
    expect(code).toBe(1);
    expect(err).toContain('sbx: hf5_default_2: no migration of it is listed any more');
  });

  it('a refusal names its reason in words', async () => {
    for (const reason of ['not_shared', 'relay_unchecked', 'host_busy', 'migration_open']) {
      const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--yes'], {
        'POST /v1/admin/migrations': refusal('migration_refused', reason, 'not migrated'),
      });
      expect(code, reason).toBe(1);
      expect(err, reason).toContain('not migrated');
      expect(err, reason).toContain(
        `sbx: migration_refused ${reason}: ${MIGRATION_REFUSED[reason]}`,
      );
    }
  });

  it('usage: one WORKER id; --undo and --cancel take no start flag; the waits and --yes where they apply', async () => {
    for (const argv of [
      ['admin', 'migrate'],
      ['admin', 'migrate', 'a', 'b'],
      ['admin', 'migrate', 'bad-worker'],
      ['admin', 'migrate', 'w1', '--grace', '3601'],
      ['admin', 'migrate', 'w1', '--host', 'Bad_Host'],
      ['admin', 'migrate', 'w1', '--host', 'a', '--host', 'b'],
      ['admin', 'migrate', 'w1', '--timeout', '10'],
      ['admin', 'migrate', 'w1', '--undo', '--to', 'b-x'],
      ['admin', 'migrate', 'w1', '--undo', '--grace', '10'],
      ['admin', 'migrate', 'w1', '--undo', '--host', 'h1'],
      ['admin', 'migrate', 'w1', '--undo', '--cancel'],
      ['admin', 'migrate', 'w1', '--cancel', '--wait'],
      ['admin', 'migrate', 'w1', '--abandon', '--wait'],
      ['admin', 'migrate', 'w1', '--abandon', '--undo'],
      ['admin', 'migrate', 'w1', '--abandon', '--cancel'],
      ['admin', 'migrate', 'w1', '--abandon', '--grace', '10'],
      ['admin', 'migrate', 'w1', '--moved-back', 'k1'],
      ['admin', 'migrate', 'w1', '--abandon', '--moved-back', 'k1,.bad'],
      ['admin', 'move', 'b1', '--abandon'],
      ['admin', 'migrate', 'w1', '--replicas', '2'],
      ['admin', 'migrations', 'w1'],
      ['admin', 'migrations', '--wait'],
      ['admin', 'drain', 'h1', '--undo'],
      ['admin', 'failover', '--cancel'],
      ['admin', 'drain', 'h1', '--to', 'h2'],
      ['templates', 'retire', 't1', '--undo'],
    ]) {
      const { code, calls } = await run(argv, {});
      expect(code, argv.join(' ')).toBe(2);
      expect(calls, argv.join(' ')).toEqual([]);
    }
  });
});

describe('mocactl sbx admin migrate --undo', () => {
  const done = migration({
    state: 'done',
    keys: ['k1', 'k2'],
    drainedAt: NOW - 20,
    endedAt: NOW - 10,
  });

  it('without --yes previews what the undo does, and writes nothing', async () => {
    const { code, out, err, calls } = await run(['admin', 'migrate', 'hf5_default_2', '--undo'], {
      ...listing([done]),
      'POST /v1/admin/migrations/hf5_default_2/undo': () => ({ status: 200, body: {} }),
    });
    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/admin/migrations']);
    expect(out).toBe(
      "would undo hf5_default_2's migration on hf5-b (attempt 1, done): its 2 workspaces move back from default build sha256:bbbbbbbbbbbb (worker sbx_default_bbbbbbbbbbbb) to hf5_default_2, and their sandboxes' records follow\n" +
        'meanwhile every sandbox on sbx_default_bbbbbbbbbbbb waits (503 migrating); sandboxes created on it since the migration stay there\n',
    );
    expect(err).toContain('sbx: preview: nothing changed: run again with --yes to undo it');
  });

  it("a preview of a migration within one template names the tag to move back first; a fold's names none", async () => {
    const same = migration({
      worker: 'hf5_default_1',
      host: 'hf5-a',
      from: { template: 'default', buildId: 'imported:hf5_default_1' },
      state: 'done',
      keys: ['k1'],
    });
    const { code, out } = await run(
      ['admin', 'migrate', 'hf5_default_1', '--undo'],
      listing([same]),
    );
    expect(code).toBe(0);
    expect(out).toContain(
      "if template default's default tag names the replica, move it back first, so new creates go back to hf5_default_1: mocactl sbx templates tag default default --build imported:hf5_default_1\n",
    );
    const fold = await run(['admin', 'migrate', 'hf5_default_2', '--undo'], listing([done]));
    expect(fold.out).not.toContain('templates tag');
  });

  it('refuses a preview of a migration that is not done, or of a worker with none, and posts nothing', async () => {
    const a = await run(['admin', 'migrate', 'hf5_default_2', '--undo'], listing([migration()]));
    expect(a.code).toBe(1);
    expect(a.err).toContain(
      'sbx: hf5_default_2: its migration is draining: only a done migration is undone',
    );
    const b = await run(['admin', 'migrate', 'hf5_default_2', '--undo'], listing([]));
    expect(b.code).toBe(1);
    expect(b.err).toContain('sbx: hf5_default_2: no migration of it is listed');
    expect(b.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('--yes posts the undo; --wait follows it to undone', async () => {
    const undoing = migration({ state: 'undoing', attempt: 2, keys: ['k1', 'k2'], since: NOW });
    const { code, out, err, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--undo', '--yes', '--wait'],
      {
        'POST /v1/admin/migrations/hf5_default_2/undo': () => ({
          status: 200,
          body: { migration: undoing, record: RECORD },
        }),
        ...listing(
          [undoing],
          [{ ...undoing, movedBack: true }],
          [{ ...undoing, state: 'undone', movedBack: true, endedAt: NOW + 20 }],
        ),
      },
    );
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/v1/admin/migrations/hf5_default_2/undo',
    });
    expect(out).toContain(
      'hf5_default_2: undoing on hf5-b, attempt 2: sbx_default_bbbbbbbbbbbb drains and its 2 workspaces move back to hf5_default_2\n',
    );
    expect(err).toContain(
      "hf5_default_2: undoing: its host's agent drains sbx_default_bbbbbbbbbbbb and moves 2 workspaces back",
    );
    expect(err).toContain('hf5_default_2: moved back: the records are being rewritten back');
    expect(out).toContain('hf5_default_2: undone: its sandboxes run on hf5_default_2 again\n');
  });

  it('--wait ends 1 when the undo ended early, its sandboxes staying on the target', async () => {
    const undoing = migration({ state: 'undoing', attempt: 2, keys: ['k1'] });
    const { code, err } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--undo', '--yes', '--wait'],
      {
        'POST /v1/admin/migrations/hf5_default_2/undo': () => ({
          status: 200,
          body: { migration: undoing, record: RECORD },
        }),
        ...listing([{ ...undoing, state: 'done', undoEnded: true, reason: 'cancelled' }]),
      },
    );
    expect(code).toBe(1);
    expect(err).toContain(
      'sbx: hf5_default_2: the undo ended early: cancelled; its sandboxes stay on sbx_default_bbbbbbbbbbbb',
    );
  });

  it('an undo refused names its reason in words', async () => {
    const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--undo', '--yes'], {
      'POST /v1/admin/migrations/hf5_default_2/undo': refusal('migration_refused', 'not_done'),
    });
    expect(code).toBe(1);
    expect(err).toContain(`sbx: migration_refused not_done: ${MIGRATION_REFUSED.not_done}`);
  });
});

describe('mocactl sbx admin migrate --abandon (final review I4)', () => {
  const undoing = migration({ state: 'undoing', attempt: 2, keys: ['sbx-k1', 'sbx-k2'] });

  it('posts the abandon with the keys found moved back, and says what is left to check', async () => {
    const { code, out, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--abandon', '--moved-back', 'sbx-k1', '--yes'],
      {
        'POST /v1/admin/migrations/hf5_default_2/abandon': () => ({
          status: 200,
          body: {
            migration: { ...undoing, state: 'done', undoEnded: true, reason: 'abandoned' },
            check: [],
            note: 'the records stay on sbx_default_bbbbbbbbbbbb; 1 key(s) recorded as moved back',
          },
        }),
      },
    );
    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`)).toEqual([
      'POST /v1/admin/migrations/hf5_default_2/abandon {"movedBack":["sbx-k1"]}',
    ]);
    expect(out).toBe(
      'hf5_default_2: abandoned (done): the records stay on sbx_default_bbbbbbbbbbbb; 1 key(s) recorded as moved back\n',
    );
    const plain = await run(['admin', 'migrate', 'hf5_default_2', '--abandon', '--yes'], {
      'POST /v1/admin/migrations/hf5_default_2/abandon': () => ({
        status: 200,
        body: {
          migration: { ...undoing, state: 'done', undoEnded: true },
          check: ['sbx-k1', 'sbx-k2'],
          note: 'check its shared root',
        },
      }),
    });
    expect(plain.calls[0]!.body).toEqual({});
    expect(plain.out).toContain('check: sbx-k1 sbx-k2\n');
  });

  it('without --yes previews it from the list, naming the keys to check; one not waiting on its host is refused locally; host_heard has words', async () => {
    const a = await run(['admin', 'migrate', 'hf5_default_2', '--abandon'], listing([undoing]));
    expect(a.code).toBe(0);
    expect(a.calls.map((c) => c.method)).toEqual(['GET']);
    expect(a.out).toContain("would abandon hf5_default_2's undo on hf5-b (attempt 2, undoing)");
    expect(a.out).toContain('.moved-<key> mark of each of its 2 keys');
    expect(a.out).toContain('keys: sbx-k1 sbx-k2\n');
    expect(a.err).toContain('sbx: preview: nothing changed: run again with --yes to abandon it');
    const f = await run(['admin', 'migrate', 'hf5_default_2', '--abandon'], listing([migration()]));
    expect(f.out).toContain(
      "would abandon hf5_default_2's migration on hf5-b (attempt 1, draining)",
    );
    expect(f.out).toContain('named by no record');
    const d = await run(
      ['admin', 'migrate', 'hf5_default_2', '--abandon'],
      listing([migration({ state: 'done' })]),
    );
    expect(d.code).toBe(1);
    expect(d.err).toContain(
      'its migration is done: only a draining migration, or an undo not yet rolled forward',
    );
    // As the server: an undo ended early and acknowledged (rolled forward) waits on no host; one
    // whose keys are reported moved back is `moved`; --moved-back on a draining one is refused
    // (PR #1457 review).
    const ended = { state: 'done', undoEnded: true as const, attempt: 2, keys: ['sbx-k1'] };
    const e = await run(
      ['admin', 'migrate', 'hf5_default_2', '--abandon'],
      listing([migration(ended)]),
    );
    expect(e.out).toContain("would abandon hf5_default_2's undo");
    const k = await run(
      ['admin', 'migrate', 'hf5_default_2', '--abandon'],
      listing([migration({ ...ended, acked: 2 })]),
    );
    expect(k.code).toBe(1);
    expect(k.err).toContain(
      'its migration is done: only a draining migration, or an undo not yet rolled forward',
    );
    const b = await run(
      ['admin', 'migrate', 'hf5_default_2', '--abandon'],
      listing([{ ...undoing, movedBack: true as const }]),
    );
    expect(b.code).toBe(1);
    expect(b.err).toContain(
      `sbx: hf5_default_2: its migration is undoing: ${MIGRATION_REFUSED.moved}`,
    );
    const r = await run(
      ['admin', 'migrate', 'hf5_default_2', '--abandon', '--moved-back', 'sbx-k1'],
      listing([migration()]),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      'sbx: hf5_default_2: --moved-back is for an undo only: its migration is draining',
    );
    expect([...k.calls, ...b.calls, ...r.calls].map((c) => c.method)).toEqual([
      'GET',
      'GET',
      'GET',
    ]);
    const h = await run(['admin', 'migrate', 'hf5_default_2', '--abandon', '--yes'], {
      'POST /v1/admin/migrations/hf5_default_2/abandon': refusal('migration_refused', 'host_heard'),
    });
    expect(h.code).toBe(1);
    expect(h.err).toContain(`sbx: migration_refused host_heard: ${MIGRATION_REFUSED.host_heard}`);
  });
});

describe('mocactl sbx admin migrate --cancel', () => {
  it('posts the cancel and says the agent rolls back', async () => {
    const { code, out, calls } = await run(
      ['admin', 'migrate', 'hf5_default_2', '--cancel', '--yes'],
      {
        'POST /v1/admin/migrations/hf5_default_2/cancel': () => ({
          status: 200,
          body: { migration: migration({ state: 'failed', reason: 'cancelled' }) },
        }),
      },
    );
    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/admin/migrations/hf5_default_2/cancel',
    ]);
    expect(out).toBe(
      'hf5_default_2: cancelled (failed): its agent moves back what it moved, and the old worker serves again\n',
    );
  });

  it('without --yes previews the cancel from the list; one past moved, or not open, is refused locally', async () => {
    const a = await run(['admin', 'migrate', 'hf5_default_2', '--cancel'], listing([migration()]));
    expect(a.code).toBe(0);
    expect(a.calls.map((c) => c.method)).toEqual(['GET']);
    expect(a.out).toBe(
      "would cancel hf5_default_2's migration on hf5-b (attempt 1, draining): its agent moves back what it moved, and hf5_default_2 serves again\n",
    );
    expect(a.err).toContain('sbx: preview: nothing changed: run again with --yes to cancel it');
    const u = await run(
      ['admin', 'migrate', 'hf5_default_2', '--cancel'],
      listing([migration({ state: 'undoing', attempt: 2 })]),
    );
    expect(u.out).toBe(
      "would cancel hf5_default_2's undo on hf5-b (attempt 2, undoing): its agent moves the keys back into sbx_default_bbbbbbbbbbbb's root, and its sandboxes stay there\n",
    );
    const m = await run(
      ['admin', 'migrate', 'hf5_default_2', '--cancel'],
      listing([migration({ state: 'moved' })]),
    );
    expect(m.code).toBe(1);
    expect(m.err).toContain(
      `sbx: hf5_default_2: its migration is moved: ${MIGRATION_REFUSED.moved}`,
    );
    const d = await run(
      ['admin', 'migrate', 'hf5_default_2', '--cancel'],
      listing([migration({ state: 'done' })]),
    );
    expect(d.code).toBe(1);
    expect(d.err).toContain(
      'sbx: hf5_default_2: its migration is done: only a draining migration or an undoing one is cancelled',
    );
    // An undo whose keys are reported moved back: refused as the server refuses it (PR #1457 review).
    const b = await run(
      ['admin', 'migrate', 'hf5_default_2', '--cancel'],
      listing([migration({ state: 'undoing', attempt: 2, movedBack: true })]),
    );
    expect(b.code).toBe(1);
    expect(b.err).toContain(
      `sbx: hf5_default_2: its migration is undoing: ${MIGRATION_REFUSED.moved}`,
    );
    expect([...m.calls, ...d.calls, ...b.calls].map((c) => c.method)).toEqual([
      'GET',
      'GET',
      'GET',
    ]);
  });

  it('a cancel once moved is refused, in words', async () => {
    const { code, err } = await run(['admin', 'migrate', 'hf5_default_2', '--cancel', '--yes'], {
      'POST /v1/admin/migrations/hf5_default_2/cancel': refusal('migration_refused', 'moved'),
    });
    expect(code).toBe(1);
    expect(err).toContain(`sbx: migration_refused moved: ${MIGRATION_REFUSED.moved}`);
  });
});

describe('mocactl sbx admin migrations', () => {
  it('prints every migration, its state and why; --json the answer', async () => {
    const list = [
      migration({ state: 'done', keys: ['k1', 'k2'], endedAt: NOW }),
      migration({
        worker: 'hf5_default_1',
        host: 'hf5-a',
        from: { template: 'default', buildId: 'imported:hf5_default_1' },
        state: 'failed',
        reason: 'stale',
        attempt: 2,
      }),
      migration({ worker: 'w3', state: 'done', undoEnded: true, reason: 'cancelled', keys: ['k'] }),
    ];
    const { code, out } = await run(['admin', 'migrations'], listing(list));
    expect(code).toBe(0);
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/^WORKER +HOST +FROM +TO +STATE +ATTEMPT +SINCE +KEYS +REASON$/);
    expect(lines[1]).toMatch(
      /^hf5_default_2 +hf5-b +default-b +default sbx_default_bbbbbbbbbbbb +done +1 +2025-09-04T15:32:50Z +2 +-$/,
    );
    expect(lines[2]).toMatch(/^hf5_default_1 +hf5-a +default .* failed +2 .* stale$/);
    expect(lines[3]).toMatch(/^w3 .* done \(undo ended\) +1 .* +1 +cancelled$/);
    const j = await run(['admin', 'migrations', '--json'], listing(list));
    expect(JSON.parse(j.out)).toEqual({ migrations: list });
  });

  it('says so when there is none', async () => {
    const { code, out } = await run(['admin', 'migrations'], listing([]));
    expect(code).toBe(0);
    expect(out).toBe('no migrations\n');
  });
});

describe('mocactl sbx admin move', () => {
  const VIEW = {
    replica: 'cp-0',
    now: NOW,
    failover: true,
    workerTokens: true,
    sweep: null,
    fence: { ok: false, reason: 'no_report' },
    hosts: [],
    builds: [
      {
        buildId: id('b'),
        template: 'default',
        worker: 'sbx_default_bbbbbbbbbbbb',
        owner: 'host-a',
        epoch: 3,
        state: 'owned',
      },
    ],
    moves: [],
    replicaSets: [],
    migrations: [],
    malformed: { owners: [], hosts: [] },
  };
  const stored = (over: Record<string, unknown> = {}) => ({
    buildId: id('b'),
    graceSeconds: 60,
    to: 'host-b',
    host: 'host-a',
    epoch: 3,
    by: 'github:1',
    since: NOW,
    ...over,
  });

  it('without --yes previews the move from the failover view, to as provisional, and asks nothing', async () => {
    const { code, out, err, calls } = await run(
      ['admin', 'move', id('b'), '--to', 'host-b', '--grace', '30'],
      {
        'GET /v1/admin/failover': () => ({ status: 200, body: VIEW }),
        [`PUT /v1/admin/builds/${enc(id('b'))}/move`]: () => ({ status: 200, body: {} }),
      },
    );
    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/admin/failover']);
    expect(out).toBe(
      `would move ${id('b')} (template default, worker sbx_default_bbbbbbbbbbbb) off host-a (epoch 3) ` +
        'to host-b (provisional: its release decides again, and the best target then if host-b is no target)\n' +
        'its worker drains with a grace of 30 s: commands in flight get 30 s, its open leases end host_drained (every file is kept), and every build sharing the worker moves with it\n',
    );
    expect(err).toContain('sbx: preview: nothing asked: run again with --yes to move it');
  });

  it('a preview of a build the view does not list says so; with no --to, the best target', async () => {
    const { code, out } = await run(['admin', 'move', 'b-unknown'], {
      'GET /v1/admin/failover': () => ({ status: 200, body: VIEW }),
    });
    expect(code).toBe(0);
    expect(out).toContain(
      'would move b-unknown to the best target at its release (fewest of its replica siblings, then fewest workers running, then the host id)',
    );
    expect(out).toContain(
      'b-unknown is not in the failover view by that id (a handle, or no ownership record): the control plane judges it at the write',
    );
  });

  it('--yes puts the request with --to and --grace, and says to is provisional', async () => {
    const { code, out, calls } = await run(
      ['admin', 'move', id('b'), '--to', 'host-b', '--grace', '30', '--yes'],
      {
        [`PUT /v1/admin/builds/${enc(id('b'))}/move`]: () => ({
          status: 200,
          body: { move: stored({ graceSeconds: 30 }), record: RECORD },
        }),
      },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'PUT',
        path: `/v1/admin/builds/${enc(id('b'))}/move`,
        body: { to: 'host-b', graceSeconds: 30 },
      }),
    ]);
    expect(out).toBe(
      `${id('b')}: move asked of host-a (epoch 3) by github:1, grace 30 s, to host-b (provisional: decided again at its release)\n` +
        "follow it with 'mocactl sbx admin failover --host host-a'\n",
    );
  });

  it('--yes with no flag sends an empty body; the same request again says unchanged', async () => {
    const { code, out, calls } = await run(['admin', 'move', id('b'), '--yes'], {
      [`PUT /v1/admin/builds/${enc(id('b'))}/move`]: () => ({
        status: 200,
        body: { move: stored({ to: null }), record: null },
      }),
    });
    expect(code).toBe(0);
    expect(calls[0]!.body).toEqual({});
    expect(out.split('\n')[0]).toBe(
      `${id('b')}: move asked of host-a (epoch 3) by github:1, grace 60 s, to the best target at its release (unchanged)`,
    );
  });

  it('a refused move names its reason in words, a hold as the drain words it', async () => {
    for (const reason of ['to_conflict', 'migration_open', 'relay_unchecked', 'to_not_target']) {
      const { code, err } = await run(['admin', 'move', id('b'), '--yes'], {
        [`PUT /v1/admin/builds/${enc(id('b'))}/move`]: refusal('move_refused', reason),
      });
      expect(code, reason).toBe(1);
      expect(err, reason).toContain(`sbx: move_refused ${reason}: ${MOVE_REFUSED[reason]}`);
    }
    expect(MOVE_REFUSED.relay_unchecked).toBe(DRAIN_HOLD.relay_unchecked);
  });

  it('--cancel deletes the request', async () => {
    const a = await run(['admin', 'move', id('b'), '--cancel', '--yes'], {
      [`DELETE /v1/admin/builds/${enc(id('b'))}/move`]: () => ({
        status: 200,
        body: { move: null, record: RECORD },
      }),
    });
    expect(a.code).toBe(0);
    expect(a.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `DELETE /v1/admin/builds/${enc(id('b'))}/move`,
    ]);
    expect(a.out).toBe(`${id('b')}: move cancelled: its worker runs on where it is\n`);
    const b = await run(['admin', 'move', id('b'), '--cancel', '--yes'], {
      [`DELETE /v1/admin/builds/${enc(id('b'))}/move`]: () => ({
        status: 200,
        body: { move: null, record: null },
      }),
    });
    expect(b.out).toBe(`${id('b')}: no move was asked (or it already moved)\n`);
  });

  it('--cancel without --yes previews from the view, and deletes nothing', async () => {
    const view = {
      ...VIEW,
      moves: [
        {
          buildId: id('b'),
          template: 'default',
          worker: 'sbx_default_bbbbbbbbbbbb',
          host: 'host-a',
          epoch: 3,
          asked: 'host-b',
          graceSeconds: 60,
          by: 'github:1',
          since: NOW,
          state: 'asked',
          to: 'host-b',
          hold: null,
          holdDetail: null,
        },
      ],
    };
    const a = await run(['admin', 'move', id('b'), '--cancel'], {
      'GET /v1/admin/failover': () => ({ status: 200, body: view }),
    });
    expect(a.code).toBe(0);
    expect(a.calls.map((c) => c.method)).toEqual(['GET']);
    expect(a.out).toBe(
      `would cancel the move of ${id('b')} asked of host-a by github:1 at 2025-09-04T15:33:20Z: its worker runs on where it is (once released, it has moved, and the cancel changes nothing)\n`,
    );
    expect(a.err).toContain('sbx: preview: nothing changed: run again with --yes to cancel it');
    const b = await run(['admin', 'move', id('b'), '--cancel'], {
      'GET /v1/admin/failover': () => ({ status: 200, body: VIEW }),
    });
    expect(b.out).toBe(
      `the failover view lists no move of ${id('b')}: the cancel would change nothing (or the build is named by its handle)\n`,
    );
  });

  it('usage: one BUILD; --to a host id; --cancel alone; no --wait', async () => {
    for (const argv of [
      ['admin', 'move'],
      ['admin', 'move', 'a', 'b'],
      ['admin', 'move', 'b1', '--to', 'Not_A_Host'],
      ['admin', 'move', 'b1', '--grace', 'x'],
      ['admin', 'move', 'b1', '--cancel', '--to', 'h1'],
      ['admin', 'move', 'b1', '--wait'],
      ['admin', 'move', 'b1', '--undo'],
      ['admin', 'move', 'b1', '--host', 'h1'],
    ]) {
      const { code, calls } = await run(argv, {});
      expect(code, argv.join(' ')).toBe(2);
      expect(calls, argv.join(' ')).toEqual([]);
    }
  });
});

describe('mocactl sbx admin clear-copy (#1454)', () => {
  const path = `/v1/templates/default/builds/${enc(id('b'))}/copies/host-c/failure`;

  it("deletes the host's sticky incompatible mark and says what happens next", async () => {
    const { code, out, calls } = await run(
      ['admin', 'clear-copy', 'default', '--build', id('b'), '--host', 'host-c', '--yes'],
      {
        [`DELETE ${path}`]: () => ({
          status: 200,
          body: {
            templateId: 'default',
            buildId: id('b'),
            host: 'host-c',
            cleared: { code: 'incompatible', reason: 'probe: egress CA differs', at: NOW - 60 },
            record: RECORD,
          },
        }),
      },
    );
    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE ${path}`]);
    expect(out).toBe(
      `default ${id('b')}: host-c's incompatible copy mark cleared (it failed at 2025-09-04T15:32:20Z: probe: egress CA differs)\n` +
        'the next wanted pass lists the copy to host-c again; host-c is a move target once its probe passes and its inventory lists the build\n',
    );
  });

  it('without --yes previews the clear, and deletes nothing', async () => {
    const { code, out, err, calls } = await run(
      ['admin', 'clear-copy', 'default', '--build', id('b'), '--host', 'host-c'],
      {},
    );
    expect(code).toBe(0);
    expect(calls).toEqual([]);
    expect(out).toBe(
      `would clear host-c's sticky incompatible copy mark of default ${id('b')}: the next wanted pass lists the copy to host-c again, and its agent copies and probes it; do it once the host is fixed (its egress CA, kernel or firmware)\n`,
    );
    expect(err).toContain('sbx: preview: nothing changed: run again with --yes to clear it');
  });

  it('a refusal names its reason in words', async () => {
    for (const reason of ['not_incompatible', 'held']) {
      const { code, err } = await run(
        ['admin', 'clear-copy', 'default', '--build', id('b'), '--host', 'host-c', '--yes'],
        { [`DELETE ${path}`]: refusal('copy_refused', reason) },
      );
      expect(code, reason).toBe(1);
      expect(err, reason).toContain(`sbx: copy_refused ${reason}: ${COPY_REFUSED[reason]}`);
    }
  });

  it('usage: one template ID, --build and one --host', async () => {
    for (const argv of [
      ['admin', 'clear-copy', '--build', 'b1', '--host', 'h1'],
      ['admin', 'clear-copy', 't1', '--host', 'h1'],
      ['admin', 'clear-copy', 't1', '--build', 'b1'],
      ['admin', 'clear-copy', 't1', '--build', 'b1', '--host', 'h1', '--host', 'h2'],
      ['admin', 'clear-copy', 't1', '--build', 'b1', '--host', 'H_1'],
    ]) {
      const { code, calls } = await run(argv, {});
      expect(code, argv.join(' ')).toBe(2);
      expect(calls, argv.join(' ')).toEqual([]);
    }
  });
});

describe('the plan 5 admin writes', () => {
  it("refuse another deployment's login before the write", async () => {
    for (const argv of [
      ['admin', 'migrate', 'w1', '--yes'],
      ['admin', 'migrate', 'w1', '--undo', '--yes'],
      ['admin', 'migrate', 'w1', '--cancel', '--yes'],
      ['admin', 'move', 'b1', '--yes'],
      ['admin', 'move', 'b1', '--cancel', '--yes'],
      ['admin', 'clear-copy', 't1', '--build', 'b1', '--host', 'h1', '--yes'],
    ]) {
      const { home, env, io, paths } = setup();
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const other = `${b64({ alg: 'EdDSA' })}.${b64({ iss: 'sh-control-plane', sub: 'github:1' })}.sig`;
      saveAuth(sbxPaths(paths), { ...LOGIN, apiToken: other });
      const cp = fakeCp({ 'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }) });
      expect(await sbxMain(argv, env, io, { home, fetchImpl: cp.fetchImpl }), argv.join(' ')).toBe(
        1,
      );
      expect(io.errs.join('\n'), argv.join(' ')).toContain(
        `refused: the login was issued by 'sh-control-plane', but ${URL_} (profile sandbox)`,
      );
      expect(cp.calls.map((c) => c.path)).toEqual(['/v1/discovery']);
    }
  });
});
