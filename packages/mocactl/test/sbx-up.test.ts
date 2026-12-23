import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomFillSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import {
  ExecMachineryError,
  leaseNotice,
  sandboxRules,
  WORKSPACE,
  type LeaseEvent,
} from '@moca/sandbox-client';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_CONFIG, saveAuth, saveConfig } from '../src/config.js';
import { SBX_USAGE, sbxMain, sbxPaths } from '../src/sbx/cli.js';
import { checkAgentConfig, writeAgentConfig } from '../src/sbx/agent-config.js';
import { hasUnpulled, MAX_FILE, MAX_STDOUT, repoId, type ChangeList } from '../src/sbx/push.js';
import {
  MAX_DIR_FILES,
  MAX_LISTED,
  patchSizeText,
  pathFromRoot,
  pullSelection,
  sizeText,
  statusRows,
} from '../src/sbx/sync.js';
import {
  LOGIN,
  NEW,
  NO_LEASE,
  OTHER,
  SBX,
  URL_,
  cleanupTmp,
  git,
  harness,
  leaseEnd,
  repo,
  sandbox,
  tmp,
  withLeaseEvents,
  MADE_UP_NAME,
} from './helpers/sbx.js';

afterEach(cleanupTmp);

const binding = (r: string) => JSON.parse(readFileSync(join(r, '.sbx/sandbox.json'), 'utf8'));

