import { CpError } from './errors.js';
import type { CpConfig } from './handlers.js';
import type { RouteProfile } from './routes.js';
import { SUBJECT_RE, namesEnrolledTestUser } from './identity.js';
import { DEFAULT_SANDBOX_ISSUER } from './sandbox-token.js';
import { SANDBOX_MODE_NAMES, isSandboxModeName, type SandboxModeName } from './sandbox-store.js';
import { egressConfigFromEnv, type EgressConfig } from './egress-config.js';

/**
 * The sandbox profile's settings (SBX0 spec §4, §5). Every refusal happens at BOOT and names the
 * variable, never its value: a sandbox control plane that boots without an allow list would admit
 * every GitHub account, and one with a malformed template would 400 every create from a pod that
 * looks Ready.
 */
export interface SandboxTemplate {
  id: string;
  /** The worker sandbox_id serving it: one microvm-worker per template (spec §2). */
  worker: string;
  description: string;
  tools: string[];
  /**
   * A bash command that fills a new workspace (session-templates spec §5). Optional, and read only
   * by the harness profile, whose harness runs it once per workspace; SBX0 clients run it themselves.
   */
  seed?: string;
  /**
   * A declared template whose worker was migrated to a store build and retired (host failover
   * plan 5, Task 12; D9 step 7): kept in the list, so the template catalog's "differs" check
   * counts it and its worker stays a declared one (never given a worker token), but its worker has
   * no static relay token and no egress host. Only with the template store (SH_PROVENANCE_DIR):
   * without it the env list is the catalog, and a retired entry would be served.
   */
  retired?: true;
}

export interface SandboxConfig {
  templates: SandboxTemplate[];
  /** `SH_ALLOWED_SUBJECTS`: who may log in and use the profile, besides admins (spec §4.2). */
  allowedSubjects: string[];
  /**
   * `SH_SANDBOX_TEST_USERS_ENROLLED`: enrol `test:1..SH_TEST_USERS` for the sandbox routes without
   * naming each one on the allow list (ADR-0045 range-checks test users rather than pre-minting
   * them, and a thousand entries in SH_ALLOWED_SUBJECTS would undo that). A dev-stack switch: it
   * hands every test user real sandboxes, so it is opt-in and `main.ts` refuses it without
   * SH_TEST_USERS.
   */
  testUsersEnrolled: boolean;
  /**
   * `SH_SANDBOX_LIFETIME_SECONDS`: the default idle lifetime: a sandbox expires this long after its
   * last activity mint.
   */
  lifetimeS: number;
  /**
   * `SH_SANDBOX_MAX_LIFETIME_SECONDS`: the most an owner may set as a sandbox's idle lifetime.
   * Unset means `lifetimeS`: nothing longer than the default is offered.
   */
  maxLifetimeS: number;
  /**
   * True iff `SH_SANDBOX_MAX_LIFETIME_SECONDS` is set (non-empty): activity mints slide the
   * deadline. Unset keeps the absolute lifetime of SBX0 as first built (no extension), because only
   * a configured maximum says the workers' SH_WORKSPACE_IDLE follows it (idle-lifetime spec §6.1,
   * §6.3).
   */
  slideOnActivity: boolean;
  /** `SH_SANDBOX_RETENTION_SECONDS`: a terminated record is kept this long. */
  retentionS: number;
  /** `SH_SANDBOX_TOKEN_TTL_SECONDS`: the sandbox token's lifetime (spec §4.3). */
  tokenTtlS: number;
  /** `SH_SANDBOX_MAX_PER_SUBJECT`: live sandboxes one subject may hold. */
  maxPerSubject: number;
  /** `SH_SANDBOX_MAX_TOTAL`: live sandboxes the deployment may hold. */
  maxTotal: number;
  /** `SH_SANDBOX_MAX_CONCURRENT_CREATES`: max in-flight POST /v1/sandboxes per replica. */
  maxConcurrentCreates: number;
  /** `SH_SANDBOX_TOKEN_ISSUER`: the sandbox token's `iss`. */
  issuer: string;
  /** `SH_SANDBOX_EXEC_ENDPOINT`: host:port of the exec Route clients send Exec to. */
  execEndpoint: string;
  /** `SH_SANDBOX_EXEC_CA`: PEM, when the exec certificate is self-issued. */
  execCa?: string;
  /** `SH_JANITOR_TOKEN` (a credential), at least 32 characters; absent refuses the janitor's route. */
  janitorToken?: string;
  /** `SH_SANDBOX_MODES_ALLOWED`: the modes a user may pick (lease-mode spec §8.1). */
  modesAllowed: ReadonlySet<SandboxModeName>;
  /** `SH_SANDBOX_IDLE_CEILING_S`: the most an owner's idleTimeoutS may be. */
  idleCeilingS: number;
  /** `SH_SANDBOX_CACHE_DROP_CEILING_S`: the most an owner's cacheDropS may be. */
  cacheDropCeilingS: number;
  /** `SH_EGRESS_HOSTS` + `SH_CREDENTIAL_KEK`: user-scoped egress credentials (SBX0.2b); absent = off. */
  egress?: EgressConfig;
  /**
   * `SH_GATE_RECORD_SCHEMA`: the schema of the general-gate records this deployment reads (the
   * records that must carry `gate.floor_checked_offline`); absent: DEFAULT_GATE_RECORD_SCHEMA.
   */
  gateRecordSchema?: string;
}

