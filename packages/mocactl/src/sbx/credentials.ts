import { ApiError } from '../api/errors.js';
import type {
  CredentialBinding,
  CredentialDescriptor,
  CredentialSelector,
  PutCredentialRequest,
} from '../api/types.js';
import { CREDENTIAL_NAME, descriptionProblem, secretFromStdin } from '../core/credential-checks.js';
import { sanitizeRemote } from '../core/sanitize.js';
import { cmdCredentialDelete, cmdCredentials } from '../headless.js';
import { SBX_EXIT, failed, type SbxCtx } from './commands.js';
import { sameScope } from './credential-scope.js';
import type { ResolvedTarget } from './credential-target.js';
import { PRESETS } from './presets.js';

interface PresetCredential {
  /** '' for the first; appended as NAME-<suffix> otherwise. */
  suffix: string;
  /** A kind of the control plane's registry. */
  kind: string;
  /** host[:port][/prefix], as the control plane parses them. */
  destinations: string[];
  binding?: CredentialBinding | CredentialBinding[];
  /** Secret fields the preset fills in. */
  fixed: Record<string, string>;
  /** The one field read from stdin. */
  stdinField: string;
}

export interface Preset {
  id: string;
  description: string;
  hint: string;
  credentials: PresetCredential[];
}

export const NOT_OFFERED =
  'this sandbox service does not offer egress credentials (ask its operator to enable SBX_EGRESS_CREDENTIALS)';

export function presetById(id: string, catalog: readonly Preset[] = PRESETS): Preset | undefined {
  return catalog.find((p) => p.id === id);
}

/** The credentials a preset writes, in order: `NAME`, then `NAME-<suffix>`. */
export function expandPreset(
  preset: Preset,
  name: string,
  stdinValue: string,
): { name: string; req: PutCredentialRequest }[] {
  if (new Set(preset.credentials.map((c) => c.stdinField)).size > 1) {
    throw new Error(
      `preset "${preset.id}" mixes stdin fields; every credential in a preset must share one stdinField`,
    );
  }
  return preset.credentials.map((c) => ({
    name: c.suffix ? `${name}-${c.suffix}` : name,
    req: {
      kind: c.kind,
      consumer: 'sandbox-egress',
      destination: { hosts: [...c.destinations] },
      ...(c.binding !== undefined ? { binding: c.binding } : {}),
      secret: { ...c.fixed, [c.stdinField]: stdinValue },
    },
  }));
}

/**
 * One failure of a credentials route, in `mocactl sbx`'s words. The unmounted route (egress off)
 * and a destination held elsewhere are the user's to act on (exit 2); the rest is `failed`'s.
 */
function credentialFailure(c: SbxCtx, err: unknown): number {
  if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') {
    c.io.err(`sbx: ${NOT_OFFERED}`);
    return SBX_EXIT.usage;
  }
  if (err instanceof ApiError && err.status === 409 && err.code === 'destination_conflict') {
    c.io.err(`sbx: ${sanitizeRemote(err.message)}`);
    return SBX_EXIT.usage;
  }
  return failed(c, err);
}

export interface AddOptions {
  name: string;
  preset?: string;
  hosts: string[];
  kind?: string;
  /** The secret comes only from stdin, never argv. */
  readStdin: () => Promise<string>;
  stdinIsTTY: boolean;
  /** The sandboxes the credential reaches (#1411); absent, the write sends no `scope` at all. */
  target?: ResolvedTarget;
}

/** What is wrong with the arguments, before stdin is read or a request made. */
export function addProblem(
  o: AddOptions,
  catalog: readonly Preset[] = PRESETS,
): string | undefined {
  if (!CREDENTIAL_NAME.test(o.name))
    return 'name: lower-case letters, digits and dashes, 1-40 characters';
  if (o.preset !== undefined) {
    if (o.hosts.length > 0 || o.kind !== undefined) {
      return '--preset fixes the hosts and the kind: do not pass --host or --kind with it';
    }
    const p = presetById(o.preset, catalog);
    if (!p) {
      return `unknown preset '${sanitizeRemote(o.preset)}'; known: ${catalog.map((x) => x.id).join(', ')}`;
    }
    const long = p.credentials
      .map((c) => (c.suffix ? `${o.name}-${c.suffix}` : o.name))
      .find((n) => !CREDENTIAL_NAME.test(n));
    return long
      ? `name: ${long} would be longer than 40 characters; use a shorter name`
      : undefined;
  }
  if (o.hosts.length === 0)
    return 'credentials add needs --host DEST (host[:port][/prefix]) or --preset ID';
  return descriptionProblem({
    name: o.name,
    kind: o.kind ?? 'bearer',
    consumer: 'sandbox-egress',
    hosts: o.hosts.join(','),
  });
}

