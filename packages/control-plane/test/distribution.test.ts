import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from '@moca/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { activationLock } from '../src/activation-lock.js';
import {
  COPY_RETRY_MAX_S,
  COPY_RETRY_S,
  copiesFor,
  copiesToClear,
  copyRetryS,
  sizeGbOf,
  copyEligible,
  publishFor,
  unpublishFor,
  type DistHost,
} from '../src/distribution.js';
import { HANDLERS } from '../src/handlers.js';
import {
  COPY_REFUSAL_LOG_S,
  HOST_STALE_S,
  HostRegistry,
  wantedVersion,
} from '../src/host-handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import {
  FileTemplateCatalog,
  TEMPLATE_DOC_SCHEMA,
  type TemplateBuild,
  type TemplateDoc,
} from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { lockOn } from './helpers/locks.js';
import { BUILD_HOST, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

const hash = (c: string) => `sha256:${c.repeat(64)}`;
const BUILD = hash('a');
const NOW_S = Math.floor(NOW_MS / 1000);

function setup(): { d: TestDeps; cat: FileTemplateCatalog; advance: (s: number) => void } {
  let now = NOW_MS;
  const dir = mkdtempSync(join(tmpdir(), 'cp-dist-'));
  const provenance = new ProvenanceStore({ dir, now: () => now });
  const cat = new FileTemplateCatalog({ dir, declared: [], provenance, now: () => now });
  const d = makeDeps({
    now: () => now,
    templates: cat,
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts: new HostRegistry(),
    config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST },
  });
  return { d, cat, advance: (s) => (now += s * 1000) };
}

/** Writes template `t1` with one host-managed build, built on host-a, straight into the catalog. */
async function seed(cat: FileTemplateCatalog, over: Partial<TemplateBuild> = {}): Promise<void> {
  const build: TemplateBuild = {
    handle: `b-${'1'.repeat(26)}`,
    buildId: BUILD,
    status: 'registered',
    profile: 'default',
    worker: 't1_b1',
    spec: { tools: [] },
    createdAt: NOW_S,
    claim: { host: 'host-a', at: NOW_S },
    ...over,
  };
  const doc: TemplateDoc = {
    schema: TEMPLATE_DOC_SCHEMA,
    id: 't1',
    owner: 'github:1',
    visibility: 'private',
    description: '',
    tags: { default: BUILD },
    builds: [build],
    createdAt: NOW_S,
  };
  await cat.update('t1', async () => doc);
}

const stored = async (cat: FileTemplateCatalog) => (await cat.get('t1'))!.builds[0]!;

const report = (d: TestDeps, host: string, body: Record<string, unknown>) =>
  HANDLERS.hostDistributionReport!(
    { ...ctx({ params: { host }, body }), host } as ReturnType<typeof ctx>,
    d,
  );

const published = { event: 'published', buildId: BUILD, snapshot: 'snap-1', sizeBytes: 4096 };

