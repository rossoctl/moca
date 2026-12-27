import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ROUTES } from '../src/routes.js';
import { CP_ERROR_CODES } from '../src/errors.js';
import { CURSOR_RE, MINTED_TURN_ID_RE, TURN_STATES } from '../src/turn-record.js';
import { CREDENTIAL_NAME_RE } from '../src/credential-store.js';
import { LABEL_KEY_RE, SANDBOX_ID_RE } from '../src/sandbox-handlers.js';
import { SANDBOX_MODE_NAMES } from '../src/sandbox-store.js';
import { HANDLERS } from '../src/handlers.js';
import { admin, ctx, makeDeps } from './helpers/deps.js';
import { runtimeRead } from '../src/runtime-read.js';
import {
  DRAIN_HOLDS,
  FAILOVER_REFUSALS,
  FailoverMemory,
  HOST_UNAVAILABLE_STUCK,
  RELEASE_REFUSALS,
} from '../src/failover.js';
import {
  FENCE_REFUSALS,
  MemoryHostFenceStore,
  SHARED_ROOT_REASON_MAX,
  SHARED_ROOT_STATES,
} from '../src/host-fence.js';
import { MemoryBuildOwners } from '../src/build-owner.js';
import { DRAIN_FAILED_MAX } from '../src/host-handlers.js';
import { MIGRATION_REFUSALS } from '../src/migration-handlers.js';
import { MigrationStore, MIGRATION_OVERDUE, MIGRATION_STATES } from '../src/migrations.js';
import { ProvenanceStore } from '../src/provenance.js';
import { COPY_REFUSALS } from '../src/distribution.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const doc = () => parse(readFileSync(resolve(REPO_ROOT, 'docs/api/openapi.yaml'), 'utf8'));

type Operation = { operationId?: string; security?: { [k: string]: unknown }[] };

function operations(): { path: string; method: string; op: Operation }[] {
  const out: { path: string; method: string; op: Operation }[] = [];
  for (const [path, byMethod] of Object.entries(
    doc().paths as Record<string, Record<string, Operation>>,
  )) {
    for (const [method, op] of Object.entries(byMethod)) {
      if (['get', 'post', 'put', 'delete', 'patch'].includes(method)) {
        out.push({ path, method: method.toUpperCase(), op });
      }
    }
  }
  return out;
}

