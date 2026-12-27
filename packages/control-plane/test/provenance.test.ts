import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  ProvenanceStore,
  RECORD_KINDS,
  recordDigest,
  sha256Hex,
  verifyExport,
  type ProvenanceExport,
} from '../src/provenance.js';

const T0 = Date.parse('2026-11-03T20:00:00Z');
const freshDir = (): string => mkdtempSync(join(tmpdir(), 'cp-provenance-'));
const store = (dir = freshDir()): ProvenanceStore => new ProvenanceStore({ dir, now: () => T0 });

const GATE = Buffer.from('{"schema":"moca-gate-record/1","gate":{"passed":true}}\n');

/** A policy, then one template's create, gate, build and check: an onboarded template's chain. */
async function onboard(s: ProvenanceStore): Promise<{ policy: string; head: string }> {
  const policy = await s.append({
    stream: 'policy',
    kind: 'policy',
    subject: 'github:1001',
    body: { profiles: { benchmark: {} } },
  });
  const t = 'template/demo-app';
  await s.append({
    stream: t,
    kind: 'create',
    subject: 'github:1002',
    body: { image: 'registry.example/demo-app@sha256:ab', profile: 'benchmark' },
  });
  const gateSha = await s.putBlob(GATE);
  await s.append({
    stream: t,
    kind: 'gate',
    subject: 'github:1002',
    body: { record_sha256: gateSha, source: 'trusted-builder' },
  });
  await s.append({
    stream: t,
    kind: 'build',
    subject: 'host:host-1',
    body: { manifest_hash: 'sha256:cd' },
  });
  const check = await s.append({
    stream: t,
    kind: 'check',
    subject: 'policy',
    body: { policy: policy.digest, outcome: 'registered' },
  });
  return { policy: policy.digest, head: check.digest };
}

const STREAM = 'template/demo-app';

const sandbox = (s: ProvenanceStore, n: number) =>
  s.append({
    stream: STREAM,
    kind: 'sandbox',
    subject: 'github:1002',
    body: { sandboxId: `sbx-${n}` },
  });

/**
 * A record on disk at the given place in STREAM, written as `append()` writes one but with no head
 * move: what a crash between the two writes leaves, plus the temp file a dying head update leaves.
 */
function writeOrphan(
  dir: string,
  at: { prev: string | null; seq: number; sandboxId?: string },
): string {
  const bytes = canonicalJson({
    schema: 'moca-provenance-record/1',
    stream: STREAM,
    seq: at.seq,
    kind: 'sandbox',
    prev: at.prev,
    at: '2026-11-03T20:00:00Z',
    subject: 'github:1002',
    body: { sandboxId: at.sandboxId ?? 'sbx-lost' },
  });
  writeFileSync(join(dir, 'records', `${sha256Hex(bytes)}.json`), bytes);
  writeFileSync(
    `${join(dir, 'heads', `${sha256Hex(STREAM)}.json`)}.00000000-0000-4000-8000-000000000000.tmp`,
    canonicalJson({ stream: STREAM }),
  );
  return `sha256:${sha256Hex(bytes)}`;
}

describe('canonicalJson', () => {
  it('sorts keys at every depth and drops whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [true, null], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[true,null]},"b":1}',
    );
  });
  it('refuses what a second implementation could encode differently', () => {
    expect(() => canonicalJson({ a: 1.5 })).toThrow(/integers/);
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined/);
    expect(() => canonicalJson({ é: 1 })).toThrow(/ASCII/);
    expect(() => canonicalJson({ a: '\ud800' })).toThrow(/surrogate/);
    expect(() => canonicalJson(new Date(0))).toThrow();
  });
  it('keeps non-ASCII string values as JSON.stringify writes them', () => {
    expect(canonicalJson({ a: 'café ✓' })).toBe('{"a":"café ✓"}');
  });
});

