import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  costMib,
  defaultCostMib,
  place,
  readinessOf,
  readinessReasonOf,
  startRetryAfterS,
  workerOverheadMib,
  type HostView,
} from '../src/activation.js';
import { EGRESS_GRACE_S } from '../src/egress-log.js';
import { CpError, writeError } from '../src/errors.js';
import { exchangeCredential } from '../src/exchange.js';
import { HANDLERS } from '../src/handlers.js';
import { MembersStore } from '../src/members.js';
import { HostLimitsStore } from '../src/host-limits.js';
import { buildSessionsKey, type CpRedisLike } from '../src/ownership.js';
import {
  holdPinnedWorker,
  HOST_STALE_S,
  HostRegistry,
  hostViewsOf,
  parseHostMemory,
  parseHostStart,
  pinsOf,
  WANTED_RECHECK_MS,
  wantedVersion,
} from '../src/host-handlers.js';
import { PREEMPT_ASK_TTL_S, PREEMPT_BUSY_S } from '../src/preemption.js';
import { ProvenanceStore, recordDigest as recordDigestOf, sha256Hex } from '../src/provenance.js';
import type { SandboxTemplate } from '../src/sandbox-config.js';
import { FileTemplateCatalog, type TemplateDoc } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY } from '../src/template-policy.js';
import {
  BUILD_HOST,
  admin,
  alice,
  bob,
  ctx,
  makeDeps,
  NOW_MS,
  seedCredential,
  type TestDeps,
} from './helpers/deps.js';
import { activationLock } from '../src/activation-lock.js';
import { MalformedOwnerRecord, MemoryBuildOwners } from '../src/build-owner.js';
import { FailoverMemory } from '../src/failover.js';
import { MemoryHostFenceStore } from '../src/host-fence.js';
import { WantedWake } from '../src/wanted-wake.js';
import { lockOn, queuedOn } from './helpers/locks.js';
import { until } from '@moca/test-utils';

const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const SPEC = JSON.parse(readFileSync(join(EX, 'django__django-11133.json'), 'utf8')) as Record<
  string,
  any
>; // eslint-disable-line @typescript-eslint/no-explicit-any
const { id: _id, image: IMAGE, schema: _s, notes: _n, ...REST } = SPEC;
const BASE_SPEC = { ...REST, source_record_digest: undefined, skip_git_identity_check: false };
const DIGEST = IMAGE.slice(IMAGE.indexOf('@') + 1);
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const hash = (c: string) => `sha256:${c.repeat(64)}`;

let seq = 0;
let now = NOW_MS;
async function setup(quotaActive = 8, declared: SandboxTemplate[] = []): Promise<TestDeps> {
  now = NOW_MS;
  const dir = mkdtempSync(join(tmpdir(), 'cp-act-'));
  const provenance = new ProvenanceStore({ dir, now: () => now });
  const d = makeDeps({
    newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
    now: () => now,
    templates: new FileTemplateCatalog({ dir, declared, provenance, now: () => now }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts: new HostRegistry(),
    presence: {
      list: async () => {
        if (attachedNow === null) throw new Error('presence unreadable');
        return attachedNow.map((w) => ({ sandboxId: w, labels: {}, capacityMax: 3 }));
      },
    },
    config: { routeProfile: 'sandbox', templateHosts: BUILD_HOST },
  });
  await d.policy!.set(
    { ...DEFAULT_POLICY, quota: { ...DEFAULT_POLICY.quota, active: quotaActive } },
    'github:admin',
  );
  return d;
}
/** The relay's attached workers; null: presence cannot be read. */
let attachedNow: string[] | null = [];
const asHost = (host: string, params: Record<string, string> = {}, body: unknown = {}) =>
  ({ ...ctx({ params: { host, ...params }, body }), host }) as ReturnType<typeof ctx> & {
    host: string;
  };

/** Creates, builds and registers template `id` with manifest hash `h` (via the host routes). */
async function registered(
  d: TestDeps,
  id: string,
  h: string,
  worker: string,
  principal = alice,
  opts: {
    another?: boolean;
    vcpus?: number;
    guestRamMb?: number;
    sourceDigest?: string;
    status?: string;
    spec?: Record<string, unknown>;
  } = {},
): Promise<void> {
  if (opts.another)
    // Another build of an existing template, from the same image with another spec.
    await HANDLERS.createTemplateBuild!(
      ctx({
        principal,
        params: { id },
        body: { image: IMAGE, spec: { ...BASE_SPEC, vcpus: opts.vcpus ?? 2 }, profile: 'base' },
      }),
      d,
    );
  else
    await HANDLERS.createTemplate!(
      ctx({ principal, body: { id, image: IMAGE, spec: opts.spec ?? BASE_SPEC, profile: 'base' } }),
      d,
    );
  const c = (await HANDLERS.hostClaimBuilds!(asHost('host-1', {}, { max: 1 }), d)).body as Body;
  await reportBuilt(d, c.builds[0].build, id, h, worker, opts);
}

/**
 * Drops the claim from template `id`'s builds: unpinned (pinsOf pins a build to its owner, else its
 * builder), so placement picks among every host that holds it. For the tests of placement between
 * several holders, which a claimed build no longer has.
 */
async function unclaim(d: TestDeps, id: string): Promise<void> {
  await d.templates!.update!(id, async (cur) => ({
    ...cur!,
    builds: cur!.builds.map(({ claim: _, ...b }) => b),
  }));
}

/** Sets the claim of template `id`'s builds to `host`: its builder, so its pin with no record. */
async function claimTo(d: TestDeps, id: string, host: string): Promise<void> {
  await d.templates!.update!(id, async (cur) => ({
    ...cur!,
    builds: cur!.builds.map((b) => ({ ...b, claim: { host, at: 0 } })),
  }));
}

/** host-1's `built` report for its claimed build `build` of template `id` (manifest hash `h`). */
async function reportBuilt(
  d: TestDeps,
  build: string,
  id: string,
  h: string,
  worker: string,
  opts: { vcpus?: number; guestRamMb?: number; sourceDigest?: string; status?: string } = {},
): Promise<void> {
  const r = (
    await HANDLERS.hostBuildReport!(
      asHost(
        'host-1',
        { build },
        {
          event: 'built',
          templateRecord: JSON.stringify({
            schema: 'moca-sbx-template/1',
            id,
            worker,
            snapshot: `${id}-x`,
            image: IMAGE,
            guest_ram_mb: opts.guestRamMb ?? 4096,
            manifest_hash: h,
          }),
          manifest: JSON.stringify({
            hash_version: 2,
            hash: h,
            guest_ram_mb: opts.guestRamMb ?? 4096,
            vcpus: opts.vcpus ?? 2,
            source_image_digest: opts.sourceDigest ?? DIGEST,
          }),
        },
      ),
      d,
    )
  ).body as Body;
  expect(r.status).toBe(opts.status ?? 'registered');
}
const inventory = (
  d: TestDeps,
  host: string,
  holds: Record<string, string>,
  activeLimit: number,
  running: string[] = [],
  memory?: Record<string, unknown>,
  /** The agent handles `preempt` (limits.preempt): a current agent by default; false, an older one. */
  preempt = true,
) =>
  HANDLERS.hostInventory!(
    asHost(
      host,
      {},
      {
        holds: Object.entries(holds).map(([manifestHash, template]) => ({
          manifestHash,
          template,
          ...(running.includes(manifestHash) ? { running: true } : {}),
        })),
        limits: { activeLimit, idleLimitSeconds: 3600, ...(preempt ? { preempt: true } : {}) },
        ...(memory ? { memory } : {}),
      },
    ),
    d,
  );
const readiness = async (d: TestDeps, id: string) =>
  ((await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id } }), d)).body as Body)
    .readiness;
const activate = (d: TestDeps, id: string, principal = alice, body: unknown = {}) =>
  HANDLERS.activateTemplate!(ctx({ principal, params: { id }, body }), d);

/**
 * Holds every `activate` record's append until `release()`: each activation, once past its
 * checks, waits inside its critical section, so without the lock a second activation reads the
 * catalog before the first one's lease is written: a real race, not a sequence.
 */
function gateActivateRecords(d: TestDeps) {
  const prov = d.provenance!;
  const orig = prov.append.bind(prov);
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let entered = 0;
  prov.append = (async (rec: Parameters<typeof orig>[0]) => {
    if (rec.kind === 'activate') {
      entered++;
      await gate;
    }
    return orig(rec);
  }) as typeof prov.append;
  const lock = lockOn('activation', activationLock(d.templates!));
  return {
    release: () => open(),
    entered: () => entered,
    held: lock.held,
  };
}
/**
 * Starts every op at once, waits until all are held at the gate, or (under the lock, where only
 * one can get there) one is at the gate and every other is held behind it on the activation lock
 * or already done (a refusal can end inside the lock, short of the gate), releases it, and answers
 * each op's outcome: 'ok' or its error code.
 */
async function race(g: ReturnType<typeof gateActivateRecords>, ops: (() => Promise<unknown>)[]) {
  let done = 0;
  const all = Promise.allSettled(ops.map((f) => f().finally(() => done++)));
  const n = ops.length;
  await until(() => g.entered() === n || (g.entered() >= 1 && g.entered() + g.held() + done >= n));
  g.release();
  return (await all).map((r) =>
    r.status === 'fulfilled' ? 'ok' : String((r.reason as { code?: string }).code ?? r.reason),
  );
}
describe('activation (§6.2-§6.3)', () => {
  it('goes inactive -> activating -> active -> deactivating -> inactive, from leases, placement and presence', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await readiness(d, 't1')).toBe('inactive');
    const r = (await activate(d, 't1')).body as Body;
    expect(r).toMatchObject({
      templateId: 't1',
      buildId: hash('1'),
      host: 'host-1',
      leaseUntil: Math.floor(now / 1000) + 3600,
    });
    expect(await readiness(d, 't1')).toBe('activating');
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
    attachedNow = ['sbx_t1'];
    expect(await readiness(d, 't1')).toBe('active');
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    expect(await readiness(d, 't1')).toBe('deactivating');
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).stop).toHaveLength(1);
    attachedNow = [];
    expect(await readiness(d, 't1')).toBe('inactive');
    const kinds = (await d.provenance!.chain('template/t1')).map((x) => x.kind);
    expect(kinds.slice(-2)).toEqual(['activate', 'deactivate']);
  });

  it('ages a lease out: no renewal, no longer wanted', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1', alice, { leaseSeconds: 120 });
    expect(await readiness(d, 't1')).toBe('activating');
    now += 121_000;
    expect(await readiness(d, 't1')).toBe('inactive');
  });

  it('renews a lease without limit, a day at most per grant', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    for (let i = 0; i < 3; i++) {
      await activate(d, 't1', alice, { leaseSeconds: 86_400 });
      now += 43_200_000;
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    }
    expect(await readiness(d, 't1')).not.toBe('inactive');
    await expect(activate(d, 't1', alice, { leaseSeconds: 86_401 })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it("clamps the default lease from the holders' idle limits, and range-checks only an explicit one", async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const idle = (host: string, holds: Record<string, string>, idleLimitSeconds: number) =>
      HANDLERS.hostInventory!(
        asHost(
          host,
          {},
          {
            holds: Object.entries(holds).map(([manifestHash, template]) => ({
              manifestHash,
              template,
            })),
            limits: { activeLimit: 2, idleLimitSeconds },
          },
        ),
        d,
      );
    const nowS = () => Math.floor(now / 1000);
    // Over a day: the default is a day, never a refusal of a request that named no lease.
    await idle('host-1', { [hash('1')]: 't1' }, 172_800);
    expect(((await activate(d, 't1')).body as Body).leaseUntil).toBe(nowS() + 86_400);
    // Under a minute: the default is a minute.
    await idle('host-1', { [hash('1')]: 't1' }, 5);
    expect(((await activate(d, 't1')).body as Body).leaseUntil).toBe(nowS() + 60);
    // Only the hosts that hold the build: another host's longer idle limit is not this build's.
    await idle('host-1', { [hash('1')]: 't1' }, 0);
    await idle('host-2', {}, 7200);
    expect(((await activate(d, 't1')).body as Body).leaseUntil).toBe(nowS() + 3600);
    // An explicit lease is the client's, and checked.
    for (const leaseSeconds of [59, 86_401, 'x', 1.5]) {
      await expect(activate(d, 't1', alice, { leaseSeconds })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  it("takes a pinned build's default lease from its pin's idle limit, not a copy holder's (host failover §6.2)", async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const idle = (host: string, idleLimitSeconds: number) =>
      HANDLERS.hostInventory!(
        asHost(
          host,
          {},
          {
            holds: [{ manifestHash: hash('1'), template: 't1' }],
            limits: { activeLimit: 2, idleLimitSeconds },
          },
        ),
        d,
      );
    const nowS = () => Math.floor(now / 1000);
    // Pinned to its builder, host-1 (600 s); host-2 holds a copy with a longer limit.
    await idle('host-1', 600);
    await idle('host-2', 7200);
    expect(((await activate(d, 't1')).body as Body).leaseUntil).toBe(nowS() + 600);
    // Unpinned: the largest over every holder, as before.
    await unclaim(d, 't1');
    expect(((await activate(d, 't1')).body as Body).leaseUntil).toBe(nowS() + 7200);
  });

  it('places by an admin-narrowed activeLimit and lease default, with no agent change (#1210)', async () => {
    const d = await setup();
    const dir = mkdtempSync(join(tmpdir(), 'cp-act-limits-'));
    d.hostLimits = new HostLimitsStore({ dir, provenance: d.provenance! });
    d.config = { ...d.config, templateHosts: [{ id: 'host-1', token: 'f'.repeat(64) }] };
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2', bob);
    // The host says 2 slots and a one-hour idle limit; the admin narrows to 1 slot and 10 minutes.
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 2);
    await HANDLERS.putHostLimits!(
      ctx({
        principal: admin,
        params: { host: 'host-1' },
        body: { activeLimit: 1, idleLimitSeconds: 600 },
      }),
      d,
    );
    const r = (await activate(d, 't1')).body as Body;
    expect(r.leaseUntil).toBe(Math.floor(now / 1000) + 600);
    expect((await activate(d, 't2', bob).catch((x) => x)).code).toBe('no_active_slot');
    // Cleared: the host's own two slots apply again, at once.
    await HANDLERS.deleteHostLimits!(ctx({ principal: admin, params: { host: 'host-1' } }), d);
    expect(((await activate(d, 't2', bob)).body as Body).host).toBe('host-1');
  });

  it('never evicts a leased build: over the limit is 409 no_active_slot with Retry-After', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2', bob);
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    await activate(d, 't1', alice, { leaseSeconds: 600 });
    const e = await activate(d, 't2', bob).catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    expect(e.retryAfterS).toBe(600);
    const res = { headersSent: false, status: 0, headers: {} as Record<string, string>, body: '' };
    writeError(
      {
        headersSent: false,
        writeHead: (st: number, h: Record<string, string>) => (
          (res.status = st),
          (res.headers = h)
        ),
        end: (b: string) => (res.body = b),
      },
      e,
    );
    expect(res.status).toBe(409);
    expect(res.headers['Retry-After']).toBe('600');
    expect(JSON.parse(res.body)).toMatchObject({
      error: 'no_active_slot',
      readiness: 'unavailable',
    });
    // The held build is untouched; once its lease ends, the other fits.
    expect((await HANDLERS.hostWanted!(asHost('host-1'), d)).body).toMatchObject({
      run: [{ template: 't1' }],
    });
    now += 601_000;
    expect((await activate(d, 't2', bob)).status).toBe(200);
  });

  it("answers Retry-After from the build's own holders: when one of their leased builds loses its last lease", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await registered(d, 't3', hash('3'), 'sbx_t3');
    await unclaim(d, 't3');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    await inventory(d, 'host-2', { [hash('3')]: 't3' }, 1);
    // A lease ending soon on another host's build frees nothing for t2.
    expect(((await activate(d, 't3', alice, { leaseSeconds: 60 })).body as Body).host).toBe(
      'host-2',
    );
    // t1 holds host-1's slot until its last lease ends (1200 s), not its first (600 s).
    await activate(d, 't1', bob, { leaseSeconds: 600 });
    await activate(d, 't1', alice, { leaseSeconds: 1200 });
    const e = await activate(d, 't2', bob).catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    expect(e.retryAfterS).toBe(1200);
  });

  it('never evicts for a lease taken in the same second: the tie on since does not reorder placement', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2', bob);
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    expect((await activate(d, 't2', bob)).status).toBe(200);
    const e = await activate(d, 't1', alice).catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    expect((await HANDLERS.hostWanted!(asHost('host-1'), d)).body).toMatchObject({
      run: [{ template: 't2' }],
    });
  });

  it('refuses a build no host holds as template_unavailable, and a draft build too', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // An inventory after the registration that does not list it (one in the same second may have
    // been sent before it: a wait, host-flow.test.ts).
    now += 1000;
    await inventory(d, 'host-1', {}, 2);
    expect(await activate(d, 't1').catch((x) => x.code)).toBe('template_unavailable');
    await HANDLERS.createTemplate!(
      ctx({
        principal: alice,
        body: { id: 'draft', image: IMAGE, spec: BASE_SPEC, profile: 'base' },
      }),
      d,
    );
    expect(await activate(d, 'draft').catch((x) => x.code)).toBe('template_unavailable');
  });

  it('activates a build by its handle or its build id, as every route that names a build', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1_b2', alice, { another: true, vcpus: 4 });
    await registered(d, 't1', hash('3'), 'sbx_t1_b3', alice, { another: true, vcpus: 8 });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't1', [hash('3')]: 't1' }, 3);
    const builds = (await d.templates!.get('t1'))!.builds;
    const [two, three] = [2, 3].map((n) => builds.find((b) => b.buildId === hash(`${n}`)));
    expect(two!.handle).toMatch(/^b-[0-9a-f]{26}$/);
    // The handle `templates create` answers (the route's `build`), and the registered build's id.
    const byHandle = (await activate(d, 't1', alice, { build: two!.handle })).body as Body;
    expect(byHandle).toMatchObject({ templateId: 't1', buildId: hash('2'), host: 'host-1' });
    const byId = (await activate(d, 't1', alice, { build: hash('1') })).body as Body;
    expect(byId).toMatchObject({ templateId: 't1', buildId: hash('1'), host: 'host-1' });
    // A reference that names no build is refused as before.
    for (const build of [`b-${'0'.repeat(26)}`, hash('9'), 'nope'])
      expect(await activate(d, 't1', alice, { build }).catch((x) => x.code)).toBe(
        'template_unavailable',
      );
    // A retired build is gone, by its handle as by its build id.
    await HANDLERS.retireTemplateBuild!(
      ctx({ principal: alice, params: { id: 't1', build: three!.handle! } }),
      d,
    );
    expect(await activate(d, 't1', alice, { build: three!.handle }).catch((x) => x.code)).toBe(
      'template_retired',
    );
    expect(await activate(d, 't1', alice, { build: hash('3') }).catch((x) => x.code)).toBe(
      'template_retired',
    );
  });

  it('names an active limit of 0 on every holder (SBX_ACTIVE_LIMIT unset) in its refusal', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 0);
    const e = await activate(d, 't1').catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    expect(e.message).toBe(
      'every host holding this build has an active limit of 0 (SBX_ACTIVE_LIMIT unset in its host-agent.env), so it runs no template worker: an operator sets it',
    );
    // A host at a limit above 0 answers as before.
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    await activate(d, 't1');
    expect((await activate(d, 't2').catch((x) => x)).message).toBe(
      'every host holding this build is at its active limit with leased builds or builds kept active',
    );
  });

  it('names an unpinned build whose every holder is draining in its refusal: holders_draining (review 5060982369)', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await unclaim(d, 't1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 4);
    d.hosts!.setDrain('host-1', { graceSeconds: 120, by: 'github:admin', since: 0 });
    const e = await activate(d, 't1').catch((x) => x);
    expect(e).toMatchObject({
      code: 'no_active_slot',
      message:
        'every host holding this build is draining for maintenance: it is placed again once an operator undrains one',
      extra: { readiness: 'unavailable', reason: 'holders_draining' },
      retryAfterS: 60,
    });
    // Undrained, it is placed.
    d.hosts!.setDrain('host-1', undefined);
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-1');
  });

  it('judges the active limit of 0 by the host the build is pinned to, not a copy elsewhere (host failover §6.2)', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // Built on host-1 (its pin), whose limit is 0; host-2 holds a copy and has room.
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 0);
    await inventory(d, 'host-2', { [hash('1')]: 't1' }, 4);
    const e = await activate(d, 't1').catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    expect(e.message).toBe(
      'every host holding this build has an active limit of 0 (SBX_ACTIVE_LIMIT unset in its host-agent.env), so it runs no template worker: an operator sets it',
    );
  });

  it("caps a subject's active builds at quota.active", async () => {
    const d = await setup(1);
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 4);
    await activate(d, 't1');
    const e = await activate(d, 't2').catch((x) => x);
    expect(e.code).toBe('quota_exceeded');
    expect(e.extra).toEqual({ quota: 'active' });
    expect((await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body).toMatchObject({
      active: { limit: 1, used: 1 },
    });
  });

  // #1066 step 4: an operator stops new work before a restart. The refusal has to leave no lease
  // and write no record, so the drain it is for cannot be undone by the attempt that was refused.
  it('takes no lease, and writes no record, while the policy holds maintenance', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await d.policy!.update((cur) => ({ ...cur, maintenance: true }), 'github:admin');
    const e = await activate(d, 't1').catch((x) => x);
    expect(e.code).toBe('maintenance');
    expect(e.retryAfterS).toBe(30);
    expect(await readiness(d, 't1')).toBe('inactive');
    expect((await d.provenance!.chain('template/t1')).map((x) => x.kind)).not.toContain('activate');
    // A session create takes its first-use lease through the same funnel, so it is refused too: no
    // path starts a build on a host while an operator drains.
    await seedCredential(d);
    const se = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: 't1' } } }),
      d,
    ).catch((x) => x);
    expect(se.code).toBe('maintenance');
    expect(se.retryAfterS).toBe(30);
    expect(await readiness(d, 't1')).toBe('inactive');
    // A release still works with it set, which is what lets an operator drain rather than wait.
    expect(
      (
        await HANDLERS.deactivateTemplate!(
          ctx({ principal: alice, params: { id: 't1' }, body: {} }),
          d,
        )
      ).status,
    ).toBe(200);
    // Cleared, the same call leases as ever.
    await d.policy!.update((cur) => ({ ...cur, maintenance: false }), 'github:admin');
    expect((await activate(d, 't1')).status).toBe(200);
  });

  it("keeps a shared build wanted while another subject's lease stands", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1', alice);
    await activate(d, 't1', bob);
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    expect(await readiness(d, 't1')).toBe('active');
  });

  it('fills the hosts block from the agents: limits, use, disk', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const b = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(b.hosts).toEqual([
      {
        id: 'host-1',
        active: { limit: 2, used: 1 },
        idleLimitSeconds: 3600,
        disk: { freeGb: 0, floorGb: 0 },
      },
    ]);
  });

  it('keeps a running build on its host: an earlier lease ending moves nothing', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await registered(d, 't3', hash('3'), 'sbx_t3');
    for (const t of ['t1', 't2']) await unclaim(d, t);
    const both = { [hash('1')]: 't1', [hash('2')]: 't2' };
    await inventory(d, 'host-1', { ...both, [hash('3')]: 't3' }, 1);
    await inventory(d, 'host-2', both, 1);
    expect(((await activate(d, 't2', bob)).body as Body).host).toBe('host-1');
    now += 1000;
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-2');
    const report = (host: string, h: string, event: string) =>
      HANDLERS.hostWorkerReport!(asHost(host, {}, { buildId: h, event }), d);
    await report('host-1', hash('2'), 'attached');
    await report('host-2', hash('1'), 'attached');
    // t2's lease ends: t1 stays on host-2, which runs it; host-1 is told to stop t2, not to run t1.
    await HANDLERS.deactivateTemplate!(ctx({ principal: bob, params: { id: 't2' }, body: {} }), d);
    expect((await HANDLERS.hostWanted!(asHost('host-2'), d)).body).toMatchObject({
      run: [{ template: 't1' }],
    });
    const w1 = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w1.run).toEqual([]);
    expect(w1.stop).toContainEqual({ template: 't2', buildId: hash('2'), worker: 'sbx_t2' });
    await report('host-1', hash('2'), 'detached');
    // host-1's slot is free for a build only it holds; the hosts block counts what each runs.
    expect(((await activate(d, 't3')).body as Body).host).toBe('host-1');
    const hb = ((await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body).hosts;
    expect(hb.map((h: Body) => [h.id, h.active.used])).toEqual([
      ['host-1', 1],
      ['host-2', 1],
    ]);
  });

  it("counts a draining worker against its host's activeLimit until its last sandbox ends", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    const holds = { [hash('1')]: 't1', [hash('2')]: 't2' };
    await inventory(d, 'host-1', holds, 1);
    await activate(d, 't1');
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
      d,
    );
    const sb = (
      await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d)
    ).body as Body;
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    // t1 has no lease but drains a live sandbox: never stopped, and it keeps host-1's one slot.
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect([...w.run, ...w.stop].map((x: Body) => x.template)).not.toContain('t1');
    expect((await activate(d, 't2', bob).catch((x) => x)).code).toBe('no_active_slot');
    // Its last sandbox ends: it is to stop, and its slot is free.
    await HANDLERS.deleteSandbox!(ctx({ principal: alice, params: { id: sb.id } }), d);
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).stop).toContainEqual({
      template: 't1',
      buildId: hash('1'),
      worker: 'sbx_t1',
    });
    expect(((await activate(d, 't2', bob)).body as Body).host).toBe('host-1');
  });

  it("stops a host's copy of a leased build that another host runs and is placed on", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const holds = { [hash('1')]: 't1' };
    await inventory(d, 'host-1', holds, 2, [hash('1')]);
    await inventory(d, 'host-2', holds, 2, [hash('1')]);
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-1');
    expect((await HANDLERS.hostWanted!(asHost('host-2'), d)).body).toEqual({
      run: [],
      starting: [],
      stop: [{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }],
      remove: [],
      preempt: [],
      egressSids: [],
    });
  });

  it('leaves out a host whose last inventory is older than HOST_STALE_S, until it reports again', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    for (const t of ['t1', 't2']) await unclaim(d, t);
    const both = { [hash('1')]: 't1', [hash('2')]: 't2' };
    await inventory(d, 'host-1', both, 1);
    await inventory(d, 'host-2', both, 1);
    now += (HOST_STALE_S - 60) * 1000;
    await inventory(d, 'host-2', both, 1);
    now += 61_000;
    // host-1 is silent past the limit: no placement on it, no slot of its counted, not listed.
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-2');
    expect((await activate(d, 't2').catch((x) => x)).code).toBe('no_active_slot');
    const hb = ((await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body).hosts;
    expect(hb.map((h: Body) => h.id)).toEqual(['host-2']);
    // It reports again: back in placement, its slot free for the other build.
    await inventory(d, 'host-1', both, 1);
    expect((await activate(d, 't2')).status).toBe(200);
    // Every host silent: readiness is the workers' presence alone, as before any host reported.
    now += (HOST_STALE_S + 1) * 1000;
    attachedNow = ['sbx_t1'];
    expect(await readiness(d, 't1')).toBe('active');
    expect(await readiness(d, 't2')).toBe('inactive');
  });

  it("records a repeated refusal once while the build stays in the host's run", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const refusals = async () =>
      (await d.provenance!.chain('template/t1')).filter(
        (x) => x.subject === 'host:host-1' && (x.body as Body).event === 'refused',
      ).length;
    const refuse = (reason: string) =>
      HANDLERS.hostWorkerReport!(
        asHost('host-1', {}, { buildId: hash('1'), event: 'refused', reason }),
        d,
      );
    const poll = async (reason: string) => {
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
      expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toHaveLength(1);
      return (await refuse(reason)).body as Body;
    };
    expect(await poll('worker not installed')).toEqual({ recorded: 'refused' });
    for (let i = 0; i < 3; i++)
      expect(await poll('worker not installed')).toEqual({ recorded: null });
    expect(await refusals()).toBe(1);
    // A different reason is new, and so is the same one after any other report.
    await poll('systemctl start sbx-worker@sbx_t1.service failed');
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
      d,
    );
    await poll('systemctl start sbx-worker@sbx_t1.service failed');
    expect(await refusals()).toBe(3);
    // Once the build leaves the host's run, a later refusal is a new episode, recorded.
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    await HANDLERS.hostWanted!(asHost('host-1'), d);
    await activate(d, 't1');
    await poll('systemctl start sbx-worker@sbx_t1.service failed');
    expect(await refusals()).toBe(4);
  });

  /** host-1's `refused` report for t1, with a `code` when one is given. */
  const refuseCoded = (d: TestDeps, reason: string, code?: string) =>
    HANDLERS.hostWorkerReport!(
      asHost(
        'host-1',
        {},
        { buildId: hash('1'), event: 'refused', reason, ...(code !== undefined ? { code } : {}) },
      ),
      d,
    );
  /** A registered t1 held by host-1, leased, in host-1's run. */
  const inRun = async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toHaveLength(1);
    return d;
  };
  const refusedRecords = async (d: TestDeps) =>
    (await d.provenance!.chain('template/t1')).filter(
      (x) => x.subject === 'host:host-1' && (x.body as Body).event === 'refused',
    );

  it('keeps a refusal with its code and time, and records the code', async () => {
    const d = await inRun();
    const r = await refuseCoded(d, 'worker not installed', 'not_installed');
    expect(r.body).toEqual({ recorded: 'refused' });
    expect(d.hosts!.get('host-1')!.refused![hash('1')]).toEqual({
      reason: 'worker not installed',
      code: 'not_installed',
      at: Math.floor(now / 1000),
    });
    expect((await d.provenance!.chain('template/t1')).at(-1)!.body).toMatchObject({
      event: 'refused',
      code: 'not_installed',
    });
  });

  it('judges a repeat by reason and code, and moves its time without a record', async () => {
    const d = await inRun();
    expect((await refuseCoded(d, 'worker not installed', 'not_installed')).body).toEqual({
      recorded: 'refused',
    });
    const first = Math.floor(now / 1000);
    now += 15_000;
    expect((await refuseCoded(d, 'worker not installed', 'not_installed')).body).toEqual({
      recorded: null,
    });
    expect(d.hosts!.get('host-1')!.refused![hash('1')]).toEqual({
      reason: 'worker not installed',
      code: 'not_installed',
      at: first + 15,
    });
    expect(await refusedRecords(d)).toHaveLength(1);
    // The same reason with another code is new, and so is the same reason with no code.
    expect((await refuseCoded(d, 'worker not installed', 'worker_tokens_off')).body).toEqual({
      recorded: 'refused',
    });
    expect((await refuseCoded(d, 'worker not installed')).body).toEqual({ recorded: 'refused' });
    expect(d.hosts!.get('host-1')!.refused![hash('1')]).toEqual({
      reason: 'worker not installed',
      at: first + 15,
    });
    expect(await refusedRecords(d)).toHaveLength(3);
  });

  it('drops a code it does not know', async () => {
    const d = await inRun();
    expect((await refuseCoded(d, 'worker frobbed', 'frobbed')).body).toEqual({
      recorded: 'refused',
    });
    const kept = d.hosts!.get('host-1')!.refused![hash('1')]!;
    expect(kept).toEqual({ reason: 'worker frobbed', at: Math.floor(now / 1000) });
    expect(kept).not.toHaveProperty('code');
    const rec = (await d.provenance!.chain('template/t1')).at(-1)!.body as Body;
    expect(rec).toMatchObject({ event: 'refused', reason: 'worker frobbed' });
    expect(rec).not.toHaveProperty('code');
    // A code that is not a string is dropped the same way.
    now += 1000;
    expect((await refuseCoded(d, 'worker frobbed', 7 as unknown as string)).body).toEqual({
      recorded: null,
    });
    // A code on another event is ignored: recorded, and the record carries none.
    const a = await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'attached', code: 'not_installed' }),
      d,
    );
    expect(a.body).toEqual({ recorded: 'attached' });
    const att = (await d.provenance!.chain('template/t1')).at(-1)!.body as Body;
    expect(att).toMatchObject({ event: 'attached' });
    expect(att).not.toHaveProperty('code');
    expect(d.hosts!.get('host-1')!.refused![hash('1')]).toBeUndefined();
  });

  it("reads the inventory's agentInstall, false when absent or not a boolean", async () => {
    const d = await setup();
    const send = (limits: Record<string, unknown>) =>
      HANDLERS.hostInventory!(
        asHost('host-1', {}, { holds: [], limits: { activeLimit: 2, ...limits } }),
        d,
      );
    await send({ agentInstall: true });
    expect(d.hosts!.get('host-1')!.limits.agentInstall).toBe(true);
    await send({});
    expect(d.hosts!.get('host-1')!.limits.agentInstall).toBe(false);
    await send({ agentInstall: 'yes' });
    expect(d.hosts!.get('host-1')!.limits.agentInstall).toBe(false);
    await send({ agentInstall: 1 });
    expect(d.hosts!.get('host-1')!.limits.agentInstall).toBe(false);
  });

  it("records a host's attach and detach reports for a build it holds, and refuses others", async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
      d,
    );
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'activate',
      subject: 'host:host-1',
    });
    await expect(
      HANDLERS.hostWorkerReport!(
        asHost('host-2', {}, { buildId: hash('1'), event: 'attached' }),
        d,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  // Self-serve templates §5.2: other users' leases hold the owner's allowance, so the owner frees it.
  const deactivateAs = (d: TestDeps, principal: typeof alice, body: unknown) =>
    HANDLERS.deactivateTemplate!(ctx({ principal, params: { id: 't1' }, body }), d);
  const liveSubjects = async (d: TestDeps) =>
    ((await d.templates!.get('t1'))!.builds[0]!.leases ?? [])
      .filter((l) => l.until > Math.floor(now / 1000))
      .map((l) => l.subject)
      .sort();

  it('the owner drops every lease on their own template with all: true', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1', bob);
    await activate(d, 't1', alice);
    const r = await deactivateAs(d, alice, { all: true });
    expect(r.body).toEqual({ templateId: 't1', released: 2 });
    expect(await liveSubjects(d)).toEqual([]);
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'deactivate',
      subject: alice.sub,
      body: { leases: 2, all: true },
    });
  });

  it('refuses all: true from a non-owner who is not an admin', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1', bob);
    await activate(d, 't1', alice);
    const n = (await d.provenance!.chain('template/t1')).length;
    await expect(deactivateAs(d, bob, { all: true })).rejects.toMatchObject({
      code: 'forbidden',
      message: "only the template's owner or an admin releases every lease",
    });
    // Nothing dropped, bob's own lease included, and no record.
    expect(await liveSubjects(d)).toEqual([alice.sub, bob.sub].sort());
    expect(await d.provenance!.chain('template/t1')).toHaveLength(n);
    // A non-boolean all is a bad request; all: false is bob's own release, as before.
    await expect(deactivateAs(d, bob, { all: 'yes' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect((await deactivateAs(d, bob, { all: false })).body).toMatchObject({ released: 1 });
    expect(await liveSubjects(d)).toEqual([alice.sub]);
    // An admin may, on anyone's template; its record names the admin.
    expect((await deactivateAs(d, admin, { all: true })).body).toMatchObject({ released: 1 });
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'deactivate',
      subject: admin.sub,
      body: { leases: 1, all: true },
    });
  });

  it('a sandbox on it keeps running; its worker drains', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1', alice);
    await activate(d, 't1', bob);
    const sb = (await HANDLERS.createSandbox!(ctx({ principal: bob, body: { template: 't1' } }), d))
      .body as Body;
    expect((await deactivateAs(d, alice, { all: true })).body).toMatchObject({ released: 2 });
    expect(await d.sandboxes!.get(sb.id, Math.floor(now / 1000))).toMatchObject({ id: sb.id });
    // No lease, but a live sandbox: never stopped while it runs.
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect([...w.run, ...w.stop].map((x: Body) => x.template)).not.toContain('t1');
    await HANDLERS.deleteSandbox!(ctx({ principal: bob, params: { id: sb.id } }), d);
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).stop).toContainEqual({
      template: 't1',
      buildId: hash('1'),
      worker: 'sbx_t1',
    });
  });
});