describe('the host distribution report (host failover §5)', () => {
  it('published from the builder stores the dist copy, and a repeat moves its time and size', async () => {
    const { d, cat, advance } = setup();
    await seed(cat);
    const r = await report(d, 'host-a', published);
    expect(r).toEqual({ status: 200, body: { recorded: 'published' } });
    expect((await stored(cat)).dist).toEqual({ snapshot: 'snap-1', sizeBytes: 4096, at: NOW_S });
    advance(60);
    await report(d, 'host-a', { ...published, sizeBytes: 8192 });
    expect((await stored(cat)).dist).toEqual({
      snapshot: 'snap-1',
      sizeBytes: 8192,
      at: NOW_S + 60,
    });
  });

  it('published writes no provenance record', async () => {
    const { d, cat } = setup();
    await seed(cat);
    const before = await d.provenance!.head('template/t1');
    await report(d, 'host-a', published);
    expect(await d.provenance!.head('template/t1')).toEqual(before);
  });

  it('unpublished from the builder deletes the dist copy of a retired build', async () => {
    const { d, cat } = setup();
    await seed(cat, { status: 'retired', dist: { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S } });
    const r = await report(d, 'host-a', { event: 'unpublished', buildId: BUILD });
    expect(r).toEqual({ status: 200, body: { recorded: 'unpublished' } });
    expect((await stored(cat)).dist).toBeUndefined();
  });

  it('copy_failed from an assigned host stores its failure on its copy, as sent', async () => {
    const { d, cat } = setup();
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 5 } },
    });
    const r = await report(d, 'host-b', {
      event: 'copy_failed',
      buildId: BUILD,
      code: 'incompatible',
      reason: 'instance type m8i != m7i',
    });
    expect(r).toEqual({ status: 200, body: { recorded: 'copy_failed' } });
    expect((await stored(cat)).copies).toEqual({
      'host-b': {
        at: NOW_S - 5,
        failed: { code: 'incompatible', reason: 'instance type m8i != m7i', at: NOW_S, count: 1 },
      },
    });
  });

  it('copy_failed counts the failures in a row on that assignment (I1)', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 5 } },
    });
    const fail = (code: string) =>
      report(d, 'host-b', { event: 'copy_failed', buildId: BUILD, code, reason: 'probe exit 5' });
    await fail('copy_failed');
    expect((await stored(cat)).copies!['host-b']!.failed).toEqual({
      code: 'copy_failed',
      reason: 'probe exit 5',
      at: NOW_S,
      count: 1,
    });
    advance(COPY_RETRY_S);
    await fail('hash_mismatch');
    expect((await stored(cat)).copies!['host-b']!.failed).toEqual({
      code: 'hash_mismatch',
      reason: 'probe exit 5',
      at: NOW_S + COPY_RETRY_S,
      count: 2,
    });
  });

  it('copy_failed stores `refused`, and `inPlace` when the host sent it true', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 5 } },
    });
    const base = { event: 'copy_failed', buildId: BUILD, reason: 'r' };
    await report(d, 'host-b', { ...base, code: 'refused', inPlace: false });
    expect((await stored(cat)).copies!['host-b']!.failed).toEqual({
      code: 'refused',
      reason: 'r',
      at: NOW_S,
      count: 1,
    });
    advance(COPY_RETRY_S);
    await report(d, 'host-b', { ...base, code: 'hash_mismatch', inPlace: true });
    expect((await stored(cat)).copies!['host-b']!.failed).toEqual({
      code: 'hash_mismatch',
      reason: 'r',
      at: NOW_S + COPY_RETRY_S,
      count: 2,
      inPlace: true,
    });
  });

  it('copy_failed keeps an incompatible failure incompatible, and counts it (host failover §6.4)', async () => {
    const { d, cat, advance } = setup();
    const failed = { code: 'incompatible' as const, reason: 'cpu m8i != m7i', at: NOW_S, count: 1 };
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 5, failed } },
    });
    advance(60);
    const r = await report(d, 'host-b', {
      event: 'copy_failed',
      buildId: BUILD,
      code: 'disk',
      reason: 'full',
    });
    expect(r).toEqual({ status: 200, body: { recorded: 'copy_failed' } });
    expect((await stored(cat)).copies!['host-b']!.failed).toEqual({
      ...failed,
      at: NOW_S + 60,
      count: 2,
    });
  });

  it('copy_failed after a failure stored with no count (an older control plane) counts it as one', async () => {
    const { d, cat } = setup();
    const failed = { code: 'disk' as const, reason: 'full', at: NOW_S - 700 };
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 800, failed } },
    });
    await report(d, 'host-b', { event: 'copy_failed', buildId: BUILD, code: 'disk', reason: 'x' });
    expect((await stored(cat)).copies!['host-b']!.failed!.count).toBe(2);
  });

  it('copy_failed keeps at most 1024 characters of its reason', async () => {
    const { d, cat } = setup();
    await seed(cat, { copies: { 'host-b': { at: NOW_S } } });
    await report(d, 'host-b', {
      event: 'copy_failed',
      buildId: BUILD,
      code: 'disk',
      reason: 'x'.repeat(2000),
    });
    expect((await stored(cat)).copies!['host-b']!.failed!.reason).toBe('x'.repeat(1024));
  });

  it('refuses published and unpublished from a host that did not build it (403)', async () => {
    const { d, cat } = setup();
    await seed(cat);
    await expect(report(d, 'host-b', published)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      report(d, 'host-b', { event: 'unpublished', buildId: BUILD }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect((await stored(cat)).dist).toBeUndefined();
  });

  it('refuses copy_failed from a host with no copy assignment (403)', async () => {
    const { d, cat } = setup();
    await seed(cat, { copies: { 'host-b': { at: NOW_S } } });
    await expect(
      report(d, 'host-c', { event: 'copy_failed', buildId: BUILD, code: 'disk', reason: 'full' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(Object.keys((await stored(cat)).copies!)).toEqual(['host-b']);
  });

  it('writes under the activation lock, judging the build as it is there', async () => {
    const { d, cat } = setup();
    await seed(cat, { copies: { 'host-b': { at: NOW_S } } });
    const lock = activationLock(cat);
    const watched = lockOn('activation', lock);
    let release: (() => void) | undefined;
    const held = lock.run('activation', () => new Promise<void>((r) => (release = r)));
    await until(() => release !== undefined);
    const r = report(d, 'host-b', {
      event: 'copy_failed',
      buildId: BUILD,
      code: 'disk',
      reason: 'full',
    });
    await until(() => watched.held() === 1);
    // The assignment goes while the report waits for the lock.
    await cat.update('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map(({ copies: _c, ...b }) => b),
    }));
    release!();
    await held;
    await expect(r).rejects.toMatchObject({ code: 'forbidden' });
    expect((await stored(cat)).copies).toBeUndefined();
  });

  it('refuses an unknown build (404)', async () => {
    const { d, cat } = setup();
    await seed(cat);
    await expect(report(d, 'host-a', { ...published, buildId: hash('b') })).rejects.toMatchObject({
      code: 'unknown_build',
    });
  });

  it('refuses published for a build that is not registered (404)', async () => {
    const { d, cat } = setup();
    await seed(cat, { status: 'retired' });
    await expect(report(d, 'host-a', published)).rejects.toMatchObject({ code: 'unknown_build' });
  });

  it.each([0, -1, 1.5, '4096', 2 ** 53, undefined])(
    'refuses published with sizeBytes %s (400)',
    async (sizeBytes) => {
      const { d, cat } = setup();
      await seed(cat);
      await expect(report(d, 'host-a', { ...published, sizeBytes })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    },
  );

  it.each(['', '../snap', '.hidden', 'a/b', 'x'.repeat(256), 7])(
    'refuses published with snapshot %s (400)',
    async (snapshot) => {
      const { d, cat } = setup();
      await seed(cat);
      await expect(report(d, 'host-a', { ...published, snapshot })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    },
  );

  it('refuses copy_failed with an unknown code or no reason (400)', async () => {
    const { d, cat } = setup();
    await seed(cat, { copies: { 'host-b': { at: NOW_S } } });
    const base = { event: 'copy_failed', buildId: BUILD };
    for (const body of [
      { ...base, code: 'gone', reason: 'r' },
      { ...base, code: 'disk' },
      { ...base, code: 'disk', reason: '' },
      { ...base, code: 'disk', reason: 'r', inPlace: 'yes' },
    ])
      await expect(report(d, 'host-b', body)).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await stored(cat)).copies!['host-b']!.failed).toBeUndefined();
  });

  it('refuses an unknown event and a buildId that is not a manifest hash (400)', async () => {
    const { d, cat } = setup();
    await seed(cat);
    await expect(report(d, 'host-a', { ...published, event: 'held' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(
      report(d, 'host-a', { ...published, buildId: 'imported:abcdefabcdef' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('refuses a caller with no host identity', async () => {
    const { d, cat } = setup();
    await seed(cat);
    await expect(
      HANDLERS.hostDistributionReport!(ctx({ params: { host: 'host-a' }, body: published }), d),
    ).rejects.toMatchObject({ code: 'unauthorized' });
  });
});

describe('the inventory limit `shared` (host failover §5)', () => {
  const inventory = (d: TestDeps, limits: Record<string, unknown>) =>
    HANDLERS.hostInventory!(
      {
        ...ctx({ params: { host: 'host-a' }, body: { holds: [], limits } }),
        host: 'host-a',
      } as ReturnType<typeof ctx>,
      d,
    );

  it('is stored true only when the agent sends true', async () => {
    for (const [sent, want] of [
      [true, true],
      ['true', false],
      [1, false],
      [undefined, false],
    ] as const) {
      const { d } = setup();
      await inventory(d, sent === undefined ? {} : { shared: sent });
      expect(d.hosts!.get('host-a')!.limits.shared, String(sent)).toBe(want);
    }
  });
});

describe('unpublished and copy_failed after a rebuild with the same build id', () => {
  /** t1 holds a retired build and its registered rebuild, both built on host-a, one build id. */
  async function rebuilt(
    cat: FileTemplateCatalog,
    retired: Partial<TemplateBuild>,
    live: Partial<TemplateBuild>,
  ) {
    await seed(cat, { status: 'retired', ...retired });
    await cat.update('t1', async (cur) => {
      const { dist: _d, copies: _c, ...base } = cur!.builds[0]!;
      const rebuild = { ...base, handle: `b-${'2'.repeat(26)}`, status: 'registered' as const };
      return { ...cur!, builds: [...cur!.builds, { ...rebuild, ...live }] };
    });
  }

  it('unpublished deletes the dist copy of the retired build, not the registered rebuild', async () => {
    const { d, cat } = setup();
    const dist = { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S };
    await rebuilt(cat, { dist }, {});
    await report(d, 'host-a', { event: 'unpublished', buildId: BUILD });
    const [old, rebuild] = (await cat.get('t1'))!.builds;
    expect(old!.dist).toBeUndefined();
    expect(rebuild!.status).toBe('registered');
    expect(rebuild!.dist).toBeUndefined();
  });

  it('unpublished acts on the retired build when the rebuild carries a dist copy too', async () => {
    const { d, cat } = setup();
    const dist = { snapshot: 'snap-1', sizeBytes: 1, at: NOW_S };
    const own = { snapshot: 'snap-2', sizeBytes: 2, at: NOW_S };
    await rebuilt(cat, { dist }, { dist: own });
    await report(d, 'host-a', { event: 'unpublished', buildId: BUILD });
    const [old, rebuild] = (await cat.get('t1'))!.builds;
    expect(old!.dist).toBeUndefined();
    expect(rebuild!.dist).toEqual(own);
  });

  it('copy_failed records on the registered rebuild, not the retired build', async () => {
    const { d, cat } = setup();
    await rebuilt(
      cat,
      { copies: { 'host-b': { at: NOW_S - 9 } } },
      { copies: { 'host-b': { at: NOW_S - 1 } } },
    );
    await report(d, 'host-b', {
      event: 'copy_failed',
      buildId: BUILD,
      code: 'disk',
      reason: 'full',
    });
    const [old, rebuild] = (await cat.get('t1'))!.builds;
    expect(old!.copies!['host-b']!.failed).toBeUndefined();
    expect(rebuild!.copies!['host-b']!.failed).toMatchObject({ code: 'disk' });
  });
});

const GiB = 2 ** 30;

/** A host as its last inventory reported it, for the pure rules. */
const hostOf = (over: Partial<DistHost['limits']> = {}, holds: string[] = []): DistHost => ({
  holds: Object.fromEntries(holds.map((h) => [h, 't1'])),
  limits: { shared: true, diskFreeGb: 100, diskFloorGb: 20, ...over },
});

/** Template t1 with the given builds; each defaults to a registered build of host-a. */
function docOf(...over: Partial<TemplateBuild>[]): TemplateDoc {
  return {
    schema: TEMPLATE_DOC_SCHEMA,
    id: 't1',
    owner: 'github:1',
    visibility: 'private',
    description: '',
    tags: {},
    createdAt: NOW_S,
    builds: over.map((o, i) => ({
      handle: `b-${String(i + 1).repeat(26)}`,
      buildId: BUILD,
      status: 'registered',
      profile: 'default',
      worker: 't1_b1',
      spec: { tools: [] },
      createdAt: NOW_S,
      claim: { host: 'host-a', at: NOW_S },
      ...o,
    })),
  };
}

const DIST = { snapshot: 'snap-1', sizeBytes: 10 * GiB, at: NOW_S };
const COPY = {
  template: 't1',
  buildId: BUILD,
  worker: 't1_b1',
  snapshot: 'snap-1',
  sizeBytes: 10 * GiB,
};

describe('publishFor (host failover §5)', () => {
  it('lists a registered build this shared host built and holds, with no dist copy yet', () => {
    expect(publishFor([docOf({})], 'host-a', hostOf({}, [BUILD]))).toEqual([
      { template: 't1', buildId: BUILD, worker: 't1_b1' },
    ]);
  });

  it('lists nothing once the build is published', () => {
    expect(publishFor([docOf({ dist: DIST })], 'host-a', hostOf({}, [BUILD]))).toEqual([]);
  });

  it('lists nothing to a host that did not build it, does not hold it, or is not shared', () => {
    expect(publishFor([docOf({})], 'host-b', hostOf({}, [BUILD]))).toEqual([]);
    expect(publishFor([docOf({})], 'host-a', hostOf({}, []))).toEqual([]);
    expect(publishFor([docOf({})], 'host-a', hostOf({ shared: false }, [BUILD]))).toEqual([]);
  });

  it('lists no retired, queued or imported build', () => {
    for (const b of [
      { status: 'retired' },
      { status: 'queued' },
      { buildId: 'imported:abcdefabcdef' },
    ] as const)
      expect(
        publishFor([docOf(b)], 'host-a', hostOf({}, [BUILD, 'imported:abcdefabcdef'])),
      ).toEqual([]);
  });
});

describe('copyEligible: the disk rule (host failover §5)', () => {
  // 100 free - 10 GiB build - margin 10 = 80: eligible at a floor of 80, not 81.
  it('is eligible when what is left equals the floor, and not one GiB short of it', () => {
    expect(copyEligible(hostOf({ diskFloorGb: 80 }), 10 * GiB, 10)).toBe(true);
    expect(copyEligible(hostOf({ diskFloorGb: 81 }), 10 * GiB, 10)).toBe(false);
  });

  it('rounds the build size up to a whole GiB', () => {
    expect(copyEligible(hostOf({ diskFloorGb: 80 }), 10 * GiB + 1, 10)).toBe(false);
    expect(copyEligible(hostOf({ diskFloorGb: 79 }), 10 * GiB + 1, 10)).toBe(true);
  });

  it('counts the margin', () => {
    expect(copyEligible(hostOf({ diskFloorGb: 80 }), 10 * GiB, 11)).toBe(false);
    expect(copyEligible(hostOf({ diskFloorGb: 90 }), 10 * GiB, 0)).toBe(true);
  });
});

describe('copiesFor (host failover §5)', () => {
  const run = (doc: TemplateDoc, host = 'host-b', st = hostOf(), nowS = NOW_S, margin = 10) =>
    copiesFor([doc], host, st, nowS, margin);

  it('assigns a published build to an eligible shared host with no assignment', () => {
    expect(run(docOf({ dist: DIST }))).toEqual({ listed: [], assign: [COPY], notAssigned: [] });
  });

  it('lists an existing assignment again, whatever the disk', () => {
    const doc = docOf({ dist: DIST, copies: { 'host-b': { at: NOW_S - 30 } } });
    expect(run(doc, 'host-b', hostOf({ diskFreeGb: 0 }))).toEqual({
      listed: [COPY],
      assign: [],
      notAssigned: [],
    });
  });

  it('assigns nothing to an ineligible host and says why', () => {
    expect(run(docOf({ dist: DIST }), 'host-b', hostOf({ diskFloorGb: 81 }))).toEqual({
      listed: [],
      assign: [],
      notAssigned: [
        {
          buildId: BUILD,
          line: `copy not assigned: build ${BUILD} to host host-b: 100 GiB free, 10 GiB build, floor 81 + margin 10`,
        },
      ],
    });
  });

  it('gives nothing for a build not yet published, to its builder, or to a host that holds it', () => {
    const none = { listed: [], assign: [], notAssigned: [] };
    expect(run(docOf({}))).toEqual(none);
    expect(run(docOf({ dist: DIST }), 'host-a')).toEqual(none);
    expect(run(docOf({ dist: DIST }), 'host-b', hostOf({}, [BUILD]))).toEqual(none);
  });

  it('never lists an incompatible copy again', () => {
    const failed = { code: 'incompatible' as const, reason: 'cpu', at: NOW_S - 10 * COPY_RETRY_S };
    const doc = docOf({ dist: DIST, copies: { 'host-b': { at: NOW_S - 99_999, failed } } });
    expect(run(doc)).toEqual({ listed: [], assign: [], notAssigned: [] });
  });

  it('lists another failure again only once COPY_RETRY_S has passed', () => {
    const failed = { code: 'hash_mismatch' as const, reason: 'bad', at: NOW_S };
    const doc = docOf({ dist: DIST, copies: { 'host-b': { at: NOW_S - 50, failed } } });
    expect(run(doc, 'host-b', hostOf(), NOW_S + COPY_RETRY_S - 1).listed).toEqual([]);
    expect(run(doc, 'host-b', hostOf(), NOW_S + COPY_RETRY_S).listed).toEqual([COPY]);
  });

  it('doubles the wait per failure in a row, capped at a day (I1)', () => {
    expect(copyRetryS(1)).toBe(600);
    expect(copyRetryS(2)).toBe(1200);
    expect(copyRetryS(8)).toBe(600 * 128);
    expect(copyRetryS(9)).toBe(COPY_RETRY_MAX_S);
    expect(copyRetryS(1000)).toBe(86400);
    const listedAt = (count: number | undefined, nowS: number) => {
      const failed = { code: 'copy_failed' as const, reason: 'exit 5', at: NOW_S, count };
      const doc = docOf({ dist: DIST, copies: { 'host-b': { at: NOW_S - 50, failed } } });
      return run(doc, 'host-b', hostOf(), nowS).listed.length === 1;
    };
    expect(listedAt(undefined, NOW_S + 599)).toBe(false);
    expect(listedAt(undefined, NOW_S + 600)).toBe(true);
    expect(listedAt(2, NOW_S + 1199)).toBe(false);
    expect(listedAt(2, NOW_S + 1200)).toBe(true);
    expect(listedAt(50, NOW_S + 86399)).toBe(false);
    expect(listedAt(50, NOW_S + 86400)).toBe(true);
  });

  it('gives a retired build neither a copy nor an assignment (Review Focus 2)', () => {
    const doc = docOf({ status: 'retired', dist: DIST, copies: { 'host-b': { at: NOW_S } } });
    expect(run(doc)).toEqual({ listed: [], assign: [], notAssigned: [] });
    expect(run(docOf({ status: 'retired', dist: DIST }))).toEqual({
      listed: [],
      assign: [],
      notAssigned: [],
    });
  });

  it('gives a host that is not shared nothing, even with an assignment (Review Focus 4)', () => {
    const doc = docOf({ dist: DIST, copies: { 'host-b': { at: NOW_S } } });
    expect(run(doc, 'host-b', hostOf({ shared: false }))).toEqual({
      listed: [],
      assign: [],
      notAssigned: [],
    });
    expect(run(docOf({ dist: DIST }), 'host-b', hostOf({ shared: false }))).toEqual({
      listed: [],
      assign: [],
      notAssigned: [],
    });
  });
});

describe('copiesToClear: a held copy ends its failures in a row (I1)', () => {
  const failed = (code: 'copy_failed' | 'incompatible') => ({
    code,
    reason: 'r',
    at: NOW_S,
    count: 4,
  });

  it('names a build the host holds whose assignment has a failure other than incompatible', () => {
    const doc = docOf({
      dist: DIST,
      copies: { 'host-b': { at: NOW_S, failed: failed('copy_failed') } },
    });
    expect(copiesToClear([doc], 'host-b', hostOf({}, [BUILD]))).toEqual([
      { template: 't1', buildId: BUILD },
    ]);
  });

  it('names nothing the host does not hold, never failed, or found incompatible', () => {
    const doc = docOf({
      dist: DIST,
      copies: { 'host-b': { at: NOW_S, failed: failed('copy_failed') } },
    });
    expect(copiesToClear([doc], 'host-b', hostOf())).toEqual([]);
    const ok = docOf({ dist: DIST, copies: { 'host-b': { at: NOW_S } } });
    expect(copiesToClear([ok], 'host-b', hostOf({}, [BUILD]))).toEqual([]);
    const bad = docOf({
      dist: DIST,
      copies: { 'host-b': { at: NOW_S, failed: failed('incompatible') } },
    });
    expect(copiesToClear([bad], 'host-b', hostOf({}, [BUILD]))).toEqual([]);
  });
});

describe('copiesFor counts the copies pending on the host (host failover §5)', () => {
  const B = [hash('1'), hash('2'), hash('3')];
  const twelve = (buildId: string, copies?: TemplateBuild['copies']) => ({
    buildId,
    worker: `w${buildId.slice(7, 8)}`,
    dist: { snapshot: `s${buildId.slice(7, 8)}`, sizeBytes: 12 * GiB, at: NOW_S },
    ...(copies ? { copies } : {}),
  });
  const ids = (es: { buildId: string }[]) => es.map((e) => e.buildId);

  it('assigns one of three 12 GiB builds to a host with 50 GiB free, floor 20, margin 10', () => {
    const c = copiesFor(
      [docOf(...B.map((b) => twelve(b)))],
      'host-b',
      hostOf({ diskFreeGb: 50 }),
      NOW_S,
      10,
    );
    // 50 - 12 - 10 = 28 >= 20; with it pending, 50 - 12 - 12 - 10 = 16 < 20.
    expect(ids(c.assign)).toEqual([B[0]]);
    expect(ids(c.notAssigned)).toEqual([B[1], B[2]]);
    expect(c.notAssigned[0]!.line).toBe(
      `copy not assigned: build ${B[1]} to host host-b: 50 GiB free, 12 GiB pending, 12 GiB build, floor 20 + margin 10`,
    );
  });

  it('counts an assignment made on an earlier pass that has not landed yet', () => {
    const doc = docOf(twelve(B[0]!, { 'host-b': { at: NOW_S } }), twelve(B[1]!), twelve(B[2]!));
    const c = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 50 }), NOW_S, 10);
    expect(ids(c.listed)).toEqual([B[0]]);
    expect(c.assign).toEqual([]);
  });

  it('once the first copy lands (held, less free), judges the rest by the rule alone', () => {
    const doc = docOf(twelve(B[0]!, { 'host-b': { at: NOW_S } }), twelve(B[1]!), twelve(B[2]!));
    // 38 - 12 - 10 = 16 < 20: still no room for the second.
    expect(
      copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 38 }, [B[0]!]), NOW_S, 10).assign,
    ).toEqual([]);
    // 44 - 12 - 10 = 22 >= 20: room for one more, not two.
    const c = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 44 }, [B[0]!]), NOW_S, 10);
    expect(ids(c.assign)).toEqual([B[1]]);
    expect(ids(c.notAssigned)).toEqual([B[2]]);
  });

  it('does not count a disk failure waiting out its backoff, nor an incompatible one, as pending', () => {
    for (const code of ['disk', 'incompatible'] as const) {
      const failed = { code, reason: 'r', at: NOW_S };
      const doc = docOf(twelve(B[0]!, { 'host-b': { at: NOW_S, failed } }), twelve(B[1]!));
      const c = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 42 }), NOW_S, 10);
      expect(c.listed).toEqual([]);
      expect(ids(c.assign)).toEqual([B[1]]);
    }
    expect(sizeGbOf(12 * GiB)).toBe(12);
  });

  it('counts a failed copy that its backoff will list again: 60 GiB free, floor 20, margin 10, two 25 GiB builds', () => {
    const big = (buildId: string, copies?: TemplateBuild['copies']) => ({
      ...twelve(buildId, copies),
      dist: { snapshot: `s${buildId.slice(7, 8)}`, sizeBytes: 25 * GiB, at: NOW_S },
    });
    for (const code of ['copy_failed', 'hash_mismatch'] as const) {
      const failed = { code, reason: 'r', at: NOW_S };
      const doc = docOf(big(B[0]!, { 'host-b': { at: NOW_S - 9, failed } }), big(B[1]!));
      // X waits out its backoff, so it is not listed, but it will be: 60 - 25 - 25 - 10 = 0 < 20.
      const c = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 60 }), NOW_S, 10);
      expect(c.listed).toEqual([]);
      expect(c.assign).toEqual([]);
      expect(ids(c.notAssigned)).toEqual([B[1]]);
      expect(c.notAssigned[0]!.line).toContain('25 GiB pending');
      // Past its backoff it is listed again, still alone.
      const later = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 60 }), NOW_S + 600, 10);
      expect(ids(later.listed)).toEqual([B[0]]);
      expect(later.assign).toEqual([]);
    }
  });

  it('counts no refused copy, nor a failure in place: 100 GiB free, floor 20, margin 10, three refused 25 GiB builds', () => {
    const big = (buildId: string, copies?: TemplateBuild['copies']) => ({
      ...twelve(buildId, copies),
      dist: { snapshot: `s${buildId.slice(7, 8)}`, sizeBytes: 25 * GiB, at: NOW_S },
    });
    for (const nowS of [NOW_S, NOW_S + 86400]) {
      // Refused (this host's bounds, a name taken, ...) before any bytes move, again at each
      // retry: counted, they would leave 100 - 75 - 25 - 10 < 20 for the build that fits, for good.
      const refused = { code: 'refused' as const, reason: 'bounds', at: NOW_S, count: 3 };
      const doc = docOf(
        big(B[0]!, { 'host-b': { at: NOW_S - 9, failed: refused } }),
        big(B[1]!, { 'host-b': { at: NOW_S - 9, failed: refused } }),
        big(B[2]!, { 'host-b': { at: NOW_S - 9, failed: refused } }),
        big(hash('4')),
      );
      const c = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 100 }), nowS, 10);
      expect(ids(c.assign)).toEqual([hash('4')]);
      expect(c.notAssigned).toEqual([]);
    }
    // A copy_failed or hash_mismatch in place copies nothing at its retry: not pending either.
    for (const code of ['copy_failed', 'hash_mismatch'] as const) {
      const failed = { code, reason: 'r', at: NOW_S, inPlace: true as const };
      const doc = docOf(big(B[0]!, { 'host-b': { at: NOW_S - 9, failed } }), big(B[1]!));
      const c = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 60 }), NOW_S, 10);
      expect(ids(c.assign)).toEqual([B[1]]);
    }
  });

  it('lists a disk failure past its backoff again only while the host has room for it, then counts it', () => {
    const failed = { code: 'disk' as const, reason: 'full', at: NOW_S - 600 };
    const doc = docOf(twelve(B[0]!, { 'host-b': { at: NOW_S - 700, failed } }), twelve(B[1]!));
    // 41 - 12 - 10 = 19 < 20: no room, so not listed again (and not pending: B[1] is judged alone).
    const tight = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 41 }), NOW_S, 10);
    expect(tight.listed).toEqual([]);
    expect(ids(tight.notAssigned)).toEqual([B[1]]);
    expect(tight.notAssigned[0]!.line).not.toContain('pending');
    // 50 - 12 - 10 = 28 >= 20: listed again, and pending: 50 - 12 - 12 - 10 = 16 < 20 for B[1].
    const room = copiesFor([doc], 'host-b', hostOf({ diskFreeGb: 50 }), NOW_S, 10);
    expect(ids(room.listed)).toEqual([B[0]]);
    expect(room.assign).toEqual([]);
    expect(room.notAssigned[0]!.line).toContain('12 GiB pending');
  });
});

