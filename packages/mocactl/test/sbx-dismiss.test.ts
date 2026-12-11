import { afterEach, describe, expect, it } from 'vitest';
import { sbxMain } from '../src/sbx/cli.js';
import { cleanupTmp, fakeCp, NEW, OTHER, sandbox, SBX, setup, TOKEN } from './helpers/sbx.js';

afterEach(cleanupTmp);

const NOW_S = 1_800_086_400;
const expired = (over: Record<string, unknown> = {}) =>
  sandbox({
    id: SBX,
    name: 'typo',
    state: 'terminated',
    reason: 'expired',
    expiresAt: NOW_S - 3600,
    terminatedAt: NOW_S - 3600,
    dismissedAt: null,
    ...over,
  });

/**
 * A control plane holding `boxes`: GET lists them, a token mint refuses an ended one, and DELETE
 * answers `deleteBody` for that id (by default, as 1.55.0 does: an expired one dismissed now).
 */
function world(
  boxes: ReturnType<typeof sandbox>[],
  deleteBody?: (id: string) => Record<string, unknown>,
) {
  const routes: Parameters<typeof fakeCp>[0] = {
    'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: boxes } }),
  };
  for (const b of boxes) {
    routes[`POST /v1/sandboxes/${b.id}/token`] = () =>
      b.state === 'ready'
        ? { status: 200, body: { ...TOKEN, wsk: b.id } }
        : {
            status: 409,
            body: { error: 'sandbox_terminated', message: 'sandbox has expired', reason: b.reason },
          };
    routes[`GET /v1/sandboxes/${b.id}`] = () => ({ status: 200, body: b });
    routes[`DELETE /v1/sandboxes/${b.id}`] = () => ({
      status: 200,
      body: deleteBody
        ? deleteBody(b.id)
        : { id: b.id, state: 'terminated', reason: 'expired', dismissedAt: NOW_S },
    });
  }
  return fakeCp(routes);
}

const deletes = (cp: ReturnType<typeof fakeCp>) =>
  cp.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);

