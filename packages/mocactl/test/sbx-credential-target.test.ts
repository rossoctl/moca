import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSbxRuntime } from '../src/sbx/cli.js';
import type { SbxCtx } from '../src/sbx/commands.js';
import { resolveTarget, targetGiven, type TargetFlags } from '../src/sbx/credential-target.js';
import { repoId } from '../src/sbx/push.js';
import { SBX, URL_, cleanupTmp, fakeCp, repo, sandbox, setup, tmp } from './helpers/sbx.js';
import { mkdirSync, writeFileSync } from 'node:fs';

afterEach(cleanupTmp);

const none: TargetFlags = { here: false, labels: [] };

function world(routes: Parameters<typeof fakeCp>[0] = {}) {
  const s = setup();
  const cp = fakeCp(routes);
  const ctx = (): SbxCtx => ({
    ...openSbxRuntime(URL_, s.env, { home: s.home, fetchImpl: cp.fetchImpl }),
    url: URL_,
    io: s.io,
    json: false,
  });
  return { ...s, cp, ctx };
}

const bind = (root: string, id: string) => {
  mkdirSync(join(root, '.sbx'), { recursive: true });
  writeFileSync(join(root, '.sbx', 'sandbox.json'), JSON.stringify({ id }));
};

describe('resolveTarget (#1411 spec 4.2)', () => {
  it('--here is the repoId from the top and from a subdirectory alike', async () => {
    const w = world();
    const r = repo();
    const want = { project: await repoId(r) };
    expect(await resolveTarget(w.ctx(), { ...none, here: true }, r)).toEqual({ selector: want });
    expect(await resolveTarget(w.ctx(), { ...none, here: true }, join(r, 'src'))).toEqual({
      selector: want,
    });
    expect(await resolveTarget(w.ctx(), none, r)).toEqual({ selector: want }); // the default
    expect(targetGiven(none)).toBe(false);
    expect(targetGiven({ ...none, sandbox: 'x' })).toBe(true);
  });

  it('outside a git worktree --here is a usage error', async () => {
    const w = world();
    const d = tmp('no-git-');
    expect(await resolveTarget(w.ctx(), { ...none, here: true }, d)).toEqual({
      usage: '--here needs a git worktree (or use --label or --sandbox)',
    });
  });

  it('warns when the bound ready sandbox carries another project, and not when it is gone', async () => {
    const r = repo();
    bind(r, SBX);
    const project = await repoId(r);
    const old = world({
      [`GET /v1/sandboxes/${SBX}`]: () => ({
        status: 200,
        body: sandbox({ labels: { project: 'old' } }),
      }),
    });
    expect(await resolveTarget(old.ctx(), { ...none, here: true }, r)).toEqual({
      selector: { project },
      warning:
        `the bound sandbox ${SBX} carries project=old, not this worktree's project=${project}: ` +
        "it will not get the credential until it is replaced ('mocactl sbx down', then 'mocactl sbx up')",
    });
    const gone = world(); // the fake answers 404
    expect(await resolveTarget(gone.ctx(), { ...none, here: true }, r)).toEqual({
      selector: { project },
    });
    const same = world({
      [`GET /v1/sandboxes/${SBX}`]: () => ({ status: 200, body: sandbox({ labels: { project } }) }),
    });
    expect(await resolveTarget(same.ctx(), { ...none, here: true }, r)).toEqual({
      selector: { project },
    });
  });

  it('finds the binding at the worktree top when run from a subdirectory', async () => {
    const r = repo();
    bind(r, SBX);
    // A binding nearer the working directory would win a walk up from it; the worktree top's must.
    bind(join(r, 'src'), 'sbx-nearer');
    const project = await repoId(r);
    const w = world({
      [`GET /v1/sandboxes/${SBX}`]: () => ({
        status: 200,
        body: sandbox({ labels: { project: 'old' } }),
      }),
    });
    const got = await resolveTarget(w.ctx(), { ...none, here: true }, join(r, 'src'));
    expect(got).toMatchObject({ selector: { project } });
    expect(got).toHaveProperty('warning');
  });

  it('--label builds a selector and refuses a bad key', async () => {
    const w = world();
    expect(
      await resolveTarget(w.ctx(), { ...none, labels: ['role=writer', 'team=a'] }, tmp('x-')),
    ).toEqual({ selector: { role: 'writer', team: 'a' } });
    const bad = await resolveTarget(w.ctx(), { ...none, labels: ['Role=x'] }, tmp('x-'));
    expect(bad).toHaveProperty('usage');
    expect(JSON.stringify(bad)).not.toContain('Role=x');
    expect(await resolveTarget(w.ctx(), { ...none, labels: ['nokey'] }, tmp('x-'))).toHaveProperty(
      'usage',
    );
  });

  it('--label refuses __proto__ and a repeated key: the stored scope is never wider than typed', async () => {
    const w = world();
    const proto = await resolveTarget(
      w.ctx(),
      { ...none, labels: ['__proto__=x', 'team=a'] },
      tmp('x-'),
    );
    expect(proto).toEqual({ usage: expect.stringContaining('scope label keys must match') });
    const twice = await resolveTarget(
      w.ctx(),
      { ...none, labels: ['team=a', 'team=b'] },
      tmp('x-'),
    );
    expect(twice).toEqual({ usage: '--label gives the same key twice' });
    // The refusal never echoes what was typed: a label value is the user's.
    expect(JSON.stringify(twice)).not.toContain('team=b');
  });

  it('--sandbox takes the project of a name, an id, and a terminated one', async () => {
    const live = sandbox({ name: 'my-box', labels: { project: 'p1' } });
    const dead = sandbox({
      id: 'sbx-dead',
      name: 'old-box',
      state: 'terminated',
      reason: 'expired',
      dismissedAt: null,
      labels: { project: 'p2' },
    });
    const bare = sandbox({ id: 'sbx-bare', name: 'bare', labels: {} });
    const bySbx: Record<string, unknown> = { [SBX]: live, 'sbx-dead': dead, 'sbx-bare': bare };
    const routes: Parameters<typeof fakeCp>[0] = {
      'GET /v1/sandboxes': () => ({ status: 200, body: { sandboxes: [live, dead, bare] } }),
    };
    for (const id of Object.keys(bySbx)) {
      routes[`GET /v1/sandboxes/${id}`] = () => ({ status: 200, body: bySbx[id] });
    }
    const w = world(routes);
    const cwd = tmp('x-');
    expect(await resolveTarget(w.ctx(), { ...none, sandbox: 'my-box' }, cwd)).toEqual({
      selector: { project: 'p1' },
      labels: { project: 'p1' },
    });
    expect(await resolveTarget(w.ctx(), { ...none, sandbox: SBX }, cwd)).toEqual({
      selector: { project: 'p1' },
      labels: { project: 'p1' },
    });
    expect(await resolveTarget(w.ctx(), { ...none, sandbox: 'old-box' }, cwd)).toEqual({
      selector: { project: 'p2' },
      labels: { project: 'p2' },
    });
    expect(await resolveTarget(w.ctx(), { ...none, sandbox: 'bare' }, cwd)).toEqual({
      usage: 'sandbox bare has no project label: use --label instead',
    });
  });

  it('two target kinds at once are a usage error', async () => {
    const w = world();
    const cwd = tmp('x-');
    expect(await resolveTarget(w.ctx(), { here: true, labels: ['a=b'] }, cwd)).toHaveProperty(
      'usage',
    );
    expect(
      await resolveTarget(w.ctx(), { here: false, labels: ['a=b'], sandbox: 'x' }, cwd),
    ).toHaveProperty('usage');
  });
});
