// A declared worker's migration to a store build (host failover §10 item 6, plan 5 D8, D10): the
// admin's start and its refusals; the `503 host_unavailable` with `migrating` the mint, the create
// and the activation answer for the old worker's sandboxes, from memory alone and whatever
// SH_FAILOVER says; the host's wanted `migrate` entry; the agent's reports; the records rewritten
// only after every key moved, and only while they name the old worker; the resume at start; the
// undo, which moves back exactly the keys the migration moved. Per-host default templates (such as
// `default-w2`) fold into `default` (ruling 2).
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MemoryBuildOwners } from '../src/build-owner.js';
import { FailoverMemory, HOST_SILENT_S } from '../src/failover.js';
import { HostLimitsStore } from '../src/host-limits.js';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry, wantedVersion, workerIdOf } from '../src/host-handlers.js';
import { MOVED_MARKS_CAPABILITY, resumeMigrations } from '../src/migration-handlers.js';
import { templateUseLock } from '../src/sandbox-handlers.js';
import {
  MIGRATE_CLOSE_S,
  MigrationStore,
  sessionMigrationRefusal,
  type Migration,
} from '../src/migrations.js';
import { ProvenanceStore } from '../src/provenance.js';
import { affinityKey, buildSessionsKey, sessionKey, type CpRedisLike } from '../src/ownership.js';
import type { SandboxRecord } from '../src/sandbox-store.js';
import { FileTemplateCatalog, importedBuildId } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, type Policy } from '../src/template-policy.js';
import { WantedWake } from '../src/wanted-wake.js';
import { exchangeCredential } from '../src/exchange.js';
import { exchangeTurnCredential } from '../src/turn-exchange.js';
import type { TurnRecord } from '../src/turn-record.js';
import {
  admin,
  alice,
  ctx,
  makeDeps,
  NOW_MS,
  seedCredential,
  type TestDeps,
} from './helpers/deps.js';

const hash = (c: string) => `sha256:${c.repeat(64)}`;
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const SAMPLE = JSON.parse(readFileSync(join(EX, 'default.json'), 'utf8')) as Body;
const { id: _id, image: IMAGE, schema: _s, ...SPEC } = SAMPLE as Body & { image: string };
const DIGEST = (IMAGE as string).slice((IMAGE as string).indexOf('@') + 1);
const HOSTS = ['host-a', 'host-b'];
const POLICY: Policy = {
  ...DEFAULT_POLICY,
  quota: { ...DEFAULT_POLICY.quota, memoryMib: 1_048_576 },
};
const NOW_S = NOW_MS / 1000;
/** The declared workers: `default` on host-a, `default-w2` (its second host's) on host-b. */
const OLD = 'sbx_default';
const OLD2 = 'sbx_default_w2';
const H0 = hash('1');
const H1 = hash('2');
/** Replica 0's and replica 1's workers, in a world()'s options. */
const W0 = '<w0>';
const W1 = '<w1>';

let seq = 0;
let queued: string[] = [];
const nextId = () => queued.shift() ?? `${(++seq).toString(16).padStart(12, '0')}${'0'.repeat(20)}`;

const asHost = (host: string, params: Record<string, string> = {}, body: unknown = {}) =>
  ({ ...ctx({ params: { host, ...params }, body }), host }) as ReturnType<typeof ctx> & {
    host: string;
  };

interface HostOpts {
  migrate?: boolean;
  shared?: boolean;
  running?: string[];
  holds?: string[];
}

const records = (handle: string, h: string) => ({
  templateRecord: JSON.stringify({
    schema: 'moca-sbx-template/1',
    id: 'default',
    worker: workerIdOf('default', handle),
    snapshot: `default-${handle.slice(2, 14)}`,
    image: IMAGE,
    guest_ram_mb: SPEC.guest_ram_mb,
    vcpus: SPEC.vcpus,
    manifest_hash: h,
  }),
  manifest: JSON.stringify({
    hash_version: 2,
    hash: h,
    guest_ram_mb: SPEC.guest_ram_mb,
    vcpus: SPEC.vcpus,
    source_image_digest: DIGEST,
  }),
});

/**
 * The deployment before its migration: `default` (worker sbx_default, on host-a) and
 * `default-w2` (sbx_default_w2, on host-b) declared, as a deployment that declared its default once
 * per host; the default's replica set of two built, replica 0 owned by host-a, replica 1 by host-b,
 * each attached once through a relay of this release (relayCurrent), staged (the default tag still
 * on the imported build). Both hosts shared, with agents that migrate. Failover OFF: a migration
 * needs worker tokens, not failover.
 */
async function world(
  o: { a?: HostOpts; b?: HostOpts; dir?: string; profile?: 'sandbox' | 'combined' } = {},
) {
  queued = [];
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'cp-migration-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const base = makeDeps().config.sandbox!;
  const attached: string[] = [OLD, OLD2];
  // Workers whose presence lists no capabilities (an older microvm-worker).
  const oldCaps: string[] = [];
  const d = makeDeps({
    newId: nextId,
    templates: new FileTemplateCatalog({
      dir,
      declared: [
        { id: 'default', worker: OLD, description: 'bash, git, Python 3', tools: ['bash'] },
        { id: 'default-w2', worker: OLD2, description: 'on host 2', tools: ['bash'] },
      ],
      provenance,
    }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts: new HostRegistry(),
    buildOwners: new MemoryBuildOwners(),
    failover: new FailoverMemory(),
    migrations: new MigrationStore({ dir, provenance }),
    presence: {
      list: async () =>
        attached.map((w) => ({
          sandboxId: w,
          labels: {},
          capacityMax: 3,
          ...(oldCaps.includes(w) ? {} : { capabilities: [MOVED_MARKS_CAPABILITY] }),
        })),
    },
    config: {
      routeProfile: o.profile ?? 'sandbox',
      sandbox: {
        ...base,
        maxPerSubject: 50,
        ...(o.profile === 'combined' ? { allowedSubjects: [alice.sub] } : {}),
      },
      templateHosts: HOSTS.map((id) => ({ id, token: 'e'.repeat(64) })),
      workerTokens: true,
      workerTokenTtlS: 604_800,
    },
  });
  d.failover!.settled = true;
  const wake = new WantedWake();
  d.wantedWake = wake;
  await d.policy!.set(POLICY, admin.sub);
  for (const h of HOSTS) await inventory(d, h, { holds: [] });
  await HANDLERS.createTemplateBuild!(
    ctx({
      principal: admin,
      params: { id: 'default' },
      body: { image: IMAGE, spec: SPEC, replicas: { n: 2, hosts: HOSTS } },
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
  const w0 = workerIdOf('default', handles[0]!);
  const w1 = workerIdOf('default', handles[1]!);
  attached.push(w0, w1);
  const owners = d.buildOwners as MemoryBuildOwners;
  for (const [b, h] of [
    [H0, 'host-a'],
    [H1, 'host-b'],
  ] as const) {
    await owners.ensure(b, h);
    expect(await owners.live(b, h, 0, NOW_MS - 3_600_000)).toBe('ok');
    await owners.clearLive(b, h, 0);
  }
  // `running` may name the replicas' workers before they exist, as W0 and W1.
  const named = (o: HostOpts | undefined) =>
    o?.running ? { ...o, running: o.running.map((w) => (w === W0 ? w0 : w === W1 ? w1 : w)) } : o;
  await inventory(d, 'host-a', { holds: [H0, H1], running: [OLD, w0], ...named(o.a) });
  await inventory(d, 'host-b', { holds: [H0, H1], running: [OLD2, w1], ...named(o.b) });
  return { d, dir, provenance, w0, w1, owners, wake, attached, oldCaps };
}

function inventory(d: TestDeps, host: string, o: HostOpts) {
  return HANDLERS.hostInventory!(
    asHost(
      host,
      {},
      {
        holds: (o.holds ?? []).map((manifestHash) => ({ manifestHash, template: 'default' })),
        limits: {
          activeLimit: 8,
          idleLimitSeconds: 3600,
          agentInstall: true,
          ...(o.shared === false ? {} : { shared: true }),
          ...(o.migrate === false ? {} : { migrate: true }),
          drain: true,
        },
        memory: { runningWorkers: o.running ?? [] },
      },
    ),
    d,
  );
}

const start = (d: TestDeps, body: Body, principal = admin) =>
  HANDLERS.startMigration!(ctx({ principal, body }), d);
const undo = (d: TestDeps, worker = OLD, principal = admin) =>
  HANDLERS.undoMigration!(ctx({ principal, params: { worker } }), d);
/** An agent's report; its `attempt` is the migration's current one unless the body names one. */
const report = (d: TestDeps, body: Body, host = 'host-a') =>
  HANDLERS.hostWorkerReport!(
    asHost(host, {}, { attempt: d.migrations?.get(body.worker)?.attempt, ...body }),
    d,
  );
const cancel = (d: TestDeps, worker = OLD, principal = admin) =>
  HANDLERS.cancelMigration!(ctx({ principal, params: { worker } }), d);
const wanted = async (d: TestDeps, host: string) =>
  (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;
const mint = (d: TestDeps, id: string) =>
  HANDLERS.mintSandboxToken!(ctx({ principal: alice, params: { id }, body: {} }), d);
const create = (d: TestDeps, template = 'default') =>
  HANDLERS.createSandbox!(ctx({ principal: alice, body: { template } }), d);
const activate = (d: TestDeps, id = 'default') =>
  HANDLERS.activateTemplate!(ctx({ principal: alice, params: { id }, body: {} }), d);

/** The reason of a 409 migration_refused. */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; extra?: Record<string, unknown> };
    expect(err.code).toBe('migration_refused');
    return String(err.extra?.reason);
  }
  throw new Error('not refused');
}
/** A refusal's code, status details and Retry-After. */
const refused = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: Body) => ({
      code: e.code,
      retryAfterS: e.retryAfterS,
      migrating: e.extra?.migrating,
      until: e.extra?.until,
      stuck: e.extra?.stuck,
      message: String(e.message),
    }),
  );

