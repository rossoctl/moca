import { randomUUID } from 'node:crypto';
import { HOST_ID_RE } from './host-config.js';
import { readFileSync } from 'node:fs';
import { open as openFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { CpError } from './errors.js';
import type { ProvenanceStore } from './provenance.js';

/**
 * The migration of a declared template's worker to a store build (host failover §10 item 6, plan 5
 * D8, D10): one old, operator-installed static worker at a time, its sandboxes' workspaces and lease
 * state moved by its host's agent into the target build's shared root, then their records rewritten
 * to name the target. The control plane decides, the agent moves, and the records follow the files:
 * a record names the target only once the agent reported every key moved.
 *
 * The record lives in the template store (SH_PROVENANCE_DIR) as migrations.json, beside hosts.json,
 * keyed by the old worker's id, and each change is a `migration` record on the old template's
 * provenance stream. The control plane is its only writer: it is read once at start (a malformed
 * file fails the start) and kept in memory after that, so the mint's, the create's and the
 * activation's `503 host_unavailable` with `migrating` are answered from memory, with no Redis read.
 */

/**
 * `draining`: asked of the host (its wanted answer lists `migrate`); the old worker is drained,
 * stopped and its files moved. `moved`: the agent reported every key moved; the records are being
 * rewritten (resumed at start). `done`: every record names the target. `failed`: the agent rolled
 * back (or the control plane refused its report): the old worker serves again. `undoing`: an
 * admin's undo of a done migration (D10), the moved keys going back. `undone`: they are back.
 */
export type MigrationState = 'draining' | 'moved' | 'done' | 'failed' | 'undoing' | 'undone';

export const MIGRATION_STATES: readonly MigrationState[] = [
  'draining',
  'moved',
  'done',
  'failed',
  'undoing',
  'undone',
];

export interface Migration {
  /** The old, declared worker: the migration's key. */
  worker: string;
  /** The host the old worker runs on, which moves its files. */
  host: string;
  /** The old worker's template and build (an imported build's id). */
  from: { template: string; buildId: string };
  /**
   * The target: a host-managed build whose ownership record names `host`, at `ownerEpoch` when the
   * migration (or its undo) began.
   */
  to: { template: string; buildId: string; worker: string; ownerEpoch: number };
  /** How long the old worker lets its Execs in flight finish before it cuts them, seconds. */
  graceSeconds: number;
  /** Epoch seconds the migration (or its undo) began: its 503's `until` counts from it. */
  since: number;
  /** The admin who asked (the migration, or its undo). */
  by: string;
  state: MigrationState;
  /** The workspace keys the agent reported moved (`migrated`): what an undo moves back. */
  keys?: string[];
  /** Why it failed, or why an undo did not happen. */
  reason?: string;
  /** Epoch seconds the agent reported the old worker drained and stopped (`migrate_drained`). */
  drainedAt?: number;
  /**
   * The attempt: 1 at the worker's first start, one more at each start (a failed or undone one
   * replaced) and each undo. The wanted entry carries it and every report must name it, so a late
   * report of a replaced attempt changes nothing (review S4).
   */
  attempt: number;
  /**
   * The attempt whose `done` or `undone` the agent acknowledged (`migrate_ack`): until then the
   * entry stays listed with its state, so the agent never reads its absence as a rollback once it
   * sent `migrated` (review M2).
   */
  acked?: number;
  /**
   * Undoing: the agent reported every key moved back and the records' rewrite back has begun
   * (re-review M-A). From then the undo is no longer cancelled or failed: the records follow the
   * files, as `moved` is for a migration.
   */
  movedBack?: true;
  /**
   * `done` again because its undo ended early (a cancel, `migrate_failed`, `stale` or
   * `host_silent` while undoing; re-review M-B): the wanted entry says `outcome: undo_ended`, and
   * the agent rolls the undo forward (the keys back into the target's root, the old unit stopped)
   * before acknowledging it.
   */
  undoEnded?: true;
  /**
   * The Moca Pi sessions the migration repins (re-review 2, M-D), fixed once, while `moved`, before
   * any is repinned, so a resumed rewrite and the undo act on the same set: of the old template, the
   * sessions whose key (their id) the agent moved; for a fold into another template, every session
   * pinned to the old build or of the old template with no build (its only worker was the old one).
   */
  sessions?: string[];
  /**
   * An admin's abandon (final review I4): the migration's host was lost for good mid-migration or
   * mid-undo, and the migration was ended without its agent: when, by whom, and the keys the admin
   * found moved back (their `.moved-<key>` mark in the target's shared root), now on the lost
   * host's disk. The records were left as they were.
   */
  abandoned?: { at: number; by: string; movedBack?: string[] };
  /**
   * Epoch seconds it reached its state `done`, `failed` or `undone` (stamped by the store at the
   * change; absent while open, and from a record written before it was kept): the operator view
   * lists an ended migration for MIGRATION_VIEW_KEEP_S from it.
   */
  endedAt?: number;
}

/** The states in which a migration has ended (its endedAt stamped). */
const endedState = (s: MigrationState): boolean => s === 'done' || s === 'failed' || s === 'undone';

/** A migration's close bound past its grace, s: the drain's 90 and a move pass (plan 5). */
export const MIGRATE_CLOSE_S = 180;
/** The Retry-After of a migrating sandbox's 503, s. */
export const MIGRATE_RETRY_S = 5;
/** A migration's grace when the request sets none, and its largest. */
export const MIGRATE_GRACE_DEFAULT_S = 60;
export const MIGRATE_GRACE_MAX_S = 3600;
/** The `stuck` of a migrating sandbox's 503 past its migration's due time. */
export const MIGRATION_OVERDUE = 'migration_overdue';
/** The Retry-After of a migrating sandbox's 503 past its due time, s (the stuck builds'). */
export const MIGRATE_OVERDUE_RETRY_S = 30;
/** The most workspace keys one `migrated` report carries. */
export const MIGRATE_KEYS_MAX = 100_000;
/** The longest reason kept, in characters (code points). */
export const MIGRATE_REASON_MAX = 200;

/** The states in which a migration is open: asked of its host, or being written. */
export const isOpen = (m: Migration): boolean =>
  m.state === 'draining' || m.state === 'moved' || m.state === 'undoing';

/**
 * An undo ended early, its outcome not yet acknowledged (re-review M-B and 2): the agent is rolling
 * it forward, the moved keys going back into the target's root, so those keys still answer 503.
 */
export const rollingForward = (m: Migration): boolean =>
  m.state === 'done' && m.undoEnded === true && m.acked !== m.attempt;

/** The old worker's sandboxes answer 503 `migrating`: every record naming it (D8). */
export const migratingFrom = (m: Migration): boolean =>
  m.state === 'draining' || m.state === 'moved';

const WORKER_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A workspace key, as the worker's checkKey admits it: a sandbox id or another safe name. */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEYS = new Set([
  'worker',
  'host',
  'from',
  'to',
  'graceSeconds',
  'since',
  'by',
  'state',
  'keys',
  'reason',
  'drainedAt',
  'attempt',
  'acked',
  'movedBack',
  'undoEnded',
  'sessions',
  'endedAt',
  'abandoned',
]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, lo: number, hi: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;
const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function isMigration(v: unknown): v is Migration {
  if (!isPlainObject(v) || !Object.keys(v).every((k) => KEYS.has(k))) return false;
  const from = v.from;
  const to = v.to;
  return (
    typeof v.worker === 'string' &&
    WORKER_ID_RE.test(v.worker) &&
    typeof v.host === 'string' &&
    HOST_ID_RE.test(v.host) &&
    isPlainObject(from) &&
    isStr(from.template) &&
    isStr(from.buildId) &&
    isPlainObject(to) &&
    isStr(to.template) &&
    isStr(to.buildId) &&
    typeof to.worker === 'string' &&
    WORKER_ID_RE.test(to.worker) &&
    isInt(to.ownerEpoch, 0, Number.MAX_SAFE_INTEGER) &&
    isInt(v.graceSeconds, 0, MIGRATE_GRACE_MAX_S) &&
    isInt(v.since, 0, Number.MAX_SAFE_INTEGER) &&
    typeof v.by === 'string' &&
    (MIGRATION_STATES as readonly unknown[]).includes(v.state) &&
    (v.keys === undefined ||
      (Array.isArray(v.keys) && v.keys.every((k) => typeof k === 'string' && KEY_RE.test(k)))) &&
    (v.reason === undefined || typeof v.reason === 'string') &&
    (v.drainedAt === undefined || isInt(v.drainedAt, 0, Number.MAX_SAFE_INTEGER)) &&
    isInt(v.attempt, 1, Number.MAX_SAFE_INTEGER) &&
    (v.acked === undefined || isInt(v.acked, 1, Number.MAX_SAFE_INTEGER)) &&
    (v.movedBack === undefined || v.movedBack === true) &&
    (v.undoEnded === undefined || v.undoEnded === true) &&
    (v.sessions === undefined ||
      (Array.isArray(v.sessions) && v.sessions.every((k) => typeof k === 'string' && k !== ''))) &&
    (v.endedAt === undefined || isInt(v.endedAt, 0, Number.MAX_SAFE_INTEGER)) &&
    (v.abandoned === undefined || isAbandoned(v.abandoned))
  );
}

