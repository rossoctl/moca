import { afterEach, describe, expect, it } from 'vitest';
import { openSbx, sbxMain } from '../src/sbx/cli.js';
import {
  addCredential,
  expandPreset,
  NOT_OFFERED,
  presetById,
  type Preset,
} from '../src/sbx/credentials.js';
import { repoId } from '../src/sbx/push.js';
import { cleanupTmp, fakeCp, repo, setup, tmp, type Handler } from './helpers/sbx.js';

afterEach(cleanupTmp);

const PAT = 'ghp_x';
const ok: Handler = () => ({ status: 204 });

function run(
  argv: string[],
  routes: Record<string, Handler>,
  o: { stdin?: string; tty?: boolean; cwd?: string } = {},
) {
  const s = setup();
  const cp = fakeCp(routes);
  let stdinReads = 0;
  const code = sbxMain(argv, s.env, s.io, {
    home: s.home,
    fetchImpl: cp.fetchImpl,
    ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
    stdinIsTTY: o.tty === true,
    readStdin: async () => (stdinReads++, o.stdin ?? ''),
  });
  return {
    code,
    cp,
    s,
    reads: () => stdinReads,
    text: () => [...s.io.outs, ...s.io.errs].join('\n'),
  };
}

describe('mocactl sbx credentials add --preset', () => {
  it('stores github as one basic credential on both hosts, and never prints the PAT', async () => {
    const r = run(
      ['credentials', 'add', 'github', '--preset', 'github'],
      { 'PUT /v1/credentials/github': ok },
      { stdin: `${PAT}\n` },
    );
    expect(await r.code).toBe(0);
    expect(r.cp.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['PUT /v1/credentials/github']);
    expect(r.cp.calls[0]!.body).toEqual({
      kind: 'basic',
      consumer: 'sandbox-egress',
      destination: { hosts: ['github.com', 'api.github.com'] },
      secret: { username: 'x-access-token', password: PAT },
    });
    const text = r.text();
    expect(text).toContain('stored credential github for github.com, api.github.com');
    expect(text).toContain('fine-grained PAT');
    expect(text).not.toContain(PAT);
  });

  it('stores github-mcp as a bearer credential', async () => {
    const r = run(
      ['credentials', 'add', 'ghmcp', '--preset', 'github-mcp'],
      { 'PUT /v1/credentials/ghmcp': ok },
      { stdin: PAT },
    );
    expect(await r.code).toBe(0);
    expect(r.cp.calls[0]!.body).toMatchObject({
      kind: 'bearer',
      consumer: 'sandbox-egress',
      destination: { hosts: ['api.githubcopilot.com'] },
      secret: { token: PAT },
    });
    expect(r.text()).not.toContain(PAT);
  });

  it('is a usage error with --host or --kind, and an unknown id lists the known ones', async () => {
    let r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--host', 'x.example'],
      {},
      { stdin: PAT },
    );
    expect(await r.code).toBe(2);
    expect(r.reads()).toBe(0);
    expect(r.cp.calls).toEqual([]);
    r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--kind', 'bearer'],
      {},
      { stdin: PAT },
    );
    expect(await r.code).toBe(2);
    r = run(['credentials', 'add', 'g', '--preset', 'nope'], {}, { stdin: PAT });
    expect(await r.code).toBe(2);
    expect(r.text()).toContain('github');
    expect(r.text()).toContain('github-mcp');
    expect(r.reads()).toBe(0);
  });

  it('rejects a preset whose derived names would not fit, before reading stdin', async () => {
    const s = setup();
    const cp = fakeCp({});
    const opened = await openSbx({}, s.env, s.io, { home: s.home, fetchImpl: cp.fetchImpl });
    if (typeof opened === 'number') throw new Error('not logged in');
    let reads = 0;
    const two: Preset = {
      id: 'two',
      description: 'd',
      hint: 'h',
      credentials: [
        { suffix: '', kind: 'bearer', destinations: ['a.example'], fixed: {}, stdinField: 'token' },
        {
          suffix: 'api',
          kind: 'bearer',
          destinations: ['b.example'],
          fixed: {},
          stdinField: 'token',
        },
      ],
    };
    const code = await addCredential(
      { ...opened, io: s.io, json: false },
      {
        name: 'x'.repeat(38),
        preset: 'two',
        hosts: [],
        readStdin: async () => (reads++, PAT),
        stdinIsTTY: false,
      },
      [two],
    );
    expect(code).toBe(2);
    expect(reads).toBe(0);
  });
});

