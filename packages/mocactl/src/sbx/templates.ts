import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TOKEN_MARGIN_S, WORKSPACE } from '@moca/sandbox-client';
import { ApiError } from '../api/errors.js';
import { describeError } from '../core/messages.js';
import { sanitizeCell, sanitizeRemote } from '../core/sanitize.js';
import type {
  SbxBuild,
  SbxHost,
  SbxMySetting,
  SbxMySettingsView,
  SbxPolicyView,
  SbxQueued,
  SbxQuotaView,
  SbxReadinessReason,
  SbxTemplateCreate,
  SbxTemplateFull,
} from './api.js';
import {
  columns,
  failed,
  loginMismatch,
  refusalText,
  SBX_EXIT,
  tooOldFor,
  type SbxCtx,
} from './commands.js';
import { formatRelative } from '../views/format.js';
import { dryRun } from './dry-run.js';
import {
  gaveUp,
  hostUnavailableText,
  hostUnavailableWaits,
  mintWaitOf,
  openExec,
  retryWaitMs,
  type ExecFactory,
} from './exec.js';
import { takeoverText, UNAVAILABLE } from './unavailable.js';
import { noticingExec } from './notices.js';
import { baselineAtHead } from './push.js';

/**
 * The template commands of mocactl (template lifecycle spec §4, §8): the reads a client makes
 * before a create (quota, policy), one template and its builds or one build, create and follow a
 * build, cancel it, and `create --seed`, which runs the served build's own seed; activation (§6.3):
 * take or renew a lease, wait for the build to be active, release it; retire (§5.1), waiting until
 * no host holds the build; and the KVM hosts' slots, start line, memory, idle grace and disk (§6.2,
 * §6.5). Every command has `--json` (the API's answer, never a token); a wait that runs out of time
 * exits 5.
 */

/** `templates follow`'s default bound, in seconds; also the bound of a create's wait for a queue slot. */
const FOLLOW_TIMEOUT_S = 3600;
/** Between two polls of a build, in milliseconds. */
const POLL_MS = 5000;
/** `templates activate --wait`'s limit with no --timeout, in seconds: the floor of a sized one. */
const ACTIVATE_TIMEOUT_S = 1800;
/** `templates retire --wait`'s limit with no --timeout, in seconds. */
// Past the 600 s a host keeps shipping an ended sandbox's egress before it may remove the build,
// plus a few host polls.
export const RETIRE_TIMEOUT_S = 900;
/** The sized limit's ceiling: a host reporting an outlier start time never makes --wait sit longer. */
const ACTIVATE_TIMEOUT_CAP_S = 14_400;

/**
 * `activate --wait`'s limit with no --timeout (§6.5): a build queued behind its host's start limit
 * waits (ceil(queuePosition / concurrency) + 1) start times, plus a quarter, from the host's
 * measured start time; never less than ACTIVATE_TIMEOUT_S (a long start line outgrows a fixed
 * limit), never more than ACTIVATE_TIMEOUT_CAP_S. Without a queue position or a measured start
 * time, the floor alone.
 */
export function sizedActivateTimeoutS(
  b: Pick<SbxBuild, 'queued' | 'queuePosition'> | undefined,
  host: SbxHost | undefined,
): number {
  const pos = b?.queued ? b.queuePosition : undefined;
  const conc = host?.start?.concurrency;
  const secs = host?.start?.seconds;
  if (!pos || !conc || !secs) return ACTIVATE_TIMEOUT_S;
  const sized = Math.ceil((Math.ceil(pos / conc) + 1) * secs * 1.25);
  return Math.min(ACTIVATE_TIMEOUT_CAP_S, Math.max(ACTIVATE_TIMEOUT_S, sized));
}

/** Why a leased build is not active yet, for a person. */
const WAITING: Record<string, string> = {
  activating: 'activating: its host is starting its worker',
  inactive: 'inactive: no host agent has reported it yet',
  unavailable: 'unavailable: no host that holds it has a free slot',
  unknown: "unknown: the relay's presence cannot be read",
};
/** Why a queued build waits (#1142), for a person; an unknown reason is shown as sent. */
const QUEUED_WHY: Record<string, string> = {
  no_build_host:
    'this deployment has no host that builds templates; ask your operator to add a template host',
  no_fresh_host:
    'no build host has reported recently; its host agent may not be installed or running (ask your operator)',
  disk_floor:
    'every build host is below its disk floor; it is claimed once one has room (ask your operator if this lasts)',
  hosts_busy: 'every build host is busy with other builds; it is claimed when one finishes',
};
const queuedWhy = (r: string) => QUEUED_WHY[r] ?? sanitizeRemote(r);

/** A wait for a queue slot (`429 buildsQueued`) when the answer names no Retry-After. */
const QUEUE_SLOT_WAIT_MS = 30_000;

/** The statuses a build ends in: `templates follow` stops there. A cancelled build is `failed`. */
const BUILD_ENDS = new Set(['registered', 'failed', 'rejected', 'retired']);

const clock = (c: SbxCtx) => ({ sleep: c.sleep ?? c.rt.sleep, now: c.now ?? c.rt.now });

/** A Ctrl-C during a template command's wait, or between its requests: never a refusal. */
class Interrupted extends Error {
  constructor() {
    super('interrupted');
  }
}

/** The end of an interrupted command: exit 130, nothing more sent. */
const interrupted = (c: SbxCtx) => {
  c.io.err(`sbx: interrupted (exit ${SBX_EXIT.interrupted})`);
  return SBX_EXIT.interrupted;
};

/** A failure worth polling through: the control plane unreachable for a moment, or a 5xx. */
const transient = (err: unknown) =>
  err instanceof ApiError && (err.status === 0 || err.status >= 500);

/** `GET /v1/quota`'s one row: `buildsQueued   3 of 10`. */
const limitLine = (name: string, v: { limit: number; used: number } | undefined) =>
  v ? `${name.padEnd(14)} ${v.used} of ${v.limit}\n` : '';

/**
 * `GET /v1/quota`'s live-sandbox cap: `sandboxes      1 of 3 (subject)`, its source when the
 * control plane names one (#1208: the subject's quota, the default quota, or the deployment's).
 */
const sandboxesLine = (v: SbxQuotaView['sandboxes']) =>
  v
    ? `${'sandboxes'.padEnd(14)} ${v.used} of ${v.limit}` +
      (v.source !== undefined ? ` (${sanitizeRemote(v.source)})` : '') +
      '\n'
    : '';

/** A build id for a person: the first 12 hex of its digest. */
const shortBuild = (id: string) => id.replace(/^sha256:/, '').slice(0, 12);

/**
 * `GET /v1/quota`'s memory allowance: `memory         2432 of 4096 MiB (subject)`, then one line
 * per build charged to it. None when no allowance rule applies (null) or from an older control plane.
 */
const memoryLines = (m: SbxQuotaView['memory']) =>
  m
    ? `${'memory'.padEnd(14)} ${m.usedMib} of ${m.limitMib} MiB (${sanitizeRemote(m.source)})\n` +
      m.charged
        .map(
          (x) =>
            `  ${sanitizeRemote(x.template)} ${sanitizeRemote(shortBuild(x.buildId))} ${x.costMib} MiB\n`,
        )
        .join('')
    : '';

/** `sbx quota`: the caller's template quotas and use, the memory allowance, and the live-sandbox cap. */
export async function cmdQuota(c: SbxCtx): Promise<number> {
  try {
    const q = await c.api.getQuota();
    if (c.json) c.io.out(JSON.stringify(q) + '\n');
    else
      c.io.out(
        `${sanitizeRemote(q.subject)}\n` +
          limitLine('templates', q.templates) +
          limitLine('buildsQueued', q.buildsQueued) +
          limitLine('active', q.active) +
          limitLine('owned', q.owned) +
          memoryLines(q.memory) +
          sandboxesLine(q.sandboxes),
      );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * What each rule a profile can require means, in one line (the control plane's
 * PROFILE_RULE_DESCRIPTIONS; deploy/sbx/template-onboarding/governance/GATING-RULES.md defines them
 * in full). GET /v1/policy serves them as `rules` (#1131), and its line wins; this table is for an
 * older control plane that serves none. A rule neither has is listed without a meaning. The control
 * plane's test/policy-rules.test.ts reads this table and fails if it says otherwise than the server.
 */
const RULE_SUMMARIES: Record<string, string> = {
  X1: "a gate record for this image, trusted under the profile's rule, whose gate passed in full",
  X10: "the spec names the image's gate record (source_record_digest)",
  X11: 'no network (egress false)',
  X12: 'the git identity check is skipped only where the gate record shows commits refused',
  X14: "spec.probe_status says the probe's expectation was measured in a VM or under emulation",
  X15: "size exactly the profile's",
};

type SbxPolicy = SbxPolicyView['policy'];
export type SbxPolicyProfile = SbxPolicy['profiles'][string];

/**
 * A server value as one line of text safe to print in a padded column (a number the server sent as
 * anything else, too): sanitizeCell. sanitizeRemote keeps `\n` and `\t`, which suit free text; in
 * a cell each run of them is one space.
 */
const cell = (v: unknown) => sanitizeCell(String(v));

/** An envelope limit: `= N` where the profile pins the size exactly, else `<= N`. */
const limit = (max: number, exact: number | undefined) =>
  exact !== undefined ? `= ${cell(exact)}` : `<= ${cell(max)}`;

/**
 * Whether a template on the profile may have egress: never under X11; on a self-attested profile
 * that does not allow it, only with a gate record an admin trusts (X1.self.egress).
 */
const profileEgress = (pr: SbxPolicyProfile) =>
  pr.requires.includes('X11')
    ? 'no'
    : pr.selfAttest === true && pr.selfAttestEgress !== true
      ? 'trusted record only'
      : 'allowed';

/** The gate record a create on the profile needs: none, one an admin trusts, or the creator's own. */
const profileGate = (pr: SbxPolicyProfile) =>
  !pr.requires.includes('X1')
    ? 'none'
    : pr.selfAttest === true
      ? 'own ok (private)'
      : 'admin-trusted';

/** The profiles, the default one marked, as a table. */
function profileTable(p: SbxPolicy): string {
  const rows = Object.entries(p.profiles)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, pr]) => {
      const e = pr.envelope;
      return [
        `${cell(name)}${name === p.defaultProfile ? ' (default)' : ''}`,
        limit(e.maxGuestMb, e.exact?.guestMb),
        limit(e.maxVcpus, e.exact?.vcpus),
        limit(e.maxWorkspaceMb, undefined),
        profileEgress(pr),
        profileGate(pr),
        pr.requires.map(cell).join(' ') || '-',
      ];
    });
  return columns(
    ['PROFILE', 'GUEST MiB', 'VCPUS', 'WORKSPACE MiB', 'EGRESS', 'GATE RECORD', 'REQUIRES'],
    rows,
  );
}

/**
 * What a rule means: the control plane's line (`rules`, #1131) when it serves a non-empty one, else
 * this mocactl's (an older control plane), else none.
 */
function ruleSummary(v: SbxPolicyView, id: string): string {
  const served =
    isRecord(v.rules) && Object.hasOwn(v.rules, id) && isRecord(v.rules[id])
      ? v.rules[id].summary
      : undefined;
  if (typeof served === 'string' && served.trim() !== '') return cell(served);
  return Object.hasOwn(RULE_SUMMARIES, id) ? RULE_SUMMARIES[id] : 'not described by this mocactl';
}