describe('a worker the host cannot start (self-serve templates §4.3)', () => {
  const refuse = (d: TestDeps, code?: string, reason = 'worker not installed', host = 'host-1') =>
    HANDLERS.hostWorkerReport!(
      asHost(host, {}, { buildId: hash('1'), event: 'refused', reason, ...(code ? { code } : {}) }),
      d,
    );
  const template = async (d: TestDeps) =>
    (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: 't1' } }), d)).body as Body;
  const build = async (d: TestDeps) => (await template(d)).builds[0] as Body;
  /** host's inventory holding t1, its agent reporting `agentInstall` when given. */
  const holds = (d: TestDeps, host = 'host-1', agentInstall?: unknown) =>
    HANDLERS.hostInventory!(
      asHost(
        host,
        {},
        {
          holds: [{ manifestHash: hash('1'), template: 't1' }],
          limits: {
            activeLimit: 2,
            idleLimitSeconds: 3600,
            ...(agentInstall !== undefined ? { agentInstall } : {}),
          },
        },
      ),
      d,
    );
  /** t1 registered, held by host-1 (and host-2 when `two`), leased, in host-1's run. */
  const leased = async (agentInstall?: unknown, two = false) => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await holds(d, 'host-1', agentInstall);
    if (two) await holds(d, 'host-2', agentInstall);
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-1');
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toHaveLength(1);
    return d;
  };

  it('reads not_installed when the host reports no agentInstall', async () => {
    const d = await leased();
    expect(await build(d)).toMatchObject({ readiness: 'activating' });
    expect((await refuse(d, 'not_installed')).body).toEqual({ recorded: 'refused' });
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
    expect(await template(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
  });

  it('reads not_installed with agentInstall true while the control plane has no worker tokens', async () => {
    const d = await leased(true);
    expect(d.hosts!.get('host-1')!.limits.agentInstall).toBe(true);
    expect(d.config.workerTokens).toBeUndefined();
    await refuse(d, 'not_installed');
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
  });

  it('keeps activating for a first install: agentInstall true and worker tokens on', async () => {
    const d = await leased(true);
    d.config.workerTokens = true;
    await refuse(d, 'not_installed');
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
    // The same host with agentInstall false: no install coming, so not_installed.
    await holds(d, 'host-1', false);
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
  });

  it('reads not_installed for worker_tokens_off whatever agentInstall says', async () => {
    const d = await leased(true);
    d.config.workerTokens = true;
    await refuse(d, 'worker_tokens_off', 'the control plane issues no worker tokens');
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
    await holds(d, 'host-1', false);
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
  });

  it('reads not_installed for not_agent_installable whatever agentInstall says', async () => {
    const d = await leased(true);
    d.config.workerTokens = true;
    await refuse(
      d,
      'not_agent_installable',
      "the worker is not named from its build's handle (W.id)",
    );
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
    await holds(d, 'host-1', false);
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
  });

  it('reads start_failed for a failed start, and for no_record', async () => {
    const d = await leased();
    await refuse(d, 'start_failed', 'systemctl start sbx-worker@sbx_t1.service failed');
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'start_failed',
    });
    expect((await refuse(d, 'no_record', 'no template record for sbx_t1')).body).toEqual({
      recorded: 'refused',
    });
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'start_failed',
    });
    // busy is no reason: the worker is expected to start once the host has room.
    await refuse(d, 'busy', 'start limit reached');
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
  });

  it("an older agent's refusal (no code) leaves readiness as today", async () => {
    const d = await leased();
    expect((await refuse(d)).body).toEqual({ recorded: 'refused' });
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
    const t = await template(d);
    expect(t.readiness).toBe('activating');
    expect(t).not.toHaveProperty('readinessReason');
  });

  it('an attached report clears the reason', async () => {
    const d = await leased();
    await refuse(d, 'not_installed');
    expect((await build(d)).readiness).toBe('unavailable');
    // An operator installs the worker; the agent's next start attaches it.
    expect(
      (
        await HANDLERS.hostWorkerReport!(
          asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
          d,
        )
      ).body,
    ).toEqual({ recorded: 'attached' });
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
    attachedNow = ['sbx_t1'];
    expect((await build(d)).readiness).toBe('active');
  });

  it('an inventory listing the build running clears the refusal; the mint issues a token', async () => {
    const d = await leased();
    // A sandbox on t1, created while its worker was attached; then the worker stops.
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    attachedNow = [];
    const mint = () =>
      HANDLERS.mintSandboxToken!(ctx({ principal: alice, params: { id }, body: {} }), d);
    await refuse(d, 'not_installed');
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'not_installed',
    });
    expect(await mint().catch((e: { code: string }) => e.code)).toBe('template_unavailable');
    // An operator runs install-host.sh, which starts the unit itself: the agent never reports
    // `attached`, its next inventory lists the build running.
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2, [hash('1')]);
    expect(d.hosts!.get('host-1')!.refused![hash('1')]).toBeUndefined();
    // Unattached (a relay restart, a reconnect): activating, not unavailable, and a wait for the
    // worker (§7.4), not a refusal; a token once it attaches.
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
    expect(await mint().catch((e: { code: string }) => e.code)).toBe('template_not_active');
    attachedNow = ['sbx_t1'];
    const m = await mint();
    expect(m.status).toBe(200);
    expect((m.body as Body).token).toEqual(expect.any(String));
  });

  it("only the placing host's refusal counts", async () => {
    const d = await leased(undefined, true);
    expect(((await HANDLERS.hostWanted!(asHost('host-2'), d)).body as Body).run).toHaveLength(0);
    expect((await refuse(d, 'not_installed', 'worker not installed', 'host-2')).body).toEqual({
      recorded: 'refused',
    });
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
    // The placing host's own refusal does count.
    await refuse(d, 'start_failed', 'systemctl start failed', 'host-1');
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'start_failed',
    });
  });

  it('an attached worker is active whatever its host last refused', async () => {
    const d = await leased();
    await refuse(d, 'not_installed');
    expect((await build(d)).readiness).toBe('unavailable');
    attachedNow = ['sbx_t1'];
    const b = await build(d);
    expect(b.readiness).toBe('active');
    expect(b).not.toHaveProperty('readinessReason');
  });

  /** A report of a new event (installed, install_failed) for t1 by host-1. */
  const report = (d: TestDeps, event: string, extra: Record<string, unknown> = {}) =>
    HANDLERS.hostWorkerReport!(asHost('host-1', {}, { buildId: hash('1'), event, ...extra }), d);
  const lastRecord = async (d: TestDeps) => (await d.provenance!.chain('template/t1')).at(-1)!;

  it('records installed and clears a stored refusal', async () => {
    const d = await leased();
    await refuse(d, 'not_installed');
    expect((await build(d)).readiness).toBe('unavailable');
    const st = d.hosts!.get('host-1')!;
    // What the host runs is left as it was: `attached` follows once the installed unit attaches.
    st.running = [hash('1')];
    expect((await report(d, 'installed')).body).toEqual({ recorded: 'installed' });
    expect(st.refused![hash('1')]).toBeUndefined();
    expect(st.running).toEqual([hash('1')]);
    expect(await lastRecord(d)).toMatchObject({
      kind: 'activate',
      subject: 'host:host-1',
      body: { buildId: hash('1'), event: 'installed' },
    });
    const b = await build(d);
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
  });

  it('reads install_failed from the report, and refuses the mint with Retry-After to the next attempt', async () => {
    const d = await leased();
    // A sandbox on t1, created while its worker was attached; then the worker is gone.
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    attachedNow = [];
    const t = Math.floor(now / 1000);
    expect((await report(d, 'install_failed', { reason: 'curl: (22) 503' })).body).toEqual({
      recorded: 'install_failed',
    });
    expect(d.hosts!.get('host-1')!.refused![hash('1')]).toEqual({
      reason: 'curl: (22) 503',
      code: 'install_failed',
      at: t,
    });
    expect(await lastRecord(d)).toMatchObject({
      kind: 'activate',
      subject: 'host:host-1',
      body: {
        buildId: hash('1'),
        event: 'install_failed',
        reason: 'curl: (22) 503',
        code: 'install_failed',
      },
    });
    expect(await build(d)).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'install_failed',
    });
    now += 100_000;
    const e = await HANDLERS.mintSandboxToken!(
      ctx({ principal: alice, params: { id }, body: {} }),
      d,
    ).catch((x: unknown) => x as { code: string; message: string; retryAfterS?: number });
    expect(e).toMatchObject({
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start yet: installing its worker on host host-1 failed (curl: (22) 503); the host tries again in 200 s`,
      retryAfterS: 200,
    });
  });

  it('records a repeated install_failed once', async () => {
    const d = await leased();
    const len = async () => (await d.provenance!.chain('template/t1')).length;
    await report(d, 'install_failed', { reason: 'curl: (22) 503' });
    const after = await len();
    const failedAt = Math.floor(now / 1000);
    const at = () => d.hosts!.get('host-1')!.refused![hash('1')]!.at;
    // A repeat within the agent's retry interval (it reports every 15 s) keeps the failed
    // attempt's time, so the mint's Retry-After counts down to the next attempt.
    for (const step of [15_000, 15_000]) {
      now += step;
      expect((await report(d, 'install_failed', { reason: 'curl: (22) 503' })).body).toEqual({
        recorded: null,
      });
      expect(at()).toBe(failedAt);
    }
    // One INSTALL_RETRY_S after the failure is the next attempt's: its time moves, still no record.
    now += 270_000;
    expect((await report(d, 'install_failed', { reason: 'curl: (22) 503' })).body).toEqual({
      recorded: null,
    });
    expect(await len()).toBe(after);
    expect(at()).toBe(Math.floor(now / 1000));
    // Another reason is a new failure: recorded.
    expect((await report(d, 'install_failed', { reason: 'install-host.sh: exit 1' })).body).toEqual(
      { recorded: 'install_failed' },
    );
    expect(await len()).toBe(after + 1);
  });

  it('refuses install_failed with no reason', async () => {
    const d = await leased();
    const before = (await d.provenance!.chain('template/t1')).length;
    for (const extra of [{}, { reason: '' }, { reason: 7 }])
      expect(
        await report(d, 'install_failed', extra).then(
          () => 'none',
          (e: { code: string }) => e.code,
        ),
        JSON.stringify(extra),
      ).toBe('invalid_request');
    expect(d.hosts!.get('host-1')!.refused?.[hash('1')]).toBeUndefined();
    expect((await d.provenance!.chain('template/t1')).length).toBe(before);
  });

  it('lists the thirteen events when refusing an unknown one', async () => {
    const d = await leased();
    const e = await report(d, 'started').catch(
      (x: unknown) => x as { code: string; message: string },
    );
    expect(e).toMatchObject({
      code: 'invalid_request',
      message:
        'event must be attached, refused, installed, install_failed, detached, removed, preempt_refused, released, drain_failed, migrate_drained, migrated, migrate_failed or migrate_ack',
    });
  });

  it('place() notes install_failed with its host, detail and time', () => {
    const doc: TemplateDoc = {
      schema: 'moca-template/1',
      id: 't1',
      owner: 'github:1',
      visibility: 'deployment',
      description: '',
      tags: { default: hash('1') },
      builds: [
        {
          buildId: hash('1'),
          status: 'registered',
          profile: 'base',
          worker: 'sbx_t1',
          spec: { tools: [] },
          createdAt: 0,
          leases: [{ subject: 'github:1', until: 10_000, since: 1 }],
        },
      ],
      createdAt: 0,
    };
    const view = (code: string): HostView => ({
      id: 'h1',
      holds: { [hash('1')]: 't1' },
      activeLimit: 2,
      refused: { [hash('1')]: { reason: 'x', code: code as 'install_failed', at: 100 } },
    });
    const p = place([doc], [view('install_failed')], 200);
    expect(p.placed.get(hash('1'))).toBe('h1');
    expect(p.failed.get(hash('1'))).toEqual({
      reason: 'install_failed',
      host: 'h1',
      detail: 'x',
      at: 100,
    });
    const b = doc.builds[0]!;
    const r = readinessOf(b, 200, p, new Map());
    expect(r).toBe('unavailable');
    expect(readinessReasonOf(b, r, p)).toBe('install_failed');
    // Attached, it is active, with no reason.
    expect(readinessOf(b, 200, p, new Map([['sbx_t1', 3]]))).toBe('active');
    // busy is no failure; nor is not_installed while the host installs itself.
    expect(place([doc], [view('busy')], 200).failed.size).toBe(0);
    expect(place([doc], [{ ...view('not_installed'), autoInstall: true }], 200).failed.size).toBe(
      0,
    );
    expect(place([doc], [view('not_installed')], 200).failed.get(hash('1'))?.reason).toBe(
      'not_installed',
    );
  });
});

describe('activation on first use (§6.4)', () => {
  const createSandbox = (d: TestDeps, body: Record<string, unknown>, principal = alice) =>
    HANDLERS.createSandbox!(ctx({ principal, body }), d);
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      const x = e as { code: string; extra?: Record<string, string>; retryAfterS?: number };
      return { code: x.code, readiness: x.extra?.readiness, retryAfterS: x.retryAfterS };
    }
    return { code: 'none' };
  };
  const leases = async (d: TestDeps, id: string) =>
    ((await d.templates!.get(id))!.builds[0]!.leases ?? []).filter(
      (l) => l.until > Math.floor(now / 1000),
    );

  it('starts the activation and answers 409 template_not_active; the retry creates once active', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await refusal(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    // The lease is the caller's, recorded as first use, and the host is asked to run it.
    expect((await leases(d, 't1')).map((l) => l.subject)).toEqual([alice.sub]);
    const rec = (await d.provenance!.chain('template/t1')).at(-1)!;
    expect(rec).toMatchObject({ kind: 'activate', body: { reason: 'first_use' } });
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
    // No sandbox was kept while waiting.
    expect(await d.sandboxes!.listByOwner(alice.sub, Math.floor(now / 1000))).toHaveLength(0);
    // Still activating: the retries wait again, without a second lease, a renewal or a record.
    const firstUse = async () =>
      (await d.provenance!.chain('template/t1')).filter((x) => x.kind === 'activate').length;
    const before = await firstUse();
    const until = (await leases(d, 't1'))[0]!.until;
    now += 30_000;
    for (let i = 0; i < 3; i++) {
      expect(await refusal(() => createSandbox(d, { template: 't1' }))).toEqual({
        code: 'template_not_active',
        readiness: 'activating',
        retryAfterS: 30,
      });
    }
    expect(await leases(d, 't1')).toHaveLength(1);
    expect((await leases(d, 't1'))[0]!.until).toBe(until);
    expect(await firstUse()).toBe(before);
    // Another subject's first use takes its own lease.
    expect((await refusal(() => createSandbox(d, { template: 't1' }, bob))).code).toBe(
      'template_not_active',
    );
    expect(await firstUse()).toBe(before + 1);
    attachedNow = ['sbx_t1'];
    const r = await createSandbox(d, { template: 't1' });
    expect(r.status).toBe(201);
    expect((r.body as Body).buildId).toBe(hash('1'));
  });

  /** A refusal with its reason, message and Retry-After. */
  const refusedWhy = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      const x = e as {
        code: string;
        message: string;
        extra?: Record<string, string>;
        retryAfterS?: number;
      };
      return {
        code: x.code,
        message: x.message,
        readiness: x.extra?.readiness,
        reason: x.extra?.reason,
        retryAfterS: x.retryAfterS,
      };
    }
    return { code: 'none' };
  };
  const leasesOf = async (d: TestDeps, id: string, sub: string) =>
    (await leases(d, id)).filter((l) => l.subject === sub);

  it('refuses at once, with no lease, a build whose host cannot start its worker', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    expect(await refusal(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    expect((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).toMatchObject({
      run: [{ buildId: hash('1') }],
    });
    await HANDLERS.hostWorkerReport!(
      asHost(
        'host-1',
        {},
        {
          buildId: hash('1'),
          event: 'refused',
          reason: 'worker not installed',
          code: 'not_installed',
        },
      ),
      d,
    );
    const unavailable = {
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start: its worker is not installed on host host-1; an operator installs it`,
      readiness: 'unavailable',
      reason: 'not_installed',
      retryAfterS: undefined,
    };
    const chain = (await d.provenance!.chain('template/t1')).length;
    const until = (await leasesOf(d, 't1', alice.sub))[0]!.until;
    now += 30_000;
    expect(await refusedWhy(() => createSandbox(d, { template: 't1' }))).toEqual(unavailable);
    // Bob holds no lease of his: refused the same, and none is taken for him.
    expect(await refusedWhy(() => createSandbox(d, { template: 't1' }, bob))).toEqual(unavailable);
    expect(await leasesOf(d, 't1', bob.sub)).toHaveLength(0);
    expect((await leasesOf(d, 't1', alice.sub))[0]!.until).toBe(until);
    // A session's create goes through the same gate.
    expect(
      await refusedWhy(() =>
        HANDLERS.createSession!(
          ctx({ principal: alice, body: { sandbox: { template: 't1' } } }),
          d,
        ),
      ),
    ).toEqual(unavailable);
    // Nothing stored, nothing recorded.
    const nowSec = Math.floor(now / 1000);
    expect(await d.sandboxes!.listByOwner(alice.sub, nowSec)).toHaveLength(0);
    expect(await d.sandboxes!.listByOwner(bob.sub, nowSec)).toHaveLength(0);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
    // Its worker installed and attached: the create succeeds.
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
      d,
    );
    attachedNow = ['sbx_t1'];
    expect((await createSandbox(d, { template: 't1' })).status).toBe(201);
  });

  it("a session create refuses a worker that won't start, taking no lease", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d, bob.sub);
    // Alice's lease places t1 on host-1; its agent can't start the worker (not installed).
    await activate(d, 't1');
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toHaveLength(1);
    await HANDLERS.hostWorkerReport!(
      asHost(
        'host-1',
        {},
        {
          buildId: hash('1'),
          event: 'refused',
          reason: 'worker not installed',
          code: 'not_installed',
        },
      ),
      d,
    );
    const before = await leases(d, 't1');
    const chain = (await d.provenance!.chain('template/t1')).length;
    // Bob, holding no lease, creates a session on t1: refused at once, as a sandbox create is.
    const session = (sandbox: Record<string, unknown>) =>
      HANDLERS.createSession!(ctx({ principal: bob, body: { sandbox } }), d);
    const unavailable = {
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start: its worker is not installed on host host-1; an operator installs it`,
      readiness: 'unavailable',
      reason: 'not_installed',
      retryAfterS: undefined,
    };
    expect(await refusedWhy(() => session({ template: 't1' }))).toEqual(unavailable);
    expect(await refusedWhy(() => session({ template: 't1', activate: false }))).toEqual(
      unavailable,
    );
    // No lease taken for Bob, Alice's as it was, nothing recorded.
    expect(await leasesOf(d, 't1', bob.sub)).toHaveLength(0);
    expect(await leases(d, 't1')).toEqual(before);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
  });

  it('still waits on a build that is only activating, and on install_failed answers Retry-After', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await refusal(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    await HANDLERS.hostWanted!(asHost('host-1'), d);
    // An older agent's refusal (no code), or a busy one: still activating, still waiting.
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'refused', reason: 'not installed' }),
      d,
    );
    expect(await refusal(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    // The install failed (the host's report): refused at once, with the time to the agent's next
    // attempt.
    await HANDLERS.hostWorkerReport!(
      asHost(
        'host-1',
        {},
        { buildId: hash('1'), event: 'install_failed', reason: 'curl: (22) 503' },
      ),
      d,
    );
    now += 100_000;
    const nowSec = Math.floor(now / 1000);
    expect(await refusedWhy(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start yet: installing its worker on host host-1 failed (curl: (22) 503); the host tries again in 200 s`,
      readiness: 'unavailable',
      reason: 'install_failed',
      retryAfterS: 200,
    });
    // Leased, every holder reporting a wrong memory file: refused at once too (it was
    // template_not_active).
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'detached' }),
      d,
    );
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2, [], { memfileMismatch: [hash('1')] });
    expect(await refusedWhy(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_unavailable',
      message:
        "every host holding this build reports its memory file missing or not the guest's size (rebuild it)",
      readiness: 'unavailable',
      reason: 'memfile_mismatch',
      retryAfterS: undefined,
    });
    expect(await d.sandboxes!.listByOwner(alice.sub, nowSec)).toHaveLength(0);
  });

  it('gates a session on its template the same way, and records the build it resolved (combined spec §3.4)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    const session = (sandbox: Record<string, unknown>) =>
      HANDLERS.createSession!(ctx({ principal: alice, body: { sandbox } }), d);
    // A self-serve template, in no static SH_SANDBOX_TEMPLATES list: the catalog resolves it.
    expect(d.config.sessionTemplates?.some((t) => t.id === 't1') ?? false).toBe(false);
    expect(await refusal(() => session({ template: 't1', activate: false }))).toMatchObject({
      code: 'template_not_active',
      readiness: 'inactive',
    });
    expect(await leases(d, 't1')).toHaveLength(0);
    expect(await refusal(() => session({ template: 't1' }))).toMatchObject({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    expect(await leases(d, 't1')).toHaveLength(1);
    attachedNow = ['sbx_t1'];
    const r = await session({ template: `t1@${hash('1')}` });
    expect(r.status).toBe(201);
    const sid = (r.body as Body).sessionId as string;
    const got = (await HANDLERS.getSession!(ctx({ principal: alice, params: { id: sid } }), d))
      .body as Body;
    expect(got).toMatchObject({
      sandboxTemplate: 't1',
      sandboxBuildId: hash('1'),
      templateManifestHash: hash('1'),
    });
    // The exchange hands the data plane that build, so the turn runs only on its workers.
    const tok = (r.body as Body).token as string;
    const ex = await exchangeCredential(tok, d);
    expect(ex).toMatchObject({ sandboxTemplate: 't1', sandboxBuildId: hash('1') });
    expect(await refusal(() => session({ template: 'nope' }))).toMatchObject({
      code: 'unknown_template',
    });
    expect(await refusal(() => session({ template: 't1', activate: 'no' }))).toMatchObject({
      code: 'invalid_request',
    });
  });

  it("a pinned session's seed is its build's own spec.seed, and says so", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    await activate(d, 't1');
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: `t1@${hash('1')}` } } }),
      d,
    );
    expect(r.status).toBe(201);
    // The seed is the pinned build's own spec.seed, not the env list's (t1 is in none).
    const ex = await exchangeCredential((r.body as Body).token as string, d);
    expect(ex).toMatchObject({
      sandboxTemplate: 't1',
      sandboxBuildId: hash('1'),
      sandboxSeed: SPEC.seed,
      sandboxSeedSource: 'build',
    });
    expect(SPEC.seed).toMatch(/\S/);
  });

  it("a pinned session's span is on its build's chain: created, then deleted (§7.1)", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    await activate(d, 't1');
    const act = (await d.provenance!.chain('template/t1'))
      .filter((x) => x.kind === 'activate')
      .at(-1)!;
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: `t1@${hash('1')}` } } }),
      d,
    );
    expect(r.status).toBe(201);
    const sid = (r.body as Body).sessionId as string;
    const created = (await d.provenance!.chain('template/t1')).at(-1)!;
    expect(created).toMatchObject({
      kind: 'session',
      subject: alice.sub,
      body: {
        sessionId: sid,
        buildId: hash('1'),
        templateManifestHash: hash('1'),
        lease: recordDigestOf(act),
        state: 'created',
      },
    });
    // Its end, on the same chain, once.
    now += 5000;
    await HANDLERS.deleteSession!(ctx({ principal: alice, params: { id: sid } }), d);
    const ended = (await d.provenance!.chain('template/t1')).at(-1)!;
    expect(ended).toMatchObject({
      kind: 'session',
      subject: alice.sub,
      body: {
        sessionId: sid,
        buildId: hash('1'),
        state: 'terminated',
        reason: 'deleted',
        endedAt: Math.floor(now / 1000),
      },
    });
    expect(
      (await d.provenance!.chain('template/t1')).filter((x) => x.kind === 'session'),
    ).toHaveLength(2);
  });

  it('a session with no lease cites none, and an untemplated session writes no record', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await seedCredential(d);
    // No host agent has reported: no activation gate, so no lease.
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: 't1' } } }),
      d,
    );
    expect(r.status).toBe(201);
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'session',
      body: { lease: null, state: 'created' },
    });
    const before = (await d.provenance!.chain('template/t1')).length;
    const plain = await HANDLERS.createSession!(ctx({ principal: alice, body: {} }), d);
    expect(plain.status).toBe(201);
    await HANDLERS.deleteSession!(
      ctx({ principal: alice, params: { id: (plain.body as Body).sessionId as string } }),
      d,
    );
    expect(await d.provenance!.chain('template/t1')).toHaveLength(before);
  });

  it("an imported build's session: a null manifest hash at create, and its end record", async () => {
    const d = await setup(8, [{ id: 'py', worker: 'sbx_py', description: 'py', tools: [] }]);
    attachedNow = ['sbx_py'];
    await seedCredential(d);
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: 'py' } } }),
      d,
    );
    expect(r.status).toBe(201);
    const sid = (r.body as Body).sessionId as string;
    const created = (await d.provenance!.chain('template/py')).at(-1)!;
    expect(created).toMatchObject({
      kind: 'session',
      body: { sessionId: sid, templateManifestHash: null, lease: null, state: 'created' },
    });
    expect((created.body as Body).buildId).toMatch(/^imported:[0-9a-f]{12}$/);
    await HANDLERS.deleteSession!(ctx({ principal: alice, params: { id: sid } }), d);
    const records = (await d.provenance!.chain('template/py')).filter((x) => x.kind === 'session');
    expect(records.map((x) => (x.body as Body).state)).toEqual(['created', 'terminated']);
    expect(records[1].body).toMatchObject({
      sessionId: sid,
      buildId: (created.body as Body).buildId,
      reason: 'deleted',
    });
  });

  it('a session record that cannot be written is logged; the create and the delete stand', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await seedCredential(d);
    const append = d.provenance!.append.bind(d.provenance!);
    d.provenance!.append = (async (rec: Parameters<typeof append>[0]) => {
      if (rec.kind === 'session') throw new Error('EIO');
      return append(rec);
    }) as typeof append;
    const logged: string[] = [];
    const err = console.error;
    console.error = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
    try {
      const r = await HANDLERS.createSession!(
        ctx({ principal: alice, body: { sandbox: { template: 't1' } } }),
        d,
      );
      expect(r.status).toBe(201);
      const sid = (r.body as Body).sessionId as string;
      const del = await HANDLERS.deleteSession!(ctx({ principal: alice, params: { id: sid } }), d);
      expect(del.status).toBe(204);
      expect(await d.index.get(sid)).toBeNull();
      expect(logged.filter((l) => l.includes('session record write failed'))).toHaveLength(2);
    } finally {
      console.error = err;
    }
  });

  it('a build without a seed sends none, even where the env list declares one', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1', alice, { spec: { ...BASE_SPEC, seed: '' } });
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    await activate(d, 't1');
    const declared = {
      ...d,
      config: {
        ...d.config,
        sessionTemplates: [
          { id: 't1', worker: 'sbx_t1', description: '', tools: [], seed: 'echo env' },
        ],
      },
    };
    const r = await HANDLERS.createSession!(
      ctx({ principal: alice, body: { sandbox: { template: 't1' } } }),
      declared,
    );
    expect(r.status).toBe(201);
    const ex = await exchangeCredential((r.body as Body).token as string, declared);
    expect(ex).toMatchObject({ sandboxTemplate: 't1', sandboxBuildId: hash('1') });
    expect(ex).not.toHaveProperty('sandboxSeed');
    expect(ex).not.toHaveProperty('sandboxSeedSource');
  });

  it('on combined, a session create by a subject not enrolled never takes a lease (spec §3.2, §3.4)', async () => {
    const d = await setup();
    d.config.routeProfile = 'combined';
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    const outsider = { ...alice, sub: 'github:5555', tenant: 'github:5555' } as typeof alice;
    await seedCredential(d, outsider.sub);
    const session = (principal: typeof alice, sandbox: Record<string, unknown>) =>
      HANDLERS.createSession!(ctx({ principal, body: { sandbox } }), d);
    // Nobody is starting it: refused, as the activate route would refuse this subject; no lease.
    expect(await refusal(() => session(outsider, { template: 't1' }))).toMatchObject({
      code: 'not_enrolled',
      readiness: 'inactive',
    });
    // activate: false answers as for anyone: 409, nothing started.
    expect(
      await refusal(() => session(outsider, { template: 't1', activate: false })),
    ).toMatchObject({ code: 'template_not_active', readiness: 'inactive' });
    expect(await leases(d, 't1')).toHaveLength(0);
    // An enrolled subject's lease starts it: the outsider waits on it, still taking none.
    await activate(d, 't1', alice);
    expect(await refusal(() => session(outsider, { template: 't1' }))).toMatchObject({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    expect((await leases(d, 't1')).map((l) => l.subject)).toEqual([alice.sub]);
    // Once active, its session is created.
    attachedNow = ['sbx_t1'];
    expect((await session(outsider, { template: 't1' })).status).toBe(201);
    expect((await leases(d, 't1')).map((l) => l.subject)).toEqual([alice.sub]);
  });

  it("keeps a pinned session's worker while its turns go on, past the first-use lease", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    d.config.sessionTokenTtlSeconds = 86_400; // one token for every turn below
    const session = () =>
      HANDLERS.createSession!(ctx({ principal: alice, body: { sandbox: { template: 't1' } } }), d);
    expect((await refusal(session)).code).toBe('template_not_active');
    attachedNow = ['sbx_t1'];
    const r = await session();
    expect(r.status).toBe(201);
    const tok = (r.body as Body).token as string;
    const t0 = now;
    const wanted = async (atS: number) => {
      now = t0 + atS * 1000;
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2, [hash('1')]);
      return (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    };
    const stopped = (w: Body) => w.stop.some((x: Body) => x.buildId === hash('1'));
    // A turn shortly before the first-use lease (3600 s) runs out holds the worker for 3600 s more.
    now = t0 + 3000 * 1000;
    await exchangeCredential(tok, d);
    expect(await leases(d, 't1')).toHaveLength(1);
    expect(stopped(await wanted(4000))).toBe(false);
    expect(await leases(d, 't1')).toHaveLength(0);
    // Another turn renews the hold.
    now = t0 + 6000 * 1000;
    await exchangeCredential(tok, d);
    expect(stopped(await wanted(9000))).toBe(false);
    // No turn for the hold's length: the worker stops, as an unleased one does.
    expect(stopped(await wanted(9700))).toBe(true);
  });

  it("holds a pinned session's worker for its pin's idle limit, not a copy holder's (host failover §6.2)", async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const idle = (host: string, idleLimitSeconds: number) =>
      HANDLERS.hostInventory!(
        asHost(
          host,
          {},
          {
            holds: [{ manifestHash: hash('1'), template: 't1' }],
            limits: { activeLimit: 2, idleLimitSeconds },
          },
        ),
        d,
      );
    // Pinned to its builder, host-1 (600 s); host-2 holds a copy with a longer limit.
    await idle('host-1', 600);
    await idle('host-2', 7200);
    const nowS = Math.floor(now / 1000);
    const turn = () => holdPinnedWorker({ owner: alice.sub, sandboxBuildId: hash('1') }, d);
    await turn();
    expect(d.hosts!.sessionWorkers(nowS + 599)).toEqual(['sbx_t1']);
    // A later turn of the hold (no catalog read) keeps the pin's limit.
    await turn();
    expect(d.hosts!.sessionWorkers(nowS + 599)).toEqual(['sbx_t1']);
    expect(d.hosts!.sessionWorkers(nowS + 600)).toEqual([]);
    // Unpinned: the largest over every holder, as before (the hold above ran out, so this turn
    // reads the catalog again).
    await unclaim(d, 't1');
    await turn();
    expect(d.hosts!.sessionWorkers(nowS + 7199)).toEqual(['sbx_t1']);
  });

  it('keeps no worker for the turns of a subject not enrolled: it stops once the leases end', async () => {
    const d = await setup();
    d.config.routeProfile = 'combined';
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    const outsider = { ...alice, sub: 'github:5555', tenant: 'github:5555' } as typeof alice;
    await seedCredential(d, outsider.sub);
    d.config.sessionTokenTtlSeconds = 86_400;
    // An enrolled subject's lease starts it; the outsider's session is created once it is active.
    await activate(d, 't1', alice);
    attachedNow = ['sbx_t1'];
    const r = await HANDLERS.createSession!(
      ctx({ principal: outsider, body: { sandbox: { template: 't1' } } }),
      d,
    );
    expect(r.status).toBe(201);
    const tok = (r.body as Body).token as string;
    const t0 = now;
    const wanted = async (atS: number) => {
      now = t0 + atS * 1000;
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2, [hash('1')]);
      return (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    };
    const stopped = (w: Body) => w.stop.some((x: Body) => x.buildId === hash('1'));
    // Its turns run while the worker is up, but extend nothing.
    for (const atS of [3000, 3500]) {
      now = t0 + atS * 1000;
      expect(await exchangeCredential(tok, d)).toMatchObject({ sandboxBuildId: hash('1') });
    }
    expect(stopped(await wanted(3550))).toBe(false); // the lease still stands
    expect(stopped(await wanted(3700))).toBe(true); // no lease left, and no hold
  });

  // Enrollment through the API counts on combined as the allow list does, at each request.
  const withMembers = (d: TestDeps) => {
    const admin = { ...alice, sub: 'github:9', tenant: 'github:9', roles: ['admin'] };
    const members = new MembersStore({
      dir: mkdtempSync(join(tmpdir(), 'cp-act-members-')),
      provenance: d.provenance!,
      bootstrap: { allowed: [alice.sub], admins: [admin.sub] },
    });
    d.members = members;
    const set = async (subject: string, enrolled: boolean) =>
      enrolled
        ? HANDLERS.enrollSubject!(
            ctx({ principal: admin, params: { subject }, body: { enrolled: true } }),
            d,
          )
        : HANDLERS.unenrollSubject!(ctx({ principal: admin, params: { subject } }), d);
    // The router's per-request step (server.ts), for a handler called directly.
    const asRequest = async (p: typeof alice) => ({
      ...p,
      ...(await members.membershipNow(p.sub, Math.floor(now / 1000))),
    });
    return { set, asRequest };
  };

  it('on combined, a session create by a subject enrolled through the API takes a lease', async () => {
    const d = await setup();
    d.config.routeProfile = 'combined';
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    const outsider = { ...alice, sub: 'github:5555', tenant: 'github:5555' } as typeof alice;
    await seedCredential(d, outsider.sub);
    const { set, asRequest } = withMembers(d);
    await set(outsider.sub, true);
    // Enrolled by the store, it starts the build itself, as an allow-listed subject would.
    expect(
      await refusal(async () =>
        HANDLERS.createSession!(
          ctx({ principal: await asRequest(outsider), body: { sandbox: { template: 't1' } } }),
          d,
        ),
      ),
    ).toMatchObject({ code: 'template_not_active', readiness: 'activating' });
    expect((await leases(d, 't1')).map((l) => l.subject)).toEqual([outsider.sub]);
  });

  it("on combined, a turn holds the worker for a subject enrolled through the API, until it's unenrolled", async () => {
    const d = await setup();
    d.config.routeProfile = 'combined';
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    const outsider = { ...alice, sub: 'github:5555', tenant: 'github:5555' } as typeof alice;
    await seedCredential(d, outsider.sub);
    d.config.sessionTokenTtlSeconds = 86_400;
    const { set, asRequest } = withMembers(d);
    await set(outsider.sub, true);
    await activate(d, 't1', alice);
    attachedNow = ['sbx_t1'];
    const r = await HANDLERS.createSession!(
      ctx({ principal: await asRequest(outsider), body: { sandbox: { template: 't1' } } }),
      d,
    );
    expect(r.status).toBe(201);
    const tok = (r.body as Body).token as string;
    const t0 = now;
    const wanted = async (atS: number) => {
      now = t0 + atS * 1000;
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2, [hash('1')]);
      return (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    };
    const stopped = (w: Body) => w.stop.some((x: Body) => x.buildId === hash('1'));
    // Enrolled: a turn shortly before the leases end holds the worker past them.
    now = t0 + 3000 * 1000;
    await exchangeCredential(tok, d);
    expect(stopped(await wanted(4000))).toBe(false);
    // Unenrolled: its next turn runs but extends nothing, so the worker stops when the hold ends.
    await set(outsider.sub, false);
    now = t0 + 6000 * 1000;
    expect(await exchangeCredential(tok, d)).toMatchObject({ sandboxBuildId: hash('1') });
    expect(stopped(await wanted(6500))).toBe(false);
    expect(stopped(await wanted(6700))).toBe(true);
  });

  it('takes no lease for a session create that another check refuses', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await seedCredential(d);
    const r = await refusal(() =>
      HANDLERS.createSession!(
        ctx({
          principal: alice,
          body: { sandbox: { template: 't1' }, configRef: `sha256:${'e'.repeat(64)}` },
        }),
        d,
      ),
    );
    expect(r.code).toBe('config_bundle_not_found');
    expect(await leases(d, 't1')).toHaveLength(0);
  });

  it('with activate: false, answers 409 and starts nothing', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await refusal(() => createSandbox(d, { template: 't1', activate: false }))).toEqual({
      code: 'template_not_active',
      readiness: 'inactive',
      retryAfterS: 30,
    });
    expect(await leases(d, 't1')).toHaveLength(0);
    expect(await refusal(() => createSandbox(d, { template: 't1', activate: 'no' }))).toMatchObject(
      { code: 'invalid_request' },
    );
  });

  it('answers what activate would: no_active_slot when the host is full', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    await activate(d, 't1', bob);
    expect((await refusal(() => createSandbox(d, { template: 't2' }))).code).toBe('no_active_slot');
    expect(await leases(d, 't2')).toHaveLength(0);
  });

  it('refuses before any configured host has reported, and serves an attached worker', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    d.config.templateHosts = [{ id: 'host-1', token: 'f'.repeat(64) }];
    // No inventory from host-1 yet: refused, not left to wait at the relay; the lease is taken.
    expect(await refusal(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_not_active',
      readiness: 'activating',
      retryAfterS: 30,
    });
    expect((await leases(d, 't1')).map((l) => l.subject)).toEqual([alice.sub]);
    expect(await d.sandboxes!.listByOwner(alice.sub, Math.floor(now / 1000))).toHaveLength(0);
    // Once host-1 reports, it is asked to run the build the lease wants.
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
    // A control plane restarted under attached workers (no inventory yet) still serves them.
    d.hosts = new HostRegistry();
    attachedNow = ['sbx_t1'];
    expect((await createSandbox(d, { template: 't1' })).status).toBe(201);
  });

  it('never gates a template imported from SH_SANDBOX_TEMPLATES, beside a host-built one', async () => {
    const d = await setup(8, [{ id: 'py', worker: 'sbx_py', description: 'py', tools: [] }]);
    attachedNow = ['sbx_py'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    d.config.templateHosts = [{ id: 'host-1', token: 'f'.repeat(64) }];
    // Hosts configured, none reported yet: the imported template serves, the host-built one waits.
    expect((await createSandbox(d, { template: 'py' })).status).toBe(201);
    expect((await refusal(() => createSandbox(d, { template: 't1' }))).code).toBe(
      'template_not_active',
    );
    // After the first inventory: the imported one still serves, and is active, never deactivating.
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await readiness(d, 'py')).toBe('active');
    expect((await createSandbox(d, { template: 'py' })).status).toBe(201);
    // Its worker detached: inactive, and the create is the relay's to answer, as without hosts.
    attachedNow = [];
    expect(await readiness(d, 'py')).toBe('inactive');
    expect((await createSandbox(d, { template: 'py' })).status).toBe(201);
    // It takes no lease, so it is never placed and no host is asked to run or stop it.
    expect(await activate(d, 'py').catch((x) => x.code)).toBe('invalid_request');
    expect(await leases(d, 'py')).toHaveLength(0);
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect([...w.run, ...w.stop].map((x: Body) => x.template)).not.toContain('py');
    // The host-built one, leased by alice's first try and now attached, serves (bob: alice's
    // live-sandbox cap is spent above).
    attachedNow = ['sbx_t1'];
    expect((await createSandbox(d, { template: 't1' }, bob)).status).toBe(201);
  });

  it('changes nothing without host agents: the create succeeds as before', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // A deployment without host agents: no registry and no configured host (the configured one
    // only let the template be created, #1142).
    d.hosts = undefined;
    d.config.templateHosts = undefined;
    expect((await createSandbox(d, { template: 't1' })).status).toBe(201);
  });

  it('refuses a create on an orphaned build with 503 host_unavailable and takes no lease (host failover §6.4)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    d.config.failover = true;
    d.buildOwners = new MemoryBuildOwners();
    d.hostFence = new MemoryHostFenceStore();
    d.failover = new FailoverMemory();
    await d.buildOwners.ensure(hash('1'), 'host-1');
    await d.buildOwners.markOrphan(hash('1'), 0, now, 90_000);
    d.failover.set(hash('1'), { kind: 'wait', until: now + 60_000 });
    const e = (await createSandbox(d, { template: 't1' }).catch((x) => x)) as CpError;
    expect(e).toMatchObject({
      code: 'host_unavailable',
      retryAfterS: 60 + 30,
      extra: {
        readiness: 'unavailable',
        reason: 'host_unavailable',
        until: Math.ceil((now + 60_000) / 1000),
      },
    });
    expect(await leases(d, 't1')).toHaveLength(0);
    // Off: today's first use.
    d.config.failover = false;
    expect((await refusal(() => createSandbox(d, { template: 't1' }))).code).toBe(
      'template_not_active',
    );
  });
});