/** A sandbox record on `worker`, stored directly (a retained or a pre-build one, say). */
async function stored(d: TestDeps, over: Partial<SandboxRecord> & { worker: string }) {
  const id = `sbx-${(++seq).toString(16).padStart(26, '0')}`;
  const rec: SandboxRecord = {
    id,
    owner: alice.sub,
    tenant: alice.sub,
    name: '',
    template: 'default',
    buildId: importedBuildId(OLD),
    wsk: id,
    labels: {},
    createdAt: NOW_S - 100,
    expiresAt: NOW_S + 3600,
    mode: 'per-exec',
    idleTimeoutS: 0,
    modeEpoch: 0,
    ...over,
  };
  // `buildId: undefined`: a record from before builds, which has none.
  if (rec.buildId === undefined) delete rec.buildId;
  expect(
    await d.sandboxes!.create(rec, { perSubject: 50, total: 100, retentionS: 86_400 }, NOW_S - 100),
  ).toBe('ok');
  return rec;
}

/** The old worker's sandboxes: two live, one retained (deleted), one from before builds. */
async function oldSandboxes(d: TestDeps) {
  const live = ((await create(d)).body as Body).id as string;
  const live2 = await stored(d, { worker: OLD });
  const retained = await stored(d, { worker: OLD });
  expect(await d.sandboxes!.markDeleted(retained.id, NOW_S - 50, 86_400)).toBe('deleted');
  const pre = await stored(d, { worker: OLD, buildId: undefined });
  expect(pre).not.toHaveProperty('buildId');
  return { live, live2: live2.id, retained: retained.id, pre: pre.id };
}

const rec = (d: TestDeps, id: string) => d.sandboxes!.get(id, NOW_S);

describe('POST /v1/admin/migrations: the start (plan 5, D8)', () => {
  it('stores `draining` with the target the default tag set gives on that host, audits it and wakes the held read', async () => {
    const { d, w0, wake, provenance } = await world();
    const fire = vi.spyOn(wake, 'fire');
    const r = await start(d, { worker: OLD });
    expect(r.status).toBe(200);
    const m: Migration = {
      worker: OLD,
      host: 'host-a',
      from: { template: 'default', buildId: importedBuildId(OLD) },
      to: { template: 'default', buildId: H0, worker: w0, ownerEpoch: 0 },
      graceSeconds: 60,
      since: NOW_S,
      by: admin.sub,
      state: 'draining',
      attempt: 1,
    };
    expect((r.body as Body).migration).toEqual({
      ...m,
      keys: null,
      reason: null,
      drainedAt: null,
    });
    expect(d.migrations!.get(OLD)).toEqual(m);
    expect(fire).toHaveBeenCalled();
    expect(d.logLines.filter((l) => l.decision === 'migration_started')).toEqual([
      expect.objectContaining({ worker: OLD, host: 'host-a', buildId: H0, subject: admin.sub }),
    ]);
    const chain = await provenance.chain('template/default');
    expect(chain.filter((x) => x.kind === 'migration').map((x) => x.body.state)).toEqual([
      'draining',
    ]);
    // GET lists it.
    const list = await HANDLERS.listMigrations!(ctx({ principal: admin }), d);
    expect((list.body as Body).migrations.map((x: Body) => [x.worker, x.state])).toEqual([
      [OLD, 'draining'],
    ]);
  });

  it("folds a per-host template's worker into `default`'s replica on its host (ruling 2)", async () => {
    const { d, w1 } = await world();
    await start(d, { worker: OLD2, graceSeconds: 0 });
    expect(d.migrations!.get(OLD2)).toMatchObject({
      host: 'host-b',
      from: { template: 'default-w2', buildId: importedBuildId(OLD2) },
      to: { template: 'default', buildId: H1, worker: w1, ownerEpoch: 0 },
      graceSeconds: 0,
    });
  });

  it('refuses a non-admin (403) and a bad body (400)', async () => {
    const { d } = await world();
    await expect(start(d, { worker: OLD }, alice)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(start(d, { worker: 'no such' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(start(d, { worker: OLD, graceSeconds: 3601 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(start(d, { worker: OLD, extra: 1 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('not_declared: a store build’s worker', async () => {
    const { d, w0 } = await world();
    expect(await refusal(start(d, { worker: w0 }))).toBe('not_declared');
  });

  it('not_running: on no host heard; runs_elsewhere: on two hosts, or not on the one named', async () => {
    const { d } = await world({ a: { running: [W0] } });
    expect(await refusal(start(d, { worker: OLD }))).toBe('not_running');
    // Stopped: its host named.
    await start(d, { worker: OLD, host: 'host-a' });
    expect(d.migrations!.get(OLD)?.host).toBe('host-a');
    const two = await world({ b: { running: [OLD, OLD2, W1] } });
    expect(await refusal(start(two.d, { worker: OLD }))).toBe('runs_elsewhere');
    expect(await refusal(start(two.d, { worker: OLD2, host: 'host-a' }))).toBe('runs_elsewhere');
  });

  it('host_silent: its host not heard within HOST_SILENT_S', async () => {
    const { d } = await world();
    d.now = () => NOW_MS + 61_000;
    expect(await refusal(start(d, { worker: OLD, host: 'host-a' }))).toBe('host_silent');
  });

  it('agent_too_old without limits.migrate; not_shared without limits.shared', async () => {
    expect(await refusal(start((await world({ a: { migrate: false } })).d, { worker: OLD }))).toBe(
      'agent_too_old',
    );
    expect(await refusal(start((await world({ a: { shared: false } })).d, { worker: OLD }))).toBe(
      'not_shared',
    );
  });

  it('worker_tokens_off: with worker tokens off', async () => {
    const { d } = await world();
    d.config.workerTokens = false;
    expect(await refusal(start(d, { worker: OLD }))).toBe('worker_tokens_off');
  });

  it('no_target: no kept replica owned by the host; or no registered build `to` names', async () => {
    const { d, owners } = await world();
    expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
    expect(await refusal(start(d, { worker: OLD }))).toBe('no_target');
    expect(await refusal(start(d, { worker: OLD, to: hash('9') }))).toBe('no_target');
  });

  it('not_host_managed: `to` an imported build', async () => {
    const { d } = await world();
    expect(await refusal(start(d, { worker: OLD, to: importedBuildId(OLD2) }))).toBe(
      'not_host_managed',
    );
  });

  it('target_not_here: `to` owned by another host', async () => {
    const { d } = await world();
    expect(await refusal(start(d, { worker: OLD, to: H1 }))).toBe('target_not_here');
  });

  it('target_not_held: the host does not hold the target', async () => {
    const { d } = await world({ a: { holds: [H1], running: [OLD, W0] } });
    expect(await refusal(start(d, { worker: OLD, to: H0 }))).toBe('target_not_held');
  });

  it('relay_unchecked: the target never attached through a relay of this release', async () => {
    const { d, owners } = await world();
    // A fresh record: moved and back, with no attach since.
    expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
    expect(await owners.release(H0, 'host-b', 1, 'host-a', NOW_MS, 0)).toBe('moved');
    expect(await refusal(start(d, { worker: OLD }))).toBe('relay_unchecked');
  });

  it('draining: the host drains, or the target is being moved', async () => {
    const { d } = await world();
    d.hosts!.setDrain('host-a', { graceSeconds: 60, by: admin.sub, since: NOW_S });
    expect(await refusal(start(d, { worker: OLD }))).toBe('draining');
    const m = await world();
    m.d.hosts!.setMove(H0, {
      graceSeconds: 60,
      host: 'host-a',
      epoch: 0,
      by: admin.sub,
      since: NOW_S,
    });
    expect(await refusal(start(m.d, { worker: OLD }))).toBe('draining');
  });

  it('host_busy: another migration of the host is open; open: this one is; done: undo it first', async () => {
    const { d } = await world({ a: { running: [OLD, OLD2, W0] }, b: { running: [] } });
    await start(d, { worker: OLD });
    expect(await refusal(start(d, { worker: OLD }))).toBe('open');
    expect(await refusal(start(d, { worker: OLD2, to: H0 }))).toBe('host_busy');
    // Failed: replaced by a new start.
    await report(d, { event: 'migrate_failed', worker: OLD, reason: 'vmm_differs' });
    expect(d.migrations!.get(OLD)?.state).toBe('failed');
    await start(d, { worker: OLD });
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'draining' });
    expect(d.migrations!.get(OLD)?.reason).toBeUndefined();
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    expect(d.migrations!.get(OLD)?.state).toBe('done');
    expect(await refusal(start(d, { worker: OLD }))).toBe('done');
  });
});

describe('the 503 host_unavailable with `migrating` (plan 5, D8)', () => {
  it('the mint, the create and the activation of the old worker: 503 migrating, until, Retry-After 5, failover off, no ownership read', async () => {
    const { d, w0 } = await world();
    const { live } = await oldSandboxes(d);
    const other = await stored(d, { worker: w0, buildId: H0 });
    await start(d, { worker: OLD, graceSeconds: 120 });
    // No ownership read on the hot path: a store that throws changes nothing.
    const boom = () => {
      throw new Error('redis down');
    };
    d.buildOwners = { ...d.buildOwners!, get: boom, all: boom } as unknown as typeof d.buildOwners;
    const until = NOW_S + 120 + MIGRATE_CLOSE_S;
    const want = {
      code: 'host_unavailable',
      retryAfterS: 5,
      migrating: true,
      until,
      stuck: undefined,
    };
    expect(await refused(mint(d, live))).toMatchObject(want);
    expect(await refused(create(d))).toMatchObject(want);
    expect(await refused(activate(d))).toMatchObject(want);
    // A record on another worker mints.
    expect((await mint(d, other.id)).status).toBe(200);
    // Past `until`: overdue.
    d.now = () => (until + 1) * 1000;
    expect(await refused(mint(d, live))).toMatchObject({
      code: 'host_unavailable',
      migrating: true,
      stuck: 'migration_overdue',
      retryAfterS: 30,
    });
  });

  it('a create on the target, or a choice that could land on it, is kept off it while open (N1)', async () => {
    const { d, w1 } = await world();
    // The flip: a bare default spreads over the set.
    await d.templates!.update!('default', async (cur) => ({
      ...cur!,
      tags: { ...cur!.tags, default: H0 },
    }));
    await start(d, { worker: OLD });
    for (let i = 0; i < 6; i++) {
      const r = await create(d);
      expect(r.status).toBe(201);
      expect((r.body as Body).buildId).toBe(H1);
      expect((await rec(d, (r.body as Body).id))!.worker).toBe(w1);
    }
    expect(await refused(create(d, `default@${H0}`))).toMatchObject({
      code: 'host_unavailable',
      migrating: true,
    });
  });
});

describe('the wanted `migrate` entry (plan 5, D8)', () => {
  it("lists the target's worker, build and epoch on the host's answer only; the version moves with it", async () => {
    const { d, w0 } = await world();
    const before = await wanted(d, 'host-a');
    expect(before).not.toHaveProperty('migrate');
    await start(d, { worker: OLD, graceSeconds: 30 });
    const w = await wanted(d, 'host-a');
    expect(w.migrate).toEqual([
      {
        worker: OLD,
        toWorker: w0,
        toBuild: H0,
        ownerEpoch: 0,
        graceSeconds: 30,
        since: NOW_S,
        attempt: 1,
        state: 'draining',
        undo: false,
      },
    ]);
    expect(wantedVersion(w)).not.toBe(wantedVersion(before));
    // The old worker is in no other list.
    for (const k of ['run', 'stop', 'remove', 'drain', 'preempt'])
      expect(JSON.stringify(w[k] ?? [])).not.toContain(`"${OLD}"`);
    expect(await wanted(d, 'host-b')).not.toHaveProperty('migrate');
  });
});

describe("the agent's reports (plan 5, D8)", () => {
  it('migrated: `moved`, then every record on the old worker rewritten (live, retained, pre-build), `done`; the 503 ends', async () => {
    const { d, w0, w1 } = await world();
    const s = await oldSandboxes(d);
    const onTarget = await stored(d, { worker: w0, buildId: H0 });
    const onW2 = await stored(d, { worker: OLD2, template: 'default-w2' });
    await start(d, { worker: OLD });
    expect((await report(d, { event: 'migrate_drained', worker: OLD })).body).toEqual({
      recorded: 'migrate_drained',
    });
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'draining', drainedAt: NOW_S });
    const keys = [s.live, s.live2, s.retained, s.pre];
    expect((await report(d, { event: 'migrated', worker: OLD, keys, openLeases: 1 })).body).toEqual(
      { recorded: 'migrated' },
    );
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'done', keys });
    // A late `migrate_drained` changes nothing and is no 409 (which says: move the files back).
    expect((await report(d, { event: 'migrate_drained', worker: OLD })).body).toEqual({
      recorded: null,
    });
    for (const id of keys)
      expect(await rec(d, id)).toMatchObject({ template: 'default', worker: w0, buildId: H0 });
    expect((await rec(d, s.retained))!.deletedAt).toBe(NOW_S - 50);
    expect(await rec(d, onTarget.id)).toEqual(onTarget);
    expect(await rec(d, onW2.id)).toEqual(onW2);
    expect(d.logLines.filter((l) => l.decision === 'migration_done')).toHaveLength(1);
    // The 503 ended: the mint goes to the replica.
    expect((await mint(d, s.live)).status).toBe(200);
    // The entry stays, `done`, until the agent acknowledges it (review M2): a repeat of the
    // report is answered as taken (keep the files), never a 409.
    expect((await wanted(d, 'host-a')).migrate).toEqual([
      expect.objectContaining({ worker: OLD, state: 'done', attempt: 1, undo: false }),
    ]);
    expect((await report(d, { event: 'migrated', worker: OLD, keys })).body).toEqual({
      recorded: null,
    });
    expect((await report(d, { event: 'migrate_ack', worker: OLD })).body).toEqual({
      recorded: 'migrate_ack',
    });
    expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
    expect((await report(d, { event: 'migrate_ack', worker: OLD })).body).toEqual({
      recorded: null,
    });
    // A per-host template's records fold into `default` (ruling 2).
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [onW2.wsk] }, 'host-b');
    expect(await rec(d, onW2.id)).toMatchObject({ template: 'default', worker: w1, buildId: H1 });
  });

  it('nothing is rewritten before `migrated`: draining and drained, the records name the old worker', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await report(d, { event: 'migrate_drained', worker: OLD });
    await wanted(d, 'host-a');
    for (const id of [s.live, s.live2, s.retained, s.pre])
      expect((await rec(d, id))!.worker).toBe(OLD);
  });

  it('stale: the target moved meanwhile: 409 migration_refused stale, nothing rewritten, `failed`; the 503 ends', async () => {
    const { d, owners } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
    expect(await refusal(report(d, { event: 'migrated', worker: OLD, keys: [s.live] }))).toBe(
      'stale',
    );
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'failed', reason: 'stale' });
    expect((await rec(d, s.live))!.worker).toBe(OLD);
    expect((await mint(d, s.live)).status).toBe(200);
  });

  it('host_silent: a `migrated` from a host not heard within HOST_SILENT_S fails closed, nothing rewritten', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    d.now = () => NOW_MS + 61_000;
    expect(await refusal(report(d, { event: 'migrated', worker: OLD, keys: [s.live] }))).toBe(
      'host_silent',
    );
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'failed', reason: 'host_silent' });
    expect((await rec(d, s.live))!.worker).toBe(OLD);
  });

  it('a report from another host, or of no migration: 404; migrated with bad keys: 400', async () => {
    const { d } = await world();
    await start(d, { worker: OLD });
    await expect(
      report(d, { event: 'migrated', worker: OLD, keys: [] }, 'host-b'),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(report(d, { event: 'migrated', worker: OLD2, keys: [] })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      report(d, { event: 'migrated', worker: OLD, keys: ['a', 'a'] }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(report(d, { event: 'migrated', worker: OLD })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(d.migrations!.get(OLD)?.state).toBe('draining');
  });

  it('migrate_failed: `failed` with the reason; the old worker serves again; refused once `moved`', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await expect(report(d, { event: 'migrate_failed', worker: OLD })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(
      (await report(d, { event: 'migrate_failed', worker: OLD, reason: 'image_too_large' })).body,
    ).toEqual({
      recorded: 'migrate_failed',
    });
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'failed', reason: 'image_too_large' });
    expect(d.logLines.filter((l) => l.decision === 'migration_failed')).toHaveLength(1);
    expect((await mint(d, s.live)).status).toBe(200);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
  });

  it('a rewrite cut short (the store fails) stays `moved`, listed, and the next report finishes it', async () => {
    const { d, w0 } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    const real = d.sandboxes!.rewriteWorker.bind(d.sandboxes!);
    let calls = 0;
    d.sandboxes!.rewriteWorker = async (...a) => {
      if (++calls === 2) throw Object.assign(new Error('redis'), { code: 'redis_unavailable' });
      return real(...a);
    };
    const keys = [s.live, s.live2, s.retained, s.pre];
    await expect(report(d, { event: 'migrated', worker: OLD, keys })).rejects.toThrow();
    expect(d.migrations!.get(OLD)?.state).toBe('moved');
    // Still answered 503 for the records not yet rewritten.
    const left = [];
    for (const id of keys) if ((await rec(d, id))!.worker === OLD) left.push(id);
    expect(left.length).toBeGreaterThan(0);
    expect(await refused(mint(d, s.live2))).toMatchObject({ migrating: true });
    expect((await wanted(d, 'host-a')).migrate).toHaveLength(1);
    expect((await report(d, { event: 'migrated', worker: OLD, keys })).body).toEqual({
      recorded: 'migrated',
    });
    expect(d.migrations!.get(OLD)?.state).toBe('done');
    for (const id of keys) expect((await rec(d, id))!.worker).toBe(w0);
  });

  it('a control-plane restart with a `moved` migration resumes the rewrite at start', async () => {
    const { d, dir, provenance, w0 } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    const m = d.migrations!.get(OLD)!;
    // As a crash left it: `moved`, the keys stored, no record rewritten yet.
    writeFileSync(
      join(dir, 'migrations.json'),
      JSON.stringify({ migrations: { [OLD]: { ...m, state: 'moved', keys: [s.live] } } }),
    );
    d.migrations = new MigrationStore({ dir, provenance });
    await resumeMigrations(d);
    expect(d.migrations.get(OLD)?.state).toBe('done');
    for (const id of [s.live, s.live2, s.retained, s.pre])
      expect((await rec(d, id))!.worker).toBe(w0);
  });
});

