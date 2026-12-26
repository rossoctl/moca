// Create's choice among a replica set's members (host failover plan 5, D6): a bare id or a tag
// that names a replica resolves to one registered member of its set, never one a create would
// refuse now (a drain, a takeover wait or stuck, its host lost or draining, its worker gone),
// `active` first, then by FNV-1a of the new sandbox's id (a session's, on the combined profile)
// over the members by index; with every member refused, the named build and its own answer.
// `id@build` names that build alone. Only a create chooses: a sandbox keeps its member.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryBuildOwners } from '../src/build-owner.js';
import { DRAIN_RETRY_S, FailoverMemory, type FailoverState } from '../src/failover.js';
import { HANDLERS } from '../src/handlers.js';
import { HOST_STALE_S, HostRegistry, workerIdOf } from '../src/host-handlers.js';
import { ProvenanceStore } from '../src/provenance.js';
import { chooseReplica } from '../src/sandbox-handlers.js';
import { FileTemplateCatalog, type TemplateBuild } from '../src/template-catalog.js';
import { FilePolicyStore } from '../src/template-policy-store.js';
import { DEFAULT_POLICY, type Policy } from '../src/template-policy.js';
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

/** FNV-1a, 32 bits, over UTF-16 code units (ASCII here): the rule D6 names, written apart. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

describe('chooseReplica (plan 5, D6)', () => {
  const m = (c: string, k: number): TemplateBuild => ({
    buildId: hash(c),
    handle: `b-${c.repeat(26)}`,
    status: 'registered',
    profile: 'base',
    worker: `w_${c}`,
    spec: { tools: [] },
    createdAt: 1,
    replica: k,
  });
  const set = [m('a', 0), m('b', 1), m('c', 2)];
  /** A key FNV-1a sends to index `i` of `n`. */
  const keyFor = (i: number, n: number) => {
    for (let x = 0; ; x++) if (fnv(`k${x}`) % n === i) return `k${x}`;
  };
  const none = () => false;
  const all = () => true;

  it('picks by FNV-1a of the key over the members by index, each member for some key', () => {
    for (const i of [0, 1, 2])
      expect(chooseReplica(set, set[0]!, keyFor(i, 3), none, all).buildId).toBe(set[i]!.buildId);
  });

  it('the same key always gives the same member, whatever order the members come in', () => {
    const shuffled = [set[2]!, set[0]!, set[1]!];
    for (let x = 0; x < 20; x++) {
      const k = `sbx-${x}`;
      const a = chooseReplica(set, set[1]!, k, none, all).buildId;
      expect(chooseReplica(set, set[1]!, k, none, all).buildId).toBe(a);
      expect(chooseReplica(shuffled, set[1]!, k, none, all).buildId).toBe(a);
      expect(a).toBe(set[fnv(k) % 3]!.buildId);
    }
  });

  it('never picks a refused member while another is not refused', () => {
    const refused = (b: TemplateBuild) => b.buildId !== hash('b');
    for (let x = 0; x < 20; x++)
      expect(chooseReplica(set, set[0]!, `k${x}`, refused, all).buildId).toBe(hash('b'));
  });

  it('an active member before one that is not; among several active, by the key', () => {
    const active = (b: TemplateBuild) => b.buildId === hash('c');
    for (let x = 0; x < 20; x++)
      expect(chooseReplica(set, set[0]!, `k${x}`, none, active).buildId).toBe(hash('c'));
    const two = (b: TemplateBuild) => b.buildId !== hash('a');
    const k = keyFor(1, 2);
    expect(chooseReplica(set, set[0]!, k, none, two).buildId).toBe(hash('c'));
    // A refused member is never picked for being active.
    expect(chooseReplica(set, set[0]!, k, (b) => b.buildId === hash('c'), active).buildId).toBe(
      set[[0, 1][fnv(k) % 2]!]!.buildId,
    );
  });

  it('every member refused: the named build', () => {
    for (let x = 0; x < 10; x++)
      expect(chooseReplica(set, set[2]!, `k${x}`, all, all).buildId).toBe(hash('c'));
  });

  it('a set of one, or a build with no set: the named build', () => {
    const lone = m('d', 0);
    expect(chooseReplica([lone], lone, 'k', none, all)).toBe(lone);
    const { replica: _, ...plain } = m('e', 0);
    expect(chooseReplica([plain], plain, 'k', none, all)).toBe(plain);
  });
});

