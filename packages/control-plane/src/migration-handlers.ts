import { hostManaged, keptActive } from './activation.js';
import { relayCurrent, type BuildOwner } from './build-owner.js';
import { inputsKey } from './replica-set.js';
import { CpError } from './errors.js';
import { HOST_SILENT_S } from './failover.js';
import { auditBestEffort, isAdmin, requireEnrolledPrincipal, seconds } from './handler-util.js';
import type { CpDeps, Handler, RequestCtx } from './handlers.js';
import {
  isOpen,
  KEY_RE,
  MIGRATE_GRACE_DEFAULT_S,
  MIGRATE_GRACE_MAX_S,
  MIGRATE_KEYS_MAX,
  MIGRATE_REASON_MAX,
  type Migration,
  type MigrationStore,
} from './migrations.js';
import { buildByRef, type TemplateBuild, type TemplateDoc } from './template-catalog.js';
import type { TokenClaims } from './token.js';

/**
 * A declared worker's migration to a store build (host failover §10 item 6, plan 5 D8, D10):
 *
 *   POST /v1/admin/migrations                 starts one: `{worker, to?, host?, graceSeconds?}`
 *   GET  /v1/admin/migrations                 every migration, with its state
 *   POST /v1/admin/migrations/{worker}/undo   moves a done migration's keys back (D10)
 *
 * and the host's side of it: the wanted answer's `migrate` (migrateEntries), the agent's
 * `migrate_drained`, `migrated` and `migrate_failed` reports (migrationReport), and the records'
 * rewrite after `migrated`, resumed at start (resumeMigrations).
 *
 * The records follow the files: they name the old worker until the agent reported every key moved
 * into the target's root, with the target still owned by the migration's host at the epoch the
 * migration began with; then each record naming the old worker is rewritten to the target, one
 * conditional script per record (rewriteWorker), idempotent, so a restart mid-way resumes it. Until
 * then every mint, create and activation on the old worker answers `503 host_unavailable` with
 * `migrating` (sandbox-handlers.ts migrationRefusal), from this store's memory alone.
 */

/** Why a migration, an undo or an agent's report was refused (`409 migration_refused`). */
export const MIGRATION_REFUSALS = [
  // The start.
  'not_declared',
  'not_running',
  'runs_elsewhere',
  'host_silent',
  'agent_too_old',
  'not_shared',
  'worker_tokens_off',
  'no_target',
  'not_host_managed',
  'target_not_here',
  'target_not_held',
  'relay_unchecked',
  'draining',
  'host_busy',
  'open',
  'done',
  // The undo.
  'not_done',
  // The agent's reports.
  'stale',
  'not_open',
  'moved',
] as const;
export type MigrationRefusal = (typeof MIGRATION_REFUSALS)[number];

const WORKER_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const START_KEYS = new Set(['worker', 'to', 'host', 'graceSeconds']);

