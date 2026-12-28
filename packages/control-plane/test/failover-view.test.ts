import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { MemoryBuildOwners, type BuildOwners } from '../src/build-owner.js';
import { drainReleasesFor, FailoverMemory, hostLives, sweepFailover } from '../src/failover.js';
import { failoverView, type FailoverView } from '../src/failover-view.js';
import { HANDLERS } from '../src/handlers.js';
import {
  MemoryHostFenceStore,
  RedisHostFenceStore,
  type FenceReport,
  type HostFenceStore,
  type HostRecord,
  type SharedRoot,
} from '../src/host-fence.js';
import { HostRegistry, workerIdOf, type HostState } from '../src/host-handlers.js';
import { MigrationStore, type Migration } from '../src/migrations.js';
import { ProvenanceStore } from '../src/provenance.js';
import { importedBuildId, TEMPLATE_DOC_SCHEMA, type TemplateDoc } from '../src/template-catalog.js';
import { admin, alice, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// The operator view (host failover plan 4c D10): GET /v1/admin/failover, computed with the sweep's
// own decision functions and writing nothing.

const NOW_S = NOW_MS / 1000;
const id = (c: string) => `sha256:${c.repeat(64)}`;
/** The defaults: T_fence = max(300 + 6, 40 + 30 + 60 + max(60, 20)) + 30 = 336 s. */
const FENCE: Required<FenceReport> = {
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
const FENCE_S = 336;
const OK: SharedRoot = { state: 'ok', since: NOW_S - 3600 };
const STALE: SharedRoot = { state: 'stale', since: NOW_S - 30, reason: 'probe timed out' };
const DRAIN = { graceSeconds: 120, by: 'github:1', since: NOW_S - 10, reason: 'kernel update' };

/** The builds, by their owner: */
// host-a is silent (61 s): A orphaned 100 s ago, waiting; G orphaned T_fence ago, its move due; C
// never attached through a relay of this release (relay_too_old), not marked yet; F attached 10 s
// ago, its live marker fresh, so not orphaned.
const A = id('a');
const C = id('c');
const F = id('f');
const G = id('9');
// host-d drains: D can move (to host-b); E has no epoch-checked attach (relay_unchecked), held.
const D = id('d');
const E = id('e');
// host-s reports its shared root stale: S is lost by its report, not marked yet.
const S = id('5');
const ALL = [A, C, D, E, F, G, S];

/** Template t<n>'s one registered build, built by `claim`, a verified copy on host-b. */
function doc(n: number, buildId: string, claim: string): TemplateDoc {
  const handle = `b-${String(n).repeat(26)}`;
  return {
    schema: TEMPLATE_DOC_SCHEMA,
    id: `t${n}`,
    owner: 'github:1',
    visibility: 'private',
    description: '',
    tags: {},
    createdAt: NOW_S,
    builds: [
      {
        handle,
        buildId,
        status: 'registered',
        profile: 'default',
        worker: workerIdOf(`t${n}`, handle),
        spec: { tools: [] },
        createdAt: NOW_S,
        claim: { host: claim, at: NOW_S },
        copies: { 'host-b': { at: NOW_S } },
      },
    ],
  };
}

const record = (at: number, o: { fence?: FenceReport; root?: SharedRoot } = {}): HostRecord => ({
  at,
  shared: true,
  fence: o.fence ?? FENCE,
  sharedRoot: o.root ?? OK,
});

/**
 * `running`: the held builds whose worker runs (HostState.running); `workers`: the worker ids its
 * agent reports running (the inventory's memory.runningWorkers), a declared worker's among them.
 */
const hostState = (
  at: number,
  holds: string[],
  o: { root?: SharedRoot; drain?: boolean; running?: string[]; workers?: string[] } = {},
): HostState => ({
  at,
  holds: Object.fromEntries(holds.map((b) => [b, 't'])),
  running: o.running ?? [],
  ...(o.workers ? { memory: { running: o.workers } } : {}),
  limits: {
    activeLimit: 4,
    idleLimitSeconds: 600,
    buildConcurrency: 1,
    diskFreeGb: 100,
    diskFloorGb: 10,
    agentInstall: false,
    shared: true,
    drain: o.drain ?? true,
  },
  sharedRoot: o.root ?? OK,
});

/** Template t<n>'s worker (doc's). */
const workerOf = (n: number) => workerIdOf(`t${n}`, `b-${String(n).repeat(26)}`);
/**
 * host-d's run: its two builds' workers and a declared template's (`sbx_default`), installed with
 * no template record, as the agent reports them: in its memory report only, never held, and so
 * never in `running` (the held builds marked running).
 */
const HOST_D_RUNS = { running: [D, E], workers: [workerOf(5), workerOf(6), 'sbx_default'] };

/** A build owned by `host` whose last attach went through a relay of this release, since detached. */
async function attachedOnce(owners: MemoryBuildOwners, buildId: string, host: string) {
  await owners.ensure(buildId, host);
  await owners.live(buildId, host, 0, NOW_MS - 3_600_000);
  await owners.clearLive(buildId, host, 0);
}

/**
 * The world above, on in-memory stores. `restarted`: this process's sweep started now (its
 * start-up grace); otherwise an hour ago, settled.
 */
async function world(o: { restarted?: boolean } = {}) {
  const owners = new MemoryBuildOwners();
  const fence = new MemoryHostFenceStore();
  for (const b of [A, G]) await attachedOnce(owners, b, 'host-a');
  await owners.markOrphan(A, 0, NOW_MS - 100_000, 90_000);
  await owners.markOrphan(G, 0, NOW_MS - FENCE_S * 1000, 90_000);
  await owners.ensure(C, 'host-a');
  await owners.ensure(F, 'host-a');
  await owners.live(F, 'host-a', 0, NOW_MS - 10_000);
  await attachedOnce(owners, D, 'host-d');
  await owners.ensure(E, 'host-d');
  await attachedOnce(owners, S, 'host-s');
  const docs = [
    doc(1, A, 'host-a'),
    doc(2, C, 'host-a'),
    doc(3, F, 'host-a'),
    doc(4, G, 'host-a'),
    doc(5, D, 'host-d'),
    doc(6, E, 'host-d'),
    doc(7, S, 'host-s'),
  ];
  await fence.put('host-a', record(NOW_S - 61));
  await fence.put('host-b', record(NOW_S));
  await fence.put('host-d', record(NOW_S));
  await fence.put('host-s', record(NOW_S, { root: STALE }));
  const hosts = new HostRegistry([], undefined, [['host-d', DRAIN]]);
  hosts.set('host-a', hostState(NOW_S - 61, [A, C, F, G]));
  hosts.set('host-b', hostState(NOW_S, ALL));
  // host-d runs a declared template's worker beside its two builds' (HOST_D_RUNS).
  hosts.set('host-d', hostState(NOW_S, [D, E], HOST_D_RUNS));
  hosts.set('host-s', hostState(NOW_S, [S], { root: STALE }));
  const failover = new FailoverMemory();
  failover.startedMs = o.restarted ? NOW_MS : NOW_MS - 3_600_000;
  failover.settled = !o.restarted;
  const clock = { ms: NOW_MS };
  const d: TestDeps = makeDeps({
    config: {
      routeProfile: 'sandbox',
      failover: true,
      workerTokens: true,
      ownerLiveS: 90,
      failoverMarginS: 30,
      templateHosts: ['host-a', 'host-b', 'host-d', 'host-s'].map((h) => ({
        id: h,
        token: 'e'.repeat(64),
      })),
    },
    buildOwners: owners,
    hostFence: fence,
    failover,
    templates: { list: async () => docs, get: async () => null },
    hosts,
    now: () => clock.ms,
  });
  return { d, owners, fence, hosts, failover, clock, docs };
}

const byId = (v: FailoverView) => new Map(v.builds.map((b) => [b.buildId, b]));
const hostOf = (v: FailoverView, h: string) => v.hosts.find((x) => x.id === h)!;

describe('the operator view (GET /v1/admin/failover, plan 4c D10)', () => {
  let errors: MockInstance<typeof console.error>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  it('per build: owner, epoch, orphanAt, the wait left, the target, stuck and held with why', async () => {
    const { d } = await world();
    const v = await failoverView(d);
    expect(v.builds.map((b) => b.buildId)).toEqual([...ALL].sort());
    const b = byId(v);
    expect(b.get(A)).toMatchObject({
      template: 't1',
      worker: workerIdOf('t1', `b-${'1'.repeat(26)}`),
      owner: 'host-a',
      epoch: 0,
      relayCurrent: true,
      liveAt: null,
      orphanAt: NOW_S - 100,
      state: 'orphaned',
      until: NOW_S - 100 + FENCE_S,
      waitRemainingS: FENCE_S - 100,
      to: 'host-b',
      next: null,
      stuck: null,
      hold: null,
    });
    // Its wait is over: the sweep's next tick moves it.
    expect(b.get(G)).toMatchObject({
      state: 'orphaned',
      until: NOW_S,
      waitRemainingS: 0,
      to: 'host-b',
      next: 'move',
    });
    // Not marked yet: the sweep marks it, and it cannot move (no relay of this release attached it).
    expect(b.get(C)).toMatchObject({
      state: 'stuck',
      orphanAt: null,
      relayCurrent: false,
      stuck: 'relay_too_old',
      next: 'mark',
      until: null,
      waitRemainingS: null,
    });
    // Its live marker is fresh (10 s): not orphaned, whatever its host's silence.
    expect(b.get(F)).toMatchObject({
      state: 'owned',
      liveAt: NOW_S - 10,
      liveAgeS: 10,
      next: null,
      until: null,
    });
    // Lost by its own report: marked at the sweep's next tick, and waits T_fence from then.
    expect(b.get(S)).toMatchObject({
      state: 'orphaned',
      orphanAt: null,
      next: 'mark',
      until: NOW_S + FENCE_S,
      waitRemainingS: FENCE_S,
    });
  });

  it('a draining host: its released build is draining, due by since + grace + 90; a held one says why', async () => {
    const { d } = await world();
    const b = byId(await failoverView(d));
    expect(b.get(D)).toMatchObject({
      owner: 'host-d',
      state: 'draining',
      to: 'host-b',
      // No release in this process yet: due from now, as the sweep would set it.
      until: NOW_S + 120 + 90,
      waitRemainingS: 210,
      overdue: false,
      stuck: null,
      hold: null,
    });
    expect(b.get(E)).toMatchObject({
      owner: 'host-d',
      state: 'held',
      hold: 'relay_unchecked',
      holdDetail: null,
      until: null,
    });
  });

  it('a draining build past its due time is overdue (drain_overdue), as the sweep would count it', async () => {
    const { d, hosts, failover } = await world();
    // Drained 400 s ago, and released by this process then: due at since + 120 + 90.
    hosts.setDrain('host-d', { ...DRAIN, since: NOW_S - 400 });
    failover.setDrain(D, 'host-d', { since: NOW_S - 400, graceS: 120 }, NOW_MS - 400_000, true);
    const b = byId(await failoverView(d)).get(D)!;
    expect(b).toMatchObject({
      state: 'draining',
      until: NOW_S - 400 + 210,
      waitRemainingS: 0,
      overdue: true,
      stuck: 'drain_overdue',
    });
  });

  it("a drain_failed hold carries the agent's reason and when", async () => {
    const { d, hosts } = await world();
    const st = hosts.get('host-d')!;
    hosts.set('host-d', {
      ...st,
      drainFailed: { [D]: { reason: 'unit_failed: exit-code/76', at: NOW_S - 5 } },
    });
    const b = byId(await failoverView(d)).get(D)!;
    expect(b).toMatchObject({
      state: 'held',
      hold: 'drain_failed',
      holdDetail: 'unit_failed: exit-code/76',
      drainFailed: { reason: 'unit_failed: exit-code/76', at: NOW_S - 5 },
    });
  });

  it('per host: reported, root, lost, the fence terms and whether complete, the drain, owned and static workers', async () => {
    const { d } = await world();
    const v = await failoverView(d);
    expect(v.hosts.map((h) => h.id)).toEqual(['host-a', 'host-b', 'host-d', 'host-s']);
    expect(hostOf(v, 'host-a')).toMatchObject({
      configured: true,
      reportedAt: NOW_S - 61,
      ageS: 61,
      shared: true,
      sharedRoot: OK,
      lost: 'silent',
      drain: null,
      owned: 4,
      orphaned: 2,
      stuck: ['relay_too_old'],
      fence: { terms: FENCE, complete: true, missing: [] },
    });
    expect(hostOf(v, 'host-s')).toMatchObject({
      lost: 'stale',
      sharedRoot: STALE,
      owned: 1,
      orphaned: 1,
    });
    expect(hostOf(v, 'host-b')).toMatchObject({ lost: null, owned: 0, staticWorkers: 0 });
    expect(hostOf(v, 'host-d')).toMatchObject({
      lost: null,
      drain: DRAIN,
      drainCapable: true,
      owned: 2,
      // The declared template's worker: a drain leaves it there.
      staticWorkers: 1,
      stuck: [],
    });
    expect(v.fence).toEqual({ ok: true, seconds: FENCE_S, terms: FENCE });
    expect(v).toMatchObject({
      failover: true,
      workerTokens: true,
      sweep: { startedAt: NOW_S - 3600, settled: true },
      now: NOW_S,
      malformed: { owners: [], hosts: [] },
    });
    expect(typeof v.replica).toBe('string');
  });

  it('static workers: the declared workers its agent reports running, never a store build’s, whatever is held (plan 5 Task 10)', async () => {
    const { d, hosts, docs } = await world();
    // The default's imported build (a declared template with a template record), and a retired
    // store build of t1 whose worker still runs: host-managed, so a drain or a stop handles it.
    docs.push({
      schema: TEMPLATE_DOC_SCHEMA,
      id: 'default',
      owner: null,
      visibility: 'deployment',
      description: '',
      tags: { default: importedBuildId('sbx_imported') },
      createdAt: NOW_S,
      builds: [
        {
          buildId: importedBuildId('sbx_imported'),
          status: 'registered',
          profile: 'imported',
          worker: 'sbx_imported',
          spec: { tools: [] },
          createdAt: NOW_S,
        },
      ],
    });
    const retired = { ...docs[0]!.builds[0]!, buildId: id('6'), status: 'retired' as const };
    retired.handle = `b-${'6'.repeat(12)}${'0'.repeat(14)}`;
    retired.worker = workerIdOf('t1', retired.handle);
    docs[0]!.builds.push(retired);
    // X: a held store build marked running with no ownership record (registered with tokens off).
    const X = id('b');
    const t11 = doc(11, X, 'host-b');
    docs.push(t11);
    hosts.set(
      'host-b',
      hostState(NOW_S, [...ALL, X], {
        running: [X],
        // sbx_bare: a declared worker installed with no template record (none in the catalog).
        workers: ['sbx_bare', 'sbx_imported', workerOf(1), retired.worker, t11.builds[0]!.worker],
      }),
    );
    const v = await failoverView(d);
    expect(hostOf(v, 'host-b').staticWorkers).toBe(2);
    // A host whose agent reports no worker running counts none, its held builds' marks aside.
    expect(hostOf(v, 'host-a').staticWorkers).toBe(0);
  });

  it('a host without the stopped-worker watch: its fence block is incomplete, naming stopWatchS, and so is T_fence', async () => {
    const { d, fence } = await world();
    const { stopWatchS: _w, ...noWatch } = FENCE;
    await fence.put('host-b', record(NOW_S, { fence: noWatch }));
    const v = await failoverView(d);
    expect(hostOf(v, 'host-b').fence).toEqual({
      terms: noWatch,
      complete: false,
      missing: ['stopWatchS'],
    });
    expect(v.fence).toEqual({ ok: false, reason: 'incomplete' });
    // The sweep's own refusal: A is stuck, not waiting.
    expect(byId(v).get(A)).toMatchObject({ state: 'stuck', stuck: 'incomplete', until: null });
  });

  it('lists a malformed owner record and a malformed host record', async () => {
    const { d, owners, fence } = await world();
    const bad = id('7');
    const ownersBad: BuildOwners = Object.assign(Object.create(owners) as BuildOwners, {
      all: async () => ({ ...(await owners.all()), malformed: [bad] }),
    });
    const fenceBad: HostFenceStore = {
      put: (h, r) => fence.put(h, r),
      all: async () => ({ ...(await fence.all()), malformed: ['host-x'] }),
    };
    const v = await failoverView({ ...d, buildOwners: ownersBad, hostFence: fenceBad });
    expect(v.malformed).toEqual({ owners: [bad], hosts: ['host-x'] });
    expect(byId(v).get(bad)).toMatchObject({ state: 'malformed', owner: null, epoch: null });
    expect(hostOf(v, 'host-x')).toMatchObject({ malformed: true });
    // A malformed host record leaves the fence terms unknown: no failover anywhere.
    expect(v.fence).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('?host= filters both lists', async () => {
    const { d } = await world();
    const v = await failoverView(d, 'host-d');
    expect(v.hosts.map((h) => h.id)).toEqual(['host-d']);
    expect(v.builds.map((b) => b.buildId)).toEqual([D, E]);
    // The fence block stays the deployment's: T_fence is over every host.
    expect(v.fence).toEqual({ ok: true, seconds: FENCE_S, terms: FENCE });
  });

  it('with SH_FAILOVER off the sweep decides nothing: no build is orphaned, and a drain holds failover_off', async () => {
    const { d } = await world();
    d.config = { ...d.config, failover: false };
    const v = await failoverView(d);
    const b = byId(v);
    expect(v.failover).toBe(false);
    for (const x of [A, C, F, G, S]) expect(b.get(x)).toMatchObject({ state: 'owned', next: null });
    expect(b.get(D)).toMatchObject({ state: 'held', hold: 'failover_off' });
  });

  it('rounds a fractional wait up and a past time down, as the 503 does', async () => {
    const { d, owners } = await world();
    // Marked 100.5 s ago: due 235.5 s from now.
    await owners.clearOrphan(A, 0);
    await owners.markOrphan(A, 0, NOW_MS - 100_500, 90_000);
    expect(byId(await failoverView(d)).get(A)).toMatchObject({
      orphanAt: NOW_S - 101,
      until: NOW_S + 236,
      waitRemainingS: 236,
    });
  });

  it('a shared host with no fence block is named incomplete, every term missing; an unshared one has none', async () => {
    const { d, fence } = await world();
    await fence.put('host-b', { at: NOW_S, shared: true, sharedRoot: OK });
    await fence.put('host-u', { at: NOW_S });
    const v = await failoverView(d);
    expect(hostOf(v, 'host-b').fence).toEqual({
      terms: {},
      complete: false,
      missing: Object.keys(FENCE),
    });
    expect(hostOf(v, 'host-u').fence).toBeNull();
    expect(v.fence).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('a shared root with no report object: its state, no since made up', async () => {
    const { d, fence, hosts } = await world();
    await fence.put('host-b', { at: NOW_S + 1, shared: true, fence: FENCE });
    const v = await failoverView(d);
    expect(hostOf(v, 'host-b').sharedRoot).toEqual({ state: 'unknown' });
    // In memory only, with none either: nothing at all.
    const { sharedRoot: _r, ...bare } = hostState(NOW_S, []);
    hosts.set('host-n', bare as HostState);
    expect(hostOf(await failoverView(d), 'host-n').sharedRoot).toBeNull();
  });

  it('a draining host whose agent does not say limits.drain: drainCapable false, its builds held agent_too_old', async () => {
    const { d, hosts } = await world();
    const st = hosts.get('host-d')!;
    hosts.set('host-d', { ...st, limits: { ...st.limits, drain: false } });
    const v = await failoverView(d);
    expect(hostOf(v, 'host-d')).toMatchObject({ drainCapable: false });
    expect(byId(v).get(D)).toMatchObject({ state: 'held', hold: 'agent_too_old' });
  });

  it('an owner with no readable fence record: no decision for its builds, as the sweep logs it', async () => {
    const { d, owners, docs } = await world();
    const Z = id('3');
    await attachedOnce(owners, Z, 'host-z');
    docs.push(doc(8, Z, 'host-z'));
    const v = await failoverView(d);
    expect(byId(v).get(Z)).toMatchObject({ owner: 'host-z', state: 'undecided', next: null });
    expect(hostOf(v, 'host-z')).toMatchObject({ reportedAt: null, lost: null, owned: 1 });
  });

  it('a draining host this replica has not heard, or hears no more: why its builds have no drain decision', async () => {
    const { d, hosts } = await world();
    const fresh = new HostRegistry([], undefined, [['host-d', DRAIN]]);
    for (const h of ['host-a', 'host-b', 'host-s']) fresh.set(h, hosts.get(h)!);
    const v = await failoverView({ ...d, hosts: fresh });
    expect(hostOf(v, 'host-d')).toMatchObject({ drain: DRAIN, drainUndecided: 'unheard' });
    expect(byId(v).get(D)).toMatchObject({ state: 'owned', hold: null });
    expect(hostOf(v, 'host-a')).toMatchObject({ drainUndecided: null });
    const heard = await failoverView(d);
    expect(hostOf(heard, 'host-d')).toMatchObject({ drainUndecided: null });
  });

  it("the view's read leaves the store's once-per-process malformed log to the sweep", async () => {
    const raw: Record<string, string> = { 'host-x': '{not json' };
    const store = new RedisHostFenceStore({
      hSet: async () => 1,
      hGetAll: async () => raw,
    });
    const { d } = await world();
    errors.mockClear();
    const v = await failoverView({ ...d, hostFence: store });
    expect(v.malformed.hosts).toEqual(['host-x']);
    expect(errors).not.toHaveBeenCalled();
    await store.all();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]![0])).toContain('host fence record malformed: host-x');
  });

  it('writes nothing: stores, registry and memory that throw on every write still answer the same', async () => {
    const { d } = await world();
    const want = await failoverView(d);
    const ro = <T extends object>(o: T, reads: string[]): T =>
      new Proxy(o, {
        get(t, k) {
          const v = Reflect.get(t, k, t) as unknown;
          if (typeof v !== 'function') return v;
          if (reads.includes(String(k))) return (v as (...a: unknown[]) => unknown).bind(t);
          return () => {
            throw new Error(`write: ${String(k)}`);
          };
        },
        set(_t, k) {
          throw new Error(`write: ${String(k)}`);
        },
      });
    const got = await failoverView({
      ...d,
      buildOwners: ro(d.buildOwners!, ['get', 'all']),
      hostFence: ro(d.hostFence!, ['all']),
      failover: ro(d.failover!, ['state', 'drainUntil']),
      hosts: ro(d.hosts!, [
        'get',
        'all',
        'drain',
        'draining',
        'reportedLimits',
        'narrowing',
        'moves',
        'move',
      ]),
    });
    expect(got).toEqual(want);
  });

  it('a Redis read that fails is 503 redis_unavailable, never a partial view', async () => {
    const { d } = await world();
    const down = () => Promise.reject(new Error('connect ECONNREFUSED'));
    expect(
      await codeOf(() => failoverView({ ...d, buildOwners: { ...d.buildOwners!, all: down } })),
    ).toBe('redis_unavailable');
    expect(
      await codeOf(() => failoverView({ ...d, hostFence: { ...d.hostFence!, all: down } })),
    ).toBe('redis_unavailable');
  });

  it('the route: an admin reads it (?host= too); a non-admin is forbidden; no principal, token_required', async () => {
    const { d } = await world();
    const r = await HANDLERS.getFailoverView!(
      ctx({ principal: admin, query: new URLSearchParams('host=host-d') }),
      d,
    );
    expect(r.status).toBe(200);
    expect((r.body as FailoverView).builds.map((b) => b.buildId)).toEqual([D, E]);
    expect(await codeOf(() => HANDLERS.getFailoverView!(ctx({ principal: alice }), d))).toBe(
      'forbidden',
    );
    expect(await codeOf(() => HANDLERS.getFailoverView!(ctx(), d))).toBe('token_required');
    expect(
      await codeOf(() =>
        HANDLERS.getFailoverView!(
          ctx({ principal: admin, query: new URLSearchParams('host=Not_A_Host') }),
          d,
        ),
      ),
    ).toBe('invalid_request');
  });
});

describe('the view and the sweep agree (plan 4c D10: what the sweep would decide now)', () => {
  let errors: MockInstance<typeof console.error>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  /** The view first, then one sweep tick on the same stores and clock: each build as it said. */
  async function agree(w: Awaited<ReturnType<typeof world>>) {
    const v = await failoverView(w.d);
    const before = new Map(
      await Promise.all(
        v.builds.map(async ({ buildId: b }) => [b, await w.owners.get(b)] as const),
      ),
    );
    // The wanted answer's drain list, per draining host, from the same reads.
    const all = await w.owners.all();
    const records = await w.fence.all();
    const asked = new Set<string>();
    for (const h of w.hosts.draining())
      for (const r of drainReleasesFor(w.d, h, {
        owners: all.owners,
        hosts: records,
        docs: w.docs,
        live: hostLives(w.d),
        nowMs: w.clock.ms,
      }))
        asked.add(r.buildId);
    await sweepFailover(w.d);
    for (const b of v.builds) {
      if (b.state === 'draining') expect(asked.has(b.buildId), b.buildId).toBe(true);
      if (b.state === 'held') expect(asked.has(b.buildId), b.buildId).toBe(false);
      const st = w.failover.state(b.buildId);
      const rec = await w.owners.get(b.buildId);
      const was = before.get(b.buildId)!;
      const why = `${b.buildId.slice(7, 8)}: ${JSON.stringify(b)} vs ${JSON.stringify(st)}`;
      if (b.next === 'move') {
        expect(rec, why).toEqual({ host: b.to, epoch: was!.epoch + 1 });
        expect(st, why).toBeUndefined();
        continue;
      }
      switch (b.state) {
        case 'orphaned':
          expect(st?.kind, why).toBe('wait');
          expect(Math.ceil((st as { until: number }).until / 1000), why).toBe(b.until);
          break;
        case 'stuck':
          expect(st, why).toEqual({ kind: 'stuck', reason: b.stuck });
          break;
        case 'draining':
          expect(st, why).toEqual({ kind: 'drain', until: b.until! * 1000, host: b.owner });
          break;
        default:
          expect(st, why).toBeUndefined();
      }
      if (b.next === 'mark') expect(rec?.orphanAt, why).toBe(NOW_MS);
      else if (b.next === 'clear') expect(rec?.orphanAt, why).toBeUndefined();
      else expect(rec?.orphanAt, why).toBe(was?.orphanAt);
    }
  }

  it('past the start-up grace', async () => {
    await agree(await world());
  });

  it("in the start-up grace: a silent owner's unmarked builds wait for its report, a marked one waits", async () => {
    const w = await world({ restarted: true });
    const b = byId(await failoverView(w.d));
    expect(b.get(C)).toMatchObject({ state: 'owned', next: null });
    expect(b.get(G)).toMatchObject({ state: 'orphaned', next: null, until: NOW_S });
    expect(b.get(S)).toMatchObject({ state: 'orphaned', next: 'mark' });
    await agree(w);
  });

  it('the owner reporting again: its marks are cleared, and it holds nothing orphaned', async () => {
    const w = await world();
    w.hosts.set('host-a', hostState(NOW_S, [A, C, F, G]));
    await w.fence.put('host-a', record(NOW_S));
    const b = byId(await failoverView(w.d));
    expect(b.get(A)).toMatchObject({ state: 'owned', next: 'clear', orphanAt: NOW_S - 100 });
    await agree(w);
  });

  it("a worker's two builds: the view's target is the one host that has both, where the sweep moves them (final review I1, N1)", async () => {
    // X1 and X2 share template t8's worker on the silent host-a. host-b is best for X1 alone (it
    // runs nothing) but has no copy of X2; host-c, busier, has both.
    const X1 = id('7');
    const X2 = id('8');
    const twins = async (o: { restarted?: boolean; x2Copies?: string[] } = {}) => {
      const w = await world(o);
      const t8 = doc(8, X1, 'host-a');
      const b0 = t8.builds[0]!;
      const copies = (hs: string[]) => Object.fromEntries(hs.map((h) => [h, { at: NOW_S }]));
      t8.builds = [
        { ...b0, copies: copies(['host-b', 'host-c']) },
        { ...b0, buildId: X2, copies: copies(o.x2Copies ?? ['host-c']) },
      ];
      w.docs.push(t8);
      for (const b of [X1, X2]) {
        await attachedOnce(w.owners, b, 'host-a');
        await w.owners.markOrphan(b, 0, NOW_MS - 100_000, 90_000);
      }
      w.hosts.set('host-a', hostState(NOW_S - 61, [A, C, F, G, X1, X2]));
      w.hosts.set('host-b', hostState(NOW_S, [...ALL, X1, X2]));
      w.hosts.set('host-c', hostState(NOW_S, [X1, X2], { running: ['x', 'y', 'z'] }));
      await w.fence.put('host-c', record(NOW_S));
      return w;
    };
    // Waiting: both show host-c, and once the wait is over the sweep moves both there.
    {
      const w = await twins();
      const b = byId(await failoverView(w.d));
      expect(b.get(X1)).toMatchObject({ state: 'orphaned', next: null, to: 'host-c' });
      expect(b.get(X2)).toMatchObject({ state: 'orphaned', next: null, to: 'host-c' });
      await agree(w);
      w.clock.ms = NOW_MS - 100_000 + FENCE_S * 1000;
      const nowS = Math.floor(w.clock.ms / 1000);
      for (const h of ['host-b', 'host-c', 'host-d']) await w.fence.put(h, record(nowS));
      w.hosts.set('host-b', hostState(nowS, [...ALL, X1, X2]));
      w.hosts.set('host-c', hostState(nowS, [X1, X2], { running: ['x', 'y', 'z'] }));
      w.hosts.set('host-d', hostState(nowS, [D, E], HOST_D_RUNS));
      const due = byId(await failoverView(w.d));
      expect(due.get(X1)).toMatchObject({ next: 'move', to: 'host-c' });
      expect(due.get(X2)).toMatchObject({ next: 'move', to: 'host-c' });
      await sweepFailover(w.d);
      expect((await w.owners.get(X1))!.host).toBe('host-c');
      expect((await w.owners.get(X2))!.host).toBe('host-c');
    }
    // In the start-up grace, with no host that has both: none, for both.
    {
      const w = await twins({ restarted: true, x2Copies: ['host-d'] });
      const b = byId(await failoverView(w.d));
      expect(b.get(X1)).toMatchObject({ state: 'orphaned', to: null });
      expect(b.get(X2)).toMatchObject({ state: 'orphaned', to: null });
      await agree(w);
    }
  });

  it("a replica set's targets: the view shows each replica going where the sweep and the drain send it (plan 5 D4)", async () => {
    // Template `default`'s set of four: R0 and R1 on the silent host-a, R2 and R3 on the draining
    // host-d. host-b runs nothing, host-c three workers, host-e one; each holds every replica.
    const R = [id('1'), id('2'), id('3'), id('4')];
    const set = async () => {
      const w = await world();
      const handle = (k: number) => `b-${String(k).repeat(12)}${'0'.repeat(14)}`;
      w.docs.push({
        schema: TEMPLATE_DOC_SCHEMA,
        id: 'default',
        owner: null,
        visibility: 'deployment',
        description: '',
        tags: {},
        createdAt: NOW_S,
        builds: R.map((buildId, k) => ({
          handle: handle(k + 1),
          buildId,
          status: 'registered' as const,
          profile: 'default',
          worker: workerIdOf('default', handle(k + 1)),
          spec: { tools: [] },
          request: { image: 'quay.io/moca/default@sha256:1', spec: { tools: [] } },
          replica: k,
          createdAt: NOW_S,
          claim: { host: k < 2 ? 'host-a' : 'host-d', at: NOW_S },
          copies: Object.fromEntries(['host-b', 'host-c', 'host-e'].map((h) => [h, { at: NOW_S }])),
        })),
      });
      for (const b of R.slice(0, 2)) {
        await attachedOnce(w.owners, b, 'host-a');
        await w.owners.markOrphan(b, 0, NOW_MS - 100_000, 90_000);
      }
      for (const b of R.slice(2)) await attachedOnce(w.owners, b, 'host-d');
      w.hosts.set('host-a', hostState(NOW_S - 61, [A, C, F, G, ...R.slice(0, 2)]));
      w.hosts.set('host-b', hostState(NOW_S, [...ALL, ...R]));
      w.hosts.set('host-c', hostState(NOW_S, R, { running: ['x', 'y', 'z'] }));
      w.hosts.set('host-d', hostState(NOW_S, [D, E, ...R.slice(2)], HOST_D_RUNS));
      w.hosts.set('host-e', hostState(NOW_S, R, { running: ['x'] }));
      await w.fence.put('host-c', record(NOW_S));
      await w.fence.put('host-e', record(NOW_S));
      return w;
    };
    const w = await set();
    const b = byId(await failoverView(w.d));
    // The crash path: R0 first, to host-b; R1 then avoids it, to host-e (fewer running than c).
    expect(b.get(R[0]!)).toMatchObject({ state: 'orphaned', to: 'host-b' });
    expect(b.get(R[1]!)).toMatchObject({ state: 'orphaned', to: 'host-e' });
    // The drain decides on its own, from the records: R2 and R3 each to a host that owns neither
    // of its draining siblings, b then e (host-b's R0 and host-e's R1 are on host-a still).
    expect(b.get(R[2]!)).toMatchObject({ state: 'draining', to: 'host-b' });
    expect(b.get(R[3]!)).toMatchObject({ state: 'draining', to: 'host-e' });
    const all = await w.owners.all();
    const asked = drainReleasesFor(w.d, 'host-d', {
      owners: all.owners,
      hosts: await w.fence.all(),
      docs: w.docs,
      live: hostLives(w.d),
      nowMs: w.clock.ms,
    });
    // The wanted answer's drain list says the same (D, of another template, goes to host-b too).
    expect(Object.fromEntries(asked.map((r) => [r.buildId, r.to]))).toEqual({
      [D]: 'host-b',
      [R[2]!]: 'host-b',
      [R[3]!]: 'host-e',
    });
    await agree(w);
    // The waits over: the sweep moves both where the view said.
    w.clock.ms = NOW_MS - 100_000 + FENCE_S * 1000;
    const nowS = Math.floor(w.clock.ms / 1000);
    for (const h of ['host-b', 'host-c', 'host-d', 'host-e']) await w.fence.put(h, record(nowS));
    w.hosts.set('host-b', hostState(nowS, [...ALL, ...R]));
    w.hosts.set('host-c', hostState(nowS, R, { running: ['x', 'y', 'z'] }));
    w.hosts.set('host-d', hostState(nowS, [D, E, ...R.slice(2)], HOST_D_RUNS));
    w.hosts.set('host-e', hostState(nowS, R, { running: ['x'] }));
    const due = byId(await failoverView(w.d));
    expect(due.get(R[0]!)).toMatchObject({ next: 'move', to: 'host-b' });
    expect(due.get(R[1]!)).toMatchObject({ next: 'move', to: 'host-e' });
    await sweepFailover(w.d);
    expect((await w.owners.get(R[0]!))!.host).toBe('host-b');
    expect((await w.owners.get(R[1]!))!.host).toBe('host-e');
    // Now R0 and R1 own host-b and host-e: the drain's replicas go to host-c, the one owning none,
    // then (one sibling on every target) the fewest running: host-b.
    const after = byId(await failoverView(w.d));
    expect(after.get(R[2]!)).toMatchObject({ state: 'draining', to: 'host-c' });
    expect(after.get(R[3]!)).toMatchObject({ state: 'draining', to: 'host-b' });
  });

  it('a draining host gone silent: its builds follow the crash path, none drains', async () => {
    const w = await world();
    w.hosts.set('host-d', hostState(NOW_S - 61, [D, E]));
    await w.fence.put('host-d', record(NOW_S - 61));
    const v = await failoverView(w.d);
    const b = byId(v);
    expect(hostOf(v, 'host-d')).toMatchObject({ drainUndecided: 'silent' });
    expect(b.get(D)).toMatchObject({ state: 'orphaned', next: 'mark' });
    expect(b.get(E)).toMatchObject({ state: 'stuck', stuck: 'relay_too_old' });
    await agree(w);
  });
});

describe('replica sets and one-build moves in the view (plan 5 D7)', () => {
  const R0 = id('7');
  const R1 = id('8');
  /** World's, plus template tr's two replicas, both owned by host-b (a drain left them so). */
  async function replicas(o: { apart?: boolean } = {}) {
    const w = await world();
    const set = doc(9, R0, 'host-b');
    const handle1 = `b-${'8'.repeat(26)}`;
    set.id = 'tr';
    set.builds[0]!.worker = workerIdOf('tr', set.builds[0]!.handle!);
    set.builds[0]!.replica = 0;
    set.builds[0]!.request = { image: 'img@sha256:1', spec: {} };
    set.builds.push({
      ...set.builds[0]!,
      buildId: R1,
      handle: handle1,
      worker: workerIdOf('tr', handle1),
      replica: 1,
    });
    w.docs.push(set);
    await attachedOnce(w.owners, R0, 'host-b');
    await attachedOnce(w.owners, R1, o.apart ? 'host-d' : 'host-b');
    w.hosts.set('host-b', hostState(NOW_S, [...ALL, R0, R1]));
    return w;
  }

  it('lists a set with its owners, coLocated when two members share one; not when apart', async () => {
    {
      const { d } = await replicas();
      const v = await failoverView(d);
      expect(v.replicaSets).toEqual([
        {
          template: 'tr',
          members: [
            {
              buildId: R0,
              replica: 0,
              worker: workerIdOf('tr', `b-${'9'.repeat(26)}`),
              owner: 'host-b',
            },
            {
              buildId: R1,
              replica: 1,
              worker: workerIdOf('tr', `b-${'8'.repeat(26)}`),
              owner: 'host-b',
            },
          ],
          coLocated: true,
        },
      ]);
    }
    {
      const { d } = await replicas({ apart: true });
      expect((await failoverView(d)).replicaSets.map((r) => r.coLocated)).toEqual([false]);
    }
  });

  it('`?host=` keeps the sets with a member that host owns (review R13)', async () => {
    const { d } = await replicas({ apart: true });
    expect((await failoverView(d, 'host-d')).replicaSets.map((r) => r.template)).toEqual(['tr']);
    expect((await failoverView(d, 'host-b')).replicaSets.map((r) => r.template)).toEqual(['tr']);
    expect((await failoverView(d, 'host-a')).replicaSets).toEqual([]);
  });

  it('coLocated counts owned members only: two with no record are not co-located (review R14)', async () => {
    const { d, owners } = await replicas();
    vi.spyOn(owners, 'all').mockImplementation(async () => {
      const all = await MemoryBuildOwners.prototype.all.call(owners);
      all.owners.delete(R0);
      all.owners.delete(R1);
      return all;
    });
    const v = await failoverView(d);
    expect(v.replicaSets[0]!.members.map((m) => m.owner)).toEqual([null, null]);
    expect(v.replicaSets[0]!.coLocated).toBe(false);
  });

  it('lists a move with its hold (no target here: every other host is silent, draining or stale), and a spent one', async () => {
    const { d, hosts } = await replicas();
    hosts.setMove(R0, { host: 'host-b', epoch: 0, graceSeconds: 60, by: 'github:1', since: NOW_S });
    hosts.setMove(R1, { host: 'host-b', epoch: 7, graceSeconds: 60, by: 'github:1', since: NOW_S });
    const v = await failoverView(d);
    expect(v.moves).toEqual([
      {
        buildId: R0,
        template: 'tr',
        worker: workerIdOf('tr', `b-${'9'.repeat(26)}`),
        host: 'host-b',
        epoch: 0,
        asked: null,
        graceSeconds: 60,
        by: 'github:1',
        since: NOW_S,
        state: 'asked',
        to: null,
        hold: 'no_failover_target',
        holdDetail: null,
      },
      expect.objectContaining({ buildId: R1, state: 'spent', hold: null, to: null }),
    ]);
    // The build's own row says the same: held, why.
    expect(byId(v).get(R0)).toMatchObject({ state: 'held', hold: 'no_failover_target' });
    expect(byId(v).get(R1)).toMatchObject({ state: 'owned', hold: null });
  });

  it('a released move: its target, and the build draining', async () => {
    const { d, hosts, fence } = await replicas();
    // host-e: a fresh shared target holding both replicas.
    await fence.put('host-e', record(NOW_S));
    hosts.set('host-e', hostState(NOW_S, [R0, R1]));
    const set = (await d.templates!.list())!.find((x) => x.id === 'tr')!;
    for (const b of set.builds) b.copies = { 'host-e': { at: NOW_S } };
    hosts.setMove(R0, { host: 'host-b', epoch: 0, graceSeconds: 60, by: 'github:1', since: NOW_S });
    const v = await failoverView(d);
    expect(v.moves).toEqual([
      expect.objectContaining({ buildId: R0, state: 'asked', to: 'host-e', hold: null }),
    ]);
    expect(byId(v).get(R0)).toMatchObject({ state: 'draining', to: 'host-e' });
    // A drain of the owner decides it by the drain.
    hosts.setDrain('host-b', DRAIN);
    expect((await failoverView(d)).moves).toEqual([
      expect.objectContaining({ buildId: R0, state: 'drain' }),
    ]);
  });
});

describe('migrations in the view (plan 5 D8, Task 10)', () => {
  /** World's, with a migrations store on its clock: host-d migrates its declared worker. */
  async function migrating() {
    const w = await world();
    const dir = mkdtempSync(join(tmpdir(), 'cp-view-mig-'));
    const provenance = new ProvenanceStore({ dir, now: () => w.clock.ms });
    const store = new MigrationStore({ dir, provenance, now: () => w.clock.ms });
    w.d.migrations = store;
    const m: Migration = {
      worker: 'sbx_default',
      host: 'host-d',
      from: { template: 'default', buildId: importedBuildId('sbx_default') },
      to: { template: 't5', buildId: D, worker: workerOf(5), ownerEpoch: 0 },
      graceSeconds: 60,
      since: NOW_S - 30,
      by: 'github:1',
      state: 'draining',
      attempt: 1,
    };
    await store.change('sbx_default', () => m, 'github:1');
    return { ...w, store, m };
  }
  const step = (w: Awaited<ReturnType<typeof migrating>>, change: Partial<Migration>) =>
    w.store.change('sbx_default', (cur) => ({ ...cur!, ...change }), 'host:host-d');

  it('an open migration is listed with its state, age and due time; past it, overdue', async () => {
    const w = await migrating();
    const v = await failoverView(w.d);
    expect(v.migrations).toEqual([
      {
        worker: 'sbx_default',
        host: 'host-d',
        from: { template: 'default', buildId: importedBuildId('sbx_default') },
        to: { template: 't5', buildId: D, worker: workerOf(5) },
        state: 'draining',
        attempt: 1,
        since: NOW_S - 30,
        ageS: 30,
        until: NOW_S - 30 + 60 + 180,
        overdue: false,
        endedAt: null,
        keyCount: 0,
        reason: null,
        undoEnded: false,
      },
    ]);
    await step(w, { state: 'moved', keys: ['sb-1', 'sb-2'] });
    w.clock.ms = (NOW_S - 30 + 60 + 180 + 1) * 1000;
    expect((await failoverView(w.d)).migrations).toEqual([
      expect.objectContaining({ state: 'moved', keyCount: 2, overdue: true }),
    ]);
  });

  it('a done one is listed for an hour from its end, then gone from the view, kept in the store', async () => {
    const w = await migrating();
    await step(w, { state: 'moved', keys: ['sb-1'] });
    w.clock.ms = NOW_MS + 100_000;
    await step(w, { state: 'done' });
    const ended = NOW_S + 100;
    w.clock.ms = (ended + 3599) * 1000;
    expect((await failoverView(w.d)).migrations).toEqual([
      expect.objectContaining({ state: 'done', endedAt: ended, until: null, overdue: false }),
    ]);
    w.clock.ms = (ended + 3600) * 1000;
    expect((await failoverView(w.d)).migrations).toEqual([]);
    expect(w.store.get('sbx_default')).toMatchObject({ state: 'done', endedAt: ended });
    // Its undo opens it again, listed while open whatever its age.
    await step(w, { state: 'undoing', since: ended + 3600 });
    expect(w.store.get('sbx_default')).not.toHaveProperty('endedAt');
    w.clock.ms = (ended + 3600 + 86_400) * 1000;
    expect((await failoverView(w.d)).migrations).toEqual([
      expect.objectContaining({ state: 'undoing', endedAt: null, overdue: true }),
    ]);
  });

  it('a failed one ends too: listed for an hour from its end, then gone', async () => {
    const w = await migrating();
    w.clock.ms = NOW_MS + 50_000;
    await step(w, { state: 'failed', reason: 'worker_too_old' });
    w.clock.ms = (NOW_S + 50 + 3599) * 1000;
    expect((await failoverView(w.d)).migrations).toEqual([
      expect.objectContaining({ state: 'failed', endedAt: NOW_S + 50, reason: 'worker_too_old' }),
    ]);
    w.clock.ms = (NOW_S + 50 + 3600) * 1000;
    expect((await failoverView(w.d)).migrations).toEqual([]);
  });

  it('an ended undo rolling forward is listed whatever its age, with its stored end, until the agent acknowledges it', async () => {
    const w = await migrating();
    await step(w, { state: 'moved', keys: ['sb-1'] });
    await step(w, { state: 'done' });
    await step(w, { state: 'undoing', since: NOW_S, attempt: 2 });
    w.clock.ms = NOW_MS + 20_000;
    await step(w, { state: 'done', undoEnded: true, reason: 'cancelled' });
    w.clock.ms = NOW_MS + 86_400_000;
    expect((await failoverView(w.d)).migrations).toEqual([
      expect.objectContaining({
        state: 'done',
        undoEnded: true,
        endedAt: NOW_S + 20,
        until: NOW_S + 60 + 180,
        overdue: true,
      }),
    ]);
    await step(w, { acked: 2 });
    expect((await failoverView(w.d)).migrations).toEqual([]);
  });

  it('`?host=` keeps the host’s migrations', async () => {
    const w = await migrating();
    expect((await failoverView(w.d, 'host-d')).migrations.map((m) => m.worker)).toEqual([
      'sbx_default',
    ]);
    expect((await failoverView(w.d, 'host-b')).migrations).toEqual([]);
  });
});
