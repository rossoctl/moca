import { describe, expect, it } from 'vitest';
import { sbxMain } from '../src/sbx/cli.js';
import { DRAIN_HOLD, STUCK } from '../src/sbx/unavailable.js';
import { saveAuth } from '../src/config.js';
import { sbxPaths } from '../src/sbx/cli.js';
import { fakeCp, LOGIN, setup, URL_ } from './helpers/sbx.js';

const SBX_DISCOVERY = { profile: 'sandbox', execEndpoint: 'sbx-exec.example.invalid:443' };

// `mocactl sbx admin failover|drain|undrain` (host failover plan 4c D10): the operator view
// (GET /v1/admin/failover) and the maintenance drain's routes (PUT/DELETE /v1/hosts/{host}/drain).

const NOW = 1_757_000_000;
const id = (c: string) => `sha256:${c.repeat(64)}`;
const FENCE = {
  sessionTimeoutS: 60,
  sessionAutocloseS: 300,
  blocklistOnTimeout: true,
  selfFenceS: 60,
  fsyncS: 30,
  detectS: 40,
  flushS: 60,
  freezeS: 6,
  stopWatchS: 20,
};
const { stopWatchS: _w, ...NO_WATCH } = FENCE;
const DRAIN = { graceSeconds: 120, by: 'github:1', since: NOW - 10, reason: 'kernel update' };

const host = (over: Record<string, unknown>) => ({
  configured: true,
  malformed: false,
  reportedAt: NOW,
  ageS: 0,
  shared: true,
  sharedRoot: { state: 'ok', since: NOW - 3600 },
  fence: { terms: FENCE, complete: true, missing: [] },
  lost: null,
  drain: null,
  drainCapable: true,
  drainUndecided: null,
  owned: 0,
  orphaned: 0,
  stuck: [],
  staticWorkers: 0,
  ...over,
});

const build = (over: Record<string, unknown>) => ({
  template: 't1',
  worker: 'sbx_t1_111111111111',
  owner: 'host-a',
  epoch: 0,
  liveAt: null,
  liveAgeS: null,
  relayCurrent: true,
  orphanAt: null,
  state: 'owned',
  next: null,
  until: null,
  waitRemainingS: null,
  to: null,
  stuck: null,
  overdue: false,
  hold: null,
  holdDetail: null,
  drainFailed: null,
  ...over,
});

const VIEW = {
  replica: 'cp-0',
  now: NOW,
  failover: true,
  workerTokens: true,
  sweep: { startedAt: NOW - 3600, settled: true },
  fence: { ok: true, seconds: 336, terms: FENCE },
  hosts: [
    host({ id: 'host-a', reportedAt: NOW - 61, ageS: 61, lost: 'silent', owned: 2, orphaned: 1 }),
    host({ id: 'host-b', fence: { terms: NO_WATCH, complete: false, missing: ['stopWatchS'] } }),
    host({ id: 'host-d', drain: DRAIN, owned: 3, staticWorkers: 1 }),
  ],
  builds: [
    build({
      buildId: id('a'),
      orphanAt: NOW - 100,
      state: 'orphaned',
      until: NOW + 236,
      waitRemainingS: 236,
      to: 'host-b',
    }),
    build({
      buildId: id('c'),
      template: 't2',
      state: 'stuck',
      stuck: 'relay_too_old',
      next: 'mark',
    }),
    build({
      buildId: id('d'),
      template: 't5',
      owner: 'host-d',
      state: 'draining',
      until: NOW + 210,
      waitRemainingS: 210,
      to: 'host-b',
    }),
    build({
      buildId: id('e'),
      template: 't6',
      owner: 'host-d',
      state: 'held',
      hold: 'relay_unchecked',
    }),
    build({
      buildId: id('7'),
      template: 't8',
      owner: 'host-d',
      state: 'held',
      hold: 'drain_failed',
      holdDetail: 'unit_failed: exit-code/76',
    }),
  ],
  malformed: { owners: [], hosts: [] },
};