export const SCOPES_UNSUPPORTED = 'this control plane does not support credential scopes';

/**
 * Whether the control plane keeps credential scopes, proven before a scoped secret is sent: an
 * older one would store it unscoped, for every sandbox. A listed credential answers by its `scope`
 * key; otherwise a no-op `PATCH` on `name` does, and only `credential_not_found` (the route of a
 * control plane with scopes, for a name it does not hold) counts as support. Any other answer,
 * `not_found` and a harness profile's `invalid_request` included, is unsupported (no PUT is sent).
 */
export async function scopeSupport(
  c: SbxCtx,
  name: string,
  listed: CredentialDescriptor[],
): Promise<true | number> {
  const unsupported = (): number => {
    c.io.err(`sbx: ${SCOPES_UNSUPPORTED}; nothing was stored`);
    return SBX_EXIT.usage;
  };
  const known = listed.find((d) => d.name === name);
  if (known) return 'scope' in known ? true : unsupported();
  try {
    await c.api.updateCredentialScope(name, { scope: null, expect: null });
    // A name that did not exist cannot have been updated: an answer that says it did is no proof.
    return unsupported();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && err.code === 'credential_not_found') {
      return true;
    }
    // Any other answer is not the route's own: no support proven. No answer at all (the network)
    // and a refused login are the failures `failed` words.
    // A server that is down or busy (5xx, 429) proves nothing either way: that is a failure too.
    if (
      err instanceof ApiError &&
      err.status > 0 &&
      err.status !== 401 &&
      err.status !== 403 &&
      err.status !== 429 &&
      err.status < 500
    ) {
      return unsupported();
    }
    return failed(c, err);
  }
}

/** `mocactl sbx credentials add`. Returns the exit code. */
export async function addCredential(
  c: SbxCtx,
  o: AddOptions,
  catalog: readonly Preset[] = PRESETS,
): Promise<number> {
  const bad = addProblem(o, catalog);
  if (bad) {
    c.io.err(`sbx: ${bad}`);
    return SBX_EXIT.usage;
  }
  if (o.stdinIsTTY) {
    c.io.err(
      'sbx: pipe the secret on stdin, e.g. `printf %s "$TOKEN" | mocactl sbx credentials add …`',
    );
    return SBX_EXIT.usage;
  }
  const preset = o.preset !== undefined ? presetById(o.preset, catalog) : undefined;
  if (o.target) {
    if (o.target.warning) c.io.err(`sbx: ${o.target.warning}`);
    // Before the secret is read: a control plane without scopes must never be handed it.
    let listed: CredentialDescriptor[];
    try {
      listed = await c.api.listCredentials();
    } catch (err) {
      return credentialFailure(c, err);
    }
    const supported = await scopeSupport(c, o.name, listed);
    if (supported !== true) return supported;
  }
  c.io.err('reading the secret from stdin…');
  let text: string;
  try {
    text = await o.readStdin();
  } catch (err) {
    return failed(c, err);
  }
  let writes: { name: string; req: PutCredentialRequest }[];
  if (preset) {
    // One stdin, one value: each credential reads it as its own stdinField.
    const read = secretFromStdin(
      preset.credentials[0]!.kind,
      text,
      preset.credentials[0]!.stdinField,
    );
    if ('problem' in read) {
      c.io.err(`sbx: ${read.problem}`);
      return SBX_EXIT.usage;
    }
    writes = expandPreset(preset, o.name, Object.values(read.secret)[0]!);
  } else {
    const kind = o.kind ?? 'bearer';
    const read = secretFromStdin(kind, text);
    if ('problem' in read) {
      c.io.err(`sbx: ${read.problem}`);
      return SBX_EXIT.usage;
    }
    writes = [
      {
        name: o.name,
        req: {
          kind,
          consumer: 'sandbox-egress',
          destination: { hosts: o.hosts },
          secret: read.secret,
        },
      },
    ];
  }
  const stored: { name: string; hosts: string[] }[] = [];
  for (const w of writes) {
    try {
      await c.api.putCredential(
        w.name,
        o.target ? { ...w.req, scope: [o.target.selector] } : w.req,
      );
    } catch (err) {
      const code = credentialFailure(c, err);
      if (stored.length > 0) {
        c.io.err(
          `sbx: stored ${stored.map((s) => sanitizeRemote(s.name)).join(', ')}, but not ${sanitizeRemote(w.name)}; ` +
            'nothing is rolled back: fix the cause and re-run the same command',
        );
        // What was stored must still be scoped as sent, or it reaches every sandbox.
        if (o.target) await rollBackUnscoped(c, stored, [o.target.selector]);
      }
      return code;
    }
    stored.push({ name: w.name, hosts: w.req.destination.hosts });
    c.io.err(
      `stored credential ${sanitizeRemote(w.name)} for ${w.req.destination.hosts.map(sanitizeRemote).join(', ')}`,
    );
  }
  if (o.target && (await rollBackUnscoped(c, stored, [o.target.selector]))) return SBX_EXIT.failed;
  if (c.json) {
    c.io.out(
      JSON.stringify({ credentials: stored.map((s) => ({ ...s, status: 'stored' })) }) + '\n',
    );
  }
  if (preset) c.io.err(preset.hint);
  return SBX_EXIT.ok;
}