describe('undo (plan 5, D10)', () => {
  async function migrated() {
    const r = await world();
    const s = await oldSandboxes(r.d);
    await start(r.d, { worker: OLD });
    const keys = [s.live, s.live2, s.retained];
    // `pre` had no workspace: not a key the agent moved, though its record was rewritten.
    await report(r.d, { event: 'migrated', worker: OLD, keys });
    return { ...r, s, keys };
  }

  it('host_busy again under the lock: a start of another worker on the host landing during the undo’s checks refuses the undo (PR #1457 review)', async () => {
    const { d, w0, w1 } = await migrated();
    await inventory(d, 'host-a', { holds: [H0, H1], running: [w0, OLD2] });
    await inventory(d, 'host-b', { holds: [H0, H1], running: [w1] });
    const s = d.migrations!;
    // The start lands while the undo reads the target's owner: past its first check, before its lock.
    const owners = d.buildOwners!;
    const get = owners.get.bind(owners);
    let raced = false;
    vi.spyOn(owners, 'get').mockImplementation(async (buildId) => {
      if (!raced) {
        raced = true;
        await start(d, { worker: OLD2, to: H0 });
      }
      return get(buildId);
    });
    expect(await refusal(undo(d))).toBe('host_busy');
    expect(raced).toBe(true);
    expect(s.get(OLD)).toMatchObject({ state: 'done', attempt: 1 });
    expect(s.get(OLD2)).toMatchObject({ state: 'draining', host: 'host-a' });
  });

  it('an ack of a done attempt landing after an undo started is not the undo’s ack (PR #1457 review)', async () => {
    const { d, w0 } = await migrated();
    await inventory(d, 'host-a', { holds: [H0, H1], running: [w0] });
    const s = d.migrations!;
    const change = s.change.bind(s);
    let raced = false;
    vi.spyOn(s, 'change').mockImplementation(async (worker, next, subject) => {
      if (subject === 'host:host-a' && !raced) {
        raced = true;
        await undo(d);
      }
      return change(worker, next, subject);
    });
    expect((await report(d, { event: 'migrate_ack', worker: OLD, attempt: 1 })).body).toEqual({
      recorded: null,
    });
    expect(raced).toBe(true);
    expect(s.get(OLD)).toMatchObject({ state: 'undoing', attempt: 2 });
    expect(s.get(OLD)?.acked).toBeUndefined();
  });

  it('only a done migration: 409 not_done otherwise; a non-admin 403; none 404', async () => {
    const { d } = await world();
    await expect(undo(d)).rejects.toMatchObject({ code: 'not_found' });
    await start(d, { worker: OLD });
    expect(await refusal(undo(d))).toBe('not_done');
    await expect(undo(d, OLD, alice)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('lists `migrate` with undo and the keys; 503s every sandbox on the target (review S5); `migrated {undo}` rewrites exactly the moved keys back; `undone`', async () => {
    const { d, w0, s, keys } = await migrated();
    // Created on the replica since.
    const since = await stored(d, { worker: w0, buildId: H0 });
    d.now = () => NOW_MS + 10_000;
    await inventory(d, 'host-a', { holds: [H0, H1], running: [w0] });
    const r = await undo(d);
    expect((r.body as Body).migration).toMatchObject({ state: 'undoing', since: NOW_S + 10 });
    expect(d.logLines.filter((l) => l.decision === 'migration_undo_started')).toHaveLength(1);
    expect((await wanted(d, 'host-a')).migrate).toEqual([
      {
        worker: OLD,
        toWorker: w0,
        toBuild: H0,
        ownerEpoch: 0,
        graceSeconds: 60,
        since: NOW_S + 10,
        attempt: 2,
        state: 'undoing',
        undo: true,
        keys,
        // The target's ownership record as read now (final review I3).
        toOwner: { host: 'host-a', epoch: 0 },
      },
    ]);
    expect(await refused(mint(d, s.live))).toMatchObject({ migrating: true });
    // Every other sandbox on the target too: its worker is being drained (review S5).
    expect(await refused(mint(d, since.id))).toMatchObject({ migrating: true });
    expect(await refused(mint(d, s.pre))).toMatchObject({ migrating: true });
    // And a create on the target (review S6, M13).
    expect(await refused(create(d, `default@${H0}`))).toMatchObject({ migrating: true });
    expect(
      (await report(d, { event: 'migrated', worker: OLD, undo: true, keys: [] })).body,
    ).toEqual({ recorded: 'migrated' });
    expect(d.migrations!.get(OLD)?.state).toBe('undone');
    // Listed, `undone`, until acknowledged: the agent keeps the keys where they now are.
    expect((await wanted(d, 'host-a')).migrate).toEqual([
      expect.objectContaining({ state: 'undone', attempt: 2, undo: true }),
    ]);
    await report(d, { event: 'migrate_ack', worker: OLD, undo: true });
    expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
    for (const id of keys)
      expect(await rec(d, id)).toMatchObject({
        template: 'default',
        worker: OLD,
        buildId: importedBuildId(OLD),
      });
    expect((await rec(d, since.id))!.worker).toBe(w0);
    expect((await rec(d, s.pre))!.worker).toBe(w0);
    expect((await mint(d, s.live)).status).toBe(200);
    expect(d.logLines.filter((l) => l.decision === 'migration_undone')).toHaveLength(1);
    // Undone: migrated again by a new start.
    await inventory(d, 'host-a', { holds: [H0, H1], running: [OLD, w0] });
    await start(d, { worker: OLD });
    expect(d.migrations!.get(OLD)?.state).toBe('draining');
  });

  it("an undo's migrate_failed: `done` again with the reason, records untouched", async () => {
    const { d, w0, keys } = await migrated();
    await undo(d);
    await report(d, { event: 'migrate_failed', worker: OLD, undo: true, reason: 'drain' });
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'done', reason: 'drain' });
    for (const id of keys) expect((await rec(d, id))!.worker).toBe(w0);
  });

  it('stale at the undo: the target no longer owned by the host', async () => {
    const { d, owners } = await migrated();
    expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
    expect(await refusal(undo(d))).toBe('stale');
  });
});

describe('abandon: a migration whose host was lost for good (final review I4)', () => {
  const abandon = (d: TestDeps, body: Body = {}, worker = OLD, principal = admin) =>
    HANDLERS.abandonMigration!(ctx({ principal, params: { worker }, body }), d);
  /** host-a lost: no inventory from it for longer than HOST_SILENT_S. */
  const lose = (d: TestDeps) => (d.now = () => NOW_MS + (HOST_SILENT_S + 1) * 1000);
  async function undoing() {
    const r = await world();
    const s = await oldSandboxes(r.d);
    await start(r.d, { worker: OLD });
    const keys = [s.live, s.live2, s.retained];
    await report(r.d, { event: 'migrated', worker: OLD, keys });
    await report(r.d, { event: 'migrate_ack', worker: OLD });
    await undo(r.d);
    return { ...r, s, keys };
  }

  it('mid-migration: `failed` (abandoned), its 503 released and its entry gone, the records left on the old worker, audited; refused while the host is heard', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    expect(await refused(mint(d, s.live))).toMatchObject({ migrating: true });
    expect(await refusal(abandon(d))).toBe('host_heard');
    lose(d);
    const r = (await abandon(d)).body as Body;
    expect(r.migration).toMatchObject({
      state: 'failed',
      reason: 'abandoned',
      abandoned: { at: NOW_S + HOST_SILENT_S + 1, by: admin.sub },
    });
    expect(r.check).toBeNull();
    expect(r.note).toContain('named by no record');
    expect(d.migrations!.refusalFor({ worker: OLD, wsk: s.live })).toBeUndefined();
    expect((await rec(d, s.live))!.worker).toBe(OLD);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
    expect(d.logLines.filter((l) => l.decision === 'migration_abandoned')).toHaveLength(1);
  });

  it('mid-undo: `done` with undoEnded and acknowledged, the hold released, the records left on the target; the keys to check listed, or those found moved back recorded', async () => {
    const { d, w0, s, keys } = await undoing();
    expect(await refused(mint(d, s.live))).toMatchObject({ migrating: true });
    lose(d);
    const r = (await abandon(d)).body as Body;
    expect(r.migration).toMatchObject({
      state: 'done',
      undoEnded: true,
      reason: 'abandoned',
      acked: 2,
    });
    expect(r.check).toEqual(keys);
    expect(d.migrations!.refusalFor({ worker: w0, wsk: s.live })).toBeUndefined();
    expect((await rec(d, s.live))!.worker).toBe(w0);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
    // With the keys found moved back: recorded, nothing left to check.
    const u = await undoing();
    lose(u.d);
    await expect(abandon(u.d, { movedBack: ['sbx-nope'] })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    const r2 = (await abandon(u.d, { movedBack: [u.s.live] })).body as Body;
    expect(r2.migration.abandoned).toMatchObject({ movedBack: [u.s.live] });
    expect(r2.check).toEqual([]);
    expect((await rec(u.d, u.s.live))!.worker).toBe(u.w0);
  });

  it('host_heard right after a restart: a host this process has not heard counts as heard for HOST_SILENT_S from its start (final re-review R2)', async () => {
    const { d } = await world();
    await start(d, { worker: OLD });
    // A control plane restarted now: no host heard yet, so each looks silent in memory.
    d.hosts = new HostRegistry(undefined, NOW_S);
    d.now = () => NOW_MS + (HOST_SILENT_S - 1) * 1000;
    expect(await refusal(abandon(d))).toBe('host_heard');
    d.now = () => NOW_MS + (HOST_SILENT_S + 1) * 1000;
    expect(((await abandon(d)).body as Body).migration.state).toBe('failed');
  });

  it('an undo ended early, not yet rolled forward: acknowledged, the moved keys released', async () => {
    const { d, w0, s } = await undoing();
    await cancel(d);
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'done', undoEnded: true });
    expect(d.migrations!.refusalFor({ worker: w0, wsk: s.live })).toBeDefined();
    lose(d);
    const r = (await abandon(d)).body as Body;
    expect(r.migration).toMatchObject({ state: 'done', reason: 'cancelled', acked: 2 });
    expect(d.migrations!.refusalFor({ worker: w0, wsk: s.live })).toBeUndefined();
  });

  it('refused: `moved` (its rewrite needs no host), a migration not waiting on its host (`not_open`), movedBack on a forward one (400), a non-admin (403), none (404)', async () => {
    const { d } = await world();
    await expect(abandon(d)).rejects.toMatchObject({ code: 'not_found' });
    await start(d, { worker: OLD });
    lose(d);
    await expect(abandon(d, { movedBack: [] })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(abandon(d, {}, OLD, alice)).rejects.toMatchObject({ code: 'forbidden' });
    await d.migrations!.change(OLD, (m) => ({ ...m!, state: 'moved', keys: [] }), 't');
    expect(await refusal(abandon(d))).toBe('moved');
    await d.migrations!.change(OLD, (m) => ({ ...m!, state: 'failed' }), 't');
    expect(await refusal(abandon(d))).toBe('not_open');
  });
});

