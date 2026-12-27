import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ControlPlaneClient } from '../src/api/control-plane.js';
import { SandboxApiClient } from '../src/sbx/api.js';
import { KNOWN_FRAME_TYPES } from '../src/api/frames.js';
import { readSse, toFrame } from '../src/api/sse-parser.js';
import { json, scriptedFetch } from './helpers/fake-fetch.js';
import { streamOf } from './helpers/sse.js';
import { DRAIN_HOLD, STUCK } from '../src/sbx/unavailable.js';
import { COPY_REFUSED, MIGRATION_REFUSED, MOVE_REFUSED } from '../src/sbx/admin-migrate.js';

const root = new URL('../../../', import.meta.url);
const openapi = parse(readFileSync(new URL('docs/api/openapi.yaml', root), 'utf8')) as {
  paths: Record<string, Record<string, any>>;
  components: { schemas: Record<string, any> };
};

// Every control-plane call the client makes, with the response fields it reads and the request
// fields it sends. Adding a client call without a row here fails 'covers every call' below.
const USED: Array<{ method: string; path: string; reads?: string[]; sends?: string[] }> = [
  { method: 'get', path: '/healthz' },
  { method: 'get', path: '/readyz' },
  { method: 'get', path: '/v1/discovery', reads: ['harnessUrl', 'sandboxTiers', 'version'] },
  {
    method: 'post',
    path: '/v1/auth/device',
    reads: ['deviceCode', 'userCode', 'verificationUri', 'interval', 'expiresIn'],
  },
  {
    method: 'post',
    path: '/v1/auth/device/token',
    reads: ['token', 'subject', 'expiresAt', 'refreshToken', 'refreshExpiresAt'],
    sends: ['deviceCode', 'label'],
  },
  {
    method: 'post',
    path: '/v1/auth/test-token',
    reads: ['token', 'subject', 'expiresAt', 'refreshToken', 'refreshExpiresAt'],
    sends: ['index', 'secret', 'label'],
  },
  {
    method: 'post',
    path: '/v1/auth/token',
    reads: ['token', 'subject', 'expiresAt', 'refreshToken', 'refreshExpiresAt'],
    sends: ['grant_type', 'refresh_token'],
  },
  { method: 'post', path: '/v1/auth/revoke', sends: ['token'] },
  { method: 'post', path: '/v1/auth/revoke-all', reads: ['revoked'] },
  { method: 'get', path: '/v1/me', reads: ['subject', 'tenant', 'roles'] },
  { method: 'get', path: '/v1/sessions', reads: ['sessions', 'nextCursor'] },
  {
    method: 'post',
    path: '/v1/sessions',
    reads: ['sessionId', 'token', 'expiresAt', 'model', 'modelVerified'],
    sends: ['credentials', 'sandbox', 'configRef', 'model'],
  },
  { method: 'get', path: '/v1/sessions/{id}', reads: ['model'] },
  { method: 'delete', path: '/v1/sessions/{id}' },
  { method: 'post', path: '/v1/sessions/{id}/token', reads: ['token', 'expiresAt'] },
  { method: 'get', path: '/v1/credentials', reads: ['credentials'] },
  { method: 'put', path: '/v1/credentials/{name}' },
  {
    method: 'patch',
    path: '/v1/credentials/{name}',
    reads: ['scope'],
    sends: ['scope', 'expect'],
  },
  { method: 'delete', path: '/v1/credentials/{name}' },
  {
    method: 'post',
    path: '/v1/config-bundles',
    reads: ['digest', 'uploaded'],
    sends: ['digest', 'tar'],
  },
  { method: 'get', path: '/v1/config-bundles', reads: ['bundles'] },
  { method: 'delete', path: '/v1/config-bundles/{digest}' },
  { method: 'get', path: '/v1/models', reads: ['credential', 'models'] },
  { method: 'get', path: '/v1/sessions/{id}/models', reads: ['credential', 'models'] },
  {
    method: 'patch',
    path: '/v1/sessions/{id}',
    reads: ['model', 'modelVerified'],
    sends: ['model'],
  },
  {
    method: 'post',
    path: '/v1/sessions/{id}/turns',
    reads: ['sessionId', 'turnId'],
    sends: ['async', 'prompt', 'idempotencyKey', 'caps'],
  },
  {
    method: 'get',
    path: '/v1/sessions/{id}/turns/{turnId}',
    reads: ['turnId', 'state', 'attempts', 'result'],
  },
  { method: 'delete', path: '/v1/sessions/{id}/turns/{turnId}' },
  {
    method: 'post',
    path: '/v1/sessions/{id}/decision',
    reads: ['sessionId', 'turnId'],
    sends: ['gateId', 'action', 'feedback'],
  },
  // No `reads`: the body is the artifact's own bytes, not JSON.
  { method: 'get', path: '/v1/sessions/{id}/turns/{turnId}/artifacts/{kind}' },
  // Nor here: the body is an SSE stream, and the frame's own shape is `TurnEvent` (#392), which
  // the control plane's own openapi-contract test pins field by field.
  { method: 'get', path: '/v1/events' },
];