describe('mocactl sbx up (SBX0 §6.1)', () => {
  it('creates a sandbox labelled with the repository id, pushes the tree, and binds it', async () => {
    const h = harness();
    expect(await h.run(['up', '--template', 'node22', '--name', 'web'])).toBe(0);
    expect(h.cp.posts()).toHaveLength(1);
    expect(h.cp.posts()[0]!.body).toEqual({
      template: 'node22',
      name: 'web',
      labels: { project: await repoId(h.r) },
    });
    const ws = h.ws.get(NEW).ws;
    expect(readFileSync(join(ws, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    expect(readFileSync(join(ws, 'build/keep.txt'), 'utf8')).toBe('tracked under an ignored dir\n');
    expect(existsSync(join(ws, '.env'))).toBe(false);
    expect(binding(h.r)).toEqual({ id: NEW, controlPlaneUrl: URL_, template: 'node22' });
    expect(readFileSync(join(h.r, '.git/info/exclude'), 'utf8')).toContain('.sbx/');
    expect(git(h.r, 'status', '--porcelain')).not.toContain('.sbx');
    expect(h.io.outs.join('')).toBe(`${NEW}\n`); // stdout: only the id
    expect(h.err()).toMatch(/not pushed, as they may hold secrets .*: \.env, id_rsa/);
    expect(h.err()).toMatch(/pushed 7 files/);
    expect(h.err()).toContain(
      `sandbox ${NEW} (node22), expires ${new Date(1_800_604_800_000).toISOString()}`,
    );
    expect(h.ws.counts()).toEqual({ opened: 1, closed: 1 });
  });

  it('says in its usage that a reused sandbox with unpulled work is left unpushed', () => {
    expect(SBX_USAGE.replace(/\s+/g, ' ')).toContain(
      'a reused sandbox with changes not yet pulled is left unpushed, with a warning, and up exits 0',
    );
  });

  it('uses the default template when none is given (spec §6.1)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    expect(h.cp.posts()[0]!.body).toMatchObject({
      template: 'default',
      name: expect.stringMatching(MADE_UP_NAME),
    });
    expect(binding(h.r).template).toBe('default');
  });

  it('refuses a template whose guest has no git, and removes the sandbox it created', async () => {
    const h = harness({ ws: { without: ['git'] } });
    expect(await h.run(['up', '--template', 'py'])).not.toBe(0);
    expect(h.err()).toMatch(
      /has no git, which sbx up and sbx push need.*; removed .* created for this up/,
    );
    // Removed as sbx rm removes it: its workspace released on the worker, then deleted.
    expect(h.ws.calls().released).toBe(1);
    expect(h.cp.calls.some((c) => c.method === 'DELETE' && c.path === `/v1/sandboxes/${NEW}`)).toBe(
      true,
    );
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('puts back the earlier binding, its lease-hints opt-in with it, after removing the sandbox it created', async () => {
    const h = harness({ ws: { without: ['git'] } });
    mkdirSync(join(h.r, '.sbx'));
    const before = JSON.stringify({ id: OTHER, controlPlaneUrl: URL_, leaseHints: true });
    writeFileSync(join(h.r, '.sbx/sandbox.json'), before);
    expect(await h.run(['up', '--template', 'py'])).not.toBe(0);
    expect(h.err()).toMatch(/; removed .* created for this up/);
    expect(readFileSync(join(h.r, '.sbx/sandbox.json'), 'utf8')).toBe(before);
  });

  it('says why the sandbox it created was not removed, and counts one already gone as removed', async () => {
    const deleteAnswers = (status: number, body: object) => {
      const h = harness({ ws: { without: ['git'] } });
      const real = h.cp.fetchImpl;
      h.cp.fetchImpl = (async (input: string | URL, init?: RequestInit) =>
        init?.method === 'DELETE'
          ? new Response(JSON.stringify(body), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          : real(input, init)) as typeof fetch;
      return h;
    };
    const refused = deleteAnswers(409, { error: 'conflict', message: 'deletes are paused' });
    expect(await refused.run(['up', '--template', 'py'])).not.toBe(0);
    expect(refused.err()).toContain('deletes are paused');
    expect(refused.err()).toContain(
      `${NEW}, created for this up, was not removed: run mocactl sbx rm ${NEW}`,
    );
    const gone = deleteAnswers(404, { error: 'sandbox_not_found', message: 'no such sandbox' });
    const notices = join(gone.paths.stateDir, 'sbx', 'notices.json');
    mkdirSync(join(gone.paths.stateDir, 'sbx'), { recursive: true });
    writeFileSync(notices, JSON.stringify({ [NEW]: 1 }));
    expect(await gone.run(['up', '--template', 'py'])).not.toBe(0);
    expect(gone.err()).toContain(`; removed ${NEW}, created for this up`);
    expect(existsSync(join(gone.r, '.sbx'))).toBe(false);
    expect(JSON.parse(readFileSync(notices, 'utf8'))).not.toHaveProperty(NEW);
  });

  it('refuses a reused sandbox whose guest has no git, and leaves it as it was', async () => {
    const r0 = repo();
    const h = harness({
      boxes: [sandbox({ id: SBX, labels: { project: await repoId(r0) } })],
      ws: { without: ['git'] },
    });
    expect(await h.run(['up'], { cwd: r0 })).not.toBe(0);
    expect(h.err()).toMatch(new RegExp(`has no git, .*; ${SBX} was left as it was`));
    expect(h.cp.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(binding(r0).id).toBe(SBX);
  });

  it('reuses the bound sandbox when it is ready, and pushes again', async () => {
    const h = harness();
    expect(await h.run(['up', '--template', 'node22'])).toBe(0);
    writeFileSync(join(h.r, 'later.txt'), 'later\n');
    expect(await h.run(['up'])).toBe(0);
    expect(h.cp.posts()).toHaveLength(1);
    expect(h.cp.calls.some((c) => c.method === 'GET' && c.path === `/v1/sandboxes/${NEW}`)).toBe(
      true,
    );
    expect(readFileSync(join(h.ws.get(NEW).ws, 'later.txt'), 'utf8')).toBe('later\n');
  });

  it('runs no hook and signs nothing under a global git config that would', async () => {
    const h = harness();
    const hooks = tmp('sbx-hooks-');
    for (const name of ['pre-commit', 'commit-msg', 'post-commit', 'reference-transaction']) {
      writeFileSync(join(hooks, name), '#!/bin/sh\necho "hook ran" >&2\nexit 1\n');
      chmodSync(join(hooks, name), 0o755);
    }
    const config = join(tmp('sbx-gitconfig-'), 'config');
    writeFileSync(
      config,
      `[core]\n\thooksPath = ${hooks}\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = false\n`,
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    try {
      expect(await h.run(['up', '--template', 'node22'])).toBe(0);
      expect(h.err()).not.toContain('hook ran');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('up --lifetime sends idleLifetimeS in the create body and prints the lifetime (#770)', async () => {
    const h = harness();
    expect(await h.run(['up', '--lifetime', '14d'])).toBe(0);
    expect(h.cp.posts()[0]!.body).toMatchObject({ idleLifetimeS: 1_209_600 });
    expect(h.err()).not.toContain('keeps its');
    // the fake echoes the request; the final line names it
    expect(h.err()).toContain(`, after 14 d without use; bound in .sbx/sandbox.json`);
  });

  it('up --lifetime against a control plane from before lifetimes says it was not taken (#770)', async () => {
    const h = harness({ noLifetimes: true });
    expect(await h.run(['up', '--lifetime', '14d'])).toBe(0);
    expect(h.err()).toContain(
      `sbx: ${NEW} ends after the deployment's default lifetime without use: the control plane did not take --lifetime`,
    );
    // Without --lifetime nothing is said.
    const g = harness({ noLifetimes: true });
    expect(await g.run(['up'])).toBe(0);
    expect(g.err()).not.toContain('did not take --lifetime');
  });

  it('up --lifetime on a bound sandbox warns, creates nothing and still pushes (#770)', async () => {
    const h = harness({ boxes: [sandbox({ id: SBX, idleLifetimeS: 604_800 })] });
    mkdirSync(join(h.r, '.sbx'));
    writeFileSync(
      join(h.r, '.sbx/sandbox.json'),
      JSON.stringify({ id: SBX, controlPlaneUrl: URL_ }),
    );
    expect(await h.run(['up', '--lifetime', '14d'])).toBe(0);
    expect(h.err()).toContain(
      `sbx up: ${SBX} keeps its 7 d lifetime; --lifetime applies only to a new sandbox`,
    );
    expect(h.cp.posts()).toHaveLength(0);
    expect(h.err()).toMatch(/pushed \d+ files/);
    expect(h.err()).toContain(
      `sandbox ${SBX} (node22), expires ${new Date(1_800_604_800_000).toISOString()}, after 7 d without use; bound in .sbx/sandbox.json`,
    );
  });

  it('up --lifetime on a reused sandbox without idleLifetimeS warns without "its" and prints no lifetime (#770)', async () => {
    const r0 = repo();
    const rid = await repoId(r0);
    const h = harness({ boxes: [sandbox({ id: SBX, labels: { project: rid } })] });
    expect(await h.run(['up', '--lifetime', '14d'], { cwd: r0 })).toBe(0);
    expect(h.err()).toContain(
      `sbx up: ${SBX} keeps its lifetime; --lifetime applies only to a new sandbox`,
    );
    expect(h.err()).not.toContain('without use');
    expect(h.err()).not.toContain('undefined');
  });

  it("reuses the user's newest ready sandbox labelled with this project, never another project's", async () => {
    const r0 = repo();
    const rid = await repoId(r0);
    const h = harness({
      boxes: [
        sandbox({ id: OTHER, labels: { project: 'someone-else' }, createdAt: 1_900_000_000 }),
        sandbox({ id: SBX, labels: { project: rid }, createdAt: 1_800_000_000 }),
      ],
    });
    // The same project: same repository id (no origin, so the root path: use r0 itself).
    expect(await h.run(['up'], { cwd: join(r0, 'src') })).toBe(0);
    expect(h.cp.posts()).toHaveLength(0);
    expect(binding(r0).id).toBe(SBX);
    expect(readFileSync(join(h.ws.get(SBX).ws, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    expect(h.err()).toContain(`reusing ${SBX}`);
  });

  it('gives each worktree of one repository its own sandbox (final review I2)', async () => {
    const h = harness();
    git(h.r, 'remote', 'add', 'origin', 'https://example.invalid/team/app.git');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-wt-')));
    try {
      const wt = join(base, 'second');
      git(h.r, 'worktree', 'add', '-q', '-b', 'second', wt);
      expect(await h.run(['up'])).toBe(0);
      expect(binding(h.r).id).toBe(NEW);
      expect(await h.run(['up'], { cwd: wt })).toBe(0);
      const posts = h.cp.posts();
      expect(posts).toHaveLength(2); // the second up created its own; it did not reuse the first
      const [p1, p2] = posts.map((p) => (p.body as { labels: { project: string } }).labels.project);
      expect(p1).not.toBe(p2);
      expect(binding(wt).id).not.toBe(NEW);
      expect(h.err()).not.toContain(`reusing ${NEW}`);
      // The first worktree's sandbox kept its tree: the second push went elsewhere.
      expect(existsSync(join(h.ws.get(NEW).ws, 'notes.md'))).toBe(true);
      expect(existsSync(join(h.ws.get(binding(wt).id).ws, 'notes.md'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('keeps using a sandbox bound before the worktree joined the label (migration, final review I2)', async () => {
    // Bound by an older mocactl, whose project label hashed only the origin.
    const h = harness({ boxes: [sandbox({ id: SBX, labels: { project: 'origin-only-hash' } })] });
    mkdirSync(join(h.r, '.sbx'));
    writeFileSync(
      join(h.r, '.sbx/sandbox.json'),
      JSON.stringify({ id: SBX, controlPlaneUrl: URL_ }),
    );
    expect(await h.run(['up'])).toBe(0);
    expect(h.cp.posts()).toHaveLength(0);
    expect(binding(h.r).id).toBe(SBX);
  });

  it('writes the lease rules into CLAUDE.md and AGENTS.md for a lease sandbox (P4-R11)', async () => {
    const h = harness();
    const rid = await repoId(h.r);
    h.cp.boxes.set(
      SBX,
      sandbox({ id: SBX, labels: { project: rid }, mode: 'lease', modeEpoch: 1 }),
    );
    expect(await h.run(['up'])).toBe(0);
    expect(binding(h.r).id).toBe(SBX);
    for (const f of ['CLAUDE.md', 'AGENTS.md']) {
      const md = readFileSync(join(h.r, f), 'utf8');
      expect(md).toContain(sandboxRules(WORKSPACE, 'lease'));
      expect(md).not.toContain('Every tool call runs in a fresh VM');
    }
    // doctor takes the block written for the sandbox's mode.
    expect(checkAgentConfig(h.r)).toEqual([]);
  }, 30_000);

  it('warns and pushes nothing when the reused sandbox holds changes not yet pulled', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print("agent")\n');
    writeFileSync(join(h.r, 'local.txt'), 'local\n');
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).toMatch(/changes not yet pulled, so it was left as it is \(not pushed\)/);
    expect(readFileSync(join(ws, 'src/app.py'), 'utf8')).toBe('print("agent")\n'); // survives
    expect(existsSync(join(ws, 'local.txt'))).toBe(false);
  });

  it('creates a new sandbox when the bound one is terminated, saying so', async () => {
    const h = harness({
      boxes: [
        sandbox({ id: SBX, state: 'terminated', reason: 'expired', terminatedAt: 1_800_000_100 }),
      ],
    });
    mkdirSync(join(h.r, '.sbx'));
    writeFileSync(
      join(h.r, '.sbx/sandbox.json'),
      JSON.stringify({ id: SBX, controlPlaneUrl: URL_ }),
    );
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).toContain(
      `the bound sandbox ${SBX} is terminated (expired); finding or creating another`,
    );
    expect(h.cp.posts()).toHaveLength(1);
    expect(binding(h.r).id).toBe(NEW);
  });

  it('creates a new sandbox when the bound one no longer exists', async () => {
    const h = harness();
    mkdirSync(join(h.r, '.sbx'));
    writeFileSync(join(h.r, '.sbx/sandbox.json'), JSON.stringify({ id: OTHER }));
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).toContain(`the bound sandbox ${OTHER} no longer exists`);
    expect(binding(h.r).id).toBe(NEW);
  });

  it('refuses to reuse a bound sandbox of another template than --template asks', async () => {
    const h = harness({ boxes: [sandbox({ id: SBX, template: 'python' })] });
    mkdirSync(join(h.r, '.sbx'));
    writeFileSync(join(h.r, '.sbx/sandbox.json'), JSON.stringify({ id: SBX }));
    expect(await h.run(['up', '--template', 'node22'])).toBe(1);
    expect(h.err()).toMatch(/has template python, not node22/);
    expect(h.cp.posts()).toHaveLength(0);
  });

  it('refuses before creating anything: outside a repository, a file over 12 MiB, an IDN URL', async () => {
    const h = harness();
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-norepo-')));
    try {
      expect(await h.run(['up'], { cwd: plain })).toBe(2);
      expect(h.err()).toMatch(
        /not inside a git repository: cd to your project's root \(or git init a new one\)/,
      );
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    writeFileSync(join(h.r, 'huge.bin'), Buffer.alloc(MAX_FILE + 1));
    expect(await h.run(['up'])).toBe(1);
    expect(h.err()).toContain(`huge.bin (12.0 MiB, ${MAX_FILE + 1} bytes)`);
    rmSync(join(h.r, 'huge.bin'));
    const idn = 'https://bücher.example.invalid';
    saveAuth(sbxPaths(h.paths), { ...LOGIN, controlPlaneUrl: idn });
    expect(await h.run(['up'], { env: { HOME: h.home, MOCACTL_SBX_URL: idn } })).toBe(1);
    expect(h.err()).toMatch(/xn--bcher-kva\.example\.invalid/);
    expect(h.cp.posts()).toHaveLength(0);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('refuses flags that are not its own, and --json', async () => {
    const h = harness();
    for (const argv of [
      ['up', '--force'],
      ['up', '--apply'],
      ['up', '-o', 'x'],
      ['up', '--json'],
      ['up', '--sandbox', SBX],
      ['up', 'extra'],
      ['push', '--template', 'x'],
      ['push', '--no-agent-config'],
      ['pull', '--force'],
      ['pull', '--include-secrets'],
      ['list', '--max-push', '1'],
      ['push', '--max-push', '0'],
      ['push', '--max-push', '1.5'],
      ['list', '--max-file', '1'],
      ['push', '--max-file', '0'],
      ['up', '--max-file', '4097'],
      ['up', '--template', ''],
      ['up', '--template', '  '],
      ['create', '--template', ''],
      ['list', '--lease-hints'],
      ['up', '--lease-hints', '--no-agent-config'],
      ['up', '--no-lease-hints', '--no-agent-config'],
      ['up', '--lease-hints', '--no-lease-hints'],
    ]) {
      expect(await h.run(argv), argv.join(' ')).toBe(2);
    }
    expect(h.cp.calls).toHaveLength(0);
  });
});

describe('mocactl sbx push and pull (SBX0 §6.2, §10.3)', () => {
  it('push, pull and up say the lease events their Execs carried (plan-4 M2)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const queue: LeaseEvent[][] = [];
    const run = (argv: string[]) => {
      h.io.errs.length = 0;
      h.io.outB.length = 0;
      return sbxMain(argv, h.env, h.io, {
        home: h.home,
        fetchImpl: h.cp.fetchImpl,
        cwd: h.r,
        execFactory: withLeaseEvents(h.ws.factory, queue),
      });
    };
    let at = 1_800_000_100_000;
    for (const argv of [['push'], ['pull'], ['up']]) {
      const end = leaseEnd({ reason: 'idle', atUnixMs: (at += 60_000) });
      queue.push([end]);
      expect(await run(argv), argv.join(' ')).toBe(0);
      expect(h.io.errs, argv.join(' ')).toContain(leaseNotice(end, Date.now()));
    }
  });

  it('push is refused while changes are not yet pulled; --force pushes', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print("agent")\n');
    expect(await h.run(['push'])).toBe(1);
    expect(h.err()).toContain(
      'sbx: the sandbox has changes not yet pulled: run mocactl sbx pull, or push --force to discard them',
    );
    expect(readFileSync(join(ws, 'src/app.py'), 'utf8')).toBe('print("agent")\n');
    expect(await h.run(['push', '--force'])).toBe(0);
    expect(readFileSync(join(ws, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    // The 7 files `up` pushed, and the 9 agent-configuration files it wrote after its push: this
    // fixture ignores none of them, so all are pushed. A repository that ignores them (this one
    // does) pushes fewer (ADR-0049, pinned in the agent-configuration tests below).
    expect(h.err()).toMatch(new RegExp(`pushed 16 files \\(0\\.0 MiB\\) to ${NEW}`));
  });

  it("push is refused over the agent's new file in a source directory named build (review C1)", async () => {
    const h = harness();
    mkdirSync(join(h.r, 'src/main/java/acme/build'), { recursive: true });
    writeFileSync(join(h.r, 'src/main/java/acme/build/Old.java'), 'class Old {}\n');
    git(h.r, 'add', '-f', 'src');
    git(h.r, 'commit', '-qm', 'java');
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/main/java/acme/build/New.java'), 'class New {}\n');
    expect(await h.run(['push'])).toBe(1);
    expect(h.err()).toContain('changes not yet pulled');
    expect(readFileSync(join(ws, 'src/main/java/acme/build/New.java'), 'utf8')).toBe(
      'class New {}\n',
    );
  });

  it('push --max-push and --include-secrets', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.r, 'big.bin'), Buffer.alloc(2 << 20));
    expect(await h.run(['push', '--max-push', '1'])).toBe(1);
    expect(h.err()).toMatch(
      /over the 1\.0 MiB limit \(--max-push\); largest: \(top-level files\) 2\.0 MiB/,
    );
    expect(await h.run(['push', '--include-secrets'])).toBe(0);
    expect(readFileSync(join(h.ws.get(NEW).ws, '.env'), 'utf8')).toBe('SECRET=1\n');
  });

  it('push --max-file pushes a file over 12 MiB', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.r, 'big.bin'), Buffer.alloc(13 << 20));
    expect(await h.run(['push'])).toBe(1);
    expect(h.err()).toContain('(--max-file sets another cap)');
    expect(await h.run(['push', '--max-file', '13'])).toBe(0);
    expect(statSync(join(h.ws.get(NEW).ws, 'big.bin')).size).toBe(13 << 20);
  }, 60_000);

  it('up --max-file pushes a file over 12 MiB', async () => {
    const h = harness();
    writeFileSync(join(h.r, 'big.bin'), Buffer.alloc(13 << 20));
    expect(await h.run(['up', '--max-file', '13'])).toBe(0);
    expect(statSync(join(h.ws.get(NEW).ws, 'big.bin')).size).toBe(13 << 20);
  }, 60_000);

  it('pull prints the patch; --apply applies it and advances the baseline; then nothing to pull', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
    writeFileSync(join(ws, 'build/keep.txt'), 'agent edit\n');
    expect(await h.run(['pull'])).toBe(0);
    const patch = Buffer.concat(h.io.outB).toString();
    expect(patch).toContain('+print(2)');
    expect(patch).toContain('build/keep.txt');
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(1)\n'); // pull alone changes nothing
    expect(await h.run(['pull', '--apply'])).toBe(0);
    expect(h.io.outB).toEqual([]); // --apply prints no patch
    expect(h.err()).toBe(
      "applied the sandbox's changes to 2 files (+2 -2):\n" +
        '  M build/keep.txt  +1 -1\n' +
        '  M src/app.py      +1 -1',
    );
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(2)\n');
    expect(readFileSync(join(h.r, 'build/keep.txt'), 'utf8')).toBe('agent edit\n');
    expect(await h.run(['pull'])).toBe(0);
    expect(h.io.outB).toEqual([]);
    expect(h.err()).toBe('nothing to pull');
    // And so a push is no longer refused.
    expect(await h.run(['push'])).toBe(0);
  });

  it('status lists what the sandbox changed with sizes, biggest first, and changes nothing', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    // Nothing to pull: stdout stays empty, so `[ -z "$(mocactl sbx status)" ]` holds.
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual([]);
    expect(h.err()).toBe('no changes in the sandbox since the last pull');
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\nprint(3)\n');
    writeFileSync(join(ws, 'new.txt'), 'a\nb\n');
    rmSync(join(ws, 'bin/run.sh'));
    renameSync(join(ws, 'dir with space/ünï.txt'), join(ws, 'dir with space/renamed.txt'));
    writeFileSync(join(ws, 'logo.bin'), Buffer.from([0, 1, 2, 255]));
    // A deletion's size is the file's at the baseline; a tie goes by path.
    const rows =
      '  D bin/run.sh                                            19 B  -2\n' +
      '  M src/app.py                                            18 B  +2 -1\n' +
      '  A logo.bin                                               4 B  (binary)\n' +
      '  A new.txt                                                4 B  +2\n' +
      '  R dir with space/ünï.txt -> dir with space/renamed.txt   2 B';
    expect(await h.run(['status'])).toBe(0);
    // The rows alone on stdout; the heading and the patch's size on stderr.
    expect(h.io.outs).toEqual([rows + '\n']);
    const [heading, size] = h.io.errs;
    expect(h.io.errs).toHaveLength(2);
    expect(heading).toBe('the sandbox has changed 5 files (+4 -3) since the last pull:');
    // Nothing applied here, and the baseline stayed: asked again, the same answer.
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual([rows + '\n']);
    // The size it gives is the patch's, byte for byte.
    expect(await h.run(['pull'])).toBe(0);
    expect(size).toBe(
      `the patch is ${sizeText(Buffer.concat(h.io.outB).length)}: mocactl sbx pull prints it; mocactl ` +
        'sbx pull --apply applies it here, unless it writes files a pull never changes',
    );
    // pull --apply lists the same files, in the patch's order, with no sizes.
    expect(await h.run(['pull', '--apply'])).toBe(0);
    expect(h.err()).toBe(
      "applied the sandbox's changes to 5 files (+4 -3):\n" +
        '  D bin/run.sh                                            -2\n' +
        '  R dir with space/ünï.txt -> dir with space/renamed.txt\n' +
        '  A logo.bin                                              (binary)\n' +
        '  A new.txt                                               +2\n' +
        '  M src/app.py                                            +2 -1',
    );
    expect(existsSync(join(h.r, 'dir with space/renamed.txt'))).toBe(true);
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual([]);
  });

  it('status shows a path the sandbox chose as one row, with no terminal controls', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'evil\x1b]0;pwned\x07\x1b[2J\nM forged.txt'), 'x\n');
    // A right-to-left override would show src/‮hs.txt as src/txt.sh; a zero-width space
    // would make zw​.txt look like zw.txt.
    writeFileSync(join(ws, 'src/‮hs.txt'), 'x\n');
    writeFileSync(join(ws, 'zw​.txt'), 'x\n');
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual([
      '  A evil M forged.txt  2 B  +1\n' +
        '  A src/?hs.txt        2 B  +1\n' +
        '  A zw?.txt            2 B  +1\n',
    ]);
  });

  it('status pads a wide name by the columns it takes, not its UTF-16 length', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'ab.txt'), 'x\n');
    writeFileSync(join(ws, '日本.txt'), 'x\n');
    writeFileSync(join(ws, '😀.txt'), 'x\n');
    expect(await h.run(['status'])).toBe(0);
    // 日本.txt takes 8 columns, though its UTF-16 length is 6; 😀.txt, a surrogate pair, takes 6.
    expect(h.io.outs).toEqual([
      '  A ab.txt    2 B  +1\n' + '  A 日本.txt  2 B  +1\n' + '  A 😀.txt    2 B  +1\n',
    ]);
  });

  it('status --sandbox works outside a repository; status takes no --json and no argument', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-norepo-')));
    try {
      expect(await h.run(['status', '--sandbox', NEW], { cwd: plain })).toBe(0);
      expect(h.io.outs).toEqual(['  M src/app.py  9 B  +1 -1\n']);
      expect(await h.run(['status'], { cwd: plain })).toBe(2);
      expect(h.err()).toContain('status needs --sandbox SANDBOX');
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    expect(await h.run(['status', '--json'])).toBe(2);
    expect(h.err()).toMatch(/^sbx: status has no --json output/);
    expect(await h.run(['status', NEW])).toBe(2);
    expect(h.err()).toMatch(/^sbx: too many arguments for status/);
  });

  it('status lists changes far over the 8 MiB cap, new files and sizes included (#1357)', async () => {
    // The worker's own cap: the list fits in one Exec's output, the patch does not.
    const h = harness({ ws: { capBytes: MAX_STDOUT } });
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
    // An agent's experiments, all new files: `git diff sbx/baseline` in the sandbox shows none.
    mkdirSync(join(ws, 'imagetest/run1'), { recursive: true });
    const n = 30;
    expect(n).toBeGreaterThan(MAX_DIR_FILES);
    for (let i = 0; i < n; i++) {
      writeFileSync(join(ws, `imagetest/run1/${i}.bin`), randomFillSync(Buffer.alloc(400 << 10)));
    }
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual([
      '  A imagetest/  11.7 MiB  30 files\n' + '  M src/app.py       9 B  +1 -1\n',
    ]);
    expect(h.io.errs[0]).toBe('the sandbox has changed 31 files (+1 -1) since the last pull:');
    expect(h.io.errs[1]).toMatch(
      /^the patch is 1\d\.\d MiB, over the 8 MiB one pull carries, so a pull of all of it is refused; a pull can name the paths to take, or to leave out \(--exclude\)$/,
    );
    // The pull is refused whole, and points at status, never at a command that skips new files.
    expect(await h.run(['pull', '--apply'])).toBe(1);
    expect(h.err()).toBe(
      "sbx: the sandbox's changes are over 8 MiB as a patch, more than one Exec returns, so " +
        'nothing was pulled; mocactl sbx status lists them, biggest first, with their sizes, and a ' +
        'pull can name the paths to take, or to leave out (--exclude)',
    );
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    expect(existsSync(join(h.r, 'imagetest'))).toBe(false);
    // Leaving the experiments out, the rest comes back, and only they are left to pull.
    expect(await h.run(['pull', '--apply', '--exclude', 'imagetest/'])).toBe(0);
    expect(h.err()).toBe(
      "applied the sandbox's changes to 1 file (+1 -1):\n" +
        '  M src/app.py  +1 -1\n' +
        'the sandbox has other changes still to pull; mocactl sbx status lists them',
    );
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(2)\n');
    expect(existsSync(join(h.r, 'imagetest'))).toBe(false);
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual(['  A imagetest/  11.7 MiB  30 files\n']);
    // imagetest/ is all that is left: leaving it out takes nothing, and the pull says it is there.
    expect(await h.run(['pull', '--apply', '--exclude', 'imagetest'])).toBe(0);
    expect(h.err()).toMatch(/^the paths given take none of the sandbox's changes/);
  });

  it('status says so when the list itself is over the output cap', async () => {
    const h = harness({ ws: { capBytes: 300 } });
    expect(await h.run(['up'])).toBe(0);
    for (let i = 0; i < 5; i++) writeFileSync(join(h.ws.get(NEW).ws, `f${i}.txt`), 'x\n');
    expect(await h.run(['status'])).toBe(1);
    expect(h.err()).toBe(
      'sbx: the sandbox has changed too many files to list here: the list is over 8 MiB, more ' +
        'than one Exec returns',
    );
    expect(h.io.outs).toEqual([]);
  });

  it('status lists a new or removed directory of over MAX_DIR_FILES files as one line', async () => {
    const h = harness();
    mkdirSync(join(h.r, 'vendor/lib'), { recursive: true });
    for (let i = 0; i <= MAX_DIR_FILES; i++) writeFileSync(join(h.r, `vendor/lib/v${i}.js`), 'v\n');
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    const files = (dir: string, k: number) => {
      mkdirSync(join(ws, dir), { recursive: true });
      for (let i = 0; i < k; i++)
        writeFileSync(join(ws, `${dir}/f${String(i).padStart(2, '0')}`), 'xxxx\n');
    };
    rmSync(join(ws, 'vendor'), { recursive: true });
    files('out/a', 15); // out/ is new, with 30 files in two new directories: one line, at out/
    files('out/b', 15);
    files('few', MAX_DIR_FILES); // not over: file by file
    renameSync(join(ws, 'src/app.py'), join(ws, 'out/app.py')); // a rename keeps its own line
    expect(await h.run(['status'])).toBe(0);
    const rows = h.io.outs
      .join('')
      .trimEnd()
      .split('\n')
      .map((l) => l.trim().split(/ {2,}/));
    expect(rows.slice(0, 3)).toEqual([
      ['A out/', '150 B', '30 files'],
      ['D vendor/', '42 B', '21 files'],
      ['R src/app.py -> out/app.py', '9 B'],
    ]);
    expect(rows.slice(3)).toEqual(
      Array.from({ length: MAX_DIR_FILES }, (_, i) => [
        `A few/f${String(i).padStart(2, '0')}`,
        '5 B',
        '+1',
      ]),
    );
    expect(SBX_USAGE).toContain(`directory of over ${MAX_DIR_FILES}`);
    // The heading counts every file, whatever the lines group.
    expect(h.io.errs[0]).toBe(
      `the sandbox has changed ${30 + 21 + MAX_DIR_FILES + 1} files ` +
        `(+${30 + MAX_DIR_FILES} -21) since the last pull:`,
    );
  });

  it('status lists every file of a directory the baseline has; pull --apply lists MAX_LISTED', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    const n = MAX_LISTED + 2;
    for (let i = 0; i < n; i++)
      writeFileSync(join(ws, `src/f${String(i).padStart(2, '0')}`), 'x\n');
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs.join('').trimEnd().split('\n')).toHaveLength(n);
    expect(await h.run(['pull', '--apply'])).toBe(0);
    const lines = h.err().split('\n');
    expect(lines[0]).toBe(`applied the sandbox's changes to ${n} files (+${n} -0):`);
    expect(lines).toHaveLength(1 + MAX_LISTED + 1);
    expect(lines[1]).toBe('  A src/f00  +1');
    expect(lines.at(-1)).toBe('  and 2 more (git status lists them all)');
  });

  it("status's lines: the outermost new directory, and a directory of MAX_DIR_FILES kept whole", () => {
    const add = (path: string, size = 1) => ({ status: 'A' as const, path, size });
    const list = (changes: ReturnType<typeof add>[], addedDirs: string[]): ChangeList => ({
      changes,
      addedDirs,
      deletedDirs: [],
      changedBytes: 0,
      patchBytes: 0,
      pullBytes: 0,
    });
    const deep = Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) => add(`a/b/c/f${i}`));
    expect(statusRows(list(deep, ['a/b', 'a/b/c']))).toEqual([
      { status: 'A', path: 'a/b/', files: MAX_DIR_FILES + 1, size: MAX_DIR_FILES + 1 },
    ]);
    // a/bc is not in a/b: a directory holds what follows its name and a slash.
    const many = Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) => add(`a/b/f${i}`));
    expect(statusRows(list([...many, add('a/bc/d', 2)], ['a/b']))).toEqual([
      { status: 'A', path: 'a/b/', files: MAX_DIR_FILES + 1, size: MAX_DIR_FILES + 1 },
      add('a/bc/d', 2),
    ]);
  });

  it('status keeps a line for each file in a folded directory a reader may not look for there', () => {
    const add = (path: string, size = 1) => ({ status: 'A' as const, path, size });
    const list = (changes: ReturnType<typeof add>[], addedDirs: string[]): ChangeList => ({
      changes,
      addedDirs,
      deletedDirs: [],
      changedBytes: 0,
      patchBytes: 0,
      pullBytes: 0,
    });
    const files = Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) => add(`vendor/f${i}`));
    const own = [
      add('vendor/pkg/AGENTS.md', 6), // agent instructions, which a pull writes
      add('vendor/pkg/opencode.json', 5), // agent configuration, which a pull refuses
      add('vendor/pkg/.npmrc', 4), // a dotfile, which ls hides
      add('vendor/.github/workflows/ci.yml', 3), // in a dot directory
    ];
    const dirs = ['vendor', 'vendor/pkg', 'vendor/.github', 'vendor/.github/workflows'];
    expect(statusRows(list([...files, ...own], dirs))).toEqual([
      { status: 'A', path: 'vendor/', files: MAX_DIR_FILES + 1, size: MAX_DIR_FILES + 1 },
      ...own,
    ]);
    // A dot directory status folds is still one line: its own name shows.
    const dots = Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) => add(`.cache/f${i}`));
    expect(statusRows(list(dots, ['.cache']))).toEqual([
      { status: 'A', path: '.cache/', files: MAX_DIR_FILES + 1, size: MAX_DIR_FILES + 1 },
    ]);
  });

  it("status's last line: whether one pull carries the patch, in bytes when it is close", () => {
    const at = (patchBytes: number): ChangeList => ({
      changes: [],
      addedDirs: [],
      deletedDirs: [],
      changedBytes: patchBytes,
      patchBytes,
      pullBytes: 41 + patchBytes, // a SHA-1 tree id and its line break
    });
    const limit = MAX_STDOUT - 41;
    expect(patchSizeText(at(limit))).toMatch(/^the patch is 8\.0 MiB: mocactl sbx pull prints it;/);
    // Over by a byte, it says by how much: 8.0 MiB over 8 MiB would read as a contradiction.
    expect(patchSizeText(at(limit + 1))).toBe(
      `the patch is ${limit + 1} bytes, over the ${limit} bytes one pull carries, so a pull of ` +
        'all of it is refused; a pull can name the paths to take, or to leave out (--exclude)',
    );
    expect(patchSizeText(at(48 << 20))).toBe(
      'the patch is 48.0 MiB, over the 8 MiB one pull carries, so a pull of all of it is ' +
        'refused; a pull can name the paths to take, or to leave out (--exclude)',
    );
    // Not measured: the files are too big to build their patch, or building it failed.
    const unmeasured = (why: 'large' | 'failed'): ChangeList => ({
      changes: [],
      addedDirs: [],
      deletedDirs: [],
      changedBytes: 3 * 2 ** 30,
      unmeasured: why,
    });
    expect(patchSizeText(unmeasured('large'))).toBe(
      'the changed files come to 3.0 GiB, before and after, too much to build their patch here ' +
        'to measure it; a pull can name the paths to take, or to leave out (--exclude)',
    );
    expect(patchSizeText(unmeasured('failed'))).toBe(
      'building the patch to measure it failed in the sandbox; a pull can name the paths to ' +
        'take, or to leave out (--exclude)',
    );
  });

  it('sizeText gives bytes, then binary units to one decimal', () => {
    expect([0, 1023, 1024, 1536, 2 ** 20 - 1, MAX_STDOUT, 3 * 2 ** 30].map(sizeText)).toEqual([
      '0 B',
      '1023 B',
      '1.0 KiB',
      '1.5 KiB',
      '1.0 MiB',
      '8.0 MiB',
      '3.0 GiB',
    ]);
  });

  it('pull PATH takes only the changes there, from the current directory; the rest stays (#1357)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
    writeFileSync(join(ws, 'src/new.py'), 'new\n');
    writeFileSync(join(ws, 'notes.md'), 'changed\n');
    // From src/, as git takes a path there: app.py is src/app.py.
    expect(await h.run(['pull', '--apply', 'app.py'], { cwd: join(h.r, 'src') })).toBe(0);
    expect(h.err()).toBe(
      "applied the sandbox's changes to 1 file (+1 -1):\n" +
        '  M src/app.py  +1 -1\n' +
        'the sandbox has other changes still to pull; mocactl sbx status lists them',
    );
    expect(git(h.r, 'status', '--porcelain', '--', 'src')).toBe(' M src/app.py\n');
    // The baseline moved for src/app.py alone: the rest is still to pull.
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual(['  M notes.md    8 B  +1 -1\n' + '  A src/new.py  4 B  +1\n']);
    // The agent's git: the pulled file is clean, the others are as the agent left them.
    expect(git(ws, 'status', '--porcelain')).toBe(' M notes.md\n?? src/new.py\n');
    // The rest, less notes.md; then notes.md, the last: nothing more to pull.
    expect(await h.run(['pull', '--apply', '.', '--exclude', 'notes.md'])).toBe(0);
    expect(h.err()).toMatch(
      /^applied the sandbox's changes to 1 file \(\+1 -0\):\n {2}A src\/new\.py/,
    );
    expect(h.err()).toContain('other changes still to pull');
    expect(await h.run(['pull', '--apply', 'notes.md'])).toBe(0);
    expect(h.err()).not.toContain('still to pull');
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual([]);
  });

  it('pull refuses a PATH outside the repository or without changes, and pulls nothing', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    const sent = h.ws.get(NEW).sent.length;
    expect(await h.run(['pull', '--apply', '../elsewhere'])).toBe(2);
    expect(h.err()).toBe('sbx: ../elsewhere is outside the repository');
    expect(await h.run(['pull', '--apply', '--exclude', ''])).toBe(2);
    expect(h.err()).toBe('sbx: a PATH is empty');
    expect(await h.run(['status', '--exclude', 'src'])).toBe(2);
    expect(h.err()).toMatch(/^sbx: --exclude only applies to pull\n/);
    // Each checked here, before a command reaches the sandbox.
    expect(h.ws.get(NEW).sent).toHaveLength(sent);
    // A misspelt --exclude would pull what it meant to leave: refused, as is a path with no change.
    expect(await h.run(['pull', '--apply', 'src', '--exclude', 'src/ap.py'])).toBe(1);
    expect(h.err()).toBe(
      'sbx: --exclude src/ap.py: the sandbox has no changes there since the last pull, so ' +
        'nothing was pulled; mocactl sbx status lists the changes',
    );
    expect(await h.run(['pull', '--apply', 'bin'])).toBe(1);
    expect(h.err()).toMatch(/^sbx: bin: the sandbox has no changes there since the last pull/);
    // Every change left out: not "nothing to pull", which would say the sandbox has none.
    expect(await h.run(['pull', '--apply', '--exclude', 'src'])).toBe(0);
    expect(h.err()).toBe(
      "the paths given take none of the sandbox's changes, so nothing was pulled; mocactl sbx " +
        'status lists them',
    );
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    expect(await h.run(['status'])).toBe(0);
    expect(h.io.outs).toEqual(['  M src/app.py  9 B  +1 -1\n']);
  });

  it('a refused pull of some paths repeats them in each command it suggests (#1357)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
    writeFileSync(join(ws, 'todo.txt'), 'new\n');
    mkdirSync(join(ws, 'src/my scratch'));
    writeFileSync(join(ws, 'src/my scratch/x.txt'), 'x\n');
    writeFileSync(join(h.r, 'src/app.py'), 'print("local")\n');
    // Without them, the retry would take the scratch directory and todo.txt too.
    const args = ['src', '--exclude', 'src/my scratch'];
    expect(await h.run(['pull', '--apply', ...args])).toBe(1);
    expect(h.err()).toContain(
      "then run mocactl sbx pull --apply src --exclude 'src/my scratch' again (git said:",
    );
    // Committed, the edit conflicts. push --force would discard todo.txt and the scratch
    // directory, not yet pulled, so it waits for them.
    git(h.r, 'commit', '-qam', 'local');
    expect(await h.run(['pull', '--apply', ...args])).toBe(1);
    expect(h.err()).toBe(
      'sbx: the patch conflicts with local commits in src/app.py; nothing was applied. Save it ' +
        "with mocactl sbx pull -o FILE src --exclude 'src/my scratch' and merge it by hand " +
        '(git apply --3way FILE), then make the sandbox match with mocactl sbx push --force, ' +
        "once you have taken the sandbox's other changes: it discards what was not pulled",
    );
    // A pull of all of it leaves nothing for push --force to discard.
    expect(await h.run(['pull', '--apply'])).toBe(1);
    expect(h.err()).toMatch(
      /Save it with mocactl sbx pull -o FILE and merge .*with mocactl sbx push --force$/,
    );
  });

  it.skipIf(process.getuid?.() === 0)(
    'when the baseline cannot advance after a pull of some paths, push --force waits for the rest',
    async () => {
      for (const [args, hint] of [
        [
          ['src'],
          '(the sandbox has other changes, not pulled: take them before making it match this ' +
            'tree with mocactl sbx push --force, which discards them): ',
        ],
        [[], '(mocactl sbx push --force makes the sandbox match this tree): '],
      ] as const) {
        const h = harness();
        expect(await h.run(['up'])).toBe(0);
        const ws = h.ws.get(NEW).ws;
        writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
        writeFileSync(join(ws, 'notes.md'), 'changed\n');
        // The baseline's ref cannot be rewritten: its directory takes no lock file.
        const refs = join(ws, '.git/refs/sbx');
        chmodSync(refs, 0o500);
        try {
          expect(await h.run(['pull', '--apply', ...args])).toBe(1);
        } finally {
          chmodSync(refs, 0o755);
        }
        expect(h.err()).toContain(
          "sbx: applied the sandbox's changes here, but advancing its baseline failed, so the " +
            `next pull shows them again ${hint}`,
        );
        expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(2)\n');
      }
    },
  );

  it("pull --sandbox outside a repository takes PATHs from the workspace's root", async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const ws = h.ws.get(NEW).ws;
    writeFileSync(join(ws, 'src/app.py'), 'print(2)\n');
    writeFileSync(join(ws, 'notes.md'), 'changed\n');
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-norepo-')));
    try {
      expect(await h.run(['pull', '--sandbox', NEW, 'src/'], { cwd: plain })).toBe(0);
      const patch = Buffer.concat(h.io.outB).toString();
      expect(patch).toContain('diff --git a/src/app.py b/src/app.py');
      expect(patch).not.toContain('notes.md');
      expect(await h.run(['pull', '--sandbox', NEW, '/etc'], { cwd: plain })).toBe(2);
      expect(h.err()).toBe("sbx: /etc is outside the sandbox's workspace");
      expect(await h.run(['pull', '--sandbox', NEW, 'src/../..'], { cwd: plain })).toBe(2);
      expect(h.err()).toBe("sbx: src/../.. is outside the sandbox's workspace");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('pullSelection takes each PATH from the current directory, or the workspace root outside one', () => {
    const r = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-sel-')));
    try {
      mkdirSync(join(r, 'src'));
      expect(pullSelection(r, join(r, 'src'), ['a.py', '.', '../x/', `${r}/y`], ['../z'])).toEqual({
        paths: ['src/a.py', 'src', 'x', 'y'],
        exclude: ['z'],
      });
      expect(pullSelection(r, r, ['.', './'], [])).toEqual({ paths: ['.', '.'], exclude: [] });
      // Run from a link to the repository: git gives the root as its real path.
      symlinkSync(r, `${r}-link`);
      expect(pullSelection(r, `${r}-link/src`, ['a.py'], [])).toEqual({
        paths: ['src/a.py'],
        exclude: [],
      });
      // An absolute path through that link, as macOS's /tmp is /private/tmp: git takes it.
      expect(pullSelection(r, r, [`${r}-link/src/a.py`, `${r}-link`], [`${r}-link/src/`])).toEqual({
        paths: ['src/a.py', '.'],
        exclude: ['src'],
      });
      expect(pullSelection(r, r, [`${r}-link/..`], [])).toBe(
        `${r}-link/.. is outside the repository`,
      );
      // A link inside the repository is a path of its own, as git takes it, not where it points.
      symlinkSync(join(r, 'src'), join(r, 'alias'));
      expect(pullSelection(r, r, [`${r}/alias/a.py`, 'alias'], [])).toEqual({
        paths: ['alias/a.py', 'alias'],
        exclude: [],
      });
      expect(pullSelection(r, r, ['/elsewhere'], [])).toBe('/elsewhere is outside the repository');
      expect(pullSelection(undefined, r, ['./a//b/', '.'], ['c/../d'])).toEqual({
        paths: ['a/b', '.'],
        exclude: ['d'],
      });
    } finally {
      rmSync(r, { recursive: true, force: true });
      rmSync(`${r}-link`, { force: true });
    }
  });

  it("pathFromRoot gives a Windows path in the sandbox's form, and refuses one that leaves", () => {
    const w = win32;
    expect(pathFromRoot('C:\\repo', 'C:\\repo\\src', 'app.py', w)).toBe('src/app.py');
    expect(pathFromRoot('C:\\repo', 'C:\\repo\\src', '..\\docs\\', w)).toBe('docs');
    expect(pathFromRoot('C:\\repo', 'C:\\repo\\src', '.', w)).toBe('src');
    expect(pathFromRoot('C:\\repo', 'C:\\repo', 'C:\\repo\\a\\b', w)).toBe('a/b');
    expect(pathFromRoot('C:\\repo', 'C:\\repo', '.', w)).toBe('.');
    expect(pathFromRoot('C:\\repo', 'C:\\repo\\src', '..\\..\\x', w)).toBeUndefined();
    // Another drive: relative() can only give its absolute path.
    expect(pathFromRoot('C:\\repo', 'C:\\repo', 'D:\\repo\\a', w)).toBeUndefined();
    // Outside a repository, from the workspace's root, in either separator.
    expect(pathFromRoot(undefined, undefined, 'src\\app.py', w)).toBe('src/app.py');
    expect(pathFromRoot(undefined, undefined, 'src\\..\\..\\x', w)).toBeUndefined();
    expect(pathFromRoot(undefined, undefined, 'C:\\x', w)).toBeUndefined();
    expect(pathFromRoot(undefined, undefined, '\\x', w)).toBeUndefined();
    // Elsewhere, \ is part of a name, as git takes it.
    expect(pathFromRoot(undefined, undefined, 'a\\b', posix)).toBe('a\\b');
    expect(pathFromRoot('/repo', '/repo', 'a\\b', posix)).toBe('a\\b');
  });

  it('pull -o FILE writes the patch there; pull --sandbox works outside a repository', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    expect(await h.run(['pull', '-o', 'out.patch'], { cwd: join(h.r, 'src') })).toBe(0);
    expect(readFileSync(join(h.r, 'src/out.patch'), 'utf8')).toContain('+print(2)');
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-norepo-')));
    try {
      expect(await h.run(['pull', '--sandbox', NEW], { cwd: plain })).toBe(0);
      expect(Buffer.concat(h.io.outB).toString()).toContain('+print(2)');
      expect(await h.run(['pull', '--apply', '--sandbox', NEW], { cwd: plain })).toBe(2);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('pull --apply over an uncommitted local edit is refused, and the baseline is not advanced', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const { exec } = h.ws.get(NEW);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    writeFileSync(join(h.r, 'src/app.py'), 'print("local")\n');
    expect(await h.run(['pull', '--apply'])).toBe(1);
    expect(h.err()).toMatch(
      /local changes not yet committed \(src\/app\.py\).*; nothing was changed/,
    );
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print("local")\n');
    expect(await hasUnpulled(exec)).toBe(true);
  });

  it('refuses a patch over the 8 MiB output cap, applying nothing', async () => {
    const h = harness({ ws: { capBytes: 300 } });
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'x'.repeat(2000));
    expect(await h.run(['pull', '--apply'])).toBe(1);
    expect(h.err()).toMatch(/over 8 MiB as a patch, .*so nothing was pulled/);
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(1)\n');
    expect(await h.run(['pull'])).toBe(1);
    expect(h.io.outB).toEqual([]);
  });

  it('push and pull use the bound sandbox and its control plane, from any subdirectory', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    // No MOCACTL_SBX_URL: the binding's URL is used (R5j), and the root is found from src/.
    expect(await h.run(['pull', '--apply'], { cwd: join(h.r, 'src'), env: { HOME: h.home } })).toBe(
      0,
    );
    expect(readFileSync(join(h.r, 'src/app.py'), 'utf8')).toBe('print(2)\n');
  });

  it('up and push from a subdirectory say the whole work tree is what gets pushed, not just that directory (#611)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).not.toContain('the whole work tree'); // from the root there is nothing to say
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    expect(await h.run(['pull', '--apply'], { cwd: join(h.r, 'src') })).toBe(0);
    expect(await h.run(['push'], { cwd: join(h.r, 'src') })).toBe(0);
    // The count is pinned by the 'pushed 12 files' assertion above; here only the scope is the
    // subject, so the line is matched on the part that does not depend on it.
    expect(h.err()).toMatch(
      /the whole work tree at .* is what gets pushed, not just the current directory/,
    );
    expect(await h.run(['up'], { cwd: join(h.r, 'src') })).toBe(0);
    expect(h.err()).toMatch(
      /the whole work tree at .* is what gets pushed, not just the current directory/,
    );
  });

  it('a terminated sandbox is the control plane answer (exit 1), never a sandbox failure', async () => {
    const h = harness({ boxes: [sandbox({ id: SBX, state: 'terminated', reason: 'deleted' })] });
    expect(await h.run(['push', '--sandbox', SBX])).toBe(1);
    expect(h.err()).toMatch(/sandbox expired/);
  });
});