/** One line per rule any profile requires, X1 before X10: its id and what it means. */
function ruleLegend(v: SbxPolicyView): string {
  const ids = [...new Set(Object.values(v.policy.profiles).flatMap((pr) => pr.requires))].sort(
    (a, b) => a.localeCompare(b, 'en', { numeric: true }),
  );
  const width = Math.max(0, ...ids.map((id) => cell(id).length));
  return ids.map((id) => `${cell(id).padEnd(width)}  ${ruleSummary(v, id)}\n`).join('');
}

/**
 * Where a template's image may come from. `<default>` (a reference with no registry host) is the
 * build host's own registry, SBX_REGISTRY, which the control plane never names; every other
 * entry is a registry host, with the repositories it is narrowed to, if any. Hosts compare
 * case-insensitively, and a key in any case adds its repositories, as the control plane's check does.
 */
function registryLines(p: SbxPolicy): string {
  const allowed = [...new Set(p.allowedRegistries.map((r) => r.toLowerCase()))];
  // No registry at all (a valid, locked-down policy): every image is refused (rule registry), so
  // one line says so, not a line per kind of image that would each suggest a way in.
  if (allowed.length === 0) return 'Images\n  not allowed: the policy lists no registries\n';
  const only = (reg: string) => {
    const repos = Object.entries(p.allowedRepositories ?? {})
      .filter(([k]) => k.toLowerCase() === reg)
      .flatMap(([, l]) => l);
    return repos.length > 0 ? `only ${repos.map(cell).join(', ')}` : undefined;
  };
  const def = only('<default>');
  const rows: [string, string][] = [
    [
      'without a registry host',
      allowed.includes('<default>')
        ? "team/image@sha256:...  pulled from the build host's own registry (set by the operator)" +
          (def ? `; ${def}` : '')
        : 'not allowed: name the registry host',
    ],
  ];
  const hosts = allowed.filter((r) => r !== '<default>');
  if (hosts.length === 0)
    rows.push(['other registries', 'no explicit container registries allowed']);
  for (const h of hosts) rows.push([cell(h), only(h) ?? 'every repository']);
  const width = Math.max(...rows.map(([k]) => k.length));
  return 'Images\n' + rows.map(([k, v]) => `  ${k.padEnd(width)}  ${v}\n`).join('');
}

/**
 * `sbx policy`: the profiles as a table, what the rules they require mean, where an image may come
 * from, the default quota and the trusted gate records; `--verbose` adds the policy's digest (an
 * admin's compare-and-set reads it) and its provenance record.
 */
export async function cmdPolicy(c: SbxCtx, opts: { verbose?: boolean } = {}): Promise<number> {
  try {
    const v = await c.api.getPolicy();
    if (c.json) {
      c.io.out(JSON.stringify(v) + '\n');
      return SBX_EXIT.ok;
    }
    const p = v.policy;
    // Shown only when on, and first: it is why a create or an activate is being refused 503, and
    // an operator reads it back here after turning it on or off.
    if (p.maintenance === true)
      c.io.out(
        'maintenance ON: new sandboxes and activations are refused; live ones keep running\n\n',
      );
    c.io.out(profileTable(p));
    const legend = ruleLegend(v);
    if (legend) c.io.out('\n' + legend);
    c.io.out('\n' + registryLines(p) + '\n');
    const q = p.quota;
    // A policy that sets no owned still has one in force (the control plane's built-in default,
    // where it has the counter); this names no number for it, as an older control plane has none,
    // and points to `sbx quota`, which shows the limits that apply to the caller.
    const facts: [string, string][] = [
      [
        'Default quota per user',
        `templates ${cell(q.templates)}, builds queued ${cell(q.buildsQueued)}, ` +
          `active ${cell(q.active)}, ` +
          (q.owned !== undefined ? `owned ${cell(q.owned)}` : 'owned not set') +
          // The memory allowance only when the default sets one (an older control plane has none).
          (q.memoryMib !== undefined ? `, memory ${cell(q.memoryMib)} MiB` : '') +
          // The live-sandbox cap only when the default sets one (#1208): else the deployment's.
          (q.sandboxes !== undefined ? `, sandboxes ${cell(q.sandboxes)}` : '') +
          '; sbx quota shows yours',
      ],
      ['Trusted gate records', cell(p.trustedGateRecords.length)],
      ...(opts.verbose
        ? ([
            ['Policy digest', cell(v.digest)],
            ['Policy record', cell(v.record)],
          ] as [string, string][])
        : []),
    ];
    const width = Math.max(...facts.map(([k]) => k.length));
    c.io.out(facts.map(([k, val]) => `${k.padEnd(width)}  ${val}\n`).join(''));
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

const POLICY_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `sbx policy apply --file F [--expect DIGEST]`'s file: either `sbx policy --json` output (the
 * policy, its digest and record), whose digest is the one the write expects, or the bare policy,
 * which needs `--expect`. Only the shape is checked here (JSON, with `schema` and `profiles`), so
 * a file in another format is refused before any request; the policy itself is the control
 * plane's to check. Returns the refusal line.
 */
export function readPolicyFile(
  file: string,
  expectFlag: string | undefined,
): { policy: SbxPolicy; expect: string } | string {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return `cannot read --file ${file}: ${(err as Error).message}`;
  }
  const view = isRecord(doc) && isRecord(doc.policy) ? doc : undefined;
  const policy = view ? view.policy : doc;
  if (!isRecord(policy) || typeof policy.schema !== 'string' || !isRecord(policy.profiles))
    return `--file ${file} is not a policy: give the policy as \`mocactl sbx policy --json\` prints it, or its "policy" alone`;
  const fileDigest = typeof view?.digest === 'string' ? view.digest : undefined;
  if (expectFlag !== undefined && !POLICY_DIGEST_RE.test(expectFlag))
    return "--expect must be a policy digest, 'sha256:<64 hex>' (mocactl sbx policy --verbose)";
  if (fileDigest !== undefined && expectFlag !== undefined && fileDigest !== expectFlag)
    return `--expect ${expectFlag} is not the digest --file ${file} was read with (${sanitizeRemote(fileDigest)})`;
  const expect = expectFlag ?? fileDigest;
  if (expect === undefined)
    return (
      `--file ${file} has no digest: give --expect DIGEST, the digest of the policy it was ` +
      'built from (mocactl sbx policy --verbose), or apply `mocactl sbx policy --json` output'
    );
  if (!POLICY_DIGEST_RE.test(expect))
    return `the digest in --file ${file} is not a policy digest, 'sha256:<64 hex>'`;
  return { policy: policy as unknown as SbxPolicy, expect };
}

/** A value as JSON with its keys sorted, so two policies compare by content. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    isRecord(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : (x as unknown),
  );

/** A changed value in a change line: its JSON, `(unset)` when absent. */
const shown = (v: unknown) => (v === undefined ? '(unset)' : cell(canonical(v)));

/**
 * What a write of `after` changes in `before`, one line per change, by path: a key added or
 * removed (`profiles.team-small: added {...}`), a list's entries added or removed
 * (`trustedGateRecords: + sha256:...`), or a value replaced (`defaultProfile: "base" -> "x"`).
 * The text only: what follows from it (the builds a trust removal makes private, whether the
 * write widens the policy) is the control plane's to say, when it writes.
 */
export function policyChanges(before: unknown, after: unknown, path = ''): string[] {
  if (canonical(before) === canonical(after)) return [];
  const at = path || '(policy)';
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (strings(before) && strings(after)) {
    const added = after.filter((x) => !before.includes(x));
    const removed = before.filter((x) => !after.includes(x));
    if (added.length + removed.length === 0) return [`${cell(at)}: reordered`];
    return [
      ...added.map((x) => `${cell(at)}: + ${cell(x)}`),
      ...removed.map((x) => `${cell(at)}: - ${cell(x)}`),
    ];
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => {
      const sub = path ? `${path}.${k}` : k;
      if (!Object.hasOwn(before, k)) return [`${cell(sub)}: added ${shown(after[k])}`];
      if (!Object.hasOwn(after, k)) return [`${cell(sub)}: removed`];
      return policyChanges(before[k], after[k], sub);
    });
  }
  return [`${cell(at)}: ${shown(before)} -> ${shown(after)}`];
}

/**
 * The control plane's dry run of a policy write (#1206): `apply` with the digest it would store,
 * and the builds it would make private; `refused` with the write's refusal; `unavailable` on a
 * control plane without the dry run (before API 1.55.0), where the preview is the client's own.
 */
type PolicyCheck =
  | { verdict: 'apply'; digest: string; narrowed: { template: string; buildId: string }[] }
  | { verdict: 'refused'; status: number; error: string; message: string }
  | { verdict: 'unavailable' };

/**
 * `sbx policy apply --file F [--expect DIGEST] [--dry-run | --yes]` (§8; admins). Reads the stored
 * policy and prints what the file changes in it, field by field. Then the control plane's dry run
 * (`POST /v1/policy/dry-run`): the write's own checks (validation, a widening by an admin not named
 * in the settings, a trust a system-wide template needs, the compare-and-set): no policy stored or
 * changed, no audit entry (on a deployment that has never stored a policy, the first read records
 * the default policy, as GET /v1/policy does). Its verdict is printed: the write would be made,
 * with the builds it would make private, or it would be refused, with the control plane's message
 * (exit 1, no policy stored, `--yes` or not). `--dry-run` stops there. Without `--yes` that is
 * all: no policy is stored. With it, the
 * whole policy is written as a compare-and-set on the digest the file was built from (`?expect=`),
 * after the login check `templates quota` makes; then the new digest and record, and the builds a
 * trust removal made private. A policy that changed since the file was read is never replaced:
 * nothing is written, exit 1. A control plane without the dry run (404) gets the client's preview
 * alone, with a note; the write is still checked when it is made, and its refusal printed as given.
 */
export async function cmdApplyPolicy(
  c: SbxCtx,
  input: { policy: SbxPolicy; expect: string },
  opts: { yes?: boolean; dryRun?: boolean } = {},
): Promise<number> {
  return changePolicy(
    c,
    (v) =>
      v.digest !== input.expect
        ? { stale: input.expect }
        : { policy: input.policy, same: "the file's policy is the stored one" },
    {
      write: opts.yes === true && opts.dryRun !== true,
      dryRun: opts.dryRun === true,
      confirm: true,
      changed: (read, now) =>
        `the policy changed since the file was read (read ${sanitizeRemote(read)}, ` +
        `now ${sanitizeRemote(now)}): read it again (mocactl sbx policy --json), redo the change, then apply`,
    },
  );
}

/**
 * One policy change, as `change` makes it from the policy read: the policy to write, and the line
 * that says the write would change nothing (`same`, for a change that can), with any notes for
 * stderr; or `refused`, why this change cannot be made on the policy read (exit 1, nothing sent);
 * or `stale`, the digest a file was read with when the policy has changed since.
 */
type PolicyEdit =
  { policy: SbxPolicy; same?: string; notes?: string[] } | { refused: string } | { stale: string };

/**
 * A policy write, from the read to the write, for `policy apply` and each targeted verb (#1393):
 * the login check (when it writes), `GET /v1/policy`, the change made on the policy read, what it
 * changes field by field, the control plane's dry run of it (its verdict and the builds it would
 * make private), then the write as a compare-and-set on the digest read (`?expect=`). `write`
 * false: the preview alone (`dryRun`: as a dry run; `confirm`: with the hint that `--yes` writes
 * it). `changed`: what a policy changed since it was read says, and what to do next.
 */