function isAbandoned(v: unknown): boolean {
  return (
    isPlainObject(v) &&
    Object.keys(v).every((k) => k === 'at' || k === 'by' || k === 'movedBack') &&
    isInt(v.at, 0, Number.MAX_SAFE_INTEGER) &&
    typeof v.by === 'string' &&
    (v.movedBack === undefined ||
      (Array.isArray(v.movedBack) &&
        v.movedBack.every((k) => typeof k === 'string' && KEY_RE.test(k))))
  );
}

interface MigrationsDoc {
  migrations: Record<string, Migration>;
}

function isMigrationsDoc(v: unknown): v is MigrationsDoc {
  return (
    isPlainObject(v) &&
    Object.keys(v).every((k) => k === 'migrations') &&
    isPlainObject(v.migrations) &&
    Object.entries(v.migrations).every(([w, m]) => isMigration(m) && m.worker === w)
  );
}

/** A copy, so no caller holds the store's own object. */
const copyOf = (m: Migration): Migration => structuredClone(m);

/** The migrations store on the template store's directory: migrations.json, a record per change. */
export class MigrationStore {
  private readonly path: string;
  private readonly provenance: ProvenanceStore;
  /** Epoch ms, for endedAt. */
  private readonly now: () => number;
  private pending: Promise<unknown> = Promise.resolve();
  private doc: MigrationsDoc;

