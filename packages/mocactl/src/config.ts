import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { trimTrailingSlashes } from './api/url.js';

export interface Paths {
  configDir: string;
  stateDir: string;
  configFile: string;
  authFile: string;
  transcriptsDir: string;
  exportsDir: string;
  /** `mocactl spawn` ledger; mode 0600, append-only JSONL. */
  subagentsFile: string;
  /** The `--profile` / `MOCACTL_PROFILE` name these paths belong to; absent for the default one. */
  profile?: string;
}

/**
 * One path segment, so a name cannot reach outside the profiles directory. ASCII only, on purpose:
 * macOS stores NFD and Windows case-folds beyond ASCII, so two spellings of one non-ASCII name
 * would be one directory.
 */
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The profile `--profile` or `MOCACTL_PROFILE` selects, or undefined for the default one, whose
 * files stay where they have always been. THROWS on a name that is not a single safe path segment:
 * falling back to the default profile instead would be indistinguishable from a working login as
 * the wrong subject, which is the failure #404 is about.
 */
export function selectedProfile(env: NodeJS.ProcessEnv): string | undefined {
  const typed = env.MOCACTL_PROFILE?.trim();
  if (!typed) return undefined;
  if (!PROFILE_RE.test(typed)) {
    throw new Error(
      `invalid profile name "${typed}" — one segment of ASCII letters, digits, dot, dash or ` +
        'underscore, starting with a letter or digit',
    );
  }
  // Folded, and trailing dots dropped, because the filesystem does the same: macOS and Windows
  // resolve directories case-insensitively and Windows also ignores a trailing dot, so `Alice`,
  // `alice` and `alice.` are one directory. Treating them as separate profiles would be the
  // wrong-subject login #404 is about. Validation runs on what was typed, so the error quotes it,
  // and the regex's leading alphanumeric means normalizing can never empty the name.
  const name = typed.replace(/\.+$/, '').toLowerCase();
  return name === 'default' ? undefined : name;
}

export function resolvePaths(env: NodeJS.ProcessEnv, home: string): Paths {
  // A profile moves the STATE too, not just the login: two identities sharing one transcripts
  // directory and one subagent ledger would list each other's sessions and fail to fetch them.
  const profile = selectedProfile(env);
  const own = profile ? join('mocactl', 'profiles', profile) : 'mocactl';
  const configDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), own);
  const stateDir = join(env.XDG_STATE_HOME || join(home, '.local', 'state'), own);
  return {
    configDir,
    stateDir,
    ...(profile ? { profile } : {}),
    configFile: join(configDir, 'config.json'),
    authFile: join(configDir, 'auth.json'),
    transcriptsDir: join(stateDir, 'transcripts'),
    exportsDir: join(stateDir, 'exports'),
    subagentsFile: join(stateDir, 'subagents.jsonl'),
  };
}

export interface Preset {
  name: string;
  values: Record<string, string>;
}

export interface TuiConfig {
  controlPlaneUrl?: string;
  harnessUrl?: string;
  /** The sandbox service's control plane (SBX0), separate from MOCA's. */
  sbxControlPlaneUrl?: string;
  theme: 'system' | 'dark';
  details: boolean;
  thinking: boolean;
  reducedMotion: boolean;
  bell: boolean;
  keybinds: Record<string, string>;
  presets: Preset[];
  lastUsed: Record<string, string>;
}

