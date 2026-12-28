import { ApiError } from '../api/errors.js';
import { sanitizeCell, sanitizeRemote } from '../core/sanitize.js';
import type {
  SbxFailoverBuild,
  SbxFailoverHost,
  SbxFailoverMove,
  SbxFailoverView,
  SbxHostDrain,
} from './api.js';
import { columns, failed, loginMismatch, SBX_EXIT, type SbxCtx } from './commands.js';
import { DRAIN_HOLD, STUCK } from './unavailable.js';

/**
 * `mocactl sbx admin failover|drain|undrain` (host failover plan 4c D10): the operator view of
 * crash takeover and the maintenance drain (`GET /v1/admin/failover`), and the drain's routes
 * (`PUT`/`DELETE /v1/hosts/{host}/drain`). Every string the control plane sends is cleaned before
 * it is printed (sanitizeCell in a table, sanitizeRemote in a line).
 */

/** `2025-09-04T15:33:20Z`: an epoch-seconds time, to the second; `-` for none. */
export const iso = (s: number | null | undefined): string =>
  typeof s === 'number' && Number.isFinite(s) && Math.abs(s) <= 8.64e12
    ? new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    : '-';

export const cell = (v: unknown): string =>
  v === null || v === undefined ? '-' : sanitizeCell(String(v)) || '-';

/** A build id as the table shows it: the digest's first 12 characters. */
export const shortId = (id: string): string => {
  const m = /^(sha256:)([0-9a-f]{12})[0-9a-f]*$/.exec(id);
  return m ? `${m[1]}${m[2]}` : cell(id);
};

const fenceCell = (h: SbxFailoverHost): string =>
  h.malformed
    ? 'malformed'
    : !h.fence
      ? '-'
      : h.fence.complete
        ? 'ok'
        : Object.keys(h.fence.terms ?? {}).length === 0
          ? 'none reported'
          : `missing ${(h.fence.missing ?? []).map(cell).join(',') || '?'}`;

/** A drain as one line: when, by whom, its grace and reason. */
const drainText = (host: string, d: SbxHostDrain): string =>
  `${sanitizeCell(host)}: draining since ${iso(d.since)} by ${cell(d.by)}, grace ${cell(d.graceSeconds)} s` +
  (d.reason !== undefined ? `: ${sanitizeCell(d.reason)}` : '');

const stuckWords = (r: string): string => STUCK[r] ?? sanitizeCell(r);

/** Why a build is in its state, in words (the waits' STUCK map and the drain's DRAIN_HOLD). */
function why(b: SbxFailoverBuild): string {
  const marking = b.next === 'mark' ? 'orphaned now (the sweep marks it); ' : '';
  switch (b.state) {
    case 'orphaned':
      if (b.next === 'move') return `its wait is over: the sweep moves it to ${cell(b.to)}`;
      return `${marking}taken over by ${b.to ? cell(b.to) : 'another host'} at ${iso(b.until)}`;
    case 'stuck':
      return `${marking}cannot move: ${stuckWords(String(b.stuck))}`;
    case 'draining':
      return b.overdue || b.stuck === 'drain_overdue'
        ? STUCK.drain_overdue!
        : `moves to ${cell(b.to)} by ${iso(b.until)}`;
    case 'held': {
      const words = DRAIN_HOLD[String(b.hold)] ?? cell(b.hold);
      return `held: ${words}${b.holdDetail ? ` (${sanitizeCell(b.holdDetail)})` : ''}`;
    }
    case 'malformed':
      return 'its ownership record does not parse: no failover for it';
    case 'undecided':
      return 'no decision: its host has no readable report (it has not reported since this control plane started, or its record does not parse)';
    default:
      return b.next === 'clear' ? 'its host reports again: the sweep clears its mark' : '-';
  }
}

/**
 * `sbx admin failover [--host H]`: the settings line, a host table and a build table, the drains
 * one line each, then notes. `--json` prints the view as answered.
 */
