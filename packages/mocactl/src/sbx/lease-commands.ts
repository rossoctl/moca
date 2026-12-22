import { hintSessionsJson, hintSessionsText, liveSessions, type ProcessProbe } from './hint.js';
import {
  LeaseControlError,
  type LeaseEvent,
  type LeaseSessionView,
  type LeaseStatusView,
  type SandboxModeName,
} from '@moca/sandbox-client';
import { ApiError } from '../api/errors.js';
import { describeError } from '../core/messages.js';
import { sanitizeCell, sanitizeRemote } from '../core/sanitize.js';
import { rulesFor } from './agent-config.js';
import type { SbxBuild, SbxSandbox } from './api.js';
import { failed, SBX_EXIT, type SbxCtx } from './commands.js';
import { agoText, lifetimeText, relativeText, validLifetime } from './lifetime.js';
import {
  jwtMode,
  mintWaitOf,
  openExec,
  sandboxFailureText,
  SHORT_MINT_WAIT_MS,
  type ExecFactory,
} from './exec.js';
import {
  modeRank,
  pendingText,
  sendSetMode,
  setModeFailureText,
  UPGRADE_NEEDS_TTY,
} from './mode.js';
import { printNotices } from './notices.js';
import { processDisplay, processRowText } from './proc.js';

/**
 * `mocactl sbx mode`, `reset` and `get` (lease-mode spec §5, §8): a sandbox's mode, changed and
 * sent to the worker; its lease, ended; and both, shown. Each prints the lease event the user has
 * not seen yet (notices.ts).
 */

const withSignal = (c: SbxCtx) => (c.signal ? { signal: c.signal } : {});

/**
 * The `at_unix_ms` of the end the command reports itself: the status's pending event, when it is
 * the end for `reason` (P4-R17). Its identity, so another end with the same text still prints.
 */
const ownEnd = (pending: LeaseEvent | undefined, reason: string): number | undefined =>
  pending?.state === 'end' && pending.reason === reason ? pending.atUnixMs : undefined;

/** A set_mode the worker did not get (spec §8.2): the mode is stored, and lands at the next command. */
const modeStoredText = (mode: SandboxModeName, epoch: number, code: string): string =>
  `mode ${mode} stored (epoch ${epoch}); the worker could not be reached (${code}): it applies at the next command`;

/** A connection that could not be opened (the token mint): its own exit, never the command's. */
function connFailed(c: SbxCtx, err: unknown): number {
  if (err instanceof ApiError) return failed(c, err);
  if (c.signal?.aborted) return SBX_EXIT.interrupted;
  c.io.err(`sbx: ${sandboxFailureText(err)}`);
  return SBX_EXIT.failed;
}

/**
 * `mocactl sbx mode <mode> [SANDBOX] [--idle-timeout S]` (spec §8.1, §8.2). The record is read first: a
 * move to a higher rank is an upgrade, the user's own act at a terminal. The PUT keeps the record's
 * idle timeout and cache drop unless `--idle-timeout` or `--cache-drop` is given (an omitted one
 * is stored as 0). Then the PUT's
 * set-mode token is sent once (sendSetMode); a worker that cannot be reached is pending, exit 0,
 * and Ctrl-C leaves it pending too, exit 130 (P4-R12).
 */