// The same for `mocactl sbx`'s SandboxApiClient (SBX0 §5.1), beyond the calls it inherits.
const SBX_USED: Array<{ method: string; path: string; reads?: string[]; sends?: string[] }> = [
  { method: 'get', path: '/v1/discovery', reads: ['profile'] },
  { method: 'get', path: '/v1/templates', reads: ['templates'] },
  {
    method: 'post',
    path: '/v1/sandboxes',
    // `create --seed` reads the build it was served (template lifecycle spec §9).
    reads: [
      'id',
      'template',
      'expiresAt',
      'buildId',
      'mode',
      'idleTimeoutS',
      'modeEpoch',
      'idleLifetimeS',
    ],
    sends: ['template', 'name', 'labels', 'mode', 'idleTimeoutS', 'idleLifetimeS'],
  },
  { method: 'get', path: '/v1/sandboxes', reads: ['sandboxes'] },
  {
    method: 'get',
    path: '/v1/sandboxes/{id}',
    reads: ['id', 'state', 'reason', 'expiresAt', 'idleLifetimeS'],
  },
  { method: 'delete', path: '/v1/sandboxes/{id}', reads: ['id', 'state', 'reason'] },
  {
    method: 'post',
    path: '/v1/sandboxes/{id}/token',
    reads: ['token', 'expiresAt', 'execEndpoint', 'wrk', 'wsk', 'execCa', 'sandboxExpiresAt'],
    sends: ['activity'],
  },
  // `mocactl sbx egress`; its --ndjson reads the same route's NDJSON body.
  { method: 'get', path: '/v1/sandboxes/{id}/egress', reads: ['events', 'next', 'summary'] },
  // Lease mode (lease-mode spec §8.1, §8.2): `create --mode`, and the set-mode token it sends.
  {
    method: 'put',
    path: '/v1/sandboxes/{id}/mode',
    reads: ['sandbox', 'setModeToken'],
    sends: ['mode', 'idleTimeoutS'],
  },
  {
    method: 'post',
    path: '/v1/sandboxes/{id}/mode-token',
    reads: ['setModeToken'],
    sends: ['activity'],
  },
  // `sbx templates show` and `create --seed` (template lifecycle spec §4).
  {
    method: 'get',
    path: '/v1/templates/{id}',
    reads: ['id', 'owner', 'visibility', 'onboarding', 'readiness', 'tags', 'builds'],
  },
  {
    method: 'get',
    path: '/v1/templates/{id}/builds/{build}',
    reads: [
      'buildId',
      'handle',
      'status',
      'readiness',
      // `templates activate --wait` says the takeover while it waits (host failover §6.4, §6.5).
      'readinessReason',
      'takeoverAt',
      'takeoverStuck',
      'takeoverDraining',
      'capacity',
      'heldBy',
      'shared',
      'reason',
      'tags',
      'createdAt',
      'spec',
    ],
  },
  // `sbx templates retire` (template lifecycle spec §5.1).
  {
    method: 'post',
    path: '/v1/templates/{id}/retire',
    reads: ['templateId', 'subject', 'status', 'builds'],
    sends: ['reason'],
  },
  {
    method: 'delete',
    path: '/v1/templates/{id}/builds/{build}',
    reads: ['templateId', 'build', 'buildId', 'record', 'status'],
  },
  // `sbx templates tag`, `untag`, `edit` and `transfer` (template lifecycle spec §5.1-§5.2).
  {
    method: 'post',
    path: '/v1/templates/{id}/tags',
    reads: ['templateId', 'subject', 'buildId', 'tags'],
    sends: ['tags', 'build'],
  },
  {
    method: 'delete',
    path: '/v1/templates/{id}/tags/{tag}',
    reads: ['templateId', 'subject', 'tag', 'before', 'record'],
  },
  {
    method: 'patch',
    path: '/v1/templates/{id}',
    reads: ['templateId', 'visibility', 'description', 'changes'],
    sends: ['visibility', 'description'],
  },
  {
    method: 'put',
    path: '/v1/templates/{id}/owner',
    reads: ['templateId', 'owner', 'before', 'record'],
    sends: ['owner'],
  },
  // `sbx templates promote [--demote]` (self-serve templates §6.1).
  {
    method: 'post',
    path: '/v1/templates/{id}/promote',
    reads: ['templateId', 'systemWide', 'record'],
  },
  {
    method: 'post',
    path: '/v1/templates/{id}/demote',
    reads: ['templateId', 'systemWide', 'record'],
  },
  // `sbx templates owners [--enable]` (self-serve templates §8.2).
  { method: 'get', path: '/v1/template-owners', reads: ['owners'] },
  // `sbx templates activate` and `deactivate` (template lifecycle spec §6.3).
  {
    method: 'post',
    path: '/v1/templates/{id}/activate',
    reads: ['templateId', 'buildId', 'leaseUntil', 'host'],
    sends: ['build', 'leaseSeconds'],
  },
  {
    method: 'post',
    path: '/v1/templates/{id}/deactivate',
    reads: ['templateId', 'released'],
  },
  // The authoring commands: create, build, follow, cancel, quota, policy (template lifecycle spec §4, §8).
  {
    method: 'post',
    path: '/v1/templates',
    reads: ['templateId', 'buildId', 'build', 'status', 'reused', 'replicas'],
    sends: ['id', 'image', 'spec', 'profile', 'gateRecord', 'visibility', 'replicas'],
  },
  {
    method: 'post',
    path: '/v1/templates/{id}/builds',
    reads: ['templateId', 'buildId', 'build', 'status', 'reused', 'replicas'],
    sends: ['image', 'spec', 'profile', 'gateRecord', 'replicas'],
  },
  {
    method: 'post',
    path: '/v1/templates/{id}/builds/{build}/cancel',
    reads: ['templateId', 'build', 'status'],
  },
  {
    method: 'get',
    path: '/v1/quota',
    // `sbx quota` prints owned and the memory allowance's line (self-serve spec §5.2).
    reads: ['subject', 'templates', 'buildsQueued', 'active', 'owned', 'memory', 'sandboxes'],
  },
  // `sbx settings` (§6.2.1): the caller's own settings, each with its source and writer.
  { method: 'get', path: '/v1/me/settings', reads: ['subject', 'settings'] },
  // `sbx policy` prints each rule's line from `rules` (#1131), its own for an older control plane.
  { method: 'get', path: '/v1/policy', reads: ['policy', 'digest', 'record', 'rules'] },
  // `sbx templates quota` (template lifecycle spec §5.2): read the policy (above), then write it as
  // a compare-and-set (`?expect=`), refused 409 quota_changed if it changed in between.
  {
    method: 'put',
    path: '/v1/quota/{subject}',
    reads: ['target', 'quota', 'before', 'policy', 'record'],
  },
  // `sbx policy apply` (#1206): the whole policy, always as a compare-and-set (`?expect=`); the
  // answer's new digest and record, and the builds a trust removal made private.
  {
    method: 'put',
    path: '/v1/policy',
    reads: ['policy', 'digest', 'record', 'narrowed'],
    sends: ['schema', 'profiles', 'trustedGateRecords'],
  },
  // `sbx policy apply`'s preview (#1206): the write's dry run, the same body and `?expect=`; the
  // digest the write would store and the builds it would make private.
  {
    method: 'post',
    path: '/v1/policy/dry-run',
    reads: ['dryRun', 'digest', 'narrowed'],
    sends: ['schema', 'profiles', 'trustedGateRecords'],
  },
  // `sbx admin subjects`: the change routes answer a Subject plus its record (allOf).
  { method: 'get', path: '/v1/subjects', reads: ['subjects'] },
  { method: 'put', path: '/v1/subjects/{subject}', sends: ['enrolled'] },
  { method: 'delete', path: '/v1/subjects/{subject}' },
  { method: 'put', path: '/v1/subjects/{subject}/roles/admin', sends: ['until'] },
  { method: 'delete', path: '/v1/subjects/{subject}/roles/admin' },
  // `sbx admin settings`: the effective settings (admins).
  { method: 'get', path: '/v1/admin/settings', reads: ['schema', 'version', 'policy', 'settings'] },
  // `sbx admin failover` (host failover plan 4c D10): the operator view (admins).
  {
    method: 'get',
    path: '/v1/admin/failover',
    reads: [
      'replica',
      'failover',
      'workerTokens',
      'sweep',
      'fence',
      'hosts',
      'builds',
      'moves',
      'replicaSets',
      'migrations',
      'malformed',
    ],
  },
  // `sbx admin drain|undrain`: the host with its drain, and the record written.
  {
    method: 'put',
    path: '/v1/hosts/{host}/drain',
    reads: ['id', 'drain', 'record'],
    sends: ['graceSeconds', 'reason'],
  },
  { method: 'delete', path: '/v1/hosts/{host}/drain', reads: ['id', 'drain', 'record'] },
  // `sbx admin migrate|migrations` (host failover plan 5 D8, D10): a declared worker's migration.
  {
    method: 'post',
    path: '/v1/admin/migrations',
    reads: ['migration', 'record'],
    sends: ['worker', 'to', 'host', 'graceSeconds'],
  },
  { method: 'get', path: '/v1/admin/migrations', reads: ['migrations'] },
  { method: 'post', path: '/v1/admin/migrations/{worker}/undo', reads: ['migration', 'record'] },
  { method: 'post', path: '/v1/admin/migrations/{worker}/cancel', reads: ['migration'] },
  {
    method: 'post',
    path: '/v1/admin/migrations/{worker}/abandon',
    reads: ['migration', 'check', 'note'],
    sends: ['movedBack'],
  },
  // `sbx admin move` (plan 5 D7): one build's move, and its cancel.
  {
    method: 'put',
    path: '/v1/admin/builds/{build}/move',
    reads: ['move', 'record'],
    sends: ['to', 'graceSeconds'],
  },
  { method: 'delete', path: '/v1/admin/builds/{build}/move', reads: ['move', 'record'] },
  // `sbx admin clear-copy` (#1454): a host's sticky incompatible copy cleared.
  {
    method: 'delete',
    path: '/v1/templates/{id}/builds/{build}/copies/{host}/failure',
    reads: ['templateId', 'buildId', 'host', 'cleared', 'record'],
  },
];

