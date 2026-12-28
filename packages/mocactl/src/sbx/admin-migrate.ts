import { ApiError } from '../api/errors.js';
import { sanitizeCell, sanitizeRemote } from '../core/sanitize.js';
import { cell, iso, shortId, writing } from './admin-failover.js';
import type { SbxMigration } from './api.js';
import { columns, failed, SBX_EXIT, type SbxCtx } from './commands.js';
import { retryWaitMs } from './exec.js';
import { DRAIN_HOLD } from './unavailable.js';

/**
 * `mocactl sbx admin migrate|migrations|move|clear-copy` (host failover plan 5): a declared
 * worker's migration to a store build (D8), its undo (D10) and cancel; one build's move off its
 * owner (D7); and the clear of a host's sticky incompatible copy (#1454). Every string the control
 * plane sends is cleaned before it is printed.
 */

/** Why a migration, its undo or cancel was refused (`409 migration_refused`'s `reason`), in words. */
export const MIGRATION_REFUSED: Record<string, string> = {
  not_declared:
    "the worker is no declared template's (an imported build's, or SH_SANDBOX_TEMPLATES')",
  not_running: 'no host heard within 60 s runs it: name its host with --host for a stopped worker',
  runs_elsewhere: 'more than one host runs it, or not the one --host names',
  host_silent: 'its host has not been heard within 60 s',
  agent_too_old: "its host's agent cannot migrate (upgrade the host bundle)",
  not_shared: 'its host has no shared workspace root',
  worker_tokens_off: 'worker tokens are off (SH_WORKER_TOKENS): a store build cannot take it',
  no_target:
    'no kept-active replica is owned by its host, or no registered build has the --to id (see templates show)',
  not_host_managed: 'the target is not a host-managed build',
  target_not_here: "the target's ownership record names another host",
  target_not_held: "the worker's host does not hold the target",
  relay_unchecked: DRAIN_HOLD.relay_unchecked!,
  draining: 'its host is draining, or the target is being moved',
  host_busy: 'another migration of its host is open: one at a time per host',
  open: 'this worker is being migrated already',
  done: 'it is migrated: undo it first (admin migrate WORKER --undo)',
  not_done: 'only a done migration is undone',
  retired: 'its old build is retired: past the point of no return, the way back is a forward fix',
  target_too_old:
    "the target's worker is not attached, or does not refuse a moved key (sbx:moved-marks-v1): restart it on this release's microvm-worker first",
  host_heard:
    'its host was heard within 60 s: an abandon is for a host lost for good; cancel instead, and its agent rolls back',
  stale: "the target's ownership record moved since the migration began",
  not_open: 'the migration is not in the state this asks for',
  moved:
    'its files are reported moved and the records follow them: undo it once it is done instead',
  superseded: 'a report of an attempt the migration no longer is',
  migration_open: 'a migration of that host is open',
};

/** Why a move was refused (`409 move_refused`'s `reason`): its own, then the drain's holds. */
export const MOVE_REFUSED: Record<string, string> = {
  ...DRAIN_HOLD,
  not_host_managed: 'an imported build is no host-managed build: it has no owner to move off',
  no_owner: 'it has no ownership record, or its owner does not hold it',
  draining: 'its owner is draining: the drain moves it',
  host_silent:
    "its owner has not been heard within 60 s: a silent owner's builds follow the crash path",
  to_not_target: '--to is not a move target of its worker now (admin failover lists the hosts)',
  to_conflict: 'another move request on the same worker names another --to',
  migration_open: "it is an open migration's target",
};

/** Why a copy clear was refused (`409 copy_refused`'s `reason`, #1454). */
export const COPY_REFUSED: Record<string, string> = {
  not_incompatible:
    'the host has no incompatible copy of the build to clear (only incompatible is sticky)',
  build_retired: 'the build is retired or rejected',
  held: "the host's inventory lists the build: remove the snapshot there first, then clear",
};

