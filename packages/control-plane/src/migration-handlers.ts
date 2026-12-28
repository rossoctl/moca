import { hostManaged, keptActive } from './activation.js';
import { HOST_ID_RE } from './host-config.js';
import { relayCurrent, type BuildOwner } from './build-owner.js';
import { inputsKey } from './replica-set.js';
import { CpError } from './errors.js';
import { HOST_SILENT_S } from './failover.js';
import { auditBestEffort, isAdmin, requireEnrolledPrincipal, seconds } from './handler-util.js';
import type { CpDeps, Handler, RequestCtx } from './handlers.js';
import {
  isOpen,
  KEY_RE,
  rollingForward,
  MIGRATE_GRACE_DEFAULT_S,
  MIGRATE_GRACE_MAX_S,
  MIGRATE_KEYS_MAX,
  MIGRATE_REASON_MAX,
  type Migration,
  type MigrationStore,
} from './migrations.js';
import { buildByRef, type TemplateBuild, type TemplateDoc } from './template-catalog.js';
import { templateUseLock } from './sandbox-handlers.js';
import type { TokenClaims } from './token.js';

/**
 * A declared worker's migration to a store build (host failover §10 item 6, plan 5 D8, D10):
 *
 *   POST /v1/admin/migrations                 starts one: `{worker, to?, host?, graceSeconds?}`
 *   GET  /v1/admin/migrations                 every migration, with its state
 *   POST /v1/admin/migrations/{worker}/undo   moves a done migration's keys back (D10)
 *   POST /v1/admin/migrations/{worker}/cancel  ends one before its files are reported moved
 *   POST /v1/admin/migrations/{worker}/abandon ends one whose host was lost, without its agent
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
  // Its old build retired (plan 5 Task 12): past the point of no return.
  'retired',
  // The undo's target worker older than the moved marks (final review I5).
  'target_too_old',
  // An abandon of a migration whose host is still heard (final review I4).
  'host_heard',
  // The agent's reports.
  'stale',
  'not_open',
  'moved',
  // A report of an attempt the migration no longer is (review S4): change nothing for it.
  'superseded',
  // A drain of a host an open migration's target is owned by (review S3): wait for it.
  'migration_open',
] as const;
export type MigrationRefusal = (typeof MIGRATION_REFUSALS)[number];

const WORKER_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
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

/**
 * Whether the host may still be alive, for an abandon (final re-review R2): heard within
 * HOST_SILENT_S, or not heard by this process yet while it started less than HOST_SILENT_S ago (Task
 * 2's startup grace: right after a restart every host looks silent, though none is).
 */
