import {
  abortName,
  errorName,
  secretLooking,
  STREAM_TYPE_RE,
  tapStream,
  type StreamEnd,
} from './sbx/call-record.js';

/**
 * `MOCACTL_DEBUG=http`: one line per HTTP attempt on stderr while a command runs, so someone
 * watching it can see which APIs it calls. Each line: the method, the URL (its userinfo and fragment
 * dropped; its query kept, a secret's value in it redacted), the status or the transport error, and
 * the duration. No header and no body is ever printed, so no token can appear and it is allowed on
 * every command, `login` too.
 *
 * The duration runs from the request until the answer's headers arrive; its body is not timed (a
 * JSON answer's is read at once, after them). A streamed answer (SSE or NDJSON) gets two lines: one
 * when its headers arrive, and one when its body ends (or fails, or the reader stops early), with
 * its bytes and the duration from the request to its last byte.
 *
 * A call made again within one command ends in `[try N]`: the Nth attempt at that method and URL
 * (as printed). That marks a retry, the one after a token refresh too (GET, then POST
 * /v1/auth/token, then the same GET), and a poll. `--record`'s `try` counts only a run of the same
 * call in a row, so the refresh in between starts it again at 1; on a terminal the retry is what a
 * reader looks for, so this one counts across the command. Only within it: a script that runs the
 * same command twice sees each start again at 1.
 *
 * Why no header and no body: `--record` keeps bodies (redacted: a token as its sha256, a host as
 * its length) and so is refused on `token`, `login`, `logout` and `credentials`, whose bodies are
 * the secret. These lines carry only what --record keeps verbatim (method, path, status, error
 * code) plus the URL's host: a record leaves the host out because it may be passed on, while these
 * lines are for the person at the terminal, who needs it to tell which control plane was called.
 * With nothing secret on a line there is nothing to refuse, so it is on for every command; the
 * URL's own secrets (userinfo, a token-like query value) are dropped or redacted below.
 */

/** The categories `MOCACTL_DEBUG` knows (a comma-separated list). */
export const DEBUG_CATEGORIES: readonly string[] = ['http'];

