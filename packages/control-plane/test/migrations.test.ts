// The migrations store (host failover plan 5, D8): migrations.json beside hosts.json, keyed by the
// old worker, read once at start (a malformed file fails it), one writer, each change a `migration`
// record on the old template's provenance stream.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isOpen, MigrationStore, type Migration } from '../src/migrations.js';
import { ProvenanceStore } from '../src/provenance.js';
import { NOW_MS } from './helpers/deps.js';

const VERIFIER = join(__dirname, '../../../deploy/sbx/template-onboarding/verify-provenance.py');
const havePython = (() => {
  try {
    execFileSync('python3', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

const M: Migration = {
  worker: 'sbx_default',
  host: 'host-a',
  from: { template: 'default', buildId: 'imported:0123456789ab' },
  to: {
    template: 'default',
    buildId: `sha256:${'1'.repeat(64)}`,
    worker: 'sbx_default_000000000001',
    ownerEpoch: 0,
  },
  graceSeconds: 60,
  since: 1000,
  by: 'github:admin',
  state: 'draining',
  attempt: 1,
};

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'cp-migrations-'));
  const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
  return { dir, provenance, store: new MigrationStore({ dir, provenance }) };
}

describe('MigrationStore (plan 5, D8)', () => {
  it('starts empty without a file; a change is kept across a restart, with a record per change', async () => {
    const { dir, provenance, store } = open();
    expect(store.all()).toEqual([]);
    const r = await store.change('sbx_default', () => M, 'github:admin');
    expect(r.record).toMatch(/^sha256:/);
    expect(r.migration).toEqual(M);
    const moved = await store.change(
      'sbx_default',
      (b) => ({ ...b!, state: 'moved', keys: ['sbx-a', 'sbx-b'] }),
      'host:host-a',
    );
    expect(moved.migration.state).toBe('moved');
    // Read again from the file, as at a restart.
    const again = new MigrationStore({ dir, provenance });
    expect(again.get('sbx_default')).toEqual({ ...M, state: 'moved', keys: ['sbx-a', 'sbx-b'] });
    const chain = await provenance.chain('template/default');
    expect(chain.map((x) => [x.kind, x.subject, x.body.state, x.body.before])).toEqual([
      ['migration', 'github:admin', 'draining', null],
      ['migration', 'host:host-a', 'moved', 'draining'],
    ]);
    expect(chain[1]!.body).toMatchObject({ keys: ['sbx-a', 'sbx-b'], keyCount: 2 });
    expect(JSON.parse(readFileSync(join(dir, 'migrations.json'), 'utf8'))).toEqual({
      migrations: { sbx_default: { ...M, state: 'moved', keys: ['sbx-a', 'sbx-b'] } },
    });
  });

  it('writes nothing for an unchanged migration', async () => {
    const { provenance, store } = open();
    await store.change('sbx_default', () => M, 'github:admin');
    expect((await store.change('sbx_default', () => M, 'github:admin')).record).toBeNull();
    expect(await provenance.chain('template/default')).toHaveLength(1);
  });

  it('a refused change (next throws) writes nothing', async () => {
    const { provenance, store } = open();
    await expect(
      store.change(
        'sbx_default',
        () => {
          throw new Error('no');
        },
        'github:admin',
      ),
    ).rejects.toThrow('no');
    expect(store.get('sbx_default')).toBeUndefined();
    expect(await provenance.chain('template/default')).toHaveLength(0);
  });

  it('a malformed file fails the start, naming it', () => {
    const { dir, provenance } = open();
    writeFileSync(join(dir, 'migrations.json'), '{');
    expect(() => new MigrationStore({ dir, provenance })).toThrow(/migrations.json is not valid/);
    writeFileSync(
      join(dir, 'migrations.json'),
      JSON.stringify({ migrations: { sbx_default: { ...M, state: 'gone' } } }),
    );
    expect(() => new MigrationStore({ dir, provenance })).toThrow(/migrations.json is invalid/);
    // An unknown field, in a migration or at the top level (review nit).
    writeFileSync(
      join(dir, 'migrations.json'),
      JSON.stringify({ migrations: { sbx_default: { ...M, extra: 1 } } }),
    );
    expect(() => new MigrationStore({ dir, provenance })).toThrow(/migrations.json is invalid/);
    writeFileSync(
      join(dir, 'migrations.json'),
      JSON.stringify({ migrations: { sbx_default: M }, other: {} }),
    );
    expect(() => new MigrationStore({ dir, provenance })).toThrow(/migrations.json is invalid/);
    // Keyed by its own worker.
    writeFileSync(join(dir, 'migrations.json'), JSON.stringify({ migrations: { other: M } }));
    expect(() => new MigrationStore({ dir, provenance })).toThrow(/migrations.json is invalid/);
  });

  it('refusing(): the draining, moved and undoing migrations; open: the same three', async () => {
    const { store } = open();
    for (const [w, state] of [
      ['w_a', 'draining'],
      ['w_b', 'moved'],
      ['w_c', 'done'],
      ['w_d', 'failed'],
      ['w_e', 'undoing'],
      ['w_f', 'undone'],
    ] as const)
      await store.change(w, () => ({ ...M, worker: w, state }), 'github:admin');
    expect(
      store
        .refusing()
        .map((m) => m.worker)
        .sort(),
    ).toEqual(['w_a', 'w_b', 'w_e']);
    expect(
      store
        .all()
        .filter(isOpen)
        .map((m) => m.worker),
    ).toEqual(['w_a', 'w_b', 'w_e']);
  });

  it('keeps the file 0600', async () => {
    const { dir, store } = open();
    await store.change('sbx_default', () => M, 'github:admin');
    expect(statSync(join(dir, 'migrations.json')).mode & 0o777).toBe(0o600);
  });

  it('stamps endedAt when it ends (done, failed, undone), keeps it while the state stays, drops it once open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-migrations-'));
    const provenance = new ProvenanceStore({ dir, now: () => NOW_MS });
    const clock = { ms: 2_000_000 };
    const store = new MigrationStore({ dir, provenance, now: () => clock.ms });
    await store.change('sbx_default', () => M, 'github:admin');
    expect(store.get('sbx_default')).not.toHaveProperty('endedAt');
    await store.change('sbx_default', (b) => ({ ...b!, state: 'failed', reason: 'x' }), 'host:a');
    expect(store.get('sbx_default')!.endedAt).toBe(2000);
    // The same state changed otherwise later (a reason, an ack): its end stays when it was.
    clock.ms = 3_000_000;
    await store.change('sbx_default', (b) => ({ ...b!, reason: 'y' }), 'host:a');
    expect(store.get('sbx_default')!.endedAt).toBe(2000);
    // Started again: open, none; done: stamped anew.
    await store.change('sbx_default', (b) => ({ ...M, attempt: b!.attempt + 1 }), 'github:admin');
    expect(store.get('sbx_default')).not.toHaveProperty('endedAt');
    await store.change('sbx_default', (b) => ({ ...b!, state: 'moved', keys: ['k'] }), 'host:a');
    clock.ms = 4_000_000;
    await store.change('sbx_default', (b) => ({ ...b!, state: 'done' }), 'host:a');
    clock.ms = 5_000_000;
    await store.change('sbx_default', (b) => ({ ...b!, acked: b!.attempt }), 'host:a');
    expect(store.get('sbx_default')!.endedAt).toBe(4000);
  });

  it.skipIf(!havePython)(
    'verifies offline with verify-provenance.py (the `migration` kind)',
    async () => {
      const { dir, store } = open();
      await store.change('sbx_default', () => M, 'github:admin');
      await store.change('sbx_default', (b) => ({ ...b!, state: 'failed', reason: 'x' }), 'host:a');
      expect(() =>
        execFileSync('python3', [VERIFIER, '--store', dir], { stdio: 'pipe' }),
      ).not.toThrow();
    },
  );
});
