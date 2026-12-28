import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { MemoryBuildOwners } from '../src/build-owner.js';
import { CpError } from '../src/errors.js';
import { drainDecisions, HOST_SILENT_S, hostLives, targetOf } from '../src/failover.js';
import { HANDLERS } from '../src/handlers.js';
import type { FenceReport, HostRecord } from '../src/host-fence.js';
import { HostRegistry, workerIdOf } from '../src/host-handlers.js';
import { matchRoute } from '../src/routes.js';
import { ProvenanceStore } from '../src/provenance.js';
import {
  FileTemplateCatalog,
  TEMPLATE_DOC_SCHEMA,
  type TemplateDoc,
} from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { admin, alice, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// Clearing a host's sticky `incompatible` copy assignment (issue #1454, host failover plan 5
// Task 10, ruling 4): DELETE /v1/templates/{id}/builds/{build}/copies/{host}/failure.

const NOW_S = NOW_MS / 1000;
const VERIFIER = resolve(__dirname, '../../../deploy/sbx/template-onboarding/verify-provenance.py');
const havePython = spawnSync('python3', ['--version']).status === 0;
const B = `sha256:${'a'.repeat(64)}`;
const HANDLE = `b-${'1'.repeat(26)}`;
const WORKER = workerIdOf('t1', HANDLE);
const SNAP = 't1-111111111111';
const SIZE = 2 ** 30;
const ENTRY = { template: 't1', buildId: B, worker: WORKER, snapshot: SNAP, sizeBytes: SIZE };
const PROBE = 'microvm-worker -probe-restore exited 3: another instance type';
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
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Template t1: one registered build, built and published by host-1. */
const t1 = (): TemplateDoc => ({
  schema: TEMPLATE_DOC_SCHEMA,
  id: 't1',
  owner: 'github:1234',
  visibility: 'private',
  description: '',
  tags: { default: B },
  createdAt: NOW_S,
  builds: [
    {
      handle: HANDLE,
      buildId: B,
      status: 'registered',
      profile: 'default',
      worker: WORKER,
      spec: { tools: [] },
      createdAt: NOW_S,
      claim: { host: 'host-1', at: NOW_S },
      dist: { snapshot: SNAP, sizeBytes: SIZE, at: NOW_S },
    },
  ],
});

const asHost = (host: string, body: unknown = {}) =>
  ({ ...ctx({ params: { host }, body }), host }) as ReturnType<typeof ctx> & { host: string };

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'cp-copy-clear-'));
  const clock = { ms: NOW_MS };
  const provenance = new ProvenanceStore({ dir, now: () => clock.ms });
  const templates = new FileTemplateCatalog({ dir, declared: [], provenance });
  await templates.update('t1', async () => t1());
  const owners = new MemoryBuildOwners();
  const d: TestDeps = makeDeps({
    templates,
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts: new HostRegistry(),
    buildOwners: owners,
    now: () => clock.ms,
    config: {
      routeProfile: 'sandbox',
      failover: true,
      workerTokens: true,
      templateHosts: ['host-1', 'host-2'].map((id) => ({ id, token: 'e'.repeat(64) })),
    },
  });
  // host-1 owns B, attached once through a relay of this release (relayCurrent).
  await owners.ensure(B, 'host-1');
  await owners.live(B, 'host-1', 0, NOW_MS - 3_600_000);
  await owners.clearLive(B, 'host-1', 0);
  return { d, clock, provenance, owners, dir, templates };
}

/** A shared host's inventory: the builds it holds. */
const inventory = (d: TestDeps, host: string, holds: string[]) =>
  HANDLERS.hostInventory!(
    asHost(host, {
      holds: holds.map((manifestHash) => ({ manifestHash, template: 't1' })),
      limits: {
        activeLimit: 4,
        idleLimitSeconds: 3600,
        shared: true,
        drain: true,
        diskFreeGb: 200,
        diskFloorGb: 20,
      },
      sharedRoot: { state: 'ok', since: NOW_S - 3600 },
    }),
    d,
  );
