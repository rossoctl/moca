import { beforeEach, describe, expect, it } from 'vitest';
import { statusFor, type CpError } from '../src/errors.js';
import { HANDLERS, type CpDeps, type RequestCtx } from '../src/handlers.js';
import { InMemoryCredentialStore } from '../src/credential-store.js';
import type { SandboxRecord } from '../src/sandbox-store.js';
import { makeDeps, ctx, alice, bob, codeOf, NOW_MS, type TestDeps } from './helpers/deps.js';

const body = (over: Record<string, unknown> = {}) => ({
  kind: 'bearer',
  consumer: 'sandbox-egress',
  destination: { hosts: ['api.github.com'] },
  secret: { token: 'ghp-fake' }, // notsecret
  ...over,
});

describe('PUT /v1/credentials/{name}', () => {
  let d: CpDeps;
  beforeEach(() => {
    d = makeDeps();
  });

  it('stores a credential for the calling subject', async () => {
    const res = await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'github-work' }, body: body() }),
      d,
    );
    expect(res.status).toBe(204);
    expect((await d.credentials.get('github:1234', 'github-work'))?.secret.token).toBe('ghp-fake'); // notsecret
  });

  it('returns no body at all, so there is no read-back path even on write', async () => {
    const res = await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'github-work' }, body: body() }),
      d,
    );
    expect(res.body).toBeUndefined();
  });

  it('cannot write into another subject`s store', async () => {
    // The subject comes from the TOKEN, never from the path or the body -- the principal is never in
    // a path (spec §4.1), so there is nothing here to spoof.
    await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'github-work' }, body: body() }),
      d,
    );
    expect(await d.credentials.get('github:9999', 'github-work')).toBeNull();
  });

  it('ignores a subject or owner field smuggled into the body', async () => {
    await HANDLERS.putCredential!(
      ctx({
        principal: alice,
        params: { name: 'github-work' },
        body: body({ subject: 'github:9999', owner: 'github:9999' }),
      }),
      d,
    );
    expect(await d.credentials.get('github:9999', 'github-work')).toBeNull();
    expect(await d.credentials.get('github:1234', 'github-work')).not.toBeNull();
  });

  it('rejects an invalid name and an invalid descriptor with invalid_request', async () => {
    expect(
      await codeOf(() =>
        HANDLERS.putCredential!(
          ctx({ principal: alice, params: { name: 'Bad Name' }, body: body() }),
          d,
        ),
      ),
    ).toBe('invalid_request');
    expect(
      await codeOf(() =>
        HANDLERS.putCredential!(
          ctx({ principal: alice, params: { name: 'ok' }, body: body({ kind: 'telepathy' }) }),
          d,
        ),
      ),
    ).toBe('invalid_request');
  });

  it('overwrites on re-put, which is how a user rotates a key', async () => {
    const put = (token: string) =>
      HANDLERS.putCredential!(
        ctx({ principal: alice, params: { name: 'k' }, body: body({ secret: { token } }) }),
        d,
      );
    await put('ghp-old'); // notsecret
    await put('ghp-new'); // notsecret
    expect((await d.credentials.get('github:1234', 'k'))?.secret.token).toBe('ghp-new'); // notsecret
    expect(await d.credentials.list('github:1234')).toHaveLength(1);
  });

  it('audits the write by NAME, never by value', async () => {
    const deps = makeDeps({ withStreams: true });
    const streams = deps.streams;
    await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'github-work' }, body: body() }),
      deps,
    );
    const rows = streams.get('sh:cp:audit') ?? [];
    expect(
      rows.some((r) => r.decision === 'credential_written' && r.credential === 'github-work'),
    ).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('ghp-fake'); // notsecret
  });

  it('needs a token', async () => {
    expect(
      await codeOf(() => HANDLERS.putCredential!(ctx({ params: { name: 'k' }, body: body() }), d)),
    ).toBe('token_required');
  });
});