export async function cmdMode(
  c: SbxCtx,
  id: string,
  mode: SandboxModeName,
  o: {
    idleTimeoutS?: number;
    cacheDropS?: number;
    tty: boolean;
    factory?: ExecFactory;
    /** The working directory is bound to this sandbox (`.sbx/sandbox.json`): `up` wrote its rules. */
    boundHere?: boolean;
  },
): Promise<number> {
  let s: SbxSandbox;
  let setModeToken: string;
  let was: SandboxModeName;
  try {
    const cur = await c.api.getSandbox(id);
    was = cur.mode;
    if (modeRank(mode) > modeRank(cur.mode) && !o.tty) {
      c.io.err(`sbx: ${UPGRADE_NEEDS_TTY}`);
      return SBX_EXIT.usage;
    }
    // What the PUT sends beyond the mode: each setting given, else the current one carried.
    const given = {
      ...(o.idleTimeoutS !== undefined ? { idleTimeoutS: o.idleTimeoutS } : {}),
      ...(o.cacheDropS !== undefined ? { cacheDropS: o.cacheDropS } : {}),
    };
    const carried: { idleTimeoutS?: number; cacheDropS?: number } = {
      ...(o.idleTimeoutS === undefined && cur.idleTimeoutS > 0
        ? { idleTimeoutS: cur.idleTimeoutS }
        : {}),
      ...(o.cacheDropS === undefined && cur.cacheDropS > 0 ? { cacheDropS: cur.cacheDropS } : {}),
    };
    // A carried setting an operator's lowered ceiling refuses must not refuse the mode change: the
    // control plane's 400 names the field, so that one is sent again without, stored as 0, the
    // worker's, and said (P4-R18). Any other refusal, a given setting's included, is the caller's.
    const reset: Array<keyof typeof carried> = [];
    for (;;) {
      try {
        ({ sandbox: s, setModeToken } = await c.api.setSandboxMode(id, {
          mode,
          ...carried,
          ...given,
        }));
        break;
      } catch (err) {
        const key =
          err instanceof ApiError && err.status === 400 && err.code === 'invalid_request'
            ? (Object.keys(carried) as Array<keyof typeof carried>).find((k) =>
                err.message.includes(k),
              )
            : undefined;
        if (key === undefined) throw err;
        reset.push(key);
        delete carried[key];
      }
    }
    for (const key of reset) {
      const what = key === 'idleTimeoutS' ? 'idle timeout' : 'cache drop';
      const was = key === 'idleTimeoutS' ? cur.idleTimeoutS : cur.cacheDropS;
      c.io.err(
        `sbx: ${what} reset to the worker default: the deployment's ceiling no longer allows ${was} s`,
      );
    }
  } catch (err) {
    return failed(c, err);
  }
  // Nothing rewrites the CLAUDE.md / AGENTS.md block `up` wrote for the old mode (review
  // #4569829055); lease and lease+processes share one, so only a change of text is said.
  if (o.boundHere && rulesFor(was) !== rulesFor(s.mode)) {
    c.io.err('sbx: run "mocactl sbx up" to update the agent rules');
  }
  const stored = `mode ${s.mode} stored (epoch ${s.modeEpoch})`;
  let x;
  try {
    x = await openExec(c, id, o.factory, mintWaitOf(c));
  } catch (err) {
    if (c.signal?.aborted) return pendingByCtrlC(c, s);
    c.io.err(`sbx: ${stored}, but set_mode was not sent`);
    return connFailed(c, err);
  }
  try {
    const r = await sendSetMode(x, c.api, id, setModeToken, c.signal);
    if (r.outcome === 'pending') {
      c.io.out(modeStoredText(s.mode, s.modeEpoch, r.code) + '\n');
      return SBX_EXIT.ok;
    }
    // A downgrade ends a live lease (spec §5): its end comes back as the status's pending event,
    // said once (a later set_mode still carries it until a lease Exec does), by the stdout line
    // alone: marked seen with no notice line (P4-R17).
    const own = ownEnd(r.status.pending, 'mode_change');
    const fresh = printNotices(c, id, [r.status.pending], own);
    c.io.out(`mode ${s.mode} (epoch ${s.modeEpoch})\n`);
    if (own !== undefined && fresh.some((ev) => ev.atUnixMs === own)) {
      c.io.out('lease ended (mode_change)\n');
    }
    // A downgrade from lease+processes keeps the lease and stops its tracked processes; only this
    // call's answer lists them, and none when a racing lease Exec did the stop (P5-R21, P5-R30).
    const stopped = r.status.stopped ?? [];
    if (stopped.length > 0) {
      const what = stopped.length === 1 ? 'process' : 'processes';
      c.io.out(
        `stopped ${stopped.length} tracked ${what}: ${stopped.map(processDisplay).join(', ')}\n`,
      );
    }
    return SBX_EXIT.ok;
  } catch (err) {
    if (c.signal?.aborted) return pendingByCtrlC(c, s);
    if (err instanceof ApiError) {
      c.io.err(`sbx: ${stored}, but set_mode was not sent`);
      return failed(c, err);
    }
    c.io.err(`sbx: ${stored}, but ${setModeFailureText(err)}`);
    return SBX_EXIT.failed;
  } finally {
    x.close();
  }
}

/** Ctrl-C during a set_mode: the mode is stored, as for a worker that could not be reached. */
function pendingByCtrlC(c: SbxCtx, s: SbxSandbox): number {
  c.io.out(modeStoredText(s.mode, s.modeEpoch, 'cancelled') + '\n');
  return SBX_EXIT.interrupted;
}

/**
 * `mocactl sbx reset [SANDBOX]` (spec §8.3): ends the live lease, so the next command starts a new
 * guest. The status is asked first, so a reset of no lease is a no-op; a per-exec sandbox (the
 * token's mode, as `sandbox_info` decides it) has none, and no lease call is made (P4-R9).
 * Ctrl-C is exit 130: the worker may still end the lease.
 */