describe('the attempt, the acknowledgement and the cancel (review M2, S2, S4)', () => {
  it('a `migrated` of a replaced attempt: 409 superseded, nothing changes', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await report(d, { event: 'migrate_failed', worker: OLD, reason: 'vmm_differs' });
    await start(d, { worker: OLD });
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'draining', attempt: 2 });
    expect(
      await refusal(report(d, { event: 'migrated', worker: OLD, attempt: 1, keys: [s.live] })),
    ).toBe('superseded');
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'draining', attempt: 2 });
    expect((await rec(d, s.live))!.worker).toBe(OLD);
    // The other reports of a replaced attempt change nothing either, and are no 409.
    for (const event of ['migrate_drained', 'migrate_failed', 'migrate_ack'])
      expect((await report(d, { event, worker: OLD, attempt: 1, reason: 'x' })).body).toEqual({
        recorded: null,
      });
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'draining', attempt: 2 });
    expect(d.migrations!.get(OLD)?.drainedAt).toBeUndefined();
    // Without an attempt: 400.
    await expect(
      HANDLERS.hostWorkerReport!(
        asHost('host-a', {}, { event: 'migrated', worker: OLD, keys: [] }),
        d,
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('migrate_failed while `moved`: 409 moved (keep the files), the rewrite finishes', async () => {
    const { d, w0 } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    const real = d.sandboxes!.rewriteWorker.bind(d.sandboxes!);
    let fail = true;
    d.sandboxes!.rewriteWorker = async (...a) => {
      if (fail) throw Object.assign(new Error('redis'), { code: 'redis_unavailable' });
      return real(...a);
    };
    await expect(report(d, { event: 'migrated', worker: OLD, keys: [s.live] })).rejects.toThrow();
    expect(d.migrations!.get(OLD)?.state).toBe('moved');
    expect(await refusal(report(d, { event: 'migrate_failed', worker: OLD, reason: 'late' }))).toBe(
      'moved',
    );
    expect(d.migrations!.get(OLD)?.state).toBe('moved');
    expect((await wanted(d, 'host-a')).migrate).toEqual([
      expect.objectContaining({ state: 'moved' }),
    ]);
    fail = false;
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    expect((await rec(d, s.live))!.worker).toBe(w0);
  });

  it('cancel: `failed` (cancelled) while draining, the entry gone (roll back); `done` again while undoing; refused once moved or not open', async () => {
    const { d, w0 } = await world();
    const s = await oldSandboxes(d);
    await expect(cancel(d)).rejects.toMatchObject({ code: 'not_found' });
    await start(d, { worker: OLD });
    await expect(cancel(d, OLD, alice)).rejects.toMatchObject({ code: 'forbidden' });
    const r = await cancel(d);
    expect((r.body as Body).migration).toMatchObject({ state: 'failed', reason: 'cancelled' });
    expect(d.logLines.filter((l) => l.decision === 'migration_cancelled')).toHaveLength(1);
    expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
    expect((await mint(d, s.live)).status).toBe(200);
    expect(await refusal(cancel(d))).toBe('not_open');
    // A `migrated` after the cancel: not_open, roll back.
    expect(await refusal(report(d, { event: 'migrated', worker: OLD, keys: [s.live] }))).toBe(
      'not_open',
    );
    // Moved: too late.
    await start(d, { worker: OLD });
    const real = d.sandboxes!.rewriteWorker.bind(d.sandboxes!);
    let fail = true;
    d.sandboxes!.rewriteWorker = async (...a) => {
      if (fail) throw Object.assign(new Error('redis'), { code: 'redis_unavailable' });
      return real(...a);
    };
    await expect(report(d, { event: 'migrated', worker: OLD, keys: [s.live] })).rejects.toThrow();
    expect(await refusal(cancel(d))).toBe('moved');
    fail = false;
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    expect(await refusal(cancel(d))).toBe('not_open');
    // Undoing: the undo is cancelled, the migration done again, its records untouched.
    await undo(d);
    const c = await cancel(d);
    expect((c.body as Body).migration).toMatchObject({ state: 'done', reason: 'cancelled' });
    expect((await rec(d, s.live))!.worker).toBe(w0);
  });
});