describe('expandPreset', () => {
  const two: Preset = {
    id: 'two',
    description: 'd',
    hint: 'the hint',
    credentials: [
      {
        suffix: '',
        kind: 'basic',
        destinations: ['a.example'],
        fixed: { username: 'u' },
        stdinField: 'password',
      },
      {
        suffix: 'api',
        kind: 'basic',
        destinations: ['api.a.example'],
        binding: { header: 'Authorization', format: 'Bearer {password}' },
        fixed: { username: 'u' },
        stdinField: 'password',
      },
    ],
  };

  it('throws a programming error, without the secret, when a preset mixes stdin fields', () => {
    const mixed: Preset = {
      ...two,
      credentials: [two.credentials[0]!, { ...two.credentials[1]!, stdinField: 'token' }],
    };
    expect(() => expandPreset(mixed, 'work', 's3cret')).toThrow(/mixes stdin fields/);
    expect(() => expandPreset(mixed, 'work', 's3cret')).not.toThrow(/s3cret/);
  });

  it('names the credentials NAME and NAME-suffix, and carries the binding', () => {
    const out = expandPreset(two, 'work', 's3cret');
    expect(out.map((e) => e.name)).toEqual(['work', 'work-api']);
    expect(out[0]!.req).toEqual({
      kind: 'basic',
      consumer: 'sandbox-egress',
      destination: { hosts: ['a.example'] },
      secret: { username: 'u', password: 's3cret' },
    });
    expect(out[1]!.req.binding).toEqual({ header: 'Authorization', format: 'Bearer {password}' });
  });

  it('finds a preset by id in the given catalog', () => {
    expect(presetById('github')?.id).toBe('github');
    expect(presetById('nope')).toBeUndefined();
    expect(presetById('two', [two])).toBe(two);
  });

  it('writes both credentials in order, and a failure on the second reports the first as stored', async () => {
    const s = setup();
    const cp = fakeCp({
      'PUT /v1/credentials/work': ok,
      'PUT /v1/credentials/work-api': () => ({
        status: 400,
        body: { error: 'invalid_request', message: 'store down' },
      }),
    });
    const opened = await openSbx({}, s.env, s.io, { home: s.home, fetchImpl: cp.fetchImpl });
    if (typeof opened === 'number') throw new Error('not logged in');
    const code = await addCredential(
      { ...opened, io: s.io, json: false },
      { name: 'work', preset: 'two', hosts: [], readStdin: async () => PAT, stdinIsTTY: false },
      [two],
    );
    expect(code).toBe(1);
    expect(cp.calls.map((c) => c.path)).toEqual([
      '/v1/credentials/work',
      '/v1/credentials/work-api',
    ]);
    const text = [...s.io.outs, ...s.io.errs].join('\n');
    expect(text).toContain('stored credential work for a.example');
    expect(text).toContain('work-api');
    expect(text).toContain('store down');
    expect(text).toContain('re-run');
    expect(text).not.toContain(PAT);
  });
});