/** How long `--wait` follows a migration by default: the agent's copy budget, its grace and more. */
export const MIGRATE_WAIT_S = 2400;
/** How often `--wait` reads the migrations: the 503's Retry-After (MIGRATE_RETRY_S). */
const MIGRATE_POLL_MS = 5000;
/** A migration's grace when none is given (the start route's default). */
const MIGRATE_GRACE_DEFAULT_S = 60;
/** A move's grace when none is given (the control plane's MOVE_GRACE_DEFAULT_S). */
const MOVE_GRACE_DEFAULT_S = 60;

/** A refusal's reason in words, after the server's own line (`failed`). */
function refused(c: SbxCtx, err: unknown, code: string, words: Record<string, string>): number {
  const f = failed(c, err);
  if (err instanceof ApiError && err.code === code && err.reason !== undefined)
    c.io.err(
      `sbx: ${code} ${sanitizeCell(err.reason)}: ${words[err.reason] ?? 'a reason this mocactl does not know'}`,
    );
  return f;
}

/** A migration's or agent's reason, with words when it is one of the refusals. */
const reasonText = (r: string | null | undefined): string =>
  r == null
    ? 'no reason given'
    : MIGRATION_REFUSED[r]
      ? `${sanitizeCell(r)} (${MIGRATION_REFUSED[r]})`
      : sanitizeCell(r);

const target = (m: Pick<SbxMigration, 'to'>): string =>
  `${cell(m.to.template)} build ${shortId(m.to.buildId)} (worker ${cell(m.to.worker)})`;

const keyCount = (m: SbxMigration): number => m.keys?.length ?? 0;

/** One state of a migration, as `--wait` says it on stderr. */
function stepText(m: SbxMigration): string {
  switch (m.state) {
    case 'draining':
      return m.drainedAt != null
        ? `drained and stopped at ${iso(m.drainedAt)}: its workspaces are moving`
        : "draining: its host's agent drains, stops and disables the old worker";
    case 'moved':
      return `its ${keyCount(m)} workspaces moved: the records are being rewritten`;
    case 'undoing':
      return m.movedBack
        ? 'moved back: the records are being rewritten back'
        : `undoing: its host's agent drains ${cell(m.to.worker)} and moves ${keyCount(m)} workspaces back`;
    default:
      return sanitizeCell(m.state);
  }
}

/**
 * `--wait`: reads the migrations every MIGRATE_POLL_MS until the attempt `attempt` of `worker`
 * ends: `done` (or, for an undo, `undone`) exits 0; `failed`, an undo ended early, another attempt
 * or the migration gone, 1; past `timeoutS`, 5. Each new step is said once, on stderr.
 */
async function follow(
  c: SbxCtx,
  start: { migration: SbxMigration; record: string | null },
  undo: boolean,
  timeoutS: number,
): Promise<number> {
  const { worker, attempt } = start.migration;
  const sleep = c.sleep ?? c.rt.sleep;
  const now = c.now ?? c.rt.now;
  const end = now() + timeoutS * 1000;
  const w = sanitizeCell(worker);
  let said = '';
  for (;;) {
    let m: SbxMigration | undefined;
    // A control plane unreachable for a moment, or a 5xx: read again after its Retry-After.
    let unread: ApiError | undefined;
    try {
      m = (await c.api.listMigrations()).migrations.find((x) => x.worker === worker);
    } catch (err) {
      if (!(err instanceof ApiError && (err.status === 0 || err.status >= 500))) throw err;
      unread = err;
    }
    if (!unread) {
      if (!m) {
        c.io.err(`sbx: ${w}: no migration of it is listed any more`);
        return SBX_EXIT.failed;
      }
      if (m.attempt !== attempt) {
        c.io.err(
          `sbx: ${w}: now attempt ${cell(m.attempt)} (${cell(m.state)}): another start or undo replaced the one followed here`,
        );
        return SBX_EXIT.failed;
      }
      const ended = endOf(m, undo);
      if (ended !== undefined) {
        // One document at the end (as `templates activate --wait --json`): the start's answer, with
        // the migration as it ended.
        if (c.json) c.io.out(JSON.stringify({ ...start, migration: m }) + '\n');
        if (ended.ok) {
          if (!c.json) c.io.out(`${w}: ${ended.text}\n`);
          return SBX_EXIT.ok;
        }
        c.io.err(`sbx: ${w}: ${ended.text}`);
        return SBX_EXIT.failed;
      }
      const step = stepText(m);
      if (step !== said && !c.json) c.io.err(`${w}: ${step}`);
      said = step;
    }
    const left = end - now();
    if (left <= 0) {
      c.io.err(
        `sbx: timed out after ${timeoutS} s waiting for ${w} to be ${undo ? 'moved back' : 'migrated'}; it goes on (exit ${SBX_EXIT.timedOut})`,
      );
      return SBX_EXIT.timedOut;
    }
    await sleep(unread ? retryWaitMs(unread, left) : Math.min(MIGRATE_POLL_MS, left), c.signal);
    if (c.signal?.aborted) return SBX_EXIT.interrupted;
  }
}