/** A schema string: path segments of letters, digits, `.`, `_`, `-`, joined by `/`. */
const SCHEMA_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
/** The relay looks a worker up by this name (sandbox-relay main.ts SANDBOX_ID_RE). */
const WORKER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENDPOINT_RE = /^[A-Za-z0-9.-]+:[0-9]{1,5}$/;

/**
 * `SH_ROUTE_PROFILE`: exactly `harness`, `sandbox` or `combined`; absent or empty means `harness`.
 * A near-miss (`Sandbox`, ` sandbox`) refuses to boot rather than mounting nothing, `/healthz`
 * included. The value is not echoed, as no boot refusal here echoes one.
 */
export function routeProfileFromEnv(env: NodeJS.ProcessEnv): RouteProfile {
  const v = env.SH_ROUTE_PROFILE || 'harness';
  if (v !== 'harness' && v !== 'sandbox' && v !== 'combined') {
    throw new Error(`SH_ROUTE_PROFILE must be exactly 'harness', 'sandbox' or 'combined'`);
  }
  return v;
}

/**
 * The longest sandbox token (SBX0 §3.6): a delete or a de-enrollment takes effect within one token
 * lifetime, so this bounds how late that can be. setup.sh's SBX_TOKEN_TTL_MINUTES stops at 60 too.
 */
const MAX_SANDBOX_TOKEN_TTL_S = 3600;

/** The shortest lease idle timeout an owner may set (`idleTimeoutS`); 0 means the worker's default. */
export const MIN_IDLE_TIMEOUT_S = 30;

/**
 * The bounds of an owner's lease page-cache drop delay (`cacheDropS`); 0 means the worker's
 * SH_LEASE_CACHE_DROP_S. The floor limits how often a drop syncs the guest's disk; the worker
 * refuses a ceiling above a day.
 */
export const MIN_CACHE_DROP_S = 30;
const MAX_CACHE_DROP_CEILING_S = 86_400;

/** The shortest idle lifetime a sandbox may have (and the floor for both lifetime settings). */
export const MIN_SANDBOX_LIFETIME_S = 3600;

function positive(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`${name} must be a positive integer`);
  return Number(v);
}

/**
 * `SH_SANDBOX_MODES_ALLOWED`: a comma list of mode names; absent or empty means
 * `per-exec,lease,lease+processes`. Level 1 is allowed since live smoke step 8 and the security
 * review's §6 sign-off; level 2 since §7 (lease-mode spec §8.1, #844). Owners still opt in: a
 * create that names no mode gets `per-exec`; `per-exec` alone turns lease mode off. An unknown
 * name, or a list of none, refuses boot.
 */
function modesAllowedFromEnv(env: NodeJS.ProcessEnv): ReadonlySet<SandboxModeName> {
  const names = (env.SH_SANDBOX_MODES_ALLOWED || 'per-exec,lease,lease+processes')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (names.length === 0 || !names.every(isSandboxModeName)) {
    throw new Error(
      `SH_SANDBOX_MODES_ALLOWED must be a comma list of ${SANDBOX_MODE_NAMES.join(', ')}`,
    );
  }
  return new Set(names);
}