describe('mocactl sbx credentials add --host', () => {
  it('sends a host with a path prefix through unchanged, as sandbox-egress', async () => {
    const r = run(
      [
        'credentials',
        'add',
        'corp',
        '--host',
        'mcp.corp.example/github',
        '--host',
        'b.example:8443',
      ],
      { 'PUT /v1/credentials/corp': ok },
      { stdin: 'tok\n' },
    );
    expect(await r.code).toBe(0);
    expect(r.cp.calls[0]!.body).toEqual({
      kind: 'bearer',
      consumer: 'sandbox-egress',
      destination: { hosts: ['mcp.corp.example/github', 'b.example:8443'] },
      secret: { token: 'tok' },
    });
    expect(r.text()).toContain(
      'stored credential corp for mcp.corp.example/github, b.example:8443',
    );
  });

  it('splits a comma-separated --host and trims each entry, across repeated flags', async () => {
    const r = run(
      [
        'credentials',
        'add',
        'corp',
        '--host',
        'a.example, b.example:8443/x,',
        '--host',
        'c.example',
      ],
      { 'PUT /v1/credentials/corp': ok },
      { stdin: 'tok' },
    );
    expect(await r.code).toBe(0);
    expect(r.cp.calls[0]!.body).toMatchObject({
      destination: { hosts: ['a.example', 'b.example:8443/x', 'c.example'] },
    });
  });

  it('reads a non-preset basic credential as field=value lines, and never prints the password', async () => {
    const r = run(
      ['credentials', 'add', 'corp', '--host', 'a.example', '--kind', 'basic'],
      { 'PUT /v1/credentials/corp': ok },
      { stdin: 'username=svc\npassword=pw-fixture=with=equals\n' },
    );
    expect(await r.code).toBe(0);
    expect(r.cp.calls[0]!.body).toEqual({
      kind: 'basic',
      consumer: 'sandbox-egress',
      destination: { hosts: ['a.example'] },
      secret: { username: 'svc', password: 'pw-fixture=with=equals' },
    });
    expect(r.text()).not.toContain('pw-fixture');
    // A missing field is a usage error naming it, before any request.
    const bad = run(
      ['credentials', 'add', 'corp', '--host', 'a.example', '--kind', 'basic'],
      {},
      { stdin: 'username=svc\n' },
    );
    expect(await bad.code).toBe(2);
    expect(bad.text()).toContain('stdin is missing password=…');
    expect(bad.cp.calls).toEqual([]);
  });

  it('prints one JSON object on stdout with --json: each credential, its hosts and status', async () => {
    const r = run(
      ['credentials', 'add', 'github', '--preset', 'github-mcp', '--json'],
      { 'PUT /v1/credentials/github': ok },
      { stdin: PAT },
    );
    expect(await r.code).toBe(0);
    // stdout is the JSON alone (the progress lines go to stderr), so it parses whole.
    const j = JSON.parse(r.s.io.outs.join('')) as unknown;
    expect(j).toEqual({
      credentials: [{ name: 'github', hosts: ['api.githubcopilot.com'], status: 'stored' }],
    });
    expect(r.s.io.outs.join('')).not.toContain(PAT);
  });

  it('needs a host or a preset, and a piped secret', async () => {
    let r = run(['credentials', 'add', 'corp'], {}, { stdin: 'tok' });
    expect(await r.code).toBe(2);
    r = run(['credentials', 'add', 'corp', '--host', 'a.example'], {}, { tty: true });
    expect(await r.code).toBe(2);
    expect(r.reads()).toBe(0);
    expect(r.cp.calls).toEqual([]);
  });

  it('refuses --host outside credentials add', async () => {
    const r = run(['list', '--host', 'a.example'], {});
    expect(await r.code).toBe(2);
  });
});

describe('mocactl sbx credentials presets', () => {
  it('lists the ids with description and destinations, reading no stdin and making no request', async () => {
    const r = run(['credentials', 'presets'], {}, { stdin: 'x' });
    expect(await r.code).toBe(0);
    expect(r.reads()).toBe(0);
    expect(r.cp.calls).toEqual([]);
    const out = r.s.io.outs.join('');
    expect(out).toContain('github');
    expect(out).toContain('github-mcp');
    expect(out).toContain('api.github.com');
  });

  it('prints JSON with --json', async () => {
    const r = run(['credentials', 'presets', '--json'], {});
    expect(await r.code).toBe(0);
    const j = JSON.parse(r.s.io.outs.join('')) as {
      presets: { id: string; destinations: string[] }[];
    };
    expect(j.presets.map((p) => p.id)).toEqual(['github', 'github-mcp']);
    expect(j.presets[0]!.destinations).toEqual(['github.com', 'api.github.com']);
  });
});

