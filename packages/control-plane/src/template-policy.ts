import { createHash } from 'node:crypto';
import { MEMBER_SUBJECT_FORMS, MEMBER_SUBJECT_RE } from './identity.js';

/**
 * Policy at create (template lifecycle spec §8.1): the checks a template create passes before any
 * build is queued, as machine rules instead of an approver. Each rule carries its id from the
 * gating rules (governance/GATING-RULES.md: M for Moca's own, X for the image builder's extensions),
 * so a refusal names the rule and a `check` record lists every rule with its result.
 *
 * These mirror the build tool's spec checks, which run again on the build host: the control plane
 * refuses early, so a refused create costs no host time, and the host still refuses what slips
 * past (a host is never trusted to have been asked only valid builds).
 */

export const POLICY_SCHEMA = 'moca-template-policy/1';

/** The rule ids a profile's `requires` may name: the ones checkCreate acts on. */
export const PROFILE_RULES = ['X1', 'X10', 'X11', 'X12', 'X14', 'X15'] as const;

/** A rule id a profile's `requires` may name. */
export type ProfileRule = (typeof PROFILE_RULES)[number];

/** What a rule a profile can require means, as GET /v1/policy serves it (`rules`, #1131). */
export interface RuleDescription {
  /** One line: what a create on a profile requiring the rule must show. */
  summary: string;
}

/**
 * What each rule in PROFILE_RULES means, in one line (#1131), so a client without the repository
 * can say what a profile's `requires` asks: GET /v1/policy serves it as `rules`, beside the policy
 * (not in it, so the policy's digest is unchanged). The keys are exactly PROFILE_RULES: a rule id
 * added there without a line here fails the typecheck, and test/policy-rules.test.ts fails when a
 * rule checkCreate acts on is missing here, or a rule listed here is one checkCreate never checks.
 * GATING-RULES.md stays the normative text.
 */
export const PROFILE_RULE_DESCRIPTIONS: Readonly<Record<ProfileRule, RuleDescription>> = {
  X1: {
    summary:
      "a gate record for this image, trusted under the profile's rule, whose gate passed in full",
  },
  X10: { summary: "the spec names the image's gate record (source_record_digest)" },
  X11: { summary: 'no network (egress false)' },
  X12: {
    summary: 'the git identity check is skipped only where the gate record shows commits refused',
  },
  X14: {
    summary:
      "spec.probe_status says the probe's expectation was measured in a VM or under emulation",
  },
  X15: { summary: "size exactly the profile's" },
};

/** GET /v1/policy's `rules`: each PROFILE_RULES id, in order, with its description (a copy). */
export function profileRuleDescriptions(): Record<string, RuleDescription> {
  return Object.fromEntries(PROFILE_RULES.map((id) => [id, { ...PROFILE_RULE_DESCRIPTIONS[id] }]));
}

export interface Profile {
  /** Rule ids beyond the base rules (from PROFILE_RULES); the benchmark profile's are the X rules. */
  requires: string[];
  /**
   * Self-attestation: a gate record the policy does not trust still passes X1.trusted when the
   * creating subject submitted it, for that subject's own templates only. The build is then
   * self-attested: shown as such, private, never deployment-visible until an admin adds the
   * record's sha256 to trustedGateRecords. Absent: false.
   */
  selfAttest?: boolean;
  /**
   * On a self-attested record only: whether spec.egress may be true (the KVM host's allowlisted
   * egress, never unrestricted). Absent: false. `benchmark-self` keeps it false (benchmark
   * integrity, X11); `general-self` sets it, for general users whose sandboxes need the host's
   * allowlisted network.
   */
  selfAttestEgress?: boolean;
  /**
   * Whether the gate's test floor must have been checked offline (X1.offline,
   * gateFloorCheckedOffline). Absent: true on any profile that requires X1, so `benchmark` and
   * `benchmark-self` refuse a record whose floor needed the network; `general-self` sets it false.
   */
  requireOfflineGate?: boolean;
  /** The size envelope: a spec outside it is refused (X15 for benchmark). */
  envelope: {
    maxGuestMb: number;
    maxVcpus: number;
    maxWorkspaceMb: number;
    exact?: { guestMb: number; vcpus: number };
  };
}

export interface Policy {
  schema: typeof POLICY_SCHEMA;
  /** Profile name -> its rules. `base` must exist. */
  profiles: Record<string, Profile>;
  defaultProfile: string;
  /**
   * Registry hosts an image may come from (the first path component of `repository@sha256:...`).
   * A reference with no host (`images/moca-microvm@...`) is the build host's default
   * registry, allowed as `<default>`. Hosts compare case-insensitively.
   *
   * The default policy admits `<default>` and the popular public registries (Docker Hub, GHCR,
   * Quay, Microsoft, Google, Kubernetes, AWS Public ECR, Red Hat, IBM and Chainguard), so a
   * subject can build from them without an admin widening the policy first. Narrow one down with
   * `allowedRepositories`, or take it out of `allowedRegistries`.
   */
  allowedRegistries: string[];
  /**
   * Optional, per registry (the key as `registryOf` returns it): the repositories an image may come
   * from there. A registry with no list allows every repository it serves (as before); one with a
   * list allows only those, each an exact repository path (`library/python`) or a prefix ending in
   * `/*` (`library/*`), matched on whole path segments. A registry named here must also be in
   * `allowedRegistries` (Docker Hub, say, opened to named repositories only, not to all of it).
   */
  allowedRepositories?: Record<string, string[]>;
  /**
   * The sha256 of each gate record the benchmark profile trusts (spec §8.3: an admin-loaded
   * copy of the trusted source's records, until a fetch from the trusted source exists).
   */
  trustedGateRecords: string[];
  /** Per-subject quotas (§6.2), the deployment default; admins may set per-subject ones. */
  quota: Quota;
  /**
   * Per-subject overrides of `quota` (§5.2, `PUT /v1/quota/{subject}`), by subject; absent: none. A
   * subject not listed has the default. Kept in the policy, so every change is a `policy` record.
   */
  quotaBySubject?: Record<string, Quota>;
  /**
   * Maintenance (#1066): while true, a new sandbox and a new activation lease are refused `503
   * maintenance` with a Retry-After, so an operator drains to 0 live sandboxes and restarts
   * without a create landing just after the count. Execs, deletes, releases and reads go on, so
   * nothing already running is disturbed. Absent: false. Kept in the policy, so turning it on and
   * off is an admin write with a `policy` record naming who, like every other policy change.
   */
  maintenance?: boolean;
}