function refuse(reason: MigrationRefusal, why: string): never {
  throw new CpError('migration_refused', why, undefined, { reason });
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function admin(ctx: RequestCtx, deps: CpDeps, what: string): TokenClaims {
  const p = requireEnrolledPrincipal(ctx, deps.config);
  if (!isAdmin(p)) throw new CpError('forbidden', `${what} requires the admin role`);
  return p;
}

function store(deps: CpDeps): MigrationStore {
  if (!deps.migrations || !deps.templates)
    throw new CpError(
      'invalid_request',
      'this deployment does not store migrations (SH_PROVENANCE_DIR is unset)',
    );
  return deps.migrations;
}

/** A start's body, or the problems with it: every key known, `worker` a worker id. */
export function parseMigrationStart(body: unknown): {
  start?: { worker: string; to?: string; host?: string; graceSeconds: number };
  problems: string[];
} {
  if (!isPlainObject(body)) return { problems: ['the body is a JSON object'] };
  const problems: string[] = [];
  for (const k of Object.keys(body)) if (!START_KEYS.has(k)) problems.push(`unknown key ${k}`);
  if (typeof body.worker !== 'string' || !WORKER_ID_RE.test(body.worker))
    problems.push(`worker is required, a worker id matching ${WORKER_ID_RE}`);
  if (body.to !== undefined && (typeof body.to !== 'string' || body.to === ''))
    problems.push('to must be a build id or handle');
  if (body.host !== undefined && (typeof body.host !== 'string' || !HOST_ID_RE.test(body.host)))
    problems.push(`host must be a host id matching ${HOST_ID_RE}`);
  const grace = body.graceSeconds ?? MIGRATE_GRACE_DEFAULT_S;
  if (
    !Number.isSafeInteger(grace) ||
    (grace as number) < 0 ||
    (grace as number) > MIGRATE_GRACE_MAX_S
  )
    problems.push(
      `graceSeconds must be a whole number of seconds from 0 to ${MIGRATE_GRACE_MAX_S}`,
    );
  if (problems.length) return { problems };
  return {
    start: {
      worker: body.worker as string,
      ...(body.to !== undefined ? { to: body.to as string } : {}),
      ...(body.host !== undefined ? { host: body.host as string } : {}),
      graceSeconds: grace as number,
    },
    problems,
  };
}

/** The host's last inventory is within HOST_SILENT_S (D3's freshness). */
const heard = (deps: CpDeps, host: string): boolean => {
  const st = deps.hosts?.get(host);
  return st !== undefined && seconds(deps) - st.at <= HOST_SILENT_S;
};

/** The ownership records, or `503 redis_unavailable`: a migration is never judged without them. */
async function ownersOf(deps: CpDeps): Promise<Map<string, BuildOwner>> {
  try {
    return (await deps.buildOwners!.all()).owners;
  } catch {
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
}

async function ownerOf(deps: CpDeps, buildId: string): Promise<BuildOwner | undefined> {
  try {
    return await deps.buildOwners!.get(buildId);
  } catch {
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
}

/** The declared (imported) build whose worker is `worker`, with its template. */
function declaredBuild(
  docs: readonly TemplateDoc[],
  worker: string,
): { doc: TemplateDoc; b: TemplateBuild } | undefined {
  for (const doc of docs) {
    const b = doc.builds.find((x) => x.worker === worker && !hostManaged(x));
    if (b) return { doc, b };
  }
  return undefined;
}

/**
 * The target when the start names none (D8): a kept-active replica (the set the default tag names
 * first, else a staged one) whose ownership record names `host`, of the old worker's own template,
 * else of `default`, into which a deployment's per-host default templates are folded (ruling 2);
 * the lowest index, then the build id.
 */
function defaultTarget(
  docs: readonly TemplateDoc[],
  fromTemplate: string,
  host: string,
  owners: ReadonlyMap<string, BuildOwner>,
): { doc: TemplateDoc; b: TemplateBuild } | undefined {
  for (const id of [...new Set([fromTemplate, 'default'])]) {
    const doc = docs.find((d) => d.id === id);
    if (!doc) continue;
    const kept = keptActive(doc);
    // The set the default tag names, when it names a member of one: its members first.
    const tagged = doc.builds.find((b) => b.buildId === doc.tags.default);
    const setOf = (b: TemplateBuild) => (b.replica !== undefined ? inputsKey(b) : undefined);
    const taggedSet = tagged ? setOf(tagged) : undefined;
    const members = doc.builds
      .filter(
        (b) =>
          kept.has(b.buildId) &&
          b.status === 'registered' &&
          b.replica !== undefined &&
          owners.get(b.buildId)?.host === host,
      )
      .sort(
        (a, b) =>
          Number(taggedSet === undefined || setOf(a) !== taggedSet) -
            Number(taggedSet === undefined || setOf(b) !== taggedSet) ||
          a.replica! - b.replica! ||
          (a.buildId < b.buildId ? -1 : 1),
      );
    if (members.length) return { doc, b: members[0]! };
  }
  return undefined;
}

/** The registered build `ref` names in any template, with its template. */
function registeredBuild(
  docs: readonly TemplateDoc[],
  ref: string,
): { doc: TemplateDoc; b: TemplateBuild } | undefined {
  for (const doc of docs) {
    const b = buildByRef(doc.builds, ref);
    if (b?.status === 'registered') return { doc, b };
  }
  return undefined;
}

/** The host whose agent runs `worker` now, by its memory report: fresh hosts only. */
function runningOn(deps: CpDeps, worker: string): string[] {
  return (deps.hosts?.all() ?? [])
    .filter(([id, h]) => heard(deps, id) && (h.memory?.running ?? []).includes(worker))
    .map(([id]) => id);
}

/** The migration as the routes answer it. */
const view = (m: Migration) => ({
  ...m,
  keys: m.keys ?? null,
  reason: m.reason ?? null,
  drainedAt: m.drainedAt ?? null,
});

/**
 * The checks a migration's host must pass, at the start and at an undo: heard within
 * HOST_SILENT_S, an agent that migrates, a shared root, and no other migration of it open (one at a
 * time per host keeps the window and the rollback simple).
 */
function hostChecks(deps: CpDeps, s: MigrationStore, host: string, worker: string): void {
  if (!heard(deps, host))
    refuse('host_silent', `host ${host} has sent no inventory for ${HOST_SILENT_S} s`);
  const st = deps.hosts!.get(host)!;
  if (st.limits.migrate !== true)
    refuse('agent_too_old', `host ${host}'s agent cannot migrate (upgrade the host bundle)`);
  if (st.limits.shared !== true)
    refuse('not_shared', `host ${host} has no shared workspace root (SBX_SHARED)`);
  if (deps.hosts!.drain(host))
    refuse('draining', `host ${host} is draining: undrain it first, or migrate after the drain`);
  const other = s.all().find((m) => m.host === host && m.worker !== worker && isOpen(m));
  if (other) refuse('host_busy', `host ${host} already migrates ${other.worker} (${other.state})`);
}

/** The target's checks (D8): host-managed, owned by `host`, held there, attached through this release. */
function targetChecks(
  deps: CpDeps,
  b: TemplateBuild,
  host: string,
  owners: ReadonlyMap<string, BuildOwner>,
): BuildOwner {
  if (!hostManaged(b))
    refuse('not_host_managed', `build ${b.buildId} is not a store build: it cannot be a target`);
  const o = owners.get(b.buildId);
  if (!o || o.host !== host)
    refuse(
      'target_not_here',
      `build ${b.buildId}'s ownership record names ${o ? o.host : 'no host'}, not ${host}`,
    );
  if (deps.hosts!.get(host)!.holds[b.buildId] === undefined)
    refuse('target_not_held', `host ${host} does not hold build ${b.buildId}`);
  if (!relayCurrent(o!))
    refuse(
      'relay_unchecked',
      `no relay at this release has epoch-checked an attach of build ${b.buildId} since its record was made or moved`,
    );
  if (deps.hosts!.move(b.buildId))
    refuse('draining', `build ${b.buildId} is being moved to another host`);
  return o!;
}

async function startMigration(
  ctx: RequestCtx,
  deps: CpDeps,
): Promise<{ status: number; body: unknown }> {
  const { start, problems } = parseMigrationStart(ctx.body);
  const p = admin(ctx, deps, 'migrating a worker');
  if (problems.length) throw new CpError('invalid_request', problems.join('; '));
  const s = store(deps);
  const { worker, graceSeconds } = start!;
  const docs = await deps.templates!.list();
  const from = declaredBuild(docs, worker);
  if (!from)
    refuse('not_declared', `${worker} is no declared template's worker: only those are migrated`);
  const before = s.get(worker);
  if (before && isOpen(before))
    refuse('open', `${worker}'s migration is already open (${before.state})`);
  if (before?.state === 'done')
    refuse(
      'done',
      `${worker} is migrated: undo it first (POST /v1/admin/migrations/${worker}/undo)`,
    );
  if (deps.config.workerTokens !== true || !deps.buildOwners)
    refuse('worker_tokens_off', 'a migration needs worker tokens (SH_WORKER_TOKENS=1)');
  const on = runningOn(deps, worker);
  const host = start!.host ?? on[0];
  if (host === undefined)
    refuse(
      'not_running',
      `no host heard within ${HOST_SILENT_S} s runs ${worker}: name its host (host) if it is stopped`,
    );
  if (on.some((h) => h !== host))
    refuse('runs_elsewhere', `${worker} runs on ${on.join(', ')}, not on ${host} alone`);
  hostChecks(deps, s, host!, worker);
  const owners = await ownersOf(deps);
  const target =
    start!.to !== undefined
      ? registeredBuild(docs, start!.to)
      : defaultTarget(docs, from!.doc.id, host!, owners);
  if (!target)
    refuse(
      'no_target',
      start!.to !== undefined
        ? `no registered build ${start!.to}`
        : `no kept-active replica of ${from!.doc.id} or default is owned by ${host}: name one (to)`,
    );
  const o = targetChecks(deps, target!.b, host!, owners);
  const nowS = seconds(deps);
  const m: Migration = {
    worker,
    host: host!,
    from: { template: from!.doc.id, buildId: from!.b.buildId },
    to: {
      template: target!.doc.id,
      buildId: target!.b.buildId,
      worker: target!.b.worker,
      ownerEpoch: o.epoch,
    },
    graceSeconds,
    since: nowS,
    by: p.sub,
    state: 'draining',
  };
  const { record, migration } = await s.change(
    worker,
    (cur) => {
      // Again under the store's lock: a start that landed meanwhile is not replaced.
      if (cur && (isOpen(cur) || cur.state === 'done'))
        refuse(cur.state === 'done' ? 'done' : 'open', `${worker}'s migration is ${cur.state}`);
      if (s.all().some((x) => x.host === host && x.worker !== worker && isOpen(x)))
        refuse('host_busy', `host ${host} already migrates another worker`);
      return m;
    },
    p.sub,
  );
  // The host's held wanted read answers now, with the `migrate` entry.
  deps.wantedWake?.fire();
  await auditBestEffort(deps, 'startMigration', worker, {
    subject: p.sub,
    decision: 'migration_started',
    worker,
    host: m.host,
    templateId: m.to.template,
    buildId: m.to.buildId,
    ownerEpoch: m.to.ownerEpoch,
  });
  return { status: 200, body: { migration: view(migration), record } };
}

/**
 * An admin's undo of a done migration (D10), until the old build is retired: the keys it moved go
 * back to the old worker. The target must still be owned by the migration's host (the agent drains
 * its worker there and moves the keys back from its shared root); its current epoch is the one the
 * agent's report is judged by.
 */
async function undoMigration(
  ctx: RequestCtx,
  deps: CpDeps,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'undoing a migration');
  const s = store(deps);
  const worker = ctx.params.worker ?? '';
  const m = s.get(worker);
  if (!m) throw new CpError('not_found', `no migration of ${worker}`);
  if (m.state !== 'done')
    refuse('not_done', `${worker}'s migration is ${m.state}: only a done one is undone`);
  if (deps.config.workerTokens !== true || !deps.buildOwners)
    refuse('worker_tokens_off', 'a migration needs worker tokens (SH_WORKER_TOKENS=1)');
  hostChecks(deps, s, m.host, worker);
  const o = await ownerOf(deps, m.to.buildId);
  if (!o || o.host !== m.host)
    refuse(
      'stale',
      `build ${m.to.buildId}'s ownership record names ${o ? o.host : 'no host'}, not ${m.host}: its keys are no longer there to move back`,
    );
  const nowS = seconds(deps);
  const { record, migration } = await s.change(
    worker,
    (cur) => {
      if (cur?.state !== 'done') refuse('not_done', `${worker}'s migration is ${cur?.state}`);
      const { reason: _r, ...rest } = cur;
      return {
        ...rest,
        state: 'undoing',
        since: nowS,
        by: p.sub,
        to: { ...cur.to, ownerEpoch: o!.epoch },
      };
    },
    p.sub,
  );
  deps.wantedWake?.fire();
  await auditBestEffort(deps, 'undoMigration', worker, {
    subject: p.sub,
    decision: 'migration_undo_started',
    worker,
    host: m.host,
    buildId: m.to.buildId,
    ownerEpoch: o.epoch,
  });
  return { status: 200, body: { migration: view(migration), record } };
}

/**
 * The wanted answer's `migrate` for `host` (D8, D10): its open migration, while the agent has a
 * step to take or a report to make (`draining`, `moved`: the agent re-sends `migrated` until it is
 * answered; `undoing`, with the keys to move back). Empty when none.
 */
export function migrateEntries(deps: CpDeps, host: string): Record<string, unknown>[] {
  return (deps.migrations?.all() ?? [])
    .filter((m) => m.host === host && isOpen(m))
    .map((m) => ({
      worker: m.worker,
      toWorker: m.to.worker,
      toBuild: m.to.buildId,
      ownerEpoch: m.to.ownerEpoch,
      graceSeconds: m.graceSeconds,
      since: m.since,
      undo: m.state === 'undoing',
      ...(m.state === 'undoing' ? { keys: m.keys ?? [] } : {}),
    }));
}

/** In flight per store and worker: one rewrite at a time, whoever asks (a report, the resume). */
const rewrites = new WeakMap<MigrationStore, Map<string, Promise<Migration>>>();

function once(s: MigrationStore, worker: string, op: () => Promise<Migration>): Promise<Migration> {
  let byWorker = rewrites.get(s);
  if (!byWorker) rewrites.set(s, (byWorker = new Map()));
  const cur = byWorker.get(worker);
  if (cur) return cur;
  const p = op().finally(() => byWorker!.delete(worker));
  byWorker.set(worker, p);
  return p;
}

/**
 * The rewrite of a `moved` migration (D8): every record (live and retained) whose worker is the
 * old one gets the target's template, worker and build, each by one conditional script that leaves
 * a record whose worker changed since; then `done`. Idempotent: a second run rewrites nothing. A
 * failed read or write leaves it `moved` (`503 redis_unavailable` to the caller), for the next
 * report or the next start to finish.
 */
function finishMigration(deps: CpDeps, s: MigrationStore, worker: string): Promise<Migration> {
  return once(s, worker, async () => {
    const m = s.get(worker)!;
    if (m.state !== 'moved') return m;
    const sandboxes = deps.sandboxes;
    if (!sandboxes) throw new CpError('internal_error', 'the sandbox store is not configured');
    const recs = await sandboxes.listAll(seconds(deps));
    let rewritten = 0;
    for (const r of recs) {
      if (r.worker !== m.worker) continue;
      const out = await sandboxes.rewriteWorker(
        r.id,
        { worker: m.worker },
        { template: m.to.template, worker: m.to.worker, buildId: m.to.buildId },
      );
      if (out === 'rewritten') rewritten++;
    }
    const { migration } = await s.change(
      worker,
      (cur) => (cur?.state === 'moved' ? { ...cur, state: 'done' } : cur!),
      'control-plane',
    );
    console.error(
      `migration: ${worker} on ${m.host} done: ${rewritten} record(s) rewritten to ${m.to.worker} (${m.to.template} ${m.to.buildId})`,
    );
    await auditBestEffort(deps, 'migration', worker, {
      subject: 'control-plane',
      decision: 'migration_done',
      worker,
      host: m.host,
      templateId: m.to.template,
      buildId: m.to.buildId,
    });
    return migration;
  });
}

/**
 * The rewrite back of an undo (D10): only the records whose workspace key the migration moved
 * (its `keys`) and that name the target's worker now; a sandbox created on the target since keeps
 * it. Then `undone`.
 */
function finishUndo(deps: CpDeps, s: MigrationStore, worker: string): Promise<Migration> {
  return once(s, worker, async () => {
    const m = s.get(worker)!;
    if (m.state !== 'undoing') return m;
    const sandboxes = deps.sandboxes;
    if (!sandboxes) throw new CpError('internal_error', 'the sandbox store is not configured');
    const keys = new Set(m.keys ?? []);
    const recs = await sandboxes.listAll(seconds(deps));
    let rewritten = 0;
    for (const r of recs) {
      if (r.worker !== m.to.worker || !keys.has(r.wsk)) continue;
      const out = await sandboxes.rewriteWorker(
        r.id,
        { worker: m.to.worker },
        { template: m.from.template, worker: m.worker, buildId: m.from.buildId },
      );
      if (out === 'rewritten') rewritten++;
    }
    const { migration } = await s.change(
      worker,
      (cur) => (cur?.state === 'undoing' ? { ...cur, state: 'undone' } : cur!),
      'control-plane',
    );
    console.error(
      `migration: ${worker} on ${m.host} undone: ${rewritten} record(s) back from ${m.to.worker}`,
    );
    await auditBestEffort(deps, 'migration', worker, {
      subject: 'control-plane',
      decision: 'migration_undone',
      worker,
      host: m.host,
      buildId: m.to.buildId,
    });
    return migration;
  });
}

/**
 * At start (main.ts), and best effort: a `moved` migration's rewrite is finished. Its records
 * already partly name the target, and the agent has moved every key; nothing but the rewrite is
 * left. A failure is logged; the agent's next `migrated` (the entry is still listed) tries again.
 */
export async function resumeMigrations(deps: CpDeps): Promise<void> {
  const s = deps.migrations;
  if (!s) return;
  for (const m of s.all()) {
    if (m.state !== 'moved') continue;
    try {
      await finishMigration(deps, s, m.worker);
    } catch (e) {
      console.error(
        `migration: ${m.worker}'s rewrite not resumed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** A report's keys: distinct workspace keys, at most MIGRATE_KEYS_MAX. */
function parseKeys(v: unknown): string[] {
  if (
    !Array.isArray(v) ||
    v.length > MIGRATE_KEYS_MAX ||
    !v.every((k) => typeof k === 'string' && KEY_RE.test(k)) ||
    new Set(v).size !== v.length
  )
    throw new CpError(
      'invalid_request',
      `a migrated report carries keys, distinct workspace keys matching ${KEY_RE}, at most ${MIGRATE_KEYS_MAX}`,
    );
  return v as string[];
}

const cut = (r: string) => [...r].slice(0, MIGRATE_REASON_MAX).join('');

/**
 * The agent's reports on its migration (D8, D10), POST /v1/hosts/{host}/workers/report with the
 * old worker's id as `worker`:
 * - `migrate_drained`: the old worker (or, undoing, the target's) drained and stopped; kept as
 *   `drainedAt`, once; in any other state, answered `recorded: null` and nothing changes;
 * - `migrated {keys, openLeases?}`: every key moved into the target's root. Accepted while the
 *   migration is `draining` (or `moved`, a repeat), the host heard within HOST_SILENT_S and the
 *   target's ownership record still naming the host at the migration's epoch; then `moved` with the
 *   keys, the rewrite, `done`. The record moved meanwhile: `failed`, `409 migration_refused stale`,
 *   and the agent moves the files back. `migrated {undo: true}`: the same for an undo (`undoing`),
 *   the records of the moved keys rewritten back, `undone`;
 * - `migrate_failed {reason}`: the agent rolled back (the files back, the old worker started):
 *   `failed`, and the old worker's sandboxes serve again at once. Undoing: the undo did not
 *   happen, the migration is `done` again with the reason. Refused (`moved`) once the rewrite began:
 *   the records then follow the files that moved.
 * Any `409 migration_refused` tells the agent to roll back what it moved.
 */
export async function migrationReport(
  deps: CpDeps,
  host: string,
  b: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const s = deps.migrations;
  const worker = typeof b.worker === 'string' ? b.worker : '';
  const m = s?.get(worker);
  if (!s || !m || m.host !== host)
    throw new CpError('not_found', `no migration of ${worker || 'that worker'} asked of this host`);
  const event = b.event as 'migrate_drained' | 'migrated' | 'migrate_failed';
  const undo = b.undo === true;
  const nowS = seconds(deps);
  if (event === 'migrate_drained') {
    // Progress only: one in another state (a repeat after `migrated`, say) changes nothing, and is
    // never a 409, which the agent would read as "move the files back".
    if (m.state !== (undo ? 'undoing' : 'draining'))
      return { status: 200, body: { recorded: null } };
    const { record } = await s.change(
      worker,
      (cur) => (cur!.drainedAt !== undefined ? cur! : { ...cur!, drainedAt: nowS }),
      `host:${host}`,
    );
    return { status: 200, body: { recorded: record ? event : null } };
  }
  if (event === 'migrate_failed') {
    if (typeof b.reason !== 'string' || b.reason === '')
      throw new CpError('invalid_request', 'a migrate_failed report carries a reason');
    const reason = cut(b.reason);
    if (m.state === 'moved')
      refuse('moved', `${worker}'s files are reported moved and its records are being rewritten`);
    if (m.state === 'draining' || m.state === 'undoing') {
      const undoing = m.state === 'undoing';
      await s.change(
        worker,
        (cur) =>
          cur!.state === m.state ? { ...cur!, state: undoing ? 'done' : 'failed', reason } : cur!,
        `host:${host}`,
      );
      // The old worker serves again (or, an undo failed, the target does): its 503 ends now.
      deps.wantedWake?.fire();
      await auditBestEffort(deps, 'hostWorkerReport', worker, {
        subject: `host:${host}`,
        decision: undoing ? 'migration_undo_failed' : 'migration_failed',
        worker,
        host,
        buildId: m.to.buildId,
        reason,
      });
      return { status: 200, body: { recorded: event } };
    }
    // Already failed, done or undone: a repeat of a report already taken.
    return { status: 200, body: { recorded: null } };
  }
  // migrated
  const want = undo ? 'undoing' : 'draining';
  const done = undo ? 'undone' : 'done';
  if (m.state === done) return { status: 200, body: { recorded: null } };
  if (!undo && m.state === 'moved') {
    await finishMigration(deps, s, worker);
    return { status: 200, body: { recorded: event } };
  }
  if (m.state !== want) refuse('not_open', `${worker}'s migration is ${m.state}, not ${want}`);
  const keys = undo ? (m.keys ?? []) : parseKeys(b.keys);
  if (!heard(deps, host))
    return failReport(
      deps,
      s,
      m,
      host,
      'host_silent',
      `host ${host} has sent no inventory for ${HOST_SILENT_S} s`,
    );
  const o = await ownerOf(deps, m.to.buildId);
  if (!o || o.host !== host || o.epoch !== m.to.ownerEpoch)
    return failReport(
      deps,
      s,
      m,
      host,
      'stale',
      `build ${m.to.buildId}'s ownership record names ${o ? `${o.host} at epoch ${o.epoch}` : 'no host'}, not ${host} at epoch ${m.to.ownerEpoch}: move the files back`,
    );
  if (undo) {
    await finishUndo(deps, s, worker);
    return { status: 200, body: { recorded: event } };
  }
  const openLeases =
    Number.isSafeInteger(b.openLeases) && (b.openLeases as number) >= 0
      ? (b.openLeases as number)
      : 0;
  await s.change(
    worker,
    (cur) => (cur!.state === 'draining' ? { ...cur!, state: 'moved', keys } : cur!),
    `host:${host}`,
  );
  console.error(
    `migration: ${worker} on ${host} moved ${keys.length} key(s) into ${m.to.worker} (${openLeases} open lease(s))`,
  );
  await finishMigration(deps, s, worker);
  return { status: 200, body: { recorded: event } };
}

/**
 * A `migrated` the control plane will not act on: the migration `failed` (an undo: `done` again,
 * its records untouched), and `409 migration_refused`, which tells the agent to move the files back.
 */
async function failReport(
  deps: CpDeps,
  s: MigrationStore,
  m: Migration,
  host: string,
  reason: 'stale' | 'host_silent',
  why: string,
): Promise<never> {
  const undoing = m.state === 'undoing';
  await s.change(
    m.worker,
    (cur) =>
      cur!.state === m.state ? { ...cur!, state: undoing ? 'done' : 'failed', reason } : cur!,
    `host:${host}`,
  );
  deps.wantedWake?.fire();
  await auditBestEffort(deps, 'hostWorkerReport', m.worker, {
    subject: 'control-plane',
    decision: undoing ? 'migration_undo_failed' : 'migration_failed',
    worker: m.worker,
    host,
    buildId: m.to.buildId,
    reason,
  });
  return refuse(reason, why);
}

export const MIGRATION_HANDLERS: Record<string, Handler> = {
  startMigration: async (ctx, deps) => startMigration(ctx, deps),

  listMigrations: async (ctx, deps) => {
    admin(ctx, deps, 'listing the migrations');
    return {
      status: 200,
      body: { migrations: (deps.migrations?.all() ?? []).map(view) },
    };
  },

  undoMigration: async (ctx, deps) => undoMigration(ctx, deps),
};