describe('the token mint on a worker that is not attached (§7.4)', () => {
  const mint = (d: TestDeps, id: string, body: Record<string, unknown> = {}) =>
    HANDLERS.mintSandboxToken!(ctx({ principal: alice, params: { id }, body }), d);
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      const x = e as {
        code: string;
        message: string;
        extra?: Record<string, string>;
        retryAfterS?: number;
      };
      return {
        code: x.code,
        message: x.message,
        readiness: x.extra?.readiness,
        reason: x.extra?.reason,
        retryAfterS: x.retryAfterS,
      };
    }
    return { code: 'none' };
  };
  const refuse = (d: TestDeps, code: string, reason = 'worker not installed') =>
    HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'refused', reason, code }),
      d,
    );
  const nowS = () => Math.floor(now / 1000);
  const leasesOf = async (d: TestDeps) => (await d.templates!.get('t1'))!.builds[0]!.leases ?? [];
  /**
   * t1 leased and in host-1's run; a sandbox on it created while its worker was attached; then the
   * worker stopped (no presence), a minute later.
   */
  const stopped = async (d0?: TestDeps) => {
    const d = d0 ?? (await setup());
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    attachedNow = [];
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toHaveLength(1);
    now += 60_000;
    return { d, id };
  };
  const writeOf = (e: unknown) => {
    const res = { status: 0, headers: {} as Record<string, string>, body: '' };
    writeError(
      {
        headersSent: false,
        writeHead: (st: number, h: Record<string, string>) => (
          (res.status = st),
          (res.headers = h)
        ),
        end: (b: string) => (res.body = b),
      },
      e,
    );
    return { ...res, json: JSON.parse(res.body) as Body };
  };

  it('refuses not_installed with 409 template_unavailable, no lease taken, nothing written', async () => {
    const { d, id } = await stopped();
    await refuse(d, 'not_installed');
    const rec = await d.sandboxes!.get(id, nowS());
    const leases = await leasesOf(d);
    const chain = (await d.provenance!.chain('template/t1')).length;
    expect(await refusal(() => mint(d, id))).toEqual({
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start: its worker is not installed on host host-1; an operator installs it`,
      readiness: 'unavailable',
      reason: 'not_installed',
      retryAfterS: undefined,
    });
    const e = await mint(d, id).catch((x) => x);
    const w = writeOf(e);
    expect(w.status).toBe(409);
    expect(w.headers['Retry-After']).toBeUndefined();
    expect(w.json).toMatchObject({
      error: 'template_unavailable',
      readiness: 'unavailable',
      reason: 'not_installed',
    });
    // No lease taken or renewed, the record (its deadline, its mode) as it was, no record appended.
    expect(await leasesOf(d)).toEqual(leases);
    expect(await d.sandboxes!.get(id, nowS())).toEqual(rec);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
  });

  it('refuses start_failed and memfile_mismatch the same way', async () => {
    const { d, id } = await stopped();
    await refuse(d, 'start_failed', 'systemctl start sbx-worker@sbx_t1.service failed');
    expect(await refusal(() => mint(d, id))).toEqual({
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start: its worker failed to start on host host-1 (systemctl start sbx-worker@sbx_t1.service failed); an operator must look at the host`,
      readiness: 'unavailable',
      reason: 'start_failed',
      retryAfterS: undefined,
    });
    const mismatch = {
      code: 'template_unavailable',
      message:
        "every host holding this build reports its memory file missing or not the guest's size (rebuild it)",
      readiness: 'unavailable',
      reason: 'memfile_mismatch',
      retryAfterS: undefined,
    };
    // The host refuses its start for a wrong memory file...
    await refuse(d, 'memfile_mismatch', 'memfile size is not guest_ram_mb');
    expect(await refusal(() => mint(d, id))).toEqual(mismatch);
    // ...or every holder's inventory lists it (the build is not placed at all).
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'detached' }),
      d,
    );
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2, [], { memfileMismatch: [hash('1')] });
    expect(await refusal(() => mint(d, id))).toEqual(mismatch);
  });

  it('refuses install_failed with Retry-After to the next attempt', async () => {
    const { d, id } = await stopped();
    // The install_failed event arrives in step 4; its refusal is kept as any other.
    d.hosts!.get('host-1')!.refused![hash('1')] = {
      reason: 'x',
      code: 'install_failed',
      at: nowS() - 100,
    };
    expect(await refusal(() => mint(d, id))).toEqual({
      code: 'template_unavailable',
      message: `template 't1' build ${hash('1')} cannot start yet: installing its worker on host host-1 failed (x); the host tries again in 200 s`,
      readiness: 'unavailable',
      reason: 'install_failed',
      retryAfterS: 200,
    });
    const w = writeOf(await mint(d, id).catch((x) => x));
    expect(w.status).toBe(409);
    expect(w.headers['Retry-After']).toBe('200');
    // Past its retry time (the agent is late): at least 1 s.
    d.hosts!.get('host-1')!.refused![hash('1')]!.at = nowS() - 400;
    expect((await refusal(() => mint(d, id))).retryAfterS).toBe(1);
  });

  it("counts install_failed's Retry-After down from the failed attempt across repeated reports", async () => {
    const { d, id } = await stopped();
    await refuse(d, 'install_failed', 'curl: (22) 503');
    expect((await refusal(() => mint(d, id))).retryAfterS).toBe(300);
    // The agent repeats the same refusal every 15 s until its next attempt: the time stays the
    // failed attempt's, so Retry-After counts down.
    now += 15_000;
    await refuse(d, 'install_failed', 'curl: (22) 503');
    expect((await refusal(() => mint(d, id))).retryAfterS).toBe(285);
    now += 15_000;
    await refuse(d, 'install_failed', 'curl: (22) 503');
    const w = writeOf(await mint(d, id).catch((x) => x));
    expect(w.headers['Retry-After']).toBe('270');
    // The next attempt fails too (INSTALL_RETRY_S after the first): a new failure, counted afresh.
    now += 270_000;
    await refuse(d, 'install_failed', 'curl: (22) 503');
    expect((await refusal(() => mint(d, id))).retryAfterS).toBe(300);
    // Other codes keep moving the time as now (the refusal's age stays current).
    await refuse(d, 'start_failed', 'systemctl start failed');
    now += 15_000;
    await refuse(d, 'start_failed', 'systemctl start failed');
    expect(d.hosts!.get('host-1')!.refused![hash('1')]!.at).toBe(nowS());
  });

  it('answers a wait for a worker expected back: activating, not_held, inactive', async () => {
    const { d, id } = await stopped();
    const wait = async () => (await refusal(() => mint(d, id))).code;
    // Activating, no refusal: a wait.
    expect(await wait()).toBe('template_not_active');
    // An older agent's refusal (no code), and a busy one: still activating.
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'refused', reason: 'not installed' }),
      d,
    );
    expect(await wait()).toBe('template_not_active');
    await refuse(d, 'busy', 'start limit reached');
    expect(await wait()).toBe('template_not_active');
    // not_held is never refused, whatever the host last said: a wait.
    await refuse(d, 'not_installed');
    expect(await wait()).toBe('template_unavailable');
    await inventory(d, 'host-1', {}, 2);
    expect(await wait()).toBe('template_not_active');
    // Inactive (no lease left): a wait, with a lease taken.
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await wait()).toBe('template_unavailable');
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    expect(await readiness(d, 't1')).toBe('inactive');
    expect(await wait()).toBe('template_not_active');
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toHaveLength(1);
  });

  it('waits for a worker expected back: a first-use lease, 409 template_not_active with Retry-After', async () => {
    const { d, id } = await stopped();
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    const rec = await d.sandboxes!.get(id, nowS());
    expect(await refusal(() => mint(d, id))).toEqual({
      code: 'template_not_active',
      message: "template 't1' is activating; its activation has started: retry after the wait",
      readiness: 'activating',
      reason: undefined,
      retryAfterS: 30,
    });
    const live = (await leasesOf(d)).filter((l) => l.until > nowS());
    expect(live.map((l) => l.subject)).toEqual([alice.sub]);
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'activate',
      subject: alice.sub,
      body: { buildId: hash('1'), reason: 'first_use' },
    });
    // The host is asked to run it; the sandbox record is as it was (no token, no slide).
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toHaveLength(1);
    expect(await d.sandboxes!.get(id, nowS())).toEqual(rec);
    // On the wire: 409, Retry-After, readiness.
    const w = writeOf(await mint(d, id).catch((x) => x));
    expect(w.status).toBe(409);
    expect(w.headers['Retry-After']).toBe('30');
    expect(w.json).toMatchObject({ error: 'template_not_active', readiness: 'activating' });
    // Once its worker attaches: a token.
    attachedNow = ['sbx_t1'];
    expect((await mint(d, id)).status).toBe(200);
  });

  it("a retry with the caller's lease takes no second lease and writes no record", async () => {
    const { d, id } = await stopped();
    const leases = await leasesOf(d);
    const chain = (await d.provenance!.chain('template/t1')).length;
    for (let i = 0; i < 3; i++) {
      now += 5_000;
      expect(await refusal(() => mint(d, id))).toMatchObject({
        code: 'template_not_active',
        readiness: 'activating',
        retryAfterS: 30,
      });
    }
    expect(await leasesOf(d)).toEqual(leases);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
  });

  it('takes no lease for a build only a host it is not pinned to holds (a copy; host failover §6.2)', async () => {
    const { d, id } = await stopped();
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    // Its builder (the pin) holds it no more; host-2 holds a copy placement never starts it on.
    await inventory(d, 'host-1', {}, 2);
    await inventory(d, 'host-2', { [hash('1')]: 't1' }, 2);
    const chain = (await d.provenance!.chain('template/t1')).length;
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toEqual([]);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
  });

  it('not_held right after a build is a wait, not a refusal', async () => {
    const { d, id } = await stopped();
    // The host's next inventory has not listed the snapshot yet.
    await inventory(d, 'host-1', {}, 2);
    expect(await refusal(() => mint(d, id))).toMatchObject({
      code: 'template_not_active',
      readiness: 'unavailable',
    });
    // Without a lease too: a wait, and no lease taken (none could be placed yet).
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    const chain = (await d.provenance!.chain('template/t1')).length;
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toEqual([]);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
    // Listed again: the wait takes its lease.
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toHaveLength(1);
  });

  it('a preempted personal build waiting for room: 409 no_active_slot with Retry-After', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('1')]);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: 't2' } }), d);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    // bob's system-wide t2 waits; t1's worker is asked, drains and is stopped.
    expect((await activate(d, 't2', bob)).body).toMatchObject({ queued: true });
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).preempt).toHaveLength(
      1,
    );
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'detached', reason: 'preempted' }),
      d,
    );
    attachedNow = [];
    // With alice's lease standing: a wait, readiness unavailable (preempted).
    expect(await refusal(() => mint(d, id))).toMatchObject({
      code: 'template_not_active',
      readiness: 'unavailable',
    });
    // Her own lease gone: the first-use lease is refused, as any personal lease that can't be placed.
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    const t2Until = (await d.templates!.get('t2'))!.builds[0]!.leases![0]!.until;
    expect(await refusal(() => mint(d, id))).toMatchObject({
      code: 'no_active_slot',
      readiness: 'unavailable',
      retryAfterS: t2Until - nowS(),
    });
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toEqual([]);
  });

  /** alice's sandbox on personal t1, its worker attached; bob's system-wide t2 waiting for room. */
  const askedRoom = async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('1')]);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: 't2' } }), d);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    expect((await activate(d, 't2', bob)).body).toMatchObject({ queued: true });
    const wanted = async () =>
      ((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).preempt as unknown[];
    expect(await wanted()).toHaveLength(1);
    return { d, id, wanted };
  };

  it("an older host (no limits.preempt) is asked nothing, and its worker's sandbox mints as before", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    // An older agent: its inventory says nothing of preempt.
    await inventory(
      d,
      'host-1',
      { [hash('1')]: 't1', [hash('2')]: 't2' },
      1,
      [hash('1')],
      undefined,
      false,
    );
    expect(d.hosts!.get('host-1')!.limits.preempt).toBe(false);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: 't2' } }), d);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    // No preemption could make room: the system-wide lease is refused as any that fits nowhere.
    expect(await activate(d, 't2', bob).catch((e: { code: string }) => e.code)).toBe(
      'no_active_slot',
    );
    const body = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(body.preempt ?? []).toEqual([]);
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBeUndefined();
    expect((await mint(d, id)).status).toBe(200);
    // The same host, its agent upgraded: asked as before.
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('1')]);
    expect(d.hosts!.get('host-1')!.limits.preempt).toBe(true);
    expect((await activate(d, 't2', bob)).body).toMatchObject({ queued: true });
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).preempt).toHaveLength(
      1,
    );
  });

  it('reads limits.preempt only as true', async () => {
    const d = await setup();
    for (const [v, want] of [
      [true, true],
      ['true', false],
      [1, false],
      [undefined, false],
    ] as const) {
      await HANDLERS.hostInventory!(
        asHost(
          'host-1',
          {},
          { holds: [], limits: { activeLimit: 1, ...(v !== undefined ? { preempt: v } : {}) } },
        ),
        d,
      );
      expect(d.hosts!.get('host-1')!.limits.preempt, String(v)).toBe(want);
      expect(hostViewsOf(d).find((h) => h.id === 'host-1')!.preempt, String(v)).toBe(want);
    }
  });

  it('an ask older than 60 s with no answer no longer makes the mint wait', async () => {
    const { d, id } = await askedRoom();
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    // An older agent never answers it, and no wanted poll re-asks it.
    now += (PREEMPT_ASK_TTL_S + 1) * 1000;
    expect((await mint(d, id)).status).toBe(200);
  });

  it('an ask re-asked each poll but never answered stops making the mint wait after 60 s, and the worker is backed off', async () => {
    const { d, id, wanted } = await askedRoom();
    const asked = now;
    // An older agent polls every 20 s and ignores `preempt`: each answer re-asks the worker.
    for (let i = 0; i < 3; i++) {
      now += 20_000;
      expect(await wanted()).toHaveLength(1);
      expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    }
    expect(now - asked).toBe(PREEMPT_ASK_TTL_S * 1000);
    now += 20_000;
    // Past 60 s from the first ask: no longer asked (backed off), and the mint answers a token.
    expect(await wanted()).toHaveLength(0);
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBeUndefined();
    expect(d.hosts!.preemptInputs(Math.floor(now / 1000)).busyUntil.get('sbx_t1')).toBe(
      Math.floor(now / 1000) + PREEMPT_BUSY_S,
    );
    expect((await mint(d, id)).status).toBe(200);
    // The system-wide build keeps waiting, queued; the worker may be asked again after the back-off.
    now += (PREEMPT_BUSY_S + 1) * 1000;
    expect(await wanted()).toHaveLength(1);
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
  });

  it('an ask the plan drops stops counting at the next wanted answer', async () => {
    const { d, id, wanted } = await askedRoom();
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    // bob's system-wide lease ends: nothing waits for room, so nothing is asked.
    await HANDLERS.deactivateTemplate!(ctx({ principal: bob, params: { id: 't2' }, body: {} }), d);
    // Not yet: the ask stands until the next wanted answer.
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    expect(await wanted()).toHaveLength(0);
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBeUndefined();
    expect((await mint(d, id)).status).toBe(200);
  });

  it('a worker asked to make room is not attached for the mint: a wait until the ask is answered', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('1')]);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: 't2' } }), d);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(c.status).toBe(201);
    const id = (c.body as Body).id as string;
    expect((await mint(d, id)).status).toBe(200);
    // bob's system-wide t2 waits; t1's worker is asked, and is still in presence (it may have
    // drained, and refuses new Execs worker_stopping until it detaches).
    expect((await activate(d, 't2', bob)).body).toMatchObject({ queued: true });
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).preempt).toHaveLength(
      1,
    );
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBe(hash('2'));
    const leases = await leasesOf(d);
    const chain = (await d.provenance!.chain('template/t1')).length;
    const r = await refusal(() => mint(d, id));
    expect(r).toMatchObject({ code: 'template_not_active', readiness: 'activating' });
    expect(r.retryAfterS).toBeGreaterThan(0);
    const w = writeOf(await mint(d, id).catch((x) => x));
    expect(w.status).toBe(409);
    expect(w.headers['Retry-After']).toBeDefined();
    // alice holds her lease: only the wait, no lease renewed and no record.
    expect(await leasesOf(d)).toEqual(leases);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
    // The worker answered busy: the ask is over, and it serves again.
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'preempt_refused', code: 'busy' }),
      d,
    );
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBeUndefined();
    expect((await mint(d, id)).status).toBe(200);
  });

  it('the lease it takes is charged to the owner, and refused over the allowance', async () => {
    const { d, id } = await stopped();
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 2);
    const c = costMib((await d.templates!.get('t1'))!.builds[0]!);
    const setQuota = (q: Record<string, number>) =>
      d.policy!.update(
        (cur) => ({
          ...cur,
          quotaBySubject: {
            ...cur.quotaBySubject,
            [alice.sub]: { templates: 100, buildsQueued: 10, active: 8, ...q },
          },
        }),
        'github:admin',
      );
    const quota = async () =>
      ((await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body).memory;
    const deactivate = (tid: string) =>
      HANDLERS.deactivateTemplate!(ctx({ principal: alice, params: { id: tid }, body: {} }), d);
    // The memory allowance: the build is charged to its owner while its lease stands (and while
    // the sandbox is live, which already charges it, so the lease adds nothing and is never
    // refused for it, even with the owner over the allowance).
    await setQuota({ memoryMib: 2 * c });
    await deactivate('t1');
    expect((await activate(d, 't2')).status).toBe(200);
    await setQuota({ memoryMib: c });
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toHaveLength(1);
    expect(await quota()).toMatchObject({
      usedMib: 2 * c,
      charged: [
        { template: 't1', buildId: hash('1'), costMib: c },
        { template: 't2', buildId: hash('2'), costMib: c },
      ],
    });
    // takeLease's quota refusals pass through: with no memory rule, the `active` quota, full
    // with t2's lease: no lease kept, no token.
    await d.policy!.update(
      (cur) => ({
        ...cur,
        quota: { ...cur.quota, active: 1 },
        quotaBySubject: {},
      }),
      'github:admin',
    );
    await deactivate('t1');
    expect(await refusal(() => mint(d, id))).toMatchObject({ code: 'quota_exceeded' });
    expect((await leasesOf(d)).filter((l) => l.until > nowS())).toEqual([]);
  });

  it('mints as today when the worker is attached, without reading the catalog', async () => {
    const { d, id } = await stopped();
    await refuse(d, 'not_installed');
    attachedNow = ['sbx_t1'];
    const cat = d.templates!;
    const list = cat.list.bind(cat);
    const get = cat.get.bind(cat);
    let lists = 0;
    let gets = 0;
    cat.list = async () => {
      lists += 1;
      return list();
    };
    cat.get = async (tid: string) => {
      gets += 1;
      return get(tid);
    };
    const r = await mint(d, id);
    expect(r.status).toBe(200);
    expect((r.body as Body).token).toEqual(expect.any(String));
    // An attached worker costs one presence read: neither the template nor readiness (which lists
    // the catalog) is read.
    expect(gets).toBe(0);
    expect(lists).toBe(0);
  });

  it('mints as today when presence cannot be read', async () => {
    const { d, id } = await stopped();
    await refuse(d, 'not_installed');
    attachedNow = null;
    expect((await mint(d, id)).status).toBe(200);
    attachedNow = [];
    expect((await refusal(() => mint(d, id))).code).toBe('template_unavailable');
  });

  it('mints as today for a record with no buildId and for an imported build', async () => {
    const d0 = await setup(8, [{ id: 'py', worker: 'sbx_py', description: 'py', tools: [] }]);
    const { d, id } = await stopped(d0);
    await refuse(d, 'not_installed');
    expect((await refusal(() => mint(d, id))).code).toBe('template_unavailable');
    // A record from before tracing (no buildId) on the same worker: a token, as today.
    const rec = (await d.sandboxes!.get(id, nowS()))!;
    const { buildId: _b, ...untraced } = rec;
    const old = { ...untraced, id: 'sbx_untraced', wsk: 'sbx_untraced' };
    expect(
      await d.sandboxes!.create(old, { perSubject: 10, total: 100, retentionS: 3600 }, nowS()),
    ).toBe('ok');
    expect((await mint(d, 'sbx_untraced')).status).toBe(200);
    // An imported build's sandbox, its worker gone: the relay's to answer, as today.
    attachedNow = ['sbx_py'];
    const c = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 'py' } }), d);
    expect(c.status).toBe(201);
    expect((c.body as Body).buildId).toMatch(/^imported:/);
    attachedNow = [];
    expect((await mint(d, (c.body as Body).id as string)).status).toBe(200);
  });

  it('refuses an activity: false mint too', async () => {
    const { d, id } = await stopped();
    await refuse(d, 'not_installed');
    const rec = await d.sandboxes!.get(id, nowS());
    expect(await refusal(() => mint(d, id, { activity: false }))).toMatchObject({
      code: 'template_unavailable',
      reason: 'not_installed',
    });
    expect(await d.sandboxes!.get(id, nowS())).toEqual(rec);
  });

  it('an activity: false mint on an unattached worker answers 200 with no lease and no record', async () => {
    const { d, id } = await stopped();
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    const leases = await leasesOf(d);
    const chain = (await d.provenance!.chain('template/t1')).length;
    const rec = await d.sandboxes!.get(id, nowS());
    // A no-activity mint and a lease-hint mint: no first-use lease, no activate record, the
    // sandbox record untouched.
    for (const body of [{ activity: false }, { scope: ['lease-hint'] }]) {
      const r = await mint(d, id, body);
      expect(r.status).toBe(200);
      expect((r.body as Body).token).toEqual(expect.any(String));
      expect(await leasesOf(d)).toEqual(leases);
      expect((await leasesOf(d)).filter((l) => l.until > nowS())).toEqual([]);
      expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
      expect(await d.sandboxes!.get(id, nowS())).toEqual(rec);
    }
    // An activity mint still waits, and takes the lease.
    expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
  });

  it('refuses 410 template_retired for a build a rebuild superseded by its link', async () => {
    const { d, id } = await stopped();
    // The snapshot lost from every host, a --build-tag rebuild superseded the build: retired, and
    // the rebuild registered under its own worker id.
    await d.templates!.update!('t1', async (cur) => {
      const b = cur!.builds[0]!;
      return {
        ...cur!,
        builds: [
          {
            ...b,
            status: 'retired' as const,
            leases: [],
            reason: { message: `superseded by build ${hash('2')}`, step: 'superseded' },
          },
          { ...b, buildId: hash('2'), worker: 'sbx_t1_b2', rebuildOf: b.handle ?? b.buildId },
        ],
      };
    });
    const rec = await d.sandboxes!.get(id, nowS());
    for (const body of [{}, { activity: false }])
      expect(await refusal(() => mint(d, id, body))).toEqual({
        code: 'template_retired',
        message:
          `template 't1' build ${hash('1')} was superseded by build ${hash('2')} after its snapshot ` +
          `was lost from every host, so this sandbox's worker (sbx_t1) won't come back: create a ` +
          `new sandbox (its files stay on the old worker's host)`,
        readiness: undefined,
        reason: undefined,
        retryAfterS: undefined,
      });
    expect(await d.sandboxes!.get(id, nowS())).toEqual(rec);
    // While the old worker still runs (attached), it serves: the mint goes on as today.
    attachedNow = ['sbx_t1'];
    expect((await mint(d, id)).status).toBe(200);
  });

  describe('503 host_unavailable while the build waits for takeover (host failover §6.4)', () => {
    /** T_fence at the fence block below and the default margin: max(300 + 6, 190) + 30 = 336 s. */
    const FENCE_MS = 336_000;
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
    /**
     * stopped(), with failover on (unless `failover` is false) and t1's build orphaned on host-1 at
     * `orphanAt` (epoch ms), host-1 reporting a full fence block. Its worker last attached through a
     * relay at this release (relayCurrent) and detached, unless `relayMark` is false.
     */
    const orphaned = async (failover = true, relayMark = true) => {
      const { d, id } = await stopped();
      d.config.failover = failover;
      d.buildOwners = new MemoryBuildOwners();
      d.hostFence = new MemoryHostFenceStore();
      d.failover = new FailoverMemory();
      await d.buildOwners.ensure(hash('1'), 'host-1');
      if (relayMark) {
        expect(await d.buildOwners.live(hash('1'), 'host-1', 0, now - 100_000)).toBe('ok');
        await d.buildOwners.clearLive(hash('1'), 'host-1', 0);
      }
      const orphanAt = now;
      expect(await d.buildOwners.markOrphan(hash('1'), 0, orphanAt, 90_000)).toBe('marked');
      await d.hostFence.put('host-1', { at: nowS(), shared: true, fence: FENCE });
      return { d, id, orphanAt };
    };
    const body503 = async (d: TestDeps, id: string) => {
      const w = writeOf(await mint(d, id).catch((x) => x));
      expect(w.status).toBe(503);
      return { retryAfter: w.headers['Retry-After'], json: w.json };
    };

    it("answers the sweep's wait with Retry-After = remaining + 30, the takeover time, and no lease", async () => {
      const { d, id, orphanAt } = await orphaned();
      const until = orphanAt + FENCE_MS;
      d.failover!.set(hash('1'), { kind: 'wait', until });
      const leases = await leasesOf(d);
      const chain = (await d.provenance!.chain('template/t1')).length;
      now += 100_000;
      expect(await body503(d, id)).toEqual({
        retryAfter: String(236 + 30),
        json: expect.objectContaining({
          error: 'host_unavailable',
          readiness: 'unavailable',
          reason: 'host_unavailable',
          until: Math.ceil(until / 1000),
        }),
      });
      expect((await body503(d, id)).json.stuck).toBeUndefined();
      // No first-use lease, no record: a lease would point placement at a pin that cannot run.
      expect(await leasesOf(d)).toEqual(leases);
      expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
      // Past the takeover time, before the sweep has moved it: at least 1 s, plus 30.
      now = until + 5_000;
      expect((await body503(d, id)).retryAfter).toBe('31');
    });

    it('computes the takeover time from orphanAt and the fence when this process has no state', async () => {
      const { d, id, orphanAt } = await orphaned();
      now += 30_000;
      expect(await body503(d, id)).toEqual({
        retryAfter: String(306 + 30),
        json: expect.objectContaining({
          error: 'host_unavailable',
          until: Math.ceil((orphanAt + FENCE_MS) / 1000),
        }),
      });
    });

    it('answers a stuck build Retry-After 30 and its reason, from the sweep or the fence', async () => {
      const { d, id } = await orphaned();
      d.failover!.set(hash('1'), { kind: 'stuck', reason: 'no_failover_target' });
      const { retryAfter, json } = await body503(d, id);
      expect(retryAfter).toBe('30');
      expect(json).toMatchObject({
        error: 'host_unavailable',
        readiness: 'unavailable',
        reason: 'host_unavailable',
        stuck: 'no_failover_target',
      });
      expect(json.until).toBeUndefined();
      // No state: the fence's own refusal.
      d.failover!.delete(hash('1'));
      await d.hostFence!.put('host-1', {
        at: nowS(),
        shared: true,
        fence: { ...FENCE, blocklistOnTimeout: false },
      });
      expect(await body503(d, id)).toEqual({
        retryAfter: '30',
        json: expect.objectContaining({ stuck: 'blocklist_off' }),
      });
      // A report from before plan 4b, with no freezeS: incomplete, as for any missing term.
      const { freezeS: _f, ...old } = FENCE;
      await d.hostFence!.put('host-1', { at: nowS(), shared: true, fence: old });
      expect(await body503(d, id)).toEqual({
        retryAfter: '30',
        json: expect.objectContaining({ stuck: 'incomplete' }),
      });
    });

    it('with no sweep state, answers stuck relay_too_old for a record no relay at this release wrote, after the fence', async () => {
      // The sweep's order (orphanDecisions): the fence's refusal first, then the owner's relay.
      const { d, id } = await orphaned(true, false);
      expect(await body503(d, id)).toEqual({
        retryAfter: '30',
        json: expect.objectContaining({ error: 'host_unavailable', stuck: 'relay_too_old' }),
      });
      expect((await body503(d, id)).json.until).toBeUndefined();
      expect(await activate(d, 't1').catch((x) => x)).toMatchObject({
        code: 'host_unavailable',
        extra: { stuck: 'relay_too_old' },
      });
      await d.hostFence!.put('host-1', {
        at: nowS(),
        shared: true,
        fence: { ...FENCE, blocklistOnTimeout: false },
      });
      expect((await body503(d, id)).json.stuck).toBe('blocklist_off');
    });

    it('with SH_FAILOVER off, an orphan mark changes nothing: 409 template_not_active as before', async () => {
      const { d, id } = await orphaned(false);
      expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
    });

    it('an attached worker mints as today, without reading the ownership record, once the sweep has settled', async () => {
      const { d, id } = await orphaned();
      // This replica's first tick past the start-up grace has completed (FailoverMemory.settled).
      d.failover!.settled = true;
      const get = vi.spyOn(d.buildOwners!, 'get');
      attachedNow = ['sbx_t1'];
      expect((await mint(d, id)).status).toBe(200);
      expect(get).not.toHaveBeenCalled();
    });

    it('an activity: false mint is not refused', async () => {
      const { d, id } = await orphaned();
      expect((await mint(d, id, { activity: false })).status).toBe(200);
    });

    const create = (d: TestDeps) =>
      HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);

    it("answers 503, never the lost host's last start_failed 409, on the mint and the create", async () => {
      const { d, id, orphanAt } = await orphaned();
      await refuse(d, 'start_failed', 'systemctl start failed');
      // Not orphaned: the host's failure is final, as before.
      await d.buildOwners!.clearOrphan(hash('1'), 0);
      expect((await refusal(() => mint(d, id))).code).toBe('template_unavailable');
      expect((await refusal(() => create(d))).code).toBe('template_unavailable');
      await d.buildOwners!.markOrphan(hash('1'), 0, orphanAt, 90_000);
      // With the sweep's state, and without it (the record and the fence).
      for (const state of [true, false]) {
        if (state) d.failover!.set(hash('1'), { kind: 'wait', until: orphanAt + FENCE_MS });
        else d.failover!.delete(hash('1'));
        expect((await refusal(() => mint(d, id))).code).toBe('host_unavailable');
        expect((await refusal(() => create(d))).code).toBe('host_unavailable');
      }
    });

    it('answers 503, not a token, for an orphaned build whose worker presence still lists', async () => {
      const { d, id, orphanAt } = await orphaned();
      d.failover!.set(hash('1'), { kind: 'wait', until: orphanAt + FENCE_MS });
      // A relay that died without its teardown leaves the worker listed.
      attachedNow = ['sbx_t1'];
      expect((await body503(d, id)).json.error).toBe('host_unavailable');
      expect((await refusal(() => create(d))).code).toBe('host_unavailable');
      // The sweep's state outlives a re-attach by up to a tick: the record says it is back.
      await d.buildOwners!.live(hash('1'), 'host-1', 0, now);
      expect((await mint(d, id)).status).toBe(200);
    });

    it('answers 503 from the first request for a build marked before a restart whose worker presence still lists (#1453)', async () => {
      // A new process: no sweep state, its first tick past the grace not run. The relay that died
      // with the host left the worker listed, so presence alone would mint and create.
      const { d, id, orphanAt } = await orphaned();
      attachedNow = ['sbx_t1'];
      const until = Math.ceil((orphanAt + FENCE_MS) / 1000);
      expect((await body503(d, id)).json).toMatchObject({ error: 'host_unavailable', until });
      expect((await refusal(() => create(d))).code).toBe('host_unavailable');
      expect(await activate(d, 't1').catch((x) => x)).toMatchObject({ code: 'host_unavailable' });
    });

    it('refuses the activate route with 503 and takes no lease', async () => {
      const { d, orphanAt } = await orphaned();
      const leases = await leasesOf(d);
      const chain = (await d.provenance!.chain('template/t1')).length;
      d.failover!.set(hash('1'), { kind: 'stuck', reason: 'no_failover_target' });
      expect(await activate(d, 't1').catch((x) => x)).toMatchObject({
        code: 'host_unavailable',
        retryAfterS: 30,
        extra: { stuck: 'no_failover_target' },
      });
      // No state: the record and the fence still refuse it.
      d.failover!.delete(hash('1'));
      expect(await activate(d, 't1').catch((x) => x)).toMatchObject({
        code: 'host_unavailable',
        extra: { until: Math.ceil((orphanAt + FENCE_MS) / 1000) },
      });
      expect(await leasesOf(d)).toEqual(leases);
      expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
    });

    it("shows the build's readiness as unavailable, host_unavailable, with the takeover time or why none, from memory", async () => {
      const { d, orphanAt } = await orphaned();
      const get = vi.spyOn(d.buildOwners!, 'get');
      const view = async () =>
        (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: 't1' } }), d))
          .body as Body;
      // A mark with no sweep state yet: the view reads no record, so it shows placement's view.
      expect((await view()).readiness).toBe('activating');
      d.failover!.set(hash('1'), { kind: 'wait', until: orphanAt + FENCE_MS });
      const w = await view();
      expect(w).toMatchObject({ readiness: 'unavailable', readinessReason: 'host_unavailable' });
      expect(w.builds[0]).toMatchObject({
        readiness: 'unavailable',
        readinessReason: 'host_unavailable',
        takeoverAt: Math.ceil((orphanAt + FENCE_MS) / 1000),
      });
      expect(w.builds[0].takeoverStuck).toBeUndefined();
      d.failover!.set(hash('1'), { kind: 'stuck', reason: 'blocklist_off' });
      const s = (await view()).builds[0];
      expect(s).toMatchObject({
        readinessReason: 'host_unavailable',
        takeoverStuck: 'blocklist_off',
      });
      expect(s.takeoverAt).toBeUndefined();
      expect(get).not.toHaveBeenCalled();
      // Failover off: the state is not read.
      d.config.failover = false;
      expect((await view()).builds[0].readinessReason).toBeUndefined();
    });

    it('answers 503 redis_unavailable and takes no lease when the ownership record cannot be read', async () => {
      const { d, id } = await orphaned();
      await HANDLERS.deactivateTemplate!(
        ctx({ principal: alice, params: { id: 't1' }, body: {} }),
        d,
      );
      const leases = await leasesOf(d);
      vi.spyOn(d.buildOwners!, 'get').mockRejectedValue(new Error('ECONNRESET'));
      expect((await refusal(() => mint(d, id))).code).toBe('redis_unavailable');
      expect((await refusal(() => create(d))).code).toBe('redis_unavailable');
      expect(writeOf(await mint(d, id).catch((x) => x)).status).toBe(503);
      expect(await leasesOf(d)).toEqual(leases);
    });

    it('answers 503 redis_unavailable naming the record, not Redis, when the ownership record is malformed (#1453)', async () => {
      const { d, id } = await orphaned();
      const leases = await leasesOf(d);
      vi.spyOn(d.buildOwners!, 'get').mockRejectedValue(new MalformedOwnerRecord(hash('1')));
      for (const call of [() => mint(d, id), () => create(d)]) {
        const e = await refusal(call);
        expect(e.code).toBe('redis_unavailable');
        expect(e.message).toBe(
          `the build owner record for ${hash('1')} in sbx:build-owner is malformed (redis is answering)`,
        );
      }
      expect(writeOf(await mint(d, id).catch((x) => x)).status).toBe(503);
      expect(await leasesOf(d)).toEqual(leases);
    });

    it('answers 503 redis_unavailable, not a 500, when the fence reports cannot be read (#1453)', async () => {
      const { d, id } = await orphaned();
      const leases = await leasesOf(d);
      vi.spyOn(d.hostFence!, 'all').mockRejectedValue(new Error('ECONNRESET'));
      expect((await refusal(() => mint(d, id))).code).toBe('redis_unavailable');
      expect((await refusal(() => create(d))).code).toBe('redis_unavailable');
      expect(writeOf(await mint(d, id).catch((x) => x)).status).toBe(503);
      expect(await leasesOf(d)).toEqual(leases);
    });

    it('with no fence store and no sweep state, a mark reads stuck: no_report', async () => {
      const { d, id } = await orphaned();
      d.hostFence = undefined;
      expect(await body503(d, id)).toEqual({
        retryAfter: '30',
        json: expect.objectContaining({ error: 'host_unavailable', stuck: 'no_report' }),
      });
    });

    describe('503 host_unavailable with draining while the build is drained off its host (plan 4c D7)', () => {
      /**
       * stopped(), failover on, t1's build owned by host-1 and released by its drain: the sweep's
       * state `drain` until 200 s from now. Every ownership and fence read throws: the drain is
       * answered from memory.
       */
      const drained = async () => {
        const { d, id } = await stopped();
        d.config.failover = true;
        d.buildOwners = new MemoryBuildOwners();
        d.hostFence = new MemoryHostFenceStore();
        d.failover = new FailoverMemory();
        await d.buildOwners.ensure(hash('1'), 'host-1');
        const until = now + 200_000;
        d.failover.set(hash('1'), { kind: 'drain', until, host: 'host-1' });
        const get = vi.spyOn(d.buildOwners, 'get').mockRejectedValue(new Error('ECONNRESET'));
        vi.spyOn(d.hostFence, 'all').mockRejectedValue(new Error('ECONNRESET'));
        return { d, id, until, get };
      };
      const create = (d: TestDeps) =>
        HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
      const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

      it('the mint, the create and the activation answer it with until = the drain state, Retry-After 5, reading no record', async () => {
        const { d, id, until, get } = await drained();
        const leases = await leasesOf(d);
        const chain = (await d.provenance!.chain('template/t1')).length;
        const want = {
          readiness: 'unavailable',
          reason: 'host_unavailable',
          draining: true,
          until: Math.ceil(until / 1000),
        };
        // Attached, past the start-up grace: the hot path, which a drain is not.
        d.failover!.settled = true;
        for (const attached of [['sbx_t1'], []]) {
          attachedNow = attached;
          expect(await body503(d, id)).toEqual({
            retryAfter: '5',
            json: expect.objectContaining({ error: 'host_unavailable', ...want }),
          });
          expect((await body503(d, id)).json.stuck).toBeUndefined();
          for (const call of [() => create(d), () => activate(d, 't1')])
            expect(await call().catch((x) => x)).toMatchObject({
              code: 'host_unavailable',
              retryAfterS: 5,
              message:
                `template 't1' build ${hash('1')}'s host is being drained for maintenance; it ` +
                `moves to another host by ${at(until)}: retry after the wait`,
              extra: want,
            });
        }
        // host_unavailable first: the record, which cannot be read, was never asked for.
        expect(get).not.toHaveBeenCalled();
        expect(await leasesOf(d)).toEqual(leases);
        expect((await d.provenance!.chain('template/t1')).length).toBe(chain);
      });

      it('at its until it still drains; past it, stuck drain_overdue with draining and until kept, Retry-After 30', async () => {
        const { d, id, until } = await drained();
        now = until;
        expect((await body503(d, id)).retryAfter).toBe('5');
        now = until + 1;
        expect(await body503(d, id)).toEqual({
          retryAfter: '30',
          json: expect.objectContaining({
            error: 'host_unavailable',
            draining: true,
            until: Math.ceil(until / 1000),
            stuck: 'drain_overdue',
          }),
        });
        expect(await create(d).catch((x) => x)).toMatchObject({
          code: 'host_unavailable',
          retryAfterS: 30,
          message:
            `template 't1' build ${hash('1')}'s host is being drained for maintenance; its move, ` +
            `due at ${at(until)}, is overdue: retry after the wait`,
        });
      });

      it('a held build has no state: it mints and creates as before, never 503 (ruling 2)', async () => {
        const { d, id, get } = await drained();
        d.failover!.delete(hash('1'));
        get.mockRestore();
        vi.mocked(d.hostFence!.all).mockRestore();
        d.failover!.settled = true;
        attachedNow = ['sbx_t1'];
        expect((await mint(d, id)).status).toBe(200);
        expect((await create(d)).status).toBe(201);
      });

      it('with SH_FAILOVER off a drain state is not read: 409 template_not_active as before', async () => {
        const { d, id } = await drained();
        d.config.failover = false;
        expect((await refusal(() => mint(d, id))).code).toBe('template_not_active');
      });

      it('after the move the build has no state: the create meets the target starting (409 template_not_active)', async () => {
        const { d, get } = await drained();
        get.mockRestore();
        vi.mocked(d.hostFence!.all).mockRestore();
        expect(await d.buildOwners!.release(hash('1'), 'host-1', 0, 'host-2', now, 90_000)).toBe(
          'moved',
        );
        d.failover!.delete(hash('1'));
        expect((await refusal(() => create(d))).code).toBe('template_not_active');
      });

      it('readiness: unavailable, host_unavailable, takeoverAt and takeoverDraining; past until, takeoverStuck drain_overdue too', async () => {
        const { d, until, get } = await drained();
        const view = async () =>
          (await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id: 't1' } }), d))
            .body as Body;
        const w = await view();
        expect(w).toMatchObject({ readiness: 'unavailable', readinessReason: 'host_unavailable' });
        expect(w.builds[0]).toMatchObject({
          readiness: 'unavailable',
          readinessReason: 'host_unavailable',
          takeoverAt: Math.ceil(until / 1000),
          takeoverDraining: true,
        });
        expect(w.builds[0].takeoverStuck).toBeUndefined();
        now = until;
        expect((await view()).builds[0].takeoverStuck).toBeUndefined();
        now = until + 1;
        expect((await view()).builds[0]).toMatchObject({
          takeoverAt: Math.ceil(until / 1000),
          takeoverDraining: true,
          takeoverStuck: 'drain_overdue',
        });
        expect(get).not.toHaveBeenCalled();
        // A wait has no takeoverDraining.
        d.failover!.set(hash('1'), { kind: 'wait', until });
        expect((await view()).builds[0].takeoverDraining).toBeUndefined();
      });
    });
  });
});

