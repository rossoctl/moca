import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import type { Runtime } from '../src/runtime.js';
import { debugCategories, debugUrl, wrapHttpDebug } from '../src/http-debug.js';
import { cleanupTmp, fakeCp, LOGIN, sandbox, SBX, setup, TOKEN, URL_ } from './helpers/sbx.js';

// MOCACTL_DEBUG=http: one stderr line per HTTP attempt: method, URL, status or error, duration.
// No header and no body. example.invalid hosts only.

afterEach(cleanupTmp);

const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/;
/** setup()'s stored API token: sent as the Authorization header, never printed. */
const LOGIN_TOKEN = LOGIN.apiToken;

/** A clock that advances `step` ms on each read. */
const ticking = (step: number) => {
  let t = 1000;
  return () => (t += step);
};

/** A body whose chunks the test pushes, and which it ends or fails. */
function pushedBody() {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (ctl) => void (c = ctl) });
  return {
    body,
    push: (s: string) => c.enqueue(new TextEncoder().encode(s)),
    close: () => c.close(),
    fail: (err: unknown) => c.error(err),
  };
}

describe('wrapHttpDebug', () => {
  it('prints the method, the URL with its query, the status and the duration', async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(85));
    await f(`${URL_}/v1/sandboxes?all=1&after=x`);
    await f(`${URL_}/v1/sandboxes`, { method: 'POST', body: '{}' });
    await f(new Request(`${URL_}/v1/things`, { method: 'DELETE' }));
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/sandboxes?all=1&after=x → 200 (85 ms)`,
      `[http] POST ${URL_}/v1/sandboxes → 200 (85 ms)`,
      `[http] DELETE ${URL_}/v1/things → 200 (85 ms)`,
    ]);
  });

  it('drops the userinfo and the fragment', async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    await f('https://ana:hunter2@cp.example.invalid/v1/x?q=1#frag');
    expect(lines).toEqual(['[http] GET https://cp.example.invalid/v1/x?q=1 → 204 (1 ms)']);
  });

  it("redacts a secret's value in the query, by its key or by its shape; keeps the rest", async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    const rt = `mrt_${'z'.repeat(43)}`;
    await f(`${URL_}/cb?code=abc&state=xyz&after=k1&limit=20`);
    await f(
      `${URL_}/up?X-Amz-Credential=AKIA1&X-Amz-Signature=deadbeef&access_token=t1&format=ndjson`,
    );
    await f(`${URL_}/v1/models?credential=gh&q=${encodeURIComponent(TOKEN.token)}&r=${rt}&flag`);
    expect(lines).toEqual([
      `[http] GET ${URL_}/cb?code=REDACTED&state=REDACTED&after=k1&limit=20 → 204 (1 ms)`,
      `[http] GET ${URL_}/up?X-Amz-Credential=REDACTED&X-Amz-Signature=REDACTED&access_token=REDACTED&format=ndjson → 204 (1 ms)`,
      // `credential` is `GET /v1/models`'s credential NAME, no secret, but every *credential key
      // is redacted: a name lost from the line costs less than a secret printed under one.
      `[http] GET ${URL_}/v1/models?credential=REDACTED&q=REDACTED&r=REDACTED&flag → 204 (1 ms)`,
    ]);
  });

  it('redacts API-key names, the PKCE verifier and a bare token; keeps look-alike keys', async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    const rt = `mrt_${'z'.repeat(43)}`;
    await f(`${URL_}/a?x-api-key=AKIA1&api-key=k2&x-goog-api-key=k3&private_key=k4&apikey=k5`);
    await f(`${URL_}/b?code_verifier=abc123&monkey=banana&keyboard=qwerty`);
    await f(`${URL_}/c?${rt}&flag`);
    expect(lines).toEqual([
      `[http] GET ${URL_}/a?x-api-key=REDACTED&api-key=REDACTED&x-goog-api-key=REDACTED&private_key=REDACTED&apikey=REDACTED → 204 (1 ms)`,
      `[http] GET ${URL_}/b?code_verifier=REDACTED&monkey=banana&keyboard=qwerty → 204 (1 ms)`,
      `[http] GET ${URL_}/c?REDACTED&flag → 204 (1 ms)`,
    ]);
  });

  it.each([
    ['device_code', 'GmRhmhcxhwAzkoEqiMEg'],
    ['client_assertion', 'signed-assertion-1'], // not JWT-shaped: the key alone redacts it,
    ['auth', 'abc123'],
    ['authorization', 'Basic YW5hOnB3'],
    ['client_credential', 'cc-1'],
    ['X-Amz-Credential', 'AKIA1/20261211/us-east-1/s3/aws4_request'],
  ])('redacts the value under %s', async (key, value) => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    await f(`${URL_}/d?${key}=${encodeURIComponent(value)}&limit=20`);
    expect(lines).toEqual([`[http] GET ${URL_}/d?${key}=REDACTED&limit=20 → 204 (1 ms)`]);
  });

  it('keeps keys that only look like the new ones: zipcode, author, credentials', async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    await f(`${URL_}/e?zipcode=10001&author=ana&credentials=list`);
    expect(lines).toEqual([
      `[http] GET ${URL_}/e?zipcode=10001&author=ana&credentials=list → 204 (1 ms)`,
    ]);
  });

  it('prints a URL it cannot parse without its userinfo, query or fragment', () => {
    expect(debugUrl('http://ana:hunter2@cp.example.invalid:99999/v1/x?token=t#f')).toBe(
      'http://cp.example.invalid:99999/v1/x?REDACTED',
    );
    expect(debugUrl('//ana:pw@cp.example.invalid:99999/v1#frag')).toBe(
      '//cp.example.invalid:99999/v1#REDACTED',
    );
    expect(debugUrl('not a url')).toBe('not a url');
  });

  it('keeps no part of a password in a URL it cannot parse, whatever the password holds', () => {
    const cases: [string, string][] = [
      ['https://ana:pa/ss@cp.example.invalid:443/v1', 'https://cp.example.invalid:443/v1'],
      ['https://ana:p?ss@cp.example.invalid', 'https://cp.example.invalid'],
      ['https://ana:p#ss@cp.example.invalid:99999/', 'https://cp.example.invalid:99999/'],
      ['https://ana:p@ss@cp.example.invalid:99999/', 'https://cp.example.invalid:99999/'],
      ['ana:pw@cp.example.invalid', 'ana:cp.example.invalid'],
    ];
    for (const [raw, want] of cases) {
      expect(debugUrl(raw)).toBe(want);
      for (const part of ['pa/ss', 'p?ss', 'p#ss', 'p@ss', 'ana:p', 'pw']) {
        expect(debugUrl(raw)).not.toContain(part);
      }
    }
  });

  it('prints no header and no body: no token, either way', async () => {
    const lines: string[] = [];
    const rt = `mrt_${'z'.repeat(43)}`;
    const fetchImpl = (async () =>
      Response.json({ token: TOKEN.token, refreshToken: rt })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    await f(`${URL_}/v1/auth/token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN.token}` },
      body: JSON.stringify({ refresh_token: rt }),
    });
    expect(lines).toEqual([`[http] POST ${URL_}/v1/auth/token → 200 (1 ms)`]);
    expect(lines.join('\n')).not.toMatch(JWT_RE);
    expect(lines.join('\n')).not.toContain('mrt_');
  });

  it("prints a transport failure's code, or AbortError when the request was aborted", async () => {
    const lines: string[] = [];
    const failing = (async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
      });
    }) as unknown as typeof fetch;
    const f = wrapHttpDebug(failing, (l) => lines.push(l), ticking(10));
    await expect(f(`${URL_}/v1/sandboxes`)).rejects.toThrow('fetch failed');
    const ac = new AbortController();
    ac.abort();
    await expect(f(`${URL_}/v1/sandboxes`, { signal: ac.signal })).rejects.toThrow();
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/sandboxes → UND_ERR_CONNECT_TIMEOUT (10 ms)`,
      // The same call again: the second attempt in this command.
      `[http] GET ${URL_}/v1/sandboxes → AbortError (10 ms) [try 2]`,
    ]);
  });

  it("names an abort by its signal's reason, and a nameless thrown value as Error", async () => {
    const lines: string[] = [];
    const rejecting = (async (_i: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) throw init.signal.reason;
      throw 'not an Error';
    }) as unknown as typeof fetch;
    const f = wrapHttpDebug(rejecting, (l) => lines.push(l), ticking(1));
    const timedOut = new AbortController();
    timedOut.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(f(`${URL_}/v1/a`, { signal: timedOut.signal })).rejects.toBeDefined();
    const custom = new AbortController();
    custom.abort('no name');
    await expect(f(`${URL_}/v1/b`, { signal: custom.signal })).rejects.toBeDefined();
    await expect(f(`${URL_}/v1/c`)).rejects.toBe('not an Error');
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/a → TimeoutError (1 ms)`,
      `[http] GET ${URL_}/v1/b → AbortError (1 ms)`,
      `[http] GET ${URL_}/v1/c → Error (1 ms)`,
    ]);
  });

  it('says a stream failed when its body throws a value with no name', async () => {
    const lines: string[] = [];
    const b = pushedBody();
    const fetchImpl = (async () =>
      new Response(b.body, {
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    const res = await f(`${URL_}/v1/turn`, { method: 'POST' });
    b.fail({});
    await expect(res.text()).rejects.toBeDefined();
    expect(lines.at(-1)).toBe(
      `[http] POST ${URL_}/v1/turn → 200 stream failed: Error after 0 bytes (2 ms)`,
    );
  });

  it('labels a stream when its headers arrive and again when it ends, with its bytes', async () => {
    const lines: string[] = [];
    const b = pushedBody();
    const fetchImpl = (async () =>
      new Response(b.body, {
        headers: { 'content-type': 'application/x-ndjson' },
      })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(5));
    const res = await f(`${URL_}/v1/export?format=ndjson`);
    expect(lines).toEqual([`[http] GET ${URL_}/v1/export?format=ndjson → 200 streaming (5 ms)`]);
    b.push('{"a":1}\n');
    b.push('{"secret":"mrt_x"}\n');
    b.close();
    expect(await res.text()).toBe('{"a":1}\n{"secret":"mrt_x"}\n');
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/export?format=ndjson → 200 streaming (5 ms)`,
      `[http] GET ${URL_}/v1/export?format=ndjson → 200 stream ended: 27 bytes (10 ms)`,
    ]);
  });

  it("passes a stream on with the answer's url, redirected and type", async () => {
    const lines: string[] = [];
    const b = pushedBody();
    const answer = new Response(b.body, { headers: { 'content-type': 'text/event-stream' } });
    // A fetched answer's; a constructed one has '', false and 'default'.
    Object.defineProperty(answer, 'url', { value: `${URL_}/v1/turn/final` });
    Object.defineProperty(answer, 'redirected', { value: true });
    Object.defineProperty(answer, 'type', { value: 'basic' });
    const fetchImpl = (async () => answer) as unknown as typeof fetch;
    const res = await wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1))(`${URL_}/v1/turn`);
    expect(res).not.toBe(answer);
    expect([res.url, res.redirected, res.type]).toEqual([`${URL_}/v1/turn/final`, true, 'basic']);
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'text/event-stream']);
    b.push('data: x\n\n');
    b.close();
    expect(await res.text()).toBe('data: x\n\n');
    expect(lines.at(-1)).toBe(`[http] GET ${URL_}/v1/turn → 200 stream ended: 9 bytes (2 ms)`);
  });

  it('says when a stream fails, or when its reader stops early', async () => {
    const lines: string[] = [];
    const bodies = [pushedBody(), pushedBody()];
    let n = 0;
    const fetchImpl = (async () =>
      new Response(bodies[n++]!.body, {
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));

    const failed = await f(`${URL_}/v1/turn`, { method: 'POST' });
    bodies[0]!.push('data: x\n\n');
    bodies[0]!.fail(Object.assign(new Error('terminated'), { cause: { code: 'ECONNRESET' } }));
    await expect(failed.text()).rejects.toThrow();

    const early = await f(`${URL_}/v1/turn`, { method: 'POST' });
    const reader = early.body!.getReader();
    bodies[1]!.push('data: y\n\n');
    await reader.read();
    await reader.cancel();

    expect(lines.filter((l) => !l.includes('streaming'))).toEqual([
      `[http] POST ${URL_}/v1/turn → 200 stream failed: ECONNRESET after 9 bytes (2 ms)`,
      `[http] POST ${URL_}/v1/turn → 200 stream closed by reader after 9 bytes (2 ms) [try 2]`,
    ]);
  });
});

