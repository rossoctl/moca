import { requireReader } from './handler-util.js';
import { freshHosts } from './host-handlers.js';
import type { CpDeps, Handler } from './handlers.js';
import type { SandboxConfig } from './sandbox-config.js';
import { liveSandboxCap, quotaView, type QuotaView } from './sandbox-handlers.js';
import { policyDigest, type Policy } from './template-policy.js';

/**
 * "My settings" (`GET /v1/me/settings`, template lifecycle spec §6.2.1): what applies to the
 * caller, as an app's settings page shows its user. Read-only. Each entry names its value, where
 * it comes from, and who may change it, so a user can tell "ask an admin" from "needs a redeploy"
 * before a create is refused.
 *
 * Only the caller's own values: its quota override is resolved into the counters (quotaView), and
 * nothing here reads another subject's entry. `quotaBySubject` itself is never answered.
 */

export const MY_SETTINGS_SCHEMA = 'moca-my-settings/1';

/** Who may change a setting: an admin (the admin role, at runtime) or the operator (a redeploy). */
export type WriteRole = 'admin' | 'operator';

/**
 * Where a setting lives: the caller's own (`user`), the template policy, or the deployment. The
 * same words as the admin's read where they overlap.
 */
export type MySettingScope = 'user' | 'policy' | 'deployment';

/**
 * One entry: the admin read's entry shape without `set` (a user read carries no secret, so every
 * entry has its value).
 */
export interface MySetting {
  key: string;
  scope: MySettingScope;
  value: unknown;
  /**
   * Where the value comes from: `policy:quotaBySubject` (the caller's own override),
   * `policy:quota` (the deployment default), `policy:<field>`, `env:<KEY>` (the deployment
   * setting, set at boot), `default` (its variable unset, so the built-in default applies), `unset`
   * (a memory allowance read as 0), `none` (no rule applies).
   */
  source: string;
  writeRole: WriteRole;
  /** How it is changed: the mocactl command and the role, or "set by your admin/operator". */
  writer: string;
}

export interface MySettingsView {
  schema: typeof MY_SETTINGS_SCHEMA;
  subject: string;
  /** The policy read (its digest and record, as `GET /v1/policy` answers them); null without a store. */
  policy: { digest: string; record: string } | null;
  settings: MySetting[];
}

const byOperator = (input: string) => `set by your operator (deploy/sbx/setup.sh ${input})`;
const BY_ADMIN_POLICY = 'set by your admin (PUT /v1/policy)';

/** The quota entries: the caller's resolved counters and use, never the override map. */
function quotaEntries(q: QuotaView, settingsEnv: readonly string[] | undefined): MySetting[] {
  const quotaSource = q.quotaSource === 'subject' ? 'policy:quotaBySubject' : 'policy:quota';
  const ownedSource = q.ownedSource === 'subject' ? 'policy:quotaBySubject' : 'policy:quota';
  const admin = (flag: string) => `mocactl sbx templates quota ${q.subject} --${flag} N (an admin)`;
  const out: MySetting[] = [
    {
      key: 'quota.templates',
      scope: 'user',
      value: q.templates,
      source: quotaSource,
      writeRole: 'admin',
      writer: admin('templates'),
    },
    {
      key: 'quota.buildsQueued',
      scope: 'user',
      value: q.buildsQueued,
      source: quotaSource,
      writeRole: 'admin',
      writer: admin('builds-queued'),
    },
    {
      key: 'quota.active',
      scope: 'user',
      value: q.active,
      source: quotaSource,
      writeRole: 'admin',
      writer: admin('active'),
    },
    {
      key: 'quota.owned',
      scope: 'user',
      value: q.owned,
      source: ownedSource,
      writeRole: 'admin',
      writer: admin('owned'),
    },
  ];
  const m = q.memory;
  out.push({
    key: 'quota.memoryMib',
    scope: 'user',
    value: m,
    source:
      m === null
        ? 'none'
        : m.source === 'subject'
          ? 'policy:quotaBySubject'
          : m.source === 'default'
            ? 'policy:quota'
            : 'unset',
    writeRole: 'admin',
    writer: admin('memory-mib'),
  });
  // The live-sandbox cap a create enforces (#1208), on the sandbox profile only: the caller's own
  // `sandboxes`, else the default's, else the deployment's SH_SANDBOX_MAX_PER_SUBJECT, which
  // `sandbox.maxPerSubject` answers as the ceiling.
  const s = q.sandboxes;
  if (s)
    out.push({
      key: 'quota.sandboxes',
      scope: 'user',
      value: { limit: s.limit, used: s.used },
      source:
        s.source === 'subject'
          ? 'policy:quotaBySubject'
          : s.source === 'default'
            ? 'policy:quota'
            : envSource(DEPLOYMENT_ENV['sandbox.maxPerSubject'][0], settingsEnv),
      writeRole: 'admin',
      writer: `${admin('sandboxes')}, up to sandbox.maxPerSubject`,
    });
  return out;
}