const run = async (argv: string[], routes: Parameters<typeof fakeCp>[0]) => {
  const { home, env, io } = setup();
  const cp = fakeCp(routes);
  const code = await sbxMain(argv, env, io, { home, fetchImpl: cp.fetchImpl });
  return { code, out: io.outs.join(''), err: io.errs.join(''), calls: cp.calls };
};

const viewRoute = (body: unknown = VIEW) => ({
  'GET /v1/admin/failover': () => ({ status: 200, body }),
});

describe('mocactl sbx admin failover', () => {
  it('prints the settings line, the host table and the build table, each why in words', async () => {
    const { code, out } = await run(['admin', 'failover'], viewRoute());
    expect(code).toBe(0);
    const lines = out.split('\n');
    expect(lines[0]).toBe(
      'failover on, worker tokens on, T_fence 336 s; sweep started 2025-09-04T14:33:20Z, settled; replica cp-0',
    );
    expect(lines).toContain(
      'HOST    REPORTED  ROOT  LOST    FENCE               DRAIN     OWNED  STATIC',
    );
    expect(lines).toContain(
      'host-a  61 s ago  ok    silent  ok                  -         2      0',
    );
    expect(lines).toContain(
      'host-b  0 s ago   ok    -       missing stopWatchS  -         0      0',
    );
    expect(lines).toContain(
      'host-d  0 s ago   ok    -       ok                  draining  3      1',
    );
    expect(lines).toContain(
      'host-d: draining since 2025-09-04T15:33:10Z by github:1, grace 120 s: kernel update',
    );
    const row = (c: string) => lines.find((l) => l.startsWith(`sha256:${c.repeat(12)} `))!;
    expect(lines.find((l) => l.startsWith('BUILD'))).toMatch(
      /^BUILD +TEMPLATE +OWNER +EPOCH +STATE +WAIT +WHY$/,
    );
    expect(row('a')).toMatch(
      / t1 +host-a +0 +orphaned +236 s +taken over by host-b at 2025-09-04T15:37:16Z$/,
    );
    expect(row('c')).toMatch(
      new RegExp(
        ` t2 +host-a +0 +stuck +- +orphaned now \\(the sweep marks it\\); cannot move: ${esc(STUCK.relay_too_old!)}$`,
      ),
    );
    expect(row('d')).toMatch(
      / host-d +0 +draining +210 s +moves to host-b by 2025-09-04T15:36:50Z$/,
    );
    expect(row('e')).toMatch(new RegExp(` held +- +held: ${esc(DRAIN_HOLD.relay_unchecked!)}$`));
    expect(row('7')).toMatch(
      new RegExp(
        ` held +- +held: ${esc(DRAIN_HOLD.drain_failed!)} \\(unit_failed: exit-code/76\\)$`,
      ),
    );
    // The relay_unchecked hold's note (Task 3's carry): an idle build that just moved stays held.
    expect(out).toContain(
      'relay_unchecked: an idle build that just moved stays held until its next attach (an exec in one of its sandboxes) is epoch-checked by a relay',
    );
  });

  it("says an overdue drain, a move due now, a malformed record, and no T_fence with the fence's why", async () => {
    const body = {
      ...VIEW,
      fence: { ok: false, reason: 'incomplete' },
      builds: [
        build({
          buildId: id('a'),
          state: 'orphaned',
          next: 'move',
          to: 'host-b',
          until: NOW,
          waitRemainingS: 0,
        }),
        build({
          buildId: id('d'),
          owner: 'host-d',
          state: 'draining',
          until: NOW - 5,
          waitRemainingS: 0,
          to: 'host-b',
          overdue: true,
          stuck: 'drain_overdue',
        }),
        build({ buildId: id('b'), template: null, owner: null, epoch: null, state: 'malformed' }),
      ],
      malformed: { owners: [id('b')], hosts: ['host-x'] },
    };
    const { code, out } = await run(['admin', 'failover'], viewRoute(body));
    expect(code).toBe(0);
    expect(out.split('\n')[0]).toBe(
      `failover on, worker tokens on, no T_fence (${STUCK.incomplete}): no build can be taken over; sweep started 2025-09-04T14:33:20Z, settled; replica cp-0`,
    );
    expect(out).toMatch(/orphaned +0 s +its wait is over: the sweep moves it to host-b$/m);
    expect(out).toMatch(new RegExp(`draining +0 s +${esc(STUCK.drain_overdue!)}$`, 'm'));
    expect(out).toMatch(/malformed +- +its ownership record does not parse: no failover for it$/m);
    expect(out).toContain('malformed host records: host-x');
  });

  it('--json prints the view as answered; --host asks for one host', async () => {
    const { code, out, calls } = await run(
      ['admin', 'failover', '--host', 'host-d', '--json'],
      viewRoute(),
    );
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(VIEW);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/admin/failover?host=host-d',
    ]);
  });

  it('cleans every string the control plane sent: no escape reaches the terminal, no newline forges a row', async () => {
    const evil = 'x\u001b]52;c;cGF3bmVk\u0007\nFORGED ROW\u001b[31m';
    const body = {
      ...VIEW,
      replica: evil,
      hosts: [host({ id: `host-${evil}`, drain: { ...DRAIN, by: evil, reason: evil } })],
      builds: [
        build({
          buildId: id('e'),
          template: evil,
          owner: evil,
          state: 'held',
          hold: 'drain_failed',
          holdDetail: evil,
        }),
        build({ buildId: id('c'), state: 'stuck', stuck: evil }),
      ],
    };
    const { code, out } = await run(['admin', 'failover'], viewRoute(body));
    expect(code).toBe(0);
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(out.split('\n').filter((l) => l.startsWith('FORGED ROW'))).toEqual([]);
  });

  it('a non-admin is told the control plane refused', async () => {
    const { code, err } = await run(['admin', 'failover'], {
      'GET /v1/admin/failover': () => ({
        status: 403,
        body: { error: 'forbidden', message: 'reading the failover view requires the admin role' },
      }),
    });
    expect(code).toBe(1);
    expect(err).toContain('reading the failover view requires the admin role');
  });
});