describe('every link of a sandbox is a record digest (§7.1)', () => {
  it('sandbox -> its lease (the activate record) -> the build record; its end too', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const sb = (
      await HANDLERS.createSandbox!(
        ctx({ principal: alice, body: { template: `t1@${hash('1')}` } }),
        d,
      )
    ).body as Body;
    const chain = await d.provenance!.chain('template/t1');
    const digestOf = (r: (typeof chain)[number]) => recordDigestOf(r);
    const created = chain.find(
      (r) => r.kind === 'sandbox' && (r.body as Body).state === 'created',
    )!;
    expect(created).toMatchObject({
      subject: alice.sub,
      body: { sandboxId: sb.id, buildId: hash('1'), templateManifestHash: hash('1') },
    });
    // The lease is exactly the activate record that granted it, and the lease stores its digest.
    const act = chain.find((r) => digestOf(r) === (created.body as Body).lease)!;
    expect(act).toMatchObject({
      kind: 'activate',
      subject: alice.sub,
      body: { buildId: hash('1'), host: 'host-1' },
    });
    const lease = (await d.templates!.get('t1'))!.builds[0]!.leases![0]!;
    expect(lease.record).toBe(digestOf(act));
    // The build record, by its manifest hash, is what the registration check cited.
    const build = chain.find(
      (r) => r.kind === 'build' && (r.body as Body).manifest_hash === hash('1'),
    )!;
    const check = chain.find((r) => r.kind === 'check' && (r.body as Body).at === 'registration')!;
    expect((check.body as Body).build).toBe(digestOf(build));
    await HANDLERS.deleteSandbox!(ctx({ principal: alice, params: { id: sb.id } }), d);
    const after = await d.provenance!.chain('template/t1');
    expect(
      after.find((r) => r.kind === 'sandbox' && (r.body as Body).state === 'terminated'),
    ).toMatchObject({
      subject: alice.sub,
      body: { sandboxId: sb.id, reason: 'deleted' },
    });
  });

  it('a sandbox with no lease cites none (a deployment without host agents)', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    d.hosts = undefined;
    const sb = (
      await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d)
    ).body as Body;
    const created = (await d.provenance!.chain('template/t1')).find(
      (r) => r.kind === 'sandbox' && (r.body as Body).sandboxId === sb.id,
    )!;
    expect((created.body as Body).lease).toBeNull();
  });

  it("an expired sandbox's end is recorded once, by the janitor's sweep, with its true end", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const sb = (
      await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d)
    ).body as Body;
    const janitor = () =>
      HANDLERS.janitorSandboxes!({ ...ctx({}), janitorAuthorized: true } as never, d);
    await janitor();
    const ends = async () =>
      (await d.provenance!.chain('template/t1')).filter(
        (r) => r.kind === 'sandbox' && (r.body as Body).state === 'terminated',
      );
    expect(await ends()).toHaveLength(0);
    now += 8 * 86_400_000;
    await janitor();
    await janitor();
    const e = await ends();
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({
      subject: 'janitor',
      body: { sandboxId: sb.id, reason: 'expired', expiresAt: sb.expiresAt },
    });
  });
});

describe('activation is one check-and-write at a time across templates', () => {
  const liveLeasesOf = async (d: TestDeps) =>
    (await d.templates!.list())
      .flatMap((x) => x.builds)
      .flatMap((b) => (b.leases ?? []).filter((l) => l.until > Math.floor(now / 1000)));

  it("two concurrent activations of different templates never pass one subject's active quota", async () => {
    const d = await setup(2);
    attachedNow = [];
    await registered(d, 't0', hash('0'), 'sbx_t0');
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await registered(d, 't3', hash('3'), 'sbx_t3');
    await inventory(
      d,
      'host-1',
      { [hash('0')]: 't0', [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' },
      8,
    );
    await activate(d, 't0'); // one of alice's two held already: room for exactly one more
    const g = gateActivateRecords(d);
    const out = await race(g, [
      () => activate(d, 't1'),
      () => activate(d, 't2'),
      () => activate(d, 't3'),
    ]);
    expect(out.filter((x) => x === 'ok')).toHaveLength(1);
    expect(out.filter((x) => x === 'quota_exceeded')).toHaveLength(2);
    expect((await liveLeasesOf(d)).filter((l) => l.subject === alice.sub)).toHaveLength(2);
    // Every kept lease names its record, and no refused one left a record.
    const recs = (
      await Promise.all(['t0', 't1', 't2', 't3'].map((id) => d.provenance!.chain(`template/${id}`)))
    )
      .flat()
      .filter((r) => r.kind === 'activate');
    expect(recs).toHaveLength(2);
    for (const l of await liveLeasesOf(d))
      expect(recs.map((r) => recordDigestOf(r))).toContain(l.record);
  });

  it("two concurrent activations of different templates never pass a host's activeLimit", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2', bob);
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    const g = gateActivateRecords(d);
    const out = await race(g, [() => activate(d, 't1', alice), () => activate(d, 't2', bob)]);
    expect([...out].sort()).toEqual(['no_active_slot', 'ok']);
    expect(await liveLeasesOf(d)).toHaveLength(1);
    expect((await HANDLERS.hostWanted!(asHost('host-1'), d)).body).toMatchObject({
      run: [{ template: out[0] === 'ok' ? 't1' : 't2' }],
    });
  });

  it('activation on first use takes the same lock as an owner activation', async () => {
    const d = await setup(1);
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 4);
    const g = gateActivateRecords(d);
    const out = await race(g, [
      () => activate(d, 't1'),
      () => HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't2' } }), d),
    ]);
    // The first-use create answers template_not_active when it took the lease, quota_exceeded when not.
    expect(
      (out[0] === 'ok' && out[1] === 'quota_exceeded') ||
        (out[0] === 'quota_exceeded' && out[1] === 'template_not_active'),
    ).toBe(true);
    expect((await liveLeasesOf(d)).filter((l) => l.subject === alice.sub)).toHaveLength(1);
  });

  it('a renewal does not count against itself, also beside a concurrent activation', async () => {
    const d = await setup(1);
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    const first = (await activate(d, 't1', alice, { leaseSeconds: 600 })).body as Body;
    now += 60_000;
    const g = gateActivateRecords(d);
    const out = await race(g, [
      () => activate(d, 't1', alice, { leaseSeconds: 600 }),
      () => activate(d, 't2', alice),
    ]);
    expect(out).toEqual(['ok', 'quota_exceeded']);
    const ls = await liveLeasesOf(d);
    expect(ls).toHaveLength(1);
    expect(ls[0]).toMatchObject({ subject: alice.sub, until: first.leaseUntil + 60 });
  });
});

describe('retire (§5.1)', () => {
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      return (e as { code: string }).code;
    }
    return 'none';
  };
  const retire = (d: TestDeps, id: string, principal = alice, body: unknown = {}) =>
    HANDLERS.retireTemplate!(ctx({ principal, params: { id }, body }), d);
  const retireBuild = (d: TestDeps, id: string, build: string, principal = alice) =>
    HANDLERS.retireTemplateBuild!(ctx({ principal, params: { id, build } }), d);
  const sandbox = (d: TestDeps, template: string) =>
    HANDLERS.createSandbox!(ctx({ principal: alice, body: { template } }), d);
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;

  it('retires a template: builds retired, leases gone, 410 on use, a retire record per build', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const r = await retire(d, 't1', alice, { reason: 'superseded' });
    expect(r.status).toBe(200);
    const body = r.body as Body;
    expect(body).toMatchObject({ templateId: 't1', subject: alice.sub, status: 'retired' });
    // `build` is the handle the create answered; `buildId` the registered build's id.
    expect(body.builds).toEqual([
      {
        build: expect.stringMatching(/^b-[0-9a-f]{26}$/),
        buildId: hash('1'),
        readiness: 'retired',
        record: expect.any(String),
      },
    ]);
    expect((await d.templates!.get('t1'))!.builds[0]).toMatchObject({
      status: 'retired',
      leases: [],
    });
    expect(await readiness(d, 't1')).toBe('retired');
    const b = (
      await HANDLERS.getTemplateBuild!(
        ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
        d,
      )
    ).body as Body;
    // The host still holds its snapshot: removing it is not the retire's.
    expect(b).toMatchObject({ status: 'retired', readiness: 'retired', heldBy: ['host-1'] });
    // The record names the caller, the status before and the build record, by digest.
    const chain = await d.provenance!.chain('template/t1');
    const rec = chain.at(-1)!;
    expect(recordDigestOf(rec)).toBe(body.builds[0].record);
    const buildRec = chain.find((x) => x.kind === 'build' && (x.body as Body).outcome === 'built')!;
    expect(rec).toMatchObject({
      kind: 'retire',
      subject: alice.sub,
      body: {
        build: body.builds[0].build,
        buildId: hash('1'),
        buildRecord: recordDigestOf(buildRec),
        from: 'registered',
        reason: 'superseded',
      },
    });
    // Use is refused as gone, not unknown: by id, by tag and by build; an activation too.
    expect(await refusal(() => sandbox(d, 't1'))).toBe('template_retired');
    expect(await refusal(() => sandbox(d, 't1:default'))).toBe('template_retired');
    expect(await refusal(() => sandbox(d, `t1@${hash('1')}`))).toBe('template_retired');
    expect(await refusal(() => sandbox(d, 'nope'))).toBe('unknown_template');
    expect(await refusal(() => activate(d, 't1'))).toBe('template_retired');
    // Idempotent: a second retire answers retired, with no second record.
    const again = (await retire(d, 't1')).body as Body;
    expect(again.builds).toEqual([{ ...body.builds[0], record: null }]);
    expect((await d.provenance!.chain('template/t1')).length).toBe(chain.length);
    // The quota no longer counts it; a new build is the way back, under the same id.
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.templates.used).toBe(0);
    const nb = await HANDLERS.createTemplateBuild!(
      ctx({
        principal: alice,
        params: { id: 't1' },
        body: { image: IMAGE, spec: BASE_SPEC, profile: 'base' },
      }),
      d,
    );
    expect((nb.body as Body).status).toBe('queued');
  });

  it("drops a retired build's worker to stop in the wanted state, and takes its detached report", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await inventory(d, 'host-2', {}, 2);
    await activate(d, 't1');
    expect((await wanted(d, 'host-1')).run).toHaveLength(1);
    await retire(d, 't1');
    const entry = { template: 't1', buildId: hash('1'), worker: 'sbx_t1' };
    expect(await wanted(d, 'host-1')).toEqual({
      run: [],
      starting: [],
      stop: [entry],
      remove: [entry],
      preempt: [],
      egressSids: [],
    });
    // A host that does not hold it is told nothing about it.
    expect(await wanted(d, 'host-2')).toEqual({
      run: [],
      starting: [],
      stop: [],
      remove: [],
      preempt: [],
      egressSids: [],
    });
    // The stop is reported as for any worker; a start of a retired build is not taken.
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'detached' }),
      d,
    );
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'deactivate',
      subject: 'host:host-1',
      body: { buildId: hash('1'), event: 'detached' },
    });
    expect(
      await refusal(() =>
        HANDLERS.hostWorkerReport!(
          asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
          d,
        ),
      ),
    ).toBe('not_found');
  });

  it('asks the holding host to remove a retired build, and records the removal (§6.1 step 7)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 2);
    await inventory(d, 'host-2', {}, 2);
    expect((await wanted(d, 'host-1')).remove).toEqual([]);
    await retire(d, 't1');
    const entry = { template: 't1', buildId: hash('1'), worker: 'sbx_t1' };
    expect((await wanted(d, 'host-1')).remove).toEqual([entry]);
    expect((await wanted(d, 'host-2')).remove).toEqual([]);
    const held = async () =>
      (
        (
          await HANDLERS.getTemplateBuild!(
            ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
            d,
          )
        ).body as Body
      ).heldBy;
    expect(await held()).toEqual(['host-1']);
    // `removed` for a build not retired, or one this host does not hold, is refused.
    const removed = (host: string, buildId: string) =>
      HANDLERS.hostWorkerReport!(asHost(host, {}, { buildId, event: 'removed' }), d);
    expect(await refusal(() => removed('host-1', hash('2')))).toBe('not_found');
    expect(await refusal(() => removed('host-2', hash('1')))).toBe('not_found');
    const r = await removed('host-1', hash('1'));
    expect((r.body as Body).recorded).toBe('removed');
    // A `retire` record by the host, citing the build record; the build no longer held by it.
    const chain = await d.provenance!.chain('template/t1');
    const buildRec = chain.find((x) => x.kind === 'build' && (x.body as Body).outcome === 'built')!;
    expect(chain.at(-1)).toMatchObject({
      kind: 'retire',
      subject: 'host:host-1',
      body: { buildId: hash('1'), event: 'removed', buildRecord: recordDigestOf(buildRec) },
    });
    expect(await held()).toEqual([]);
    expect((await wanted(d, 'host-1')).remove).toEqual([]);
    // The other build this host holds is untouched; the next inventory says the same.
    await inventory(d, 'host-1', { [hash('2')]: 't2' }, 2);
    expect(await held()).toEqual([]);
    expect((await wanted(d, 'host-1')).remove).toEqual([]);
  });

  it('never stops or removes a retired build whose snapshot or worker a build neither retired nor rejected shares', async () => {
    const d = await setup();
    attachedNow = [];
    const report = (buildId: string, event: string) =>
      HANDLERS.hostWorkerReport!(asHost('host-1', {}, { buildId, event }), d);
    // The same snapshot (manifest hash) registered again, in another template, beside a retired one.
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('1'), 'sbx_t2');
    // The same worker id kept by another build of the template (another spec, another hash).
    await registered(d, 't3', hash('3'), 'sbx_t3');
    await registered(d, 't3', hash('4'), 'sbx_t3', alice, { another: true, vcpus: 4 });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('3')]: 't3', [hash('4')]: 't3' }, 2);
    await retire(d, 't1');
    await retireBuild(d, 't3', hash('3'));
    const w = await wanted(d, 'host-1');
    expect(w.remove).toEqual([]);
    expect(w.stop).not.toContainEqual(expect.objectContaining({ template: 't1' }));
    expect(w.stop).not.toContainEqual(expect.objectContaining({ buildId: hash('3') }));
    // Its `removed` is refused, and the live build keeps its host.
    expect(await refusal(() => report(hash('1'), 'removed'))).toBe('build_in_use');
    expect(await refusal(() => report(hash('3'), 'removed'))).toBe('build_in_use');
    const held = (id: string, build: string) =>
      HANDLERS.getTemplateBuild!(ctx({ principal: alice, params: { id, build } }), d);
    expect(((await held('t2', hash('1'))).body as Body).heldBy).toEqual(['host-1']);
    // Once the sharing build is retired too, both are removed as any retired build is.
    await retireBuild(d, 't3', hash('4'));
    const entry = (b: string) => ({ template: 't3', buildId: b, worker: 'sbx_t3' });
    const both = (await wanted(d, 'host-1')).remove as unknown[];
    expect(both).toHaveLength(2);
    expect(both).toEqual(expect.arrayContaining([entry(hash('3')), entry(hash('4'))]));
    expect(((await report(hash('3'), 'removed')).body as Body).recorded).toBe('removed');
  });

  it('never asks for the removal of a retired build with a live sandbox', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const sb = (await sandbox(d, 't1')).body as Body;
    // Retired under a live sandbox, as a create racing the retire leaves it (§5.1 known limits).
    await d.templates!.update!('t1', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((x) => ({ ...x, status: 'retired' as const, leases: [] })),
    }));
    expect(await wanted(d, 'host-1')).toMatchObject({ run: [], stop: [], remove: [] });
    await HANDLERS.deleteSandbox!(ctx({ principal: alice, params: { id: sb.id } }), d);
    const entry = { template: 't1', buildId: hash('1'), worker: 'sbx_t1' };
    // Ended, but its egress events are still taken for EGRESS_GRACE_S: the worker stops, and its
    // removal (which drops the host's hold, and so those events) waits for the grace to end.
    expect(await wanted(d, 'host-1')).toEqual({
      run: [],
      starting: [],
      stop: [entry],
      remove: [],
      preempt: [],
      egressSids: [expect.stringMatching(/^sbx-/)],
    });
    now += (EGRESS_GRACE_S + 1) * 1000;
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(await wanted(d, 'host-1')).toEqual({
      run: [],
      starting: [],
      stop: [entry],
      remove: [entry],
      preempt: [],
      egressSids: [],
    });
  });

  it("reports a retired build's capacity while its worker still runs, and null once it stops", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    await retire(d, 't1');
    const read = async () =>
      (
        await HANDLERS.getTemplateBuild!(
          ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
          d,
        )
      ).body as Body;
    // Its worker still holds a presence record: the host has not stopped it yet.
    expect(await read()).toMatchObject({
      status: 'retired',
      readiness: 'retired',
      capacity: { running: 3, inUse: 0 },
    });
    // Presence unreadable: not known to be stopped, so `running` is null, never a null capacity.
    attachedNow = null;
    expect(await read()).toMatchObject({
      readiness: 'retired',
      capacity: { running: null, inUse: 0 },
    });
    attachedNow = [];
    expect(await read()).toMatchObject({ readiness: 'retired', capacity: null });
  });

  it('reports null capacity for a build retired before it registered, presence unreadable too', async () => {
    const d = await setup();
    attachedNow = null;
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const q = (
      await HANDLERS.createTemplateBuild!(
        ctx({
          principal: alice,
          params: { id: 't1' },
          body: { image: IMAGE, spec: { ...BASE_SPEC, vcpus: 4 }, profile: 'base' },
        }),
        d,
      )
    ).body as Body;
    const handle = String(q.build).split('/').at(-1)!;
    await retireBuild(d, 't1', handle);
    // It never had a worker: nothing can stop, so no `running: null` to wait out.
    const b = (
      await HANDLERS.getTemplateBuild!(
        ctx({ principal: alice, params: { id: 't1', build: handle } }),
        d,
      )
    ).body as Body;
    expect(b).toMatchObject({ status: 'retired', readiness: 'retired', capacity: null });
  });

  it('keeps a silent host in heldBy: the build is still its to stop once it reports', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await retire(d, 't1');
    // The host stops reporting past HOST_STALE_S (it is left out of placement) while its worker
    // still runs: it still holds the build, so a waiting client keeps waiting.
    now += (HOST_STALE_S + 1) * 1000;
    const b = (
      await HANDLERS.getTemplateBuild!(
        ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
        d,
      )
    ).body as Body;
    expect(b).toMatchObject({ heldBy: ['host-1'], capacity: { running: 3, inUse: 0 } });
  });

  it('never lists one worker in run and stop for two registered builds that share it', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't1' }, 2);
    // Build 2 is leased and placed; build 1, unleased, would be stopped, but its worker is build 2's.
    await activate(d, 't1', alice, { build: hash('2') });
    expect(await wanted(d, 'host-1')).toEqual({
      run: [{ template: 't1', buildId: hash('2'), worker: 'sbx_t1' }],
      starting: [],
      stop: [],
      remove: [],
      preempt: [],
      egressSids: [],
    });
  });

  it('leaves a retired build whose worker a wanted build shares out of stop, with null capacity', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    // Two builds of t1 from one image, other specs: template-build.sh names both workers alike.
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't1' }, 2);
    await activate(d, 't1', alice, { build: hash('2') });
    await retireBuild(d, 't1', hash('1'));
    // Build 2 still wants sbx_t1: it runs, and is not stopped (and restarted) on every poll.
    const two = { template: 't1', buildId: hash('2'), worker: 'sbx_t1' };
    expect(await wanted(d, 'host-1')).toEqual({
      run: [two],
      starting: [],
      stop: [],
      remove: [],
      preempt: [],
      egressSids: [],
    });
    const read = async (build: string) =>
      (await HANDLERS.getTemplateBuild!(ctx({ principal: alice, params: { id: 't1', build } }), d))
        .body as Body;
    // Its worker is attached, but kept for build 2: nothing to wait out.
    expect(await read(hash('1'))).toMatchObject({
      status: 'retired',
      shared: true,
      capacity: null,
    });
    expect(await read(hash('2'))).toMatchObject({ readiness: 'active', shared: false });
    // Once build 2 is retired too, the worker is no longer shared: both stop and remove it.
    await retireBuild(d, 't1', hash('2'));
    const one = { template: 't1', buildId: hash('1'), worker: 'sbx_t1' };
    expect(await wanted(d, 'host-1')).toEqual({
      run: [],
      starting: [],
      stop: [two, one],
      remove: [two, one],
      preempt: [],
      egressSids: [],
    });
    expect(await read(hash('1'))).toMatchObject({
      shared: false,
      capacity: { running: 3, inUse: 0 },
    });
  });

  it('never retires a build under a live sandbox (409 build_in_use); retires one build alone', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const sb = (await sandbox(d, 't1')).body as Body;
    expect(await refusal(() => retireBuild(d, 't1', hash('1')))).toBe('build_in_use');
    expect(await refusal(() => retire(d, 't1'))).toBe('build_in_use');
    expect((await d.templates!.get('t1'))!.builds[0].status).toBe('registered');
    // While it drains, its worker is in neither list of the wanted state.
    expect((await wanted(d, 'host-1')).stop).toEqual([]);
    await HANDLERS.deleteSandbox!(ctx({ principal: alice, params: { id: sb.id } }), d);
    const r = (await retireBuild(d, 't1', hash('1'))).body as Body;
    expect(r).toMatchObject({
      templateId: 't1',
      subject: alice.sub,
      buildId: hash('1'),
      readiness: 'retired',
      status: 'retired',
    });
    expect(r.record).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await refusal(() => retireBuild(d, 't1', hash('9')))).toBe('template_not_found');
  });

  it('moves `default` to the newest registered build when a retire ends the build it names (#909)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1b', alice, { another: true, vcpus: 4 });
    await registered(d, 't1', hash('3'), 'sbx_t1c', alice, { another: true, vcpus: 8 });
    // The first registered build took `default`; the later ones did not move it.
    expect((await d.templates!.get('t1'))!.tags.default).toBe(hash('1'));
    const before = (await d.provenance!.chain('template/t1')).length;
    const r = (await retireBuild(d, 't1', hash('1'))).body as Body;
    // The newest build left takes `default`, with a `tag` record, and the answer names the move.
    const doc = (await d.templates!.get('t1'))!;
    expect(doc.tags.default).toBe(hash('3'));
    expect(doc.tagsMeta?.default).toMatchObject({ by: alice.sub });
    expect(r.default).toEqual({
      buildId: hash('3'),
      before: hash('1'),
      record: expect.any(String),
    });
    const added = (await d.provenance!.chain('template/t1')).slice(before);
    expect(added.map((x) => x.kind)).toEqual(['retire', 'tag']);
    expect(added[1]).toMatchObject({
      kind: 'tag',
      subject: alice.sub,
      body: { tag: 'default', buildId: hash('3'), before: hash('1') },
    });
    expect(recordDigestOf(added[1]!)).toBe(r.default.record);
    // A bare id resolves again: to the new default, not 410.
    expect(await refusal(() => sandbox(d, 't1'))).not.toBe('template_retired');
  });

  it('leaves `default` alone when a retire ends a build it does not name (#909)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1b', alice, { another: true, vcpus: 4 });
    const before = (await d.provenance!.chain('template/t1')).length;
    const r = (await retireBuild(d, 't1', hash('2'))).body as Body;
    expect((await d.templates!.get('t1'))!.tags.default).toBe(hash('1'));
    expect(r.default).toBeNull();
    const added = (await d.provenance!.chain('template/t1')).slice(before);
    expect(added.map((x) => x.kind)).toEqual(['retire']);
  });

  it('keeps `default` when no registered build is left, and the 410 names the tag (#909)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const r = (await retireBuild(d, 't1', hash('1'))).body as Body;
    expect(r.default).toBeNull();
    expect((await d.templates!.get('t1'))!.tags.default).toBe(hash('1'));
    const msg = async (ref: string) => {
      try {
        await sandbox(d, ref);
      } catch (e) {
        return { code: (e as { code: string }).code, message: (e as Error).message };
      }
      return null;
    };
    expect(await msg('t1')).toEqual({
      code: 'template_retired',
      message: expect.stringContaining(`its 'default' tag names retired build ${hash('1')}`),
    });
    // A build named directly is only retired: no tag to blame.
    expect((await msg(`t1@${hash('1')}`))!.message).not.toContain('tag names');
    // Retiring the whole template moves nothing either: there is nothing left to name.
    const all = (await retire(d, 't1')).body as Body;
    expect(all.default).toBeNull();
  });

  it('a build registering while `default` names a retired build takes `default` (#909)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await retire(d, 't1');
    expect(await refusal(() => sandbox(d, 't1'))).toBe('template_retired');
    const before = (await d.provenance!.chain('template/t1')).length;
    await registered(d, 't1', hash('2'), 'sbx_t1b', alice, { another: true, vcpus: 4 });
    const doc = (await d.templates!.get('t1'))!;
    expect(doc.tags.default).toBe(hash('2'));
    expect(doc.tagsMeta?.default).toMatchObject({ by: null });
    const added = (await d.provenance!.chain('template/t1')).slice(before);
    expect(added.filter((x) => x.kind === 'tag')).toEqual([
      expect.objectContaining({
        subject: 'host:host-1',
        body: { tag: 'default', buildId: hash('2'), before: hash('1') },
      }),
    ]);
    // The bare id resolves to the new build: no longer gone.
    expect(await refusal(() => sandbox(d, 't1'))).not.toBe('template_retired');
    // A third build doesn't move it: `default` names a registered build.
    await registered(d, 't1', hash('3'), 'sbx_t1c', alice, { another: true, vcpus: 8 });
    expect((await d.templates!.get('t1'))!.tags.default).toBe(hash('2'));
  });

  it("prunes a pinned session that ended without the cascade's removal; an active one still blocks", async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    await seedCredential(d);
    let n = 0;
    d.newId = () => `sid-${++n}`;
    const pinned = async () =>
      (
        (
          await HANDLERS.createSession!(
            ctx({ principal: alice, body: { sandbox: { template: `t1@${hash('1')}` } } }),
            d,
          )
        ).body as Body
      ).sessionId as string;
    const redis = (d.index as unknown as { redis: CpRedisLike }).redis;
    const members = () =>
      redis.zRange(buildSessionsKey(hash('1')), '+inf', '-inf', { BY: 'SCORE', REV: true });
    // Two sessions that ended without the cascade's removal: their records are left deleting, as
    // a crash mid-delete leaves them.
    const ended = await pinned();
    await d.index.tombstone(ended);
    const ended2 = await pinned();
    await d.index.tombstone(ended2);
    expect(await members()).toEqual(expect.arrayContaining([ended, ended2]));
    // Alone, they do not block, and the check drops them.
    expect(await d.index.hasActiveSessionOnBuild(hash('1'))).toBe(false);
    expect(await members()).toEqual([]);
    // Beside an active one: the retire is refused, and its check drops the ended one.
    const ended3 = await pinned();
    await d.index.tombstone(ended3);
    const live = await pinned();
    expect(await members()).toEqual(expect.arrayContaining([ended3, live]));
    expect(await refusal(() => retire(d, 't1'))).toBe('build_in_use');
    expect(await members()).toEqual([live]);
    await HANDLERS.deleteSession!(ctx({ principal: alice, params: { id: live } }), d);
    expect(await members()).toEqual([]);
    expect((await retire(d, 't1')).status).toBe(200);
  });

  it('judges build_in_use by build: a sandbox on another build of one worker does not block', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    // Two builds of t1 from one image, other specs: template-build.sh names both workers alike.
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't1' }, 2);
    await activate(d, 't1', alice, { build: hash('2') });
    const sb = (await sandbox(d, `t1@${hash('2')}`)).body as Body;
    expect(sb.id).toEqual(expect.any(String));
    // The sandbox runs on build 2: build 1 retires, build 2 is refused.
    expect((await retireBuild(d, 't1', hash('1'))).status).toBe(200);
    expect(await refusal(() => retireBuild(d, 't1', hash('2')))).toBe('build_in_use');
  });

  it('judges build_in_use on the template as read under the lock, not the request read', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // The retire's first read of t1 is from before build 2 existed.
    const cat = d.templates!;
    const get = cat.get.bind(cat);
    const stale = (await get('t1'))!;
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't1' }, 2);
    await activate(d, 't1', alice, { build: hash('2') });
    await sandbox(d, `t1@${hash('2')}`);
    let first = true;
    cat.get = async (id: string) => {
      if (first) {
        first = false;
        return stale;
      }
      return get(id);
    };
    // Build 2 serves a live sandbox: the whole template is refused, and nothing is retired.
    expect(await refusal(() => retire(d, 't1'))).toBe('build_in_use');
    expect((await get('t1'))!.builds.map((x) => x.status)).toEqual(['registered', 'registered']);
  });

  it('a sandbox create that resolved the build before a retire is refused 410', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // The create reads the template (build registered), then the retire runs to its end before
    // the create writes its sandbox record.
    const cat = d.templates!;
    const get = cat.get.bind(cat);
    let race = true;
    cat.get = async (id: string) => {
      const doc = await get(id);
      if (race) {
        race = false;
        await retire(d, 't1');
      }
      return doc;
    };
    expect(await refusal(() => sandbox(d, 't1'))).toBe('template_retired');
    expect(await d.sandboxes!.listAll(Math.floor(now / 1000))).toEqual([]);
  });

  it('a sandbox create waits for a retire judging use, then is refused 410', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // The create arrives once the retire has read the live sandboxes (none), before it retires.
    // Under the lock the create waits for the retire, then finds the build retired; without it,
    // the sandbox would be written in between and run on a retired build.
    const store = d.sandboxes!;
    const listAll = store.listAll.bind(store);
    let creating: Promise<unknown> | null = null;
    let arm = false;
    store.listAll = async (nowS: number) => {
      const out = await listAll(nowS);
      if (arm) {
        arm = false;
        const queued = queuedOn('t1');
        let settled = false;
        creating = refusal(() => sandbox(d, 't1')).finally(() => (settled = true));
        // Queued behind the retire on t1's use lock, or (without the lock) done.
        await until(() => settled || queued() > 0);
      }
      return out;
    };
    arm = true;
    expect((await retire(d, 't1')).status).toBe(200);
    expect(await creating).toBe('template_retired');
    expect(await listAll(Math.floor(now / 1000))).toEqual([]);
  });

  it('retires nothing when its retire record cannot be written; a retry retires it', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const prov = d.provenance!;
    const append = prov.append.bind(prov);
    let fail = true;
    prov.append = async (input) => {
      if (input.kind === 'retire' && fail) throw new Error('the store is full');
      return append(input);
    };
    await expect(retire(d, 't1')).rejects.toThrow('the store is full');
    expect((await d.templates!.get('t1'))!.builds[0].status).toBe('registered');
    fail = false;
    const r = (await retire(d, 't1')).body as Body;
    expect(r.builds[0].record).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      (await prov.chain('template/t1')).filter((x) => x.kind === 'retire').map(recordDigestOf),
    ).toEqual([r.builds[0].record]);
  });

  it('judges build_in_use by worker for a sandbox record without a build id', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    // A record from before builds were traced: no buildId, so its worker's every build is in use.
    const nowS = Math.floor(now / 1000);
    await d.sandboxes!.create(
      {
        id: 'sb-untraced',
        owner: alice.sub,
        tenant: '',
        name: '',
        template: 't1',
        worker: 'sbx_t1',
        wsk: '',
        labels: {},
        createdAt: nowS,
        expiresAt: nowS + 3600,
        mode: 'per-exec',
        idleTimeoutS: 0,
        modeEpoch: 0,
      },
      { total: 10, perSubject: 10, retentionS: 60 },
      nowS,
    );
    expect(await refusal(() => retireBuild(d, 't1', hash('1')))).toBe('build_in_use');
    expect(await refusal(() => retireBuild(d, 't1', hash('2')))).toBe('build_in_use');
  });

  it('retires a build not yet built by its handle: no build id, no build record', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    const q = (
      await HANDLERS.createTemplateBuild!(
        ctx({
          principal: alice,
          params: { id: 't1' },
          body: { image: IMAGE, spec: { ...BASE_SPEC, vcpus: 4 }, profile: 'base' },
        }),
        d,
      )
    ).body as Body;
    const handle = String(q.build).split('/').at(-1)!;
    expect((await retireBuild(d, 't1', handle)).body).toMatchObject({
      build: handle,
      buildId: null,
      readiness: 'retired',
    });
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'retire',
      body: { build: handle, buildRecord: null, from: 'queued' },
    });
    // The registered build is untouched, and still serves.
    const doc = (await d.templates!.get('t1'))!;
    expect(doc.builds.find((x) => x.buildId === hash('1'))!.status).toBe('registered');
  });

  it('cites the build record of a build built and then rejected', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // Built, then rejected at registration: its rootfs is not from the create's image.
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, {
      another: true,
      vcpus: 4,
      sourceDigest: hash('f'),
      status: 'rejected',
    });
    const x = (await d.templates!.get('t1'))!.builds.find((b) => b.status === 'rejected')!;
    // A rejected build keeps its handle as its id; its build record names that handle.
    expect(x.buildId).toBe(x.handle);
    const chain = await d.provenance!.chain('template/t1');
    const built = chain.find(
      (r) =>
        r.kind === 'build' &&
        (r.body as Body).outcome === 'built' &&
        (r.body as Body).handle === x.handle,
    )!;
    await retireBuild(d, 't1', x.handle!);
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'retire',
      body: { build: x.handle, buildRecord: recordDigestOf(built), from: 'rejected' },
    });
  });

  it('an activation that resolved the build before a retire writes no lease onto it', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    // The activation reads the template (build registered), then the retire runs to its end
    // before the activation takes its lease.
    const cat = d.templates!;
    const get = cat.get.bind(cat);
    let race = true;
    cat.get = async (id: string) => {
      const doc = await get(id);
      if (race) {
        race = false;
        await retire(d, 't1');
      }
      return doc;
    };
    expect(await refusal(() => activate(d, 't1'))).toBe('template_retired');
    const b = (await get('t1'))!.builds[0];
    expect(b).toMatchObject({ status: 'retired', leases: [] });
    expect((await d.provenance!.chain('template/t1')).some((r) => r.kind === 'activate')).toBe(
      false,
    );
    const q = (await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body;
    expect(q.active.used).toBe(0);
  });

  it("refuses another subject and a bad reason; an admin may retire anyone's", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    expect(await refusal(() => retire(d, 't1', bob))).toBe('forbidden');
    expect(await refusal(() => retire(d, 't1', alice, { reason: 7 }))).toBe('invalid_request');
    expect(await refusal(() => retire(d, 't1', alice, { reason: 'x'.repeat(1025) }))).toBe(
      'invalid_request',
    );
    expect(await refusal(() => retire(d, 'nope'))).toBe('template_not_found');
    const admin = { ...bob, roles: ['admin'] };
    expect((await retire(d, 't1', admin)).status).toBe(200);
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'retire',
      subject: bob.sub,
    });
  });
});