describe('sessions follow the records (review M1)', () => {
  /** A session of alice's on `template`, through the real handler; its id and token. */
  async function session(d: TestDeps, template: string) {
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template } } }),
      d,
    );
    expect(r.status).toBe(201);
    const b = r.body as Body;
    return { sid: b.sessionId as string, token: b.token as string };
  }
  async function turnOf(d: TestDeps, sid: string): Promise<string> {
    const rec = (await d.index.get(sid))!;
    const turn: TurnRecord = {
      turnId: `t-${sid}`,
      owner: rec.owner,
      tenant: rec.tenant,
      sessionId: sid,
      cfg: rec.configRef ?? '',
      credentialName: rec.credentialName,
      model: rec.model ?? '',
      sandboxTier: rec.sandboxTier ?? '',
      caps: { tokens: 500, wallClock: 120 },
      idempotencyKey: sid,
      envelope: { item: { item_id: 'i1', file: 'f.ts', pattern: 'p' } },
      state: 'queued',
      attempts: 0,
      createdAt: NOW_MS,
    };
    await d.turns!.create(turn);
    return turn.turnId;
  }
  const migrating = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Body) => ({ code: e.code, retryAfterS: e.retryAfterS, migrating: e.extra?.migrating }),
    );
  const WANT = { code: 'host_unavailable', retryAfterS: 5, migrating: true };

  it('a session on the old build: its exchange and its turn refused while open; after done both run on the replica, its pin rewritten', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const { sid, token } = await session(d, 'default');
    expect((await d.index.get(sid))!.sandboxBuildId).toBe(importedBuildId(OLD));
    const turn = await turnOf(d, sid);
    await start(d, { worker: OLD });
    expect(await migrating(exchangeCredential(token, d))).toMatchObject(WANT);
    expect(await migrating(exchangeTurnCredential(turn, d))).toMatchObject(WANT);
    await report(d, { event: 'migrated', worker: OLD, keys: [sid] });
    expect(await d.index.get(sid)).toMatchObject({
      sandboxTemplate: 'default',
      sandboxBuildId: H0,
    });
    expect(await exchangeCredential(token, d)).toMatchObject({
      sandboxTemplate: 'default',
      sandboxBuildId: H0,
    });
    expect(await exchangeTurnCredential(turn, d)).toMatchObject({ sandboxBuildId: H0 });
    // The build index follows: the replica has an active session, the imported build none.
    expect(await d.index.hasActiveSessionOnBuild(H0)).toBe(true);
    expect(await d.index.hasActiveSessionOnBuild(importedBuildId(OLD))).toBe(false);
  });

  it("a `default-w2` session after the fold finds its worker: template `default`, replica 1's build", async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const { sid, token } = await session(d, 'default-w2');
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [sid] }, 'host-b');
    expect(await exchangeCredential(token, d)).toMatchObject({
      sandboxTemplate: 'default',
      sandboxBuildId: H1,
    });
  });

  it('a session of the old template with no manifest-hash pin (made without a store) is refused too', async () => {
    const { d } = await world();
    await start(d, { worker: OLD });
    const unpinned = { sessionId: 'sid-x', sandboxTemplate: 'default' };
    expect(sessionMigrationRefusal(d.migrations, unpinned, NOW_S)).toMatchObject({
      code: 'host_unavailable',
      retryAfterS: 5,
    });
    // Another template, or a manifest-hash pin (the data plane keeps it on that build's workers):
    // not refused.
    expect(
      sessionMigrationRefusal(d.migrations, { ...unpinned, sandboxTemplate: 'default-w2' }, NOW_S),
    ).toBeNull();
    expect(
      sessionMigrationRefusal(d.migrations, { ...unpinned, sandboxBuildId: H1 }, NOW_S),
    ).toBeNull();
  });

  it('a session on another template or build is not refused, nor repinned', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const w2 = await session(d, 'default-w2');
    const pinned = await session(d, `default@${H1}`);
    await start(d, { worker: OLD });
    expect(await exchangeCredential(w2.token, d)).toMatchObject({ sandboxTemplate: 'default-w2' });
    expect(await exchangeCredential(pinned.token, d)).toMatchObject({ sandboxBuildId: H1 });
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    expect((await d.index.get(w2.sid))!.sandboxBuildId).toBe(importedBuildId(OLD2));
    expect((await d.index.get(pinned.sid))!.sandboxBuildId).toBe(H1);
  });

  it("undo: the target's sessions refused while undoing; the moved key's session pinned back, one made since kept", async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const { sid, token } = await session(d, 'default');
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [sid] });
    await report(d, { event: 'migrate_ack', worker: OLD });
    const since = await session(d, `default@${H0}`);
    await undo(d);
    expect(await migrating(exchangeCredential(token, d))).toMatchObject(WANT);
    expect(await migrating(exchangeCredential(since.token, d))).toMatchObject(WANT);
    await report(d, { event: 'migrated', worker: OLD, undo: true });
    expect(await d.index.get(sid)).toMatchObject({
      sandboxTemplate: 'default',
      sandboxBuildId: importedBuildId(OLD),
    });
    expect((await d.index.get(since.sid))!.sandboxBuildId).toBe(H0);
    expect(await exchangeCredential(token, d)).toMatchObject({ sandboxTemplate: 'default' });
  });

  it("a session's data-plane affinity follows its files: to the target at done, back to the old worker at the undo; one naming another sandbox is left (final review I2)", async () => {
    const { d, w0, w1 } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const a = (await session(d, 'default')).sid;
    const moved = (await session(d, 'default')).sid;
    const none = (await session(d, 'default')).sid;
    const aff = (sid: string) => JSON.parse(d.kv.get(affinityKey(sid)) ?? 'null');
    d.kv.set(affinityKey(a), JSON.stringify({ sandboxId: OLD, tier: 'fast' }));
    // Its last turn ran elsewhere since (a reset moved it on): not this migration's to move.
    d.kv.set(affinityKey(moved), JSON.stringify({ sandboxId: w1, tier: '' }));
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [a, moved, none] });
    expect(aff(a)).toEqual({ sandboxId: w0, tier: 'fast' });
    expect(aff(moved)).toEqual({ sandboxId: w1, tier: '' });
    expect(aff(none)).toEqual({ sandboxId: w0, tier: '' });
    expect(d.migrations!.get(OLD)!.state).toBe('done');
    await report(d, { event: 'migrate_ack', worker: OLD });
    await undo(d);
    await report(d, { event: 'migrated', worker: OLD, undo: true });
    expect(d.migrations!.get(OLD)!.state).toBe('undone');
    // Pinned back to the imported build (which selects by template alone), each follows its key
    // to the old worker, not to the still-attached replica.
    expect(aff(a)).toEqual({ sandboxId: OLD, tier: 'fast' });
    expect(aff(none)).toEqual({ sandboxId: OLD, tier: '' });
    expect(aff(moved)).toEqual({ sandboxId: w1, tier: '' });
  });

  it("the fold's undo: a `default-w2` sandbox and session get their template back (review S6, M18)", async () => {
    const { d, w1 } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const { sid } = await session(d, 'default-w2');
    const sbx = await stored(d, {
      worker: OLD2,
      template: 'default-w2',
      buildId: importedBuildId(OLD2),
    });
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [sid, sbx.wsk] }, 'host-b');
    expect(await rec(d, sbx.id)).toMatchObject({ template: 'default', worker: w1 });
    await undo(d, OLD2);
    await report(d, { event: 'migrated', worker: OLD2, undo: true }, 'host-b');
    expect(await rec(d, sbx.id)).toMatchObject({
      template: 'default-w2',
      worker: OLD2,
      buildId: importedBuildId(OLD2),
    });
    expect(await d.index.get(sid)).toMatchObject({
      sandboxTemplate: 'default-w2',
      sandboxBuildId: importedBuildId(OLD2),
    });
  });
});