// The fields of each Sandbox and template `mocactl sbx list` / `templates list` print.
const SBX_SANDBOX_READS = ['id', 'owner', 'name', 'template', 'state', 'reason', 'expiresAt'];
const SBX_TEMPLATE_READS = ['id', 'description', 'tools', 'readiness', 'tags'];

// Codes the client branches on (api/errors.ts, core/session-manager.ts, sbx/commands.ts).
const CODES_USED = [
  'template_retired',
  'token_required',
  'token_invalid',
  'token_expired',
  'session_not_found',
  'session_mismatch',
  'endpoint_unresolved',
  'authorization_pending',
  'device_code_expired',
  'identity_provider_misconfigured',
  'redis_unavailable',
  'credential_unavailable',
  'internal_error',
  'credential_required',
  'credential_ambiguous',
  'config_bundle_not_found',
  'forbidden',
  'model_unavailable',
  'model_catalog_unavailable',
  'not_enrolled',
  'sandbox_not_found',
  // `sbx templates show` reports it as itself (sbx/commands.ts OWN_404).
  'template_not_found',
  // The authoring commands (sbx/templates.ts): an id another's, a refusal's rule, a full queue.
  'template_exists',
  'policy_refused',
  'quota_exceeded',
  'async_quota_exhausted',
  'turn_not_cancellable',
  // `sbx templates quota`: the write's compare-and-set found the quota changed (sbx/commands.ts).
  'quota_changed',
];

