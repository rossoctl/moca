import type { CpConfig } from './handlers.js';
import type { HostState } from './host-handlers.js';
import { limitsOf, type HostLimitsRecord } from './host-limits.js';
import { DEFAULT_GATE_RECORD_SCHEMA } from './template-policy.js';
import type { Policy } from './template-policy.js';
import { SANDBOX_MODE_NAMES } from './sandbox-store.js';

/**
 * The effective-settings read (`GET /v1/admin/settings`, effective settings spec): the settings this
 * control plane runs with, each with where its value came from and who changes it how. A read
 * only; nothing here writes a setting.
 *
 * THE SECRET RULE is structural. Every setting is a row of SETTINGS below, and a row's value is
 * shown only when its key is in PUBLIC_SETTINGS, a list kept apart from the rows. Every other row
 * (a token, a key, a CA) answers `set: true|false` and never a value, so a row added later for a
 * secret is safe by default: forgetting the allowlist hides a value, it never shows one.
 */

export const SETTINGS_SCHEMA = 'moca-settings/1';

export type SettingScope = 'deployment' | 'policy' | 'host';

/** One entry of the answer: `value` for a public setting, `set` for every other. */
export interface SettingEntry {
  key: string;
  scope: SettingScope;
  value?: unknown;
  set?: boolean;
  /**
   * `env:<NAME>`, `default` (the env name unset), `policy:<field>`, `host-report:<host id>` (as
   * this replica last heard from each host; empty until each host's next inventory after a
   * restart; `reportedAt` shows the age), `no-report:<host id>` (a configured host that never
   * reported to this replica) or `store:<file>` (a record the API writes into the template store).
   */
  source: string;
  /**
   * Who may change it: operator (runs setup.sh), host operator (root on a KVM host), admin (the
   * admin role, by the settings or an API grant), settings admin (an admin named in
   * SH_ADMIN_SUBJECTS, or the installer).
   */
  writeRole: string;
  /** How it is changed: the mocactl command, the route, or the deploy step. */
  writer: string;
}

/** What a row reads from: the config, the policy (absent without a template store), the hosts. */
export interface SettingsInput {
  config: CpConfig;
  /** Whether the template store is open (SH_PROVENANCE_DIR). */
  stored: boolean;
  policy?: Policy;
  /** The template hosts' last inventories, as this replica's registry holds them. */
  hosts: [string, HostState][];
  /** The admins' narrowings of host limits (#1210), by host id; absent without a template store. */
  hostLimits?: [string, HostLimitsRecord][];
}

interface SettingRow {
  /** The key; `{id}` stands for one item of `each` (a host). */
  key: string;
  scope: SettingScope;
  /** The env variable it is read from (`{ID}`: the item id upper-cased, `-` to `_`). */
  env?: string;
  /** A policy field (source `policy:<field>`). */
  policyField?: keyof Policy;
  /**
   * A host-reported value (source `host-report:<id>` for a host in the registry, `no-report:<id>`
   * for a configured host that never reported).
   */
  hostReported?: true;
  /** A record the API writes into the template store (source `store:<file>`). */
  stored?: string;
  writeRole: string;
  writer: string;
  /** Rows that apply only on some deployments (the sandbox settings, the policy). */
  applies?(i: SettingsInput): boolean;
  /** One entry per item, `{id}` in the key; absent: one entry. */
  each?(i: SettingsInput): { id: string; raw: unknown }[];
  /** The raw value; for a non-public row only whether it is set is ever answered. */
  read?(i: SettingsInput): unknown;
}

const SETUP = 'deploy/sbx/setup.sh re-run';
const OPERATOR = 'operator';
const ADMIN = 'admin';
const sandbox = (i: SettingsInput) => i.config.sandbox !== undefined;
const hasPolicy = (i: SettingsInput) => i.policy !== undefined;
const hostIds = (i: SettingsInput) => (i.config.templateHosts ?? []).map((h) => h.id);

