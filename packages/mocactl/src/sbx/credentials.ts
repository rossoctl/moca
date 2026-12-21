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
import { formatScope, sameScope, sameSelector, selectorMatches } from './credential-scope.js';
import type { ResolvedTarget } from './credential-target.js';
import { PRESETS } from './presets.js';
import { repoId, repoRoot } from './push.js';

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
  let listed: CredentialDescriptor[] = [];
  if (o.target) {
    if (o.target.warning) c.io.err(`sbx: ${o.target.warning}`);
    // Before the secret is read: a control plane without scopes must never be handed it.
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
    // A PUT replaces the whole credential, scope included: say so when that changes who gets it.
    const before = listed.find((d) => d.name === w.name);
    if (o.target && before && !sameScope(before.scope, [o.target.selector])) {
      c.io.err(
        `sbx: replacing the scope of '${sanitizeRemote(w.name)}' (${showScope(before.scope)}) with ${shown(o.target.selector)}`,
      );
    }
    try {
      await c.api.putCredential(
        w.name,
        o.target ? { ...w.req, scope: [o.target.selector] } : w.req,
      );
    } catch (err) {
      const code = credentialFailure(c, err);
      if (stored.length > 0) {
        // With a target, what was stored is checked next and deleted if it lost its scope.
        c.io.err(
          `sbx: stored ${stored.map((s) => sanitizeRemote(s.name)).join(', ')}, but not ${sanitizeRemote(w.name)}; ` +
            (o.target
              ? 'what was stored is kept only if it reads back with its scope'
              : 'nothing is rolled back') +
            ': fix the cause and re-run the same command',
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
export async function listCredentials(c: SbxCtx, cwd: string): Promise<number> {
  // Outside a git worktree nothing is marked; the list still works.
  let thisProject: string | undefined;
  try {
    thisProject = await repoId(await repoRoot(cwd));
  } catch {
    thisProject = undefined;
  }
  return cmdCredentials(c.rt, c.io, {
    json: c.json,
    signal: c.signal,
    readiness: 'cp',
    onError: (err) => credentialFailure(c, err),
    scopeColumn: thisProject === undefined ? {} : { thisProject },
  });
}

export const deleteCredential = (c: SbxCtx, name: string): Promise<number> =>
  cmdCredentialDelete(c.rt, c.io, {
    name,
    json: c.json,
    signal: c.signal,
    readiness: 'cp',
    onError: (err) => credentialFailure(c, err),
  });

/** What a scope edit decides, from the scope it read: send this one, or stop with this exit. */
type ScopeEdit = { scope: CredentialSelector[] | null } | { exit: number };

/**
 * Reads `name`, lets `edit` choose the new scope, and sends it with `expect` set to what was read,
 * so a change made in between is a `scope_changed` and not a lost update. One `scope_changed` is
 * read again and retried; the second is the server's to explain. Returns the answered descriptor,
 * or the exit code.
 */
async function editScope(
  c: SbxCtx,
  name: string,
  edit: (current: CredentialSelector[] | null, attempt: number) => Promise<ScopeEdit> | ScopeEdit,
): Promise<CredentialDescriptor | number> {
  const n = sanitizeRemote(name);
  for (let attempt = 0; ; attempt++) {
    let listed: CredentialDescriptor[];
    try {
      listed = await c.api.listCredentials();
    } catch (err) {
      return credentialFailure(c, err);
    }
    const d = listed.find((x) => x.name === name);
    if (!d) {
      c.io.err(`sbx: no credential '${n}'`);
      return SBX_EXIT.usage;
    }
    if (!('scope' in d)) {
      c.io.err(`sbx: ${SCOPES_UNSUPPORTED}`);
      return SBX_EXIT.usage;
    }
    const current = d.scope ?? null;
    const next = await edit(current, attempt);
    if ('exit' in next) return next.exit;
    try {
      return await c.api.updateCredentialScope(name, { scope: next.scope, expect: current });
    } catch (err) {
      const code = scopeWriteFailure(c, n, err, attempt);
      if (code !== undefined) return code;
    }
  }
}

/** One failed PATCH, in words; undefined means "read again and retry". */
function scopeWriteFailure(
  c: SbxCtx,
  n: string,
  err: unknown,
  attempt: number,
): number | undefined {
  if (err instanceof ApiError && err.status === 409 && err.code === 'scope_changed') {
    if (attempt === 0) return undefined;
    c.io.err(
      `sbx: credential '${n}': ${sanitizeRemote(err.message)}; its scope is unchanged, run the command again`,
    );
    return SBX_EXIT.failed;
  }
  if (err instanceof ApiError && err.status === 404 && err.code === 'credential_not_found') {
    c.io.err(`sbx: no credential '${n}' (deleted while its scope was being changed)`);
    return SBX_EXIT.usage;
  }
  // The list answered, so egress is on: a route that is not there is a control plane without scopes.
  if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') {
    c.io.err(`sbx: ${SCOPES_UNSUPPORTED}`);
    return SBX_EXIT.usage;
  }
  const code = credentialFailure(c, err);
  // A 4xx is a refusal and wrote nothing; no answer, or a server error, may have landed.
  const unanswered = !(err instanceof ApiError) || err.status === 0 || err.status >= 500;
  if (unanswered) {
    c.io.err(
      `sbx: credential '${n}': its scope may or may not have changed: run 'mocactl sbx credentials list' to check`,
    );
  }
  return code;
}

/**
 * The descriptor's scope as `--json` prints it, or `text`. An answer without a `scope` key says
 * nothing of the scope now, so nothing is claimed (`--json` omits it rather than print `null`,
 * which would read as every sandbox).
 */
function printScope(c: SbxCtx, name: string, d: CredentialDescriptor, text: string): void {
  const known = 'scope' in d;
  if (c.json) c.io.out(JSON.stringify(known ? { name, scope: d.scope ?? null } : { name }) + '\n');
  else if (known) c.io.err(text);
  else {
    c.io.err(
      `credential '${sanitizeRemote(name)}': scope changed, but the answer did not say to what: run 'mocactl sbx credentials list' to check`,
    );
  }
}

/** A scope as printed: label values come from the control plane (or a user), so no control characters. */
const showScope = (scope: CredentialSelector[] | null | undefined): string =>
  sanitizeRemote(formatScope(scope));
const shown = (s: CredentialSelector): string => showScope([s]);

/** `--json` on a path that writes nothing: the scope as read, as `policy apply`'s preview does. */
function printUnchanged(
  c: SbxCtx,
  name: string,
  scope: CredentialSelector[] | null,
  more: Record<string, unknown> = {},
): void {
  if (c.json) c.io.out(JSON.stringify({ name, scope, ...more }) + '\n');
}

/** `mocactl sbx credentials grant NAME [TARGET] [--only [--yes]]`. */
export async function grantCredential(
  c: SbxCtx,
  name: string,
  t: ResolvedTarget,
  o: { only: boolean; yes: boolean },
): Promise<number> {
  const n = sanitizeRemote(name);
  if (t.warning) c.io.err(`sbx: ${t.warning}`);
  const r = await editScope(c, name, async (current, attempt) => {
    if (current === null) {
      if (!o.only) {
        c.io.err(
          `sbx: credential '${n}' already reaches every sandbox: store a second credential for the stronger token with a target (it takes precedence where it applies), or run 'grant ${n} --only' to restrict this one`,
        );
        return { exit: SBX_EXIT.usage };
      }
      // Narrowing is what the user is told before it is done: who stops getting the credential.
      let losing: { id: string; name: string | null }[] = [];
      if (attempt === 0) {
        try {
          losing = (await c.api.listSandboxes()).filter(
            (s) => s.state === 'ready' && !selectorMatches(t.selector, s.labels ?? {}),
          );
        } catch (err) {
          return { exit: failed(c, err) };
        }
        const words = losing.map(
          (s) => `${sanitizeRemote(s.id)}${s.name ? ` (${sanitizeRemote(s.name)})` : ''}`,
        );
        c.io.err(
          losing.length === 0
            ? `sbx: no sandbox of yours would stop getting '${n}'`
            : `sbx: '${n}' would stop reaching ${losing.length} of your sandboxes: ${words.join(', ')}`,
        );
      }
      if (!o.yes) {
        printUnchanged(c, name, current, {
          written: false,
          losing: losing.map((s) => sanitizeRemote(s.id)),
        });
        c.io.err('sbx: preview: no scope changed: run again with --yes to write it');
        return { exit: SBX_EXIT.ok };
      }
      return { scope: [t.selector] };
    }
    if (current.some((s) => sameSelector(s, t.selector))) {
      printUnchanged(c, name, current);
      c.io.err(`sbx: credential '${n}' already has ${shown(t.selector)}`);
      return { exit: SBX_EXIT.ok };
    }
    return { scope: [...current, t.selector] };
  });
  if (typeof r === 'number') return r;
  printScope(c, name, r, `credential '${n}' now reaches ${showScope(r.scope)}`);
  return SBX_EXIT.ok;
}

/** `mocactl sbx credentials revoke NAME [TARGET]`: scopes are allow-lists, so this removes one entry. */
export async function revokeCredential(
  c: SbxCtx,
  name: string,
  t: ResolvedTarget,
): Promise<number> {
  const n = sanitizeRemote(name);
  if (t.warning) c.io.err(`sbx: ${t.warning}`);
  const r = await editScope(c, name, (current) => {
    if (current === null) {
      c.io.err(
        `sbx: credential '${n}' reaches every sandbox and scopes have no deny entries: run 'grant ${n} --only' with each target that should keep it`,
      );
      return { exit: SBX_EXIT.usage };
    }
    if (!current.some((s) => sameSelector(s, t.selector))) {
      // Another selector may still cover the target: removing nothing must not read as "revoked".
      const labels = t.labels ?? t.selector;
      const via = current.find((s) => selectorMatches(s, labels));
      if (via) {
        c.io.err(
          `sbx: credential '${n}' still applies through ${shown(via)}: revoke that one instead`,
        );
        return { exit: SBX_EXIT.usage };
      }
      printUnchanged(c, name, current);
      c.io.err(`sbx: credential '${n}' was not granted to ${shown(t.selector)}`);
      return { exit: SBX_EXIT.ok };
    }
    // Removing the entry must also stop the credential reaching the target, or it changes nothing
    // the user asked for: name the selector that still covers it.
    const rest = current.filter((s) => !sameSelector(s, t.selector));
    const still = rest.find((s) => selectorMatches(s, t.labels ?? t.selector));
    if (still) {
      c.io.err(
        `sbx: credential '${n}' still applies through ${shown(still)}: revoke that one instead`,
      );
      return { exit: SBX_EXIT.usage };
    }
    return { scope: rest };
  });
  if (typeof r === 'number') return r;
  printScope(
    c,
    name,
    r,
    r.scope != null && r.scope.length === 0
      ? `credential '${n}' now reaches no sandbox; 'mocactl sbx credentials delete ${n}' removes it`
      : `credential '${n}' now reaches ${showScope(r.scope)}`,
  );
  return SBX_EXIT.ok;
}

/** `mocactl sbx credentials scope NAME --all`: every sandbox again. */
export async function scopeAllCredential(c: SbxCtx, name: string): Promise<number> {
  const n = sanitizeRemote(name);
  const r = await editScope(c, name, () => ({ scope: null }));
  if (typeof r === 'number') return r;
  printScope(c, name, r, `credential '${n}' now reaches every sandbox`);
  return SBX_EXIT.ok;
}