describe('mocactl sbx admin failover: hosts and builds with no decision', () => {
  it('a shared host that reported no fence block, an undecided build, and a drain this replica cannot decide', async () => {
    const body = {
      ...VIEW,
      fence: { ok: false, reason: 'incomplete' },
      hosts: [
        host({
          id: 'host-b',
          fence: { terms: {}, complete: false, missing: Object.keys(FENCE) },
        }),
        host({ id: 'host-d', drain: DRAIN, drainUndecided: 'unheard' }),
        host({ id: 'host-q', drain: DRAIN, drainUndecided: 'silent', lost: 'silent' }),
        host({ id: 'host-z', reportedAt: null, ageS: null, sharedRoot: null, fence: null }),
      ],
      builds: [build({ buildId: id('3'), owner: 'host-z', state: 'undecided' })],
    };
    const { code, out } = await run(['admin', 'failover'], viewRoute(body));
    expect(code).toBe(0);
    expect(out).toMatch(/^host-b +0 s ago +ok +- +none reported +- /m);
    expect(out).toMatch(/^host-z +never +- +- +- +- /m);
    expect(out).toContain(
      'host-d: this replica has not heard its inventory yet: no drain decision for its builds here',
    );
    expect(out).toContain(
      'host-q: silent for over a minute: its builds follow the crash path, not the drain',
    );
    expect(out).toMatch(
      /undecided +- +no decision: its host has no readable report \(it has not reported since this control plane started, or its record does not parse\)$/m,
    );
  });
});