const mayBeHeard = (deps: CpDeps, host: string): boolean => {
  if (heard(deps, host)) return true;
  const nowS = seconds(deps);
  return deps.hosts?.get(host) === undefined && nowS - deps.hosts!.startTime(nowS) < HOST_SILENT_S;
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

/**
 * Refuses `retired` unless the old, declared build is still registered: once it is retired (D9 step
 * 7, plan 5 Task 12) it serves nothing again, so neither a migration from it nor an undo back to it
 * is started. The point of no return; the way back after it is a forward fix (D10).
 */
async function oldBuildLive(
  deps: CpDeps,
  from: { template: string; buildId: string },
  worker: string,
): Promise<void> {
  const doc = await deps.templates!.get(from.template);
  const b = doc?.builds.find((x) => x.buildId === from.buildId);
  if (b?.status !== 'registered')
    refuse(
      'retired',
      `${worker}'s build ${from.buildId} is ${b ? b.status : 'gone'}: past the point of no return (the build retired), the way back is a forward fix`,
    );
}

/**
 * `op` (a start's or an undo's change) under the old template's use lock, its build checked live
 * again there (oldBuildLive): a retire holds that lock from its migration check to its write. With
 * `to` (a start), under the target template's lock too (the fold's is another template; review
 * S4), the target checked still registered there (targetLive). The locks are taken in id order,
 * so two such changes never wait on each other crosswise; a retire takes one only.
 */
function underOldBuild<T>(
  deps: CpDeps,
  from: { template: string; buildId: string },
  worker: string,
  op: () => Promise<T>,
  to?: { template: string; buildId: string },
): Promise<T> {
  const lock = templateUseLock(deps.templates!);
  const ids = [...new Set([from.template, ...(to ? [to.template] : [])])].sort();
  const inner = async (): Promise<T> => {
    await oldBuildLive(deps, from, worker);
    if (to) await targetLive(deps, to, () => refuse('no_target', targetGone(to)));
    return op();
  };
  return ids.reduceRight<() => Promise<T>>((next, id) => () => lock.run(id, next), inner)();
}

const targetGone = (to: { template: string; buildId: string }): string =>
  `the target build ${to.buildId} of template '${to.template}' is retired or gone`;

/** Calls `gone` unless the migration's target build is still registered in the catalog. */
async function targetLive(
  deps: CpDeps,
  to: { template: string; buildId: string },
  gone: () => Promise<never> | never,
): Promise<void> {
  const doc = await deps.templates!.get(to.template);
  if (doc?.builds.find((x) => x.buildId === to.buildId)?.status !== 'registered') await gone();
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
  await oldBuildLive(deps, { template: from!.doc.id, buildId: from!.b.buildId }, worker);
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
    // A failed or undone migration replaced: the next attempt (review S4).
    attempt: (before?.attempt ?? 0) + 1,
  };
  const { record, migration } = await underOldBuild(
    deps,
    m.from,
    worker,
    () =>
      s.change(
        worker,
        (cur) => {
          // Again under the store's lock: a start that landed meanwhile is not replaced.
          if (cur && (isOpen(cur) || cur.state === 'done'))
            refuse(cur.state === 'done' ? 'done' : 'open', `${worker}'s migration is ${cur.state}`);
          if (s.all().some((x) => x.host === host && x.worker !== worker && isOpen(x)))
            refuse('host_busy', `host ${host} already migrates another worker`);
          return { ...m, attempt: (cur?.attempt ?? 0) + 1 };
        },
        p.sub,
      ),
    m.to,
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
 * The Hello capability of a worker that refuses a key moved out of its root while a stale token may
 * still route there (remote-worker vmpool moved.go CapabilityMovedMarksV1, pinned by a test that
 * reads that source).
 */
export const MOVED_MARKS_CAPABILITY = 'sbx:moved-marks-v1';

/**
 * Refuses `target_too_old` unless the target's worker, attached now, advertises the moved marks
 * (final review I5): an undo leaves a `.moved-<key>` mark in the target's root for each key it moves
 * out, and only a worker of this release refuses a stale token's Exec on such a key; an older one
 * makes it an empty workspace and reports its commands done into data no one reads again. Its
 * presence record is the relay's mirror of its Hello; unreadable, `503 redis_unavailable`.
 */
async function targetMarks(deps: CpDeps, m: Migration): Promise<void> {
  if (!deps.presence)
    refuse(
      'target_too_old',
      `no relay presence is read here, so ${m.to.worker}'s capabilities are not known: an undo needs a worker that advertises ${MOVED_MARKS_CAPABILITY}`,
    );
  let recs: Awaited<ReturnType<NonNullable<CpDeps['presence']>['list']>>;
  try {
    recs = await deps.presence!.list();
  } catch {
    throw new CpError('redis_unavailable', 'redis is not answering');
  }
  const r = recs.find((x) => x.sandboxId === m.to.worker);
  if (!r)
    refuse(
      'target_too_old',
      `${m.to.worker} is not attached, so its capabilities are not known: an undo needs it attached, advertising ${MOVED_MARKS_CAPABILITY}`,
    );
  if (!(r!.capabilities ?? []).includes(MOVED_MARKS_CAPABILITY))
    refuse(
      'target_too_old',
      `${m.to.worker} does not advertise ${MOVED_MARKS_CAPABILITY}: restart it on this release's microvm-worker before an undo`,
    );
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
  await oldBuildLive(deps, m.from, worker);
  if (deps.config.workerTokens !== true || !deps.buildOwners)
    refuse('worker_tokens_off', 'a migration needs worker tokens (SH_WORKER_TOKENS=1)');
  hostChecks(deps, s, m.host, worker);
  // A move of the target asked meanwhile (a done migration's target takes moves): its drain and
  // the undo's would both drain one worker (final review Minor 2). Cancel the move first.
  if (deps.hosts!.move(m.to.buildId))
    refuse(
      'draining',
      `build ${m.to.buildId} is being moved to another host: cancel the move first`,
    );
  await targetMarks(deps, m);
  const o = await ownerOf(deps, m.to.buildId);
  if (!o || o.host !== m.host)
    refuse(
      'stale',
      `build ${m.to.buildId}'s ownership record names ${o ? o.host : 'no host'}, not ${m.host}: its keys are no longer there to move back`,
    );
  const nowS = seconds(deps);
  // Under the old template's use lock, checked again: a retire of the old build holds it from its
  // check to its write (plan 5 Task 12), so an undo never starts on a build retired meanwhile.
  const { record, migration } = await underOldBuild(deps, m.from, worker, () =>
    s.change(
      worker,
      (cur) => {
        if (cur?.state !== 'done') refuse('not_done', `${worker}'s migration is ${cur?.state}`);
        // Again under the store's lock, as a start checks it: one migration of a host at a time.
        if (s.all().some((x) => x.host === m.host && x.worker !== worker && isOpen(x)))
          refuse('host_busy', `host ${m.host} already migrates another worker`);
        const { reason: _r, drainedAt: _d, movedBack: _b, undoEnded: _e, ...rest } = cur;
        return {
          ...rest,
          state: 'undoing',
          since: nowS,
          by: p.sub,
          to: { ...cur.to, ownerEpoch: o!.epoch },
          attempt: cur.attempt + 1,
        };
      },
      p.sub,
    ),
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
 * The wanted answer's `migrate` for `host` (D8, D10, review M2): its migration while the agent has
 * a step to take, a report to make or an outcome to acknowledge, with its `state` and `attempt`:
 * `draining`, `moved` (re-send `migrated` until it is answered), `undoing` (with the keys to move
 * back), and `done` or `undone` until the agent acknowledges that attempt (`migrate_ack`). So once
 * the agent sent `migrated` the entry never leaves without its outcome: it leaves before only when
 * the migration failed or was cancelled before `moved`, which is the agent's cue to roll back.
 * Empty when none.
 *
 * An undo's entry (`undoing`) also carries `toOwner`, the target build's ownership record as read
 * now (`{host, epoch}`, null when there is none; absent when it cannot be read): the agent moves
 * keys out of the target's root only while it names this host at the entry's `ownerEpoch`, the
 * epoch the undo began with (final review I3). Once a crash takeover moved the target to another
 * host, that host's worker serves the root, and the keys stay forward, where the records point.
 */
export async function migrateEntries(
  deps: CpDeps,
  host: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const m of deps.migrations?.all() ?? []) {
    if (m.host !== host || !(isOpen(m) || awaitingAck(m))) continue;
    out.push({ ...migrateEntry(m), ...(m.state === 'undoing' ? await toOwnerOf(deps, m) : {}) });
  }
  return out;
}

/** `{toOwner}` for an undo's entry: the record now, null for none; nothing when it is unreadable. */
async function toOwnerOf(deps: CpDeps, m: Migration): Promise<Record<string, unknown>> {
  if (!deps.buildOwners) return {};
  try {
    const o = await deps.buildOwners.get(m.to.buildId);
    return { toOwner: o ? { host: o.host, epoch: o.epoch } : null };
  } catch {
    // Unknown: the agent moves nothing out of the target's root until it is known.
    return {};
  }
}

function migrateEntry(m: Migration): Record<string, unknown> {
  const undo = m.state === 'undoing' || m.state === 'undone' || m.undoEnded === true;
  // An undo that ended early (re-review M-B): roll it forward, with these keys, then ack.
  const keyed = m.state === 'undoing' || (m.state === 'done' && m.undoEnded === true);
  return {
    worker: m.worker,
    toWorker: m.to.worker,
    toBuild: m.to.buildId,
    ownerEpoch: m.to.ownerEpoch,
    graceSeconds: m.graceSeconds,
    since: m.since,
    attempt: m.attempt,
    state: m.state,
    undo,
    ...(m.state === 'done' && m.undoEnded === true ? { outcome: 'undo_ended' } : {}),
    ...(keyed ? { keys: m.keys ?? [] } : {}),
  };
}

/** A `done` or `undone` migration whose attempt the agent has not acknowledged yet. */
const awaitingAck = (m: Migration): boolean =>
  (m.state === 'done' || m.state === 'undone') && m.acked !== m.attempt;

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
    // The Moca Pi sessions whose workspace was on the old worker follow too (review M1), each by
    // one conditional script that moves its build index entry with it, so its turns run on the
    // target's worker, where its key is. Which sessions (re-review 2, M-D) is fixed once, before any
    // is repinned (sessionsToRepin), so a resumed rewrite and the undo act on the same set.
    const set = await sessionsToRepin(deps, s, worker);
    let repinned = 0;
    for (const sid of set) {
      if (
        await deps.index.repinSession(
          sid,
          { buildId: m.from.buildId, template: m.from.template },
          { buildId: m.to.buildId, template: m.to.template },
        )
      )
        repinned++;
      // Its data-plane affinity follows its files (final review I2): its next turn goes to the
      // target's worker, not to a reset after the stopped old worker's grace.
      await deps.index.pointAffinity(sid, m.worker, m.to.worker);
    }
    const { migration } = await s.change(
      worker,
      (cur) => (cur?.state === 'moved' ? { ...cur, state: 'done' } : cur!),
      'control-plane',
    );
    console.error(
      `migration: ${worker} on ${m.host} done: ${rewritten} record(s) rewritten and ${repinned} session(s) repinned to ${m.to.worker} (${m.to.template} ${m.to.buildId})`,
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
 * The sessions a `moved` migration repins (re-review 2, M-D), stored as its `sessions` the first
 * time (under the lock, before any is repinned), read back after that. Of the old worker's own
 * template, the data plane placed a session pinned to its imported build by template, so it may
 * live on a replica already: only those whose key (their id) the agent moved, each read, no scan.
 * Folded into another template (`default-w2` into `default`), the old worker was the template's
 * only worker: every session pinned to the old build, or of the old template with no build, found
 * by the build index and a bounded scan.
 */
async function sessionsToRepin(deps: CpDeps, s: MigrationStore, worker: string): Promise<string[]> {
  const m = s.get(worker)!;
  if (m.sessions !== undefined) return m.sessions;
  const fold = m.from.template !== m.to.template;
  const candidates = fold
    ? new Set([
        ...(await deps.index.sessionsOnBuild(m.from.buildId)),
        ...(await deps.index.scanSessionIds()),
      ])
    : new Set(m.keys ?? []);
  const set: string[] = [];
  for (const sid of candidates) {
    const r = await deps.index.get(sid);
    if (!r) continue;
    const pinned = r.sandboxBuildId === m.from.buildId;
    const unpinned = !r.sandboxBuildId && r.sandboxTemplate === m.from.template;
    if (pinned || unpinned) set.push(sid);
  }
  const { migration } = await s.change(
    worker,
    (cur) =>
      cur?.state === 'moved' && cur.sessions === undefined ? { ...cur, sessions: set } : cur!,
    'control-plane',
  );
  return migration.sessions ?? set;
}

/**
 * The rewrite back of an undo (D10): only the records whose workspace key the migration moved
 * (its `keys`) and that name the target's worker now; a sandbox created on the target since keeps
 * it. Then `undone`.
 */
function finishUndo(deps: CpDeps, s: MigrationStore, worker: string): Promise<Migration> {
  return once(s, worker, async () => {
    const m = s.get(worker)!;
    if (m.state !== 'undoing' || m.movedBack !== true) return m;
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
    // The sessions the migration repinned (its `sessions`; a migration from before re-review 2 has
    // none, and then its moved keys, a session's key being its id), pinned back to the old build and
    // template (review M1); one created on the target since keeps it.
    let repinned = 0;
    for (const sid of m.sessions ?? keys) {
      if (
        await deps.index.repinSession(
          sid,
          { buildId: m.to.buildId, template: '' },
          { buildId: m.from.buildId, template: m.from.template },
        )
      )
        repinned++;
      // And its affinity back to the old worker (final review I2): pinned back to an `imported:`
      // build, which selects by template alone, it would otherwise follow its affinity to the
      // replica, still attached and of the same template, whose mark refuses the key.
      await deps.index.pointAffinity(sid, m.to.worker, m.worker);
    }
    const { migration } = await s.change(
      worker,
      (cur) => {
        const { movedBack: _b, ...rest } = cur!;
        return cur?.state === 'undoing' ? { ...rest, state: 'undone' } : cur!;
      },
      'control-plane',
    );
    console.error(
      `migration: ${worker} on ${m.host} undone: ${rewritten} record(s) and ${repinned} session(s) back from ${m.to.worker}`,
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
    const back = m.state === 'undoing' && m.movedBack === true;
    if (m.state !== 'moved' && !back) continue;
    try {
      if (back) await finishUndo(deps, s, m.worker);
      else await finishMigration(deps, s, m.worker);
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
 * The agent's reports on its migration (D8, D10; the contract as amended by the Task 8 review, M2
 * and S4), POST /v1/hosts/{host}/workers/report with the old worker's id as `worker` and the wanted
 * entry's `attempt`. A report of another attempt changes nothing: `migrated` is refused
 * `superseded` (do nothing for it), the others answer `recorded: null`.
 * - `migrate_drained`: the old worker (or, undoing, the target's) drained and stopped; kept as
 *   `drainedAt`, once; in any other state, `recorded: null` and nothing changes;
 * - `migrated {keys, openLeases?}`: every key moved into the target's root. Taken while the
 *   migration is `draining`, the host heard within HOST_SILENT_S and the target's ownership record
 *   still naming the host at the entry's epoch; then `moved` with the keys, the rewrite, `done`. A
 *   repeat while `moved` finishes the rewrite; one once `done` answers `recorded: null`.
 *   `migrated {undo: true}`: the same for an undo (`undoing`), the moved keys' records rewritten
 *   back, `undone`. The answers: 200 (or `503 redis_unavailable`, then send it again) means keep
 *   the files where they now are; `409 migration_refused` with `stale` or `host_silent` (the
 *   migration is then `failed`, an undo's `done` again) or `not_open` means move them back;
 *   `superseded` means do nothing;
 * - `migrate_failed {reason}`: the agent rolled back (the files back, the old worker started):
 *   `failed`, and the old worker's sandboxes serve again at once; undoing, the undo did not happen
 *   and the migration is `done` again. Refused `moved` once the rewrite began: keep the files, the
 *   records follow them;
 * - `migrate_ack`: the agent has the `done` or `undone` entry's outcome; the entry leaves the
 *   answer. Otherwise `recorded: null`.
 * After sending `migrated`, the agent never rolls back for an entry that left the answer: it sends
 * the report again and follows the answer.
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
  if (!Number.isSafeInteger(b.attempt) || (b.attempt as number) < 1)
    throw new CpError('invalid_request', "a migration's report carries its entry's attempt");
  const event = b.event as 'migrate_drained' | 'migrated' | 'migrate_failed' | 'migrate_ack';
  const nullAnswer = { status: 200, body: { recorded: null } };
  if (b.attempt !== m.attempt) {
    if (event === 'migrated')
      refuse(
        'superseded',
        `attempt ${String(b.attempt)} of ${worker}'s migration is replaced by attempt ${m.attempt}`,
      );
    return nullAnswer;
  }
  const undo = b.undo === true;
  const nowS = seconds(deps);
  if (event === 'migrate_ack') {
    if (!awaitingAck(m)) return nullAnswer;
    // Checked again under the store's lock: an undo started meanwhile is a newer attempt, never
    // acknowledged by this one's ack (PR #1457 review).
    const { record } = await s.change(
      worker,
      (cur) =>
        cur!.attempt !== b.attempt || !awaitingAck(cur!) ? cur! : { ...cur!, acked: cur!.attempt },
      `host:${host}`,
    );
    return { status: 200, body: { recorded: record ? event : null } };
  }
  if (event === 'migrate_drained') {
    // Progress only: one in another state (a repeat after `migrated`, say) changes nothing, and is
    // never a 409, which the agent would read as "move the files back".
    if (m.state !== (undo ? 'undoing' : 'draining')) return nullAnswer;
    const { record } = await s.change(
      worker,
      (cur) =>
        cur!.drainedAt !== undefined ||
        cur!.attempt !== b.attempt ||
        cur!.state !== (undo ? 'undoing' : 'draining')
          ? cur!
          : { ...cur!, drainedAt: nowS },
      `host:${host}`,
    );
    return { status: 200, body: { recorded: record ? event : null } };
  }
  if (event === 'migrate_failed') {
    if (typeof b.reason !== 'string' || b.reason === '')
      throw new CpError('invalid_request', 'a migrate_failed report carries a reason');
    const reason = cut(b.reason);
    if (m.state === 'moved' || m.movedBack === true)
      refuse('moved', `${worker}'s files are reported moved and its records are being rewritten`);
    if (m.state === 'draining' || m.state === 'undoing') {
      await endAttempt(deps, s, m, `host:${host}`, reason);
      return { status: 200, body: { recorded: event } };
    }
    // Already failed, done or undone: a repeat of a report already taken.
    return nullAnswer;
  }
  // migrated
  const want = undo ? 'undoing' : 'draining';
  const done = undo ? 'undone' : 'done';
  if (m.state === done) return nullAnswer;
  if (!undo && m.state === 'moved') {
    await finishMigration(deps, s, worker);
    return { status: 200, body: { recorded: event } };
  }
  if (undo && m.state === 'undoing' && m.movedBack === true)
    return finishUndoReport(deps, s, worker, event);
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
    // As `moved` for a migration (re-review M-A): the rewrite back begins only once this lands,
    // and from then nothing cancels or fails the undo.
    await s.change(
      worker,
      (cur) => {
        if (cur?.state === 'undoing' && cur.attempt === m.attempt && cur.movedBack === true)
          return cur;
        if (cur?.state !== 'undoing' || cur.attempt !== m.attempt)
          refuse('not_open', `${worker}'s undo is ${cur?.state}: move the keys forward again`);
        return { ...cur, movedBack: true };
      },
      `host:${host}`,
    );
    return finishUndoReport(deps, s, worker, event);
  }
  const openLeases =
    Number.isSafeInteger(b.openLeases) && (b.openLeases as number) >= 0
      ? (b.openLeases as number)
      : 0;
  // The transition under the store's lock is the decision (re-review M-A): a cancel, or another
  // attempt, that landed while the ownership read was awaited leaves no `moved` to take, and the
  // agent is told to move the files back.
  // Under the target template's lock, the target checked still registered (review S4): a records
  // rewrite never points at a retired build; the agent is told to move the files back.
  await templateUseLock(deps.templates!).run(m.to.template, async () => {
    if (deps.migrations?.get(worker)?.state === 'draining')
      await targetLive(deps, m.to, () =>
        failReport(deps, s, m, host, 'stale', `${targetGone(m.to)}: move the files back`),
      );
    await s.change(
      worker,
      (cur) => {
        // A same-attempt `migrated` that landed first (re-review 2, M-C): the files are reported
        // moved either way, so this one succeeds too, and finishes the rewrite below.
        if (cur?.state === 'moved' && cur.attempt === m.attempt) return cur;
        if (cur?.state !== 'draining' || cur.attempt !== m.attempt)
          refuse('not_open', `${worker}'s migration is ${cur?.state}: move the files back`);
        return { ...cur, state: 'moved', keys };
      },
      `host:${host}`,
    );
  });
  console.error(
    `migration: ${worker} on ${host} moved ${keys.length} key(s) into ${m.to.worker} (${openLeases} open lease(s))`,
  );
  await finishMigration(deps, s, worker);
  return { status: 200, body: { recorded: event } };
}

/**
 * An attempt ended before `moved` (the agent's `migrate_failed`, an admin's cancel): a migration
 * `failed`, an undo `done` again, with the reason; its 503 ends at once (the old worker serves
 * again, or, an undo ended, the target does), and the entry leaves the answer (an undo's comes back
 * as `done`, to acknowledge), which tells the agent to roll back.
 */
async function endAttempt(
  deps: CpDeps,
  s: MigrationStore,
  m: Migration,
  subject: string,
  reason: string,
  /** A cancel is refused if the attempt changed meanwhile; an agent's report changes nothing. */
  changed: 'refuse' | 'quiet' = 'quiet',
): Promise<Migration> {
  const undoing = m.state === 'undoing';
  const { record, migration } = await s.change(
    m.worker,
    (cur) => {
      // Decided under the lock (re-review M-A): a `moved` or `movedBack` that landed after the
      // caller's read means the records follow the files now, and the attempt is not ended.
      if (cur!.state === 'moved' || cur!.movedBack === true)
        refuse(
          'moved',
          `${m.worker}'s files are reported moved and its records are being rewritten`,
        );
      if (cur!.state !== m.state || cur!.attempt !== m.attempt) {
        if (changed === 'refuse')
          refuse('not_open', `${m.worker}'s migration is ${cur!.state}: nothing to cancel`);
        return cur!;
      }
      return {
        ...cur!,
        state: undoing ? 'done' : 'failed',
        reason,
        ...(undoing ? { undoEnded: true as const } : {}),
      };
    },
    subject,
  );
  if (record === null) return migration;
  deps.wantedWake?.fire();
  await auditBestEffort(deps, 'migration', m.worker, {
    subject,
    decision:
      reason === 'cancelled'
        ? 'migration_cancelled'
        : undoing
          ? 'migration_undo_failed'
          : 'migration_failed',
    worker: m.worker,
    host: m.host,
    buildId: m.to.buildId,
    reason,
  });
  return migration;
}

/**
 * An admin's cancel (review S2): only before `moved` (`draining`, or an undo's `undoing`). The
 * migration is `failed` (an undo: `done` again) with reason `cancelled`, and its entry leaves the
 * answer, so the agent rolls back what it moved. Once `moved`, too late (`moved`): the records
 * follow the files; undo it once `done`.
 */
async function cancelMigration(
  ctx: RequestCtx,
  deps: CpDeps,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'cancelling a migration');
  const s = store(deps);
  const worker = ctx.params.worker ?? '';
  const m = s.get(worker);
  if (!m) throw new CpError('not_found', `no migration of ${worker}`);
  if (m.state === 'moved' || m.movedBack === true)
    refuse('moved', `${worker}'s files are reported moved: undo the migration once it is done`);
  if (m.state !== 'draining' && m.state !== 'undoing')
    refuse('not_open', `${worker}'s migration is ${m.state}: nothing to cancel`);
  const migration = await endAttempt(deps, s, m, p.sub, 'cancelled', 'refuse');
  return { status: 200, body: { migration: view(migration) } };
}

/**
 * An admin's abandon (final review I4): the migration's host is lost for good (silent past
 * HOST_SILENT_S) mid-migration (`draining`) or mid-undo (`undoing` before its keys were reported
 * back, or an undo ended early and not yet rolled forward), and no agent will ever take a step or
 * acknowledge it. It ends the migration without the agent and releases its 503: a migration is
 * `failed`; an undo is `done` (`undoEnded`) and acknowledged, as is one already ended early. The
 * records are left as they are: a forward migration's name the old worker (its files on the lost
 * host, but for keys already moved into the target's shared root, which no record names), an
 * undo's the target. `movedBack`, the keys the admin found moved back (their `.moved-<key>` mark in
 * the target's shared root: their files are on the lost host now), is recorded with it; without
 * it, the answer lists every moved key for the operator to check (`check`). Should the host come
 * back, its agent finds no entry, and rolls back what it moved (a migration) or forward (an undo),
 * which the records then match. Audited `migration_abandoned`.
 */
async function abandonMigration(
  ctx: RequestCtx,
  deps: CpDeps,
): Promise<{ status: number; body: unknown }> {
  const p = admin(ctx, deps, 'abandoning a migration');
  const s = store(deps);
  const worker = ctx.params.worker ?? '';
  const body = ctx.body ?? {};
  if (!isPlainObject(body) || !Object.keys(body).every((k) => k === 'movedBack'))
    throw new CpError('invalid_request', 'the body is a JSON object with movedBack only');
  const m = s.get(worker);
  if (!m) throw new CpError('not_found', `no migration of ${worker}`);
  const undoing = m.state === 'undoing' || rollingForward(m);
  let movedBack: string[] | undefined;
  if (body.movedBack !== undefined) {
    const keys = new Set(m.keys ?? []);
    if (
      !undoing ||
      !Array.isArray(body.movedBack) ||
      !body.movedBack.every((k) => typeof k === 'string' && keys.has(k)) ||
      new Set(body.movedBack).size !== body.movedBack.length
    )
      throw new CpError(
        'invalid_request',
        "movedBack is for an undo only: distinct keys of the migration's own (its `keys`)",
      );
    movedBack = body.movedBack as string[];
  }
  if (m.state === 'moved' || m.movedBack === true)
    refuse(
      'moved',
      `${worker}'s files are reported moved: its rewrite needs no host, and finishes`,
    );
  if (m.state !== 'draining' && !undoing)
    refuse('not_open', `${worker}'s migration is ${m.state}: nothing waits on its host`);
  const nowS = seconds(deps);
  const abandoned = { at: nowS, by: p.sub, ...(movedBack ? { movedBack } : {}) };
  const { migration } = await s.change(
    worker,
    (cur) => {
      // Decided under the lock: a report or a cancel that landed meanwhile wins.
      if (cur?.attempt !== m.attempt || cur.state !== m.state || cur.movedBack === true)
        refuse('not_open', `${worker}'s migration is ${cur?.state} now: read it again`);
      // Under the lock (final re-review R3), so an inventory that landed meanwhile counts.
      if (mayBeHeard(deps, m.host))
        refuse(
          'host_heard',
          `host ${m.host} was heard within ${HOST_SILENT_S} s, or this control plane started less than ${HOST_SILENT_S} s ago and has not heard it yet: cancel the migration instead, and its agent rolls back`,
        );
      if (cur.state === 'draining')
        return { ...cur, state: 'failed', reason: 'abandoned', abandoned };
      return {
        ...cur,
        state: 'done',
        undoEnded: true,
        reason: cur.state === 'undoing' ? 'abandoned' : (cur.reason ?? 'abandoned'),
        acked: cur.attempt,
        abandoned,
      };
    },
    p.sub,
  );
  deps.wantedWake?.fire();
  const check = m.state === 'draining' ? null : movedBack ? [] : (m.keys ?? []);
  await auditBestEffort(deps, 'abandonMigration', worker, {
    subject: p.sub,
    decision: 'migration_abandoned',
    worker,
    host: m.host,
    buildId: m.to.buildId,
    reason: `abandoned while ${m.state}${movedBack ? `, ${movedBack.length} key(s) moved back` : ''}`,
  });
  return {
    status: 200,
    body: {
      migration: view(migration),
      check,
      note:
        m.state === 'draining'
          ? `the records still name ${worker}, on the lost host ${m.host}; keys its agent had moved into ${m.to.worker}'s shared root are named by no record: check that root for them`
          : movedBack
            ? `the records stay on ${m.to.worker}; ${movedBack.length} key(s) recorded as moved back to the lost host ${m.host}`
            : `the records stay on ${m.to.worker}; check its shared root for a .moved-<key> mark of each key in check: a key with one went back to the lost host ${m.host}`,
    },
  };
}

/**
 * An undo's `migrated` once its `movedBack` landed: the rewrite back, then 200 only if it ran to
 * `undone` (re-review M-A); a rewrite cut short answers its 503 and is finished by the next report
 * or the next start.
 */
async function finishUndoReport(
  deps: CpDeps,
  s: MigrationStore,
  worker: string,
  event: string,
): Promise<{ status: number; body: unknown }> {
  const after = await finishUndo(deps, s, worker);
  // Not reached (movedBack landed for this attempt, and nothing ends it after): a retry, never a
  // "move the keys forward", which the records may no longer agree with.
  if (after.state !== 'undone')
    throw new CpError(
      'redis_unavailable',
      `${worker}'s undo rewrite is not finished (${after.state}): send the report again`,
    );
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
  await endAttempt(deps, s, m, `host:${host}`, reason);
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

  cancelMigration: async (ctx, deps) => cancelMigration(ctx, deps),

  abandonMigration: async (ctx, deps) => abandonMigration(ctx, deps),
};