describe('§9.3 test 3 — contract drift', () => {
  it('is a valid-looking OpenAPI 3.1 document', () => {
    const d = doc();
    expect(String(d.openapi)).toMatch(/^3\.1/);
    expect(d.info?.title).toBeTruthy();
    expect(d.info?.version).toBeTruthy();
  });

  it('documents every implemented route', () => {
    const documented = new Set(operations().map((o) => `${o.method} ${o.path}`));
    const missing = ROUTES.map((r) => `${r.method} ${r.path}`).filter((k) => !documented.has(k));
    expect(missing, 'implemented but undocumented').toEqual([]);
  });

  it('implements every documented route', () => {
    const implemented = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
    const extra = operations()
      .map((o) => `${o.method} ${o.path}`)
      .filter((k) => !implemented.has(k));
    expect(extra, 'documented but not implemented').toEqual([]);
  });

  it('uses the same operationId on both sides', () => {
    // The operationId is the join key for everything above; a mismatch would let the two tables
    // describe different routes while both assertions passed.
    const byKey = new Map(ROUTES.map((r) => [`${r.method} ${r.path}`, r.operationId]));
    for (const { path, method, op } of operations()) {
      expect(op.operationId, `${method} ${path}`).toBe(byKey.get(`${method} ${path}`));
    }
  });

  it('marks the auth requirement of every route consistently with the route table', () => {
    const byKey = new Map(ROUTES.map((r) => [`${r.method} ${r.path}`, r.auth]));
    for (const { path, method, op } of operations()) {
      const auth = byKey.get(`${method} ${path}`);
      const schemes = (op.security ?? []).flatMap((s) => Object.keys(s));
      if (auth === 'none') expect(schemes, `${method} ${path}`).toEqual([]);
      if (auth === 'api') expect(schemes, `${method} ${path}`).toEqual(['sessionToken']);
      if (auth === 'admin')
        // Either an admin's API token or the installer's static bearer (OR semantics).
        expect(schemes, `${method} ${path}`).toEqual(['sessionToken', 'installerToken']);
      if (auth === 'exchange') expect(schemes, `${method} ${path}`).toEqual(['exchangeToken']);
      if (auth === 'janitor') expect(schemes, `${method} ${path}`).toEqual(['janitorToken']);
      if (auth === 'egress') expect(schemes, `${method} ${path}`).toEqual(['egress']);
      if (auth === 'host') expect(schemes, `${method} ${path}`).toEqual(['hostToken']);
    }
    // Every auth kind the route table uses is one of the six handled above.
    expect([...new Set(ROUTES.map((r) => r.auth))].sort()).toEqual([
      'admin',
      'api',
      'egress',
      'exchange',
      'host',
      'janitor',
      'none',
    ]);
  });

  it('declares the five security schemes it references', () => {
    expect(Object.keys(doc().components?.securitySchemes ?? {}).sort()).toEqual([
      'egress',
      'exchangeToken',
      'hostToken',
      'installerToken',
      'janitorToken',
      'sessionToken',
    ]);
  });

  it('states the sandbox id pattern the code generates (SBX0 §5.1)', () => {
    const param = doc().components.parameters.sandboxId;
    expect(param.schema.pattern).toBe(SANDBOX_ID_RE.source);
  });

  it('documents the Sandbox shape of spec §5.1 exactly', () => {
    const s = doc().components.schemas.Sandbox;
    const fields = [
      'id',
      'owner',
      'name',
      'template',
      'buildId',
      'templateManifestHash',
      'state',
      'reason',
      'createdAt',
      'expiresAt',
      'terminatedAt',
      'dismissedAt',
      'labels',
      'mode',
      'idleTimeoutS',
      'cacheDropS',
      'modeEpoch',
      'idleLifetimeS',
    ];
    expect([...s.required].sort()).toEqual([...fields].sort());
    expect(Object.keys(s.properties).sort()).toEqual([...fields].sort());
    expect(s.additionalProperties).toBe(false);
    expect(s.properties.state.enum).toEqual(['ready', 'terminated']);
    expect(s.properties.reason.enum).toEqual(['deleted', 'expired', null]);
    expect(s.properties.id.pattern).toBe(SANDBOX_ID_RE.source);
    expect(s.properties.mode.enum).toEqual([...SANDBOX_MODE_NAMES]);
    expect(s.properties.idleTimeoutS.type).toBe('integer');
    expect(s.properties.modeEpoch.type).toBe('integer');
  });

  it("documents the admin settings read's version as the code answers it (#1345)", async () => {
    const d = doc();
    const settings = d.components.schemas.EffectiveSettings;
    // Optional, so an older control plane's answer, without it, still validates.
    expect(settings.required).not.toContain('version');
    expect(settings.properties.version.type).toEqual(['string', 'null']);
    // The same type as discovery's version, which it repeats.
    const harness =
      d.paths['/v1/discovery'].get.responses['200'].content['application/json'].schema.oneOf[0];
    expect(settings.properties.version.type).toEqual(harness.properties.version.type);
    // Every field the code answers is documented, version among them.
    const body = (
      await HANDLERS.getAdminSettings!(
        ctx({ principal: admin }),
        makeDeps({ config: { version: '0.13.0' } }),
      )
    ).body as Record<string, unknown>;
    expect(body.version).toBe('0.13.0');
    for (const k of Object.keys(body)) expect(Object.keys(settings.properties)).toContain(k);
  });

  it("documents the admin settings read's runtime block as the code answers it (#1332)", async () => {
    const d = doc();
    const settings = d.components.schemas.EffectiveSettings;
    // Optional, so an older control plane's answer, without it, still validates.
    expect(settings.required).not.toContain('runtime');
    expect(settings.properties.runtime.$ref).toBe('#/components/schemas/RuntimeRead');
    const r = d.components.schemas.RuntimeRead;
    // No cgroup at this path: every field is still answered, null where the file is absent.
    const answer = await runtimeRead(0, '/nonexistent-cgroup', '/nonexistent-proc');
    const keys = (o: object) => Object.keys(o).sort();
    expect([...r.required].sort()).toEqual(keys(answer));
    expect(keys(r.properties)).toEqual(keys(answer));
    expect(r.additionalProperties).toBe(false);
    for (const part of ['heap', 'cgroup'] as const) {
      const s = r.properties[part];
      expect([...s.required].sort(), part).toEqual(keys(answer[part]));
      expect(keys(s.properties), part).toEqual(keys(answer[part]));
      expect(s.additionalProperties, part).toBe(false);
    }
    for (const f of keys(answer.heap)) expect(r.properties.heap.properties[f].type).toBe('integer');
    expect(r.properties.cgroup.properties.memoryMax.oneOf).toEqual([
      { type: 'integer' },
      { type: 'string', enum: ['max'] },
      { type: 'null' },
    ]);
    expect(r.properties.cgroup.properties.memoryCurrent.type).toEqual(['integer', 'null']);
    expect(r.properties.readAt.type).toBe('integer');
  });

  it('documents mode and idleTimeoutS on create and on PUT /mode, with the same bounds', () => {
    const create = doc().paths['/v1/sandboxes'].post.requestBody.content['application/json'].schema;
    const put = doc().paths['/v1/sandboxes/{id}/mode'].put;
    const body = put.requestBody.content['application/json'].schema;
    expect(body.required).toEqual(['mode']);
    for (const s of [create, body]) {
      expect(s.properties.mode.enum).toEqual([...SANDBOX_MODE_NAMES]);
      expect(s.properties.idleTimeoutS).toMatchObject({ type: 'integer', minimum: 30 });
    }
    expect(Object.keys(put.responses).sort()).toEqual(
      ['200', '400', '401', '403', '404', '409', '503'].sort(),
    );
    const ok = put.responses['200'].content['application/json'].schema;
    expect([...ok.required].sort()).toEqual(['sandbox', 'setModeToken']);
    expect(ok.properties.sandbox.$ref).toBe('#/components/schemas/Sandbox');
    expect(doc().paths['/v1/sandboxes'].post.responses['403'].description).toContain(
      'mode_not_allowed',
    );
    expect(put.responses['403'].description).toContain('mode_not_allowed');
  });

  it('documents the set-mode token response', () => {
    const post = doc().paths['/v1/sandboxes/{id}/mode-token'].post;
    // An optional `activity` body only (idle-lifetime spec §4.2).
    expect(post.requestBody.required).toBe(false);
    expect(Object.keys(post.requestBody.content['application/json'].schema.properties)).toEqual([
      'activity',
    ]);
    const schema = post.responses['200'].content['application/json'].schema;
    expect(schema.required).toEqual(['setModeToken']);
    expect(Object.keys(schema.properties)).toEqual(['setModeToken']);
    expect(post.responses['409']).toBeDefined();
    expect(Object.keys(post.responses).sort()).toEqual(
      ['200', '400', '401', '403', '404', '409', '503'].sort(),
    );
    // The mint's first-use lease (1.48.0, self-serve templates §7.4) can be over the quota: 429.
    expect(Object.keys(doc().paths['/v1/sandboxes/{id}/token'].post.responses).sort()).toEqual(
      ['200', '400', '401', '403', '404', '409', '410', '429', '503'].sort(),
    );
  });

  it('states the label rules the code enforces: key pattern, and no character-count limit', () => {
    // The code limits a value to 256 UTF-8 BYTES; `maxLength` counts characters, so it would
    // admit values the server refuses. The limit lives in the description instead.
    const create = doc().paths['/v1/sandboxes'].post.requestBody.content['application/json'];
    for (const labels of [
      doc().components.schemas.Sandbox.properties.labels,
      create.schema.properties.labels,
    ]) {
      expect(labels.propertyNames.pattern).toBe(LABEL_KEY_RE.source);
      expect(labels.additionalProperties).toEqual({ type: 'string' });
      expect(labels.maxProperties).toBe(16);
      expect(labels.description).toContain('256 UTF-8 bytes');
    }
  });

  it('documents the token response with execCa, nullable', () => {
    const ok = doc().paths['/v1/sandboxes/{id}/token'].post.responses['200'];
    const schema = ok.content['application/json'].schema;
    expect([...schema.required].sort()).toEqual(
      ['execCa', 'execEndpoint', 'expiresAt', 'sandboxExpiresAt', 'token', 'wrk', 'wsk'].sort(),
    );
    expect(schema.properties.execCa.type).toEqual(['string', 'null']);
  });

  it("documents the janitor's read as spec §5.1 shapes it", () => {
    const ok = doc().paths['/v1/janitor/sandboxes'].get.responses['200'];
    const schema = ok.content['application/json'].schema;
    expect([...schema.required].sort()).toEqual(['live', 'terminated']);
    expect([...schema.properties.live.items.required].sort()).toEqual(['wrk', 'wsk']);
    expect([...schema.properties.terminated.items.required].sort()).toEqual([
      'terminatedAt',
      'wrk',
      'wsk',
    ]);
  });

  it('states the same credential-name pattern the code enforces', () => {
    // Two sources of truth for a validation rule is how a documented API starts lying.
    const param = doc().components.parameters.credentialName;
    expect(param.schema.pattern).toBe(CREDENTIAL_NAME_RE.source);
  });

  it('states the turn-id shape the dequeue exchange enforces, and that its 400 is reachable', () => {
    // Same reading as credentialName above. This one matters more than a path parameter's: the route
    // is authenticated by a deployment-wide shared bearer, so a worker author writing a client from
    // this document is the only reader of the rule -- and the 400 cannot be the generic BadRequest
    // ref, because a worker must be told to ACK AND DROP a corrupt id rather than retry it.
    const post = doc().paths['/internal/turn-credentials'].post;
    const body = post.requestBody.content['application/json'].schema;
    expect(body.properties.turnId.pattern).toBe(MINTED_TURN_ID_RE.source);
    expect(post.responses['400'].description).toContain('invalid_request');
    expect(post.responses['400'].description).toContain('ack');
  });

  it('documents the envelope as a required field of the turn exchange response', () => {
    const schema =
      doc().paths['/internal/turn-credentials'].post.responses['200'].content['application/json']
        .schema;
    expect(schema.required).toContain('envelope');
    expect(schema.properties.envelope.required).toEqual(['sessionId']);
  });

  it('never describes a RESPONSE that returns a credential value', () => {
    // GET /v1/credentials is metadata only and there is no read-back path anywhere in /v1 (spec §4.2).
    // Scoped to responses on purpose: `PUT /v1/credentials/{name}` legitimately documents `secret` in
    // its REQUEST body -- that is the write-only path. Stringifying whole path objects would flag it.
    const v1Responses = Object.entries(doc().paths as Record<string, Record<string, unknown>>)
      .filter(([path]) => path.startsWith('/v1/'))
      .flatMap(([, byMethod]) =>
        Object.values(byMethod).map((op) => (op as { responses?: unknown }).responses),
      );
    const json = JSON.stringify(v1Responses);
    // Property NAMES, not a substring of the whole blob: `/\bsecret\b/` misses snake_case,
    // since `\b` does not fire before `_` and `client_secret` would slip through. Two field
    // names legitimately contain "secret" without returning a credential-store value:
    // #394's `secretMissing` (a boolean naming a secret's ABSENCE) and `webhookSecret` (the
    // webhook signing key, shown once BY DESIGN -- the same show-once contract a refresh
    // token has). Anything else named like a secret is a leak.
    const showOnce = new Set(['secretMissing', 'webhookSecret']);
    const leaky = [...json.matchAll(/"([^"]+)":/g)]
      .map((m) => m[1])
      .filter((name) => /secret/i.test(name) && !showOnce.has(name));
    expect(leaky, 'response schema names a secret-bearing field').toEqual([]);
    expect(json).not.toContain('anthropicAuthToken');
  });

  it('declares a 403 on every route that can answer not_enrolled (SBX0 §4.2)', () => {
    // Every authenticated sandbox-profile route goes through requireEnrolled, and both login
    // completions check enrollment; the janitor's bearer has no subject to enroll.
    const enrollable = ROUTES.filter(
      (r) =>
        r.operationId === 'completeDeviceAuth' ||
        r.operationId === 'refreshAuth' ||
        (r.profiles.includes('sandbox') && r.profiles.length === 1 && r.auth === 'api') ||
        // The template, policy, quota, host-limits and my-settings routes are on both profiles; on
        // the sandbox one they check enrollment. The policy, quota and host-limits routes check it
        // whatever their auth flavor (#1295, #1210: the installer bearer is never enrolled, but an
        // API-token caller there still gets 403 not_enrolled); the rest keep the flavor condition,
        // so a future change on them is still caught here.
        r.path.startsWith('/v1/policy') ||
        r.path.startsWith('/v1/quota') ||
        r.path === '/v1/hosts' ||
        r.path === '/v1/hosts/{host}/limits' ||
        r.path === '/v1/hosts/{host}/drain' ||
        ((r.path.startsWith('/v1/templates') ||
          r.path === '/v1/template-owners' ||
          r.path === '/v1/me/settings') &&
          r.auth === 'api'),
    ).map((r) => `${r.method} ${r.path}`);
    expect(enrollable.length).toBe(41);
    const missing = operations()
      .filter(({ path, method }) => enrollable.includes(`${method} ${path}`))
      .filter(({ op }) => !(op as { responses?: Record<string, unknown> }).responses?.['403'])
      .map(({ path, method }) => `${method} ${path}`);
    expect(missing, 'can answer 403 not_enrolled, but declares no 403').toEqual([]);
  });

  it("documents EXACTLY the failover sweep's stuck reasons and drain_overdue, on the error body and the build", () => {
    const d = doc();
    const sorted = [...HOST_UNAVAILABLE_STUCK].sort();
    expect(sorted).toEqual([...FAILOVER_REFUSALS, 'drain_overdue'].sort());
    // The error body's also has a migration's (1.68.0), which no build's takeover ever reads.
    expect([...d.components.schemas.Error.properties.stuck.enum].sort()).toEqual(
      [...HOST_UNAVAILABLE_STUCK, MIGRATION_OVERDUE].sort(),
    );
    expect([...d.components.schemas.TemplateBuild.properties.takeoverStuck.enum].sort()).toEqual(
      sorted,
    );
  });

  it("documents a drained build's 503 `draining` and readiness `takeoverDraining` (1.67.0)", () => {
    const d = doc();
    expect(d.components.schemas.Error.properties.draining).toMatchObject({ type: 'boolean' });
    expect(d.components.schemas.Error.properties.draining.description).toMatch(/^1\.67\.0/);
    const t = d.components.schemas.TemplateBuild.properties.takeoverDraining;
    expect(t).toMatchObject({ type: 'boolean' });
    expect(t.description).toMatch(/^1\.67\.0/);
  });

  it("documents the inventory's sharedRoot states and fence.freezeS (1.66.0)", () => {
    const body =
      doc().paths['/v1/hosts/{host}/inventory'].post.requestBody.content['application/json'].schema;
    expect([...body.properties.sharedRoot.properties.state.enum].sort()).toEqual(
      [...SHARED_ROOT_STATES].sort(),
    );
    expect(body.properties.sharedRoot.required.sort()).toEqual(['since', 'state']);
    // The server cuts a longer reason rather than refusing the report: no `maxLength`, which would
    // read as a validation rule; the cut is in the description.
    const reason = body.properties.sharedRoot.properties.reason;
    expect(reason.maxLength).toBeUndefined();
    expect(reason.description).toContain(`cut to its first ${SHARED_ROOT_REASON_MAX} characters`);
    expect(body.properties.fence.properties.freezeS.type).toBe('number');
  });

  it("documents the inventory's fence.stopWatchS and the workers' side max(flushS, stopWatchS) (1.67.0)", () => {
    const op = doc().paths['/v1/hosts/{host}/inventory'].post;
    const w =
      op.requestBody.content['application/json'].schema.properties.fence.properties.stopWatchS;
    expect(w).toMatchObject({ type: 'number', minimum: 0 });
    expect(w.description).toMatch(/^1\.67\.0/);
    expect(op.description).toContain('max(max `flushS`, max `stopWatchS`)');
  });

  it("documents the drain's wanted list, report events and EXACTLY the release refusals (1.67.0)", () => {
    const d = doc();
    const inv =
      d.paths['/v1/hosts/{host}/inventory'].post.requestBody.content['application/json'].schema;
    expect(inv.properties.limits.properties.drain.type).toBe('boolean');
    const wanted =
      d.paths['/v1/hosts/{host}/wanted'].get.responses['200'].content['application/json'].schema;
    expect(wanted.properties.drain.items.required.sort()).toEqual(
      ['buildId', 'graceSeconds', 'ownerEpoch', 'since', 'worker'].sort(),
    );
    const report = d.paths['/v1/hosts/{host}/workers/report'].post;
    const body = report.requestBody.content['application/json'].schema;
    expect(body.properties.event.enum).toEqual(
      expect.arrayContaining(['released', 'drain_failed']),
    );
    expect(body.properties.ownerEpoch.type).toBe('integer');
    expect(body.properties.reason.description).toContain(`first ${DRAIN_FAILED_MAX} characters`);
    const refused = report.responses['409'].content['application/json'].schema.allOf[1];
    expect([...refused.properties.reason.enum].sort()).toEqual([...RELEASE_REFUSALS].sort());
    const ok = report.responses['200'].content['application/json'].schema.properties;
    expect(Object.keys(ok).sort()).toEqual(['moved', 'ownerEpoch', 'recorded']);
  });

  it("documents a migration's routes, wanted entry, reports, 503 `migrating` and EXACTLY its refusals (1.68.0)", () => {
    const d = doc();
    expect(d.components.schemas.Error.properties.migrating).toMatchObject({ type: 'boolean' });
    expect(d.components.schemas.Error.properties.migrating.description).toMatch(/^1\.68\.0/);
    const inv =
      d.paths['/v1/hosts/{host}/inventory'].post.requestBody.content['application/json'].schema;
    expect(inv.properties.limits.properties.migrate.type).toBe('boolean');
    const wanted =
      d.paths['/v1/hosts/{host}/wanted'].get.responses['200'].content['application/json'].schema;
    expect(wanted.properties.migrate.items.required.sort()).toEqual(
      [
        'attempt',
        'graceSeconds',
        'ownerEpoch',
        'since',
        'state',
        'toBuild',
        'toWorker',
        'undo',
        'worker',
      ].sort(),
    );
    const report = d.paths['/v1/hosts/{host}/workers/report'].post;
    const body = report.requestBody.content['application/json'].schema;
    expect(body.properties.event.enum).toEqual(
      expect.arrayContaining(['migrate_drained', 'migrated', 'migrate_failed', 'migrate_ack']),
    );
    expect(body.properties.keys.type).toBe('array');
    expect(body.properties.worker.type).toBe('string');
    expect(body.properties.attempt.type).toBe('integer');
    const m = d.components.schemas.Migration;
    expect([...m.properties.state.enum].sort()).toEqual([...MIGRATION_STATES].sort());
    expect([...d.components.schemas.MigrationRefusal.enum].sort()).toEqual(
      [...MIGRATION_REFUSALS].sort(),
    );
    for (const [path, method] of [
      ['/v1/admin/migrations', 'post'],
      ['/v1/admin/migrations/{worker}/undo', 'post'],
      ['/v1/admin/migrations/{worker}/cancel', 'post'],
      ['/v1/admin/migrations/{worker}/abandon', 'post'],
    ] as const)
      expect(
        d.paths[path][method].responses['409'].content['application/json'].schema.allOf[1]
          .properties.reason.$ref,
      ).toBe('#/components/schemas/MigrationRefusal');
    expect(MIGRATION_OVERDUE).toBe('migration_overdue');
  });

  it('documents the clear of a sticky incompatible copy and EXACTLY its refusals (1.68.0, #1454)', () => {
    const d = doc();
    const op = d.paths['/v1/templates/{id}/builds/{build}/copies/{host}/failure'].delete;
    expect(op.operationId).toBe('clearCopyFailure');
    expect([...d.components.schemas.CopyRefusal.enum].sort()).toEqual([...COPY_REFUSALS].sort());
    expect(
      op.responses['409'].content['application/json'].schema.allOf[1].properties.reason.$ref,
    ).toBe('#/components/schemas/CopyRefusal');
    expect(Object.keys(op.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
    );
  });

  it('documents EXACTLY the error codes the taxonomy can emit -- no more, no fewer', () => {
    // Set equality against the code's own list, not a transcribed subset, and against the machine-
    // readable `enum` rather than the file's raw text. Both halves matter:
    //   - a hand-listed subset silently stops covering code #19 the day it is added, while still
    //     looking like it covers the taxonomy;
    //   - a raw-text `toContain` search passes on any mention ANYWHERE in the document -- including a
    //     prose `description:` paragraph -- so it would stay green with no error responses documented
    //     at all.
    // Asserting both directions also catches the reverse drift: a code documented that the code
    // cannot actually emit, which sends integrators down a branch that never happens.
    const enumerated = doc().components.schemas.Error.properties.error.enum as string[];
    expect([...enumerated].sort()).toEqual([...CP_ERROR_CODES].sort());
  });

  it('documents EXACTLY the nine turn states -- no more, no fewer', () => {
    // Same shape as the error-code check above, and for the same reason: mocactl hand-transcribes
    // this enum into AsyncTurnState (layering.test.ts forbids it importing TURN_STATES), so this
    // document is the only mechanical link between the two nine-state lists.
    const enumerated = doc().components.schemas.TurnStatus.properties.state.enum as string[];
    expect([...enumerated].sort()).toEqual([...TURN_STATES].sort());
  });

  it("documents the event stream's state enum and cursor shape (#392)", () => {
    const d = doc();
    // Same reading as the TurnStatus check above: an event's state is the same nine-value enum, and
    // two copies of it in one document is how one of them starts lying.
    const ev = d.components.schemas.TurnEvent;
    expect(ev.properties.state.enum).toEqual(d.components.schemas.TurnStatus.properties.state.enum);
    expect([...ev.required].sort()).toEqual(
      ['attempts', 'cursor', 'sessionId', 'state', 'ts', 'turnId'].sort(),
    );
    // The cursor pattern the server validates `since` against, in both places it appears.
    const param = d.paths['/v1/events'].get.parameters[0];
    expect(param.name).toBe('since');
    expect(param.schema.pattern).toBe(CURSOR_RE.source);
    expect(ev.properties.cursor.pattern).toBe(CURSOR_RE.source);
  });
});

describe('the operator view (GET /v1/admin/failover, 1.67.0)', () => {
  it('documents every field the view answers, its states, holds, stuck and fence reasons', async () => {
    const d = doc();
    const owners = new MemoryBuildOwners();
    await owners.ensure(`sha256:${'a'.repeat(64)}`, 'host-a');
    const fence = new MemoryHostFenceStore();
    await fence.put('host-a', { at: 1, shared: true, fence: {} });
    const r = await HANDLERS.getFailoverView!(
      ctx({ principal: admin }),
      makeDeps({ buildOwners: owners, hostFence: fence, failover: new FailoverMemory() }),
    );
    const body = r.body as { hosts: object[]; builds: object[] } & Record<string, unknown>;
    const s = d.components.schemas;
    // A migration as the view lists it: every field, as documented.
    const dir = mkdtempSync(join(tmpdir(), 'cp-contract-mig-'));
    const migrations = new MigrationStore({ dir, provenance: new ProvenanceStore({ dir }) });
    await migrations.change(
      'sbx_old',
      () => ({
        worker: 'sbx_old',
        host: 'host-a',
        from: { template: 'default', buildId: 'imported:000000000000' },
        to: {
          template: 'default',
          buildId: `sha256:${'a'.repeat(64)}`,
          worker: 'sbx_n',
          ownerEpoch: 0,
        },
        graceSeconds: 60,
        since: 1,
        by: 'github:1',
        state: 'draining',
        attempt: 1,
      }),
      'github:1',
    );
    const withMig = await HANDLERS.getFailoverView!(
      ctx({ principal: admin }),
      makeDeps({
        buildOwners: owners,
        hostFence: fence,
        failover: new FailoverMemory(),
        migrations,
      }),
    );
    const mig = (withMig.body as { migrations: object[] }).migrations[0]!;
    expect(Object.keys(mig).sort()).toEqual([...s.FailoverMigration.required].sort());
    expect(Object.keys(s.FailoverMigration.properties).sort()).toEqual(
      [...s.FailoverMigration.required].sort(),
    );
    expect(Object.keys(body).sort()).toEqual([...s.FailoverView.required].sort());
    expect(Object.keys(s.FailoverView.properties).sort()).toEqual(
      [...s.FailoverView.required].sort(),
    );
    expect(Object.keys(body.hosts[0]!).sort()).toEqual([...s.FailoverHost.required].sort());
    expect(Object.keys(s.FailoverHost.properties).sort()).toEqual(
      [...s.FailoverHost.required].sort(),
    );
    expect(Object.keys(body.builds[0]!).sort()).toEqual([...s.FailoverBuild.required].sort());
    expect(Object.keys(s.FailoverBuild.properties).sort()).toEqual(
      [...s.FailoverBuild.required].sort(),
    );
    // Every property schema well formed: no key a stray comma in a flow mapping left null.
    for (const name of ['FailoverView', 'FailoverHost', 'FailoverBuild'])
      for (const [k, v] of Object.entries(s[name].properties as Record<string, object>))
        for (const [kk, vv] of Object.entries(v)) expect(vv, `${name}.${k}.${kk}`).not.toBeNull();
    expect(s.FailoverBuild.properties.state.enum).toEqual([
      'owned',
      'orphaned',
      'stuck',
      'draining',
      'held',
      'malformed',
      'undecided',
    ]);
    const b = s.FailoverBuild.properties;
    expect(b.hold.enum).toEqual([...DRAIN_HOLDS, null]);
    expect(b.stuck.enum).toEqual([...HOST_UNAVAILABLE_STUCK, null]);
    expect(s.FailoverView.properties.fence.oneOf[1].properties.reason.enum).toEqual([
      ...FENCE_REFUSALS,
    ]);
    expect(s.FailoverHost.properties.sharedRoot.oneOf[0].properties.state.enum).toEqual([
      ...SHARED_ROOT_STATES,
    ]);
    const op = d.paths['/v1/admin/failover'].get;
    expect(op.parameters.map((p: { name: string }) => p.name)).toEqual(['host']);
    expect(Object.keys(op.responses)).toContain('503');
  });
});

describe('the contract version', () => {
  it("info.version is the changelog's newest section, and change-policy names it", () => {
    const changelog = readFileSync(resolve(REPO_ROOT, 'docs/api/CHANGELOG.md'), 'utf8');
    const top = /^## (\d+\.\d+\.\d+)$/m.exec(changelog)?.[1];
    expect(top).toBeDefined();
    expect(doc().info.version).toBe(top);
    const policy = readFileSync(resolve(REPO_ROOT, 'docs/reference/change-policy.md'), 'utf8');
    expect(policy).toContain(`says \`version: ${top}\``);
    expect(policy).toContain(`(control plane ${top},`);
  });
});