export function parseTemplates(
  raw: string | undefined,
  opts: { store?: boolean } = {},
): SandboxTemplate[] {
  if (!raw) {
    throw new Error(
      'SH_SANDBOX_TEMPLATES is required: a JSON list of {id, worker, description, tools}',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SH_SANDBOX_TEMPLATES is not valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('SH_SANDBOX_TEMPLATES must list at least one template');
  }
  const seen = new Set<string>();
  return parsed.map((t: unknown, i) => {
    const where = `SH_SANDBOX_TEMPLATES[${i}]`;
    const o = (typeof t === 'object' && t !== null ? t : {}) as Record<string, unknown>;
    if (typeof o.id !== 'string' || !TEMPLATE_ID_RE.test(o.id)) {
      throw new Error(`${where}: id must match ${TEMPLATE_ID_RE}`);
    }
    if (typeof o.worker !== 'string' || !WORKER_RE.test(o.worker) || o.worker === 'DIR') {
      throw new Error(`${where}: worker must match ${WORKER_RE} and not be DIR`);
    }
    if (typeof o.description !== 'string') {
      throw new Error(`${where}: description must be a string`);
    }
    if (!Array.isArray(o.tools) || !o.tools.every((x) => typeof x === 'string')) {
      throw new Error(`${where}: tools must be a list of strings`);
    }
    if (new Set(o.tools).size !== o.tools.length) {
      throw new Error(`${where}: tools must not list a tool twice`);
    }
    if (o.seed !== undefined && typeof o.seed !== 'string') {
      throw new Error(`${where}: seed must be a string`);
    }
    if (o.retired !== undefined && typeof o.retired !== 'boolean') {
      throw new Error(`${where}: retired must be true or false`);
    }
    if (o.retired === true && opts.store !== true) {
      throw new Error(
        `${where}: retired needs the template store (SH_PROVENANCE_DIR): without it this list is the catalog`,
      );
    }
    if (seen.has(o.id)) throw new Error(`${where}: template id '${o.id}' is listed twice`);
    seen.add(o.id);
    return {
      id: o.id,
      worker: o.worker,
      description: o.description,
      tools: o.tools as string[],
      ...(typeof o.seed === 'string' && o.seed.trim() !== '' ? { seed: o.seed } : {}),
      ...(o.retired === true ? { retired: true as const } : {}),
    };
  });
}

/**
 * The harness profile's session templates (session-templates spec §3.3): `SH_SANDBOX_TEMPLATES`,
 * the same list the sandbox profile reads, or null when it is unset or blank (no templates, and
 * nothing about sessions changes). Malformed refuses to boot, as on the sandbox profile.
 */
export function sessionTemplatesFromEnv(env: NodeJS.ProcessEnv): SandboxTemplate[] | null {
  const raw = env.SH_SANDBOX_TEMPLATES?.trim();
  return raw ? parseTemplates(raw, { store: !!env.SH_PROVENANCE_DIR }) : null;
}

export function sandboxConfigFromEnv(
  env: NodeJS.ProcessEnv,
  opts: { kekIsShared?: boolean; templateHosts?: string[] } = {},
): SandboxConfig {
  const allowedSubjects = (env.SH_ALLOWED_SUBJECTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (allowedSubjects.length === 0) {
    throw new Error(
      'SH_ALLOWED_SUBJECTS is required on the sandbox profile: the enrolled subjects',
    );
  }
  if (!allowedSubjects.every((s) => SUBJECT_RE.test(s))) {
    throw new Error(`SH_ALLOWED_SUBJECTS: every entry must match ${SUBJECT_RE}`);
  }
  const execEndpoint = env.SH_SANDBOX_EXEC_ENDPOINT ?? '';
  const port = Number(execEndpoint.slice(execEndpoint.lastIndexOf(':') + 1));
  if (!ENDPOINT_RE.test(execEndpoint) || port < 1 || port > 65_535) {
    throw new Error(
      'SH_SANDBOX_EXEC_ENDPOINT must be host:port with a port of 1-65535 (the exec Route, e.g. <host>:443)',
    );
  }
  const execCa = env.SH_SANDBOX_EXEC_CA || undefined;
  if (execCa !== undefined && !execCa.includes('-----BEGIN CERTIFICATE-----')) {
    throw new Error('SH_SANDBOX_EXEC_CA must be a PEM certificate (-----BEGIN CERTIFICATE-----)');
  }
  const janitorToken = env.SH_JANITOR_TOKEN || undefined;
  if (janitorToken !== undefined && janitorToken.length < 32) {
    throw new Error('SH_JANITOR_TOKEN must be at least 32 characters');
  }
  const tokenTtlS = positive(env, 'SH_SANDBOX_TOKEN_TTL_SECONDS', 900);
  if (tokenTtlS > MAX_SANDBOX_TOKEN_TTL_S) {
    throw new Error(
      `SH_SANDBOX_TOKEN_TTL_SECONDS must be at most ${MAX_SANDBOX_TOKEN_TTL_S}: a delete takes effect only within one token lifetime`,
    );
  }
  const idleCeilingS = positive(env, 'SH_SANDBOX_IDLE_CEILING_S', 1800);
  if (idleCeilingS < MIN_IDLE_TIMEOUT_S) {
    throw new Error(
      `SH_SANDBOX_IDLE_CEILING_S must be at least ${MIN_IDLE_TIMEOUT_S}: the smallest idle timeout an owner may set`,
    );
  }
  const cacheDropCeilingS = positive(env, 'SH_SANDBOX_CACHE_DROP_CEILING_S', 1800);
  if (cacheDropCeilingS < MIN_CACHE_DROP_S || cacheDropCeilingS > MAX_CACHE_DROP_CEILING_S) {
    throw new Error(
      `SH_SANDBOX_CACHE_DROP_CEILING_S must be from ${MIN_CACHE_DROP_S} to ${MAX_CACHE_DROP_CEILING_S}`,
    );
  }
  const lifetimeS = positive(env, 'SH_SANDBOX_LIFETIME_SECONDS', 7 * 86_400);
  if (lifetimeS < MIN_SANDBOX_LIFETIME_S) {
    throw new Error(
      `SH_SANDBOX_LIFETIME_SECONDS must be at least ${MIN_SANDBOX_LIFETIME_S}: the shortest lifetime a sandbox may have`,
    );
  }
  const maxLifetimeS = positive(env, 'SH_SANDBOX_MAX_LIFETIME_SECONDS', lifetimeS);
  if (maxLifetimeS < MIN_SANDBOX_LIFETIME_S) {
    throw new Error(
      `SH_SANDBOX_MAX_LIFETIME_SECONDS must be at least ${MIN_SANDBOX_LIFETIME_S}: the shortest lifetime a sandbox may have`,
    );
  }
  if (lifetimeS > maxLifetimeS) {
    throw new Error(
      'SH_SANDBOX_LIFETIME_SECONDS must be at most SH_SANDBOX_MAX_LIFETIME_SECONDS: the default is one of the lifetimes an owner may pick',
    );
  }
  const gateRecordSchema = env.SH_GATE_RECORD_SCHEMA || undefined;
  if (gateRecordSchema !== undefined && !SCHEMA_RE.test(gateRecordSchema)) {
    throw new Error(
      'SH_GATE_RECORD_SCHEMA must be a schema string such as moca-gate-record/1 (no spaces)',
    );
  }
  const templates = parseTemplates(env.SH_SANDBOX_TEMPLATES, { store: !!env.SH_PROVENANCE_DIR });
  const egress = egressConfigFromEnv(env, templates, opts);
  return {
    templates,
    allowedSubjects,
    // Exactly 'true', as SH_ALLOW_OPERATOR_FALLBACK (main.ts): a typo must not silently enrol a
    // thousand subjects.
    testUsersEnrolled: env.SH_SANDBOX_TEST_USERS_ENROLLED === 'true',
    lifetimeS,
    maxLifetimeS,
    slideOnActivity: (env.SH_SANDBOX_MAX_LIFETIME_SECONDS ?? '') !== '',
    retentionS: positive(env, 'SH_SANDBOX_RETENTION_SECONDS', 14 * 86_400),
    tokenTtlS,
    maxPerSubject: positive(env, 'SH_SANDBOX_MAX_PER_SUBJECT', 3),
    maxTotal: positive(env, 'SH_SANDBOX_MAX_TOTAL', 40),
    maxConcurrentCreates: positive(env, 'SH_SANDBOX_MAX_CONCURRENT_CREATES', 16),
    issuer: env.SH_SANDBOX_TOKEN_ISSUER || DEFAULT_SANDBOX_ISSUER,
    execEndpoint,
    modesAllowed: modesAllowedFromEnv(env),
    idleCeilingS,
    cacheDropCeilingS,
    ...(execCa ? { execCa } : {}),
    ...(janitorToken ? { janitorToken } : {}),
    ...(egress ? { egress } : {}),
    ...(gateRecordSchema ? { gateRecordSchema } : {}),
  };
}

/**
 * Who may LOG IN (spec §4.2): on the sandbox profile the allow list, plus admins, plus a subject
 * the members store enrolls (`storeEnrolled`). The harness profile has no allow list (MU1 admits
 * any GitHub account), and neither does `combined` at login (combined control plane spec §3.2:
 * login stays open, enrollment moves to the routes).
 */
export function isEnrolled(
  subject: string,
  roles: string[],
  config: CpConfig,
  storeEnrolled = false,
  /** The IdP's group marked this subject at login (#1282); login-time only, not at refresh. */
  idpEnrolled = false,
): boolean {
  if (config.routeProfile !== 'sandbox') return true;
  return onAllowList(subject, roles, config, storeEnrolled, idpEnrolled);
}

/**
 * Who may use the sandbox routes and the template writes: the allow list, plus admins, plus a
 * subject the members store enrolls (`storeEnrolled`), on `sandbox` and on `combined` (combined
 * spec §3.2). Always true on `harness`, which mounts none of those routes.
 *
 * A test user (`test:<n>`) is not enrolled by default and cannot be enrolled through the API --
 * `/v1/subjects` validates with MEMBER_SUBJECT_RE, which admits `github:`/`oidc:` only. But
 * SH_ALLOWED_SUBJECTS validates with SUBJECT_RE (above), which DOES admit `test:<n>`, and
 * SH_ADMIN_SUBJECTS is not format-checked at all, so on a `combined` dev stack an operator can
 * deliberately put a test subject on either list and it passes here. That is what makes
 * `mocactl sbx login --test-user N` useful on `combined`; on `sandbox` the same two lists do more
 * than that -- enrollment is the login gate there, so they are what lets the login itself succeed
 * (main.ts, ADR-0045).
 *
 * SH_SANDBOX_TEST_USERS_ENROLLED enrols the whole range instead, for a dev stack that wants all N
 * of them (`enrolledTestUser`, through `onAllowList`). On the `sandbox` profile that is also what
 * lets such a login succeed in the first place, since there enrollment IS the authentication.
 */
export function isEnrolledForSandbox(
  subject: string,
  roles: string[],
  config: CpConfig,
  storeEnrolled = false,
): boolean {
  if (config.routeProfile === 'harness' || config.routeProfile === undefined) return true;
  return onAllowList(subject, roles, config, storeEnrolled);
}

function onAllowList(
  subject: string,
  roles: string[],
  config: CpConfig,
  storeEnrolled: boolean,
  idpEnrolled = false,
): boolean {
  return (
    roles.includes('admin') ||
    storeEnrolled ||
    idpEnrolled ||
    (config.sandbox?.allowedSubjects ?? []).includes(subject) ||
    enrolledTestUser(subject, config)
  );
}

/**
 * A `test:<n>` subject within the configured range, when SH_SANDBOX_TEST_USERS_ENROLLED is on: the
 * same bound `TestUserProvider.has` applies at login (`identity.ts`), checked against the count
 * rather than a materialised list, so enrolling a thousand test users costs one setting instead of
 * a thousand SH_ALLOWED_SUBJECTS entries (ADR-0045 range-checks test users rather than pre-minting
 * them, and a thousand entries would undo that).
 *
 * It sits in `onAllowList`, so it answers both gates. On `combined` that only widens the sandbox
 * routes, because login is open there anyway. On `sandbox` it widens LOGIN too -- which is the
 * point: enrollment is that profile's only authentication, so a test user that is not enrolled
 * cannot log in at all.
 *
 * `test:0` and an out-of-range index are refused, as they are at login: a subject the login
 * endpoint will not issue must not be enrolled here either.
 */
function enrolledTestUser(subject: string, config: CpConfig): boolean {
  if (!config.sandbox?.testUsersEnrolled) return false;
  // The same helper main.ts's boot guard uses, so the range this admits and the range that guard
  // accepts as enrolment cannot drift apart.
  return namesEnrolledTestUser([subject], config.testUsers ?? 0);
}

/**
 * The 403 for a caller who is not enrolled. It names the caller's OWN subject (`github:<id>`) --
 * not a secret, and what an operator needs to add to SH_ALLOWED_SUBJECTS.
 */
export function notEnrolled(subject: string, when: 'not' | 'no longer' = 'not'): CpError {
  return new CpError(
    'not_enrolled',
    `this account (${subject}) is ${when} enrolled in the sandbox service`,
  );
}