describe("a create on a done migration's old build goes to the replica set (review S1)", () => {
  it('a bare `default` before the flip, `default@<old build>`, and `default-w2` (the fold) land on a replica; undone, the old worker again', async () => {
    const { d, w0, w1 } = await world();
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [] }, 'host-b');
    for (const ref of ['default', `default@${importedBuildId(OLD)}`, 'default-w2']) {
      const r = await create(d, ref);
      expect(r.status).toBe(201);
      const got = await rec(d, (r.body as Body).id);
      expect(got!.template).toBe('default');
      expect([w0, w1]).toContain(got!.worker);
      expect([H0, H1]).toContain(got!.buildId);
    }
    // Both members are chosen, by the sandbox id's hash, as a create on the set is.
    const workers = new Set<string>();
    for (let i = 0; i < 8; i++)
      workers.add((await rec(d, ((await create(d)).body as Body).id))!.worker);
    expect(workers).toEqual(new Set([w0, w1]));
    // Undone: the old build serves its creates again.
    await undo(d);
    await report(d, { event: 'migrated', worker: OLD, undo: true });
    const r = await create(d);
    expect((await rec(d, (r.body as Body).id))!.worker).toBe(OLD);
  });
});

describe('a drain of the host, or a move of the target, waits for an open migration (review S3)', () => {
  it('refused 409 migration_open while open; the other host drains; once done, both go ahead', async () => {
    const { d, dir, provenance } = await world();
    d.hostLimits = new HostLimitsStore({ dir, provenance });
    const drain = (host: string) =>
      HANDLERS.putHostDrain!(
        ctx({ principal: admin, params: { host }, body: { graceSeconds: 60 } }),
        d,
      );
    const move = (build: string) =>
      HANDLERS.putBuildMove!(ctx({ principal: admin, params: { build }, body: {} }), d);
    await start(d, { worker: OLD });
    expect(await refusal(drain('host-a'))).toBe('migration_open');
    expect(d.hosts!.drain('host-a')).toBeUndefined();
    await expect(move(H0)).rejects.toMatchObject({
      code: 'move_refused',
      extra: { reason: 'migration_open' },
    });
    expect(d.hosts!.move(H0)).toBeUndefined();
    // Another host's drain is not this migration's business.
    expect((await drain('host-b')).status).toBe(200);
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    // Done: no longer open. (The move's own checks then apply: host-b drains, so it is refused
    // for that, not for the migration.)
    const after = await move(H0).catch((e: Body) => e.extra?.reason);
    expect(after).not.toBe('migration_open');
    expect((await drain('host-a')).status).toBe(200);
  });
});

describe('more of the undo and the target (review S6)', () => {
  it("the undo is asked at the target's epoch now, and its report judged by it (M5)", async () => {
    const { d, owners } = await world();
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    // The target moved off and back since (epoch 2), as a drain and a move would.
    expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
    expect(await owners.release(H0, 'host-b', 1, 'host-a', NOW_MS, 0)).toBe('moved');
    const r = await undo(d);
    expect((r.body as Body).migration.to.ownerEpoch).toBe(2);
    expect((await wanted(d, 'host-a')).migrate).toEqual([
      expect.objectContaining({ ownerEpoch: 2, undo: true }),
    ]);
    expect((await report(d, { event: 'migrated', worker: OLD, undo: true })).body).toEqual({
      recorded: 'migrated',
    });
    expect(d.migrations!.get(OLD)?.state).toBe('undone');
  });

  it('target_too_old: an undo onto a target whose worker does not advertise the moved marks, or is not attached; unreadable presence, 503 (final review I5)', async () => {
    const { d, w0, attached, oldCaps } = await world();
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: ['sbx-k1'] });
    oldCaps.push(w0);
    expect(await refusal(undo(d))).toBe('target_too_old');
    oldCaps.length = 0;
    attached.splice(attached.indexOf(w0), 1);
    expect(await refusal(undo(d))).toBe('target_too_old');
    attached.push(w0);
    const list = d.presence!.list;
    d.presence!.list = async () => {
      throw new Error('redis down');
    };
    await expect(undo(d)).rejects.toMatchObject({ code: 'redis_unavailable' });
    d.presence!.list = list;
    expect(d.migrations!.get(OLD)!.state).toBe('done');
    expect(((await undo(d)).body as Body).migration.state).toBe('undoing');
  });

  it("MOVED_MARKS_CAPABILITY is the worker's (remote-worker vmpool moved.go)", () => {
    const src = readFileSync(
      resolve(__dirname, '../../../remote-worker/internal/vmpool/moved.go'),
      'utf8',
    );
    expect(src).toContain(`const CapabilityMovedMarksV1 = "${MOVED_MARKS_CAPABILITY}"`);
  });

  it('draining: an undo while a move of its target is asked (final review Minor 2)', async () => {
    const { d } = await world();
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: ['sbx-k1'] });
    d.hosts!.setMove(H0, {
      graceSeconds: 60,
      host: 'host-a',
      epoch: 0,
      by: admin.sub,
      since: NOW_S,
    });
    expect(await refusal(undo(d))).toBe('draining');
    d.hosts!.setMove(H0, undefined);
    expect(((await undo(d)).body as Body).migration.state).toBe('undoing');
  });

  it("an undo's entry carries the target's ownership record now: another host's after a takeover (the agent then moves no key out, and the report is stale); absent when unreadable (final review I3)", async () => {
    const { d, owners } = await world();
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: ['sbx-k1'] });
    await undo(d);
    expect((await wanted(d, 'host-a')).migrate[0].toOwner).toEqual({ host: 'host-a', epoch: 0 });
    // The replica moved to host-b mid-undo (a crash takeover at T_fence moves it the same way).
    expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
    expect((await wanted(d, 'host-a')).migrate).toEqual([
      expect.objectContaining({
        state: 'undoing',
        ownerEpoch: 0,
        toOwner: { host: 'host-b', epoch: 1 },
      }),
    ]);
    // The agent leaves the keys forward and says so; the undo ends, to be rolled forward.
    expect(await refusal(report(d, { event: 'migrated', worker: OLD, undo: true }))).toBe('stale');
    expect(d.migrations!.get(OLD)).toMatchObject({
      state: 'done',
      undoEnded: true,
      reason: 'stale',
    });
    // Unreadable records: no toOwner, so the agent waits.
    await d.migrations!.change(
      OLD,
      (m) => ({ ...m!, state: 'undoing', attempt: m!.attempt + 1 }),
      't',
    );
    const get = owners.get.bind(owners);
    owners.get = async () => {
      throw new Error('redis down');
    };
    expect((await wanted(d, 'host-a')).migrate[0]).not.toHaveProperty('toOwner');
    owners.get = get;
    // Forward entries carry none.
    await d.migrations!.change(OLD, (m) => ({ ...m!, state: 'draining' }), 't');
    expect((await wanted(d, 'host-a')).migrate[0]).not.toHaveProperty('toOwner');
  });

  it('the default target prefers the set the default tag names over a newer staged one on the host (M26)', async () => {
    const { d, owners } = await world();
    // A second set, staged beside the first (other inputs), its replica 0 also on host-a, with a
    // build id that sorts first.
    const L0 = hash('0');
    const L1 = hash('3');
    await HANDLERS.createTemplateBuild!(
      ctx({
        principal: admin,
        params: { id: 'default' },
        body: {
          image: IMAGE,
          spec: { ...SPEC, seed: 'echo second' },
          replicas: { n: 2, hosts: HOSTS },
        },
      }),
      d,
    );
    const doc = (await d.templates!.get('default'))!;
    const [q0, q1] = doc.builds
      .filter((b) => b.replica !== undefined && b.status === 'queued')
      .sort((x, y) => x.replica! - y.replica!);
    for (const [host, r, h] of [
      ['host-a', q0!, L0],
      ['host-b', q1!, L1],
    ] as const) {
      await HANDLERS.hostClaimBuilds!(asHost(host, {}, { max: 1 }), d);
      const out = (
        await HANDLERS.hostBuildReport!(
          asHost(host, { build: r.handle! }, { event: 'built', ...records(r.handle!, h) }),
          d,
        )
      ).body as Body;
      expect(out.status).toBe('registered');
      await owners.ensure(h, host);
      expect(await owners.live(h, host, 0, NOW_MS - 3_600_000)).toBe('ok');
      await owners.clearLive(h, host, 0);
    }
    await inventory(d, 'host-a', { holds: [H0, H1, L0, L1], running: [OLD] });
    // The default tag names the first set: its member wins, though the staged one sorts first.
    await d.templates!.update!('default', async (cur) => ({
      ...cur!,
      tags: { ...cur!.tags, default: H0 },
    }));
    await start(d, { worker: OLD });
    expect(d.migrations!.get(OLD)?.to.buildId).toBe(H0);
  });
});