async function changePolicy(
  c: SbxCtx,
  change: (v: SbxPolicyView) => PolicyEdit,
  opts: {
    write: boolean;
    dryRun: boolean;
    confirm: boolean;
    changed: (read: string, now: string) => string;
  },
): Promise<number> {
  const changed = (read: string, now: string) => `sbx: nothing written: ${opts.changed(read, now)}`;
  try {
    if (opts.write) {
      const mismatch = await loginMismatch(c);
      if (mismatch) {
        c.io.err(`sbx: refused: ${mismatch}`);
        return SBX_EXIT.failed;
      }
    }
    const v = await c.api.getPolicy();
    const edit = change(v);
    if ('stale' in edit) {
      c.io.err(changed(edit.stale, v.digest));
      return SBX_EXIT.failed;
    }
    if ('refused' in edit) {
      c.io.err(`sbx: nothing written: ${edit.refused}`);
      return SBX_EXIT.failed;
    }
    const input = { policy: edit.policy, expect: v.digest };
    const changes = policyChanges(v.policy, input.policy);
    if (changes.length === 0) {
      if (c.json) c.io.out(JSON.stringify({ written: false, digest: v.digest, changes }) + '\n');
      c.io.err(`sbx: no change: ${edit.same ?? 'the policy already has it'}; nothing to write`);
      return SBX_EXIT.ok;
    }
    for (const n of edit.notes ?? []) c.io.err(`sbx: ${n}`);
    if (!c.json) c.io.out(changes.map((l) => l + '\n').join(''));
    // The control plane's verdict, before anything is written.
    let check: PolicyCheck;
    try {
      const d = await c.api.dryRunPolicy(input.policy, input.expect);
      check = { verdict: 'apply', digest: d.digest, narrowed: d.narrowed ?? [] };
    } catch (err) {
      // 404: no such route (a control plane before it); 400, 403 and 409: the write's refusal.
      // Anything else (a login to renew, a network error) is reported as any request's.
      if (!(err instanceof ApiError) || ![400, 403, 404, 409].includes(err.status)) throw err;
      if (err.code === 'policy_changed') {
        c.io.err(changed(input.expect, (await c.api.getPolicy()).digest));
        return SBX_EXIT.failed;
      }
      check =
        err.status === 404
          ? { verdict: 'unavailable' }
          : { verdict: 'refused', status: err.status, error: err.code, message: err.message };
    }
    const preview = { written: false, digest: v.digest, changes, check };
    if (check.verdict === 'refused') {
      if (c.json) c.io.out(JSON.stringify(preview) + '\n');
      c.io.err(
        'sbx: no policy stored or changed, no audit entry: the control plane would refuse this ' +
          `write (${sanitizeRemote(check.error)}): ` +
          sanitizeRemote(check.message),
      );
      return SBX_EXIT.failed;
    }
    if (check.verdict === 'apply' && !c.json) {
      c.io.out(`control plane check: would apply, digest ${cell(check.digest)}\n`);
      for (const n of check.narrowed)
        c.io.out(`  would turn private: ${cell(n.template)} build ${cell(n.buildId)}\n`);
    }
    if (check.verdict === 'unavailable')
      c.io.err(
        'sbx: note: this control plane has no policy dry run (API before 1.55.0): the changes ' +
          'above are against the stored policy, not checked; the control plane checks ' +
          'the write when it is made (a widening needs an admin named in the settings, and a ' +
          'trust removal names the builds it makes private)',
      );
    if (!opts.write) {
      if (c.json) c.io.out(JSON.stringify(preview) + '\n');
      c.io.err(
        opts.dryRun || !opts.confirm
          ? 'sbx: dry run: no policy stored or changed, no audit entry'
          : 'sbx: preview: no policy stored or changed, no audit entry: run again with --yes to ' +
              'write it',
      );
      return SBX_EXIT.ok;
    }
    c.io.err(`sbx: admin write to ${sanitizeRemote(c.url)}`);
    let r: Awaited<ReturnType<typeof c.api.putPolicy>>;
    try {
      r = await c.api.putPolicy(input.policy, input.expect);
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'policy_changed') throw err;
      c.io.err(changed(input.expect, (await c.api.getPolicy()).digest));
      return SBX_EXIT.failed;
    }
    if (c.json) {
      c.io.out(JSON.stringify({ written: true, changes, check, ...r }) + '\n');
      return SBX_EXIT.ok;
    }
    c.io.out(`policy written: digest ${cell(r.digest)}, record ${cell(r.record)}\n`);
    for (const n of r.narrowed ?? [])
      c.io.out(`  now private: ${cell(n.template)} build ${cell(n.buildId)}\n`);
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * A targeted policy verb (#1393): a shortcut for one change `policy apply` can make. Each reads the
 * policy, changes one part, and writes it back with the digest read, so no verb widens what an
 * admin could not already, and no write replaces a change it did not see.
 */
export type PolicyVerb =
  | { verb: 'profile set'; name: string; profile: SbxPolicyProfile }
  | { verb: 'trust add' | 'trust remove'; sha: string }
  | { verb: 'registry add' | 'registry remove'; host: string }
  | { verb: 'repo add' | 'repo remove'; registry: string; path: string }
  | { verb: 'default-profile'; name: string }
  | { verb: 'maintenance'; on: boolean };

/** The words after `policy` each verb takes: its subcommand (if any), then its arguments. */
const POLICY_VERB_ARGS: Record<string, { subs?: string[]; args: string[] }> = {
  profile: { subs: ['set'], args: ['NAME'] },
  trust: { subs: ['add', 'remove'], args: ['SHA'] },
  registry: { subs: ['add', 'remove'], args: ['HOST'] },
  repo: { subs: ['add', 'remove'], args: ['REGISTRY', 'PATH'] },
  'default-profile': { args: ['NAME'] },
  maintenance: { args: ['on|off'] },
};

/** The policy commands: `apply` and `edit`, and the targeted verbs. */
export const POLICY_SUBS = ['apply', 'edit', ...Object.keys(POLICY_VERB_ARGS)];

/** A registry host as the policy lists it: `<default>`, or a host with no space or path. */
const REGISTRY_HOST_RE = /^(?:<default>|[^\s/<>]+)$/;

/**
 * `sbx policy VERB ...`'s words (after `policy`), checked before any request, with `--file`'s
 * profile for `profile set` already read. Returns the verb, or the usage error.
 */
export function parsePolicyVerb(
  words: string[],
  profile: SbxPolicyProfile | undefined,
): PolicyVerb | string {
  const [verb, ...rest] = words;
  const spec = POLICY_VERB_ARGS[verb!]!;
  const sub = spec.subs ? rest.shift() : undefined;
  const form = `policy ${verb}${spec.subs ? ` ${spec.subs.join('|')}` : ''} ${spec.args.join(' ')}`;
  if ((spec.subs && !spec.subs.includes(sub!)) || rest.length !== spec.args.length)
    return `${form}: takes ${spec.args.join(' and ')}`;
  if (rest.some((x) => !x.trim())) return `${form}: takes no empty argument`;
  switch (verb) {
    case 'profile':
      return { verb: 'profile set', name: rest[0]!, profile: profile! };
    case 'trust':
      if (!POLICY_DIGEST_RE.test(rest[0]!))
        return `policy trust ${sub}: SHA must be a gate record's sha256, 'sha256:<64 hex>'`;
      return { verb: `trust ${sub as 'add' | 'remove'}`, sha: rest[0]! };
    case 'registry':
      if (!REGISTRY_HOST_RE.test(rest[0]!))
        return `policy registry ${sub}: HOST must be a registry host (ghcr.io, registry.example.com:5000) or <default>`;
      return { verb: `registry ${sub as 'add' | 'remove'}`, host: rest[0]! };
    case 'repo':
      if (!REGISTRY_HOST_RE.test(rest[0]!))
        return `policy repo ${sub}: REGISTRY must be a registry host or <default>`;
      return { verb: `repo ${sub as 'add' | 'remove'}`, registry: rest[0]!, path: rest[1]! };
    case 'default-profile':
      return { verb: 'default-profile', name: rest[0]! };
    default:
      if (rest[0] !== 'on' && rest[0] !== 'off') return 'policy maintenance takes on or off';
      return { verb: 'maintenance', on: rest[0] === 'on' };
  }
}

/**
 * `policy profile set NAME --file PROFILE.json`'s file: one profile, as `sbx policy --json` prints
 * each under `profiles`. Only the shape is checked here (an object with `requires` and `envelope`);
 * the profile itself is the control plane's to check. Returns the refusal line.
 */
export function readProfileFile(file: string): SbxPolicyProfile | string {
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return `cannot read --file ${file}: ${(err as Error).message}`;
  }
  if (!isRecord(doc) || !Array.isArray(doc.requires) || !isRecord(doc.envelope))
    return `--file ${file} is not a profile: give one profile as \`mocactl sbx policy --json\` prints it under "profiles" (requires, envelope)`;
  return doc as unknown as SbxPolicyProfile;
}

/** The keys of `map` that name `host`: hosts compare case-insensitively, as the control plane's. */
const keysFor = (map: Record<string, string[]> | undefined, host: string) =>
  Object.keys(map ?? {}).filter((k) => k.toLowerCase() === host.toLowerCase());

/** A verb's change, made on the policy read. */
function policyVerbEdit(p: SbxPolicy, v: PolicyVerb): PolicyEdit {
  const listed = (host: string) =>
    p.allowedRegistries.some((r) => r.toLowerCase() === host.toLowerCase());
  switch (v.verb) {
    case 'profile set':
      return {
        policy: { ...p, profiles: { ...p.profiles, [v.name]: v.profile } },
        same: `profile ${cell(v.name)} is already the one in the file`,
      };
    case 'trust add':
      return {
        policy: { ...p, trustedGateRecords: [...new Set([...p.trustedGateRecords, v.sha])] },
        same: `the policy already trusts ${v.sha}`,
      };
    case 'trust remove':
      if (!p.trustedGateRecords.includes(v.sha))
        return {
          refused: `the policy does not trust ${v.sha} (mocactl sbx policy --json lists trustedGateRecords)`,
        };
      return {
        policy: { ...p, trustedGateRecords: p.trustedGateRecords.filter((g) => g !== v.sha) },
      };
    case 'registry add':
      return {
        policy: listed(v.host) ? p : { ...p, allowedRegistries: [...p.allowedRegistries, v.host] },
        same: `${cell(v.host)} is already an allowed registry`,
      };
    case 'registry remove': {
      if (!listed(v.host)) return { refused: `${cell(v.host)} is not an allowed registry` };
      // Its repository list goes with it: the control plane refuses a list for a registry not
      // allowed.
      const drop = new Set(keysFor(p.allowedRepositories, v.host));
      return {
        policy: {
          ...p,
          allowedRegistries: p.allowedRegistries.filter(
            (r) => r.toLowerCase() !== v.host.toLowerCase(),
          ),
          ...(p.allowedRepositories
            ? {
                allowedRepositories: Object.fromEntries(
                  Object.entries(p.allowedRepositories).filter(([k]) => !drop.has(k)),
                ),
              }
            : {}),
        },
      };
    }
    case 'repo add': {
      if (!listed(v.registry))
        return {
          refused: `${cell(v.registry)} is not an allowed registry: add it first (mocactl sbx policy registry add ${cell(v.registry)})`,
        };
      const keys = keysFor(p.allowedRepositories, v.registry);
      const same = `${cell(v.path)} is already in ${cell(v.registry)}'s repository list`;
      if (keys.some((k) => p.allowedRepositories![k]!.includes(v.path))) return { policy: p, same };
      const key = keys[0] ?? v.registry;
      return {
        policy: {
          ...p,
          allowedRepositories: {
            ...p.allowedRepositories,
            [key]: [...(p.allowedRepositories?.[key] ?? []), v.path],
          },
        },
        same,
        // A registry with no list allows every repository it serves: its first entry narrows it.
        notes:
          keys.length === 0
            ? [
                `note: ${cell(v.registry)} had no repository list (every repository allowed): now only the ones listed`,
              ]
            : [],
      };
    }
    case 'repo remove': {
      const keys = keysFor(p.allowedRepositories, v.registry);
      const lists = keys.map((k) => p.allowedRepositories![k]!);
      if (!lists.some((l) => l.includes(v.path)))
        return {
          refused: `${cell(v.path)} is not in ${cell(v.registry)}'s repository list`,
        };
      // An empty list is no list, which allows every repository: the last entry stays.
      if (lists.flat().every((x) => x === v.path))
        return {
          refused:
            `${cell(v.path)} is ${cell(v.registry)}'s last listed repository: without a list the ` +
            'registry allows every repository. To close the registry, use mocactl sbx policy ' +
            `registry remove ${cell(v.registry)}; to open it to every repository, use policy apply`,
        };
      const repos = { ...p.allowedRepositories };
      for (const k of keys) {
        const left = repos[k]!.filter((x) => x !== v.path);
        if (left.length > 0) repos[k] = left;
        else delete repos[k];
      }
      return { policy: { ...p, allowedRepositories: repos } };
    }
    case 'default-profile': {
      if (!Object.hasOwn(p.profiles, v.name))
        return { refused: `no profile ${cell(v.name)} (mocactl sbx policy lists them)` };
      return {
        policy: { ...p, defaultProfile: v.name },
        same: `${cell(v.name)} is already the default profile`,
        notes:
          p.profiles[v.name]!.requires.length === 0
            ? [
                `warning: profile ${cell(v.name)} requires no X rule: a create or build without --profile will need none`,
              ]
            : [],
      };
    }
    case 'maintenance':
      return {
        policy: (p.maintenance === true) === v.on ? p : { ...p, maintenance: v.on },
        same: `maintenance is already ${v.on ? 'on' : 'off'}`,
      };
  }
}

/** What a targeted verb's write says when the policy changed since it read it. */
const verbChanged = (read: string, now: string) =>
  `the policy changed since it was read (read ${sanitizeRemote(read)}, now ${sanitizeRemote(now)}): ` +
  'run the command again';

/**
 * `sbx policy VERB ...` (#1393; admins): a targeted verb, through `policy apply`'s path
 * (changePolicy): the read, the change, what it changes, the control plane's dry run, then the
 * write as a compare-and-set on the digest read. Each verb writes when the check passes, but
 * `trust remove`, which makes the builds the record attested private: it previews them and writes
 * only with `--yes`. `--dry-run`: the preview alone.
 */
export async function cmdPolicyVerb(
  c: SbxCtx,
  verb: PolicyVerb,
  opts: { yes?: boolean; dryRun?: boolean } = {},
): Promise<number> {
  const confirm = verb.verb === 'trust remove';
  return changePolicy(c, (v) => policyVerbEdit(v.policy, verb), {
    write: !opts.dryRun && (!confirm || opts.yes === true),
    dryRun: opts.dryRun === true,
    confirm,
    changed: verbChanged,
  });
}

/**
 * `sbx policy edit [--dry-run]` (#1393; admins): writes the policy read, as `sbx policy --json`
 * prints it (with its digest), to a 0600 file in a new directory, opens it in the editor (`edit`:
 * $VISUAL or $EDITOR, answering its exit status), then applies it with the digest it read, through
 * `policy apply`'s path. The edit is the confirmation: no `--yes`. An editor that cannot start
 * writes nothing; one that exits non-zero (vim's `:cq`) cancels the write, and the file is kept. An
 * edit that is not a policy, or a write that is refused or finds the policy changed, keeps the file
 * and names it, so the edit can be fixed or redone. `--dry-run` keeps an edit that changes something,
 * and names the `policy apply --file F --yes` that writes it (its digest is the one read). An edit
 * that changed nothing writes nothing.
 */
export async function cmdEditPolicy(
  c: SbxCtx,
  edit: (file: string) => Promise<number> | number,
  opts: { dryRun?: boolean } = {},
): Promise<number> {
  let file: string | undefined;
  let keep = false;
  try {
    const v = await c.api.getPolicy();
    file = join(mkdtempSync(join(tmpdir(), 'mocactl-policy-')), 'policy.json');
    writeFileSync(
      file,
      JSON.stringify({ policy: v.policy, digest: v.digest, record: v.record }, null, 2) + '\n',
      { mode: 0o600 },
    );
    const kept = ` (your edit is kept in ${file})`;
    let status: number;
    try {
      status = await edit(file);
    } catch (err) {
      c.io.err(`sbx: nothing written: ${sanitizeRemote((err as Error).message)}`);
      return SBX_EXIT.failed;
    }
    if (status !== 0) {
      keep = true;
      c.io.err(`sbx: nothing written: the editor exited ${status}${kept}`);
      return SBX_EXIT.failed;
    }
    const read = readPolicyFile(file, v.digest);
    if (typeof read === 'string') {
      keep = true;
      c.io.err(`sbx: nothing written: ${read}${kept}`);
      return SBX_EXIT.failed;
    }
    // A policy changed since the read: `policy edit` again starts from the new one, so the change
    // is redone there; the message names the kept file.
    let stale = false;
    const code = await changePolicy(
      c,
      (now) =>
        now.digest !== read.expect
          ? { stale: read.expect }
          : { policy: read.policy, same: 'the edited policy is the stored one' },
      {
        write: !opts.dryRun,
        dryRun: opts.dryRun === true,
        confirm: false,
        changed: (r, n) => {
          stale = true;
          return (
            `the policy changed since it was read (read ${sanitizeRemote(r)}, now ` +
            `${sanitizeRemote(n)}): run policy edit again and redo the change${kept}`
          );
        },
      },
    );
    if (code !== SBX_EXIT.ok) {
      keep = true;
      if (!stale) c.io.err(`sbx: your edit is kept in ${file}`);
    } else if (opts.dryRun && policyChanges(v.policy, read.policy).length > 0) {
      keep = true;
      c.io.err(
        `sbx: your edit is kept in ${file}: write it with mocactl sbx policy apply --file ${file} --yes`,
      );
    }
    return code;
  } catch (err) {
    return failed(c, err);
  } finally {
    if (file && !keep) rmSync(dirname(file), { recursive: true, force: true });
  }
}

/** A build's reason in one line: `step probe, rule X1: <message>`. */
function reasonText(r: SbxBuild['reason']): string {
  if (!r) return '';
  const tags = [
    ...(r.step ? [`step ${sanitizeRemote(r.step)}`] : []),
    ...(r.rule ? [`rule ${sanitizeRemote(r.rule)}`] : []),
  ];
  return `${tags.join(', ')}${tags.length ? ': ' : ''}${sanitizeRemote(r.message)}`;
}

/**
 * A build's takeover as its readiness says it (`takeoverAt`, `takeoverStuck`, `takeoverDraining`),
 * or undefined from a control plane that sends none.
 */
const takeover = (
  b: Pick<SbxBuild, 'takeoverAt' | 'takeoverStuck' | 'takeoverDraining'>,
): { until?: number; stuck?: string; draining?: boolean } | undefined =>
  b.takeoverAt === undefined && b.takeoverStuck === undefined
    ? undefined
    : {
        ...(b.takeoverAt !== undefined ? { until: b.takeoverAt } : {}),
        ...(b.takeoverStuck !== undefined ? { stuck: b.takeoverStuck } : {}),
        ...(b.takeoverDraining ? { draining: true } : {}),
      };

/**
 * The reasons `activate --wait` stops on: the worker will not start without someone acting (a
 * memory file of the wrong size needs a rebuild). An install_failed build is waited on, since its
 * host tries the install again.
 */
const CANNOT_START: ReadonlySet<SbxReadinessReason> = new Set([
  'not_installed',
  'start_failed',
  'memfile_mismatch',
]);

/**
 * The reasons `templates show` also says in a sentence on the template (`why`; spec §4.3): the
 * worker's host can't start it as things stand. A build's row keeps the code only.
 */
const SAY_WHY: ReadonlySet<SbxReadinessReason> = new Set([
  'not_installed',
  'start_failed',
  'install_failed',
]);

/**
 * A build's readiness, with its capacity when it is active (`active (capacity 3, in use 1)`: the
 * sandboxes its worker advertises it can hold, and its live ones now), why
 * it is unavailable (`unavailable (memory)`), its place in its host's start line (`activating
 * (queued at 3)`), or its idle grace (`deactivating (graced until ...)`).
 */
function readinessText(
  b: Pick<
    SbxBuild,
    | 'readiness'
    | 'readinessReason'
    | 'capacity'
    | 'queued'
    | 'queuePosition'
    | 'graced'
    | 'gracedUntil'
  >,
): string {
  if (b.readiness === null) return '';
  const c = b.capacity;
  const cap = c
    ? ` (capacity ${c.running ?? '?'}${c.inUse !== null ? `, in use ${c.inUse}` : ''})`
    : '';
  const extra = [
    ...(!c && b.readinessReason ? [sanitizeRemote(b.readinessReason)] : []),
    ...(b.queued ? [`queued at ${b.queuePosition ?? '?'}`] : []),
    ...(b.queued === false ? ['starting'] : []),
    ...(b.graced
      ? [`graced${b.gracedUntil ? ` until ${new Date(b.gracedUntil * 1000).toISOString()}` : ''}`]
      : []),
  ];
  return `${sanitizeRemote(b.readiness)}${cap}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

/** A `why` line for a template whose onboarding is `queued`, from its newest build (#1142). */
function queuedNewest(t: { onboarding?: string | null; builds: SbxBuild[] }): [string, string][] {
  const b = t.onboarding === 'queued' ? t.builds.find((x) => x.status === 'queued') : undefined;
  return b?.waitingReason ? [['why', queuedWhy(b.waitingReason)]] : [];
}

/** One build, for a person: its handle beside its build id while they differ. */
function buildLine(b: SbxBuild): string {
  const id =
    b.handle === undefined || b.handle === b.buildId ? b.buildId : `${b.handle} ${b.buildId}`;
  return [
    sanitizeRemote(id),
    sanitizeRemote(b.status),
    ...(b.readiness !== null ? [readinessText(b)] : []),
    ...(b.tags.length ? [`tags ${b.tags.map(sanitizeRemote).join(',')}`] : []),
    ...(b.reason ? [reasonText(b.reason)] : []),
  ].join('  ');
}

/**
 * A build's CREATED cell, relative (`3h ago`): how long a queued build has waited, or how old a
 * registered one is. `-` when the age is unknown, as `workloads`' age(): a value that is not a
 * positive number (epoch seconds, openapi TemplateBuild.createdAt), including the 0 a control plane
 * without SH_PROVENANCE_DIR gives every declared build (MemoryTemplateCatalog's nowS). `--json`
 * keeps the exact value.
 */
function createdText(createdAt: number, nowMs: number): string {
  return Number.isFinite(createdAt) && createdAt > 0
    ? formatRelative(createdAt * 1000, nowMs)
    : '-';
}

/**
 * The build table's header, and a build's row in it (empty fields as `-`; REASON only if some build
 * has one). With `defaultBuild`, one of `bs`, that build's id is marked `* ` (and every other
 * `  `, so the ids stay aligned).
 */
function buildTable(
  bs: SbxBuild[],
  nowMs: number,
  defaultBuild?: SbxBuild,
  owners?: ReadonlyMap<string, string | null>,
): string {
  const withReason = bs.some((b) => b.reason);
  // A replica set's builds (plan 5 D11): their index, and with the admin view their owner host.
  const withReplica = bs.some((b) => typeof b.replica === 'number');
  const withOwner = withReplica && owners !== undefined;
  const mark = (b: SbxBuild | null): string =>
    defaultBuild === undefined ? '' : b === defaultBuild ? '* ' : '  ';
  const header = [
    mark(null) + 'BUILD',
    'STATUS',
    'CREATED',
    'READINESS',
    'TAGS',
    ...(withReplica ? ['REPLICA'] : []),
    ...(withOwner ? ['OWNER'] : []),
    ...(withReason ? ['REASON'] : []),
  ];
  const rows = bs.map((b) => [
    mark(b) +
      sanitizeRemote(
        b.handle === undefined || b.handle === b.buildId ? b.buildId : `${b.handle} ${b.buildId}`,
      ),
    sanitizeRemote(b.status),
    createdText(b.createdAt, nowMs),
    (b.readiness !== null ? readinessText(b) : '') || '-',
    b.tags.map(sanitizeRemote).join(',') || '-',
    ...(withReplica ? [typeof b.replica === 'number' ? String(b.replica) : '-'] : []),
    ...(withOwner ? [sanitizeRemote(owners!.get(b.buildId) ?? '') || '-'] : []),
    ...(withReason ? [b.reason ? reasonText(b.reason) : '-'] : []),
  ]);
  return columns(header, rows);
}

/** Who a visibility lets list and use the template, after its name; another value as sent. */
const VISIBILITY_WHO: Record<string, string> = {
  deployment: 'every user of this deployment',
  private: 'only its owner and admins',
};
const visibilityText = (v: string): string =>
  Object.hasOwn(VISIBILITY_WHO, v) ? `${v} (${VISIBILITY_WHO[v]})` : sanitizeRemote(v);

/** A spec's whole, positive number as text, `after` following it; else `-`. */
function specCount(n: unknown, after = ''): string {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? `${n}${after}` : '-';
}

/**
 * The owner host of each replica (plan 5 D11), from the admin's failover view (`replicaSets`):
 * read only when a build is a replica. A caller the view refuses (not an admin) gets no OWNER
 * column, silently; any other failure says why on stderr, and the table goes on without it.
 */
async function replicaOwners(
  c: SbxCtx,
  builds: SbxBuild[],
): Promise<Map<string, string | null> | undefined> {
  if (!builds.some((b) => typeof b.replica === 'number')) return undefined;
  try {
    const v = await c.api.getFailoverView();
    const out = new Map<string, string | null>();
    for (const s of v.replicaSets ?? []) for (const m of s.members) out.set(m.buildId, m.owner);
    return out;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 403))
      c.io.err(`sbx: the replicas' owner hosts are not shown: ${describeError(err)}`);
    return undefined;
  }
}