const wanted = async (d: TestDeps, host: string) =>
  (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;
const copyFailed = (d: TestDeps, host: string, code = 'incompatible', reason = PROBE) =>
  HANDLERS.hostDistributionReport!(
    asHost(host, { event: 'copy_failed', buildId: B, code, reason }),
    d,
  );
const clear = (
  d: TestDeps,
  o: { principal?: typeof admin; id?: string; build?: string; host?: string } = {},
) =>
  HANDLERS.clearCopyFailure!(
    ctx({
      principal: o.principal ?? admin,
      params: { id: o.id ?? 't1', build: o.build ?? HANDLE, host: o.host ?? 'host-2' },
    }),
    d,
  );
async function refusal(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof CpError) return { code: e.code, ...(e.extra ?? {}) };
    throw e;
  }
  throw new Error('expected a refusal');
}
const build = async (d: TestDeps) => (await d.templates!.get('t1'))!.builds[0]!;
const copyRecords = async (p: ProvenanceStore) =>
  (await p.chain('template/t1')).filter((r) => r.kind === 'copy');

/** The hosts' fence records, each shared with a block and its root ok, as of `nowS`. */
const records = (nowS: number) =>
  new Map<string, HostRecord>(
    ['host-1', 'host-2'].map((h) => [
      h,
      { at: nowS, shared: true, fence: FENCE, sharedRoot: { state: 'ok', since: NOW_S - 3600 } },
    ]),
  );
/** The crash path's target for B off host-1 now (targetOf, as orphanPlan calls it). */
const crashTarget = async (d: TestDeps) =>
  targetOf(
    B,
    'host-1',
    (await d.templates!.list())!,
    hostLives(d),
    records(Math.floor(d.now() / 1000)),
    d.now(),
    HOST_SILENT_S,
    new Set(),
  );
/** A drain of host-1's decision for B (drainDecisions, as the wanted answer and the sweep make it). */
const drainOf = async (d: TestDeps, owners: MemoryBuildOwners) =>
  drainDecisions({
    host: 'host-1',
    drain: { graceSeconds: 60, by: 'github:1', since: Math.floor(d.now() / 1000) },
    owners: (await owners.all()).owners,
    hosts: { records: records(Math.floor(d.now() / 1000)), malformed: [] },
    docs: (await d.templates!.list())!,
    live: hostLives(d),
    draining: new Set(['host-1']),
    nowMs: d.now(),
    silentS: HOST_SILENT_S,
    failover: true,
    workerTokens: true,
    drainCapable: true,
    drainFailed: {},
  }).map((x) => (x.kind === 'release' ? { kind: x.kind, to: x.to } : x));

/** host-2 was assigned B's copy, and its probe restore failed `incompatible`. */
async function incompatible() {
  const w = await setup();
  await inventory(w.d, 'host-1', [B]);
  await inventory(w.d, 'host-2', []);
  expect((await wanted(w.d, 'host-2')).copy).toEqual([ENTRY]);
  await copyFailed(w.d, 'host-2');
  expect(await wanted(w.d, 'host-2')).not.toHaveProperty('copy');
  expect((await build(w.d)).copies!['host-2']!.failed).toMatchObject({ code: 'incompatible' });
  return w;
}