describe('the transition under the lock decides (re-review M-A, M-B)', () => {
  /** Holds the next ownership read until `release()`; `reached` resolves when it is asked. */
  function holdOwnerRead(d: TestDeps) {
    const owners = d.buildOwners!;
    const real = owners.get.bind(owners);
    let release!: () => void;
    let reachedResolve!: () => void;
    const reached = new Promise<void>((r) => (reachedResolve = r));
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    owners.get = async (id: string) => {
      if (!held) {
        held = true;
        reachedResolve();
        await gate;
      }
      return real(id);
    };
    return { reached, release };
  }

  it('a cancel landing while a `migrated` awaits the ownership read: 409 not_open (roll back), nothing rewritten', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    const h = holdOwnerRead(d);
    const p = report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    await h.reached;
    await cancel(d);
    h.release();
    expect(await refusal(p)).toBe('not_open');
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'failed', reason: 'cancelled' });
    expect((await rec(d, s.live))!.worker).toBe(OLD);
  });

  it("an undo's cancel landing while its `migrated` awaits the read: 409 not_open, records untouched", async () => {
    const { d, w0 } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    await undo(d);
    const h = holdOwnerRead(d);
    const p = report(d, { event: 'migrated', worker: OLD, undo: true });
    await h.reached;
    await cancel(d);
    h.release();
    expect(await refusal(p)).toBe('not_open');
    expect((await rec(d, s.live))!.worker).toBe(w0);
  });

  it('once the rewrite back began, a cancel is refused `moved` and the undo finishes', async () => {
    const { d } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    await undo(d);
    const store = d.sandboxes!;
    const realList = store.listAll.bind(store);
    let release!: () => void;
    let reachedResolve!: () => void;
    const reached = new Promise<void>((r) => (reachedResolve = r));
    const gate = new Promise<void>((r) => (release = r));
    store.listAll = async (nowS: number) => {
      reachedResolve();
      await gate;
      return realList(nowS);
    };
    const p = report(d, { event: 'migrated', worker: OLD, undo: true });
    await reached;
    expect(await refusal(cancel(d))).toBe('moved');
    expect(
      await refusal(report(d, { event: 'migrate_failed', worker: OLD, undo: true, reason: 'x' })),
    ).toBe('moved');
    release();
    expect(((await p).body as Body).recorded).toBe('migrated');
    expect(d.migrations!.get(OLD)?.state).toBe('undone');
    expect((await rec(d, s.live))!.worker).toBe(OLD);
  });

  it('an undo ended early (cancel, stale) is listed `done` with `undo: true`, `outcome: undo_ended` and its keys, until acknowledged', async () => {
    for (const how of ['cancel', 'stale'] as const) {
      const { d, owners } = await world();
      const s = await oldSandboxes(d);
      await start(d, { worker: OLD });
      await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
      await report(d, { event: 'migrate_ack', worker: OLD });
      await undo(d);
      if (how === 'cancel') await cancel(d);
      else {
        expect(await owners.release(H0, 'host-a', 0, 'host-b', NOW_MS, 0)).toBe('moved');
        expect(await refusal(report(d, { event: 'migrated', worker: OLD, undo: true }))).toBe(
          'stale',
        );
      }
      expect(d.migrations!.get(OLD)).toMatchObject({ state: 'done', undoEnded: true });
      expect((await wanted(d, 'host-a')).migrate).toEqual([
        expect.objectContaining({
          state: 'done',
          undo: true,
          outcome: 'undo_ended',
          keys: [s.live],
          attempt: 2,
        }),
      ]);
      await report(d, { event: 'migrate_ack', worker: OLD, undo: true });
      expect(await wanted(d, 'host-a')).not.toHaveProperty('migrate');
      // A new undo starts clean.
      if (how === 'cancel') {
        await undo(d);
        expect(d.migrations!.get(OLD)?.undoEnded).toBeUndefined();
      }
    }
  });

  it("a cancel checked before the undo's `movedBack` but written after it: 409 moved, no cancel recorded", async () => {
    const { d, provenance } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    await undo(d);
    // Hold the store's write of `movedBack` (its provenance record comes first, under the lock).
    const realAppend = provenance.append.bind(provenance);
    let release!: () => void;
    let reachedResolve!: () => void;
    const reached = new Promise<void>((r) => (reachedResolve = r));
    const gate = new Promise<void>((r) => (release = r));
    provenance.append = async (input) => {
      if ((input.body as Body).movedBack === true) {
        reachedResolve();
        await gate;
      }
      return realAppend(input);
    };
    const p = report(d, { event: 'migrated', worker: OLD, undo: true });
    await reached;
    const c = cancel(d);
    release();
    expect(await refusal(c)).toBe('moved');
    expect(((await p).body as Body).recorded).toBe('migrated');
    expect(d.migrations!.get(OLD)?.state).toBe('undone');
    expect(d.logLines.filter((l) => l.decision === 'migration_cancelled')).toHaveLength(0);
  });

  it("a cancel overtaken by the agent's `migrate_failed` under the lock: 409 not_open, the failure kept", async () => {
    const { d, provenance } = await world();
    await start(d, { worker: OLD });
    const realAppend = provenance.append.bind(provenance);
    let release!: () => void;
    let reachedResolve!: () => void;
    const reached = new Promise<void>((r) => (reachedResolve = r));
    const gate = new Promise<void>((r) => (release = r));
    provenance.append = async (input) => {
      if ((input.body as Body).state === 'failed') {
        reachedResolve();
        await gate;
      }
      return realAppend(input);
    };
    const p = report(d, { event: 'migrate_failed', worker: OLD, reason: 'vmm_differs' });
    await reached;
    const c = cancel(d);
    release();
    await p;
    expect(await refusal(c)).toBe('not_open');
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'failed', reason: 'vmm_differs' });
  });
});

describe('sessions outside the build index, and a target gone (re-review Should-fix 2, 3, F4)', () => {
  async function session(d: TestDeps, template: string) {
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template } } }),
      d,
    );
    return (r.body as Body).sessionId as string;
  }

  it('a pre-index `default-w2` session (no build, or its build but no index entry) is repinned at done, into the index; the undo repins it back by its key', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const noBuild = await session(d, 'default-w2');
    const unindexed = await session(d, 'default-w2');
    // As sessions made before the index (one with its build, one before a store, with none).
    const redis = (d.index as unknown as { redis: CpRedisLike }).redis;
    await redis.zRem(buildSessionsKey(importedBuildId(OLD2)), [noBuild, unindexed]);
    await redis.hSet(sessionKey(noBuild), { sandboxBuildId: '' });
    expect(await d.index.sessionsOnBuild(importedBuildId(OLD2))).toEqual([]);
    expect((await d.index.get(noBuild))!.sandboxBuildId).toBeUndefined();
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [noBuild, unindexed] }, 'host-b');
    for (const sid of [noBuild, unindexed])
      expect(await d.index.get(sid)).toMatchObject({
        sandboxTemplate: 'default',
        sandboxBuildId: H1,
      });
    expect((await d.index.sessionsOnBuild(H1)).sort()).toEqual([noBuild, unindexed].sort());
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    await undo(d, OLD2);
    await report(d, { event: 'migrated', worker: OLD2, undo: true }, 'host-b');
    for (const sid of [noBuild, unindexed])
      expect(await d.index.get(sid)).toMatchObject({
        sandboxTemplate: 'default-w2',
        sandboxBuildId: importedBuildId(OLD2),
      });
  });

  it("a create on a done migration's old build whose target is no longer registered: 409, not the old worker", async () => {
    const { d } = await world();
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    await d.templates!.update!('default', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => (b.buildId === H0 ? { ...b, status: 'retired' as const } : b)),
    }));
    const e = await refused(create(d));
    expect(e).toMatchObject({ code: 'template_unavailable' });
    expect(e!.message).toContain(H0);
  });
});

describe('re-review 2 (M-C, M-D, should-fix)', () => {
  async function session(d: TestDeps, template: string) {
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template } } }),
      d,
    );
    return (r.body as Body).sessionId as string;
  }

  it('M-C: two same-attempt `migrated` reports racing both answer 200, and the records move once', async () => {
    const { d, w0 } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    const body = { event: 'migrated', worker: OLD, keys: [s.live] };
    const out = await Promise.all(
      [report(d, body), report(d, body)].map((p) =>
        p.then(
          (r) => (r.body as Body).recorded,
          (e: Body) => e.extra?.reason ?? e.code,
        ),
      ),
    );
    expect(out).toEqual(['migrated', 'migrated']);
    expect(d.migrations!.get(OLD)?.state).toBe('done');
    expect((await rec(d, s.live))!.worker).toBe(w0);
  });

  it('M-D: a same-template migration repins only the sessions whose key moved; one living on replica 1 is left', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const moved = await session(d, 'default');
    const elsewhere = await session(d, 'default');
    for (const sid of [moved, elsewhere])
      expect((await d.index.get(sid))!.sandboxBuildId).toBe(importedBuildId(OLD));
    await start(d, { worker: OLD });
    // `elsewhere`'s workspace lives on replica 1 (the data plane placed it there by template): not
    // a key of the old worker's root.
    await report(d, { event: 'migrated', worker: OLD, keys: [moved] });
    expect(await d.index.get(moved)).toMatchObject({ sandboxBuildId: H0 });
    expect((await d.index.get(elsewhere))!.sandboxBuildId).toBe(importedBuildId(OLD));
    await report(d, { event: 'migrate_ack', worker: OLD });
    await undo(d);
    await report(d, { event: 'migrated', worker: OLD, undo: true });
    expect((await d.index.get(moved))!.sandboxBuildId).toBe(importedBuildId(OLD));
    expect((await d.index.get(elsewhere))!.sandboxBuildId).toBe(importedBuildId(OLD));
  });

  it('M-D: the fold repins every `default-w2` session, its key moved or not, and the undo reverses that set', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const a = await session(d, 'default-w2');
    const b = await session(d, 'default-w2');
    const other = await session(d, 'default');
    // A `default` session pinned to replica 1 before the fold: not the fold's, and the undo must not
    // send it to `default-w2`.
    const onH1 = await session(d, `default@${H1}`);
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [a] }, 'host-b');
    for (const sid of [a, b])
      expect(await d.index.get(sid)).toMatchObject({
        sandboxTemplate: 'default',
        sandboxBuildId: H1,
      });
    expect((await d.index.get(other))!.sandboxBuildId).toBe(importedBuildId(OLD));
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    await undo(d, OLD2);
    await report(d, { event: 'migrated', worker: OLD2, undo: true }, 'host-b');
    for (const sid of [a, b])
      expect(await d.index.get(sid)).toMatchObject({
        sandboxTemplate: 'default-w2',
        sandboxBuildId: importedBuildId(OLD2),
      });
    expect(await d.index.get(onH1)).toMatchObject({
      sandboxTemplate: 'default',
      sandboxBuildId: H1,
    });
    expect(d.migrations!.get(OLD2)?.sessions?.sort()).toEqual([a, b].sort());
  });

  it('a moved-back undo is finished at start (resumeMigrations)', async () => {
    const { d, dir, provenance } = await world();
    const s = await oldSandboxes(d);
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live] });
    await undo(d);
    const m = d.migrations!.get(OLD)!;
    writeFileSync(
      join(dir, 'migrations.json'),
      JSON.stringify({ migrations: { [OLD]: { ...m, movedBack: true } } }),
    );
    d.migrations = new MigrationStore({ dir, provenance });
    await resumeMigrations(d);
    expect(d.migrations.get(OLD)?.state).toBe('undone');
    expect((await rec(d, s.live))!.worker).toBe(OLD);
  });

  it("after `undo_ended`, the moved keys' sandboxes and sessions answer 503 until the agent's migrate_ack", async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const sid = await session(d, 'default');
    const s = await oldSandboxes(d);
    const other = await stored(d, { worker: OLD, buildId: importedBuildId(OLD) });
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [s.live, sid, other.wsk] });
    await report(d, { event: 'migrate_ack', worker: OLD });
    await undo(d);
    await cancel(d);
    expect(d.migrations!.get(OLD)).toMatchObject({ state: 'done', undoEnded: true });
    expect(await refused(mint(d, s.live))).toMatchObject({ migrating: true });
    expect(
      sessionMigrationRefusal(
        d.migrations,
        { sessionId: sid, sandboxTemplate: 'default', sandboxBuildId: H0 },
        NOW_S,
      ),
    ).not.toBeNull();
    // A sandbox on the target whose key did not move is not held.
    const fresh = await stored(d, { worker: (await rec(d, s.live))!.worker, buildId: H0 });
    expect((await mint(d, fresh.id)).status).toBe(200);
    await report(d, { event: 'migrate_ack', worker: OLD, undo: true });
    expect((await mint(d, s.live)).status).toBe(200);
    expect(
      sessionMigrationRefusal(
        d.migrations,
        { sessionId: sid, sandboxTemplate: 'default', sandboxBuildId: H0 },
        NOW_S,
      ),
    ).toBeNull();
  });
});

