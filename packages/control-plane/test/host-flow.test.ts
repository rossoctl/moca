import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HANDLERS } from '../src/handlers.js';
import {
  buildJobSpec,
  declaredWorkers,
  healOwners,
  HostRegistry,
  wantedVersion,
  workerIdOf,
} from '../src/host-handlers.js';
import { clearMove, FailoverMemory, sweepFailover } from '../src/failover.js';
import { MemoryHostFenceStore } from '../src/host-fence.js';
import { HostLimitsStore } from '../src/host-limits.js';
import { WantedWake } from '../src/wanted-wake.js';
import { MemoryBuildOwners, type BuildOwners } from '../src/build-owner.js';
import type { CopyAssignment } from '../src/distribution.js';
import { verifyWorkerToken } from '../src/sandbox-token.js';
import {
  templateHostsFromEnv,
  workerTokensEnabled,
  workerTokensFromEnv,
} from '../src/host-config.js';
import { matchRoute, ROUTES } from '../src/routes.js';
import { buildHandler } from '../src/server.js';
import { ProvenanceStore, sha256Hex, verifyExport } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY } from '../src/template-policy.js';
import {
  BUILD_HOST,
  alice,
  bob,
  admin,
  codeOf,
  ctx,
  makeDeps,
  NOW_MS,
  type TestDeps,
} from './helpers/deps.js';

const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const SPEC = JSON.parse(readFileSync(join(EX, 'django__django-11133.json'), 'utf8')) as Record<
  string,
  any
>; // eslint-disable-line @typescript-eslint/no-explicit-any
const GATE = readFileSync(join(EX, 'django__django-11133.gate-record.json'), 'utf8');
const GATE_SHA = `sha256:${sha256Hex(Buffer.from(GATE, 'utf8'))}`;
const { id: ID, image: IMAGE, schema: _s, notes: _n, ...REST } = SPEC;
const DIGEST = IMAGE.slice(IMAGE.indexOf('@') + 1);
const HASH = `sha256:${'a'.repeat(64)}`;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let seq = 0;
async function setup(): Promise<TestDeps> {
  const dir = mkdtempSync(join(tmpdir(), 'cp-host-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const d = makeDeps({
    // Distinct in the first 26 hex characters, which is what a build handle keeps.
    newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
    templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts: new HostRegistry(),
    config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST },
  });
  // A memory allowance, so the create gate (memoryMib, §5.1) admits alice's create in the tests that
  // turn worker tokens (auto-install) on, where no memoryMib would read as 0.
  await d.policy!.set(
    {
      ...DEFAULT_POLICY,
      quota: { ...DEFAULT_POLICY.quota, memoryMib: 1_048_576 },
      trustedGateRecords: [GATE_SHA],
    },
    'github:admin',
  );
  await HANDLERS.createTemplate!(
    ctx({
      principal: alice,
      body: { id: ID, image: IMAGE, spec: REST, profile: 'benchmark', gateRecord: GATE },
    }),
    d,
  );
  return d;
}
const asHost = (host: string, params: Record<string, string> = {}, body: unknown = {}) =>
  ({ ...ctx({ params: { host, ...params }, body }), host }) as ReturnType<typeof ctx> & {
    host: string;
  };

/** What template-build.sh and build-snapshot.sh write for this spec (T and S), as files. */
const records = (over: { t?: Record<string, unknown>; s?: Record<string, unknown> } = {}) => ({
  templateRecord: JSON.stringify({
    schema: 'moca-sbx-template/1',
    id: ID,
    worker: 'sbx_django_django_11133_3d3e705ff379',
    snapshot: 'django-django-11133-3d3e705ff379',
    image: IMAGE,
    guest_ram_mb: 4096,
    vcpus: 2,
    manifest_hash: HASH,
    probe_status: 'vm',
    skip_git_identity_check: true,
    gate_record: { sha256: GATE_SHA, passed: true },
    ...over.t,
  }),
  manifest: JSON.stringify({
    hash_version: 2,
    hash: HASH,
    guest_ram_mb: 4096,
    vcpus: 2,
    source_image_digest: DIGEST,
    ...over.s,
  }),
});

async function claimAndBuild(d: TestDeps): Promise<string> {
  const c = (await HANDLERS.hostClaimBuilds!(asHost('host-1', {}, { max: 1 }), d)).body as Body;
  return c.builds[0].build as string;
}

/** A host's inventory: the snapshots it holds, by manifest hash. */
const inventory = (d: TestDeps, host: string, hashes: string[]) =>
  HANDLERS.hostInventory!(
    asHost(
      host,
      {},
      {
        holds: hashes.map((manifestHash) => ({ manifestHash, template: ID })),
        limits: { activeLimit: 4, idleLimitSeconds: 3600 },
      },
    ),
    d,
  );

/** The worked example's create again, the same inputs: a reuse while a host holds its snapshot. */
const createAgain = (d: TestDeps) =>
  HANDLERS.createTemplate!(
    ctx({
      principal: alice,
      body: { id: ID, image: IMAGE, spec: REST, profile: 'benchmark', gateRecord: GATE },
    }),
    d,
  );

