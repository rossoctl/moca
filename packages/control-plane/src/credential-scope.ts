/**
 * The scope of a sandbox-egress credential (#1411): a list of label selectors. The credential
 * applies to a sandbox whose labels satisfy ANY selector; a selector is satisfied when the sandbox
 * carries every one of its key/value pairs. No scope at all (`undefined` in descriptors, `null` on
 * the wire) means every sandbox; an empty list means none.
 *
 * Selectors use the sandbox label grammar (sandbox-labels.ts). Refusals name the rule, never the
 * value: a label value is user-supplied and may be a secret in disguise.
 */
import { CpError } from './errors.js';
import { LABEL_KEY_RE, MAX_LABELS, MAX_LABEL_BYTES } from './sandbox-labels.js';

export type Selector = Readonly<Record<string, string>>;
/** An in-memory scope; "unscoped" is `undefined` in descriptors and `null` on the wire. */
export type Scope = readonly Selector[];

export const MAX_SCOPE_SELECTORS = 16;

const refuse = (message: string): never => {
  throw new CpError('invalid_request', message);
};

const sortedEntries = (s: Selector): [string, string][] =>
  Object.entries(s).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** The selector as a string that is equal exactly when the selectors are (keys sorted). */
export function canonicalSelector(s: Selector): string {
  return JSON.stringify(sortedEntries(s));
}

function parseSelector(raw: unknown): Selector {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return refuse('each scope selector must be an object of label pairs');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_LABELS) {
    return refuse(`each scope selector must have between 1 and ${MAX_LABELS} label pairs`);
  }
  for (const [k, v] of entries) {
    if (!LABEL_KEY_RE.test(k)) {
      return refuse(`scope label keys must match ${LABEL_KEY_RE}`);
    }
    if (typeof v !== 'string' || Buffer.byteLength(v) > MAX_LABEL_BYTES) {
      return refuse(`scope label values must be strings of at most ${MAX_LABEL_BYTES} bytes`);
    }
  }
  return Object.fromEntries(sortedEntries(raw as Selector));
}

/** Validates a wire scope and returns it canonical (keys sorted); `null`/`undefined` is unscoped. */
export function parseScope(raw: unknown): Scope | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length > MAX_SCOPE_SELECTORS) {
    return refuse(`scope must be an array of at most ${MAX_SCOPE_SELECTORS} selectors`);
  }
  const out = raw.map(parseSelector);
  if (new Set(out.map(canonicalSelector)).size !== out.length) {
    return refuse('scope lists the same selector twice');
  }
  return out;
}

/** The same scope: unscoped (`null` or `undefined`) equals unscoped, else the same selector set. */
export function sameScope(a: Scope | null | undefined, b: Scope | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  const ca = new Set(a.map(canonicalSelector));
  const cb = new Set(b.map(canonicalSelector));
  return ca.size === cb.size && [...ca].every((c) => cb.has(c));
}

export function selectorMatches(s: Selector, labels: Readonly<Record<string, string>>): boolean {
  return Object.entries(s).every(([k, v]) => Object.hasOwn(labels, k) && labels[k] === v);
}

/** Whether a credential with this scope applies to a sandbox with these labels. */
export function scopeApplies(
  scope: Scope | null | undefined,
  labels: Readonly<Record<string, string>>,
): boolean {
  return scope == null || scope.some((s) => selectorMatches(s, labels));
}

/** A human rendering: `all`, `none`, or `k=v,k=v; k=v` with selectors in canonical order. */
export function formatScope(scope: Scope | null | undefined): string {
  if (scope == null) return 'all';
  if (scope.length === 0) return 'none';
  return [...scope]
    .sort((a, b) => {
      const ca = canonicalSelector(a);
      const cb = canonicalSelector(b);
      return ca < cb ? -1 : ca > cb ? 1 : 0;
    })
    .map((s) =>
      sortedEntries(s)
        .map(([k, v]) => `${k}=${v}`)
        .join(','),
    )
    .join('; ');
}