export async function cmdReset(c: SbxCtx, id: string, factory?: ExecFactory): Promise<number> {
  let x;
  try {
    x = await openExec(c, id, factory, mintWaitOf(c));
  } catch (err) {
    return connFailed(c, err);
  }
  try {
    if (jwtMode(x.token.token) === 'per-exec') {
      c.io.out('no lease\n');
      return SBX_EXIT.ok;
    }
    const before = await x.leaseControl('status', undefined, withSignal(c));
    if (before.state === 'none') {
      printNotices(c, id, [before.pending]);
      c.io.out('no lease\n');
      return SBX_EXIT.ok;
    }
    const after = await x.leaseControl('reset', undefined, withSignal(c));
    // The stdout line reports the reset's end: marked seen with no notice line (P4-R17).
    printNotices(c, id, [before.pending, after.pending], ownEnd(after.pending, 'reset'));
    c.io.out('lease ended (reset)\n');
    return SBX_EXIT.ok;
  } catch (err) {
    if (c.signal?.aborted) {
      c.io.err('sbx: interrupted: the worker may still end the lease');
      return SBX_EXIT.interrupted;
    }
    if (err instanceof LeaseControlError) {
      c.io.err(`sbx: reset failed (${err.code}): ${sanitizeRemote(err.message)}`);
      return SBX_EXIT.failed;
    }
    return connFailed(c, err);
  } finally {
    x.close();
  }
}

type LeaseInfo = LeaseStatusView | { error: string } | null;

const errorCode = (err: unknown): string =>
  err instanceof LeaseControlError || err instanceof ApiError ? err.code : 'failed';

/**
 * `mocactl sbx get [SANDBOX] [--json]`: the record's id, name, owner, template, build (with the
 * build's memory and vCPUs, #1260), state, created time, expires or ended time, idle lifetime,
 * mode, epoch, idle timeout and cache drop, and the lease as the worker has it, with its tracked
 * processes. A per-exec sandbox has no lease to ask about (P4-R9). A lease record whose epoch the
 * worker does not know (a set_mode that was pending) gets its set_mode again, with a mode token
 * minted now (spec §8.2). A failed status is shown, not a failed get, and so is a failed build
 * lookup. `--json` is the record as the API answers it, its buildId included, with no build lookup.
 * With `hints` (the binding's root), the live `sbx mcp` sessions `sbx hint` can name.
 */
