import { describe, expect, it } from 'vitest';
import { ROUTES, matchRoute, bodyLimitFor, DEFAULT_MAX_BODY_BYTES } from '../src/routes.js';

describe('the route table', () => {
  it('declares every slice-1 route from spec §4.2', () => {
    const declared = ROUTES.map((r) => `${r.method} ${r.path}`).sort();
    expect(declared).toEqual(
      [
        'POST /v1/auth/device',
        'POST /v1/auth/device/token',
        'POST /v1/auth/test-token',
        'GET /v1/auth/oidc/callback',
        'POST /v1/auth/oidc/callback',
        'POST /v1/auth/token',
        'POST /v1/auth/revoke',
        'POST /v1/auth/revoke-all',
        'GET /v1/me',
        'GET /v1/models',
        'POST /v1/sessions',
        'GET /v1/sessions',
        'GET /v1/sessions/{id}',
        'DELETE /v1/sessions/{id}',
        'PATCH /v1/sessions/{id}',
        'GET /v1/sessions/{id}/resources',
        'GET /v1/sessions/{id}/models',
        'POST /v1/sessions/{id}/token',
        // The async turn routes (async fan-out spec §4.1, §4.4, §4.5).
        'POST /v1/sessions/{id}/turns',
        'GET /v1/sessions/{id}/turns/{turnId}',
        'GET /v1/sessions/{id}/turns/{turnId}/artifacts/{kind}',
        'DELETE /v1/sessions/{id}/turns/{turnId}',
        // #393: resolving a human gate, which resumes the paused turn as a new one.
        'POST /v1/sessions/{id}/decision',
        // #392: the owner-scoped event stream over the same transitions.
        'GET /v1/events',
        // #394: the caller's own owner-notification config.
        'GET /v1/notifications',
        'PUT /v1/notifications',
        'DELETE /v1/notifications',
        'GET /v1/credentials',
        'PUT /v1/credentials/{name}',
        'PATCH /v1/credentials/{name}',
        'DELETE /v1/credentials/{name}',
        'POST /v1/config-bundles',
        'GET /v1/config-bundles',
        'DELETE /v1/config-bundles/{digest}',
        'POST /internal/credentials',
        // The dequeue-time credential exchange (async fan-out spec §5.4).
        'POST /internal/turn-credentials',
        // MI1 §6.2's grant lifecycle. Unmounted unless MOCA_GRANT_SIGNING_KEY is set, so these two
        // are declared here but 404 on a deployment with no grant ring.
        'POST /internal/turn-grants',
        'POST /internal/grants/refresh',
        // #779: what this URL is, for a browser or a curl, instead of a 404.
        'GET /',
        'GET /healthz',
        'GET /readyz',
        // §7's async_quota_refusals: the control plane's own /metrics (async fan-out spec §7).
        'GET /metrics',
        'GET /v1/discovery',
        'POST /v1/egress/credential',
        // SBX0 §5.1: the sandbox profile's own.
        'GET /v1/templates',
        'GET /v1/templates/{id}',
        'GET /v1/templates/{id}/builds',
        'GET /v1/templates/{id}/builds/{build}',
        'GET /v1/templates/{id}/tags',
        'POST /v1/templates',
        'POST /v1/templates/{id}/builds',
        'POST /v1/templates/{id}/builds/{build}/cancel',
        'POST /v1/templates/{id}/tags',
        'DELETE /v1/templates/{id}/tags/{tag}',
        'PATCH /v1/templates/{id}',
        'PUT /v1/templates/{id}/owner',
        'POST /v1/templates/{id}/retire',
        'DELETE /v1/templates/{id}/builds/{build}',
        'DELETE /v1/templates/{id}/builds/{build}/copies/{host}/failure',
        'POST /v1/templates/{id}/builds/{build}/reject',
        'POST /v1/templates/{id}/activate',
        'POST /v1/templates/{id}/deactivate',
        'POST /v1/templates/{id}/promote',
        'GET /v1/template-owners',
        'POST /v1/templates/{id}/demote',
        'GET /v1/policy',
        'GET /v1/admin/settings',
        // The operator view (host failover plan 4c D10).
        'GET /v1/admin/failover',
        // One build's move (host failover plan 5 D7).
        'PUT /v1/admin/builds/{build}/move',
        'DELETE /v1/admin/builds/{build}/move',
        // A declared worker's migration (host failover plan 5 D8).
        'POST /v1/admin/migrations',
        'GET /v1/admin/migrations',
        'POST /v1/admin/migrations/{worker}/undo',
        'POST /v1/admin/migrations/{worker}/abandon',
        'POST /v1/admin/migrations/{worker}/cancel',
        'PUT /v1/policy',
        'POST /v1/policy/dry-run',
        'GET /v1/quota',
        'GET /v1/me/settings',
        'PUT /v1/quota/{subject}',
        'POST /v1/hosts/{host}/inventory',
        'POST /v1/hosts/{host}/builds/claim',
        'GET /v1/hosts/{host}/blobs/{digest}',
        'POST /v1/hosts/{host}/builds/{build}/log',
        'POST /v1/hosts/{host}/builds/{build}/report',
        'GET /v1/hosts/{host}/wanted',
        'POST /v1/hosts/{host}/workers/report',
        'POST /v1/hosts/{host}/workers/{worker}/token',
        'POST /v1/hosts/{host}/distribution',
        'GET /v1/subjects',
        'PUT /v1/subjects/{subject}',
        'DELETE /v1/subjects/{subject}',
        'PUT /v1/subjects/{subject}/roles/admin',
        'DELETE /v1/subjects/{subject}/roles/admin',
        // Host limits the control plane may narrow (#1210).
        'GET /v1/hosts',
        'PUT /v1/hosts/{host}/limits',
        'DELETE /v1/hosts/{host}/limits',
        // The maintenance drain (host failover §6.5, plan 4c).
        'PUT /v1/hosts/{host}/drain',
        'DELETE /v1/hosts/{host}/drain',
        'POST /v1/hosts/{host}/egress',
        'POST /v1/sandboxes',
        'GET /v1/sandboxes',
        'GET /v1/sandboxes/{id}',
        'DELETE /v1/sandboxes/{id}',
        'POST /v1/sandboxes/{id}/token',
        'GET /v1/sandboxes/{id}/egress',
        // Lease-mode spec §8.1-§8.2.
        'PUT /v1/sandboxes/{id}/mode',
        'POST /v1/sandboxes/{id}/mode-token',
        'GET /v1/janitor/sandboxes',
      ].sort(),
    );
  });

  it('marks every {id}-taking session route as session-scoped', () => {
    // This is the structural half of §9.3 test 2: a sixth session endpoint added without the flag
    // fails here, and the runtime half (Task 13) then proves the flag actually gates assertOwner.
    const unflagged = ROUTES.filter(
      (r) => r.path.startsWith('/v1/sessions/{id}') && !r.sessionScoped,
    );
    expect(unflagged, 'a session-scoped route that bypasses assertOwner').toEqual([]);
  });

  it('requires no auth on the probes and the device flow, and exchange auth on the exchange', () => {
    const auth = (m: string, p: string) => ROUTES.find((r) => r.method === m && r.path === p)!.auth;
    expect(auth('GET', '/')).toBe('none');
    expect(auth('GET', '/healthz')).toBe('none');
    expect(auth('GET', '/readyz')).toBe('none');
    expect(auth('POST', '/v1/auth/device')).toBe('none');
    expect(auth('POST', '/v1/auth/device/token')).toBe('none');
    expect(auth('POST', '/v1/auth/token')).toBe('none');
    expect(auth('POST', '/v1/auth/revoke')).toBe('none');
    expect(auth('POST', '/v1/auth/revoke-all')).toBe('api');
    expect(auth('POST', '/internal/credentials')).toBe('exchange');
    expect(auth('POST', '/internal/turn-credentials')).toBe('exchange');
    // The grant lifecycle rides the same bearer because it is the same control-plane-to-worker hop
    // (MI1 §6.2); what makes it safer than the exchanges is that a grant is a capability spent at an
    // enforcement point, not a secret.
    expect(auth('POST', '/internal/turn-grants')).toBe('exchange');
    expect(auth('POST', '/internal/grants/refresh')).toBe('exchange');
    // These internal routes, and ONLY these, take the shared bearer. The list is pinned rather
    // than counted: a route that quietly joined this auth kind would be reachable by anything
    // in the harness pod, which is the one property the exchange bearer cannot defend on its own.
    expect(
      ROUTES.filter((r) => r.auth === 'exchange')
        .map((r) => r.operationId)
        .sort(),
    ).toEqual([
      'exchangeCredential',
      'exchangeTurnCredential',
      'issueTurnGrants',
      'refreshTurnGrants',
    ]);
    // A client reads it before it has logged in; it carries no per-subject data.
    expect(auth('GET', '/v1/discovery')).toBe('none');
    // The host janitor's read takes its own bearer and never a user's token (SBX0 §8.3).
    expect(auth('GET', '/v1/janitor/sandboxes')).toBe('janitor');
    expect(ROUTES.filter((r) => r.auth === 'janitor').map((r) => r.operationId)).toEqual([
      'janitorSandboxes',
    ]);
  });

  it('requires an api-scoped token on every other /v1 route', () => {
    // A session token must not be able to rewrite credentials or create a second session, so
    // nothing under /v1 accepts scope `turn:write` (plan gap #7).
    // The named exceptions: discovery (public config, read before login, GET-only), and the host
    // janitor's read, which takes the janitor's bearer instead (SBX0 §8.3), and moca-egress's lookup,
    // which takes its host's egress token (SBX0.2b §4.2), and the members routes, which take an
    // admin's api token or the installer's static bearer (SH_INSTALLER_TOKEN), and the operator
    // routes, which take the same two (#1295).
    const EXEMPT = new Map([
      ['GET /v1/discovery', 'none'],
      ['GET /v1/janitor/sandboxes', 'janitor'],
      ['POST /v1/egress/credential', 'egress'],
      ['GET /v1/subjects', 'admin'],
      ['PUT /v1/subjects/{subject}', 'admin'],
      ['DELETE /v1/subjects/{subject}', 'admin'],
      ['PUT /v1/subjects/{subject}/roles/admin', 'admin'],
      ['DELETE /v1/subjects/{subject}/roles/admin', 'admin'],
      ['GET /v1/policy', 'admin'],
      ['PUT /v1/policy', 'admin'],
      ['POST /v1/policy/dry-run', 'admin'],
      ['GET /v1/quota', 'admin'],
      ['PUT /v1/quota/{subject}', 'admin'],
      // Host limits (#1210): operator-owned site state, under the policy's widen/narrow rule.
      ['GET /v1/hosts', 'admin'],
      ['PUT /v1/hosts/{host}/limits', 'admin'],
      ['DELETE /v1/hosts/{host}/limits', 'admin'],
      ['PUT /v1/hosts/{host}/drain', 'admin'],
      ['DELETE /v1/hosts/{host}/drain', 'admin'],
      // The operator view (plan 4c D10): read while the identity provider is down, too.
      ['GET /v1/admin/failover', 'admin'],
      // One build's move (plan 5 D7): cancelled while the identity provider is down, too.
      ['PUT /v1/admin/builds/{build}/move', 'admin'],
      ['DELETE /v1/admin/builds/{build}/move', 'admin'],
      ['DELETE /v1/templates/{id}/builds/{build}/copies/{host}/failure', 'admin'],
      // A declared worker's migration (plan 5 D8): read and undone while the identity provider is
      // down, too.
      ['POST /v1/admin/migrations', 'admin'],
      ['GET /v1/admin/migrations', 'admin'],
      ['POST /v1/admin/migrations/{worker}/undo', 'admin'],
      ['POST /v1/admin/migrations/{worker}/cancel', 'admin'],
      ['POST /v1/admin/migrations/{worker}/abandon', 'admin'],
    ]);
    const wrong = ROUTES.filter(
      (r) =>
        r.path.startsWith('/v1/') &&
        !r.path.startsWith('/v1/auth/') &&
        // A template host agent's routes take its host token (template lifecycle spec §6.1).
        !(r.path.startsWith('/v1/hosts/{host}/') && r.auth === 'host') &&
        r.auth !== (EXEMPT.get(`${r.method} ${r.path}`) ?? 'api'),
    );
    expect(wrong.map((r) => r.path)).toEqual([]);
  });

  it("gives the policy write's dry run the write's own auth flavor and profiles (#1206, #1295)", () => {
    // The dry run makes PUT /v1/policy's checks for whoever may make the PUT, so the two must not
    // drift: a flavor change on one is a change on both.
    const put = ROUTES.find((r) => r.method === 'PUT' && r.path === '/v1/policy')!;
    const dry = ROUTES.find((r) => r.method === 'POST' && r.path === '/v1/policy/dry-run')!;
    expect(dry.auth).toBe(put.auth);
    expect(dry.profiles).toEqual(put.profiles);
    expect(dry.sessionScoped).toBe(put.sessionScoped);
  });

  it("gives the drain routes the host limits' auth flavor and profiles (plan 4c D1)", () => {
    // Both are operator-owned host settings under the same narrow/lift rule: the installer bearer
    // (a settings admin) may undrain while the identity provider is down, as it may lift a limit.
    for (const method of ['PUT', 'DELETE'] as const) {
      const limits = ROUTES.find(
        (r) => r.method === method && r.path === '/v1/hosts/{host}/limits',
      )!;
      const drain = ROUTES.find((r) => r.method === method && r.path === '/v1/hosts/{host}/drain')!;
      expect(drain.auth).toBe(limits.auth);
      expect(drain.profiles).toEqual(limits.profiles);
      expect(drain.sessionScoped).toBe(limits.sessionScoped);
    }
  });

  it('gates ?owner= and ?all= on an admin role, on the two list routes only', () => {
    const list = ROUTES.find((r) => r.method === 'GET' && r.path === '/v1/sessions')!;
    expect(list.adminOnlyQuery).toBe('owner');
    const sandboxes = ROUTES.find((r) => r.operationId === 'listSandboxes')!;
    expect(sandboxes.adminOnlyQuery).toBe('all');
    expect(ROUTES.filter((r) => r.adminOnlyQuery).length).toBe(2);
  });
});

