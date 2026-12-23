import { readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import nodePath, { join, posix, resolve, type PlatformPath } from 'node:path';
import { q } from '@moca/sandbox-client';
import { ApiError, TOKEN_CODES } from '../api/errors.js';
import { describeError } from '../core/messages.js';
import { sanitizeCell, sanitizeRemote } from '../core/sanitize.js';
import {
  ConfigConflict,
  cortexMode,
  takeBackAgentConfig,
  writeAgentConfig,
} from './agent-config.js';
import {
  agentopProblem,
  CORTEX_INSTALL,
  installMocaSandbox,
  MOCA_SANDBOX,
  runAgentop,
  type AgentopExec,
} from './agentop.js';
import type { SbxSandbox } from './api.js';
import {
  createWaitingForActivation,
  displayWidth,
  failed,
  namedText,
  removeSandbox,
  sandboxGone,
  SBX_EXIT,
  type SbxCtx,
} from './commands.js';
import {
  execFailed,
  mintWaitOf,
  SHORT_MINT_WAIT_MS,
  openExec,
  sandboxFailureText,
  type ExecFactory,
  type OpenedExec,
} from './exec.js';
import { afterText, lifetimeNotTakenText, lifetimeText, validLifetime } from './lifetime.js';
import { noticingExec } from './notices.js';
import { readBindingFile } from './state.js';
import {
  PushError,
  advanceBaseline,
  applyPatch,
  bindingUrl,
  capture,
  hasUnpulled,
  isAgentConfigPath,
  isPromptPath,
  listChanges,
  MAX_STDOUT,
  NO_GIT_TEXT,
  NoGitError,
  patchChanges,
  planPush,
  pushTree,
  repoId,
  UnpulledError,
  writeBinding,
  type ChangeList,
  type FileChange,
  type PullSelection,
  type PushPlan,
} from './push.js';

/**
 * `mocactl sbx up`, `push` and `pull` (SBX0 §6.1, §6.2): the commands over push.ts. Every message
 * is on stderr; stdout carries only what a script reads (the sandbox id from `up`, the patch from
 * `pull`, the list of changes from `status`).
 */

/** The template `up` and `create` use when none is given (spec §6.1). */
export const DEFAULT_TEMPLATE = 'default';

const UNPULLED_TEXT = 'the sandbox has changes not yet pulled';

/** What `up` says in Cortex mode, every time: the blocking needs Claude Code to go through Cortex. */
export const CORTEX_NOTE =
  "Cortex blocks local tools in this repo's Claude Code sessions; Claude Code must reach the " +
  'model through Cortex (agentop configure claude-code).';

const mib = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`;
const when = (epochS: number) => new Date(epochS * 1000).toISOString();
const say = (c: SbxCtx, s: string) => c.io.err(`sbx: ${sanitizeRemote(s)}`);

/** Runs `fn` on one sandbox's Exec function, closing it after; failures become exit codes. */
async function withExec(
  c: SbxCtx,
  id: string,
  factory: ExecFactory | undefined,
  fn: (x: OpenedExec) => Promise<number>,
): Promise<number> {
  let x: OpenedExec;
  try {
    x = await openExec(c, id, factory, mintWaitOf(c));
  } catch (err) {
    return execFailed(c, err);
  }
  try {
    // Each Exec's lease events are said as they come (plan-4 M2).
    return await fn({ ...x, exec: noticingExec(c, id, x.exec) });
  } catch (err) {
    if (err instanceof PushError) {
      say(c, err.message);
      return SBX_EXIT.failed;
    }
    return execFailed(c, err);
  } finally {
    x.close();
  }
}

/** The plan, with what was left out said; or the exit code after saying why it was refused. */
async function plan(
  c: SbxCtx,
  root: string,
  o: { includeSecrets?: boolean; maxPush?: number; maxFile?: number; cwd?: string },
): Promise<PushPlan | number> {
  let p: PushPlan;
  try {
    p = await planPush(root, o);
  } catch (err) {
    if (!(err instanceof PushError)) throw err;
    say(c, err.message);
    return SBX_EXIT.failed;
  }
  // Said before anything is sent: run from a subdirectory, `up` and `push` still send the whole
  // work tree (the sandbox belongs to the working tree, not the directory), and the file count
  // alone does not make that obvious (#611).
  if (o.cwd !== undefined && resolve(o.cwd) !== resolve(root)) {
    say(
      c,
      `the whole work tree at ${root} (${p.files} files) is what gets pushed, not just the current directory`,
    );
  }
  if (p.excludedSecrets.length) {
    say(
      c,
      `not pushed, as they may hold secrets (--include-secrets pushes them): ${p.excludedSecrets.join(', ')}`,
    );
  }
  for (const s of p.skipped) say(c, `not pushed: ${s}`);
  return p;
}

async function doPush(
  c: SbxCtx,
  x: OpenedExec,
  id: string,
  p: PushPlan,
  guard: boolean,
): Promise<void> {
  await pushTree(x.exec, p, undefined, {
    guard,
    ...(c.signal ? { signal: c.signal } : {}),
    onChunk: (i, n) => {
      if (n > 1) c.io.err(`pushing part ${i} of ${n}`);
    },
  });
  c.io.err(`pushed ${p.files} files (${mib(p.bytes)}) to ${id}`);
}

export interface PushFlags {
  force: boolean;
  includeSecrets: boolean;
  maxPush?: number;
  maxFile?: number;
  /**
   * The directory `up`/`push` was run from, when known: not a CLI flag, but the plan says when it
   * differs from the work-tree root (#611). Both sides are `resolve`d before the comparison:
   * `repoRoot` returns git's `--show-toplevel` verbatim, which on Windows is forward-slashed where
   * `resolve` yields backslashes.
   */
  cwd?: string;
}

/** `mocactl sbx push`: refused while the sandbox holds changes not yet pulled, unless `--force`. */
export async function cmdPush(
  c: SbxCtx,
  root: string,
  id: string,
  f: PushFlags,
  factory?: ExecFactory,
): Promise<number> {
  const p = await plan(c, root, f);
  if (typeof p === 'number') return p;
  return withExec(c, id, factory, async (x) => {
    try {
      // Without --force, the unpulled check runs in the Exec that empties the workspace.
      await doPush(c, x, id, p, !f.force);
    } catch (err) {
      if (!(err instanceof UnpulledError)) throw err;
      say(c, `${UNPULLED_TEXT}: run mocactl sbx pull, or push --force to discard them`);
      return SBX_EXIT.failed;
    }
    return SBX_EXIT.ok;
  });
}

export interface PullFlags {
  apply: boolean;
  /** A file to write the patch to; `-` is stdout. */
  out?: string;
  /** Where `--apply` applies: the repository root. */
  root?: string;
  /** The changes to take: PATHs and --exclude PATHs, from the root (pullSelection). */
  select?: PullSelection;
  /** Those arguments as given (`src`, `--exclude`, `src/scratch`), for a hint to repeat. */
  args?: string[];
}

/** `s` as one shell word: bare when it needs no quoting. */
const shellWord = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : q(s));

/**
 * pull's PATHs and --exclude PATHs as PullSelection's paths from the root, or why one cannot be:
 * in a repository (`root`), each relative to `cwd`, as git takes them; outside one (`pull
 * --sandbox` reads no repository), each from the workspace's root. A path need not exist here: the
 * sandbox's new files do not.
 */
export function pullSelection(
  root: string | undefined,
  cwd: string,
  paths: string[],
  exclude: string[],
): PullSelection | string {
  const top = root === undefined ? undefined : realpathSync(root);
  // The real directory, as git gives the root: on macOS, /tmp is /private/tmp.
  const here = top === undefined ? undefined : realpathSync(cwd);
  const out: PullSelection = { paths: [], exclude: [] };
  for (const [list, given] of [
    [out.paths, paths],
    [out.exclude, exclude],
  ] as const) {
    for (const p of given) {
      if (p === '') return 'a PATH is empty';
      const rel = pathFromRoot(top, here, p);
      if (rel === undefined) {
        return `${p} is outside the ${top === undefined ? "sandbox's workspace" : 'repository'}`;
      }
      list.push(rel);
    }
  }
  return out;
}

/** `p` through its symlinks, or undefined when it does not exist. */
function realOrNone(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * `p` as a path from the root `top` (a real path), given from `here` (one too), in the sandbox's
 * form (`/` between names, `.` for the root); from the workspace's root when there is no `top`.
 * Undefined when it leaves the root. `path` is this machine's (`path.win32` on Windows, where `\`
 * separates names too); `real` resolves a path's symlinks, undefined when it does not exist.
 */
export function pathFromRoot(
  top: string | undefined,
  here: string | undefined,
  p: string,
  path: PlatformPath = nodePath,
  real: (p: string) => string | undefined = realOrNone,
): string | undefined {
  const slashed = (s: string) => (path.sep === '\\' ? s.replaceAll('\\', '/') : s);
  const leaves = (s: string) => path.isAbsolute(s) || s === '..' || slashed(s).startsWith('../');
  let rel: string;
  if (top === undefined) {
    if (path.isAbsolute(p) || posix.isAbsolute(slashed(p))) return undefined;
    rel = posix.normalize(slashed(p));
  } else {
    const abs = path.resolve(here!, p);
    let r = path.relative(top, abs);
    // An absolute path through a link to the root (macOS's /tmp is /private/tmp), taken as git
    // takes one: the shortest leading part that resolves to the root stands for it, and the rest
    // is literal, so a link inside the repository stays a path of its own.
    if (leaves(r)) {
      const { root } = path.parse(abs);
      const names = abs.slice(root.length).split(path.sep).filter(Boolean);
      for (let i = 1; i <= names.length; i++) {
        const resolved = real(path.join(root, ...names.slice(0, i)));
        if (resolved === undefined) break;
        if (resolved === top) {
          r = names.slice(i).join(path.sep);
          break;
        }
      }
    }
    // Another drive, on Windows: relative() can only give its absolute path.
    if (path.isAbsolute(r)) return undefined;
    rel = slashed(r);
  }
  if (rel === '..' || rel.startsWith('../')) return undefined;
  return rel === '' || rel === '.' || rel === './' ? '.' : rel.replace(/\/+$/, '');
}

/**
 * `mocactl sbx pull`: the patch on stdout (or `-o FILE`). With `--apply`, applied in the local
 * repository, and only after a clean apply is the sandbox's baseline advanced (spec §6.2).
 */
export async function cmdPull(
  c: SbxCtx,
  id: string,
  f: PullFlags,
  cwd: string,
  factory?: ExecFactory,
): Promise<number> {
  return withExec(c, id, factory, async (x) => {
    const { patch, tree, rest } = await capture(x.exec, undefined, { signal: c.signal }, f.select);
    if (patch.length === 0) {
      c.io.err(
        rest
          ? "the paths given take none of the sandbox's changes, so nothing was pulled; " +
              'mocactl sbx status lists them'
          : 'nothing to pull',
      );
      return SBX_EXIT.ok;
    }
    if (f.out !== undefined && f.out !== '-') {
      // 0600 when created: the patch is the repository's code, for no one else on the machine.
      writeFileSync(resolve(cwd, f.out), patch, { mode: 0o600 });
      c.io.err(`wrote the sandbox's changes to ${f.out} (${patch.length} bytes)`);
    } else if (f.out === '-' || !f.apply) {
      if (c.io.outBytes) c.io.outBytes(patch);
      else c.io.out(patch.toString());
    }
    if (!f.apply) return SBX_EXIT.ok;
    const pullArgs = (f.args ?? []).map((a) => ` ${shellWord(a)}`).join('');
    await applyPatch(f.root!, patch, { warn: (w) => say(c, w), pullArgs, rest });
    try {
      await advanceBaseline(x.exec, undefined, tree, { signal: c.signal });
    } catch (err) {
      say(
        c,
        `applied the sandbox's changes here, but advancing its baseline failed, so the next pull ` +
          'shows them again ' +
          (rest
            ? '(the sandbox has other changes, not pulled: take them before making it match this tree with mocactl sbx push --force, which discards them): '
            : '(mocactl sbx push --force makes the sandbox match this tree): ') +
          (err instanceof Error ? err.message : String(err)),
      );
      return SBX_EXIT.failed;
    }
    // Listed only once applied and recorded, so a listing that fails can neither block the
    // apply nor change what its refusals say.
    let changes: FileChange[] | undefined;
    try {
      changes = await patchChanges(patch);
    } catch (err) {
      c.io.err(
        `applied the sandbox's changes (listing them failed: ` +
          `${sanitizeRemote(err instanceof Error ? err.message : String(err))})`,
      );
    }
    if (changes) {
      const more = moreText(changes, MAX_LISTED);
      c.io.err(
        `applied the sandbox's changes to ${changesHead(changes)}:\n` +
          changesText(changes.slice(0, MAX_LISTED)) +
          (more ? `\n${more}` : ''),
      );
    }
    if (rest) {
      c.io.err('the sandbox has other changes still to pull; mocactl sbx status lists them');
    }
    return SBX_EXIT.ok;
  });
}