/**
 * The quota that applies to a subject (§6.2), each counter its override's, else the default's.
 * An override always holds templates, buildsQueued and active; its owned is optional, so owned is
 * the override's, else the default's, else DEFAULT_OWNED. The answer always holds owned. memoryMib
 * falls back the same way (the override's, else the default's), and is absent when neither sets
 * it: what that means is memoryFor's.
 */
export const quotaFor = (pol: Policy, subject: string): Quota & { owned: number } => {
  const over = pol.quotaBySubject?.[subject];
  const { memoryMib: _m, sandboxes: _s, ...counters } = over ?? pol.quota;
  const memoryMib = over?.memoryMib ?? pol.quota.memoryMib;
  const sandboxes = over?.sandboxes ?? pol.quota.sandboxes;
  return {
    ...counters,
    owned: over?.owned ?? ownedLimit(pol.quota),
    ...(memoryMib !== undefined ? { memoryMib } : {}),
    ...(sandboxes !== undefined ? { sandboxes } : {}),
  };
};

/** A subject's live-sandbox cap in force (#1208), and where it comes from. */
export interface SandboxCap {
  limit: number;
  /**
   * 'subject': its override's `sandboxes`; 'default': the default quota's; 'settings': neither sets
   * one, or the one set is above the deployment's cap, so `SH_SANDBOX_MAX_PER_SUBJECT` holds.
   */
  source: 'subject' | 'default' | 'settings';
}

/**
 * The live-sandbox cap for `subject` (#1208): its override's `sandboxes`, else the default's, else
 * `ceiling` (the deployment's `SH_SANDBOX_MAX_PER_SUBJECT`), and never above `ceiling`. A pure
 * function of the policy and the ceiling, as quotaFor is of the policy.
 */
export function sandboxCapFor(pol: Policy, subject: string, ceiling: number): SandboxCap {
  const own = pol.quotaBySubject?.[subject]?.sandboxes;
  const [v, source] =
    own !== undefined
      ? [own, 'subject' as const]
      : pol.quota.sandboxes !== undefined
        ? [pol.quota.sandboxes, 'default' as const]
        : [ceiling, 'settings' as const];
  return v > ceiling ? { limit: ceiling, source: 'settings' } : { limit: v, source };
}

/**
 * The `sandboxes` values of `next` above `ceiling` that `before` does not already hold (#1208): what
 * a quota or policy write is refused for. One already stored (above a ceiling lowered since) is left
 * alone, so a write that does not touch it is not refused for it; it reads as the ceiling.
 */
export function sandboxCapProblems(next: Policy, before: Policy, ceiling: number): string[] {
  const out: string[] = [];
  const over = (v: number | undefined, was: number | undefined) =>
    v !== undefined && v > ceiling && v !== was;
  if (over(next.quota.sandboxes, before.quota.sandboxes))
    out.push(
      `quota.sandboxes (${next.quota.sandboxes}) must not exceed the deployment's per-user cap (SH_SANDBOX_MAX_PER_SUBJECT, ${ceiling})`,
    );
  for (const [s, q] of Object.entries(next.quotaBySubject ?? {}))
    if (over(q.sandboxes, before.quotaBySubject?.[s]?.sandboxes))
      out.push(
        `quotaBySubject.${s}.sandboxes (${q.sandboxes}) must not exceed the deployment's per-user cap (SH_SANDBOX_MAX_PER_SUBJECT, ${ceiling})`,
      );
  return out;
}

/** A subject's memory allowance in force (§5.1), and where it comes from. */
export interface MemoryAllowance {
  limitMib: number;
  /** 'unset': no memoryMib in the override or the default, read as 0 with auto-install on. */
  source: 'subject' | 'default' | 'unset';
}

/**
 * The allowance in force for `subject` (§5.1): its override's memoryMib, else the default's. With
 * neither, 0 ('unset', not enabled) when auto-install is on (SH_WORKER_TOKENS), and null when it is
 * off: no allowance rule applies, and `active` counts as it always has.
 */
export function memoryFor(
  pol: Policy,
  subject: string,
  autoInstall: boolean,
): MemoryAllowance | null {
  const own = pol.quotaBySubject?.[subject]?.memoryMib;
  if (own !== undefined) return { limitMib: own, source: 'subject' };
  if (pol.quota.memoryMib !== undefined)
    return { limitMib: pol.quota.memoryMib, source: 'default' };
  return autoInstall ? { limitMib: 0, source: 'unset' } : null;
}

/** Where a subject's owned quota comes from: its override, else the deployment default. */
export const ownedSource = (pol: Policy, subject: string): 'subject' | 'default' =>
  pol.quotaBySubject?.[subject]?.owned !== undefined ? 'subject' : 'default';

export interface Quota {
  /** Templates a subject owns with a build registered or on its way there. */
  templates: number;
  /** Builds of a subject's not yet built (queued, building or probing) at once. */
  buildsQueued: number;
  /** Templates a subject holds active at once. */
  active: number;
  /**
   * Template ids a subject owns, in any status (a failed or cancelled-only template too): bounds
   * the catalog documents and provenance streams one subject opens, which `templates` alone does
   * not, since a failed or cancelled-only template holds no `templates` slot. Checked for a new id
   * only. Optional: a default without it gets DEFAULT_OWNED, an override without it the default's.
   */
  owned?: number;
  /**
   * The memory allowance (§5.1), MiB: what the active builds of the templates a subject owns may
   * hold at once, each at costMib, whoever uses them. 0: the subject may not create templates.
   * Optional: an override without it gets the default's; with neither, memoryFor says what holds.
   */
  memoryMib?: number;
  /**
   * Live sandboxes a subject may hold at once (#1208), on the sandbox profile: a per-user cap within
   * the deployment's, `SH_SANDBOX_MAX_PER_SUBJECT`, which stays the most any user may have (a write
   * above it is refused; a stored value above a ceiling lowered since is read as the ceiling).
   * Optional: an override without it gets the default's; with neither, the deployment's cap holds.
   * 0 allows no live sandbox (unset is not 0: it falls to the default, then the setting).
   */
  sandboxes?: number;
}

/** The counters a quota holds; `owned`, `memoryMib` and `sandboxes` are optional. */
export const QUOTA_KEYS = [
  'templates',
  'buildsQueued',
  'active',
  'owned',
  'memoryMib',
  'sandboxes',
] as const;