/**
 * Each deployment entry's variable and the deploy/sbx/setup.sh input that sets it: the one table
 * sandboxEntries reads and MY_SETTINGS_ENV_NAMES is derived from, so an entry cannot read a
 * variable the names miss.
 */
const DEPLOYMENT_ENV = {
  'sandbox.modesAllowed': ['SH_SANDBOX_MODES_ALLOWED', 'SBX_MODES_ALLOWED'],
  'sandbox.idleCeilingS': ['SH_SANDBOX_IDLE_CEILING_S', 'SBX_IDLE_CEILING_S'],
  'sandbox.cacheDropCeilingS': [
    'SH_SANDBOX_CACHE_DROP_CEILING_S',
    'SBX_LEASE_CACHE_DROP_CEILING_S',
  ],
  'sandbox.lifetimeS': ['SH_SANDBOX_LIFETIME_SECONDS', 'SBX_LIFETIME_DAYS'],
  'sandbox.maxLifetimeS': ['SH_SANDBOX_MAX_LIFETIME_SECONDS', 'SBX_MAX_LIFETIME_DAYS'],
  'sandbox.maxPerSubject': ['SH_SANDBOX_MAX_PER_SUBJECT', 'SBX_MAX_PER_SUBJECT'],
  'sandbox.maxConcurrentCreates': [
    'SH_SANDBOX_MAX_CONCURRENT_CREATES',
    'SBX_MAX_CONCURRENT_CREATES',
  ],
  'egress.credentials': ['SH_EGRESS_HOSTS', 'SBX_EGRESS_CREDENTIALS'],
  'egress.byHost': ['SH_EGRESS_HOSTS', 'SBX_EGRESS_HOSTS'],
} as const satisfies Record<string, readonly [env: string, input: string]>;

/** The deployment variables the entries read: the names `settingsEnv` is taken from. */
export const MY_SETTINGS_ENV_NAMES: readonly string[] = [
  ...new Set(Object.values(DEPLOYMENT_ENV).map(([env]) => env)),
];

/**
 * Which of MY_SETTINGS_ENV_NAMES are set (non-empty) in `env`: names only, never a value. Taken at
 * boot (main.ts configFromEnv), so an entry can say `default` when its variable was unset.
 */
export function mySettingsEnvSet(env: NodeJS.ProcessEnv): string[] {
  return MY_SETTINGS_ENV_NAMES.filter((n) => (env[n] ?? '') !== '');
}

/**
 * `env:<KEY>` when the variable was set at boot, `default` when it was not. A config built without
 * `settingsEnv` (not from the environment, as in a test) names its variable.
 */
const envSource = (env: string, settingsEnv: readonly string[] | undefined) =>
  settingsEnv === undefined || settingsEnv.includes(env) ? `env:${env}` : 'default';

/** The sandbox limits a create is checked against (sandbox-handlers' parseMode .. the create cap). */
function sandboxEntries(
  cfg: SandboxConfig,
  live: QuotaView['sandboxes'],
  reportingHosts: readonly string[],
  settingsEnv: readonly string[] | undefined,
): MySetting[] {
  const op = (key: keyof typeof DEPLOYMENT_ENV, value: unknown): MySetting => {
    const [env, input] = DEPLOYMENT_ENV[key];
    return {
      key,
      scope: 'deployment',
      value,
      source: envSource(env, settingsEnv),
      writeRole: 'operator',
      writer: byOperator(input),
    };
  };
  return [
    // per-exec is always allowed (lease-mode spec §8.1, ruling R7); the setting governs the leases.
    op('sandbox.modesAllowed', [
      'per-exec',
      ...[...cfg.modesAllowed].filter((m) => m !== 'per-exec').sort(),
    ]),
    op('sandbox.idleCeilingS', cfg.idleCeilingS),
    op('sandbox.cacheDropCeilingS', cfg.cacheDropCeilingS),
    op('sandbox.lifetimeS', cfg.lifetimeS),
    op('sandbox.maxLifetimeS', cfg.maxLifetimeS),
    // The deployment's ceiling (#1208): the most any user may have; quota.sandboxes is the caller's.
    op('sandbox.maxPerSubject', { limit: cfg.maxPerSubject, used: live?.used ?? 0 }),
    op('sandbox.maxConcurrentCreates', cfg.maxConcurrentCreates),
    op('egress.credentials', cfg.egress !== undefined),
    // Per host, only whether it runs an egress proxy: never its allowlist, workers or bearer. Only
    // the hosts reporting now, the ones `GET /v1/templates`' hosts block (`sbx hosts`) already
    // lists, so this read names no host id that one does not.
    op(
      'egress.byHost',
      Object.fromEntries(
        [...reportingHosts]
          .sort()
          .map((id) => [id, cfg.egress?.hosts.some((h) => h.id === id) === true]),
      ),
    ),
  ];
}

