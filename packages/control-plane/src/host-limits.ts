import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open as openFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProvenanceStore } from './provenance.js';

/**
 * Host limits the control plane may narrow (#1210, part 1: placement). A template host's agent
 * reports its own limits in every inventory (`SBX_ACTIVE_LIMIT`, `SBX_IDLE_LIMIT_S`,
 * `SBX_AGENT_INSTALL`, all host-local). An admin may lower them per host here, without a login
 * on the host; the control plane places by the smaller of the two. Nothing here can widen what a
 * host does: a value above the host's own changes nothing, and auto-install can only be turned off.
 * The agent is not told: these are limits the control plane itself enforces.
 *
 * The record lives in the template store (SH_PROVENANCE_DIR) as hosts.json, beside the catalog,
 * the policy and members.json, and each change is a record on the `hosts` provenance stream. It is
 * keyed by host id, one object per host, so the host-registry follow-up (#1209) can keep its
 * per-host fields in the same document. The control plane is its only writer: it is read once at
 * start and kept in memory after that, so an edit of the file by hand applies at the next start.
 */

/** An admin's narrowing of one host's limits; a key that is absent is not narrowed. */
export interface HostLimits {
  /** At most this many of the host's workers are placed: min(reported activeLimit, this). */
  activeLimit?: number;
  /** A lease's default length on the host: min(the host's own, 3600 when it sets none, this). */
  idleLimitSeconds?: number;
  /** `false`: the control plane offers this host no auto-install, whatever its agent reports. */
  autoInstall?: false;
}

export interface HostLimitsRecord extends HostLimits {
  /** The admin who made the last change. */
  by: string;
  /** Epoch seconds of the last change. */
  since: number;
}

/**
 * An admin's maintenance drain of one host (host failover §6.5, plan 4c D1): the host takes no new
 * build, and each build it owns is released to another host once its worker has drained, within
 * `graceSeconds` for the Execs in flight. Like a narrowing it only takes capacity away, so any
 * admin drains and only an admin named in the settings undrains.
 */
export interface HostDrain {
  /** How long the worker lets the Execs in flight finish before it cuts them, seconds. */
  graceSeconds: number;
  /** The operator's words, for the view and the log. */
  reason?: string;
}

export interface HostDrainRecord extends HostDrain {
  /** The admin who made the last change. */
  by: string;
  /** Epoch seconds the drain began: kept across a change of grace or reason. */
  since: number;
}

/**
 * An admin's move of one build off its owner (host failover §6.5, plan 5 D7): its worker is drained
 * as a draining host's would be, and the build released to `to` when that is a target then, else to
 * the best target (plan 5 D4). Restores a replica set's spread after a drain or a takeover left two
 * members on one host.
 */
export interface BuildMove {
  /** How long the worker lets the Execs in flight finish before it cuts them, seconds. */
  graceSeconds: number;
  /** The host asked for; absent: the best target. */
  to?: string;
}

export interface BuildMoveRecord extends BuildMove {
  /**
   * The owner the move was asked of, and its ownership epoch then: the request is for that
   * ownership only. A record that names another host or epoch since (the move done, a host drain's
   * release, a crash takeover) has spent it, and it is dropped (failover.ts, spentMoves).
   */
  host: string;
  epoch: number;
  /** The admin who asked. */
  by: string;
  /** Epoch seconds it was asked: kept across an edit of the same ownership's request. */
  since: number;
}

interface HostsDoc {
  hosts: Record<string, { limits?: HostLimitsRecord; drain?: HostDrainRecord }>;
  /**
   * buildId -> its move request (plan 5 D7). Top level: a request is per build, and follows no
   * host's object. An older version keeps the key as it reads and writes the whole document.
   */
  moves?: Record<string, BuildMoveRecord>;
}

/** The limits a narrowing may lower: the reported ones placement and the lease default read. */
export interface ReportedLimits {
  activeLimit: number;
  idleLimitSeconds: number;
  agentInstall: boolean;
}