describe('reject after the fact (§5.2)', () => {
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      return (e as { code: string }).code;
    }
    return 'none';
  };
  const admin = { ...bob, roles: ['admin'] };
  const reject = (d: TestDeps, id: string, build: string, body: unknown, principal = admin) =>
    HANDLERS.rejectTemplateBuild!(ctx({ principal, params: { id, build }, body }), d);
  const sandbox = (d: TestDeps, template: string) =>
    HANDLERS.createSandbox!(ctx({ principal: alice, body: { template } }), d);
  const wanted = async (d: TestDeps, host: string) =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;

  it('rejects a registered build: rejected by rule admin, leases gone, 400 on use, a reject record', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    expect((await wanted(d, 'host-1')).run).toHaveLength(1);
    const r = await reject(d, 't1', hash('1'), { reason: 'rule M1 found broken' });
    expect(r.status).toBe(200);
    const body = r.body as Body;
    expect(body).toMatchObject({
      templateId: 't1',
      subject: admin.sub,
      build: expect.stringMatching(/^b-[0-9a-f]{26}$/),
      buildId: hash('1'),
      status: 'rejected',
    });
    expect(body.record).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await d.templates!.get('t1'))!.builds[0]).toMatchObject({
      status: 'rejected',
      leases: [],
      reason: { message: 'rule M1 found broken', rule: 'admin' },
    });
    // The record names the admin, the reason and the build record it ends, by digest.
    const chain = await d.provenance!.chain('template/t1');
    const rec = chain.at(-1)!;
    expect(recordDigestOf(rec)).toBe(body.record);
    const buildRec = chain.find((x) => x.kind === 'build' && (x.body as Body).outcome === 'built')!;
    expect(rec).toMatchObject({
      kind: 'reject',
      subject: admin.sub,
      body: {
        build: body.build,
        buildId: hash('1'),
        buildRecord: recordDigestOf(buildRec),
        from: 'registered',
        reason: 'rule M1 found broken',
      },
    });
    // Its use is refused as for a build policy rejected at registration; an activation too.
    expect(await refusal(() => sandbox(d, 't1'))).toBe('unknown_template');
    expect(await refusal(() => sandbox(d, `t1@${hash('1')}`))).toBe('unknown_template');
    expect(await refusal(() => activate(d, 't1'))).toBe('template_unavailable');
    // A host holding it stops its worker, as for a retired build, and its stop is taken; unlike a
    // retired build's, the worker and snapshot are not removed (never in `remove`, no `removed`).
    const entry = { template: 't1', buildId: hash('1'), worker: 'sbx_t1' };
    expect(await wanted(d, 'host-1')).toEqual({
      run: [],
      starting: [],
      stop: [entry],
      remove: [],
      preempt: [],
      egressSids: [],
    });
    expect(
      await refusal(() =>
        HANDLERS.hostWorkerReport!(
          asHost('host-1', {}, { buildId: hash('1'), event: 'removed' }),
          d,
        ),
      ),
    ).toBe('not_found');
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'detached' }),
      d,
    );
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'deactivate',
      subject: 'host:host-1',
    });
    // Idempotent: a second reject answers rejected, with no second record.
    const n = (await d.provenance!.chain('template/t1')).length;
    expect((await reject(d, 't1', hash('1'), { reason: 'again' })).body).toMatchObject({
      status: 'rejected',
      record: null,
    });
    expect((await d.provenance!.chain('template/t1')).length).toBe(n);
  });

  it('a reject of the build `default` names moves `default` to the newest registered build (#909)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1b', alice, { another: true, vcpus: 4 });
    const r = (await reject(d, 't1', hash('1'), { reason: 'rule M1 found broken' })).body as Body;
    expect((await d.templates!.get('t1'))!.tags.default).toBe(hash('2'));
    expect(r.default).toEqual({
      buildId: hash('2'),
      before: hash('1'),
      record: expect.any(String),
    });
    expect(await refusal(() => sandbox(d, 't1'))).not.toBe('unknown_template');
    // A reject of a build `default` does not name moves nothing.
    const r2 = (await reject(d, 't1', hash('1'), { reason: 'again' })).body as Body;
    expect(r2.default).toBeNull();
  });
  it('removes a retired build whose snapshot only an admin-rejected build shares; that one is only stopped', async () => {
    const d = await setup();
    attachedNow = [];
    // One snapshot (manifest hash) in two templates: t1's build is retired, t2's rejected by an
    // admin. A rejected build needs the snapshot no more than a retired one (liveSnapshots), so it
    // keeps neither from being stopped, nor t1's from being removed; t2's itself is never removed.
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('1'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await HANDLERS.retireTemplate!(ctx({ principal: alice, params: { id: 't1' }, body: {} }), d);
    await reject(d, 't2', hash('1'), { reason: 'broken' });
    const e1 = { template: 't1', buildId: hash('1'), worker: 'sbx_t1' };
    const e2 = { template: 't2', buildId: hash('1'), worker: 'sbx_t2' };
    const w = await wanted(d, 'host-1');
    expect(w.stop).toHaveLength(2);
    expect(w.stop).toEqual(expect.arrayContaining([e1, e2]));
    expect(w.remove).toEqual([e1]);
    // The removal is t1's, and the host no longer holds the snapshot, for either build.
    const r = await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'removed' }),
      d,
    );
    expect((r.body as Body).recorded).toBe('removed');
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'retire',
      body: { event: 'removed' },
    });
    expect((await d.provenance!.chain('template/t2')).at(-1)).toMatchObject({ kind: 'reject' });
    const held = async (id: string) =>
      (
        (
          await HANDLERS.getTemplateBuild!(
            ctx({ principal: alice, params: { id, build: hash('1') } }),
            d,
          )
        ).body as Body
      ).heldBy;
    expect(await held('t1')).toEqual([]);
    expect(await held('t2')).toEqual([]);
  });

  it('never rejects under a live sandbox (409 build_in_use)', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const sb = (await sandbox(d, 't1')).body as Body;
    expect(await refusal(() => reject(d, 't1', hash('1'), { reason: 'broken' }))).toBe(
      'build_in_use',
    );
    expect((await d.templates!.get('t1'))!.builds[0].status).toBe('registered');
    await HANDLERS.deleteSandbox!(ctx({ principal: alice, params: { id: sb.id } }), d);
    expect((await reject(d, 't1', hash('1'), { reason: 'broken' })).status).toBe(200);
  });

  for (const how of ['reject', 'retire'] as const) {
    // A reject ends t1's one build; a retire, the whole template (and, through retireTemplateBuild,
    // the one build).
    const ends = (d: TestDeps): (() => Promise<{ status: number }>)[] =>
      how === 'reject'
        ? [() => reject(d, 't1', hash('1'), { reason: 'broken' })]
        : [
            () =>
              HANDLERS.retireTemplate!(
                ctx({ principal: alice, params: { id: 't1' }, body: {} }),
                d,
              ),
            () =>
              HANDLERS.retireTemplateBuild!(
                ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
                d,
              ),
          ];

    it(`never ${how}s a build an active session is pinned to (409 build_in_use); deleting the session frees it`, async () => {
      const d = await setup();
      attachedNow = ['sbx_t1'];
      await registered(d, 't1', hash('1'), 'sbx_t1');
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
      await activate(d, 't1');
      await seedCredential(d);
      const s = (
        await HANDLERS.createSession!(
          ctx({ principal: alice, body: { sandbox: { template: `t1@${hash('1')}` } } }),
          d,
        )
      ).body as Body;
      expect(s.sessionId).toEqual(expect.any(String));
      for (const end of ends(d)) expect(await refusal(end)).toBe('build_in_use');
      expect((await d.templates!.get('t1'))!.builds[0].status).toBe('registered');
      await HANDLERS.deleteSession!(ctx({ principal: alice, params: { id: s.sessionId } }), d);
      expect((await ends(d)[0]!()).status).toBe(200);
    });

    it(`a ${how} waits for an activation taking its lease, then drops that lease`, async () => {
      const d = await setup();
      attachedNow = [];
      await registered(d, 't1', hash('1'), 'sbx_t1');
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
      // The end arrives while the activation is between its checks and its lease write (its
      // `activate` record is written first). Under the activation lock it waits for the lease, then
      // drops it; without the lock, it would finish first and the lease land on an ended build.
      const prov = d.provenance!;
      const append = prov.append.bind(prov);
      let ending: Promise<unknown> | null = null;
      prov.append = async (input) => {
        const rec = await append(input);
        if (input.kind === 'activate' && !ending) {
          const lock = lockOn('activation', activationLock(d.templates!));
          let settled = false;
          ending = ends(d)[0]!().finally(() => (settled = true));
          // Held behind this activation on the activation lock, or (without the lock) done.
          await until(() => settled || lock.held() > 0);
        }
        return rec;
      };
      expect((await activate(d, 't1')).status).toBe(200);
      await ending;
      expect((await d.templates!.get('t1'))!.builds[0]).toMatchObject({
        status: how === 'reject' ? 'rejected' : 'retired',
        leases: [],
      });
      expect((await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body).toMatchObject({
        active: { used: 0 },
      });
    });

    it(`a ${how} judges live use on the template as it is under its locks, not as first read`, async () => {
      const d = await setup();
      attachedNow = ['sbx_t1'];
      await HANDLERS.createTemplate!(
        ctx({
          principal: alice,
          body: { id: 't1', image: IMAGE, spec: BASE_SPEC, profile: 'base' },
        }),
        d,
      );
      const c = (await HANDLERS.hostClaimBuilds!(asHost('host-1', {}, { max: 1 }), d)).body as Body;
      const cat = d.templates!;
      const handle = (await cat.get('t1'))!.builds[0].handle!;
      // The call's first read sees the build still building. Before it takes its locks, the build
      // registers (taking its buildId) and a sandbox is created on it.
      const get = cat.get.bind(cat);
      let armed = true;
      cat.get = async (id) => {
        const doc = await get(id);
        if (armed) {
          armed = false;
          expect(doc!.builds[0].status).not.toBe('registered');
          await reportBuilt(d, c.builds[0].build, 't1', hash('1'), 'sbx_t1');
          await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
          await activate(d, 't1');
          expect((await sandbox(d, 't1')).status).toBe(201);
        }
        return doc;
      };
      const end = () =>
        how === 'reject'
          ? reject(d, 't1', handle, { reason: 'broken' })
          : HANDLERS.retireTemplateBuild!(
              ctx({ principal: alice, params: { id: 't1', build: handle } }),
              d,
            );
      expect(await refusal(end)).toBe('build_in_use');
      expect((await get('t1'))!.builds[0]).toMatchObject({
        status: 'registered',
        buildId: hash('1'),
      });
      expect(await d.sandboxes!.listAll(NOW_MS / 1000)).toHaveLength(1);
    });
  }

  for (const [how, code] of [
    ['reject', 'unknown_template'],
    ['retire', 'template_retired'],
  ] as const) {
    it(`a sandbox create that resolved the build before a ${how} stores nothing (${code})`, async () => {
      const d = await setup();
      attachedNow = ['sbx_t1'];
      await registered(d, 't1', hash('1'), 'sbx_t1');
      await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
      await activate(d, 't1');
      // The create reads the build (registered); the build then ends, before the create stores
      // its sandbox. Its last read, under the activation lock, sees that and stores nothing.
      const cat = d.templates!;
      const get = cat.get.bind(cat);
      let armed = true;
      cat.get = async (id) => {
        const doc = await get(id);
        if (armed) {
          armed = false;
          if (how === 'reject') await reject(d, 't1', hash('1'), { reason: 'broken' });
          else
            await HANDLERS.retireTemplateBuild!(
              ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
              d,
            );
        }
        return doc;
      };
      expect(await refusal(() => sandbox(d, 't1'))).toBe(code);
      expect(await d.sandboxes!.listAll(NOW_MS / 1000)).toEqual([]);
    });
  }

  it('creates on two templates do not wait on each other (the use lock is per template)', async () => {
    const d = await setup();
    attachedNow = ['sbx_t1', 'sbx_t2'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 4);
    await activate(d, 't1');
    await activate(d, 't2');
    // t1's create is held inside its store write, under t1's use lock; t2's runs meanwhile.
    const store = d.sandboxes!;
    const create = store.create.bind(store);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    store.create = async (rec, ...rest) => {
      if (rec.template === 't1') {
        entered();
        await held;
      }
      return create(rec, ...rest);
    };
    const first = sandbox(d, 't1');
    await inside;
    // Not held behind t1's lock: it answers while t1's create still waits.
    const second = (await sandbox(d, 't2')).status;
    expect(second).toBe(201);
    // A retire of t1 waits for t1's create, then sees its sandbox live.
    const retiring = refusal(() =>
      HANDLERS.retireTemplateBuild!(
        ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
        d,
      ),
    );
    release();
    expect((await first).status).toBe(201);
    expect(await retiring).toBe('build_in_use');
  });

  it('refuses a non-admin (the owner too), no reason, an unknown build and one not registered', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    expect(await refusal(() => reject(d, 't1', hash('1'), { reason: 'x' }, alice))).toBe(
      'forbidden',
    );
    expect(await refusal(() => reject(d, 't1', hash('1'), {}))).toBe('invalid_request');
    expect(await refusal(() => reject(d, 't1', hash('1'), { reason: '  ' }))).toBe(
      'invalid_request',
    );
    expect(await refusal(() => reject(d, 't1', hash('1'), { reason: 'x'.repeat(1025) }))).toBe(
      'invalid_request',
    );
    expect(await refusal(() => reject(d, 't1', hash('9'), { reason: 'x' }))).toBe(
      'template_not_found',
    );
    // A queued build is cancelled, a registered one retired: neither is rejected.
    const q = (
      await HANDLERS.createTemplateBuild!(
        ctx({
          principal: alice,
          params: { id: 't1' },
          body: { image: IMAGE, spec: { ...BASE_SPEC, vcpus: 4 }, profile: 'base' },
        }),
        d,
      )
    ).body as Body;
    const handle = String(q.build).split('/').at(-1)!;
    expect(await refusal(() => reject(d, 't1', handle, { reason: 'x' }))).toBe('invalid_request');
    await HANDLERS.retireTemplateBuild!(
      ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
      d,
    );
    expect(await refusal(() => reject(d, 't1', hash('1'), { reason: 'x' }))).toBe(
      'invalid_request',
    );
  });
});

describe('admin quotas (§5.2)', () => {
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      return (e as { code: string }).code;
    }
    return 'none';
  };
  const admin = { ...bob, roles: ['admin'] };
  const putQuota = (d: TestDeps, subject: string, body: unknown, principal = admin) =>
    HANDLERS.putQuota!(ctx({ principal, params: { subject }, body }), d);
  const quotaOf = async (d: TestDeps, principal = alice) =>
    (await HANDLERS.getQuota!(ctx({ principal }), d)).body as Body;

  it("an admin sets one subject's quota and the default; each is a policy record; it is enforced", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 4);
    expect((await quotaOf(d)).quotaSource).toBe('default');
    const before = (await d.provenance!.chain('policy')).length;
    const r = (await putQuota(d, alice.sub, { templates: 5, buildsQueued: 2, active: 1 }))
      .body as Body;
    expect(r).toMatchObject({
      target: alice.sub,
      subject: admin.sub,
      quota: { active: 1 },
      before: null,
    });
    expect(r.record).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(r.policy).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await d.provenance!.chain('policy')).length).toBe(before + 1);
    expect((await d.provenance!.chain('policy')).at(-1)).toMatchObject({ subject: admin.sub });
    expect(await quotaOf(d)).toMatchObject({
      quotaSource: 'subject',
      active: { limit: 1 },
      templates: { limit: 5 },
    });
    // Another subject still has the default.
    expect(await quotaOf(d, bob)).toMatchObject({ quotaSource: 'default', active: { limit: 8 } });
    // Enforced at once: alice holds one active, so a second activation is over her quota.
    await activate(d, 't1');
    expect(await refusal(() => activate(d, 't2'))).toBe('quota_exceeded');
    // The default too; removing alice's override returns her to it.
    const def = (await putQuota(d, 'default', { templates: 100, buildsQueued: 10, active: 3 }))
      .body as Body;
    expect(def).toMatchObject({ target: 'default', before: { active: 8 }, quota: { active: 3 } });
    expect((await quotaOf(d, bob)).active.limit).toBe(3);
    const rm = (await putQuota(d, alice.sub, null)).body as Body;
    expect(rm).toMatchObject({ quota: null, before: { active: 1 } });
    expect(await quotaOf(d)).toMatchObject({ quotaSource: 'default', active: { limit: 3 } });
    expect((await activate(d, 't2')).status).toBe(200);
    // No override left: the policy holds no empty quotaBySubject.
    expect((await d.policy!.current()).policy.quotaBySubject).toBeUndefined();
  });

  it('keeps both of two quota writes made together, for different subjects', async () => {
    const d = await setup();
    const erin = 'oidc:erin@example.test';
    const [a, e] = await Promise.all([
      putQuota(d, alice.sub, { templates: 5, buildsQueued: 2, active: 1 }),
      putQuota(d, erin, { templates: 2, buildsQueued: 1, active: 1 }),
    ]);
    expect((a.body as Body).before).toBeNull();
    expect((e.body as Body).before).toBeNull();
    // Neither write started from a policy the other had not yet changed.
    expect((await d.policy!.current()).policy.quotaBySubject).toEqual({
      [alice.sub]: { templates: 5, buildsQueued: 2, active: 1 },
      [erin]: { templates: 2, buildsQueued: 1, active: 1 },
    });
  });

  it('writes with ?expect= only when the quota is the value expected (409 quota_changed, nothing written)', async () => {
    const d = await setup();
    const q = { templates: 5, buildsQueued: 2, active: 1 };
    const putIf = (subject: string, body: unknown, expect: string) =>
      HANDLERS.putQuota!(
        ctx({
          principal: admin,
          params: { subject },
          body,
          query: new URLSearchParams({ expect }),
        }),
        d,
      );
    // No override yet: `null` is the value expected.
    expect((await putIf(alice.sub, q, 'null')).status).toBe(200);
    const n = (await d.provenance!.chain('policy')).length;
    // Another admin's write came in between: this one still expects no override.
    expect(await refusal(() => putIf(alice.sub, { ...q, active: 2 }, 'null'))).toBe(
      'quota_changed',
    );
    expect(await refusal(() => putIf(alice.sub, null, JSON.stringify({ ...q, active: 9 })))).toBe(
      'quota_changed',
    );
    expect((await d.provenance!.chain('policy')).length).toBe(n);
    expect((await d.policy!.current()).policy.quotaBySubject![alice.sub]).toEqual(q);
    // The value now, in any key order, is taken; so is the default's.
    const now = JSON.stringify({ active: 1, buildsQueued: 2, templates: 5 });
    expect((await putIf(alice.sub, null, now)).body).toMatchObject({ quota: null, before: q });
    const def = JSON.stringify((await d.policy!.current()).policy.quota);
    expect((await putIf('default', q, def)).status).toBe(200);
    expect(await refusal(() => putIf('default', q, def))).toBe('quota_changed');
    // As a raw query string: the JSON percent-encoded, as a client sends it.
    const raw = (body: unknown, query: string) =>
      HANDLERS.putQuota!(
        ctx({
          principal: admin,
          params: { subject: alice.sub },
          body,
          query: new URLSearchParams(query),
        }),
        d,
      );
    expect((await raw(q, 'expect=null')).status).toBe(200);
    const enc = 'expect=%7B%22templates%22%3A5%2C%22buildsQueued%22%3A2%2C%22active%22%3A1%7D';
    expect((await raw(null, enc)).body).toMatchObject({ quota: null, before: q });
    // An expect that is no quota is refused before any read.
    expect(await refusal(() => putIf(alice.sub, q, '{'))).toBe('invalid_request');
    expect(await refusal(() => putIf(alice.sub, q, '{"templates":1}'))).toBe('invalid_request');
  });

  it("enforces a subject's templates quota on create", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await putQuota(d, alice.sub, { templates: 1, buildsQueued: 10, active: 8 });
    const e = await HANDLERS.createTemplate!(
      ctx({ principal: alice, body: { id: 't2', image: IMAGE, spec: BASE_SPEC, profile: 'base' } }),
      d,
    ).then(
      () => null,
      (x: { code: string; details?: unknown }) => x,
    );
    expect(e).toMatchObject({ code: 'quota_exceeded' });
  });

  it('refuses a non-admin, a bad target and a bad quota', async () => {
    const d = await setup();
    const q = { templates: 1, buildsQueued: 1, active: 1 };
    expect(await refusal(() => putQuota(d, alice.sub, q, alice))).toBe('forbidden');
    expect(await refusal(() => putQuota(d, 'alice', q))).toBe('invalid_request');
    expect(await refusal(() => putQuota(d, 'test:1', q))).toBe('invalid_request');
    expect(await refusal(() => putQuota(d, alice.sub, { ...q, templates: -1 }))).toBe(
      'invalid_request',
    );
    // A partial body is a write (§5.1); an empty one is not.
    expect(await refusal(() => putQuota(d, alice.sub, {}))).toBe('invalid_request');
    expect(await refusal(() => putQuota(d, 'default', null))).toBe('invalid_request');
    expect(await refusal(() => putQuota(d, alice.sub, [1, 1, 1]))).toBe('invalid_request');
  });

  it('keeps only the three counters: a quota with another key is refused, by both routes', async () => {
    const d = await setup();
    const q = { templates: 1, buildsQueued: 1, active: 1 };
    const n = (await d.provenance!.chain('policy')).length;
    expect(await refusal(() => putQuota(d, alice.sub, { ...q, note: 'x' }))).toBe(
      'invalid_request',
    );
    expect(await refusal(() => putQuota(d, 'default', { ...q, note: 'x' }))).toBe(
      'invalid_request',
    );
    const bad = { ...DEFAULT_POLICY, quotaBySubject: { [alice.sub]: { ...q, note: 'x' } } };
    expect(await refusal(() => HANDLERS.putPolicy!(ctx({ principal: admin, body: bad }), d))).toBe(
      'invalid_request',
    );
    expect((await d.provenance!.chain('policy')).length).toBe(n);
    // What is stored is a fresh object of the three, whatever key order the request used.
    await putQuota(d, alice.sub, { active: 1, buildsQueued: 1, templates: 1 });
    expect(Object.keys((await d.policy!.current()).policy.quotaBySubject![alice.sub]!)).toEqual([
      'templates',
      'buildsQueued',
      'active',
    ]);
  });

  it('takes owned as a fourth counter: per subject, else the default, kept by a write without it, in ?expect=', async () => {
    const d = await setup();
    const q = { templates: 5, buildsQueued: 10, active: 1 };
    const create = (id: string) =>
      HANDLERS.createTemplate!(
        ctx({ principal: alice, body: { id, image: IMAGE, spec: BASE_SPEC, profile: 'base' } }),
        d,
      ).then(
        (r) => r.status,
        (x: { code: string; extra?: unknown }) => x,
      );
    // An override without owned: owned is the default's.
    await putQuota(d, alice.sub, q);
    expect(await quotaOf(d)).toMatchObject({
      quotaSource: 'subject',
      ownedSource: 'default',
      owned: { limit: DEFAULT_POLICY.quota.owned, used: 0 },
    });
    await putQuota(d, 'default', { templates: 100, buildsQueued: 10, active: 8, owned: 50 });
    expect((await quotaOf(d)).owned.limit).toBe(50);
    // alice's own owned: enforced on her new ids, while bob keeps the default's.
    const r = (await putQuota(d, alice.sub, { ...q, owned: 1 })).body as Body;
    expect(r).toMatchObject({ quota: { ...q, owned: 1 }, before: q });
    expect(await quotaOf(d)).toMatchObject({ ownedSource: 'subject', owned: { limit: 1 } });
    expect(await quotaOf(d, bob)).toMatchObject({ ownedSource: 'default', owned: { limit: 50 } });
    expect(await create('own-a')).toBe(202);
    expect(await create('own-b')).toMatchObject({
      code: 'quota_exceeded',
      extra: { quota: 'owned' },
    });
    // A write without owned keeps the target's: alice's, and the default's.
    expect(((await putQuota(d, alice.sub, { ...q, active: 2 })).body as Body).quota).toEqual({
      ...q,
      active: 2,
      owned: 1,
    });
    expect(
      ((await putQuota(d, 'default', { templates: 100, buildsQueued: 10, active: 3 })).body as Body)
        .quota,
    ).toEqual({ templates: 100, buildsQueued: 10, active: 3, owned: 50 });
    // ?expect= compares owned too: an expect without it is not the quota now.
    const putIf = (body: unknown, expect: unknown) =>
      HANDLERS.putQuota!(
        ctx({
          principal: admin,
          params: { subject: alice.sub },
          body,
          query: new URLSearchParams({ expect: JSON.stringify(expect) }),
        }),
        d,
      );
    const stored = { ...q, active: 2, owned: 1 };
    expect(await refusal(() => putIf({ ...q, owned: 3 }, { ...q, active: 2 }))).toBe(
      'quota_changed',
    );
    expect(await refusal(() => putIf({ ...q, owned: 3 }, { ...stored, owned: 2 }))).toBe(
      'quota_changed',
    );
    expect(await refusal(() => putIf({ ...q, owned: 3 }, { ...stored, owned: -1 }))).toBe(
      'invalid_request',
    );
    expect(((await putIf({ ...q, owned: 3 }, stored)).body as Body).quota.owned).toBe(3);
    // A bad owned is refused, by both routes; a good one in an override is kept by PUT /v1/policy.
    for (const owned of [-1, 1.5, '3', null])
      expect(await refusal(() => putQuota(d, alice.sub, { ...q, owned }))).toBe('invalid_request');
    const over = (owned: unknown) => ({
      ...DEFAULT_POLICY,
      quotaBySubject: { [alice.sub]: { ...q, owned } },
    });
    expect(
      await refusal(() => HANDLERS.putPolicy!(ctx({ principal: admin, body: over(-1) }), d)),
    ).toBe('invalid_request');
    expect((await HANDLERS.putPolicy!(ctx({ principal: admin, body: over(7) }), d)).status).toBe(
      200,
    );
    expect(await quotaOf(d)).toMatchObject({ ownedSource: 'subject', owned: { limit: 7 } });
  });

  it("takes an oidc subject's override as a github one's (#701)", async () => {
    const d = await setup();
    const erin = 'oidc:erin@example.test';
    const r = (await putQuota(d, erin, { templates: 2, buildsQueued: 1, active: 1 })).body as Body;
    expect(r).toMatchObject({ target: erin, quota: { templates: 2 }, before: null });
    expect((await putQuota(d, erin, null)).body).toMatchObject({ quota: null });
  });

  it('refuses a policy whose quotaBySubject names a non-subject', async () => {
    const d = await setup();
    // A bare word and a non-canonical test spelling (a canonical test:<n> is a subject, #1170).
    for (const key of ['alice', 'test:01']) {
      const bad = {
        ...DEFAULT_POLICY,
        quotaBySubject: { [key]: { templates: 1, buildsQueued: 1, active: 1 } },
      };
      expect(
        await refusal(() => HANDLERS.putPolicy!(ctx({ principal: admin, body: bad }), d)),
      ).toBe('invalid_request');
    }
  });

  it('refuses a PUT /v1/policy whose ?expect= is not the policy now (409 policy_changed), so a quota written meanwhile survives', async () => {
    const d = await setup();
    const putPolicy = (body: unknown, expect?: string) =>
      HANDLERS.putPolicy!(
        ctx({
          principal: admin,
          body,
          ...(expect !== undefined ? { query: new URLSearchParams({ expect }) } : {}),
        }),
        d,
      );
    const read = async () =>
      (await HANDLERS.getPolicy!(ctx({ principal: admin }), d)).body as {
        policy: typeof DEFAULT_POLICY;
        digest: string;
      };
    const q = { templates: 5, buildsQueued: 2, active: 1 };
    // Admin A reads the policy and its digest.
    const a = await read();
    // Admin B then writes a quota override.
    expect((await putQuota(d, alice.sub, q)).status).toBe(200);
    const n = (await d.provenance!.chain('policy')).length;
    // A's PUT of what it read, expecting the old digest, is refused: nothing written or recorded,
    // and the refusal names the digest now.
    let err: { code?: string; extra?: Record<string, string> } = {};
    try {
      await putPolicy(a.policy, a.digest);
    } catch (e) {
      err = e as typeof err;
    }
    const b = await read();
    expect(b.digest).not.toBe(a.digest);
    expect(err).toMatchObject({ code: 'policy_changed', extra: { digest: b.digest } });
    expect((await d.provenance!.chain('policy')).length).toBe(n);
    expect((await d.policy!.current()).policy.quotaBySubject).toEqual({ [alice.sub]: q });
    // A reads again; its PUT with the new digest is taken, and keeps B's override.
    const ok = await putPolicy(b.policy, b.digest);
    expect(ok.status).toBe(200);
    expect((await d.policy!.current()).policy.quotaBySubject).toEqual({ [alice.sub]: q });
    // Without expect, the policy is stored as sent (backward compatible).
    expect((await putPolicy(DEFAULT_POLICY)).status).toBe(200);
    expect((await d.policy!.current()).policy).toEqual(DEFAULT_POLICY);
    // An expect that is no policy digest is refused before any read.
    for (const bad of ['', 'null', 'sha256:abc', b.digest.toUpperCase(), `${b.digest} `])
      expect(await refusal(() => putPolicy(DEFAULT_POLICY, bad))).toBe('invalid_request');
  });
});