describe('mocactl sbx up and rm: the agent configuration (SBX0 §6.3, plan Review Focus 3)', () => {
  // In the order `up` reports them. Bob gets both filenames: which one it reads depends on its
  // version (#676).
  const CFG = [
    '.mcp.json',
    '.claude/settings.json',
    'opencode.json',
    '.bob/settings.json',
    '.bob/mcp.json',
    '.pi/mcp.json',
    '.pi/settings.json',
    'CLAUDE.md',
    'AGENTS.md',
  ];

  it('up configures Claude Code, OpenCode, IBM Bob and Pi after the push, and says so once', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).toContain(
      `configured Claude Code, OpenCode, IBM Bob and Pi: ${CFG.join(', ')}`,
    );
    expect(checkAgentConfig(h.r)).toEqual([]);
    // Pushed before it was written: the sandbox's tree is the developer's, not sbx's config.
    expect(existsSync(join(h.ws.get(NEW).ws, '.mcp.json'))).toBe(false);
    expect(h.io.outs.join('')).toBe(`${NEW}\n`);
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).not.toContain('configured Claude Code');
  });

  // ADR-0049 (#683): the push has no rule of its own for these files. Once `up` has written them,
  // the next push carries each one exactly when git would list it -- tracked, or untracked and not
  // ignored -- and `.sbx/` never. Either test fails if that flips, in either direction.
  const inSandbox = (h: ReturnType<typeof harness>) =>
    [...CFG, '.sbx/sandbox.json', '.sbx/agent-config.json'].filter((f) =>
      existsSync(join(h.ws.get(NEW).ws, f)),
    );

  it('the next push carries the agent configuration a repository does not ignore, never .sbx/ (ADR-0049)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    expect(inSandbox(h)).toEqual([]); // written after the first push
    expect(await h.run(['up'])).toBe(0);
    expect(inSandbox(h)).toEqual(CFG);
  }, 30_000);

  it("the next push leaves out what the repository's .gitignore ignores, unless it is tracked (ADR-0049)", async () => {
    const h = harness();
    // This repository's own lines (#677): CLAUDE.md and .claude/settings.json are not among them.
    writeFileSync(
      join(h.r, '.gitignore'),
      'build/\n/.bob/\n/.mcp.json\n/opencode.json\n/opencode.jsonc\n/AGENTS.md\n/.pi/\n/.sbx/\n',
    );
    git(h.r, 'commit', '-qam', 'ignore the agent wiring');
    expect(await h.run(['up'])).toBe(0);
    expect(await h.run(['up'])).toBe(0);
    expect(inSandbox(h)).toEqual(['.claude/settings.json', 'CLAUDE.md']);
    // A tracked file is pushed even where the ignore rules match it: a committed AGENTS.md arrives.
    git(h.r, 'add', '-f', 'AGENTS.md');
    expect(await h.run(['push'])).toBe(0);
    expect(inSandbox(h)).toEqual(['.claude/settings.json', 'CLAUDE.md', 'AGENTS.md']);
  }, 30_000);

  // #1266: current Claude Code asks only the folder-trust question, whose highlighted default
  // exits; the server prompt this warning used to describe no longer appears. `up`'s output is
  // the only place the remaining question is said in time.
  it('warns that the first claude asks about folder trust, and where a headless run works', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const err = h.err();
    expect(err).toContain('whether you trust the folder');
    expect(err).toContain('the highlighted default exits');
    expect(err).toContain(`start claude in ${h.r}`);
    expect(err).toContain('not a subdirectory');
    // The stale MCP-server question is gone: Claude Code 2.1.311 does not ask it once the folder
    // is trusted and enabledMcpjsonServers lists the server.
    expect(err).not.toContain('Use this MCP server');
    // The launcher is named where the user is looking, and the flag-scoped allow is what makes a
    // headless run work in a folder that was never trusted (#1266).
    expect(err).toContain('mocactl sbx claude');
    expect(err).toContain('headless');
    expect(err).toContain('trusted or not');
    // Said with the configuration it refers to: nothing written, nothing to warn about.
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).not.toContain('whether you trust the folder');
  });

  it('says nothing about the trust question with --no-agent-config, which wires up no server', async () => {
    const h = harness();
    expect(await h.run(['up', '--no-agent-config'])).toBe(0);
    expect(h.err()).not.toContain('whether you trust the folder');
  });

  it("keeps the developer's files: other servers, allow entries, CLAUDE.md byte for byte", async () => {
    const h = harness();
    const mcp =
      '{\n  "mcpServers": {\n    "github": { "type": "http", "url": "https://x.example.invalid" }\n  }\n}\n';
    writeFileSync(join(h.r, '.mcp.json'), mcp);
    mkdirSync(join(h.r, '.claude'));
    writeFileSync(
      join(h.r, '.claude/settings.json'),
      JSON.stringify({ permissions: { allow: ['mcp__github__*', 'mcp__x(git status)'] } }),
    );
    const mine = '# Mine\n\nHand-written.\n';
    writeFileSync(join(h.r, 'CLAUDE.md'), mine);
    expect(await h.run(['up'])).toBe(0);
    const m = readFileSync(join(h.r, '.mcp.json'), 'utf8');
    expect(
      m.startsWith(
        '{\n  "mcpServers": {\n    "github": { "type": "http", "url": "https://x.example.invalid" },',
      ),
    ).toBe(true);
    const s = JSON.parse(readFileSync(join(h.r, '.claude/settings.json'), 'utf8'));
    expect(s.permissions.allow).toEqual([
      'mcp__github__*',
      'mcp__x(git status)',
      'mcp__sandbox__*',
    ]);
    expect(
      readFileSync(join(h.r, 'CLAUDE.md'), 'utf8').startsWith(mine + '\n<!-- sbx:begin -->'),
    ).toBe(true);
    expect(await h.run(['rm'])).toBe(0);
    expect(readFileSync(join(h.r, '.mcp.json'), 'utf8')).toBe(mcp);
    expect(readFileSync(join(h.r, 'CLAUDE.md'), 'utf8')).toBe(mine);
  });

  it.each([
    [
      '.mcp.json',
      { mcpServers: { sandbox: { command: 'elsewhere' } } },
      '.mcp.json: mcpServers.sandbox',
    ],
    [
      '.claude/settings.json',
      { permissions: { allow: ['Bash'] } },
      '.claude/settings.json: permissions.allow',
    ],
    ['opencode.json', { tools: { bash: true } }, 'opencode.json: tools.bash'],
  ])(
    'a conflict in %s stops up before anything is created, bound or pushed',
    async (file, body, named) => {
      const h = harness();
      mkdirSync(join(h.r, '.claude'), { recursive: true });
      writeFileSync(join(h.r, file), JSON.stringify(body));
      // --no-move-allow keeps an allow rule for a local tool a conflict, as before #1231.
      expect(await h.run(['up', '--no-move-allow'])).toBe(1);
      expect(h.err()).toContain(`sbx: ${named}`);
      expect(h.cp.calls).toEqual([]);
      expect(h.ws.counts().opened).toBe(0);
      expect(existsSync(join(h.r, '.sbx'))).toBe(false);
      expect(JSON.parse(readFileSync(join(h.r, file), 'utf8'))).toEqual(body);
      for (const f of CFG.filter((f) => f !== file))
        expect(existsSync(join(h.r, f)), f).toBe(false);
      // --no-agent-config: up goes ahead, and leaves the files alone.
      expect(await h.run(['up', '--no-agent-config'])).toBe(0);
      expect(JSON.parse(readFileSync(join(h.r, file), 'utf8'))).toEqual(body);
      for (const f of CFG.filter((f) => f !== file))
        expect(existsSync(join(h.r, f)), f).toBe(false);
    },
  );

  it('a file that is not valid JSON stops up, named, and is never rewritten', async () => {
    const h = harness();
    writeFileSync(join(h.r, '.mcp.json'), '{ "mcpServers": ');
    expect(await h.run(['up'])).toBe(1);
    expect(h.err()).toMatch(/sbx: \.mcp\.json is not valid JSON/);
    expect(readFileSync(join(h.r, '.mcp.json'), 'utf8')).toBe('{ "mcpServers": ');
    expect(h.cp.calls).toEqual([]);
  });

  it('rm of the bound sandbox removes what up added and .sbx/, saying what it removed', async () => {
    const h = harness();
    writeFileSync(join(h.r, 'AGENTS.md'), '# Agents\n');
    const status = git(h.r, 'status', '--porcelain', '--ignored');
    expect(await h.run(['up'])).toBe(0);
    expect(await h.run(['rm'], { cwd: join(h.r, 'src') })).toBe(0);
    expect(h.cp.calls.some((c) => c.method === 'DELETE' && c.path === `/v1/sandboxes/${NEW}`)).toBe(
      true,
    );
    for (const f of [...CFG.filter((f) => f !== 'AGENTS.md'), '.claude', '.sbx']) {
      expect(existsSync(join(h.r, f)), f).toBe(false);
    }
    expect(readFileSync(join(h.r, 'AGENTS.md'), 'utf8')).toBe('# Agents\n');
    expect(h.err()).toMatch(/removed the agent configuration sbx up added: .*AGENTS\.md/);
    expect(h.err()).toContain('removed .sbx/');
    expect(git(h.r, 'status', '--porcelain', '--ignored')).toBe(status);
  });

  const deletes = (h: ReturnType<typeof harness>) =>
    h.cp.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);

  it('rm refuses while the sandbox has changes not yet pulled, deleting nothing (final review I3)', async () => {
    const h = harness({ boxes: [sandbox({ id: OTHER })] });
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print("agent")\n');
    expect(await h.run(['rm'])).toBe(1);
    expect(h.err()).toContain(
      `sbx: the sandbox has changes not yet pulled, so ${NEW} was not deleted`,
    );
    expect(h.err()).toContain('mocactl sbx pull --apply');
    expect(h.err()).toContain('mocactl sbx rm --force');
    expect(deletes(h)).toEqual([]);
    expect(existsSync(join(h.r, '.sbx/sandbox.json'))).toBe(true);
    expect(checkAgentConfig(h.r)).toEqual([]); // the configuration stays too
    // An explicit id is checked the same way: files with no baseline are work too.
    writeFileSync(join(h.ws.get(OTHER).ws, 'agent-work.txt'), 'x\n');
    expect(await h.run(['rm', OTHER])).toBe(1);
    expect(h.err()).toContain(`so ${OTHER} was not deleted`);
    expect(deletes(h)).toEqual([]);
  });

  it('rm deletes a sandbox with nothing to pull, after checking (final review I3)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print(2)\n');
    expect(await h.run(['pull', '--apply'])).toBe(0);
    const opened = h.ws.counts().opened;
    const before = h.ws.calls();
    expect(await h.run(['rm'])).toBe(0);
    // It looked (one connection, its Execs), then released the workspace (#338) on another.
    expect(h.ws.counts().opened).toBe(opened + 2);
    expect(h.ws.calls().execs).toBeGreaterThan(before.execs);
    expect(h.ws.calls().released).toBe(before.released + 1);
    expect(deletes(h)).toEqual([`/v1/sandboxes/${NEW}`]);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('rm --force deletes without the check, unpulled work and all (final review I3)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.ws.get(NEW).ws, 'src/app.py'), 'print("agent")\n');
    const opened = h.ws.counts().opened;
    const before = h.ws.calls();
    expect(await h.run(['rm', '--force'])).toBe(0);
    // No Exec at all: the one connection is the release's (#338).
    expect(h.ws.counts().opened).toBe(opened + 1);
    expect(h.ws.calls()).toEqual({ execs: before.execs, released: before.released + 1 });
    expect(deletes(h)).toEqual([`/v1/sandboxes/${NEW}`]);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
    expect(await h.run(['rm', '--force', '--keep-config', OTHER])).toBe(1); // still a real 404
  });

  it('rm refuses without --force when the check cannot run, saying why (final review I3)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    // The Exec path is down: the template's worker is not attached.
    const down = () => ({
      exec: async () => {
        throw new ExecMachineryError(
          'sandbox failure: UNKNOWN: no live worker for sandbox sbx_node22',
        );
      },
      close: () => {},
      ...NO_LEASE,
    });
    const run = (argv: string[]) =>
      sbxMain(argv, h.env, h.io, {
        home: h.home,
        fetchImpl: h.cp.fetchImpl,
        cwd: h.r,
        execFactory: down,
      });
    expect(await run(['rm'])).toBe(1);
    expect(h.err()).toContain(`sbx: cannot check ${NEW} for changes not yet pulled`);
    expect(h.err()).toContain('no live worker for sandbox sbx_node22');
    expect(h.err()).toContain('nothing was deleted');
    expect(h.err()).toContain('mocactl sbx rm --force');
    expect(deletes(h)).toEqual([]);
    expect(existsSync(join(h.r, '.sbx/sandbox.json'))).toBe(true);
    expect(await run(['rm', '--force'])).toBe(0);
    expect(deletes(h)).toEqual([`/v1/sandboxes/${NEW}`]);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('rm of an expired sandbox needs no --force: no command can reach its files any more', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    h.cp.boxes.set(NEW, sandbox({ id: NEW, state: 'terminated', reason: 'expired' }));
    h.io.errs.length = 0;
    expect(await h.run(['rm'])).toBe(0);
    expect(h.err()).not.toContain('cannot check');
    expect(deletes(h)).toEqual([`/v1/sandboxes/${NEW}`]);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('rm of a sandbox already deleted needs no --force: there is nothing left to lose', async () => {
    const h = harness({ boxes: [sandbox({ id: OTHER, state: 'terminated', reason: 'deleted' })] });
    expect(await h.run(['rm', OTHER])).toBe(0);
    expect(h.err()).toContain(`deleted ${OTHER}`);
  });

  it('rm keeps the login and unreachable exits when the check cannot reach the control plane', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const r = await sbxMain(['rm'], h.env, h.io, {
      home: h.home,
      fetchImpl: down,
      cwd: h.r,
      execFactory: h.ws.factory,
    });
    expect(r).toBe(4);
    expect(existsSync(join(h.r, '.sbx/sandbox.json'))).toBe(true);
  });

  it('says in its usage that rm refuses while changes are not yet pulled, and takes --force', () => {
    const u = SBX_USAGE.replace(/\s+/g, ' ');
    expect(u).toContain('mocactl sbx rm [SANDBOX] [--keep-config] [--force] [--json]');
    expect(u).toContain('refused while the sandbox has changes not yet pulled, unless --force');
  });

  it('rm of a bound sandbox the control plane has purged still takes the config back (review I3)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    h.cp.boxes.delete(NEW); // past retention: the record is gone, so DELETE answers 404
    // Purged: nothing can reach its workspace, so no check and no --force (final re-review).
    expect(await h.run(['rm'])).toBe(0);
    expect(h.err()).not.toContain('cannot check');
    expect(h.err()).toContain(`${NEW} is already gone`);
    for (const f of [...CFG, '.claude', '.sbx']) expect(existsSync(join(h.r, f)), f).toBe(false);
    // Not the bound sandbox: a 404 is still the failure it was.
    expect(await h.run(['rm', OTHER])).toBe(1);
    expect(h.err()).toMatch(/no such sandbox/);
  });

  it('rm NAME of a bound sandbox that expired dismisses it and takes the config back', async () => {
    const h = harness();
    expect(await h.run(['up', '--name', 'typo'])).toBe(0);
    const box = h.cp.boxes.get(NEW)!;
    h.cp.boxes.set(NEW, { ...box, state: 'terminated', reason: 'expired', dismissedAt: null });
    expect(await h.run(['rm', 'typo'])).toBe(0);
    expect(h.err()).toContain(`'typo' is ${NEW} (expired)`);
    expect(h.err()).toContain(`${NEW} had already expired; removed it from mocactl sbx list`);
    expect(h.cp.boxes.get(NEW)?.dismissedAt).toBe(1_800_000_500);
    for (const f of [...CFG, '.claude', '.sbx']) expect(existsSync(join(h.r, f)), f).toBe(false);
  });

  it("rm's already-gone applies only on the binding's own control plane (review round 2)", async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const elsewhere = 'https://other-sbx.example.invalid';
    saveAuth(sbxPaths(h.paths), { ...LOGIN, controlPlaneUrl: elsewhere });
    // Every control plane now answers sandbox_not_found for it (the fake ignores the host): on
    // another one, that is a failure, and nothing is removed.
    h.cp.boxes.delete(NEW);
    for (const env of [
      { HOME: h.home, MOCACTL_SBX_URL: elsewhere },
      { HOME: h.home, MOCACTL_SBX_URL: `${elsewhere}/` },
    ]) {
      expect(await h.run(['rm'], { env })).toBe(1);
      expect(h.err()).not.toMatch(/already gone/);
      expect(h.err()).toMatch(/no such sandbox/);
      expect(existsSync(join(h.r, '.sbx/sandbox.json'))).toBe(true);
      expect(checkAgentConfig(h.r)).toEqual([]);
    }
    // The binding's own, spelled with a trailing slash: the same control plane.
    saveAuth(sbxPaths(h.paths), LOGIN);
    expect(
      await h.run(['rm', '--force'], { env: { HOME: h.home, MOCACTL_SBX_URL: `${URL_}/` } }),
    ).toBe(0);
    expect(h.err()).toContain('already gone');
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('rm keeps .sbx/ when the record is unreadable, and says so', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.r, '.sbx/agent-config.json'), '{ broken');
    expect(await h.run(['rm'])).toBe(0);
    expect(h.err()).toMatch(/sbx: \.sbx\/agent-config\.json .*kept/);
    expect(h.err()).toMatch(/kept \.sbx\//);
    expect(existsSync(join(h.r, '.sbx/agent-config.json'))).toBe(true);
    expect(existsSync(join(h.r, '.mcp.json'))).toBe(true);
  });

  const LOCAL = '.claude/settings.local.json';
  const hookCmd = (e: string) => `mocactl sbx hook ${e} --agent claude-code || true`;
  const entry = (e: string) => ({ hooks: [{ type: 'command', command: hookCmd(e) }] });
  /** No global ignore: Claude Code's own install may add settings.local.json to one. */
  const noGlobalIgnore = () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmp('sbx-gitconfig-'), 'none'));
    vi.stubEnv('XDG_CONFIG_HOME', tmp('sbx-xdg-'));
    onTestFinished(() => void vi.unstubAllEnvs());
  };
  const withLocal = (h: ReturnType<typeof harness>, v: unknown) => {
    mkdirSync(join(h.r, '.claude'), { recursive: true });
    const text = JSON.stringify(v, null, 2) + '\n';
    writeFileSync(join(h.r, LOCAL), text);
    return text;
  };
  const local = (h: ReturnType<typeof harness>) => readFileSync(join(h.r, LOCAL), 'utf8');

  it("up --lease-hints opts in and installs the version's hooks, kept by a plain up; rm takes back only them", async () => {
    noGlobalIgnore();
    const h = harness();
    const mine = { hooks: [{ type: 'command', command: 'say done' }] };
    const own = withLocal(h, { hooks: { Stop: [mine] }, permissions: { allow: [] } });
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(binding(h.r)).toMatchObject({ leaseHints: true });
    const installed = local(h);
    // Claude Code 2.1.304 (CLAUDE_CURRENT): StopFailure, but no Interrupt yet.
    expect(JSON.parse(installed)).toEqual({
      hooks: {
        Stop: [mine, entry('Stop')],
        UserPromptSubmit: [entry('UserPromptSubmit')],
        StopFailure: [entry('StopFailure')],
        Notification: [
          { matcher: 'permission_prompt|elicitation_dialog', ...entry('Notification') },
        ],
      },
      permissions: { allow: [] },
    });
    // Idempotent, and a plain up keeps the opt-in and the hooks.
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(await h.run(['up'])).toBe(0);
    expect(local(h)).toBe(installed);
    expect(binding(h.r)).toMatchObject({ leaseHints: true });
    // Kept out of git by info/exclude, once, for good; the tracked .gitignore is untouched.
    const exclude = () => readFileSync(join(h.r, '.git/info/exclude'), 'utf8').split('\n');
    expect(exclude().filter((l) => l === `/${LOCAL}`)).toHaveLength(1);
    expect(readFileSync(join(h.r, '.gitignore'), 'utf8')).toBe('build/\n');
    expect(await h.run(['rm'])).toBe(0);
    expect(local(h)).toBe(own);
    expect(exclude()).toContain(`/${LOCAL}`);
  });

  it('up --lease-hints creates settings.local.json when there is none, and rm deletes it', async () => {
    const h = harness();
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(existsSync(join(h.r, LOCAL))).toBe(true);
    expect(await h.run(['rm'])).toBe(0);
    expect(existsSync(join(h.r, LOCAL))).toBe(false);
  });

  it('up --lease-hints adds no exclude line for a settings.local.json git already ignores', async () => {
    noGlobalIgnore();
    const h = harness();
    const f = join(h.r, '.git/info/exclude');
    // `.sbx/` too, so the binding adds no line of its own.
    writeFileSync(f, readFileSync(f, 'utf8') + '.claude/\n.sbx/\n');
    const before = readFileSync(f, 'utf8');
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(readFileSync(f, 'utf8')).toBe(before);
  });

  it("up --lease-hints replaces an earlier version's hook, not adding a second", async () => {
    const h = harness();
    withLocal(h, {
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: 'mocactl sbx hook Stop --agent claude-code' }] },
        ],
      },
    });
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(JSON.parse(local(h)).hooks.Stop).toEqual([entry('Stop')]);
    // After a downgrade (2.1.348 to CLAUDE_CURRENT's 2.1.304), the Interrupt hook goes too.
    const down = harness();
    writeAgentConfig(down.r, { leaseHints: true, claudeVersion: '2.1.348 (Claude Code)' });
    expect(JSON.parse(local(down)).hooks).toHaveProperty('Interrupt');
    expect(await down.run(['up', '--lease-hints'])).toBe(0);
    expect(Object.keys(JSON.parse(local(down)).hooks)).toEqual([
      'UserPromptSubmit',
      'Stop',
      'StopFailure',
      'Notification',
    ]);
    // A version not read is no downgrade: the hooks an earlier run installed stay.
    const unread = harness();
    writeAgentConfig(unread.r, { leaseHints: true, claudeVersion: '2.1.348 (Claude Code)' });
    const all = local(unread);
    writeAgentConfig(unread.r, { leaseHints: true });
    writeAgentConfig(unread.r, { leaseHints: true, claudeVersion: 'not a version' });
    expect(local(unread)).toBe(all);
  });

  it('up --lease-hints and --no-lease-hints keep a hook of yours that shares our entry', async () => {
    const h = harness();
    const yours = { type: 'command', command: 'say done' };
    withLocal(h, { hooks: { Stop: [{ hooks: [yours, entry('Stop').hooks[0]] }] } });
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(JSON.parse(local(h)).hooks.Stop).toEqual([{ hooks: [yours] }, entry('Stop')]);
    expect(await h.run(['up', '--no-lease-hints'])).toBe(0);
    expect(JSON.parse(local(h)).hooks.Stop).toEqual([{ hooks: [yours] }]);
  });

  it('up --no-lease-hints takes back the hooks and the opt-in, and leaves the rest', async () => {
    const h = harness();
    const mine = { hooks: [{ type: 'command', command: 'say done' }] };
    const own = withLocal(h, { hooks: { Stop: [mine] } });
    expect(await h.run(['up', '--lease-hints'])).toBe(0);
    expect(await h.run(['up', '--no-lease-hints'])).toBe(0);
    expect(local(h)).toBe(own);
    expect(binding(h.r)).not.toHaveProperty('leaseHints');
    expect(checkAgentConfig(h.r)).toEqual([]);
    // A file up created goes, and rm then has nothing of it to take back.
    const fresh = harness();
    expect(await fresh.run(['up', '--lease-hints'])).toBe(0);
    expect(await fresh.run(['up', '--no-lease-hints'])).toBe(0);
    expect(existsSync(join(fresh.r, LOCAL))).toBe(false);
    expect(fresh.err()).toContain(`removed ${LOCAL}`);
    expect(fresh.err()).not.toMatch(/configured .*settings\.local\.json/);
    // A `{}` the developer writes there afterwards is theirs: rm leaves it.
    withLocal(fresh, {});
    expect(await fresh.run(['up', '--lease-hints'])).toBe(0);
    expect(await fresh.run(['rm'])).toBe(0);
    expect(local(fresh)).toBe('{}\n');
    // Also when the developer took the hooks out by hand first: deleted, not just reported.
    const byHand = harness();
    expect(await byHand.run(['up', '--lease-hints'])).toBe(0);
    writeFileSync(join(byHand.r, LOCAL), '{}\n');
    expect(await byHand.run(['up', '--no-lease-hints'])).toBe(0);
    expect(existsSync(join(byHand.r, LOCAL))).toBe(false);
    withLocal(byHand, {});
    expect(await byHand.run(['rm'])).toBe(0);
    expect(local(byHand)).toBe('{}\n');
    // An empty one the developer wrote stays.
    const empty = harness();
    withLocal(empty, {});
    expect(await empty.run(['up', '--lease-hints'])).toBe(0);
    expect(await empty.run(['up', '--no-lease-hints'])).toBe(0);
    expect(local(empty)).toBe('{}\n');
  });

  it('up --lease-hints refuses, installing nothing: a tracked settings.local.json, a hooks.Stop not a list', async () => {
    const h = harness();
    withLocal(h, { hooks: { Stop: {} } });
    expect(await h.run(['up', '--lease-hints'])).toBe(1);
    expect(h.err()).toContain(`${LOCAL}: hooks.Stop is there but not a list`);
    withLocal(h, {});
    git(h.r, 'add', '-f', LOCAL);
    expect(await h.run(['up', '--lease-hints'])).toBe(1);
    expect(h.err()).toContain(`${LOCAL} is tracked in git, so the lease hooks would be committed`);
    expect(local(h)).toBe('{}\n');
    expect(h.cp.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sandboxes')).toEqual([]);
  });

  it('rm --keep-config, or of another sandbox, leaves the configuration and the binding', async () => {
    const h = harness({ boxes: [sandbox({ id: OTHER })] });
    expect(await h.run(['up'])).toBe(0);
    expect(await h.run(['rm', OTHER])).toBe(0);
    expect(existsSync(join(h.r, '.sbx/sandbox.json'))).toBe(true);
    expect(existsSync(join(h.r, '.mcp.json'))).toBe(true);
    expect(await h.run(['rm', '--keep-config'])).toBe(0);
    expect(existsSync(join(h.r, '.sbx/sandbox.json'))).toBe(true);
    expect(checkAgentConfig(h.r)).toEqual([]);
    expect(h.err()).not.toMatch(/removed/);
    expect(await h.run(['up', '--keep-config'])).toBe(2);
  });

  it('rm takes back a JSONC opencode.json with trailing comments byte for byte (review I1)', async () => {
    const h = harness();
    const oc =
      '{\n  "$schema": "https://opencode.ai/config.json",\n  "model": "anthropic/x" // my model\n}\n';
    writeFileSync(join(h.r, 'opencode.json'), oc);
    expect(await h.run(['up'])).toBe(0);
    expect(await h.run(['rm'])).toBe(0);
    expect(readFileSync(join(h.r, 'opencode.json'), 'utf8')).toBe(oc);
    // Again (--force: a deleted sandbox cannot be checked): nothing left to take back, no crash.
    expect(await h.run(['rm', '--force', NEW])).toBe(0);
  });

  it('rm keeps a file up created once the developer has commented in it, and says so (review round 4)', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    const oc = join(h.r, 'opencode.json');
    writeFileSync(oc, '// my notes\n' + readFileSync(oc, 'utf8'));
    expect(await h.run(['rm'])).toBe(0);
    expect(readFileSync(oc, 'utf8')).toBe('// my notes\n{}\n');
    expect(h.err()).toMatch(/^sbx: opencode\.json: kept: sbx up created it/m);
    expect(existsSync(join(h.r, '.mcp.json'))).toBe(false);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  // Permissions do not stop root: the read-only .claude/ would not fail the rewrite.
  it.skipIf(process.getuid?.() === 0)(
    'rm reports a file system error as a message naming the file, not a stack trace',
    async () => {
      const h = harness();
      expect(await h.run(['up'])).toBe(0);
      // A read-only .claude/: the settings file there cannot be rewritten or deleted.
      chmodSync(join(h.r, '.claude'), 0o500);
      try {
        expect(await h.run(['rm'])).toBe(1);
      } finally {
        chmodSync(join(h.r, '.claude'), 0o700);
      }
      expect(h.err()).toMatch(
        /^sbx: \.claude\/settings\.json: the file could not be (deleted|written) \(EACCES\)/m,
      );
      expect(h.err()).toContain('run mocactl sbx rm again');
      expect(h.err()).not.toMatch(/\n\s+at /); // no stack trace
      expect(existsSync(join(h.r, '.sbx/agent-config.json'))).toBe(true);
      expect(await h.run(['rm'])).toBe(0);
      expect(existsSync(join(h.r, '.claude'))).toBe(false);
    },
  );

  it('rm reports a configuration it cannot take back, keeps the record, and a second rm finishes', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    writeFileSync(join(h.r, 'opencode.json'), '{ broken');
    expect(await h.run(['rm'])).toBe(1);
    expect(h.err()).toMatch(/sbx: opencode\.json is not valid JSON.*run mocactl sbx rm again/);
    expect(existsSync(join(h.r, '.sbx/agent-config.json'))).toBe(true);
    expect(existsSync(join(h.r, '.mcp.json'))).toBe(true);
    writeFileSync(join(h.r, 'opencode.json'), '{}');
    expect(await h.run(['rm'])).toBe(0);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
    expect(existsSync(join(h.r, '.mcp.json'))).toBe(false);
  });
});

