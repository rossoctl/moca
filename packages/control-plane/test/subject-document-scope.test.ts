import { describe, expect, it } from 'vitest';
import type { Scope } from '../src/credential-scope.js';
import type { StoredCredential } from '../src/credential-store.js';
import { CpError } from '../src/errors.js';
import { hostMatches, parseDestination } from '../src/egress-destination.js';
import {
  describeAll,
  emptyDocument,
  readCredential,
  withCredential,
  withScope,
  type SubjectDocument,
} from '../src/subject-document.js';
import { ALICE, cred, newKek } from './helpers/store-contract.js';

const keks = [newKek()];
const HOSTS = ['github.com', 'api.github.com'];
// The body parser does not take a scope yet (that is the handler task), so set it on the descriptor.
const scoped = (
  name = 'gh',
  hosts = HOSTS,
  scope: Scope = [{ project: 'p1' }],
): StoredCredential => {
  const c = cred(name, { destination: { hosts } });
  return { ...c, descriptor: { ...c.descriptor, scope } };
};
const entryOf = (doc: SubjectDocument, name = 'gh') => doc.credentials[name] as any;
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof CpError ? e.code : 'other';
  }
  return undefined;
};

// Today's reader, copied verbatim from main (subject-document.ts parseEntry and the step-3 host loop of
// egress-handlers.ts): the code an OLDER control-plane replica runs over a document a newer one wrote.
function legacyParseEntry(name: string, entry: unknown): any {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isRecord(entry) || typeof entry.sealed !== 'string') return null;
  const d = entry.descriptor;
  if (
    !isRecord(d) ||
    d.name !== name ||
    typeof d.kind !== 'string' ||
    typeof d.consumer !== 'string' ||
    !isRecord(d.destination) ||
    !Array.isArray(d.destination.hosts) ||
    !(isRecord(d.binding) || Array.isArray(d.binding))
  ) {
    return null;
  }
  return {
    descriptor: {
      name,
      kind: d.kind,
      consumer: d.consumer,
      destination: { hosts: d.destination.hosts as string[] },
      binding: d.binding,
      endpoint: typeof d.endpoint === 'string' ? d.endpoint : null,
    },
    sealed: entry.sealed,
  };
}
function legacyElements(doc: SubjectDocument, requested: string): unknown[] {
  const elements: unknown[] = [];
  for (const [name, raw] of Object.entries(doc.credentials)) {
    const d = legacyParseEntry(name, raw)?.descriptor;
    if (!d) continue;
    if (d.consumer !== 'sandbox-egress') continue;
    for (const entry of d.destination.hosts) {
      let dest;
      try {
        dest = parseDestination(entry);
      } catch {
        continue;
      }
      if (!hostMatches(dest.host, requested)) continue;
      elements.push({ name: d.name, port: dest.port, pathPrefix: dest.pathPrefix, descriptor: d });
    }
  }
  return elements;
}