  /**
   * Reads migrations.json at once (a missing file is an empty store). A file of the wrong shape
   * fails the start, naming the file: answering no 503 for a migration in progress would let a
   * sandbox reach a worker whose files are moving, and forgetting a `moved` one would leave its
   * records half rewritten.
   */
  constructor(opts: { dir: string; provenance: ProvenanceStore; now?: () => number }) {
    this.path = join(opts.dir, 'migrations.json');
    this.provenance = opts.provenance;
    this.now = opts.now ?? Date.now;
    let raw: string | undefined;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (raw === undefined) {
      this.doc = { migrations: {} };
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${this.path} is not valid JSON`);
    }
    if (!isMigrationsDoc(parsed)) throw new Error(`${this.path} is invalid`);
    this.doc = parsed;
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.pending.then(op, op);
    this.pending = next.catch(() => undefined);
    return next;
  }

  /** One old worker's migration, if any. */
  get(worker: string): Migration | undefined {
    const m = this.doc.migrations[worker];
    return m && copyOf(m);
  }

  /** Every migration, by old worker id. */
  all(): Migration[] {
    return Object.values(this.doc.migrations)
      .map(copyOf)
      .sort((a, b) => (a.worker < b.worker ? -1 : 1));
  }

  /**
   * The migrations a sandbox's 503 reads, from memory: those whose old worker answers `migrating`
   * (draining, moved), and those being undone (their keys answer it on the target's worker).
   */
  refusing(): Migration[] {
    return Object.values(this.doc.migrations).filter(
      (m) => migratingFrom(m) || m.state === 'undoing',
    );
  }

  /** Each migration's keys as a set, for refusalFor: built once per stored migration object. */
  private readonly keySets = new WeakMap<Migration, ReadonlySet<string>>();

  /**
   * The migration a sandbox or a build answers `503 migrating` for (D8, D10), from memory, or
   * undefined: the hot path of every mint, create and activation, so it reads no Redis and copies
   * nothing it does not return.
   * - a record (`wsk` given) whose worker is a draining or moved migration's old worker; or, being
   *   undone, on the target's worker, whose worker the agent drains to move the keys back (every
   *   such record, a sandbox made there since included: Task 8 review S5);
   * - a build (no `wsk`: a create, an activation) whose worker is a draining or moved migration's
   *   old worker, or which is an open migration's target (its worker is about to take the old one's
   *   keys, or to give them back: plan 5 Task 4 ruling N1).
   */
  refusalFor(x: { worker: string; wsk?: string; buildId?: string }): Migration | undefined {
    for (const m of Object.values(this.doc.migrations)) {
      if (rollingForward(m)) {
        if (x.wsk !== undefined && x.worker === m.to.worker && this.keysOf(m).has(x.wsk))
          return copyOf(m);
        continue;
      }
      if (!isOpen(m)) continue;
      const hit =
        x.wsk === undefined
          ? (migratingFrom(m) && x.worker === m.worker) || x.buildId === m.to.buildId
          : migratingFrom(m)
            ? x.worker === m.worker
            : x.worker === m.to.worker;
      if (hit) return copyOf(m);
    }
    return undefined;
  }

  /**
   * The migration a Moca Pi session's exchange (interactive or a queued turn's) answers `503
   * migrating` for (Task 8 review M1), from memory: the data plane places a session by its
   * template, and its build only when that is a manifest hash, so once the old worker stops it
   * would put the session on any worker of the template, the target included, beside the workspace
   * moving in. Draining or moved: a session pinned to the old build, or of the old template with no
   * manifest-hash pin. Undoing: a session pinned to the target, or whose key (its session id) moves.
   */
  sessionRefusalFor(rec: {
    sessionId: string;
    sandboxTemplate?: string;
    sandboxBuildId?: string;
  }): Migration | undefined {
    const pinned = rec.sandboxBuildId?.startsWith('sha256:') === true;
    for (const m of Object.values(this.doc.migrations)) {
      if (rollingForward(m)) {
        if (this.keysOf(m).has(rec.sessionId)) return copyOf(m);
        continue;
      }
      if (!isOpen(m)) continue;
      const hit = migratingFrom(m)
        ? rec.sandboxBuildId === m.from.buildId ||
          (!pinned && rec.sandboxTemplate !== undefined && rec.sandboxTemplate === m.from.template)
        : rec.sandboxBuildId === m.to.buildId || this.keysOf(m).has(rec.sessionId);
      if (hit) return copyOf(m);
    }
    return undefined;
  }

  /**
   * The `done` migration whose old build is `buildId`, if any (Task 8 review S1): a create that
   * names that build (a bare `default` before the flip, a folded `default-w2`) goes to the
   * target's replica set instead, as its old worker no longer serves.
   */
  doneFrom(buildId: string): Migration | undefined {
    const m = Object.values(this.doc.migrations).find(
      (x) => x.state === 'done' && x.from.buildId === buildId,
    );
    return m && copyOf(m);
  }

  /** Whether `buildId` is an open migration's target (the create's choice skips it, N1). */
  isTarget(buildId: string): boolean {
    return Object.values(this.doc.migrations).some((m) => isOpen(m) && m.to.buildId === buildId);
  }

  private keysOf(m: Migration): ReadonlySet<string> {
    let k = this.keySets.get(m);
    if (!k) this.keySets.set(m, (k = new Set([...(m.keys ?? []), ...(m.sessions ?? [])])));
    return k;
  }

  /**
   * Changes one worker's migration, serialized: `next` sees it as it is under the lock (undefined:
   * none) and answers the new one, or throws to refuse the change. A record on the old template's
   * stream per change (`migration`: the worker, its state and what changed), before the file is
   * replaced, as the hosts store does: a crash between the two leaves a record for a change the
   * store does not hold, never the reverse. An unchanged migration writes nothing (record null).
   * The store keeps `endedAt`: stamped now when the state becomes `done`, `failed` or `undone`
   * from another, kept while it stays so, and dropped once it is open again (an undo, a restart).
   */
  change(
    worker: string,
    next: (before: Migration | undefined) => Migration,
    subject: string,
  ): Promise<{ record: string | null; migration: Migration }> {
    return this.serial(async () => {
      const before = this.get(worker);
      const { endedAt: was, ...asked } = next(before);
      const endedAt = !endedState(asked.state)
        ? undefined
        : before?.state === asked.state
          ? was
          : Math.floor(this.now() / 1000);
      const after: Migration = endedAt === undefined ? asked : { ...asked, endedAt };
      if (after.worker !== worker || !isMigration(after))
        throw new Error(`migration of ${worker} is malformed`);
      if (before && JSON.stringify(before) === JSON.stringify(after))
        return { record: null, migration: before };
      const doc = structuredClone(this.doc);
      doc.migrations[worker] = copyOf(after);
      const { keys, ...body } = after;
      const { digest } = await this.provenance.append({
        stream: `template/${after.from.template}`,
        kind: 'migration',
        subject,
        body: {
          ...body,
          // The keys once, when they are first stored or changed; their count every time.
          ...(keys !== undefined ? { keyCount: keys.length } : {}),
          ...(keys !== undefined && JSON.stringify(keys) !== JSON.stringify(before?.keys)
            ? { keys }
            : {}),
          before: before ? before.state : null,
        },
      });
      await this.write(doc);
      return { record: digest, migration: copyOf(after) };
    });
  }

  /**
   * Single writer: one control-plane replica per template store, as for hosts.json. The lock
   * (serial) and the in-memory copy are this process's own, and the rename is last-writer-wins.
   */
  private async write(doc: MigrationsDoc): Promise<void> {
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      const fh = await openFile(tmp, 'wx', 0o600);
      try {
        await fh.writeFile(JSON.stringify(doc));
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(tmp, this.path);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    this.doc = doc;
  }
}

const isoOf = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * `503 host_unavailable` with `migrating: true` for migration `m` (D8): `head` says what is moving.
 * Due by `until`, its since + grace + MIGRATE_CLOSE_S, Retry-After MIGRATE_RETRY_S; past it, also
 * `stuck: migration_overdue`, Retry-After MIGRATE_OVERDUE_RETRY_S, as a drain's 503 does.
 */
/** When migration `m` (or its undo) is due, epoch seconds: its since + grace + MIGRATE_CLOSE_S. */
export const migrationUntil = (m: Migration): number => m.since + m.graceSeconds + MIGRATE_CLOSE_S;

export function migratingError(m: Migration, head: string, nowS: number): CpError {
  const until = migrationUntil(m);
  const body = { readiness: 'unavailable', reason: 'host_unavailable', migrating: true, until };
  if (nowS > until)
    return new CpError(
      'host_unavailable',
      `${head}; the move, due at ${isoOf(until)}, is overdue: retry after the wait`,
      undefined,
      { ...body, stuck: MIGRATION_OVERDUE },
      MIGRATE_OVERDUE_RETRY_S,
    );
  return new CpError(
    'host_unavailable',
    `${head}; it serves again by ${isoOf(until)}: retry after the wait`,
    undefined,
    body,
    MIGRATE_RETRY_S,
  );
}

/**
 * A session's exchange refused while its build or key is migrating (review M1), or null: a
 * `503 host_unavailable` with `migrating`, `until` and Retry-After, from memory, before any read the
 * exchange makes. The data plane (packages/server) passes it through an interactive turn as its own
 * 503 with those fields and that Retry-After (turn-auth.ts), for the client to wait and send again;
 * a queued turn's claim refused so is handed back unrun with its attempt refunded (turn-claim.ts
 * ClaimWaitError, the job runner's hand-back), for up to two hours before it is charged again.
 */
export function sessionMigrationRefusal(
  store: MigrationStore | undefined,
  rec: { sessionId: string; sandboxTemplate?: string; sandboxBuildId?: string },
  nowS: number,
): CpError | null {
  const m = store?.sessionRefusalFor(rec);
  if (!m) return null;
  const head =
    m.state === 'undoing'
      ? `session ${rec.sessionId}: its template's worker ${m.to.worker} is moving workspaces back to ${m.worker}`
      : `session ${rec.sessionId}: its template's worker ${m.worker} is being migrated to ${m.to.template}'s build ${m.to.buildId}`;
  return migratingError(m, head, nowS);
}