/**
 * `mocactl sbx status`: what the sandbox changed since the last pull, one file a line with its size
 * (statusRows), on stdout (empty when there is none); the heading, and the patch's size with
 * whether a pull carries it, are on stderr. The list is built in the sandbox, so it works at any
 * patch size, and counts new files as a pull does. It runs none of `pull --apply`'s checks, which
 * may still refuse the patch whole (agent configuration, hooks, .git, .sbx, a nested repository).
 * Read-only: nothing is applied and the baseline stays.
 */
export async function cmdStatus(c: SbxCtx, id: string, factory?: ExecFactory): Promise<number> {
  return withExec(c, id, factory, async (x) => {
    const list = await listChanges(x.exec, undefined, { signal: c.signal });
    if (list.changes.length === 0) {
      c.io.err('no changes in the sandbox since the last pull');
      return SBX_EXIT.ok;
    }
    c.io.err(`the sandbox has changed ${changesHead(list.changes)} since the last pull:`);
    c.io.out(changesText(statusRows(list)) + '\n');
    c.io.err(patchSizeText(list));
    return SBX_EXIT.ok;
  });
}

/** The patch's size, and whether one pull carries it (with the tree id's line before it). */
export function patchSizeText(l: ChangeList): string {
  const part = 'a pull can name the paths to take, or to leave out (--exclude)';
  if (l.unmeasured === 'large') {
    return (
      `the changed files come to ${sizeText(l.changedBytes)}, before and after, too much to ` +
      `build their patch here to measure it; ${part}`
    );
  }
  if (l.patchBytes === undefined || l.pullBytes === undefined) {
    return `building the patch to measure it failed in the sandbox; ${part}`;
  }
  if (l.pullBytes <= MAX_STDOUT) {
    return (
      `the patch is ${sizeText(l.patchBytes)}: mocactl sbx pull prints it; mocactl sbx pull ` +
      '--apply applies it here, unless it writes files a pull never changes'
    );
  }
  // Just over the limit, a size to one decimal reads as the limit itself: give the bytes.
  const limit = MAX_STDOUT - (l.pullBytes - l.patchBytes);
  const near = sizeText(l.patchBytes) === sizeText(MAX_STDOUT);
  return (
    `the patch is ${near ? `${l.patchBytes} bytes` : sizeText(l.patchBytes)}, over the ` +
    `${near ? `${limit} bytes` : `${MAX_STDOUT >> 20} MiB`} one pull carries, so a pull of all ` +
    `of it is refused; ${part}`
  );
}