/**
 * After a scoped write: each credential written must read back with the scope sent. One that does
 * not (a control plane that dropped the key) would reach every sandbox, so it is deleted; one that
 * is not listed cannot be verified, so it is deleted too. Returns
 * whether any was.
 */
async function rollBackUnscoped(
  c: SbxCtx,
  stored: { name: string }[],
  sent: CredentialSelector[],
): Promise<boolean> {
  let now: CredentialDescriptor[];
  try {
    now = await c.api.listCredentials();
  } catch (err) {
    failed(c, err);
    for (const s of stored) {
      const n = sanitizeRemote(s.name);
      c.io.err(
        `sbx: could not confirm '${n}' was stored with its scope: run 'mocactl sbx credentials list' to check, or 'mocactl sbx credentials delete ${n}'`,
      );
    }
    return true;
  }
  let rolledBack = false;
  for (const s of stored) {
    const d = now.find((x) => x.name === s.name);
    if (d && sameScope(d.scope, sent)) continue;
    rolledBack = true;
    const n = sanitizeRemote(s.name);
    try {
      await c.api.deleteCredential(s.name);
    } catch (err) {
      // Not there to delete is as good as deleted, when it was not there to begin with.
      if (!(d === undefined && err instanceof ApiError && err.status === 404)) {
        failed(c, err);
        c.io.err(
          `sbx: the control plane stored '${n}' without its scope and deleting it failed: run 'mocactl sbx credentials delete ${n}'`,
        );
        continue;
      }
    }
    c.io.err(
      d
        ? `sbx: the control plane stored '${n}' without its scope; deleted it`
        : `sbx: could not confirm '${n}' was stored with its scope; deleted it`,
    );
  }
  return rolledBack;
}

/** `mocactl sbx credentials presets`: local, no login, no stdin. */
export function listPresets(
  c: Pick<SbxCtx, 'io' | 'json'>,
  catalog: readonly Preset[] = PRESETS,
): number {
  const rows = catalog.map((p) => ({
    id: p.id,
    description: p.description,
    destinations: p.credentials.flatMap((x) => x.destinations),
  }));
  if (c.json) {
    c.io.out(JSON.stringify({ presets: rows }) + '\n');
    return SBX_EXIT.ok;
  }
  const w = Math.max(...rows.map((r) => r.id.length));
  for (const r of rows) {
    c.io.out(`${r.id.padEnd(w)}  ${r.description}  (${r.destinations.join(', ')})\n`);
  }
  return SBX_EXIT.ok;
}

/** `mocactl sbx credentials list` and `delete NAME`: the MOCA commands on the sandbox login. */
export const listCredentials = (c: SbxCtx): Promise<number> =>
  cmdCredentials(c.rt, c.io, {
    json: c.json,
    signal: c.signal,
    readiness: 'cp',
    onError: (err) => credentialFailure(c, err),
  });

export const deleteCredential = (c: SbxCtx, name: string): Promise<number> =>
  cmdCredentialDelete(c.rt, c.io, {
    name,
    json: c.json,
    signal: c.signal,
    readiness: 'cp',
    onError: (err) => credentialFailure(c, err),
  });