describe('place, alone', () => {
  const doc = (id: string, h: string, sinceS: number, until = 10_000): TemplateDoc => ({
    schema: 'moca-template/1',
    id,
    owner: 'github:1',
    visibility: 'deployment',
    description: '',
    tags: { default: h },
    builds: [
      {
        buildId: h,
        status: 'registered',
        profile: 'base',
        worker: `w_${id}`,
        spec: { tools: [] },
        createdAt: 0,
        leases: [{ subject: 'github:1', until, since: sinceS }],
      },
    ],
    createdAt: 0,
  });
  it('places first-leased first, on the least-used holder, and never evicts', () => {
    const docs = [doc('a', hash('a'), 3), doc('b', hash('b'), 1), doc('c', hash('c'), 2)];
    const hosts = [
      { id: 'h1', holds: { [hash('a')]: 'a', [hash('b')]: 'b', [hash('c')]: 'c' }, activeLimit: 1 },
      { id: 'h2', holds: { [hash('a')]: 'a', [hash('c')]: 'c' }, activeLimit: 1 },
    ];
    const p = place(docs, hosts, 0);
    expect([...p.placed]).toEqual([
      [hash('b'), 'h1'],
      [hash('c'), 'h2'],
    ]);
    expect(p.unplaced.get(hash('a'))).toBe('no_slot');
  });
  it("counts a retired build's worker draining a live sandbox against its host, until the sandbox ends", () => {
    const r = doc('r', hash('r'), 0);
    const retired: TemplateDoc = {
      ...r,
      builds: [{ ...r.builds[0]!, status: 'retired', leases: [] }],
    };
    const docs = [retired, doc('a', hash('a'), 1)];
    const hosts = [
      {
        id: 'h1',
        holds: { [hash('r')]: 'r', [hash('a')]: 'a' },
        activeLimit: 1,
        running: [hash('r')],
      },
    ];
    // A sandbox still runs on the retired build's worker: it drains, and keeps h1's one slot.
    const draining = place(docs, hosts, 0, new Set(['w_r']));
    expect(draining.used.get('h1')).toBe(1);
    expect(draining.placed.has(hash('r'))).toBe(false);
    expect(draining.unplaced.get(hash('a'))).toBe('no_slot');
    // Once the sandbox ends, the slot is free.
    const ended = place(docs, hosts, 0, new Set());
    expect(ended.placed.get(hash('a'))).toBe('h1');
  });
  it("counts an admin-rejected build's worker draining a live sandbox, as a retired one's", () => {
    const r = doc('r', hash('r'), 0);
    const rejected = (rule: string): TemplateDoc => ({
      ...r,
      builds: [
        {
          ...r.builds[0]!,
          status: 'rejected',
          leases: [],
          reason: { message: 'broken', rule, step: 'rejected' },
        },
      ],
    });
    const hosts = [
      {
        id: 'h1',
        holds: { [hash('r')]: 'r', [hash('a')]: 'a' },
        activeLimit: 1,
        running: [hash('r')],
      },
    ];
    const busy = new Set(['w_r']);
    const draining = place([rejected('admin'), doc('a', hash('a'), 1)], hosts, 0, busy);
    expect(draining.used.get('h1')).toBe(1);
    expect(draining.unplaced.get(hash('a'))).toBe('no_slot');
    expect(place([rejected('admin'), doc('a', hash('a'), 1)], hosts, 0).placed.get(hash('a'))).toBe(
      'h1',
    );
  });
  it("counts a retired build's draining worker that only the memory report's runningWorkers names", () => {
    const r = doc('r', hash('r'), 0);
    const retired: TemplateDoc = {
      ...r,
      builds: [{ ...r.builds[0]!, status: 'retired', leases: [] }],
    };
    const docs = [retired, doc('a', hash('a'), 1)];
    const hosts: HostView[] = [
      {
        id: 'h1',
        holds: { [hash('r')]: 'r', [hash('a')]: 'a' },
        activeLimit: 1,
        running: [],
        memory: { running: ['w_r'] },
      },
    ];
    const draining = place(docs, hosts, 0, new Set(['w_r']));
    expect(draining.used.get('h1')).toBe(1);
    expect(draining.unplaced.get(hash('a'))).toBe('no_slot');
  });

  it('the idle grace with the slot count: sticky, draining and displacement agree', () => {
    const holds = { [hash('a')]: 'a', [hash('b')]: 'b', [hash('c')]: 'c' };
    const h: HostView = {
      id: 'h1',
      holds,
      activeLimit: 2,
      idleGraceSeconds: 600,
      running: [hash('a'), hash('b')],
    };
    const a = doc('a', hash('a'), 1); // leased, running
    const b = doc('b', hash('b'), 0, 50); // its lease ended at 50, still running: graced
    const c = doc('c', hash('c'), 2); // leased, not running
    let p = place([a, b], [h], 60);
    expect(p.graced.get(hash('b'))).toEqual({ host: 'h1', until: 650 });
    expect(p.used.get('h1')).toBe(1);
    // c needs the graced slot: b is displaced; a stays where it runs.
    p = place([a, b, c], [h], 60);
    expect([p.placed.get(hash('a')), p.placed.get(hash('c'))]).toEqual(['h1', 'h1']);
    expect(p.displaced.get(hash('b'))).toBe('h1');
    expect(p.graced.size).toBe(0);
    expect(p.used.get('h1')).toBe(2);
    // Under a live sandbox b drains: it keeps its slot, is neither graced nor displaced, c waits.
    p = place([a, b, c], [h], 60, new Set(['w_b']));
    expect(p.unplaced.get(hash('c'))).toBe('no_slot');
    expect([p.graced.size, p.displaced.size, p.used.get('h1')]).toEqual([0, 0, 2]);
    // Leased again, b is wanted and running: it stays on its host (sticky) even over the limit.
    p = place([a, doc('b', hash('b'), 55)], [{ ...h, activeLimit: 1 }], 60);
    expect(p.placed.get(hash('b'))).toBe('h1');
    expect([p.graced.size, p.displaced.size, p.used.get('h1')]).toEqual([0, 0, 2]);
  });

  it('places system-wide builds before personal ones, each in lease order', () => {
    const hosts: HostView[] = [
      { id: 'h1', holds: { [hash('p')]: 'p', [hash('s')]: 's', [hash('t')]: 't' }, activeLimit: 1 },
    ];
    // The personal one is leased first, the system-wide one after: the system-wide one takes the slot.
    const docs = [doc('p', hash('p'), 1), { ...doc('s', hash('s'), 2), systemWide: true }];
    let p = place(docs, hosts, 0);
    expect(p.placed.get(hash('s'))).toBe('h1');
    expect(p.unplaced.get(hash('p'))).toBe('no_slot');
    // Within a class, first leased, first placed.
    p = place([...docs, { ...doc('t', hash('t'), 0), systemWide: true }], hosts, 0);
    expect([...p.placed]).toEqual([[hash('t'), 'h1']]);
    expect(p.unplaced.get(hash('s'))).toBe('no_slot');
    expect(p.unplaced.get(hash('p'))).toBe('no_slot');
  });
  it('a running personal build keeps its place', () => {
    const hosts: HostView[] = [
      {
        id: 'h1',
        holds: { [hash('p')]: 'p', [hash('s')]: 's' },
        activeLimit: 1,
        running: [hash('p')],
      },
    ];
    const p = place(
      [doc('p', hash('p'), 1), { ...doc('s', hash('s'), 2), systemWide: true }],
      hosts,
      0,
    );
    expect(p.placed.get(hash('p'))).toBe('h1');
    expect(p.placed.has(hash('s'))).toBe(false);
    expect(p.unplaced.get(hash('s'))).toBe('no_slot');
  });
  it("the wanted answer's run lists system-wide builds first", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 2);
    expect(
      (await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: 't2' } }), d)).status,
    ).toBe(200);
    await activate(d, 't1');
    now += 1000;
    await activate(d, 't2');
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run.map((e: Body) => e.template)).toEqual(['t2', 't1']);
  });

  it("an attached report sets its worker's start time in the host registry", async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await activate(d, 't1');
    const t = Math.floor(now / 1000);
    expect(d.hosts!.preemptInputs(t).startedAt.has('sbx_t1')).toBe(false);
    await HANDLERS.hostWorkerReport!(
      asHost('host-1', {}, { buildId: hash('1'), event: 'attached' }),
      d,
    );
    expect(d.hosts!.preemptInputs(t).startedAt.get('sbx_t1')).toBe(t);
  });

  it('reads readiness unknown when presence is unreadable', () => {
    expect(readinessOf(doc('a', hash('a'), 0).builds[0]!, 0, null, null)).toBe('unknown');
  });
});

describe("placement's owner pin (host failover §6.2)", () => {
  const leased = (id: string, h: string, claim?: string): TemplateDoc => ({
    schema: 'moca-template/1',
    id,
    owner: 'github:1',
    visibility: 'deployment',
    description: '',
    tags: { default: h },
    builds: [
      {
        buildId: h,
        status: 'registered',
        profile: 'base',
        worker: `w_${id}`,
        spec: { tools: [] },
        createdAt: 0,
        leases: [{ subject: 'github:1', until: 10_000, since: 1 }],
        ...(claim ? { claim: { host: claim, at: 0 } } : {}),
      },
    ],
    createdAt: 0,
  });
  // Both hold a; h2 also runs x, so it has more workers: the least-used holder is h1.
  const hosts = (): HostView[] => [
    { id: 'h1', holds: { [hash('a')]: 'a' }, activeLimit: 4 },
    {
      id: 'h2',
      holds: { [hash('a')]: 'a', [hash('x')]: 'x' },
      activeLimit: 4,
      running: [hash('x')],
    },
  ];
  const docs = () => [leased('a', hash('a')), leased('x', hash('x'))];

  it('places a pinned build on its pin, though another holder has fewer workers', () => {
    expect(place(docs(), hosts(), 0).placed.get(hash('a'))).toBe('h1');
    const p = place(docs(), hosts(), 0, new Set(), new Map([[hash('a'), 'h2']]));
    expect(p.placed.get(hash('a'))).toBe('h2');
  });

  it('leaves a build pinned to a host that does not hold it unplaced, not_held', () => {
    const p = place(docs(), hosts(), 0, new Set(), new Map([[hash('a'), 'h3']]));
    expect(p.placed.has(hash('a'))).toBe(false);
    expect(p.unplaced.get(hash('a'))).toBe('not_held');
  });

  it('does not keep a pinned build on a holder that runs it but is not its pin', () => {
    const h = hosts();
    h[0] = { ...h[0]!, running: [hash('a')] };
    const p = place(docs(), h, 0, new Set(), new Map([[hash('a'), 'h2']]));
    expect(p.placed.get(hash('a'))).toBe('h2');
  });

  it('does not grace a pinned build on a holder that runs it but is not its pin', () => {
    // a's lease ended at 50; at 100 h2, not its pin, holds a copy and still runs a's worker, with
    // a grace of 300: the grace keeps a there no more than placement would place it there.
    const ended = leased('a', hash('a'));
    ended.builds[0]!.leases = [{ subject: 'github:1', until: 50, since: 1 }];
    const h: HostView[] = [
      { id: 'h1', holds: {}, activeLimit: 4 },
      {
        id: 'h2',
        holds: { [hash('a')]: 'a' },
        activeLimit: 4,
        running: [hash('a')],
        idleGraceSeconds: 300,
      },
    ];
    const pinned = place([ended], h, 100, new Set(), new Map([[hash('a'), 'h1']]));
    expect([...pinned.graced]).toEqual([]);
    // Unpinned, or pinned to h2, it is graced there as before.
    expect(place([ended], h, 100).graced.get(hash('a'))).toEqual({ host: 'h2', until: 350 });
    const onPin = place([ended], h, 100, new Set(), new Map([[hash('a'), 'h2']]));
    expect(onPin.graced.get(hash('a'))).toEqual({ host: 'h2', until: 350 });
  });

  it('a draining host is no candidate for an unpinned build; a build pinned to it is placed there; one it runs stays (plan 4c D2)', () => {
    const drained = (h: HostView[]): HostView[] =>
      h.map((v) => (v.id === 'h1' ? { ...v, draining: true } : v));
    // Unpinned: h1 would win (fewer workers), but it drains, so h2 takes the build.
    expect(place(docs(), hosts(), 0).placed.get(hash('a'))).toBe('h1');
    expect(place(docs(), drained(hosts()), 0).placed.get(hash('a'))).toBe('h2');
    // A draining host as the only holder: no slot for an unpinned build.
    const only: HostView[] = [
      { id: 'h1', holds: { [hash('a')]: 'a' }, activeLimit: 4, draining: true },
    ];
    const none = place(docs(), only, 0);
    expect(none.placed.has(hash('a'))).toBe(false);
    // Its own reason (review 5060982369): no lease's end frees a slot for it, only an undrain.
    expect(none.unplaced.get(hash('a'))).toBe('holders_draining');
    // A full holder beside the draining one: a lease's end there can free a slot, so no_slot.
    const full: HostView[] = [...only, { id: 'h2', holds: { [hash('a')]: 'a' }, activeLimit: 0 }];
    expect(place(docs(), full, 0).unplaced.get(hash('a'))).toBe('no_slot');
    // Pinned to the draining host (its owner, or its builder with no record): placed there.
    const pin = new Map([[hash('a'), 'h1']]);
    expect(place(docs(), drained(hosts()), 0, new Set(), pin).placed.get(hash('a'))).toBe('h1');
    expect(place(docs(), only, 0, new Set(), pin).placed.get(hash('a'))).toBe('h1');
    // An unpinned build the draining host already runs stays there (sticky) until it is released.
    const h = drained(hosts());
    h[0] = { ...h[0]!, running: [hash('a')] };
    expect(place(docs(), h, 0).placed.get(hash('a'))).toBe('h1');
  });

  it("with no pin (or an empty map), today's choice", () => {
    expect(place(docs(), hosts(), 0, new Set(), new Map()).placed.get(hash('a'))).toBe('h1');
    const p = place(docs(), hosts(), 0, new Set(), new Map([[hash('x'), 'h2']]));
    expect(p.placed.get(hash('a'))).toBe('h1');
  });

  describe('pinsOf', () => {
    const catalog = () => [
      leased('a', hash('a'), 'h1'),
      leased('b', hash('b'), 'h1'),
      leased('c', hash('c')),
    ];

    it('pins a build to its owner, else its builder (claim.host); a build with no claim is unpinned', async () => {
      const owners = new MemoryBuildOwners();
      await owners.ensure(hash('a'), 'h1');
      // The sweep's move: marked orphaned, then moved against that orphanAt.
      await owners.markOrphan(hash('a'), 0, 1e15, 0);
      expect(await owners.move(hash('a'), 0, 'h2', 1e15, 0, 1e15)).toBe('moved');
      const d = makeDeps({ buildOwners: owners });
      d.config.workerTokens = true;
      const pins = await pinsOf(d, catalog());
      expect([...pins].sort()).toEqual([
        [hash('a'), 'h2'],
        [hash('b'), 'h1'],
      ]);
    });

    it('with worker tokens off, pins every build to its builder: the records are not read', async () => {
      const owners = new MemoryBuildOwners();
      await owners.ensure(hash('a'), 'h1');
      await owners.markOrphan(hash('a'), 0, 1e15, 0);
      expect(await owners.move(hash('a'), 0, 'h2', 1e15, 0, 1e15)).toBe('moved');
      const all = vi.spyOn(owners, 'all');
      const pins = await pinsOf(makeDeps({ buildOwners: owners }), catalog());
      expect([...pins].sort()).toEqual([
        [hash('a'), 'h1'],
        [hash('b'), 'h1'],
      ]);
      expect(all).not.toHaveBeenCalled();
    });

    it('pins every build to its builder with no ownership store, reading nothing', async () => {
      const pins = await pinsOf(makeDeps(), catalog());
      expect([...pins].sort()).toEqual([
        [hash('a'), 'h1'],
        [hash('b'), 'h1'],
      ]);
    });

    it('falls back to the builders when the records cannot be read, logging once', async () => {
      const owners = new MemoryBuildOwners();
      await owners.ensure(hash('a'), 'h1');
      // The sweep's move: marked orphaned, then moved against that orphanAt.
      await owners.markOrphan(hash('a'), 0, 1e15, 0);
      expect(await owners.move(hash('a'), 0, 'h2', 1e15, 0, 1e15)).toBe('moved');
      vi.spyOn(owners, 'all').mockRejectedValue(new Error('redis down'));
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const d = makeDeps({ buildOwners: owners });
      d.config.workerTokens = true;
      try {
        const pins = await pinsOf(d, catalog());
        expect([...pins].sort()).toEqual([
          [hash('a'), 'h1'],
          [hash('b'), 'h1'],
        ]);
        expect(err).toHaveBeenCalledTimes(1);
        expect(err).toHaveBeenCalledWith(
          'build owner read failed: redis down; placing on builders',
        );
      } finally {
        err.mockRestore();
      }
    });

    it('pins a malformed record to its builder and the good ones to their owners, logging once', async () => {
      const owners = new MemoryBuildOwners();
      vi.spyOn(owners, 'all').mockResolvedValue({
        owners: new Map([[hash('a'), { host: 'h2', epoch: 1 }]]),
        malformed: [hash('b'), hash('c')],
      });
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      // The records are read only with worker tokens on (#1452 review, 5041539640).
      const d = makeDeps({ buildOwners: owners });
      d.config.workerTokens = true;
      try {
        const pins = await pinsOf(d, catalog());
        expect([...pins].sort()).toEqual([
          [hash('a'), 'h2'],
          [hash('b'), 'h1'],
        ]);
        expect(err).toHaveBeenCalledTimes(1);
        expect(err).toHaveBeenCalledWith(
          `build owner record malformed: ${hash('b')}, ${hash('c')}; pinned to builders`,
        );
      } finally {
        err.mockRestore();
      }
    });
  });
});

describe("placement's owner pin through the routes (host failover §6.2)", () => {
  it('refuses a lease on a build whose pin does not hold it, though another host does', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    await claimTo(d, 't1', 'host-2');
    expect((await activate(d, 't1').catch((x) => x)).code).toBe('template_unavailable');
  });

  it('reads a leased build whose pin does not hold it as not placed, though another host holds it', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-1');
    expect(await readiness(d, 't1')).toBe('activating');
    await claimTo(d, 't1', 'host-2');
    expect(await readiness(d, 't1')).toBe('unavailable');
  });

  it('judges a new lease against the same pins before it as after: an unplaceable build displaces nothing', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 2);
    expect(((await activate(d, 't1')).body as Body).host).toBe('host-1');
    await claimTo(d, 't1', 'host-2');
    expect(((await activate(d, 't2')).body as Body).host).toBe('host-1');
  });
});

describe('memory-aware placement', () => {
  const G = 4096 + workerOverheadMib; // a 4 GiB guest's cost
  const doc = (
    id: string,
    h: string,
    sinceS: number,
    guest?: number,
    leased = true,
  ): TemplateDoc => ({
    schema: 'moca-template/1',
    id,
    owner: 'github:1',
    visibility: 'deployment',
    description: '',
    tags: { default: h },
    builds: [
      {
        buildId: h,
        status: 'registered',
        profile: 'base',
        worker: `w_${id}`,
        spec: { tools: [], ...(guest !== undefined ? { guest_mb: guest } : {}) },
        createdAt: 0,
        leases: leased ? [{ subject: 'github:1', until: 10_000, since: sinceS }] : [],
      },
    ],
    createdAt: 0,
  });
  /** A host at time 100 with `headroom` MiB free above a 4096 floor, both bounds alike. */
  const host = (
    id: string,
    holds: string[],
    headroom: number,
    extra: Partial<NonNullable<HostView['memory']>> = {},
    activeLimit = 8,
    at = 100,
  ): HostView => ({
    id,
    holds: Object.fromEntries(holds.map((h) => [h, 'x'])),
    activeLimit,
    at,
    memory: {
      totalMib: 4096 + headroom,
      availableMib: 4096 + headroom,
      floorMib: 4096,
      pressureLimit: 10,
      ...extra,
    },
  });

  it("costs a build its guest RAM plus the worker's overhead; one with no guest size at 4096", () => {
    expect(costMib(doc('a', hash('a'), 0, 2048).builds[0]!)).toBe(2048 + 128);
    expect(costMib(doc('a', hash('a'), 0).builds[0]!)).toBe(defaultCostMib + 128);
    expect(workerOverheadMib).toBe(128);
  });

  it('a 4 GiB build skips a host with 3 GiB of headroom and goes to one with 8 GiB', () => {
    // h1 sorts first by id and has fewer builds: only memory sends the build to h2.
    const p = place(
      [doc('a', hash('a'), 1, 4096)],
      [host('h1', [hash('a')], 3072), host('h2', [hash('a')], 8192)],
      100,
    );
    expect(p.placed.get(hash('a'))).toBe('h2');
    expect(p.memory.get('h1')).toEqual({
      usedMib: 0,
      pendingMib: 0,
      headroomMib: 3072,
      brake: null,
    });
    expect(p.memory.get('h2')).toMatchObject({ usedMib: G, headroomMib: 8192 - G });
    const only = place([doc('a', hash('a'), 1, 4096)], [host('h1', [hash('a')], 3072)], 100);
    expect(only.unplaced.get(hash('a'))).toBe('memory');
  });

  it('two builds placed in one pass both count against the same host', () => {
    const docs = [doc('a', hash('a'), 1, 4096), doc('b', hash('b'), 2, 4096)];
    const p = place(docs, [host('h1', [hash('a'), hash('b')], 2 * G - 1)], 100);
    expect(p.placed.get(hash('a'))).toBe('h1');
    expect(p.unplaced.get(hash('b'))).toBe('memory');
    // The available bound alone (total ample) binds the same way: pending starts come off it.
    const wide = host('h1', [hash('a'), hash('b')], 2 * G - 1, { totalMib: 1_000_000 });
    expect(place(docs, [wide], 100).unplaced.get(hash('b'))).toBe('memory');
    expect(place(docs, [host('h1', [hash('a'), hash('b')], 2 * G)], 100).placed.size).toBe(2);
  });

  it("counts running workers (any build's, wanted or not) and their VMs' committed memory", () => {
    const docs = [doc('a', hash('a'), 1, 4096), doc('idle', hash('i'), 0, 2048, false)];
    // 2 G of headroom by the figures, but the idle build's worker runs (2176) and VMs hold 1000.
    const h = host('h1', [hash('a'), hash('i')], 2 * G, {
      availableMib: 1_000_000,
      running: ['w_idle'],
      vmCommittedMib: { w_idle: 1000 },
    });
    expect(place(docs, [h], 100).memory.get('h1')!.usedMib).toBe(2176 + 1000 + G);
    const tight = host('h1', [hash('a'), hash('i')], 2176 + 1000 + G - 1, {
      availableMib: 1_000_000,
      running: ['w_idle'],
      vmCommittedMib: { w_idle: 1000 },
    });
    expect(place(docs, [tight], 100).unplaced.get(hash('a'))).toBe('memory');
    // A running worker of no known build counts at the default cost.
    const stray = host('h1', [hash('a')], G + defaultCostMib + 127, {
      availableMib: 1_000_000,
      running: ['w_unknown'],
    });
    expect(place([doc('a', hash('a'), 1, 4096)], [stray], 100).unplaced.get(hash('a'))).toBe(
      'memory',
    );
  });

  it('a stale inventory (over 60 s) gives no headroom for new starts, and keeps what runs', () => {
    const docs = [doc('a', hash('a'), 1, 4096), doc('b', hash('b'), 2, 4096)];
    const h = host('h1', [hash('a'), hash('b')], 100_000, { running: ['w_a'] }, 8, 100);
    expect(place(docs, [h], 160).placed.size).toBe(2);
    const p = place(docs, [h], 161);
    expect(p.placed.get(hash('a'))).toBe('h1'); // its worker runs: kept
    expect(p.unplaced.get(hash('b'))).toBe('memory');
    expect(p.memory.get('h1')!.brake).toBe('stale');
  });

  it('pressure above the limit blocks new starts but keeps placed (running) ones', () => {
    const docs = [doc('a', hash('a'), 1, 4096), doc('b', hash('b'), 2, 4096)];
    const at = (psi: number) =>
      host('h1', [hash('a'), hash('b')], 100_000, { running: ['w_a'], pressureFull10: psi });
    expect(place(docs, [at(10)], 100).placed.size).toBe(2); // at the limit: not above it
    const p = place(docs, [at(10.5)], 100);
    expect(p.placed.get(hash('a'))).toBe('h1');
    expect(p.unplaced.get(hash('b'))).toBe('memory');
    expect(p.memory.get('h1')!.brake).toBe('pressure');
    // No PSI reported (no /proc/pressure): no brake.
    expect(place(docs, [host('h1', [hash('a'), hash('b')], 100_000)], 100).placed.size).toBe(2);
  });

  it('never places a build on a host that reports its memory file wrong; elsewhere it may go', () => {
    const docs = [doc('a', hash('a'), 1, 4096)];
    const bad = host('h1', [hash('a')], 100_000, { memfileMismatch: [hash('a')] });
    expect(place(docs, [bad], 100).unplaced.get(hash('a'))).toBe('memfile_mismatch');
    expect(place(docs, [bad, host('h2', [hash('a')], 100_000)], 100).placed.get(hash('a'))).toBe(
      'h2',
    );
  });

  it('keeps a build on the memory-reporting host already running its worker, counting it once', () => {
    // h1 sorts first by id and has fewer builds placed; the worker runs on h2.
    const docs = [doc('a', hash('a'), 1, 4096), doc('b', hash('b'), 2, 4096)];
    const h1 = host('h1', [hash('a')], 100_000);
    const h2 = host('h2', [hash('a'), hash('b')], 100_000, { running: ['w_a'] });
    const p = place(docs, [h1, h2], 100);
    expect(p.placed.get(hash('a'))).toBe('h2');
    expect(p.placed.get(hash('b'))).toBe('h2');
    // h2 counts a once (running, not pending) and b once (placed, pending).
    expect(p.memory.get('h2')).toMatchObject({ usedMib: 2 * G, pendingMib: G });
    expect(p.memory.get('h1')).toMatchObject({ usedMib: 0, pendingMib: 0 });
  });

  it('sticky placement and the memory rule together: running is the union of both reports', () => {
    const docs = [doc('a', hash('a'), 1, 4096), doc('b', hash('b'), 2, 4096)];
    // Running by the held build's `running` flag only (an attached report newer than the memory
    // report): kept on h2 though h1 sorts first, counted against h2's limit, its memory paid for.
    const h1 = host('h1', [hash('a'), hash('b')], 100_000);
    const h2 = { ...host('h2', [hash('a'), hash('b')], G - 1, {}, 1), running: [hash('a')] };
    const p = place(docs, [h1, h2], 100);
    expect(p.placed.get(hash('a'))).toBe('h2');
    expect(p.placed.get(hash('b'))).toBe('h1');
    expect(p.used.get('h2')).toBe(1);
    expect(p.memory.get('h2')).toMatchObject({ usedMib: G, pendingMib: G });
    // Running by runningWorkers only: the same; braked (stale) and at its limit, it still keeps it.
    const w2 = host('h2', [hash('a')], 0, { running: ['w_a'] }, 1, 0);
    const q = place(docs, [h1, w2], 100);
    expect(q.placed.get(hash('a'))).toBe('h2');
    expect(q.used.get('h2')).toBe(1);
    // Started since the inventory (an attached report; not in its runningWorkers): MemAvailable
    // cannot show it yet, so its cost comes off that bound too, and b no longer fits beside it.
    const fresh = {
      ...host('h2', [hash('a'), hash('b')], G + 10, { totalMib: 1_000_000 }),
      running: [hash('a')],
    };
    const r = place(docs, [fresh], 100);
    expect(r.placed.get(hash('a'))).toBe('h2');
    expect(r.memory.get('h2')).toMatchObject({ usedMib: G, pendingMib: G });
    expect(r.unplaced.get(hash('b'))).toBe('memory');
    const listed = { ...fresh, memory: { ...fresh.memory!, running: ['w_a'] } };
    expect(place(docs, [listed], 100).placed.get(hash('b'))).toBe('h2');
    // A memory file reported wrong overrides stickiness: that host is never chosen for it.
    const bad = { ...h2, memory: { ...h2.memory!, memfileMismatch: [hash('a')] } };
    expect(place(docs, [h1, bad], 100).placed.get(hash('a'))).toBe('h1');
  });

  it('a host without memory figures places exactly by activeLimit, as before', () => {
    const docs = [doc('a', hash('a'), 1, 4096), doc('b', hash('b'), 2, 4096)];
    const bare: HostView = {
      id: 'h1',
      holds: { [hash('a')]: 'a', [hash('b')]: 'b' },
      activeLimit: 1,
    };
    const p = place(docs, [bare], 100);
    expect([...p.placed]).toEqual([[hash('a'), 'h1']]);
    expect(p.unplaced.get(hash('b'))).toBe('no_slot');
    expect(p.memory.size).toBe(0);
    // Workers or a PSI reading without the figures change nothing either.
    const partial = { ...bare, activeLimit: 2, memory: { running: ['w_x'], pressureFull10: 99 } };
    expect(place(docs, [partial], 100).placed.size).toBe(2);
    // At its activeLimit, a memory-reporting host still says no_slot (the limit binds first).
    expect(
      place(docs, [host('h1', [hash('a'), hash('b')], 100_000, {}, 1)], 100).unplaced.get(
        hash('b'),
      ),
    ).toBe('no_slot');
  });

  it('keeps the memory fields of an inventory, drops malformed ones, and needs all three figures', () => {
    expect(parseHostMemory(undefined)).toBeUndefined();
    expect(parseHostMemory([1])).toBeUndefined();
    expect(
      parseHostMemory({
        memTotalMib: 16384,
        memAvailableMib: 12288,
        memFloorMib: 4096,
        memPressureFull10: 0.25,
        memPressureLimit: 10,
        runningWorkers: ['sbx_a', '../x', 3],
        vmCommittedMib: { sbx_a: 512, 'bad id': 1, sbx_b: -1 },
        memfileMismatch: [hash('a'), 'nope'],
      }),
    ).toEqual({
      totalMib: 16384,
      availableMib: 12288,
      floorMib: 4096,
      pressureFull10: 0.25,
      pressureLimit: 10,
      running: ['sbx_a'],
      vmCommittedMib: { sbx_a: 512 },
      memfileMismatch: [hash('a')],
    });
    expect(parseHostMemory({ memTotalMib: 16384, memAvailableMib: 12288 })).toEqual({});
    expect(parseHostMemory({ memTotalMib: 1.5, memAvailableMib: 1, memFloorMib: 1 })).toEqual({});
  });
});

describe('memory-aware placement through the routes', () => {
  /** 16 GiB, a 4096 floor: `free` MiB of headroom. */
  const mem = (free: number, extra: Record<string, unknown> = {}) => ({
    memTotalMib: 4096 + free,
    memAvailableMib: 4096 + free,
    memFloorMib: 4096,
    memPressureLimit: 10,
    runningWorkers: [],
    vmCommittedMib: {},
    memfileMismatch: [],
    ...extra,
  });
  const G = 4096 + workerOverheadMib;
  const writeOf = (e: unknown) => {
    const res = { status: 0, headers: {} as Record<string, string>, body: '' };
    writeError(
      {
        headersSent: false,
        writeHead: (st: number, h: Record<string, string>) => (
          (res.status = st),
          (res.headers = h)
        ),
        end: (b: string) => (res.body = b),
      },
      e,
    );
    return { ...res, json: JSON.parse(res.body) as Body };
  };

  it('a 409 no_active_slot names memory, with Retry-After; readiness is unavailable for memory', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2', bob);
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 4, [], mem(G + 100));
    await activate(d, 't1', alice, { leaseSeconds: 600 });
    const e = await activate(d, 't2', bob).catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    const w = writeOf(e);
    expect(w.status).toBe(409);
    expect(w.headers['Retry-After']).toBe('600');
    expect(w.json).toMatchObject({
      error: 'no_active_slot',
      readiness: 'unavailable',
      reason: 'memory',
    });
    // The refusal kept no lease.
    const t2 = (await HANDLERS.getTemplate!(ctx({ principal: bob, params: { id: 't2' } }), d))
      .body as Body;
    expect(t2.readiness).toBe('inactive');
    // Make t2 wanted (its lease written behind placement's back, as a shared lease would be), and
    // its readiness says why it waits.
    await d.templates!.update!('t2', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({
        ...b,
        leases: [
          {
            subject: bob.sub,
            until: Math.floor(now / 1000) + 600,
            since: Math.floor(now / 1000) + 1,
          },
        ],
      })),
    }));
    const t2b = (await HANDLERS.getTemplate!(ctx({ principal: bob, params: { id: 't2' } }), d))
      .body as Body;
    expect(t2b.readiness).toBe('unavailable');
    expect(t2b.readinessReason).toBe('memory');
    expect(t2b.builds[0]).toMatchObject({ readiness: 'unavailable', readinessReason: 'memory' });
    // A create on it answers template_not_active with that reason.
    const c = await HANDLERS.createSandbox!(
      ctx({ principal: bob, body: { template: 't2' } }),
      d,
    ).catch((x) => x);
    expect(c.code).toBe('template_not_active');
    expect(c.extra).toMatchObject({ readiness: 'unavailable', reason: 'memory' });
    // At the active limit with memory to spare, the refusal is as before: no reason field.
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [], mem(100_000));
    const e2 = await activate(d, 't2', bob).catch((x) => x);
    expect(e2.code).toBe('no_active_slot');
    expect(e2.extra).toEqual({ readiness: 'unavailable' });
    const t2c = (await HANDLERS.getTemplate!(ctx({ principal: bob, params: { id: 't2' } }), d))
      .body as Body;
    expect(t2c.builds[0]).toMatchObject({ readiness: 'unavailable', readinessReason: 'no_slot' });
  });

  it('an older agent (no memory) places by activeLimit alone, and the hosts block has no memory', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 2);
    expect((await activate(d, 't1')).status).toBe(200);
    expect((await activate(d, 't2')).status).toBe(200);
    const b = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(b.hosts[0]).not.toHaveProperty('memory');
    expect(b.templates.every((t: Body) => !('readinessReason' in t))).toBe(true);
  });

  it('shows the memory and the effective floor in the hosts block', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(
      d,
      'host-1',
      { [hash('1')]: 't1' },
      4,
      [],
      mem(16384, {
        memPressureFull10: 0.5,
        runningWorkers: ['sbx_x'],
        vmCommittedMib: { sbx_x: 300 },
      }),
    );
    await activate(d, 't1');
    const b = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(b.hosts[0].memory).toEqual({
      totalMib: 20480,
      availableMib: 20480,
      floorMib: 4096,
      // sbx_x is no build's worker: it counts at the default cost (4096 + 128).
      usedMib: 4224 + 300 + G,
      headroomMib: Math.min(16384 - (4224 + 300 + G), 16384 - G),
      pressureFull10: 0.5,
      pressureLimit: 10,
      brake: null,
      runningWorkers: 1,
      memfileMismatch: [],
      reportedAt: Math.floor(now / 1000),
    });
  });

  it('a stale inventory takes no new start; a memfile mismatch on every holder is template_unavailable', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 4, [], mem(100_000));
    now += 61_000;
    const e = await activate(d, 't1').catch((x) => x);
    expect(e.code).toBe('no_active_slot');
    expect(e.extra).toMatchObject({ reason: 'memory' });
    const b = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(b.hosts[0].memory).toMatchObject({ brake: 'stale', headroomMib: 0 });
    await inventory(
      d,
      'host-1',
      { [hash('1')]: 't1' },
      4,
      [],
      mem(100_000, { memfileMismatch: [hash('1')] }),
    );
    const m = await activate(d, 't1').catch((x) => x);
    expect(m.code).toBe('template_unavailable');
    expect(m.extra).toEqual({ readiness: 'unavailable', reason: 'memfile_mismatch' });
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 4, [], mem(100_000));
    expect((await activate(d, 't1')).status).toBe(200);
  });

  it("the wanted state runs only what fits a host's memory", async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 4, [], mem(100_000));
    await activate(d, 't1');
    now += 1000;
    await activate(d, 't2');
    // The host's memory shrinks (another workload): the placed builds stay only while their workers
    // run; t1's runs, t2's has not started and no longer fits.
    await inventory(
      d,
      'host-1',
      { [hash('1')]: 't1', [hash('2')]: 't2' },
      4,
      [],
      mem(G + 10, { runningWorkers: ['sbx_t1'] }),
    );
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run.map((x: Body) => x.template)).toEqual(['t1']);
  });

  it('two concurrent activations onto one host with headroom for one: one is placed (the activation lock)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2', bob);
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 8, [], mem(2 * G - 1));
    const prov = d.provenance!;
    const orig = prov.append.bind(prov);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let entered = 0;
    prov.append = (async (rec: Parameters<typeof orig>[0]) => {
      if (rec.kind === 'activate') {
        entered++;
        await gate;
      }
      return orig(rec);
    }) as typeof prov.append;
    const lock = lockOn('activation', activationLock(d.templates!));
    let done = 0;
    const all = Promise.allSettled(
      [activate(d, 't1', alice), activate(d, 't2', bob)].map((p) => p.finally(() => done++)),
    );
    // Both at the gate, or one at the gate and the other held behind it on the activation lock, or
    // already refused inside it.
    await until(() => entered === 2 || (entered >= 1 && entered + lock.held() + done >= 2));
    open();
    const out = (await all).map((r) =>
      r.status === 'fulfilled' ? 'ok' : String((r.reason as { code?: string }).code),
    );
    expect([...out].sort()).toEqual(['no_active_slot', 'ok']);
    const refused = (await all).find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason.extra).toMatchObject({ reason: 'memory' });
    const leases = (await d.templates!.list())
      .flatMap((x) => x.builds)
      .flatMap((b) => (b.leases ?? []).filter((l) => l.until > Math.floor(now / 1000)));
    expect(leases).toHaveLength(1);
  });
});

