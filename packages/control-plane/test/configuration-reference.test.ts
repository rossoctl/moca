import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SETTINGS_ENV_NAMES } from '../src/settings.js';

/**
 * Every setting the sandbox service's components read must have an entry in
 * docs/reference/configuration.md (#1213): the control plane's sandbox and egress config, the
 * keys the effective-settings read reports, the relay, and the microVM worker. Before it, the page
 * named none of SH_SANDBOX_MAX_TOTAL, SH_SANDBOX_MAX_INFLIGHT or the workers' SH_LEASE_* knobs,
 * among others the code reads.
 *
 * A key counts as read when the code names it as `env.KEY`, `env['KEY']` or a string literal of
 * exactly the key (`positive(env, 'KEY', 3)`, Go's `get("KEY")`); comment lines are left out, so
 * a key a comment mentions in passing is not required. Keys built at runtime (`SH_EGRESS_TOKEN_<ID>`)
 * are not seen. The page entry is the key in backticks, alone or as `KEY=...`.
 *
 * Its limits: a key counts as documented anywhere on the page it is in backticks, not only in its
 * reader's table. It does not read the control plane's main.ts or host-config.ts, the worker's
 * remote-worker/internal/* packages (vmpool/diag.go, say), keys without the SH_ or MOCA_ prefix
 * (the workers' WORKER_*, RELAY_*, SANDBOX_*), or destructured reads (`const { SH_X } = env`).
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PAGE = 'docs/reference/configuration.md';
const KEY = String.raw`(?:SH|MOCA)_[A-Z0-9_]*[A-Z0-9]`;

/** The readers, relative to the repository root. */
function readers(): string[] {
  const dir = (d: string, keep: (f: string) => boolean) =>
    readdirSync(join(ROOT, d))
      .filter(keep)
      .map((f) => join(d, f));
  return [
    'packages/control-plane/src/sandbox-config.ts',
    'packages/control-plane/src/egress-config.ts',
    ...dir('packages/sandbox-relay/src', (f) => f.endsWith('.ts')),
    ...dir('remote-worker/cmd/microvm-worker', (f) => f.endsWith('.go') && !f.endsWith('_test.go')),
  ].sort();
}

/** The keys `file` reads, from its code lines only. */
function keysRead(file: string): string[] {
  const code = readFileSync(join(ROOT, file), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');
  const found = new Set<string>();
  const patterns = [
    new RegExp(String.raw`\benv(?:\.|\[')(${KEY})\b`, 'g'),
    new RegExp(String.raw`'(${KEY})'`, 'g'),
    new RegExp(String.raw`"(${KEY})"`, 'g'),
  ];
  for (const re of patterns) for (const m of code.matchAll(re)) found.add(m[1]!);
  return [...found].sort();
}

const page = readFileSync(join(ROOT, PAGE), 'utf8');
const documented = (key: string) =>
  page.includes('`' + key + '`') || page.includes('`' + key + '=');

describe(`${PAGE} lists every sandbox-service setting`, () => {
  it('finds the readers and the keys they read', () => {
    // A moved or renamed file must not turn the check below into a pass over nothing.
    const all = readers().flatMap(keysRead);
    expect(all).toContain('SH_SANDBOX_MAX_TOTAL');
    expect(all).toContain('SH_EGRESS_HOSTS');
    expect(all).toContain('SH_SANDBOX_MAX_INFLIGHT');
    expect(all).toContain('SH_LEASE_IDLE_CEILING_S');
  });

  for (const file of readers()) {
    it(`has an entry for each key ${file} reads`, () => {
      expect(keysRead(file).filter((k) => !documented(k))).toEqual([]);
    });
  }

  it('has an entry for each key the effective-settings read reports (settings.ts)', () => {
    // An empty list would pass over nothing, as a renamed reader would above.
    expect(SETTINGS_ENV_NAMES.length).toBeGreaterThan(0);
    expect(SETTINGS_ENV_NAMES.filter((k) => !documented(k))).toEqual([]);
  });
});