describe('scoped entries in the subject document', () => {
  it('round-trips a scoped credential and stores it in the split form', () => {
    const doc = withCredential(emptyDocument(), keks, ALICE, scoped());
    const [d] = describeAll(doc);
    expect(d!.destination.hosts).toEqual(HOSTS);
    expect(d!.scope).toEqual([{ project: 'p1' }]);
    const raw = entryOf(doc);
    expect(raw.descriptor.destination.hosts).toEqual([]);
    expect(raw.descriptor).not.toHaveProperty('scope');
    expect(raw.scoped).toEqual({ hosts: HOSTS, scope: [{ project: 'p1' }] });
    const read = readCredential(doc, keks, ALICE, 'gh');
    expect(read!.descriptor.scope).toEqual([{ project: 'p1' }]);
    expect(read!.secret).toEqual({ token: 'ghp-fake' });
  });

  it('round-trips a dormant scope ([]) as scoped, not unscoped', () => {
    const doc = withCredential(emptyDocument(), keks, ALICE, scoped('gh', HOSTS, []));
    expect(entryOf(doc).scoped).toEqual({ hosts: HOSTS, scope: [] });
    expect(describeAll(doc)[0]!.scope).toEqual([]);
  });

  it('writes an unscoped credential with no scoped key and the hosts in place', () => {
    const c = cred('gh', { destination: { hosts: HOSTS } });
    const doc = withCredential(emptyDocument(), keks, ALICE, c);
    const raw = entryOf(doc);
    expect(Object.keys(raw).sort()).toEqual(['descriptor', 'sealed']);
    expect(raw.descriptor).toEqual(c.descriptor);
    expect(describeAll(doc)[0]!.scope).toBeUndefined();
  });

  it('shows an older reader a descriptor with no hosts, hence no element for the host', () => {
    const doc = withCredential(emptyDocument(), keks, ALICE, scoped());
    expect(legacyParseEntry('gh', entryOf(doc)).descriptor.destination.hosts).toEqual([]);
    expect(legacyElements(doc, 'github.com')).toEqual([]);
    expect(legacyElements(doc, 'api.github.com')).toEqual([]);
  });

  it('keep mode: a stored scoped entry keeps its scope and takes the request hosts', () => {
    const stored = withCredential(emptyDocument(), keks, ALICE, scoped());
    const rotated = cred('gh', { destination: { hosts: ['github.com'] } });
    const doc = withCredential(stored, keks, ALICE, rotated, { keepScope: true });
    const raw = entryOf(doc);
    expect(raw.scoped).toEqual({ hosts: ['github.com'], scope: [{ project: 'p1' }] });
    expect(raw.descriptor.destination.hosts).toEqual([]);
    expect(raw.descriptor).not.toHaveProperty('scope');
  });

  it('keep mode: a stored unscoped or absent entry is written unscoped', () => {
    const plain = cred('gh', { destination: { hosts: HOSTS } });
    const stored = withCredential(emptyDocument(), keks, ALICE, plain);
    for (const base of [stored, emptyDocument()]) {
      const doc = withCredential(base, keks, ALICE, scoped(), { keepScope: true });
      expect(entryOf(doc)).not.toHaveProperty('scoped');
      expect(describeAll(doc)[0]!.scope).toBeUndefined();
      expect(describeAll(doc)[0]!.destination.hosts).toEqual(HOSTS);
    }
  });

  it('keep mode does not carry a stored scope onto a non-egress consumer', () => {
    const stored = withCredential(emptyDocument(), keks, ALICE, scoped());
    const c = cred('gh');
    const inference = { ...c, descriptor: { ...c.descriptor, consumer: 'inference' as const } };
    const doc = withCredential(stored, keks, ALICE, inference, { keepScope: true });
    expect(entryOf(doc)).not.toHaveProperty('scoped');
    expect(describeAll(doc)[0]!.scope).toBeUndefined();
  });

  it('refuses to write a scoped descriptor whose consumer is not sandbox-egress', () => {
    const c = scoped();
    const bad = { ...c, descriptor: { ...c.descriptor, consumer: 'inference' as const } };
    let message = '';
    try {
      withCredential(emptyDocument(), keks, ALICE, bad);
    } catch (e) {
      message = (e as CpError).message;
      expect((e as CpError).code).toBe('invalid_request');
    }
    expect(message).toBe('a scope is only valid for consumer: sandbox-egress');
    // A dormant scope ([]) is a scope too.
    const dormant = { ...bad, descriptor: { ...bad.descriptor, scope: [] as Scope } };
    expect(codeOf(() => withCredential(emptyDocument(), keks, ALICE, dormant))).toBe(
      'invalid_request',
    );
  });

  it('keep mode over an unreadable entry that carries a scoped key refuses', () => {
    const base = withCredential(emptyDocument(), keks, ALICE, scoped());
    const doc = {
      ...base,
      credentials: { gh: { ...entryOf(base), scoped: 'garbage' } },
    } as SubjectDocument;
    expect(codeOf(() => withCredential(doc, keks, ALICE, scoped(), { keepScope: true }))).toBe(
      'invalid_request',
    );
  });

  it('omits an entry with both shapes, and readCredential gives null', () => {
    const base = withCredential(emptyDocument(), keks, ALICE, scoped());
    const e = entryOf(base);
    const doc = {
      ...base,
      credentials: {
        gh: { ...e, descriptor: { ...e.descriptor, destination: { hosts: ['github.com'] } } },
      },
    } as SubjectDocument;
    expect(describeAll(doc)).toEqual([]);
    expect(readCredential(doc, keks, ALICE, 'gh')).toBeNull();
  });

  it('omits an entry whose scoped record is corrupt, never listing it unscoped', () => {
    const base = withCredential(emptyDocument(), keks, ALICE, scoped());
    for (const bad of [
      { hosts: HOSTS, scope: [{ Bad: 'x' }] },
      { hosts: HOSTS },
      { hosts: 'github.com', scope: [] },
      'garbage',
      null,
    ]) {
      const doc = {
        ...base,
        credentials: { gh: { ...entryOf(base), scoped: bad } },
      } as SubjectDocument;
      expect(describeAll(doc)).toEqual([]);
      expect(readCredential(doc, keks, ALICE, 'gh')).toBeNull();
    }
  });
});