/**
 * The first cut of the settings (the issue's table): the control plane's own config, the policy,
 * and what the template hosts report. Further settings are further rows.
 */
export const SETTINGS: readonly SettingRow[] = [
  {
    key: 'routeProfile',
    scope: 'deployment',
    env: 'SH_ROUTE_PROFILE',
    writeRole: OPERATOR,
    writer: `${SETUP} (its profile)`,
    read: (i) => i.config.routeProfile ?? 'harness',
  },
  {
    key: 'sandbox.modesAllowed',
    scope: 'deployment',
    env: 'SH_SANDBOX_MODES_ALLOWED',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_MODES_ALLOWED)`,
    applies: sandbox,
    read: (i) => SANDBOX_MODE_NAMES.filter((m) => i.config.sandbox!.modesAllowed.has(m)),
  },
  {
    key: 'sandbox.idleCeilingS',
    scope: 'deployment',
    env: 'SH_SANDBOX_IDLE_CEILING_S',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_IDLE_CEILING_S; also the workers' SH_LEASE_IDLE_CEILING_S)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.idleCeilingS,
  },
  {
    key: 'sandbox.cacheDropCeilingS',
    scope: 'deployment',
    env: 'SH_SANDBOX_CACHE_DROP_CEILING_S',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_LEASE_CACHE_DROP_CEILING_S; also the workers' SH_LEASE_CACHE_DROP_CEILING_S)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.cacheDropCeilingS,
  },
  {
    key: 'sandbox.lifetimeS',
    scope: 'deployment',
    env: 'SH_SANDBOX_LIFETIME_SECONDS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_LIFETIME_DAYS)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.lifetimeS,
  },
  {
    key: 'sandbox.maxLifetimeS',
    scope: 'deployment',
    env: 'SH_SANDBOX_MAX_LIFETIME_SECONDS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_MAX_LIFETIME_DAYS; a change reinstalls every host's workers)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.maxLifetimeS,
  },
  {
    key: 'sandbox.maxPerSubject',
    scope: 'deployment',
    env: 'SH_SANDBOX_MAX_PER_SUBJECT',
    writeRole: OPERATOR,
    // The ceiling (#1208): a quota's `sandboxes` may lower one user's cap, never raise it above this.
    writer: `${SETUP} (SBX_MAX_PER_SUBJECT; the most any user may have, whatever quota.sandboxes says)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.maxPerSubject,
  },
  {
    key: 'sandbox.maxTotal',
    scope: 'deployment',
    env: 'SH_SANDBOX_MAX_TOTAL',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_MAX_TOTAL)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.maxTotal,
  },
  {
    key: 'sandbox.maxConcurrentCreates',
    scope: 'deployment',
    env: 'SH_SANDBOX_MAX_CONCURRENT_CREATES',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_MAX_CONCURRENT_CREATES)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.maxConcurrentCreates,
  },
  {
    key: 'sandbox.templates',
    scope: 'deployment',
    env: 'SH_SANDBOX_TEMPLATES',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEMPLATES_FILE; with a template store, imported once)`,
    applies: sandbox,
    // The ids only: the worker each names is deployment plumbing, as in every template read. A
    // retired entry (plan 5 Task 12) is kept for the catalog, not a template in use (review N5).
    read: (i) => i.config.sandbox!.templates.filter((t) => !t.retired).map((t) => t.id),
  },
  {
    key: 'sandbox.allowedSubjects',
    scope: 'deployment',
    env: 'SH_ALLOWED_SUBJECTS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_ALLOWED_SUBJECTS); beside it, API enrollment by a settings admin: mocactl sbx admin subjects enroll`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.allowedSubjects,
  },
  {
    key: 'sandbox.testUsersEnrolled',
    scope: 'deployment',
    env: 'SH_SANDBOX_TEST_USERS_ENROLLED',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEST_USERS_ENROLLED)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.testUsersEnrolled,
  },
  {
    key: 'testUsers',
    scope: 'deployment',
    env: 'SH_TEST_USERS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEST_USERS)`,
    read: (i) => i.config.testUsers,
  },
  {
    key: 'sandbox.execEndpoint',
    scope: 'deployment',
    env: 'SH_SANDBOX_EXEC_ENDPOINT',
    writeRole: OPERATOR,
    writer: `${SETUP} (the exec Route's host)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.execEndpoint,
  },
  {
    key: 'sandbox.execCa',
    scope: 'deployment',
    env: 'SH_SANDBOX_EXEC_CA',
    writeRole: OPERATOR,
    writer: `${SETUP} (a self-issued exec certificate)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.execCa,
  },
  {
    key: 'sandbox.janitorToken',
    scope: 'deployment',
    env: 'SH_JANITOR_TOKEN',
    writeRole: OPERATOR,
    writer: `${SETUP} (generated once)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.janitorToken,
  },
  {
    key: 'sandbox.gateRecordSchema',
    scope: 'deployment',
    env: 'SH_GATE_RECORD_SCHEMA',
    writeRole: OPERATOR,
    writer: "the control plane's environment (not a setup.sh input)",
    applies: sandbox,
    read: (i) => i.config.sandbox!.gateRecordSchema ?? DEFAULT_GATE_RECORD_SCHEMA,
  },
  {
    key: 'templates.store',
    scope: 'deployment',
    env: 'SH_PROVENANCE_DIR',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEMPLATE_STORE)`,
    // Whether the store is open, not its path.
    read: (i) => i.stored,
  },
  {
    key: 'templates.autoInstall',
    scope: 'deployment',
    env: 'SH_WORKER_TOKENS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEMPLATE_AUTO_INSTALL)`,
    read: (i) => i.config.workerTokens === true,
  },
  {
    key: 'templates.hosts',
    scope: 'deployment',
    env: 'SH_TEMPLATE_HOSTS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEMPLATE_HOSTS)`,
    read: hostIds,
  },
  {
    key: 'templates.hosts.{id}.token',
    scope: 'deployment',
    env: 'SH_HOST_TOKEN_{ID}',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_TEMPLATE_HOSTS: one bearer per host, in the host's bundle)`,
    each: (i) => (i.config.templateHosts ?? []).map((h) => ({ id: h.id, raw: h.token })),
  },
  {
    key: 'relay.releaseControlUrl',
    scope: 'deployment',
    env: 'SH_RELAY_CONTROL_URL',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_RELEASE_CONTROL)`,
    read: (i) => i.config.relayRelease?.url ?? null,
  },
  {
    key: 'relay.releaseToken',
    scope: 'deployment',
    env: 'MOCA_RELAY_RELEASE_TOKEN',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_RELEASE_CONTROL; generated once)`,
    read: (i) => i.config.relayRelease?.token,
  },
  // The control plane's own secrets that live outside CpConfig (the signer's key, the KEK, the
  // shared bearers): set/unset from the names settingsEnv took at boot, never a value. None is on
  // PUBLIC_SETTINGS.
  ...(
    [
      ['auth.sessionSigningKey', 'SH_SESSION_TOKEN_PRIVATE_KEY', `${SETUP} (generated once)`],
      [
        'auth.grantSigningKey',
        'MOCA_GRANT_SIGNING_KEY',
        "the control plane's Secret (multi tenancy)",
      ],
      ['auth.exchangeToken', 'SH_EXCHANGE_TOKEN', "the control plane's Secret (harness profile)"],
      ['auth.installerToken', 'SH_INSTALLER_TOKEN', `${SETUP} (generated once)`],
      ['auth.testUserSecret', 'SH_TEST_USER_SECRET', `${SETUP} (SBX_TEST_USERS)`],
      [
        'auth.oidcClientSecret',
        'SH_OIDC_CLIENT_SECRET',
        "the control plane's Secret (SH_IDENTITY_PROVIDER=oidc)",
      ],
      ['credentials.kek', 'SH_CREDENTIAL_KEK', `${SETUP} (SBX_EGRESS_CREDENTIALS; generated once)`],
      [
        'inference.operatorToken',
        'SH_OPERATOR_INFERENCE_TOKEN',
        "the control plane's Secret (harness profile)",
      ],
    ] as const
  ).map(([key, env, writer]): SettingRow => ({
    key,
    scope: 'deployment',
    env,
    writeRole: OPERATOR,
    writer,
    read: (i) => i.config.settingsEnv?.includes(env) === true,
  })),
  {
    key: 'redis.urlCredential',
    scope: 'deployment',
    env: 'REDIS_URL',
    writeRole: OPERATOR,
    writer: "the control plane's REDIS_URL (its user and password part)",
    // Whether the URL carries a user or password (taken at boot), never the URL.
    read: (i) => i.config.redisCredential === true,
  },
  {
    key: 'egress.credentials',
    scope: 'deployment',
    env: 'SH_EGRESS_HOSTS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_EGRESS_CREDENTIALS)`,
    applies: sandbox,
    read: (i) => i.config.sandbox!.egress !== undefined,
  },
  {
    key: 'egress.hosts',
    scope: 'deployment',
    env: 'SH_EGRESS_HOSTS',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_EGRESS_HOSTS)`,
    applies: sandbox,
    read: (i) => (i.config.sandbox!.egress?.hosts ?? []).map((h) => h.id),
  },
  {
    key: 'egress.hosts.{id}.token',
    scope: 'deployment',
    env: 'SH_EGRESS_TOKEN_{ID}',
    writeRole: OPERATOR,
    writer: `${SETUP} (SBX_EGRESS_CREDENTIALS: one bearer per host, in the host's bundle)`,
    applies: sandbox,
    each: (i) => (i.config.sandbox!.egress?.hosts ?? []).map((h) => ({ id: h.id, raw: h.token })),
  },
  // The template policy (template lifecycle spec §8): runtime, an admin's PUT /v1/policy.
  {
    key: 'policy.profiles',
    scope: 'policy',
    policyField: 'profiles',
    writeRole: 'admin; a settings admin to widen',
    writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    applies: hasPolicy,
    read: (i) => i.policy!.profiles,
  },
  {
    key: 'policy.defaultProfile',
    scope: 'policy',
    policyField: 'defaultProfile',
    writeRole: 'admin; a settings admin to widen',
    writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    applies: hasPolicy,
    read: (i) => i.policy!.defaultProfile,
  },
  {
    key: 'policy.allowedRegistries',
    scope: 'policy',
    policyField: 'allowedRegistries',
    writeRole: 'a settings admin to add; admin to remove',
    writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    applies: hasPolicy,
    read: (i) => i.policy!.allowedRegistries,
  },
  {
    key: 'policy.allowedRepositories',
    scope: 'policy',
    policyField: 'allowedRepositories',
    writeRole: 'a settings admin to add; admin to remove',
    writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    applies: hasPolicy,
    read: (i) => i.policy!.allowedRepositories ?? {},
  },
  {
    key: 'policy.trustedGateRecords',
    scope: 'policy',
    policyField: 'trustedGateRecords',
    writeRole: 'a settings admin to add; admin to remove',
    writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    applies: hasPolicy,
    read: (i) => i.policy!.trustedGateRecords,
  },
  {
    key: 'policy.maintenance',
    scope: 'policy',
    policyField: 'maintenance',
    writeRole: ADMIN,
    writer: 'PUT /v1/policy (mocactl sbx policy apply)',
    applies: hasPolicy,
    read: (i) => i.policy!.maintenance === true,
  },
  {
    key: 'policy.quota',
    scope: 'policy',
    policyField: 'quota',
    writeRole: ADMIN,
    writer:
      'mocactl sbx templates quota default --templates N --builds-queued N --active N --owned N --memory-mib N --sandboxes N',
    applies: hasPolicy,
    read: (i) => i.policy!.quota,
  },
  {
    key: 'policy.quotaBySubject',
    scope: 'policy',
    policyField: 'quotaBySubject',
    writeRole: ADMIN,
    writer:
      'mocactl sbx templates quota SUBJECT --… | --clear; mocactl sbx templates owners --enable',
    applies: hasPolicy,
    read: (i) => i.policy!.quotaBySubject ?? {},
  },
  // What each template host's agent last reported (template lifecycle spec §6.1). A configured
  // host that never reported answers reportedAt null and nothing else.
  {
    key: 'host.{id}.reportedAt',
    scope: 'host',
    hostReported: true,
    writeRole: 'host agent',
    writer: "the host agent's inventory, at every poll",
    each: (i) => {
      const at = new Map(i.hosts.map(([id, h]) => [id, h.at]));
      return [...new Set([...hostIds(i), ...at.keys()])].map((id) => ({
        id,
        raw: at.get(id) ?? null,
      }));
    },
  },
  {
    key: 'host.{id}.agentInstall',
    scope: 'host',
    hostReported: true,
    writeRole: 'host operator (the operator, in the bundle)',
    writer: "the host's host-agent.env (SBX_AGENT_INSTALL; setup.sh SBX_TEMPLATE_AUTO_INSTALL)",
    // As reported: an admin's narrowing (host.{id}.limits) is its own row.
    each: (i) => i.hosts.map(([id, h]) => ({ id, raw: (h.reported ?? h.limits).agentInstall })),
  },
  {
    // Whether the host takes part in preemption (self-serve templates §7.3): false from an agent
    // at SBX_AGENT_PREEMPT=0 (#1211) or one older than preemption; such a host is never asked.
    key: 'host.{id}.preempt',
    scope: 'host',
    hostReported: true,
    writeRole: 'host operator',
    writer: "the host's host-agent.env (SBX_AGENT_PREEMPT; host-local, not in the bundle)",
    each: (i) => i.hosts.map(([id, h]) => ({ id, raw: h.limits.preempt })),
  },
  {
    key: 'host.{id}.activeLimit',
    scope: 'host',
    hostReported: true,
    writeRole: 'host operator (the operator, in the bundle)',
    writer: "the host's host-agent.env (SBX_ACTIVE_LIMIT; setup.sh SBX_HOST_ACTIVE_LIMIT)",
    each: (i) => i.hosts.map(([id, h]) => ({ id, raw: (h.reported ?? h.limits).activeLimit })),
  },
  {
    // An admin's narrowing of the host's limits (#1210): placement uses the smaller of it and the
    // host's own (activeLimit, idle limit), and auto-install off when it says so. Only hosts with one.
    key: 'host.{id}.limits',
    scope: 'host',
    stored: 'hosts.json',
    writeRole: `${ADMIN} (lifting one: settings admin)`,
    writer: 'PUT or DELETE /v1/hosts/{host}/limits',
    applies: (i) => i.stored,
    each: (i) => (i.hostLimits ?? []).map(([id, r]) => ({ id, raw: limitsOf(r) })),
  },
];

