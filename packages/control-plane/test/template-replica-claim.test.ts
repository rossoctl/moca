// The claim's spread (host failover plan 5, D3) and T.unique for a replica (D2): each replica is
// claimed, so built and so owned, by its own host while that host is heard; a replica whose
// report clashes with another build's manifest hash is queued once more, never more.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryBuildOwners } from '../src/build-owner.js';
import { HANDLERS } from '../src/handlers.js';
import { HOST_SILENT_S } from '../src/failover.js';
import { HostRegistry, pinsOf, workerIdOf, type HostState } from '../src/host-handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import { FileTemplateCatalog, type TemplateBuild } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, type Policy } from '../src/template-policy.js';
import { admin, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const SAMPLE = JSON.parse(readFileSync(join(EX, 'default.json'), 'utf8')) as Record<
  string,
  unknown
>;
const {
  id: _id,
  image: IMAGE,
  schema: _s,
  ...SPEC
} = SAMPLE as Record<string, unknown> & {
  image: string;
};
const DIGEST = IMAGE.slice(IMAGE.indexOf('@') + 1);
const HOSTS = ['host-a', 'host-b', 'host-c', 'host-d'];
const NOW_S = NOW_MS / 1000;
const SILENT_AT = NOW_S - HOST_SILENT_S - 1;
const DECLARED = [
  {
    id: 'default',
    worker: 'sbx_default',
    description: 'bash, git, Python 3',
    tools: ['bash', 'git', 'python3'],
  },
];
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const LIMITS: HostState['limits'] = {
  activeLimit: 4,
  idleLimitSeconds: 3600,
  buildConcurrency: 1,
  diskFreeGb: 200,
  diskFloorGb: 60,
  agentInstall: true,
  shared: true,
};
const POLICY: Policy = { ...DEFAULT_POLICY, quota: { ...DEFAULT_POLICY.quota, memoryMib: 4096 } };

let seq = 0;
/** Distinct in the first 12 hex, so each handle names its own worker (workerIdOf). */
const nextId = () => `${(++seq).toString(16).padStart(12, '0')}${'0'.repeat(20)}`;

function world(ids: () => string = nextId): {
  d: TestDeps;
  hosts: HostRegistry;
  owners: MemoryBuildOwners;
} {
  const dir = mkdtempSync(join(tmpdir(), 'cp-replica-claim-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const hosts = new HostRegistry();
  const owners = new MemoryBuildOwners();
  const d = makeDeps({
    newId: ids,
    templates: new FileTemplateCatalog({ dir, declared: DECLARED, provenance }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts,
    buildOwners: owners,
    config: {
      routeProfile: 'sandbox',
      templateHosts: HOSTS.map((id) => ({ id, token: 'e'.repeat(64) })),
      workerTokens: true,
      workerTokenTtlS: 604_800,
    },
  });
  void d.policy!.set(POLICY, admin.sub);
  return { d, hosts, owners };
}

/** A host's state as its last inventory left it. */
const heard = (
  hosts: HostRegistry,
  host: string,
  { at = NOW_S, limits = {} }: { at?: number; limits?: Partial<HostState['limits']> } = {},
) => {
  const st = hosts.get(host);
  hosts.set(host, {
    at,
    holds: st?.holds ?? {},
    running: [],
    limits: { ...LIMITS, ...limits },
  });
};

const createSet = (d: TestDeps, replicas: Body, spec: Body = SPEC) =>
  HANDLERS.createTemplateBuild!(
    ctx({ principal: admin, params: { id: 'default' }, body: { image: IMAGE, spec, replicas } }),
    d,
  );
const createPlain = (d: TestDeps, spec: Body = SPEC) =>
  HANDLERS.createTemplateBuild!(
    ctx({ principal: admin, params: { id: 'default' }, body: { image: IMAGE, spec } }),
    d,
  );
const asHost = (host: string, params: Record<string, string> = {}, body: unknown = {}) =>
  ({ ...ctx({ params: { host, ...params }, body }), host }) as ReturnType<typeof ctx> & {
    host: string;
  };
/** The handles a host's claim got. */
const claim = async (d: TestDeps, host: string, max = 4): Promise<string[]> =>
  (
    (await HANDLERS.hostClaimBuilds!(asHost(host, {}, { max }), d)).body as {
      builds: { build: string }[];
    }
  ).builds.map((b) => b.build);
const doc = async (d: TestDeps) => (await d.templates!.get('default'))!;
const byHandle = async (d: TestDeps, handle: string) =>
  (await doc(d)).builds.find((b) => b.handle === handle)!;
/** The replicas, queued ones included, by index then age. */
const replicas = async (d: TestDeps): Promise<TemplateBuild[]> =>
  (await doc(d)).builds
    .filter((b) => b.replica !== undefined)
    .sort((x, y) => x.replica! - y.replica! || (x.queuedAtMs ?? 0) - (y.queuedAtMs ?? 0));
const hashOf = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;

/** What template-build.sh and build-snapshot.sh write for the default's spec, as files. */
const records = (handle: string, hash: string) => ({
  templateRecord: JSON.stringify({
    schema: 'moca-sbx-template/1',
    id: 'default',
    worker: workerIdOf('default', handle),
    snapshot: `default-${handle.slice(2, 14)}`,
    image: IMAGE,
    guest_ram_mb: SPEC.guest_ram_mb,
    vcpus: SPEC.vcpus,
    manifest_hash: hash,
  }),
  manifest: JSON.stringify({
    hash_version: 2,
    hash,
    guest_ram_mb: SPEC.guest_ram_mb,
    vcpus: SPEC.vcpus,
    source_image_digest: DIGEST,
  }),
});
const reportBuilt = async (d: TestDeps, host: string, handle: string, hash: string) =>
  (
    await HANDLERS.hostBuildReport!(
      asHost(host, { build: handle }, { event: 'built', ...records(handle, hash) }),
      d,
    )
  ).body as Body;
const reportFailed = (d: TestDeps, host: string, handle: string) =>
  HANDLERS.hostBuildReport!(
    asHost(host, { build: handle }, { event: 'failed', step: 'build', message: 'out of disk' }),
    d,
  );

describe("the claim's spread (host failover plan 5, D3)", () => {
  it('gives a replica only to its build host while that host is heard, pinned hosts as asked', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    // Asked against the automatic order (a, b by id), so the claim follows the ask.
    await createSet(d, { n: 2, hosts: ['host-b', 'host-a'] });
    const [r0, r1] = await replicas(d);
    expect([r0!.claimHost, r1!.claimHost]).toEqual(['host-b', 'host-a']);
    expect(await claim(d, 'host-c')).toEqual([]);
    expect(await claim(d, 'host-d')).toEqual([]);
    expect(await claim(d, 'host-a')).toEqual([r1!.handle]);
    expect(await claim(d, 'host-b')).toEqual([r0!.handle]);
    expect((await byHandle(d, r0!.handle!)).claim?.host).toBe('host-b');
    expect((await byHandle(d, r1!.handle!)).claim?.host).toBe('host-a');
  });

  it('spreads automatic build hosts the same way: each host claims its own', async () => {
    const { d, hosts } = world();
    heard(hosts, 'host-a');
    heard(hosts, 'host-b');
    await createSet(d, { n: 2 });
    const [r0, r1] = await replicas(d);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    expect(await claim(d, 'host-a')).toEqual([r0!.handle]);
  });

  it('a host that left: past HOST_SILENT_S its replica goes to a heard host that owns none of the set', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    // Heard exactly HOST_SILENT_S ago: still its build host's.
    heard(hosts, 'host-a', { at: NOW_S - HOST_SILENT_S });
    expect(await claim(d, 'host-c')).toEqual([]);
    // Silent past it: host-b owns replica 1 (on its way), so it waits for host-c, which owns none.
    heard(hosts, 'host-a', { at: SILENT_AT });
    expect(await claim(d, 'host-b')).toEqual([]);
    expect(await claim(d, 'host-c')).toEqual([r0!.handle]);
  });

  it('with no heard host free of the set, any agent-install host, shared or not', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    heard(hosts, 'host-a', { at: SILENT_AT });
    // An unshared host is not free of the set: while host-c is, host-d waits for it.
    heard(hosts, 'host-d', { limits: { shared: false } });
    expect(await claim(d, 'host-d')).toEqual([]);
    // host-c silent too: no host is free of the set, so host-d may take it.
    heard(hosts, 'host-c', { at: SILENT_AT });
    expect(await claim(d, 'host-d')).toEqual([r0!.handle]);
  });

  it('a registered sibling counts where its ownership record puts it, a queued one at its build host', async () => {
    const { d, hosts, owners } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 3, hosts: ['host-a', 'host-b', 'host-c'] });
    const [r0, r1, r2] = await replicas(d);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    expect(await reportBuilt(d, 'host-b', r1!.handle!, hashOf(1))).toMatchObject({
      status: 'registered',
    });
    // Replica 1 moved from its builder to host-d (a crash or drain move).
    await owners.ensure(hashOf(1), 'host-b');
    await owners.markOrphan(hashOf(1), 0, NOW_MS, 0);
    expect(await owners.move(hashOf(1), 0, 'host-d', NOW_MS, 0, NOW_MS)).toBe('moved');
    heard(hosts, 'host-a', { at: SILENT_AT });
    // host-c is to build replica 2 and host-d owns replica 1: neither is free, so they wait for b.
    expect(await claim(d, 'host-c')).toEqual([r2!.handle]);
    expect(await claim(d, 'host-d')).toEqual([]);
    expect(await claim(d, 'host-b')).toEqual([r0!.handle]);
  });

  it('a build of other inputs is no sibling', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    // Another set, of another spec, built on host-c.
    await createSet(d, { n: 1, hosts: ['host-c'] }, { ...SPEC, description: 'other' });
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    expect(await claim(d, 'host-c')).toHaveLength(1);
    heard(hosts, 'host-a', { at: SILENT_AT });
    expect(await claim(d, 'host-c')).toEqual([r0!.handle]);
  });

  it('...and then the host that owns a sibling, when it asks first', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    for (const h of ['host-a', 'host-c', 'host-d']) heard(hosts, h, { at: SILENT_AT });
    expect(await claim(d, 'host-b')).toEqual([r0!.handle]);
  });

  it('a host without agentInstall never gets a replica, even as its build host', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    heard(hosts, 'host-a', { limits: { agentInstall: false } });
    expect(await claim(d, 'host-a')).toEqual([]);
    // Its build host cannot build it, so a free host does (else it would wait for good).
    expect(await claim(d, 'host-c')).toEqual([r0!.handle]);
    // And with its build host silent, an asking host without agentInstall gets nothing.
    heard(hosts, 'host-b', { at: SILENT_AT });
    heard(hosts, 'host-d', { limits: { agentInstall: false } });
    expect(await claim(d, 'host-d')).toEqual([]);
    expect((await byHandle(d, r1!.handle!)).status).toBe('queued');
  });

  it('a non-replica build is claimed as before, by any host, oldest first', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    heard(hosts, 'host-d', { limits: { agentInstall: false, shared: false } });
    await createPlain(d);
    await createSet(d, { n: 1, hosts: ['host-a'] });
    await createPlain(d, { ...SPEC, description: 'another' });
    const plain = (await doc(d)).builds
      .filter((b) => b.replica === undefined && b.request)
      .sort((x, y) => x.queuedAtMs! - y.queuedAtMs! || (x.handle! < y.handle! ? -1 : 1));
    expect(await claim(d, 'host-d', 1)).toEqual([plain[0]!.handle]);
    expect(await claim(d, 'host-d')).toEqual([plain[1]!.handle]);
  });

  it('concurrent claims by every host: each replica to its own host, none twice', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 3, hosts: ['host-a', 'host-b', 'host-c'] });
    const rs = await replicas(d);
    const got = await Promise.all(HOSTS.map((h) => claim(d, h)));
    expect(got).toEqual([[rs[0]!.handle], [rs[1]!.handle], [rs[2]!.handle], []]);
  });

  it('concurrent claims with no build host: two heard hosts take one replica each', async () => {
    // No host was heard at the create, so no replica has a build host (Task 1 leaves it unset).
    const { d, hosts } = world();
    await createSet(d, { n: 2 });
    expect((await replicas(d)).map((b) => b.claimHost)).toEqual([undefined, undefined]);
    heard(hosts, 'host-a');
    heard(hosts, 'host-b');
    const [a, b] = await Promise.all([claim(d, 'host-a'), claim(d, 'host-b')]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]).not.toBe(b[0]);
    // One at a time too: the first asker takes one and leaves the other for the second.
    const w = world();
    await createSet(w.d, { n: 2 });
    heard(w.hosts, 'host-a');
    heard(w.hosts, 'host-b');
    expect(await claim(w.d, 'host-a')).toHaveLength(1);
    expect(await claim(w.d, 'host-a')).toEqual([]);
    expect(await claim(w.d, 'host-b')).toHaveLength(1);
  });

  it('a host that fails after its claim owns nothing of the set: the replica is made again there', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    expect(await claim(d, 'host-a')).toEqual([r0!.handle]);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    await reportFailed(d, 'host-a', r0!.handle!);
    expect((await byHandle(d, r0!.handle!)).status).toBe('failed');
    // The admin asks again: index 0 is queued for host-a, which owns none now, and only it gets it.
    await createSet(d, { n: 2 });
    const again = (await replicas(d)).find((b) => b.replica === 0 && b.status === 'queued')!;
    expect(again.claimHost).toBe('host-a');
    expect(await claim(d, 'host-b')).toEqual([]);
    expect(await claim(d, 'host-c')).toEqual([]);
    expect(await claim(d, 'host-a')).toEqual([again.handle]);
  });

  it('a failed build is no sibling: its host is as free as one that owns none', async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    expect(await claim(d, 'host-b')).toEqual([r1!.handle]);
    await reportFailed(d, 'host-b', r1!.handle!);
    heard(hosts, 'host-a', { at: SILENT_AT });
    expect(await claim(d, 'host-b')).toEqual([r0!.handle]);
  });

  it("the builder's first worker token writes {builder, 0}: each replica is owned and pinned on its own host", async () => {
    const { d, hosts } = world();
    for (const h of HOSTS) heard(hosts, h);
    await createSet(d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(d);
    await claim(d, 'host-a');
    await claim(d, 'host-b');
    expect(await reportBuilt(d, 'host-a', r0!.handle!, hashOf(1))).toMatchObject({
      status: 'registered',
    });
    expect(await reportBuilt(d, 'host-b', r1!.handle!, hashOf(2))).toMatchObject({
      status: 'registered',
    });
    const token = (host: string, handle: string) =>
      HANDLERS.hostWorkerToken!(asHost(host, { worker: workerIdOf('default', handle) }), d);
    expect((await token('host-a', r0!.handle!)).status).toBe(200);
    expect((await token('host-b', r1!.handle!)).status).toBe(200);
    expect(await d.buildOwners!.get(hashOf(1))).toEqual({ host: 'host-a', epoch: 0 });
    expect(await d.buildOwners!.get(hashOf(2))).toEqual({ host: 'host-b', epoch: 0 });
    const pins = await pinsOf(d, [await doc(d)]);
    expect([pins.get(hashOf(1)), pins.get(hashOf(2))]).toEqual(['host-a', 'host-b']);
    // The other host is no builder of it: no token there.
    await expect(token('host-b', r0!.handle!)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('T.unique for a replica (host failover plan 5, D2)', () => {
  /** Two replicas on a and b; replica 0 registered with hashOf(1). */
  async function clashWorld() {
    // The next draws, when a test sets them: else distinct ones.
    const draws: string[] = [];
    const w = world(() => draws.shift() ?? nextId());
    for (const h of HOSTS) heard(w.hosts, h);
    await createSet(w.d, { n: 2, hosts: ['host-a', 'host-b'] });
    const [r0, r1] = await replicas(w.d);
    await claim(w.d, 'host-a');
    await claim(w.d, 'host-b');
    expect(await reportBuilt(w.d, 'host-a', r0!.handle!, hashOf(1))).toMatchObject({
      status: 'registered',
    });
    return { ...w, r0: r0!, r1: r1!, draws };
  }

  it('is queued once more with a new handle, its own worker and the same build host; a second clash stays rejected', async () => {
    const { d, r0, r1, draws } = await clashWorld();
    // The first draw names replica 0's worker: drawn again, as the create does.
    draws.push(`${r0.handle!.slice(2, 14)}${'f'.repeat(20)}`);
    expect(await reportBuilt(d, 'host-b', r1.handle!, hashOf(1))).toEqual({
      status: 'rejected',
      rule: 'T.unique',
    });
    expect(draws).toHaveLength(0);
    const first = await byHandle(d, r1.handle!);
    const again = (await replicas(d)).filter((b) => b.replica === 1 && b.status === 'queued');
    expect(again).toHaveLength(1);
    const next = again[0]!;
    expect(next.handle).not.toBe(r1.handle);
    expect(next).toMatchObject({ claimHost: 'host-b', requeueOf: r1.handle, request: r1.request });
    // A worker of its own: no build of the template names it.
    const workers = (await doc(d)).builds
      .filter((b) => b.handle !== next.handle)
      .flatMap((b) => [b.worker, ...(b.handle ? [workerIdOf('default', b.handle)] : [])]);
    expect(workers).not.toContain(workerIdOf('default', next.handle!));
    // The reason says so, with the rule; the chain has a create for it naming what it re-queues.
    expect(first.status).toBe('rejected');
    expect(first.reason?.rule).toBe('T.unique');
    expect(first.reason?.message).toContain(`queued once more as build ${next.handle}`);
    const chain = await d.provenance!.chain('template/default');
    expect(chain.at(-1)).toMatchObject({
      kind: 'create',
      subject: 'policy',
      body: { handle: next.handle, replica: 1, requeueOf: r1.handle },
    });
    expect(next.provenance).toBeDefined();
    const audited = [...d.streams.values()]
      .flat()
      .filter((e) => e.decision === 'template_build_requeued');
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({
      buildId: next.handle,
      requeueOf: r1.handle,
      rules: 'T.unique',
    });

    // Only host-b gets it, and a second clash is left rejected: no third build of index 1.
    expect(await claim(d, 'host-a')).toEqual([]);
    expect(await claim(d, 'host-b')).toEqual([next.handle]);
    expect(await reportBuilt(d, 'host-b', next.handle!, hashOf(1))).toEqual({
      status: 'rejected',
      rule: 'T.unique',
    });
    const last = await byHandle(d, next.handle!);
    expect(last.reason).toMatchObject({ rule: 'T.unique' });
    expect(last.reason!.message).not.toContain('queued once more');
    expect((await replicas(d)).filter((b) => b.replica === 1)).toHaveLength(2);
    expect((await replicas(d)).some((b) => b.status === 'queued')).toBe(false);
  });

  it('the re-queued replica registers with a hash of its own', async () => {
    const { d, r1 } = await clashWorld();
    await reportBuilt(d, 'host-b', r1.handle!, hashOf(1));
    const [next] = await claim(d, 'host-b');
    expect(await reportBuilt(d, 'host-b', next!, hashOf(3))).toMatchObject({
      status: 'registered',
    });
    expect((await byHandle(d, next!)).worker).toBe(workerIdOf('default', next!));
  });

  it('a non-replica build of a clashing hash is rejected as before, and not queued again', async () => {
    const { d, hosts } = await clashWorld();
    heard(hosts, 'host-c');
    await createPlain(d, { ...SPEC, description: 'plain' });
    const [plain] = await claim(d, 'host-c');
    expect(await reportBuilt(d, 'host-c', plain!, hashOf(1))).toEqual({
      status: 'rejected',
      rule: 'T.unique',
    });
    expect((await doc(d)).builds.filter((b) => b.status === 'queued')).toHaveLength(0);
    expect((await byHandle(d, plain!)).reason!.message).not.toContain('queued once more');
  });

  it('a replica rejected by another rule is not queued again', async () => {
    const { d, r1 } = await clashWorld();
    const r = await HANDLERS.hostBuildReport!(
      asHost(
        'host-b',
        { build: r1.handle! },
        {
          event: 'built',
          ...records(r1.handle!, hashOf(1)),
          manifest: JSON.stringify({
            hash_version: 2,
            hash: hashOf(1),
            guest_ram_mb: SPEC.guest_ram_mb,
            vcpus: 7,
            source_image_digest: DIGEST,
          }),
        },
      ),
      d,
    );
    expect(r.body).toEqual({ status: 'rejected', rule: 'S.vcpus' });
    expect((await replicas(d)).some((b) => b.status === 'queued')).toBe(false);
  });
});