describe('withScope', () => {
  const plainDoc = () =>
    withCredential(emptyDocument(), keks, ALICE, cred('gh', { destination: { hosts: HOSTS } }));

  it('scopes an unscoped credential (expect null) and leaves sealed alone', () => {
    const before = plainDoc();
    const { doc, descriptor } = withScope(before, 'gh', null, [{ project: 'p1' }]);
    expect(descriptor.scope).toEqual([{ project: 'p1' }]);
    expect(descriptor.destination.hosts).toEqual(HOSTS);
    expect(entryOf(doc).sealed).toBe(entryOf(before).sealed);
    expect(entryOf(doc).scoped).toEqual({ hosts: HOSTS, scope: [{ project: 'p1' }] });
    expect(entryOf(doc).descriptor.destination.hosts).toEqual([]);
    expect(entryOf(before)).not.toHaveProperty('scoped'); // input not mutated
  });

  it('clears a scope back to the unscoped form', () => {
    const scopedDoc = withScope(plainDoc(), 'gh', null, [{ project: 'p1' }]).doc;
    const { doc, descriptor } = withScope(scopedDoc, 'gh', [{ project: 'p1' }], null);
    expect(descriptor.scope).toBeUndefined();
    expect(Object.keys(entryOf(doc)).sort()).toEqual(['descriptor', 'sealed']);
    expect(entryOf(doc).descriptor.destination.hosts).toEqual(HOSTS);
    expect(entryOf(doc).sealed).toBe(entryOf(scopedDoc).sealed);
  });

  it('refuses a stale expect with scope_changed', () => {
    expect(codeOf(() => withScope(plainDoc(), 'gh', [{ project: 'p1' }], null))).toBe(
      'scope_changed',
    );
    const scopedDoc = withScope(plainDoc(), 'gh', null, [{ project: 'p1' }]).doc;
    expect(codeOf(() => withScope(scopedDoc, 'gh', null, []))).toBe('scope_changed');
    expect(codeOf(() => withScope(scopedDoc, 'gh', [{ project: 'p2' }], []))).toBe('scope_changed');
    try {
      withScope(scopedDoc, 'gh', null, []);
    } catch (e) {
      expect((e as Error).message).toBe(
        "the credential's scope changed since it was read; read it again",
      );
    }
  });

  it('accepts an expect equal up to key order', () => {
    const base = withScope(plainDoc(), 'gh', null, [{ a: '1', b: '2' }]).doc;
    const { descriptor } = withScope(base, 'gh', [{ b: '2', a: '1' }], []);
    expect(descriptor.scope).toEqual([]);
  });

  it('refuses a missing name, and an inference credential', () => {
    expect(codeOf(() => withScope(plainDoc(), 'nope', null, []))).toBe('credential_not_found');
    const inf = withCredential(
      emptyDocument(),
      keks,
      ALICE,
      cred('inf', {
        kind: 'api-key',
        consumer: 'inference',
        destination: { hosts: ['api.anthropic.com'] },
        binding: { header: 'x-api-key', format: '{key}' },
        secret: { key: 'k' }, // notsecret
        endpoint: 'https://api.anthropic.com',
      }),
    );
    expect(codeOf(() => withScope(inf, 'inf', null, []))).toBe('invalid_request');
  });
});