/** Whether, and how, a followed migration has ended. */
function endOf(m: SbxMigration, undo: boolean): { ok: boolean; text: string } | undefined {
  if (undo) {
    if (m.state === 'undone')
      return { ok: true, text: `undone: its sandboxes run on ${cell(m.worker)} again` };
    if (m.state === 'done')
      return {
        ok: false,
        text: `the undo ended early: ${reasonText(m.reason)}; its sandboxes stay on ${cell(m.to.worker)}`,
      };
    return undefined;
  }
  if (m.state === 'done')
    return {
      ok: true,
      text: `done: its sandboxes run on ${cell(m.to.worker)} (${cell(m.to.template)} build ${shortId(m.to.buildId)})`,
    };
  if (m.state === 'failed')
    return {
      ok: false,
      text: `failed: ${reasonText(m.reason)}; the old worker serves again (nothing moved stays moved)`,
    };
  return undefined;
}

/**
 * `sbx admin migrate WORKER [--to BUILD] [--host HOST] [--grace S] [--wait [--timeout S]]`: start
 * the migration of a declared worker's sandboxes to a store build on its host (D8).
 */
export async function cmdAdminMigrate(
  c: SbxCtx,
  worker: string,
  body: { to?: string; host?: string; graceSeconds?: number },
  wait: { yes: boolean; wait: boolean; timeoutS?: number },
): Promise<number> {
  const w = sanitizeCell(worker);
  try {
    // It drains a live worker: without --yes, what it would do (no read: the start judges it).
    if (!wait.yes) {
      if (c.json) c.io.out(JSON.stringify({ preview: true, worker, ...body }) + '\n');
      else {
        const grace = body.graceSeconds ?? MIGRATE_GRACE_DEFAULT_S;
        c.io.out(
          `would migrate ${w}${body.host ? ` on ${sanitizeCell(body.host)}` : ''} to ` +
            (body.to
              ? `build ${sanitizeCell(body.to)}`
              : 'the kept-active replica of its template, else of default, that its host owns') +
            `: its host's agent drains, stops and disables ${w} (commands in flight get ${grace} s), then moves each workspace into the target's shared root\n` +
            `meanwhile its sandboxes wait (503 migrating); each one's record names the target once its files are moved, and a failure moves them back and starts ${w} again\n`,
        );
      }
      c.io.err('sbx: preview: nothing changed: run again with --yes to start it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.startMigration({ worker, ...body });
    const m = r.migration;
    if (c.json) {
      if (!wait.wait) c.io.out(JSON.stringify(r) + '\n');
    } else {
      c.io.out(
        `${cell(m.worker)}: migrating on ${cell(m.host)} to ${target(m)}, attempt ${cell(m.attempt)}, grace ${cell(m.graceSeconds)} s; ` +
          'its sandboxes wait (503 migrating) until it is done\n',
      );
      if (!wait.wait)
        c.io.out("follow it with 'mocactl sbx admin migrations', or run it with --wait\n");
    }
    if (!wait.wait) return SBX_EXIT.ok;
    return await follow(c, r, false, wait.timeoutS ?? MIGRATE_WAIT_S);
  } catch (err) {
    return refused(c, err, 'migration_refused', MIGRATION_REFUSED);
  }
}

/**
 * `sbx admin migrate WORKER --undo [--yes] [--wait [--timeout S]]` (D10): without --yes, what the
 * undo of the done migration does, read from GET /v1/admin/migrations, and nothing written; with
 * --yes, the undo.
 */
export async function cmdAdminUndo(
  c: SbxCtx,
  worker: string,
  opts: { yes: boolean; wait: boolean; timeoutS?: number },
): Promise<number> {
  const w = sanitizeCell(worker);
  try {
    if (!opts.yes) {
      const m = (await c.api.listMigrations()).migrations.find((x) => x.worker === worker);
      if (!m) {
        c.io.err(`sbx: ${w}: no migration of it is listed (see mocactl sbx admin migrations)`);
        return SBX_EXIT.failed;
      }
      if (m.state !== 'done') {
        c.io.err(`sbx: ${w}: its migration is ${cell(m.state)}: only a done migration is undone`);
        return SBX_EXIT.failed;
      }
      if (c.json) c.io.out(JSON.stringify({ preview: true, migration: m }) + '\n');
      else
        c.io.out(
          `would undo ${w}'s migration on ${cell(m.host)} (attempt ${cell(m.attempt)}, done): its ${keyCount(m)} workspaces move back from ${target(m)} to ${w}, and their sandboxes' records follow\n` +
            `meanwhile every sandbox on ${cell(m.to.worker)} waits (503 migrating); sandboxes created on it since the migration stay there\n` +
            // Within one template (not a fold such as default-w2 into default) its default tag may
            // name the replica since the flip: it goes back first (D10).
            (m.from.template === m.to.template
              ? `if template ${cell(m.to.template)}'s default tag names the replica, move it back first, so new creates go back to ${w}: mocactl sbx templates tag ${cell(m.to.template)} default --build ${cell(m.from.buildId)}\n`
              : ''),
        );
      c.io.err('sbx: preview: nothing changed: run again with --yes to undo it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.undoMigration(worker);
    const m = r.migration;
    if (c.json) {
      if (!opts.wait) c.io.out(JSON.stringify(r) + '\n');
    } else
      c.io.out(
        `${w}: undoing on ${cell(m.host)}, attempt ${cell(m.attempt)}: ${cell(m.to.worker)} drains and its ${keyCount(m)} workspaces move back to ${w}\n`,
      );
    if (!opts.wait) return SBX_EXIT.ok;
    return await follow(c, r, true, opts.timeoutS ?? MIGRATE_WAIT_S);
  } catch (err) {
    return refused(c, err, 'migration_refused', MIGRATION_REFUSED);
  }
}

/** `sbx admin migrate WORKER --cancel`: a migration, or an undo, before its files are moved. */
export async function cmdAdminMigrateCancel(
  c: SbxCtx,
  worker: string,
  yes: boolean,
): Promise<number> {
  const w = sanitizeCell(worker);
  try {
    if (!yes) {
      const m = (await c.api.listMigrations()).migrations.find((x) => x.worker === worker);
      if (!m) {
        c.io.err(`sbx: ${w}: no migration of it is listed (see mocactl sbx admin migrations)`);
        return SBX_EXIT.failed;
      }
      // As the server refuses it: files reported moved (`moved`, or an undo's keys moved back).
      if (
        m.state === 'moved' ||
        m.movedBack === true ||
        (m.state !== 'draining' && m.state !== 'undoing')
      ) {
        c.io.err(
          `sbx: ${w}: its migration is ${cell(m.state)}: ${
            m.state === 'moved' || m.movedBack === true
              ? MIGRATION_REFUSED.moved
              : 'only a draining migration or an undoing one is cancelled'
          }`,
        );
        return SBX_EXIT.failed;
      }
      if (c.json) c.io.out(JSON.stringify({ preview: true, migration: m }) + '\n');
      else
        c.io.out(
          m.state === 'draining'
            ? `would cancel ${w}'s migration on ${cell(m.host)} (attempt ${cell(m.attempt)}, draining): its agent moves back what it moved, and ${w} serves again\n`
            : `would cancel ${w}'s undo on ${cell(m.host)} (attempt ${cell(m.attempt)}, undoing): its agent moves the keys back into ${cell(m.to.worker)}'s root, and its sandboxes stay there\n`,
        );
      c.io.err('sbx: preview: nothing changed: run again with --yes to cancel it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.cancelMigration(worker);
    const m = r.migration;
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else
      c.io.out(
        m.state === 'failed'
          ? `${cell(m.worker)}: cancelled (failed): its agent moves back what it moved, and the old worker serves again\n`
          : `${cell(m.worker)}: undo cancelled (${cell(m.state)}): its agent moves the keys back into ${cell(m.to.worker)}'s root, and its sandboxes stay there\n`,
      );
    return SBX_EXIT.ok;
  } catch (err) {
    return refused(c, err, 'migration_refused', MIGRATION_REFUSED);
  }
}

/**
 * `sbx admin migrate WORKER --abandon [--moved-back K1,K2] [--yes]` (final review I4): a migration
 * or an undo whose host was lost for good (silent past 60 s), ended without its agent. Without
 * --yes, what it would do, read from GET /v1/admin/migrations, and nothing written: which records
 * stay where, and which keys to check on the shared storage.
 */
export async function cmdAdminMigrateAbandon(
  c: SbxCtx,
  worker: string,
  movedBack: string[] | undefined,
  yes: boolean,
): Promise<number> {
  const w = sanitizeCell(worker);
  try {
    if (!yes) {
      const m = (await c.api.listMigrations()).migrations.find((x) => x.worker === worker);
      if (!m) {
        c.io.err(`sbx: ${w}: no migration of it is listed (see mocactl sbx admin migrations)`);
        return SBX_EXIT.failed;
      }
      // The server's rule: an undo, or one ended early and not yet rolled forward (acknowledged).
      const undo =
        m.state === 'undoing' ||
        (m.state === 'done' && m.undoEnded === true && m.acked !== m.attempt);
      if (m.state === 'moved' || m.movedBack === true) {
        c.io.err(`sbx: ${w}: its migration is ${cell(m.state)}: ${MIGRATION_REFUSED.moved}`);
        return SBX_EXIT.failed;
      }
      if (movedBack && !undo) {
        c.io.err(`sbx: ${w}: --moved-back is for an undo only: its migration is ${cell(m.state)}`);
        return SBX_EXIT.failed;
      }
      if (m.state !== 'draining' && !undo) {
        c.io.err(
          `sbx: ${w}: its migration is ${cell(m.state)}: only a draining migration, or an undo not yet rolled forward, waits on its host`,
        );
        return SBX_EXIT.failed;
      }
      if (c.json)
        c.io.out(
          JSON.stringify({ preview: true, migration: m, ...(movedBack ? { movedBack } : {}) }) +
            '\n',
        );
      else {
        const lines = [
          `would abandon ${w}'s ${undo ? 'undo' : 'migration'} on ${cell(m.host)} (attempt ${cell(m.attempt)}, ${cell(m.state)}): it ends without its agent, and its sandboxes no longer wait (503 migrating); the control plane refuses it unless ${cell(m.host)} has sent nothing for 60 s`,
          undo
            ? `the records stay on ${cell(m.to.worker)}: check ${cell(m.to.worker)}'s shared root for a .moved-<key> mark of each of its ${keyCount(m)} keys: a key with one went back to ${cell(m.host)}'s disk, and its files are lost with the host; name those with --moved-back to record them`
            : `the records stay on ${w}, on the lost host; the keys its agent had moved into ${cell(m.to.worker)}'s shared root are named by no record: check that root for them`,
          ...(movedBack
            ? [`recorded as moved back: ${movedBack.map(sanitizeCell).join(', ')}`]
            : []),
          `should ${cell(m.host)} come back, its agent finds no entry and moves ${undo ? "its keys back into the target's root" : 'back what it moved, then starts ' + w}`,
        ];
        c.io.out(lines.join('\n') + '\n');
        if (undo && m.keys?.length) c.io.out(`keys: ${m.keys.map(sanitizeCell).join(' ')}\n`);
      }
      c.io.err('sbx: preview: nothing changed: run again with --yes to abandon it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.abandonMigration(worker, movedBack ? { movedBack } : {});
    if (c.json) {
      c.io.out(JSON.stringify(r) + '\n');
      return SBX_EXIT.ok;
    }
    const m = r.migration;
    c.io.out(`${cell(m.worker)}: abandoned (${cell(m.state)}): ${sanitizeCell(r.note)}\n`);
    if (r.check && r.check.length > 0) c.io.out(`check: ${r.check.map(sanitizeCell).join(' ')}\n`);
    return SBX_EXIT.ok;
  } catch (err) {
    return refused(c, err, 'migration_refused', MIGRATION_REFUSED);
  }
}

/** `sbx admin migrations`: every migration, its state, attempt and why. */
export async function cmdAdminMigrations(c: SbxCtx): Promise<number> {
  try {
    const r = await c.api.listMigrations();
    if (c.json) {
      c.io.out(JSON.stringify(r) + '\n');
      return SBX_EXIT.ok;
    }
    if (r.migrations.length === 0) {
      c.io.out('no migrations\n');
      return SBX_EXIT.ok;
    }
    c.io.out(
      columns(
        ['WORKER', 'HOST', 'FROM', 'TO', 'STATE', 'ATTEMPT', 'SINCE', 'KEYS', 'REASON'],
        r.migrations.map((m) => [
          cell(m.worker),
          cell(m.host),
          cell(m.from.template),
          `${cell(m.to.template)} ${cell(m.to.worker)}`,
          m.abandoned
            ? `${cell(m.state)} (abandoned)`
            : m.undoEnded
              ? `${cell(m.state)} (undo ended)`
              : cell(m.state),
          cell(m.attempt),
          iso(m.since),
          m.keys == null ? '-' : String(m.keys.length),
          cell(m.reason),
        ]),
      ),
    );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/** Where a move goes, said provisional (plan 5 Task 5 S2): the release decides again. */
const moveTo = (to: string | null | undefined, preview: boolean): string =>
  to
    ? preview
      ? `to ${sanitizeCell(to)} (provisional: its release decides again, and the best target then if ${sanitizeCell(to)} is no target)`
      : `to ${sanitizeCell(to)} (provisional: decided again at its release)`
    : preview
      ? 'to the best target at its release (fewest of its replica siblings, then fewest workers running, then the host id)'
      : 'to the best target at its release';

/**
 * `sbx admin move BUILD [--to HOST] [--grace S] [--yes]` (D7): without --yes, what the move does,
 * read from the failover view, and nothing asked; with --yes, the request.
 */
export async function cmdAdminMove(
  c: SbxCtx,
  build: string,
  body: { to?: string; graceSeconds?: number },
  yes: boolean,
): Promise<number> {
  const b = sanitizeCell(build);
  try {
    if (!yes) {
      const v = await c.api.getFailoverView();
      const f = v.builds.find((x) => x.buildId === build);
      const grace = body.graceSeconds ?? MOVE_GRACE_DEFAULT_S;
      const lines = [
        `would move ${b}` +
          (f
            ? ` (template ${cell(f.template)}, worker ${cell(f.worker)}) off ${cell(f.owner)} (epoch ${cell(f.epoch)})`
            : '') +
          ` ${moveTo(body.to, true)}`,
        `its worker drains with a grace of ${grace} s: commands in flight get ${grace} s, its open leases end host_drained (every file is kept), and every build sharing the worker moves with it`,
        ...(f
          ? []
          : [
              `${b} is not in the failover view by that id (a handle, or no ownership record): the control plane judges it at the write`,
            ]),
      ];
      if (c.json)
        c.io.out(JSON.stringify({ preview: true, build, ...body, owner: f ?? null }) + '\n');
      else c.io.out(lines.join('\n') + '\n');
      c.io.err('sbx: preview: nothing asked: run again with --yes to move it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.putBuildMove(build, body);
    if (c.json) {
      c.io.out(JSON.stringify(r) + '\n');
      return SBX_EXIT.ok;
    }
    const m = r.move;
    c.io.out(
      `${b}: move asked of ${cell(m.host)} (epoch ${cell(m.epoch)}) by ${cell(m.by)}, grace ${cell(m.graceSeconds)} s, ${moveTo(m.to, false)}` +
        `${r.record ? '' : ' (unchanged)'}\n` +
        `follow it with 'mocactl sbx admin failover --host ${sanitizeCell(m.host)}'\n`,
    );
    return SBX_EXIT.ok;
  } catch (err) {
    return refused(c, err, 'move_refused', MOVE_REFUSED);
  }
}

/** `sbx admin move BUILD --cancel`: the request goes, and the worker runs on where it is. */
export async function cmdAdminMoveCancel(c: SbxCtx, build: string, yes: boolean): Promise<number> {
  const b = sanitizeCell(build);
  try {
    if (!yes) {
      const mv = ((await c.api.getFailoverView()).moves ?? []).find((x) => x.buildId === build);
      if (c.json) c.io.out(JSON.stringify({ preview: true, build, move: mv ?? null }) + '\n');
      else
        c.io.out(
          mv
            ? `would cancel the move of ${b} asked of ${cell(mv.host)} by ${cell(mv.by)} at ${iso(mv.since)}: its worker runs on where it is (once released, it has moved, and the cancel changes nothing)\n`
            : `the failover view lists no move of ${b}: the cancel would change nothing (or the build is named by its handle)\n`,
        );
      c.io.err('sbx: preview: nothing changed: run again with --yes to cancel it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.deleteBuildMove(build);
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else
      c.io.out(
        r.record
          ? `${sanitizeCell(build)}: move cancelled: its worker runs on where it is\n`
          : `${sanitizeCell(build)}: no move was asked (or it already moved)\n`,
      );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/** `sbx admin clear-copy ID --build BUILD --host HOST` (#1454): a sticky incompatible copy. */
export async function cmdAdminClearCopy(
  c: SbxCtx,
  id: string,
  build: string,
  host: string,
  yes: boolean,
): Promise<number> {
  try {
    if (!yes) {
      const h = sanitizeCell(host);
      if (c.json) c.io.out(JSON.stringify({ preview: true, templateId: id, build, host }) + '\n');
      else
        c.io.out(
          `would clear ${h}'s sticky incompatible copy mark of ${sanitizeCell(id)} ${sanitizeCell(build)}: the next wanted pass lists the copy to ${h} again, and its agent copies and probes it; do it once the host is fixed (its egress CA, kernel or firmware)\n`,
        );
      c.io.err('sbx: preview: nothing changed: run again with --yes to clear it');
      return SBX_EXIT.ok;
    }
    if (!(await writing(c))) return SBX_EXIT.failed;
    const r = await c.api.clearCopyFailure(id, build, host);
    if (c.json) {
      c.io.out(JSON.stringify(r) + '\n');
      return SBX_EXIT.ok;
    }
    const h = cell(r.host);
    c.io.out(
      `${cell(r.templateId)} ${cell(r.buildId)}: ${h}'s incompatible copy mark cleared (it failed at ${iso(r.cleared?.at)}: ${cell(r.cleared?.reason)})\n` +
        `the next wanted pass lists the copy to ${h} again; ${h} is a move target once its probe passes and its inventory lists the build\n`,
    );
    return SBX_EXIT.ok;
  } catch (err) {
    return refused(c, err, 'copy_refused', COPY_REFUSED);
  }
}