describe('mocactl sbx credentials list and delete', () => {
  const listed = {
    credentials: [
      {
        name: 'github',
        kind: 'basic',
        consumer: 'sandbox-egress',
        destination: { hosts: ['github.com', 'api.github.com'] },
        binding: [{ header: 'Authorization', format: 'Basic {username}:{password}' }],
      },
    ],
  };

  it('lists names and destinations, never a secret', async () => {
    const r = run(['credentials', 'list'], {
      'GET /v1/credentials': () => ({
        status: 200,
        body: { credentials: [{ ...listed.credentials[0], secret: { password: PAT } }] },
      }),
    });
    expect(await r.code).toBe(0);
    const out = r.s.io.outs.join('');
    expect(out).toContain('github');
    expect(out).toContain('github.com,api.github.com');
    expect(out).not.toContain(PAT);
  });

  it('lists with `credentials ls` (the old name) as with `list`; both refuse extra arguments', async () => {
    for (const sub of ['list', 'ls']) {
      const r = run(['credentials', sub], {
        'GET /v1/credentials': () => ({ status: 200, body: listed }),
      });
      expect(await r.code).toBe(0);
      expect(r.s.io.outs.join('')).toContain('github.com,api.github.com');
      expect(r.s.io.errs.join('')).toBe('');
    }
    for (const sub of ['list', 'ls']) {
      const bad = run(['credentials', sub, 'extra'], {});
      expect(await bad.code).toBe(2);
      expect(bad.cp.calls).toEqual([]);
    }
  });

  it('bare credentials points at credentials list and prints its subcommands, with no request', async () => {
    for (const argv of [['credentials'], ['credentials', '--json']]) {
      const r = run(argv, {});
      expect(await r.code).toBe(2);
      const err = r.s.io.errs.join('');
      expect(err).toMatch(
        /^sbx: credentials needs a subcommand; to list the credentials, use 'mocactl sbx credentials list'\nusage:\n/,
      );
      expect(err).toContain('mocactl sbx credentials add NAME');
      expect(err).not.toContain('mocactl sbx templates');
      expect(r.s.io.outs.join('')).toBe('');
      expect(r.cp.calls).toEqual([]);
    }
  });

  it('deletes a credential it lists', async () => {
    const r = run(['credentials', 'delete', 'github'], {
      'GET /v1/credentials': () => ({ status: 200, body: listed }),
      'DELETE /v1/credentials/github': ok,
    });
    expect(await r.code).toBe(0);
    expect(r.cp.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/credentials',
      'DELETE /v1/credentials/github',
    ]);
  });

  it('needs only the sandbox login, not a harness', async () => {
    const s = setup({ loggedIn: false });
    const cp = fakeCp({});
    const code = await sbxMain(['credentials', 'list'], s.env, s.io, {
      home: s.home,
      fetchImpl: cp.fetchImpl,
    });
    expect(code).toBe(3);
  });
});

describe('mocactl sbx credentials, errors', () => {
  it('reports an unmounted route (404 not_found) as not offered, exit 2, on every route', async () => {
    for (const [argv, stdin] of [
      [['credentials', 'list'], ''],
      [['credentials', 'delete', 'g'], ''],
      [['credentials', 'add', 'g', '--preset', 'github'], PAT],
    ] as const) {
      const r = run([...argv], {}, { stdin });
      expect(await r.code).toBe(2);
      expect(r.s.io.errs.join('\n')).toContain(NOT_OFFERED);
    }
  });

  it("prints the server's message for a 409 destination_conflict, exit 2", async () => {
    const msg = "destination 'github.com' is already held by credential 'other'";
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github'],
      {
        'PUT /v1/credentials/g': () => ({
          status: 409,
          body: { error: 'destination_conflict', message: msg },
        }),
      },
      { stdin: PAT },
    );
    expect(await r.code).toBe(2);
    expect(r.s.io.errs.join('\n')).toContain(msg);
    expect(r.text()).not.toContain(PAT);
  });

  it('reports not_enrolled as the other sbx commands do', async () => {
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github'],
      {
        'PUT /v1/credentials/g': () => ({
          status: 403,
          body: { error: 'not_enrolled', message: 'github:1 is not enrolled' },
        }),
      },
      { stdin: PAT },
    );
    expect(await r.code).toBe(1);
    expect(r.s.io.errs.join('\n')).toContain('ask an operator');
  });
});