describe('retiring a migrated declared worker (plan 5 Task 12, D9 step 7, D10)', () => {
  const retire = (d: TestDeps, id: string) =>
    HANDLERS.retireTemplate!(ctx({ principal: admin, params: { id }, body: {} }), d);
  const retireBuild = (d: TestDeps, id: string, build: string) =>
    HANDLERS.retireTemplateBuild!(ctx({ principal: admin, params: { id, build }, body: {} }), d);
  /** The code and the reason of a retire's refusal. */
  const held = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Body) => ({ code: e.code, reason: e.extra?.reason, message: String(e.message) }),
    );

  it('a per-host template is retired once its migration is done and acknowledged, not before; its name then answers 410 naming `default`, and the undo is refused', async () => {
    const { d } = await world();
    await start(d, { worker: OLD2 });
    expect(await held(retire(d, 'default-w2'))).toMatchObject({
      code: 'build_in_use',
      reason: 'migration_open',
      message: expect.stringMatching(/sbx_default_w2 is being migrated \(draining\)/),
    });
    await report(d, { event: 'migrated', worker: OLD2, keys: [] }, 'host-b');
    expect(d.migrations!.get(OLD2)!.state).toBe('done');
    // Done, but the agent has not acknowledged it: it may still be rolling the files forward.
    expect(await held(retire(d, 'default-w2'))).toMatchObject({
      code: 'build_in_use',
      reason: 'migration_open',
      message: expect.stringMatching(/not yet acknowledged/),
    });
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    expect((await retire(d, 'default-w2')).status).toBe(200);
    // Ruling 2's fold: the per-host id is gone, and its answer says where its sandboxes went.
    await expect(create(d, 'default-w2')).rejects.toMatchObject({
      code: 'template_retired',
      message: expect.stringMatching(
        /template 'default-w2' is retired: its worker was migrated to template 'default'; create with 'default'/,
      ),
    });
    // The point of no return: no undo once the old build is retired.
    expect(await refusal(undo(d, OLD2))).toBe('retired');
    // A bare `default` is not touched by it.
    expect((await create(d)).status).toBe(201);
  });

  it("a failed or undone migration's worker is refused: its sandboxes are back on it", async () => {
    const { d } = await world();
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrate_failed', worker: OLD2, reason: 'vmm_differs' }, 'host-b');
    expect(await held(retire(d, 'default-w2'))).toMatchObject({
      code: 'build_in_use',
      reason: 'migration_not_done',
      message: expect.stringMatching(/migration is failed: migrate it again/),
    });
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [] }, 'host-b');
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    await undo(d, OLD2);
    await report(d, { event: 'migrated', worker: OLD2, undo: true }, 'host-b');
    expect(d.migrations!.get(OLD2)!.state).toBe('undone');
    // Undone, its host still starting the old worker again: open until it acknowledges.
    expect(await held(retire(d, 'default-w2'))).toMatchObject({ reason: 'migration_open' });
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    expect(await held(retire(d, 'default-w2'))).toMatchObject({
      code: 'build_in_use',
      reason: 'migration_not_done',
      message: expect.stringMatching(/migration is undone: migrate it again/),
    });
  });

  it('the imported `default` build: refused while its migration is open; once done, retired, and `default@<it>` names where it went', async () => {
    const { d, w0, w1 } = await world();
    const old = importedBuildId(OLD);
    await start(d, { worker: OLD });
    expect(await held(retireBuild(d, 'default', old))).toMatchObject({
      code: 'build_in_use',
      reason: 'migration_open',
    });
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    await report(d, { event: 'migrate_ack', worker: OLD });
    expect((await retireBuild(d, 'default', old)).status).toBe(200);
    // The default tag moved off it (#909) to a replica, so a bare `default` spreads.
    const r = await create(d);
    expect([w0, w1]).toContain((await rec(d, (r.body as Body).id))!.worker);
    await expect(create(d, `default@${old}`)).rejects.toMatchObject({
      code: 'template_retired',
      message: expect.stringMatching(/its worker was migrated to template 'default'/),
    });
  });

  it('a declared worker whose build is retired is not migrated: the start is refused `retired`', async () => {
    const { d } = await world();
    // Never migrated and serving nothing: retired as before plan 5.
    expect((await retire(d, 'default-w2')).status).toBe(200);
    expect(await refusal(start(d, { worker: OLD2 }))).toBe('retired');
  });

  it("an undo waits on the retire's template lock and checks the old build again under it", async () => {
    const { d } = await world();
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [] }, 'host-b');
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    // A retire holding the lock between its check and its write: the undo's first look finds the
    // build registered, then the write lands while the undo waits for the lock.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const inside = new Promise<void>((r) => (locked = r));
    const retiring = templateUseLock(d.templates!).run('default-w2', async () => {
      locked();
      await held;
    });
    await inside;
    const get = d.templates!.get.bind(d.templates!);
    let looked!: () => void;
    const firstLook = new Promise<void>((r) => (looked = r));
    vi.spyOn(d.templates!, 'get').mockImplementation(async (id) => {
      const doc = await get(id);
      if (id === 'default-w2') looked();
      return doc;
    });
    const undoing = undo(d, OLD2).then(
      () => 'undone',
      (e: Body) => String(e.extra?.reason),
    );
    await firstLook;
    await d.templates!.update!('default-w2', async (c) => ({
      ...c!,
      builds: c!.builds.map((b) => ({ ...b, status: 'retired' as const })),
    }));
    release();
    await retiring;
    expect(await undoing).toBe('retired');
    expect(d.migrations!.get(OLD2)!.state).toBe('done');
  });

  it('a session still pinned to the imported build: refused before its migration is done and acknowledged, not after (review S2; such a pin selects no worker)', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: 'default' } } }),
      d,
    );
    const sid = (r.body as Body).sessionId as string;
    const old = importedBuildId(OLD);
    expect((await d.index.get(sid))!.sandboxBuildId).toBe(old);
    // Unmigrated: the pin holds the retire, as before plan 5.
    expect(await held(retireBuild(d, 'default', old))).toMatchObject({
      code: 'build_in_use',
      message: expect.stringMatching(/pinned by an active session/),
    });
    // Same-template migration whose keys never named it (M-D): its pin stays on the old build.
    await start(d, { worker: OLD });
    await report(d, { event: 'migrated', worker: OLD, keys: [] });
    expect((await d.index.get(sid))!.sandboxBuildId).toBe(old);
    expect(await held(retireBuild(d, 'default', old))).toMatchObject({ reason: 'migration_open' });
    await report(d, { event: 'migrate_ack', worker: OLD });
    expect((await retireBuild(d, 'default', old)).status).toBe(200);
  });

  /** Retires one build in the catalog directly: a retire whose write lands, its checks past. */
  const retiredUnder = (d: TestDeps, id: string, buildId: string) =>
    d.templates!.update!(id, async (c) => ({
      ...c!,
      builds: c!.builds.map((b) =>
        b.buildId === buildId ? { ...b, status: 'retired' as const } : b,
      ),
    }));

  it("the fold's start waits on the target template's lock and checks the target again under it (review S4)", async () => {
    const { d } = await world();
    // A retire of the target holding `default`'s lock, past its check (no migration yet).
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const inside = new Promise<void>((r) => (locked = r));
    const retiring = templateUseLock(d.templates!).run('default', async () => {
      locked();
      await held;
    });
    await inside;
    // The start resolves its target from one catalog read, before the lock: the write lands after.
    const list = d.templates!.list.bind(d.templates!);
    let read!: () => void;
    const resolved = new Promise<void>((r) => (read = r));
    vi.spyOn(d.templates!, 'list').mockImplementation(async () => {
      const docs = await list();
      read();
      return docs;
    });
    const starting = start(d, { worker: OLD2 }).then(
      () => 'started',
      (e: Body) => `${String(e.extra?.reason)}: ${String(e.message)}`,
    );
    await resolved;
    // host-b's kept replica: the fold's target.
    await retiredUnder(d, 'default', H1);
    release();
    await retiring;
    expect(await starting).toMatch(/^no_target: .*is retired/);
    expect(d.migrations!.get(OLD2)).toBeUndefined();
  });

  it("the fold's `migrated` checks the target is still registered, under its template's lock: else stale, and the files go back (review S4)", async () => {
    const { d } = await world();
    await start(d, { worker: OLD2 });
    const target = d.migrations!.get(OLD2)!.to.buildId;
    await retiredUnder(d, 'default', target);
    expect(await refusal(report(d, { event: 'migrated', worker: OLD2, keys: [] }, 'host-b'))).toBe(
      'stale',
    );
    expect(d.migrations!.get(OLD2)!.state).toBe('failed');
  });

  it("an open migration's target is not retired under it", async () => {
    const { d } = await world();
    await start(d, { worker: OLD });
    expect(await held(retireBuild(d, 'default', H0))).toMatchObject({
      code: 'build_in_use',
      reason: 'migration_open',
      message: expect.stringMatching(/is the target of sbx_default's migration \(draining\)/),
    });
    // Another replica, no migration's target, is retired as before.
    expect((await retireBuild(d, 'default', H1)).status).toBe(200);
  });

  it('a live sandbox still on the old worker refuses the retire, its migration done or not', async () => {
    const { d } = await world();
    await start(d, { worker: OLD2 });
    await report(d, { event: 'migrated', worker: OLD2, keys: [] }, 'host-b');
    await report(d, { event: 'migrate_ack', worker: OLD2 }, 'host-b');
    // One the rewrite never saw (written behind its back): it names the old build still.
    await stored(d, { worker: OLD2, template: 'default-w2', buildId: importedBuildId(OLD2) });
    expect(await held(retire(d, 'default-w2'))).toMatchObject({
      code: 'build_in_use',
      message: expect.stringMatching(/still serves a live sandbox/),
    });
  });
});