describe('cold-start pacing: the start limit', () => {
  const createSandbox = (d: TestDeps, body: Record<string, unknown>, principal = alice) =>
    HANDLERS.createSandbox!(ctx({ principal, body }), d);
  const retryOf = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      const x = e as { code: string; retryAfterS?: number };
      return { code: x.code, retryAfterS: x.retryAfterS };
    }
    return { code: 'none' };
  };
  /** An inventory whose limits carry the agent's start figures, or none (an older agent). */
  const inventoryStart = (
    d: TestDeps,
    host: string,
    holds: Record<string, string>,
    start: Record<string, unknown> | null,
    extra: Record<string, unknown> = {},
  ) =>
    HANDLERS.hostInventory!(
      asHost(
        host,
        {},
        {
          holds: Object.entries(holds).map(([manifestHash, template]) => ({
            manifestHash,
            template,
          })),
          limits: { activeLimit: 8, idleLimitSeconds: 3600, ...(start ?? {}) },
          ...extra,
        },
      ),
      d,
    );
  const build = async (d: TestDeps, id: string) =>
    ((await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id } }), d)).body as Body)
      .builds[0] as Body;
  const holds3 = { [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' };
  const three = async (d: TestDeps) => {
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await registered(d, 't3', hash('3'), 'sbx_t3');
  };

  it('the wanted answer lists, of run, the builds not attached (starting), in the wanted order', async () => {
    const d = await setup();
    attachedNow = [];
    await three(d);
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2 });
    // Leased t3, then t1, then t2: run and starting follow the leases, first leased first.
    await activate(d, 't3');
    now += 1000;
    await activate(d, 't1');
    now += 1000;
    await activate(d, 't2');
    let w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run.map((x: Body) => x.template)).toEqual(['t3', 't1', 't2']);
    expect(w.starting).toEqual([hash('3'), hash('1'), hash('2')]);
    // t3 attaches: it is no longer starting, and still in run.
    attachedNow = ['sbx_t3'];
    w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run.map((x: Body) => x.template)).toEqual(['t3', 't1', 't2']);
    expect(w.starting).toEqual([hash('1'), hash('2')]);
    // Another host's builds are never in this host's starting.
    expect(((await HANDLERS.hostWanted!(asHost('host-2'), d)).body as Body).starting).toEqual([]);
  });

  it('leaves starting out when the presence cannot be read (the agent counts its own starts)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventoryStart(d, 'host-1', { [hash('1')]: 't1' }, { startConcurrency: 4 });
    await activate(d, 't1');
    d.presence = {
      list: async () => {
        throw new Error('relay down');
      },
    };
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.run).toHaveLength(1);
    expect(w).not.toHaveProperty('starting');
  });

  it('reads a build beyond its host start limit as activating, queued, with its 1-based position', async () => {
    const d = await setup();
    attachedNow = [];
    await three(d);
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2, startSeconds: 40 });
    for (const id of ['t1', 't2', 't3']) {
      await activate(d, id);
      now += 1000;
    }
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2, startSeconds: 40 });
    expect(await build(d, 't1')).toMatchObject({
      readiness: 'activating',
      queued: false,
      queuePosition: 1,
    });
    expect(await build(d, 't2')).toMatchObject({ queued: false, queuePosition: 2 });
    expect(await build(d, 't3')).toMatchObject({
      readiness: 'activating',
      queued: true,
      queuePosition: 3,
    });
    // t1 attaches: it leaves the line (active, no queue fields), and t3 moves up into a slot.
    attachedNow = ['sbx_t1'];
    const b1 = await build(d, 't1');
    expect(b1.readiness).toBe('active');
    expect(b1).not.toHaveProperty('queued');
    expect(await build(d, 't3')).toMatchObject({ queued: false, queuePosition: 2 });
    // The hosts block shows the host's start figures and its line.
    const list = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(list.hosts[0].start).toEqual({ concurrency: 2, seconds: 40, starting: 2, queued: 0 });
    attachedNow = [];
    const list2 = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(list2.hosts[0].start).toEqual({ concurrency: 2, seconds: 40, starting: 2, queued: 1 });
  });

  it("a build whose worker won't start leaves its host's start line", async () => {
    const d = await setup();
    attachedNow = [];
    await three(d);
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2, startSeconds: 40 });
    for (const id of ['t1', 't2', 't3']) {
      await activate(d, id);
      now += 1000;
    }
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2, startSeconds: 40 });
    expect(await build(d, 't3')).toMatchObject({ queued: true, queuePosition: 3 });
    // The host can't start t1 (not installed, no install coming): t1 is unavailable, out of the
    // line, and t2 and t3 move up into its slots.
    await HANDLERS.hostWorkerReport!(
      asHost(
        'host-1',
        {},
        {
          buildId: hash('1'),
          event: 'refused',
          reason: 'worker not installed',
          code: 'not_installed',
        },
      ),
      d,
    );
    const b1 = await build(d, 't1');
    expect(b1).toMatchObject({ readiness: 'unavailable', readinessReason: 'not_installed' });
    expect(b1).not.toHaveProperty('queuePosition');
    expect(await build(d, 't2')).toMatchObject({ queued: false, queuePosition: 1 });
    expect(await build(d, 't3')).toMatchObject({ queued: false, queuePosition: 2 });
    // t3 is in the first wave: one start's wait.
    expect(await retryOf(() => createSandbox(d, { template: 't3' }))).toEqual({
      code: 'template_not_active',
      retryAfterS: 40,
    });
    const list = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(list.hosts[0].start).toEqual({ concurrency: 2, seconds: 40, starting: 2, queued: 0 });
    // The wanted answer's `starting` is the agent's own start book (it counts only units it runs):
    // unchanged, t1 is still listed.
    const w = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(w.starting).toEqual([hash('1'), hash('2'), hash('3')]);
  });

  it("answers template_not_active with Retry-After from the build's position: ceil(position / concurrency) x startSeconds", async () => {
    const d = await setup();
    attachedNow = [];
    await three(d);
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2, startSeconds: 40 });
    await activate(d, 't1');
    now += 1000;
    await activate(d, 't2');
    now += 1000;
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2, startSeconds: 40 });
    // First use of t3 takes its lease: third in line, the second wave, 2 x 40 s.
    expect(await retryOf(() => createSandbox(d, { template: 't3' }))).toEqual({
      code: 'template_not_active',
      retryAfterS: 80,
    });
    // t1 is first in line: the first wave.
    expect(await retryOf(() => createSandbox(d, { template: 't1' }))).toEqual({
      code: 'template_not_active',
      retryAfterS: 40,
    });
    // One start at a time: the third waits three waves (3 x 20.4 s, rounded up).
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 1, startSeconds: 20.4 });
    expect(await retryOf(() => createSandbox(d, { template: 't3' }))).toEqual({
      code: 'template_not_active',
      retryAfterS: 62,
    });
    // No start measured yet: the line is shown, and Retry-After is as before.
    await inventoryStart(d, 'host-1', holds3, { startConcurrency: 2 });
    expect(await build(d, 't3')).toMatchObject({ queued: true, queuePosition: 3 });
    expect(await retryOf(() => createSandbox(d, { template: 't3' }))).toEqual({
      code: 'template_not_active',
      retryAfterS: 30,
    });
    const list = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(list.hosts[0].start).toEqual({ concurrency: 2, seconds: null, starting: 2, queued: 1 });
  });

  it('changes nothing for an agent that reports no startConcurrency (version skew)', async () => {
    const d = await setup();
    attachedNow = [];
    await three(d);
    await inventoryStart(d, 'host-1', holds3, null);
    for (const id of ['t1', 't2', 't3']) {
      await activate(d, id);
      now += 1000;
    }
    await inventoryStart(d, 'host-1', holds3, null);
    const b3 = await build(d, 't3');
    expect(b3.readiness).toBe('activating');
    expect(b3).not.toHaveProperty('queued');
    expect(b3).not.toHaveProperty('queuePosition');
    expect(await retryOf(() => createSandbox(d, { template: 't3' }))).toEqual({
      code: 'template_not_active',
      retryAfterS: 30,
    });
    const list = (await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body;
    expect(list.hosts[0]).not.toHaveProperty('start');
    // A malformed figure is dropped, never guessed: no start line either.
    for (const bad of [
      { startConcurrency: 0 },
      { startConcurrency: -1 },
      { startConcurrency: 1.5 },
    ]) {
      await inventoryStart(d, 'host-1', holds3, { ...bad, startSeconds: 40 });
      expect(await build(d, 't3')).not.toHaveProperty('queued');
    }
    expect(parseHostStart({ startConcurrency: 4, startSeconds: -3 })).toEqual({ concurrency: 4 });
    expect(parseHostStart({ startSeconds: 40 })).toBeUndefined();
  });

  it('places a build on a host already running its worker, with or without memory figures', () => {
    const doc = (id: string, h: string): TemplateDoc => ({
      schema: 'moca-template/1',
      id,
      owner: 'github:1',
      visibility: 'deployment',
      description: '',
      tags: { default: h },
      builds: [
        {
          buildId: h,
          status: 'registered',
          profile: 'base',
          worker: `w_${id}`,
          spec: { tools: [] },
          createdAt: 0,
          leases: [{ subject: 'github:1', until: 10_000, since: 1 }],
        },
      ],
      createdAt: 0,
    });
    const docs = [doc('a', hash('a'))];
    const holds = { [hash('a')]: 'a' };
    // Without memory figures: h1 first by id, unless h2 runs w_a.
    const bare = (running?: string[]): HostView[] => [
      { id: 'h1', holds, activeLimit: 4, at: 100 },
      {
        id: 'h2',
        holds,
        activeLimit: 4,
        at: 100,
        ...(running ? { memory: { running } } : {}),
      },
    ];
    expect(place(docs, bare(), 100).placed.get(hash('a'))).toBe('h1');
    expect(place(docs, bare([]), 100).placed.get(hash('a'))).toBe('h1');
    expect(place(docs, bare(['w_a']), 100).placed.get(hash('a'))).toBe('h2');
    // With memory figures, as memory-aware placement already did.
    const mem = { totalMib: 65536, availableMib: 60000, floorMib: 4096, pressureLimit: 10 };
    const fig: HostView[] = [
      { id: 'h1', holds, activeLimit: 4, at: 100, memory: { ...mem, running: [] } },
      { id: 'h2', holds, activeLimit: 4, at: 100, memory: { ...mem, running: ['w_a'] } },
    ];
    expect(place(docs, fig, 100).placed.get(hash('a'))).toBe('h2');
    // A running worker on a host without figures is not charged memory anywhere.
    const p = place(
      docs,
      [fig[0]!, { id: 'h2', holds, activeLimit: 4, memory: { running: ['w_a'] } }],
      100,
    );
    expect(p.placed.get(hash('a'))).toBe('h2');
    expect(p.memory.get('h1')!.pendingMib).toBe(0);
  });

  it('computes the start line and its estimate purely', () => {
    expect(startRetryAfterS({ host: 'h', position: 5, queued: true }, undefined)).toBeNull();
    const h: HostView = {
      id: 'h',
      holds: {},
      activeLimit: 8,
      start: { concurrency: 4, seconds: 20 },
    };
    expect(startRetryAfterS({ host: 'h', position: 1, queued: false }, h)).toBe(20);
    expect(startRetryAfterS({ host: 'h', position: 4, queued: false }, h)).toBe(20);
    expect(startRetryAfterS({ host: 'h', position: 5, queued: true }, h)).toBe(40);
    expect(startRetryAfterS({ host: 'h', position: 25, queued: true }, h)).toBe(7 * 20);
    expect(
      startRetryAfterS(
        { host: 'h', position: 1, queued: false },
        { ...h, start: { concurrency: 4 } },
      ),
    ).toBeNull();
  });
});

describe('cold-start pacing: the idle grace', () => {
  const GRACE = 600;
  const nowS = () => Math.floor(now / 1000);
  /**
   * An inventory with the agent's idle grace (null: an agent that reports none) and the workers it
   * runs (runningWorkers); memory figures only when given.
   */
  const inventoryGrace = (
    d: TestDeps,
    holds: Record<string, string>,
    grace: unknown,
    running: string[],
    activeLimit = 8,
    figures: Record<string, unknown> = {},
  ) =>
    HANDLERS.hostInventory!(
      asHost(
        'host-1',
        {},
        {
          holds: Object.entries(holds).map(([manifestHash, template]) => ({
            manifestHash,
            template,
          })),
          limits: {
            activeLimit,
            idleLimitSeconds: 3600,
            ...(grace === null ? {} : { idleGraceSeconds: grace }),
          },
          memory: { runningWorkers: running, ...figures },
        },
      ),
      d,
    );
  const wanted = async (d: TestDeps) =>
    (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
  const ids = (xs: Body[]) => xs.map((x) => x.template);
  const build = async (d: TestDeps, id: string) =>
    ((await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id } }), d)).body as Body)
      .builds[0] as Body;
  const deactivate = (d: TestDeps, id: string, body: unknown = {}, principal = alice) =>
    HANDLERS.deactivateTemplate!(ctx({ principal, params: { id }, body }), d);
  const hostsBlock = async (d: TestDeps) =>
    ((await HANDLERS.listTemplates!(ctx({ principal: alice }), d)).body as Body).hosts[0] as Body;
  const one = { [hash('1')]: 't1' };
  const two = { [hash('1')]: 't1', [hash('2')]: 't2' };
  /** t1 registered, leased, running and attached on host-1, then released by alice at `released`. */
  const released = async (grace: unknown = GRACE, holds = one, activeLimit = 8) => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    if (holds !== one) await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventoryGrace(d, holds, grace, [], activeLimit);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    await inventoryGrace(d, holds, grace, ['sbx_t1'], activeLimit);
    now += 10_000;
    await deactivate(d, 't1');
    return d;
  };

  it('with no grace (0, or an agent that reports none), a released build is stopped as today', async () => {
    for (const g of [0, null, -1, 1.5, '600', 86_401]) {
      const d = await released(g);
      const w = await wanted(d);
      expect(ids(w.stop)).toEqual(['t1']);
      expect(w.run).toEqual([]);
      expect(w).not.toHaveProperty('graced');
      expect(await build(d, 't1')).not.toHaveProperty('graced');
      const h = await hostsBlock(d);
      expect(h).not.toHaveProperty('graced');
      expect(h).not.toHaveProperty('idleGraceSeconds');
      expect(d.hosts!.get('host-1')!.idleGraceSeconds ?? 0).toBe(0);
    }
  });

  it('keeps a released build in run, graced, until its last lease end + the grace; then stop', async () => {
    const d = await released();
    const end = nowS();
    let w = await wanted(d);
    expect(ids(w.run)).toEqual(['t1']);
    expect(w.graced).toEqual([hash('1')]);
    expect(w.stop).toEqual([]);
    expect(w.starting).toEqual([]);
    const b = await build(d, 't1');
    expect(b).toMatchObject({ readiness: 'deactivating', graced: true, gracedUntil: end + GRACE });
    expect(await hostsBlock(d)).toMatchObject({
      idleGraceSeconds: GRACE,
      graced: 1,
      active: { limit: 8, used: 0 },
    });
    // The record of the release, as today (no stopNow).
    const rec = (await d.provenance!.chain('template/t1')).at(-1)!;
    expect(rec).toMatchObject({ kind: 'deactivate', body: { leases: 1, all: false } });
    expect(rec.body).not.toHaveProperty('stopNow');
    // The grace ends: stopped.
    now += (GRACE - 1) * 1000;
    // The agent keeps reporting (a host silent for over HOST_STALE_S leaves placement).
    await inventoryGrace(d, one, GRACE, ['sbx_t1']);
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    now += 1000;
    await inventoryGrace(d, one, GRACE, ['sbx_t1']);
    w = await wanted(d);
    expect(ids(w.stop)).toEqual(['t1']);
    expect(w.run).toEqual([]);
    expect(w.graced).toEqual([]);
    expect(await build(d, 't1')).not.toHaveProperty('graced');
    expect((await hostsBlock(d)).graced).toBe(0);
  });

  it('writes the ownership record of a graced build it keeps on the host (host failover §6.2)', async () => {
    const d = await released();
    const owners = new MemoryBuildOwners();
    d.buildOwners = owners;
    const w = await wanted(d);
    expect(w.graced).toEqual([hash('1')]);
    expect(await owners.get(hash('1'))).toEqual({ host: 'host-1', epoch: 0 });
  });

  it('never graces a retired build: a graced one retired is stopped at once', async () => {
    const d = await released();
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    await HANDLERS.retireTemplate!(ctx({ principal: alice, params: { id: 't1' }, body: {} }), d);
    const w = await wanted(d);
    expect(w.run).toEqual([]);
    expect(w.graced).toEqual([]);
    expect(w.stop).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
  });

  it("keeps a retired build out of stop while a graced build shares its worker, then the graced one's grace decides", async () => {
    const d = await setup();
    // Two builds of t1 from one image: both name worker sbx_t1.
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't1', hash('2'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    const holds = { [hash('1')]: 't1', [hash('2')]: 't1' };
    await inventoryGrace(d, holds, GRACE, []);
    await activate(d, 't1', alice, { build: hash('2') });
    attachedNow = ['sbx_t1'];
    await inventoryGrace(d, holds, GRACE, ['sbx_t1']);
    now += 10_000;
    await deactivate(d, 't1');
    await HANDLERS.retireTemplateBuild!(
      ctx({ principal: alice, params: { id: 't1', build: hash('1') } }),
      d,
    );
    const two = { template: 't1', buildId: hash('2'), worker: 'sbx_t1' };
    let w = await wanted(d);
    // Build 2 is graced, its worker kept running; the retired build 1 shares it: not stopped.
    expect(w.run).toEqual([two]);
    expect(w.graced).toEqual([hash('2')]);
    expect(w.stop).toEqual([]);
    // The grace ends: build 2's worker stops, by build 2's own entry, once.
    now += GRACE * 1000;
    await inventoryGrace(d, holds, GRACE, ['sbx_t1']);
    w = await wanted(d);
    expect(w.run).toEqual([]);
    expect(w.graced).toEqual([]);
    expect(w.stop).toEqual([two]);
  });

  it('graces from the end of a lease that ran out, not only a deactivate', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventoryGrace(d, one, GRACE, []);
    await activate(d, 't1', alice, { leaseSeconds: 120 });
    const until = nowS() + 120;
    attachedNow = ['sbx_t1'];
    now += 200_000;
    await inventoryGrace(d, one, GRACE, ['sbx_t1']);
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    expect((await build(d, 't1')).gracedUntil).toBe(until + GRACE);
    // A worker the agent does not report running is never graced (nothing to keep).
    await inventoryGrace(d, one, GRACE, []);
    expect(ids((await wanted(d)).stop)).toEqual(['t1']);
  });

  it('a lease taken during the grace keeps the worker running, un-graced; first use serves at once', async () => {
    const d = await released();
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    // First use on the graced, attached worker: a lease, and the create succeeds with no wait.
    const sb = await HANDLERS.createSandbox!(ctx({ principal: bob, body: { template: 't1' } }), d);
    expect(sb.status).toBe(201);
    const w = await wanted(d);
    expect(ids(w.run)).toEqual(['t1']);
    expect(w.graced).toEqual([]);
    expect(w.stop).toEqual([]);
    const b = await build(d, 't1');
    expect(b.readiness).toBe('active');
    expect(b).not.toHaveProperty('graced');
  });

  it('a wanted build that needs the slot displaces the graced worker (activeLimit)', async () => {
    const d = await released(GRACE, two, 1);
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    // t2 fits only in t1's slot: placed, not refused, and t1 is stopped.
    const r = (await activate(d, 't2')).body as Body;
    expect(r.host).toBe('host-1');
    const w = await wanted(d);
    expect(ids(w.run)).toEqual(['t2']);
    expect(ids(w.stop)).toEqual(['t1']);
    expect(w.graced).toEqual([]);
    expect(await build(d, 't1')).not.toHaveProperty('graced');
    expect(await hostsBlock(d)).toMatchObject({ graced: 0, active: { limit: 1, used: 1 } });
    // Without a grace, as today: t1 (no lease) holds no slot, t2 is placed and t1 stopped.
    const plain = await released(0, two, 1);
    expect(((await activate(plain, 't2')).body as Body).host).toBe('host-1');
    expect(ids((await wanted(plain)).stop)).toEqual(['t1']);
  });

  it('a wanted build that needs the memory displaces the graced worker (memory headroom)', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    // Room for one 4096 + 128 worker above the floor, not two.
    const mem = (running: string[], avail: number) => ({
      memTotalMib: 12_288 + 4096,
      memAvailableMib: avail,
      memFloorMib: 12_288 - 4224,
      memPressureLimit: 10,
      runningWorkers: running,
    });
    const inv = (running: string[], avail: number) =>
      HANDLERS.hostInventory!(
        asHost(
          'host-1',
          {},
          {
            holds: Object.entries(two).map(([manifestHash, template]) => ({
              manifestHash,
              template,
            })),
            limits: { activeLimit: 8, idleLimitSeconds: 3600, idleGraceSeconds: GRACE },
            memory: mem(running, avail),
          },
        ),
        d,
      );
    await inv([], 12_288 + 4096);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    await inv(['sbx_t1'], 12_288);
    now += 10_000;
    await deactivate(d, 't1');
    await inv(['sbx_t1'], 12_288);
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    expect((await hostsBlock(d)).memory.usedMib).toBe(4224);
    await activate(d, 't2');
    const w = await wanted(d);
    expect(ids(w.run)).toEqual(['t2']);
    expect(ids(w.stop)).toEqual(['t1']);
    expect(w.graced).toEqual([]);
  });

  it('re-checks for a lease at stop time: one taken between the decisions keeps the worker', async () => {
    const d = await released(GRACE, two, 1);
    await activate(d, 't2');
    // A lease on t1 lands after the wanted answer read the catalog, before its stop is decided.
    const cat = d.templates!;
    const get = cat.get.bind(cat);
    cat.get = async (id: string) => {
      const doc = await get(id);
      if (!doc || id !== 't1') return doc;
      return {
        ...doc,
        builds: doc.builds.map((b) => ({
          ...b,
          leases: [{ subject: bob.sub, until: nowS() + 600, since: nowS() }],
        })),
      };
    };
    const w = await wanted(d);
    expect(ids(w.run)).toEqual(['t2']);
    expect(w.stop).toEqual([]);
    cat.get = get;
    expect(ids((await wanted(d)).stop)).toEqual(['t1']);
  });

  it('stopNow ends the grace: the build is stopped at the next answer, and the record says so', async () => {
    const d = await setup();
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventoryGrace(d, one, GRACE, []);
    await activate(d, 't1');
    await activate(d, 't1', bob);
    attachedNow = ['sbx_t1'];
    await inventoryGrace(d, one, GRACE, ['sbx_t1']);
    expect(
      await deactivate(d, 't1', { stopNow: 'yes' }).then(
        () => 'none',
        (e: { code: string }) => e.code,
      ),
    ).toBe('invalid_request');
    // Alice's stopNow while bob holds a lease: it stays wanted, and bob's later release is graced.
    await deactivate(d, 't1', { stopNow: true });
    expect(ids((await wanted(d)).run)).toEqual(['t1']);
    now += 5000;
    await deactivate(d, 't1', {}, bob);
    expect((await wanted(d)).graced).toEqual([hash('1')]);
    // A stopNow on a graced build ends its grace (no lease to drop: still recorded).
    now += 5000;
    const r = (await deactivate(d, 't1', { stopNow: true })).body as Body;
    expect(r.released).toBe(0);
    const w = await wanted(d);
    expect(ids(w.stop)).toEqual(['t1']);
    expect(w.graced).toEqual([]);
    const rec = (await d.provenance!.chain('template/t1')).at(-1)!;
    expect(rec).toMatchObject({
      kind: 'deactivate',
      subject: alice.sub,
      body: { leases: 0, all: false, stopNow: true },
    });
    // Again: nothing left to end, no second record.
    const n = (await d.provenance!.chain('template/t1')).length;
    await deactivate(d, 't1', { stopNow: true });
    expect((await d.provenance!.chain('template/t1')).length).toBe(n);
    // A release with stopNow that drops the last lease: no grace, the record carries it.
    await activate(d, 't1');
    now += 5000;
    await deactivate(d, 't1', { stopNow: true });
    expect(ids((await wanted(d)).stop)).toEqual(['t1']);
    expect((await d.provenance!.chain('template/t1')).at(-1)).toMatchObject({
      kind: 'deactivate',
      body: { leases: 1, stopNow: true },
    });
    // A later lease and plain release is graced again.
    await activate(d, 't1');
    now += 5000;
    await deactivate(d, 't1');
    expect((await wanted(d)).graced).toEqual([hash('1')]);
  });

  it('never graces a worker with a live sandbox (it drains, as today), nor counts it', async () => {
    const d = await released();
    const sb = (
      await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d)
    ).body as Body;
    now += 5000;
    await deactivate(d, 't1');
    const w = await wanted(d);
    expect(w.graced).toEqual([]);
    expect(w.stop).toEqual([]);
    expect(w.run).toEqual([]);
    await HANDLERS.deleteSandbox!(ctx({ principal: alice, params: { id: sb.id } }), d);
    expect((await wanted(d)).graced).toEqual([hash('1')]);
  });
});

describe('the memory allowance (self-serve templates §5.2)', () => {
  const Q = { templates: 100, buildsQueued: 10, active: 8 };
  /** Sets subjects' memoryMib (an override each, the three counters as Q) and the default's. */
  const allow = (
    d: TestDeps,
    subjects: Record<string, number | Partial<typeof Q & { memoryMib: number }>>,
    def?: number,
  ) =>
    d.policy!.update(
      (cur) => ({
        ...cur,
        quota: { ...cur.quota, ...(def !== undefined ? { memoryMib: def } : {}) },
        quotaBySubject: {
          ...cur.quotaBySubject,
          ...Object.fromEntries(
            Object.entries(subjects).map(([s, v]) => [
              s,
              typeof v === 'number' ? { ...Q, memoryMib: v } : { ...Q, ...v },
            ]),
          ),
        },
      }),
      'github:admin',
    );
  const cost = async (d: TestDeps, id: string) => costMib((await d.templates!.get(id))!.builds[0]!);
  const refusal = (f: () => Promise<unknown>) =>
    f().then(
      () => null,
      (e: { code: string; message: string; extra?: Body }) => e,
    );
  /** alice's t1, t2 and t3 on host-1 (room for eight), nothing running. */
  async function three(): Promise<TestDeps> {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await registered(d, 't3', hash('3'), 'sbx_t3');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' }, 8);
    return d;
  }
  const quotaOf = async (d: TestDeps, principal = alice) =>
    ((await HANDLERS.getQuota!(ctx({ principal }), d)).body as Body).memory;

  it('charges the owner for a lease anyone takes on their template', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    expect(c).toBe(4096 + workerOverheadMib);
    // The limit fits both held builds but not this build too, and differs from each figure in
    // the message, so a swapped figure cannot pass as another.
    const limit = 2 * c + 512;
    await allow(d, { [alice.sub]: limit });
    expect((await activate(d, 't1', bob)).status).toBe(200);
    expect((await activate(d, 't2', alice)).status).toBe(200);
    const e = await refusal(() => activate(d, 't3', alice));
    expect(e).toMatchObject({
      code: 'quota_exceeded',
      message: `your memory allowance (${limit} MiB) is full: this build takes ${c} MiB, and your active templates hold ${2 * c} MiB`,
    });
    expect(e!.extra).toEqual({
      quota: 'memory',
      owner: alice.sub,
      limitMib: limit,
      usedMib: 2 * c,
      costMib: c,
      heldBy: [
        { template: 't1', buildId: hash('1'), costMib: c },
        { template: 't2', buildId: hash('2'), costMib: c },
      ],
    });
    // No lease is kept on a refusal.
    expect((await d.templates!.get('t3'))!.builds[0]!.leases ?? []).toEqual([]);
  });

  it("says it is the owner's allowance when the caller is not the owner", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    // t2's guest is 256 MiB: its cost differs from t1's and from the limit, so the message's
    // cost, held and allowance figures cannot be swapped without the test seeing it.
    await registered(d, 't2', hash('2'), 'sbx_t2', alice, {
      spec: { ...BASE_SPEC, guest_ram_mb: 256 },
      guestRamMb: 256,
    });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 8);
    const c = await cost(d, 't1');
    const small = await cost(d, 't2');
    expect(small).toBe(256 + workerOverheadMib);
    // Each fits alone; both do not.
    const limit = c + 256;
    await allow(d, { [alice.sub]: limit, [bob.sub]: 100_000 });
    await activate(d, 't1', alice);
    const e = await refusal(() => activate(d, 't2', bob));
    expect(e).toMatchObject({
      code: 'quota_exceeded',
      message: `the owner's memory allowance is full (${alice.sub}: this build takes ${small} MiB, and their active templates hold ${c} of ${limit} MiB)`,
      extra: { quota: 'memory', owner: alice.sub, limitMib: limit, usedMib: c, costMib: small },
    });
  });

  it('says a build over the whole allowance directly, held or not (#1397)', async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1', alice, {
      spec: { ...BASE_SPEC, guest_ram_mb: 256 },
      guestRamMb: 256,
    });
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 8);
    const c = await cost(d, 't2');
    const small = await cost(d, 't1');
    await allow(d, { [alice.sub]: 2048, [bob.sub]: 100_000 });
    // Nothing held: the allowance is not full; the build alone is over it.
    const none = await refusal(() => activate(d, 't2', alice));
    expect(none).toMatchObject({
      code: 'quota_exceeded',
      message: `this build takes ${c} MiB, more than your whole memory allowance (2048 MiB)`,
    });
    expect(none!.extra).toMatchObject({ usedMib: 0, costMib: c, limitMib: 2048 });
    // The smaller template held besides: still the build alone over the allowance, not "is
    // full" — freeing what is held can never make room for it.
    expect((await activate(d, 't1', alice)).status).toBe(200);
    const held = await refusal(() => activate(d, 't2', alice));
    expect(held).toMatchObject({
      code: 'quota_exceeded',
      message: `this build takes ${c} MiB, more than your whole memory allowance (2048 MiB)`,
    });
    expect(held!.extra).toMatchObject({ usedMib: small, costMib: c, limitMib: 2048 });
    // A caller who is not the owner: the owner's whole allowance.
    const owners = await refusal(() => activate(d, 't2', bob));
    expect(owners).toMatchObject({
      code: 'quota_exceeded',
      message: `this build takes ${c} MiB, more than ${alice.sub}'s whole memory allowance (2048 MiB)`,
    });
    // The boundary the split turns on: the build's cost exactly the allowance. With the smaller
    // build held the allowance is full — freeing it really makes room — not more than the whole
    // allowance; and at nothing held the build fits, for 0 + c is not over c. Both variants: the
    // caller's own allowance, and the owner's for a caller who is not the owner.
    await allow(d, { [alice.sub]: c });
    const boundary = await refusal(() => activate(d, 't2', alice));
    expect(boundary).toMatchObject({
      code: 'quota_exceeded',
      message: `your memory allowance (${c} MiB) is full: this build takes ${c} MiB, and your active templates hold ${small} MiB`,
    });
    const theirs = await refusal(() => activate(d, 't2', bob));
    expect(theirs).toMatchObject({
      code: 'quota_exceeded',
      message: `the owner's memory allowance is full (${alice.sub}: this build takes ${c} MiB, and their active templates hold ${small} of ${c} MiB)`,
    });
    await HANDLERS.deactivateTemplate!(ctx({ principal: alice, params: { id: 't1' } }), d);
    expect((await activate(d, 't2', alice)).status).toBe(200);
    // And for a caller who is not the owner, at nothing held: the same fit.
    await HANDLERS.deactivateTemplate!(ctx({ principal: alice, params: { id: 't2' } }), d);
    expect((await activate(d, 't2', bob)).status).toBe(200);
  });

  it("names in heldBy only the owner's templates the caller can see; usedMib is the whole", async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: 2 * c, [bob.sub]: 100_000 });
    await activate(d, 't1', alice);
    await activate(d, 't2', alice);
    // t2 is private: bob may not learn it exists.
    await HANDLERS.updateTemplate!(
      ctx({ principal: alice, params: { id: 't2' }, body: { visibility: 'private' } }),
      d,
    );
    const toBob = await refusal(() => activate(d, 't3', bob));
    expect(toBob).toMatchObject({ code: 'quota_exceeded' });
    expect(toBob!.extra).toMatchObject({ usedMib: 2 * c, limitMib: 2 * c });
    expect(toBob!.extra!.heldBy).toEqual([{ template: 't1', buildId: hash('1'), costMib: c }]);
    expect(JSON.stringify(toBob)).not.toContain('t2');
    // The owner sees all of hers; so does an admin.
    const toAlice = await refusal(() => activate(d, 't3', alice));
    expect(toAlice!.extra!.heldBy.map((x: Body) => x.template)).toEqual(['t1', 't2']);
    const toAdmin = await refusal(() => activate(d, 't3', admin));
    expect(toAdmin!.extra!.heldBy.map((x: Body) => x.template)).toEqual(['t1', 't2']);
  });

  it('never refuses a lease on a build already charged', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: 2 * c });
    await activate(d, 't1', bob);
    await activate(d, 't2', alice);
    // The allowance is lowered below what she holds.
    await allow(d, { [alice.sub]: c });
    expect((await activate(d, 't2', alice)).status).toBe(200);
    expect((await activate(d, 't1', bob)).status).toBe(200);
    expect((await activate(d, 't1', alice)).status).toBe(200);
    // A lease on one not charged yet is refused.
    expect((await refusal(() => activate(d, 't3', alice)))?.extra).toMatchObject({
      quota: 'memory',
      usedMib: 2 * c,
      limitMib: c,
    });
  });

  it('charges one worker once, whichever of its builds hold it', async () => {
    const d = await three();
    // A second build of t1 from the same image: the same worker, sbx_t1.
    await registered(d, 't1', hash('4'), 'sbx_t1', alice, { another: true, vcpus: 4 });
    const holds = { [hash('1')]: 't1', [hash('4')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' };
    await inventory(d, 'host-1', holds, 8);
    const t1 = (await d.templates!.get('t1'))!;
    expect(t1.builds.filter((b) => b.status === 'registered').map((b) => b.worker)).toEqual([
      'sbx_t1',
      'sbx_t1',
    ]);
    const c = costMib(t1.builds[0]!);
    await allow(d, { [alice.sub]: c });
    // Only build 1 is leased, its worker not started yet: a lease on build 2 is the same worker,
    // already charged, so it is never refused.
    expect((await activate(d, 't1', alice, { build: hash('1') })).status).toBe(200);
    expect((await activate(d, 't1', bob, { build: hash('4') })).status).toBe(200);
    expect((await quotaOf(d)).usedMib).toBe(c);
    await allow(d, { [alice.sub]: 2 * c });
    // Build 2's lease ends; build 1's stays and the worker runs: both builds are chargeable, one
    // worker is charged once, at the leased build.
    await HANDLERS.deactivateTemplate!(ctx({ principal: bob, params: { id: 't1' }, body: {} }), d);
    const leases = (id: string) =>
      d.templates!.get('t1').then((t) => t!.builds.find((b) => b.buildId === id)!.leases ?? []);
    expect(await leases(hash('4'))).toEqual([]);
    expect(await leases(hash('1'))).toHaveLength(1);
    await inventory(d, 'host-1', holds, 8, [], { runningWorkers: ['sbx_t1'] });
    expect(await quotaOf(d)).toEqual({
      limitMib: 2 * c,
      usedMib: c,
      source: 'subject',
      charged: [{ template: 't1', buildId: hash('1'), costMib: c }],
    });
    // An activation that fits is admitted.
    expect((await activate(d, 't2', alice)).status).toBe(200);
    expect((await quotaOf(d)).usedMib).toBe(2 * c);
  });

  it("charges the owner for a non-owner's first use", async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: c, [bob.sub]: 100_000 });
    // bob's sandbox create on alice's t1 takes a lease (first use): bob's, charged to alice.
    const first = await refusal(() =>
      HANDLERS.createSandbox!(ctx({ principal: bob, body: { template: 't1' } }), d),
    );
    expect(first).toMatchObject({ code: 'template_not_active' });
    const t1 = (await d.templates!.get('t1'))!.builds[0]!;
    expect((t1.leases ?? []).map((l) => l.subject)).toEqual([bob.sub]);
    expect(await quotaOf(d)).toEqual({
      limitMib: c,
      usedMib: c,
      source: 'subject',
      charged: [{ template: 't1', buildId: hash('1'), costMib: c }],
    });
    expect(await quotaOf(d, bob)).toMatchObject({ usedMib: 0, charged: [] });
    // alice's allowance is full: bob's first use of her t2 is refused on it.
    const e = await refusal(() =>
      HANDLERS.createSandbox!(ctx({ principal: bob, body: { template: 't2' } }), d),
    );
    expect(e).toMatchObject({
      code: 'quota_exceeded',
      extra: { quota: 'memory', owner: alice.sub, usedMib: c, limitMib: c },
    });
    expect((await d.templates!.get('t2'))!.builds[0]!.leases ?? []).toEqual([]);
  });

  it('releases the charge when its lease expires', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: c });
    await activate(d, 't1', alice, { leaseSeconds: 60 });
    expect((await quotaOf(d)).usedMib).toBe(c);
    expect((await refusal(() => activate(d, 't2', alice)))?.code).toBe('quota_exceeded');
    // No deactivate: the lease runs out, and nothing else holds the worker.
    now += 61_000;
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' }, 8);
    expect(await quotaOf(d)).toMatchObject({ usedMib: 0, charged: [] });
    expect((await activate(d, 't2', alice)).status).toBe(200);
    expect((await quotaOf(d)).charged).toEqual([
      { template: 't2', buildId: hash('2'), costMib: c },
    ]);
  });

  it('recomputes the same charge after a control-plane restart', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: 3 * c });
    await activate(d, 't1', alice);
    // t2's worker runs with no lease: charged through its host's report alone.
    const holds = { [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' };
    await inventory(d, 'host-1', holds, 8, [hash('2')]);
    const before = await quotaOf(d);
    expect(before.usedMib).toBe(2 * c);
    // A restart: the host registry is memory only, so it starts empty; the leases are stored.
    d.hosts = new HostRegistry();
    expect((await quotaOf(d)).usedMib).toBe(c);
    // The host's next inventory re-sends what it runs: the same charge.
    await inventory(d, 'host-1', holds, 8, [hash('2')]);
    expect(await quotaOf(d)).toEqual(before);
  });

  it('counts a draining worker with no lease', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: c });
    await activate(d, 't1', alice);
    attachedNow = ['sbx_t1'];
    const s = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d);
    expect(s.status).toBe(201);
    await HANDLERS.deactivateTemplate!(
      ctx({ principal: alice, params: { id: 't1' }, body: {} }),
      d,
    );
    expect((await d.templates!.get('t1'))!.builds[0]!.leases ?? []).toEqual([]);
    expect((await refusal(() => activate(d, 't2', alice)))?.extra).toMatchObject({
      quota: 'memory',
      usedMib: c,
      heldBy: [{ template: 't1', buildId: hash('1'), costMib: c }],
    });
    expect(await quotaOf(d)).toEqual({
      limitMib: c,
      usedMib: c,
      source: 'subject',
      charged: [{ template: 't1', buildId: hash('1'), costMib: c }],
    });
  });

  it('counts a worker its host reports running, with no lease and no sandbox', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: c });
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 8, [hash('1')]);
    expect((await refusal(() => activate(d, 't2', alice)))?.extra).toMatchObject({
      quota: 'memory',
      heldBy: [{ template: 't1' }],
    });
    // The host goes stale: what it last said runs no longer counts.
    now += (HOST_STALE_S + 1) * 1000;
    await inventory(d, 'host-1', { [hash('2')]: 't2' }, 8);
    expect((await activate(d, 't2', alice)).status).toBe(200);
  });

  it("uses the caller's active when the owner has no allowance, even if the caller has one", async () => {
    const d = await three();
    await registered(d, 'b1', hash('b'), 'sbx_b1', bob);
    await inventory(
      d,
      'host-1',
      { [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3', [hash('b')]: 'b1' },
      8,
    );
    // Auto-install off; alice has no allowance, bob has one and active 1.
    await allow(d, { [bob.sub]: { memoryMib: 100_000, active: 1 } });
    // bob's own b1 is on his allowance, so it takes none of his active.
    expect((await activate(d, 'b1', bob)).status).toBe(200);
    expect((await activate(d, 't1', bob)).status).toBe(200);
    const e = await refusal(() => activate(d, 't2', bob));
    expect(e).toMatchObject({ code: 'quota_exceeded', extra: { quota: 'active' } });
    expect(((await HANDLERS.getQuota!(ctx({ principal: bob }), d)).body as Body).active).toEqual({
      limit: 1,
      used: 1,
    });
  });

  it('checks no quota for a declared template', async () => {
    // Auto-install off and no memoryMib anywhere: alice's own leases fall under her active (1).
    const d = await setup(1, [{ id: 'py', worker: 'sbx_py', description: 'py', tools: [] }]);
    attachedNow = ['sbx_py'];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    // A host-managed build an admin adds to the declared template (owner null).
    await registered(d, 'py', hash('9'), 'sbx_py2', admin, { another: true });
    expect((await d.templates!.get('py'))!.owner).toBeNull();
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2', [hash('9')]: 'py' }, 8);
    expect(await quotaOf(d)).toBeNull();
    await activate(d, 't1', alice); // her one active slot taken
    // The active rule is live: another of her own is refused.
    expect(await refusal(() => activate(d, 't2', alice))).toMatchObject({
      code: 'quota_exceeded',
      extra: { quota: 'active' },
    });
    // The declared template's build takes no active slot, and no memory charge.
    expect((await activate(d, 'py', alice, { build: hash('9') })).status).toBe(200);
    expect(((await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body).active).toEqual({
      limit: 1,
      used: 1,
    });
    // With auto-install on she reads as 0, and still: an imported build's sandbox create takes no
    // lease and passes no gate at all.
    d.config.workerTokens = true;
    const s = await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 'py' } }), d);
    expect(s.status).toBe(201);
    expect((await quotaOf(d)).charged).toEqual([
      { template: 't1', buildId: hash('1'), costMib: await cost(d, 't1') },
    ]);
  });

  it("with auto-install on and an old policy, refuses an owner's own activation at limit 0", async () => {
    const d = await three();
    const c = await cost(d, 't1');
    // Leased under the old rule (auto-install off), then auto-install is turned on.
    await activate(d, 't1', alice);
    d.config.workerTokens = true;
    expect((await d.policy!.current()).policy.quota.memoryMib).toBeUndefined();
    // Its worker is still wanted, and a renewal of the charged build passes.
    expect(((await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body).run).toEqual([
      { template: 't1', buildId: hash('1'), worker: 'sbx_t1' },
    ]);
    expect((await activate(d, 't1', alice)).status).toBe(200);
    const e = await refusal(() => activate(d, 't2', alice));
    expect(e).toMatchObject({ code: 'quota_exceeded' });
    expect(e!.extra).toEqual({
      quota: 'memory',
      owner: alice.sub,
      limitMib: 0,
      usedMib: c,
      costMib: c,
      heldBy: [{ template: 't1', buildId: hash('1'), costMib: c }],
    });
    expect(await quotaOf(d)).toMatchObject({ limitMib: 0, source: 'unset' });
  });

  it('two concurrent activations cannot both pass the allowance', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: 2 * c });
    await activate(d, 't1', alice); // room for exactly one more
    const g = gateActivateRecords(d);
    const out = await race(g, [() => activate(d, 't2', alice), () => activate(d, 't3', bob)]);
    expect(out.filter((x) => x === 'ok')).toHaveLength(1);
    expect(out.filter((x) => x === 'quota_exceeded')).toHaveLength(1);
    expect((await quotaOf(d)).usedMib).toBe(2 * c);
  });

  const promote = (d: TestDeps, id: string) =>
    HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id } }), d);
  const demote = (d: TestDeps, id: string) =>
    HANDLERS.demoteTemplate!(ctx({ principal: admin, params: { id } }), d);

  it("a promoted template is charged to nobody: its lease leaves the owner's usedMib at once", async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: c });
    await activate(d, 't1', alice); // full
    expect(await quotaOf(d)).toMatchObject({ usedMib: c });
    expect(await refusal(() => activate(d, 't2', alice))).toMatchObject({
      code: 'quota_exceeded',
    });
    // The promotion lands mid-lease: the charge leaves at once.
    expect((await promote(d, 't1')).status).toBe(200);
    expect((await d.templates!.get('t1'))!.builds[0]!.leases).toHaveLength(1);
    expect(await quotaOf(d)).toEqual({ limitMib: c, usedMib: 0, source: 'subject', charged: [] });
    expect((await activate(d, 't2', alice)).status).toBe(200);
    expect((await quotaOf(d)).charged).toEqual([
      { template: 't2', buildId: hash('2'), costMib: c },
    ]);
  });

  it('an activation of a system-wide template checks no quota', async () => {
    const d = await three();
    d.config.workerTokens = true;
    await allow(d, { [bob.sub]: 0 });
    // alice reads as 0 too (auto-install on, no memoryMib): her personal t1 is refused to bob.
    expect(await refusal(() => activate(d, 't1', bob))).toMatchObject({
      code: 'quota_exceeded',
      extra: { quota: 'memory', owner: alice.sub, limitMib: 0 },
    });
    await promote(d, 't1');
    expect((await activate(d, 't1', bob)).status).toBe(200);
    // No active slot either: bob's active is untouched.
    expect(((await HANDLERS.getQuota!(ctx({ principal: bob }), d)).body as Body).active).toEqual({
      limit: Q.active,
      used: 0,
    });
  });

  it('a demote that puts the owner over their allowance is allowed; their next activation is refused', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    await allow(d, { [alice.sub]: c });
    await promote(d, 't1');
    await activate(d, 't1', alice); // charged to nobody
    await activate(d, 't2', alice); // her allowance, full
    const r = await demote(d, 't1');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ systemWide: false });
    // Running leases stay: both charged now, over the allowance.
    expect(await quotaOf(d)).toMatchObject({ limitMib: c, usedMib: 2 * c });
    expect(await refusal(() => activate(d, 't3', alice))).toMatchObject({
      code: 'quota_exceeded',
      extra: { quota: 'memory', usedMib: 2 * c, limitMib: c },
    });
    // A renewal of a build already charged is never refused.
    expect((await activate(d, 't1', alice)).status).toBe(200);
  });

  it('GET /v1/quota shows memory, or null when no rule applies', async () => {
    const d = await three();
    const c = await cost(d, 't1');
    expect(await quotaOf(d)).toBeNull();
    await activate(d, 't1', bob);
    await allow(d, {}, 3 * c);
    expect(await quotaOf(d)).toEqual({
      limitMib: 3 * c,
      usedMib: c,
      source: 'default',
      charged: [{ template: 't1', buildId: hash('1'), costMib: c }],
    });
    // bob holds the lease, but the charge is alice's: none of it is his.
    expect(await quotaOf(d, bob)).toEqual({
      limitMib: 3 * c,
      usedMib: 0,
      source: 'default',
      charged: [],
    });
    await allow(d, { [alice.sub]: c });
    expect(await quotaOf(d)).toMatchObject({ limitMib: c, source: 'subject' });
  });
});

