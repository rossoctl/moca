/**
 * Client-side rules for a sandbox-egress credential's scope (#1411). They mirror the control
 * plane's credential-scope.ts and sandbox-labels.ts so a bad selector is refused before the
 * request. A scope is a list of label selectors; `null` is every sandbox, `[]` none.
 *
 * Refusals name the rule, never the value: a label value is user-supplied.
 */
import type { CredentialSelector } from '../api/types.js';

export const LABEL_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const MAX_LABELS = 16;
export const MAX_LABEL_BYTES = 256;

const sortedEntries = (s: CredentialSelector): [string, string][] =>
  Object.entries(s).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** Why the selector is not acceptable, or undefined when it is. */
export function selectorProblem(s: CredentialSelector): string | undefined {
  const entries = Object.entries(s);
  if (entries.length === 0 || entries.length > MAX_LABELS) {
    return `each scope selector must have between 1 and ${MAX_LABELS} label pairs`;
  }
  for (const [k, v] of entries) {
    if (!LABEL_KEY_RE.test(k)) return `scope label keys must match ${LABEL_KEY_RE}`;
    if (typeof v !== 'string' || Buffer.byteLength(v) > MAX_LABEL_BYTES) {
      return `scope label values must be strings of at most ${MAX_LABEL_BYTES} bytes`;
    }
  }
  return undefined;
}

/** Why a `--label key=value` list was refused, and the one entry that was. */
export type LabelRefusal = { refused: 'malformed' | 'key' | 'duplicate'; key?: string; at: string };

/**
 * `--label key=value ...` as a label map, for `create` and a credential's target alike. Each key is
 * checked before it is used (so `__proto__` is refused, not silently dropped as a property
 * assignment would), and a key given twice is refused rather than the last one winning: either
 * would make a stored scope wider than what was typed. The caller words the refusal: a label
 * value is the user's and only some callers may echo it.
 */
export function parseLabelPairs(
  raw: readonly string[],
): { labels: Record<string, string> } | LabelRefusal {
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const l of raw) {
    const m = /^([^=]+)=(.*)$/s.exec(l);
    if (!m) return { refused: 'malformed', at: l };
    const key = m[1]!;
    if (!LABEL_KEY_RE.test(key)) return { refused: 'key', key, at: l };
    if (seen.has(key)) return { refused: 'duplicate', key, at: l };
    seen.add(key);
    pairs.push([key, m[2]!]);
  }
  return { labels: Object.fromEntries(pairs) };
}

/** The selector as a string that is equal exactly when the selectors are (keys sorted). */
export function canonicalSelector(s: CredentialSelector): string {
  return JSON.stringify(sortedEntries(s));
}

export function sameSelector(a: CredentialSelector, b: CredentialSelector): boolean {
  return canonicalSelector(a) === canonicalSelector(b);
}

/** The same scope: unscoped (`null` or `undefined`) equals unscoped, else the same selector set. */
export function sameScope(
  a: CredentialSelector[] | null | undefined,
  b: CredentialSelector[] | null | undefined,
): boolean {
  if (a == null || b == null) return a == null && b == null;
  const ca = new Set(a.map(canonicalSelector));
  const cb = new Set(b.map(canonicalSelector));
  return ca.size === cb.size && [...ca].every((c) => cb.has(c));
}

/**
 * A human rendering: `all`, `none`, or `k=v,k=v; k=v` with selectors in canonical order.
 * `suffix` adds text after one selector (the list's "this worktree" mark).
 */
export function formatScope(
  scope: CredentialSelector[] | null | undefined,
  suffix?: (s: CredentialSelector) => string,
): string {
  if (scope == null) return 'all';
  if (scope.length === 0) return 'none';
  return [...scope]
    .sort((a, b) => {
      const ca = canonicalSelector(a);
      const cb = canonicalSelector(b);
      return ca < cb ? -1 : ca > cb ? 1 : 0;
    })
    .map(
      (s) =>
        sortedEntries(s)
          .map(([k, v]) => `${k}=${v}`)
          .join(',') + (suffix?.(s) ?? ''),
    )
    .join('; ');
}

export function selectorMatches(s: CredentialSelector, labels: Record<string, string>): boolean {
  return Object.entries(s).every(([k, v]) => Object.hasOwn(labels, k) && labels[k] === v);
}