describe('the host agent flow (§6.1, §8.2)', () => {
  it('claims the queued build with what to build, then registers it on a matching built report', async () => {
    const d = await setup();
    const c = (await HANDLERS.hostClaimBuilds!(asHost('host-1', {}, { max: 2 }), d)).body as Body;
    expect(c.builds).toHaveLength(1);
    const job = c.builds[0];
    expect(job).toMatchObject({ template: ID, image: IMAGE });
    expect(job.spec).toMatchObject({
      id: ID,
      image: IMAGE,
      guest_ram_mb: 4096,
      skip_git_identity_check: true,
    });
    expect(job.gateRecord).toBe(`/v1/hosts/host-1/blobs/${GATE_SHA}`);
    const blob = (await HANDLERS.hostBlob!(asHost('host-1', { digest: GATE_SHA }), d)).body as Body;
    expect(Buffer.from(blob.base64, 'base64').toString('utf8')).toBe(GATE);

    // Claimed builds are not handed out twice.
    expect(
      ((await HANDLERS.hostClaimBuilds!(asHost('host-2', {}, { max: 1 }), d)).body as Body).builds,
    ).toEqual([]);

    for (const event of ['building', 'probing']) {
      await HANDLERS.hostBuildReport!(asHost('host-1', { build: job.build }, { event }), d);
    }
    await HANDLERS.hostBuildLog!(
      asHost(
        'host-1',
        { build: job.build },
        { entries: [{ step: 'probe', level: 'info', message: 'OK' }] },
      ),
      d,
    );
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: job.build }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });

    const t = (await HANDLERS.getTemplate!(ctx({ principal: bob, params: { id: ID } }), d))
      .body as Body;
    expect(t.onboarding).toBe('registered');
    expect(t.tags).toEqual({ default: HASH });
    expect(t.builds[0]).toMatchObject({
      buildId: HASH,
      status: 'registered',
      readiness: 'unknown',
    });

    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain.map((x) => x.kind)).toEqual(['create', 'gate', 'check', 'build', 'check']);
    expect(chain[4].body).toMatchObject({ at: 'registration', outcome: 'registered' });
    const exp = JSON.parse(JSON.stringify(await d.provenance!.export([`template/${ID}`])));
    expect(verifyExport(exp)).toMatchObject({ ok: true });
  });

  it.each([
    [
      "a manifest hash that is not the record's",
      { s: { hash: `sha256:${'b'.repeat(64)}` } },
      'S.hash',
    ],
    ['a version-1 manifest', { s: { hash_version: undefined } }, 'S.hash_version'],
    [
      'a rootfs from another image',
      { s: { source_image_digest: `sha256:${'c'.repeat(64)}` } },
      'S.source_image_digest',
    ],
    [
      'another gate record',
      { t: { gate_record: { sha256: `sha256:${'d'.repeat(64)}` } } },
      'T.gate_record',
    ],
    ['another image', { t: { image: 'x@sha256:' + 'e'.repeat(64) } }, 'T.image'],
    ['a dropped identity skip', { t: { skip_git_identity_check: undefined } }, 'T.X12'],
    ['another guest size', { s: { guest_ram_mb: 2048 } }, 'S.guest_ram_mb'],
  ])('rejects, automatically and recorded, a built report with %s', async (_n, over, rule) => {
    const d = await setup();
    const build = await claimAndBuild(d);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build }, { event: 'built', ...records(over) }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'rejected', rule });
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds[0].status).toBe('rejected');
    expect(t.tags).toEqual({});
    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain.at(-1)!.body).toMatchObject({ outcome: 'rejected' });
  });

  it.each([
    ['no host', null],
    ['the reporting host', 'host-1'],
    ['another host', 'host-2'],
  ])(
    'rejects a second build of a snapshot the template already has, %s holding it (one build per build id)',
    async (_n, holder) => {
      const d = await setup();
      const first = await claimAndBuild(d);
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: first }, { event: 'built', ...records() }),
        d,
      );
      // The same image and spec again under another profile and no gate record: not a reuse, so a new
      // build; template-build.sh finds the snapshot already built and reports the same manifest hash.
      const again = await HANDLERS.createTemplate!(
        ctx({
          principal: alice,
          body: {
            id: ID,
            image: IMAGE,
            spec: { ...REST, source_record_digest: undefined, skip_git_identity_check: false },
            profile: 'base',
          },
        }),
        d,
      );
      expect(again.status).toBe(202);
      const second = await claimAndBuild(d);
      expect(second).not.toBe(first);
      // Not a rebuild of the first build (other inputs): never a supersede, whoever holds it.
      if (holder) await inventory(d, holder, [HASH]);
      const r = (
        await HANDLERS.hostBuildReport!(
          asHost('host-1', { build: second }, { event: 'built', ...records() }),
          d,
        )
      ).body as Body;
      expect(r).toEqual({ status: 'rejected', rule: 'T.unique' });
      const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
        .body as Body;
      expect(t.builds.filter((b: Body) => b.buildId === HASH)).toHaveLength(1);
      expect(t.tags).toEqual({ default: HASH });
      const b = (
        await HANDLERS.getTemplateBuild!(
          ctx({ principal: alice, params: { id: ID, build: second } }),
          d,
        )
      ).body as Body;
      expect(b).toMatchObject({ status: 'rejected', reason: { rule: 'T.unique' } });
      expect(b.reason.message).toContain(first);
    },
  );

  it('supersedes a registered build whose snapshot no host holds when it is built again (#816)', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // The snapshot was removed from every host: the next inventory holds nothing, so the same
    // create is admitted as a new build (not a reuse) rather than answered with the old build.
    await inventory(d, 'host-1', []);
    const again = await createAgain(d);
    expect(again.status).toBe(202);
    expect(again.body).not.toHaveProperty('reused');
    const second = await claimAndBuild(d);
    expect(second).not.toBe(first);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    // One usable build for HASH: the new one, with `default`; the old one retired, superseded.
    const ofHash = t.builds.filter((b: Body) => b.buildId === HASH);
    expect(ofHash.map((b: Body) => [b.handle, b.status, b.tags])).toEqual([
      [second, 'registered', ['default']],
      [first, 'retired', []],
    ]);
    expect(ofHash[1].reason).toMatchObject({ step: 'superseded' });
    expect(ofHash[1].reason.message).toContain(second);
    expect(t.tags).toEqual({ default: HASH });
    expect(t.onboarding).toBe('registered');
    // The build id, a bare id and `id@<hash>` name the new build.
    const byId = (
      await HANDLERS.getTemplateBuild!(
        ctx({ principal: alice, params: { id: ID, build: HASH } }),
        d,
      )
    ).body as Body;
    expect(byId).toMatchObject({ handle: second, status: 'registered' });
    // The old build's handle still names it, retired; retiring it again is a no-op.
    const old = await HANDLERS.retireTemplateBuild!(
      ctx({ principal: alice, params: { id: ID, build: first } }),
      d,
    );
    expect(old.body).toMatchObject({ build: first, record: null, status: 'retired' });
    // The records: the new build's build and check, then a retire by the policy naming both.
    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain.slice(-3).map((x) => x.kind)).toEqual(['build', 'check', 'retire']);
    expect(chain.at(-2)!.body).toMatchObject({ outcome: 'registered' });
    expect(chain.at(-1)).toMatchObject({
      subject: 'policy',
      body: {
        build: first,
        buildId: HASH,
        from: 'registered',
        supersededBy: second,
        tags: ['default'],
      },
    });
    const exp = JSON.parse(JSON.stringify(await d.provenance!.export([`template/${ID}`])));
    expect(verifyExport(exp)).toMatchObject({ ok: true });
    // The host holds the new snapshot: the retired twin shares it, so it is never stopped or
    // removed, and a `removed` for it is refused.
    await inventory(d, 'host-1', [HASH]);
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.remove).toEqual([]);
    // Only the new build's own entry (unleased, so stopped): none for the twin.
    expect(w.stop).toEqual([
      { template: ID, buildId: HASH, worker: 'sbx_django_django_11133_3d3e705ff379' },
    ]);
    expect(
      await codeOf(() =>
        HANDLERS.hostWorkerReport!(asHost('host-1', {}, { buildId: HASH, event: 'removed' }), d),
      ),
    ).toBe('build_in_use');
    // And the same create is now a reuse of the new build.
    expect((await createAgain(d)).body).toMatchObject({ reused: true, buildId: HASH });
  });

  describe('with worker tokens on, a build-tag rebuild (self-serve templates §3.3)', () => {
    const HASH_2 = `sha256:${'9'.repeat(64)}`;
    /** b1 registered with its handle-based worker, held by host-1, leased, and tagged `stable`. */
    async function registeredB1() {
      const d = await setup();
      d.config.workerTokens = true;
      const b1 = await claimAndBuild(d);
      const r = (
        await HANDLERS.hostBuildReport!(
          asHost(
            'host-1',
            { build: b1 },
            { event: 'built', ...records({ t: { worker: workerIdOf(ID, b1) } }) },
          ),
          d,
        )
      ).body as Body;
      expect(r).toEqual({ status: 'registered', buildId: HASH });
      await inventory(d, 'host-1', [HASH]);
      await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
      await HANDLERS.moveTemplateTags!(
        ctx({ principal: alice, params: { id: ID }, body: { tags: ['stable'], build: HASH } }),
        d,
      );
      // Handles are random: the rebuild's differs from b1's in its first 12 hex, as a real one does.
      d.newId = () => `abcdef012345${'0'.repeat(20)}`;
      return { d, b1 };
    }
    /** The rebuild's built report: its own worker and snapshot, so a new manifest hash. */
    const reportB2 = async (d: TestDeps, b2: string) =>
      (
        await HANDLERS.hostBuildReport!(
          asHost(
            'host-1',
            { build: b2 },
            {
              event: 'built',
              ...records({
                t: { worker: workerIdOf(ID, b2), manifest_hash: HASH_2 },
                s: { hash: HASH_2 },
              }),
            },
          ),
          d,
        )
      ).body as Body;

    it('supersedes the build it rebuilds by rebuildOf, its leases and tags moving to the new id', async () => {
      const { d, b1 } = await registeredB1();
      const lease = (await d.templates!.get(ID))!.builds[0]!.leases![0]!;
      // Dropped from every inventory: the same inputs are admitted as a rebuild of b1.
      await inventory(d, 'host-1', []);
      expect((await createAgain(d)).status).toBe(202);
      const b2 = await claimAndBuild(d);
      const y = (await d.templates!.get(ID))!.builds.find((x) => x.handle === b2)!;
      expect(y).toMatchObject({ rebuildOf: b1 });
      expect(y.claim?.held).toBeUndefined();
      expect(await reportB2(d, b2)).toEqual({ status: 'registered', buildId: HASH_2 });
      const t = (await d.templates!.get(ID))!;
      const old = t.builds.find((x) => x.handle === b1)!;
      const neu = t.builds.find((x) => x.handle === b2)!;
      expect(old).toMatchObject({ status: 'retired', leases: [], buildId: HASH });
      expect(old.reason).toEqual({
        message: `superseded by build ${b2}: rebuilt, held by no fresh host`,
        step: 'superseded',
      });
      expect(neu).toMatchObject({ status: 'registered', buildId: HASH_2 });
      expect(neu.leases).toEqual([lease]);
      expect(neu.leases![0]!.since).toBe(lease.since);
      expect(t.tags).toEqual({ default: HASH_2, stable: HASH_2 });
      // Both moves are the policy's, at this report.
      expect(t.tagsMeta).toMatchObject({
        default: { at: Math.floor(d.now() / 1000), by: null },
        stable: { at: Math.floor(d.now() / 1000), by: null },
      });
      const chain = await d.provenance!.chain(`template/${ID}`);
      expect(chain.slice(-5).map((x) => x.kind)).toEqual([
        'build',
        'check',
        'retire',
        'tag',
        'tag',
      ]);
      expect((chain.at(-4)!.body as Body).results.find((x: Body) => x.rule === 'T.unique')).toEqual(
        {
          rule: 'T.unique',
          passed: true,
          message: `supersedes registered build ${b1}, whose snapshot no fresh host holds`,
        },
      );
      expect(chain.at(-3)).toMatchObject({
        subject: 'policy',
        body: {
          build: b1,
          buildId: HASH,
          from: 'registered',
          supersededBy: b2,
          reason: `superseded by build ${b2}: rebuilt, held by no fresh host`,
          leasesMoved: 1,
          tags: ['default', 'stable'],
        },
      });
      expect(chain.slice(-2).map((x) => [x.subject, x.body])).toEqual([
        ['policy', { tag: 'default', buildId: HASH_2, before: HASH }],
        ['policy', { tag: 'stable', buildId: HASH_2, before: HASH }],
      ]);
      const exp = JSON.parse(JSON.stringify(await d.provenance!.export([`template/${ID}`])));
      expect(verifyExport(exp)).toMatchObject({ ok: true });
    });

    it('rejects a rebuild of the same manifest hash as a build beside it (T.unique), superseding nothing', async () => {
      const { d, b1 } = await registeredB1();
      await inventory(d, 'host-1', []);
      expect((await createAgain(d)).status).toBe(202);
      const b2 = await claimAndBuild(d);
      // Its own worker, but b1's manifest hash: a same-hash twin is present.
      const r = (
        await HANDLERS.hostBuildReport!(
          asHost(
            'host-1',
            { build: b2 },
            { event: 'built', ...records({ t: { worker: workerIdOf(ID, b2) } }) },
          ),
          d,
        )
      ).body as Body;
      expect(r).toEqual({ status: 'rejected', rule: 'T.unique' });
      const t = (await d.templates!.get(ID))!;
      expect(t.builds.find((x) => x.handle === b1)).toMatchObject({ status: 'registered' });
      expect(t.builds.find((x) => x.handle === b1)!.leases).toHaveLength(1);
      expect(t.builds.find((x) => x.handle === b2)).toMatchObject({
        status: 'rejected',
        reason: {
          rule: 'T.unique',
          message: `another build of this template (${b1}, registered) already has this manifest hash`,
        },
      });
      expect(t.tags).toEqual({ default: HASH, stable: HASH });
      const kinds = (await d.provenance!.chain(`template/${ID}`)).map((x) => x.kind);
      expect(kinds).not.toContain('retire');
    });

    it('supersedes nothing when the old build is retired: the rebuild registers as a new build', async () => {
      const { d, b1 } = await registeredB1();
      await inventory(d, 'host-1', []);
      expect((await createAgain(d)).status).toBe(202);
      const b2 = await claimAndBuild(d);
      expect((await d.templates!.get(ID))!.builds.find((x) => x.handle === b2)).toMatchObject({
        rebuildOf: b1,
      });
      // b1 is retired between the admission and the report (by its owner, say).
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((x) =>
          x.handle === b1 ? { ...x, status: 'retired' as const, leases: [] } : x,
        ),
      }));
      expect(await reportB2(d, b2)).toEqual({ status: 'registered', buildId: HASH_2 });
      const t = (await d.templates!.get(ID))!;
      const old = t.builds.find((x) => x.handle === b1)!;
      expect(old).toMatchObject({ status: 'retired', buildId: HASH });
      expect(old.reason).toBeUndefined();
      expect(t.builds.find((x) => x.handle === b2)!.leases ?? []).toEqual([]);
      // `default` named an ended build, so it takes the new one (#909); `stable` is not moved.
      expect(t.tags).toEqual({ default: HASH_2, stable: HASH });
      const chain = await d.provenance!.chain(`template/${ID}`);
      expect(chain.map((x) => x.kind)).not.toContain('retire');
      expect(chain.slice(-3).map((x) => x.kind)).toEqual(['build', 'check', 'tag']);
      expect((chain.at(-2)!.body as Body).results.find((x: Body) => x.rule === 'T.unique')).toEqual(
        { rule: 'T.unique', passed: true },
      );
    });

    it('supersedes when only a host it is not pinned to holds the old snapshot (a copy; host failover §6.2)', async () => {
      const { d, b1 } = await registeredB1();
      await inventory(d, 'host-1', []);
      expect((await createAgain(d)).status).toBe(202);
      const b2 = await claimAndBuild(d);
      // b1 is pinned to its builder, host-1, which holds it no more: host-2's copy is never placed.
      await inventory(d, 'host-2', [HASH]);
      expect(await reportB2(d, b2)).toEqual({ status: 'registered', buildId: HASH_2 });
      const t = (await d.templates!.get(ID))!;
      expect(t.builds.find((x) => x.handle === b1)).toMatchObject({ status: 'retired' });
    });

    it.each([
      ['the host its ownership record names', 'host-2'],
      ['the reporting host', 'host-1'],
    ])(
      'does not supersede when a fresh host still holds the old snapshot (%s)',
      async (_n, holder) => {
        const { d, b1 } = await registeredB1();
        // Pinned to holder: its owner when it is another host than the builder.
        if (holder !== 'host-1') {
          const owners = new MemoryBuildOwners();
          await owners.ensure(HASH, holder);
          d.buildOwners = owners;
        }
        await inventory(d, 'host-1', []);
        expect((await createAgain(d)).status).toBe(202);
        const b2 = await claimAndBuild(d);
        // Reported after the claim: the reporting host's inventory no longer stands in for the
        // new snapshot, whose hash differs.
        await inventory(d, holder, [HASH]);
        expect(await reportB2(d, b2)).toEqual({ status: 'rejected', rule: 'T.unique' });
        const t = (await d.templates!.get(ID))!;
        expect(t.builds.find((x) => x.handle === b1)).toMatchObject({ status: 'registered' });
        expect(t.builds.find((x) => x.handle === b1)!.leases).toHaveLength(1);
        const message = `build ${b1} is still held by a fresh host: it is usable there, so this rebuild is not registered`;
        expect(t.builds.find((x) => x.handle === b2)).toMatchObject({
          status: 'rejected',
          reason: { rule: 'T.unique', message },
        });
        expect(t.tags).toEqual({ default: HASH, stable: HASH });
        const chain = await d.provenance!.chain(`template/${ID}`);
        expect(chain.map((x) => x.kind)).not.toContain('retire');
        expect(
          (chain.at(-1)!.body as Body).results.find((x: Body) => x.rule === 'T.unique'),
        ).toEqual({ rule: 'T.unique', passed: false, message });
      },
    );

    it('does not supersede when the claiming host held it at the claim', async () => {
      const { d, b1 } = await registeredB1();
      await inventory(d, 'host-1', []);
      expect((await createAgain(d)).status).toBe(202);
      await inventory(d, 'host-1', [HASH]);
      const b2 = await claimAndBuild(d);
      expect(
        (await d.templates!.get(ID))!.builds.find((x) => x.handle === b2)!.claim,
      ).toMatchObject({ held: true });
      // It holds HASH no more by the report: only the claim's `held` keeps b1.
      await inventory(d, 'host-1', []);
      expect(await reportB2(d, b2)).toEqual({ status: 'rejected', rule: 'T.unique' });
      const t = (await d.templates!.get(ID))!;
      expect(t.builds.find((x) => x.handle === b1)).toMatchObject({ status: 'registered' });
      expect(t.builds.find((x) => x.handle === b1)!.leases).toHaveLength(1);
      expect(t.builds.find((x) => x.handle === b2)).toMatchObject({
        status: 'rejected',
        reason: {
          rule: 'T.unique',
          message: `the host already held the snapshot of build ${b1} when it claimed this rebuild: it is no rebuild`,
        },
      });
      expect(t.tags).toEqual({ default: HASH, stable: HASH });
      expect((await d.provenance!.chain(`template/${ID}`)).map((x) => x.kind)).not.toContain(
        'retire',
      );
    });
  });

  it('addresses the build that took a superseded build id over: activate and reject by that id', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', []);
    await createAgain(d);
    const second = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: second }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', [HASH]);
    const act = await HANDLERS.activateTemplate!(
      ctx({ principal: alice, params: { id: ID }, body: { build: HASH } }),
      d,
    );
    expect(act.body).toMatchObject({ buildId: HASH, host: 'host-1' });
    const leases = (await d.templates!.get(ID))!.builds.map((x) => [x.handle, x.leases ?? []]);
    expect(leases.find(([h]) => h === second)![1]).toHaveLength(1);
    expect(leases.find(([h]) => h === first)![1]).toEqual([]);
    const rej = await HANDLERS.rejectTemplateBuild!(
      ctx({
        principal: { ...bob, roles: ['admin'] },
        params: { id: ID, build: HASH },
        body: { reason: 'a rule found broken' },
      }),
      d,
    );
    expect(rej.body).toMatchObject({ build: second, buildId: HASH, status: 'rejected' });
    const after = (await d.templates!.get(ID))!.builds;
    expect(after.find((x) => x.handle === first)).toMatchObject({ status: 'retired' });
    expect(after.find((x) => x.handle === second)).toMatchObject({ status: 'rejected' });
  });

  it('supersedes when only the reporting host lists the snapshot', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', []);
    await createAgain(d);
    const second = await claimAndBuild(d);
    // The reporting host's inventory lists the snapshot it has just built, before its report.
    await inventory(d, 'host-1', [HASH]);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
    const builds = (await d.templates!.get(ID))!.builds;
    expect(builds.find((x) => x.handle === first)).toMatchObject({ status: 'retired' });
  });

  it('supersedes when only a host the build is not pinned to holds the snapshot (a copy; host failover §6.2)', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', []);
    await createAgain(d);
    const second = await claimAndBuild(d);
    // Pinned to its builder, host-1: host-2's copy does not make it usable (placement never starts
    // it there), so the rebuild recovers it.
    await inventory(d, 'host-2', [HASH]);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
    const after = (await d.templates!.get(ID))!.builds;
    expect(after.find((x) => x.handle === first)).toMatchObject({ status: 'retired' });
  });

  it("a copy holder that claims the rebuild is not 'held' by the claim: its report supersedes, and the pin moves to it (host failover §6.2)", async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // host-1, the pin, holds it no more; host-2 already holds a copy when it claims the rebuild.
    await inventory(d, 'host-1', []);
    await inventory(d, 'host-2', [HASH]);
    expect((await createAgain(d)).status).toBe(202);
    const second = (
      (await HANDLERS.hostClaimBuilds!(asHost('host-2', {}, { max: 1 }), d)).body as Body
    ).builds[0].build as string;
    const claim = (await d.templates!.get(ID))!.builds.find((x) => x.handle === second)!.claim;
    expect(claim).toEqual({ host: 'host-2', at: Math.floor(NOW_MS / 1000) });
    // host-2 finds the snapshot already there and reports it: a rebuild, superseding the twin.
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-2', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
    const after = (await d.templates!.get(ID))!.builds;
    expect(after.find((x) => x.handle === first)).toMatchObject({ status: 'retired' });
    // Pinned to its new builder, host-2, which holds the bytes: placed there.
    await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
    const w = (await HANDLERS.hostWanted!(asHost('host-2'), d)).body as Body;
    expect(w.run.map((e: Body) => e.buildId)).toEqual([HASH]);
  });

  it("the claim is 'held' when the claiming host is the old build's pin, or the build is unpinned", async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', []);
    expect((await createAgain(d)).status).toBe(202);
    // The pin (its builder) holds it again by the claim: the "already built" short cut.
    await inventory(d, 'host-1', [HASH]);
    const second = await claimAndBuild(d);
    expect(
      (await d.templates!.get(ID))!.builds.find((x) => x.handle === second)!.claim,
    ).toMatchObject({ held: true });
  });

  it('rejects a rebuild when the fresh host the build is pinned to holds the snapshot by its report', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', []);
    await createAgain(d);
    const second = (
      (await HANDLERS.hostClaimBuilds!(asHost('host-2', {}, { max: 1 }), d)).body as Body
    ).builds[0].build as string;
    expect((await d.templates!.get(ID))!.builds.find((x) => x.handle === second)).toMatchObject({
      rebuildOf: first,
    });
    // The host the first build is pinned to (its builder) reports the snapshot again before the
    // rebuild's report: the first build is usable there, so T.unique, and nothing is superseded.
    await inventory(d, 'host-1', [HASH]);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-2', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'rejected', rule: 'T.unique' });
    const after = (await d.templates!.get(ID))!.builds;
    expect(after.find((x) => x.handle === first)).toMatchObject({ status: 'registered' });
  });

  it("with worker tokens off, a twin supersede on another host is placed there, whatever the heal's record names (host failover §6.2)", async () => {
    const d = await setup();
    const owners = new MemoryBuildOwners();
    d.buildOwners = owners;
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // Held and leased on host-1, whose poll heals the record: {host-1, 0}.
    await inventory(d, 'host-1', [HASH]);
    await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
    const w1 = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w1.run.map((e: Body) => e.buildId)).toEqual([HASH]);
    expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 0 });
    // host-1 goes away (silent past HOST_STALE_S): the same inputs are admitted as a rebuild, which
    // host-2 claims, builds under the same manifest hash and registers, superseding the twin.
    d.hosts!.get('host-1')!.at = NOW_MS / 1000 - 400;
    await inventory(d, 'host-2', []);
    expect((await createAgain(d)).status).toBe(202);
    const second = (
      (await HANDLERS.hostClaimBuilds!(asHost('host-2', {}, { max: 1 }), d)).body as Body
    ).builds[0].build as string;
    await inventory(d, 'host-2', [HASH]);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-2', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
    const builds = (await d.templates!.get(ID))!.builds;
    expect(builds.find((x) => x.handle === first)).toMatchObject({ status: 'retired' });
    // The record still names host-1 (nothing moves it with tokens off), but the pin is the
    // builder, host-2: the moved lease's worker is placed there, and a new lease is admitted.
    expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 0 });
    const w2 = (await HANDLERS.hostWanted!(asHost('host-2'), d)).body as Body;
    expect(w2.run.map((e: Body) => e.buildId)).toEqual([HASH]);
    const lease = await HANDLERS.activateTemplate!(
      ctx({ principal: bob, params: { id: ID }, body: {} }),
      d,
    );
    expect(lease.status).toBe(200);
  });

  it("moves the superseded build's live leases to the rebuild, so its holder's worker keeps running", async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // Leased while held; then the snapshot goes from the host (fresh, holding nothing).
    await inventory(d, 'host-1', [HASH]);
    await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
    await inventory(d, 'host-1', []);
    expect((await createAgain(d)).status).toBe(202);
    const second = await claimAndBuild(d);
    await inventory(d, 'host-1', [HASH]);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
    const builds = (await d.templates!.get(ID))!.builds;
    expect(builds.find((x) => x.handle === first)).toMatchObject({ status: 'retired', leases: [] });
    expect(builds.find((x) => x.handle === second)!.leases).toEqual([
      expect.objectContaining({ subject: alice.sub }),
    ]);
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run.map((e: Body) => e.buildId)).toEqual([HASH]);
    expect(w.stop).toEqual([]);
    const chain = await d.provenance!.chain(`template/${ID}`);
    expect(chain.at(-1)).toMatchObject({ kind: 'retire', body: { leasesMoved: 1 } });
  });

  it('does not reuse a registered build only a host it is not pinned to holds (a copy; host failover §6.2)', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // Its builder (the pin) holds it no more; host-2's copy is never placed.
    await inventory(d, 'host-1', []);
    await inventory(d, 'host-2', [HASH]);
    // Pinned to host-2 by an ownership record, read with worker tokens on: held there, so reused.
    const owners = new MemoryBuildOwners();
    await owners.ensure(HASH, 'host-2');
    d.buildOwners = owners;
    d.config.workerTokens = true;
    expect((await createAgain(d)).body).toMatchObject({ reused: true, buildId: HASH });
    // With tokens off the record is no pin: pinned to its builder, host-1, so not reused.
    d.config.workerTokens = undefined;
    const again = await createAgain(d);
    expect(again.status).toBe(202);
    expect(again.body).not.toHaveProperty('reused');
  });

  it('reuses the registered build when no fresh host reports at all (a control-plane restart)', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // A restart: the host registry is empty until the hosts report again.
    d.hosts = new HostRegistry();
    const again = (await createAgain(d)).body as Body;
    expect(again).toMatchObject({ reused: true, buildId: HASH, status: 'registered' });
    expect((await d.templates!.get(ID))!.builds.filter((x) => x.status === 'queued')).toEqual([]);
  });

  it('reuses the registered build when the only host is silent past HOST_STALE_S', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', [HASH]);
    d.hosts!.get('host-1')!.at = NOW_MS / 1000 - 400;
    expect((await createAgain(d)).body).toMatchObject({ reused: true, buildId: HASH });
  });

  it('rejects a rebuild claimed by a host that already held the snapshot (the already built short cut)', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', [HASH]);
    await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
    // Admitted as a rebuild (a fresh host reported holding nothing of it) ...
    await inventory(d, 'host-1', []);
    expect((await createAgain(d)).status).toBe(202);
    // ... but by its claim the host holds the snapshot again: it finds it already built.
    await inventory(d, 'host-1', [HASH]);
    const second = await claimAndBuild(d);
    expect(
      (await d.templates!.get(ID))!.builds.find((x) => x.handle === second)!.claim,
    ).toMatchObject({
      held: true,
    });
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'rejected', rule: 'T.unique' });
    const old = (await d.templates!.get(ID))!.builds.find((x) => x.handle === first)!;
    expect(old.status).toBe('registered');
    expect(old.leases).toEqual([expect.objectContaining({ subject: alice.sub })]);
  });

  it('does not count a stale host as holding the snapshot at registration', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // host-2 last reported the snapshot long ago (past HOST_STALE_S): it does not count.
    const limits = {
      activeLimit: 4,
      idleLimitSeconds: 3600,
      buildConcurrency: 1,
      diskFreeGb: 200,
      diskFloorGb: 60,
      agentInstall: false,
    };
    d.hosts!.set('host-2', { at: NOW_MS / 1000 - 400, holds: { [HASH]: ID }, running: [], limits });
    // host-1 reports, fresh, holding nothing of it: the snapshot is gone, so a rebuild.
    await inventory(d, 'host-1', []);
    expect((await createAgain(d)).status).toBe(202);
    const second = await claimAndBuild(d);
    const r = (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build: second }, { event: 'built', ...records() }),
        d,
      )
    ).body as Body;
    expect(r).toEqual({ status: 'registered', buildId: HASH });
  });

  it('says how to rebuild when the same snapshot belongs to a retired build', async () => {
    const d = await setup();
    const first = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: first }, { event: 'built', ...records() }),
      d,
    );
    // The first build is retired, but its snapshot is still on the host (removal has not run).
    await d.templates!.update!(ID, async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((x) =>
        x.buildId === HASH ? { ...x, status: 'retired' as const } : x,
      ),
    }));
    const again = await HANDLERS.createTemplate!(
      ctx({
        principal: alice,
        body: {
          id: ID,
          image: IMAGE,
          spec: { ...REST, source_record_digest: undefined, skip_git_identity_check: false },
          profile: 'base',
        },
      }),
      d,
    );
    expect(again.status).toBe(202);
    const second = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: second }, { event: 'built', ...records() }),
      d,
    );
    const b = (
      await HANDLERS.getTemplateBuild!(
        ctx({ principal: alice, params: { id: ID, build: second } }),
        d,
      )
    ).body as Body;
    expect(b).toMatchObject({ status: 'rejected', reason: { rule: 'T.unique' } });
    expect(b.reason.message).toContain('retired build');
    expect(b.reason.message).toContain('change the spec');
  });

  it('records a failed build with its step and message', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost(
        'host-1',
        { build },
        { event: 'failed', step: 'probe', message: 'verify command exited 91' },
      ),
      d,
    );
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds[0].status).toBe('failed');
    expect(
      await codeOf(() =>
        HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event: 'built', ...records() }), d),
      ),
    ).toBe('invalid_request');
  });

  it('lets the owner cancel a build the host is building, and refuses the host its later reports', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event: 'building' }), d);
    const cancel = (principal = alice, ref = build) =>
      HANDLERS.cancelTemplateBuild!(ctx({ principal, params: { id: ID, build: ref } }), d);
    expect(await codeOf(() => cancel(bob))).toBe('forbidden');
    expect(await codeOf(() => cancel(alice, 'b-' + 'f'.repeat(26)))).toBe('template_not_found');
    expect((await cancel()).body).toMatchObject({ templateId: ID, build, status: 'failed' });
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds[0]).toMatchObject({ status: 'failed', reason: { step: 'cancelled' } });
    // The host finishes anyway: its report is refused, so the build never registers.
    expect(
      await codeOf(() =>
        HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event: 'built', ...records() }), d),
      ),
    ).toBe('invalid_request');
    // Once failed, it is not cancelled again; and a new create is not a reuse of it.
    expect(await codeOf(() => cancel())).toBe('invalid_request');
    const again = await HANDLERS.createTemplate!(
      ctx({
        principal: alice,
        body: { id: ID, image: IMAGE, spec: REST, profile: 'benchmark', gateRecord: GATE },
      }),
      d,
    );
    expect(again.status).toBe(202);
    expect(again.body).not.toHaveProperty('reused');
    // The cancel is on the template's stream, and the chain verifies.
    const ex = await d.provenance!.export([`template/${ID}`]);
    expect(verifyExport(ex).ok).toBe(true);
    expect(ex.records.some((r) => r.kind === 'build' && r.body.outcome === 'cancelled')).toBe(true);
  });

  it('keeps a cancel that lands while a built report is being written (re-checked in the update)', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event: 'building' }), d);
    // Hold the report in its first blob write, after it has read the build as `building`.
    const prov = d.provenance!;
    const putBlob = prov.putBlob.bind(prov);
    let entered!: () => void;
    let release!: () => void;
    const inBlob = new Promise<void>((r) => (entered = r));
    const held = new Promise<void>((r) => (release = r));
    prov.putBlob = async (buf: Buffer) => {
      entered();
      await held;
      return putBlob(buf);
    };
    const report = HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records() }),
      d,
    );
    await inBlob;
    await HANDLERS.cancelTemplateBuild!(ctx({ principal: alice, params: { id: ID, build } }), d);
    release();
    expect(await codeOf(() => report)).toBe('invalid_request');
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds[0]).toMatchObject({ status: 'failed', reason: { step: 'cancelled' } });
    expect(t.tags).toEqual({});
    // No record says it was built or registered: the chain holds the cancel only.
    const chain = await prov.chain(`template/${ID}`);
    expect(chain.map((x) => x.kind)).toEqual(['create', 'gate', 'check', 'build']);
    expect(chain.at(-1)!.body).toMatchObject({ outcome: 'cancelled' });
  });

  it('refuses a report with an unknown event, and a building report on a cancelled build', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    expect(
      await codeOf(() =>
        HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event: 'done' }), d),
      ),
    ).toBe('invalid_request');
    await HANDLERS.cancelTemplateBuild!(ctx({ principal: alice, params: { id: ID, build } }), d);
    for (const event of ['building', 'probing', 'failed']) {
      expect(
        await codeOf(() => HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event }), d)),
      ).toBe('invalid_request');
    }
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds[0]).toMatchObject({ status: 'failed', reason: { step: 'cancelled' } });
  });

  it('refuses a report for a build another host claimed (a host reports only for itself)', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    expect(
      await codeOf(() =>
        HANDLERS.hostBuildReport!(asHost('host-2', { build }, { event: 'building' }), d),
      ),
    ).toBe('not_found');
    expect(
      await codeOf(() => HANDLERS.hostBuildLog!(asHost('host-2', { build }, { entries: [] }), d)),
    ).toBe('not_found');
  });

  it('takes subjects in turn when claiming, oldest first within each', async () => {
    const d = await setup();
    let t = NOW_MS;
    d.now = () => (t += 1);
    for (const [p, id] of [
      [alice, 'a-two'],
      [alice, 'a-three'],
      [bob, 'b-one'],
    ] as const) {
      await HANDLERS.createTemplate!(
        ctx({
          principal: p,
          body: {
            id,
            image: IMAGE,
            spec: { ...REST, source_record_digest: undefined, skip_git_identity_check: false },
            profile: 'base',
          },
        }),
        d,
      );
    }
    const c = (await HANDLERS.hostClaimBuilds!(asHost('host-1', {}, { max: 4 }), d)).body as Body;
    expect(c.builds.map((b: Body) => b.template)).toEqual([ID, 'b-one', 'a-two', 'a-three']);
  });

  it('keeps the inventory a host reports', async () => {
    const d = await setup();
    await HANDLERS.hostInventory!(
      asHost(
        'host-1',
        {},
        {
          holds: [{ template: ID, manifestHash: HASH }],
          limits: { activeLimit: 24, idleLimitSeconds: 3600, diskFreeGb: 140, diskFloorGb: 60 },
        },
      ),
      d,
    );
    expect(d.hosts!.get('host-1')).toMatchObject({
      holds: { [HASH]: ID },
      limits: { activeLimit: 24 },
    });
  });
});