describe('mocactl sbx up: a binding on a control plane with no login here', () => {
  const OLD_URL = 'https://sbx-old.example.invalid';
  // Logged in to URL_ (sbx login remembers it); the repository is bound to a sandbox on OLD_URL.
  const boundElsewhere = (loginUrl = URL_) => {
    const h = harness({ boxes: [sandbox({ id: SBX })] });
    saveConfig(h.paths, { ...DEFAULT_CONFIG, sbxControlPlaneUrl: URL_ });
    saveAuth(sbxPaths(h.paths), { ...LOGIN, controlPlaneUrl: loginUrl });
    mkdirSync(join(h.r, '.sbx'));
    writeFileSync(
      join(h.r, '.sbx/sandbox.json'),
      JSON.stringify({ id: SBX, controlPlaneUrl: OLD_URL, template: 'default' }),
    );
    return h;
  };

  it('uses the logged-in control plane, never asks it for the bound id, and rebinds', async () => {
    const h = boundElsewhere();
    expect(await h.run(['up'], { env: { HOME: h.home } })).toBe(0);
    expect(h.cp.calls.some((c) => c.path === `/v1/sandboxes/${SBX}`)).toBe(false);
    expect(h.cp.posts()).toHaveLength(1);
    expect(binding(h.r)).toMatchObject({ id: NEW, controlPlaneUrl: URL_ });
    expect(h.err()).toContain(
      `the bound sandbox ${SBX} is on ${OLD_URL}, which this machine is not logged in to; ` +
        `this repository's files go to ${URL_}, which it is`,
    );
  });

  it("keeps the binding's control plane when the login is for it", async () => {
    const h = boundElsewhere(OLD_URL);
    expect(await h.run(['up'], { env: { HOME: h.home } })).toBe(0);
    expect(h.cp.posts()).toHaveLength(0);
    expect(binding(h.r)).toMatchObject({ id: SBX, controlPlaneUrl: OLD_URL });
  });

  it('with --control-plane-url naming another, never asks it for the bound id', async () => {
    const h = boundElsewhere();
    expect(await h.run(['up', '--control-plane-url', URL_], { env: { HOME: h.home } })).toBe(0);
    expect(h.cp.calls.some((c) => c.path === `/v1/sandboxes/${SBX}`)).toBe(false);
    expect(binding(h.r)).toMatchObject({ id: NEW, controlPlaneUrl: URL_ });
  });

  it('with no login for either, refuses and offers no up', async () => {
    const h = boundElsewhere('https://sbx-third.example.invalid');
    expect(await h.run(['up'], { env: { HOME: h.home } })).toBe(3);
    expect(h.cp.calls).toHaveLength(0);
    expect(h.err()).toContain(`at ${OLD_URL} (from .sbx/sandbox.json)`);
    expect(h.err()).not.toContain('mocactl sbx up');
  });
});
