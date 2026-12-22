import { canonicalSelector, selectorMatches, type Scope } from './credential-scope.js';
import type { CredentialDescriptor } from './credential-store.js';
import { formatDestination, parseDestination } from './egress-destination.js';

/** The credential being written: `hosts` are already canonical, as `parseCredentialBody` returns. */
export interface EgressCandidate {
  name: string;
  hosts: readonly string[];
  /** `undefined` is unscoped, `[]` is dormant (spec §3.2). */
  scope: Scope | undefined;
}

/** One of the owner's sandboxes that is not terminated (spec §3.4). */
export interface LiveSandbox {
  id: string;
  labels: Readonly<Record<string, string>>;
}

export interface EgressConflict {
  /** The destination entry both credentials hold. */
  destination: string;
  /** The name of the credential it clashes with. */
  other: string;
  /** Set when the clash is a live sandbox both scopes match, not a shared selector. */
  sandbox?: string;
}

/** A stored destination in normalized form; a legacy or corrupt entry compares as written. */
export function normalizeStored(h: string): string {
  try {
    return formatDestination(parseDestination(h));
  } catch {
    return h;
  }
}

/**
 * The first of `others` (in the order given) that `c` may not coexist with, or null (spec §3.4).
 * Only `sandbox-egress` credentials of another name that hold an identical destination entry count.
 * Two unscoped ones always clash. Two scoped ones clash on a shared selector or when a live sandbox
 * matches a selector of each. A scoped one beside an unscoped one never clash, and a dormant one
 * (no selectors) has nothing to share or match, so it never clashes.
 */
export function egressConflict(
  c: EgressCandidate,
  others: readonly CredentialDescriptor[],
  live: readonly LiveSandbox[],
): EgressConflict | null {
  const sorted = [...live].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const o of others) {
    if (o.consumer !== 'sandbox-egress' || o.name === c.name) continue;
    const held = new Set(o.destination.hosts.map(normalizeStored));
    const destination = c.hosts.find((h) => held.has(h));
    if (destination === undefined) continue;
    const mineScope = c.scope;
    const theirScope = o.scope;
    if (mineScope == null) {
      if (theirScope == null) return { destination, other: o.name };
      continue;
    }
    if (theirScope == null) continue;
    const mine = new Set(mineScope.map(canonicalSelector));
    if (theirScope.some((s) => mine.has(canonicalSelector(s))))
      return { destination, other: o.name };
    const hit = sorted.find(
      (sb) =>
        mineScope.some((s) => selectorMatches(s, sb.labels)) &&
        theirScope.some((s) => selectorMatches(s, sb.labels)),
    );
    if (hit) return { destination, other: o.name, sandbox: hit.id };
  }
  return null;
}