export const DEFAULT_CONFIG: TuiConfig = {
  theme: 'system',
  details: false,
  thinking: true,
  reducedMotion: false,
  bell: true,
  keybinds: {},
  presets: [],
  lastUsed: {},
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const isStringRecord = (v: unknown): v is Record<string, string> =>
  isRecord(v) && Object.values(v).every((x) => typeof x === 'string');
const isPreset = (v: unknown): v is Preset =>
  isRecord(v) && typeof v.name === 'string' && isStringRecord(v.values);

// A hand-edited file can hold anything: each field of the wrong type falls back to its default.
const FIELD_CHECKS: Record<keyof TuiConfig, (v: unknown) => boolean> = {
  controlPlaneUrl: (v) => typeof v === 'string',
  harnessUrl: (v) => typeof v === 'string',
  sbxControlPlaneUrl: (v) => typeof v === 'string',
  theme: (v) => v === 'system' || v === 'dark',
  details: (v) => typeof v === 'boolean',
  thinking: (v) => typeof v === 'boolean',
  reducedMotion: (v) => typeof v === 'boolean',
  bell: (v) => typeof v === 'boolean',
  keybinds: isStringRecord,
  presets: (v) => Array.isArray(v) && v.every(isPreset),
  lastUsed: isStringRecord,
};

function validateConfig(raw: Record<string, unknown>): { config: TuiConfig; ignored: string[] } {
  // Keys this version does not know are kept, as before, so saving does not drop them.
  const config: Record<string, unknown> = { ...DEFAULT_CONFIG, ...raw };
  const ignored: string[] = [];
  for (const [key, check] of Object.entries(FIELD_CHECKS)) {
    if (!(key in raw) || check(raw[key])) continue;
    config[key] = DEFAULT_CONFIG[key as keyof TuiConfig];
    ignored.push(key);
  }
  return { config: config as unknown as TuiConfig, ignored };
}

export function loadConfig(paths: Paths): { config: TuiConfig; exists: boolean; warning?: string } {
  if (!existsSync(paths.configFile)) return { config: { ...DEFAULT_CONFIG }, exists: false };
  try {
    const raw: unknown = JSON.parse(readFileSync(paths.configFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a JSON object');
    const { config, ignored } = validateConfig(raw as Record<string, unknown>);
    return ignored.length > 0
      ? {
          config,
          exists: true,
          warning: `ignoring invalid ${ignored.join(', ')} in ${paths.configFile}`,
        }
      : { config, exists: true };
  } catch (err) {
    return {
      config: { ...DEFAULT_CONFIG },
      exists: true,
      warning: `ignoring unreadable ${paths.configFile}: ${(err as Error).message}`,
    };
  }
}

// Write-then-rename so a crash never leaves a half-written file. The chmods are not about the umask
// (it can only clear bits, so a create mode is already an upper bound): `mkdir -p` leaves an
// existing directory's mode alone, and the predictable `<path>.<pid>.tmp` can be a leftover from a
// crashed run, which writeFileSync opens without applying `mode`.
function writePrivate(path: string, dir: string, data: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function saveConfig(paths: Paths, config: TuiConfig): void {
  writePrivate(paths.configFile, paths.configDir, JSON.stringify(config, null, 2) + '\n');
}

export interface CachedAuth {
  apiToken: string;
  subject: string;
  displayName?: string;
  roles: string[];
  expiresAt: number;
  controlPlaneUrl: string;
  /** Single-use; replaced on every refresh, and written BEFORE the new API token is used (B14). */
  refreshToken?: string;
  /** Epoch seconds: when this login ends however often it is refreshed. */
  refreshExpiresAt?: number;
}

/**
 * One control-plane URL as its canonical form, for comparison only -- never for display, and never
 * for what goes on the wire (`ControlPlaneClient` joins `base + path`, so the base is kept verbatim).
 *
 * `origin` lowercases the scheme and host and drops a port that is the scheme's default, which is
 * the whole of what #529 was about. The PATH is kept: a control-plane base may carry a prefix
 * (`http://h/cp`), and two prefixes on one host are two different control planes -- comparing bare
 * `origin`, as #529 first proposed, would hand one's refresh token to the other. Query and fragment
 * are ignored; a base carries neither.
 */
function canonicalControlPlaneUrl(u: string): string | undefined {
  try {
    const url = new URL(u);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.origin + trimTrailingSlashes(url.pathname);
  } catch {
    return undefined;
  }
}

/**
 * Whether two control-plane URLs name the same control plane -- the same login, in other words, so
 * a difference in spelling alone no longer looks like a different deployment (#529). What is NOT the
 * same: a different host, scheme or path prefix, and `localhost` vs `127.0.0.1` (the same host only
 * by convention, and a refresh token is not something to hand over on a convention).
 *
 * Anything `new URL()` cannot parse falls back to the exact compare this replaced, so a string that
 * is not a URL still matches itself and nothing widens by accident.
 */
export function sameControlPlane(a: string, b: string): boolean {
  if (a === b) return true;
  const ca = canonicalControlPlaneUrl(a);
  return ca !== undefined && ca === canonicalControlPlaneUrl(b);
}

export function loadAuth(paths: Paths, controlPlaneUrl: string): CachedAuth | null {
  try {
    const auth = JSON.parse(readFileSync(paths.authFile, 'utf8')) as CachedAuth;
    if (typeof auth.apiToken !== 'string') return null;
    // A token is only ever sent to the control plane that issued it (spec §4.6), but "the same
    // control plane" is about the endpoint, not about how it was typed (#529).
    if (
      typeof auth.controlPlaneUrl !== 'string' ||
      !sameControlPlane(auth.controlPlaneUrl, controlPlaneUrl)
    ) {
      return null;
    }
    return auth;
  } catch {
    return null;
  }
}

/**
 * The control-plane URL of the login stored in `file`, whatever URL it is for -- so a gate that
 * `loadAuth` just refused can say WHICH control plane the login on this machine belongs to, instead
 * of a bare "not logged in" that sends the user to log in again and overwrite it (#529).
 */
export function storedLoginUrl(file: string): string | undefined {
  try {
    const u = (JSON.parse(readFileSync(file, 'utf8')) as { controlPlaneUrl?: unknown })
      .controlPlaneUrl;
    return typeof u === 'string' ? u : undefined;
  } catch {
    return undefined;
  }
}

export function saveAuth(paths: Paths, auth: CachedAuth): void {
  writePrivate(paths.authFile, paths.configDir, JSON.stringify(auth) + '\n');
}

export function clearAuth(paths: Paths): void {
  rmSync(paths.authFile, { force: true });
}

/** The lock two mocactl processes take before refreshing, so only one spends the refresh token. */
export function authLockPath(paths: Paths): string {
  return `${paths.authFile}.lock`;
}

export interface Endpoints {
  controlPlaneUrl?: string;
  harnessUrl?: string;
}

export function normalizeUrl(u?: string): string | undefined {
  const t = u?.trim();
  return t ? trimTrailingSlashes(t) : undefined;
}

/**
 * The endpoints by precedence: the flag, the environment, config.json, and for the control plane,
 * last, the URL of the login on this machine (`loginUrl`, the `auth.json` that `mocactl login
 * --control-plane-url URL` wrote, which remembers no URL in config.json). So a command run right
 * after such a login (`mocactl credentials add`) reaches the control plane it logged in to.
 */
export function resolveEndpoints(
  flags: Endpoints,
  env: NodeJS.ProcessEnv,
  config: TuiConfig,
  loginUrl?: string,
): Endpoints {
  return {
    controlPlaneUrl: normalizeUrl(
      flags.controlPlaneUrl ||
        env.SH_CONTROL_PLANE_URL ||
        config.controlPlaneUrl ||
        (loginUrl && /^https?:\/\//.test(loginUrl) ? loginUrl : undefined),
    ),
    harnessUrl: normalizeUrl(flags.harnessUrl || env.SH_HARNESS_URL || config.harnessUrl),
  };
}