export async function cmdGet(
  c: SbxCtx,
  id: string,
  factory?: ExecFactory,
  hints?: { root: string; probe: ProcessProbe },
): Promise<number> {
  let s: SbxSandbox;
  try {
    s = await c.api.getSandbox(id);
  } catch (err) {
    return failed(c, err);
  }
  let lease: LeaseInfo = null;
  let setMode:
    { outcome: 'applied' } | { outcome: 'pending'; code: string } | { error: string } | undefined;
  let code: number = SBX_EXIT.ok;
  if (modeRank(s.mode) > 0) {
    let x;
    try {
      x = await openExec(c, id, factory, {
        ...mintWaitOf(c),
        // A read waits a minute at most for the worker (§7.4); its activity: false mint is never
        // answered with a wait by a current control plane, so the bound is only a backstop.
        waitBudgetMs: SHORT_MINT_WAIT_MS,
        activity: false,
      });
    } catch (err) {
      if (c.signal?.aborted) return SBX_EXIT.interrupted;
      lease = { error: errorCode(err) };
    }
    if (x) {
      try {
        let v = await x.leaseControl('status', undefined, withSignal(c));
        printNotices(c, id, [v.pending]);
        if (!v.epochKnown) {
          try {
            const { setModeToken } = await c.api.mintSandboxModeToken(id, {
              activity: false,
            });
            const r = await sendSetMode(x, c.api, id, setModeToken, c.signal, false);
            if (r.outcome === 'applied') {
              c.io.err(`re-sent mode ${s.mode}: applied`);
              v = r.status;
              printNotices(c, id, [v.pending]);
              setMode = { outcome: 'applied' };
            } else {
              // create's line for a pending set_mode (review #4569829068).
              c.io.err(`sbx: ${pendingText(id, r.code)}`);
              setMode = { outcome: 'pending', code: r.code };
            }
          } catch (err) {
            if (c.signal?.aborted) throw err;
            // In --json too, as create says it: the mode is stored, and was not applied.
            const text = err instanceof ApiError ? describeError(err) : setModeFailureText(err);
            c.io.err(`sbx: re-sending mode ${s.mode} failed: ${text}`);
            setMode = { error: text };
            code = SBX_EXIT.failed;
          }
        }
        lease = v;
      } catch (err) {
        if (c.signal?.aborted) return SBX_EXIT.interrupted;
        lease = { error: errorCode(err) };
      } finally {
        x.close();
      }
    }
  }
  const live = hints ? liveSessions(hints.root, id, hints.probe) : undefined;
  if (c.json) {
    c.io.out(
      JSON.stringify({
        sandbox: s,
        lease,
        ...(setMode ? { setMode } : {}),
        ...(live ? { hintSessions: hintSessionsJson(live) } : {}),
      }) + '\n',
    );
    return code;
  }
  // The build the sandbox keeps, not the template's default (#1260): its size is the build's spec.
  let build: SbxBuild | undefined;
  if (typeof s.buildId === 'string' && typeof s.template === 'string') {
    try {
      build = await c.api.getTemplateBuild(s.template, s.buildId);
    } catch {
      if (c.signal?.aborted) return SBX_EXIT.interrupted;
    }
  }
  const nowS = Math.floor((c.now ?? c.rt.now)() / 1000);
  const ended = s.state === 'terminated';
  // The idle timeout and cache drop are a lease's: a per-exec sandbox keeps one it was given, unused
  // until an upgrade (sbx mode keeps it), so it is shown with that said (#1255). A live lease's
  // status carries the values the worker resolves and applies (#1254); prefer those over the stored
  // request when the worker answered with one.
  const liveStatus =
    lease !== null &&
    !('error' in lease) &&
    (lease.state === 'active' || lease.state === 'expiring')
      ? lease
      : null;
  const leaseSetting = (stored: number, effective: number | undefined): string =>
    modeRank(s.mode) === 0
      ? stored > 0
        ? `${stored} s (used once in a lease mode)`
        : 'n/a (per-exec)'
      : effective !== undefined && effective > 0
        ? `${effective} s`
        : stored > 0
          ? `${stored} s`
          : 'worker default';
  const rows: Array<[string, string]> = [
    ['id', cellText(s.id)],
    ['name', typeof s.name === 'string' && s.name !== '' ? sanitizeCell(s.name) : '(none)'],
    ['owner', cellText(s.owner)],
    ['template', cellText(s.template)],
    ['build', buildText(s, build)],
    ['memory', sizeText(build?.spec?.guest_mb, (n) => `${n} MiB`)],
    ['vcpus', sizeText(build?.spec?.vcpus, String)],
    [
      'state',
      cellText(
        ended && typeof s.reason === 'string'
          ? `terminated (${s.reason}${typeof s.dismissedAt === 'number' ? ', dismissed' : ''})`
          : s.state,
      ),
    ],
    ['created', timeText(s.createdAt, (t) => agoText(t, nowS))],
    ...endRows(s, nowS),
    ...(validLifetime(s.idleLifetimeS)
      ? [['lifetime', `${lifetimeText(s.idleLifetimeS)} without use`] as [string, string]]
      : []),
    [
      'mode',
      `${cellText(s.mode)} (${Object.hasOwn(MODE_TEXT, s.mode) ? MODE_TEXT[s.mode] : 'unknown mode'})`,
    ],
    ['epoch', `${s.modeEpoch} (raised by each accepted mode change)`],
    ['idle timeout', leaseSetting(s.idleTimeoutS, liveStatus?.idleTimeoutS)],
    ['cache drop', leaseSetting(s.cacheDropS, liveStatus?.effectiveCacheDropS)],
    ['lease', leaseText(lease)],
  ];
  // The tracked processes, exited ones included (P5-R16): at lease+processes, or whenever the
  // worker has some; one per line, ids as `sbx proc` takes them (p<id>).
  if (lease !== null && !('error' in lease) && (s.mode === 'lease+processes' || lease.processes)) {
    const ps = (lease.processes ?? []).map(processRowText);
    // The worker's mirror, refreshed by each call (P5-R38): a status touches no guest, so it
    // cannot touch the lease's idle clock either.
    if (ps.length) ps.push('(as of the last call)');
    rows.push(['processes', ps.length ? ps.join(`\n${' '.repeat(14)}`) : 'none']);
  }
  // The sessions on the live lease, from a worker with lease hints on: one per line.
  if (liveStatus?.sessions) {
    rows.push(['sessions', liveStatus.sessions.map(leaseSessionText).join(`\n${' '.repeat(14)}`)]);
  }
  if (live) rows.push(['hint session', hintSessionsText(live)]);
  for (const [k, v] of rows) c.io.out(`${k.padEnd(14)}${v}\n`);
  return code;
}