describe('an admin clears a sticky incompatible copy (#1454)', () => {
  let errors: MockInstance<typeof console.error>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  it('the route: DELETE …/copies/{host}/failure, admin auth (the installer bearer too)', () => {
    const m = matchRoute(
      'DELETE',
      `/v1/templates/t1/builds/${HANDLE}/copies/host-2/failure`,
      'sandbox',
    );
    expect(m?.route).toMatchObject({ operationId: 'clearCopyFailure', auth: 'admin' });
    expect(m?.params).toEqual({ id: 't1', build: HANDLE, host: 'host-2' });
  });

  it('the copy is assigned again at the next wanted pass; audited, and recorded on the template’s stream', async () => {
    const { d, clock, provenance } = await incompatible();
    clock.ms += 10_000;
    const r = await clear(d);
    expect(r.status).toBe(200);
    const [rec] = await copyRecords(provenance);
    expect(r.body).toEqual({
      templateId: 't1',
      buildId: B,
      host: 'host-2',
      cleared: { code: 'incompatible', reason: PROBE, at: NOW_S },
      record: (await provenance.head('template/t1'))!.head,
    });
    expect(rec).toMatchObject({
      subject: admin.sub,
      body: {
        build: HANDLE,
        buildId: B,
        host: 'host-2',
        cleared: { code: 'incompatible', reason: PROBE, at: NOW_S, count: 1 },
      },
    });
    expect([...d.streams.values()].flat().filter((e) => e.decision === 'copy_cleared')).toEqual([
      expect.objectContaining({ subject: admin.sub, templateId: 't1', buildId: B, host: 'host-2' }),
    ]);
    // The assignment is gone, so the next pass assigns it again (the disk rule judged afresh) and
    // lists it: the next probe decides again.
    expect((await build(d)).copies).toEqual({});
    expect((await wanted(d, 'host-2')).copy).toEqual([ENTRY]);
    expect((await build(d)).copies).toEqual({ 'host-2': { at: NOW_S + 10 } });
    // A probe that fails incompatible again is sticky again.
    await copyFailed(d, 'host-2');
    expect(await wanted(d, 'host-2')).not.toHaveProperty('copy');
  });

  it('the crash path’s target: only once a fresh probe lands the copy, never at the clear', async () => {
    const { d } = await incompatible();
    expect(await crashTarget(d)).toEqual({ stuck: 'no_failover_target' });
    await clear(d);
    expect(await crashTarget(d)).toEqual({ stuck: 'no_failover_target' });
    // Assigned and listed again: still none while the copy is in progress.
    expect((await wanted(d, 'host-2')).copy).toEqual([ENTRY]);
    expect(await crashTarget(d)).toEqual({ stuck: 'no_failover_target' });
    // The probe passed and the record written: the inventory lists it, and host-2 is a target.
    await inventory(d, 'host-2', [B]);
    expect(await crashTarget(d)).toEqual({ to: 'host-2' });
  });

  it('the drain’s target: the same rule', async () => {
    const { d, owners } = await incompatible();
    expect(await drainOf(d, owners)).toEqual([
      { kind: 'hold', buildId: B, reason: 'no_failover_target' },
    ]);
    await clear(d);
    expect(await drainOf(d, owners)).toEqual([
      { kind: 'hold', buildId: B, reason: 'no_failover_target' },
    ]);
    expect((await wanted(d, 'host-2')).copy).toEqual([ENTRY]);
    expect(await drainOf(d, owners)).toEqual([
      { kind: 'hold', buildId: B, reason: 'no_failover_target' },
    ]);
    await inventory(d, 'host-2', [B]);
    expect(await drainOf(d, owners)).toEqual([{ kind: 'release', to: 'host-2' }]);
  });

  it('a host listing the build with no assignment after the clear is no target and is assigned nothing: no copy it did not probe', async () => {
    const { d } = await incompatible();
    await clear(d);
    // Before any wanted pass assigns the copy again, host-2's inventory lists the build.
    await inventory(d, 'host-2', [B]);
    expect(await crashTarget(d)).toEqual({ stuck: 'no_failover_target' });
    expect(await wanted(d, 'host-2')).not.toHaveProperty('copy');
    expect((await build(d)).copies).toEqual({});
  });

  it('a non-admin is refused 403, and nothing changes', async () => {
    const { d, provenance } = await incompatible();
    expect(await refusal(() => clear(d, { principal: alice }))).toEqual({ code: 'forbidden' });
    expect((await build(d)).copies!['host-2']!.failed).toMatchObject({ code: 'incompatible' });
    expect(await copyRecords(provenance)).toEqual([]);
  });

  it('refuses an unknown template or build 404, an unknown host 404 unknown_host, a bad host id 400', async () => {
    const { d } = await incompatible();
    expect(await refusal(() => clear(d, { id: 't9' }))).toEqual({ code: 'template_not_found' });
    expect(await refusal(() => clear(d, { build: `b-${'9'.repeat(26)}` }))).toEqual({
      code: 'unknown_build',
    });
    expect(await refusal(() => clear(d, { host: 'host-9' }))).toEqual({
      code: 'not_found',
      reason: 'unknown_host',
    });
    expect(await refusal(() => clear(d, { host: 'Host_2' }))).toEqual({
      code: 'invalid_request',
    });
  });

  it('refuses 409 a host not marked incompatible: the builder, another failure, or one cleared already', async () => {
    const { d, provenance } = await incompatible();
    const no = { code: 'copy_refused', reason: 'not_incompatible' };
    expect(await refusal(() => clear(d, { host: 'host-1' }))).toEqual(no);
    expect((await clear(d, { build: B })).status).toBe(200);
    expect(await refusal(() => clear(d))).toEqual(no);
    expect((await wanted(d, 'host-2')).copy).toEqual([ENTRY]);
    expect(await refusal(() => clear(d))).toEqual(no);
    await copyFailed(d, 'host-2', 'copy_failed', 'rsync: connection reset');
    expect(await refusal(() => clear(d))).toEqual(no);
    expect(await copyRecords(provenance)).toHaveLength(1);
  });

  it('refuses 409 a retired build', async () => {
    const { d, provenance } = await incompatible();
    await d.templates!.update!('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({ ...b, status: 'retired' as const })),
    }));
    expect(await refusal(() => clear(d))).toEqual({
      code: 'copy_refused',
      reason: 'build_retired',
    });
    expect((await build(d)).copies!['host-2']!.failed).toMatchObject({ code: 'incompatible' });
    expect(await copyRecords(provenance)).toEqual([]);
  });

  it.skipIf(!havePython)(
    'the store verifies offline with verify-provenance.py after a clear (the `copy` kind)',
    async () => {
      const { d, dir, provenance } = await incompatible();
      await clear(d);
      expect(await copyRecords(provenance)).toHaveLength(1);
      const r = spawnSync('python3', [VERIFIER, '--store', dir], { encoding: 'utf8' });
      expect(`${r.stdout}${r.stderr}`).toContain('ok template/t1');
      expect(r.status).toBe(0);
    },
  );

  it('refuses 409 a rejected build too (build_retired)', async () => {
    const { d } = await incompatible();
    await d.templates!.update!('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({ ...b, status: 'rejected' as const })),
    }));
    expect(await refusal(() => clear(d))).toEqual({
      code: 'copy_refused',
      reason: 'build_retired',
    });
  });

  it('judges again under the lock: a build retired after the first read is refused, nothing written', async () => {
    const { d, provenance, templates } = await incompatible();
    const update = templates.update.bind(templates);
    // The retire lands between the route's first read and its write.
    vi.spyOn(templates, 'update').mockImplementationOnce(async (id, mutate) => {
      await update(id, async (cur) => ({
        ...cur!,
        builds: cur!.builds.map((b) => ({ ...b, status: 'retired' as const })),
      }));
      return update(id, mutate);
    });
    expect(await refusal(() => clear(d))).toEqual({
      code: 'copy_refused',
      reason: 'build_retired',
    });
    expect((await build(d)).copies!['host-2']!.failed).toMatchObject({ code: 'incompatible' });
    expect(await copyRecords(provenance)).toEqual([]);
  });

  it('refuses 409 a host whose inventory lists the build: a cleared mark would get it no fresh probe', async () => {
    const { d, provenance } = await incompatible();
    await inventory(d, 'host-2', [B]);
    expect(await refusal(() => clear(d))).toEqual({ code: 'copy_refused', reason: 'held' });
    expect((await build(d)).copies!['host-2']!.failed).toMatchObject({ code: 'incompatible' });
    expect(await copyRecords(provenance)).toEqual([]);
  });
});
