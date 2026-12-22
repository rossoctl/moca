import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { sbxMain } from '../src/sbx/cli.js';
import {
  claudeCodeKind,
  claudeHookEvents,
  HOOK_STDIN_MAX,
  spawnDetached,
} from '../src/sbx/hook.js';
import { cleanupTmp, SBX, setup, tmp } from './helpers/sbx.js';

afterEach(cleanupTmp);

const CONV = '00893aaf-19fa-41d2-8238-13269b9b3ca0';

/** `sbx hook` with its stdin, agent and spawn faked: what it started, read and said. */
function hook(
  stdin: string | Buffer | undefined,
  o: {
    env?: Record<string, string>;
    agentPid?: number;
    read?: () => Promise<Buffer>;
    budget?: AbortSignal;
  } = {},
) {
  const s = setup();
  const spawned: { args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const limits: (number | undefined)[] = [];
  let pending = 0;
  const cwd = tmp('mocactl-hook-');
  const run = (args: string[]) =>
    sbxMain(['hook', ...args], { ...s.env, ...o.env }, s.io, {
      home: s.home,
      cwd,
      stdinIsTTY: stdin === undefined,
      readStdinBytes: (limit) => {
        if (stdin === undefined) throw new Error('a terminal is never read');
        limits.push(limit);
        return o.read?.() ?? Promise.resolve(Buffer.from(stdin));
      },
      monotonicUs: () => 123_456_789_000n,
      now: () => 1_800_000_000_500,
      agentPid: () => ('agentPid' in o ? o.agentPid : 4000),
      spawnHint: (a, x) => void spawned.push({ args: a, ...x }),
      leftPending: () => void pending++,
      ...(o.budget ? { stdinBudget: () => o.budget! } : {}),
    });
  return { ...s, cwd, spawned, limits, run, pending: () => pending };
}

const AGENT = ['--agent', 'claude-code'];

describe('mocactl sbx hook (lease hints spec §3.3)', () => {
  it("maps Claude Code's events, Notification by its type", () => {
    const rows: [string, Record<string, unknown>, string | undefined][] = [
      ['Stop', {}, 'turn-end'],
      ['StopFailure', { error: 'rate_limit' }, 'turn-end'],
      ['Interrupt', { source: 'user', reason: 'stop' }, 'turn-end'],
      ['UserPromptSubmit', { prompt: 'hi' }, 'turn-start'],
      ['Notification', { notification_type: 'permission_prompt' }, 'waiting-on-user'],
      ['Notification', { notification_type: 'elicitation_dialog' }, 'waiting-on-user'],
      ['Notification', { notification_type: 'idle_prompt' }, undefined],
      ['SessionEnd', { reason: 'clear' }, undefined],
    ];
    for (const [event, input, kind] of rows) {
      expect([event, claudeCodeKind(event, input)]).toEqual([event, kind]);
    }
  });

  it('installs StopFailure from 2.1.78 and Interrupt from 2.1.335; an unread version gets neither', () => {
    const events = (v: string | undefined) => claudeHookEvents(v).map((h) => h.event);
    const base = ['UserPromptSubmit', 'Stop', 'Notification'];
    expect(events(undefined)).toEqual(base);
    expect(events('not a version')).toEqual(base);
    expect(events('2.1.77 (Claude Code)')).toEqual(base);
    expect(events('2.1.78 (Claude Code)')).toEqual([
      'UserPromptSubmit',
      'Stop',
      'StopFailure',
      'Notification',
    ]);
    expect(events('2.1.335')).toEqual([
      'UserPromptSubmit',
      'Stop',
      'StopFailure',
      'Interrupt',
      'Notification',
    ]);
  });

  it('stamps seq and at_ms, starts sbx hint with them and its agent, prints nothing, exits 0', async () => {
    const h = hook(JSON.stringify({ session_id: CONV, hook_event_name: 'Stop' }));
    expect(await h.run(['Stop', ...AGENT])).toBe(0);
    expect(h.io.outs).toEqual([]);
    expect(h.io.errs).toEqual([]);
    expect(h.limits).toEqual([HOOK_STDIN_MAX + 1]);
    expect(h.spawned).toEqual([
      {
        args: [
          ...['sbx', 'hint', 'turn-end', '--seq', '123456789000', '--at-ms', '1800000000500'],
          ...['--agent', 'claude-code', '--agent-pid', '4000', '--hook-event', 'Stop'],
          ...['--conversation', CONV],
        ],
        cwd: h.cwd,
        env: expect.objectContaining({ HOME: h.home }),
      },
    ]);
  });

  it('passes --agent-pid 0 when no agent is found, and no malformed session id', async () => {
    const h = hook(JSON.stringify({ session_id: '../x' }), { agentPid: undefined });
    await h.run(['Stop', ...AGENT]);
    const args = h.spawned[0]!.args;
    expect(args.slice(args.indexOf('--agent-pid'), args.indexOf('--agent-pid') + 2)).toEqual([
      '--agent-pid',
      '0',
    ]);
    expect(args).not.toContain('--conversation');
  });

  it("names the sandbox: --sandbox, else MOCACTL_SBX_HOOK_SANDBOX (sbx claude --sandbox's)", async () => {
    const h = hook(JSON.stringify({ session_id: CONV }), {
      env: { MOCACTL_SBX_HOOK_SANDBOX: SBX },
    });
    await h.run(['UserPromptSubmit', ...AGENT]);
    await h.run(['UserPromptSubmit', ...AGENT, '--sandbox=-other']);
    const sandboxes = h.spawned.map((s) => s.args.find((a) => a.startsWith('--sandbox')));
    expect(sandboxes).toEqual([`--sandbox=${SBX}`, '--sandbox=-other']);
  });

  it('starts nothing, exits 0, on no hint, bad input or bad arguments; one stderr line for an error', async () => {
    const cases: [string | Buffer | undefined, string[], RegExp | undefined][] = [
      [JSON.stringify({ notification_type: 'idle_prompt' }), ['Notification', ...AGENT], undefined],
      ['{"session_id":', ['Stop', ...AGENT], /not a JSON object$/],
      [undefined, ['Stop', ...AGENT], /not a JSON object$/],
      [Buffer.alloc(HOOK_STDIN_MAX + 1, 32), ['Stop', ...AGENT], /over 1048576 bytes$/],
      ['{}', ['Stop', '--agent', 'codex'], /--agent takes claude-code$/],
      ['{}', ['Stop', ...AGENT, '--json'], /Unknown option '--json'/],
      ['{}', [], /hook takes one EVENT$/],
    ];
    for (const [stdin, args, why] of cases) {
      const h = hook(stdin);
      expect(await h.run(args)).toBe(0);
      expect(h.spawned).toEqual([]);
      expect(h.io.outs).toEqual([]);
      expect(h.io.errs).toEqual(why ? [expect.stringMatching(why)] : []);
    }
  });

  it('gives up on input that never ends: nothing started, told to exit at once', async () => {
    const ac = new AbortController();
    const h = hook('{}', { budget: ac.signal, read: () => (ac.abort(), new Promise(() => {})) });
    expect(await h.run(['Stop', ...AGENT])).toBe(0);
    expect(h.spawned).toEqual([]);
    expect(h.io.errs).toEqual([expect.stringMatching(/did not end within 2 s$/)]);
    expect(h.pending()).toBe(1);
  });

  it('starts the child detached, holding none of its stdio, unref-ed, an error ignored', () => {
    const seen: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const events: string[] = [];
    let unref = 0;
    const fake = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      seen.push({ cmd, args, opts });
      return { on: (e: string) => void events.push(e), unref: () => void unref++ };
    }) as unknown as Parameters<typeof spawnDetached>[2];
    spawnDetached(['sbx', 'hint', 'turn-end'], { cwd: '/w', env: { A: '1' } }, fake);
    expect(seen[0]!.cmd).toBe(process.execPath);
    expect(seen[0]!.args.slice(-3)).toEqual(['sbx', 'hint', 'turn-end']);
    expect(seen[0]!.opts).toMatchObject({
      cwd: '/w',
      env: { A: '1' },
      detached: true,
      stdio: 'ignore',
    });
    expect(events).toEqual(['error']);
    expect(unref).toBe(1);
  });

  it('exits 0 under an unusable MOCACTL_PROFILE, as sbx hint does', async () => {
    const s = setup();
    const env = { ...s.env, MOCACTL_PROFILE: '../x' };
    for (const argv of [
      ['sbx', 'hook', 'Stop', ...AGENT],
      ['sbx', 'hint', 'turn-end', '--sandbox', SBX],
    ]) {
      expect(await main(argv, env, s.io, { stdinIsTTY: true }), argv.join(' ')).toBe(0);
    }
  });
});