/**
 * `templates show ID [--build B]`: a template's fields, one labelled line each (with `why`, a
 * sentence, for a worker its host can't start: SAY_WHY), then a table of its builds (newest first);
 * or, with --build, that build's row alone. The fields end with the guest memory and vCPUs of the
 * default build (the one whose tags have `default`, which `create --template ID` starts), and its row
 * in the table is marked `*`: `-` for either with no default build, or one whose spec
 * records no size (a build the deployment declared). The note under the table says create starts
 * it only while it is registered. A default tag on a build the list leaves out is named under the
 * table, so it doesn't read as no default build.
 */
export async function cmdShowTemplate(c: SbxCtx, id: string, build?: string): Promise<number> {
  try {
    if (build !== undefined) {
      const b = await c.api.getTemplateBuild(id, build);
      c.io.out(
        c.json
          ? JSON.stringify(b) + '\n'
          : buildTable([b], clock(c).now(), undefined, await replicaOwners(c, [b])),
      );
      return SBX_EXIT.ok;
    }
    const t = await c.api.getTemplate(id);
    if (c.json) {
      c.io.out(JSON.stringify(t) + '\n');
      return SBX_EXIT.ok;
    }
    // `?? {}`, `?? []`: an older control plane may send no tag map or builds (the type says it
    // does); then there is no default. The default build is the one whose own tags say `default`,
    // as its TAGS column does: the control plane resolved the tag to it (buildById, so of a
    // superseded build and the one that kept its id, the one in use). The template's tag map only
    // says a default exists that no listed build carries (a non-empty string names one).
    const tags: Record<string, unknown> = t.tags ?? {};
    const builds: SbxBuild[] = t.builds ?? [];
    const def = builds.find((b) => Array.isArray(b.tags) && b.tags.includes('default'));
    const tagged = Object.hasOwn(tags, 'default') ? tags.default : undefined;
    const defaultId = typeof tagged === 'string' && tagged !== '' ? tagged : undefined;
    const fields: [string, string][] = [
      ['template', sanitizeRemote(t.id)],
      ['owner', sanitizeRemote(t.owner ?? 'the deployment')],
      ['visibility', visibilityText(t.visibility)],
      ['status', sanitizeRemote(t.onboarding ?? 'no build')],
      ...(t.readiness !== null
        ? [
            [
              'readiness',
              readinessText({
                readiness: t.readiness,
                readinessReason: t.readinessReason,
                capacity: null,
              }),
            ] as [string, string],
          ]
        : []),
      ...(t.readiness === 'unavailable' && t.readinessReason && SAY_WHY.has(t.readinessReason)
        ? [['why', UNAVAILABLE[t.readinessReason]] as [string, string]]
        : []),
      // Not yet registered and its newest build queued (#1142): why no host has claimed it.
      ...queuedNewest(t),
      // Both the default build's, said on each, so neither reads as the template's own.
      ['memory', specCount(def?.spec?.guest_mb, " MiB (the default build's)")],
      ['vcpus', specCount(def?.spec?.vcpus, " (the default build's)")],
    ];
    const width = Math.max(...fields.map(([k]) => k.length));
    for (const [k, v] of fields) c.io.out(`${k.padEnd(width)}  ${v}\n`);
    if (!builds.length) c.io.out('\nno builds\n');
    else {
      c.io.out('\n' + buildTable(builds, clock(c).now(), def, await replicaOwners(c, builds)));
      // create --template starts the default build only while it is registered: retiring the last
      // registered build leaves the tag on it (a retire moves `default` only to another registered
      // build), and create then refuses it (resolveForUse).
      const cmd = `mocactl sbx create --template ${sanitizeRemote(t.id)}`;
      if (def?.status === 'registered') {
        c.io.out(`\n* the default build: the one ${cmd} starts\n`);
      } else if (def) {
        c.io.out(
          `\n* the default build; it is ${sanitizeRemote(def.status)}, so ${cmd} refuses it until a new build registers\n`,
        );
      }
    }
    // A default tag on a build the list leaves out: say so, rather than look like a template with no
    // default build (whether create can start it, this list can't tell).
    if (defaultId !== undefined && !def) {
      c.io.out(
        `\nthe default tag names build ${sanitizeRemote(defaultId)}, which is not in this list\n`,
      );
    }
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/** Whether a profile's gate record needs its floor checked offline (absent: it does). */
const offlineFloor = (o: Record<string, unknown>) =>
  o.requireOfflineGate === false ? '(offline floor not required)' : '(offline floor required)';

/** A profile entry's value (`policy.profiles.<name>`): its size envelope, rules and switches. */
function profileSetting(o: Record<string, unknown>): string {
  const env = o.envelope as SbxPolicyProfile['envelope'];
  const requires = Array.isArray(o.requires) ? o.requires.map(String) : [];
  const parts = [
    `guest ${limit(env.maxGuestMb, env.exact?.guestMb)} MiB, vcpus ${limit(env.maxVcpus, env.exact?.vcpus)}, ` +
      `workspace <= ${cell(env.maxWorkspaceMb)} MiB`,
    (requires.length ? `requires ${requires.join(', ')}` : 'requires no rule') +
      // checkCreate runs X1.offline on any gate record a create sends, not only where X1 is
      // required: said here where the profile names no gate record of its own.
      (!requires.includes('X1') && o.selfAttest !== true && o.requireOfflineGate !== false
        ? ' (a gate record you send must have its floor checked offline)'
        : ''),
    // X15 is the envelope's exact size: without one, X15 fails every create on the profile.
    ...(requires.includes('X15') && o.exactSizeChecked === false
      ? ['X15 fails: no exact size']
      : []),
    // A gate record's floor must have been checked offline unless the profile says not
    // (checkCreate's X1.offline): shown beside the gate record a create on it takes.
    ...(o.selfAttest === true
      ? [
          `own gate record ok ${offlineFloor(o)}` +
            (o.selfAttestEgress === true ? ', egress ok' : ''),
        ]
      : requires.includes('X1')
        ? [`admin-trusted gate record ${offlineFloor(o)}`]
        : []),
    ...(o.default === true ? ['default'] : []),
  ];
  return parts.join('; ');
}

/**
 * One `sbx settings` value as text: `3 of 10`, `2432 of 4096 MiB`, a list, on/off, a profile, a
 * map (`quay.io: team/*`; per host `kvm-a yes`).
 */
function settingValue(key: string, v: unknown): string {
  if (v === null || v === undefined) return 'none';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'number') return key.endsWith('S') ? `${v} s` : String(v);
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.length ? v.map(String).join(', ') : 'none';
  const o = v as Record<string, unknown>;
  if (typeof o.limit === 'number' && typeof o.used === 'number') return `${o.used} of ${o.limit}`;
  if (typeof o.limitMib === 'number' && typeof o.usedMib === 'number')
    return `${o.usedMib} of ${o.limitMib} MiB`;
  const env = o.envelope as SbxPolicyProfile['envelope'] | undefined;
  if (env && typeof env.maxGuestMb === 'number') return profileSetting(o);
  const entries = Object.entries(o);
  if (entries.length === 0) return 'none';
  if (entries.every(([, x]) => typeof x === 'boolean'))
    return entries.map(([k, x]) => `${k} ${x ? 'yes' : 'no'}`).join(', ');
  if (entries.every(([, x]) => Array.isArray(x)))
    return entries.map(([k, x]) => `${k}: ${(x as unknown[]).map(String).join(', ')}`).join('; ');
  return JSON.stringify(v);
}

/** The default profile's row: its name, and that a create without --profile is checked under it. */
function defaultProfileSetting(name: unknown, settings: SbxMySetting[]): string {
  const pr = settings.find((s) => s.key === `policy.profiles.${String(name)}`)?.value as
    { requires?: unknown } | undefined;
  const none = Array.isArray(pr?.requires) && pr.requires.length === 0;
  return `${String(name)} (used without --profile${none ? '; requires no rule' : ''})`;
}

/**
 * `sbx settings` (§6.2.1): the settings that apply to the caller (its quotas and use, the limits
 * its sandboxes are created under, the profiles a template may name) with where each comes from
 * and who may change it. Only the caller's: the control plane answers no one else's.
 */
export async function cmdSettings(c: SbxCtx): Promise<number> {
  try {
    const v: SbxMySettingsView = await c.api.getMySettings();
    if (c.json) {
      c.io.out(JSON.stringify(v) + '\n');
      return SBX_EXIT.ok;
    }
    const rows = v.settings.map((s: SbxMySetting) => [
      cell(s.key),
      cell(
        s.key === 'policy.defaultProfile'
          ? defaultProfileSetting(s.value, v.settings)
          : settingValue(s.key, s.value),
      ),
      cell(s.source),
      cell(s.writer),
    ]);
    c.io.out(
      `${sanitizeRemote(v.subject)}\n` +
        (rows.length
          ? columns(['SETTING', 'VALUE', 'SOURCE', 'CHANGED BY'], rows)
          : 'no settings apply on this deployment\n'),
    );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err, tooOldFor('sbx settings'));
  }
}

