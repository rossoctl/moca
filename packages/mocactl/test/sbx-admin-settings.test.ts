import { describe, expect, it } from 'vitest';
import { sbxMain } from '../src/sbx/cli.js';
import { columns, displayWidth } from '../src/sbx/commands.js';
import { fakeCp, setup } from './helpers/sbx.js';

// `mocactl sbx admin settings`: the effective-settings read (GET /v1/admin/settings).

const VIEW = {
  schema: 'moca-settings/1',
  policy: { digest: `sha256:${'d'.repeat(64)}`, record: `sha256:${'e'.repeat(64)}` },
  settings: [
    {
      key: 'sandbox.idleCeilingS',
      scope: 'deployment',
      value: 900,
      source: 'env:SH_SANDBOX_IDLE_CEILING_S',
      writeRole: 'operator',
      writer: 'deploy/sbx/setup.sh re-run (SBX_IDLE_CEILING_S)',
    },
    {
      key: 'sandbox.modesAllowed',
      scope: 'deployment',
      value: ['per-exec', 'lease'],
      source: 'default',
      writeRole: 'operator',
      writer: 'deploy/sbx/setup.sh re-run (SBX_MODES_ALLOWED)',
    },
    {
      key: 'sandbox.janitorToken',
      scope: 'deployment',
      set: true,
      source: 'env:SH_JANITOR_TOKEN',
      writeRole: 'operator',
      writer: 'deploy/sbx/setup.sh re-run (generated once)',
    },
    {
      key: 'relay.releaseToken',
      scope: 'deployment',
      set: false,
      source: 'default',
      writeRole: 'operator',
      writer: 'deploy/sbx/setup.sh re-run (SBX_RELEASE_CONTROL)',
    },
    {
      key: 'policy.quota',
      scope: 'policy',
      value: { templates: 100, buildsQueued: 10, active: 8, owned: 200, memoryMib: 8192 },
      source: 'policy:quota',
      writeRole: 'admin',
      writer: 'mocactl sbx templates quota default --templates N',
    },
    {
      key: 'host.kvm-1.agentInstall',
      scope: 'host',
      value: true,
      source: 'host-report:kvm-1',
      writeRole: 'host operator',
      writer: "the host's host-agent.env (SBX_AGENT_INSTALL)",
    },
    {
      key: 'host.kvm-1.reportedAt',
      scope: 'host',
      value: 1765224000,
      source: 'host-report:kvm-1',
      writeRole: 'host agent',
      writer: "the host agent's inventory, at every poll",
    },
    {
      key: 'host.kvm-2.reportedAt',
      scope: 'host',
      value: null,
      source: 'no-report:kvm-2',
      writeRole: 'host agent',
      writer: "the host agent's inventory, at every poll",
    },
  ],
};

/**
 * API 1.58.0 (#1332): the answering replica's heap and cgroup memory, in bytes. The cgroup's use
 * (its whole charge, page cache included) sits above the heap's, as it can.
 */
const RUNTIME = {
  heap: { heapSizeLimit: 436207616, usedHeapSize: 52428800, totalHeapSize: 62914560 },
  cgroup: { memoryMax: 536870912, memoryCurrent: 146800640 },
  readAt: 1765224000,
};