/**
 * The rows whose VALUE may be answered. Kept apart from SETTINGS on purpose (the secret rule
 * above): a token, key or CA is never listed here, and a row not listed answers `set` only.
 */
export const PUBLIC_SETTINGS: ReadonlySet<string> = new Set([
  'routeProfile',
  'sandbox.modesAllowed',
  'sandbox.idleCeilingS',
  'sandbox.cacheDropCeilingS',
  'sandbox.lifetimeS',
  'sandbox.maxLifetimeS',
  'sandbox.maxPerSubject',
  'sandbox.maxTotal',
  'sandbox.maxConcurrentCreates',
  'sandbox.templates',
  'sandbox.allowedSubjects',
  'sandbox.testUsersEnrolled',
  'testUsers',
  'sandbox.execEndpoint',
  'sandbox.gateRecordSchema',
  'templates.store',
  'templates.autoInstall',
  'templates.hosts',
  'relay.releaseControlUrl',
  'egress.credentials',
  'egress.hosts',
  'policy.profiles',
  'policy.defaultProfile',
  'policy.allowedRegistries',
  'policy.allowedRepositories',
  'policy.trustedGateRecords',
  'policy.maintenance',
  'policy.quota',
  'policy.quotaBySubject',
  'host.{id}.reportedAt',
  'host.{id}.agentInstall',
  'host.{id}.preempt',
  'host.{id}.activeLimit',
  'host.{id}.limits',
]);

