import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LeaseEvent,
  LeaseStatus,
  SandboxMode,
  TrackedProcess,
} from '../src/gen/sandbox/v1/sandbox.js';
import {
  NoticeDedupe,
  leaseNotice,
  leaseStatusView,
  noticeLines,
  processRow,
  processStateText,
  trackedProcessView,
} from '../src/lease.js';

// The notice's HH:MM is local time: pin the zone so the copy is exact.
let tz: string | undefined;
beforeAll(() => {
  tz = process.env.TZ;
  process.env.TZ = 'UTC';
});
afterAll(() => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

/** 2026-11-13 14:02:30 UTC. */
const AT = Date.UTC(2026, 10, 13, 14, 2, 30);
const ev = (over: Partial<LeaseEvent>): LeaseEvent =>
  LeaseEvent.fromPartial({ atUnixMs: AT, mode: SandboxMode.SANDBOX_MODE_LEASE, ...over });

describe('leaseNotice (spec §5 copy)', () => {
  it('formats an end at local HH:MM', () => {
    expect(leaseNotice(ev({ state: 'end', reason: 'idle' }), AT)).toBe(
      '[sandbox] guest restarted (idle, 14:02): /tmp, installs outside /workspace and background processes are gone',
    );
  });

  it('appends "; stopped: <name> (pid <n>)" per process', () => {
    expect(
      leaseNotice(
        ev({ state: 'end', reason: 'memory_reclaim', processes: ['devserver (pid 412)'] }),
        AT,
      ),
    ).toBe(
      '[sandbox] guest restarted (memory_reclaim, 14:02): /tmp, installs outside /workspace and background processes are gone; stopped: devserver (pid 412)',
    );
    expect(
      leaseNotice(ev({ state: 'end', reason: 'reset', processes: ['a (pid 1)', 'b (pid 2)'] }), AT),
    ).toMatch(/gone; stopped: a \(pid 1\); stopped: b \(pid 2\)$/);
  });

  it("says a host_moved end lost the guest's state and kept the files only as of the last end (host failover §7)", () => {
    expect(leaseNotice(ev({ state: 'end', reason: 'host_moved' }), AT)).toBe(
      "[sandbox] the sandbox's host went away (host_moved, 14:02); it now runs on another host. " +
        '/tmp, installs outside /workspace and background processes are gone. ' +
        "Files are kept as of the session's last end.",
    );
    expect(
      leaseNotice(
        ev({ state: 'end', reason: 'host_moved', processes: ['a (pid 1)', 'b (pid 2)'] }),
        AT,
      ),
    ).toMatch(/last end\. Stopped: a \(pid 1\), b \(pid 2\)\.$/);
  });

  it('says a host_drained end kept every file, and does not say the sandbox moved (host failover §6.5)', () => {
    expect(leaseNotice(ev({ state: 'end', reason: 'host_drained' }), AT)).toBe(
      "[sandbox] the sandbox's host was drained for maintenance (host_drained, 14:02). " +
        '/tmp, installs outside /workspace and background processes are gone. Every file is kept.',
    );
    expect(
      leaseNotice(
        ev({ state: 'end', reason: 'host_drained', processes: ['a (pid 1)', 'b (pid 2)'] }),
        AT,
      ),
    ).toMatch(/Every file is kept\. Stopped: a \(pid 1\), b \(pid 2\)\.$/);
  });

  it('keeps the generic line for a reason it does not know (an older client sees host_drained so)', () => {
    expect(leaseNotice(ev({ state: 'end', reason: 'host_vanished' }), AT)).toBe(
      '[sandbox] guest restarted (host_vanished, 14:02): /tmp, installs outside /workspace and background processes are gone',
    );
  });

  it('rounds the minutes left of an expiring lease up, to at least 1', () => {
    const expiring = (leftMs: number) =>
      leaseNotice(ev({ state: 'expiring', reason: 'max_duration', endsByUnixMs: AT + leftMs }), AT);
    expect(expiring(29.5 * 60_000)).toBe('[sandbox] guest restarts within 30 min (max_duration)');
    expect(expiring(10_000)).toBe('[sandbox] guest restarts within 1 min (max_duration)');
    expect(expiring(-5_000)).toBe('[sandbox] guest restarts within 1 min (max_duration)');
    expect(expiring(60_000)).toBe('[sandbox] guest restarts within 1 min (max_duration)');
  });

  it('says "soon" for an expiring event with no deadline (a worker before ends_by_unix_ms)', () => {
    for (const endsByUnixMs of [0, -1]) {
      expect(leaseNotice(ev({ state: 'expiring', reason: 'max_duration', endsByUnixMs }), AT)).toBe(
        '[sandbox] guest restarts soon (max_duration)',
      );
    }
  });

  it('names max_duration on every expiring line, whatever the reason field says', () => {
    for (const reason of ['', 'grace_limit']) {
      expect(leaseNotice(ev({ state: 'expiring', reason, endsByUnixMs: AT + 120_000 }), AT)).toBe(
        '[sandbox] guest restarts within 2 min (max_duration)',
      );
      expect(leaseNotice(ev({ state: 'expiring', reason, endsByUnixMs: 0 }), AT)).toBe(
        '[sandbox] guest restarts soon (max_duration)',
      );
    }
  });

  it('formats a start with the mode name', () => {
    expect(leaseNotice(ev({ state: 'start' }), AT)).toBe('[sandbox] new guest (lease, 14:02)');
    expect(
      leaseNotice(ev({ state: 'start', mode: SandboxMode.SANDBOX_MODE_LEASE_PROCESSES }), AT),
    ).toBe('[sandbox] new guest (lease+processes, 14:02)');
  });

  it('pads the hour and minute to two digits, 24-hour', () => {
    const at = Date.UTC(2026, 10, 13, 9, 5);
    expect(leaseNotice(ev({ state: 'start', atUnixMs: at }), at)).toBe(
      '[sandbox] new guest (lease, 09:05)',
    );
    const pm = Date.UTC(2026, 10, 13, 23, 59);
    expect(leaseNotice(ev({ state: 'start', atUnixMs: pm }), pm)).toContain('23:59');
  });

  it('formats a downgrade that stopped tracked processes (plan 5, Global Constraints copy)', () => {
    expect(
      leaseNotice(
        ev({
          state: 'processes_stopped',
          reason: 'mode_change',
          processes: ['web (pid 412)', 'p2 (pid 518)'],
        }),
        AT,
      ),
    ).toBe('[sandbox] tracked processes stopped (mode_change, 14:02): web (pid 412), p2 (pid 518)');
    expect(
      leaseNotice(
        ev({ state: 'processes_stopped', reason: 'mode_change', processes: ['web (pid 412)'] }),
        AT,
      ),
    ).toBe('[sandbox] tracked processes stopped (mode_change, 14:02): web (pid 412)');
    // The worker sends none without a process; one that did would name nobody.
    expect(leaseNotice(ev({ state: 'processes_stopped', reason: 'mode_change' }), AT)).toBe(
      '[sandbox] tracked processes stopped (mode_change, 14:02)',
    );
  });

  it('returns undefined for an unknown state', () => {
    expect(leaseNotice(ev({ state: 'resumed' }), AT)).toBeUndefined();
    expect(leaseNotice(ev({ state: '' }), AT)).toBeUndefined();
  });
});

describe('NoticeDedupe (spec §5: events may repeat)', () => {
  it('drops a repeat event, across calls and within one batch', () => {
    const d = new NoticeDedupe();
    const end = ev({ state: 'end', reason: 'idle' });
    const start = ev({ state: 'start', atUnixMs: AT + 1 });
    expect(d.take([end, end, start])).toEqual([end, start]);
    expect(d.take([{ ...end }, start])).toEqual([]);
    const later = ev({ state: 'end', reason: 'reset', atUnixMs: AT + 2 });
    expect(d.take([later])).toEqual([later]);
  });

  it('keys on state and at_unix_ms: an end and the next start in one ms are both shown (review #4569829041)', () => {
    const d = new NoticeDedupe();
    const end = ev({ state: 'end', reason: 'idle' });
    const start = ev({ state: 'start' }); // the same at_unix_ms
    expect(d.take([end, start])).toEqual([end, start]);
    expect(d.take([end, start])).toEqual([]);
  });

  it('claims a reset end not yet seen and newer than every event seen, once (review #4569829039)', () => {
    const d = new NoticeDedupe();
    const reset = ev({ state: 'end', reason: 'reset', atUnixMs: AT + 5 });
    d.take([ev({ state: 'start' })]);
    expect(d.claim(reset)).toBe(true);
    expect(d.claim(reset)).toBe(false); // already seen
    expect(d.take([reset])).toEqual([]);
    const older = ev({ state: 'end', reason: 'reset', atUnixMs: AT - 1 });
    expect(d.claim(older)).toBe(false); // older than an event seen
    expect(d.take([older])).toEqual([older]); // a claim that fails marks nothing
    // claimable asks without marking.
    const later = ev({ state: 'end', reason: 'reset', atUnixMs: AT + 10 });
    expect(d.claimable(later)).toBe(true);
    expect(d.claimable(later)).toBe(true);
    expect(d.take([later])).toEqual([later]);
    expect(d.claimable(later)).toBe(false);
  });

  it('keeps every expiring event, and an expiring does not hide a later end at the same ms', () => {
    const d = new NoticeDedupe();
    const expiring = ev({ state: 'expiring', reason: 'max_duration', endsByUnixMs: AT + 60_000 });
    expect(d.take([expiring])).toEqual([expiring]);
    expect(d.take([expiring, expiring])).toEqual([expiring, expiring]);
    const end = ev({ state: 'end', reason: 'max_duration' });
    expect(d.take([end])).toEqual([end]);
  });
});

describe('noticeLines (spec §5: one result, its lines)', () => {
  const end = ev({ state: 'end', reason: 'idle' });
  const start = ev({ state: 'start', atUnixMs: AT + 1 });
  const expiring = (endsByUnixMs: number) =>
    ev({ state: 'expiring', reason: 'max_duration', endsByUnixMs });

  it('hides a start beside an end, and keeps a start alone', () => {
    expect(noticeLines([end, start], AT)).toEqual([leaseNotice(end, AT)]);
    expect(noticeLines([start, end], AT)).toEqual([leaseNotice(end, AT)]);
    expect(noticeLines([start], AT)).toEqual([leaseNotice(start, AT)]);
  });

  it('keeps only the last expiring event', () => {
    const a = expiring(AT + 5 * 60_000);
    const b = expiring(AT + 4 * 60_000);
    expect(noticeLines([a, b], AT)).toEqual([leaseNotice(b, AT)]);
  });

  it('drops a state it does not know, and is empty for no events', () => {
    expect(noticeLines([ev({ state: 'later' })], AT)).toEqual([]);
    expect(noticeLines([], AT)).toEqual([]);
  });
});

describe('tracked processes as a client shows them (plan 5, spec §7)', () => {
  const tp = (over: Partial<TrackedProcess>) =>
    TrackedProcess.fromPartial({ id: '3', name: 'web', pid: 412, state: 'running', ...over });

  it('reads a TrackedProcess into the view', () => {
    expect(
      trackedProcessView(tp({ code: 0, ageMs: 130_400, memoryBytes: 12 * 1024 * 1024 })),
    ).toEqual({
      id: '3',
      name: 'web',
      pid: 412,
      state: 'running',
      code: 0,
      ageMs: 130_400,
      memoryBytes: 12 * 1024 * 1024,
    });
  });

  it('names the state running, exited(<code>) or killed(<signal>)', () => {
    expect(processStateText(trackedProcessView(tp({})))).toBe('running');
    expect(processStateText(trackedProcessView(tp({ state: 'exited', code: 0 })))).toBe(
      'exited(0)',
    );
    expect(processStateText(trackedProcessView(tp({ state: 'exited', code: 2 })))).toBe(
      'exited(2)',
    );
    expect(processStateText(trackedProcessView(tp({ state: 'killed', code: 9 })))).toBe(
      'killed(9)',
    );
    // A state this client does not know is shown as it came.
    expect(processStateText(trackedProcessView(tp({ state: 'zombie' })))).toBe('zombie');
  });

  it('renders a row as `id name (pid n): state, age, memory`', () => {
    const v = trackedProcessView(tp({ ageMs: 130_400, memoryBytes: 12.5 * 1024 * 1024 }));
    expect(processRow(v)).toBe('p3 web (pid 412): running, 2m10s, 12.5 MiB');
    // An unnamed process (the guest names it p<id>) shows its id once (ruling P5-R40).
    expect(processRow({ ...v, id: '4', name: 'p4' })).toBe(
      'p4 (pid 412): running, 2m10s, 12.5 MiB',
    );
    // An exited row has no age (final review M6): it counts from the start, not a runtime.
    expect(
      processRow(
        trackedProcessView(tp({ state: 'killed', code: 9, ageMs: 4_999, memoryBytes: 0 })),
      ),
    ).toBe('p3 web (pid 412): killed(9), 0.0 MiB');
    expect(processRow(trackedProcessView(tp({ state: 'exited', code: 1, ageMs: 7_380_000 })))).toBe(
      'p3 web (pid 412): exited(1), 0.0 MiB',
    );
  });

  it('carries the full tracked table on the lease status view, and none when it is empty', () => {
    const s = LeaseStatus.fromPartial({
      mode: SandboxMode.SANDBOX_MODE_LEASE_PROCESSES,
      state: 'active',
      processes: [tp({}), tp({ id: '4', name: 'p4', pid: 9, state: 'exited', code: 1 })],
    });
    expect(leaseStatusView(s).processes!.map((v) => `${v.id}:${v.state}`)).toEqual([
      '3:running',
      '4:exited',
    ]);
    expect(leaseStatusView(LeaseStatus.fromPartial({ state: 'active' }))).not.toHaveProperty(
      'processes',
    );
  });

  it('maps the effective cache drop and idle timeout on a live lease status (#1254)', () => {
    const s = LeaseStatus.fromPartial({
      state: 'active',
      idleTimeoutS: 300,
      effectiveCacheDropS: 30,
    });
    const v = leaseStatusView(s);
    expect(v.idleTimeoutS).toBe(300);
    expect(v.effectiveCacheDropS).toBe(30);
    expect(leaseStatusView(LeaseStatus.fromPartial({ state: 'none' })).effectiveCacheDropS).toBe(0);
  });

  it('carries the live lease sessions, and none from a worker that sends none', () => {
    const session = {
      sessionId: 'mcp-1',
      state: 'after_turn',
      inTurnS: 300,
      afterTurnS: 60,
      waitingS: 300,
      source: { in_turn: 'lease_idle', after_turn: 'default', waiting: 'lease_idle' },
    };
    const s = LeaseStatus.fromPartial({ state: 'active', sessions: [session] });
    expect(leaseStatusView(s).sessions).toEqual([session]);
    expect(leaseStatusView(LeaseStatus.fromPartial({ state: 'active' }))).not.toHaveProperty(
      'sessions',
    );
  });

  it("carries a set_mode downgrade's stopped processes, and none when it is empty (plan 5 Task 10)", () => {
    const s = LeaseStatus.fromPartial({
      mode: SandboxMode.SANDBOX_MODE_LEASE,
      state: 'active',
      stopped: [tp({ state: 'killed', code: 15 })],
    });
    expect(leaseStatusView(s).stopped).toEqual([
      trackedProcessView(tp({ state: 'killed', code: 15 })),
    ]);
    expect(leaseStatusView(LeaseStatus.fromPartial({ state: 'active' }))).not.toHaveProperty(
      'stopped',
    );
  });
});