describe('worker tokens (self-serve templates §3.2)', () => {
  const NOW_S = Math.floor(NOW_MS / 1000);
  const ISSUER = 'sbx-control-plane';
  const at = (d: TestDeps, s: number) => {
    d.now = () => NOW_MS + s * 1000;
  };
  const tokenOf = (d: TestDeps, host: string, worker: string) =>
    HANDLERS.hostWorkerToken!(asHost(host, { worker }), d);
  /** The refusal's code and its fixed message: the message pins which rule refused. */
  const refusal = async (d: TestDeps, host: string, worker: string) => {
    try {
      await tokenOf(d, host, worker);
    } catch (e) {
      const { code, message } = e as { code: string; message: string };
      return { code, message };
    }
    throw new Error('expected a refusal');
  };
  const FORBIDDEN = {
    id: { code: 'forbidden', message: 'no worker token is issued for this worker id' },
    wId: {
      code: 'forbidden',
      message: "the worker is not named from its build's handle (W.id)",
    },
    host: {
      code: 'forbidden',
      message: 'this host did not build this build and was not assigned a copy',
    },
    held: { code: 'forbidden', message: "this host's last inventory does not hold this build" },
  };
  const UNKNOWN = { code: 'unknown_build', message: 'no registered build has this worker' };
  const OFF = {
    code: 'worker_tokens_off',
    message: 'this deployment does not issue worker tokens',
  };
  /** Set up with the feature on (or not), then claim by host-1 and report built. */
  async function built(
    opts: { on?: boolean; worker?: (handle: string) => string; t?: Record<string, unknown> } = {},
  ) {
    const d = await setup();
    d.config.workerTokens = opts.on ?? true;
    d.config.workerTokenTtlS = 604_800;
    const build = await claimAndBuild(d);
    const worker = opts.worker?.(build) ?? workerIdOf(ID, build);
    const r = await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records({ t: { worker, ...opts.t } }) }),
      d,
    );
    return { d, build, worker, status: (r.body as Body).status as string };
  }

  it('names a build tag worker from the template id and the handle', () => {
    expect(workerIdOf('my-tpl', 'b-0123456789abcdef0123456789')).toBe('sbx_my_tpl_0123456789ab');
  });

  it('issues a token to the host that built it and holds it', async () => {
    const { d, worker, status } = await built();
    expect(status).toBe('registered');
    at(d, 60);
    await inventory(d, 'host-1', [HASH]);
    const before = (await d.provenance!.chain(`template/${ID}`)).length;
    const r = await tokenOf(d, 'host-1', worker);
    expect(r.status).toBe(200);
    const body = r.body as Body;
    const c = verifyWorkerToken(body.token, d.verifyKeys, {
      issuer: ISSUER,
      worker,
      now: NOW_S + 60,
    });
    expect(c).toMatchObject({ sub: worker, host: 'host-1', bld: HASH, iat: NOW_S + 60 });
    expect(c.exp).toBe(NOW_S + 60 + 604_800);
    expect(body.expiresAt).toBe(c.exp);
    // Audited with the host, worker, build and jti, never the token; no provenance record.
    const audited = [...d.streams.values()]
      .flat()
      .filter((e) => e.decision === 'worker_token_issued');
    expect(audited).toEqual([
      expect.objectContaining({ subject: 'host:host-1', worker, buildId: HASH, jti: c.jti }),
    ]);
    expect(d.logLines).toContainEqual(
      expect.objectContaining({ decision: 'worker_token_issued', buildId: HASH, jti: c.jti }),
    );
    const everything = JSON.stringify([...d.streams.values(), d.logLines]);
    expect(everything).not.toContain(body.token);
    expect(everything).not.toContain(body.token.split('.')[2]);
    expect((await d.provenance!.chain(`template/${ID}`)).length).toBe(before);
  });

  it("issues one for a build reported built after the host's last inventory", async () => {
    const d = await setup();
    d.config.workerTokens = true;
    d.config.workerTokenTtlS = 3600;
    await inventory(d, 'host-1', []);
    at(d, 60);
    const build = await claimAndBuild(d);
    const worker = workerIdOf(ID, build);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records({ t: { worker } }) }),
      d,
    );
    const r = await tokenOf(d, 'host-1', worker);
    expect(r.status).toBe(200);
    expect((r.body as Body).expiresAt).toBe(NOW_S + 60 + 3600);
  });

  it('counts a build reported built in the same second as the last inventory as built after it', async () => {
    const d = await setup();
    d.config.workerTokens = true;
    d.config.workerTokenTtlS = 3600;
    await inventory(d, 'host-1', []);
    const build = await claimAndBuild(d);
    const worker = workerIdOf(ID, build);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records({ t: { worker } }) }),
      d,
    );
    expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
  });

  it('refuses a host with no inventory at all (host state is in memory: a restart forgets it)', async () => {
    // builtAt is durable and the host registry is not: after a control-plane restart, "no
    // inventory" must not read as "built after it". The next inventory (every poll) restores it.
    const { d, worker } = await built();
    expect(await refusal(d, 'host-1', worker)).toEqual(FORBIDDEN.held);
    await inventory(d, 'host-1', [HASH]);
    expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
  });

  it('refuses a host that lists in its inventory a build another host built', async () => {
    const { d, worker } = await built();
    at(d, 60);
    await inventory(d, 'host-1', [HASH]);
    await inventory(d, 'host-2', [HASH]);
    expect(await refusal(d, 'host-2', worker)).toEqual(FORBIDDEN.host);
    expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
  });

  it('refuses a build the host no longer holds', async () => {
    const { d, worker } = await built();
    at(d, 60);
    await inventory(d, 'host-1', [HASH]);
    expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
    at(d, 120);
    await inventory(d, 'host-1', []);
    expect(await refusal(d, 'host-1', worker)).toEqual(FORBIDDEN.held);
  });

  it("refuses a declared template's worker", async () => {
    const { d, worker } = await built();
    await inventory(d, 'host-1', [HASH]);
    expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
    d.config.sandbox = {
      ...d.config.sandbox!,
      templates: [
        ...d.config.sandbox!.templates,
        { id: 'curated', worker, description: 'curated', tools: ['bash'] },
      ],
    };
    expect(await refusal(d, 'host-1', worker)).toEqual(FORBIDDEN.id);
  });

  it('declaredWorkers lists the imported builds and SH_SANDBOX_TEMPLATES, not store builds', async () => {
    const { d, worker } = await built();
    const docs = await d.templates!.list();
    const imported = {
      ...docs[0]!,
      id: 'imported',
      builds: [{ ...docs[0]!.builds[0]!, buildId: 'imported:0123456789ab', worker: 'sbx_imp' }],
    };
    expect([...declaredWorkers(d, [...docs, imported])].sort()).toEqual([
      'sbx_default',
      'sbx_imp',
      'sbx_node22',
    ]);
    expect(declaredWorkers(d, docs).has(worker)).toBe(false);
  });

  it('refuses a malformed worker id', async () => {
    const { d } = await built();
    await inventory(d, 'host-1', [HASH]);
    for (const w of [
      'sbx_default',
      'SBX_X_0123456789ab',
      'sbx_x_0123456789AB',
      'sbx__0123456789ab0',
      '',
    ])
      expect(await refusal(d, 'host-1', w), w).toEqual(FORBIDDEN.id);
  });

  it("refuses a digest-named build's worker", async () => {
    // Registered with the feature off, as an operator-installed store build is today.
    const { d, worker, status } = await built({
      on: false,
      // What template-build.sh names it without --build-tag: the image digest's first 12 hex.
      worker: () =>
        `sbx_${ID.replace(/-/g, '_')}_${DIGEST.slice('sha256:'.length, 'sha256:'.length + 12)}`,
    });
    expect(status).toBe('registered');
    d.config.workerTokens = true;
    await inventory(d, 'host-1', [HASH]);
    expect(await refusal(d, 'host-1', worker)).toEqual(FORBIDDEN.wId);
  });

  it('picks the build whose handle names the worker, past a feature-off build that carries the same id', async () => {
    // Build A, registered with the feature off, carries the worker id that build B's handle names.
    // A is the newer build, so the catalog lists it first: a lookup by worker alone finds A.
    const d = await setup();
    d.config.workerTokens = false;
    d.newId = () => `abcdef012345${'0'.repeat(20)}`;
    await HANDLERS.createTemplate!(
      ctx({
        principal: alice,
        body: {
          id: ID,
          image: IMAGE,
          spec: { ...REST, source_record_digest: undefined, skip_git_identity_check: false },
          profile: 'base',
        },
      }),
      d,
    );
    const b = await claimAndBuild(d);
    const a = await claimAndBuild(d);
    expect(a.startsWith('b-abcdef012345')).toBe(true);
    const worker = workerIdOf(ID, b);
    expect(workerIdOf(ID, a)).not.toBe(worker);
    const HASH_B = `sha256:${'c'.repeat(64)}`;
    const report = async (build: string, over: Parameters<typeof records>[0]) =>
      (
        (
          await HANDLERS.hostBuildReport!(
            asHost('host-1', { build }, { event: 'built', ...records(over) }),
            d,
          )
        ).body as Body
      ).status;
    expect(await report(a, { t: { worker } })).toBe('registered');
    d.config.workerTokens = true;
    await inventory(d, 'host-1', [HASH, HASH_B]);
    // Only A carries the id, and A fails W.id: forbidden, not unknown_build.
    expect(await refusal(d, 'host-1', worker)).toEqual(FORBIDDEN.wId);
    expect(await report(b, { t: { worker, manifest_hash: HASH_B }, s: { hash: HASH_B } })).toBe(
      'registered',
    );
    const r = await tokenOf(d, 'host-1', worker);
    expect(r.status).toBe(200);
    const c = verifyWorkerToken((r.body as Body).token, d.verifyKeys, {
      issuer: ISSUER,
      worker,
      now: NOW_S,
    });
    expect(c.bld).toBe(HASH_B);
  });

  it('answers unknown_build for a retired or rejected build, and an unknown worker', async () => {
    const rejected = await built({
      t: { image: 'example.invalid/other@sha256:' + 'b'.repeat(64) },
    });
    expect(rejected.status).toBe('rejected');
    await inventory(rejected.d, 'host-1', [HASH]);
    expect(await refusal(rejected.d, 'host-1', rejected.worker)).toEqual(UNKNOWN);

    const retired = await built();
    await inventory(retired.d, 'host-1', [HASH]);
    expect((await tokenOf(retired.d, 'host-1', retired.worker)).status).toBe(200);
    await HANDLERS.retireTemplateBuild!(
      ctx({ principal: alice, params: { id: ID, build: retired.build } }),
      retired.d,
    );
    expect(await refusal(retired.d, 'host-1', retired.worker)).toEqual(UNKNOWN);

    expect(await refusal(retired.d, 'host-1', 'sbx_nothing_0123456789ab')).toEqual(UNKNOWN);
  });

  it('answers worker_tokens_off with the feature off', async () => {
    const { d, worker } = await built({ on: false });
    await inventory(d, 'host-1', [HASH]);
    expect(await refusal(d, 'host-1', worker)).toEqual(OFF);
    d.config.workerTokens = true;
    expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
    // With no sandbox config, there is no issuer to sign for.
    d.config.sandbox = undefined;
    expect(await refusal(d, 'host-1', worker)).toEqual(OFF);
  });

  describe("with the build's ownership record (host failover §6.2)", () => {
    /** Built by host-1, which holds it; the deps carry a fresh MemoryBuildOwners. */
    async function owned() {
      const b = await built();
      const owners = new MemoryBuildOwners();
      b.d.buildOwners = owners;
      await inventory(b.d, 'host-1', [HASH]);
      return { ...b, owners };
    }
    const claimsOf = (d: TestDeps, body: Body, worker: string) =>
      verifyWorkerToken(body.token, d.verifyKeys, { issuer: ISSUER, worker, now: NOW_S });
    const issued = (d: TestDeps) =>
      [...d.streams.values()].flat().filter((e) => e.decision === 'worker_token_issued');

    it('writes {host-1, 0} on the first issue to the building host, and the token carries epoch 0', async () => {
      const { d, worker, owners } = await owned();
      expect(await owners.get(HASH)).toBeUndefined();
      const r = await tokenOf(d, 'host-1', worker);
      expect(r.status).toBe(200);
      expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 0 });
      expect(claimsOf(d, r.body as Body, worker).epoch).toBe(0);
    });

    it('refuses the building host once the build has moved away, and audits nothing', async () => {
      const { d, worker, owners } = await owned();
      expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
      // The sweep's move: marked orphaned, then moved against that orphanAt.
      await owners.markOrphan(HASH, 0, NOW_MS, 0);
      expect(await owners.move(HASH, 0, 'host-2', NOW_MS, 0, NOW_MS)).toBe('moved');
      const before = issued(d).length;
      expect(await refusal(d, 'host-1', worker)).toEqual({
        code: 'forbidden',
        message: 'this host does not own this build',
      });
      expect(issued(d).length).toBe(before);
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 1 });
    });

    it("carries the record's epoch: 2 after a move away and back", async () => {
      const { d, worker, owners } = await owned();
      await owners.ensure(HASH, 'host-1');
      // The sweep's move: marked orphaned, then moved against that orphanAt.
      await owners.markOrphan(HASH, 0, 1e15, 0);
      expect(await owners.move(HASH, 0, 'host-2', 1e15, 0, 1e15)).toBe('moved');
      // The sweep's move: marked orphaned, then moved against that orphanAt.
      await owners.markOrphan(HASH, 1, 1e15, 0);
      expect(await owners.move(HASH, 1, 'host-1', 1e15, 0, 1e15)).toBe('moved');
      const r = await tokenOf(d, 'host-1', worker);
      expect(r.status).toBe(200);
      expect(claimsOf(d, r.body as Body, worker).epoch).toBe(2);
    });

    describe('to a host assigned a copy (host failover §5)', () => {
      /** host-1 built it and holds it; host-2 is assigned a copy (`failed` as given). */
      async function assigned(failed?: CopyAssignment['failed']) {
        const b = await owned();
        await b.d.templates!.update!(ID, async (cur) => ({
          ...cur!,
          builds: cur!.builds.map((x) =>
            x.buildId === HASH
              ? { ...x, copies: { 'host-2': { at: NOW_S, ...(failed ? { failed } : {}) } } }
              : x,
          ),
        }));
        return b;
      }

      it('issues one to an assigned host that holds the build, once the record makes it owner', async () => {
        const { d, worker, owners } = await assigned();
        expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
        at(d, 60);
        await inventory(d, 'host-2', [HASH]);
        expect(await refusal(d, 'host-2', worker)).toEqual({
          code: 'forbidden',
          message: 'this host does not own this build',
        });
        // The sweep's move: marked orphaned, then moved against that orphanAt.
        await owners.markOrphan(HASH, 0, NOW_MS, 0);
        expect(await owners.move(HASH, 0, 'host-2', NOW_MS, 0, NOW_MS)).toBe('moved');
        const r = await tokenOf(d, 'host-2', worker);
        expect(r.status).toBe(200);
        const c = verifyWorkerToken((r.body as Body).token, d.verifyKeys, {
          issuer: ISSUER,
          worker,
          now: NOW_S + 60,
        });
        expect(c).toMatchObject({ host: 'host-2', bld: HASH, epoch: 1 });
      });

      it('writes no record for an assigned host: with none, it is refused and the builder still owns it', async () => {
        const { d, worker, owners } = await assigned();
        at(d, 60);
        await inventory(d, 'host-2', [HASH]);
        expect(await refusal(d, 'host-2', worker)).toEqual({
          code: 'forbidden',
          message: 'this host does not own this build',
        });
        expect(await owners.get(HASH)).toBeUndefined();
        expect((await tokenOf(d, 'host-1', worker)).status).toBe(200);
        expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 0 });
      });

      it('refuses an assigned host that does not hold it, even reported built after its inventory', async () => {
        const { d, worker, owners } = await assigned();
        await owners.ensure(HASH, 'host-1');
        // The sweep's move: marked orphaned, then moved against that orphanAt.
        await owners.markOrphan(HASH, 0, NOW_MS, 0);
        expect(await owners.move(HASH, 0, 'host-2', NOW_MS, 0, NOW_MS)).toBe('moved');
        // host-2's inventory is older than the build's `built` report: that rule is the builder's.
        at(d, -60);
        await inventory(d, 'host-2', []);
        at(d, 60);
        expect(await refusal(d, 'host-2', worker)).toEqual(FORBIDDEN.held);
      });

      it('refuses a host whose copy failed incompatible, though it lists the build', async () => {
        const { d, worker, owners } = await assigned({
          code: 'incompatible',
          reason: 'probe restore failed',
          at: NOW_S,
        });
        await owners.ensure(HASH, 'host-1');
        // The sweep's move: marked orphaned, then moved against that orphanAt.
        await owners.markOrphan(HASH, 0, NOW_MS, 0);
        expect(await owners.move(HASH, 0, 'host-2', NOW_MS, 0, NOW_MS)).toBe('moved');
        at(d, 60);
        await inventory(d, 'host-2', [HASH]);
        expect(await refusal(d, 'host-2', worker)).toEqual(FORBIDDEN.host);
      });

      it('issues one to a host holding a copy whose earlier failure was retried (the failure is a retry note)', async () => {
        const { d, worker, owners } = await assigned({
          code: 'copy_failed',
          reason: 'rsync: connection reset',
          at: NOW_S,
        });
        await owners.ensure(HASH, 'host-1');
        // The sweep's move: marked orphaned, then moved against that orphanAt.
        await owners.markOrphan(HASH, 0, NOW_MS, 0);
        expect(await owners.move(HASH, 0, 'host-2', NOW_MS, 0, NOW_MS)).toBe('moved');
        at(d, 60);
        await inventory(d, 'host-2', []);
        expect(await refusal(d, 'host-2', worker)).toEqual(FORBIDDEN.held);
        at(d, 700);
        await inventory(d, 'host-2', [HASH]);
        expect((await tokenOf(d, 'host-2', worker)).status).toBe(200);
      });

      it('refuses an unassigned host that lists the build, with the new message', async () => {
        const { d, worker, owners } = await owned();
        await owners.ensure(HASH, 'host-1');
        // The sweep's move: marked orphaned, then moved against that orphanAt.
        await owners.markOrphan(HASH, 0, NOW_MS, 0);
        expect(await owners.move(HASH, 0, 'host-3', NOW_MS, 0, NOW_MS)).toBe('moved');
        at(d, 60);
        await inventory(d, 'host-3', [HASH]);
        expect(await refusal(d, 'host-3', worker)).toEqual(FORBIDDEN.host);
      });
    });

    it('mints no epoch claim with no ownership store, as before', async () => {
      const { d, worker } = await built();
      await inventory(d, 'host-1', [HASH]);
      const r = await tokenOf(d, 'host-1', worker);
      expect('epoch' in claimsOf(d, r.body as Body, worker)).toBe(false);
    });
  });
});