describe('ProvenanceStore', () => {
  it('chains records by prev, names each by the sha256 of its bytes, and counts the head', async () => {
    const dir = freshDir();
    const s = store(dir);
    const { head } = await onboard(s);
    const chain = await s.chain('template/demo-app');
    expect(chain.map((r) => r.kind)).toEqual(['create', 'gate', 'build', 'check']);
    expect(chain.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(chain[0].prev).toBeNull();
    for (let i = 1; i < chain.length; i++) expect(chain[i].prev).toBe(recordDigest(chain[i - 1]));
    expect(await s.head('template/demo-app')).toEqual({
      stream: 'template/demo-app',
      head,
      count: 4,
    });
    for (const f of readdirSync(join(dir, 'records'))) {
      expect(`${sha256Hex(readFileSync(join(dir, 'records', f)))}.json`).toBe(f);
    }
    expect(chain[0].at).toBe('2026-11-03T20:00:00Z');
  });

  it('keeps one stream per template: another template starts at seq 1', async () => {
    const s = store();
    await onboard(s);
    const r = await s.append({
      stream: 'template/py312',
      kind: 'create',
      subject: 'github:1002',
      body: {},
    });
    expect(r.record.seq).toBe(1);
    expect(r.record.prev).toBeNull();
  });

  it('serializes concurrent appends to one stream: no two records share a seq', async () => {
    const s = store();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        s.append({ stream: 'template/t', kind: 'use', subject: 'policy', body: { n: i } }),
      ),
    );
    const chain = await s.chain('template/t');
    expect(chain.map((r) => r.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('refuses a malformed stream, an unknown kind, a policy record outside the policy stream', async () => {
    const s = store();
    await expect(
      s.append({ stream: 'template/Bad', kind: 'create', subject: 'a', body: {} }),
    ).rejects.toThrow(/stream/);
    await expect(
      s.append({ stream: 'template/x', kind: 'nope' as never, subject: 'a', body: {} }),
    ).rejects.toThrow(/kind/);
    await expect(
      s.append({ stream: 'template/x', kind: 'policy', subject: 'a', body: {} }),
    ).rejects.toThrow(/policy stream/);
    await expect(
      s.append({ stream: 'policy', kind: 'create', subject: 'a', body: {} }),
    ).rejects.toThrow(/template stream/);
    await expect(
      s.append({ stream: 'template/x', kind: 'create', subject: '', body: {} }),
    ).rejects.toThrow(/subject/);
  });

  it('refuses to read a record whose file was edited', async () => {
    const dir = freshDir();
    const s = store(dir);
    const { head } = await onboard(s);
    const f = join(dir, 'records', `${head.slice(7)}.json`);
    writeFileSync(f, readFileSync(f, 'utf8').replace('registered', 'rejected'));
    await expect(s.chain('template/demo-app')).rejects.toThrow(/does not match its digest/);
  });

  it('stores a cited document byte for byte under its sha256', async () => {
    const s = store();
    const d = await s.putBlob(GATE);
    expect(d).toBe(`sha256:${sha256Hex(GATE)}`);
    expect((await s.getBlob(d))?.equals(GATE)).toBe(true);
    expect(await s.putBlob(GATE)).toBe(d); // idempotent
  });

  it('writes a file once, refuses other bytes under its name, and leaves no temp file', async () => {
    const dir = freshDir();
    const s = store(dir);
    const d = await s.putBlob(GATE);
    const blob = join(dir, 'blobs', d.slice('sha256:'.length));
    // A file under the name with other bytes (not one the store wrote) is never overwritten.
    writeFileSync(blob, 'other bytes');
    await expect(s.putBlob(GATE)).rejects.toThrow(/exists with other bytes/);
    expect(readFileSync(blob, 'utf8')).toBe('other bytes');
    expect(readdirSync(join(dir, 'blobs')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const dir2 = freshDir();
    await onboard(store(dir2));
    expect(readdirSync(join(dir2, 'records')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('survives a restart: a new store on the same directory continues the chain', async () => {
    const dir = freshDir();
    const { head } = await onboard(store(dir));
    const again = store(dir);
    const r = await again.append({
      stream: 'template/demo-app',
      kind: 'activate',
      subject: 'github:1002',
      body: {},
    });
    expect(r.record.prev).toBe(head);
    expect(r.record.seq).toBe(5);
  });
});

describe('export and offline verification', () => {
  const exported = async (): Promise<ProvenanceExport> => {
    const s = store();
    await onboard(s);
    return JSON.parse(JSON.stringify(await s.export(['template/demo-app'])));
  };

  it('exports the template stream, the policy stream it cites and the gate record; verifies', async () => {
    const doc = await exported();
    expect(doc.streams.map((h) => h.stream).sort()).toEqual(['policy', 'template/demo-app']);
    expect(doc.blobs).toHaveLength(1);
    expect(verifyExport(doc)).toMatchObject({ ok: true, errors: [] });
  });

  it.each([
    ['an edited body', (d: ProvenanceExport) => (d.records[1].body.profile = 'base'), /prev|head/],
    [
      'a dropped middle record',
      (d: ProvenanceExport) => d.records.splice(2, 1),
      /seq|prev|records/,
    ],
    ['a reordered stream', (d: ProvenanceExport) => d.records.reverse(), /seq|prev/],
    [
      'a moved head',
      (d: ProvenanceExport) => (d.streams[0].head = `sha256:${'0'.repeat(64)}`),
      /head says/,
    ],
    [
      'an edited gate record',
      (d: ProvenanceExport) => (d.blobs[0].base64 = Buffer.from('{}').toString('base64')),
      /blob/,
    ],
    ['a dropped gate record', (d: ProvenanceExport) => d.blobs.pop(), /gate cites/],
    [
      'a check citing no policy record',
      (d: ProvenanceExport) => {
        const c = d.records.find((r) => r.kind === 'check')!;
        c.body.policy = `sha256:${'1'.repeat(64)}`;
      },
      /check cites policy/,
    ],
    ['a stream with no head', (d: ProvenanceExport) => d.streams.splice(0, 1), /no head/],
  ])('fails on %s', async (_name, edit, want) => {
    const doc = await exported();
    edit(doc);
    const v = verifyExport(doc);
    expect(v.ok).toBe(false);
    expect(v.errors.join('\n')).toMatch(want);
  });
});

// The stdlib-only verifier an auditor runs (deploy/sbx/template-onboarding/verify-provenance.py)
// must agree with verifyExport on every export: run it on the good one and on each tampered one.
const VERIFIER = resolve(__dirname, '../../../deploy/sbx/template-onboarding/verify-provenance.py');
const havePython = spawnSync('python3', ['--version']).status === 0;
const runVerifier = (
  doc: ProvenanceExport,
  ...args: string[]
): { status: number | null; out: string } => {
  const f = join(freshDir(), 'export.json');
  writeFileSync(f, JSON.stringify(doc));
  const r = spawnSync('python3', [VERIFIER, f, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

// --store reads the store's own directory, which is where a fork shows: an export, walked from each head,
// leaves out a record no chain reaches. The crash is the one append() allows: the record is written, then
// the process dies before the head moves (a head .tmp left), and a restart appends at the same seq.
const runStore = (dir: string): { status: number | null; out: string } => {
  const r = spawnSync('python3', [VERIFIER, '--store', dir], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

/** The record a dying writer wrote before its head moved: next seq, prev the current head. */
const crashAfterRecordWrite = async (dir: string, s: ProvenanceStore): Promise<string> => {
  const h = (await s.head(STREAM))!;
  return writeOrphan(dir, { prev: h.head, seq: h.count + 1 });
};

// Every kind the store writes, the verifier admits: a kind added on one side only makes the shipped
// verifier refuse a store after its first such record (plan 5 Task 10 review: `copy`).
describe('verify-provenance.py knows every record kind', () => {
  it('its KINDS are RECORD_KINDS, no more, no fewer', () => {
    const src = readFileSync(VERIFIER, 'utf8');
    const set = /^KINDS = \{([^}]*)\}/m.exec(src)?.[1] ?? '';
    const kinds = [...set.matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
    expect(kinds.sort()).toEqual([...RECORD_KINDS].sort());
  });
});

describe.skipIf(!havePython)('verify-provenance.py --store', () => {
  it('verifies a clean store', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    for (let n = 1; n <= 3; n++) await sandbox(s, n);
    const r = runStore(dir);
    expect(r.out).toContain(`ok ${STREAM}: 7 records`);
    expect(r.status).toBe(0);
  });

  it('reports a fork that an export cannot show: two records at one seq after a crash and a restart', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    for (let n = 1; n <= 3; n++) await sandbox(s, n);
    // The fork as a restart before reconcile() left it: the crash's record at seq 8, and the
    // restart's own record at seq 8 on the same prev. reconcile() prevents it being made now, so
    // the test writes the orphan beside a chain that already holds seq 8.
    const h = (await s.head(STREAM))!;
    const kept = await sandbox(s, 4);
    expect(kept.record.seq).toBe(8);
    const lost = writeOrphan(dir, { prev: h.head, seq: 8, sandboxId: 'sbx-lost' });
    // The export is the head chain: it verifies, both ways, with the lost record left out. Exported
    // by the open store, since a new one would reconcile and drop the head's leftover temp file.
    const doc = JSON.parse(JSON.stringify(await s.export([STREAM])));
    expect(verifyExport(doc).ok).toBe(true);
    expect(runVerifier(doc).status).toBe(0);
    // The store shows it.
    const r = runStore(dir);
    expect(r.out).toContain(
      `FAIL ${STREAM} seq 8: a fork: ${lost} is not on the chain, whose seq 8 is ${kept.digest}, with the same prev`,
    );
    expect(r.out).toMatch(
      /note heads\/[0-9a-f]{64}\.json\.[0-9a-f-]+\.tmp: left behind by a head update/,
    );
    expect(r.out).not.toContain('Traceback');
    expect(r.status).toBe(1);
  });

  it('reports the orphan a crash leaves when nothing is appended after it', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const lost = await crashAfterRecordWrite(dir, s);
    const r = runStore(dir);
    expect(r.out).toContain(`FAIL ${STREAM} seq 5: an orphan record ${lost}: no chain reaches it`);
    expect(r.status).toBe(1);
  });

  it('notes a write left unfinished in records/ or blobs/, and reads neither as a record or a blob', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const uuid = '00000000-0000-4000-8000-000000000001';
    writeFileSync(join(dir, 'records', `${'a'.repeat(64)}.json.${uuid}.tmp`), '{"partial":');
    writeFileSync(join(dir, 'blobs', `${'b'.repeat(64)}.${uuid}.tmp`), 'partial');
    const r = runStore(dir);
    expect(r.out).toContain(
      `note records/${'a'.repeat(64)}.json.${uuid}.tmp: left behind by a write that didn't finish`,
    );
    expect(r.out).toContain(
      `note blobs/${'b'.repeat(64)}.${uuid}.tmp: left behind by a write that didn't finish`,
    );
    expect(r.out).not.toContain('FAIL');
    expect(r.status).toBe(0);
  });

  it('notes a store copy with no blobs/ once, instead of failing each gate', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    rmSync(join(dir, 'blobs'), { recursive: true });
    const r = runStore(dir);
    expect(r.out).toContain(
      "note no blobs/ in the store copy: gate records' citations not checked",
    );
    expect(r.out).not.toContain('gate cites');
    expect(r.status).toBe(0);
    // with blobs/ present but the cited blob missing, the gate still fails
    const dir2 = freshDir();
    await onboard(store(dir2));
    for (const f of readdirSync(join(dir2, 'blobs'))) rmSync(join(dir2, 'blobs', f));
    const r2 = runStore(dir2);
    expect(r2.out).toMatch(
      /FAIL template\/demo-app seq 2: gate cites sha256:[0-9a-f]{64}, not a blob of this export/,
    );
    expect(r2.status).toBe(1);
  });

  it('reports a malformed record or head instead of stopping, and still reports the rest', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const lost = await crashAfterRecordWrite(dir, s); // a real orphan, which must still be reported
    const put = (record: object): void => {
      const bytes = canonicalJson(record);
      writeFileSync(join(dir, 'records', `${sha256Hex(bytes)}.json`), bytes);
    };
    put({
      schema: 'moca-provenance-record/1',
      stream: STREAM,
      seq: [],
      kind: 'sandbox',
      prev: null,
      at: 'x',
      subject: 's',
      body: {},
    });
    const other = 'template/other';
    writeFileSync(
      join(dir, 'heads', `${sha256Hex(other)}.json`),
      JSON.stringify({ stream: other, head: [], count: 2 }),
    );
    const deep = 'template/deep';
    writeFileSync(
      join(dir, 'heads', `${sha256Hex(deep)}.json`),
      `${'['.repeat(20000)}${']'.repeat(20000)}`,
    );
    const r = runStore(dir);
    expect(r.out).not.toContain('Traceback');
    expect(r.out).toMatch(
      /FAIL records\/[0-9a-f]{64}\.json: not a record: seq is not an integer of 1 or more/,
    );
    expect(r.out).toContain(
      `FAIL heads/${sha256Hex(other)}.json: ${other}'s head is not a sha256 digest`,
    );
    expect(r.out).toContain(`FAIL heads/${sha256Hex(deep)}.json:`);
    expect(r.out).toContain(`an orphan record ${lost}: no chain reaches it`);
    expect(r.status).toBe(1);
  });

  it('reports a malformed head once, not once per record of its stream', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    for (let n = 1; n <= 3; n++) await sandbox(s, n);
    const head = join(dir, 'heads', `${sha256Hex(STREAM)}.json`);
    writeFileSync(head, JSON.stringify({ stream: STREAM, head: [], count: 7 }));
    const r = runStore(dir);
    const fails = r.out.split('\n').filter((l) => l.startsWith('FAIL'));
    expect(fails).toEqual([
      `FAIL heads/${sha256Hex(STREAM)}.json: ${STREAM}'s head is not a sha256 digest with an integer count`,
    ]);
    expect(r.status).toBe(1);
  });

  it('reports a chain broken by a missing record file once, not as a cascade', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    for (let n = 1; n <= 3; n++) await sandbox(s, n);
    const chain = await s.chain(STREAM);
    rmSync(join(dir, 'records', `${sha256Hex(canonicalJson(chain[2]))}.json`)); // seq 3 of 7
    const r = runStore(dir);
    const fails = r.out.split('\n').filter((l) => l.startsWith('FAIL'));
    expect(fails).toHaveLength(1);
    expect(fails[0]).toContain(`${STREAM}: the chain from its head reaches`);
    expect(fails[0]).toContain("the stream's records aren't checked further");
    expect(r.status).toBe(1);
  });

  it('refuses a record file whose bytes do not match its name', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const name = readdirSync(join(dir, 'records'))[0]!;
    writeFileSync(
      join(dir, 'records', name),
      `${readFileSync(join(dir, 'records', name), 'utf8')} `,
    ); // one byte more
    const r = runStore(dir);
    expect(r.out).toContain(`FAIL records/${name}: its bytes hash to`);
    expect(r.status).toBe(1);
  });
});

describe.skipIf(!havePython)('verify-provenance.py agrees with verifyExport', () => {
  it('verifies a good export, with non-ASCII text and nesting in bodies', async () => {
    const s = store();
    await onboard(s);
    await s.append({
      stream: 'template/demo-app',
      kind: 'use',
      subject: 'policy',
      body: { note: 'café ✓ "quoted" \\ \u0001', nested: { b: [1, -2, true, null], a: '' } },
    });
    const doc = JSON.parse(JSON.stringify(await s.export(['template/demo-app'])));
    expect(verifyExport(doc).ok).toBe(true);
    const r = runVerifier(doc);
    expect(r.out).toContain('ok template/demo-app: 5 records');
    expect(r.status).toBe(0);
  });

  it("reports a lone surrogate with canonicalJson's refusal, not a codec error", async () => {
    const s = store();
    await onboard(s);
    const doc = JSON.parse(JSON.stringify(await s.export(['template/demo-app'])));
    // JSON.stringify writes a lone surrogate as a "\ud800" escape, which Python's json.loads reads back
    // as one: canonicalJson refuses it (LONE_SURROGATE_RE), so the verifier must too.
    doc.records[0].body = { ...doc.records[0].body, note: 'x\ud800y' };
    expect(() => canonicalJson(doc.records[0])).toThrow(/lone surrogate/);
    const r = runVerifier(doc);
    expect(r.out).toContain(
      'is not canonical JSON: canonical JSON refuses a string holding a lone surrogate',
    );
    expect(r.out).not.toContain('Traceback');
    expect(r.status).toBe(1);
  });

  it('prints every report line when a printed field holds a lone surrogate, never a traceback', async () => {
    const s = store();
    await onboard(s);
    const exported = await s.export(['template/demo-app']);
    const good = (): ProvenanceExport => JSON.parse(JSON.stringify(exported)) as ProvenanceExport;
    // A record's stream: its refusal names the stream.
    const inStream = good();
    inStream.records[0]!.stream = 'template/x\ud800y';
    // A blob's sha256, a stream's head, and a head-only stream on the success path.
    const inBlob = good();
    inBlob.blobs.push({ sha256: 'sha256:x\ud800y', base64: '' });
    const inHead = good();
    inHead.streams[0]!.head = 'sha256:x\ud800y';
    const okPath = good();
    okPath.streams.push({ stream: 'template/x\ud800y', count: 0, head: null } as never);
    for (const [doc, line, status] of [
      [inStream, 'FAIL a record of template/x\\ud800y is not canonical JSON', 1],
      [inBlob, 'FAIL blob sha256:x\\ud800y', 1],
      [inHead, 'the last record is', 1],
      [okPath, 'ok template/x\\ud800y: 0 records', 0],
    ] as const) {
      const r = runVerifier(doc);
      expect(r.out).not.toContain('Traceback');
      expect(r.out).toContain(line);
      expect(r.status).toBe(status);
    }
  });

  it('verifies a store holding the sandbox kind, with its lease a record digest', async () => {
    const s = store();
    await onboard(s);
    const act = await s.append({
      stream: 'template/demo-app',
      kind: 'activate',
      subject: 'github:1001',
      body: { buildId: 'sha256:' + 'a'.repeat(64), leaseSeconds: 3600 },
    });
    await s.append({
      stream: 'template/demo-app',
      kind: 'sandbox',
      subject: 'github:1001',
      body: {
        sandboxId: 'sbx-1',
        buildId: 'sha256:' + 'a'.repeat(64),
        lease: act.digest,
        state: 'created',
      },
    });
    const doc = JSON.parse(JSON.stringify(await s.export(['template/demo-app'])));
    expect(verifyExport(doc).ok).toBe(true);
    const r = runVerifier(doc);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ok template/demo-app: 6 records');
  });

  it('verifies a store holding the session kind, created and terminated', async () => {
    const s = store();
    await onboard(s);
    const act = await s.append({
      stream: 'template/demo-app',
      kind: 'activate',
      subject: 'github:1001',
      body: { buildId: 'sha256:' + 'a'.repeat(64), leaseSeconds: 3600 },
    });
    for (const body of [
      {
        sessionId: 'sess-1',
        buildId: 'sha256:' + 'a'.repeat(64),
        templateManifestHash: 'sha256:' + 'a'.repeat(64),
        lease: act.digest,
        state: 'created',
      },
      {
        sessionId: 'sess-1',
        buildId: 'sha256:' + 'a'.repeat(64),
        state: 'terminated',
        reason: 'deleted',
        endedAt: 1,
      },
    ]) {
      await s.append({
        stream: 'template/demo-app',
        kind: 'session',
        subject: 'github:1001',
        body,
      });
    }
    const doc = JSON.parse(JSON.stringify(await s.export(['template/demo-app'])));
    expect(verifyExport(doc).ok).toBe(true);
    const r = runVerifier(doc);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ok template/demo-app: 7 records');
  });

  it('verifies a members stream holding the member and role kinds', async () => {
    const s = store();
    await s.append({
      stream: 'members',
      kind: 'member',
      subject: 'github:1',
      body: { subject: 'oidc:erin@example.test', enrolled: true, before: false },
    });
    await s.append({
      stream: 'members',
      kind: 'role',
      subject: 'github:1',
      body: {
        subject: 'github:1001',
        role: 'admin',
        state: 'granted',
        until: null,
        before: 'none',
      },
    });
    const doc = JSON.parse(JSON.stringify(await s.export(['members'])));
    expect(verifyExport(doc).ok).toBe(true);
    const r = runVerifier(doc);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ok members: 2 records');
  });

  it('refuses a member kind outside the members stream, as verifyExport does', async () => {
    const s = store();
    await onboard(s);
    const doc = JSON.parse(
      JSON.stringify(await s.export(['template/demo-app'])),
    ) as ProvenanceExport;
    (doc.records[doc.records.length - 1] as { kind: string }).kind = 'role';
    expect(verifyExport(doc).errors.join('\n')).toMatch(
      /a role record in stream template\/demo-app/,
    );
    const r = runVerifier(doc);
    expect(r.status).toBe(1);
    expect(r.out).toContain('a role record in stream template/demo-app');
  });

  it('fails where verifyExport fails', async () => {
    const s = store();
    await onboard(s);
    const doc = JSON.parse(
      JSON.stringify(await s.export(['template/demo-app'])),
    ) as ProvenanceExport;
    doc.records[1].body.profile = 'base';
    expect(verifyExport(doc).ok).toBe(false);
    const r = runVerifier(doc);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/FAIL/);
  });

  it('a chain with a promote record verifies', async () => {
    const s = store();
    await onboard(s);
    // Self-serve templates §6.1: an admin promotes the template, then demotes it.
    for (const [from, to] of [
      [false, true],
      [true, false],
    ])
      await s.append({
        stream: 'template/demo-app',
        kind: 'promote',
        subject: 'github:admin',
        body: { from, to },
      });
    const doc = JSON.parse(JSON.stringify(await s.export(['template/demo-app'])));
    expect(verifyExport(doc).ok).toBe(true);
    const r = runVerifier(doc);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ok template/demo-app: 6 records');
  });

  it('refuses a kind it does not know, as verifyExport does', async () => {
    const s = store();
    await onboard(s);
    const doc = JSON.parse(
      JSON.stringify(await s.export(['template/demo-app'])),
    ) as ProvenanceExport;
    (doc.records[doc.records.length - 1] as { kind: string }).kind = 'later-kind';
    expect(verifyExport(doc).errors.join('\n')).toMatch(/unknown kind later-kind/);
    const r = runVerifier(doc);
    expect(r.status).toBe(1);
    expect(r.out).toContain('unknown kind later-kind');
  });

  it('exits 2 on a usage error', async () => {
    const doc = JSON.parse(JSON.stringify(await store().export([]))) as ProvenanceExport;
    expect(runVerifier(doc, '--head', 'policy=not-a-digest').status).toBe(2);
    expect(runVerifier(doc, '--bogus').status).toBe(2);
  });

  it('compares a head kept elsewhere (--head), which catches a truncated export', async () => {
    const s = store();
    const { head } = await onboard(s);
    await s.append({
      stream: 'template/demo-app',
      kind: 'activate',
      subject: 'github:1002',
      body: {},
    });
    const doc = JSON.parse(
      JSON.stringify(await s.export(['template/demo-app'])),
    ) as ProvenanceExport;
    // Truncate to the state before the activate: self-consistent, so only the kept head can tell.
    doc.records = doc.records.filter((r) => r.kind !== 'activate');
    const h = doc.streams.find((x) => x.stream === 'template/demo-app')!;
    h.head = head;
    h.count = 4;
    expect(verifyExport(doc).ok).toBe(true);
    const kept = (await s.head('template/demo-app'))!.head;
    const r = runVerifier(doc, '--head', `template/demo-app=${kept}`);
    expect(r.status).toBe(1);
    expect(r.out).toContain('the kept head is');
  });
});

// redact-provenance.py rewrites one template's stream from its first match on, moves the head, and
// logs counts only; the store and both verifiers accept the result, and an older export no longer
// matches the new head.
const REDACT = resolve(__dirname, '../../../deploy/sbx/template-onboarding/redact-provenance.py');

describe.skipIf(!havePython)('redact-provenance.py', () => {
  const T = 'template/demo-app';
  const redact = (...args: string[]) => {
    const r = spawnSync('python3', [REDACT, ...args], { encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it('dry-runs by default, then rewrites the chain from the first match and moves the head', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    await s.append({
      stream: T,
      kind: 'use',
      subject: 'policy',
      body: { note: 'contains SECRET-TOKEN-1 by mistake' },
    });
    await s.append({ stream: T, kind: 'activate', subject: 'github:1002', body: {} });
    const before = JSON.parse(JSON.stringify(await s.export([T]))) as ProvenanceExport;
    const oldHead = (await s.head(T))!.head;

    const dry = redact(dir, 'demo-app', '--pattern', 'SECRET-TOKEN-[0-9]+');
    expect(dry.status).toBe(0);
    expect(dry.out).toContain('6 records, 1 match');
    expect((await s.head(T))!.head).toBe(oldHead);

    const applied = redact(dir, 'demo-app', '--pattern', 'SECRET-TOKEN-[0-9]+', '--apply');
    expect(applied.status).toBe(0);
    expect(applied.out).toContain('rewrote 2 records');
    expect(applied.out).not.toContain('SECRET-TOKEN');

    const again = store(dir);
    const chain = await again.chain(T);
    expect(chain.map((r) => r.kind)).toEqual([
      'create',
      'gate',
      'build',
      'check',
      'use',
      'activate',
    ]);
    expect(chain[4].body.note).toBe('contains <redacted> by mistake');
    const newHead = (await again.head(T))!;
    expect(newHead).toMatchObject({ count: 6 });
    expect(newHead.head).not.toBe(oldHead);
    for (const f of readdirSync(join(dir, 'records'))) {
      expect(readFileSync(join(dir, 'records', f), 'utf8')).not.toContain('SECRET-TOKEN');
    }
    const log = readFileSync(join(dir, 'redactions.log'), 'utf8');
    expect(JSON.parse(log)).toMatchObject({
      stream: T,
      old_head: oldHead,
      new_head: newHead.head,
      records_rewritten: 2,
    });
    expect(log).not.toContain('SECRET-TOKEN');

    // The redacted store exports and verifies; the export taken before no longer matches its head.
    const after = JSON.parse(JSON.stringify(await again.export([T]))) as ProvenanceExport;
    expect(verifyExport(after).ok).toBe(true);
    expect(runVerifier(after, '--head', `${T}=${newHead.head}`).status).toBe(0);
    expect(verifyExport(before).ok).toBe(true);
    expect(runVerifier(before, '--head', `${T}=${newHead.head}`).status).toBe(1);
    // The chain continues from the new head.
    expect(
      (await again.append({ stream: T, kind: 'use', subject: 'policy', body: {} })).record,
    ).toMatchObject({ seq: 7, prev: newHead.head });
  });

  it('counts a hit only where the redaction changes a value, and removes no record the chain names', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const head = (await s.head(T))!.head;
    const files = readdirSync(join(dir, 'records')).sort();
    // A match only inside a key, and one only across a key and its value in the canonical text:
    // the redaction rewrites string values, so neither changes a byte.
    for (const pattern of ['manifest_hash', '"source":"trusted-builder"']) {
      const r = redact(dir, 'demo-app', '--pattern', pattern, '--apply');
      expect(r.status, pattern).toBe(0);
      expect(r.out, pattern).toContain('0 match');
      expect(r.out, pattern).toContain('nothing to redact');
      expect(readdirSync(join(dir, 'records')).sort(), pattern).toEqual(files);
      const again = store(dir);
      expect((await again.head(T))!.head, pattern).toBe(head);
      expect((await again.chain(T)).length, pattern).toBe(4);
    }
  });

  it('says nothing to redact when nothing matches, and refuses a stream with no head', async () => {
    const dir = freshDir();
    await onboard(store(dir));
    const none = redact(dir, 'demo-app', '--pattern', 'no-such-text', '--apply');
    expect(none.status).toBe(0);
    expect(none.out).toContain('nothing to redact');
    expect(redact(dir, 'other-app', '--pattern', 'x').status).toBe(2);
    expect(redact(dir, 'demo-app').status).toBe(2);
  });
});

// verify-provenance.py --egress SANDBOX_ID=FILE, an optional, additive check of a
// sandbox's exported egress log against the egress its newest `sandbox` record names.
describe.skipIf(!havePython)('verify-provenance.py --egress', () => {
  const TPL = 'template/demo-app';
  const SBX = 'sbx-0123456789abcdef0123456789';
  const NDJSON =
    '{"bytes_down":20,"bytes_up":10,"decision":"tunnel","host":"pypi.example.com","sid":"sbx-0123456789abcdef0123456789","status":200,"time":"2026-11-08T12:00:00Z","via":"moca-egress"}\n' +
    '{"bytes_down":0,"bytes_up":0,"decision":"destination_denied","host":"files.example.com","method":"GET","path":"/x/","sid":"sbx-0123456789abcdef0123456789","status":403,"time":"2026-11-08T12:00:01Z","via":"moca-egress"}\n';
  const egressOf = (data: string, over: Record<string, unknown> = {}) => ({
    events: data.split('\n').length - 1,
    sha256: `sha256:${sha256Hex(Buffer.from(data, 'utf8'))}`,
    dropped: 0,
    complete: true,
    ...over,
  });
  const ended = async (egress?: Record<string, unknown>, late?: Record<string, unknown>) => {
    const s = store();
    await onboard(s);
    await s.append({
      stream: TPL,
      kind: 'sandbox',
      subject: 'github:1',
      body: { sandboxId: SBX, buildId: null, state: 'created' },
    });
    await s.append({
      stream: TPL,
      kind: 'sandbox',
      subject: 'github:1',
      body: {
        sandboxId: SBX,
        buildId: null,
        state: 'terminated',
        reason: 'deleted',
        endedAt: 1,
        ...(egress ? { egress } : {}),
      },
    });
    if (late)
      await s.append({
        stream: TPL,
        kind: 'sandbox',
        subject: 'janitor',
        body: { sandboxId: SBX, buildId: null, state: 'egress', egress: late },
      });
    return JSON.parse(JSON.stringify(await s.export([TPL]))) as ProvenanceExport;
  };
  const file = (data: string) => {
    const f = join(freshDir(), 'egress.ndjson');
    writeFileSync(f, data);
    return f;
  };

  it('leaves the existing checks unchanged: a copy without any egress record verifies, rc 0', async () => {
    const doc = await ended();
    expect(verifyExport(doc).ok).toBe(true);
    const r = runVerifier(doc);
    expect(r.status).toBe(0);
    expect(r.out).toContain(`ok ${TPL}: 6 records`);
    expect(r.out).not.toContain('egress');
    // A copy with an egress record verifies the same way when --egress is not given.
    const withEgress = runVerifier(await ended(egressOf(NDJSON)));
    expect(withEgress.status).toBe(0);
    expect(withEgress.out).not.toContain('egress');
  });

  it("checks a log's sha256 and line count against its end record, and says when it is incomplete", async () => {
    const ok = runVerifier(await ended(egressOf(NDJSON)), '--egress', `${SBX}=${file(NDJSON)}`);
    expect(ok.status).toBe(0);
    expect(ok.out).toContain(`ok egress ${SBX}: 2 events, sha256:`);
    expect(ok.out).toContain('complete');
    const inc = runVerifier(
      await ended(egressOf(NDJSON, { dropped: 3, complete: false })),
      '--egress',
      `${SBX}=${file(NDJSON)}`,
    );
    expect(inc.status).toBe(0);
    expect(inc.out).toContain('INCOMPLETE, 3 dropped');
    // With the record's droppedBy, the line names the reasons.
    const why = runVerifier(
      await ended(
        egressOf(NDJSON, {
          dropped: 5,
          complete: false,
          droppedBy: { proxy: 0, cap: 0, budget: 4, invalid: 1 },
        }),
      ),
      '--egress',
      `${SBX}=${file(NDJSON)}`,
    );
    expect(why.status).toBe(0);
    expect(why.out).toContain('INCOMPLETE, 5 dropped (budget 4, invalid 1)');
  });

  it('takes the newest record naming egress: a later state: egress record wins over the end record', async () => {
    const more = `${NDJSON}{"decision":"aborted","time":"2026-11-08T12:00:02Z","via":"moca-egress"}\n`;
    const doc = await ended(egressOf(NDJSON), egressOf(more));
    expect(runVerifier(doc, '--egress', `${SBX}=${file(more)}`).status).toBe(0);
    const old = runVerifier(doc, '--egress', `${SBX}=${file(NDJSON)}`);
    expect(old.status).toBe(1);
    expect(old.out).toContain('the record names');
  });

  it('fails on a changed log, a missing record, and refuses an unreadable file (rc 2)', async () => {
    const doc = await ended(egressOf(NDJSON));
    const changed = runVerifier(doc, '--egress', `${SBX}=${file(NDJSON.replace('10', '11'))}`);
    expect(changed.status).toBe(1);
    expect(changed.out).toContain("the file's sha256 is");
    const none = runVerifier(await ended(), '--egress', `${SBX}=${file(NDJSON)}`);
    expect(none.status).toBe(1);
    expect(none.out).toContain('no sandbox record of the export names its egress log');
    expect(runVerifier(doc, '--egress', `${SBX}=/nonexistent/x`).status).toBe(2);
    expect(runVerifier(doc, '--egress', SBX).status).toBe(2);
  });

  it('fails closed on a record whose events is not an int count or whose sha256 is not sha256:<64 hex>', async () => {
    const one = NDJSON.split('\n')[0]! + '\n';
    // In Python True == 1: a one-line file must not match `events: true`. (Canonical JSON holds
    // integers only, so a float cannot be in an export at all.)
    for (const events of [true, '1', -1]) {
      const r = runVerifier(
        await ended(egressOf(one, { events })),
        '--egress',
        `${SBX}=${file(one)}`,
      );
      expect(r.status).toBe(1);
      expect(r.out).toContain("the record's events is");
    }
    for (const sha256 of ['x', 42, `sha256:${'A'.repeat(64)}`]) {
      const r = runVerifier(
        await ended(egressOf(one, { sha256 })),
        '--egress',
        `${SBX}=${file(one)}`,
      );
      expect(r.status).toBe(1);
      expect(r.out).toContain("the record's sha256 is");
      expect(r.out).toContain('not sha256:<64 hex>');
    }
  });
});

// append() writes the record and then moves the head, so a crash between the two leaves the head one
// record behind. Before reconcile(), the next append took that head's seq and prev and forked the
// stream, and the crash's record — an event that happened — stayed off every chain and export (#1095).
describe('ProvenanceStore.reconcile', () => {
  const headTmps = (dir: string): string[] =>
    readdirSync(join(dir, 'heads')).filter((f) => f.endsWith('.tmp'));
  /** Collects the store's warnings for the duration of one call. */
  const warnings = async (fn: () => Promise<void>): Promise<string> => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fn();
      return spy.mock.calls.map((c) => c.join(' ')).join('\n');
    } finally {
      spy.mockRestore();
    }
  };

  it('rolls the head forward over the record a crash left past it, so no seq is reused', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    for (let n = 1; n <= 3; n++) await sandbox(s, n); // 7 records
    const lost = await crashAfterRecordWrite(dir, s); // seq 8, the head still at 7

    const again = store(dir); // the restarted control plane
    let next!: Awaited<ReturnType<typeof sandbox>>;
    const out = await warnings(async () => {
      next = await sandbox(again, 4);
    });
    expect(next.record.seq).toBe(9);
    expect(next.record.prev).toBe(lost);
    expect(out).toContain(
      `rolled its head forward over 1 record(s) a crash left past it (${lost})`,
    );

    const chain = await again.chain(STREAM);
    expect(chain.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(chain[7].body).toEqual({ sandboxId: 'sbx-lost' }); // the crash's record, back on the chain
    expect(headTmps(dir)).toEqual([]);
    // The record is in the export too, which is what an auditor verifies.
    expect(verifyExport(JSON.parse(JSON.stringify(await again.export([STREAM])))).ok).toBe(true);
  });

  it.skipIf(!havePython)('leaves a store the offline verifier passes', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    await crashAfterRecordWrite(dir, s);
    await warnings(async () => void (await sandbox(store(dir), 1)));
    const r = runStore(dir);
    expect(r.out).toContain(`ok ${STREAM}: 6 records`);
    expect(r.out).not.toContain('FAIL');
    expect(r.status).toBe(0);
  });

  it('rolls forward over a run of records left by repeated crashes', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const first = await crashAfterRecordWrite(dir, s); // seq 5
    const second = writeOrphan(dir, { prev: first, seq: 6, sandboxId: 'sbx-lost-2' });
    const again = store(dir);
    await warnings(async () => {
      expect(await again.head(STREAM)).toEqual({ stream: STREAM, head: second, count: 6 });
    });
    expect((await again.chain(STREAM)).map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('builds a head from the records when the crash was on a stream’s first append', async () => {
    const dir = freshDir();
    store(dir); // creates the directory tree; no head is written
    const only = writeOrphan(dir, { prev: null, seq: 1 });
    const again = store(dir);
    await warnings(async () => {
      expect(await again.head(STREAM)).toEqual({ stream: STREAM, head: only, count: 1 });
    });
  });

  it('drops a head update’s leftover temp file', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    writeFileSync(`${join(dir, 'heads', `${sha256Hex(STREAM)}.json`)}.abc.tmp`, '{"stream":"x"}');
    await store(dir).head(STREAM);
    expect(headTmps(dir)).toEqual([]);
  });

  it('keeps a fork already on disk as it is, and reports it', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const h = (await s.head(STREAM))!; // count 4
    const kept = await sandbox(s, 1); // seq 5, on the chain
    const lost = writeOrphan(dir, { prev: h.head, seq: 5, sandboxId: 'sbx-lost' });

    const again = store(dir);
    const out = await warnings(async () => {
      expect(await again.head(STREAM)).toEqual({ stream: STREAM, head: kept.digest, count: 5 });
    });
    expect(out).toContain(
      `1 record(s) no chain reaches: ${lost} at seq 5, where the chain holds ${kept.digest}`,
    );
    expect(out).toContain('Nothing is rewritten');
    // The store goes on taking appends, from the head it had.
    expect(
      (await again.append({ stream: STREAM, kind: 'use', subject: 'policy', body: {} })).record,
    ).toMatchObject({ seq: 6, prev: kept.digest });
  });

  it('leaves the head alone when two records claim one place', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const h = (await s.head(STREAM))!;
    const a = writeOrphan(dir, { prev: h.head, seq: 5, sandboxId: 'sbx-a' });
    const b = writeOrphan(dir, { prev: h.head, seq: 5, sandboxId: 'sbx-b' });

    const again = store(dir);
    const out = await warnings(async () => {
      expect(await again.head(STREAM)).toEqual(h);
    });
    expect(out).toContain('2 records claim seq 5');
    for (const d of [a, b]) expect(out).toContain(d);
    expect(out).toContain('Run verify-provenance.py --store to inspect.');
    expect((await again.chain(STREAM)).map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  });

  it('leaves a malformed head as it is instead of replacing it from the records', async () => {
    const dir = freshDir();
    const s = store(dir);
    await onboard(s);
    const head = join(dir, 'heads', `${sha256Hex(STREAM)}.json`);
    writeFileSync(head, JSON.stringify({ stream: STREAM, head: [], count: 4 }));
    const out = await warnings(async () => {
      await expect(store(dir).head(STREAM)).rejects.toThrow(/is malformed/);
    });
    expect(out).toContain(`provenance ${STREAM}: provenance head for ${STREAM} is malformed`);
    expect(JSON.parse(readFileSync(head, 'utf8')).head).toEqual([]);
  });
});