/** A lease's default length when the host reports no idle limit (takeLease, sessionHoldSeconds). */
export const DEFAULT_IDLE_LIMIT_S = 3600;
/** The bounds of a narrowed idle limit: those a lease's length is clamped into. */
export const IDLE_LIMIT_MIN_S = 60;
export const IDLE_LIMIT_MAX_S = 86_400;
/** The largest active limit accepted: far above any host's, so a typo is refused, not stored. */
export const ACTIVE_LIMIT_MAX = 10_000;

/** A drain's grace when the request sets none, its largest, and its reason's longest (D1). */
export const DRAIN_GRACE_DEFAULT_S = 300;
export const DRAIN_GRACE_MAX_S = 3600;
export const DRAIN_REASON_MAX = 200;

/** A move's grace when the request sets none (plan 5, MOVE_GRACE_DEFAULT_S), and its largest. */
export const MOVE_GRACE_DEFAULT_S = 60;
export const MOVE_GRACE_MAX_S = 3600;

const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const KEYS = new Set(['activeLimit', 'idleLimitSeconds', 'autoInstall']);
const DRAIN_KEYS = new Set(['graceSeconds', 'reason']);
const MOVE_KEYS = new Set(['graceSeconds', 'to']);
const MOVE_RECORD_KEYS = new Set([...MOVE_KEYS, 'host', 'epoch', 'by', 'since']);
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isInt = (v: unknown, lo: number, hi: number): v is number =>
  Number.isSafeInteger(v) && (v as number) >= lo && (v as number) <= hi;

function isRecord(v: unknown): v is HostLimitsRecord {
  return (
    isPlainObject(v) &&
    Object.keys(v).every((k) => KEYS.has(k) || k === 'by' || k === 'since') &&
    (v.activeLimit === undefined || isInt(v.activeLimit, 0, ACTIVE_LIMIT_MAX)) &&
    (v.idleLimitSeconds === undefined ||
      isInt(v.idleLimitSeconds, IDLE_LIMIT_MIN_S, IDLE_LIMIT_MAX_S)) &&
    (v.autoInstall === undefined || v.autoInstall === false) &&
    typeof v.by === 'string' &&
    Number.isFinite(v.since)
  );
}

/** 1 to DRAIN_REASON_MAX characters, counted in code points as the API's `maxLength` is. */
const isReason = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length >= 1 &&
  [...v].length <= DRAIN_REASON_MAX &&
  !CONTROL_RE.test(v);

function isDrainRecord(v: unknown): v is HostDrainRecord {
  return (
    isPlainObject(v) &&
    Object.keys(v).every((k) => DRAIN_KEYS.has(k) || k === 'by' || k === 'since') &&
    isInt(v.graceSeconds, 0, DRAIN_GRACE_MAX_S) &&
    (v.reason === undefined || isReason(v.reason)) &&
    typeof v.by === 'string' &&
    isInt(v.since, 0, Number.MAX_SAFE_INTEGER)
  );
}

function isMoveRecord(v: unknown): v is BuildMoveRecord {
  return (
    isPlainObject(v) &&
    Object.keys(v).every((k) => MOVE_RECORD_KEYS.has(k)) &&
    isInt(v.graceSeconds, 0, MOVE_GRACE_MAX_S) &&
    (v.to === undefined || (typeof v.to === 'string' && HOST_ID_RE.test(v.to))) &&
    typeof v.host === 'string' &&
    HOST_ID_RE.test(v.host) &&
    isInt(v.epoch, 0, Number.MAX_SAFE_INTEGER) &&
    typeof v.by === 'string' &&
    isInt(v.since, 0, Number.MAX_SAFE_INTEGER)
  );
}

/**
 * Whether a parsed hosts.json has the shape every reader relies on. Keys this version does not
 * know inside a host's object are kept and ignored (a later version's per-host fields); its
 * `limits` and `drain`, where present, must be well-formed.
 */
export function isHostsDoc(v: unknown): v is HostsDoc {
  return (
    isPlainObject(v) &&
    isPlainObject(v.hosts) &&
    Object.entries(v.hosts).every(
      ([id, h]) =>
        HOST_ID_RE.test(id) &&
        isPlainObject(h) &&
        (h.limits === undefined || isRecord(h.limits)) &&
        (h.drain === undefined || isDrainRecord(h.drain)),
    ) &&
    (v.moves === undefined ||
      (isPlainObject(v.moves) && Object.values(v.moves).every((m) => isMoveRecord(m))))
  );
}

