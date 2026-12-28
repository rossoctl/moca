import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MalformedOwnerRecord, MemoryBuildOwners, type BuildOwners } from '../src/build-owner.js';
import { parseCredentialBody } from '../src/credential-store.js';
import type { EgressHost } from '../src/egress-config.js';
import { CpError } from '../src/errors.js';
import type { ResolvedHeaders } from '../src/egress-resolver.js';
import { HANDLERS, type CpDeps } from '../src/handlers.js';
import { HostRegistry, type HostState } from '../src/host-handlers.js';
import type { MembersStore } from '../src/members.js';
import { buildHandler } from '../src/server.js';
import type { SandboxRecord } from '../src/sandbox-store.js';
import type { TemplateDoc } from '../src/template-catalog.js';
import { ctx, codeOf, makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

// The resolver seam: a test may swap what resolverFor returns; null keeps phase 1's static one.
const seam = vi.hoisted(() => ({ stub: null as null | (() => Promise<unknown>) }));
vi.mock('../src/egress-resolver.js', async (orig) => {
  const real = await orig<typeof import('../src/egress-resolver.js')>();
  return {
    ...real,
    resolverFor: (d: unknown) => (seam.stub ? seam.stub : real.resolverFor(d as never)),
  };
});

const NOW_S = Math.floor(NOW_MS / 1000);
const KVM: EgressHost = { id: 'kvm', workers: ['sbx_default'], token: 'a'.repeat(64) }; // notsecret
const KVM2: EgressHost = { id: 'kvm2', workers: ['sbx_node22'], token: 'b'.repeat(64) }; // notsecret
const sbxA = 'sbx-' + 'a'.repeat(26);
const sbxB = 'sbx-' + 'b'.repeat(26);
const terminatedA = 'sbx-' + 'c'.repeat(26);
const ALICE = 'github:1234';

const rec = (id: string, worker: string, over: Partial<SandboxRecord> = {}): SandboxRecord => ({
  id,
  owner: ALICE,
  tenant: ALICE,
  name: '',
  template: 'default',
  worker,
  wsk: id,
  labels: {},
  createdAt: NOW_S - 10,
  expiresAt: NOW_S + 1000,
  mode: 'per-exec',
  idleTimeoutS: 0,
  modeEpoch: 0,
  ...over,
});

const cred = (name: string, kind: string, hosts: string[], secret: object, binding?: unknown) =>
  parseCredentialBody(name, {
    kind,
    consumer: 'sandbox-egress',
    destination: { hosts },
    secret,
    ...(binding ? { binding } : {}),
  });

async function egressDeps(): Promise<TestDeps> {
  const base = makeDeps().config.sandbox!;
  const d = makeDeps({
    config: {
      routeProfile: 'sandbox',
      sandbox: { ...base, egress: { hosts: [KVM, KVM2], ttlSeconds: 60 } },
    },
  });
  const limits = { perSubject: 99, total: 99, retentionS: 1000 };
  await d.sandboxes!.create(rec(sbxA, 'sbx_default'), limits, NOW_S);
  await d.sandboxes!.create(rec(sbxB, 'sbx_node22', { owner: 'github:9999' }), limits, NOW_S);
  await d.sandboxes!.create(rec(terminatedA, 'sbx_default'), limits, NOW_S);
  await d.sandboxes!.markDeleted(terminatedA, NOW_S, 1000);
  const put = (c: ReturnType<typeof cred>) => d.credentials.put(ALICE, c);
  await put(
    cred('gh', 'basic', ['github.com', 'api.github.com'], {
      username: 'x-access-token',
      password: 'PAT',
    }), // notsecret
  );
  await put(cred('mcp-gh', 'bearer', ['mcp.corp/github'], { token: 'T1' })); // notsecret
  await put(
    cred('mcp-jira', 'bearer', ['mcp.corp/jira'], { token: 'T2' }, [
      { header: 'Authorization', format: 'Bearer {token}' },
      { header: 'X-Org', format: '{token}' },
    ]),
  );
  await put(cred('svc', 'bearer', ['svc.corp:8443'], { token: 'T3' })); // notsecret
  return d;
}

const call = (d: CpDeps, host: EgressHost | undefined, body: unknown) =>
  HANDLERS.lookupEgressCredential!(ctx({ egressHost: host, body }), d);

type Body = { subject: string; ttlSeconds: number; credentials: any[] };

describe('lookupEgressCredential', () => {
  let d: TestDeps;
  beforeEach(async () => {
    seam.stub = null;
    d = await egressDeps();
  });

  it('returns the rendered owner credential and audits its name only', async () => {
    const r = await call(d, KVM, { sandbox: sbxA, host: 'API.GitHub.com' });
    expect(r).toEqual({
      status: 200,
      body: {
        subject: ALICE,
        ttlSeconds: 60,
        credentials: [
          {
            name: 'gh',
            port: 443,
            pathPrefix: '/',
            expiresAt: null,
            headers: [
              {
                name: 'Authorization',
                value: 'Basic ' + Buffer.from('x-access-token:PAT').toString('base64'),
              },
            ],
          },
        ],
      },
    });
    expect(JSON.stringify(d.logLines)).not.toContain('PAT');
    expect(JSON.stringify([...d.streams.values()])).not.toContain('PAT');
    expect(d.logLines).toContainEqual(
      expect.objectContaining({
        decision: 'egress_credential_issued',
        subject: ALICE,
        sandboxId: sbxA,
        credential: 'gh',
        destination: 'API.GitHub.com',
        egressHost: 'kvm',
      }),
    );
  });

  it('answers sandbox_not_found for another host’s sandbox, a terminated one and an unknown id', async () => {
    for (const sandbox of [sbxB, terminatedA, 'sbx-' + 'f'.repeat(26)])
      expect(await codeOf(() => call(d, KVM, { sandbox, host: 'github.com' }))).toBe(
        'sandbox_not_found',
      );
  });

  it('answers 401 unauthorized with no resolved egress host', async () =>
    expect(await codeOf(() => call(d, undefined, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'unauthorized',
    ));

  it('answers no_credential for no match, audited, and for an owner removed from the allowlist', async () => {
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'gitlab.com' }))).toBe(
      'no_credential',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({
        decision: 'egress_credential_none',
        subject: ALICE,
        sandboxId: sbxA,
        destination: 'gitlab.com',
        egressHost: 'kvm',
      }),
    );
    d.config.sandbox!.allowedSubjects = [];
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'no_credential',
    );
  });

  it('on combined, answers no_credential for an owner not enrolled, though login is open there', async () => {
    d.config.routeProfile = 'combined';
    expect((await call(d, KVM, { sandbox: sbxA, host: 'github.com' })).status).toBe(200);
    d.config.sandbox!.allowedSubjects = [];
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'no_credential',
    );
  });

  it('answers egress_not_enrolled, audited, for an unenrolled owner with no claim on the record', async () => {
    d.config.sandbox!.allowedSubjects = [];
    // The wire answer stays no_credential (moca-egress treats both as an uncovered
    // destination); the audit says which it was.
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'no_credential',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({
        decision: 'egress_not_enrolled',
        subject: ALICE,
        sandboxId: sbxA,
        destination: 'github.com',
        egressHost: 'kvm',
      }),
    );
    // And it is distinct from a genuine no-match for an enrolled owner.
    d.config.sandbox!.allowedSubjects = [ALICE];
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'gitlab.com' }))).toBe(
      'no_credential',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({ decision: 'egress_credential_none', destination: 'gitlab.com' }),
    );
  });

  it('serves an IdP-group-enrolled owner from the record’s creation-time claim — and the stamp is sticky past an unenrollment', async () => {
    // The group mark (#1282) rides the owner's LOGIN token, which this machine-to-machine
    // lookup never sees; the sandbox record's stamp is what carries the decision. The owner
    // here is enrolled by NOTHING durable, and the allow list is a REAL one that names
    // someone else: a non-empty list excluding the owner is what distinguishes these
    // semantics from "absent from a list in use wins" (the option (a) the review weighed) --
    // with an empty list the two are indistinguishable.
    const stamped = 'sbx-' + 'd'.repeat(26);
    const limits = { perSubject: 99, total: 99, retentionS: 1000 };
    await d.sandboxes!.create(
      rec(stamped, 'sbx_default', { ownerIdpEnrolled: true }),
      limits,
      NOW_S,
    );
    d.config.sandbox!.allowedSubjects = ['github:9999'];
    const r = await call(d, KVM, { sandbox: stamped, host: 'github.com' });
    expect(r.status).toBe(200);
    expect((r.body as Body).credentials.map((x) => x.name)).toEqual(['gh']);
    expect(d.logLines).toContainEqual(
      expect.objectContaining({
        decision: 'egress_credential_issued',
        subject: ALICE,
        sandboxId: stamped,
        credential: 'gh',
      }),
    );
    // PINNED, deliberately: a list in use that does not name the owner does NOT stop a
    // stamped sandbox's injection. The stamp answers for the record's whole life, so deleting
    // the sandbox is the revoke path (users-and-roles.md, "When a user leaves"); absence from
    // the allow list is not a denial, or a group-only deployment (no list entries at all)
    // could never inject. A record WITHOUT the stamp is what an unenrollment reaches, next
    // lookup:
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'no_credential',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({ decision: 'egress_not_enrolled', sandboxId: sbxA }),
    );
  });

  it('serves a stamped record without reading the members store, which fails closed when unreadable', async () => {
    // MembersStore.membershipNow throws for a subject the settings do not name when members.json
    // cannot be read -- the group-enrolled-only owner the stamp serves. The stamp is read first,
    // so it holds through a store outage; an unstamped record still fails closed.
    const stamped = 'sbx-' + 'd'.repeat(26);
    const limits = { perSubject: 99, total: 99, retentionS: 1000 };
    await d.sandboxes!.create(
      rec(stamped, 'sbx_default', { ownerIdpEnrolled: true }),
      limits,
      NOW_S,
    );
    d.config.sandbox!.allowedSubjects = [];
    let reads = 0;
    d.members = {
      membershipNow: async () => {
        reads++;
        throw new CpError('internal_error', 'members.json is unreadable');
      },
    } as unknown as MembersStore;
    const r = await call(d, KVM, { sandbox: stamped, host: 'github.com' });
    expect(r.status).toBe(200);
    expect((r.body as Body).credentials.map((x) => x.name)).toEqual(['gh']);
    expect(reads).toBe(0);
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'internal_error',
    );
    expect(reads).toBe(1);
  });

  it('returns every path-scoped credential for a gateway host, longest prefix first', async () => {
    const r = await call(d, KVM, { sandbox: sbxA, host: 'mcp.corp' });
    const c = (r.body as Body).credentials;
    expect(c.map((x) => [x.name, x.pathPrefix])).toEqual([
      ['mcp-gh', '/github'], // longer prefix first (7 > 5)
      ['mcp-jira', '/jira'],
    ]);
    expect(c[1]!.headers).toHaveLength(2);
  });

  it('audits a credential once when two of its entries match the host', async () => {
    await d.credentials.put(
      ALICE,
      cred('twice', 'bearer', ['dup.corp/a', 'dup.corp/b'], { token: 'T4' }), // notsecret
    );
    const r = await call(d, KVM, { sandbox: sbxA, host: 'dup.corp' });
    expect((r.body as Body).credentials.map((x) => x.name)).toEqual(['twice', 'twice']);
    expect(d.logLines).toContainEqual(
      expect.objectContaining({ decision: 'egress_credential_issued', credential: 'twice' }),
    );
  });

  it('carries the port', async () =>
    expect(
      ((await call(d, KVM, { sandbox: sbxA, host: 'svc.corp' })).body as Body).credentials[0]!.port,
    ).toBe(8443));

  it('sorts by port, then prefix length descending, then name', async () => {
    await d.credentials.put(ALICE, cred('zz', 'bearer', ['mcp.corp:444'], { token: 'x' })); // notsecret
    await d.credentials.put(ALICE, cred('aa', 'bearer', ['mcp.corp/jira/deep'], { token: 'x' })); // notsecret
    const r = await call(d, KVM, { sandbox: sbxA, host: 'mcp.corp' });
    expect((r.body as Body).credentials.map((x) => x.name)).toEqual([
      'aa',
      'mcp-gh',
      'mcp-jira',
      'zz',
    ]);
  });

  it('skips a stored entry that does not parse instead of failing the lookup', async () => {
    const s = (await d.credentials.get(ALICE, 'gh'))!;
    await d.credentials.put(ALICE, {
      ...s,
      descriptor: {
        ...s.descriptor,
        destination: { hosts: ['http://github.com/x', 'github.com', ''] },
      },
    });
    const r = await call(d, KVM, { sandbox: sbxA, host: 'github.com' });
    expect((r.body as Body).credentials.map((x) => x.name)).toEqual(['gh']);
  });

  it('accepts a legacy bare host and a lenient array binding', async () => {
    const s = (await d.credentials.get(ALICE, 'svc'))!;
    await d.credentials.put(ALICE, {
      ...s,
      descriptor: {
        ...s.descriptor,
        destination: { hosts: ['legacy.corp'] },
        binding: [{ header: 'Authorization', format: 'Bearer {token}' }],
      },
    });
    const r = await call(d, KVM, { sandbox: sbxA, host: 'legacy.corp' });
    expect((r.body as Body).credentials[0]!.headers).toEqual([
      { name: 'Authorization', value: 'Bearer T3' },
    ]);
  });

  it('refuses a stored binding that breaks the write-time rules with credential_unsafe', async () => {
    const s = (await d.credentials.get(ALICE, 'svc'))!;
    await d.credentials.put(ALICE, {
      ...s,
      descriptor: { ...s.descriptor, binding: { header: 'Host', format: 'x{token}' } },
    });
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'svc.corp' }))).toBe(
      'credential_unsafe',
    );
  });

  it('refuses a secret that renders a CR/LF header value', async () => {
    const s = (await d.credentials.get(ALICE, 'svc'))!;
    await d.credentials.put(ALICE, { ...s, secret: { token: 'a\r\nX-Evil: 1' } }); // notsecret
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'svc.corp' }))).toBe(
      'credential_unsafe',
    );
  });

  // A 500 is the lookup refusing what it found, not finding nothing: it is audited as a refusal
  // with its code, so "why did this host get a 500" is answerable from the audit alone (#653).
  it('audits a credential_unsafe refusal by name and code, never the value', async () => {
    const s = (await d.credentials.get(ALICE, 'svc'))!;
    await d.credentials.put(ALICE, { ...s, secret: { token: 'unsafe-fixture\r\nX-Evil: 1' } }); // notsecret
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'svc.corp' }))).toBe(
      'credential_unsafe',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({
        decision: 'egress_credential_refused',
        reason: 'credential_unsafe',
        credential: 'svc',
        subject: ALICE,
        sandboxId: sbxA,
        destination: 'svc.corp',
        egressHost: 'kvm',
      }),
    );
    expect(JSON.stringify(d.logLines)).not.toContain('unsafe-fixture');
  });

  it('audits a destination_ambiguous refusal with the colliding names', async () => {
    await d.credentials.put(ALICE, cred('gh2', 'bearer', ['github.com'], { token: 'x' })); // notsecret
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'destination_ambiguous',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({
        decision: 'egress_credential_refused',
        reason: 'destination_ambiguous',
        credential: 'gh,gh2',
        destination: 'github.com',
        egressHost: 'kvm',
      }),
    );
  });

  it('refuses a duplicate (port, prefix) even when a same-length prefix sorts between them', async () => {
    await d.credentials.put(ALICE, cred('a', 'bearer', ['dup.corp/aa'], { token: 'x' })); // notsecret
    await d.credentials.put(ALICE, cred('b', 'bearer', ['dup.corp/bb'], { token: 'x' })); // notsecret
    await d.credentials.put(ALICE, cred('c', 'bearer', ['dup.corp/aa'], { token: 'x' })); // notsecret
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'dup.corp' }))).toBe(
      'destination_ambiguous',
    );
  });

  it('drops a credential deleted between list and get, keeping the survivor', async () => {
    await d.credentials.put(ALICE, cred('gone', 'bearer', ['race.corp/x'], { token: 'x' })); // notsecret
    await d.credentials.put(ALICE, cred('kept', 'bearer', ['race.corp/y'], { token: 'y' })); // notsecret
    const real = d.credentials.get.bind(d.credentials);
    vi.spyOn(d.credentials, 'get').mockImplementation(async (o, n) =>
      n === 'gone' ? null : real(o, n),
    );
    const r = await call(d, KVM, { sandbox: sbxA, host: 'race.corp' });
    expect((r.body as Body).credentials.map((x) => x.name)).toEqual(['kept']);
  });

  it('answers no_credential, audited, when the only credential vanishes mid-flight', async () => {
    await d.credentials.put(ALICE, cred('gone', 'bearer', ['race.corp'], { token: 'x' })); // notsecret
    vi.spyOn(d.credentials, 'get').mockResolvedValue(null);
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxA, host: 'race.corp' }))).toBe(
      'no_credential',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({ decision: 'egress_credential_none', destination: 'race.corp' }),
    );
  });

  it('decrypts a credential once when two of its entries match the host', async () => {
    await d.credentials.put(
      ALICE,
      cred('two', 'bearer', ['twice.corp/a', 'twice.corp/b'], { token: 'x' }), // notsecret
    );
    const spy = vi.spyOn(d.credentials, 'get');
    const r = await call(d, KVM, { sandbox: sbxA, host: 'twice.corp' });
    expect((r.body as Body).credentials).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('caps ttlSeconds at the earliest expiresAt (resolver seam)', async () => {
    seam.stub = async (): Promise<ResolvedHeaders> => ({
      headers: [{ name: 'Authorization', value: 'Bearer z' }],
      expiresAt: NOW_S + 20,
    });
    const r = await call(d, KVM, { sandbox: sbxA, host: 'github.com' });
    const b = r.body as Body;
    expect(b.ttlSeconds).toBe(20);
    expect(b.credentials[0]!.expiresAt).toBe(new Date((NOW_S + 20) * 1000).toISOString());
  });

  it('floors ttlSeconds at 5 when the earliest expiry is nearer', async () => {
    seam.stub = async (): Promise<ResolvedHeaders> => ({
      headers: [{ name: 'Authorization', value: 'Bearer z' }],
      expiresAt: NOW_S + 2,
    });
    const r = await call(d, KVM, { sandbox: sbxA, host: 'github.com' });
    expect((r.body as Body).ttlSeconds).toBe(5);
  });

  it('staticResolver returns expiresAt null', async () => {
    const { staticResolver } = await vi.importActual<typeof import('../src/egress-resolver.js')>(
      '../src/egress-resolver.js',
    );
    const s = (await d.credentials.get(ALICE, 'svc'))!;
    const out = await staticResolver(ALICE, s.descriptor, d);
    expect(out!.expiresAt).toBeNull();
    expect(out!.headers).toEqual([{ name: 'Authorization', value: 'Bearer T3' }]);
  });

  it('refuses a bad sandbox id or host before touching the store', async () => {
    const spy = vi.spyOn(d.sandboxes!, 'get');
    const bads = [
      { sandbox: 'nope', host: 'github.com' },
      { sandbox: sbxA, host: 'git hub.com' },
      { sandbox: sbxA, host: '' },
      { sandbox: sbxA, host: 'a'.repeat(254) },
      { sandbox: sbxA },
      { host: 'github.com' },
      { sandbox: 5, host: 'github.com' },
    ];
    for (const b of bads) expect(await codeOf(() => call(d, KVM, b))).toBe('invalid_request');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('scoped credentials (#1411)', () => {
  const sbxP = 'sbx-' + 'e'.repeat(26);
  const sbxQ = 'sbx-' + 'f'.repeat(26);
  const sbxNone = 'sbx-' + '1'.repeat(26);
  const P1 = [{ project: 'p1' }];
  let d: TestDeps;
  const putScoped = (
    name: string,
    hosts: string[],
    scope: Array<Record<string, string>> | undefined,
  ) => {
    const c = cred(name, 'bearer', hosts, { token: 'tok-' + name }); // notsecret
    if (scope !== undefined) c.descriptor.scope = scope;
    return d.credentials.put(ALICE, c);
  };
  const names = async (sbx: string, host: string): Promise<string[]> => {
    const r = await call(d, KVM, { sandbox: sbx, host });
    return (r.body as Body).credentials.map((c) => c.name);
  };
  const auditDecisions = () => d.logLines.map((l: any) => l.decision);
  beforeEach(async () => {
    seam.stub = null;
    const base = makeDeps().config.sandbox!;
    d = makeDeps({
      config: {
        routeProfile: 'sandbox',
        sandbox: { ...base, egress: { hosts: [KVM, KVM2], ttlSeconds: 60 } },
      },
    });
    const limits = { perSubject: 99, total: 99, retentionS: 1000 };
    await d.sandboxes!.create(
      rec(sbxP, 'sbx_default', { labels: { project: 'p1' } }),
      limits,
      NOW_S,
    );
    await d.sandboxes!.create(
      rec(sbxQ, 'sbx_default', { labels: { project: 'p2' } }),
      limits,
      NOW_S,
    );
    await d.sandboxes!.create(rec(sbxNone, 'sbx_default', { labels: {} }), limits, NOW_S);
  });

  it('serves a scoped credential only to a matching sandbox', async () => {
    await putScoped('only-p1', ['github.com'], P1);
    expect(await names(sbxP, 'github.com')).toEqual(['only-p1']);
    expect(auditDecisions()).toContain('egress_credential_issued');
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxQ, host: 'github.com' }))).toBe(
      'no_credential',
    );
    expect(auditDecisions()).toContain('egress_credential_none');
  });

  it('a scoped credential wins over an unscoped one for the same destination', async () => {
    const hosts = ['github.com', 'api.github.com'];
    await putScoped('github-read', hosts, undefined);
    await putScoped('github-write', hosts, P1);
    for (const h of hosts) {
      expect(await names(sbxP, h)).toEqual(['github-write']);
      expect(await names(sbxQ, h)).toEqual(['github-read']);
    }
  });

  it('the same two sandboxes get different credentials for one host', async () => {
    await putScoped('github-read', ['github.com'], undefined);
    await putScoped('github-write', ['github.com'], P1);
    expect(await names(sbxP, 'github.com')).not.toEqual(await names(sbxQ, 'github.com'));
  });

  it('precedence is per destination', async () => {
    await putScoped('github-read', ['github.com', 'api.github.com'], undefined);
    await putScoped('github-write', ['github.com'], P1);
    expect(await names(sbxP, 'github.com')).toEqual(['github-write']);
    expect(await names(sbxP, 'api.github.com')).toEqual(['github-read']);
  });

  it('precedence is per (port, path prefix): the longer prefix still comes first', async () => {
    await putScoped('gw', ['gw.corp/jira'], undefined);
    await putScoped('gw2', ['gw.corp'], P1);
    expect(await names(sbxP, 'gw.corp')).toEqual(['gw', 'gw2']);
  });

  it('two scoped credentials both matching are ambiguous', async () => {
    await putScoped('w1', ['github.com'], P1);
    await putScoped('w2', ['github.com'], P1);
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxP, host: 'github.com' }))).toBe(
      'destination_ambiguous',
    );
    expect(d.logLines).toContainEqual(
      expect.objectContaining({ decision: 'egress_credential_refused', credential: 'w1,w2' }),
    );
  });

  it('a null scope behaves as unscoped: no precedence over another unscoped credential', async () => {
    await putScoped('a', ['github.com'], null as unknown as undefined);
    await putScoped('b', ['github.com'], undefined);
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxQ, host: 'github.com' }))).toBe(
      'destination_ambiguous',
    );
  });

  it('a dormant credential (empty scope) is served to no sandbox', async () => {
    await putScoped('dormant', ['github.com'], []);
    for (const s of [sbxP, sbxQ, sbxNone]) {
      expect(await codeOf(() => call(d, KVM, { sandbox: s, host: 'github.com' }))).toBe(
        'no_credential',
      );
    }
  });

  it('a sandbox with no labels gets no scoped credential', async () => {
    await putScoped('only-p1', ['github.com'], P1);
    expect(await codeOf(() => call(d, KVM, { sandbox: sbxNone, host: 'github.com' }))).toBe(
      'no_credential',
    );
  });
});