export async function cmdAdminFailover(c: SbxCtx, host?: string): Promise<number> {
  try {
    const v = await c.api.getFailoverView(host);
    if (c.json) {
      c.io.out(JSON.stringify(v) + '\n');
      return SBX_EXIT.ok;
    }
    const on = (b: boolean) => (b ? 'on' : 'off');
    const fence = v.fence.ok
      ? `T_fence ${cell(v.fence.seconds)} s`
      : `no T_fence (${stuckWords(String(v.fence.reason))}): no build can be taken over`;
    const sweep = v.sweep
      ? `sweep started ${iso(v.sweep.startedAt)}${v.sweep.settled ? ', settled' : ', in its start-up grace'}`
      : 'no sweep has run';
    c.io.out(
      `failover ${on(v.failover)}, worker tokens ${on(v.workerTokens)}, ${fence}; ${sweep}; replica ${cell(v.replica)}\n`,
    );
    c.io.out(
      columns(
        ['HOST', 'REPORTED', 'ROOT', 'LOST', 'FENCE', 'DRAIN', 'OWNED', 'STATIC'],
        v.hosts.map((h) => [
          cell(h.id),
          h.ageS === null || h.ageS === undefined ? 'never' : `${cell(h.ageS)} s ago`,
          cell(h.sharedRoot?.state),
          cell(h.lost),
          fenceCell(h),
          h.drain ? (h.drainCapable ? 'draining' : 'draining (agent too old)') : '-',
          cell(h.owned),
          cell(h.staticWorkers),
        ]),
      ),
    );
    for (const h of v.hosts) {
      if (!h.drain) continue;
      c.io.out(drainText(h.id, h.drain) + '\n');
      if (h.drainUndecided === 'unheard')
        c.io.out(
          `${cell(h.id)}: this replica has not heard its inventory yet: no drain decision for its builds here\n`,
        );
      else if (h.drainUndecided === 'silent')
        c.io.out(
          `${cell(h.id)}: silent for over a minute: its builds follow the crash path, not the drain\n`,
        );
    }
    c.io.out('\n');
    c.io.out(
      columns(
        ['BUILD', 'TEMPLATE', 'OWNER', 'EPOCH', 'STATE', 'WAIT', 'WHY'],
        v.builds.map((b) => [
          shortId(b.buildId),
          cell(b.template),
          cell(b.owner),
          cell(b.epoch),
          cell(b.state),
          b.waitRemainingS === null || b.waitRemainingS === undefined
            ? '-'
            : `${cell(b.waitRemainingS)} s`,
          why(b),
        ]),
      ),
    );
    if (v.builds.some((b) => b.hold === 'relay_unchecked'))
      c.io.out(
        'relay_unchecked: an idle build that just moved stays held until its next attach (an exec in one of its sandboxes) is epoch-checked by a relay\n',
      );
    plan5Sections(c, v);
    if (v.malformed.hosts.length > 0)
      c.io.out(`malformed host records: ${v.malformed.hosts.map(cell).join(', ')}\n`);
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/** Why a move request is where it is (plan 5 D7); its `to` is provisional, as a drain's. */
function moveWhy(m: SbxFailoverMove): string {
  if (m.state === 'drain') return 'its owner drains: the drain decides it, with its own grace';
  if (m.state === 'spent') return 'spent: its record moved since; the sweep drops the request';
  if (m.hold) {
    const words = DRAIN_HOLD[m.hold] ?? cell(m.hold);
    return `held: ${words}${m.holdDetail ? ` (${sanitizeCell(m.holdDetail)})` : ''}`;
  }
  return m.to ? 'released: its worker drains, then the release moves it' : 'no target now';
}

/**
 * The view's plan 5 parts, each only when it has rows (an older control plane sends none): the
 * replica sets with COLOCATED, the admins' moves (TO provisional), and the migrations.
 */
function plan5Sections(c: SbxCtx, v: SbxFailoverView): void {
  const sets = v.replicaSets ?? [];
  if (sets.length > 0) {
    c.io.out('\n');
    c.io.out(
      columns(
        ['REPLICA SET', 'MEMBERS', 'COLOCATED'],
        sets.map((s) => [
          cell(s.template),
          s.members
            .map((m) => `${cell(m.replica)} ${m.owner ? cell(m.owner) : '(no owner)'}`)
            .join(', '),
          s.coLocated ? 'yes' : 'no',
        ]),
      ),
    );
    if (sets.some((s) => s.coLocated))
      c.io.out(
        "a co-located set has two replicas on one host: 'mocactl sbx admin move BUILD --to HOST' restores the spread (nothing does it by itself)\n",
      );
  }
  const moves = v.moves ?? [];
  if (moves.length > 0) {
    c.io.out('\n');
    c.io.out(
      columns(
        ['MOVE', 'TEMPLATE', 'OWNER', 'ASKED', 'STATE', 'TO', 'WHY'],
        moves.map((m) => [
          shortId(m.buildId),
          cell(m.template),
          `${cell(m.host)}@${cell(m.epoch)}`,
          m.asked ? cell(m.asked) : 'best',
          cell(m.state),
          m.to ? `${cell(m.to)} (provisional)` : '-',
          moveWhy(m),
        ]),
      ),
    );
  }
  const migrations = v.migrations ?? [];
  if (migrations.length > 0) {
    c.io.out('\n');
    c.io.out(
      columns(
        ['MIGRATION', 'HOST', 'TO', 'STATE', 'ATTEMPT', 'AGE', 'DUE', 'KEYS', 'REASON'],
        migrations.map((m) => [
          cell(m.worker),
          cell(m.host),
          `${cell(m.to.template)} ${cell(m.to.worker)}`,
          m.undoEnded ? `${cell(m.state)} (undo ended)` : cell(m.state),
          cell(m.attempt),
          `${cell(m.ageS)} s`,
          m.until == null ? '-' : `${iso(m.until)}${m.overdue ? ' (overdue)' : ''}`,
          cell(m.keyCount),
          cell(m.reason),
        ]),
      ),
    );
  }
}

/** An admin write's preamble, as `admin subjects`' writes: refuse another deployment's login. */
export async function writing(c: SbxCtx): Promise<boolean> {
  const mismatch = await loginMismatch(c);
  if (mismatch) {
    c.io.err(`sbx: refused: ${mismatch}`);
    return false;
  }
  c.io.err(`sbx: admin write to ${sanitizeRemote(c.url)}`);
  return true;
}

/**
 * `sbx admin drain HOST [--grace S] [--reason TEXT]` (any admin): no new build is placed on HOST,
 * and each build it owns moves as the control plane can move it; `(unchanged)` when the same grace
 * and reason were already set.
 */
export async function cmdAdminDrain(
  c: SbxCtx,
  host: string,
  body: { graceSeconds?: number; reason?: string },
): Promise<number> {
  try {
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.putHostDrain(host, body);
    if (c.json) {
      c.io.out(JSON.stringify(r) + '\n');
      return SBX_EXIT.ok;
    }
    if (!r.drain) {
      c.io.out(`${sanitizeCell(host)}: not draining\n`);
      return SBX_EXIT.failed;
    }
    c.io.out(`${drainText(host, r.drain)}${r.record ? '' : ' (unchanged)'}\n`);
    c.io.out(
      `its builds move as each can; see 'mocactl sbx admin failover --host ${sanitizeCell(host)}'\n`,
    );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * `sbx admin undrain HOST` (an admin named in the settings, or the installer bearer): HOST takes
 * new builds again. A 403 says who may.
 */
export async function cmdAdminUndrain(c: SbxCtx, host: string): Promise<number> {
  try {
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.deleteHostDrain(host);
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else
      c.io.out(
        `${sanitizeCell(host)}: not draining: it takes new builds again (builds already moved stay)${r.record ? '' : ' (it was not draining)'}\n`,
      );
    return SBX_EXIT.ok;
  } catch (err) {
    const code = failed(c, err);
    if (err instanceof ApiError && err.status === 403 && err.code === 'forbidden')
      c.io.err(
        'sbx: only an admin named in the settings (SH_ADMIN_SUBJECTS) or the installer bearer undrains a host; any admin drains',
      );
    return code;
  }
}