/**
 * A request body as a narrowing, or the problems with it. Every key must be known (a misspelt
 * key is refused, never stored as "no narrowing"), at least one must be set, and `autoInstall`
 * may only be `false`: turning auto-install on is the host's own `SBX_AGENT_INSTALL`.
 */
export function parseHostLimits(body: unknown): { limits?: HostLimits; problems: string[] } {
  if (!isPlainObject(body)) return { problems: ['the body is a JSON object'] };
  const problems: string[] = [];
  for (const k of Object.keys(body)) if (!KEYS.has(k)) problems.push(`unknown key ${k}`);
  const out: HostLimits = {};
  if (body.activeLimit !== undefined) {
    if (isInt(body.activeLimit, 0, ACTIVE_LIMIT_MAX)) out.activeLimit = body.activeLimit;
    else problems.push(`activeLimit must be a whole number from 0 to ${ACTIVE_LIMIT_MAX}`);
  }
  if (body.idleLimitSeconds !== undefined) {
    if (isInt(body.idleLimitSeconds, IDLE_LIMIT_MIN_S, IDLE_LIMIT_MAX_S))
      out.idleLimitSeconds = body.idleLimitSeconds;
    else
      problems.push(
        `idleLimitSeconds must be a whole number of seconds from ${IDLE_LIMIT_MIN_S} to ${IDLE_LIMIT_MAX_S}`,
      );
  }
  if (body.autoInstall !== undefined) {
    if (body.autoInstall === false) out.autoInstall = false;
    else
      problems.push(
        "autoInstall may only be false: turning it on is the host's own SBX_AGENT_INSTALL",
      );
  }
  if (!problems.length && Object.keys(out).length === 0)
    problems.push(
      'set at least one of activeLimit, idleLimitSeconds, autoInstall (DELETE clears the limits)',
    );
  return problems.length ? { problems } : { limits: out, problems };
}

/**
 * A drain request's body as a drain, or the problems with it: every key known, `graceSeconds` a
 * whole number from 0 to 3600 (absent: 300), `reason` 1 to 200 characters with no control
 * character. An absent body is a drain with the default grace.
 */
export function parseHostDrain(body: unknown): { drain?: HostDrain; problems: string[] } {
  if (body === undefined) return { drain: { graceSeconds: DRAIN_GRACE_DEFAULT_S }, problems: [] };
  if (!isPlainObject(body)) return { problems: ['the body is a JSON object'] };
  const problems: string[] = [];
  for (const k of Object.keys(body)) if (!DRAIN_KEYS.has(k)) problems.push(`unknown key ${k}`);
  const out: HostDrain = { graceSeconds: DRAIN_GRACE_DEFAULT_S };
  if (body.graceSeconds !== undefined) {
    if (isInt(body.graceSeconds, 0, DRAIN_GRACE_MAX_S)) out.graceSeconds = body.graceSeconds;
    else
      problems.push(
        `graceSeconds must be a whole number of seconds from 0 to ${DRAIN_GRACE_MAX_S}`,
      );
  }
  if (body.reason !== undefined) {
    if (isReason(body.reason)) out.reason = body.reason;
    else
      problems.push(
        `reason must be a string of 1 to ${DRAIN_REASON_MAX} characters with no control character`,
      );
  }
  return problems.length ? { problems } : { drain: out, problems };
}

/**
 * A move request's body as a move, or the problems with it: every key known, `graceSeconds` a whole
 * number from 0 to 3600 (absent: 60), `to` a host id. An absent body is a move to the best target
 * with the default grace.
 */