describe('mocactl sbx admin settings', () => {
  it("prints the runtime block after the settings, this replica's values at readAt, in MiB", async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/admin/settings': () => ({ status: 200, body: { ...VIEW, runtime: RUNTIME } }),
    });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    const out = io.outs.join('');
    const lines = out.split('\n');
    const heading = lines.indexOf(
      'runtime: this replica, measured at 2025-12-08T20:00:00.000Z (not settings)',
    );
    // After the settings table and the policy line.
    expect(heading).toBeGreaterThan(lines.findIndex((l) => l.startsWith('policy sha256:')));
    expect(lines[heading + 1]).toBe(
      '  heap       limit 416.0 MiB, used 50.0 MiB, allocated 60.0 MiB',
    );
    expect(lines[heading + 2]).toBe('  cgroup     limit 512.0 MiB, used 140.0 MiB');
    // Not a row of the settings table.
    expect(lines.filter((l) => /^(heap|cgroup|runtime)\./.test(l))).toEqual([]);
  });

  it('prints no limit for max and - for a cgroup value the control plane could not read', async () => {
    const { home, env, io } = setup();
    const runtime = { ...RUNTIME, cgroup: { memoryMax: 'max', memoryCurrent: null } };
    const cp = fakeCp({
      'GET /v1/admin/settings': () => ({ status: 200, body: { ...VIEW, runtime } }),
    });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    expect(io.outs.join('')).toContain('\n  cgroup     limit no limit, used -\n');
    const io2 = setup();
    const unread = { ...RUNTIME, cgroup: { memoryMax: null, memoryCurrent: null } };
    const cp2 = fakeCp({
      'GET /v1/admin/settings': () => ({ status: 200, body: { ...VIEW, runtime: unread } }),
    });
    expect(
      await sbxMain(['admin', 'settings'], io2.env, io2.io, {
        home: io2.home,
        fetchImpl: cp2.fetchImpl,
      }),
    ).toBe(0);
    expect(io2.io.outs.join('')).toContain('\n  cgroup     limit -, used -\n');
  });

  it('carries the runtime block with --json as answered', async () => {
    const { home, env, io } = setup();
    const body = { ...VIEW, runtime: RUNTIME };
    const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body }) });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['admin', 'settings', '--json'], env, io, opts)).toBe(0);
    expect(JSON.parse(io.outs.join(''))).toEqual(body);
  });

  it("prints an older control plane's answer, without the block, as before", async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body: VIEW }) });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    const out = io.outs.join('');
    expect(out).not.toContain('runtime');
    expect(
      out.endsWith(`policy sha256:${'d'.repeat(64)} (record sha256:${'e'.repeat(64)})\n`),
    ).toBe(true);
  });

  it('prints the settings as a table: value or set/unset, source, who and how', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body: VIEW }) });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    expect(cp.calls.map((k) => `${k.method} ${k.path}`)).toEqual(['GET /v1/admin/settings']);
    const lines = io.outs.join('').split('\n');
    expect(lines[0]).toMatch(/^KEY +VALUE +SOURCE +WHO +HOW$/);
    const row = (key: string) => lines.find((l) => l.startsWith(`${key} `))!.split(/ {2,}/);
    expect(row('sandbox.idleCeilingS')).toEqual([
      'sandbox.idleCeilingS',
      '900',
      'env:SH_SANDBOX_IDLE_CEILING_S',
      'operator',
      'deploy/sbx/setup.sh re-run (SBX_IDLE_CEILING_S)',
    ]);
    expect(row('sandbox.modesAllowed').slice(1, 3)).toEqual(['per-exec,lease', 'default']);
    expect(row('sandbox.janitorToken')[1]).toBe('set');
    expect(row('relay.releaseToken')[1]).toBe('unset');
    // An object past the cell's width is cut; --json has it whole.
    expect(row('policy.quota')[1]).toMatch(/^\{"templates":100,.*…$/);
    expect(row('host.kvm-1.agentInstall').slice(1, 3)).toEqual(['true', 'host-report:kvm-1']);
    // A host's reportedAt as an ISO time (--json keeps the epoch); a host that never reported: -.
    expect(row('host.kvm-1.reportedAt').slice(1, 3)).toEqual([
      '2025-12-08T20:00:00.000Z',
      'host-report:kvm-1',
    ]);
    expect(row('host.kvm-2.reportedAt').slice(1, 3)).toEqual(['-', 'no-report:kvm-2']);
    expect(lines).toContain(`policy sha256:${'d'.repeat(64)} (record sha256:${'e'.repeat(64)})`);
  });

  it('cuts a non-ASCII value by code point and keeps the columns aligned', async () => {
    const { home, env, io } = setup();
    // 60 astral code points (each a surrogate pair in UTF-16): a cut by .length would split one.
    const long = '\u{1F600}'.repeat(60);
    const view = {
      ...VIEW,
      settings: [
        { ...VIEW.settings[0]!, key: 'a.wide', value: '漢字' },
        { ...VIEW.settings[0]!, key: 'b.astral', value: long },
        { ...VIEW.settings[0]!, key: 'c.ascii', value: 'plain' },
      ],
    };
    const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body: view }) });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    const lines = io.outs.join('').split('\n');
    const cell = lines.find((l) => l.startsWith('b.astral '))!.split(/ {2,}/)[1]!;
    expect([...cell]).toHaveLength(48);
    expect(cell.endsWith('…')).toBe(true);
    expect(cell).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    // The SOURCE column starts at the same display column on every row.
    const at = (key: string) => {
      const l = lines.find((x) => x.startsWith(`${key} `))!;
      return displayWidth(l.slice(0, l.indexOf('env:')));
    };
    expect(at('a.wide')).toBe(at('c.ascii'));
    expect(at('b.astral')).toBe(at('c.ascii'));
  });

  it('collapses a newline or tab in a value, so a value cannot forge a row', async () => {
    const { home, env, io } = setup();
    const forged = 'ok\nhost.kvm-1.token  set  env:SH_HOST_TOKEN_KVM_1  operator  forged';
    const view = {
      ...VIEW,
      settings: [
        { ...VIEW.settings[0]!, key: 'policy.allowedRegistries', value: ['quay.io', forged] },
        { ...VIEW.settings[0]!, key: 'relay.releaseControlUrl', value: 'https://r.local\n\tx' },
      ],
    };
    const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body: view }) });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    const lines = io.outs.join('').split('\n');
    // The header, the two rows, the policy line, and the final newline's empty string.
    expect(lines).toHaveLength(5);
    expect(lines.filter((l) => l.startsWith('host.'))).toEqual([]);
    expect(lines[1]).toMatch(/^policy\.allowedRegistries +quay\.io,ok host\.kvm-1\.token {2}set/);
    expect(lines[2]).toMatch(/^relay\.releaseControlUrl +https:\/\/r\.local x +env:/);
  });

  it('counts the BMP East Asian wide symbols two: watch, coffee, check mark, star, zodiac', () => {
    for (const cp of [
      0x231a, 0x23f0, 0x2615, 0x2648, 0x2653, 0x2705, 0x274c, 0x2b50, 0xa960, 0xa97c, 0xfe10,
      0xfe19, 0xfe50, 0xfe6b,
    ])
      expect(displayWidth(String.fromCodePoint(cp)), cp.toString(16)).toBe(2);
    // Their narrow neighbors: keyboard (N), black sun (N), small form unassigned gap, Jamo Ext-A end.
    for (const cp of [0x2328, 0x2600, 0x2704, 0xfe53, 0xa97d])
      expect(displayWidth(String.fromCodePoint(cp)), cp.toString(16)).toBe(1);
    expect(
      columns(
        ['ID', 'NAME', 'TEMPLATE'],
        [
          ['sbx-1', '\u231a\u231a', 'tmpl-a'],
          ['sbx-2', 'plain', 'tmpl-b'],
        ],
      ),
    ).toBe('ID     NAME   TEMPLATE\nsbx-1  \u231a\u231a   tmpl-a\nsbx-2  plain  tmpl-b\n');
  });

  it('pads columns by display width, a wide character counting two', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('漢字')).toBe(4);
    expect(displayWidth('\u{1F600}')).toBe(2);
    expect(displayWidth('é')).toBe(1);
    expect(
      columns(
        ['K', 'V'],
        [
          ['漢', 'x'],
          ['ab', 'y'],
        ],
      ),
    ).toBe('K   V\n漢  x\nab  y\n');
  });

  it('counts the astral East Asian wide code points two, beyond the emoji blocks', () => {
    // Mahjong red dragon (W), Tangut, Khitan, Kana Supplement, Nushu, Ideographic Symbols.
    for (const ch of ['\u{1F004}', '\u{17000}', '\u{18B00}', '\u{1B000}', '\u{1B170}', '\u{16FE0}'])
      expect(displayWidth(ch)).toBe(2);
    // Narrow astral: mahjong east wind (N), mathematical bold A.
    expect(displayWidth('\u{1F000}')).toBe(1);
    expect(displayWidth('\u{1D400}')).toBe(1);
  });

  it('keeps the column after a mahjong or Tangut NAME aligned with a plain row', () => {
    expect(
      columns(
        ['ID', 'NAME', 'TEMPLATE'],
        [
          ['sbx-1', '\u{1F004}\u{1F004}', 'tmpl-a'],
          ['sbx-2', 'plain', 'tmpl-b'],
        ],
      ),
    ).toBe('ID     NAME   TEMPLATE\nsbx-1  \u{1F004}\u{1F004}   tmpl-a\nsbx-2  plain  tmpl-b\n');
    expect(
      columns(
        ['NAME', 'TEMPLATE'],
        [
          ['\u{17000}\u{1B170}\u{1B171}', 'tmpl-a'],
          ['plain', 'tmpl-b'],
        ],
      ),
    ).toBe('NAME    TEMPLATE\n\u{17000}\u{1B170}\u{1B171}  tmpl-a\nplain   tmpl-b\n');
  });

  it("prints the control plane's version on the first line (#1345)", async () => {
    const run = async (body: unknown) => {
      const { home, env, io } = setup();
      const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body }) });
      expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
        0,
      );
      return io.outs.join('').split('\n');
    };
    const tagged = await run({ ...VIEW, version: '0.13.0' });
    expect(tagged[0]).toBe('control plane: 0.13.0');
    expect(tagged[1]).toMatch(/^KEY +VALUE +SOURCE +WHO +HOW$/);
    expect(tagged.filter((l) => l.startsWith('control plane:'))).toHaveLength(1);
    expect((await run({ ...VIEW, version: 'main-0123abc' }))[0]).toBe(
      'control plane: main-0123abc',
    );
    // dev: what it means.
    expect((await run({ ...VIEW, version: 'dev' }))[0]).toBe(
      'control plane: dev (no release version)',
    );
    // A control plane that reports none, as mocactl --version says it.
    expect((await run({ ...VIEW, version: null }))[0]).toBe('control plane: version unknown');
    // A version cannot forge a line.
    const forged = await run({ ...VIEW, version: '0.13.0\nsandbox.janitorToken  unset' });
    expect(forged[0]).toMatch(/^control plane: 0\.13\.0/);
    expect(forged[1]).toMatch(/^KEY +VALUE/);
    // An older control plane's answer has no version: no line, the table first.
    expect((await run(VIEW))[0]).toMatch(/^KEY +VALUE +SOURCE +WHO +HOW$/);
  });

  it('passes the version through with --json (#1345)', async () => {
    for (const version of ['0.13.0', 'dev', null]) {
      const { home, env, io } = setup();
      const body = { ...VIEW, version };
      const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body }) });
      const opts = { home, fetchImpl: cp.fetchImpl };
      expect(await sbxMain(['admin', 'settings', '--json'], env, io, opts)).toBe(0);
      expect(JSON.parse(io.outs.join(''))).toEqual(body);
    }
  });

  it('prints the answer as sent with --json', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({ 'GET /v1/admin/settings': () => ({ status: 200, body: VIEW }) });
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['admin', 'settings', '--json'], env, io, opts)).toBe(0);
    expect(JSON.parse(io.outs.join(''))).toEqual(VIEW);
  });

  it('says so without a template store', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/admin/settings': () => ({ status: 200, body: { ...VIEW, policy: null } }),
    });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      0,
    );
    expect(io.outs.join('')).toContain('no template store: no policy\n');
  });

  it('fails with the control plane message for a non-admin (403)', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({
      'GET /v1/admin/settings': () => ({
        status: 403,
        body: { error: 'forbidden', message: 'reading the settings requires the admin role' },
      }),
    });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      1,
    );
    expect(io.errs.join('')).toContain('reading the settings requires the admin role');
    expect(io.outs.join('')).toBe('');
  });

  it('says the control plane is too old, naming the release, when the route 404s', async () => {
    const { home, env, io } = setup();
    // An older control plane's bare 404 for the unmounted route: not "no sandbox routes".
    const cp = fakeCp({
      'GET /v1/admin/settings': () => ({ status: 404, body: { error: 'not_found' } }),
    });
    expect(await sbxMain(['admin', 'settings'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(
      1,
    );
    expect(io.errs.join('')).toContain('this control plane is too old for `sbx admin settings`');
    expect(io.errs.join('')).toContain('v0.13.0');
    expect(io.errs.join('')).not.toContain('no sandbox routes');
  });

  it('takes no argument, and sends nothing for a usage error', async () => {
    const { home, env, io } = setup();
    const cp = fakeCp({});
    const opts = { home, fetchImpl: cp.fetchImpl };
    expect(await sbxMain(['admin', 'settings', 'extra'], env, io, opts)).toBe(2);
    expect(await sbxMain(['admin', 'settingz'], env, io, opts)).toBe(2);
    expect(cp.calls).toEqual([]);
  });

  it('names the command in the admin help', async () => {
    const { home, env, io } = setup();
    expect(await sbxMain(['admin', '--help'], env, io, { home })).toBe(0);
    expect(io.outs.join('') + io.errs.join('')).toContain('mocactl sbx admin settings [--json]');
  });
});