describe('GET /v1/credentials', () => {
  let d: CpDeps;
  beforeEach(async () => {
    d = makeDeps();
    await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'github-work' }, body: body() }),
      d,
    );
    await HANDLERS.putCredential!(
      ctx({
        principal: alice,
        params: { name: 'my-anthropic' },
        body: body({ consumer: 'inference', endpoint: 'https://litellm.internal/v1' }),
      }),
      d,
    );
  });

  it('returns metadata only — NO value is ever returned', async () => {
    const res = await HANDLERS.listCredentials!(ctx({ principal: alice }), d);
    const creds = (res.body as { credentials: Record<string, unknown>[] }).credentials;
    const json = JSON.stringify(res.body);
    // The stored value must not appear, and no `secret` field may exist.
    expect(json).not.toContain('ghp-fake'); // notsecret
    for (const cred of creds) expect(Object.keys(cred)).not.toContain('secret');
    // Pin the shape exactly, which is stricter than banning substrings: any field added later has
    // to be added here deliberately. NOTE `binding` IS returned and IS correct -- spec §6.2 lists
    // `kind`, `consumer`, `destination` and `binding` as explicitly NOT secret, and the OpenAPI
    // contract makes `binding` required on CredentialDescriptor. Its `format` legitimately contains
    // the literal template placeholder `{token}`, which is why a blunt `not.toContain('token')`
    // assertion would be wrong here: it would fail on correct output and pressure an implementer
    // into stripping a documented field to make the test pass.
    // `scope` is on every sandbox-egress descriptor (null when unscoped) and on no other (#1411).
    const fields = ['binding', 'consumer', 'destination', 'endpoint', 'kind', 'name'];
    for (const cred of creds) {
      expect(Object.keys(cred).sort()).toEqual(
        cred.consumer === 'sandbox-egress' ? [...fields, 'scope'].sort() : fields,
      );
    }
  });

  it('returns the fields a user needs to tell two credentials apart', async () => {
    const res = await HANDLERS.listCredentials!(ctx({ principal: alice }), d);
    const creds = (res.body as { credentials: Record<string, unknown>[] }).credentials;
    expect(creds.map((c) => c.name).sort()).toEqual(['github-work', 'my-anthropic']);
    const inference = creds.find((c) => c.name === 'my-anthropic')!;
    expect(inference).toMatchObject({
      kind: 'bearer',
      consumer: 'inference',
      endpoint: 'https://litellm.internal/v1',
    });
    expect(inference.destination).toEqual({ hosts: ['api.github.com'] });
  });

  it("shows nothing of another subject's store", async () => {
    expect((await HANDLERS.listCredentials!(ctx({ principal: bob }), d)).body).toEqual({
      credentials: [],
    });
  });

  it('takes no ?owner= — there is deliberately no admin path to a user`s credential list', async () => {
    // Listing another user's credential NAMES is not a privilege MU1 grants; the query parameter
    // simply is not read, so it cannot become one by accident.
    const res = await HANDLERS.listCredentials!(
      ctx({ principal: bob, query: new URLSearchParams('owner=github:1234') }),
      d,
    );
    expect(res.body).toEqual({ credentials: [] });
  });
});

describe('DELETE /v1/credentials/{name}', () => {
  it('deletes the caller`s credential and is idempotent', async () => {
    const d = makeDeps();
    await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'k' }, body: body() }),
      d,
    );
    expect(
      (await HANDLERS.deleteCredential!(ctx({ principal: alice, params: { name: 'k' } }), d))
        .status,
    ).toBe(204);
    expect(await d.credentials.get('github:1234', 'k')).toBeNull();
    // A second delete is 204 too: 404 here would be an existence oracle over credential names.
    expect(
      (await HANDLERS.deleteCredential!(ctx({ principal: alice, params: { name: 'k' } }), d))
        .status,
    ).toBe(204);
  });

  it("cannot delete another subject's credential", async () => {
    const d = makeDeps();
    await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'k' }, body: body() }),
      d,
    );
    await HANDLERS.deleteCredential!(ctx({ principal: bob, params: { name: 'k' } }), d);
    expect(await d.credentials.get('github:1234', 'k')).not.toBeNull();
  });

  it('rejects an invalid name rather than passing it to the store', async () => {
    expect(
      await codeOf(() =>
        HANDLERS.deleteCredential!(
          ctx({ principal: alice, params: { name: '../escape' } }),
          makeDeps(),
        ),
      ),
    ).toBe('invalid_request');
  });
});