describe('the wanted pass heals a missing ownership record (host failover §6.2)', () => {
  /** Built by host-1, held there and leased by alice: placed on host-1. host-2 reports, holding nothing. */
  async function placed(owners?: BuildOwners) {
    const d = await setup();
    if (owners) d.buildOwners = owners;
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records() }),
      d,
    );
    await inventory(d, 'host-1', [HASH]);
    await inventory(d, 'host-2', []);
    await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
    return d;
  }
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;

  it("writes {host-1, 0} on host-1's poll; host-2, which does not hold it, writes nothing", async () => {
    const owners = new MemoryBuildOwners();
    const d = await placed(owners);
    expect((await wanted(d, 'host-2')).run).toEqual([]);
    expect(await owners.get(HASH)).toBeUndefined();
    const w = await wanted(d, 'host-1');
    expect(w.run.map((e: Body) => e.buildId)).toEqual([HASH]);
    expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 0 });
  });

  it('leaves an existing record alone', async () => {
    const owners = new MemoryBuildOwners();
    await owners.ensure(HASH, 'host-1');
    for (let e = 0; e < 4; e++) {
      const to = e % 2 === 0 ? 'host-2' : 'host-1';
      await owners.markOrphan(HASH, e, 1e15, 0);
      expect(await owners.move(HASH, e, to, 1e15, 0, 1e15)).toBe('moved');
    }
    const d = await placed(owners);
    expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 4 });
    expect((await wanted(d, 'host-1')).run.map((e: Body) => e.buildId)).toEqual([HASH]);
    expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 4 });
  });

  it.each([
    [true, 1],
    [undefined, 0],
  ])(
    "reads the records for placement's pins only with worker tokens on (%s: %i), and ensures only the builds it heals",
    async (tokens, reads) => {
      const owners = new MemoryBuildOwners();
      const d = await placed(owners);
      d.config.workerTokens = tokens;
      const all = vi.spyOn(owners, 'all');
      const ensure = vi.spyOn(owners, 'ensure');
      await wanted(d, 'host-1');
      expect(all).toHaveBeenCalledTimes(reads);
      expect(ensure).toHaveBeenCalledTimes(1);
      expect(ensure).toHaveBeenCalledWith(HASH, 'host-1');
    },
  );

  it('writes no record for a build another host built (pinned there, so not placed here), or that has no claim', async () => {
    for (const claim of [{ host: 'host-2', at: 0 }, undefined]) {
      const owners = new MemoryBuildOwners();
      const ensure = vi.spyOn(owners, 'ensure');
      const d = await placed(owners);
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((x) => {
          const { claim: _, ...rest } = x;
          return claim ? { ...rest, claim } : rest;
        }),
      }));
      const w = await wanted(d, 'host-1');
      expect(w.run.map((e: Body) => e.buildId)).toEqual(claim ? [] : [HASH]);
      expect(ensure).not.toHaveBeenCalled();
      expect(await owners.get(HASH)).toBeUndefined();
    }
  });

  it('answers as the no-owners deployment when ensure rejects, and logs the failure', async () => {
    const base = await wanted(await placed(), 'host-1');
    const owners = new MemoryBuildOwners();
    const ensure = vi.spyOn(owners, 'ensure').mockRejectedValue(new Error('redis down'));
    const d = await placed(owners);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await wanted(d, 'host-1')).toEqual(base);
      expect(err).toHaveBeenCalledTimes(1);
      expect(err).toHaveBeenCalledWith(`build owner heal failed: ${HASH}: redis down`);
    } finally {
      err.mockRestore();
    }
    expect(ensure).toHaveBeenCalledWith(HASH, 'host-1');
  });
});

describe('a build published by its builder is copied to another shared host (host failover §5)', () => {
  const shared = (d: TestDeps, host: string, hashes: string[]) =>
    HANDLERS.hostInventory!(
      asHost(
        host,
        {},
        {
          holds: hashes.map((manifestHash) => ({ manifestHash, template: ID })),
          limits: {
            activeLimit: 4,
            idleLimitSeconds: 3600,
            shared: true,
            diskFreeGb: 200,
            diskFloorGb: 20,
          },
        },
      ),
      d,
    );
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;

  it('lists publish to the builder, then copy to the other host, which is recorded as assigned', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records() }),
      d,
    );
    await shared(d, 'host-1', [HASH]);
    await shared(d, 'host-2', []);
    const worker = 'sbx_django_django_11133_3d3e705ff379';
    expect((await wanted(d, 'host-1')).publish).toEqual([{ template: ID, buildId: HASH, worker }]);
    expect(await wanted(d, 'host-2')).not.toHaveProperty('copy');
    const snapshot = 'django-django-11133-3d3e705ff379';
    await HANDLERS.hostDistributionReport!(
      asHost('host-1', {}, { event: 'published', buildId: HASH, snapshot, sizeBytes: 5 * 2 ** 30 }),
      d,
    );
    expect(await wanted(d, 'host-1')).not.toHaveProperty('publish');
    expect((await wanted(d, 'host-2')).copy).toEqual([
      { template: ID, buildId: HASH, worker, snapshot, sizeBytes: 5 * 2 ** 30 },
    ]);
    const b = (await d.templates!.get(ID))!.builds.find((x) => x.buildId === HASH)!;
    expect(Object.keys(b.copies!)).toEqual(['host-2']);
  });
});

describe('healOwners (host failover §6.2)', () => {
  it('heals the builds after a malformed record, and logs the failure once', async () => {
    const owners = new MemoryBuildOwners();
    const ensure = owners.ensure.bind(owners);
    vi.spyOn(owners, 'ensure').mockImplementation(async (id, host) => {
      if (id === 'sha256:bad') throw new Error('build owner record for sha256:bad is malformed');
      return ensure(id, host);
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await healOwners(owners, ['sha256:bad', 'sha256:good'], 'host-1');
      expect(await owners.get('sha256:good')).toEqual({ host: 'host-1', epoch: 0 });
      expect(err).toHaveBeenCalledTimes(1);
      expect(err).toHaveBeenCalledWith(
        'build owner heal failed: sha256:bad: build owner record for sha256:bad is malformed',
      );
    } finally {
      err.mockRestore();
    }
  });
});

describe('registration with worker tokens on (self-serve templates §3.3)', () => {
  /** Reports `build` built by host-1 with these records; answers the report's body. */
  const report = async (d: TestDeps, build: string, over: Parameters<typeof records>[0]) =>
    (
      await HANDLERS.hostBuildReport!(
        asHost('host-1', { build }, { event: 'built', ...records(over) }),
        d,
      )
    ).body as Body;
  /** The registration check record's results, by rule. */
  const checked = async (d: TestDeps) => {
    const rec = (await d.provenance!.chain(`template/${ID}`)).at(-1)!;
    expect(rec).toMatchObject({ kind: 'check', body: { at: 'registration' } });
    return (rec.body as Body).results as { rule: string; passed: boolean; message?: string }[];
  };
  const DIGEST_WORKER = `sbx_${ID.replace(/-/g, '_')}_${DIGEST.slice('sha256:'.length, 'sha256:'.length + 12)}`;

  it('rejects a record whose worker is not the handle-based id, with the feature on (W.id)', async () => {
    const d = await setup();
    d.config.workerTokens = true;
    const build = await claimAndBuild(d);
    const r = await report(d, build, { t: { worker: DIGEST_WORKER } });
    expect(r).toEqual({ status: 'rejected', rule: 'W.id' });
    const hex12 = build.slice('b-'.length, 'b-'.length + 12);
    expect((await checked(d)).find((x) => x.rule === 'W.id')).toEqual({
      rule: 'W.id',
      passed: false,
      message: `the template record's worker is not ${workerIdOf(ID, build)}: build it with template-build.sh --build-tag ${hex12}`,
    });
    const t = (await d.templates!.get(ID))!;
    expect(t.builds[0]).toMatchObject({ status: 'rejected', reason: { rule: 'W.id' } });
    expect(t.tags).toEqual({});
  });

  it('rejects a declared worker (W.declared)', async () => {
    const d = await setup();
    d.config.workerTokens = true;
    const build = await claimAndBuild(d);
    const worker = workerIdOf(ID, build);
    d.config.sandbox = {
      ...d.config.sandbox!,
      templates: [
        ...d.config.sandbox!.templates,
        { id: 'curated', worker, description: 'curated', tools: ['bash'] },
      ],
    };
    const r = await report(d, build, { t: { worker } });
    expect(r).toEqual({ status: 'rejected', rule: 'W.declared' });
    const results = await checked(d);
    expect(results.find((x) => x.rule === 'W.id')).toEqual({ rule: 'W.id', passed: true });
    expect(results.find((x) => x.rule === 'W.declared')).toEqual({
      rule: 'W.declared',
      passed: false,
      message: "the template record's worker is a declared template's worker",
    });
    // Pushed after the T.*/S.* rules, before T.unique.
    const rules = results.map((x) => x.rule);
    expect(rules.slice(-3)).toEqual(['W.id', 'W.declared', 'T.unique']);
  });

  it('runs neither rule with the feature off', async () => {
    const d = await setup();
    d.config.workerTokens = false;
    const build = await claimAndBuild(d);
    expect(await report(d, build, { t: { worker: DIGEST_WORKER } })).toEqual({
      status: 'registered',
      buildId: HASH,
    });
    const rules = (await checked(d)).map((x) => x.rule);
    expect(rules).not.toContain('W.id');
    expect(rules).not.toContain('W.declared');
    expect((await d.templates!.get(ID))!.builds[0]!.worker).toBe(DIGEST_WORKER);
  });

  it('two builds of one template from one image get two worker ids', async () => {
    const d = await setup();
    d.config.workerTokens = true;
    // Handles are random: the second differs from the first in its first 12 hex, as a real one does.
    d.newId = () => `abcdef012345${'0'.repeat(20)}`;
    const again = await HANDLERS.createTemplate!(
      ctx({
        principal: alice,
        body: {
          id: ID,
          image: IMAGE,
          spec: {
            ...REST,
            vcpus: 4,
            source_record_digest: undefined,
            skip_git_identity_check: false,
          },
          profile: 'base',
        },
      }),
      d,
    );
    expect(again.status).toBe(202);
    const one = await claimAndBuild(d);
    const two = await claimAndBuild(d);
    expect(two).not.toBe(one);
    const builds = (await d.templates!.get(ID))!.builds;
    const fourCpus = builds.find((x) => x.request?.spec.vcpus === 4)!.handle!;
    const HASH_2 = `sha256:${'f'.repeat(64)}`;
    for (const build of [one, two]) {
      const four = build === fourCpus;
      const r = await report(
        d,
        build,
        four
          ? {
              t: { worker: workerIdOf(ID, build), manifest_hash: HASH_2, vcpus: 4 },
              s: { hash: HASH_2, vcpus: 4 },
            }
          : { t: { worker: workerIdOf(ID, build) } },
      );
      expect(r).toEqual({ status: 'registered', buildId: four ? HASH_2 : HASH });
    }
    const after = (await d.templates!.get(ID))!.builds;
    expect(after.map((x) => x.status)).toEqual(['registered', 'registered']);
    const workers = after.map((x) => x.worker);
    expect(new Set(workers).size).toBe(2);
    expect(workers.sort()).toEqual([workerIdOf(ID, one), workerIdOf(ID, two)].sort());
  });
});

describe('worker token settings (self-serve templates §3.1)', () => {
  it('reads SH_WORKER_TOKENS as 1 or 0, off when unset or empty', () => {
    expect(workerTokensFromEnv({})).toEqual({ workerTokens: false, workerTokenTtlS: 604_800 });
    expect(workerTokensFromEnv({ SH_WORKER_TOKENS: '1' }).workerTokens).toBe(true);
    expect(workerTokensFromEnv({ SH_WORKER_TOKENS: '0' }).workerTokens).toBe(false);
    expect(workerTokensFromEnv({ SH_WORKER_TOKENS: '' }).workerTokens).toBe(false);
    expect(() => workerTokensFromEnv({ SH_WORKER_TOKENS: 'yes' })).toThrow(
      'SH_WORKER_TOKENS must be 1 or 0',
    );
  });

  // The one parse rule, which the relay imports too: it ignores the TTL.
  it('workerTokensEnabled reads SH_WORKER_TOKENS alone, with the same rule and message', () => {
    expect(workerTokensEnabled({})).toBe(false);
    expect(workerTokensEnabled({ SH_WORKER_TOKENS: '0' })).toBe(false);
    expect(workerTokensEnabled({ SH_WORKER_TOKENS: '' })).toBe(false);
    expect(workerTokensEnabled({ SH_WORKER_TOKENS: '1', SH_WORKER_TOKEN_TTL_SECONDS: 'x' })).toBe(
      true,
    );
    expect(() => workerTokensEnabled({ SH_WORKER_TOKENS: 'true' })).toThrow(
      'SH_WORKER_TOKENS must be 1 or 0',
    );
  });

  it('reads SH_WORKER_TOKEN_TTL_SECONDS as whole seconds from 3600 to 2592000', () => {
    const ttl = (v: string) => workerTokensFromEnv({ SH_WORKER_TOKEN_TTL_SECONDS: v });
    expect(ttl('3600').workerTokenTtlS).toBe(3600);
    expect(ttl('2592000').workerTokenTtlS).toBe(2_592_000);
    for (const v of ['3599', '2592001', '1e4', '7d']) {
      expect(() => ttl(v), v).toThrow(
        'SH_WORKER_TOKEN_TTL_SECONDS must be a whole number of seconds from 3600 to 2592000',
      );
    }
  });
});

describe('host authentication', () => {
  const env = { SH_TEMPLATE_HOSTS: '[{"id":"host-1"}]', SH_HOST_TOKEN_HOST_1: 'f'.repeat(64) };
  it('reads hosts and their tokens, refusing a bad id, a short token and a reused one', () => {
    expect(templateHostsFromEnv(env)).toEqual([{ id: 'host-1', token: 'f'.repeat(64) }]);
    expect(templateHostsFromEnv({})).toEqual([]);
    expect(() => templateHostsFromEnv({ ...env, SH_HOST_TOKEN_HOST_1: 'short' })).toThrow(
      /SH_HOST_TOKEN_HOST_1/,
    );
    expect(() => templateHostsFromEnv({ SH_TEMPLATE_HOSTS: '[{"id":"HOST-1"}]' })).toThrow(
      /id must match/,
    );
    expect(() => templateHostsFromEnv(env, ['f'.repeat(64)])).toThrow(/must differ/);
  });

  it('mounts the host routes with auth host, every one naming its host in the path', () => {
    const host = ROUTES.filter((r) => r.auth === 'host');
    expect(host.map((r) => r.operationId).sort()).toEqual([
      'hostBlob',
      'hostBuildLog',
      'hostBuildReport',
      'hostClaimBuilds',
      'hostDistributionReport',
      'hostEgress',
      'hostInventory',
      'hostWanted',
      'hostWorkerReport',
      'hostWorkerToken',
    ]);
    for (const r of host) expect(r.path.startsWith('/v1/hosts/{host}/'), r.path).toBe(true);
    expect(matchRoute('POST', '/v1/hosts/host-1/builds/claim', 'harness')?.route.operationId).toBe(
      'hostClaimBuilds',
    );
  });
});

describe('host authentication through the router', () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));
  const H1 = '1'.repeat(64); // notsecret
  const H2 = '2'.repeat(64); // notsecret
  const JANITOR = 'j'.repeat(40); // notsecret
  const EGRESS = 'e'.repeat(64); // notsecret

  async function serve(d: TestDeps): Promise<string> {
    const server = createServer(buildHandler(d));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  async function hostDeps(hosts = true): Promise<TestDeps> {
    const d = await setup();
    d.config.exchangeToken = 'x'.repeat(40); // notsecret
    d.config.sandbox = {
      ...d.config.sandbox!,
      janitorToken: JANITOR,
      egress: { hosts: [{ id: 'kvm', workers: ['sbx_default'], token: EGRESS }], ttlSeconds: 60 },
    };
    if (hosts)
      d.config.templateHosts = [
        { id: 'host-1', token: H1 },
        { id: 'host-2', token: H2 },
      ];
    return d;
  }
  // Every host route, for host H, with a body where it takes one.
  const calls = (h: string) =>
    [
      ['POST', `/v1/hosts/${h}/inventory`, { holds: [] }],
      ['POST', `/v1/hosts/${h}/builds/claim`, { max: 1 }],
      ['GET', `/v1/hosts/${h}/blobs/${GATE_SHA}`, undefined],
      ['POST', `/v1/hosts/${h}/builds/b-${'0'.repeat(26)}/log`, { entries: [] }],
      ['POST', `/v1/hosts/${h}/builds/b-${'0'.repeat(26)}/report`, { event: 'building' }],
      ['POST', `/v1/hosts/${h}/workers/sbx_x_0123456789ab/token`, {}],
    ] as const;
  const send = (base: string, method: string, path: string, body: unknown, token?: string) =>
    fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("admits a host's token on its own routes only: another host's path is 401", async () => {
    const d = await hostDeps();
    const base = await serve(d);
    const own = await send(base, 'POST', '/v1/hosts/host-1/inventory', { holds: [] }, H1);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ host: 'host-1' });
    const blob = await send(base, 'GET', `/v1/hosts/host-2/blobs/${GATE_SHA}`, undefined, H2);
    expect(blob.status).toBe(200);
    for (const [method, path, body] of calls('host-2')) {
      const res = await send(base, method, path, body, H1);
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'unauthorized' });
    }
    // Nothing was claimed by the refused call.
    const t = (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: ID } }), d))
      .body as Body;
    expect(t.builds[0].status).toBe('queued');
  });

  it('answers 401 to no token, a wrong one, a user API token, and the janitor, egress and exchange bearers', async () => {
    const d = await hostDeps();
    const user = d.signer.mint({
      sub: alice.sub,
      tenant: alice.sub,
      roles: ['admin'],
      scope: ['api'],
      ttlSeconds: 3600,
      now: Math.floor(NOW_MS / 1000),
    });
    const base = await serve(d);
    for (const token of [
      undefined,
      'c'.repeat(64),
      user,
      JANITOR,
      EGRESS,
      d.config.exchangeToken,
    ]) {
      for (const [method, path, body] of calls('host-1')) {
        const res = await send(base, method, path, body, token);
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(await res.json()).toMatchObject({ error: 'unauthorized' });
      }
    }
  });

  it('issues a worker token to a POST with no body at all (the route takes none)', async () => {
    const d = await hostDeps();
    d.config.workerTokens = true;
    d.config.workerTokenTtlS = 3600;
    const build = await claimAndBuild(d);
    const worker = workerIdOf(ID, build);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records({ t: { worker } }) }),
      d,
    );
    await inventory(d, 'host-1', [HASH]);
    const base = await serve(d);
    const res = await send(base, 'POST', `/v1/hosts/host-1/workers/${worker}/token`, undefined, H1);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ token: expect.any(String) });
  });

  it('answers 401 on every host route with no SH_TEMPLATE_HOSTS', async () => {
    const d = await hostDeps(false);
    const base = await serve(d);
    for (const [method, path, body] of calls('host-1')) {
      const res = await send(base, method, path, body, H1);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });
});