/**
 * `sbx hosts` (§6.2, §6.5): per KVM host, its active slots (marked when an admin narrowed the
 * host's limits, #1210), its start line (from an agent that
 * reports its start limit), its memory (from an agent that reports it: headroom, the effective
 * floor, a brake), its idle grace (from an agent that sets one) and its disk.
 */
export async function cmdHosts(c: SbxCtx): Promise<number> {
  try {
    const hosts = await c.api.listHosts();
    if (c.json) {
      c.io.out(JSON.stringify(hosts) + '\n');
      return SBX_EXIT.ok;
    }
    if (hosts.length === 0) c.io.out('no host has reported yet\n');
    for (const h of hosts) {
      const m = h.memory;
      const parts = [
        // The moca commit this host's agent IS (absent from an older agent): beside the
        // control plane's own version (/v1/discovery), a version skew is a query. The
        // two are not directly comparable as strings (discovery says main-<sha> on
        // main builds and the release tag on releases; this is the checkout's sha).
        ...(h.version ? [`moca ${sanitizeRemote(h.version)}`] : []),
        // A narrowed host's limit is an admin's, not the host's own (GET /v1/hosts has both).
        `active ${h.active.used} of ${h.active.limit}${h.narrowed === true ? ' (narrowed by an admin)' : ''}`,
        ...(h.start
          ? [
              `start ${h.start.starting ?? '?'} starting, ${h.start.queued ?? '?'} queued (at most ${h.start.concurrency} at once` +
                `${h.start.seconds !== null ? `, ${Math.round(h.start.seconds)} s each` : ''})`,
            ]
          : []),
        ...(m
          ? [
              `memory ${m.headroomMib} MiB headroom of ${m.totalMib} (floor ${m.floorMib})` +
                `${m.brake ? `, brake: ${sanitizeRemote(m.brake)}` : ''}` +
                `${m.memfileMismatch.length ? `, ${m.memfileMismatch.length} memory file mismatch` : ''}`,
            ]
          : []),
        ...(h.idleGraceSeconds !== undefined
          ? [`grace ${h.idleGraceSeconds} s (${h.graced ?? 0} graced)`]
          : []),
        `disk ${h.disk.freeGb} GB free (floor ${h.disk.floorGb})`,
      ];
      c.io.out(`${sanitizeRemote(h.id).padEnd(16)} ${parts.join('; ')}\n`);
    }
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/** The build a create answered: the last segment of its `build` path (its handle, or its buildId). */
const handleOf = (q: SbxQueued): string => q.build.split('/').pop() ?? q.build;

/** A build's name to follow it by: its handle, or its buildId for an imported build. */
const buildRef = (b: SbxBuild): string => b.handle ?? b.buildId;

/** The newest build of a template (the API lists them newest first). */
async function newestBuild(c: SbxCtx, id: string): Promise<string | undefined> {
  const t = await c.api.getTemplate(id);
  const b = t.builds[0];
  return b ? buildRef(b) : undefined;
}

/**
 * Polls a build until `until` holds, saying each status it passes on stderr; transient failures
 * (5xx, unreachable) are polled through, any other is thrown. Returns the last build read, or
 * 'timeout'.
 */
async function pollBuild(
  c: SbxCtx,
  id: string,
  build: string,
  timeoutS: number,
  until: (b: SbxBuild) => boolean,
): Promise<SbxBuild | 'timeout'> {
  const { sleep, now } = clock(c);
  const end = now() + timeoutS * 1000;
  let said = '';
  for (;;) {
    try {
      const b = await c.api.getTemplateBuild(id, build);
      if (until(b)) return b;
      // A queued build's reason (#1142) is said with its status, and again when it changes.
      const why = b.status === 'queued' && b.waitingReason ? queuedWhy(b.waitingReason) : '';
      const state = `${sanitizeRemote(b.status)}${why ? `: ${why}` : ''}`;
      if (state !== said) c.io.err(`${sanitizeRemote(id)} ${sanitizeRemote(build)}: ${state}`);
      said = state;
    } catch (err) {
      if (!transient(err)) throw err;
      c.io.err(`sbx: ${describeError(err)}; polling again`);
    }
    const left = end - now();
    if (left <= 0) return 'timeout';
    await sleep(Math.min(POLL_MS, left), c.signal);
    if (c.signal?.aborted) throw new Interrupted();
  }
}

/** A wait ran out: exit 5, saying what was waited for. */
const timedOut = (c: SbxCtx, what: string, s: number) => {
  c.io.err(
    `sbx: timed out after ${s} s waiting for ${sanitizeRemote(what)} (exit ${SBX_EXIT.timedOut})`,
  );
  return SBX_EXIT.timedOut;
};

/** The end of a followed build: 0 only when registered, the reason printed otherwise. */
function buildEnd(c: SbxCtx, id: string, b: SbxBuild): number {
  if (c.json) c.io.out(JSON.stringify(b) + '\n');
  else c.io.out(`${sanitizeRemote(id)} ${buildLine(b)}\n`);
  if (b.status === 'registered') return SBX_EXIT.ok;
  c.io.err(
    `sbx: ${sanitizeRemote(id)} ${sanitizeRemote(buildRef(b))} ${b.status === 'failed' && b.reason?.step === 'cancelled' ? 'was cancelled' : sanitizeRemote(b.status)}` +
      `${b.reason ? `: ${reasonText(b.reason)}` : ''}`,
  );
  return SBX_EXIT.failed;
}

/**
 * `templates follow ID [--build B] [--timeout S]`: until the build ends; exit 0 only on registered,
 * 5 past the timeout, 130 on Ctrl-C (the build goes on: `templates cancel` withdraws it).
 */
export async function cmdFollowTemplate(
  c: SbxCtx,
  id: string,
  opts: { build?: string; timeoutS?: number },
): Promise<number> {
  const timeoutS = opts.timeoutS ?? FOLLOW_TIMEOUT_S;
  try {
    const build = opts.build ?? (await newestBuild(c, id));
    if (build === undefined) {
      c.io.err(`sbx: ${sanitizeRemote(id)} has no build to follow`);
      return SBX_EXIT.failed;
    }
    const b = await pollBuild(c, id, build, timeoutS, (x) => BUILD_ENDS.has(x.status));
    if (b === 'timeout') return timedOut(c, `${id} ${build} to end`, timeoutS);
    return buildEnd(c, id, b);
  } catch (err) {
    if (err instanceof Interrupted || c.signal?.aborted) return interrupted(c);
    return failed(c, err);
  }
}

/** `templates cancel ID --build B`: withdraw a queued, building or probing build. */
export async function cmdCancelBuild(c: SbxCtx, id: string, build: string): Promise<number> {
  try {
    const r = await c.api.cancelTemplateBuild(id, build);
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else c.io.out(`cancelled ${sanitizeRemote(r.templateId)} ${sanitizeRemote(r.build)}\n`);
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/** The most a create's gate record may hold: the create routes take a body of at most 1 MiB. */
const GATE_RECORD_MAX_BYTES = 1024 * 1024;

/** What a create reads from its files: one spec (or a gate record's `template` block). */
export interface CreateInput {
  file: string;
  body: SbxTemplateCreate & { id: string };
}

/**
 * Reads a create's inputs: F is a spec, or a gate record whose `template` block is the spec. The id
 * and the image default to the spec's own; given, they must equal them (M7.spec_id, M7.spec_image).
 * The gate record (with one spec only, at most GATE_RECORD_MAX_BYTES) is read as text and must
 * round-trip byte for byte, since its sha256 is what the policy trusts. Returns the bodies, or the
 * line saying why not.
 */
export function readCreateInputs(
  files: string[],
  o: { id?: string; image?: string; profile?: string; visibility?: string; gateRecord?: string },
): CreateInput[] | string {
  let gateRecord: string | undefined;
  // A gate record is one image's: it goes with one spec, not with each of several.
  if (o.gateRecord !== undefined && files.length > 1)
    return "--gate-record is one image's record: give one --spec with it";
  if (o.gateRecord !== undefined) {
    let raw: Buffer;
    try {
      // Sized before it is read, through the one handle it is read from (so the size checked is the
      // file read): a wrong file (an image tarball) is refused, not loaded.
      const fd = openSync(o.gateRecord, 'r');
      try {
        const size = fstatSync(fd).size;
        if (size > GATE_RECORD_MAX_BYTES)
          return `--gate-record ${o.gateRecord} is ${size} bytes: a gate record is at most 1 MiB (the create's body limit)`;
        raw = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      return `cannot read --gate-record ${o.gateRecord}: ${(err as Error).message}`;
    }
    gateRecord = raw.toString('utf8');
    if (!Buffer.from(gateRecord, 'utf8').equals(raw))
      return `--gate-record ${o.gateRecord} is not UTF-8 text: it could not be sent byte for byte`;
  }
  if (files.length > 1 && (o.id !== undefined || o.image !== undefined))
    return '--id and --image name one template: give one --spec with them';
  const out: CreateInput[] = [];
  for (const file of files) {
    let doc: unknown;
    try {
      doc = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      return `cannot read --spec ${file}: ${(err as Error).message}`;
    }
    const rec =
      doc && typeof doc === 'object' && !Array.isArray(doc)
        ? (doc as Record<string, unknown>)
        : null;
    const tpl = rec?.template;
    const spec =
      tpl && typeof tpl === 'object' && !Array.isArray(tpl)
        ? (tpl as Record<string, unknown>)
        : rec;
    if (!spec) return `--spec ${file} is not a JSON object`;
    const id = o.id ?? (typeof spec.id === 'string' ? spec.id : undefined);
    const image = o.image ?? (typeof spec.image === 'string' ? spec.image : undefined);
    if (id === undefined) return `--spec ${file} names no id: pass --id ID`;
    if (image === undefined) return `--spec ${file} names no image: pass --image REF`;
    out.push({
      file,
      body: {
        id,
        image,
        spec,
        ...(o.profile !== undefined ? { profile: o.profile } : {}),
        ...(o.visibility !== undefined ? { visibility: o.visibility } : {}),
        ...(gateRecord !== undefined ? { gateRecord } : {}),
      },
    });
  }
  return out;
}

/** M7's id and image checks, the ones a create makes before a request even without --dry-run. */
function specMismatch(b: CreateInput['body']): string | undefined {
  if (b.spec.id !== undefined && b.spec.id !== b.id)
    return `refused by policy rule M7.spec_id: spec.id must be the create's id (${sanitizeRemote(String(b.spec.id))}, not ${sanitizeRemote(b.id)})`;
  if (b.spec.image !== undefined && b.spec.image !== b.image)
    return "refused by policy rule M7.spec_image: spec.image must be the create's image";
  return undefined;
}

/** `templates create … --dry-run`: the local checks, against the policy's profiles (`sbx policy`). */
export async function cmdDryRun(c: SbxCtx, inputs: CreateInput[]): Promise<number> {
  let policy: SbxPolicyView;
  try {
    policy = await c.api.getPolicy();
  } catch (err) {
    return failed(c, err);
  }
  let code: number = SBX_EXIT.ok;
  for (const { file, body } of inputs) {
    const r = dryRun(
      {
        id: body.id,
        image: body.image,
        spec: body.spec,
        ...(body.profile !== undefined ? { profile: body.profile } : {}),
        ...(body.gateRecord !== undefined ? { gateRecord: body.gateRecord } : {}),
      },
      policy.policy,
    );
    if (c.json) c.io.out(JSON.stringify({ file, id: body.id, ...r }) + '\n');
    else if (!r.failed)
      c.io.out(
        `${sanitizeRemote(body.id)}: passes the local checks (${sanitizeRemote(r.profile)})\n`,
      );
    // The notes and messages carry the policy's text (profile names, envelope values) and the
    // spec's: remote or file text, sanitized before it reaches a terminal.
    for (const n of r.notes) c.io.err(`sbx: ${sanitizeRemote(body.id)}: ${sanitizeRemote(n)}`);
    if (r.failed) {
      c.io.err(
        `sbx: ${sanitizeRemote(body.id)} (${sanitizeRemote(file)}): would be refused by policy rule ${sanitizeRemote(r.failed.rule)}: ${sanitizeRemote(r.failed.message ?? '')}`,
      );
      code = SBX_EXIT.failed;
    }
  }
  return code;
}

/**
 * One create, waiting out `429 quota_exceeded {quota: buildsQueued}` for a queue slot until `end`.
 * `waiting` is how many creates, this one included, wait behind the quota. Any other refusal is
 * thrown; a Ctrl-C throws `Interrupted`, and no POST is sent after it. Returns the answer, or
 * 'timeout'.
 */
async function createOne(
  c: SbxCtx,
  body: CreateInput['body'],
  build: string | undefined,
  end: number,
  waiting: number,
): Promise<SbxQueued | 'timeout'> {
  const { sleep, now } = clock(c);
  let said = false;
  for (;;) {
    if (c.signal?.aborted) throw new Interrupted();
    try {
      return build !== undefined
        ? await c.api.createTemplateBuild(build, body)
        : await c.api.createTemplate(body);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 429 && err.quota === 'buildsQueued'))
        throw err;
      if (!said) c.io.err(`${waiting} waiting for a queue slot (your buildsQueued quota is full)`);
      said = true;
      const left = end - now();
      if (left <= 0) return 'timeout';
      await sleep(
        Math.min(Math.max(1, err.retryAfterS ?? QUEUE_SLOT_WAIT_MS / 1000) * 1000, left),
        c.signal,
      );
      if (c.signal?.aborted) throw new Interrupted();
    }
  }
}

/**
 * `templates create --spec F …` and `templates build ID --spec F`: each spec posted once, in
 * order, its answer printed (one JSON object per line with --json). A create on the caller's own
 * id is a new build of it (or the build of the same inputs, `reused`); a `409 template_exists` is a
 * refusal, saying whose the id is.
 */
export async function cmdCreateTemplates(
  c: SbxCtx,
  inputs: CreateInput[],
  opts: { build?: string; timeoutS?: number },
): Promise<number> {
  for (const { body } of inputs) {
    const bad = specMismatch(body);
    if (bad) {
      c.io.err(`sbx: ${bad}`);
      return SBX_EXIT.failed;
    }
  }
  const timeoutS = opts.timeoutS ?? FOLLOW_TIMEOUT_S;
  const end = clock(c).now() + timeoutS * 1000;
  let code: number = SBX_EXIT.ok;
  for (const [i, { body }] of inputs.entries()) {
    // A Ctrl-C stops the loop: the specs not yet posted are not posted.
    if (c.signal?.aborted) return interrupted(c);
    const id = opts.build ?? body.id;
    try {
      const q = await createOne(c, body, opts.build, end, inputs.length - i);
      if (q === 'timeout') return timedOut(c, `a queue slot for ${id}`, timeoutS);
      const reusedText = (r?: boolean) => (r ? ' (reused: the same inputs as this build)' : '');
      if (c.json) c.io.out(JSON.stringify(q) + '\n');
      // A replica set (plan 5 D2): every replica on its own line, by index.
      else if (q.replicas?.length)
        for (const r of q.replicas)
          c.io.out(
            `${sanitizeRemote(q.templateId)} replica ${r.replica} ${sanitizeRemote(r.buildId ?? r.handle)} ${sanitizeRemote(r.status)}${reusedText(r.reused)}\n`,
          );
      else
        c.io.out(
          `${sanitizeRemote(q.templateId)} ${sanitizeRemote(handleOf(q))} ${sanitizeRemote(q.status)}${reusedText(q.reused)}\n`,
        );
    } catch (err) {
      if (err instanceof Interrupted || c.signal?.aborted) return interrupted(c);
      if (err instanceof ApiError && err.code === 'template_exists') {
        code = Math.max(code, await existing(c, id, err));
        continue;
      }
      // A refusal of one spec does not stop the others; a lost login or control plane does.
      const f = failed(c, err);
      if (f !== SBX_EXIT.failed) return f;
      code = SBX_EXIT.failed;
    }
  }
  return code;
}

/**
 * A `409 template_exists`: the id is another subject's, or one the deployment declared (a create on
 * the caller's own id is a new build of it, never a 409). The template is read to say whose; if it
 * reads as the caller's own, the server's refusal is printed as sent.
 */
async function existing(c: SbxCtx, id: string, err: ApiError): Promise<number> {
  let t: SbxTemplateFull;
  try {
    t = await c.api.getTemplate(id);
  } catch {
    c.io.err(`sbx: ${refusalText(err)}`);
    return SBX_EXIT.failed;
  }
  c.io.err(
    t.owner === null
      ? `sbx: ${sanitizeRemote(id)} is a template the deployment declared: pick another id, or ask an admin to add the build`
      : t.owner !== c.rt.auth?.subject
        ? `sbx: ${sanitizeRemote(id)} belongs to ${sanitizeRemote(t.owner)}: pick another id`
        : `sbx: ${refusalText(err)}`,
  );
  return SBX_EXIT.failed;
}

/** What `create --seed` did: the seed's exit, and the workspace it left. */
export interface SeedResult {
  seed: string;
  exitCode: number;
  /** Null when /workspace is not a git repository after the seed. */
  clean: boolean | null;
  head: string | null;
}

/** The workspace check after a seed: is it a repository, is its tree clean, and its HEAD. */
const WORKSPACE_CHECK =
  'cd /workspace && if git rev-parse --git-dir >/dev/null 2>&1; then ' +
  'printf "dirty=%s\\n" "$(git status --porcelain | wc -l | tr -d " ")"; ' +
  'printf "head=%s\\n" "$(git rev-parse HEAD 2>/dev/null)"; else echo nogit; fi';

/**
 * `create --seed`: the build's `spec.seed`, run as the new sandbox's first command (the sandbox
 * profile leaves the seed to the client), then the workspace checked for a clean tree. The build is
 * the one the create was served (its `buildId`), read from GET /v1/templates/{id}, never the newest.
 * A clean git tree becomes the sbx baseline. Returns the result, or the line saying why the seed
 * failed (the sandbox stays, for the caller to look into or delete).
 */
export async function seedSandbox(
  c: SbxCtx,
  sandbox: { id: string; template: string; buildId?: string | null },
  factory?: ExecFactory,
): Promise<SeedResult | string> {
  const id = sandbox.template.split(/[@:]/)[0]!;
  const t = await c.api.getTemplate(id);
  const b =
    t.builds.find((x) => sandbox.buildId && x.buildId === sandbox.buildId) ??
    t.builds.find((x) => x.buildId === t.tags.default);
  const seed = b?.spec?.seed;
  if (seed === undefined) return `the build of ${sanitizeRemote(id)} names no seed`;
  if (seed === '') return { seed, exitCode: 0, clean: null, head: null };
  const x = await openExec(c, sandbox.id, factory, mintWaitOf(c));
  // Each Exec's lease events are said as they come (plan-4 M2).
  const exec = noticingExec(c, sandbox.id, x.exec);
  try {
    const timeoutS = x.lifetimeS - TOKEN_MARGIN_S > 0 ? x.lifetimeS - TOKEN_MARGIN_S : undefined;
    const r = await exec(seed, {
      ...(timeoutS !== undefined ? { timeoutS } : {}),
      signal: c.signal,
    });
    if (r.exitCode !== 0)
      return `the seed exited ${r.exitCode}: ${sanitizeRemote(r.stderr.toString().trim().slice(-400)) || 'no stderr'}`;
    const w = (await exec(WORKSPACE_CHECK, { timeoutS: 120, signal: c.signal })).stdout.toString();
    const git = !/^nogit$/m.test(w);
    const dirty = Number(/^dirty=(\d+)$/m.exec(w)?.[1] ?? '0');
    const head = /^head=([0-9a-f]{40,64})$/m.exec(w)?.[1] ?? null;
    if (git && dirty > 0)
      return `after the seed, /workspace has ${dirty} changed or untracked paths: not a clean tree`;
    // The seed's clean tree is the template's: the baseline `pull` and `rm` measure changes from.
    if (git && head !== null) await baselineAtHead(exec, WORKSPACE, { signal: c.signal });
    return { seed, exitCode: 0, clean: git ? dirty === 0 : null, head };
  } finally {
    x.close();
  }
}

/**
 * `templates activate ID [--build B] [--lease S] [--wait [--timeout S]]` (§6.3): take or renew the
 * caller's lease. Without --wait, the lease answer. With it, a `409 no_active_slot` and a `503
 * host_unavailable` (host failover §6.4, §6.5: a takeover, or a drain's move) are retried after
 * their Retry-After, and the build is read until it is `active`, saying why it waits (a build read
 * `host_unavailable` with its takeover in words, never a stop); any other refusal fails at once
 * (host_unavailable without --wait in words, gaveUp), as does a build read unavailable because its worker is not installed or
 * failed to start, or whose memory file is the wrong size (CANNOT_START; install_failed is waited on). A wait past --timeout exits 5. Without --timeout the limit is
 * ACTIVATE_TIMEOUT_S, raised once the build is read queued in its host's start line to what the
 * line implies (sizedActivateTimeoutS), saying so; --timeout always wins.
 */
export async function cmdActivate(
  c: SbxCtx,
  id: string,
  opts: { build?: string; leaseSeconds?: number; wait: boolean; timeoutS?: number },
): Promise<number> {
  let timeoutS = opts.timeoutS ?? ACTIVATE_TIMEOUT_S;
  const start = c.rt.now();
  let end = start + timeoutS * 1000;
  const body = {
    ...(opts.build !== undefined ? { build: opts.build } : {}),
    ...(opts.leaseSeconds !== undefined ? { leaseSeconds: opts.leaseSeconds } : {}),
  };
  try {
    let said = '';
    const say = (why: string) => {
      if (why !== said) c.io.err(`${sanitizeRemote(id)}: waiting: ${why}`);
      said = why;
    };
    let lease;
    // The time slept counts even when the clock does not move it (as create's and the mint's).
    let slept = 0;
    for (;;) {
      try {
        lease = await c.api.activateTemplate(id, body);
        break;
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        const lost = hostUnavailableWaits(err);
        if (lost && !opts.wait)
          throw gaveUp(
            err,
            c.rt.now(),
            `template ${sanitizeRemote(id)}'s host`,
            'run it again with --wait to wait for it',
            sanitizeRemote(id),
          );
        if (!(opts.wait && (lost || err.code === 'no_active_slot'))) throw err;
        say(
          lost
            ? sanitizeRemote(hostUnavailableText(err, c.rt.now(), 'its host', id))
            : err.reason === 'memory'
              ? 'no host holding it has the memory for its worker now'
              : err.reason === 'not_held'
                ? 'its host has not listed the new build yet (at its next inventory)'
                : 'no active slot: every host holding it is at its limit with leased builds',
        );
        const left = end - Math.max(start + slept, c.rt.now());
        if (left <= 0)
          return timedOut(c, lost ? `${id}'s host` : `an active slot for ${id}`, timeoutS);
        const waitMs = retryWaitMs(err, left, c.rt.now());
        await c.rt.sleep(waitMs, c.signal);
        slept += waitMs;
        if (c.signal?.aborted) throw err;
      }
    }
    const until = new Date(lease.leaseUntil * 1000).toISOString();
    if (!opts.wait) {
      if (c.json) c.io.out(JSON.stringify(lease) + '\n');
      else
        c.io.out(
          `${sanitizeRemote(lease.templateId)} ${sanitizeRemote(lease.buildId)} leased until ${until}` +
            `${lease.host ? ` on ${sanitizeRemote(lease.host)}` : ''}\n`,
        );
      return SBX_EXIT.ok;
    }
    // No --timeout: the limit is sized from the host's start line (best effort: without the hosts
    // block, the floor stands).
    let host: SbxHost | undefined;
    if (opts.timeoutS === undefined && lease.host !== null) {
      try {
        host = (await c.api.listHosts()).find((h) => h.id === lease.host);
      } catch {
        host = undefined;
      }
    }
    for (;;) {
      let b: SbxBuild | undefined;
      try {
        b = await c.api.getTemplateBuild(id, lease.buildId);
      } catch (err) {
        if (!transient(err)) throw err;
      }
      if (b?.readiness === 'active') {
        if (c.json) c.io.out(JSON.stringify({ ...lease, readiness: b.readiness }) + '\n');
        else
          c.io.out(
            `${sanitizeRemote(id)} ${sanitizeRemote(b.buildId)} active, leased until ${until}\n`,
          );
        return SBX_EXIT.ok;
      }
      if (b && b.status !== 'registered') {
        c.io.err(
          `sbx: ${sanitizeRemote(id)} ${sanitizeRemote(b.buildId)} cannot become active: it is ${sanitizeRemote(b.status)}`,
        );
        return SBX_EXIT.failed;
      }
      if (
        b?.readiness === 'unavailable' &&
        b.readinessReason &&
        CANNOT_START.has(b.readinessReason)
      ) {
        c.io.err(
          `sbx: ${sanitizeRemote(id)} ${sanitizeRemote(b.buildId)} cannot become active: ${UNAVAILABLE[b.readinessReason]}`,
        );
        return SBX_EXIT.failed;
      }
      if (b && opts.timeoutS === undefined) {
        const sized = sizedActivateTimeoutS(b, host);
        if (sized > timeoutS) {
          timeoutS = sized;
          end = start + sized * 1000;
          c.io.err(
            `${sanitizeRemote(id)}: queued at ${b.queuePosition}; waiting up to ${sized} s (sized from the host's start line` +
              `${sized >= ACTIVATE_TIMEOUT_CAP_S ? `, capped at ${ACTIVATE_TIMEOUT_CAP_S} s; pass --timeout for longer` : ''})`,
          );
        }
      }
      if (b) {
        // The takeover or the drain's move, in words (host failover §6.4, §6.5): a wait.
        const lost =
          b.readiness === 'unavailable' && b.readinessReason === 'host_unavailable'
            ? takeover(b)
            : undefined;
        const why = lost
          ? `unavailable: ${sanitizeRemote(takeoverText(lost, c.rt.now(), 'its host'))}`
          : b.readiness === 'unavailable' && b.readinessReason
            ? UNAVAILABLE[b.readinessReason]
            : b.readiness === 'activating' && b.queued
              ? // A system-wide build waiting while room is made has no place in a start line (§7.1).
                b.queuePosition === undefined
                ? 'activating: waiting for room (an idle personal template is being stopped)'
                : `activating: queued at ${b.queuePosition} in its host's start line`
              : undefined;
        say(why ?? WAITING[b.readiness ?? ''] ?? sanitizeRemote(b.readiness ?? 'no readiness'));
      }
      const left = end - c.rt.now();
      if (left <= 0) return timedOut(c, `${id} ${lease.buildId} to be active`, timeoutS);
      await c.rt.sleep(Math.min(POLL_MS, left), c.signal);
      if (c.signal?.aborted) return SBX_EXIT.failed;
    }
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * `templates deactivate ID [--stop-now] [--all]` (§6.3): release the caller's leases on the
 * template; --stop-now skips the host's idle grace (§6.5), so the worker stops at the host's next
 * poll. --all releases everyone's (the template's owner or an admin; anyone else gets 403
 * forbidden). The owner's memory allowance is freed only once the worker stops: a build stays
 * charged while its worker runs on a host, graced or busy (self-serve spec §5.2).
 */
export async function cmdDeactivate(
  c: SbxCtx,
  id: string,
  stopNow = false,
  all = false,
): Promise<number> {
  try {
    const r = await c.api.deactivateTemplate(id, {
      ...(all ? { all: true } : {}),
      ...(stopNow ? { stopNow: true } : {}),
    });
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else
      c.io.out(
        `${sanitizeRemote(r.templateId)}: released ${r.released} lease${r.released === 1 ? '' : 's'}` +
          `${all ? " (everyone's)" : ''}${stopNow ? ', stopped now (no idle grace)' : ''}\n`,
      );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * `templates retire ID [--build B] [--reason T] [--wait [--timeout S]]` (§5.1): retire the template
 * (every build of it) or build B, and print each build retired. With --wait, then read each build
 * until it is `retired`, its worker no longer runs (`capacity` null: the host stopped it, after
 * the wanted state's `stop`) and no host holds it any more (`heldBy` empty: each holding host has
 * removed its worker and snapshot, §6.1 step 7), saying so, once per change, while it waits;
 * `running` null, presence unreadable, is waited out too, never taken as stopped. Only a host agent
 * that holds the build stops and removes its worker (the wanted state lists the builds a host
 * holds), so a build no host holds has nothing to wait for: `heldBy` null (no host agents; or
 * absent, from an older control plane), or empty from the first read (no host holds it, such as an
 * imported template whose worker an operator runs). Then a worker that still runs is said to be not
 * host-managed, to be stopped where it runs. A wait past --timeout (default RETIRE_TIMEOUT_S) exits
 * 5. Nor does a `shared` build (its snapshot or worker serves a build neither retired nor
 * rejected): its worker is kept running for that build and never removed, and that is said at once.
 */
export async function cmdRetire(
  c: SbxCtx,
  id: string,
  opts: { build?: string; reason?: string; wait: boolean; timeoutS?: number },
): Promise<number> {
  const timeoutS = opts.timeoutS ?? RETIRE_TIMEOUT_S;
  try {
    const r = await c.api.retireTemplate(id, {
      ...(opts.build !== undefined ? { build: opts.build } : {}),
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    });
    const builds = r.builds ?? [{ build: r.build ?? opts.build ?? '', record: r.record ?? null }];
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else
      for (const b of builds)
        c.io.out(
          `retired ${sanitizeRemote(r.templateId)} ${sanitizeRemote(b.build)}` +
            `${b.record ? '' : ' (already retired)'}\n`,
        );
    if (!opts.wait) return SBX_EXIT.ok;
    const end = c.rt.now() + timeoutS * 1000;
    for (const { build } of builds) {
      let said = '';
      let wasHeld = false;
      for (;;) {
        let b: SbxBuild | undefined;
        try {
          b = await c.api.getTemplateBuild(r.templateId, build);
        } catch (err) {
          if (!transient(err)) throw err;
        }
        const held = b?.heldBy ?? [];
        if (held.length > 0) wasHeld = true;
        // Its worker also serves a build neither retired nor rejected: kept running for it, never
        // stopped.
        if (b && b.status === 'retired' && b.shared === true) {
          c.io.err(
            `${sanitizeRemote(r.templateId)} ${sanitizeRemote(build)}: retired; its worker also ` +
              'serves a build neither retired nor rejected, so it keeps running for that build',
          );
          break;
        }
        // No host holds it (heldBy null or absent: no host agents; empty from the first read: none
        // holds this build): no host agent will stop or remove its worker, so it is done at once.
        if (b && b.status === 'retired' && (b.heldBy == null || (held.length === 0 && !wasHeld))) {
          c.io.err(
            `${sanitizeRemote(r.templateId)} ${sanitizeRemote(build)}: retired` +
              (b.capacity === null
                ? ', its worker stopped'
                : '; no host agent holds it, so its worker is not host-managed: stop it where it runs'),
          );
          break;
        }
        // Held by a host when the wait began: done once its worker stopped and every host removed it.
        if (b && b.status === 'retired' && b.capacity === null && held.length === 0) {
          c.io.err(
            `${sanitizeRemote(r.templateId)} ${sanitizeRemote(build)}: retired, ` +
              'its worker stopped and removed from every host',
          );
          break;
        }
        if (b) {
          const inUse = b.capacity?.inUse;
          const why =
            b.status !== 'retired'
              ? sanitizeRemote(b.status)
              : b.capacity?.running === null
                ? "retired, its worker's state cannot be read; still waiting"
                : b.capacity === null
                  ? `retired, its worker stopped; still held by ${held.map(sanitizeRemote).join(', ')}`
                  : `retired, its worker still runs${typeof inUse === 'number' ? ` (${inUse} in use)` : ''}`;
          if (why !== said)
            c.io.err(`${sanitizeRemote(r.templateId)} ${sanitizeRemote(build)}: ${why}`);
          said = why;
        }
        const left = end - c.rt.now();
        if (left <= 0)
          return timedOut(
            c,
            `${r.templateId} ${build} to stop its worker and be removed from every host`,
            timeoutS,
          );
        await c.rt.sleep(Math.min(POLL_MS, left), c.signal);
        if (c.signal?.aborted) return SBX_EXIT.failed;
      }
    }
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}

/**
 * `sbx templates promote ID [--demote]` (self-serve spec §6.1; admins): make a template system-wide,
 * or personal again. Prints `<id>: system-wide` or `<id>: personal`, with ` (no change)` when the
 * control plane changed nothing (`record` null); `--json`, the answer.
 */
export async function cmdPromote(c: SbxCtx, id: string, demote: boolean): Promise<number> {
  try {
    const r = demote ? await c.api.demoteTemplate(id) : await c.api.promoteTemplate(id);
    if (c.json) c.io.out(JSON.stringify(r) + '\n');
    else
      c.io.out(
        `${sanitizeRemote(r.templateId)}: ${r.systemWide ? 'system-wide' : 'personal'}${r.record === null ? ' (no change)' : ''}\n`,
      );
    return SBX_EXIT.ok;
  } catch (err) {
    return failed(c, err);
  }
}