/** A new or deleted directory of more files than this is one line in `status`. */
export const MAX_DIR_FILES = 20;

/**
 * `status`'s lines, biggest first (then by path): each file, except that a directory the baseline
 * lacks, holding more than MAX_DIR_FILES new files, is one line (`A dir/`, with their count and
 * total size), and so is a directory the agent removed with more than MAX_DIR_FILES files (`D
 * dir/`). The outermost such directory is the one listed. A file renamed or copied into a new
 * directory keeps a line of its own, and so does one a reader may not think to look for there
 * (ownLine).
 */
export function statusRows(l: ChangeList): FileChange[] {
  const dirs = { A: new Set(l.addedDirs), D: new Set(l.deletedDirs) };
  const rows: FileChange[] = [];
  const groups = new Map<string, { status: 'A' | 'D'; dir: string; files: FileChange[] }>();
  for (const ch of l.changes) {
    const kind = ch.status === 'A' || ch.status === 'D' ? ch.status : undefined;
    const top = kind && outermost(ch.path, dirs[kind]);
    if (!kind || top === undefined || ownLine(ch.path, top)) {
      rows.push(ch);
      continue;
    }
    const key = `${kind}${top}`;
    const g = groups.get(key) ?? { status: kind, dir: top, files: [] };
    g.files.push(ch);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    if (g.files.length <= MAX_DIR_FILES) rows.push(...g.files);
    else {
      rows.push({
        status: g.status,
        path: `${g.dir}/`,
        files: g.files.length,
        size: g.files.reduce((n, ch) => n + (ch.size ?? 0), 0),
      });
    }
  }
  return rows.sort(
    (a, b) => (b.size ?? 0) - (a.size ?? 0) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

/**
 * Whether `path`, in the directory `dir` that status folds, keeps a line of its own: agent
 * configuration (which a pull refuses), agent instructions (which a pull writes, and an agent
 * session reads), and a dotfile or a file in a dot directory below `dir`, which `ls` hides.
 */
function ownLine(path: string, dir: string): boolean {
  if (isAgentConfigPath(path) || isPromptPath(path)) return true;
  return path
    .slice(dir.length + 1)
    .split('/')
    .some((s) => s.startsWith('.'));
}

/** The outermost of `dirs` that holds `path`, if any. */
function outermost(path: string, dirs: Set<string>): string | undefined {
  for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1)) {
    if (dirs.has(path.slice(0, i))) return path.slice(0, i);
  }
  return undefined;
}

