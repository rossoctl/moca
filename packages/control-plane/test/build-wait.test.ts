import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { statusFor } from '../src/errors.js';
import { HANDLERS } from '../src/handlers.js';
import { HostRegistry } from '../src/host-handlers.js';
import { ProvenanceStore, sha256Hex } from '../src/provenance.js';
import { FileTemplateCatalog } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, type Policy } from '../src/template-policy.js';
import { admin, alice, ctx, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// #1142: a create no host can build is refused at once, and a queued build says why it waits.
const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
const SPEC = JSON.parse(readFileSync(join(EX, 'django__django-11133.json'), 'utf8')) as Record<
  string,
  any
>; // eslint-disable-line @typescript-eslint/no-explicit-any
const GATE = readFileSync(join(EX, 'django__django-11133.gate-record.json'), 'utf8');
const GATE_SHA = `sha256:${sha256Hex(Buffer.from(GATE, 'utf8'))}`;
const { id: ID, image: IMAGE, schema: _s, notes: _n, ...SPEC_REST } = SPEC;
const POLICY: Policy = { ...DEFAULT_POLICY, trustedGateRecords: [GATE_SHA] };
const TOKEN = 'f'.repeat(64);
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let seq = 0;
async function setup(hostIds: string[]): Promise<TestDeps> {
  const dir = mkdtempSync(join(tmpdir(), 'cp-wait-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  const d = makeDeps({
    newId: () => `${(++seq).toString(16).padStart(26, '0')}000000`,
    templates: new FileTemplateCatalog({ dir, declared: [], provenance }),
    provenance,
    policy: new FilePolicyStore({ dir, provenance }),
    hosts: new HostRegistry(),
    config: {
      routeProfile: 'sandbox',
      ...(hostIds.length ? { templateHosts: hostIds.map((id) => ({ id, token: TOKEN })) } : {}),
    },
  });
  await d.policy!.set(POLICY, admin.sub);
  return d;
}

const create = (d: TestDeps, id = ID) =>
  HANDLERS.createTemplate!(
    ctx({
      principal: alice,
      body: { id, image: IMAGE, spec: SPEC_REST, profile: 'benchmark', gateRecord: GATE },
    }),
    d,
  );

const asHost = (host: string, body: unknown = {}) =>
  ({ ...ctx({ params: { host }, body }), host }) as ReturnType<typeof ctx> & { host: string };

/** One inventory from `host`: holding nothing, with the given build slots and disk. */
const inventory = (
  d: TestDeps,
  host: string,
  limits: { buildConcurrency?: number; diskFreeGb?: number; diskFloorGb?: number } = {},
) =>
  HANDLERS.hostInventory!(
    asHost(host, {
      holds: [],
      limits: {
        activeLimit: 4,
        idleLimitSeconds: 3600,
        buildConcurrency: 1,
        diskFreeGb: 200,
        diskFloorGb: 60,
        ...limits,
      },
    }),
    d,
  );

/** The first build of the template as `templates show` reads it. */
const firstBuild = async (d: TestDeps, id = ID): Promise<Body> => {
  const r = await HANDLERS.getTemplate!(ctx({ principal: alice, params: { id } }), d);
  return (r.body as Body).builds[0] as Body;
};

describe('a create no host can build (#1142)', () => {
  it('is refused 503 no_build_host when the deployment has no template hosts', async () => {
    const d = await setup([]);
    await expect(create(d)).rejects.toMatchObject({ code: 'no_build_host' });
    expect(statusFor('no_build_host' as Parameters<typeof statusFor>[0])).toBe(503);
    // Nothing queued, nothing recorded, no quota used.
    expect(await d.templates!.list()).toEqual([]);
    expect(await d.provenance!.chain(`template/${ID}`)).toEqual([]);
  });

  it('names the operator as the one to ask', async () => {
    const d = await setup([]);
    await expect(create(d)).rejects.toMatchObject({
      message: expect.stringMatching(/no host that builds templates.*operator/),
    });
  });

  it('is accepted when a template host is configured, even before it reports', async () => {
    const d = await setup(['kvm-1']);
    expect((await create(d)).status).toBe(202);
  });
});

describe("a queued build's waitingReason (#1142)", () => {
  it('is no_fresh_host while no configured host has reported', async () => {
    const d = await setup(['kvm-1']);
    await create(d);
    const b = await firstBuild(d);
    expect(b.status).toBe('queued');
    expect(b.waitingReason).toBe('no_fresh_host');
  });

  it('is no_build_host for a build queued before the template hosts were removed', async () => {
    const d = await setup(['kvm-1']);
    await create(d);
    d.config.templateHosts = undefined;
    const b = await firstBuild(d);
    expect(b.status).toBe('queued');
    expect(b.waitingReason).toBe('no_build_host');
  });

  it('is absent once a host with a free build slot and disk reports', async () => {
    const d = await setup(['kvm-1']);
    await create(d);
    await inventory(d, 'kvm-1');
    expect((await firstBuild(d)).waitingReason).toBeUndefined();
  });

  it('is disk_floor when every fresh host is below its disk floor', async () => {
    const d = await setup(['kvm-1', 'kvm-2']);
    await create(d);
    await inventory(d, 'kvm-1', { diskFreeGb: 10, diskFloorGb: 60 });
    await inventory(d, 'kvm-2', { diskFreeGb: 59, diskFloorGb: 60 });
    expect((await firstBuild(d)).waitingReason).toBe('disk_floor');
  });

  it('is hosts_busy when every fresh host is at its build concurrency', async () => {
    const d = await setup(['kvm-1']);
    await create(d, 'first-tpl');
    await create(d, 'second-tpl');
    await inventory(d, 'kvm-1', { buildConcurrency: 1 });
    // kvm-1 claims one build, which fills its one slot; the other stays queued.
    const claimed = await HANDLERS.hostClaimBuilds!(asHost('kvm-1', { max: 1 }), d);
    const claimedId = ((claimed.body as Body).builds[0] as Body).template as string;
    const waitingId = claimedId === 'first-tpl' ? 'second-tpl' : 'first-tpl';
    const b = await firstBuild(d, waitingId);
    expect(b.status).toBe('queued');
    expect(b.waitingReason).toBe('hosts_busy');
  });

  it('prefers hosts_busy over disk_floor when a host above its floor is busy', async () => {
    const d = await setup(['kvm-1', 'kvm-2']);
    await create(d, 'first-tpl');
    await create(d, 'second-tpl');
    await inventory(d, 'kvm-1', { buildConcurrency: 1 });
    await inventory(d, 'kvm-2', { diskFreeGb: 1, diskFloorGb: 60 });
    const claimed = await HANDLERS.hostClaimBuilds!(asHost('kvm-1', { max: 1 }), d);
    const claimedId = ((claimed.body as Body).builds[0] as Body).template as string;
    const waitingId = claimedId === 'first-tpl' ? 'second-tpl' : 'first-tpl';
    expect((await firstBuild(d, waitingId)).waitingReason).toBe('hosts_busy');
  });

  it('is never set on a build that is not queued', async () => {
    const d = await setup(['kvm-1']);
    await create(d);
    await inventory(d, 'kvm-1');
    await HANDLERS.hostClaimBuilds!(asHost('kvm-1', { max: 1 }), d);
    const b = await firstBuild(d);
    expect(b.status).toBe('building');
    expect(b.waitingReason).toBeUndefined();
  });
});