/** The `owned` quota of a policy that does not set one. */
export const DEFAULT_OWNED = 200;

/** The `owned` quota in force: the policy's, else DEFAULT_OWNED. */
const ownedLimit = (q: Quota): number => q.owned ?? DEFAULT_OWNED;

export const DEFAULT_POLICY: Policy = {
  schema: POLICY_SCHEMA,
  profiles: {
    base: { requires: [], envelope: { maxGuestMb: 16_384, maxVcpus: 8, maxWorkspaceMb: 16_384 } },
    benchmark: {
      requires: ['X1', 'X10', 'X11', 'X12', 'X14', 'X15'],
      envelope: {
        maxGuestMb: 4096,
        maxVcpus: 2,
        maxWorkspaceMb: 8192,
        exact: { guestMb: 4096, vcpus: 2 },
      },
    },
    // Self-attestation: a subject's own gate record, for its own templates; offline (benchmark integrity).
    'benchmark-self': {
      requires: ['X1', 'X10', 'X11', 'X12', 'X14', 'X15'],
      selfAttest: true,
      selfAttestEgress: false,
      envelope: {
        maxGuestMb: 4096,
        maxVcpus: 2,
        maxWorkspaceMb: 8192,
        exact: { guestMb: 4096, vcpus: 2 },
      },
    },
    // Self-attestation: the same without X11, for general users whose sandboxes need the host's
    // allowlisted egress.
    'general-self': {
      requires: ['X1', 'X10', 'X12', 'X14', 'X15'],
      selfAttest: true,
      selfAttestEgress: true,
      requireOfflineGate: false,
      envelope: {
        maxGuestMb: 4096,
        maxVcpus: 2,
        maxWorkspaceMb: 8192,
        exact: { guestMb: 4096, vcpus: 2 },
      },
    },
  },
  defaultProfile: 'base',
  // The build host's own registry (Moca's curated images), and the popular public registries, so
  // self-serve creates need no policy change for them. Admins narrow any of these with
  // allowedRepositories, or remove one here.
  allowedRegistries: [
    '<default>',
    'docker.io',
    'ghcr.io',
    'quay.io',
    'mcr.microsoft.com',
    'gcr.io',
    'registry.k8s.io',
    'public.ecr.aws',
    'registry.access.redhat.com',
    'icr.io',
    'cgr.dev',
  ],
  trustedGateRecords: [],
  quota: { templates: 100, buildsQueued: 10, active: 8, owned: DEFAULT_OWNED },
};

/**
 * The default general-gate record schema (`SH_GATE_RECORD_SCHEMA`): the format an image builder
 * writes for Moca. A deployment that consumes another builder's records sets the setting to that
 * builder's schema string.
 */
export const DEFAULT_GATE_RECORD_SCHEMA = 'moca-gate-record/1';

/**
 * Whether a gate record's test floor was checked offline: a general-gate record (schema
 * `gateRecordSchema`, `SH_GATE_RECORD_SCHEMA`) always carries `gate.floor_checked_offline`, false
 * only from a contract with `network_needed`; fail closed, so absent or false is not offline. Any
 * other schema (the curated family records) predates the field, and their gates ran offline: absent
 * is offline.
 */
function gateFloorCheckedOffline(
  gate: Record<string, unknown>,
  gateRecordSchema: string = DEFAULT_GATE_RECORD_SCHEMA,
): boolean {
  const v = (gate.gate as Record<string, unknown> | undefined)?.floor_checked_offline;
  return gate.schema === gateRecordSchema ? v === true : v !== false;
}

/** The template id rule (M7); refused past 31 characters, never truncated. */
export const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

/**
 * An image reference pinned by digest, in the distribution reference grammar: an optional
 * `host[:port]/` (a first component with a `.` or a `:`, or `localhost`), then lowercase path
 * components `[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*` separated by `/`, then `@sha256:<64 hex>`.
 * No tag: `name:tag@sha256:…` is refused, since the digest alone names the image and the reuse
 * key compares references as sent. Anything else (`Images/x`, `-x`, `a//b`, `../x`, control
 * characters) is refused here, before the build host would refuse it, and a path never starts
 * with `-`, so it is never read as an option by the host's tools.
 */
const DOMAIN_RE =
  /^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*(?::[0-9]+)?$/;
