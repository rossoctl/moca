// Replica builds (host failover plan 5, D2): a built-in or system-wide template's builds made as one
// set of N, each with its own index in the reuse key, its own build host and its own worker.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import { unitsOf } from '../src/failover.js';
import { HostRegistry, workerIdOf } from '../src/host-handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import { REPLICAS_MAX, replicaSet } from '../src/sandbox-handlers.js';
import { FileTemplateCatalog, type TemplateBuild } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY } from '../src/template-policy.js';
import { admin, alice, codeOf, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const SAMPLE = JSON.parse(readFileSync(join(EX, 'default.json'), 'utf8')) as Record<
  string,
  unknown
>;
const { id: _id, image: IMAGE, schema: _s, ...SPEC } = SAMPLE;
const HOSTS = ['host-a', 'host-b', 'host-c'];
const NOW_S = NOW_MS / 1000;
const DECLARED = [
  {
    id: 'default',
    worker: 'sbx_default',
    description: 'bash, git, Python 3',
    tools: ['bash', 'git', 'python3'],
  },
];
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const LIMITS = {
  activeLimit: 4,
  idleLimitSeconds: 3600,
  buildConcurrency: 1,
  diskFreeGb: 200,
  diskFloorGb: 60,
  agentInstall: true,
  shared: true,
};

let seq = 0;
/** Distinct in the first 12 hex, so each handle names its own worker (workerIdOf). */
const nextId = () => `${(++seq).toString(16).padStart(12, '0')}${'0'.repeat(20)}`;

function world(ids: () => string = nextId): { d: TestDeps; hosts: HostRegistry } {
  const dir = mkdtempSync(join(tmpdir(), 'cp-replicas-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const hosts = new HostRegistry();
  const d = makeDeps({
    newId: ids,
    templates: new FileTemplateCatalog({ dir, declared: DECLARED, provenance }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts,
    config: {
      routeProfile: 'sandbox',
      templateHosts: HOSTS.map((id) => ({ id, token: 'e'.repeat(64) })),
    },
  });
  void d.policy!.set(DEFAULT_POLICY, admin.sub);
  return { d, hosts };
}

const build = (
  d: TestDeps,
  over: Record<string, unknown> = {},
  principal = admin,
  id = 'default',
) =>
  HANDLERS.createTemplateBuild!(
    ctx({ principal, params: { id }, body: { image: IMAGE, spec: SPEC, ...over } }),
    d,
  );
const doc = async (d: TestDeps, id = 'default') => (await d.templates!.get(id))!;
const replicas = async (d: TestDeps) =>
  (await doc(d)).builds
    .filter((b) => b.replica !== undefined)
    .sort((x, y) => x.replica! - y.replica!);

/** Registers a queued build as host `host` built it, and has that host hold its snapshot. */
async function register(d: TestDeps, hosts: HostRegistry, handle: string, host: string) {
  const buildId = `sha256:${handle.slice(2).padEnd(64, '0')}`;
  await d.templates!.update!('default', async (cur) => ({
    ...cur!,
    builds: cur!.builds.map((b) =>
      b.handle === handle
        ? {
            ...b,
            buildId,
            status: 'registered' as const,
            worker: workerIdOf('default', handle),
            claim: { host, at: NOW_S },
          }
        : b,
    ),
  }));
  const st = hosts.get(host);
  hosts.set(host, {
    at: NOW_S,
    holds: { ...(st?.holds ?? {}), [buildId]: 'default' },
    running: [],
    limits: LIMITS,
  });
  return buildId;
}

describe('replica builds (host failover plan 5, D2)', () => {
  it('queues N builds of the inputs, one index, build host, create record and worker each', async () => {
    const { d } = world();
    const r = await build(d, { replicas: { n: 2, hosts: ['host-a', 'host-b'] } });
    expect(r.status).toBe(202);
    const body = r.body as Body;
    expect(body.replicas).toHaveLength(2);
    expect(body.replicas.map((x: Body) => [x.replica, x.status])).toEqual([
      [0, 'queued'],
      [1, 'queued'],
    ]);
    const rs = await replicas(d);
    expect(rs.map((b) => [b.replica, b.claimHost, b.status])).toEqual([
      [0, 'host-a', 'queued'],
      [1, 'host-b', 'queued'],
    ]);
    expect(body.replicas.map((x: Body) => x.handle)).toEqual(rs.map((b) => b.handle));
    expect(new Set(rs.map((b) => workerIdOf('default', b.handle!))).size).toBe(2);
    const chain = await d.provenance!.chain('template/default');
    const creates = chain.filter((x) => x.kind === 'create' && x.body.handle);
    expect(creates.map((x) => [x.body.handle, x.body.replica])).toEqual([
      [rs[0].handle, 0],
      [rs[1].handle, 1],
    ]);
    // The wire shows the index, never the build host.
    const t = (await HANDLERS.getTemplate!(ctx({ principal: admin, params: { id: 'default' } }), d))
      .body as Body;
    const shown = (t.builds as Body[]).filter((b) => b.replica !== undefined);
    expect(shown.map((b) => b.replica).sort()).toEqual([0, 1]);
    for (const b of t.builds as Body[]) expect(b).not.toHaveProperty('claimHost');
  });

  it('a larger n reuses the registered, held replicas and queues only the missing index', async () => {
    const { d, hosts } = world();
    await build(d, { replicas: { n: 2, hosts: ['host-a', 'host-b'] } });
    const [r0, r1] = await replicas(d);
    await register(d, hosts, r0.handle!, 'host-a');
    await register(d, hosts, r1.handle!, 'host-b');
    const r = await build(d, { replicas: { n: 3, hosts: ['host-a', 'host-b', 'host-c'] } });
    expect(r.status).toBe(202);
    const body = r.body as Body;
    expect(body.replicas.map((x: Body) => [x.replica, x.status, x.reused === true])).toEqual([
      [0, 'registered', true],
      [1, 'registered', true],
      [2, 'queued', false],
    ]);
    const rs = await replicas(d);
    expect(rs).toHaveLength(3);
    expect(rs[2]).toMatchObject({ replica: 2, claimHost: 'host-c', status: 'queued' });
    // The same n again: every replica reused, nothing queued.
    const again = await build(d, { replicas: { n: 2 } });
    expect(again.status).toBe(200);
    expect((again.body as Body).replicas.every((x: Body) => x.reused === true)).toBe(true);
    expect(await replicas(d)).toHaveLength(3);
  });

  it('a plain create of the same inputs is not a replica, and a second plain create reuses it', async () => {
    const { d } = world();
    await build(d, { replicas: { n: 2, hosts: ['host-a', 'host-b'] } });
    const plain = await build(d);
    expect(plain.body).not.toHaveProperty('reused');
    expect(plain.body).not.toHaveProperty('replicas');
    const again = await build(d);
    expect(again.body).toMatchObject({ reused: true, build: (plain.body as Body).build });
    const all = (await doc(d)).builds.filter((b) => b.request);
    expect(all).toHaveLength(3);
    expect(all.filter((b) => b.replica === undefined)).toHaveLength(1);
    // And a replica create after it does not take the plain build as replica 0.
    const set = await build(d, { replicas: { n: 2 } });
    expect((set.body as Body).replicas.every((x: Body) => x.reused === true)).toBe(true);
  });

  it("re-rolls a handle whose worker is an existing build's; eight collisions are 500 and write nothing", async () => {
    // Every draw before the last names the same worker (same first 12 hex) as the first build.
    const clash = `${'a'.repeat(12)}${'0'.repeat(20)}`;
    const draws: string[] = [clash, `${'a'.repeat(12)}${'1'.repeat(20)}`, nextId()];
    const { d } = world(() => draws.shift() ?? nextId());
    await build(d); // takes sbx_default_aaaaaaaaaaaa
    const r = await build(d, { replicas: { n: 1 }, spec: { ...SPEC, description: 'another' } });
    expect(r.status).toBe(202);
    const workers = (await doc(d)).builds
      .filter((b) => b.handle)
      .map((b) => workerIdOf('default', b.handle!));
    expect(new Set(workers).size).toBe(workers.length);
    expect(draws).toHaveLength(0); // the colliding second draw was re-rolled

    // Replicas of one create never share a worker with each other either.
    const pair = [clash.replace(/^a/, 'b'), clash.replace(/^a/, 'b'), nextId()];
    const w2 = world(() => pair.shift() ?? nextId());
    await build(w2.d, { replicas: { n: 2, hosts: ['host-a', 'host-b'] } });
    const rs = await replicas(w2.d);
    expect(workerIdOf('default', rs[0].handle!)).not.toBe(workerIdOf('default', rs[1].handle!));
    // So even on one owner the two are two crash and drain units (plan 4c's worker_shared and
    // common-target rules group builds by worker, and never meet two replicas).
    const b0 = await register(w2.d, w2.hosts, rs[0].handle!, 'host-a');
    const b1 = await register(w2.d, w2.hosts, rs[1].handle!, 'host-a');
    const owners = new Map([
      [b0, { host: 'host-a', epoch: 0 }],
      [b1, { host: 'host-a', epoch: 0 }],
    ]);
    const unit = unitsOf([await doc(w2.d)], owners);
    expect(unit(b0)).not.toBe(unit(b1));

    // A plain create never takes a replica's worker either.
    const after = [clash.replace(/^a/, 'c'), clash.replace(/^a/, 'c'), nextId()];
    const w4 = world(() => after.shift() ?? nextId());
    await build(w4.d, { replicas: { n: 1 } });
    await build(w4.d, { spec: { ...SPEC, description: 'plain' } });
    const ws = (await doc(w4.d)).builds
      .filter((b) => b.handle)
      .map((b) => workerIdOf('default', b.handle!));
    expect(ws).toHaveLength(2);
    expect(new Set(ws).size).toBe(2);

    // Every draw collides: 500, no build and no record written.
    const w3 = world(() => clash);
    await build(w3.d); // takes the clashing worker
    const before = (await w3.d.provenance!.chain('template/default')).length;
    const err = await build(w3.d, {
      replicas: { n: 1 },
      spec: { ...SPEC, description: 'another' },
    }).catch((e) => e as { code: string });
    expect(err).toMatchObject({ code: 'internal_error' });
    expect((await doc(w3.d)).builds.filter((b) => b.request)).toHaveLength(1);
    expect((await w3.d.provenance!.chain('template/default')).length).toBe(before);
  });

  it('refuses replicas from a non-admin (403), on a personal template, and a bad n or hosts (400)', async () => {
    const { d } = world();
    // A non-admin is refused before the body is judged further (an invalid n is still 403).
    expect(await codeOf(() => build(d, { replicas: { n: 0 } }, alice))).toBe('forbidden');
    // A personal template: alice's own, then an admin asking for replicas of it.
    await HANDLERS.createTemplate!(
      ctx({ principal: alice, body: { id: 'mine', image: IMAGE, spec: { ...SPEC, id: 'mine' } } }),
      d,
    );
    expect(await codeOf(() => build(d, { replicas: { n: 1 } }, alice, 'mine'))).toBe('forbidden');
    const personal = await build(
      d,
      { replicas: { n: 1 }, spec: { ...SPEC, id: 'mine' } },
      admin,
      'mine',
    ).catch((e) => e as { code: string; message: string });
    expect(personal).toMatchObject({
      code: 'invalid_request',
      message: 'replicas are for a built-in or system-wide template',
    });
    // POST /v1/templates on a new id would make a personal template: refused too.
    expect(
      await codeOf(() =>
        HANDLERS.createTemplate!(
          ctx({
            principal: admin,
            body: { id: 'fresh', image: IMAGE, spec: { ...SPEC, id: 'fresh' }, replicas: { n: 1 } },
          }),
          d,
        ),
      ),
    ).toBe('invalid_request');
    for (const bad of [
      0,
      REPLICAS_MAX + 1,
      1.5,
      '2',
      { n: 0 },
      { n: REPLICAS_MAX + 1 },
      { n: 1.5 },
      { n: '2' },
      { n: 2, hosts: ['host-a', 'host-a'] },
      { n: 2, hosts: ['host-a', 'host-z'] },
      { n: 2, hosts: ['host-a'] },
      { n: 2, hosts: ['host-a', 'host-b', 'host-b'] },
      { n: 1, hosts: 'host-a' },
      { n: 1, hosts: [7] },
    ])
      expect(await codeOf(() => build(d, { replicas: bad })), JSON.stringify(bad)).toBe(
        'invalid_request',
      );
    expect(await replicas(d)).toHaveLength(0);
    // The bounds themselves are admitted.
    expect((await build(d, { replicas: { n: 1 } })).status).toBe(202);
    expect(
      (await build(d, { replicas: { n: REPLICAS_MAX }, spec: { ...SPEC, description: 'max' } }))
        .status,
    ).toBe(202);
  });

  it('with no hosts: the fresh agent-install shared hosts owning fewest of its builds, then by id', async () => {
    const { d, hosts } = world();
    // host-a owns one build of the template; host-b is not shared.
    hosts.set('host-a', { at: NOW_S, holds: {}, running: [], limits: LIMITS });
    hosts.set('host-b', {
      at: NOW_S,
      holds: {},
      running: [],
      limits: { ...LIMITS, shared: false },
    });
    hosts.set('host-c', { at: NOW_S, holds: {}, running: [], limits: LIMITS });
    await build(d, { spec: { ...SPEC, description: 'owned by a' } });
    const plain = (await doc(d)).builds.find((b) => b.request)!;
    await register(d, hosts, plain.handle!, 'host-a');
    await build(d, { replicas: { n: 3 } });
    // host-c owns none, host-a one; fewer qualifying hosts than n repeats them in that order.
    expect((await replicas(d)).map((b) => b.claimHost)).toEqual(['host-c', 'host-a', 'host-c']);

    // A host that reported too long ago is not chosen; ties by id.
    const w = world();
    for (const h of ['host-c', 'host-b', 'host-a'])
      w.hosts.set(h, { at: NOW_S, holds: {}, running: [], limits: LIMITS });
    w.hosts.set('host-a', { at: NOW_S - 10_000, holds: {}, running: [], limits: LIMITS });
    await build(w.d, { replicas: { n: 2 } });
    expect((await replicas(w.d)).map((b) => b.claimHost)).toEqual(['host-b', 'host-c']);
  });

  it('replicaSet: the registered members by index, not a retired one, not a build of other inputs', async () => {
    const { d, hosts } = world();
    await build(d, { replicas: { n: 3, hosts: ['host-a', 'host-b', 'host-c'] } });
    await build(d, { replicas: { n: 1 }, spec: { ...SPEC, description: 'other inputs' } });
    await build(d); // a plain build of the same inputs
    const rs = await replicas(d);
    const [a, b, c] = rs.filter((x) => x.request!.spec.description !== 'other inputs');
    const other = rs.find((x) => x.request!.spec.description === 'other inputs')!;
    // Registered in another order than the index.
    await register(d, hosts, c.handle!, 'host-c');
    await register(d, hosts, a.handle!, 'host-a');
    await register(d, hosts, b.handle!, 'host-b');
    await register(d, hosts, other.handle!, 'host-a');
    await d.templates!.update!('default', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((x) =>
        x.handle === b.handle ? { ...x, status: 'retired' as const } : x,
      ),
    }));
    const t = await doc(d);
    const by = (h: string) => t.builds.find((x) => x.handle === h)!;
    const set = replicaSet(t, by(c.handle!));
    expect(set.map((x) => [x.replica, x.handle])).toEqual([
      [0, a.handle],
      [2, c.handle],
    ]);
    expect(replicaSet(t, by(other.handle!)).map((x) => x.handle)).toEqual([other.handle]);
    const plain = t.builds.find((x) => x.request && x.replica === undefined)! as TemplateBuild;
    expect(replicaSet(t, plain)).toEqual([plain]);
  });
});