describe('system-wide first (self-serve templates §7)', () => {
  const promote = (d: TestDeps, id: string) =>
    HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id } }), d);
  const buildOf = async (d: TestDeps, id: string) =>
    ((await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id } }), d)).body as Body)
      .builds[0] as Body;
  const leasesOf = async (d: TestDeps, id: string) =>
    ((await d.templates!.get(id))!.builds[0]!.leases ?? []).filter(
      (l) => l.until > Math.floor(now / 1000),
    );
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      const x = e as { code: string; extra?: Record<string, string>; retryAfterS?: number };
      return {
        code: x.code,
        readiness: x.extra?.readiness,
        reason: x.extra?.reason,
        retryAfterS: x.retryAfterS,
      };
    }
    return { code: 'none' };
  };
  const nowS = () => Math.floor(now / 1000);
  const wanted = async (d: TestDeps, host = 'host-1') =>
    (await HANDLERS.hostWanted!(asHost(host), d)).body as Body;
  const report = (d: TestDeps, body: Record<string, unknown>, host = 'host-1') =>
    HANDLERS.hostWorkerReport!(asHost(host, {}, body), d);
  /**
   * alice's personal t1, leased and running on host-1 (one slot, no memory figures), and t2, held
   * there too and promoted to system-wide, not leased; `t3` too when asked (personal, held).
   */
  async function full(o: { t3?: boolean; t1SystemWide?: boolean } = {}): Promise<TestDeps> {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    if (o.t3) await registered(d, 't3', hash('3'), 'sbx_t3');
    const holds: Record<string, string> = { [hash('1')]: 't1', [hash('2')]: 't2' };
    if (o.t3) holds[hash('3')] = 't3';
    await inventory(d, 'host-1', holds, 1, [hash('1')]);
    expect((await promote(d, 't2')).status).toBe(200);
    if (o.t1SystemWide) expect((await promote(d, 't1')).status).toBe(200);
    expect((await activate(d, 't1')).status).toBe(200);
    await report(d, { buildId: hash('1'), event: 'attached' });
    attachedNow = ['sbx_t1'];
    now += 1000;
    return d;
  }

  it("keeps a system-wide lease that doesn't fit and answers activating, queued", async () => {
    const d = await full();
    const r = await activate(d, 't2');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      templateId: 't2',
      buildId: hash('2'),
      host: null,
      readiness: 'activating',
      queued: true,
    });
    // The lease is kept, with its record.
    expect((await leasesOf(d, 't2')).map((l) => l.subject)).toEqual([alice.sub]);
    const rec = (await d.provenance!.chain('template/t2')).at(-1)!;
    expect(rec).toMatchObject({ kind: 'activate', body: { buildId: hash('2') } });
    expect(rec.body).not.toHaveProperty('host');
    const b = await buildOf(d, 't2');
    expect(b).toMatchObject({ readiness: 'activating', queued: true });
    expect(b).not.toHaveProperty('queuePosition');
    expect(b).not.toHaveProperty('readinessReason');
    // t1 keeps its place, and is active.
    expect(await buildOf(d, 't1')).toMatchObject({ readiness: 'active' });
  });

  it('first use of it answers 409 template_not_active with Retry-After', async () => {
    const d = await full();
    expect(
      await refusal(() =>
        HANDLERS.createSandbox!(ctx({ principal: bob, body: { template: 't2' } }), d),
      ),
    ).toEqual({
      code: 'template_not_active',
      readiness: 'activating',
      reason: undefined,
      retryAfterS: 30,
    });
    expect((await leasesOf(d, 't2')).map((l) => l.subject)).toEqual([bob.sub]);
    expect((await d.provenance!.chain('template/t2')).at(-1)).toMatchObject({
      kind: 'activate',
      body: { reason: 'first_use' },
    });
    // The retry waits again, with no second lease.
    expect(
      (
        await refusal(() =>
          HANDLERS.createSandbox!(ctx({ principal: bob, body: { template: 't2' } }), d),
        )
      ).code,
    ).toBe('template_not_active');
    expect(await leasesOf(d, 't2')).toHaveLength(1);
  });

  it("still refuses a personal lease that doesn't fit (no_active_slot), keeping none", async () => {
    const d = await full({ t3: true });
    expect(await refusal(() => activate(d, 't3'))).toMatchObject({
      code: 'no_active_slot',
      readiness: 'unavailable',
    });
    expect(await leasesOf(d, 't3')).toEqual([]);
    // First use too.
    expect(
      (
        await refusal(() =>
          HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't3' } }), d),
        )
      ).code,
    ).toBe('no_active_slot');
    expect(await leasesOf(d, 't3')).toEqual([]);
  });

  it('refuses a system-wide lease no preemption could fit (no_active_slot)', async () => {
    // t1 is system-wide: never a candidate.
    const d = await full({ t1SystemWide: true });
    expect(await refusal(() => activate(d, 't2'))).toMatchObject({
      code: 'no_active_slot',
      readiness: 'unavailable',
    });
    expect(await leasesOf(d, 't2')).toEqual([]);
    // Nor when the only personal worker is held by a session's turn.
    const d2 = await full();
    d2.hosts!.markSessionUse(hash('1'), 'sbx_t1', nowS() + 600);
    expect((await refusal(() => activate(d2, 't2'))).code).toBe('no_active_slot');
    expect(await leasesOf(d2, 't2')).toEqual([]);
  });

  it("a system-wide lease takes a placed-but-not-started personal build's place", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1);
    await promote(d, 't2');
    expect((await activate(d, 't1')).body).toMatchObject({ host: 'host-1' });
    now += 1000;
    const r = await activate(d, 't2');
    expect(r.body).toMatchObject({ host: 'host-1' });
    expect(r.body).not.toHaveProperty('queued');
    expect((await wanted(d)).run.map((e: Body) => e.template)).toEqual(['t2']);
    expect(await buildOf(d, 't2')).toMatchObject({ readiness: 'activating' });
    expect(await buildOf(d, 't1')).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'no_slot',
    });
    // t1 keeps its lease: it is placed again when room appears.
    expect(await leasesOf(d, 't1')).toHaveLength(1);
  });

  it('a preempted personal build reads unavailable, preempted, and keeps its leases and charge', async () => {
    const d = await full();
    await d.policy!.update(
      (cur) => ({ ...cur, quota: { ...cur.quota, memoryMib: 100_000 } }),
      'github:admin',
    );
    await activate(d, 't2');
    // The host stops t1 for preemption.
    await report(d, { buildId: hash('1'), event: 'detached', reason: 'preempted' });
    attachedNow = [];
    expect(await buildOf(d, 't2')).toMatchObject({ readiness: 'activating' });
    expect(await buildOf(d, 't1')).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'preempted',
    });
    expect(await leasesOf(d, 't1')).toHaveLength(1);
    const q = ((await HANDLERS.getQuota!(ctx({ principal: alice }), d)).body as Body).memory;
    expect(q.charged.map((c: Body) => c.template)).toEqual(['t1']);
    // Past the no-flapping window, still preempted until it attaches again.
    now += 700_000;
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('2')]);
    expect(await buildOf(d, 't1')).toMatchObject({ readinessReason: 'preempted' });
  });

  it('asks the host to stop an idle personal worker: preempt lists it, run still has it, and the system-wide build is not in run yet', async () => {
    const d = await full();
    await activate(d, 't2');
    const w = await wanted(d);
    expect(w.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
    expect(w.preempt).toEqual([
      { template: 't1', buildId: hash('1'), worker: 'sbx_t1', for: hash('2') },
    ]);
    expect(w.stop).toEqual([]);
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBe(hash('2'));
    // Nothing to ask on a host that holds no waiting build.
    await inventory(d, 'host-2', { [hash('1')]: 't1' }, 1);
    expect((await wanted(d, 'host-2')).preempt).toEqual([]);
  });

  it('after detached (preempted): the personal build leaves run, the system-wide build enters run in the next answer, and a deactivate record names event preempted and for', async () => {
    const d = await full();
    await activate(d, 't2');
    await wanted(d);
    const r = await report(d, { buildId: hash('1'), event: 'detached', reason: 'preempted' });
    expect(r.body).toEqual({ recorded: 'detached' });
    attachedNow = [];
    const rec = (await d.provenance!.chain('template/t1')).at(-1)!;
    expect(rec).toMatchObject({ kind: 'deactivate', subject: 'host:host-1' });
    expect(rec.body).toEqual({ buildId: hash('1'), event: 'preempted', for: hash('2') });
    expect(d.hosts!.preemptInputs(nowS()).preemptedAt.get('sbx_t1')).toBe(nowS());
    const w = await wanted(d);
    expect(w.run).toEqual([{ template: 't2', buildId: hash('2'), worker: 'sbx_t2' }]);
    expect(w.preempt).toEqual([]);
    // t1 is not stopped (it is), nor restarted; its lease stays and it reads preempted.
    expect(w.stop).toEqual([]);
    expect(await leasesOf(d, 't1')).toHaveLength(1);
    expect(await buildOf(d, 't1')).toMatchObject({ readinessReason: 'preempted' });
    // After a control-plane restart (no pending ask), the record has no `for`.
    const d2 = await full();
    await activate(d2, 't2');
    await report(d2, { buildId: hash('1'), event: 'detached', reason: 'preempted' });
    expect((await d2.provenance!.chain('template/t1')).at(-1)!.body).toEqual({
      buildId: hash('1'),
      event: 'preempted',
    });
  });

  it("after detached (preempted): a stale memory report's runningWorkers don't keep the personal build in run before the next inventory", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    const holds = { [hash('1')]: 't1', [hash('2')]: 't2' };
    // The memory report lists t1's worker running: it stays so until the next inventory.
    await inventory(d, 'host-1', holds, 1, [hash('1')], { runningWorkers: ['sbx_t1'] });
    expect((await promote(d, 't2')).status).toBe(200);
    expect((await activate(d, 't1')).status).toBe(200);
    await report(d, { buildId: hash('1'), event: 'attached' });
    attachedNow = ['sbx_t1'];
    now += 1000;
    await activate(d, 't2');
    expect((await wanted(d)).preempt.map((e: Body) => e.worker)).toEqual(['sbx_t1']);
    await report(d, { buildId: hash('1'), event: 'detached', reason: 'preempted' });
    attachedNow = [];
    const w = await wanted(d);
    expect(w.run).toEqual([{ template: 't2', buildId: hash('2'), worker: 'sbx_t2' }]);
    expect(w.preempt).toEqual([]);
    expect(await buildOf(d, 't1')).toMatchObject({ readinessReason: 'preempted' });
  });

  it("after preempt_refused: nothing moves, and the worker isn't asked for 60 s; another candidate is", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await registered(d, 't3', hash('3'), 'sbx_t3');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2', [hash('3')]: 't3' }, 2, [
      hash('1'),
      hash('3'),
    ]);
    await promote(d, 't2');
    await activate(d, 't1');
    await activate(d, 't3');
    await report(d, { buildId: hash('1'), event: 'attached' });
    now += 1000;
    await report(d, { buildId: hash('3'), event: 'attached' });
    attachedNow = ['sbx_t1', 'sbx_t3'];
    await activate(d, 't2');
    const asked = async () => ((await wanted(d)).preempt as Body[]).map((a) => a.worker);
    // The most recently started first.
    expect(await asked()).toEqual(['sbx_t3']);
    const chain = async () =>
      (await d.provenance!.chain('template/t3')).length +
      (await d.provenance!.chain('template/t2')).length;
    const before = await chain();
    const r = await report(d, { buildId: hash('3'), event: 'preempt_refused', code: 'busy' });
    expect(r.body).toEqual({ recorded: null });
    expect(await chain()).toBe(before);
    // Nothing moves: both still run, t2 still waits.
    const w = await wanted(d);
    expect(w.run.map((e: Body) => e.template).sort()).toEqual(['t1', 't3']);
    expect(await buildOf(d, 't2')).toMatchObject({ readiness: 'activating', queued: true });
    expect(await buildOf(d, 't3')).toMatchObject({ readiness: 'active' });
    // Another candidate is asked meanwhile; t3 again after 60 s.
    expect(await asked()).toEqual(['sbx_t1']);
    now += 59_000;
    expect(await asked()).toEqual(['sbx_t1']);
    now += 1_000;
    expect(await asked()).toEqual(['sbx_t3']);
    // A preempt_refused is for a registered build this host holds.
    expect(
      await report(d, { buildId: hash('9'), event: 'preempt_refused', code: 'busy' }).catch(
        (e: { code: string }) => e.code,
      ),
    ).toBe('not_found');
  });

  it('an answer an older agent ignores changes nothing else', async () => {
    const d = await full();
    await activate(d, 't2');
    const chains = async () =>
      (await d.provenance!.chain('template/t1')).length +
      (await d.provenance!.chain('template/t2')).length;
    const before = await chains();
    const first = await wanted(d);
    expect(first.preempt).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      now += 15_000;
      // The older agent sends its inventory as before, and no preemption report.
      await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('1')]);
      const w = await wanted(d);
      expect(w.run).toEqual(first.run);
      expect(w.stop).toEqual([]);
      expect(w.preempt).toEqual(first.preempt);
    }
    expect(await chains()).toBe(before);
    expect(await buildOf(d, 't2')).toMatchObject({ readiness: 'activating', queued: true });
    expect(await buildOf(d, 't1')).toMatchObject({ readiness: 'active' });
    expect(d.hosts!.preemptInputs(nowS()).busyUntil.size).toBe(0);
  });

  it("a plain detached forgets the worker's start and pending ask", async () => {
    const d = await full();
    await activate(d, 't2');
    await wanted(d);
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBe(hash('2'));
    await report(d, { buildId: hash('1'), event: 'detached' });
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBeUndefined();
    expect(d.hosts!.preemptInputs(nowS()).startedAt.has('sbx_t1')).toBe(false);
    expect(d.hosts!.preemptInputs(nowS()).preemptedAt.has('sbx_t1')).toBe(false);
    expect((await d.provenance!.chain('template/t1')).at(-1)!.body).toEqual({
      buildId: hash('1'),
      event: 'detached',
    });
  });

  it('a preemption mark ends once the worker re-attached: after a plain detach it reads no_slot', async () => {
    const d = await full();
    await activate(d, 't2');
    await wanted(d);
    await report(d, { buildId: hash('1'), event: 'detached', reason: 'preempted' });
    // Started again within the no-flapping window, then stopped for another reason.
    now += 10_000;
    await report(d, { buildId: hash('1'), event: 'attached' });
    await report(d, { buildId: hash('1'), event: 'detached' });
    attachedNow = [];
    expect(d.hosts!.preemptInputs(nowS()).preemptedAt.has('sbx_t1')).toBe(false);
    expect(await buildOf(d, 't1')).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'no_slot',
    });
  });

  it("preempts only on a pinned build's pin: a personal worker on another holder is not asked", async () => {
    // t1 system-wide runs on host-1, its one slot; t2 (system-wide, built by host-1, so pinned
    // there) is held on host-2 too, where personal t3 (unpinned) runs in host-2's one slot.
    const d = await full({ t3: true, t1SystemWide: true });
    await unclaim(d, 't3');
    await inventory(d, 'host-2', { [hash('2')]: 't2', [hash('3')]: 't3' }, 1);
    expect(((await activate(d, 't3')).body as Body).host).toBe('host-2');
    await report(d, { buildId: hash('3'), event: 'attached' }, 'host-2');
    await inventory(d, 'host-2', { [hash('2')]: 't2', [hash('3')]: 't3' }, 1, [hash('3')]);
    attachedNow = ['sbx_t1', 'sbx_t3'];
    // Stopping t3 would make room on host-2, where t2 may not run: refused, nothing kept.
    expect(await refusal(() => activate(d, 't2'))).toMatchObject({ code: 'no_active_slot' });
    expect(await leasesOf(d, 't2')).toEqual([]);
    // A lease that stands (taken before), the same: not queued, and host-2 is asked nothing.
    await d.templates!.update!('t2', async (cur) => ({
      ...cur!,
      builds: cur!.builds.map((b) => ({
        ...b,
        leases: [{ subject: alice.sub, until: nowS() + 3600, since: nowS() }],
      })),
    }));
    expect(await buildOf(d, 't2')).toMatchObject({
      readiness: 'unavailable',
      readinessReason: 'no_slot',
    });
    expect((await wanted(d, 'host-2')).preempt).toEqual([]);
    expect((await wanted(d, 'host-1')).preempt).toEqual([]);
  });

  it('a preempted build is placed again on another holder with room', async () => {
    const d = await full();
    await unclaim(d, 't1');
    await inventory(d, 'host-2', { [hash('1')]: 't1' }, 1);
    await activate(d, 't2');
    expect(await buildOf(d, 't2')).toMatchObject({ readiness: 'activating', queued: true });
    await report(d, { buildId: hash('1'), event: 'detached', reason: 'preempted' });
    attachedNow = [];
    // t2 takes host-1's slot; t1 goes to host-2, after it.
    expect((await wanted(d, 'host-1')).run.map((e: Body) => e.template)).toEqual(['t2']);
    expect((await wanted(d, 'host-2')).run.map((e: Body) => e.template)).toEqual(['t1']);
    const b = await buildOf(d, 't1');
    expect(b.readiness).toBe('activating');
    expect(b).not.toHaveProperty('readinessReason');
  });
});

describe('the long-poll wanted read (#1281)', () => {
  /** host-1's wanted read with the long-poll parameters, and an abort signal when given. */
  const wantedAt = (d: TestDeps, q: Record<string, string>, signal?: AbortSignal) =>
    HANDLERS.hostWanted!(
      {
        ...asHost('host-1'),
        query: new URLSearchParams(q),
        ...(signal ? { signal } : {}),
      } as Parameters<NonNullable<typeof HANDLERS.hostWanted>>[0],
      d,
    );
  /** The held read's waits, stepped on the test clock: each one advances `now` by `stepMs`. */
  const stepping = (d: TestDeps, stepMs: number, each?: (i: number) => Promise<void> | void) => {
    let i = 0;
    d.wantedSleep = async () => {
      i += 1;
      now += stepMs;
      await each?.(i);
    };
    return () => i;
  };
  const one = async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await inventory(d, 'host-1', { [hash('1')]: 't1' }, 2);
    return d;
  };

  it('answers at once, with no version, without wait (an older agent sees no change)', async () => {
    const d = await one();
    const waits = stepping(d, 500);
    const b = (await HANDLERS.hostWanted!(asHost('host-1'), d)).body as Body;
    expect(b).not.toHaveProperty('version');
    expect(waits()).toBe(0);
  });

  it('answers at once with a version for wait without since, and refuses since without wait', async () => {
    const d = await one();
    const waits = stepping(d, 500);
    const b = (await wantedAt(d, { wait: '25' })).body as Body;
    expect(b.version).toMatch(/^w1:[0-9a-f]{32}$/);
    expect(waits()).toBe(0);
    await expect(wantedAt(d, { since: b.version as string })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(wantedAt(d, { wait: '25', since: 'x' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
    await expect(wantedAt(d, { wait: '-1' })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('holds a read whose since is current until an activate changes the state', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const waits = stepping(d, 500, async (i) => {
      if (i === 2) await activate(d, 't1');
    });
    const b = (await wantedAt(d, { wait: '25', since: v0 })).body as Body;
    expect(waits()).toBe(2);
    expect(b.version).not.toBe(v0);
    expect(b.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
  });

  it('answers a held read when a lease runs out, with no write behind the change', async () => {
    const d = await one();
    await activate(d, 't1', alice, { leaseSeconds: 60 });
    // 50 s into the 60 s lease: still wanted, so the held read starts from `run` holding it.
    now += 50_000;
    const held = (await wantedAt(d, { wait: '25' })).body as Body;
    expect(held.run).toHaveLength(1);
    const v0 = held.version as string;
    const waits = stepping(d, 5_000);
    const b = (await wantedAt(d, { wait: '25', since: v0 })).body as Body;
    expect(b.version).not.toBe(v0);
    expect(b.run).toEqual([]);
    expect(waits()).toBeGreaterThan(0);
  });

  it('answers unchanged, with the same version, when wait runs out', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const waits = stepping(d, 4_000);
    const b = (await wantedAt(d, { wait: '10', since: v0 })).body as Body;
    expect(b.version).toBe(v0);
    expect(waits()).toBe(3);
  });

  it('holds a wait above 25 s for 25 s at most', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const waits = stepping(d, 5_000);
    expect(((await wantedAt(d, { wait: '600', since: v0 })).body as Body).version).toBe(v0);
    expect(waits()).toBe(5);
  });

  it('ends the hold when the client goes away', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const gone = new AbortController();
    const waits = stepping(d, 500, (i) => {
      if (i === 1) gone.abort();
    });
    await wantedAt(d, { wait: '25', since: v0 }, gone.signal);
    expect(waits()).toBe(1);
  });

  it('gives the same version for an unchanged state, however the lists are ordered', async () => {
    const d = await one();
    await activate(d, 't1');
    const a = ((await wantedAt(d, { wait: '25' })).body as Body).version;
    const b = ((await wantedAt(d, { wait: '25' })).body as Body).version;
    expect(b).toBe(a);
    const e1 = { template: 'a', buildId: hash('1'), worker: 'w1' };
    const e2 = { template: 'b', buildId: hash('2'), worker: 'w2' };
    const v = (run: unknown[], stop: unknown[]) =>
      wantedVersion({ run, stop, remove: [], preempt: [], starting: [hash('2'), hash('1')] });
    expect(v([e1, e2], [e2])).toBe(
      wantedVersion({
        run: [e2, e1],
        stop: [e2],
        remove: [],
        preempt: [],
        starting: [hash('1'), hash('2')],
      }),
    );
    expect(v([e1, e2], [e2])).not.toBe(v([e1], [e2]));
    expect(wantedVersion({ run: [e1], stop: [], remove: [], preempt: [], egressSids: ['x'] })).toBe(
      wantedVersion({ run: [e1], stop: [], remove: [], preempt: [], egressSids: ['y'] }),
    );
  });

  it('answers a held read on a catalog write through the wake, not at the slow re-read', async () => {
    const d = await one();
    /** A wake that says when a held read starts waiting on it. */
    class Probe extends WantedWake {
      private onWait!: () => void;
      readonly waiting$ = new Promise<void>((r) => (this.onWait = r));
      override wait(ms: number, signal?: AbortSignal): Promise<void> {
        this.onWait();
        return super.wait(ms, signal);
      }
    }
    const wake = new Probe();
    d.wantedWake = wake;
    // The same store, now telling the wake about each write, as main.ts builds it.
    d.templates = new FileTemplateCatalog({
      dir: (d.templates as unknown as { dir: string }).dir.replace(/\/catalog$/, ''),
      declared: [],
      provenance: d.provenance!,
      now: () => now,
      onWrite: () => wake.fire(),
    });
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    // Real timers frozen: the hold's slow re-read can never fire, so only the wake can end it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const held = wantedAt(d, { wait: '25', since: v0 });
      await wake.waiting$;
      // The slow re-read is WANTED_RECHECK_MS of real time away; the write wakes the hold now.
      await activate(d, 't1');
      const b = (await held).body as Body;
      expect(b.version).not.toBe(v0);
      expect(b.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
      expect(wake.waiting).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Reads that take time (#1315): each catalog list advances the test clock by `listMs` (a read
   * lists the catalog a few times, so a read takes a few of them; a function is asked with the
   * waits made so far), and each wait by what it asks for, as a real timer would, plus `lateMs`
   * (a busy event loop). Returns the waits made.
   */
  const slow = (
    d: TestDeps,
    listMs: number | ((waits: number) => number),
    each?: (i: number) => Promise<void> | void,
    lateMs = 0,
  ) => {
    const cat = d.templates!;
    const list = cat.list.bind(cat);
    let i = 0;
    cat.list = async () => {
      now += typeof listMs === 'number' ? listMs : listMs(i);
      return list();
    };
    d.wantedSleep = async (ms) => {
      i += 1;
      now += ms + lateMs;
      await each?.(i);
    };
    return () => i;
  };

  it('answers within wait of the arrival, reads included, when each read takes seconds', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    // About 3 s a read: three catalog lists of 1 s each.
    const waits = slow(d, 1_000);
    const arrived = now;
    const b = (await wantedAt(d, { wait: '25', since: v0 })).body as Body;
    expect(b.version).toBe(v0);
    expect(waits()).toBeGreaterThan(0);
    expect(now - arrived).toBeLessThanOrEqual(25_000);
    // And still held for most of it: the budget is spent, not cut short.
    expect(now - arrived).toBeGreaterThan(25_000 - 2 * WANTED_RECHECK_MS);
  });

  it('starts no read past the budget when a wait returns late', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    // About 3 s a read, and every wait 2 s later than asked.
    slow(d, 1_000, undefined, 2_000);
    const arrived = now;
    const b = (await wantedAt(d, { wait: '25', since: v0 })).body as Body;
    expect(b.version).toBe(v0);
    expect(now - arrived).toBeLessThanOrEqual(25_000);
  });

  it('budgets for the longest read so far when the read time varies', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    // Reads of about 3 s and of no time, in turn: a fast read is no promise the next is fast.
    slow(d, (waits) => (waits % 2 === 0 ? 1_000 : 0));
    const arrived = now;
    const b = (await wantedAt(d, { wait: '25', since: v0 })).body as Body;
    expect(b.version).toBe(v0);
    expect(now - arrived).toBeLessThanOrEqual(25_000);
  });

  it('answers after the first read when that read alone takes longer than wait', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const waits = slow(d, 1_000);
    const arrived = now;
    const b = (await wantedAt(d, { wait: '2', since: v0 })).body as Body;
    expect(b.version).toBe(v0);
    expect(waits()).toBe(0);
    expect(now - arrived).toBe(3_000);
  });

  it('still ends a hold early on a change when each read takes seconds', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const waits = slow(d, 1_000, async (i) => {
      if (i === 2) await activate(d, 't1');
    });
    const arrived = now;
    const b = (await wantedAt(d, { wait: '25', since: v0 })).body as Body;
    expect(waits()).toBe(2);
    expect(b.version).not.toBe(v0);
    expect(b.run).toEqual([{ template: 't1', buildId: hash('1'), worker: 'sbx_t1' }]);
    expect(now - arrived).toBeLessThan(25_000);
  });

  it('answers wait=0 at once with its version, whatever the read time', async () => {
    const d = await one();
    const v0 = ((await wantedAt(d, { wait: '25' })).body as Body).version as string;
    const waits = slow(d, 1_000);
    const arrived = now;
    const b = (await wantedAt(d, { wait: '0', since: v0 })).body as Body;
    expect(b.version).toBe(v0);
    expect(waits()).toBe(0);
    expect(now - arrived).toBe(3_000);
  });

  it("re-reading during a hold keeps a preempt ask's first time (asks are not re-applied)", async () => {
    const d = await setup();
    attachedNow = [];
    await registered(d, 't1', hash('1'), 'sbx_t1');
    await registered(d, 't2', hash('2'), 'sbx_t2');
    await inventory(d, 'host-1', { [hash('1')]: 't1', [hash('2')]: 't2' }, 1, [hash('1')]);
    await HANDLERS.promoteTemplate!(ctx({ principal: admin, params: { id: 't2' } }), d);
    await activate(d, 't1');
    attachedNow = ['sbx_t1'];
    expect(
      (await HANDLERS.createSandbox!(ctx({ principal: alice, body: { template: 't1' } }), d))
        .status,
    ).toBe(201);
    expect((await activate(d, 't2', bob)).body).toMatchObject({ queued: true });
    const first = (await wantedAt(d, { wait: '25' })).body as Body;
    expect(first.preempt).toHaveLength(1);
    const asked = now;
    // Twenty re-reads in a 10 s hold, each one the read a poll makes.
    const waits = stepping(d, 500);
    expect(
      ((await wantedAt(d, { wait: '10', since: first.version as string })).body as Body).version,
    ).toBe(first.version);
    expect(waits()).toBe(20);
    // The ask still counts from its first time: it expires PREEMPT_ASK_TTL_S after it, not after
    // the last re-read.
    now = asked + (PREEMPT_ASK_TTL_S - 1) * 1000;
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBe(hash('2'));
    now = asked + (PREEMPT_ASK_TTL_S + 1) * 1000;
    expect(d.hosts!.askedFor('sbx_t1', Math.floor(now / 1000))).toBeUndefined();
  });
});

void sha256Hex;