/** The env names the rows read, for `settingsEnvSet` (`{ID}` rows are per host, left out). */
export const SETTINGS_ENV_NAMES: readonly string[] = [
  ...new Set(SETTINGS.flatMap((r) => (r.env && !r.env.includes('{ID}') ? [r.env] : []))),
];

/**
 * Which of SETTINGS_ENV_NAMES are set (non-empty) in `env`: names only, never a value. Taken at
 * boot (main.ts) so a row's source can say `default` when its variable was unset.
 */
export function settingsEnvSet(env: NodeJS.ProcessEnv): string[] {
  return SETTINGS_ENV_NAMES.filter((n) => (env[n] ?? '') !== '');
}

const isSet = (raw: unknown): boolean =>
  raw !== undefined && raw !== null && raw !== '' && raw !== false;

const envName = (env: string, id: string) =>
  env.replace('{ID}', id.toUpperCase().replace(/-/g, '_'));

function sourceOf(row: SettingRow, i: SettingsInput, id: string, raw: unknown): string {
  if (row.policyField) return `policy:${row.policyField}`;
  if (row.stored) return `store:${row.stored}`;
  // A configured host that never reported has no report to cite: the source says so (`no-report:`,
  // never a host id's `host-report:`). Taken from the registry (has this replica heard from the
  // host?), not from the value, so a host field that may be null is not read as never reported.
  if (row.hostReported)
    return i.hosts.some(([h]) => h === id) ? `host-report:${id}` : `no-report:${id}`;
  const env = envName(row.env ?? '', id);
  // A per-host bearer is set exactly when the host is configured; a row with no set-list (a
  // control plane built without settingsEnv, as in a test) names its variable.
  if (row.each) return isSet(raw) ? `env:${env}` : 'default';
  const known = i.config.settingsEnv;
  return known === undefined || known.includes(env) ? `env:${env}` : 'default';
}