export function parseBuildMove(body: unknown): { move?: BuildMove; problems: string[] } {
  if (body === undefined) return { move: { graceSeconds: MOVE_GRACE_DEFAULT_S }, problems: [] };
  if (!isPlainObject(body)) return { problems: ['the body is a JSON object'] };
  const problems: string[] = [];
  for (const k of Object.keys(body)) if (!MOVE_KEYS.has(k)) problems.push(`unknown key ${k}`);
  const out: BuildMove = { graceSeconds: MOVE_GRACE_DEFAULT_S };
  if (body.graceSeconds !== undefined) {
    if (isInt(body.graceSeconds, 0, MOVE_GRACE_MAX_S)) out.graceSeconds = body.graceSeconds;
    else
      problems.push(`graceSeconds must be a whole number of seconds from 0 to ${MOVE_GRACE_MAX_S}`);
  }
  if (body.to !== undefined) {
    if (typeof body.to === 'string' && HOST_ID_RE.test(body.to)) out.to = body.to;
    else problems.push(`to must be a host id matching ${HOST_ID_RE}`);
  }
  return problems.length ? { problems } : { move: out, problems };
}

/** The move's request alone, without whose ownership, who and when. */
export const moveOf = (r: BuildMove): BuildMove => ({
  graceSeconds: r.graceSeconds,
  ...(r.to !== undefined ? { to: r.to } : {}),
});

/** The drain's keys alone, without who and when. */
export const drainOf = (r: HostDrain): HostDrain => ({
  graceSeconds: r.graceSeconds,
  ...(r.reason !== undefined ? { reason: r.reason } : {}),
});

/** The narrowing's keys alone, without who and when. */
export const limitsOf = (r: HostLimits | undefined): HostLimits => ({
  ...(r?.activeLimit !== undefined ? { activeLimit: r.activeLimit } : {}),
  ...(r?.idleLimitSeconds !== undefined ? { idleLimitSeconds: r.idleLimitSeconds } : {}),
  ...(r?.autoInstall === false ? { autoInstall: false as const } : {}),
});

/**
 * The limits placement uses: each reported one, lowered by the narrowing where it sets one. Never
 * above the reported value, so a narrowing can never widen. A host reporting no idle limit (0) has
 * the 3600 s default, which the narrowing may lower.
 */
export function narrowLimits<T extends ReportedLimits>(reported: T, n?: HostLimits): T {
  if (!n) return reported;
  return {
    ...reported,
    ...(n.activeLimit !== undefined
      ? { activeLimit: Math.min(reported.activeLimit, n.activeLimit) }
      : {}),
    ...(n.idleLimitSeconds !== undefined
      ? {
          idleLimitSeconds: Math.min(
            reported.idleLimitSeconds || DEFAULT_IDLE_LIMIT_S,
            n.idleLimitSeconds,
          ),
        }
      : {}),
    ...(n.autoInstall === false ? { agentInstall: false } : {}),
  };
}

/**
 * The keys a change from `before` to `after` lifts: a limit raised or cleared, auto-install no
 * longer off. As for the policy (putPolicy), an admin by an API grant may narrow, and lifting a
 * narrowing needs an admin named in the settings. It never takes a host above its own limits.
 */
export function limitsLifted(
  before: HostLimits | undefined,
  after: HostLimits | undefined,
): string[] {
  const out: string[] = [];
  if (!before) return out;
  for (const k of ['activeLimit', 'idleLimitSeconds'] as const) {
    const b = before[k];
    const a = after?.[k];
    if (b !== undefined && (a === undefined || a > b)) out.push(k);
  }
  if (before.autoInstall === false && after?.autoInstall !== false) out.push('autoInstall');
  return out;
}

const sameLimits = (a: HostLimits | undefined, b: HostLimits | undefined): boolean =>
  JSON.stringify(limitsOf(a)) === JSON.stringify(limitsOf(b));

/** The hosts store on the template store's directory: hosts.json, a record per change. */
export class HostLimitsStore {
  private readonly path: string;
  private readonly provenance: ProvenanceStore;
  private pending: Promise<unknown> = Promise.resolve();
  private doc: HostsDoc;