describe('sbx rm on an expired sandbox dismisses it from sbx list', () => {
  it('rm ID: says it is off the list, and how to still see it', async () => {
    const { home, env, io } = setup();
    const cp = world([expired()]);
    expect(await sbxMain(['rm', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(deletes(cp)).toEqual([`/v1/sandboxes/${SBX}`]);
    expect(io.errs.join('\n')).toBe(
      `${SBX} had already expired; removed it from mocactl sbx list ` +
        '(mocactl sbx list --include-deleted still shows it)',
    );
  });

  it('rm ID against a control plane before 1.55.0: says the list keeps it', async () => {
    const { home, env, io } = setup();
    const cp = world([expired()], (id) => ({ id, state: 'terminated', reason: 'expired' }));
    expect(await sbxMain(['rm', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.errs.join('\n')).toBe(
      `${SBX} had already expired; this control plane cannot remove it from mocactl sbx list, ` +
        'which shows it until its retention ends',
    );
  });

  it("rm ID by an admin on another user's: says it stays in the owner's list", async () => {
    const { home, env, io } = setup();
    const cp = world([expired({ owner: 'github:2' })], (id) => ({
      id,
      state: 'terminated',
      reason: 'expired',
      dismissedAt: null,
    }));
    expect(await sbxMain(['rm', SBX], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(io.errs.join('\n')).toBe(
      `${SBX} had already expired; it stays in its owner's mocactl sbx list`,
    );
  });

  it('rm NAME: a name only an expired sandbox has is that sandbox', async () => {
    const { home, env, io } = setup();
    const cp = world([expired(), sandbox({ id: OTHER, name: 'web' })]);
    expect(await sbxMain(['rm', 'typo'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(0);
    expect(deletes(cp)).toEqual([`/v1/sandboxes/${SBX}`]);
    expect(io.errs[0]).toBe(`'typo' is ${SBX} (expired)`);
    expect(io.errs.join('\n')).toContain('removed it from mocactl sbx list');
  });

  it('rm NAME: a live sandbox of the name wins over an expired one', async () => {
    const { home, env, io } = setup();
    const cp = world([expired({ name: 'web' }), sandbox({ id: OTHER, name: 'web' })], (id) => ({
      id,
      state: 'terminated',
      reason: 'deleted',
      dismissedAt: null,
    }));
    expect(
      await sbxMain(['rm', '--force', 'web'], env, io, { home, fetchImpl: cp.fetchImpl }),
    ).toBe(0);
    expect(deletes(cp)).toEqual([`/v1/sandboxes/${OTHER}`]);
  });

  it('rm NAME: two expired sandboxes of the name are refused, naming both, nothing deleted', async () => {
    const { home, env, io } = setup();
    const cp = world([expired(), expired({ id: NEW })]);
    expect(await sbxMain(['rm', 'typo'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toBe(
      `sbx: more than one expired sandbox is named 'typo': ${SBX}, ${NEW}; use its id`,
    );
    expect(deletes(cp)).toEqual([]);
  });

  it('rm NAME: an already dismissed or deleted one is not found; list --include-deleted shows it', async () => {
    const { home, env, io } = setup();
    const cp = world([
      expired({ dismissedAt: NOW_S - 60 }),
      expired({ id: NEW, reason: 'deleted', dismissedAt: undefined }),
    ]);
    expect(await sbxMain(['rm', 'typo'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toBe(
      "sbx: you have no live sandbox named 'typo' (see mocactl sbx list --include-deleted)",
    );
    expect(deletes(cp)).toEqual([]);
  });

  it('a control plane before 1.55.0 (no dismissedAt): no expired match, and no pointer to rm', async () => {
    const { home, env, io } = setup();
    const cp = world([expired({ dismissedAt: undefined })]);
    // The field absent, not undefined: as an older control plane answers.
    const old = cp.fetchImpl;
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
      const r = await old(u, init);
      if (!String(u).endsWith('/v1/sandboxes')) return r;
      const b = (await r.json()) as { sandboxes: Record<string, unknown>[] };
      for (const x of b.sandboxes) delete x.dismissedAt;
      return new Response(JSON.stringify(b), { status: 200 });
    }) as typeof fetch;
    for (const cmd of ['token', 'rm']) {
      io.errs.length = 0;
      expect(await sbxMain([cmd, 'typo'], env, io, { home, fetchImpl })).toBe(1);
      expect(io.errs.join('\n')).toBe(
        "sbx: you have no live sandbox named 'typo' (see mocactl sbx list)",
      );
    }
    expect(deletes(cp)).toEqual([]);
  });

  it('a name only a deleted sandbox has points to list --include-deleted', async () => {
    const { home, env, io } = setup();
    const cp = world([expired({ reason: 'deleted' })]);
    expect(await sbxMain(['token', 'typo'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toBe(
      "sbx: you have no live sandbox named 'typo' (see mocactl sbx list --include-deleted)",
    );
  });

  it('another command on a name only an expired sandbox has points to rm', async () => {
    const { home, env, io } = setup();
    const cp = world([expired()]);
    expect(await sbxMain(['token', 'typo'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toBe(
      `sbx: you have no live sandbox named 'typo'; ${SBX} of that name expired: ` +
        'mocactl sbx rm typo removes it from mocactl sbx list',
    );
    expect(cp.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('two expired of the name: the pointer asks for an id', async () => {
    const { home, env, io } = setup();
    const cp = world([expired(), expired({ id: NEW })]);
    expect(await sbxMain(['token', 'typo'], env, io, { home, fetchImpl: cp.fetchImpl })).toBe(1);
    expect(io.errs.join('\n')).toBe(
      `sbx: you have no live sandbox named 'typo'; ${SBX}, ${NEW} of that name expired: ` +
        'mocactl sbx rm ID removes one from mocactl sbx list',
    );
  });

  it('list hides a dismissed sandbox unless --include-deleted, which marks it', async () => {
    const { home, env, io } = setup();
    const cp = world([
      sandbox({ id: OTHER, name: 'web' }),
      expired({ dismissedAt: NOW_S - 60 }),
      expired({ id: NEW, name: 'old' }),
    ]);
    const deps = { home, fetchImpl: cp.fetchImpl, now: () => NOW_S * 1000 };
    expect(await sbxMain(['list'], env, io, deps)).toBe(0);
    expect(io.outs.join('')).not.toContain(SBX);
    expect(io.outs.join('')).toMatch(new RegExp(`${NEW}\\s+old\\s+.*terminated \\(expired\\)\\s`));
    io.outs.length = 0;
    expect(await sbxMain(['list', '--json'], env, io, deps)).toBe(0);
    expect(JSON.parse(io.outs.join('')).map((s: { id: string }) => s.id)).toEqual([OTHER, NEW]);
    io.outs.length = 0;
    expect(await sbxMain(['list', '--include-deleted'], env, io, deps)).toBe(0);
    expect(io.outs.join('')).toMatch(
      new RegExp(`${SBX}\\s+typo\\s+node22\\s+per-exec\\s+terminated \\(expired, dismissed\\)`),
    );
  });

  it('get marks a dismissed sandbox in its state row', async () => {
    const { home, env, io } = setup();
    const cp = world([expired({ dismissedAt: NOW_S - 60 })]);
    const deps = { home, fetchImpl: cp.fetchImpl, now: () => NOW_S * 1000 };
    expect(await sbxMain(['get', SBX], env, io, deps)).toBe(0);
    expect(io.outs.join('')).toMatch(/state\s+terminated \(expired, dismissed\)/);
  });
});
