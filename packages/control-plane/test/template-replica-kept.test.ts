// A tagged or staged replica set is kept active (host failover plan 5, D5): its registered members
// are wanted with no lease, first in their class, as the operator-installed default workers always
// ran; a set stops being wanted once a tag names a set made after it. Placement, the idle grace,
// preemption, the wanted answer and readiness read it as they read a lease.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keptActive, place, readinessOf, wantedBuilds, type HostView } from '../src/activation.js';
import { MemoryBuildOwners } from '../src/build-owner.js';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry, workerIdOf } from '../src/host-handlers.js';
import { planPreemption } from '../src/preemption.js';
import { ProvenanceStore } from '../src/provenance.js';
import {
  FileTemplateCatalog,
  type TemplateBuild,
  type TemplateDoc,
} from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, type Policy } from '../src/template-policy.js';
import { admin, alice, bob, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

const hash = (c: string) => `sha256:${c.repeat(64)}`;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('keptActive and the wanted order (plan 5, D5)', () => {
  const IMG = 'registry.example/sbx@sha256:' + 'd'.repeat(64);
  /** A registered replica `k` of the inputs `spec`, queued at `atMs`. */
  const member = (
    c: string,
    k: number,
    o: { spec?: string; atMs?: number; status?: TemplateBuild['status']; lease?: number } = {},
  ): TemplateBuild => ({
    buildId: hash(c),
    handle: `b-${c.repeat(26)}`,
    status: o.status ?? 'registered',
    profile: 'base',
    worker: `w_${c}`,
    spec: { tools: [] },
    createdAt: Math.floor((o.atMs ?? 1000) / 1000),
    queuedAtMs: o.atMs ?? 1000,
    request: { image: IMG, spec: { set: o.spec ?? 's1' } },
    replica: k,
    ...(o.lease !== undefined
      ? { leases: [{ subject: 'github:1', until: 10_000, since: o.lease }] }
      : {}),
  });
  const plain = (c: string, lease?: number): TemplateBuild => {
    const { replica: _, ...b } = member(c, 0, { spec: `plain-${c}`, lease });
    return b;
  };
  const docOf = (
    builds: TemplateBuild[],
    tags: Record<string, string> = {},
    o: { owner?: string | null; systemWide?: boolean; id?: string } = {},
  ): TemplateDoc => ({
    schema: 'moca-template/1',
    id: o.id ?? 'default',
    owner: o.owner === undefined ? null : o.owner,
    ...(o.systemWide ? { systemWide: true } : {}),
    visibility: 'deployment',
    description: '',
    tags,
    builds,
    createdAt: 0,
  });
  const kept = (d: TemplateDoc) => [...keptActive(d)].sort();
  const wantedIds = (docs: TemplateDoc[], nowS = 100) =>
    wantedBuilds(docs, nowS).map((w) => [w.build.buildId, w.since]);

  it('a set no tag names, with no later set: every registered member, `since` 0, first in its class', () => {
    // The tag names a plain build (the imported default, before the flip): the set is staged.
    const d = docOf(
      [plain('p'), member('a', 0), member('b', 1), member('c', 2, { status: 'queued' })],
      {
        default: hash('p'),
      },
    );
    expect(kept(d)).toEqual([hash('a'), hash('b')]);
    // A system-wide build leased first is wanted after the set; a personal one after both classes.
    const other = docOf([plain('x', 1)], {}, { id: 'sys', owner: 'github:1', systemWide: true });
    const mine = docOf([plain('y', 0)], {}, { id: 'mine', owner: 'github:1' });
    expect(wantedIds([mine, other, d])).toEqual([
      [hash('a'), 0],
      [hash('b'), 0],
      [hash('x'), 1],
      [hash('y'), 0],
    ]);
  });

  it("a set some tag names is wanted whatever its leases say, a lease's since included", () => {
    const d = docOf([member('a', 0, { lease: 50 }), member('b', 1)], { default: hash('b') });
    expect(kept(d)).toEqual([hash('a'), hash('b')]);
    expect(wantedIds([d])).toEqual([
      [hash('a'), 0],
      [hash('b'), 0],
    ]);
    // Its leases expired (now past their end): still wanted.
    expect(wantedIds([d], 20_000)).toEqual([
      [hash('a'), 0],
      [hash('b'), 0],
    ]);
  });

  it('after a tag names a later set, the earlier set is not wanted; a lease keeps one wanted, as today', () => {
    const old = [member('a', 0, { atMs: 1000 }), member('b', 1, { atMs: 1000, lease: 7 })];
    const next = [
      member('c', 0, { spec: 's2', atMs: 2000 }),
      member('e', 1, { spec: 's2', atMs: 2000 }),
    ];
    // Before the flip: the old set tagged, the new one staged (made after it, no later set named).
    expect(kept(docOf([...old, ...next], { default: hash('a') }))).toEqual(
      [hash('a'), hash('b'), hash('c'), hash('e')].sort(),
    );
    // The tag moves to the new set: the old one is wanted no more, but for its lease.
    const flipped = docOf([...old, ...next], { default: hash('c') });
    expect(kept(flipped)).toEqual([hash('c'), hash('e')]);
    expect(wantedIds([flipped])).toEqual([
      [hash('c'), 0],
      [hash('e'), 0],
      [hash('b'), 7],
    ]);
    // Back again (an undo): the old set is tagged, and the new one stays staged, made after it.
    expect(kept(docOf([...old, ...next], { default: hash('b') }))).toEqual(
      [hash('a'), hash('b'), hash('c'), hash('e')].sort(),
    );
    // A tag on a plain build names no set: both sets, neither superseded by a later tagged one...
    expect(kept(docOf([...old, ...next, plain('p')], { default: hash('p') }))).toEqual(
      [hash('a'), hash('b'), hash('c'), hash('e')].sort(),
    );
    // ...and a second tag on the old set keeps it, the new one tagged too.
    expect(kept(docOf([...old, ...next], { default: hash('c'), pinned: hash('a') }))).toEqual(
      [hash('a'), hash('b'), hash('c'), hash('e')].sort(),
    );
  });

  it("a set's age is its first member's, so a replica added later does not make it newer", () => {
    // The old set grew a third replica after the new set was made: still the older set.
    const old = [
      member('a', 0, { atMs: 1000 }),
      member('b', 1, { atMs: 1000 }),
      member('f', 2, { atMs: 3000 }),
    ];
    const next = [member('c', 0, { spec: 's2', atMs: 2000 })];
    expect(kept(docOf([...old, ...next], { default: hash('c') }))).toEqual([hash('c')]);
    // ...and a failed member's re-queue does not make a set with other builds newer; neither the
    // failed build nor a retired one is ever wanted.
    const requeued = [
      member('a', 0, { atMs: 1000 }),
      member('g', 1, { atMs: 500, status: 'failed' }),
      member('h', 1, { atMs: 2500 }),
    ];
    expect(kept(docOf([...requeued, ...next], { default: hash('c') }))).toEqual([hash('c')]);
    const aged = [member('g', 0, { atMs: 500, status: 'failed' }), member('h', 1, { atMs: 2500 })];
    expect(kept(docOf([...aged, member('i', 1, { status: 'retired' })]))).toEqual([hash('h')]);
    // A set whose builds all failed, made again after a newer set was tagged: as new as its new
    // builds, so staged (PR #1457 review).
    expect(kept(docOf([...aged, ...next], { default: hash('c') }))).toEqual(
      [hash('c'), hash('h')].sort(),
    );
  });

  it('a set made again after its builds were retired (or rejected by an admin) is as new as its new builds: staged (review S1)', () => {
    const s1 = member('c', 0, { spec: 's2', atMs: 2000 });
    // S0 at 1000, retired; S1 at 2000, tagged; S0's inputs made again at 3000.
    const again = member('e', 0, { atMs: 3000 });
    const retired = member('a', 0, { atMs: 1000, status: 'retired' });
    expect(kept(docOf([retired, s1, again], { default: hash('c') }))).toEqual(
      [hash('c'), hash('e')].sort(),
    );
    const rejected: TemplateBuild = {
      ...member('a', 0, { atMs: 1000, status: 'rejected' }),
      reason: { rule: 'admin', message: 'broken' },
    };
    expect(kept(docOf([rejected, s1, again], { default: hash('c') }))).toEqual(
      [hash('c'), hash('e')].sort(),
    );
    // ...as after a build rejected at registration (a T.unique clash, re-queued), as after a failed
    // one (PR #1457 review).
    const clashed: TemplateBuild = {
      ...member('a', 0, { atMs: 1000, status: 'rejected' }),
      reason: { rule: 'T.unique', message: 'clash' },
    };
    expect(kept(docOf([clashed, s1, again], { default: hash('c') }))).toEqual(
      [hash('c'), hash('e')].sort(),
    );
  });

  it('two sets queued in the same millisecond: the one whose first build has the larger handle is the later (review nit)', () => {
    const x = member('a', 0, { atMs: 1000 });
    const y = member('c', 0, { spec: 's2', atMs: 1000 });
    // y is the later: a tag on it supersedes x; a tag on x leaves y staged.
    expect(kept(docOf([x, y], { default: hash('c') }))).toEqual([hash('c')]);
    expect(kept(docOf([x, y], { default: hash('a') }))).toEqual([hash('a'), hash('c')].sort());
    // The order is the handles', not the list's.
    expect(kept(docOf([y, x], { default: hash('c') }))).toEqual([hash('c')]);
    // A set's first handle is its smallest among its builds of that age, wherever it is listed:
    // x2's builds e and a (first: a) are older than y (c).
    const x2 = [member('e', 1, { atMs: 1000 }), member('a', 0, { atMs: 1000 })];
    expect(kept(docOf([...x2, y], { default: hash('c') }))).toEqual([hash('c')]);
  });

  it('ages by the queue time in milliseconds, not the whole second of createdAt', () => {
    // Both in second 1; x queued first, though its handle is the larger.
    const x = member('e', 0, { atMs: 1100 });
    const y = member('a', 0, { spec: 's2', atMs: 1900 });
    expect(kept(docOf([x, y], { default: hash('e') }))).toEqual([hash('a'), hash('e')].sort());
    expect(kept(docOf([x, y], { default: hash('a') }))).toEqual([hash('a')]);
  });

  it("a personal template's replicas and every build with no index are unchanged: wanted by leases alone", () => {
    const personal = docOf(
      [member('a', 0), member('b', 1)],
      { default: hash('a') },
      {
        owner: 'github:1',
      },
    );
    expect(kept(personal)).toEqual([]);
    expect(wantedIds([personal])).toEqual([]);
    const plainOnly = docOf([plain('p'), plain('q', 3)], { default: hash('p') });
    expect(kept(plainOnly)).toEqual([]);
    expect(wantedIds([plainOnly])).toEqual([[hash('q'), 3]]);
    // A system-wide template's set (an owner, promoted) is kept as a built-in one's.
    const sys = docOf([member('a', 0)], {}, { owner: 'github:1', systemWide: true });
    expect(kept(sys)).toEqual([hash('a')]);
    // An imported build (no request) is never a member, whatever index it might carry.
    const imp = docOf([{ ...member('a', 0), buildId: 'imported:abc', request: undefined }]);
    expect(kept(imp)).toEqual([]);
  });
});

describe('placement, readiness, the grace and preemption read a kept set as wanted (plan 5, D5)', () => {
  const IMG = 'registry.example/sbx@sha256:' + 'd'.repeat(64);
  const member = (c: string, k: number, extra: Partial<TemplateBuild> = {}): TemplateBuild => ({
    buildId: hash(c),
    handle: `b-${c.repeat(26)}`,
    status: 'registered',
    profile: 'base',
    worker: `w_${c}`,
    spec: { tools: [] },
    createdAt: 1,
    queuedAtMs: 1000,
    request: { image: IMG, spec: { set: 's1' } },
    replica: k,
    ...extra,
  });
  const set = (extra: Partial<TemplateBuild> = {}): TemplateDoc => ({
    schema: 'moca-template/1',
    id: 'default',
    owner: null,
    visibility: 'deployment',
    description: '',
    tags: {},
    builds: [member('a', 0, extra), member('b', 1, extra)],
    createdAt: 0,
  });
  /** A personal template's leased (or, with `lease` undefined, unleased) build. */
  const personal = (c: string, lease?: number): TemplateDoc => ({
    schema: 'moca-template/1',
    id: `p${c}`,
    owner: 'github:1',
    visibility: 'deployment',
    description: '',
    tags: { default: hash(c) },
    builds: [
      {
        buildId: hash(c),
        status: 'registered',
        profile: 'base',
        worker: `w_${c}`,
        spec: { tools: [] },
        createdAt: 0,
        ...(lease !== undefined
          ? { leases: [{ subject: 'github:1', until: 10_000, since: lease }] }
          : {}),
      },
    ],
    createdAt: 0,
  });
  const PINS = new Map([
    [hash('a'), 'h1'],
    [hash('b'), 'h2'],
  ]);
  const both = (over: Partial<HostView> = {}): HostView[] => [
    {
      id: 'h1',
      holds: { [hash('a')]: 'default', [hash('b')]: 'default' },
      activeLimit: 4,
      ...over,
    },
    {
      id: 'h2',
      holds: { [hash('a')]: 'default', [hash('b')]: 'default' },
      activeLimit: 4,
      ...over,
    },
  ];

  it('places each member on its pin, with no lease; readiness reads activating, then active once attached', () => {
    const d = set();
    const p = place([d], both(), 100, new Set(), PINS);
    expect(p.placed.get(hash('a'))).toBe('h1');
    expect(p.placed.get(hash('b'))).toBe('h2');
    const kept = keptActive(d);
    const r = (b: TemplateBuild, attached: string[]) =>
      readinessOf(b, 100, p, new Map(attached.map((w) => [w, 1])), kept.has(b.buildId));
    expect(r(d.builds[0]!, [])).toBe('activating');
    expect(r(d.builds[0]!, ['w_a'])).toBe('active');
    // Not kept (no flag), no lease: as before, attached reads deactivating, absent inactive.
    expect(readinessOf(d.builds[0]!, 100, p, new Map([['w_a', 1]]))).toBe('deactivating');
    expect(readinessOf(d.builds[0]!, 100, p, new Map())).toBe('inactive');
  });

  it('a kept member is never an idle-grace candidate, so never displaced for a wanted build', () => {
    // Both members once leased (the lease ended at 50), now kept; h1 has one slot, running `a`.
    const d = set({ leases: [{ subject: 'github:1', until: 50, since: 1 }] });
    const hosts: HostView[] = [
      {
        id: 'h1',
        holds: { [hash('a')]: 'default', [hash('x')]: 'px' },
        activeLimit: 1,
        running: [hash('a')],
        idleGraceSeconds: 3600,
      },
    ];
    const p = place([d, personal('x', 5)], hosts, 100, new Set(), new Map([[hash('a'), 'h1']]));
    expect(p.graced.has(hash('a'))).toBe(false);
    expect(p.displaced.has(hash('a'))).toBe(false);
    expect(p.placed.get(hash('a'))).toBe('h1');
    expect(p.unplaced.get(hash('x'))).toBe('no_slot');
  });

  it('an earlier set superseded by a tag on a later one: a member with a live sandbox keeps its slot (busy)', () => {
    const d = set();
    const later: TemplateDoc = {
      ...d,
      tags: { default: hash('c') },
      builds: [
        ...d.builds,
        member('c', 0, { request: { image: IMG, spec: { set: 's2' } }, queuedAtMs: 2000 }),
      ],
    };
    const hosts: HostView[] = [
      {
        id: 'h1',
        holds: { [hash('a')]: 'default', [hash('c')]: 'default' },
        activeLimit: 4,
        running: [hash('a')],
      },
    ];
    const pins = new Map([
      [hash('a'), 'h1'],
      [hash('c'), 'h1'],
    ]);
    // A sandbox on `a`'s worker: not wanted, not placed, but it stays and counts.
    const busy = place([later], hosts, 100, new Set(['w_a']), pins);
    expect(busy.placed.has(hash('a'))).toBe(false);
    expect(busy.placed.get(hash('c'))).toBe('h1');
    expect(busy.used.get('h1')).toBe(2);
    // None left: its slot is free.
    expect(place([later], hosts, 100, new Set(), pins).used.get('h1')).toBe(1);
  });

  it('preemption makes room for a kept member, first in its class, and never asks a kept worker', () => {
    // h1: one slot, taken by an idle personal worker; the kept `a` is pinned there and unplaced.
    const d = set();
    const hosts: HostView[] = [
      {
        id: 'h1',
        holds: { [hash('a')]: 'default', [hash('x')]: 'px' },
        activeLimit: 1,
        running: [hash('x')],
        preempt: true,
      },
    ];
    const docs = [d, personal('x', 5)];
    const pins = new Map([[hash('a'), 'h1']]);
    const p = place(docs, hosts, 100, new Set(), pins);
    expect(p.unplaced.get(hash('a'))).toBe('no_slot');
    const inp = {
      sessionWorkers: new Set<string>(),
      startedAt: new Map<string, number>(),
      preemptedAt: new Map<string, number>(),
      busyUntil: new Map<string, number>(),
    };
    planPreemption(docs, hosts, p, 100, inp, pins);
    expect(p.waiting.has(hash('a'))).toBe(true);
    expect([...p.preempt.get('h1')!].map((x) => x.worker)).toEqual(['w_x']);
    // The kept worker running, a system-wide build waiting: nothing personal to ask, and the kept
    // worker is never a candidate.
    const sys: TemplateDoc = { ...personal('y', 3), id: 'sys', systemWide: true };
    const full: HostView[] = [
      {
        id: 'h1',
        holds: { [hash('a')]: 'default', [hash('y')]: 'sys' },
        activeLimit: 1,
        running: [hash('a')],
        preempt: true,
      },
    ];
    const q = place([d, sys], full, 100, new Set(), pins);
    expect(q.placed.get(hash('a'))).toBe('h1');
    expect(q.unplaced.get(hash('y'))).toBe('no_slot');
    planPreemption([d, sys], full, q, 100, inp, pins);
    expect(q.preempt.size).toBe(0);
    expect(q.waiting.size).toBe(0);
  });

  it('a draining host starts no kept member it does not own (unpinned), and the drain leaves the pinned one with its owner', () => {
    const d = set();
    // Unpinned: the draining holder takes none; the other holder takes both.
    const hosts = both();
    hosts[0]!.draining = true;
    const p = place([d], hosts, 100);
    expect(p.placed.get(hash('a'))).toBe('h2');
    expect(p.placed.get(hash('b'))).toBe('h2');
    // Every holder draining: holders_draining, never a start there.
    const all = both({ draining: true });
    expect(place([d], all, 100).unplaced.get(hash('a'))).toBe('holders_draining');
  });
});

/** The replica world of Tasks 1 and 2, with the relay's presence and inventories by route. */
describe('a kept set through the routes (plan 5, D5)', () => {
  const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
  const SAMPLE = JSON.parse(readFileSync(join(EX, 'default.json'), 'utf8')) as Body;
  const { id: _id, image: IMAGE, schema: _s, ...SPEC } = SAMPLE as Body & { image: string };
  const DIGEST = (IMAGE as string).slice((IMAGE as string).indexOf('@') + 1);
  const HOSTS = ['host-a', 'host-b'];
  const NOW_S = NOW_MS / 1000;
  const POLICY: Policy = {
    ...DEFAULT_POLICY,
    quota: { ...DEFAULT_POLICY.quota, memoryMib: 1_048_576 },
  };
  let seq = 0;
  const nextId = () => `${(++seq).toString(16).padStart(12, '0')}${'0'.repeat(20)}`;
  let attached: string[] = [];
  /** The next presence reads that miss every worker (0: none). */
  let presenceMisses = 0;

  const asHost = (host: string, params: Record<string, string> = {}, body: unknown = {}) =>
    ({ ...ctx({ params: { host, ...params }, body }), host }) as ReturnType<typeof ctx> & {
      host: string;
    };
  const inventory = (
    d: TestDeps,
    host: string,
    holds: string[],
    running: string[] = [],
    limits: Body = {},
  ) =>
    HANDLERS.hostInventory!(
      asHost(
        host,
        {},
        {
          holds: holds.map((manifestHash) => ({
            manifestHash,
            template: 'default',
            ...(running.includes(manifestHash) ? { running: true } : {}),
          })),
          limits: {
            activeLimit: 4,
            idleLimitSeconds: 3600,
            agentInstall: true,
            shared: true,
            ...limits,
          },
        },
      ),
      d,
    );
  const records = (handle: string, h: string, vcpus: number = SPEC.vcpus) => ({
    templateRecord: JSON.stringify({
      schema: 'moca-sbx-template/1',
      id: 'default',
      worker: workerIdOf('default', handle),
      snapshot: `default-${handle.slice(2, 14)}`,
      image: IMAGE,
      guest_ram_mb: SPEC.guest_ram_mb,
      vcpus,
      manifest_hash: h,
    }),
    manifest: JSON.stringify({
      hash_version: 2,
      hash: h,
      guest_ram_mb: SPEC.guest_ram_mb,
      vcpus,
      source_image_digest: DIGEST,
    }),
  });
  const H0 = hash('1');
  const H1 = hash('2');

  /** Two replicas registered on host-a and host-b, each held by both; the default tag on the imported build. */
  async function world(spec: Body = SPEC) {
    attached = [];
    presenceMisses = 0;
    const dir = mkdtempSync(join(tmpdir(), 'cp-replica-kept-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const d = makeDeps({
      newId: nextId,
      templates: new FileTemplateCatalog({
        dir,
        declared: [
          {
            id: 'default',
            worker: 'sbx_default',
            description: 'bash, git, Python 3',
            tools: ['bash', 'git', 'python3'],
          },
        ],
        provenance,
      }),
      provenance,
      policy: new FilePolicyStore({ dir, provenance }),
      hosts: new HostRegistry(),
      buildOwners: new MemoryBuildOwners(),
      presence: {
        list: async () => {
          // A read arranged to miss the worker (attachedAfter): unattached on that read alone.
          const now = presenceMisses > 0 ? (presenceMisses--, []) : attached;
          return now.map((w) => ({ sandboxId: w, labels: {}, capacityMax: 3 }));
        },
      },
      config: {
        routeProfile: 'sandbox',
        templateHosts: HOSTS.map((id) => ({ id, token: 'e'.repeat(64) })),
        workerTokens: true,
        workerTokenTtlS: 604_800,
      },
    });
    await d.policy!.set(POLICY, admin.sub);
    for (const h of HOSTS) await inventory(d, h, []);
    await HANDLERS.createTemplateBuild!(
      ctx({
        principal: admin,
        params: { id: 'default' },
        body: { image: IMAGE, spec, replicas: { n: 2, hosts: HOSTS } },
      }),
      d,
    );
    const doc = (await d.templates!.get('default'))!;
    const [r0, r1] = doc.builds
      .filter((b) => b.replica !== undefined && b.status === 'queued')
      .sort((x, y) => x.replica! - y.replica!);
    const handles: string[] = [];
    for (const [host, r, h] of [
      ['host-a', r0!, H0],
      ['host-b', r1!, H1],
    ] as const) {
      await HANDLERS.hostClaimBuilds!(asHost(host, {}, { max: 1 }), d);
      const out = (
        await HANDLERS.hostBuildReport!(
          asHost(host, { build: r.handle! }, { event: 'built', ...records(r.handle!, h) }),
          d,
        )
      ).body as Body;
      expect(out.status).toBe('registered');
      handles.push(r.handle!);
    }
    for (const h of HOSTS) await inventory(d, h, [H0, H1]);
    return {
      d,
      w0: workerIdOf('default', handles[0]!),
      w1: workerIdOf('default', handles[1]!),
    };
  }
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;
  const ids = (xs: Body[] | undefined) => (xs ?? []).map((e) => e.buildId);
  const leases = async (d: TestDeps) =>
    (await d.templates!.get('default'))!.builds.flatMap((b) => b.leases ?? []);
  const readinessOfBuild = async (d: TestDeps, buildId: string) =>
    (
      (
        (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: 'default' } }), d))
          .body as Body
      ).builds as Body[]
    ).find((b) => b.buildId === buildId)?.readiness;

  it('a staged set runs on its own hosts with no lease, and is stopped nowhere else', async () => {
    const { d } = await world();
    const a = await wanted(d, 'host-a');
    const b = await wanted(d, 'host-b');
    expect(ids(a.run)).toEqual([H0]);
    expect(ids(b.run)).toEqual([H1]);
    // The copy each host holds of the other's replica is not run, and not listed to stop either
    // (as a leased build placed elsewhere): nothing runs it here.
    expect(ids(a.stop)).not.toContain(H1);
    expect(ids(b.stop)).not.toContain(H0);
    expect(await leases(d)).toEqual([]);
    expect(await readinessOfBuild(d, H0)).toBe('activating');
  });

  it("a copy running on a host that is not the member's owner is stopped there, as a leased one's", async () => {
    const { d } = await world();
    await inventory(d, 'host-b', [H0, H1], [H0, H1]);
    const b = await wanted(d, 'host-b');
    expect(ids(b.run)).toEqual([H1]);
    expect(ids(b.stop)).toEqual([H0]);
  });

  it('a create on an attached member takes no lease and is never template_not_active', async () => {
    const { d, w0 } = await world();
    attached = [w0];
    expect(await readinessOfBuild(d, H0)).toBe('active');
    const r = await HANDLERS.createSandbox!(
      ctx({ principal: alice, body: { template: `default@${H0}` } }),
      d,
    );
    expect(r.status).toBe(201);
    expect((r.body as Body).buildId).toBe(H0);
    expect(await leases(d)).toEqual([]);
    expect(
      (await d.provenance!.chain('template/default')).filter((x) => x.kind === 'activate'),
    ).toEqual([]);
  });

  const H2 = hash('3');
  /** A later set of other inputs (queued a second later), one replica registered on host-a. */
  async function laterSet(d: TestDeps) {
    d.now = () => NOW_MS + 1000;
    await HANDLERS.createTemplateBuild!(
      ctx({
        principal: admin,
        params: { id: 'default' },
        body: { image: IMAGE, spec: { ...SPEC, vcpus: 4 }, replicas: { n: 1, hosts: ['host-a'] } },
      }),
      d,
    );
    const r = (await d.templates!.get('default'))!.builds.find((b) => b.status === 'queued')!;
    await HANDLERS.hostClaimBuilds!(asHost('host-a', {}, { max: 1 }), d);
    const out = (
      await HANDLERS.hostBuildReport!(
        asHost('host-a', { build: r.handle! }, { event: 'built', ...records(r.handle!, H2, 4) }),
        d,
      )
    ).body as Body;
    expect(out.status).toBe('registered');
  }
  const tag = (d: TestDeps, buildId: string) =>
    d.templates!.update!('default', async (cur) => ({
      ...cur!,
      tags: { ...cur!.tags, default: buildId },
    }));

  it('a tag on a later set: the earlier set leaves `run`, and is stopped where it runs', async () => {
    const { d } = await world();
    await laterSet(d);
    await inventory(d, 'host-a', [H0, H1, H2], [H0]);
    // Staged beside the first: both run.
    expect(ids((await wanted(d, 'host-a')).run).sort()).toEqual([H0, H2].sort());
    await tag(d, H2);
    const a = await wanted(d, 'host-a');
    expect(ids(a.run)).toEqual([H2]);
    expect(ids(a.stop)).toContain(H0);
    expect(await readinessOfBuild(d, H0)).toBe('inactive');
  });

  it("a graced worker displaced for a wanted build is not stopped once a tag names its set again (the stop's re-check)", async () => {
    const { d } = await world();
    await laterSet(d);
    await tag(d, H2);
    // H0, of the earlier set, was leased until 10 s ago: in its idle grace on host-a, which has one
    // slot, which the kept H2 needs.
    await d.templates!.update!('default', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) =>
        b.buildId === H0
          ? { ...b, leases: [{ subject: alice.sub, until: NOW_S - 9, since: 1 }] }
          : b,
      ),
    }));
    await inventory(d, 'host-a', [H0, H1, H2], [H0], { activeLimit: 1, idleGraceSeconds: 3600 });
    const a = await wanted(d, 'host-a');
    expect(ids(a.run)).toEqual([H2]);
    expect(ids(a.stop)).toContain(H0);
    // The tag moves back to H0's set between placement and the stop's re-read (an undo landing).
    const cat = d.templates!;
    const get = cat.get.bind(cat);
    cat.get = async (id: string) => {
      cat.get = get;
      await tag(d, H0);
      return get(id);
    };
    const again = await wanted(d, 'host-a');
    expect(ids(again.stop)).not.toContain(H0);
  });

  /** A sandbox on H0, created while its worker was attached; the worker then detached. */
  async function sandboxOnH0() {
    const w = await world();
    attached = [w.w0];
    const c = await HANDLERS.createSandbox!(
      ctx({ principal: alice, body: { template: `default@${H0}` } }),
      w.d,
    );
    expect(c.status).toBe(201);
    attached = [];
    return { ...w, id: (c.body as Body).id as string };
  }
  const mint = (d: TestDeps, id: string) =>
    HANDLERS.mintSandboxToken!(ctx({ principal: alice, params: { id }, body: {} }), d);

  it("the mint of a sandbox on a member its host can't start is refused template_unavailable, no lease", async () => {
    const { d, id } = await sandboxOnH0();
    await HANDLERS.hostWorkerReport!(
      asHost(
        'host-a',
        {},
        { buildId: H0, event: 'refused', reason: 'unit failed', code: 'start_failed' },
      ),
      d,
    );
    expect(await mint(d, id).catch((e: { code: string }) => e.code)).toBe('template_unavailable');
    expect(await leases(d)).toEqual([]);
  });

  it('the mint of a sandbox on a member attached since the gate read it: minted, no lease', async () => {
    const { d, id, w0 } = await sandboxOnH0();
    attached = [w0];
    // The mint's first presence read misses it; the readiness reads after it see it attached.
    presenceMisses = 1;
    expect((await mint(d, id)).status).toBe(200);
    expect(await leases(d)).toEqual([]);
  });

  it("a full host's Retry-After is the soonest lease's end there, a kept build's slot aside (review S2)", async () => {
    const { d } = await world();
    await laterSet(d);
    await tag(d, H2);
    // H0 and H1 (the earlier set, wanted no more) both built by host-a now, which runs the kept H2
    // and has two slots.
    await d.templates!.update!('default', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) =>
        b.buildId === H1 ? { ...b, claim: { ...b.claim!, host: 'host-a' } } : b,
      ),
    }));
    await inventory(d, 'host-a', [H0, H1, H2], [H2], { activeLimit: 2 });
    const lease = await HANDLERS.activateTemplate!(
      ctx({ principal: bob, params: { id: 'default' }, body: { build: H0, leaseSeconds: 600 } }),
      d,
    );
    expect((lease.body as Body).host).toBe('host-a');
    await inventory(d, 'host-a', [H0, H1, H2], [H2, H0], { activeLimit: 2 });
    const e = (await HANDLERS.activateTemplate!(
      ctx({ principal: alice, params: { id: 'default' }, body: { build: H1 } }),
      d,
    ).catch((x) => x)) as { code: string; message: string; retryAfterS: number };
    expect(e.code).toBe('no_active_slot');
    expect(e.retryAfterS).toBe(600);
    expect(e.message).toBe(
      'every host holding this build is at its active limit with leased builds or builds kept active',
    );
  });

  it('retiring the build `default` names moves the tag to another member of its set, not a newer build (review S3)', async () => {
    const { d } = await world();
    await tag(d, H0);
    // A newer set staged beside it: the newest registered build, but not H0's set.
    await laterSet(d);
    const r = await HANDLERS.retireTemplateBuild!(
      ctx({ principal: admin, params: { id: 'default', build: H0 } }),
      d,
    );
    expect((r.body as Body).default).toMatchObject({ buildId: H1 });
    expect((await d.templates!.get('default'))!.tags.default).toBe(H1);
    // The last member retired: the tag moves as before, to the newest registered build left.
    const left = (await d.templates!.get('default'))!.builds
      .filter((b) => b.status === 'registered' && b.buildId !== H1)
      .reduce((a, b) => (a.createdAt >= b.createdAt ? a : b));
    await HANDLERS.retireTemplateBuild!(
      ctx({ principal: admin, params: { id: 'default', build: H1 } }),
      d,
    );
    expect((await d.templates!.get('default'))!.tags.default).toBe(left.buildId);
  });
});