// #1146: a store-built sandbox's worker is in no host's `workers`; the build's claim names its host.
describe('lookupEgressCredential for a store-built sandbox (#1146)', () => {
  const BUILD = 'sha256:' + '1'.repeat(64);
  const WORKER = 'sbx_store1_' + '2'.repeat(12);
  const TPL: EgressHost = { id: 'tpl', workers: [], token: 'c'.repeat(64) }; // notsecret
  const sbxS = 'sbx-' + 'd'.repeat(26);
  const doc = (egress: boolean, claimHost = 'tpl'): TemplateDoc => ({
    schema: 'moca-template/1',
    id: 'store1',
    owner: ALICE,
    visibility: 'private',
    description: '',
    tags: { default: BUILD },
    builds: [
      {
        buildId: BUILD,
        status: 'registered',
        profile: 'base',
        worker: WORKER,
        spec: { tools: [] },
        createdAt: 0,
        request: { image: 'quay.io/x/y@sha256:' + '3'.repeat(64), spec: { egress, tools: [] } },
        claim: { host: claimHost, at: 0 },
      },
    ],
    createdAt: 0,
  });
  async function storeDeps(
    egress: boolean,
    claimHost?: string,
    o: { templateHosts?: string[]; buildId?: string; recBuildId?: string | null } = {},
  ): Promise<TestDeps> {
    const d = await egressDeps();
    const docs = [doc(egress, claimHost)];
    if (o.buildId) {
      docs[0]!.tags = { default: o.buildId };
      docs[0]!.builds[0]!.buildId = o.buildId;
    }
    d.templates = {
      list: async () => docs,
      get: async (id) => docs.find((x) => x.id === id) ?? null,
    };
    // The calling host must still be a template host (§3.5: dropping it from the list revokes).
    d.config.templateHosts = (o.templateHosts ?? ['tpl']).map((id) => ({
      id,
      token: 'e'.repeat(64), // notsecret
    }));
    const recBuildId = o.recBuildId === undefined ? BUILD : o.recBuildId;
    await d.sandboxes!.create(
      rec(sbxS, WORKER, { template: 'store1', ...(recBuildId ? { buildId: recBuildId } : {}) }),
      { perSubject: 99, total: 99, retentionS: 1000 },
      NOW_S,
    );
    return d;
  }
  const lookup = (d: CpDeps, host: EgressHost) =>
    call(d, host, { sandbox: sbxS, host: 'github.com' });

  it('admits a store-built egress: true sandbox for the host that built it', async () => {
    const r = await lookup(await storeDeps(true), TPL);
    expect(r.status).toBe(200);
    expect((r.body as Body).credentials.map((c) => c.name)).toEqual(['gh']);
  });

  it('refuses it for another host', async () => {
    const d = await storeDeps(true);
    expect(await codeOf(() => lookup(d, KVM))).toBe('sandbox_not_found');
    // A claim naming another host refuses the calling one too.
    const other = await storeDeps(true, 'kvm');
    expect(await codeOf(() => lookup(other, TPL))).toBe('sandbox_not_found');
  });

  it('refuses an egress: false build', async () => {
    const d = await storeDeps(false);
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
  });

  it('refuses a host that claimed the build but is no longer a template host', async () => {
    for (const templateHosts of [[], ['kvm']]) {
      const d = await storeDeps(true, 'tpl', { templateHosts });
      expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
    }
  });

  it('refuses a build that is not host-managed, though claimed by this host', async () => {
    const d = await storeDeps(true, 'tpl', { buildId: 'imported:' + '4'.repeat(12) });
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
  });

  it('refuses a sandbox record with no buildId', async () => {
    const d = await storeDeps(true, 'tpl', { recBuildId: null });
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
  });

  it('still admits a curated worker listed in workers', async () => {
    const d = await storeDeps(true);
    const r = await call(d, KVM, { sandbox: sbxA, host: 'github.com' });
    expect(r.status).toBe(200);
  });
});

