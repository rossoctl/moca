import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest';

const src = readFileSync(fileURLToPath(new URL('../src/worker.ts', import.meta.url)), 'utf8');
const serverSrc = readFileSync(fileURLToPath(new URL('../src/server.ts', import.meta.url)), 'utf8');
const workerPath = fileURLToPath(new URL('../src/worker.ts', import.meta.url));
const PKG_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));

// Anchored to start-of-line: worker.ts also names this call inside a `//` comment, which an
// unanchored match would accept with the real call deleted (PR #350 review).
const BOOT_CALL = /^\s*prepareServerProcess\(process\.env\);/m;

/**
 * Fork the worker with an IPC channel, as the supervisor forks it: without one it exits on the
 * missing channel before it reaches the boot checks. Resolves on exit, or -- for a worker that
 * passes them -- on its `ready` message, after which it is killed.
 *
 * `node --import tsx`, as the supervisor runs it, not the `tsx` CLI: the CLI is a wrapper process,
 * so killing it after `ready` orphaned the real worker, which held the stderr pipe open and left
 * 'close' to the test timeout.
 */
async function bootWorker(
  env: Record<string, string>,
): Promise<{ status: number | null; stderr: string; ready: boolean }> {
  const child = spawn(process.execPath, ['--import', 'tsx', workerPath], {
    cwd: PKG_DIR,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  let stderr = '';
  let ready = false;
  child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  child.on('message', (msg: { type?: string }) => {
    if (msg?.type === 'ready') {
      ready = true;
      child.kill('SIGKILL');
    }
  });
  // A worker that never readies nor exits fails at the test's timeout: killed then, its stderr shown.
  onTestFinished(() => void child.kill('SIGKILL'));
  onTestFailed(() => console.error(`worker stderr:\n${stderr}`));
  // 'close', not 'exit': only 'close' guarantees the piped stderr has been drained. An 'error'
  // (tsx missing, spawn refused) rejects.
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { status, stderr, ready };
}

describe('every server entry point runs the same boot function (MI1 R2)', () => {
  it('the P6 worker calls prepareServerProcess at boot', () => {
    expect(src).toMatch(BOOT_CALL);
  });
  it('startServer calls prepareServerProcess', () => {
    expect(serverSrc).toMatch(BOOT_CALL);
  });
  it('the P6 worker refuses to boot under MOCA_TENANCY=multi without SH_REQUIRE_AUTH', async () => {
    // The behaviour, not the source text.
    const r = await bootWorker({ MOCA_TENANCY: 'multi' });
    expect(r.stderr).toMatch(/MOCA_TENANCY=multi requires SH_REQUIRE_AUTH=true/);
    expect(r.status).toBe(2);
    expect(r.ready).toBe(false);
  }, 30_000);
  it('no entry point calls assertKeysetUsable directly any more', () => {
    expect(src).not.toMatch(/^\s*assertKeysetUsable\(/m);
    expect(serverSrc).not.toMatch(/^\s*assertKeysetUsable\(/m);
  });
});

describe('one SubjectCounter per worker process, shared by both paths (#391)', () => {
  // The per-owner cap is only correct if the sync /turn route and the async drain count into the
  // SAME in-process counter: two instances would let one owner hold 2x the cap, half of it
  // invisible to each check. The arming happens in worker.ts's `isMainModule` block, which no
  // in-process test reaches, and the integration test builds its own counter to drive processOne
  // directly -- so nothing else pins this. Source-level, like the boot-call checks above.
  it('server.ts constructs exactly one, and the sync route acquires on it', () => {
    expect(serverSrc.match(/new SubjectCounter\(/g)).toHaveLength(1);
    expect(serverSrc).toMatch(/^export const subjectCounter = new SubjectCounter\(\);/m);
    expect(serverSrc).toMatch(/subjectCounter\.acquire\(/);
  });
  it('the worker arms the drain with that instance, and never builds its own', () => {
    // The whole argument object, not just the identifier: `subjects: new SubjectCounter()` here
    // would still mention `subjectCounter` in the import above and pass a looser check.
    expect(src).toMatch(
      /armAsyncLeafWorker\(\{\s*counter: runtime\.counter,\s*subjects: subjectCounter,?\s*\}\)/,
    );
    expect(src).not.toMatch(/new SubjectCounter\(/);
  });
});

describe('the P6 worker validates the sandbox tiers at boot (P6.3 spec §3.4)', () => {
  // The selection reads the knobs per call, so without a boot check a typo passes /health and
  // fails the first turn -- the shape the SH_SANDBOX_DISCOVERY check closed.
  it('exits 2 before ready on a duplicate tier, naming SH_SANDBOX_TIERS', async () => {
    const r = await bootWorker({ SH_SANDBOX_TIERS: 'container,container' });
    expect(r.stderr).toMatch(/SH_SANDBOX_TIERS names 'container' twice/);
    expect(r.status).toBe(2);
    expect(r.ready).toBe(false);
  }, 30_000);
  it('exits 2 before ready on a default outside the list, naming SH_SANDBOX_DEFAULT_TIER', async () => {
    const r = await bootWorker({
      SH_SANDBOX_TIERS: 'container,microvm',
      SH_SANDBOX_DEFAULT_TIER: 'gpu',
    });
    expect(r.stderr).toMatch(/SH_SANDBOX_DEFAULT_TIER='gpu'/);
    expect(r.status).toBe(2);
    expect(r.ready).toBe(false);
  }, 30_000);
  it('boots to ready on a valid pair', async () => {
    const r = await bootWorker({
      SH_SANDBOX_TIERS: 'container,microvm',
      SH_SANDBOX_DEFAULT_TIER: 'container',
    });
    expect(r.stderr).toBe('');
    expect(r.ready).toBe(true);
  }, 30_000);
});

describe('the P6 worker validates the caching switches at boot (#754)', () => {
  // The turn's stack reads them per turn too, so without a boot check a typo passes /health and
  // fails every turn -- the same shape as the tier checks above.
  it('exits 2 before ready on a value other than off/on, naming SH_PROMPT_CACHE', async () => {
    const r = await bootWorker({ SH_PROMPT_CACHE: 'OFF' });
    expect(r.stderr).toMatch(/SH_PROMPT_CACHE must be "off", "on" or unset/);
    expect(r.status).toBe(2);
    expect(r.ready).toBe(false);
  }, 30_000);
  it('exits 2 before ready on a value other than off/on, naming SH_GATEWAY_CACHE', async () => {
    const r = await bootWorker({ SH_GATEWAY_CACHE: 'false' });
    expect(r.stderr).toMatch(/SH_GATEWAY_CACHE must be "off", "on" or unset/);
    expect(r.status).toBe(2);
    expect(r.ready).toBe(false);
  }, 30_000);
  it('boots to ready with both switches off', async () => {
    const r = await bootWorker({ SH_PROMPT_CACHE: 'off', SH_GATEWAY_CACHE: 'off' });
    expect(r.stderr).toBe('');
    expect(r.ready).toBe(true);
  }, 30_000);
});