describe('unpublishFor (host failover §5)', () => {
  const retired = { status: 'retired' as const, dist: DIST };

  it('lists a retired build with a dist copy that no host holds, to its builder', () => {
    expect(unpublishFor([docOf(retired)], 'host-a', [{}, {}])).toEqual([
      { buildId: BUILD, snapshot: 'snap-1' },
    ]);
    expect(unpublishFor([docOf(retired)], 'host-b', [{}])).toEqual([]);
  });

  it('waits while any host, a stale one included, still holds it', () => {
    expect(unpublishFor([docOf(retired)], 'host-a', [{}, { [BUILD]: 't1' }])).toEqual([]);
  });

  it('waits while a build with the same build id is registered (a rebuild)', () => {
    expect(unpublishFor([docOf(retired, {})], 'host-a', [{}])).toEqual([]);
  });

  it('waits while an assigned host may be copying it, a retry of a failed copy included', () => {
    const copies = { 'host-b': { at: NOW_S } };
    const failed = {
      'host-b': { at: NOW_S, failed: { code: 'disk' as const, reason: 'r', at: NOW_S } },
    };
    const copying = (h: string, id: string) => h === 'host-b' && id === BUILD;
    expect(unpublishFor([docOf({ ...retired, copies })], 'host-a', [{}], copying)).toEqual([]);
    expect(unpublishFor([docOf({ ...retired, copies: failed })], 'host-a', [{}], copying)).toEqual(
      [],
    );
    expect(unpublishFor([docOf({ ...retired, copies })], 'host-a', [{}], () => false)).toHaveLength(
      1,
    );
    // Only an assigned host's copy counts: no other host copies a build.
    expect(unpublishFor([docOf(retired)], 'host-a', [{}], copying)).toHaveLength(1);
  });

  it('waits for no host whose assignment ended incompatible: it is never listed the copy again', () => {
    const copies = {
      'host-b': { at: NOW_S, failed: { code: 'incompatible' as const, reason: 'r', at: NOW_S } },
    };
    const copying = (h: string) => h === 'host-b';
    expect(unpublishFor([docOf({ ...retired, copies })], 'host-a', [{}], copying)).toEqual([
      { buildId: BUILD, snapshot: 'snap-1' },
    ]);
  });

  it('lists no registered build and no build without a dist copy', () => {
    expect(unpublishFor([docOf({ dist: DIST })], 'host-a', [{}])).toEqual([]);
    expect(unpublishFor([docOf({ status: 'retired' })], 'host-a', [{}])).toEqual([]);
  });
});