  /**
   * Reads hosts.json at once (a missing file is an empty store). A file of the wrong shape fails
   * the start, naming the file: placing by limits the admin never set, or dropping a narrowing an
   * admin did set, would both be silent.
   */
  constructor(opts: { dir: string; provenance: ProvenanceStore }) {
    this.path = join(opts.dir, 'hosts.json');
    this.provenance = opts.provenance;
    let raw: string | undefined;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (raw === undefined) {
      this.doc = { hosts: {} };
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${this.path} is not valid JSON`);
    }
    if (!isHostsDoc(parsed)) throw new Error(`${this.path} is invalid`);
    this.doc = parsed;
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.pending.then(op, op);
    this.pending = next.catch(() => undefined);
    return next;
  }

  /** One host's narrowing, if any. */
  get(id: string): HostLimitsRecord | undefined {
    return this.doc.hosts[id]?.limits;
  }

  /** Every host with a narrowing, by id. */
  all(): [string, HostLimitsRecord][] {
    return Object.entries(this.doc.hosts)
      .flatMap(([id, h]) => (h.limits ? [[id, h.limits] as [string, HostLimitsRecord]] : []))
      .sort(([a], [b]) => (a < b ? -1 : 1));
  }

  /** One host's drain, if it is draining. */
  drain(id: string): HostDrainRecord | undefined {
    return this.doc.hosts[id]?.drain;
  }

  /** Every draining host, by id. */
  allDrains(): [string, HostDrainRecord][] {
    return Object.entries(this.doc.hosts)
      .flatMap(([id, h]) => (h.drain ? [[id, h.drain] as [string, HostDrainRecord]] : []))
      .sort(([a], [b]) => (a < b ? -1 : 1));
  }

  /** One build's move request, if any. */
  move(buildId: string): BuildMoveRecord | undefined {
    const m = this.doc.moves?.[buildId];
    return m && { ...m };
  }

  /** Every move request, by build id. */
  allMoves(): [string, BuildMoveRecord][] {
    return Object.entries(this.doc.moves ?? {})
      .map(([id, m]): [string, BuildMoveRecord] => [id, { ...m }])
      .sort(([a], [b]) => (a < b ? -1 : 1));
  }

  /**
   * Sets (`move`, asked of `owner` at its `epoch`) or clears (undefined) one build's move request,
   * serialized, as changeDrain does: `check` sees the request under the lock and may throw,
   * `applied` gets the stored one once written (the host registry's copy), and an unchanged request
   * writes nothing and answers record null. An edit of a request for the same ownership keeps its
   * `since`, as a drain's edit does: the worker was asked from then. `renew`: written even when
   * unchanged, with a fresh `since` (a request asked again after the agent's drain_failed, so the
   * agent sees a new drain and tries again; review S1). A record on the `hosts` stream per change,
   * before the file is replaced.
   */
  changeMove(
    buildId: string,
    move: (BuildMove & { host: string; epoch: number }) | undefined,
    subject: string,
    nowS: number,
    check: (before: BuildMoveRecord | undefined) => void = () => undefined,
    applied: (now: BuildMoveRecord | undefined) => void = () => undefined,
    renew = false,
  ): Promise<{ record: string | null; move: BuildMoveRecord | undefined }> {
    return this.serial(async () => {
      const before = this.move(buildId);
      check(before);
      const same = (b: BuildMoveRecord) =>
        !renew &&
        move !== undefined &&
        b.host === move.host &&
        b.epoch === move.epoch &&
        JSON.stringify(moveOf(b)) === JSON.stringify(moveOf(move));
      if (before === undefined ? move === undefined : same(before))
        return { record: null, move: before };
      const doc = structuredClone(this.doc);
      const moves = { ...(doc.moves ?? {}) };
      const kept =
        !renew && before && move && before.host === move.host && before.epoch === move.epoch;
      const next: BuildMoveRecord | undefined = move
        ? {
            ...moveOf(move),
            host: move.host,
            epoch: move.epoch,
            by: subject,
            since: kept ? before.since : nowS,
          }
        : undefined;
      if (next) moves[buildId] = next;
      else delete moves[buildId];
      if (Object.keys(moves).length) doc.moves = moves;
      else delete doc.moves;
      const { digest } = await this.provenance.append({
        stream: 'hosts',
        kind: 'host',
        subject,
        body: {
          build: buildId,
          move: next ? { ...moveOf(next), host: next.host, epoch: next.epoch } : null,
          before: before ? { ...moveOf(before), host: before.host, epoch: before.epoch } : null,
        },
      });
      await this.write(doc);
      applied(next);
      return { record: digest, move: next };
    });
  }

  /**
   * Single writer: one control-plane replica per template store, as for the policy and members
   * stores. The lock (serial) and the in-memory copy are this process's own, and the rename is
   * last-writer-wins, so a second replica writing the same hosts.json would silently drop the
   * other's change and keep placing by its own stale copy. Whoever adds a second replica must move
   * this store, with the policy and members stores, to one all replicas share.
   */
  private async write(doc: HostsDoc): Promise<void> {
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

  /**
   * Sets (`limits`) or clears (undefined) one host's narrowing, serialized. `check` sees the
   * narrowing as it is under the lock and may throw to refuse the change (the lift check);
   * `applied` gets the stored narrowing once written (the host registry's copy). An unchanged
   * narrowing writes nothing and answers record null. The record is appended before the
   * file is replaced, as for the members store: a crash between the two leaves a record for a
   * change the store does not hold, never the reverse.
   */
  change(
    id: string,
    limits: HostLimits | undefined,
    subject: string,
    nowS: number,
    check: (before: HostLimitsRecord | undefined) => void = () => undefined,
    applied: (now: HostLimitsRecord | undefined) => void = () => undefined,
  ): Promise<{ record: string | null; limits: HostLimitsRecord | undefined }> {
    return this.serial(async () => {
      const before = this.get(id);
      check(before);
      if (sameLimits(before, limits) && (before === undefined) === (limits === undefined))
        return { record: null, limits: before };
      const doc = structuredClone(this.doc);
      const host = { ...(doc.hosts[id] ?? {}) };
      const next = limits ? { ...limitsOf(limits), by: subject, since: nowS } : undefined;
      if (next) host.limits = next;
      else delete host.limits;
      if (Object.keys(host).length) doc.hosts[id] = host;
      else delete doc.hosts[id];
      const { digest } = await this.provenance.append({
        stream: 'hosts',
        kind: 'host',
        subject,
        body: {
          host: id,
          limits: next ? limitsOf(next) : null,
          before: before ? limitsOf(before) : null,
        },
      });
      await this.write(doc);
      // Under the lock too, so two changes reach the host registry in the order they were stored.
      applied(next);
      return { record: digest, limits: next };
    });
  }

  /**
   * Sets (`drain`) or clears (undefined) one host's drain, serialized, as change() does for the
   * narrowing: `check` sees the drain under the lock and may throw (the undrain check), `applied`
   * gets the stored drain once written (the host registry's copy), and an unchanged drain (the
   * same grace and reason) writes nothing and answers record null. A change of grace or reason
   * keeps the drain's `since`: the drain began then, and its builds were asked from then.
   */
  changeDrain(
    id: string,
    drain: HostDrain | undefined,
    subject: string,
    nowS: number,
    check: (before: HostDrainRecord | undefined) => void = () => undefined,
    applied: (now: HostDrainRecord | undefined) => void = () => undefined,
  ): Promise<{ record: string | null; drain: HostDrainRecord | undefined }> {
    return this.serial(async () => {
      const before = this.drain(id);
      check(before);
      if (
        before === undefined
          ? drain === undefined
          : drain !== undefined &&
            JSON.stringify(drainOf(before)) === JSON.stringify(drainOf(drain))
      )
        return { record: null, drain: before };
      const doc = structuredClone(this.doc);
      const host = { ...(doc.hosts[id] ?? {}) };
      const next = drain
        ? { ...drainOf(drain), by: subject, since: before?.since ?? nowS }
        : undefined;
      if (next) host.drain = next;
      else delete host.drain;
      if (Object.keys(host).length) doc.hosts[id] = host;
      else delete doc.hosts[id];
      const { digest } = await this.provenance.append({
        stream: 'hosts',
        kind: 'host',
        subject,
        body: {
          host: id,
          drain: next ? drainOf(next) : null,
          before: before ? drainOf(before) : null,
        },
      });
      await this.write(doc);
      applied(next);
      return { record: digest, drain: next };
    });
  }
}