describe('sandbox profile', () => {
  const egressDeps = (): TestDeps => {
    const base = makeDeps().config.sandbox!;
    return makeDeps({
      credentials: new InMemoryCredentialStore(),
      config: {
        routeProfile: 'sandbox',
        sandbox: {
          ...base,
          egress: {
            hosts: [{ id: 'kvm', workers: ['sbx_default'], token: 'a'.repeat(64) }], // notsecret
            ttlSeconds: 60,
          },
        },
      },
    });
  };
  const outsider = {
    sub: 'github:5555',
    tenant: 'github:5555',
    roles: [],
    scope: ['api'],
  } as unknown as typeof alice;

  it('refuses a non-sandbox-egress consumer', async () =>
    expect(
      await codeOf(() =>
        HANDLERS.putCredential!(
          ctx({ principal: alice, params: { name: 'gh' }, body: body({ consumer: 'inference' }) }),
          egressDeps(),
        ),
      ),
    ).toBe('invalid_request'));

  it('refuses an unenrolled subject on all three routes', async () => {
    for (const op of ['putCredential', 'listCredentials', 'deleteCredential'])
      expect(
        await codeOf(() =>
          HANDLERS[op]!(
            ctx({ principal: outsider, params: { name: 'gh' }, body: body() }),
            egressDeps(),
          ),
        ),
      ).toBe('not_enrolled');
  });

  it('stores and lists only sandbox-egress credentials', async () => {
    const d = egressDeps();
    await HANDLERS.putCredential!(
      ctx({ principal: alice, params: { name: 'gh' }, body: body() }),
      d,
    );
    const stored = (await d.credentials.get('github:1234', 'gh'))!;
    await d.credentials.put('github:1234', {
      ...stored,
      descriptor: { ...stored.descriptor, name: 'inf', consumer: 'inference' },
    });
    const r = await HANDLERS.listCredentials!(ctx({ principal: alice }), d);
    expect((r.body as { credentials: { name: string }[] }).credentials.map((c) => c.name)).toEqual([
      'gh',
    ]);
  });

  describe('destination conflicts', () => {
    const put = (d: CpDeps, name: string, hosts: string[]) =>
      HANDLERS.putCredential!(
        ctx({ principal: alice, params: { name }, body: body({ destination: { hosts } }) }),
        d,
      );

    it('refuses an identical normalized destination under another name, naming the holder', async () => {
      const d = egressDeps();
      await put(d, 'gh', ['github.com']);
      let err: CpError | undefined;
      try {
        await put(d, 'gh2', ['GitHub.com']);
      } catch (e) {
        err = e as CpError;
      }
      expect(err?.code).toBe('destination_conflict');
      expect(err?.message).toContain('gh');
      expect(await d.credentials.get('github:1234', 'gh2')).toBeNull();
    });

    it('refuses it on combined too, where the credential routes keep the harness behaviour', async () => {
      const d = egressDeps();
      d.config.routeProfile = 'combined';
      await put(d, 'gh', ['github.com']);
      expect(await codeOf(() => put(d, 'gh2', ['GitHub.com']))).toBe('destination_conflict');
      // An inference credential is not an egress one: no conflict check.
      const inf = await HANDLERS.putCredential!(
        ctx({
          principal: alice,
          params: { name: 'inf' },
          body: body({ consumer: 'inference', destination: { hosts: ['github.com'] } }),
        }),
        d,
      );
      expect(inf.status).toBe(204);
    });

    it('allows sibling and nested prefixes', async () => {
      const d = egressDeps();
      await put(d, 'mcp-a', ['mcp.corp/github']);
      await put(d, 'mcp-b', ['mcp.corp/jira']);
      await put(d, 'mcp-root', ['mcp.corp']);
      expect((await d.credentials.list('github:1234')).length).toBe(3);
    });

    it('allows re-PUT of the same name', async () => {
      const d = egressDeps();
      await put(d, 'gh', ['github.com']);
      const res = await put(d, 'gh', ['github.com']);
      expect(res.status).toBe(204);
    });

    it('stores a multi-header binding and lists it as an array', async () => {
      const d = egressDeps();
      await HANDLERS.putCredential!(
        ctx({
          principal: alice,
          params: { name: 'multi' },
          body: body({
            kind: 'api-key',
            secret: { key: 'k' }, // notsecret
            binding: [
              { header: 'X-API-Key', format: '{key}' },
              { header: 'X-Org', format: 'acme-{key}' },
            ],
          }),
        }),
        d,
      );
      const r = await HANDLERS.listCredentials!(ctx({ principal: alice }), d);
      const list = (r.body as { credentials: { binding: unknown }[] }).credentials;
      expect(Array.isArray(list[0]!.binding)).toBe(true);
    });
  });
  describe('scopes (#1411)', () => {
    const NOW_S = Math.floor(NOW_MS / 1000);
    const sbxP = 'sbx-' + 'p'.repeat(26);
    const LIMITS = { perSubject: 99, total: 99, retentionS: 1000 };
    const rec = (id: string, labels: Record<string, string>): SandboxRecord => ({
      id,
      owner: 'github:1234',
      tenant: 'github:1234',
      name: '',
      template: 'default',
      worker: 'sbx_default',
      wsk: id,
      labels,
      createdAt: NOW_S - 10,
      expiresAt: NOW_S + 1000,
      mode: 'per-exec',
      idleTimeoutS: 0,
      modeEpoch: 0,
    });
    const put = (d: CpDeps, name: string, over: Record<string, unknown> = {}) =>
      HANDLERS.putCredential!(ctx({ principal: alice, params: { name }, body: body(over) }), d);
    const patch = (d: CpDeps, name: string, b: unknown) =>
      HANDLERS.updateCredentialScope!(ctx({ principal: alice, params: { name }, body: b }), d);
    const listed = async (d: CpDeps) =>
      (
        (await HANDLERS.listCredentials!(ctx({ principal: alice }), d)).body as {
          credentials: Record<string, unknown>[];
        }
      ).credentials;
    const scopeOf = async (d: CpDeps, name: string) =>
      (await listed(d)).find((c) => c.name === name)?.scope;
    const failure = async (fn: () => Promise<unknown>): Promise<CpError> => {
      try {
        await fn();
      } catch (e) {
        return e as CpError;
      }
      throw new Error('expected a refusal');
    };
    const GH = { destination: { hosts: ['github.com', 'api.github.com'] } };

    it('stores a scope on PUT and lists it; an unscoped credential lists scope: null', async () => {
      const d = egressDeps();
      await put(d, 'scoped', { scope: [{ project: 'p1' }] });
      await put(d, 'plain', { destination: { hosts: ['gitlab.com'] } });
      expect(await scopeOf(d, 'scoped')).toEqual([{ project: 'p1' }]);
      const plain = (await listed(d)).find((c) => c.name === 'plain')!;
      expect(Object.hasOwn(plain, 'scope')).toBe(true);
      expect(plain.scope).toBeNull();
    });

    it('stores the read/write split: unscoped github-read beside scoped github-write', async () => {
      const d = egressDeps();
      expect((await put(d, 'github-read', GH)).status).toBe(204);
      expect((await put(d, 'github-write', { ...GH, scope: [{ project: 'p1' }] })).status).toBe(
        204,
      );
      expect((await listed(d)).map((c) => c.name).sort()).toEqual(['github-read', 'github-write']);
    });

    it('refuses a second unscoped credential on the destination with the existing message', async () => {
      const d = egressDeps();
      await put(d, 'a', GH);
      const err = await failure(() => put(d, 'b', GH));
      expect(err.code).toBe('destination_conflict');
      expect(err.message).toBe("destination 'github.com' is already held by credential 'a'");
    });

    it('refuses two scoped credentials sharing a selector given in another key order', async () => {
      const d = egressDeps();
      await put(d, 'a', { ...GH, scope: [{ a: '1', b: '2' }] });
      const err = await failure(() => put(d, 'b', { ...GH, scope: [{ b: '2', a: '1' }] }));
      expect(err.code).toBe('destination_conflict');
      expect(err.message).toBe("destination 'github.com' is already held by credential 'a'");
      expect(await d.credentials.get('github:1234', 'b')).toBeNull();
    });

    it('refuses two scoped credentials a live sandbox matches both of, naming the sandbox', async () => {
      const d = egressDeps();
      await d.sandboxes!.create(rec(sbxP, { project: 'p1', role: 'w' }), LIMITS, NOW_S);
      await put(d, 'a', { ...GH, scope: [{ project: 'p1' }] });
      const err = await failure(() => put(d, 'b', { ...GH, scope: [{ role: 'w' }] }));
      expect(err.code).toBe('destination_conflict');
      expect(err.message).toBe(
        `destination 'github.com' is also held by credential 'a' for sandbox ${sbxP}`,
      );
      // A label value never reaches the message.
      expect(err.message).not.toContain('p1');
      expect(await d.credentials.get('github:1234', 'b')).toBeNull();
    });

    it('stores the same pair when that sandbox is terminated', async () => {
      const d = egressDeps();
      await d.sandboxes!.create(rec(sbxP, { project: 'p1', role: 'w' }), LIMITS, NOW_S);
      await d.sandboxes!.markDeleted(sbxP, NOW_S, 1000);
      await put(d, 'a', { ...GH, scope: [{ project: 'p1' }] });
      expect((await put(d, 'b', { ...GH, scope: [{ role: 'w' }] })).status).toBe(204);
    });

    it('keeps the stored scope on a rotation without a scope key; scope: null clears it', async () => {
      const d = egressDeps();
      await put(d, 'gh', { scope: [{ project: 'p1' }] });
      await put(d, 'gh', { secret: { token: 'rotated' } }); // notsecret
      expect(await scopeOf(d, 'gh')).toEqual([{ project: 'p1' }]);
      expect((await d.credentials.get('github:1234', 'gh'))!.secret.token).toBe('rotated'); // notsecret
      await put(d, 'gh', { scope: null });
      expect(await scopeOf(d, 'gh')).toBeNull();
    });

    it('checks a keep-mode rotation against the stored scope', async () => {
      // `a` scoped to p1 and `b` unscoped share github.com; rotating `a` without a scope key is a
      // scoped write (its stored scope), which an unscoped holder does not clash with.
      const d = egressDeps();
      await put(d, 'a', { ...GH, scope: [{ project: 'p1' }] });
      await put(d, 'b', GH);
      expect((await put(d, 'a', GH)).status).toBe(204);
      expect(await scopeOf(d, 'a')).toEqual([{ project: 'p1' }]);
    });

    it('PATCH grants, revokes to [] and clears back to null, answering the listed descriptor', async () => {
      const d = egressDeps();
      await put(d, 'gh');
      const granted = await patch(d, 'gh', { scope: [{ project: 'p1' }], expect: null });
      expect(granted.status).toBe(200);
      expect(granted.body).toEqual((await listed(d)).find((c) => c.name === 'gh'));
      expect(granted.body).toMatchObject({ name: 'gh', scope: [{ project: 'p1' }] });
      const revoked = await patch(d, 'gh', { scope: [], expect: [{ project: 'p1' }] });
      expect((revoked.body as { scope: unknown }).scope).toEqual([]);
      expect(await scopeOf(d, 'gh')).toEqual([]);
      const cleared = await patch(d, 'gh', { scope: null, expect: [] });
      expect((cleared.body as { scope: unknown }).scope).toBeNull();
      expect(await scopeOf(d, 'gh')).toBeNull();
    });

    it('PATCH compares expect in canonical form', async () => {
      const d = egressDeps();
      await put(d, 'gh', { scope: [{ a: '1', b: '2' }] });
      const res = await patch(d, 'gh', { scope: [], expect: [{ b: '2', a: '1' }] });
      expect(res.status).toBe(200);
    });

    it('PATCH refuses a stale expect with scope_changed (409) and writes nothing', async () => {
      const d = egressDeps();
      await put(d, 'gh', { scope: [{ project: 'p1' }] });
      const err = await failure(() => patch(d, 'gh', { scope: [], expect: null }));
      expect(err.code).toBe('scope_changed');
      expect(statusFor(err.code)).toBe(409);
      expect(await scopeOf(d, 'gh')).toEqual([{ project: 'p1' }]);
    });

    it('PATCH on a missing credential is credential_not_found (404)', async () => {
      const err = await failure(() => patch(egressDeps(), 'nope', { scope: null, expect: null }));
      expect(err.code).toBe('credential_not_found');
      expect(statusFor(err.code)).toBe(404);
    });

    it('PATCH needs both keys', async () => {
      const d = egressDeps();
      await put(d, 'gh');
      expect(await codeOf(() => patch(d, 'gh', { scope: [{ project: 'p1' }] }))).toBe(
        'invalid_request',
      );
      expect(await codeOf(() => patch(d, 'gh', { expect: null }))).toBe('invalid_request');
      expect(await scopeOf(d, 'gh')).toBeNull();
    });

    it('PATCH runs the conflict check against the new scope', async () => {
      const d = egressDeps();
      await put(d, 'a', { ...GH, scope: [{ project: 'p1' }] });
      await put(d, 'b', { ...GH, scope: [] });
      const err = await failure(() => patch(d, 'b', { scope: [{ project: 'p1' }], expect: [] }));
      expect(err.code).toBe('destination_conflict');
      expect(await scopeOf(d, 'b')).toEqual([]);
    });

    it('PATCH refuses an unenrolled subject', async () => {
      expect(
        await codeOf(() =>
          HANDLERS.updateCredentialScope!(
            ctx({
              principal: outsider,
              params: { name: 'gh' },
              body: { scope: null, expect: null },
            }),
            egressDeps(),
          ),
        ),
      ).toBe('not_enrolled');
    });

    it('audits the PATCH as credential_scope_written with the canonical scope, no secret', async () => {
      const d = egressDeps();
      await put(d, 'gh');
      await patch(d, 'gh', { scope: [{ project: 'p1' }], expect: null });
      const line = d.logLines.find((l) => l.decision === 'credential_scope_written');
      expect(line).toMatchObject({
        event: 'audit',
        subject: 'github:1234',
        credential: 'gh',
        scope: 'project=p1',
      });
      expect(JSON.stringify(d.logLines)).not.toContain('ghp-fake'); // notsecret
    });

    it('refuses a non-null scope on the harness profile, on PUT and PATCH; scope: null stores', async () => {
      const d = makeDeps();
      for (const scope of [[{ project: 'p1' }], []]) {
        const err = await failure(() => put(d, 'gh', { scope }));
        expect(err.code).toBe('invalid_request');
        expect(err.message).toBe(
          'credential scopes apply only on a control plane that serves sandboxes',
        );
      }
      expect(await d.credentials.get('github:1234', 'gh')).toBeNull();
      expect((await put(d, 'gh', { scope: null })).status).toBe(204);
      const err = await failure(() => patch(d, 'gh', { scope: [{ project: 'p1' }], expect: null }));
      expect(err.message).toBe(
        'credential scopes apply only on a control plane that serves sandboxes',
      );
    });

    it('PATCH on the harness profile is invalid_request, never credential_not_found, even for scope: null', async () => {
      const d = makeDeps();
      await put(d, 'gh', { scope: null });
      for (const name of ['gh', 'nope']) {
        const err = await failure(() => patch(d, name, { scope: null, expect: null }));
        expect(err.code).toBe('invalid_request');
        expect(err.message).toBe(
          'credential scopes apply only on a control plane that serves sandboxes',
        );
      }
    });

    it('a PATCH that changes nothing still audits credential_scope_written', async () => {
      const d = egressDeps();
      await put(d, 'gh', { scope: [{ project: 'p1' }] });
      const res = await patch(d, 'gh', { scope: [{ project: 'p1' }], expect: [{ project: 'p1' }] });
      expect(res.status).toBe(200);
      expect(d.logLines.filter((l) => l.decision === 'credential_scope_written')).toHaveLength(1);
    });

    it('refuses a scope on a non-egress consumer on combined', async () => {
      const d = egressDeps();
      d.config.routeProfile = 'combined';
      const err = await failure(() =>
        put(d, 'inf', {
          consumer: 'inference',
          endpoint: 'https://litellm.internal/v1',
          scope: [{ project: 'p1' }],
        }),
      );
      expect(err.code).toBe('invalid_request');
      expect(err.message).toBe('a scope is only valid for consumer: sandbox-egress');
      expect(await d.credentials.get('github:1234', 'inf')).toBeNull();
      await put(d, 'inf', { consumer: 'inference', endpoint: 'https://litellm.internal/v1' });
      const patched = await failure(() =>
        patch(d, 'inf', { scope: [{ project: 'p1' }], expect: null }),
      );
      expect(patched.code).toBe('invalid_request');
      expect(patched.message).toBe('a scope is only valid for consumer: sandbox-egress');
    });
  });
});