// Plan 5 D13: after a move (crash or drain) the build's sandboxes run on the host its ownership
// record names, so that host, and no other, gets their egress credentials. `tpl` built it.
describe('lookupEgressCredential for a store build that moved (host failover D13)', () => {
  const BUILD = 'sha256:' + '1'.repeat(64);
  const WORKER = 'sbx_store1_' + '2'.repeat(12);
  const TPL: EgressHost = { id: 'tpl', workers: [], token: 'c'.repeat(64) }; // notsecret
  const sbxS = 'sbx-' + 'd'.repeat(26);
  const doc: TemplateDoc = {
    schema: 'moca-template/1',
    id: 'store1',
    owner: ALICE,
    visibility: 'private',
    description: '',
    tags: { default: BUILD },
    builds: [
      {
        buildId: BUILD,
        status: 'registered',
        profile: 'base',
        worker: WORKER,
        spec: { tools: [] },
        createdAt: 0,
        request: {
          image: 'quay.io/x/y@sha256:' + '3'.repeat(64),
          spec: { egress: true, tools: [] },
        },
        claim: { host: 'tpl', at: 0 },
      },
    ],
    createdAt: 0,
  };
  const heldBy = (at: number): HostState => ({
    at,
    holds: { [BUILD]: 'store1' },
    running: [],
    limits: {
      activeLimit: 4,
      idleLimitSeconds: 600,
      buildConcurrency: 1,
      diskFreeGb: 100,
      diskFloorGb: 10,
      agentInstall: false,
      shared: true,
    },
  });
  async function movedDeps(
    owners: BuildOwners | undefined,
    templateHosts = ['tpl', 'kvm', 'kvm2'],
  ): Promise<TestDeps> {
    const d = await egressDeps();
    d.templates = {
      list: async () => [doc],
      get: async (id) => (id === doc.id ? doc : null),
    };
    d.config.templateHosts = templateHosts.map((id) => ({ id, token: 'e'.repeat(64) })); // notsecret
    d.buildOwners = owners;
    await d.sandboxes!.create(
      rec(sbxS, WORKER, { template: 'store1', buildId: BUILD }),
      { perSubject: 99, total: 99, retentionS: 1000 },
      NOW_S,
    );
    return d;
  }
  /** The record as a drain from tpl to `to` leaves it: {to, 1}. */
  async function movedTo(to: string): Promise<MemoryBuildOwners> {
    const owners = new MemoryBuildOwners();
    await owners.ensure(BUILD, 'tpl');
    expect(await owners.release(BUILD, 'tpl', 0, to, NOW_MS, 0)).toBe('moved');
    return owners;
  }
  /** An ownership store whose every read fails with `err`; nothing else of it is called. */
  const failing = (err: Error): BuildOwners =>
    ({
      get: async () => {
        throw err;
      },
    }) as unknown as BuildOwners;
  const lookup = (d: CpDeps, host: EgressHost) =>
    call(d, host, { sandbox: sbxS, host: 'github.com' });
  let errors: unknown[][];
  let origError: typeof console.error;
  beforeEach(() => {
    errors = [];
    origError = console.error;
    console.error = (...a: unknown[]) => void errors.push(a);
  });
  afterEach(() => {
    console.error = origError;
  });

  it('admits the host the record names after a move, and refuses the builder', async () => {
    const d = await movedDeps(await movedTo('kvm'));
    const r = await lookup(d, KVM);
    expect(r.status).toBe(200);
    expect((r.body as Body).credentials.map((c) => c.name)).toEqual(['gh']);
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
    expect(errors).toEqual([]);
  });

  it('follows the record, not its epoch: moved back to the builder, the builder again', async () => {
    const owners = await movedTo('kvm');
    expect(await owners.release(BUILD, 'kvm', 1, 'tpl', NOW_MS, 0)).toBe('moved');
    expect(await owners.get(BUILD)).toMatchObject({ host: 'tpl', epoch: 2 });
    const d = await movedDeps(owners);
    expect((await lookup(d, TPL)).status).toBe(200);
    expect(await codeOf(() => lookup(d, KVM))).toBe('sandbox_not_found');
  });

  it('admits the builder while the record still names it, and no one else', async () => {
    const owners = new MemoryBuildOwners();
    await owners.ensure(BUILD, 'tpl');
    const d = await movedDeps(owners);
    expect((await lookup(d, TPL)).status).toBe(200);
    expect(await codeOf(() => lookup(d, KVM))).toBe('sandbox_not_found');
  });

  it('keeps admitting the owner while its build is marked orphaned but not yet moved', async () => {
    const owners = await movedTo('kvm');
    expect(await owners.markOrphan(BUILD, 1, NOW_MS, 0)).toBe('marked');
    const d = await movedDeps(owners);
    expect((await lookup(d, KVM)).status).toBe(200);
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
  });

  it('with no record (tokens off, or none made yet), admits the builder as before', async () => {
    for (const owners of [new MemoryBuildOwners(), undefined]) {
      const d = await movedDeps(owners);
      expect((await lookup(d, TPL)).status).toBe(200);
      expect(await codeOf(() => lookup(d, KVM))).toBe('sandbox_not_found');
    }
    expect(errors).toEqual([]);
  });

  it('with the records unreadable, admits no host, the builder included: 503, one log line', async () => {
    const d = await movedDeps(failing(new Error('ECONNREFUSED')));
    // The build may have moved since its builder last owned it: nothing short of the record says.
    expect(await codeOf(() => lookup(d, TPL))).toBe('redis_unavailable');
    expect(errors).toHaveLength(1);
    expect(String(errors[0]![0])).toContain(BUILD);
    expect(await codeOf(() => lookup(d, KVM))).toBe('redis_unavailable');
  });

  it('with the record malformed, admits no host, the builder included, and logs it', async () => {
    const d = await movedDeps(failing(new MalformedOwnerRecord(BUILD)));
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
    expect(errors).toHaveLength(1);
    expect(String(errors[0]![0])).toContain('malformed');
    expect(await codeOf(() => lookup(d, KVM))).toBe('sandbox_not_found');
  });

  it('refuses a host that only holds a copy of the build', async () => {
    const d = await movedDeps(await movedTo('kvm'));
    d.hosts = new HostRegistry([]);
    for (const h of ['tpl', 'kvm', 'kvm2']) d.hosts.set(h, heldBy(NOW_S));
    expect(await codeOf(() => lookup(d, KVM2))).toBe('sandbox_not_found');
    expect((await lookup(d, KVM)).status).toBe(200);
  });

  it('refuses the owner once it is no longer a template host', async () => {
    const d = await movedDeps(await movedTo('kvm'), ['tpl', 'kvm2']);
    expect(await codeOf(() => lookup(d, KVM))).toBe('sandbox_not_found');
    expect(await codeOf(() => lookup(d, TPL))).toBe('sandbox_not_found');
  });

  it('leaves a declared worker sandbox to SH_EGRESS_HOSTS, the records unread', async () => {
    const d = await movedDeps(failing(new MalformedOwnerRecord(BUILD)));
    expect((await call(d, KVM, { sandbox: sbxA, host: 'github.com' })).status).toBe(200);
    expect(await codeOf(() => call(d, TPL, { sandbox: sbxA, host: 'github.com' }))).toBe(
      'sandbox_not_found',
    );
    expect(errors).toEqual([]);
  });
});