describe('following a build by its handle', () => {
  it('resolves the 202 handle after registration, the body naming the manifest hash', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records() }),
      d,
    );
    const b = (
      await HANDLERS.getTemplateBuild!(ctx({ principal: alice, params: { id: ID, build } }), d)
    ).body as Body;
    expect(b).toMatchObject({ buildId: HASH, handle: build, status: 'registered', reason: null });
  });

  it('says why a build was rejected (the rule) or failed (the step)', async () => {
    const d = await setup();
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost(
        'host-1',
        { build },
        { event: 'built', ...records({ s: { hash_version: undefined } }) },
      ),
      d,
    );
    const b = (
      await HANDLERS.getTemplateBuild!(ctx({ principal: alice, params: { id: ID, build } }), d)
    ).body as Body;
    expect(b.status).toBe('rejected');
    expect(b.reason).toMatchObject({ rule: 'S.hash_version' });
    const d2 = await setup();
    const b2 = await claimAndBuild(d2);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build: b2 }, { event: 'failed', step: 'probe', message: 'exit 91' }),
      d2,
    );
    const f = (
      await HANDLERS.getTemplateBuild!(ctx({ principal: alice, params: { id: ID, build: b2 } }), d2)
    ).body as Body;
    expect(f.reason).toEqual({ message: 'exit 91', step: 'probe' });
  });
});

describe('the build job names the guest size template-build.sh reads (guest_mb)', () => {
  it('maps guest_mb to guest_ram_mb, keeps guest_ram_mb, and prefers guest_mb as the policy does', () => {
    expect(buildJobSpec('t', 'i@sha256:x', { guest_mb: 4096, vcpus: 2 })).toEqual({
      id: 't',
      image: 'i@sha256:x',
      vcpus: 2,
      guest_ram_mb: 4096,
    });
    expect(buildJobSpec('t', 'i', { guest_ram_mb: 2048 })).toEqual({
      id: 't',
      image: 'i',
      guest_ram_mb: 2048,
    });
    expect(buildJobSpec('t', 'i', { guest_mb: 1024, guest_ram_mb: 2048 })).toEqual({
      id: 't',
      image: 'i',
      guest_ram_mb: 1024,
    });
    expect(buildJobSpec('t', 'i', { vcpus: 1 })).toEqual({ id: 't', image: 'i', vcpus: 1 });
    // A spec's own id or image never renames the build or swaps its image.
    expect(
      buildJobSpec('t', 'i@sha256:x', { id: 'other', image: 'evil@sha256:y', vcpus: 1 }),
    ).toEqual({
      id: 't',
      image: 'i@sha256:x',
      vcpus: 1,
    });
  });

  it('claims a create that names guest_mb with guest_ram_mb', async () => {
    const d = await setup();
    // The queued build of setup() first, then this one.
    await claimAndBuild(d);
    const { guest_ram_mb: g, ...noRam } = REST as Body;
    const r = await HANDLERS.createTemplate!(
      ctx({
        principal: alice,
        body: {
          id: 'gmb',
          image: IMAGE,
          spec: {
            ...noRam,
            guest_mb: g,
            source_record_digest: undefined,
            skip_git_identity_check: false,
          },
          profile: 'base',
        },
      }),
      d,
    );
    expect(r.status).toBe(202);
    const c = (await HANDLERS.hostClaimBuilds!(asHost('host-1', {}, { max: 1 }), d)).body as Body;
    expect(c.builds[0].template).toBe('gmb');
    expect(c.builds[0].spec.guest_ram_mb).toBe(g);
    expect(c.builds[0].spec.guest_mb).toBeUndefined();
  });
});

describe('an activation right after registration (self-serve templates §4.3)', () => {
  const at = (d: TestDeps, s: number) => {
    d.now = () => NOW_MS + s * 1000;
  };
  const activate = (d: TestDeps) =>
    HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
  const refusal = async (d: TestDeps) => {
    const e = (await activate(d).catch((x) => x)) as {
      code: string;
      message: string;
      extra?: Record<string, string>;
      retryAfterS?: number;
    };
    return { code: e.code, reason: e.extra?.reason, retryAfterS: e.retryAfterS };
  };
  const registered = async (d: TestDeps) => {
    await inventory(d, 'host-1', []);
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(asHost('host-1', { build }, { event: 'building' }), d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records() }),
      d,
    );
  };
  const leases = async (d: TestDeps) =>
    (await d.templates!.get(ID))!.builds.flatMap((b) => b.leases ?? []);

  it('waits (no_active_slot, Retry-After 15) until its host lists the snapshot, keeping no lease', async () => {
    const d = await setup();
    await registered(d);
    at(d, 5);
    expect(await refusal(d)).toEqual({
      code: 'no_active_slot',
      reason: 'not_held',
      retryAfterS: 15,
    });
    expect(await leases(d)).toEqual([]);
    // The host's next inventory lists it: the activation is taken.
    await inventory(d, 'host-1', [HASH]);
    expect((await activate(d)).status).toBe(200);
  });

  it('refuses as before once an inventory since the registration does not list it, or after HOST_STALE_S', async () => {
    const d = await setup();
    await registered(d);
    at(d, 15);
    await inventory(d, 'host-1', []);
    expect((await refusal(d)).code).toBe('template_unavailable');
    const d2 = await setup();
    await registered(d2);
    at(d2, 360);
    expect((await refusal(d2)).code).toBe('template_unavailable');
  });
});