describe('wrapHttpDebug: [try N]', () => {
  it('marks the Nth attempt at the same method and URL, across other calls in between', async () => {
    const lines: string[] = [];
    let n = 0;
    const fetchImpl = (async () =>
      new Response(null, { status: ++n === 1 ? 401 : 200 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    await f(`${URL_}/v1/sandboxes`);
    await f(`${URL_}/v1/auth/token`, { method: 'POST', body: '{}' });
    await f(`${URL_}/v1/sandboxes`);
    await f(`${URL_}/v1/sandboxes`, { method: 'DELETE' }); // another method: its own count
    await f(`${URL_}/v1/sandboxes?all=1`); // another URL: its own count
    await f(`${URL_}/v1/sandboxes`);
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/sandboxes → 401 (1 ms)`,
      `[http] POST ${URL_}/v1/auth/token → 200 (1 ms)`,
      `[http] GET ${URL_}/v1/sandboxes → 200 (1 ms) [try 2]`,
      `[http] DELETE ${URL_}/v1/sandboxes → 200 (1 ms)`,
      `[http] GET ${URL_}/v1/sandboxes?all=1 → 200 (1 ms)`,
      `[http] GET ${URL_}/v1/sandboxes → 200 (1 ms) [try 3]`,
    ]);
  });

  it('marks a failed retry and both lines of a retried stream', async () => {
    const lines: string[] = [];
    let n = 0;
    const fetchImpl = (async () => {
      if (++n === 1)
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return new Response('{"a":1}\n', { headers: { 'content-type': 'application/x-ndjson' } });
    }) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(2));
    await expect(f(`${URL_}/v1/export`)).rejects.toThrow('fetch failed');
    expect(await (await f(`${URL_}/v1/export`)).text()).toBe('{"a":1}\n');
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/export → ECONNRESET (2 ms)`,
      `[http] GET ${URL_}/v1/export → 200 streaming (2 ms) [try 2]`,
      `[http] GET ${URL_}/v1/export → 200 stream ended: 8 bytes (4 ms) [try 2]`,
    ]);
  });

  it('counts the URL as printed: a redacted query value does not tell two calls apart', async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    const f = wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1));
    await f(`${URL_}/cb?code=first`);
    await f(`${URL_}/cb?code=second`);
    expect(lines).toEqual([
      `[http] GET ${URL_}/cb?code=REDACTED → 204 (1 ms)`,
      `[http] GET ${URL_}/cb?code=REDACTED → 204 (1 ms) [try 2]`,
    ]);
  });

  it('keeps one count per wrapper: a new command starts again at 1', async () => {
    const lines: string[] = [];
    const fetchImpl = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1))(`${URL_}/v1/x`);
    await wrapHttpDebug(fetchImpl, (l) => lines.push(l), ticking(1))(`${URL_}/v1/x`);
    expect(lines).toEqual([
      `[http] GET ${URL_}/v1/x → 204 (1 ms)`,
      `[http] GET ${URL_}/v1/x → 204 (1 ms)`,
    ]);
  });
});

