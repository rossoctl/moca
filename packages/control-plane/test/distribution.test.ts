import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from '@moca/test-utils';
import { describe, expect, it } from 'vitest';
import { activationLock } from '../src/activation-lock.js';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry } from '../src/host-handlers.js';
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
        failed: { code: 'incompatible', reason: 'instance type m8i != m7i', at: NOW_S },
      },
    });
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