describe('a draining host releases the builds it can move (host failover §6.5, plan 4c D3-D5)', () => {
  const NOW_S = NOW_MS / 1000;
  /** The build's epoch-fenced worker id (workerIdOf its handle), which `draining` gives it. */
  const WORKER = 'sbx_django_django_11133_000000000000';
  /** The id it registered with, tokens off: named for the image digest, not fenced. */
  const STATIC = 'sbx_django_django_11133_3d3e705ff379';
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
  const DRAIN = { graceSeconds: 120, by: 'github:admin', since: NOW_S - 10 };
  const at = (d: TestDeps, s: number) => {
    d.now = () => NOW_MS + s * 1000;
  };
  /** A shared host's inventory: its holds, `limits.drain` unless `drain: false`, its root ok. */
  const sharedInventory = (
    d: TestDeps,
    host: string,
    hashes: string[],
    o: { drain?: boolean; root?: string; shared?: boolean } = {},
  ) =>
    HANDLERS.hostInventory!(
      asHost(
        host,
        {},
        {
          holds: hashes.map((manifestHash) => ({ manifestHash, template: ID })),
          limits: {
            activeLimit: 4,
            idleLimitSeconds: 3600,
            ...(o.shared === false ? {} : { shared: true }),
            ...(o.drain === false ? {} : { drain: true }),
          },
          fence: FENCE,
          sharedRoot: { state: o.root ?? 'ok', since: NOW_S - 3600 },
        },
      ),
      d,
    );
  /**
   * Built by host-1, which owns it at epoch 2 and drains (grace 120); host-2 holds an assigned
   * copy. Leased by alice unless `lease: false`. Failover and worker tokens on.
   */
  /**
   * A relay of this release epoch-checked an attach of the build and has since detached: its
   * record carries the liveV mark (relayCurrent) and no live marker.
   */
  const checked = async (owners: MemoryBuildOwners, buildId: string, epoch: number) => {
    expect(await owners.live(buildId, 'host-1', epoch, NOW_MS - 3_600_000)).toBe('ok');
    await owners.clearLive(buildId, 'host-1', epoch);
  };
  async function draining(
    o: { lease?: boolean; record?: boolean; drain?: boolean; checked?: boolean } = {},
  ) {
    const d = await setup();
    const owners = new MemoryBuildOwners();
    const fence = new MemoryHostFenceStore();
    d.buildOwners = owners;
    d.hostFence = fence;
    const wake = new WantedWake();
    d.wantedWake = wake;
    const build = await claimAndBuild(d);
    await HANDLERS.hostBuildReport!(
      asHost('host-1', { build }, { event: 'built', ...records() }),
      d,
    );
    await d.templates!.update!(ID, async (cur) => ({
      ...cur!,
      // Registered with tokens off, its worker is named for the digest; the epoch-fenced id a
      // token-admitted worker has is its handle's (static_worker holds every other).
      builds: cur!.builds.map((x) =>
        x.buildId === HASH
          ? { ...x, worker: workerIdOf(ID, x.handle!), copies: { 'host-2': { at: NOW_S } } }
          : x,
      ),
    }));
    if (o.record !== false) {
      await owners.ensure(HASH, 'host-1');
      for (let e = 0; e < 2; e++) {
        await owners.markOrphan(HASH, e, 1e15, 0);
        await owners.move(HASH, e, e % 2 === 0 ? 'host-2' : 'host-1', 1e15, 0, 1e15);
      }
      if (o.checked !== false) await checked(owners, HASH, 2);
    }
    await sharedInventory(d, 'host-1', [HASH]);
    await sharedInventory(d, 'host-2', [HASH]);
    if (o.lease !== false)
      await HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id: ID }, body: {} }), d);
    d.config.workerTokens = true;
    d.config.failover = true;
    if (o.drain !== false) d.hosts!.setDrain('host-1', DRAIN);
    return { d, owners, fence, wake };
  }
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;
  const report = (d: TestDeps, body: Body, host = 'host-1') =>
    HANDLERS.hostWorkerReport!(asHost(host, {}, body), d);
  const released = (d: TestDeps, ownerEpoch = 2, host = 'host-1') =>
    report(d, { buildId: HASH, event: 'released', ownerEpoch }, host);
  /** The refusal's reason, from a 409 release_refused. */
  async function refusal(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (e) {
      const err = e as { code?: string; extra?: Record<string, unknown> };
      expect(err.code).toBe('release_refused');
      return String(err.extra?.reason);
    }
    throw new Error('not refused');
  }
  const moves = (d: TestDeps) => d.logLines.filter((l) => l.decision === 'build_moved');
  const ids = (xs: Body[] | undefined) => (xs ?? []).map((e) => e.buildId);

  describe('the wanted answer', () => {
    it("stops a busy build's copy on a host its ownership record has left (a takeover), not on its owner (#1471)", async () => {
      const { d, owners } = await draining({ drain: false });
      // The worker serves a pinned session's turn: busy, which keeps an owner's worker running.
      d.hosts!.markSessionUse(HASH, WORKER, NOW_S + 3600);
      d.hosts!.get('host-1')!.running = [HASH];
      expect(ids((await wanted(d, 'host-1')).stop)).not.toContain(HASH);
      // A takeover moves it to host-2; host-1's fenced copy restarts and runs, refused by the relay.
      await owners.markOrphan(HASH, 2, 1e15, 0);
      await owners.move(HASH, 2, 'host-2', 1e15, 0, 1e15);
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
      const w1 = await wanted(d, 'host-1');
      expect(ids(w1.stop)).toContain(HASH);
      expect(ids(w1.run)).not.toContain(HASH);
      // Not running there: nothing to stop.
      d.hosts!.get('host-1')!.running = [];
      expect(ids((await wanted(d, 'host-1')).stop)).not.toContain(HASH);
      // The owner keeps it.
      d.hosts!.get('host-2')!.running = [HASH];
      expect(ids((await wanted(d, 'host-2')).stop)).not.toContain(HASH);
    });

    it("lists a released build in `drain` with the record's epoch and the drain's grace, not in run or stop", async () => {
      const { d } = await draining();
      const w = await wanted(d, 'host-1');
      expect(w.drain).toEqual([
        { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 120, since: NOW_S - 10 },
      ]);
      expect(ids(w.run)).not.toContain(HASH);
      expect(ids(w.stop)).not.toContain(HASH);
      // The other host, not draining, has no `drain` key.
      expect(await wanted(d, 'host-2')).not.toHaveProperty('drain');
    });

    it('lists an unleased build in `drain`, never in `stop`', async () => {
      const { d } = await draining({ lease: false });
      const w = await wanted(d, 'host-1');
      expect(ids(w.drain)).toEqual([HASH]);
      expect(ids(w.stop)).not.toContain(HASH);
      d.hosts!.setDrain('host-1', undefined);
      const plain = await wanted(d, 'host-1');
      expect(plain).not.toHaveProperty('drain');
      expect(ids(plain.stop)).toEqual([HASH]);
    });

    it('keeps a held build in `run`: an agent that cannot drain, no target, failover off', async () => {
      for (const hold of ['agent', 'target', 'failover', 'tokens'] as const) {
        const { d } = await draining();
        if (hold === 'agent') await sharedInventory(d, 'host-1', [HASH], { drain: false });
        if (hold === 'target') await sharedInventory(d, 'host-2', []);
        if (hold === 'failover') d.config.failover = false;
        if (hold === 'tokens') d.config.workerTokens = false;
        const w = await wanted(d, 'host-1');
        expect(w).not.toHaveProperty('drain');
        expect(ids(w.run)).toEqual([HASH]);
      }
    });

    it('keeps in run a build whose worker no epoch fences (static_worker)', async () => {
      const { d } = await draining();
      expect(WORKER).toBe(workerIdOf(ID, (await d.templates!.get(ID))!.builds[0]!.handle!));
      // Registered with tokens off: the worker is named for the image digest, not the handle.
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((x) => ({ ...x, worker: STATIC })),
      }));
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
      expect(await refusal(released(d))).toBe('static_worker');
    });

    it('keeps in run an operator-installed worker named from its handle that no relay epoch-checked', async () => {
      // A static relay token admits it without an epoch, and a static session writes no liveV mark.
      const { d, owners } = await draining({ checked: false });
      expect((await d.templates!.get(ID))!.builds[0]!.worker).toBe(WORKER);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
      expect(await refusal(released(d))).toBe('relay_unchecked');
      expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 2 });
      // Once a token-admitted attach is checked by the relay, it is released.
      await checked(owners, HASH, 2);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
    });

    it('agrees with the wanted answer on a sibling that carries the same worker and is releasable', async () => {
      const { d, owners } = await draining();
      const OTHER = `sha256:${'e'.repeat(64)}`;
      const handle = (await d.templates!.get(ID))!.builds[0]!.handle!;
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: [
          ...cur!.builds,
          { ...cur!.builds[0]!, buildId: OTHER, handle: `${handle.slice(0, 14)}${'f'.repeat(14)}` },
        ],
      }));
      await sharedInventory(d, 'host-1', [HASH, OTHER]);
      await sharedInventory(d, 'host-2', [HASH, OTHER]);
      await owners.ensure(OTHER, 'host-1');
      await checked(owners, OTHER, 0);
      expect(ids((await wanted(d, 'host-1')).drain).sort()).toEqual([HASH, OTHER].sort());
      // The report judges the sibling by its own record too: both released, so HASH moves.
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
    });

    it('keeps in run a build whose worker another, held build carries (worker_shared)', async () => {
      const { d, owners } = await draining();
      const OTHER = `sha256:${'e'.repeat(64)}`;
      const handle = (await d.templates!.get(ID))!.builds[0]!.handle!;
      // A second registered build of the template whose handle keeps the same 12 characters: the
      // same worker id. host-1 does not hold it, so it is not released, and neither is HASH.
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: [
          ...cur!.builds,
          { ...cur!.builds[0]!, buildId: OTHER, handle: `${handle.slice(0, 14)}${'f'.repeat(14)}` },
        ],
      }));
      expect(workerIdOf(ID, `${handle.slice(0, 14)}${'f'.repeat(14)}`)).toBe(WORKER);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toContain(HASH);
      expect(await refusal(released(d))).toBe('worker_shared');
      expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
    });
  });

  describe('one worker, two builds: released as one unit, to one target (final review C1)', () => {
    const OTHER = `sha256:${'e'.repeat(64)}`;
    /**
     * A second registered build of the template whose handle keeps the same 12 characters (the same
     * worker), owned by host-1 at epoch 0 and checked by a relay; `copies` its assigned copies
     * (host-2's, as HASH's, unless given); host-1 and host-2 hold both unless `holds2` is given.
     */
    async function twins(o: { copies?: Record<string, { at: number }>; holds2?: string[] } = {}) {
      const r = await draining();
      const { d, owners } = r;
      const handle = (await d.templates!.get(ID))!.builds[0]!.handle!;
      const twin = `${handle.slice(0, 14)}${'f'.repeat(14)}`;
      expect(workerIdOf(ID, twin)).toBe(WORKER);
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: [
          ...cur!.builds,
          {
            ...cur!.builds[0]!,
            buildId: OTHER,
            handle: twin,
            copies: o.copies ?? { 'host-2': { at: NOW_S } },
          },
        ],
      }));
      await sharedInventory(d, 'host-1', [HASH, OTHER]);
      await sharedInventory(d, 'host-2', o.holds2 ?? [HASH, OTHER]);
      await owners.ensure(OTHER, 'host-1');
      await checked(owners, OTHER, 0);
      return r;
    }
    const releasedOther = (d: TestDeps, ownerEpoch = 0) =>
      report(d, { buildId: OTHER, event: 'released', ownerEpoch });

    it('the first report moves both to one host; the second finds its record moved (stale), neither is re-listed in run', async () => {
      const { d, owners } = await twins();
      const w = await wanted(d, 'host-1');
      expect(ids(w.drain).sort()).toEqual([HASH, OTHER].sort());
      expect((w.drain as Body[]).every((e) => e.worker === WORKER)).toBe(true);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
      expect(await owners.get(OTHER)).toEqual({ host: 'host-2', epoch: 1 });
      expect(moves(d).map((l) => [l.buildId, l.host, l.ownerEpoch, l.cause])).toEqual([
        [HASH, 'host-2', 3, 'drain'],
        [OTHER, 'host-2', 1, 'drain'],
      ]);
      // The agent's report for the sibling, in the same loop: stale, so it forgets it; not
      // worker_shared, which would keep it and put W back in `run` on host-1.
      expect(await refusal(releasedOther(d))).toBe('stale');
      const after = await wanted(d, 'host-1');
      expect(after).not.toHaveProperty('drain');
      expect(ids(after.run)).not.toContain(HASH);
      expect(ids(after.run)).not.toContain(OTHER);
      expect(ids((await wanted(d, 'host-2')).run).sort()).toEqual([HASH, OTHER].sort());
    });

    it("a failed provenance write after the move still clears every build's drain state", async () => {
      const { d } = await twins();
      d.failover = new FailoverMemory();
      await wanted(d, 'host-1');
      expect(d.failover.state(OTHER)?.kind).toBe('drain');
      vi.spyOn(d.provenance!, 'append').mockRejectedValueOnce(new Error('EIO'));
      await released(d).catch(() => undefined);
      expect(d.failover.state(HASH)).toBeUndefined();
      expect(d.failover.state(OTHER)).toBeUndefined();
    });

    it('a control-plane restart between the two reports: the second still answers stale', async () => {
      const { d, owners } = await twins();
      await wanted(d, 'host-1');
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      // A new process: the host registry and the failover memory start empty; the drain is read
      // back from the hosts store; the hosts report again.
      d.hosts = new HostRegistry(undefined, undefined, [['host-1', DRAIN]]);
      d.failover = new FailoverMemory();
      await sharedInventory(d, 'host-1', [HASH, OTHER]);
      await sharedInventory(d, 'host-2', [HASH, OTHER]);
      expect(await refusal(releasedOther(d))).toBe('stale');
      expect(await owners.get(OTHER)).toEqual({ host: 'host-2', epoch: 1 });
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).not.toContain(OTHER);
      expect(ids(w.run)).not.toContain(HASH);
    });

    it('moves neither when the sibling is live, or its record is not the one decided on', async () => {
      // Live: a relay holds a fresh marker on the sibling.
      {
        const { d, owners } = await twins();
        await wanted(d, 'host-1');
        expect(await owners.live(OTHER, 'host-1', 0, NOW_MS)).toBe('ok');
        expect(await refusal(released(d))).toBe('live');
        expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
        expect(await owners.get(OTHER)).toMatchObject({ host: 'host-1', epoch: 0 });
        expect(moves(d)).toEqual([]);
      }
      // Stale: the sibling's record changed after the report read it. HASH is refused, not
      // forgotten: worker_shared, never the sibling's own `stale`.
      {
        const { d, owners } = await twins();
        await wanted(d, 'host-1');
        const read = await owners.all();
        const rec = { ...(await owners.get(OTHER))!, epoch: 7 };
        (owners as unknown as { recs: Map<string, unknown> }).recs.set(OTHER, rec);
        vi.spyOn(owners, 'all').mockResolvedValueOnce(read);
        expect(await refusal(released(d))).toBe('worker_shared');
        expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
        expect(await owners.get(OTHER)).toMatchObject({ host: 'host-1', epoch: 7 });
        expect(moves(d)).toEqual([]);
      }
    });

    it('holds both when each has a target but none is a target of both (no_common_target)', async () => {
      const { d, owners } = await twins({ copies: { 'host-3': { at: NOW_S } }, holds2: [HASH] });
      await sharedInventory(d, 'host-3', [OTHER]);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run).sort()).toEqual([HASH, OTHER].sort());
      expect(await refusal(released(d))).toBe('no_common_target');
      expect(await refusal(releasedOther(d))).toBe('no_common_target');
      expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      expect(await owners.get(OTHER)).toMatchObject({ host: 'host-1', epoch: 0 });
    });
  });

  describe('the wanted answer (more)', () => {
    it('a non-draining host has no `drain` key, and its answer keeps its version', async () => {
      const { d } = await draining({ drain: false });
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
      const v = wantedVersion(w);
      expect(wantedVersion({ ...w, drain: [] })).not.toBe(v);
      expect(wantedVersion({ ...w, drain: undefined })).toBe(v);
    });

    it('heals a missing record first; the next pass releases the build at epoch 0', async () => {
      const { d, owners } = await draining({ record: false });
      const first = await wanted(d, 'host-1');
      expect(ids(first.run)).toEqual([HASH]);
      expect(first).not.toHaveProperty('drain');
      expect(await owners.get(HASH)).toEqual({ host: 'host-1', epoch: 0 });
      // Healed, no relay has checked an attach at it yet: held (relay_unchecked) until one does.
      expect(await wanted(d, 'host-1')).not.toHaveProperty('drain');
      await checked(owners, HASH, 0);
      expect((await wanted(d, 'host-1')).drain).toEqual([
        expect.objectContaining({ buildId: HASH, ownerEpoch: 0 }),
      ]);
    });

    it('releases nothing for a host this process has not heard from in HOST_SILENT_S', async () => {
      const { d } = await draining();
      at(d, 61);
      await sharedInventory(d, 'host-2', [HASH]);
      expect(await wanted(d, 'host-1')).not.toHaveProperty('drain');
      await sharedInventory(d, 'host-1', [HASH]);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
    });

    it('releases nothing when the host records cannot be read', async () => {
      const { d, fence } = await draining();
      vi.spyOn(fence, 'all').mockRejectedValue(new Error('redis down'));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const w = await wanted(d, 'host-1');
        expect(w).not.toHaveProperty('drain');
        expect(ids(w.run)).toEqual([HASH]);
      } finally {
        err.mockRestore();
      }
    });
  });

  describe('the `released` report', () => {
    it('moves the record to the target at epoch + 1, audits, wakes, and the target runs it', async () => {
      const { d, owners, wake } = await draining();
      const fire = vi.spyOn(wake, 'fire');
      const before = (await d.provenance!.chain(`template/${ID}`)).length;
      d.hosts!.get('host-1')!.running = [HASH];
      const r = await released(d);
      expect(r).toEqual({ status: 200, body: { moved: 'host-2', ownerEpoch: 3 } });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
      expect(moves(d)).toEqual([
        expect.objectContaining({
          decision: 'build_moved',
          buildId: HASH,
          host: 'host-2',
          fromHost: 'host-1',
          ownerEpoch: 3,
          cause: 'drain',
        }),
      ]);
      // The audit stream keeps the cause too.
      expect([...d.streams.values()].flat().filter((e) => e.decision === 'build_moved')).toEqual([
        expect.objectContaining({ cause: 'drain', ownerEpoch: '3', fromHost: 'host-1' }),
      ]);
      expect(fire).toHaveBeenCalled();
      expect(d.hosts!.get('host-1')!.running).not.toContain(HASH);
      const chain = await d.provenance!.chain(`template/${ID}`);
      expect(chain).toHaveLength(before + 1);
      expect(chain.at(-1)).toMatchObject({
        kind: 'deactivate',
        subject: 'host:host-1',
        body: { buildId: HASH, event: 'released', to: 'host-2' },
      });
    });

    it("edits the host's entry as it is after the release, not as it was read before it (review 5060982375)", async () => {
      const { d, owners } = await draining();
      d.hosts!.get('host-1')!.running = [HASH];
      const release = owners.releaseMany.bind(owners);
      // A drain edit lands during the release's awaits: it replaces the registry's entry.
      vi.spyOn(owners, 'releaseMany').mockImplementation(async (...a) => {
        const before = d.hosts!.get('host-1')!;
        d.hosts!.setDrain('host-1', { ...DRAIN, reason: 'edited' });
        expect(d.hosts!.get('host-1')).not.toBe(before);
        return release(...a);
      });
      expect(await released(d)).toEqual({ status: 200, body: { moved: 'host-2', ownerEpoch: 3 } });
      expect(d.hosts!.get('host-1')!.running).not.toContain(HASH);
      // The new owner runs it (its lease stands); the drained host is asked for nothing of it.
      expect(ids((await wanted(d, 'host-2')).run)).toEqual([HASH]);
      const w1 = await wanted(d, 'host-1');
      expect(w1).not.toHaveProperty('drain');
      expect(ids(w1.run)).not.toContain(HASH);
    });

    it('a repeat answers stale and writes nothing more (the agent forgets the entry)', async () => {
      const { d, owners } = await draining();
      await released(d);
      const before = (await d.provenance!.chain(`template/${ID}`)).length;
      expect(await refusal(released(d))).toBe('stale');
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
      expect(moves(d)).toHaveLength(1);
      expect((await d.provenance!.chain(`template/${ID}`)).length).toBe(before);
    });

    it('an idle release (unit inactive) moves it the same way', async () => {
      const { d, owners } = await draining({ lease: false });
      const r = await report(d, { buildId: HASH, event: 'released', ownerEpoch: 2, idle: true });
      expect(r.body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
    });

    it('refuses from a host that is not draining, writing nothing', async () => {
      const { d, owners } = await draining({ drain: false });
      expect(await refusal(released(d))).toBe('not_draining');
      expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      expect(moves(d)).toEqual([]);
    });

    it('refuses for a build the host does not own, an epoch the record no longer has, and no record', async () => {
      {
        const { d, owners } = await draining();
        await sharedInventory(d, 'host-2', [HASH]);
        d.hosts!.setDrain('host-2', DRAIN);
        expect(await refusal(released(d, 2, 'host-2'))).toBe('stale');
        expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      }
      {
        const { d, owners } = await draining();
        expect(await refusal(released(d, 1))).toBe('stale');
        expect(await refusal(released(d, 3))).toBe('stale');
        expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      }
      {
        const { d, owners } = await draining({ record: false });
        expect(await refusal(released(d, 0))).toBe('missing');
        expect(await owners.get(HASH)).toBeUndefined();
      }
    });

    it("judges the host's shared root by its newer report", async () => {
      {
        // Persisted stale, an ok inventory in memory since: accepted.
        const { d, fence } = await draining();
        await fence.put('host-1', {
          at: NOW_S - 5,
          shared: true,
          fence: FENCE,
          sharedRoot: { state: 'stale', since: NOW_S - 5 },
        });
        expect((await released(d)).status).toBe(200);
      }
      {
        // Persisted ok, a stale inventory in memory since: refused.
        const { d, fence, owners } = await draining();
        await sharedInventory(d, 'host-1', [HASH], { root: 'stale' });
        await fence.put('host-1', {
          at: NOW_S - 5,
          shared: true,
          fence: FENCE,
          sharedRoot: { state: 'ok', since: NOW_S - 3600 },
        });
        expect(await refusal(released(d))).toBe('shared_root_not_ok');
        expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      }
    });

    it('refuses with no target, or only targets whose shared root is not ok', async () => {
      {
        const { d } = await draining();
        await sharedInventory(d, 'host-2', []);
        expect(await refusal(released(d))).toBe('no_failover_target');
      }
      {
        const { d } = await draining();
        await sharedInventory(d, 'host-2', [HASH], { root: 'recovering' });
        expect(await refusal(released(d))).toBe('target_shared_root_not_ok');
      }
      {
        const { d } = await draining();
        d.hosts!.setDrain('host-2', DRAIN);
        expect(await refusal(released(d))).toBe('no_failover_target');
      }
    });

    it('checks every hold condition on the report, not from an earlier answer', async () => {
      const cases: [string, (d: TestDeps) => Promise<unknown> | void][] = [
        ['failover_off', (d) => void (d.config.failover = false)],
        ['worker_tokens_off', (d) => void (d.config.workerTokens = false)],
        ['not_shared', (d) => sharedInventory(d, 'host-1', [HASH], { shared: false })],
        ['agent_too_old', (d) => sharedInventory(d, 'host-1', [HASH], { drain: false })],
      ];
      for (const [reason, change] of cases) {
        const { d, owners } = await draining();
        expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
        await change(d);
        expect(await refusal(released(d))).toBe(reason);
        expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      }
    });

    it('refuses while a relay holds a fresh live marker for the build', async () => {
      const { d, owners } = await draining();
      expect(await owners.live(HASH, 'host-1', 2, NOW_MS - 1000)).toBe('ok');
      expect(await refusal(released(d))).toBe('live');
      expect((await owners.get(HASH))!.host).toBe('host-1');
      // Lapsed (SH_OWNER_LIVE_SECONDS, 90 s by default): released.
      at(d, 90);
      await sharedInventory(d, 'host-1', [HASH]);
      await sharedInventory(d, 'host-2', [HASH]);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
    });

    it('refuses from a host silent to this process; accepts once it reports again, clearing the orphan mark', async () => {
      const { d, owners } = await draining();
      at(d, 61);
      await sharedInventory(d, 'host-2', [HASH]);
      expect(await owners.markOrphan(HASH, 2, NOW_MS + 61_000, 0)).toBe('marked');
      expect(await refusal(released(d))).toBe('host_silent');
      await sharedInventory(d, 'host-1', [HASH]);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
    });

    it("counts this process's own inventory time against host_silent, not only the persisted record's", async () => {
      const { d, fence } = await draining();
      // The persisted record is old (its write lagged, or another writer's), the inventory fresh.
      await fence.put('host-1', {
        at: NOW_S - 120,
        shared: true,
        fence: FENCE,
        sharedRoot: { state: 'ok', since: NOW_S - 3600 },
      });
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
    });

    it('counts the persisted record too: a host another writer heard since is not silent', async () => {
      const { d, fence } = await draining();
      at(d, 61);
      await sharedInventory(d, 'host-2', [HASH]);
      await fence.put('host-1', {
        at: NOW_S + 61,
        shared: true,
        fence: FENCE,
        sharedRoot: { state: 'ok', since: NOW_S - 3600 },
      });
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
    });

    it('needs a whole, non-negative ownerEpoch, and a build this host holds', async () => {
      const { d } = await draining();
      for (const ownerEpoch of [undefined, -1, 1.5, '2'])
        expect(
          await codeOf(() => report(d, { buildId: HASH, event: 'released', ownerEpoch })),
        ).toBe('invalid_request');
      expect(
        await codeOf(() =>
          report(d, { buildId: `sha256:${'b'.repeat(64)}`, event: 'released', ownerEpoch: 2 }),
        ),
      ).toBe('not_found');
    });
  });

  describe('the `drain_failed` report', () => {
    it('is kept on the host state as given (cut to 200 characters), with no record; a repeat moves only its time', async () => {
      const { d } = await draining();
      const before = (await d.provenance!.chain(`template/${ID}`)).length;
      const reason = `some_new_code: ${'x'.repeat(300)}`;
      d.hosts!.get('host-1')!.running = [HASH];
      const r = await report(d, { buildId: HASH, event: 'drain_failed', reason });
      // It does not change what the host is counted as running: the unit may still run.
      expect(d.hosts!.get('host-1')!.running).toEqual([HASH]);
      expect(r).toEqual({ status: 200, body: { recorded: null } });
      expect(d.hosts!.get('host-1')!.drainFailed).toEqual({
        [HASH]: { reason: reason.slice(0, 200), at: NOW_S },
      });
      at(d, 30);
      await report(d, { buildId: HASH, event: 'drain_failed', reason });
      expect(d.hosts!.get('host-1')!.drainFailed).toEqual({
        [HASH]: { reason: reason.slice(0, 200), at: NOW_S + 30 },
      });
      // Kept across inventories while the host drains; nothing of it is provenance.
      await sharedInventory(d, 'host-1', [HASH]);
      expect(d.hosts!.get('host-1')!.drainFailed?.[HASH]?.at).toBe(NOW_S + 30);
      expect((await d.provenance!.chain(`template/${ID}`)).length).toBe(before);
      // An undrain forgets it.
      d.hosts!.setDrain('host-1', undefined);
      expect(d.hosts!.get('host-1')!.drainFailed).toBeUndefined();
    });

    it('needs a reason', async () => {
      const { d } = await draining();
      expect(await codeOf(() => report(d, { buildId: HASH, event: 'drain_failed' }))).toBe(
        'invalid_request',
      );
    });

    it('holds the build: back in run, its release refused, until the drain is set again', async () => {
      const { d, owners } = await draining();
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      await report(d, { buildId: HASH, event: 'drain_failed', reason: 'unit_failed: failed/76' });
      // Kept running where it is: in `run` again (its lease stands), not in `drain`.
      const held = await wanted(d, 'host-1');
      expect(held).not.toHaveProperty('drain');
      expect(ids(held.run)).toEqual([HASH]);
      // A late `released` for it moves nothing.
      const why = await released(d).catch((e: { extra?: Body; message?: string }) => e);
      expect(why).toMatchObject({
        code: 'release_refused',
        extra: { reason: 'drain_failed' },
        message: expect.stringContaining('unit_failed: failed/76'),
      });
      expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      // A repeat of the same drain writes nothing and changes nothing: still held.
      await sharedInventory(d, 'host-1', [HASH]);
      expect(await wanted(d, 'host-1')).not.toHaveProperty('drain');
      // An admin's edit of the drain (its grace) tries again.
      d.hosts!.setDrain('host-1', { ...DRAIN, graceSeconds: 60 });
      expect(d.hosts!.get('host-1')!.drainFailed).toBeUndefined();
      expect((await wanted(d, 'host-1')).drain).toEqual([
        expect.objectContaining({ buildId: HASH, graceSeconds: 60 }),
      ]);
      // So does an undrain and a new drain, after another failure.
      await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
      expect(await wanted(d, 'host-1')).not.toHaveProperty('drain');
      d.hosts!.setDrain('host-1', undefined);
      d.hosts!.setDrain('host-1', DRAIN);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
    });
  });
  describe('the drain state the mint reads (plan 4c D7)', () => {
    /**
     * max(the drain's since, when this process first released the build: now) + grace +
     * DRAIN_CLOSE_S (90), epoch ms.
     */
    const UNTIL = (NOW_S + 120 + 90) * 1000;
    const DRAINING = { kind: 'drain', until: UNTIL, host: 'host-1' };
    const create = (d: TestDeps) =>
      HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: ID } }), d);
    const withMemory = async (o: Parameters<typeof draining>[0] = {}) => {
      const r = await draining(o);
      r.d.failover = new FailoverMemory();
      return { ...r, mem: r.d.failover };
    };

    it('the wanted answer that lists a build in `drain` sets its state first; a held one gets none', async () => {
      const { d, mem } = await withMemory();
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      expect(mem.state(HASH)).toEqual(DRAINING);
      expect(await create(d).catch((x) => x)).toMatchObject({
        code: 'host_unavailable',
        retryAfterS: 5,
        extra: { draining: true, until: UNTIL / 1000 },
      });
      // The other host's answer sets nothing.
      mem.delete(HASH);
      await wanted(d, 'host-2');
      expect(mem.state(HASH)).toBeUndefined();
      // Held (its agent cannot drain): in `run`, no state.
      await sharedInventory(d, 'host-1', [HASH], { drain: false });
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toBeUndefined();
    });

    it("never replaces an orphan's wait or stuck", async () => {
      const { d, mem } = await withMemory();
      mem.set(HASH, { kind: 'stuck', reason: 'incomplete' });
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toEqual({ kind: 'stuck', reason: 'incomplete' });
    });

    it('the release that moves the build drops its state at once: the create meets the target starting', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toEqual(DRAINING);
      await released(d);
      expect(mem.state(HASH)).toBeUndefined();
      expect(await codeOf(() => create(d))).toBe('template_not_active');
    });

    it('a released build that becomes held drops its state at the next wanted answer: the create goes on', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toEqual(DRAINING);
      mem.set('elsewhere', { kind: 'drain', until: UNTIL, host: 'host-2' });
      await sharedInventory(d, 'host-1', [HASH], { drain: false });
      const w = await wanted(d, 'host-1');
      expect(ids(w.drain)).toEqual([]);
      expect(ids(w.run)).toContain(HASH);
      expect(mem.state(HASH)).toBeUndefined();
      expect(await codeOf(() => create(d))).not.toBe('host_unavailable');
      // Another host's drain state is not this answer's to drop.
      expect(mem.state('elsewhere')).toEqual({ ...DRAINING, host: 'host-2' });
    });

    it('a release refused for a hold drops its state at once', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      await sharedInventory(d, 'host-1', [HASH], { drain: false });
      expect(await refusal(released(d))).toBe('agent_too_old');
      expect(mem.state(HASH)).toBeUndefined();
    });

    it('keeps it when the answer could not decide: the host records or the ownership records unreadable', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      // Not decided: the last decided answer's drain stands, and the build is not put back in
      // `run`, which would have the agent undo the drain (final review M4).
      const all = vi.spyOn(d.hostFence!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
      let w = await wanted(d, 'host-1');
      expect(all).toHaveBeenCalled();
      expect(ids(w.drain)).toEqual([HASH]);
      expect(ids(w.run)).toEqual([]);
      expect(mem.state(HASH)).toEqual(DRAINING);
      vi.spyOn(d.buildOwners!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
      w = await wanted(d, 'host-1');
      expect(ids(w.drain)).toEqual([HASH]);
      expect(ids(w.run)).toEqual([]);
      expect(mem.state(HASH)).toEqual(DRAINING);
      // Readable again: decided, released, the state as it was.
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      expect(mem.state(HASH)).toEqual(DRAINING);
    });

    it('an answer that could not decide does not list again a build released or failed since', async () => {
      // Moved by its release: no longer this host's to drain.
      {
        const { d } = await withMemory();
        await wanted(d, 'host-1');
        await released(d);
        vi.spyOn(d.hostFence!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
        expect(await wanted(d, 'host-1')).not.toHaveProperty('drain');
      }
      // Failed: back in `run`, as a decided answer puts it.
      {
        const { d } = await withMemory();
        await wanted(d, 'host-1');
        await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
        vi.spyOn(d.hostFence!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
        const w = await wanted(d, 'host-1');
        expect(w).not.toHaveProperty('drain');
        expect(ids(w.run)).toEqual([HASH]);
      }
      // Undrained: nothing kept.
      {
        const { d } = await withMemory();
        await wanted(d, 'host-1');
        d.hosts!.setDrain('host-1', undefined);
        d.hosts!.setDrain('host-1', { ...DRAIN, since: NOW_S - 5 });
        vi.spyOn(d.hostFence!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
        expect(await wanted(d, 'host-1')).not.toHaveProperty('drain');
      }
    });

    it('a sweep tick that read the record before the release sets no drain state for the moved build (final review M3)', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      // The tick reads the records, then waits on the host records while the release lands.
      let go!: () => void;
      const held = new Promise<void>((r) => (go = r));
      const fenceAll = d.hostFence!.all.bind(d.hostFence!);
      let read!: () => void;
      const reading = new Promise<void>((r) => (read = r));
      vi.spyOn(d.hostFence!, 'all').mockImplementationOnce(async () => {
        read();
        await held;
        return fenceAll();
      });
      const tick = sweepFailover(d);
      await reading;
      await released(d);
      expect(mem.state(HASH)).toBeUndefined();
      go();
      await tick;
      expect(mem.state(HASH)).toBeUndefined();
      expect(await codeOf(() => create(d))).not.toBe('host_unavailable');
      // The next tick reads the moved record: nothing to drain, and the mark is pruned.
      await sweepFailover(d);
      expect(mem.state(HASH)).toBeUndefined();
    });

    it('an idle build held relay_unchecked, released late: due from its release, not born overdue', async () => {
      const { d, owners, mem } = await withMemory({ lease: false, checked: false });
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([]);
      expect(mem.state(HASH)).toBeUndefined();
      // An hour later a relay epoch-checks an attach, which detaches: now it can be released.
      at(d, 3600);
      await sharedInventory(d, 'host-1', [HASH]);
      await sharedInventory(d, 'host-2', [HASH]);
      await checked(owners, HASH, 2);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      expect(mem.state(HASH)).toEqual({ ...DRAINING, until: UNTIL + 3600_000 });
      expect(await create(d).catch((x) => x)).toMatchObject({ retryAfterS: 5 });
      // A later answer keeps the first release's due time.
      at(d, 3700);
      await sharedInventory(d, 'host-1', [HASH]);
      await sharedInventory(d, 'host-2', [HASH]);
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toEqual({ ...DRAINING, until: UNTIL + 3600_000 });
    });

    it('a drain_failed retried by an edit of the drain: due from the retry', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toEqual(DRAINING);
      at(d, 1000);
      await sharedInventory(d, 'host-1', [HASH]);
      await sharedInventory(d, 'host-2', [HASH]);
      await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toBeUndefined();
      // The admin edits the drain (its since kept): the failure is forgotten, the build released again.
      d.hosts!.setDrain('host-1', { ...DRAIN, reason: 'retry' });
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      expect(mem.state(HASH)).toEqual({ ...DRAINING, until: UNTIL + 1000_000 });
    });

    it('a drain_failed drops its state at once: the held build answers as before (ruling 2)', async () => {
      const { d, mem } = await withMemory();
      await wanted(d, 'host-1');
      mem.set('other', { kind: 'drain', until: UNTIL, host: 'host-1' });
      await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
      expect(mem.state(HASH)).toBeUndefined();
      expect(mem.state('other')).toEqual(DRAINING);
      await wanted(d, 'host-1');
      expect(mem.state(HASH)).toBeUndefined();
      expect(await codeOf(() => create(d))).not.toBe('host_unavailable');
    });
  });
  describe('an admin moves one build off a host that does not drain (plan 5 D7)', () => {
    const MOVE_SINCE = NOW_S;
    /** draining()'s world, host-1 not draining, with a hosts store (hosts.json) in `dir`. */
    async function moving(o: Parameters<typeof draining>[0] = {}) {
      const r = await draining({ ...o, drain: false });
      const dir = mkdtempSync(join(tmpdir(), 'cp-move-'));
      r.d.hostLimits = new HostLimitsStore({ dir, provenance: r.d.provenance! });
      return { ...r, dir };
    }
    const put = (d: TestDeps, body?: unknown, principal = admin, build = HASH) =>
      HANDLERS.putBuildMove!(ctx({ principal, params: { build }, body }), d);
    const cancel = (d: TestDeps, principal = admin, build = HASH) =>
      HANDLERS.deleteBuildMove!(ctx({ principal, params: { build } }), d);
    /** The `reason` of a 409 move_refused. */
    async function moveRefusal(p: Promise<unknown>): Promise<string> {
      try {
        await p;
      } catch (e) {
        const err = e as { code?: string; extra?: Record<string, unknown> };
        expect(err.code).toBe('move_refused');
        return String(err.extra?.reason);
      }
      throw new Error('not refused');
    }
    const cleared = (d: TestDeps) =>
      d.logLines.filter((l) => l.decision === 'build_move_cleared').map((l) => l.cause);
    /** A third shared host holding an assigned copy: two targets, host-2 the best by id. */
    async function third(d: TestDeps) {
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((x) =>
          x.buildId === HASH
            ? { ...x, copies: { 'host-2': { at: NOW_S }, 'host-3': { at: NOW_S } } }
            : x,
        ),
      }));
      await sharedInventory(d, 'host-3', [HASH]);
    }

    it("lists the worker in its owner's `drain` with the move's grace; `released` moves it, audits cause move, and drops the request", async () => {
      const { d, owners } = await moving();
      const r = await put(d);
      expect(r).toEqual({
        status: 200,
        body: {
          move: {
            buildId: HASH,
            graceSeconds: 60,
            to: null,
            host: 'host-1',
            epoch: 2,
            by: admin.sub,
            since: MOVE_SINCE,
          },
          record: expect.stringMatching(/^sha256:/),
        },
      });
      expect(d.logLines.filter((l) => l.decision === 'build_move_set')).toEqual([
        expect.objectContaining({ buildId: HASH, fromHost: 'host-1', subject: admin.sub }),
      ]);
      const w = await wanted(d, 'host-1');
      expect(w.drain).toEqual([
        { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 60, since: MOVE_SINCE },
      ]);
      expect(ids(w.run)).not.toContain(HASH);
      expect(ids(w.stop)).not.toContain(HASH);
      expect(await wanted(d, 'host-2')).not.toHaveProperty('drain');
      d.hosts!.get('host-1')!.running = [HASH];
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
      expect(moves(d)).toEqual([
        expect.objectContaining({
          buildId: HASH,
          host: 'host-2',
          fromHost: 'host-1',
          cause: 'move',
        }),
      ]);
      expect(d.hosts!.move(HASH)).toBeUndefined();
      expect(d.hostLimits!.move(HASH)).toBeUndefined();
      expect(cleared(d)).toEqual(['moved']);
      const after = await wanted(d, 'host-1');
      expect(after).not.toHaveProperty('drain');
      expect(ids(after.run)).not.toContain(HASH);
      expect(ids((await wanted(d, 'host-2')).run)).toEqual([HASH]);
    });

    it('`to` names the target, though another ranks first; a host that is no target (or the owner) is refused to_not_target', async () => {
      const { d, owners } = await moving();
      await third(d);
      expect(await moveRefusal(put(d, { to: 'host-9' }))).toBe('to_not_target');
      expect(await moveRefusal(put(d, { to: 'host-1' }))).toBe('to_not_target');
      expect(d.hosts!.move(HASH)).toBeUndefined();
      await put(d, { to: 'host-3', graceSeconds: 5 });
      expect((await wanted(d, 'host-1')).drain).toEqual([
        { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 5, since: MOVE_SINCE },
      ]);
      expect((await released(d)).body).toEqual({ moved: 'host-3', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-3', epoch: 3 });
    });

    it('without `to`, the best target (D4), as a drain', async () => {
      const { d, owners } = await moving();
      await third(d);
      await put(d);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
    });

    it("a `to` no longer a target when the worker reports goes to the best target (the drain's provisional `to`)", async () => {
      const { d, owners } = await moving();
      await third(d);
      await put(d, { to: 'host-3' });
      d.hosts!.setDrain('host-3', DRAIN);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
    });

    it("refuses with a drain's hold at the PUT: relay_unchecked, failover_off, worker_tokens_off, not_shared, no_failover_target", async () => {
      {
        const { d } = await moving({ checked: false });
        expect(await moveRefusal(put(d))).toBe('relay_unchecked');
      }
      {
        const { d } = await moving();
        d.config.failover = false;
        expect(await moveRefusal(put(d))).toBe('failover_off');
      }
      {
        const { d } = await moving();
        d.config.workerTokens = false;
        expect(await moveRefusal(put(d))).toBe('worker_tokens_off');
      }
      {
        const { d } = await moving();
        await sharedInventory(d, 'host-1', [HASH], { shared: false });
        expect(await moveRefusal(put(d))).toBe('not_shared');
      }
      {
        const { d } = await moving();
        await sharedInventory(d, 'host-2', []);
        expect(await moveRefusal(put(d))).toBe('no_failover_target');
      }
    });

    it('refuses a build with no record (no_owner), on a draining host (draining), and on a silent one (host_silent)', async () => {
      {
        const { d } = await moving({ record: false });
        expect(await moveRefusal(put(d))).toBe('no_owner');
      }
      {
        const { d } = await moving();
        d.hosts!.setDrain('host-1', DRAIN);
        expect(await moveRefusal(put(d))).toBe('draining');
      }
      {
        const { d } = await moving();
        at(d, 61);
        expect(await moveRefusal(put(d))).toBe('host_silent');
      }
    });

    it('a hold that arises after the PUT keeps the build running; a new PUT clears the drain failure and asks again', async () => {
      const { d } = await moving();
      await put(d);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
      // Kept across the host's inventories while the move is asked.
      await sharedInventory(d, 'host-1', [HASH]);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
      expect(await refusal(released(d))).toBe('drain_failed');
      await put(d, { graceSeconds: 30 });
      expect((await wanted(d, 'host-1')).drain).toEqual([
        { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 30, since: MOVE_SINCE },
      ]);
    });

    it('DELETE before the release: back in run, its 503 draining ended, audited; a `released` after it is refused not_draining', async () => {
      const { d, owners } = await moving();
      d.failover = new FailoverMemory();
      at(d, 5);
      await put(d);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      expect(d.failover.state(HASH)?.kind).toBe('drain');
      const r = await cancel(d);
      expect(r).toEqual({
        status: 200,
        body: { move: null, record: expect.stringMatching(/^sha256:/) },
      });
      expect(d.failover.state(HASH)).toBeUndefined();
      expect(cleared(d)).toEqual(['cancelled']);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
      expect(await refusal(released(d))).toBe('not_draining');
      expect(await owners.get(HASH)).toMatchObject({ host: 'host-1', epoch: 2 });
      // A second cancel finds none.
      expect((await cancel(d)).body).toEqual({ move: null, record: null });
    });

    it('only an admin moves or cancels; a body is judged after the role; an unknown build is not_found', async () => {
      const { d } = await moving();
      expect(await codeOf(() => put(d, undefined, alice))).toBe('forbidden');
      expect(await codeOf(() => put(d, { graceSeconds: -1 }, alice))).toBe('forbidden');
      expect(await codeOf(() => cancel(d, alice))).toBe('forbidden');
      expect(await codeOf(() => put(d, { graceSeconds: 3601 }))).toBe('invalid_request');
      expect(await codeOf(() => put(d, { to: 'Not A Host' }))).toBe('invalid_request');
      expect(await codeOf(() => put(d, { nope: 1 }))).toBe('invalid_request');
      expect(await codeOf(() => put(d, undefined, admin, `sha256:${'9'.repeat(64)}`))).toBe(
        'not_found',
      );
      expect(d.hosts!.move(HASH)).toBeUndefined();
    });

    it('survives a control-plane restart: read back from hosts.json, the worker is still asked', async () => {
      const { d, dir } = await moving();
      await put(d, { graceSeconds: 45 });
      // A new process: the store read from its file, the registry built from it, the hosts report.
      const store = new HostLimitsStore({ dir, provenance: d.provenance! });
      d.hostLimits = store;
      d.hosts = new HostRegistry(store.all(), undefined, store.allDrains(), store.allMoves());
      d.failover = new FailoverMemory();
      await sharedInventory(d, 'host-1', [HASH]);
      await sharedInventory(d, 'host-2', [HASH]);
      expect((await wanted(d, 'host-1')).drain).toEqual([
        { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 45, since: MOVE_SINCE },
      ]);
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
    });

    it('a host drain set mid-move decides the build by the drain; its release spends the request. An undrain before it gives the move back', async () => {
      {
        const { d } = await moving();
        await put(d);
        d.hosts!.setDrain('host-1', DRAIN);
        expect((await wanted(d, 'host-1')).drain).toEqual([
          { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 120, since: NOW_S - 10 },
        ]);
        d.hosts!.setDrain('host-1', undefined);
        expect((await wanted(d, 'host-1')).drain).toEqual([
          { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 60, since: MOVE_SINCE },
        ]);
      }
      {
        const { d, owners } = await moving();
        await put(d);
        d.hosts!.setDrain('host-1', DRAIN);
        expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
        expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
        expect(moves(d).map((l) => l.cause)).toEqual(['drain']);
        expect(d.hosts!.move(HASH)).toBeUndefined();
        expect(cleared(d)).toEqual(['moved']);
      }
    });

    it('a crash takeover mid-move spends the request: no longer asked, a late `released` is stale, and the sweep drops it', async () => {
      const { d, owners } = await moving();
      d.failover = new FailoverMemory();
      await put(d);
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([HASH]);
      // host-1 went silent mid-drain; the crash path moved the record to host-2 at epoch 3.
      await owners.markOrphan(HASH, 2, NOW_MS, 0);
      expect(await owners.move(HASH, 2, 'host-2', NOW_MS, 0, NOW_MS)).toBe('moved');
      // host-1 reports again: nothing of the build is asked of it.
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(await refusal(released(d))).toBe('stale');
      expect(d.hosts!.move(HASH)).toBeDefined();
      await sweepFailover(d);
      expect(d.hosts!.move(HASH)).toBeUndefined();
      expect(d.hostLimits!.move(HASH)).toBeUndefined();
      expect(cleared(d)).toEqual(['owner_changed']);
      expect(await owners.get(HASH)).toMatchObject({ host: 'host-2', epoch: 3 });
    });

    it('a request is for the ownership it was asked of: moved away and back (a new epoch), it asks nothing', async () => {
      const { d, owners } = await moving();
      await put(d);
      await owners.markOrphan(HASH, 2, NOW_MS, 0);
      await owners.move(HASH, 2, 'host-2', NOW_MS, 0, NOW_MS);
      await owners.markOrphan(HASH, 3, NOW_MS, 0);
      expect(await owners.move(HASH, 3, 'host-1', NOW_MS, 0, NOW_MS)).toBe('moved');
      await checked(owners, HASH, 4);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
      expect(await refusal(released(d, 4))).toBe('not_draining');
      // Spent, though its record names the host it was asked of again: the sweep drops it.
      d.failover = new FailoverMemory();
      await sweepFailover(d);
      expect(d.hosts!.move(HASH)).toBeUndefined();
      expect(cleared(d)).toEqual(['owner_changed']);
    });

    it('an identical PUT after a drain_failed stores a fresh since and clears the failure, so the agent retries (review S1)', async () => {
      const { d } = await moving();
      await put(d);
      await wanted(d, 'host-1');
      await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
      at(d, 20);
      const r = (await put(d)).body as Body;
      expect(r.record).toMatch(/^sha256:/);
      expect(r.move.since).toBe(NOW_S + 20);
      expect(d.hosts!.get('host-1')!.drainFailed?.[HASH]).toBeUndefined();
      expect((await wanted(d, 'host-1')).drain).toEqual([
        { worker: WORKER, buildId: HASH, ownerEpoch: 2, graceSeconds: 60, since: NOW_S + 20 },
      ]);
      // With no failure, the same request again still writes nothing and keeps its since.
      at(d, 30);
      expect(((await put(d)).body as Body).record).toBeNull();
      expect(d.hosts!.move(HASH)!.since).toBe(NOW_S + 20);
    });

    it("the sweep drops no request on a read older than the request: the build's record is read again (review S3)", async () => {
      const { d, owners } = await moving();
      d.failover = new FailoverMemory();
      // The tick's read of every record, taken before the record moved to host-2 at epoch 3.
      const stale = await owners.all();
      await owners.markOrphan(HASH, 2, NOW_MS, 0);
      await owners.move(HASH, 2, 'host-2', NOW_MS, 0, NOW_MS);
      // A request asked of the new ownership after that read.
      const m = { graceSeconds: 60, host: 'host-2', epoch: 3 };
      await d.hostLimits!.changeMove(HASH, m, admin.sub, NOW_S, undefined, (n) =>
        d.hosts!.setMove(HASH, n),
      );
      vi.spyOn(owners, 'all').mockResolvedValueOnce(stale);
      await sweepFailover(d);
      expect(d.hosts!.move(HASH)).toMatchObject({ host: 'host-2', epoch: 3 });
      expect(d.hostLimits!.move(HASH)).toMatchObject({ host: 'host-2', epoch: 3 });
      expect(cleared(d)).toEqual([]);
    });

    it('a clear for one ownership keeps a request asked again for another under the lock (review R5)', async () => {
      const { d } = await moving();
      await put(d);
      // A new request for epoch 3 is queued on the store's lock before the clear for epoch 2.
      const again = d.hostLimits!.changeMove(
        HASH,
        { graceSeconds: 60, host: 'host-1', epoch: 3 },
        admin.sub,
        NOW_S,
        undefined,
        (n) => d.hosts!.setMove(HASH, n),
      );
      const r = await clearMove(d, HASH, 'owner_changed', 'control-plane', {
        host: 'host-1',
        epoch: 2,
      });
      await again;
      expect(r.record).toBeNull();
      expect(d.hostLimits!.move(HASH)).toMatchObject({ epoch: 3 });
      expect(d.hosts!.move(HASH)).toMatchObject({ epoch: 3 });
      expect(cleared(d)).toEqual([]);
    });

    it("DELETE ends the build's 503 state only for the host it was asked of (review R12)", async () => {
      const { d } = await moving();
      d.failover = new FailoverMemory();
      await put(d);
      const other = { kind: 'drain' as const, until: NOW_MS + 1_000_000, host: 'host-9' };
      d.failover.set(HASH, other);
      await cancel(d);
      expect(d.failover.state(HASH)).toEqual(other);
    });

    it("DELETE forgets the build's kept release: an answer that cannot decide does not list it again (review R7)", async () => {
      const { d, owners } = await moving();
      // A second build of the template with its own worker, moved too, so host-1 is still asked.
      const SOLO = `sha256:${'7'.repeat(64)}`;
      const soloHandle = `b-${'7'.repeat(26)}`;
      expect(workerIdOf(ID, soloHandle)).not.toBe(WORKER);
      await d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        builds: [
          ...cur!.builds,
          {
            ...cur!.builds[0]!,
            buildId: SOLO,
            handle: soloHandle,
            worker: workerIdOf(ID, soloHandle),
            copies: { 'host-2': { at: NOW_S } },
          },
        ],
      }));
      await sharedInventory(d, 'host-1', [HASH, SOLO]);
      await sharedInventory(d, 'host-2', [HASH, SOLO]);
      await owners.ensure(SOLO, 'host-1');
      await checked(owners, SOLO, 0);
      await put(d);
      await put(d, undefined, admin, SOLO);
      expect(ids((await wanted(d, 'host-1')).drain).sort()).toEqual([HASH, SOLO].sort());
      await cancel(d);
      vi.spyOn(d.hostFence!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
      expect(ids((await wanted(d, 'host-1')).drain)).toEqual([SOLO]);
    });

    it('the sweep keeps a request its record still matches', async () => {
      const { d } = await moving();
      d.failover = new FailoverMemory();
      await put(d);
      await sweepFailover(d);
      expect(d.hosts!.move(HASH)).toBeDefined();
      expect(cleared(d)).toEqual([]);
    });

    describe('one worker, two builds (a plain build may share one): moved as one unit, to one target', () => {
      const OTHER = `sha256:${'e'.repeat(64)}`;
      async function twins() {
        const r = await moving();
        const { d, owners } = r;
        const handle = (await d.templates!.get(ID))!.builds[0]!.handle!;
        const twin = `${handle.slice(0, 14)}${'f'.repeat(14)}`;
        await d.templates!.update!(ID, async (cur) => ({
          ...cur!,
          builds: [
            ...cur!.builds,
            {
              ...cur!.builds[0]!,
              buildId: OTHER,
              handle: twin,
              copies: { 'host-2': { at: NOW_S } },
            },
          ],
        }));
        await sharedInventory(d, 'host-1', [HASH, OTHER]);
        await sharedInventory(d, 'host-2', [HASH, OTHER]);
        await owners.ensure(OTHER, 'host-1');
        await checked(owners, OTHER, 0);
        return r;
      }

      it("cancelling one of two requests on the worker keeps the unit's state the other needs (review S2)", async () => {
        const { d } = await twins();
        d.failover = new FailoverMemory();
        await put(d);
        await put(d, undefined, admin, OTHER);
        expect(ids((await wanted(d, 'host-1')).drain).sort()).toEqual([HASH, OTHER].sort());
        await cancel(d, admin, OTHER);
        expect(d.hosts!.move(HASH)).toBeDefined();
        // The 503 state and the kept releases stand: an answer that cannot decide lists the unit.
        expect(d.failover.state(HASH)?.kind).toBe('drain');
        expect(d.failover.state(OTHER)?.kind).toBe('drain');
        vi.spyOn(d.hostFence!, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
        expect(ids((await wanted(d, 'host-1')).drain).sort()).toEqual([HASH, OTHER].sort());
        // The drain failures stand too.
        await put(d, undefined, admin, OTHER);
        await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
        await cancel(d, admin, OTHER);
        expect(d.hosts!.get('host-1')!.drainFailed?.[HASH]).toMatchObject({ reason: 'no_answer' });
        // The last request cancelled: the unit's state goes.
        await cancel(d);
        expect(d.hosts!.get('host-1')!.drainFailed?.[HASH]).toBeUndefined();
        expect(d.failover.state(OTHER)).toBeUndefined();
      });

      it('a second request on the worker with another `to` is refused to_conflict; the same `to` is taken', async () => {
        const { d } = await twins();
        await d.templates!.update!(ID, async (cur) => ({
          ...cur!,
          builds: cur!.builds.map((x) => ({
            ...x,
            copies: { 'host-2': { at: NOW_S }, 'host-3': { at: NOW_S } },
          })),
        }));
        await sharedInventory(d, 'host-3', [HASH, OTHER]);
        await put(d, { to: 'host-3' });
        expect(await moveRefusal(put(d, undefined, admin, OTHER))).toBe('to_conflict');
        expect(await moveRefusal(put(d, { to: 'host-2' }, admin, OTHER))).toBe('to_conflict');
        expect((await put(d, { to: 'host-3' }, admin, OTHER)).status).toBe(200);
      });

      it('a PUT after a drain_failed renews every request of the worker, so the deciding since is fresh', async () => {
        const { d } = await twins();
        await put(d);
        at(d, 5);
        await put(d, undefined, admin, OTHER);
        await wanted(d, 'host-1');
        await report(d, { buildId: HASH, event: 'drain_failed', reason: 'no_answer' });
        at(d, 20);
        await put(d, undefined, admin, OTHER);
        expect(d.hosts!.move(HASH)!.since).toBe(NOW_S + 20);
        expect(d.hosts!.move(OTHER)!.since).toBe(NOW_S + 20);
        const w = await wanted(d, 'host-1');
        expect((w.drain as Body[]).map((e) => e.since)).toEqual([NOW_S + 20, NOW_S + 20]);
      });

      it('a move of one lists both in `drain` with its grace; the first report moves both (releaseMany)', async () => {
        const { d, owners } = await twins();
        await put(d);
        const w = await wanted(d, 'host-1');
        expect(ids(w.drain).sort()).toEqual([HASH, OTHER].sort());
        expect((w.drain as Body[]).every((e) => e.worker === WORKER && e.graceSeconds === 60)).toBe(
          true,
        );
        expect(
          (await report(d, { buildId: OTHER, event: 'released', ownerEpoch: 0 })).body,
        ).toEqual({ moved: 'host-2', ownerEpoch: 1 });
        expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
        expect(await owners.get(OTHER)).toEqual({ host: 'host-2', epoch: 1 });
        expect(moves(d).map((l) => [l.buildId, l.cause])).toEqual([
          [HASH, 'move'],
          [OTHER, 'move'],
        ]);
        expect(d.hosts!.move(HASH)).toBeUndefined();
        expect(await refusal(released(d))).toBe('stale');
      });

      it('a `to` that is a target of one build but not of the other is refused', async () => {
        const { d } = await twins();
        await d.templates!.update!(ID, async (cur) => ({
          ...cur!,
          builds: cur!.builds.map((x) =>
            x.buildId === HASH
              ? { ...x, copies: { 'host-2': { at: NOW_S }, 'host-3': { at: NOW_S } } }
              : x,
          ),
        }));
        await sharedInventory(d, 'host-3', [HASH, OTHER]);
        expect(await moveRefusal(put(d, { to: 'host-3' }))).toBe('to_not_target');
        expect((await put(d, { to: 'host-2' })).status).toBe(200);
      });
    });
  });

  describe('a replica kept active (plan 5, D5): being wanted neither blocks a drain nor runs on a draining host', () => {
    /** The build made a replica of a system-wide template: kept active, with no lease. */
    const keep = (d: TestDeps) =>
      d.templates!.update!(ID, async (cur) => ({
        ...cur!,
        systemWide: true,
        builds: cur!.builds.map((x) => (x.buildId === HASH ? { ...x, replica: 0 } : x)),
      }));

    it('runs with no lease, is released into `drain` (never run or stop), and runs on the target after the move', async () => {
      const { d, owners } = await draining({ lease: false });
      await keep(d);
      d.hosts!.setDrain('host-1', undefined);
      // Not draining: wanted with no lease, so in run on its owner, where an unleased build stops.
      expect(ids((await wanted(d, 'host-1')).run)).toEqual([HASH]);
      d.hosts!.setDrain('host-1', DRAIN);
      const w = await wanted(d, 'host-1');
      expect(ids(w.drain)).toEqual([HASH]);
      expect(ids(w.run)).not.toContain(HASH);
      expect(ids(w.stop)).not.toContain(HASH);
      d.hosts!.get('host-1')!.running = [HASH];
      expect((await released(d)).body).toEqual({ moved: 'host-2', ownerEpoch: 3 });
      expect(await owners.get(HASH)).toEqual({ host: 'host-2', epoch: 3 });
      expect(ids((await wanted(d, 'host-2')).run)).toEqual([HASH]);
      const after = await wanted(d, 'host-1');
      expect(after).not.toHaveProperty('drain');
      expect(ids(after.run)).not.toContain(HASH);
    });

    it('held (no target): stays in run with its owner, as a leased held build', async () => {
      const { d } = await draining({ lease: false });
      await keep(d);
      await sharedInventory(d, 'host-2', []);
      const w = await wanted(d, 'host-1');
      expect(w).not.toHaveProperty('drain');
      expect(ids(w.run)).toEqual([HASH]);
    });

    it('the only other holder draining too: no target, held, and the other draining host is never asked to run it', async () => {
      const { d } = await draining({ lease: false });
      await keep(d);
      d.hosts!.setDrain('host-2', DRAIN);
      expect(await refusal(released(d))).toBe('no_failover_target');
      const w1 = await wanted(d, 'host-1');
      expect(w1).not.toHaveProperty('drain');
      expect(ids(w1.run)).toEqual([HASH]);
      expect(ids((await wanted(d, 'host-2')).run)).not.toContain(HASH);
    });
  });
});