/** What each mode keeps between commands, for `sbx get`'s mode row (#1255). */
const MODE_TEXT: Partial<Record<SandboxModeName, string>> = {
  'per-exec': 'a fresh VM for every command; only /workspace is kept',
  lease: 'one VM kept between commands until the idle timeout',
  'lease+processes': 'one VM kept between commands, background processes too',
};

/**
 * An epoch-seconds time in UTC with how long ago or ahead it is: `2027-01-15T08:00:00Z (2 d ago)`.
 * One the record leaves out, or that is not a date (null, NaN, out of Date's range), is `(unknown)`,
 * never a thrown RangeError: an older control plane may not send it. `relative` is asked only for a
 * time that passed that check.
 */
function timeText(epochS: unknown, relative: (t: number) => string): string {
  if (!isTime(epochS)) return '(unknown)';
  return `${new Date(epochS * 1000).toISOString().replace('.000Z', 'Z')} (${relative(epochS)})`;
}

/** Whether a record's time is a date: a number (not null, which counts as 0), in Date's range. */
const isTime = (v: unknown): v is number =>
  typeof v === 'number' && !Number.isNaN(new Date(v * 1000).getTime());

/**
 * A server string as one table cell: one line (sanitizeCell, so a `\n` in it cannot forge a row
 * below), or `(unknown)` for a field an older control plane leaves out.
 */
const cellText = (v: unknown): string => (typeof v === 'string' ? sanitizeCell(v) : '(unknown)');

/**
 * A live sandbox's deadline, or an ended one's end. The control plane's state says which, so a
 * live record past its deadline (clock skew) keeps its expires row, the relative text matching the
 * time printed beside it (sbx list, which prints no time, says `in <1 min` instead). An ended one
 * ended at its end time, else at its deadline if that has passed; with neither (missing, null, not a
 * date, or a deadline still ahead) it has no ended row rather than a time it cannot know.
 */
function endRows(s: SbxSandbox, nowS: number): Array<[string, string]> {
  if (s.state !== 'terminated') {
    return [['expires', timeText(s.expiresAt, (t) => relativeText(t, nowS))]];
  }
  // isTime, not `??`: a null deadline counts as 0 in `<=`, and a bad end time falls back to the
  // deadline rather than printing (unknown).
  const end = isTime(s.terminatedAt)
    ? s.terminatedAt
    : isTime(s.expiresAt) && s.expiresAt <= nowS
      ? s.expiresAt
      : undefined;
  return end === undefined ? [] : [['ended', timeText(end, (t) => agoText(t, nowS))]];
}

/**
 * The sandbox's build id, with the lookup's handle (when it is not the id, as an imported build's
 * is) and tags: `sha256:… (b-…, default)`. `(not recorded)` for a sandbox from before builds were
 * recorded (null) or from an older control plane (absent); the id alone when the lookup failed.
 */
function buildText(s: SbxSandbox, b: SbxBuild | undefined): string {
  if (typeof s.buildId !== 'string') return '(not recorded)';
  const extra = [
    ...(typeof b?.handle === 'string' && b.handle !== s.buildId ? [b.handle] : []),
    ...(Array.isArray(b?.tags) ? b.tags.filter((t) => typeof t === 'string') : []),
  ];
  return sanitizeCell(extra.length ? `${s.buildId} (${extra.join(', ')})` : s.buildId);
}

/** A build spec's size, or `(unknown)` when the lookup failed or its spec leaves it out. */
const sizeText = (v: unknown, text: (n: number) => string): string =>
  typeof v === 'number' && Number.isFinite(v) ? text(v) : '(unknown)';

/**
 * One lease session for `sbx get`: `mcp-1 after_turn: in_turn idle timeout, after_turn 60 s,
 * waiting idle timeout`; an unset value reads as the idle timeout it falls back to, an untagged
 * client's session as `(untagged)`.
 */
function leaseSessionText(v: LeaseSessionView): string {
  const value = (key: string, s: number): string =>
    v.source[key] === 'lease_idle'
      ? `${key} idle timeout`
      : key === 'after_turn' && s === 0
        ? `${key} off`
        : `${key} ${s} s`;
  return sanitizeCell(
    `${v.sessionId === '' ? '(untagged)' : v.sessionId} ${v.state}: ${value('in_turn', v.inTurnS)}, ` +
      `${value('after_turn', v.afterTurnS)}, ${value('waiting', v.waitingS)}`,
  );
}

function leaseText(lease: LeaseInfo): string {
  if (lease === null) return 'none (per-exec sandboxes have no lease)';
  if ('error' in lease) return `unknown (${sanitizeRemote(lease.error)})`;
  if (lease.state === 'none') return 'none';
  return `${lease.state} (age ${Math.floor(lease.ageMs / 1000)} s)`;
}