describe('the wanted answer: publish, copy and unpublish (host failover §5)', () => {
  const asHost = (host: string, body: Record<string, unknown> = {}) =>
    ({ ...ctx({ params: { host }, body }), host }) as ReturnType<typeof ctx>;
  const inventory = (
    d: TestDeps,
    host: string,
    holds: string[],
    limits: Record<string, unknown> = {},
    copying?: unknown,
  ) =>
    HANDLERS.hostInventory!(
      asHost(host, {
        holds: holds.map((manifestHash) => ({ manifestHash, template: 't1' })),
        limits: { activeLimit: 4, shared: true, diskFreeGb: 100, diskFloorGb: 20, ...limits },
        ...(copying === undefined ? {} : { copying }),
      }),
      d,
    );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Body = Record<string, any>;
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;

  it('lists publish to the builder, and none of the three keys when all are empty', async () => {
    const { d, cat } = setup();
    await seed(cat);
    await inventory(d, 'host-a', [BUILD]);
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-a')).publish).toEqual([
      { template: 't1', buildId: BUILD, worker: 't1_b1' },
    ]);
    const b = await wanted(d, 'host-b');
    expect(b).not.toHaveProperty('publish');
    expect(b).not.toHaveProperty('copy');
    expect(b).not.toHaveProperty('unpublish');
  });

  it('assigns the copy on the first pass after publish, records it, and lists it again', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', []);
    const entry = {
      template: 't1',
      buildId: BUILD,
      worker: 't1_b1',
      snapshot: 'snap-1',
      sizeBytes: GiB,
    };
    expect((await wanted(d, 'host-b')).copy).toEqual([entry]);
    expect((await stored(cat)).copies).toEqual({ 'host-b': { at: NOW_S } });
    advance(30);
    expect((await wanted(d, 'host-b')).copy).toEqual([entry]);
    // Written once: the assignment keeps its first time.
    expect((await stored(cat)).copies).toEqual({ 'host-b': { at: NOW_S } });
  });

  it('makes the assignment under the activation lock, only if still absent', async () => {
    const { d, cat } = setup();
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', []);
    const lock = activationLock(cat);
    const watched = lockOn('activation', lock);
    let release: (() => void) | undefined;
    const held = lock.run('activation', () => new Promise<void>((r) => (release = r)));
    await until(() => release !== undefined);
    const w = wanted(d, 'host-b');
    await until(() => watched.held() === 1);
    // Another pass assigned it, and the copy failed, while this one waited for the lock.
    const failed = { code: 'copy_failed' as const, reason: 'io', at: NOW_S };
    await cat.update('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({ ...b, copies: { 'host-b': { at: NOW_S - 7, failed } } })),
    }));
    release!();
    await held;
    expect((await w).copy).toBeUndefined();
    expect((await stored(cat)).copies).toEqual({ 'host-b': { at: NOW_S - 7, failed } });
  });

  it.each([
    ['disk', 'is not listed', undefined],
    ['copy_failed', 'is listed', 1],
  ] as const)(
    'under the lock, an assignment another pass wrote with a %s failure past its backoff %s (its room waits for the next pass)',
    async (code, _what, listed) => {
      const { d, cat } = setup();
      await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
      await inventory(d, 'host-b', []);
      const lock = activationLock(cat);
      const watched = lockOn('activation', lock);
      let release: (() => void) | undefined;
      const held = lock.run('activation', () => new Promise<void>((r) => (release = r)));
      await until(() => release !== undefined);
      const w = wanted(d, 'host-b');
      await until(() => watched.held() === 1);
      // Written while this pass waited for the lock: its room is judged by the next pass, not here.
      const failed = { code, reason: 'r', at: NOW_S - COPY_RETRY_S, count: 1 };
      await cat.update('t1', async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((b) => ({
          ...b,
          copies: { 'host-b': { at: NOW_S - COPY_RETRY_S - 7, failed } },
        })),
      }));
      release!();
      await held;
      expect((await w).copy?.length).toBe(listed);
    },
  );

  it('logs and assigns nothing when the host has no room, and assigns once it has', async () => {
    const { d, cat } = setup();
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', [], { diskFreeGb: 30 });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await wanted(d, 'host-b')).copy).toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        `copy not assigned: build ${BUILD} to host host-b: 30 GiB free, 1 GiB build, floor 20 + margin 10`,
      );
    } finally {
      log.mockRestore();
    }
    expect((await stored(cat)).copies).toBeUndefined();
    await inventory(d, 'host-b', [], { diskFreeGb: 31 });
    expect((await wanted(d, 'host-b')).copy).toHaveLength(1);
  });

  it('clears the failures of a copy the host comes to hold, under the lock, once (I1)', async () => {
    const { d, cat, advance } = setup();
    const failed = { code: 'copy_failed' as const, reason: 'exit 5', at: NOW_S - 9, count: 6 };
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 99, failed } },
    });
    await inventory(d, 'host-b', [BUILD]);
    const b = await wanted(d, 'host-b');
    expect(b).not.toHaveProperty('copy');
    expect((await stored(cat)).copies).toEqual({ 'host-b': { at: NOW_S - 99 } });
    // Removed from the host later: listed again at once, and a new failure counts from one.
    advance(30);
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-b')).copy).toHaveLength(1);
    await HANDLERS.hostDistributionReport!(
      asHost('host-b', { event: 'copy_failed', buildId: BUILD, code: 'disk', reason: 'full' }),
      d,
    );
    expect((await stored(cat)).copies!['host-b']!.failed!.count).toBe(1);
  });

  it('keeps an incompatible failure on a copy the host holds', async () => {
    const { d, cat } = setup();
    const failed = { code: 'incompatible' as const, reason: 'cpu', at: NOW_S - 9, count: 2 };
    await seed(cat, {
      dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      copies: { 'host-b': { at: NOW_S - 99, failed } },
    });
    await inventory(d, 'host-b', [BUILD]);
    await wanted(d, 'host-b');
    expect((await stored(cat)).copies).toEqual({ 'host-b': { at: NOW_S - 99, failed } });
  });

  it('reads SH_COPY_DISK_MARGIN_GB from the config', async () => {
    const { d, cat } = setup();
    d.config.copyDiskMarginGb = 0;
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', [], { diskFreeGb: 21 });
    expect((await wanted(d, 'host-b')).copy).toHaveLength(1);
  });

  it('assigns nothing to a host whose inventory is stale', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', []);
    advance(HOST_STALE_S + 1);
    expect((await wanted(d, 'host-b')).copy).toBeUndefined();
    expect((await stored(cat)).copies).toBeUndefined();
  });

  it('keeps the assignments of a host that lost SBX_SHARED, and lists it no copy (Review Focus 4)', async () => {
    const { d, cat } = setup();
    const copies = { 'host-b': { at: NOW_S - 5 } };
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S }, copies });
    await inventory(d, 'host-b', [], { shared: false });
    expect((await wanted(d, 'host-b')).copy).toBeUndefined();
    expect((await stored(cat)).copies).toEqual(copies);
  });

  it('lists no copy of a build retired since it was assigned (Review Focus 2)', async () => {
    const { d, cat } = setup();
    await seed(cat, {
      status: 'retired',
      dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      copies: { 'host-b': { at: NOW_S } },
    });
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-b')).copy).toBeUndefined();
  });

  it('lists unpublish to the builder only once no host, a stale one included, holds the build', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, { status: 'retired', dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', [BUILD]);
    advance(HOST_STALE_S + 1);
    await inventory(d, 'host-a', []);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('unpublish');
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-a')).unpublish).toEqual([{ buildId: BUILD, snapshot: 'snap-1' }]);
  });

  it('logs an unchanged refusal once, a changed one again, and the same one again after an hour', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-b', [], { diskFreeGb: 30 });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lines = () =>
      log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('copy not assigned'));
    try {
      await wanted(d, 'host-b');
      await wanted(d, 'host-b');
      expect(lines()).toHaveLength(1);
      await inventory(d, 'host-b', [], { diskFreeGb: 29 });
      await wanted(d, 'host-b');
      await wanted(d, 'host-b');
      expect(lines()).toHaveLength(2);
      expect(lines()[1]).toContain('29 GiB free');
      advance(COPY_REFUSAL_LOG_S - 1);
      await inventory(d, 'host-b', [], { diskFreeGb: 29 });
      await wanted(d, 'host-b');
      expect(lines()).toHaveLength(2);
      advance(1);
      await inventory(d, 'host-b', [], { diskFreeGb: 29 });
      await wanted(d, 'host-b');
      expect(lines()).toHaveLength(3);
    } finally {
      log.mockRestore();
    }
  });

  it('waits to unpublish while the assigned host reports the copy in progress, however recent its inventory', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, { dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S } });
    await inventory(d, 'host-a', []);
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-b')).copy).toHaveLength(1);
    // Retired while host-b copies it; host-b's inventories keep coming (another unit), newer than
    // the last listing, and each lists the copy in progress.
    await cat.update('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({ ...b, status: 'retired' as const })),
    }));
    advance(60);
    await inventory(d, 'host-b', [], {}, [BUILD]);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('unpublish');
    advance(60);
    await inventory(d, 'host-b', [], {}, [BUILD]);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('unpublish');
    // The copy ended (failed, or held and then removed): the next inventory omits it.
    advance(60);
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-a')).unpublish).toEqual([{ buildId: BUILD, snapshot: 'snap-1' }]);
  });

  it('keeps only valid build ids from the inventory`s copying, and none when it is not a list', async () => {
    const { d } = setup();
    await inventory(d, 'host-b', [], {}, [
      'sha256:zz',
      7,
      BUILD,
      'imported:abcdefabcdef',
      BUILD,
      null,
    ]);
    expect(d.hosts!.get('host-b')!.copying).toEqual([BUILD]);
    await inventory(d, 'host-b', [], {}, BUILD);
    expect(d.hosts!.get('host-b')!.copying).toEqual([]);
    await inventory(d, 'host-b', []);
    expect(d.hosts!.get('host-b')!.copying).toEqual([]);
  });

  it('waits to unpublish for an assigned host that has not reported since a restart', async () => {
    const { d, cat } = setup();
    await seed(cat, {
      status: 'retired',
      dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      copies: { 'host-b': { at: NOW_S } },
    });
    await inventory(d, 'host-a', []);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('unpublish');
    await inventory(d, 'host-b', []);
    expect((await wanted(d, 'host-a')).unpublish).toHaveLength(1);
  });

  it('waits for an unseen assigned host only HOST_STALE_S after the start (a host gone or renamed)', async () => {
    const { d, cat, advance } = setup();
    d.hosts = new HostRegistry([], NOW_S);
    await seed(cat, {
      status: 'retired',
      dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      copies: { 'host-gone': { at: NOW_S - 86400 } },
    });
    advance(HOST_STALE_S - 1);
    await inventory(d, 'host-a', []);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('unpublish');
    advance(1);
    await inventory(d, 'host-a', []);
    expect((await wanted(d, 'host-a')).unpublish).toEqual([{ buildId: BUILD, snapshot: 'snap-1' }]);
  });

  it('waits for a copy a host reported in progress only while that inventory is at most HOST_STALE_S old', async () => {
    const { d, cat, advance } = setup();
    await seed(cat, {
      status: 'retired',
      dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      copies: { 'host-b': { at: NOW_S } },
    });
    await inventory(d, 'host-b', [], {}, [BUILD]);
    advance(HOST_STALE_S);
    await inventory(d, 'host-a', []);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('unpublish');
    // host-b went silent mid-copy: past HOST_STALE_S it no longer holds the dist copy.
    advance(1);
    await inventory(d, 'host-a', []);
    expect((await wanted(d, 'host-a')).unpublish).toEqual([{ buildId: BUILD, snapshot: 'snap-1' }]);
  });

  it('changes the wanted version when a copy is listed', async () => {
    const { d, cat } = setup();
    await seed(cat);
    await inventory(d, 'host-b', []);
    const before = wantedVersion(await wanted(d, 'host-b'));
    await cat.update('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({
        ...b,
        dist: { snapshot: 'snap-1', sizeBytes: GiB, at: NOW_S },
      })),
    }));
    expect(wantedVersion(await wanted(d, 'host-b'))).not.toBe(before);
  });
});