describe('debugCategories', () => {
  it('reads a comma-separated list, and names what it does not know', () => {
    expect(debugCategories({})).toEqual({ on: new Set(), unknown: [] });
    expect(debugCategories({ MOCACTL_DEBUG: '' })).toEqual({ on: new Set(), unknown: [] });
    expect(debugCategories({ MOCACTL_DEBUG: 'http' })).toEqual({
      on: new Set(['http']),
      unknown: [],
    });
    expect(debugCategories({ MOCACTL_DEBUG: ' http , exec,,htp' })).toEqual({
      on: new Set(['http']),
      unknown: ['exec', 'htp'],
    });
  });
});

describe('mocactl with MOCACTL_DEBUG=http', () => {
  /** setup()'s login, found through XDG paths: main() has no `home` of its own. */
  const at = (home: string) => ({
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
  });

  it('prints each call of `sbx ls`, the refresh included; off, stderr is unchanged', async () => {
    const run = async (debug: boolean) => {
      const { home, env, io } = setup({ loggedIn: true, expired: true });
      const cp = fakeCp({
        'POST /v1/auth/token': () => ({
          status: 200,
          body: {
            token: TOKEN.token,
            subject: 'github:1',
            roles: [],
            expiresAt: 4_000_000_000,
            refreshToken: `mrt_${'z'.repeat(43)}`,
            refreshExpiresAt: 4_000_000_000,
          },
        }),
        'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [] } }),
      });
      const e = { ...env, ...at(home), ...(debug ? { MOCACTL_DEBUG: 'http' } : {}) };
      expect(await main(['sbx', 'ls'], e, io, { fetchImpl: cp.fetchImpl })).toBe(0);
      return { errs: io.errs, outs: io.outs };
    };
    const off = await run(false);
    const on = await run(true);
    const http = on.errs.filter((l) => l.startsWith('[http] '));
    expect(http.map((l) => l.replace(/\(\d+ ms\)$/, '(N ms)'))).toEqual([
      `[http] POST ${URL_}/v1/auth/token → 200 (N ms)`,
      `[http] GET ${URL_}/v1/sandboxes → 200 (N ms)`,
    ]);
    expect(on.errs.filter((l) => !l.startsWith('[http] '))).toEqual(off.errs);
    expect(on.outs).toEqual(off.outs);
    expect(off.errs.some((l) => l.startsWith('[http] '))).toBe(false);
    expect(on.errs.join('\n')).not.toMatch(JWT_RE);
    expect(on.errs.join('\n')).not.toContain('mrt_');
  });

  it('is allowed on `sbx login`, and prints no secret', async () => {
    const { home, io } = setup({ loggedIn: false });
    const secret = 's'.repeat(32); // notsecret
    const cp = fakeCp({
      'GET /v1/discovery': () => ({
        status: 200,
        body: { profile: 'sandbox', execEndpoint: 'sbx-exec.example.invalid:443' },
      }),
      'POST /v1/auth/test-token': () => ({
        status: 200,
        body: {
          token: TOKEN.token,
          subject: 'test:3',
          roles: [],
          expiresAt: 4_000_000_000,
          refreshToken: `mrt_${'z'.repeat(43)}`,
          refreshExpiresAt: 4_000_000_000,
        },
      }),
    });
    const env = {
      HOME: home,
      ...at(home),
      MOCACTL_SBX_URL: URL_,
      MOCA_TEST_USER_SECRET: secret,
      MOCACTL_DEBUG: 'http',
    };
    expect(
      await main(['sbx', 'login', '--test-user', '3'], env, io, { fetchImpl: cp.fetchImpl }),
    ).toBe(0);
    const http = io.errs.filter((l) => l.startsWith('[http] '));
    expect(http.map((l) => l.replace(/\(\d+ ms\)$/, '(N ms)'))).toEqual([
      `[http] GET ${URL_}/v1/discovery → 200 (N ms)`,
      `[http] POST ${URL_}/v1/auth/test-token → 200 (N ms)`,
    ]);
    const all = io.errs.join('\n');
    expect(all).not.toContain(secret);
    expect(all).not.toMatch(JWT_RE);
    expect(all).not.toContain('mrt_');
  });

  it('prints the calls of a command outside `sbx` too: --version asks the control plane', async () => {
    const { home, io } = setup({ loggedIn: false });
    const cp = fakeCp({
      'GET /v1/discovery': () => ({
        status: 200,
        body: { harnessUrl: null, sandboxTiers: null, version: 'v1.2.3' },
      }),
    });
    const env = { ...at(home), SH_CONTROL_PLANE_URL: URL_, MOCACTL_DEBUG: 'http' };
    expect(await main(['--version'], env, io, { fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.errs.map((l) => l.replace(/\(\d+ ms\)$/, '(N ms)'))).toEqual([
      `[http] GET ${URL_}/v1/discovery → 200 (N ms)`,
    ]);
  });

  it('warns once about a category it does not know', async () => {
    const { io } = setup({ loggedIn: false });
    expect(await main(['--help'], { MOCACTL_DEBUG: 'htp' }, io)).toBe(0);
    expect(io.errs).toEqual(['MOCACTL_DEBUG: unknown category "htp" (known: http)']);
  });

  /** Lines with their durations as N, so a comparison does not depend on the clock. */
  const httpLines = (errs: string[]) =>
    errs.filter((l) => l.startsWith('[http] ')).map((l) => l.replace(/\(\d+ ms\)/, '(N ms)'));

  it('marks the retry after a rejected token: `sbx ls` 401, refresh, the same GET [try 2]', async () => {
    const { home, env, io } = setup({ loggedIn: true });
    let lists = 0;
    const cp = fakeCp({
      'POST /v1/auth/token': () => ({
        status: 200,
        body: {
          token: TOKEN.token,
          subject: 'github:1',
          roles: [],
          expiresAt: 4_000_000_000,
          refreshToken: `mrt_${'z'.repeat(43)}`,
          refreshExpiresAt: 4_000_000_000,
        },
      }),
      'GET /v1/sandboxes': () =>
        ++lists === 1
          ? { status: 401, body: { error: 'token_expired' } }
          : { status: 200, body: { sandboxes: [] } },
    });
    const e = { ...env, ...at(home), MOCACTL_DEBUG: 'http' };
    expect(await main(['sbx', 'ls'], e, io, { fetchImpl: cp.fetchImpl })).toBe(0);
    expect(httpLines(io.errs)).toEqual([
      `[http] GET ${URL_}/v1/sandboxes → 401 (N ms)`,
      `[http] POST ${URL_}/v1/auth/token → 200 (N ms)`,
      `[http] GET ${URL_}/v1/sandboxes → 200 (N ms) [try 2]`,
    ]);
    const all = io.errs.join('\n');
    expect(all).not.toMatch(JWT_RE);
    expect(all).not.toContain('mrt_');
    expect(all).not.toContain(LOGIN_TOKEN);
  });

  it('leaves stdout alone: `sbx ls --json` prints the same JSON, and every line goes to stderr', async () => {
    const run = async (debug: boolean) => {
      const { home, env, io } = setup({ loggedIn: true });
      const cp = fakeCp({
        'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [sandbox()] } }),
      });
      const e = { ...env, ...at(home), ...(debug ? { MOCACTL_DEBUG: 'http' } : {}) };
      expect(await main(['sbx', 'ls', '--json'], e, io, { fetchImpl: cp.fetchImpl })).toBe(0);
      return io;
    };
    const off = await run(false);
    const on = await run(true);
    expect(on.outs).toEqual(off.outs);
    expect(JSON.parse(on.outs.join(''))).toEqual(JSON.parse(off.outs.join('')));
    expect(on.outs.join('')).not.toContain('[http]');
    expect(httpLines(on.errs)).toEqual([`[http] GET ${URL_}/v1/sandboxes → 200 (N ms)`]);
  });

  it('is allowed on `sbx token`, where --record is refused: the token on stdout only', async () => {
    const run = async (argv: string[], debug: boolean) => {
      const { home, env, io } = setup({ loggedIn: true });
      const cp = fakeCp({
        [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
      });
      const e = { ...env, ...at(home), ...(debug ? { MOCACTL_DEBUG: 'http' } : {}) };
      const code = await main(argv, e, io, { fetchImpl: cp.fetchImpl });
      return { code, io };
    };
    const off = await run(['sbx', 'token', SBX], false);
    const on = await run(['sbx', 'token', SBX], true);
    expect(on.code).toBe(0);
    expect(on.io.outs).toEqual(off.io.outs);
    expect(on.io.outs.join('')).toBe(`${TOKEN.token}\n`);
    expect(httpLines(on.io.errs)).toEqual([
      `[http] POST ${URL_}/v1/sandboxes/${SBX}/token → 200 (N ms)`,
    ]);
    const errs = on.io.errs.join('\n');
    expect(errs).not.toMatch(JWT_RE);
    expect(errs).not.toContain(LOGIN_TOKEN);
    // --record keeps its refusal there: it would keep the answer, which is the token.
    const file = join(tmpdir(), `mocactl-873-${process.pid}.ndjson`);
    const rec = await run(['sbx', 'token', SBX, '--record', file], true);
    expect(rec.code).toBe(2);
    expect(rec.io.errs.join('\n')).toContain('takes no --record');
    expect(existsSync(file)).toBe(false);
  });

  it('is allowed on `sbx logout`, and prints no refresh token', async () => {
    const { home, env, io } = setup({ loggedIn: true });
    const cp = fakeCp({ 'POST /v1/auth/revoke': () => ({ status: 200, body: {} }) });
    const e = { ...env, ...at(home), MOCACTL_DEBUG: 'http' };
    expect(await main(['sbx', 'logout'], e, io, { fetchImpl: cp.fetchImpl })).toBe(0);
    expect(cp.calls.map((c) => c.body)).toEqual([{ token: 'mrt_x' }]);
    expect(httpLines(io.errs)).toEqual([`[http] POST ${URL_}/v1/auth/revoke → 200 (N ms)`]);
    expect(io.errs.join('\n')).not.toContain('mrt_');
  });

  it('is off in the interactive UI, which draws on stderr: one notice, then no line', async () => {
    const run = async (debug: boolean) => {
      const errs: string[] = [];
      const o = { out: () => undefined, err: (s: string) => void errs.push(s) };
      let fetchImpl: typeof fetch | undefined;
      const build = (_opts: unknown, _env: unknown, _x: unknown, f: typeof fetch) => {
        fetchImpl = f;
        return { endpoints: {}, config: {}, auth: null } as unknown as Runtime;
      };
      const start = vi.fn(async () => {
        await fetchImpl!(`${URL_}/v1/discovery`); // a call the UI makes once it is drawn
        return 0;
      });
      const inner = (async () => Response.json({})) as unknown as typeof fetch;
      const env = debug ? { MOCACTL_DEBUG: 'http' } : {};
      expect(
        await main(['harness'], env, o, {
          buildRuntime: build as never,
          startInteractive: start,
          fetchImpl: inner,
        }),
      ).toBe(0);
      expect(start).toHaveBeenCalledTimes(1);
      return errs;
    };
    expect(await run(false)).toEqual([]);
    const on = await run(true);
    expect(on).toHaveLength(1);
    expect(on[0]).toMatch(/^MOCACTL_DEBUG=http is off in the interactive UI/);
    expect(on.some((l) => l.startsWith('[http] '))).toBe(false);
  });

  it("documents itself in `mocactl --help`, `mocactl sbx --help` and a command's --help", async () => {
    for (const argv of [
      ['--help'],
      ['run', '--help'],
      ['sbx', '--help'],
      ['sbx', 'ls', '--help'],
    ]) {
      const { io } = setup({ loggedIn: false });
      await main(argv, {}, io);
      expect([...io.outs, ...io.errs].join('\n'), argv.join(' ')).toContain('MOCACTL_DEBUG=http');
    }
  });
});