const BY_SETTINGS_ADMIN = 'set by your admin (PUT /v1/policy; adding one needs a settings admin)';

/**
 * The policy entries a user's create is bound by, from the policy as stored (a deployment may have
 * profiles beyond the defaults): maintenance, the default profile, the image sources, and each
 * profile with its rules and envelope.
 */
function policyEntries(pol: Policy): MySetting[] {
  const out: MySetting[] = [
    {
      key: 'policy.maintenance',
      scope: 'policy',
      value: pol.maintenance === true,
      source: 'policy:maintenance',
      writeRole: 'admin',
      writer: BY_ADMIN_POLICY,
    },
    {
      key: 'policy.defaultProfile',
      scope: 'policy',
      value: pol.defaultProfile,
      source: 'policy:defaultProfile',
      writeRole: 'admin',
      writer: BY_ADMIN_POLICY,
    },
    {
      key: 'policy.allowedRegistries',
      scope: 'policy',
      value: pol.allowedRegistries,
      source: 'policy:allowedRegistries',
      writeRole: 'admin',
      writer: BY_SETTINGS_ADMIN,
    },
    {
      key: 'policy.allowedRepositories',
      scope: 'policy',
      value: pol.allowedRepositories ?? {},
      source: 'policy:allowedRepositories',
      writeRole: 'admin',
      writer: BY_SETTINGS_ADMIN,
    },
  ];
  for (const name of Object.keys(pol.profiles).sort()) {
    const pr = pol.profiles[name]!;
    const requires = pr.requires;
    out.push({
      key: `policy.profiles.${name}`,
      scope: 'policy',
      value: {
        // The profile a create without --profile is checked under.
        default: name === pol.defaultProfile,
        requires,
        envelope: pr.envelope,
        // X15 checks the exact size the envelope pins; a profile that requires X15 and pins none
        // fails X15 on every create (checkCreate, #1081), and answers false here.
        exactSizeChecked: requires.includes('X15') && pr.envelope.exact !== undefined,
        selfAttest: pr.selfAttest === true,
        selfAttestEgress: pr.selfAttestEgress === true,
        // Whether a gate record, wherever one is checked, needs its floor checked offline
        // (checkCreate's X1.offline; absent: true).
        requireOfflineGate: pr.requireOfflineGate !== false,
      },
      source: 'policy:profiles',
      writeRole: 'admin',
      writer: BY_ADMIN_POLICY,
    });
  }
  return out;
}

export const MY_SETTINGS_HANDLERS: Record<string, Handler> = {
  // The same reader check as GET /v1/quota: enrolled on the sandbox profile, any login elsewhere.
  getMySettings: async (ctx, deps: CpDeps) => {
    const p = requireReader(ctx, deps.config);
    const settings: MySetting[] = [];
    let policy: MySettingsView['policy'] = null;
    let live: QuotaView['sandboxes'];
    let pol: Policy | undefined;
    if (deps.policy) {
      const cur = await deps.policy.current();
      pol = cur.policy;
      const record = cur.record;
      policy = { digest: policyDigest(pol), record };
      // The quota needs the template store too, as GET /v1/quota does.
      if (deps.templates?.update && deps.provenance) {
        const q = await quotaView(deps, p.sub, pol);
        live = q.sandboxes;
        settings.push(...quotaEntries(q, deps.config.settingsEnv));
      }
      settings.push(...policyEntries(pol));
    }
    if (deps.config.sandbox) {
      live ??= await liveSandboxCap(deps, p.sub, pol);
      settings.push(
        ...sandboxEntries(
          deps.config.sandbox,
          live,
          freshHosts(deps).map(([id]) => id),
          deps.config.settingsEnv,
        ),
      );
    }
    const body: MySettingsView = { schema: MY_SETTINGS_SCHEMA, subject: p.sub, policy, settings };
    return { status: 200, body };
  },
};