/** `512 B`, `4.1 KiB`, `46.2 MiB`: binary units, to one decimal above a KiB. */
export function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = n / 1024;
  let i = 0;
  // 1023.96 KiB would read as 1024.0 KiB: it is 1.0 MiB.
  while (v >= 1023.95 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** How many files a list names before it says how many more. */
export const MAX_LISTED = 50;

/** `3 files (+14 -5)`: the count, and the lines added and deleted in the text files. */
function changesHead(changes: FileChange[]): string {
  const sum = (k: 'added' | 'deleted') => changes.reduce((n, ch) => n + (ch[k] ?? 0), 0);
  const files = `${changes.length} ${changes.length === 1 ? 'file' : 'files'}`;
  return `${files} (+${sum('added')} -${sum('deleted')})`;
}

/**
 * One line per file: its status (A, M, D, R, C), its path (a rename's `old -> new`), its size when
 * known (`status` gives one; right-aligned) and its line counts. Every path is the sandbox's to
 * choose, so each is made safe for a terminal and kept to one line, and padded by its display
 * width (displayWidth), not its UTF-16 length.
 */
export function changesText(changes: FileChange[]): string {
  const names = changes.map((ch) =>
    ch.from === undefined
      ? sanitizeCell(ch.path)
      : `${sanitizeCell(ch.from)} -> ${sanitizeCell(ch.path)}`,
  );
  const width = Math.min(60, Math.max(...names.map(displayWidth)));
  const pad = (s: string) => s + ' '.repeat(Math.max(0, width - displayWidth(s)));
  const sizes = changes.map((ch) => (ch.size === undefined ? '' : sizeText(ch.size)));
  const sizeWidth = Math.max(0, ...sizes.map((s) => s.length));
  const size = (i: number) => (sizeWidth ? `${sizes[i]!.padStart(sizeWidth)}  ` : '');
  return changes
    .map((ch, i) => `  ${ch.status} ${pad(names[i]!)}  ${size(i)}${countText(ch)}`.trimEnd())
    .join('\n');
}

/**
 * After `pull --apply`, a list cut to `max` files: the line that says how many more, or undefined.
 * They are in the working tree by then, so git lists them.
 */
export function moreText(changes: FileChange[], max: number): string | undefined {
  if (changes.length <= max) return undefined;
  return `  and ${changes.length - max} more (git status lists them all)`;
}

function countText(ch: FileChange): string {
  if (ch.files !== undefined) return `${ch.files} files`;
  if (ch.added === undefined || ch.deleted === undefined) return '(binary)';
  return [ch.added ? `+${ch.added}` : '', ch.deleted ? `-${ch.deleted}` : '']
    .filter(Boolean)
    .join(' ');
}

export interface UpFlags extends PushFlags {
  /** `--template`, if given: a reused sandbox must have it. */
  template?: string;
  name?: string;
  /** `--lifetime`, in seconds: sent when `up` creates; a reused sandbox keeps its own. */
  idleLifetimeS?: number;
  noAgentConfig: boolean;
  /**
   * `--no-move-allow`: stop on an allow rule for a local tool in `.claude/settings.json` instead
   * of moving it to `.claude/settings.local.json` (#1231).
   */
  noMoveAllow?: boolean;
  /** `--cortex`: Cortex's moca-sandbox script blocks local tools, so none are denied. */
  cortex?: boolean;
  /** `--lease-hints`: the binding's `leaseHints`, and Claude Code's hooks in .claude/. */
  leaseHints?: boolean;
  /** `--no-lease-hints`: both taken back. */
  noLeaseHints?: boolean;
  /** `claude --version`'s output: which events the hooks cover. */
  claudeVersion?: string;
  /** The id in `.sbx/sandbox.json`, if valid. */
  boundId?: string;
}

/** `--lifetime` on a sandbox `up` reuses: it applies only to a new one, so say so and go on. */
function warnLifetimeIgnored(c: SbxCtx, s: SbxSandbox, f: UpFlags): void {
  if (f.idleLifetimeS === undefined) return;
  const its = validLifetime(s.idleLifetimeS) ? `${lifetimeText(s.idleLifetimeS)} ` : '';
  c.io.err(
    `sbx up: ${sanitizeRemote(s.id)} keeps its ${its}lifetime; --lifetime applies only to a new sandbox`,
  );
}

function stateText(s: SbxSandbox): string {
  return s.state === 'terminated' && s.reason ? `terminated (${s.reason})` : s.state;
}

/**
 * The sandbox `up` uses: the bound one if ready; else the user's newest ready one labelled
 * `project=<repo id>`; else a new one. A reused sandbox must have `--template` when it was given.
 */
async function findOrCreate(
  c: SbxCtx,
  rid: string,
  f: UpFlags,
): Promise<{ sandbox: SbxSandbox; reused: boolean } | number> {
  const fits = (s: SbxSandbox) => f.template === undefined || s.template === f.template;
  if (f.boundId) {
    let bound: SbxSandbox | undefined;
    try {
      bound = await c.api.getSandbox(f.boundId);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'sandbox_not_found')) return failed(c, err);
      say(c, `the bound sandbox ${f.boundId} no longer exists; finding or creating another`);
    }
    if (bound?.state === 'ready') {
      if (!fits(bound)) {
        say(
          c,
          `the bound sandbox ${bound.id} has template ${bound.template}, not ${f.template}: ` +
            `pull its work, remove it (mocactl sbx rm ${bound.id}), or run up without --template`,
        );
        return SBX_EXIT.failed;
      }
      warnLifetimeIgnored(c, bound, f);
      return { sandbox: bound, reused: true };
    }
    if (bound) {
      say(c, `the bound sandbox ${bound.id} is ${stateText(bound)}; finding or creating another`);
    }
  }
  try {
    const mine = (await c.api.listSandboxes())
      .filter((s) => s.state === 'ready' && s.labels?.project === rid && fits(s))
      .sort((a, b) => b.createdAt - a.createdAt);
    if (mine[0]) {
      c.io.err(`reusing ${sanitizeRemote(mine[0].id)}, this repository's sandbox`);
      warnLifetimeIgnored(c, mine[0], f);
      return { sandbox: mine[0], reused: true };
    }
    const s = await createWaitingForActivation(c, {
      template: f.template ?? DEFAULT_TEMPLATE,
      ...(f.name ? { name: f.name } : {}),
      labels: { project: rid },
      ...(f.idleLifetimeS !== undefined ? { idleLifetimeS: f.idleLifetimeS } : {}),
    });
    c.io.err(`created ${sanitizeRemote(s.id)}${namedText(s)} (${sanitizeRemote(s.template)})`);
    const notTaken = lifetimeNotTakenText(sanitizeRemote(s.id), f.idleLifetimeS, s);
    if (notTaken) c.io.err(notTaken);
    return { sandbox: s, reused: false };
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * `up` on a template whose guest has no git: the push changed nothing. A sandbox created for this
 * `up` is removed, and the binding goes back to what it was (`before`: the earlier file, so an
 * opt-in it held is kept; none: the file, and `.sbx/` if then empty, are removed). A reused one is
 * left as it was.
 */
async function noGitUp(
  c: SbxCtx,
  root: string,
  s: SbxSandbox,
  reused: boolean,
  before: string | undefined,
  factory: ExecFactory | undefined,
): Promise<number> {
  const id = sanitizeRemote(s.id);
  if (reused) {
    say(c, `${NO_GIT_TEXT}; ${id} was left as it was`);
    return SBX_EXIT.failed;
  }
  const rm = await removeSandbox(c, s.id, factory);
  if (!('r' in rm) && !('err' in rm && sandboxGone(rm.err))) {
    let code: number = SBX_EXIT.interrupted;
    if ('err' in rm) code = failed(c, rm.err);
    else c.io.err(`sbx: interrupted (exit ${code})`);
    say(c, `${NO_GIT_TEXT}; ${id}, created for this up, was not removed: run mocactl sbx rm ${id}`);
    return code;
  }
  const f = join(root, '.sbx', 'sandbox.json');
  if (before !== undefined) writeFileSync(f, before);
  else {
    rmSync(f, { force: true });
    try {
      rmdirSync(join(root, '.sbx'));
    } catch {
      // Not empty: an earlier up's record stays.
    }
  }
  say(c, `${NO_GIT_TEXT}; removed ${id}, created for this up`);
  return SBX_EXIT.failed;
}

/**
 * `mocactl sbx up` (SBX0 §6.1): in a git repository, find or create its sandbox, bind it in
 * `.sbx/sandbox.json`, and push the working tree -- unless a reused sandbox holds changes not yet
 * pulled, which are left untouched with a warning.
 *
 * The agent configuration (spec §6.3, agent-config.ts) is checked before anything is created and
 * written after the push, unless `--no-agent-config`.
 */
export async function cmdUp(
  c: SbxCtx,
  root: string,
  f: UpFlags,
  factory?: ExecFactory,
  agentop: AgentopExec = runAgentop,
): Promise<number> {
  const p = await plan(c, root, f);
  if (typeof p === 'number') return p;
  try {
    bindingUrl(c.url); // refused now, not after a sandbox was created for nothing
  } catch (err) {
    if (!(err instanceof PushError)) throw err;
    say(c, err.message);
    return SBX_EXIT.failed;
  }
  // Cortex mode is a choice made once (the flag) and kept (the record): a later plain `up` keeps it.
  const cortex = !f.noAgentConfig && (f.cortex === true || cortexMode(root));
  // The agent configuration is checked now, so a conflict stops `up` with nothing created,
  // bound or pushed; it is written after the push, so the push carries the developer's tree.
  if (!f.noAgentConfig) {
    try {
      writeAgentConfig(root, {
        dryRun: true,
        cortex,
        moveAllow: f.noMoveAllow !== true,
        leaseHints: f.leaseHints === true,
        noLeaseHints: f.noLeaseHints === true,
        ...(f.claudeVersion !== undefined ? { claudeVersion: f.claudeVersion } : {}),
      });
    } catch (err) {
      if (!(err instanceof ConfigConflict)) throw err;
      say(c, err.message);
      return SBX_EXIT.failed;
    }
  }
  // Then Cortex is checked and its script installed, still with nothing created, bound or pushed: a
  // repository in Cortex mode without the script would have nothing keeping the agent off local tools.
  // After the dry run, because the install changes the shared Cortex (~/.cortex): a conflict must not.
  if (cortex) {
    const bad = await agentopProblem(agentop);
    if (bad) {
      say(c, `sbx up --cortex: ${bad}; install it with: ${CORTEX_INSTALL}`);
      return SBX_EXIT.failed;
    }
    const got = await installMocaSandbox(agentop);
    if (!got.ok) {
      say(c, `Cortex could not install ${MOCA_SANDBOX}: ${got.message}`);
      return SBX_EXIT.failed;
    }
    if (got.message) c.io.err(got.message);
  }
  const rid = await repoId(root);
  const found = await findOrCreate(c, rid, f);
  if (typeof found === 'number') return found;
  const { sandbox: s, reused } = found;
  const bindingFile = join(root, '.sbx', 'sandbox.json');
  let before: string | undefined;
  try {
    before = readFileSync(bindingFile, 'utf8');
  } catch {
    // None, or one writeBinding replaces anyway.
  }
  // The opt-in sticks: a later plain `up` keeps it.
  const leaseHints =
    f.noLeaseHints !== true &&
    (f.leaseHints === true || readBindingFile(bindingFile)?.leaseHints === true);
  try {
    writeBinding(root, {
      id: s.id,
      controlPlaneUrl: c.url,
      template: s.template,
      ...(leaseHints ? { leaseHints: true as const } : {}),
    });
  } catch (err) {
    if (!(err instanceof PushError)) throw err;
    say(c, err.message);
    return SBX_EXIT.failed;
  }
  let noGit = false;
  const code = await withExec(c, s.id, factory, async (x) => {
    try {
      // A reused sandbox is checked in the Exec that empties it; a new one has nothing to lose.
      await doPush(c, x, s.id, p, reused);
    } catch (err) {
      if (err instanceof NoGitError) {
        noGit = true;
        return SBX_EXIT.failed;
      }
      if (!(err instanceof UnpulledError)) throw err;
      say(
        c,
        `${UNPULLED_TEXT}, so it was left as it is (not pushed): run mocactl sbx pull --apply, ` +
          'or mocactl sbx push --force to discard them',
      );
    }
    return SBX_EXIT.ok;
  });
  if (noGit) return noGitUp(c, root, s, reused, before, factory);
  if (code !== SBX_EXIT.ok) return code;
  if (!f.noAgentConfig) {
    try {
      const { changed, moved, removed } = writeAgentConfig(root, {
        cortex,
        mode: s.mode,
        moveAllow: f.noMoveAllow !== true,
        leaseHints: f.leaseHints === true,
        noLeaseHints: f.noLeaseHints === true,
        ...(f.claudeVersion !== undefined ? { claudeVersion: f.claudeVersion } : {}),
      });
      if (cortex) c.io.err(CORTEX_NOTE);
      if (moved.length) {
        c.io.err(
          `moved ${moved.length} allow ${moved.length === 1 ? 'rule' : 'rules'} for local tools ` +
            `from .claude/settings.json to .claude/settings.local.json, where the deny list up ` +
            `writes outranks them (mocactl sbx rm moves them back; --no-move-allow stops up ` +
            `instead): ${moved.join(', ')}`,
        );
      }
      if (removed.length) c.io.err(`removed ${removed.join(', ')}`);
      if (changed.length) {
        c.io.err(`configured Claude Code, OpenCode, IBM Bob and Pi: ${changed.join(', ')}`);
        // The server prompt this warning used to describe is gone (#1266): with the folder trusted
        // and enabledMcpjsonServers set, Claude Code asks nothing about the server. The remaining
        // first-run question is folder trust, and its highlighted default exits. Say so here: by
        // the time it appears, this output is the only place the recovery was ever named.
        c.io.err(
          `start claude in ${root} (not a subdirectory); the first session asks whether you ` +
            `trust the folder, and the highlighted default exits — answer yes (mocactl sbx ` +
            `doctor tells you how to undo a decline). The sandbox server itself needs no ` +
            `approval: up lists it in the project's settings. For a one-off or headless run, ` +
            `mocactl sbx claude loads the server for that run instead, so claude -p gets the ` +
            `sandbox tools in any folder, trusted or not`,
        );
      }
    } catch (err) {
      say(
        c,
        `sandbox ${s.id} is up and bound, but the agent configuration was not written: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return SBX_EXIT.failed;
    }
  }
  c.io.out(`${s.id}\n`);
  c.io.err(
    `sandbox ${s.id} (${sanitizeRemote(s.template)}), expires ${when(s.expiresAt)}${afterText(s)}; bound in .sbx/sandbox.json`,
  );
  return SBX_EXIT.ok;
}

/**
 * Before `sbx rm` deletes a sandbox (final review I3): undefined when it holds nothing a delete
 * would lose, else the exit code after saying why it was not deleted. Work not yet pulled refuses;
 * so does a check that cannot run (a worker that is down runs no Exec), since silence is not
 * "clean". A terminated sandbox (deleted or expired) or a purged one mints no token ever again, so
 * no command can reach its workspace: nothing a delete could lose. `--force` skips this. A login or network
 * failure keeps its own exit (3 or 4): the delete could not have been made either.
 */
export async function checkBeforeRm(
  c: SbxCtx,
  id: string,
  bound: boolean,
  factory?: ExecFactory,
): Promise<number | undefined> {
  const force = `mocactl sbx rm --force${bound ? '' : ` ${id}`}`;
  const cannot = (why: string) => {
    say(
      c,
      `cannot check ${id} for changes not yet pulled: ${why}; nothing was deleted. Pull them ` +
        `first if you can, or delete it anyway with ${force}`,
    );
    return SBX_EXIT.failed;
  };
  let x: OpenedExec;
  try {
    // A check before a delete waits as a read does, not as a command (§7.4): a worker that won't be
    // back soon (memory short) refuses the delete in a minute, saying so, rather than in ten.
    x = await openExec(c, id, factory, { ...mintWaitOf(c), waitBudgetMs: SHORT_MINT_WAIT_MS });
  } catch (err) {
    if (c.signal?.aborted) return 130;
    if (err instanceof ApiError) {
      if (err.status === 0 || err.code === 'not_enrolled' || TOKEN_CODES.has(err.code)) {
        return failed(c, err);
      }
      // Terminated (deleted or expired) or purged: no token is ever minted for it again, so no
      // command can reach its workspace, and a delete loses nothing it could have pulled.
      if (err.code === 'sandbox_terminated' || err.code === 'sandbox_not_found') return undefined;
      return cannot(describeError(err));
    }
    return cannot(sandboxFailureText(err));
  }
  try {
    if (!(await hasUnpulled(x.exec, undefined, { signal: c.signal }))) return undefined;
  } catch (err) {
    if (c.signal?.aborted) return 130;
    return cannot(err instanceof PushError ? err.message : sandboxFailureText(err));
  } finally {
    x.close();
  }
  const pull = bound ? 'mocactl sbx pull --apply' : `mocactl sbx pull --sandbox ${id} --apply`;
  say(
    c,
    `${UNPULLED_TEXT}, so ${id} was not deleted: run ${pull} to keep them, or ${force} to ` +
      'delete it with them',
  );
  return SBX_EXIT.failed;
}

/**
 * After `sbx rm` of the bound sandbox: take back the agent configuration `up` added, then `.sbx/`.
 * A file it can no longer read stops it with nothing removed (the record stays in `.sbx/`, so a
 * second `rm` finishes the job once the file is fixed).
 */
export function unbind(c: SbxCtx, root: string): number {
  let removed: string[];
  let kept: boolean;
  try {
    const r = takeBackAgentConfig(root);
    for (const w of r.warnings) say(c, w);
    removed = r.removed;
    kept = r.recordKept;
  } catch (err) {
    // A ConfigConflict names its file; anything else (a file system error) names its path, if any.
    const e = err as NodeJS.ErrnoException;
    say(
      c,
      err instanceof ConfigConflict
        ? err.message
        : `could not take back the agent configuration${e.path ? ` in ${e.path}` : ''}: ` +
            `${e.code ? `${e.code} ` : ''}${e.message ?? String(err)}; ` +
            'its record is kept in .sbx/agent-config.json, so mocactl sbx rm can be run again',
    );
    return SBX_EXIT.failed;
  }
  if (removed.length) {
    c.io.err(`removed the agent configuration sbx up added: ${removed.join(', ')}`);
  }
  if (kept) {
    // The sandbox is deleted; only the record is in doubt, so this is not a failure of rm.
    c.io.err('kept .sbx/, for its agent-config.json');
    return SBX_EXIT.ok;
  }
  rmSync(join(root, '.sbx'), { recursive: true, force: true });
  c.io.err('removed .sbx/ (the binding)');
  return SBX_EXIT.ok;
}