const PATH_COMPONENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** Splits a reference into its first component and the rest when the first is a registry host. */
function splitHost(name: string): [string | undefined, string[]] {
  const parts = name.split('/');
  const first = parts[0] ?? '';
  if (parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost'))
    return [first, parts.slice(1)];
  return [undefined, parts];
}

/** Whether `image` is a well-formed reference pinned by digest (M1); see DOMAIN_RE above. */
function isPinnedImage(image: string): boolean {
  const at = image.indexOf('@');
  if (at < 0 || !DIGEST_RE.test(image.slice(at + 1))) return false;
  const name = image.slice(0, at);
  if (name.length > 255) return false;
  const [host, path] = splitHost(name);
  if (host !== undefined && !DOMAIN_RE.test(host)) return false;
  return path.length > 0 && path.every((c) => PATH_COMPONENT_RE.test(c));
}

export interface CreateInput {
  id: string;
  image: string;
  spec: Record<string, unknown>;
  profile?: string;
  /** The gate record, as the exact bytes the client sent (its sha256 is what is trusted). */
  gateRecordBytes?: Buffer;
  /**
   * The creating subject (self-attestation): on a `selfAttest` profile, a gate record it submits is
   * trusted for its own template. Who submits is the control plane's to know; nothing in the record
   * counts.
   */
  subject?: string;
  /**
   * The other subjects that already self-attested this gate record's sha256 (keyed by subject and
   * sha256): a self-attested record belongs to its first submitter, so another subject's create on
   * it is refused rather than riding on someone else's attestation.
   */
  gateSelfSubmitters?: string[];
}

export interface RuleResult {
  rule: string;
  passed: boolean;
  message?: string;
}

export interface CheckResult {
  profile: string;
  results: RuleResult[];
  passed: boolean;
  /** The first failed rule, for the 422. */
  failed?: RuleResult;
  gateRecordSha256?: string;
  /**
   * How the gate record is trusted: `trusted`, its sha256 is in trustedGateRecords; `self`, not
   * listed (on a `selfAttest` profile, trusted only by its submitter). Absent with no gate record.
   */
  gateTrust?: 'trusted' | 'self';
  /** The gate record's offline facts (gate.floor_checked_offline, gate.floor_met_offline). */
  gateFloor?: { checkedOffline: boolean; metOffline?: boolean };
}

export function policyDigest(p: Policy): string {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(sortKeys(p)))
    .digest('hex')}`;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/**
 * The registry host an image reference names, or `<default>` for one with no host.
 *
 * `<default>` is NOT Docker Hub here: a reference with no host is pulled from the build host's
 * configured registry, so Docker Hub is always written with its host, `docker.io/…`, and
 * `index.docker.io` is read as `docker.io`, so one key covers Docker Hub without ever merging it
 * with the build host's default registry.
 */
export function registryOf(image: string): string {
  const [host] = splitHost(image.split('@')[0] ?? '');
  // A host name is case-insensitive: `GHCR.io` is `ghcr.io`.
  const r = host === undefined ? '<default>' : host.toLowerCase();
  return r === 'index.docker.io' ? 'docker.io' : r;
}

/**
 * sha256 of a registry host, lower-cased: what a build host reports for its `SBX_REGISTRY` in its
 * inventory instead of the name (#1141), so the control plane can recognise its own registry
 * without ever holding it. A hash confirms a name the control plane already has -- the one in the
 * image a user is creating -- and the name itself is not sent: no client or provenance record
 * carries it. It is an unsalted sha256, though, so a reader of host state can test a guessed host
 * against it offline (an ECR host names its cloud account); keying it with a deployment secret is
 * the step that would make even that hold.
 */
export const registryHash = (host: string): string =>
  createHash('sha256').update(host.toLowerCase()).digest('hex');

/**
 * The own-registry host `normalizeOwnRegistry` strips from `image`, as written, when a build host
 * reported that registry's hash (ownRegistryHashes): undefined when the image names no registry
 * the deployment owns. The policy still holds the image to the keys written for that host
 * (checkCreate reads it), so an operator's allowlist entry for the registry's own name is never
 * bypassed by writing the host out.
 */
export function ownRegistryHostOf(
  image: string,
  ownRegistryHashes: ReadonlySet<string>,
): string | undefined {
  const host = registryHostOf(image);
  return host !== '<default>' && ownRegistryHashes.has(registryHash(host)) ? host : undefined;
}

/**
 * The image with the deployment's own registry host removed, when a build host reported that
 * registry's hash (ownRegistryHashes): `ghcr.io/team/x@sha256:...` and `team/x@sha256:...` are the
 * same image on a deployment whose hosts pull from `ghcr.io`, and the policy calls that registry
 * `<default>` -- an image with no host. Only the host-less form can be stored: the agent refuses
 * to send a template record that names its registry (`leak_refused`), so a create admitted with
 * the host would build and then fail at the report (#1141).
 *
 * shortcut: the host is compared as written, so `index.docker.io` and `docker.io` hash apart. A
 * deployment whose `SBX_REGISTRY` is one of those two and whose users write the other gets the old
 * refusal, with the hint; normalise both to `docker.io` here if that ever comes up.
 */
export function normalizeOwnRegistry(
  image: string,
  ownRegistryHashes: ReadonlySet<string>,
): string {
  const host = ownRegistryHostOf(image, ownRegistryHashes);
  return host === undefined ? image : image.slice(host.length + 1);
}

function registryHostOf(image: string): string {
  const first = image.split('/')[0] ?? '';
  return image.includes('/') &&
    (first.includes('.') || first.includes(':') || first === 'localhost')
    ? first
    : '<default>';
}

/**
 * The repository path of an image reference: without its registry host, its digest and any tag.
 * On Docker Hub (`docker.io`) a one-segment name is an official image, `library/<name>`, as Docker
 * reads it. Other paths compare as given.
 */
export function repositoryOf(image: string): string {
  const name = image.split('@')[0] ?? '';
  const host = registryHostOf(image);
  let path = host === '<default>' ? name : name.slice(host.length + 1);
  // A tag is a final `:x` after the last `/` (a port is in the host, already removed).
  const slash = path.lastIndexOf('/');
  const colon = path.lastIndexOf(':');
  if (colon > slash) path = path.slice(0, colon);
  if (registryOf(image) === 'docker.io' && !path.includes('/')) path = `library/${path}`;
  return path;
}

/**
 * Whether `repo` is admitted by one allowlist entry: an exact path, or a `prefix/*` entry that admits
 * any repository with at least one more path segment under `prefix`. Whole segments only, so
 * `library/python` never admits `library/python-evil` or `library/python/x`.
 */
export function repositoryAllowed(repo: string, entry: string): boolean {
  if (entry.endsWith('/*')) {
    const prefix = entry.slice(0, -2);
    return prefix.length > 0 && repo.startsWith(`${prefix}/`) && repo.length > prefix.length + 1;
  }
  return repo === entry;
}

/** A repository path: lowercase segments, each letters and digits separated by `.`, `_` or `-`. */
const REPOSITORY_PATH = '[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*';
const REPOSITORY_RE = new RegExp(`^${REPOSITORY_PATH}$`);
/** An allowlist entry: a repository path, or one ending in `/*` (a prefix). */
const REPOSITORY_ENTRY_RE = new RegExp(`^${REPOSITORY_PATH}(?:\\/\\*)?$`);

const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * Every create-time rule, in order. Returns all results (for the `check` record) and the first
 * failure (for the 422). Never throws on bad input: a malformed field is a failed rule.
 */
export interface CheckOptions {
  /** The general-gate record schema (`SH_GATE_RECORD_SCHEMA`); absent: DEFAULT_GATE_RECORD_SCHEMA. */
  gateRecordSchema?: string;
  /**
   * The deployment's own registry host stripped from the image before this check
   * (ownRegistryHostOf), when one was: the pull still comes from that registry, so the policy
   * keys written for its name keep binding the image (#1141).
   */
  ownRegistryHost?: string;
  /**
   * Every registry the deployment's hosts call their own, by hash (ownRegistryHashes). A bare
   * image is pulled from one of them -- the control plane never holds their names, but a policy
   * key that hashes to a reported hash names one, so its repository list binds the bare spelling
   * too (#1141).
   */
  ownRegistryHashes?: ReadonlySet<string>;
}