/** `MOCACTL_DEBUG`'s categories: the known ones turned on, and any it does not know. */
export function debugCategories(env: NodeJS.ProcessEnv): { on: Set<string>; unknown: string[] } {
  const words = (env.MOCACTL_DEBUG ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  return {
    on: new Set(words.filter((w) => DEBUG_CATEGORIES.includes(w))),
    unknown: words.filter((w) => !DEBUG_CATEGORIES.includes(w)),
  };
}

/**
 * Query keys whose value is a secret, lowercased: OAuth's (a code or any `*_code` such as
 * `device_code`, its state and PKCE verifier, a token of any kind, a `client_assertion`), an
 * `auth` or `authorization` value, any `*credential`, an API or private key (`apikey`, `x-api-key`, `x-goog-api-key`,
 * `private_key`; not a bare `key` suffix, which `monkey` has too) and a presigned URL's signature. No request mocactl makes today puts one in its query (tokens travel in headers and
 * bodies); this keeps that true of the line if one ever does.
 */
const SECRET_QUERY_KEY_RE = new RegExp(
  [
    '^(code|code_verifier|state|token|secret|password|key|sig|signature)$',
    '(^|[-_])api[-_]?key$',
    '^private[-_]?key$',
    'token$',
    'secret$',
    'signature$',
    '^x-amz-security-token$',
    // An OAuth device flow's device_code and the like (`^code$` above misses a prefixed one).
    '_code$',
    // A signed JWT sent as a client's proof (client_assertion).
    'assertion$',
    // A token passed as `?auth=` or `?authorization=`.
    '^auth(orization)?$',
    // Any credential (X-Amz-Credential, a client_credential).
    'credential$',
  ].join('|'),
);

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

/** `search` (with its `?`) with each secret's value replaced by REDACTED; the rest as it was. */
function redactQuery(search: string): string {
  if (search === '') return '';
  const parts = search
    .slice(1)
    .split('&')
    .map((p) => {
      const eq = p.indexOf('=');
      // A bare part (`?flag`) has no key to go by: only its shape (a token passed as `?mrt_…`).
      if (eq < 0) return secretLooking(decode(p)) ? 'REDACTED' : p;
      const key = decode(p.slice(0, eq)).toLowerCase();
      const value = decode(p.slice(eq + 1));
      return SECRET_QUERY_KEY_RE.test(key) || secretLooking(value)
        ? `${p.slice(0, eq)}=REDACTED`
        : p;
    });
  return `?${parts.join('&')}`;
}

/**
 * A request's URL as printed: no userinfo and no fragment; the query stays, with a secret's value
 * (by its key, or a token by its shape) redacted. A string `new URL` rejects (a mistyped base URL,
 * which fetch will then refuse too) loses everything up to its last `@` and from its `?` or `#`.
 */
export function debugUrl(raw: string): string {
  let u: URL | undefined;
  try {
    u = new URL(raw);
  } catch {
    u = undefined;
  }
  // Only http(s) has userinfo the URL parser finds: `ana:pw@host` parses, as scheme `ana`.
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return unparsedUrl(raw);
  u.username = '';
  u.password = '';
  u.hash = '';
  const query = redactQuery(u.search);
  u.search = '';
  return u.toString() + query;
}

/**
 * A URL the parser rejects (or gives a scheme other than http(s)). Where its authority ends is then
 * unknown: a password may hold `/`, `?`, `#` or `@`. So everything from the scheme to the LAST `@`
 * goes (a path's `@` costs the host too, which is fine on this path), then the query or fragment.
 */
function unparsedUrl(raw: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:(\/\/)?/i.exec(raw)?.[0] ?? (raw.startsWith('//') ? '//' : '');
  const at = raw.lastIndexOf('@');
  const rest = at < 0 ? raw.slice(scheme.length) : raw.slice(at + 1);
  const cut = rest.search(/[?#]/);
  return cut < 0 ? scheme + rest : `${scheme}${rest.slice(0, cut)}${rest[cut]}REDACTED`;
}

const ms = (start: number, end: number) => `${Math.max(0, Math.round(end - start))} ms`;

function streamEnd(e: StreamEnd): string {
  const bytes = `${e.bytes} bytes`;
  if (e.error !== undefined) return `stream failed: ${String(e.error)} after ${bytes}`;
  if (e.closedBy === 'reader') return `stream closed by reader after ${bytes}`;
  return `stream ended: ${bytes}`;
}

/**
 * `fetch`, printing each attempt with `write` (one line, no newline). `now` is a monotonic clock in
 * ms (default `performance.now`). Each wrapper keeps its own `[try N]` count; `main` makes one
 * per command.
 */
export function wrapHttpDebug(
  fetchImpl: typeof fetch,
  write: (line: string) => void,
  now: () => number = () => performance.now(),
): typeof fetch {
  const tries = new Map<string, number>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const method = init?.method ?? req?.method ?? 'GET';
    const call = `${method} ${debugUrl(req ? req.url : String(input))}`;
    const n = (tries.get(call) ?? 0) + 1;
    tries.set(call, n);
    const tag = n > 1 ? ` [try ${n}]` : '';
    const head = `[http] ${call} →`;
    const start = now();
    let res: Response;
    try {
      res = await fetchImpl(input, init);
    } catch (err) {
      const signal = init?.signal ?? req?.signal;
      write(
        `${head} ${signal?.aborted ? abortName(signal) : errorName(err)} (${ms(start, now())})${tag}`,
      );
      throw err;
    }
    if (res.body && STREAM_TYPE_RE.test(res.headers.get('content-type') ?? '')) {
      write(`${head} ${res.status} streaming (${ms(start, now())})${tag}`);
      return tapStream(res, init?.signal ?? req?.signal ?? undefined, (e) =>
        write(`${head} ${res.status} ${streamEnd(e)} (${ms(start, now())})${tag}`),
      );
    }
    write(`${head} ${res.status} (${ms(start, now())})${tag}`);
    return res;
  }) as typeof fetch;
}