describe('mocactl sbx admin failover: replica sets, moves and migrations (plan 5)', () => {
  const member = (replica: number, owner: string | null) => ({
    buildId: id(String(replica)),
    replica,
    worker: `sbx_default_${String(replica).repeat(12)}`,
    owner,
  });
  const body = {
    ...VIEW,
    replicaSets: [
      { template: 'default', coLocated: true, members: [member(0, 'host-a'), member(1, 'host-a')] },
      { template: 'other', coLocated: false, members: [member(2, 'host-a'), member(3, null)] },
    ],
    moves: [
      {
        buildId: id('1'),
        template: 'default',
        worker: 'sbx_default_111111111111',
        host: 'host-a',
        epoch: 4,
        asked: 'host-b',
        graceSeconds: 60,
        by: 'github:1',
        since: NOW - 5,
        state: 'asked',
        to: 'host-b',
        hold: null,
        holdDetail: null,
      },
      {
        buildId: id('2'),
        template: 'other',
        worker: 'sbx_other',
        host: 'host-a',
        epoch: 1,
        asked: null,
        graceSeconds: 60,
        by: 'github:1',
        since: NOW - 5,
        state: 'asked',
        to: null,
        hold: 'relay_unchecked',
        holdDetail: null,
      },
    ],
    migrations: [
      {
        worker: 'hf5_default_2',
        host: 'host-b',
        from: { template: 'default-b', buildId: 'imported:hf5_default_2' },
        to: { template: 'default', buildId: id('1'), worker: 'sbx_default_111111111111' },
        state: 'draining',
        attempt: 1,
        since: NOW - 300,
        ageS: 300,
        until: NOW - 60,
        overdue: true,
        endedAt: null,
        keyCount: 0,
        reason: null,
        undoEnded: false,
      },
    ],
  };

  it('prints each set with COLOCATED, the moves with a provisional target, and the migrations', async () => {
    const { code, out } = await run(['admin', 'failover'], viewRoute(body));
    expect(code).toBe(0);
    const lines = out.split('\n');
    expect(lines).toContain('REPLICA SET  MEMBERS                 COLOCATED');
    expect(lines).toContain('default      0 host-a, 1 host-a      yes');
    expect(lines).toContain('other        2 host-a, 3 (no owner)  no');
    expect(out).toContain(
      "a co-located set has two replicas on one host: 'mocactl sbx admin move BUILD --to HOST' restores the spread (nothing does it by itself)",
    );
    expect(lines.find((l) => l.startsWith('MOVE'))).toMatch(
      /^MOVE +TEMPLATE +OWNER +ASKED +STATE +TO +WHY$/,
    );
    expect(lines.find((l) => l.startsWith(`sha256:${'1'.repeat(12)} `))).toMatch(
      / default +host-a@4 +host-b +asked +host-b \(provisional\) +released: its worker drains, then the release moves it$/,
    );
    expect(lines.find((l) => l.startsWith(`sha256:${'2'.repeat(12)} `))).toMatch(
      new RegExp(` other +host-a@1 +best +asked +- +held: ${esc(DRAIN_HOLD.relay_unchecked!)}$`),
    );
    expect(lines.find((l) => l.startsWith('MIGRATION'))).toMatch(
      /^MIGRATION +HOST +TO +STATE +ATTEMPT +AGE +DUE +KEYS +REASON$/,
    );
    expect(lines.find((l) => l.startsWith('hf5_default_2'))).toMatch(
      /^hf5_default_2 +host-b +default sbx_default_111111111111 +draining +1 +300 s +2025-09-04T15:32:20Z \(overdue\) +0 +-$/,
    );
  });

  it('an older control plane with none of them prints none of the sections', async () => {
    const { moves: _m, replicaSets: _r, migrations: _g, ...old } = body;
    const { code, out } = await run(['admin', 'failover'], viewRoute(old));
    expect(code).toBe(0);
    expect(out).not.toContain('REPLICA SET');
    expect(out).not.toContain('MIGRATION');
  });
});