export function checkCreate(
  input: CreateInput,
  policy: Policy,
  opts: CheckOptions = {},
): CheckResult {
  const gateSchema = opts.gateRecordSchema ?? DEFAULT_GATE_RECORD_SCHEMA;
  const results: RuleResult[] = [];
  const rule = (id: string, passed: boolean, message: string) =>
    results.push(passed ? { rule: id, passed } : { rule: id, passed, message });
  const s = input.spec ?? {};
  const profileName = input.profile ?? policy.defaultProfile;
  // An own key only: a name like `constructor` or `__proto__` is not a profile.
  const profile = Object.hasOwn(policy.profiles, profileName)
    ? policy.profiles[profileName]
    : undefined;
  rule(
    'profile',
    profile !== undefined,
    `no policy profile '${profileName}' (GET /v1/policy lists them)`,
  );

  // M7: the id and the spec well formed (the build tool's spec checks).
  rule(
    'M7.id',
    TEMPLATE_ID_RE.test(input.id ?? ''),
    `id must match ${TEMPLATE_ID_RE} (refused, never truncated)`,
  );
  const pinned = typeof input.image === 'string' && isPinnedImage(input.image);
  rule(
    'M1',
    pinned,
    'image must be pinned by digest, [host[:port]/]path@sha256:<64 hex> (lowercase path, no tag)',
  );
  const allowed = policy.allowedRegistries.map((r) => r.toLowerCase());
  // The own-registry host stripped from the image, lower-cased for the policy's keys. The pull
  // still comes from that registry, so a policy that allows it by name admits the image, and its
  // repository list still binds it: neither control is lost to the spelling (#1141).
  const ownHost = opts.ownRegistryHost?.toLowerCase();
  // A deployment's own registry is `<default>` here, and its name is a build-host setting the
  // control plane may not know (SBX_REGISTRY, normalizeOwnRegistry), so an image written with that
  // host is refused as a registry nobody allowed. The hint names the one fix a user has, instead
  // of sending them to an admin to allow a registry that would not help (#1141).
  const ownHint =
    allowed.includes('<default>') && pinned && registryOf(input.image) !== '<default>'
      ? ". If this is your deployment's own registry, write the image without its host: " +
        // The host is everything before the first `/`, so the rest is the image a user can retry.
        input.image.slice(input.image.indexOf('/') + 1)
      : '';
  rule(
    'registry',
    pinned &&
      (allowed.includes(registryOf(input.image)) ||
        (ownHost !== undefined && allowed.includes(ownHost))),
    // The registry the user wrote, when the stripped host names it: the refusal names what they
    // sent, not the `<default>` the normalised image reads as.
    `image registry ${pinned ? (ownHost ?? registryOf(input.image)) : '?'} is not allowed (policy allowedRegistries)${ownHint}`,
  );
  if (pinned) {
    const reg = registryOf(input.image);
    // Hosts compare case-insensitively, as in allowedRegistries: every key naming this registry
    // in any case contributes its list, so a key in another case never leaves the registry open.
    // The stripped own-registry host is a second key the pull answers to, and its list binds the
    // image on its own: a restriction written for either spelling is never bypassed by writing
    // the other.
    const listsOf = (r: string) =>
      Object.entries(policy.allowedRepositories ?? {})
        .filter(([k]) => k.toLowerCase() === r)
        .map(([, l]) => l)
        .flat();
    // A bare image is pulled from a build host's own registry, whose name the control plane never
    // holds -- but a policy key that hashes to a reported hash names one, so its list binds the
    // bare spelling too: one image, one verdict, however it is written. Every own registry a
    // policy names binds (a fleet's hosts may own several): the build host is not chosen at
    // create, so the strict reading holds. An image written with a host is bound by that host
    // alone (ownHost): the pull comes from no other registry.
    const ownNamed =
      ownHost === undefined && reg === '<default>' && opts.ownRegistryHashes !== undefined
        ? [
            ...new Set(
              Object.keys(policy.allowedRepositories ?? {})
                .map((k) => k.toLowerCase())
                .filter((k) => opts.ownRegistryHashes!.has(registryHash(k))),
            ),
          ]
        : [];
    const regs = [...new Set([reg, ...(ownHost !== undefined ? [ownHost] : []), ...ownNamed])];
    const lists = regs
      .map((r) => ({ reg: r, list: listsOf(r) }))
      .filter(({ list }) => list.length > 0);
    if (lists.length > 0) {
      const repo = repositoryOf(input.image);
      // The image's path is held to the entries' grammar first: lowercase, no empty, `.` or `..`
      // segment. The matcher and the build host's puller then read one path the same way.
      const wellFormed = REPOSITORY_RE.test(repo);
      // Each spelling's list must admit the repository on its own; the first that does not names
      // its registry in the refusal.
      const failed = lists.find(
        ({ list }) => !(wellFormed && list.some((e) => repositoryAllowed(repo, e))),
      );
      const named = failed?.reg ?? reg;
      rule(
        'registry.repository',
        failed === undefined,
        wellFormed
          ? `image repository ${repo} is not allowed from registry ${named} (policy allowedRepositories)`
          : `image repository ${repo} is malformed (lowercase path segments of letters and digits, separated by '.', '_' or '-'), from registry ${named}, which lists its repositories (policy allowedRepositories)`,
      );
    }
  }
  // The guest size has one key the build tool reads, guest_ram_mb, and an alias, guest_mb. A spec
  // with both is refused (even equal): the policy checks one number and the build uses one, never
  // two that could differ. The stored spec takes guest_ram_mb (normalizeSpec).
  const bothGuest = s.guest_mb !== undefined && s.guest_ram_mb !== undefined;
  const guest = bothGuest ? undefined : (s.guest_ram_mb ?? s.guest_mb);
  rule(
    'M7.guest',
    !bothGuest && int(guest) && guest >= 128,
    bothGuest
      ? 'spec takes guest_ram_mb or its alias guest_mb, not both'
      : 'spec.guest_ram_mb (or guest_mb) must be a whole number of MiB, at least 128',
  );
  rule('M7.vcpus', int(s.vcpus) && s.vcpus >= 1 && s.vcpus <= 32, 'spec.vcpus must be 1-32');
  rule(
    'M7.workspace',
    s.workspace_mb === undefined || (int(s.workspace_mb) && s.workspace_mb >= 256),
    'spec.workspace_mb must be a whole number of MiB, at least 256',
  );
  rule(
    'M7.home',
    s.guest_home === undefined ||
      (typeof s.guest_home === 'string' && /^\/tmp(\/[A-Za-z0-9._-]+)+$/.test(s.guest_home)),
    'spec.guest_home must be a path under /tmp',
  );
  rule('M7.egress', typeof s.egress === 'boolean', 'spec.egress must be true or false');
  rule('M7.seed', typeof s.seed === 'string', 'spec.seed must be a string ("" for none)');
  const probe = s.probe as Record<string, unknown> | undefined;
  rule(
    'M7.probe',
    !!probe &&
      typeof probe.cmd === 'string' &&
      probe.cmd.length > 0 &&
      int(probe.expect_rc) &&
      probe.expect_rc >= 0 &&
      probe.expect_rc <= 255 &&
      int(probe.timeout_s) &&
      probe.timeout_s >= 1 &&
      probe.timeout_s <= 86_400 &&
      (probe.expect === undefined ||
        (Array.isArray(probe.expect) &&
          probe.expect.every((e) => typeof e === 'string' && e.length > 0))),
    'spec.probe must be {cmd (non-empty), timeout_s (1-86400), expect_rc (0-255), expect: [regexes]}',
  );
  rule(
    'M7.tools',
    Array.isArray(s.tools) &&
      s.tools.every((t) => typeof t === 'string') &&
      new Set(s.tools).size === s.tools.length,
    'spec.tools must be a list of distinct strings',
  );
  rule(
    'M7.description',
    typeof s.description === 'string' && s.description.length > 0,
    'spec.description must be a non-empty string',
  );
  for (const k of ['skip_git_identity_check', 'guest_home_gitconfig'] as const) {
    rule(
      `M7.${k}`,
      s[k] === undefined || typeof s[k] === 'boolean',
      `spec.${k} must be true or false`,
    );
  }
  // M7.spec_id, M7.spec_image: a spec that names the template's id or image names the create's own.
  // The build takes both from the create (the create's always win), so a different copy in the
  // spec would be silently ignored: refused instead. The same copy is fine: a gate record's
  // template block, sent as the spec unchanged, carries both.
  for (const k of ['id', 'image'] as const) {
    rule(
      `M7.spec_${k}`,
      s[k] === undefined || s[k] === input[k],
      `spec.${k} must be the create's \`${k}\` when present (the build uses the create's)`,
    );
  }
  // M8: a root identity is never copied into an image that refuses commits.
  rule(
    'M8',
    !(
      s.guest_home_gitconfig === true &&
      (s.guest_home === undefined || s.skip_git_identity_check === true)
    ),
    'guest_home_gitconfig needs guest_home, and is refused with skip_git_identity_check',
  );
  rule(
    'M9',
    s.probe_status !== 'unmeasured' && s.probe_status !== 'none',
    `probe_status '${String(s.probe_status)}': its expected result is unmeasured; measure it first`,
  );

  if (profile) {
    const env = profile.envelope;
    rule(
      'envelope',
      int(guest) &&
        guest <= env.maxGuestMb &&
        int(s.vcpus) &&
        s.vcpus <= env.maxVcpus &&
        (s.workspace_mb === undefined ||
          (int(s.workspace_mb) && s.workspace_mb <= env.maxWorkspaceMb)),
      `spec is outside the ${profileName} profile's envelope (guest <= ${env.maxGuestMb} MiB, vcpus <= ${env.maxVcpus}, workspace <= ${env.maxWorkspaceMb} MiB)`,
    );
  }

  // The gate record, when given or required.
  let gate: Record<string, any> | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any
  let gateSha: string | undefined;
  if (input.gateRecordBytes) {
    gateSha = `sha256:${createHash('sha256').update(input.gateRecordBytes).digest('hex')}`;
    try {
      const g = JSON.parse(input.gateRecordBytes.toString('utf8'));
      gate = g && typeof g === 'object' && !Array.isArray(g) ? g : null;
    } catch {
      gate = null;
    }
    rule('gate.json', gate !== null, 'gateRecord is not a JSON object');
  }
  const digest = pinned ? input.image.slice(input.image.indexOf('@') + 1) : '';
  // X10 applies whenever the spec names a gate record, whatever the profile, and so does X1's
  // check of that record (it passed, and is for this image): the build tool's --gate-record
  // refuses both, so the control plane refuses them first. A gate record sent at all is checked
  // the same way, since it is stored with the template's records.
  const named = s.source_record_digest !== undefined;
  if (named) {
    rule(
      'X10',
      s.source_record_digest === digest,
      `spec.source_record_digest is not the image's digest (X10)`,
    );
    rule(
      'X10.record',
      gate !== null,
      'the spec names a gate record (source_record_digest): send it as gateRecord (X10)',
    );
  }
  const req = new Set(profile?.requires ?? []);
  // Self-attestation: a record the policy does not trust, accepted only because its submitter is
  // the one creating.
  const selfAttest = profile?.selfAttest === true;
  const trusted = gateSha !== undefined && policy.trustedGateRecords.includes(gateSha);
  const selfAttested = selfAttest && gateSha !== undefined && !trusted;
  const checkGate = req.has('X1') || named || input.gateRecordBytes !== undefined;
  if (checkGate) {
    rule(
      'X1',
      gate !== null && gate.gate?.passed === true,
      req.has('X1')
        ? `the ${profileName} profile needs a gate record whose gate passed (X1)`
        : 'the gate record did not pass its gate (X1)',
    );
  }
  if (req.has('X1')) {
    rule(
      'X1.trusted',
      trusted || (selfAttested && !!input.subject),
      selfAttest
        ? 'a self-attested profile needs the gate record sent with the create, by the subject who owns the template'
        : 'the gate record is not one the policy trusts (spec §8.3: its sha256 must be listed in trustedGateRecords)',
    );
  }
  if (checkGate) {
    rule(
      'X1.image',
      gate !== null && gate.image?.digest === digest,
      'the gate record is for another image',
    );
    if (profile?.requireOfflineGate !== false)
      rule(
        'X1.offline',
        gate === null || gateFloorCheckedOffline(gate, gateSchema),
        `the ${profileName} profile needs the gate's floor checked offline (the record's run needed the network)`,
      );
  }
  if (req.has('X10') && s.source_record_digest === undefined) {
    rule('X10', false, 'the benchmark profile needs spec.source_record_digest (X10)');
  }
  if (req.has('X11'))
    rule(
      'X11',
      s.egress === false,
      'a benchmark template has no network: spec.egress must be false (X11)',
    );
  if (selfAttested) {
    const others = (input.gateSelfSubmitters ?? []).filter((x) => x !== input.subject);
    rule(
      'X1.self.scope',
      others.length === 0,
      'this gate record is self-attested by another subject; a self-attested record counts only for its submitter',
    );
    // A self-run gate is reviewed by no one but its submitter: commits refused always (X12 strict),
    // and egress only where the profile allows it (the host's allowlist, never the template's).
    rule(
      'X12.self',
      gate !== null &&
        gate.observed?.testbed?.agent_can_commit === 'no' &&
        gate.observed?.guest?.git_identity === 'none',
      'a self-attested gate record must show commits refused (agent_can_commit no, git_identity none), whatever the spec (X12)',
    );
    rule(
      'X1.self.egress',
      profile?.selfAttestEgress === true || s.egress === false,
      `the ${profileName} profile allows no egress for a self-attested template: spec.egress must be false`,
    );
  }
  // X12, whatever the profile: a skip of the git identity check is backed by a gate record
  // showing commits refused, or refused. The build host checks the skip only when given a gate
  // record, so an unbacked skip would be checked by neither side.
  if (s.skip_git_identity_check === true) {
    rule(
      'X12',
      gate !== null &&
        gate.observed?.testbed?.agent_can_commit === 'no' &&
        gate.observed?.guest?.git_identity === 'none',
      gate === null
        ? 'skip_git_identity_check needs a gate record showing commits refused (X5) (X12)'
        : 'skip_git_identity_check, but the gate record does not show commits refused (X5: agent_can_commit no, git_identity none, both measured) (X12)',
    );
  }
  if (req.has('X14')) {
    rule(
      'X14',
      s.probe_status === 'vm' || s.probe_status === 'emulation',
      "spec.probe_status must be 'vm' or 'emulation' (X14)",
    );
  }
  if (req.has('X15')) {
    // X15 is the profile's exact size. A profile that requires it and pins none (a stored policy
    // from before PUT /v1/policy refused one, #1081) fails X15 rather than skipping it, so no
    // create on it passes a rule it was never checked against.
    const e = profile?.envelope.exact;
    if (e)
      rule(
        'X15',
        guest === e.guestMb && s.vcpus === e.vcpus,
        `a benchmark template is ${e.guestMb} MiB, ${e.vcpus} vCPUs (X15)`,
      );
    else
      rule(
        'X15',
        false,
        `the ${profileName} profile requires X15 but sets no envelope.exact (X15)`,
      );
  }
  const failed = results.find((r) => !r.passed);
  return {
    profile: profileName,
    results,
    passed: failed === undefined,
    ...(failed ? { failed } : {}),
    ...(gateSha ? { gateRecordSha256: gateSha, gateTrust: trusted ? 'trusted' : 'self' } : {}),
    ...(gate !== null
      ? {
          gateFloor: {
            checkedOffline: gateFloorCheckedOffline(gate, gateSchema),
            ...(typeof gate.gate?.floor_met_offline === 'boolean'
              ? { metOffline: gate.gate.floor_met_offline as boolean }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * The spec as the build tool reads it: the guest size under guest_ram_mb, the one key the build
 * reads, when the client sent the alias guest_mb. Applied after checkCreate passed (which refuses
 * a spec with both), and before the spec is stored, recorded or compared for reuse.
 */
export function normalizeSpec(spec: Record<string, unknown>): Record<string, unknown> {
  if (spec.guest_mb === undefined || spec.guest_ram_mb !== undefined) return spec;
  const { guest_mb, ...rest } = spec;
  return { ...rest, guest_ram_mb: guest_mb };
}

/** Validates a policy document an admin PUTs; returns the problems (empty = valid). */
export function policyProblems(p: unknown): string[] {
  const out: string[] = [];
  const o = p as Partial<Policy>;
  if (!o || typeof o !== 'object') return ['policy must be an object'];
  if (o.schema !== POLICY_SCHEMA) out.push(`schema must be ${POLICY_SCHEMA}`);
  if (!o.profiles || typeof o.profiles !== 'object' || !o.profiles.base)
    out.push('profiles must include base');
  else {
    for (const [n, pr] of Object.entries(o.profiles)) {
      if (!/^[a-z][a-z0-9-]{0,30}$/.test(n))
        out.push(`profile name ${n} must match ^[a-z][a-z0-9-]{0,30}$`);
      const e = pr?.envelope;
      if (
        !Array.isArray(pr?.requires) ||
        !pr.requires.every((r) => (PROFILE_RULES as readonly unknown[]).includes(r))
      )
        out.push(`${n}.requires must be a list of rule ids from ${PROFILE_RULES.join(', ')}`);
      if (!e || ![e.maxGuestMb, e.maxVcpus, e.maxWorkspaceMb].every((x) => int(x) && x > 0))
        out.push(`${n}.envelope must hold positive maxGuestMb, maxVcpus, maxWorkspaceMb`);
      else if (
        e.exact !== undefined &&
        (!e.exact ||
          typeof e.exact !== 'object' ||
          ![e.exact.guestMb, e.exact.vcpus].every((x) => int(x) && x > 0))
      )
        out.push(`${n}.envelope.exact must hold positive whole numbers guestMb, vcpus`);
      for (const f of ['selfAttest', 'selfAttestEgress', 'requireOfflineGate'] as const)
        if (pr?.[f] !== undefined && typeof pr[f] !== 'boolean')
          out.push(`${n}.${f} must be true or false`);
      if (pr?.selfAttestEgress === true && pr.selfAttest !== true)
        out.push(`${n}.selfAttestEgress needs selfAttest`);
      if (pr?.selfAttest === true && !pr.requires?.includes?.('X1'))
        out.push(`${n}.selfAttest needs X1 in requires (a gate record to attest)`);
    }
  }
  if (typeof o.defaultProfile !== 'string' || !o.profiles?.[o.defaultProfile])
    out.push('defaultProfile must name a profile');
  if (
    !Array.isArray(o.allowedRegistries) ||
    !o.allowedRegistries.every((r) => typeof r === 'string' && r.length > 0)
  )
    out.push('allowedRegistries must be a list of hosts');
  const repos = (o as { allowedRepositories?: unknown }).allowedRepositories;
  if (repos !== undefined) {
    if (!repos || typeof repos !== 'object' || Array.isArray(repos))
      out.push('allowedRepositories must map a registry to a list of repositories');
    else
      for (const [reg, list] of Object.entries(repos as Record<string, unknown>)) {
        if (
          !Array.isArray(o.allowedRegistries) ||
          !o.allowedRegistries.some(
            (r) => typeof r === 'string' && r.toLowerCase() === reg.toLowerCase(),
          )
        )
          out.push(`allowedRepositories.${reg}: the registry must also be in allowedRegistries`);
        if (
          !Array.isArray(list) ||
          list.length === 0 ||
          !list.every((e) => typeof e === 'string' && REPOSITORY_ENTRY_RE.test(e))
        )
          out.push(
            `allowedRepositories.${reg} must be a non-empty list of repository paths (a/b, or a/* for a prefix)`,
          );
      }
  }
  if (
    !Array.isArray(o.trustedGateRecords) ||
    !o.trustedGateRecords.every((r) => typeof r === 'string' && /^sha256:[0-9a-f]{64}$/.test(r))
  )
    out.push('trustedGateRecords must be sha256 digests');
  const q = o.quota;
  const quotaOk = (x: unknown): boolean => {
    const v = x as Partial<Quota> | undefined;
    return (
      !!v && [v.templates, v.buildsQueued, v.active].every((n) => int(n) && (n as number) >= 0)
    );
  };
  if (!quotaOk(q)) out.push('quota must hold whole numbers templates, buildsQueued, active');
  else if (q?.owned !== undefined && !(int(q.owned) && q.owned >= 0))
    out.push('quota.owned, when set, must be a whole number');
  if (q && q.memoryMib !== undefined && !(int(q.memoryMib) && q.memoryMib >= 0))
    out.push('quota.memoryMib, when set, must be a whole number');
  if (q && q.sandboxes !== undefined && !(int(q.sandboxes) && q.sandboxes >= 0))
    out.push('quota.sandboxes, when set, must be a whole number');
  const by = (o as { quotaBySubject?: unknown }).quotaBySubject;
  if (by !== undefined) {
    if (typeof by !== 'object' || by === null || Array.isArray(by))
      out.push('quotaBySubject must map subjects to quotas');
    else
      for (const [s, v] of Object.entries(by as Record<string, unknown>)) {
        // A test user's override (test:<n>, canonical) is a valid shape whatever SH_TEST_USERS says
        // now: PUT /v1/quota writes one only for a test user the deployment mints (#1170), and one
        // left after test users are turned off names a subject no login mints, so it is inert,
        // rather than a policy.json the control plane refuses to read.
        if (!MEMBER_SUBJECT_RE.test(s) && !/^test:[1-9][0-9]*$/.test(s))
          out.push(`quotaBySubject: ${s} is not a subject (${MEMBER_SUBJECT_FORMS}, or test:<n>)`);
        // An override holds the counters alone (#748), owned, memoryMib and sandboxes optional:
        // nothing else is kept in the policy.
        const ov = v as Partial<Quota> | undefined;
        if (
          !quotaOk(v) ||
          (ov?.owned !== undefined && !(int(ov.owned) && ov.owned >= 0)) ||
          (ov?.memoryMib !== undefined && !(int(ov.memoryMib) && ov.memoryMib >= 0)) ||
          (ov?.sandboxes !== undefined && !(int(ov.sandboxes) && ov.sandboxes >= 0)) ||
          Object.keys(v as object).some((k) => !(QUOTA_KEYS as readonly string[]).includes(k))
        )
          out.push(
            `quotaBySubject.${s} must hold whole numbers templates, buildsQueued, active, optionally owned, memoryMib, sandboxes, and nothing else`,
          );
      }
  }
  const maint = (o as { maintenance?: unknown }).maintenance;
  if (maint !== undefined && typeof maint !== 'boolean')
    out.push('maintenance must be true or false');
  return out;
}

/**
 * Validates a policy an admin writes with PUT /v1/policy: policyProblems, then
 * - a profile that requires X15 must set `envelope.exact` (#1081), since X15 is that exact size and
 *   fails every create without it;
 * - a profile's `envelope.exact` fits within its maximums (`exact.guestMb <= maxGuestMb`,
 *   `exact.vcpus <= maxVcpus`), since an exact size above a maximum gives a profile that admits no
 *   spec when it requires X15 (#1206).
 * Checked on that write only, not in policyProblems: the store checks every read and every quota
 * write with policyProblems, and a policy stored before these checks that has such a profile must
 * stay readable (its creates are refused instead).
 */
export function policyWriteProblems(p: unknown): string[] {
  const out = policyProblems(p);
  if (out.length) return out;
  for (const [n, pr] of Object.entries((p as Policy).profiles))
    if (pr.requires.includes('X15') && pr.envelope.exact === undefined)
      out.push(`${n}.requires X15 needs envelope.exact, the size X15 checks (X15)`);
  for (const [n, pr] of Object.entries((p as Policy).profiles)) {
    const e = pr.envelope;
    if (e.exact === undefined) continue;
    if (e.exact.guestMb > e.maxGuestMb)
      out.push(
        `${n}.envelope.exact.guestMb (${e.exact.guestMb}) must not exceed ${n}.envelope.maxGuestMb (${e.maxGuestMb})`,
      );
    if (e.exact.vcpus > e.maxVcpus)
      out.push(
        `${n}.envelope.exact.vcpus (${e.exact.vcpus}) must not exceed ${n}.envelope.maxVcpus (${e.maxVcpus})`,
      );
  }
  return out;
}

/**
 * The deployment's policy, kept beside the catalog (<SH_PROVENANCE_DIR>/policy.json) and recorded:
 * every change is a `policy` record in the provenance store, whose digest every `check` cites.
 * Until an admin sets one, DEFAULT_POLICY applies, and the first read records it, so a `check`
 * always cites a policy record that exists.
 */
export interface PolicyStore {
  current(): Promise<{ policy: Policy; record: string }>;
  /**
   * Store a new policy, and record it. `extra` is added to the `policy` record's body beside the
   * policy (self-attestation: the builds a trust removal narrows), never into the policy itself.
   */
  set(
    policy: Policy,
    subject: string,
    extra?: Record<string, unknown>,
  ): Promise<{ policy: Policy; record: string }>;
  /**
   * Read the policy, change it and store the change as one step: no other set or update runs
   * between the read and the write, so a change made meanwhile is never lost. `mutate` gets the
   * current policy and its record and returns the new policy, or throws to write nothing.
   */
  update(
    mutate: (cur: Policy, record: string) => Policy,
    subject: string,
  ): Promise<{ policy: Policy; record: string }>;
}