describe('matchRoute', () => {
  it('extracts a path parameter', () => {
    const m = matchRoute('GET', '/v1/sessions/019ed8eb-4757');
    expect(m?.route.path).toBe('/v1/sessions/{id}');
    expect(m?.params).toEqual({ id: '019ed8eb-4757' });
  });

  it('ignores the query string when matching', () => {
    const m = matchRoute('GET', '/v1/sessions?limit=10&cursor=5');
    expect(m?.route.path).toBe('/v1/sessions');
    expect(m?.params).toEqual({});
  });

  it('url-decodes a parameter', () => {
    const m = matchRoute('PUT', '/v1/credentials/github%2Dwork');
    expect(m?.params).toEqual({ name: 'github-work' });
  });

  it('does not let a parameter swallow a path segment', () => {
    // Without an anchored per-segment pattern, `/v1/sessions/{id}` would match
    // `/v1/sessions/a/resources` with id="a/resources" and route it to the wrong handler.
    expect(matchRoute('GET', '/v1/sessions/a/resources')?.route.path).toBe(
      '/v1/sessions/{id}/resources',
    );
    expect(matchRoute('GET', '/v1/sessions/a/b/c')).toBeNull();
  });

  it('routes GET /v1/template-owners to its own route, and leaves owners a template id', () => {
    // Self-serve templates §13: outside /v1/templates/, so no template id is reserved.
    const m = matchRoute('GET', '/v1/template-owners');
    expect(m?.route.operationId).toBe('listTemplateOwners');
    expect(m?.route.path).toBe('/v1/template-owners');
    const t = matchRoute('GET', '/v1/templates/owners');
    expect(t?.route.path).toBe('/v1/templates/{id}');
    expect(t?.params).toEqual({ id: 'owners' });
  });

  it('distinguishes methods on one path', () => {
    expect(matchRoute('DELETE', '/v1/sessions/x')?.route.method).toBe('DELETE');
    expect(matchRoute('PATCH', '/v1/sessions/x')?.route.method).toBe('PATCH');
    expect(matchRoute('PUT', '/v1/sessions/x')).toBeNull();
  });

  it('returns null for an unknown path', () => {
    expect(matchRoute('GET', '/v1/nope')).toBeNull();
    expect(matchRoute('GET', '/nope')).toBeNull();
    expect(matchRoute('POST', '/')).toBeNull();
  });
});

describe('bodyLimitFor', () => {
  it('keeps 64 KiB as the default', () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(64 * 1024);
    const putCredential = ROUTES.find((r) => r.operationId === 'putCredential')!;
    expect(bodyLimitFor(putCredential)).toBe(64 * 1024);
  });

  it('uses a route-declared limit', () => {
    expect(
      bodyLimitFor({
        method: 'POST',
        path: '/x',
        auth: 'api',
        sessionScoped: false,
        profiles: ['harness'],
        operationId: 'x',
        maxBodyBytes: 1234,
      }),
    ).toBe(1234);
  });
});