describe('POST /v1/egress/credential through the router', () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));
  seamReset();

  async function serve(d: TestDeps): Promise<string> {
    const server = createServer(buildHandler(d));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const post = (base: string, token: string | undefined, sandbox = sbxA) =>
    fetch(base + '/v1/egress/credential', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ sandbox, host: 'github.com' }),
    });

  it('admits each host token, and only its own sandboxes', async () => {
    const d = await egressDeps();
    d.config.sandbox!.janitorToken = 'j'.repeat(40); // notsecret
    const base = await serve(d);
    const ok = await post(base, KVM.token);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Body).subject).toBe(ALICE);
    const other = await post(base, KVM2.token);
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({ error: 'sandbox_not_found' });
    // KVM2's own sandbox, but its owner is not enrolled: no_credential, not sandbox_not_found.
    const own = await post(base, KVM2.token, sbxB);
    expect(own.status).toBe(404);
    expect(await own.json()).toMatchObject({ error: 'no_credential' });
  });

  it('answers 401 unauthorized to no bearer, a wrong bearer, a user API token and the janitor token', async () => {
    const d = await egressDeps();
    d.config.sandbox!.janitorToken = 'j'.repeat(40); // notsecret
    const user = d.signer.mint({
      sub: ALICE,
      tenant: ALICE,
      roles: ['admin'],
      scope: ['api'],
      ttlSeconds: 3600,
      now: NOW_S,
    });
    const base = await serve(d);
    for (const t of [undefined, 'c'.repeat(64), user, 'j'.repeat(40)]) {
      const res = await post(base, t);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'unauthorized' });
    }
  });

  it('is unmounted without egress config', async () => {
    const d = makeDeps({ config: { routeProfile: 'sandbox' } });
    expect((await post(await serve(d), KVM.token)).status).toBe(404);
  });
});

function seamReset() {
  beforeEach(() => {
    seam.stub = null;
  });
}