describe('a create chooses a member of the set (plan 5, D6)', () => {
  const EX = resolve(__dirname, '../../../deploy/sbx/template-onboarding/examples');
  const SAMPLE = JSON.parse(readFileSync(join(EX, 'default.json'), 'utf8')) as Body;
  const { id: _id, image: IMAGE, schema: _s, ...SPEC } = SAMPLE as Body & { image: string };
  const DIGEST = (IMAGE as string).slice((IMAGE as string).indexOf('@') + 1);
  const HOSTS = ['host-a', 'host-b'];
  const POLICY: Policy = {
    ...DEFAULT_POLICY,
    quota: { ...DEFAULT_POLICY.quota, memoryMib: 1_048_576 },
  };
  let seq = 0;
  /** The raw ids the next newId calls return, before the sequence resumes. */
  let queued: string[] = [];
  const nextId = () =>
    queued.shift() ?? `${(++seq).toString(16).padStart(12, '0')}${'0'.repeat(20)}`;
  let attached: string[] = [];

  const asHost = (host: string, params: Record<string, string> = {}, body: unknown = {}) =>
    ({ ...ctx({ params: { host, ...params }, body }), host }) as ReturnType<typeof ctx> & {
      host: string;
    };
  const inventory = (d: TestDeps, host: string, holds: string[], limits: Body = {}) =>
    HANDLERS.hostInventory!(
      asHost(
        host,
        {},
        {
          holds: holds.map((manifestHash) => ({ manifestHash, template: 'default' })),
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
  const H0 = hash('1');
  const H1 = hash('2');

  /**
   * Two replicas registered on host-a and host-b, each held by both, both attached, failover on;
   * the default tag on replica 0 (`flip`, as D9's step 6), else on the imported build.
   */
  async function world(o: { flip?: boolean; profile?: 'sandbox' | 'combined' } = {}) {
    queued = [];
    const dir = mkdtempSync(join(tmpdir(), 'cp-replica-choice-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const base = makeDeps().config.sandbox!;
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
      failover: new FailoverMemory(),
      presence: {
        list: async () => attached.map((w) => ({ sandboxId: w, labels: {}, capacityMax: 3 })),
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
        failover: true,
      },
    });
    d.failover!.settled = true;
    await d.policy!.set(POLICY, admin.sub);
    for (const h of HOSTS) await inventory(d, h, []);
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
    for (const h of HOSTS) await inventory(d, h, [H0, H1]);
    const w0 = workerIdOf('default', handles[0]!);
    const w1 = workerIdOf('default', handles[1]!);
    attached = [w0, w1];
    if (o.flip !== false)
      await d.templates!.update!('default', async (cur) => ({
        ...cur!,
        tags: { ...cur!.tags, default: H0 },
      }));
    return { d, w0, w1 };
  }

  /** A raw newId whose sandbox id (`sbx-` and its first 26 hex) FNV-1a sends to member `i` of 2. */
  const rawFor = (i: number, offset = 0): string => {
    let found = 0;
    for (let x = 1; ; x++) {
      const raw = `${(0xabc000 + x).toString(16).padStart(26, '0')}000000`;
      if (fnv(`sbx-${raw.slice(0, 26)}`) % 2 === i && found++ === offset) return raw;
    }
  };
  /** A raw session id FNV-1a sends to member `i` of 2 (a session id is newId's value as is). */
  const sessionRawFor = (i: number): string => {
    for (let x = 1; ; x++) {
      const raw = `sid-${x}`;
      if (fnv(raw) % 2 === i) return raw;
    }
  };
  const create = async (d: TestDeps, raw: string, template = 'default', key?: string) => {
    queued = [raw];
    return HANDLERS.createSandbox!(
      ctx({ principal: alice, body: { template }, ...(key ? { idempotencyKey: key } : {}) }),
      d,
    );
  };
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Body) => ({
        code: e.code,
        retryAfterS: e.retryAfterS,
        message: e.message,
        draining: e.details?.draining ?? e.body?.draining,
        stuck: e.details?.stuck ?? e.body?.stuck,
      }),
    );
  const builtOn = async (d: TestDeps, raw: string, template = 'default') => {
    const r = await create(d, raw, template);
    expect(r.status).toBe(201);
    return r.body as Body;
  };
  const drain = (until = NOW_MS + 600_000, host = 'host-a'): FailoverState => ({
    kind: 'drain',
    until,
    host,
  });

  it('a bare default: each member for an id the hash sends to it; the record names its worker and build', async () => {
    const { d, w0, w1 } = await world();
    const a = await builtOn(d, rawFor(0));
    expect([a.buildId, a.template]).toEqual([H0, 'default']);
    expect((await d.sandboxes!.get(a.id, NOW_MS / 1000))!.worker).toBe(w0);
    const b = await builtOn(d, rawFor(1));
    expect([b.buildId, b.template]).toEqual([H1, 'default']);
    expect((await d.sandboxes!.get(b.id, NOW_MS / 1000))!.worker).toBe(w1);
    // A tag naming a member chooses too.
    expect((await builtOn(d, rawFor(1, 1), 'default:default')).buildId).toBe(H1);
  });

  for (const [what, state] of [
    ['a drain', drain()],
    ['a takeover wait', { kind: 'wait', until: NOW_MS + 60_000 } as FailoverState],
    ['a stuck takeover', { kind: 'stuck', reason: 'no_failover_target' } as FailoverState],
  ] as const) {
    it(`a member with ${what} is never picked while the other is not refused`, async () => {
      const { d } = await world();
      d.failover!.set(H1, state);
      for (const off of [0, 1, 2]) expect((await builtOn(d, rawFor(1, off))).buildId).toBe(H0);
      expect((await builtOn(d, rawFor(0))).buildId).toBe(H0);
    });
  }

  it('a member whose host is lost (silent past HOST_STALE_S) is never picked, its worker still listed', async () => {
    const { d } = await world();
    d.now = () => NOW_MS + (HOST_STALE_S + 1) * 1000;
    await inventory(d, 'host-a', [H0, H1]);
    for (const off of [0, 1]) expect((await builtOn(d, rawFor(1, off))).buildId).toBe(H0);
  });

  it('a member on a draining host is never picked while the other is not refused', async () => {
    const { d } = await world();
    d.hosts!.setDrain('host-b', { graceSeconds: 60, by: admin.sub, since: NOW_MS / 1000 });
    for (const off of [0, 1]) expect((await builtOn(d, rawFor(1, off))).buildId).toBe(H0);
  });

  it("a member whose worker won't start (its host's refusal) is never picked, the other activating", async () => {
    const { d } = await world();
    // Neither attached, so the choice is not the active one's.
    attached = [];
    await HANDLERS.hostWorkerReport!(
      asHost(
        'host-b',
        {},
        { buildId: H1, event: 'refused', reason: 'unit failed', code: 'start_failed' },
      ),
      d,
    );
    // Each create goes to replica 0, which is starting (template_not_active), never to replica 1,
    // whose answer would be template_unavailable.
    for (const off of [0, 1])
      expect((await refusal(create(d, rawFor(1, off))))!.code).toBe('template_not_active');
    expect(
      (await d.templates!.get('default'))!.builds.find((b) => b.buildId === H1)!.leases ?? [],
    ).toEqual([]);
  });

  it('an active member before an activating one', async () => {
    const { d, w1 } = await world();
    attached = [w1];
    for (const off of [0, 1]) expect((await builtOn(d, rawFor(0, off))).buildId).toBe(H1);
  });

  it('every member drained: the named build, and its 503 host_unavailable draining with its Retry-After', async () => {
    const { d } = await world();
    d.failover!.set(H0, drain());
    d.failover!.set(H1, drain(NOW_MS + 600_000, 'host-b'));
    for (const raw of [rawFor(0), rawFor(1)]) {
      const e = await refusal(create(d, raw));
      expect(e).toMatchObject({ code: 'host_unavailable', retryAfterS: DRAIN_RETRY_S });
      expect(e!.message).toContain(`build ${H0}'s host is being drained`);
    }
    expect(await d.sandboxes!.listByOwner(alice.sub, NOW_MS / 1000)).toEqual([]);
  });

  /** The build's ownership record marked orphaned, as the sweep marks it before a wait or stuck. */
  const orphan = async (d: TestDeps, buildId: string, host: string) => {
    const o = await d.buildOwners!.ensure(buildId, host);
    expect(await d.buildOwners!.markOrphan(buildId, o.epoch, NOW_MS, 0)).toBe('marked');
  };

  it('every member waiting for a takeover: the named build and its 503 with the wait, never a no_slot', async () => {
    const { d } = await world();
    d.failover!.set(H0, { kind: 'wait', until: NOW_MS + 60_000 });
    d.failover!.set(H1, { kind: 'stuck', reason: 'no_failover_target' });
    await orphan(d, H0, 'host-a');
    await orphan(d, H1, 'host-b');
    const e = await refusal(create(d, rawFor(1)));
    expect(e!.code).toBe('host_unavailable');
    expect(e!.retryAfterS).toBeGreaterThan(60);
    expect(e!.message).toContain(`build ${H0}'s host is unavailable; another host is due`);
  });

  it('every member refused for different reasons: the named one answers, whatever the hash says', async () => {
    const { d } = await world();
    d.failover!.set(H0, { kind: 'stuck', reason: 'no_failover_target' });
    d.failover!.set(H1, drain(NOW_MS + 600_000, 'host-b'));
    await orphan(d, H0, 'host-a');
    const e = await refusal(create(d, rawFor(1)));
    expect(e!.code).toBe('host_unavailable');
    expect(e!.message).toContain(`build ${H0}'s host is unavailable, and it cannot move`);
  });

  it('default@<build> creates on that build alone, refused or not', async () => {
    const { d } = await world();
    expect((await builtOn(d, rawFor(0), `default@${H1}`)).buildId).toBe(H1);
    d.failover!.set(H1, drain(NOW_MS + 600_000, 'host-b'));
    const e = await refusal(create(d, rawFor(0), `default@${H1}`));
    expect(e).toMatchObject({ code: 'host_unavailable', retryAfterS: DRAIN_RETRY_S });
    expect(e!.message).toContain(`build ${H1}'s`);
  });

  it('a bare default whose tag names a plain build (the imported one): that build, unchanged', async () => {
    const { d } = await world({ flip: false });
    for (const i of [0, 1]) {
      const s = await builtOn(d, rawFor(i));
      expect((await d.sandboxes!.get(s.id, NOW_MS / 1000))!.worker).toBe('sbx_default');
    }
  });

  it('an Idempotency-Key replay returns the same sandbox, on the same member', async () => {
    const { d } = await world();
    const first = await create(d, rawFor(1), 'default', 'k-1');
    expect((first.body as Body).buildId).toBe(H1);
    // Replayed with an id drawn that the hash would send to the other member: the stored sandbox.
    const replay = await create(d, rawFor(0), 'default', 'k-1');
    expect(replay.headers?.['Idempotency-Replayed']).toBe('true');
    expect((replay.body as Body).id).toBe((first.body as Body).id);
    expect((replay.body as Body).buildId).toBe(H1);
  });

  it('a sandbox keeps its member: its mint answers for that build, never another', async () => {
    const { d } = await world();
    const s = await builtOn(d, rawFor(1));
    expect(s.buildId).toBe(H1);
    // Its member drained, the other fine: the mint waits on its own build's move.
    d.failover!.set(H1, drain(NOW_MS + 600_000, 'host-b'));
    attached = [];
    const e = await refusal(
      HANDLERS.mintSandboxToken!(ctx({ principal: alice, params: { id: s.id }, body: {} }), d),
    );
    expect(e).toMatchObject({ code: 'host_unavailable', retryAfterS: DRAIN_RETRY_S });
    expect(e!.message).toContain(`build ${H1}'s`);
    expect((await d.sandboxes!.get(s.id, NOW_MS / 1000))!.buildId).toBe(H1);
  });

  it('a session create on the combined profile chooses by its session id', async () => {
    const { d } = await world({ profile: 'combined' });
    await seedCredential(d, alice.sub);
    for (const i of [0, 1]) {
      queued = [sessionRawFor(i)];
      const r = await HANDLERS.createSession!(
        ctx({ principal: alice, body: { sandbox: { template: 'default' } } }),
        d,
      );
      expect(r.status).toBe(201);
      const sid = (r.body as Body).sessionId as string;
      expect(sid).toBe(sessionRawFor(i));
      expect((await d.index.get(sid))?.sandboxBuildId).toBe([H0, H1][i]);
    }
  });
});