describe('mocactl sbx credentials add with a target (#1411)', () => {
  const NOT_SUPPORTED = 'this control plane does not support credential scopes; nothing was stored';
  const found: Handler = () => ({ status: 404, body: { error: 'credential_not_found' } });
  /** A list answering `before` the first time and `after` from the second on. */
  const lists = (before: unknown[], after: unknown[]): Handler => {
    let n = 0;
    return () => ({ status: 200, body: { credentials: n++ === 0 ? before : after } });
  };
  const methods = (r: ReturnType<typeof run>) => r.cp.calls.map((c) => `${c.method} ${c.path}`);

  it('--here probes, PUTs the worktree project as the scope, checks, and never prints the PAT', async () => {
    const wt = repo();
    const project = await repoId(wt);
    const r = run(
      ['credentials', 'add', 'github-write', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], [{ name: 'github-write', scope: [{ project }] }]),
        'PATCH /v1/credentials/github-write': found,
        'PUT /v1/credentials/github-write': ok,
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(0);
    expect(methods(r)).toEqual([
      'GET /v1/credentials',
      'PATCH /v1/credentials/github-write',
      'PUT /v1/credentials/github-write',
      'GET /v1/credentials',
    ]);
    expect(r.cp.calls[1]!.body).toEqual({ scope: null, expect: null });
    expect((r.cp.calls[2]!.body as { scope: unknown }).scope).toEqual([{ project }]);
    expect(r.text()).not.toContain(PAT);
  });

  it('a probe answered not_found is the unsupported copy, exit 2, and no PUT', async () => {
    const wt = repo();
    const r = run(
      ['credentials', 'add', 'github-write', '--preset', 'github', '--here'],
      { 'GET /v1/credentials': lists([], []) },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(2);
    expect(methods(r)).toEqual(['GET /v1/credentials', 'PATCH /v1/credentials/github-write']);
    expect(r.text()).toContain(NOT_SUPPORTED);
  });

  it('a probe answered invalid_request (a harness-profile control plane) is unsupported too', async () => {
    const wt = repo();
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], []),
        'PATCH /v1/credentials/g': () => ({ status: 400, body: { error: 'invalid_request' } }),
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(2);
    expect(methods(r)).not.toContain('PUT /v1/credentials/g');
    expect(r.text()).toContain(NOT_SUPPORTED);
  });

  it('a probe answered by anything but credential_not_found stores nothing, and a dead network is a failure', async () => {
    const wt = repo();
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], []),
        'PATCH /v1/credentials/g': () => ({ status: 400, body: { error: 'boom' } }),
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(2);
    expect(methods(r)).not.toContain('PUT /v1/credentials/g');
    const down = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], []),
        'PATCH /v1/credentials/g': () => new Error('connection refused'),
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await down.code).toBe(4);
    expect(methods(down)).not.toContain('PUT /v1/credentials/g');
  });

  it('a name already listed is not probed: scope null means supported, no scope key means not', async () => {
    const wt = repo();
    const project = await repoId(wt);
    const yes = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists(
          [{ name: 'g', scope: null }],
          [{ name: 'g', scope: [{ project }] }],
        ),
        'PUT /v1/credentials/g': ok,
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await yes.code).toBe(0);
    expect(methods(yes)).toEqual([
      'GET /v1/credentials',
      'PUT /v1/credentials/g',
      'GET /v1/credentials',
    ]);
    const no = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      { 'GET /v1/credentials': lists([{ name: 'g' }], []), 'PUT /v1/credentials/g': ok },
      { stdin: PAT, cwd: wt },
    );
    expect(await no.code).toBe(2);
    expect(methods(no)).toEqual(['GET /v1/credentials']);
    expect(no.text()).toContain(NOT_SUPPORTED);
  });

  it('deletes a credential the control plane stored unscoped, and exits 1', async () => {
    const wt = repo();
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], [{ name: 'g', scope: null }]),
        'PATCH /v1/credentials/g': found,
        'PUT /v1/credentials/g': ok,
        'DELETE /v1/credentials/g': ok,
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(1);
    expect(methods(r)).toContain('DELETE /v1/credentials/g');
    expect(r.text()).toContain("the control plane stored 'g' without its scope; deleted it");
    expect(r.text()).not.toContain(PAT);
  });

  it('without a target sends no scope key and makes no probe or list', async () => {
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github'],
      { 'PUT /v1/credentials/g': ok },
      { stdin: PAT },
    );
    expect(await r.code).toBe(0);
    expect(methods(r)).toEqual(['PUT /v1/credentials/g']);
    expect('scope' in (r.cp.calls[0]!.body as object)).toBe(false);
  });

  it('scopes every credential of a preset and rolls back only the one that came back unscoped', async () => {
    const two: Preset = {
      id: 'two',
      description: 'd',
      hint: 'h',
      credentials: [
        { suffix: '', kind: 'bearer', destinations: ['a.example'], fixed: {}, stdinField: 'token' },
        {
          suffix: 'api',
          kind: 'bearer',
          destinations: ['b.example'],
          fixed: {},
          stdinField: 'token',
        },
      ],
    };
    const s = setup();
    const sel = { role: 'w' };
    const cp = fakeCp({
      'GET /v1/credentials': lists(
        [],
        [
          { name: 'x', scope: [sel] },
          { name: 'x-api', scope: null },
        ],
      ),
      'PATCH /v1/credentials/x': found,
      'PUT /v1/credentials/x': ok,
      'PUT /v1/credentials/x-api': ok,
      'DELETE /v1/credentials/x-api': ok,
    });
    const opened = await openSbx({}, s.env, s.io, { home: s.home, fetchImpl: cp.fetchImpl });
    if (typeof opened === 'number') throw new Error('not logged in');
    const code = await addCredential(
      { ...opened, io: s.io, json: false },
      {
        name: 'x',
        preset: 'two',
        hosts: [],
        readStdin: async () => PAT,
        stdinIsTTY: false,
        target: { selector: sel },
      },
      [two],
    );
    expect(code).toBe(1);
    const puts = cp.calls.filter((c) => c.method === 'PUT');
    expect(puts.map((c) => (c.body as { scope: unknown }).scope)).toEqual([[sel], [sel]]);
    expect(cp.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/v1/credentials/x-api',
    ]);
  });

  it('a credential missing from the post-write list is unverified: deleted, exit 1', async () => {
    const wt = repo();
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], []),
        'PATCH /v1/credentials/g': found,
        'PUT /v1/credentials/g': ok,
        'DELETE /v1/credentials/g': () => ({
          status: 404,
          body: { error: 'credential_not_found' },
        }),
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(1);
    expect(methods(r)).toContain('DELETE /v1/credentials/g');
    expect(r.text()).toContain("sbx: could not confirm 'g' was stored with its scope; deleted it");
  });

  it('a failed rollback DELETE says the unscoped credential is live and how to remove it', async () => {
    const wt = repo();
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': lists([], [{ name: 'g', scope: null }]),
        'PATCH /v1/credentials/g': found,
        'PUT /v1/credentials/g': ok,
        'DELETE /v1/credentials/g': () => ({ status: 500, body: { error: 'boom' } }),
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(1);
    expect(r.text()).toContain(
      "sbx: the control plane stored 'g' without its scope and deleting it failed: run 'mocactl sbx credentials delete g'",
    );
    expect(r.text()).not.toContain('; deleted it');
  });

  it('a failed post-write list names each written credential to check', async () => {
    const wt = repo();
    let n = 0;
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here'],
      {
        'GET /v1/credentials': () =>
          n++ === 0
            ? { status: 200, body: { credentials: [] } }
            : { status: 500, body: { error: 'boom' } },
        'PATCH /v1/credentials/g': found,
        'PUT /v1/credentials/g': ok,
      },
      { stdin: PAT, cwd: wt },
    );
    expect(await r.code).toBe(1);
    expect(r.text()).toContain(
      "sbx: could not confirm 'g' was stored with its scope: run 'mocactl sbx credentials list' to check, or 'mocactl sbx credentials delete g'",
    );
  });

  it('a probe answered 503 or 429 is a failure, not unsupported: no PUT, stdin unread', async () => {
    const wt = repo();
    for (const status of [503, 429]) {
      const r = run(
        ['credentials', 'add', 'g', '--preset', 'github', '--here'],
        {
          'GET /v1/credentials': lists([], []),
          'PATCH /v1/credentials/g': () => ({ status, body: { error: 'busy' } }),
        },
        { stdin: PAT, cwd: wt },
      );
      expect(await r.code).toBe(1);
      expect(methods(r)).not.toContain('PUT /v1/credentials/g');
      expect(r.reads()).toBe(0);
      expect(r.text()).not.toContain('does not support');
    }
  });

  it('a preset write failing partway still checks and rolls back what was stored', async () => {
    const two: Preset = {
      id: 'two',
      description: 'd',
      hint: 'h',
      credentials: [
        { suffix: '', kind: 'bearer', destinations: ['a.example'], fixed: {}, stdinField: 'token' },
        {
          suffix: 'api',
          kind: 'bearer',
          destinations: ['b.example'],
          fixed: {},
          stdinField: 'token',
        },
      ],
    };
    const s = setup();
    const sel = { role: 'w' };
    const cp = fakeCp({
      'GET /v1/credentials': lists([], [{ name: 'x', scope: null }]),
      'PATCH /v1/credentials/x': found,
      'PUT /v1/credentials/x': ok,
      'PUT /v1/credentials/x-api': () => ({ status: 400, body: { error: 'invalid_request' } }),
      'DELETE /v1/credentials/x': ok,
    });
    const opened = await openSbx({}, s.env, s.io, { home: s.home, fetchImpl: cp.fetchImpl });
    if (typeof opened === 'number') throw new Error('not logged in');
    const code = await addCredential(
      { ...opened, io: s.io, json: false },
      {
        name: 'x',
        preset: 'two',
        hosts: [],
        readStdin: async () => PAT,
        stdinIsTTY: false,
        target: { selector: sel },
      },
      [two],
    );
    expect(code).toBe(1);
    expect(cp.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/v1/credentials/x',
    ]);
  });

  it('prints the target warning on stderr before the write', async () => {
    const s = setup();
    const cp = fakeCp({
      'GET /v1/credentials': lists(
        [{ name: 'g', scope: null }],
        [{ name: 'g', scope: [{ a: '1' }] }],
      ),
      'PUT /v1/credentials/g': ok,
    });
    const opened = await openSbx({}, s.env, s.io, { home: s.home, fetchImpl: cp.fetchImpl });
    if (typeof opened === 'number') throw new Error('not logged in');
    const code = await addCredential(
      { ...opened, io: s.io, json: false },
      {
        name: 'g',
        hosts: ['a.example'],
        readStdin: async () => 'tok',
        stdinIsTTY: false,
        target: { selector: { a: '1' }, warning: 'WARN-TEXT' },
      },
    );
    expect(code).toBe(0);
    expect(s.io.errs.some((e) => e.includes('WARN-TEXT'))).toBe(true);
  });

  it('refuses --sandbox on credentials list, and list works outside a repository', async () => {
    const bad = run(['credentials', 'list', '--sandbox', 'x'], {});
    expect(await bad.code).toBe(2);
    expect(bad.cp.calls).toEqual([]);
    const lbl = run(['credentials', 'list', '--label', 'a=1'], {});
    expect(await lbl.code).toBe(2);
    const outside = tmp('no-repo-');
    const ok2 = run(
      ['credentials', 'list'],
      { 'GET /v1/credentials': () => ({ status: 200, body: { credentials: [] } }) },
      { cwd: outside },
    );
    expect(await ok2.code).toBe(0);
  });

  it('refuses several target kinds', async () => {
    const r = run(
      ['credentials', 'add', 'g', '--preset', 'github', '--here', '--label', 'a=1'],
      {},
      { stdin: PAT },
    );
    expect(await r.code).toBe(2);
    expect(r.cp.calls).toEqual([]);
  });
});