function responseSchema(op: any): any {
  const ok = Object.entries(op.responses).find(([s]) => s.startsWith('2'));
  const schema = (ok?.[1] as any)?.content?.['application/json']?.schema;
  return resolveSchema(schema);
}

// `$ref` to a component, `allOf` and `oneOf`/`anyOf` all appear in 2xx schemas; flatten them to one
// properties map. For `oneOf`/`anyOf` that is the union of every branch's properties: the check is
// that each field the client reads exists somewhere in the response.
function resolveSchema(s: any): any {
  if (!s) return s;
  if (s.$ref) return resolveSchema(openapi.components.schemas[s.$ref.split('/').pop()]);
  const parts = s.allOf ?? s.oneOf ?? s.anyOf;
  if (parts) {
    return {
      properties: Object.assign({}, ...parts.map((p: any) => resolveSchema(p)?.properties)),
    };
  }
  return s;
}

describe('control-plane contract (docs/api/openapi.yaml)', () => {
  it.each(USED)(
    '$method $path exists with the fields the client relies on',
    ({ method, path, reads, sends }) => {
      const op = openapi.paths[path]?.[method];
      expect(op, `${method} ${path} missing from openapi.yaml`).toBeDefined();
      const schema = responseSchema(op);
      for (const f of reads ?? []) expect(Object.keys(schema?.properties ?? {})).toContain(f);
      // Resolved like the response: a body given as a `$ref` to a component (GateDecision) has no
      // `properties` of its own, and an unresolved one would pass this check vacuously.
      const req = resolveSchema(op.requestBody?.content?.['application/json']?.schema);
      for (const f of sends ?? []) expect(Object.keys(req?.properties ?? {})).toContain(f);
    },
  );

  it('every error code the client branches on is in the Error enum', () => {
    const codes = openapi.components.schemas.Error.properties.error.enum;
    for (const c of CODES_USED) expect(codes).toContain(c);
  });

  it('covers every call the client makes', async () => {
    const reply = () => json({ credentials: [], sessions: [], nextCursor: null });
    const { fetch, calls } = scriptedFetch(...Array.from({ length: 35 }, () => reply));
    const c = new ControlPlaneClient('http://cp', () => 't', fetch);
    const invokedMethods = new Set<string>();
    const handler: ProxyHandler<ControlPlaneClient> = {
      get(target, prop) {
        if (typeof prop === 'string') {
          const desc = Object.getOwnPropertyDescriptor(ControlPlaneClient.prototype, prop);
          if (
            desc &&
            typeof desc.value === 'function' &&
            !desc.value.toString().includes('private')
          ) {
            invokedMethods.add(prop);
          }
        }
        return (target as any)[prop];
      },
    };
    const cProxy = new Proxy(c, handler);
    await cProxy.healthz();
    await cProxy.readyz();
    await cProxy.discovery();
    await cProxy.startDeviceAuth();
    await cProxy.pollDeviceAuth('d');
    await cProxy.testUserToken(1, 'secret'); // notsecret
    await cProxy.refreshAuth('mrt_x');
    await cProxy.revokeAuth('mrt_x');
    await cProxy.revokeAllAuth();
    await cProxy.me();
    await cProxy.listSessions();
    await cProxy.createSession({});
    await cProxy.getSession('ID');
    await cProxy.deleteSession('ID');
    await cProxy.mintSessionToken('ID');
    await cProxy.listCredentials();
    await cProxy.putCredential('NAME', {
      kind: 'bearer',
      consumer: 'inference',
      destination: { hosts: [] },
      secret: {},
    });
    await cProxy.updateCredentialScope('NAME', { scope: null, expect: null });
    await cProxy.deleteCredential('NAME');
    await cProxy.putConfigBundle({ digest: 'sha256:x', tar: '' });
    await cProxy.listConfigBundles();
    await cProxy.deleteConfigBundle('DIGEST');
    await cProxy.listModels('cred');
    await cProxy.listSessionModels('ID');
    await cProxy.setSessionModel('ID', null);
    await cProxy.submitTurn('ID', { async: true, prompt: 'x' });
    await cProxy.getTurn('ID', 'TURN');
    await cProxy.getTurnArtifact('ID', 'TURN', 'patch');
    await cProxy.cancelTurn('ID', 'TURN');
    await cProxy.decideGate('ID', { gateId: 0, action: 'approve', feedback: 'go on' });
    // Drained, not just opened: the request is made on the first `next()`.
    for await (const _e of cProxy.streamEvents()) break;
    const seen = calls.map((k) => {
      const path = new URL(k.url).pathname
        .replace('/ID', '/{id}')
        .replace('/NAME', '/{name}')
        .replace('/DIGEST', '/{digest}')
        .replace('/TURN', '/{turnId}')
        .replace(/\/artifacts\/[^/]+$/, '/artifacts/{kind}');
      return `${k.method.toLowerCase()} ${path}`;
    });
    expect(new Set(seen)).toEqual(new Set(USED.map((u) => `${u.method} ${u.path}`)));

    // Assert that every public method on ControlPlaneClient is tested.
    // Adding a new public method must make this test fail until it is called and added to USED.
    const publicMethods = new Set(
      Object.getOwnPropertyNames(ControlPlaneClient.prototype)
        .filter((m) => m !== 'constructor')
        .filter((m) => {
          const desc = Object.getOwnPropertyDescriptor(ControlPlaneClient.prototype, m);
          return desc && typeof desc.value === 'function';
        })
        .filter(
          (m) =>
            !ControlPlaneClient.prototype[m as keyof ControlPlaneClient]
              .toString()
              .includes('private'),
        ),
    );
    expect(invokedMethods).toEqual(publicMethods);
  });
});

