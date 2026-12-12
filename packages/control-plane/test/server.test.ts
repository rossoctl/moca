import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { buildHandler, clientSource, startControlPlane } from '../src/server.js';
import { HANDLERS } from '../src/handlers.js';
import { GRANT_TYP } from '../src/grant.js';
import { makeSigner, publicKeyFromBase64 } from '../src/token.js';
import { TestUserProvider } from '../src/identity.js';
import { makeDeps, seedCredential, type TestDeps } from './helpers/deps.js';
import { until } from '@moca/test-utils';

let server: ReturnType<typeof startControlPlane>;
let base: string;
let d: TestDeps;

function request(
  method: string,
  path: string,
  opts: { body?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json(): unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), { method, headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        resolve({
          status: res.statusCode ?? 0,
          body,
          json: () => (body ? JSON.parse(body) : undefined),
        });
      });
    });
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.setHeader('Content-Type', 'application/json');
      req.write(JSON.stringify(opts.body));
    } else if (opts.rawBody !== undefined) {
      // Bytes as given, so a test can send something JSON.parse will reject.
      req.setHeader('Content-Type', 'application/json');
      req.write(opts.rawBody);
    }
    req.end();
  });
}

beforeEach(async () => {
  d = makeDeps({ config: { exchangeToken: 'shared-abc' } }); // notsecret
  await seedCredential(d);
  server = startControlPlane(d, 0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterEach(() => {
  server.close();
});

async function apiToken(): Promise<string> {
  const res = await request('POST', '/v1/auth/device/token', { body: { deviceCode: 'dc-1' } });
  return (res.json() as { token: string }).token;
}

describe('probes', () => {
  it('serves /healthz and /readyz unauthenticated', async () => {
    expect((await request('GET', '/healthz')).status).toBe(200);
    expect((await request('GET', '/readyz')).status).toBe(200);
  });

  it('answers GET / with a plain-text page, not a 404, and echoes nothing of the request (#779)', async () => {
    const res = await request('GET', '/', { headers: { host: 'cp.example.invalid' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatch(/^This is a Moca control plane/);
    expect(res.body).not.toContain('cp.example.invalid');
    // Only the exact root: anything else stays the unknown-path 404.
    expect((await request('GET', '/index.html')).status).toBe(404);
  });

  it('serves /v1/discovery unauthenticated, advertising no harness by default', async () => {
    const res = await request('GET', '/v1/discovery');
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      harnessUrl: null,
      sandboxTiers: null,
      version: null,
      profile: 'harness',
    });
  });
});

describe('SIGTERM', () => {
  it('closes the server, then releases the deps (Redis), then exits 0 (#434)', async () => {
    const order: string[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      order.push(`exit ${code}`);
    }) as never);
    try {
      d.close = vi.fn(async () => void order.push('close'));
      server.once('close', () => order.push('server closed'));
      process.emit('SIGTERM');
      await until(() => expect(exit).toHaveBeenCalled());
      expect(order).toEqual(['server closed', 'close', 'exit 0']);
    } finally {
      exit.mockRestore();
    }
  });

  it('does not wait out keep-alive on a connection whose request was in flight at SIGTERM (#436)', async () => {
    // server.close() reaps the connections that are idle when it is called, but not one that goes
    // idle afterwards: the ingress's keep-alive socket would then hold the exit (and the Redis
    // release) for keepAliveTimeout. The agent reuses the socket /healthz left idle for /readyz.
    server.keepAliveTimeout = 3_600_000; // an exit held for it would outlast the test
    // /readyz's probe answers only once SIGTERM is in: the request is in flight across it.
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const probe = vi.spyOn(d.index, 'get').mockImplementation(async () => {
      await answered;
      return undefined as never;
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = (path: string) =>
      new Promise<number>((resolve, reject) => {
        http
          .get(new URL(path, base), { agent }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          })
          .on('error', reject);
      });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    try {
      expect(await get('/healthz')).toBe(200);
      const slow = get('/readyz');
      await until(() => probe.mock.calls.length > 0);
      process.emit('SIGTERM');
      answer();
      expect(await slow).toBe(200);
      await until(() => expect(exit).toHaveBeenCalledWith(0));
    } finally {
      exit.mockRestore();
      agent.destroy();
    }
  });
});

describe('held requests (#1281)', () => {
  /** Holds /healthz until its request's signal aborts, and says when it started and what it saw. */
  function holdHealthz() {
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    let sawAbort = false;
    const spy = vi.spyOn(HANDLERS, 'healthz').mockImplementation(async (ctx) => {
      entered();
      await new Promise<void>((r) => {
        if (ctx.signal?.aborted) return r();
        ctx.signal?.addEventListener('abort', () => r(), { once: true });
      });
      sawAbort = ctx.signal?.aborted === true;
      return { status: 200, body: { held: 'ended' } };
    });
    return { started, saw: () => sawAbort, spy };
  }

  it('aborts a held request when its client goes away', async () => {
    const h = holdHealthz();
    try {
      const req = http.request(new URL('/healthz', base));
      req.on('error', () => undefined);
      req.end();
      await h.started;
      req.destroy();
      await until(() => expect(h.saw()).toBe(true));
    } finally {
      h.spy.mockRestore();
    }
  });

  it('answers a held request at once when the server starts draining', async () => {
    const h = holdHealthz();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    try {
      const res = request('GET', '/healthz');
      await h.started;
      process.emit('SIGTERM');
      const r = await res;
      expect(r.status).toBe(200);
      expect(r.json()).toEqual({ held: 'ended' });
      expect(h.saw()).toBe(true);
      await until(() => expect(exit).toHaveBeenCalledWith(0));
    } finally {
      exit.mockRestore();
      h.spy.mockRestore();
    }
  });
});

describe('routing', () => {
  it('404s an unknown path and an unsupported method', async () => {
    expect((await request('GET', '/nope')).status).toBe(404);
    expect((await request('PATCH', '/v1/me')).status).toBe(404);
  });

  it('400s invalid JSON with the repo-standard code', async () => {
    const res = await request('POST', '/v1/auth/device/token', {
      headers: { 'Content-Type': 'application/json' },
    });
    // An empty body is not valid JSON for a route that requires one.
    expect(res.status).toBe(400);
    expect((res.json() as { error: string }).error).toBe('invalid_json');
  });

  it('mints a session token from an empty request body — mocactl sends no body at all', async () => {
    // mintSessionToken's handler never reads ctx.body (it takes everything from the path param and
    // the caller's own principal), so a client that sends no body -- exactly what
    // ControlPlaneApi.mintSessionToken does -- must not be rejected by the router's generic
    // "POST/PUT needs a body" guard the way startDeviceAuth is deliberately exempted from it.
    const token = await apiToken();
    const created = await request('POST', '/v1/sessions', {
      body: {},
      headers: { Authorization: `Bearer ${token}` },
    });
    const sessionId = (created.json() as { sessionId: string }).sessionId;
    const res = await request('POST', `/v1/sessions/${sessionId}/token`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ token: expect.any(String) });
  });

  it('sends a JSON content type on a JSON body and none on 204', async () => {
    const token = await apiToken();
    const created = await request('POST', '/v1/sessions', {
      body: {},
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(created.status).toBe(201);
    const del = await request(
      'DELETE',
      `/v1/sessions/${(created.json() as { sessionId: string }).sessionId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(del.status).toBe(204);
    expect(del.body).toBe('');
  });

  it('url-decodes a path parameter', async () => {
    const token = await apiToken();
    const res = await request('PUT', '/v1/credentials/github%2Dwork', {
      body: {
        kind: 'bearer',
        consumer: 'sandbox-egress',
        destination: { hosts: ['api.github.com'] },
        secret: { token: 'ghp-fake' }, // notsecret
      },
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(204);
    expect(await d.credentials.get('github:1234', 'github-work')).not.toBeNull();
  });

  it('routes PATCH /v1/sessions/{id} and parses its body', async () => {
    const token = await apiToken();
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request('POST', '/v1/sessions', { body: {}, headers: auth });
    const sessionId = (created.json() as { sessionId: string }).sessionId;
    const res = await request('PATCH', `/v1/sessions/${sessionId}`, {
      body: { model: null },
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ sessionId, model: null });
  });
});

describe('api auth', () => {
  it('401s with no Authorization header', async () => {
    const res = await request('GET', '/v1/me');
    expect(res.status).toBe(401);
    expect((res.json() as { error: string }).error).toBe('token_required');
  });

  it('authenticates BEFORE it parses the body: no token + malformed JSON is 401, not 400', async () => {
    // The body used to be read and JSON.parsed before authorize(), so an anonymous caller got
    // 400 invalid_json and learned something about the route's body handling before it was established
    // that it may talk to the route at all. Nothing of consequence leaked and the 64 KiB cap bounded
    // it, but authentication belongs in front. Every route here is new in MU1, so no existing caller
    // depended on the old codes.
    const res = await request('PUT', '/v1/credentials/github-work', { rawBody: '{not json' });
    expect(res.status).toBe(401);
    expect((res.json() as { error: string }).error).toBe('token_required');
  });

  it('still 400s a malformed body once the caller IS authenticated', async () => {
    // The reorder must not have swallowed the invalid_json path -- only moved it behind the gate.
    const token = await apiToken();
    const res = await request('PUT', '/v1/credentials/github-work', {
      rawBody: '{not json',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(400);
    expect((res.json() as { error: string }).error).toBe('invalid_json');
  });

  it('401s a malformed header, a wrong scheme and a garbage token', async () => {
    for (const header of ['Bearer', 'Basic abc', 'Bearer not-a-jwt', 'abc']) {
      const res = await request('GET', '/v1/me', { headers: { Authorization: header } });
      expect(res.status, header).toBe(401);
    }
  });

  it('401s a session token on an /v1 route — scope is enforced, not just signature', async () => {
    const token = await apiToken();
    const created = await request('POST', '/v1/sessions', {
      body: {},
      headers: { Authorization: `Bearer ${token}` },
    });
    const sessionToken = (created.json() as { token: string }).token;
    const res = await request('GET', '/v1/me', {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    expect(res.status).toBe(401);
  });

  it('accepts a valid api token and returns the principal', async () => {
    const res = await request('GET', '/v1/me', {
      headers: { Authorization: `Bearer ${await apiToken()}` },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({ subject: 'github:1234' });
  });
});

describe('the exchange hop', () => {
  it('401s without the shared exchange token', async () => {
    const res = await request('POST', '/internal/credentials', { body: { token: 'x' } });
    expect(res.status).toBe(401);
    expect((res.json() as { error: string }).error).toBe('unauthorized');
  });

  it('401s with the wrong shared token', async () => {
    const res = await request('POST', '/internal/credentials', {
      body: { token: 'x' },
      headers: { Authorization: 'Bearer wrong' }, // notsecret
    });
    expect(res.status).toBe(401);
  });

  it('returns the credential for a valid session token', async () => {
    const token = await apiToken();
    const created = await request('POST', '/v1/sessions', {
      body: {},
      headers: { Authorization: `Bearer ${token}` },
    });
    const res = await request('POST', '/internal/credentials', {
      body: { token: (created.json() as { token: string }).token },
      headers: { Authorization: 'Bearer shared-abc' }, // notsecret
    });
    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({
      mode: 'direct',
      anthropicBaseUrl: 'https://litellm.internal/v1',
    });
  });

  it('401s the dequeue exchange without the shared exchange token', async () => {
    const res = await request('POST', '/internal/turn-credentials', { body: { turnId: 't-1' } });
    expect(res.status).toBe(401);
    expect((res.json() as { error: string }).error).toBe('unauthorized');
  });

  it('401s the dequeue exchange with the wrong shared token, before reading the body', async () => {
    // Authentication comes first and the body second (server.ts). A caller with a bad bearer must not
    // learn whether `t-1` exists, so the 401 has to arrive for a turn id that was never submitted.
    const res = await request('POST', '/internal/turn-credentials', {
      body: { turnId: 't-1' },
      headers: { Authorization: 'Bearer wrong' }, // notsecret
    });
    expect(res.status).toBe(401);
  });

  it('400s a dequeue exchange with no turnId, authenticated', async () => {
    const res = await request('POST', '/internal/turn-credentials', {
      body: {},
      headers: { Authorization: 'Bearer shared-abc' }, // notsecret
    });
    expect(res.status).toBe(400);
    expect((res.json() as { error: string }).error).toBe('invalid_request');
  });

  it('404s an unknown but well-formed turn id, authenticated', async () => {
    // The authenticated no-such-turn answer, over real HTTP: this is what proves the new code maps
    // to 404 through the server's error mapper and not only in the unit suite. The id has to be
    // SHAPED like one submitTurn mints, or the shape gate below answers first and this stops
    // covering the 404 at all.
    const res = await request('POST', '/internal/turn-credentials', {
      body: { turnId: `t-${randomUUID()}` },
      headers: { Authorization: 'Bearer shared-abc' }, // notsecret
    });
    expect(res.status).toBe(404);
    expect((res.json() as { error: string }).error).toBe('turn_not_found');
  });

  it('400s a turn id the control plane could never have minted, before Redis', async () => {
    // Bounds the key space this shared-bearer route reads: the id is the only caller input that
    // reaches `sh:cp:turn:<id>`, so anything outside `t-<uuid>` is refused rather than looked up.
    for (const turnId of ['t-nobody', 't-*', `t-${randomUUID()}:tag`, 'sh:cp:turn:t-1']) {
      const res = await request('POST', '/internal/turn-credentials', {
        body: { turnId },
        headers: { Authorization: 'Bearer shared-abc' }, // notsecret
      });
      expect(res.status, turnId).toBe(400);
      expect((res.json() as { error: string }).error, turnId).toBe('invalid_request');
    }
  });

  it('does not accept the exchange token as an /v1 credential', async () => {
    // The exchange token is an opaque shared secret, not a JWT, so it fails verifyToken's structural
    // check before requiredScope is ever evaluated -- this does not exercise scope separation (that is
    // covered by the "401s a session token on an /v1 route" case above). What this guards against is
    // someone later adding an `if (presented === config.exchangeToken) allow` shortcut inside
    // authorize(), which would let the deployment-hop secret stand in for a user's identity.
    const res = await request('GET', '/v1/me', { headers: { Authorization: 'Bearer shared-abc' } }); // notsecret
    expect(res.status).toBe(401);
  });
});

describe('error hygiene', () => {
  it('never returns a stack trace or an internal message on an unexpected throw', async () => {
    const broken = makeDeps({
      identity: {
        startDeviceAuth: async () => {
          throw new Error('redis://user:hunter2@10.0.0.1:6379 exploded'); // notsecret
        },
        completeDeviceAuth: async () => {
          throw new Error('nope');
        },
      } as never,
    });
    const srv = startControlPlane(broken, 0, '127.0.0.1');
    await new Promise<void>((r) => srv.once('listening', () => r()));
    const port = (srv.address() as { port: number }).port;
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/v1/auth/device', method: 'POST' },
        (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () =>
            resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
    srv.close();
    expect(res.status).toBe(500);
    expect(res.body).toBe(JSON.stringify({ error: 'internal_error' }));
    expect(res.body).not.toContain('hunter2'); // notsecret
  });

  it('rejects an over-large body instead of buffering it', async () => {
    const res = await request('PUT', '/v1/credentials/k', {
      body: { pad: 'x'.repeat(200_000) },
      headers: { Authorization: `Bearer ${await apiToken()}` },
    });
    expect(res.status).toBe(400);
  });
});

describe('the client source (#716)', () => {
  /** A request as clientSource reads it: the socket peer and the headers, nothing else. */
  const req = (peer: string | undefined, xff?: string | string[]) =>
    ({
      socket: { remoteAddress: peer },
      headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
    }) as unknown as http.IncomingMessage;

  it('is the socket peer, X-Forwarded-For ignored, with no trusted proxy', () => {
    expect(clientSource(req('192.0.2.7', '198.51.100.1'), 0)).toBe('192.0.2.7');
    // A dual-stack socket's IPv4-mapped form is the same client as the plain one.
    expect(clientSource(req('::ffff:192.0.2.7'), 0)).toBe('192.0.2.7');
    expect(clientSource(req('2001:db8::1'), 0)).toBe('2001:db8::1');
    // One IPv6 address, one spelling: the canonical text, whatever form arrived.
    expect(clientSource(req('2001:DB8:0:0::1'), 0)).toBe('2001:db8::1');
    expect(clientSource(req('10.0.0.2', '2001:0db8:0000::0001'), 1)).toBe('2001:db8::1');
  });

  it('is the entry the outermost trusted proxy appended, never one the client wrote', () => {
    // The client wrote 203.0.113.9 itself; the one proxy appended the address it saw.
    expect(clientSource(req('10.0.0.2', '203.0.113.9, 198.51.100.1'), 1)).toBe('198.51.100.1');
    expect(clientSource(req('10.0.0.2', '203.0.113.9, 198.51.100.1, 10.0.0.3'), 2)).toBe(
      '198.51.100.1',
    );
    // Repeated headers count as one list, in order.
    expect(clientSource(req('10.0.0.2', ['203.0.113.9', '198.51.100.1']), 1)).toBe('198.51.100.1');
    // Exactly hops entries: the hops-th from the right is the leftmost, a trusted proxy's.
    expect(clientSource(req('10.0.0.2', '198.51.100.1, 10.0.0.3'), 2)).toBe('198.51.100.1');
  });

  it('is the socket peer when the header holds fewer entries than hops', () => {
    // The request skipped a proxy, so the one entry may be the client's own: it never stands,
    // or a client reaching around the proxies could pick its bucket, or fill a victim's.
    expect(clientSource(req('10.0.0.2', '198.51.100.1'), 2)).toBe('10.0.0.2');
    expect(clientSource(req('10.0.0.2', '203.0.113.9, 198.51.100.1'), 3)).toBe('10.0.0.2');
  });

  it('falls back to the socket peer when the header is absent or its entry is not an address', () => {
    expect(clientSource(req('10.0.0.2'), 1)).toBe('10.0.0.2');
    expect(clientSource(req('10.0.0.2', 'x'.repeat(4096)), 1)).toBe('10.0.0.2');
    expect(clientSource(req('10.0.0.2', '198.51.100.1, '), 1)).toBe('10.0.0.2');
  });

  it('reaches the login start over real HTTP', async () => {
    const seen: (string | undefined)[] = [];
    const deps = makeDeps({
      config: { trustedProxyHops: 1 },
      identity: {
        startDeviceAuth: async (source?: string) => {
          seen.push(source);
          return {
            deviceCode: 'dc',
            verificationUri: 'https://x.invalid',
            interval: 5,
            expiresIn: 900,
          };
        },
        completeDeviceAuth: async () => {
          throw new Error('unused');
        },
      } as never,
    });
    const srv = startControlPlane(deps, 0, '127.0.0.1');
    await new Promise<void>((r) => srv.once('listening', () => r()));
    const port = (srv.address() as { port: number }).port;
    const post = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const r = http.request(
          { host: '127.0.0.1', port, path: '/v1/auth/device', method: 'POST', headers },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        r.on('error', reject);
        r.end();
      });
    expect(await post({ 'X-Forwarded-For': '203.0.113.9, 198.51.100.1' })).toBe(200);
    expect(await post({})).toBe(200);
    srv.close();
    expect(seen[0]).toBe('198.51.100.1');
    // No header: the socket peer (loopback, in whichever form the stack reports it).
    expect(seen[1]).toMatch(/^(127\.0\.0\.1|::1)$/);
  });
});

describe('buildHandler', () => {
  it('is usable without listening, for a caller that owns its own server', () => {
    expect(typeof buildHandler(d)).toBe('function');
  });
});

describe('startControlPlane host', () => {
  it('binds only the given host when one is passed (deploy/vm ships 127.0.0.1)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const srv = startControlPlane(makeDeps(), 0, '127.0.0.1');
      await new Promise<void>((r) => srv.once('listening', () => r()));
      const { address, port } = srv.address() as { address: string; port: number };
      expect(address).toBe('127.0.0.1');
      // The logged address is the socket's own, not the configured string.
      expect(log).toHaveBeenCalledWith(`sh-control-plane listening on 127.0.0.1:${port}`);
      await new Promise<void>((r) => srv.close(() => r()));
    } finally {
      log.mockRestore();
    }
  });

  it('logs `:<port>` when no host is given, as every existing deployment has', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const srv = startControlPlane(makeDeps(), 0);
      await new Promise<void>((r) => srv.once('listening', () => r()));
      const { port } = srv.address() as { port: number };
      expect(log).toHaveBeenCalledWith(`sh-control-plane listening on :${port}`);
      await new Promise<void>((r) => srv.close(() => r()));
    } finally {
      log.mockRestore();
    }
  });
});

describe('a feature-gated route is UNROUTED when its feature is off (ADR-0045)', () => {
  // The claim in README/ADR/openapi is that the test-login path is indistinguishable from an
  // unrouted one. A route that is merely mounted-and-404ing is not: server.ts validates the body
  // BEFORE the handler, so an empty body would answer `400 invalid_json` and reveal the route.
  // These go through a real server, because the ordering is the server's, not the handler's.
  const paths = ['/v1/auth/test-token', '/v1/no/such/path'];

  it('answers 404 not_found for an empty body, malformed JSON and a valid body alike', async () => {
    for (const path of paths) {
      const empty = await request('POST', path);
      expect([path, empty.status, empty.json()]).toEqual([path, 404, { error: 'not_found' }]);

      const malformed = await request('POST', path, { rawBody: '{ not json' });
      expect([path, malformed.status, malformed.json()]).toEqual([
        path,
        404,
        { error: 'not_found' },
      ]);

      const valid = await request('POST', path, { body: { index: 1, secret: 'x' } }); // notsecret
      expect([path, valid.status, valid.json()]).toEqual([path, 404, { error: 'not_found' }]);
    }
  });

  it('mounts the route once test users are configured', async () => {
    const secret = 'server-test-secret-0123456789'; // notsecret
    server.close();
    d = makeDeps({
      config: { exchangeToken: 'shared-abc', testUsers: 2 }, // notsecret
      testUsers: new TestUserProvider({ count: 2, secret }),
    });
    await seedCredential(d);
    server = startControlPlane(d, 0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    // Now mounted, so the body IS validated -- an empty one is a 400, not a 404.
    const empty = await request('POST', '/v1/auth/test-token');
    expect(empty.status).toBe(400);
    // ...and a real login works.
    const ok = await request('POST', '/v1/auth/test-token', { body: { index: 2, secret } });
    expect([ok.status, (ok.json() as { subject: string }).subject]).toEqual([200, 'test:2']);
    // An unrouted path is still 404, so the two cases stay distinguishable in the right direction.
    expect((await request('POST', '/v1/no/such/path')).status).toBe(404);
  });
});

describe('the grant lifecycle over real HTTP (MI1 §6.1-§6.2)', () => {
  const exchange = { Authorization: 'Bearer shared-abc' }; // notsecret

  async function session(body: object): Promise<string> {
    const created = await request('POST', '/v1/sessions', {
      body,
      headers: { Authorization: `Bearer ${await apiToken()}` },
    });
    return (created.json() as { token: string }).token;
  }

  const part = (t: string, i: number) =>
    JSON.parse(Buffer.from(t.split('.')[i]!, 'base64url').toString());

  it('404s both routes with no ring configured, and leaves /internal/credentials alone', async () => {
    // The first of the two boot checks: a deployment that has never generated a grant key must
    // behave exactly as it did before this slice. 404 for a body, an empty body and no body alike,
    // because the gate runs before the body is read -- an `invalid_request` would reveal the route.
    for (const path of ['/internal/turn-grants', '/internal/grants/refresh']) {
      for (const opts of [{}, { body: {} }, { body: { token: 'x', grant: 'x' } }]) {
        const res = await request('POST', path, { ...opts, headers: exchange });
        expect([path, res.status, res.json()]).toEqual([path, 404, { error: 'not_found' }]);
      }
    }
    const creds = await request('POST', '/internal/credentials', {
      body: { token: await session({}) },
      headers: exchange,
    });
    expect([creds.status, (creds.json() as { mode: string }).mode]).toEqual([200, 'direct']);
  });

  it('issues and refreshes a pair once the ring is configured', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const grantSigner = makeSigner(
      privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      'MOCA_GRANT_SIGNING_KEY',
    );
    server.close();
    d = makeDeps({
      config: { exchangeToken: 'shared-abc' }, // notsecret
      grantSigner,
      grantVerifyKeys: new Map([
        [grantSigner.kid, publicKeyFromBase64(grantSigner.publicKeyBase64)],
      ]),
    });
    await seedCredential(d);
    server = startControlPlane(d, 0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const token = await session({ credentials: { inference: 'my-anthropic' } });
    const issued = await request('POST', '/internal/turn-grants', {
      body: { token },
      headers: exchange,
    });
    expect(issued.status).toBe(200);
    const first = issued.json() as {
      inferenceGrant: string;
      sandboxGrant: string;
      turnExp: number;
    };

    for (const [grant, aud] of [
      [first.inferenceGrant, 'moca-inference'],
      [first.sandboxGrant, 'moca-sandbox'],
    ] as const) {
      expect(part(grant, 0)).toEqual({ alg: 'EdDSA', typ: GRANT_TYP, kid: grantSigner.kid });
      const c = part(grant, 1);
      // The defaults, read off the wire rather than off the config object: 300 s of grant inside a
      // 1800 s turn, which is what makes a worker refresh and what stops it refreshing forever.
      expect([c.aud, c.exp - c.iat, c.turn_exp - c.iat]).toEqual([aud, 300, 1800]);
      expect(c.turn_exp).toBe(first.turnExp);
    }
    // The NAME, not the secret -- the property the whole slice exists for.
    expect(part(first.inferenceGrant, 1).cred).toBe('my-anthropic');

    const refreshed = await request('POST', '/internal/grants/refresh', {
      body: { grant: first.inferenceGrant },
      headers: exchange,
    });
    expect(refreshed.status).toBe(200);
    expect((refreshed.json() as { turnExp: number }).turnExp).toBe(first.turnExp);
    // A session token in the `grant` field is the mistake a worker actually makes; 401 is the answer.
    const wrong = await request('POST', '/internal/grants/refresh', {
      body: { grant: token },
      headers: exchange,
    });
    expect([wrong.status, (wrong.json() as { error: string }).error]).toEqual([
      401,
      'grant_invalid',
    ]);
  });
});