describe('mocactl sbx admin drain|undrain', () => {
  it("refuses another deployment's login before the write, drain and undrain alike", async () => {
    for (const argv of [
      ['admin', 'drain', 'h1'],
      ['admin', 'undrain', 'h1'],
    ]) {
      const { home, env, io, paths } = setup();
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const other = `${b64({ alg: 'EdDSA' })}.${b64({ iss: 'sh-control-plane', sub: 'github:1' })}.sig`;
      saveAuth(sbxPaths(paths), { ...LOGIN, apiToken: other });
      const cp = fakeCp({
        'GET /v1/discovery': () => ({ status: 200, body: SBX_DISCOVERY }),
        'PUT /v1/hosts/h1/drain': () => ({ status: 200, body: {} }),
        'DELETE /v1/hosts/h1/drain': () => ({ status: 200, body: {} }),
      });
      expect(await sbxMain(argv, env, io, { home, fetchImpl: cp.fetchImpl }), argv.join(' ')).toBe(
        1,
      );
      expect(io.errs.join('\n')).toContain(
        `refused: the login was issued by 'sh-control-plane', but ${URL_} (profile sandbox)`,
      );
      expect(cp.calls.map((c) => c.path)).toEqual(['/v1/discovery']);
    }
  });

  const hostBody = (drain: unknown, record: string | null = `sha256:${'r'.repeat(64)}`) => ({
    id: 'h1',
    configured: true,
    reportedAt: NOW,
    reported: null,
    limits: null,
    drain,
    effective: null,
    record,
  });

  it("drain sends the grace and the reason, and prints the host's drain", async () => {
    const { code, out, err, calls } = await run(
      ['admin', 'drain', 'h1', '--grace', '120', '--reason', 'kernel update'],
      { 'PUT /v1/hosts/h1/drain': () => ({ status: 200, body: hostBody({ ...DRAIN }) }) },
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      expect.objectContaining({
        method: 'PUT',
        path: '/v1/hosts/h1/drain',
        body: { graceSeconds: 120, reason: 'kernel update' },
      }),
    ]);
    expect(err).toContain('sbx: admin write to https://sbx-api.example.invalid');
    expect(out).toBe(
      'h1: draining since 2025-09-04T15:33:10Z by github:1, grace 120 s: kernel update\n' +
        "its builds move as each can; see 'mocactl sbx admin failover --host h1'\n",
    );
  });

  it('drain with no flag sends an empty body (the default grace); a repeat says unchanged', async () => {
    const { code, out, calls } = await run(['admin', 'drain', 'h1'], {
      'PUT /v1/hosts/h1/drain': () => ({
        status: 200,
        body: hostBody({ graceSeconds: 300, by: 'github:1', since: NOW }, null),
      }),
    });
    expect(code).toBe(0);
    expect(calls[0]!.body).toEqual({});
    expect(out.split('\n')[0]).toBe(
      'h1: draining since 2025-09-04T15:33:20Z by github:1, grace 300 s (unchanged)',
    );
  });

  it('--json prints the answer as sent', async () => {
    const { code, out } = await run(['admin', 'undrain', 'h1', '--json'], {
      'DELETE /v1/hosts/h1/drain': () => ({ status: 200, body: hostBody(null) }),
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(hostBody(null));
  });

  it('undrain calls DELETE and says the host takes builds again', async () => {
    const { code, out, calls } = await run(['admin', 'undrain', 'h1'], {
      'DELETE /v1/hosts/h1/drain': () => ({ status: 200, body: hostBody(null) }),
    });
    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /v1/hosts/h1/drain']);
    expect(out).toBe('h1: not draining: it takes new builds again (builds already moved stay)\n');
  });

  it('an undrain refused for an admin by grant names who may undrain', async () => {
    const { code, err } = await run(['admin', 'undrain', 'h1'], {
      'DELETE /v1/hosts/h1/drain': () => ({
        status: 403,
        body: {
          error: 'forbidden',
          message: 'undraining a host requires an admin named in the settings (SH_ADMIN_SUBJECTS)',
        },
      }),
    });
    expect(code).toBe(1);
    expect(err).toContain('undraining a host requires an admin named in the settings');
    expect(err).toContain(
      'sbx: only an admin named in the settings (SH_ADMIN_SUBJECTS) or the installer bearer undrains a host; any admin drains',
    );
  });

  it('usage: drain and undrain take one HOST; --grace is 0 to 3600 and only for drain', async () => {
    for (const argv of [
      ['admin', 'drain'],
      ['admin', 'undrain'],
      ['admin', 'drain', 'h1', 'h2'],
      ['admin', 'drain', 'h1', '--grace', 'soon'],
      ['admin', 'drain', 'h1', '--grace', '3601'],
      ['admin', 'undrain', 'h1', '--grace', '10'],
      ['admin', 'failover', 'h1'],
      ['admin', 'failover', '--host', 'a', '--host', 'b'],
    ]) {
      const { code, calls } = await run(argv, {});
      expect(code, argv.join(' ')).toBe(2);
      expect(calls, argv.join(' ')).toEqual([]);
    }
  });
});

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