describe('sandbox-service contract (docs/api/openapi.yaml, SBX0 §5.1)', () => {
  it.each(SBX_USED)(
    '$method $path exists with the fields mocactl sbx relies on',
    ({ method, path, reads, sends }) => {
      const op = openapi.paths[path]?.[method];
      expect(op, `${method} ${path} missing from openapi.yaml`).toBeDefined();
      const schema = responseSchema(op);
      for (const f of reads ?? []) expect(Object.keys(schema?.properties ?? {})).toContain(f);
      // The create routes' body is a `$ref` (TemplateCreate): resolved as a response is.
      const req = resolveSchema(op.requestBody?.content?.['application/json']?.schema);
      for (const f of sends ?? []) expect(Object.keys(req?.properties ?? {})).toContain(f);
    },
  );

  it('the egress summary holds the fields sbx egress prints', () => {
    const s = resolveSchema(openapi.components.schemas.EgressSummary);
    for (const f of ['byHost', 'total', 'dropped', 'complete', 'sha256'])
      expect(Object.keys(s.properties)).toContain(f);
    const host = s.properties.byHost.additionalProperties;
    for (const f of ['count', 'decisions', 'bytesUp', 'bytesDown'])
      expect(Object.keys(host.properties)).toContain(f);
    const op = openapi.paths['/v1/sandboxes/{id}/egress'].get;
    expect(Object.keys(op.responses['200'].content)).toContain('application/x-ndjson');
  });

  it('the settings read holds the version sbx admin settings prints (#1345)', () => {
    const s = resolveSchema(openapi.components.schemas.EffectiveSettings);
    expect(Object.keys(s.properties)).toContain('version');
    expect(s.required).not.toContain('version');
  });

  it('a setting holds the fields sbx admin settings prints', () => {
    const s = resolveSchema(openapi.components.schemas.SettingEntry);
    for (const f of ['key', 'scope', 'value', 'set', 'source', 'writeRole', 'writer'])
      expect(Object.keys(s.properties)).toContain(f);
  });

  it('the runtime block holds the fields sbx admin settings prints (#1332)', () => {
    const settings = resolveSchema(openapi.components.schemas.EffectiveSettings);
    const r = resolveSchema(settings.properties.runtime);
    expect(Object.keys(r.properties)).toContain('readAt');
    for (const f of ['heapSizeLimit', 'usedHeapSize', 'totalHeapSize'])
      expect(Object.keys(r.properties.heap.properties)).toContain(f);
    for (const f of ['memoryMax', 'memoryCurrent'])
      expect(Object.keys(r.properties.cgroup.properties)).toContain(f);
  });

  it('the Sandbox items and templates hold the fields ls and templates print', () => {
    const sandbox = resolveSchema(openapi.components.schemas.Sandbox);
    for (const f of SBX_SANDBOX_READS) expect(Object.keys(sandbox.properties)).toContain(f);
    const list = responseSchema(openapi.paths['/v1/sandboxes'].get);
    expect(resolveSchema(list.properties.sandboxes.items)).toEqual(sandbox);
    const templates = responseSchema(openapi.paths['/v1/templates'].get);
    for (const f of SBX_TEMPLATE_READS) {
      expect(Object.keys(resolveSchema(templates.properties.templates.items).properties)).toContain(
        f,
      );
    }
  });

  it('the error body holds the fields a template refusal is read by', () => {
    const e = resolveSchema(openapi.components.schemas.Error);
    for (const f of ['rule', 'quota']) expect(Object.keys(e.properties)).toContain(f);
  });

  it("host_unavailable's body holds what the waits say, and every stuck reason has words", () => {
    const e = resolveSchema(openapi.components.schemas.Error);
    for (const f of ['until', 'stuck', 'draining', 'migrating'])
      expect(Object.keys(e.properties)).toContain(f);
    for (const k of e.properties.stuck.enum as string[]) expect(STUCK[k], k).toBeDefined();
    const b = resolveSchema(openapi.components.schemas.TemplateBuild);
    for (const k of b.properties.takeoverStuck.enum as string[]) expect(STUCK[k], k).toBeDefined();
  });

  it("every drain hold a release_refused names has words (the operator view's why)", () => {
    const refused = openapi.paths['/v1/hosts/{host}/workers/report'].post.responses['409'].content[
      'application/json'
    ].schema.allOf[1].properties.reason.enum as string[];
    // The refusals that are not holds: the release itself was not the one to make.
    const notHolds = ['not_draining', 'host_silent', 'live', 'stale', 'missing'];
    for (const k of refused.filter((r) => !notHolds.includes(r)))
      expect(DRAIN_HOLD[k], k).toBeDefined();
  });

  // Plan 5: each refusal of a migration, a move and a copy clear has words in mocactl.
  it('every migration_refused reason has words', () => {
    const reasons = openapi.components.schemas.MigrationRefusal.enum as string[];
    expect(reasons.length).toBeGreaterThan(10);
    for (const k of reasons) expect(MIGRATION_REFUSED[k], k).toBeDefined();
  });

  it('every move_refused reason the move route names has words', () => {
    // The route lists its reasons in prose (no enum): every backticked word but the code itself.
    const text = openapi.paths['/v1/admin/builds/{build}/move'].put.responses['409']
      .description as string;
    const reasons = [...text.matchAll(/`([a-z_]+)`/g)]
      .map((m) => m[1]!)
      .filter((r) => !['move_refused', 'reason', 'to'].includes(r));
    expect(reasons).toEqual(
      expect.arrayContaining(['to_conflict', 'migration_open', 'no_common_target']),
    );
    for (const k of reasons) expect(MOVE_REFUSED[k], k).toBeDefined();
  });

  it('the nested fields the plan 5 commands read are in their schemas', () => {
    const props = (name: string) =>
      Object.keys(resolveSchema(openapi.components.schemas[name]).properties);
    expect(props('Migration')).toEqual(
      expect.arrayContaining([
        'worker',
        'host',
        'from',
        'to',
        'graceSeconds',
        'since',
        'state',
        'keys',
        'reason',
        'drainedAt',
        'attempt',
        'undoEnded',
        'movedBack',
        'abandoned',
      ]),
    );
    const mig = resolveSchema(openapi.components.schemas.Migration);
    expect(Object.keys(mig.properties.to.properties)).toEqual(
      expect.arrayContaining(['template', 'buildId', 'worker']),
    );
    expect(Object.keys(mig.properties.from.properties)).toEqual(
      expect.arrayContaining(['template', 'buildId']),
    );
    expect(props('FailoverMigration')).toEqual(
      expect.arrayContaining([
        'worker',
        'host',
        'to',
        'state',
        'attempt',
        'ageS',
        'until',
        'overdue',
        'keyCount',
        'reason',
        'undoEnded',
      ]),
    );
    const set = resolveSchema(openapi.components.schemas.ReplicaSet);
    expect(Object.keys(set.properties)).toEqual(
      expect.arrayContaining(['template', 'members', 'coLocated']),
    );
    expect(Object.keys(set.properties.members.items.properties)).toEqual(
      expect.arrayContaining(['buildId', 'replica', 'owner']),
    );
    expect(props('FailoverMove')).toEqual(
      expect.arrayContaining([
        'buildId',
        'template',
        'host',
        'epoch',
        'asked',
        'by',
        'since',
        'state',
        'to',
        'hold',
        'holdDetail',
      ]),
    );
    expect(props('BuildMove')).toEqual(
      expect.arrayContaining(['to', 'host', 'epoch', 'by', 'graceSeconds']),
    );
    expect(props('TemplateBuild')).toContain('replica');
    const queued = resolveSchema(openapi.components.schemas.TemplateQueued);
    expect(Object.keys(queued.properties.replicas.items.properties)).toEqual(
      expect.arrayContaining(['replica', 'handle', 'buildId', 'status', 'reused']),
    );
  });

  it('every copy_refused reason has words', () => {
    for (const k of openapi.components.schemas.CopyRefusal.enum as string[])
      expect(COPY_REFUSED[k], k).toBeDefined();
  });

  it('the policy holds the fields sbx policy prints and the dry run reads', () => {
    const p = resolveSchema(openapi.components.schemas.Policy);
    for (const f of [
      'profiles',
      'defaultProfile',
      'allowedRegistries',
      'allowedRepositories',
      'trustedGateRecords',
      'quota',
      // `sbx policy` prints `maintenance ON` while it is set, so a create's 503 has a name (#1066).
      'maintenance',
    ])
      expect(Object.keys(p.properties)).toContain(f);
    const profile = p.properties.profiles.additionalProperties;
    for (const f of ['requires', 'envelope', 'selfAttest', 'selfAttestEgress'])
      expect(Object.keys(profile.properties)).toContain(f);
    const env = profile.properties.envelope;
    for (const f of ['maxGuestMb', 'maxVcpus', 'maxWorkspaceMb', 'exact'])
      expect(Object.keys(env.properties)).toContain(f);
  });

  it("the policy read's rules hold the summary sbx policy prints (#1131)", () => {
    const v = resolveSchema(openapi.components.schemas.PolicyView);
    const rule = resolveSchema(v.properties.rules.additionalProperties);
    expect(Object.keys(rule.properties)).toContain('summary');
    expect(rule.required).toContain('summary');
  });

  it('covers every call SandboxApiClient adds', async () => {
    const reply = () => json({ templates: [], sandboxes: [], sandbox: {} });
    const { fetch, calls } = scriptedFetch(...Array.from({ length: 60 }, () => reply));
    const c = new SandboxApiClient('http://cp', () => 't', fetch);
    await c.sandboxDiscovery();
    await c.listTemplates();
    await c.listHosts();
    await c.createSandbox({ template: 'node22' });
    await c.listSandboxes();
    await c.getSandbox('ID');
    await c.deleteSandbox('ID');
    await c.mintSandboxToken('ID');
    await c.sandboxEgress('ID');
    await c.sandboxEgressNdjson('ID');
    await c.setSandboxMode('ID', { mode: 'lease' });
    await c.mintSandboxModeToken('ID');
    await c.getTemplate('TID');
    await c.getTemplateBuild('TID', 'BID');
    await c.moveTemplateTags('TID', ['default'], 'BID');
    await c.removeTemplateTag('TID', 'TAG');
    await c.updateTemplate('TID', { visibility: 'private' });
    await c.transferTemplateOwner('TID', 'github:1');
    await c.promoteTemplate('TID');
    await c.demoteTemplate('TID');
    await c.listTemplateOwners();
    await c.activateTemplate('TID', {});
    await c.deactivateTemplate('TID');
    await c.retireTemplate('TID');
    await c.retireTemplate('TID', { build: 'BID' });
    await c.createTemplate({ id: 'x', image: 'i', spec: {} });
    await c.createTemplateBuild('TID', { image: 'i', spec: {} });
    await c.cancelTemplateBuild('TID', 'BID');
    await c.getQuota();
    await c.getMySettings();
    await c.getPolicy();
    await c.putQuota('SUBJ', null);
    await c.putPolicy(
      {
        schema: 'moca-template-policy/1',
        profiles: {},
        defaultProfile: 'base',
        allowedRegistries: [],
        trustedGateRecords: [],
        quota: { templates: 1, buildsQueued: 1, active: 1 },
      },
      `sha256:${'d'.repeat(64)}`,
    );
    await c.dryRunPolicy(
      {
        schema: 'moca-template-policy/1',
        profiles: {},
        defaultProfile: 'base',
        allowedRegistries: [],
        trustedGateRecords: [],
        quota: { templates: 1, buildsQueued: 1, active: 1 },
      },
      `sha256:${'d'.repeat(64)}`,
    );
    await c.listSubjects();
    await c.enrollSubject('SUBJ');
    await c.unenrollSubject('SUBJ');
    await c.grantAdmin('SUBJ', 1);
    await c.revokeAdmin('SUBJ');
    await c.getAdminSettings();
    await c.getFailoverView('HOST');
    await c.putHostDrain('HOST', { graceSeconds: 1 });
    await c.deleteHostDrain('HOST');
    await c.startMigration({ worker: 'WRK', graceSeconds: 1 });
    await c.listMigrations();
    await c.undoMigration('WRK');
    await c.cancelMigration('WRK');
    await c.abandonMigration('WRK', { movedBack: ['k'] });
    await c.putBuildMove('BID', { to: 'h1' });
    await c.deleteBuildMove('BID');
    await c.clearCopyFailure('TID', 'BID', 'HOST');
    const seen = calls.map(
      (k) =>
        `${k.method.toLowerCase()} ${new URL(k.url).pathname
          .replace('/ID', '/{id}')
          .replace('/TID', '/{id}')
          .replace('/BID', '/{build}')
          .replace('/TAG', '/{tag}')
          .replace('/SUBJ', '/{subject}')
          .replace('/HOST', '/{host}')
          .replace('/WRK', '/{worker}')}`,
    );
    expect(new Set(seen)).toEqual(new Set(SBX_USED.map((u) => `${u.method} ${u.path}`)));
    // A new method on SandboxApiClient must be called above and listed in SBX_USED.
    const own = Object.getOwnPropertyNames(SandboxApiClient.prototype).filter(
      (m) => m !== 'constructor',
    );
    expect(new Set(own)).toEqual(
      new Set([
        'sandboxDiscovery',
        'listTemplates',
        'listHosts',
        'createSandbox',
        'listSandboxes',
        'getSandbox',
        'deleteSandbox',
        'mintSandboxToken',
        'sandboxEgress',
        'sandboxEgressNdjson',
        'setSandboxMode',
        'mintSandboxModeToken',
        'getTemplate',
        'getTemplateBuild',
        'moveTemplateTags',
        'removeTemplateTag',
        'updateTemplate',
        'transferTemplateOwner',
        'promoteTemplate',
        'demoteTemplate',
        'listTemplateOwners',
        'activateTemplate',
        'deactivateTemplate',
        'retireTemplate',
        'createTemplate',
        'createTemplateBuild',
        'cancelTemplateBuild',
        'getQuota',
        'getMySettings',
        'getPolicy',
        'putPolicy',
        'dryRunPolicy',
        'putQuota',
        'listSubjects',
        'enrollSubject',
        'unenrollSubject',
        'grantAdmin',
        'revokeAdmin',
        'getAdminSettings',
        'getFailoverView',
        'putHostDrain',
        'deleteHostDrain',
        'startMigration',
        'listMigrations',
        'undoMigration',
        'cancelMigration',
        'abandonMigration',
        'putBuildMove',
        'deleteBuildMove',
        'clearCopyFailure',
      ]),
    );
  });
});

describe('turn-stream contract (harness/src/turn-stream.ts)', () => {
  it('the frame types match the harness TurnStreamFrame union', () => {
    const src = readFileSync(new URL('harness/src/turn-stream.ts', root), 'utf8');
    const union = src.slice(
      src.indexOf('export type TurnStreamFrame'),
      src.indexOf(';\n\n', src.indexOf('export type TurnStreamFrame')),
    );
    const types = [...union.matchAll(/type: '(\w+)'/g)].map((m) => m[1]);
    expect(new Set(types)).toEqual(new Set(KNOWN_FRAME_TYPES));
  });

  it('parses the recorded fixture into the expected frame sequence', async () => {
    // The harness ends every frame with a blank line; the end-of-file-fixer hook trims the file's
    // last one, and readSse (per the SSE spec) drops an unterminated block, so restore it here.
    const text =
      readFileSync(new URL('./fixtures/turn-stream.sse', import.meta.url), 'utf8').trimEnd() +
      '\n\n';
    const types = [];
    for await (const e of readSse(streamOf([text]))) types.push(toFrame(e).type);
    expect(types).toEqual(['thinking', 'text', 'text', 'tool_use', 'tool_result', 'text', 'done']);
  });
});