/**
 * The entries, in SETTINGS order. `publicKeys` is PUBLIC_SETTINGS but for the test that a row left
 * out of it answers `set` only.
 */
export function effectiveSettings(
  i: SettingsInput,
  rows: readonly SettingRow[] = SETTINGS,
  publicKeys: ReadonlySet<string> = PUBLIC_SETTINGS,
): SettingEntry[] {
  const out: SettingEntry[] = [];
  for (const row of rows) {
    if (row.applies && !row.applies(i)) continue;
    const items = row.each ? row.each(i) : [{ id: '', raw: row.read?.(i) }];
    for (const { id, raw } of items) {
      const entry: SettingEntry = {
        key: row.key.replace('{id}', id),
        scope: row.scope,
        ...(publicKeys.has(row.key) ? { value: raw ?? null } : { set: isSet(raw) }),
        source: sourceOf(row, i, id, raw),
        writeRole: row.writeRole,
        writer: row.writer,
      };
      out.push(entry);
    }
  }
  return out;
}

/**
 * Whether a Redis URL carries a user or a password (the redis.urlCredential row), taken at boot so
 * the URL itself is never kept for the read. An unparsable URL answers false: node-redis refuses it.
 */
export function redisUrlHasCredential(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.username !== '' || u.password !== '';
  } catch {
    return false;
  }
}
