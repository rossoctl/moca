import { describe, expect, it } from 'vitest';
import { costMib, place, workerOverheadMib, type HostView } from '../src/activation.js';
import { HostRegistry } from '../src/host-handlers.js';
import {
  PREEMPT_ASK_TTL_S,
  PREEMPT_BUSY_S,
  PREEMPT_FLAP_S,
  planPreemption,
  type PreemptInputs,
} from '../src/preemption.js';
import type { TemplateDoc } from '../src/template-catalog.js';

const hash = (c: string) => `sha256:${c.repeat(64)}`;

/** A template with one registered build, leased since `since` until `until`, of `guest` MiB. */
const doc = (
  id: string,
  guest: number,
  since: number,
  o: { systemWide?: boolean; owner?: string | null; until?: number } = {},
): TemplateDoc => ({
  schema: 'moca-template/1',
  id,
  owner: o.owner === undefined ? 'github:1' : o.owner,
  ...(o.systemWide ? { systemWide: true } : {}),
  visibility: 'deployment',
  description: '',
  tags: { default: hash(id) },
  builds: [
    {
      buildId: hash(id),
      status: 'registered',
      profile: 'base',
      worker: `w_${id}`,
      spec: { tools: [], guest_mb: guest },
      createdAt: 0,
      leases: [{ subject: 'github:1', until: o.until ?? 100_000, since }],
    },
  ],
  createdAt: 0,
});
const sys = (id: string, guest: number, since: number, until?: number) =>
  doc(id, guest, since, { systemWide: true, ...(until !== undefined ? { until } : {}) });

const NOW = 100;

/**
 * A host holding every doc in `holds`, running the docs in `running` (both in its held builds and
 * its memory's running workers), with `headroom` MiB free above a 4096 floor on both bounds; no
 * memory figures when `headroom` is null.
 */
const host = (
  id: string,
  holds: TemplateDoc[],
  running: TemplateDoc[],
  headroom: number | null,
  o: {
    activeLimit?: number;
    at?: number;
    pressure?: number;
    vm?: Record<string, number>;
    /** Its agent handles `preempt` (limits.preempt); default true, a current agent. */
    preempt?: boolean;
  } = {},
): HostView => {
  const runCost = running.reduce((s, d) => s + costMib(d.builds[0]!), 0);
  return {
    id,
    holds: Object.fromEntries(holds.map((d) => [hash(d.id), d.id])),
    activeLimit: o.activeLimit ?? 8,
    at: o.at ?? NOW,
    running: running.map((d) => hash(d.id)),
    ...(o.preempt === false ? {} : { preempt: true }),
    ...(headroom === null
      ? {}
      : {
          memory: {
            totalMib:
              4096 + headroom + runCost + Object.values(o.vm ?? {}).reduce((s, v) => s + v, 0),
            availableMib: 4096 + headroom,
            floorMib: 4096,
            pressureLimit: 10,
            ...(o.pressure !== undefined ? { pressureFull10: o.pressure } : {}),
            running: running.map((d) => `w_${d.id}`),
            ...(o.vm ? { vmCommittedMib: o.vm } : {}),
          },
        }),
  };
};

const inputs = (o: Partial<PreemptInputs> = {}): PreemptInputs => ({
  sessionWorkers: new Set(),
  startedAt: new Map(),
  preemptedAt: new Map(),
  busyUntil: new Map(),
  ...o,
});

const plan = (docs: TemplateDoc[], hosts: HostView[], nowS = NOW, inp = inputs()) => {
  const p = place(docs, hosts, nowS);
  planPreemption(docs, hosts, p, nowS, inp);
  return p;
};
const asked = (p: ReturnType<typeof plan>, h = 'h1') =>
  (p.preempt.get(h) ?? []).map((a) => [a.worker, a.for]);

describe('planPreemption', () => {
  it('place() starts with nothing waiting and nothing to ask', () => {
    const p = place([doc('a', 4096, 1)], [host('h1', [doc('a', 4096, 1)], [], 0)], NOW);
    expect(p.waiting.size).toBe(0);
    expect(p.preempt.size).toBe(0);
  });

  it("asks only on a pinned build's pin: room made on another holder could not place it", () => {
    // h1 and h2 both hold s, both full of one idle personal worker each; s is pinned to h2.
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const s = sys('s', 4096, 3);
    const docs = [p1, p2, s];
    const hosts = [host('h1', [p1, s], [p1], 0), host('h2', [p2, s], [p2], 0)];
    const free = plan(docs, hosts);
    expect(free.waiting.has(hash('s'))).toBe(true);
    expect(asked(free, 'h1')).toEqual([['w_p1', hash('s')]]);
    const pins = new Map([[hash('s'), 'h2']]);
    const p = place(docs, hosts, NOW, new Set(), pins);
    planPreemption(docs, hosts, p, NOW, inputs(), pins);
    expect(p.waiting.has(hash('s'))).toBe(true);
    expect(asked(p, 'h1')).toEqual([]);
    expect(asked(p, 'h2')).toEqual([['w_p2', hash('s')]]);
  });

  it('makes no room on a draining host for an unpinned build, as place() places none there (plan 4c D2)', () => {
    // (a) s is held only by a draining h1 with a free slot: place() reads holders_draining, and no room
    // made there could place it, so it is not waiting (its lease would read activating all drain).
    const s = sys('s', 4096, 3);
    const roomy = { ...host('h1', [s], [], 8192), draining: true };
    const a = plan([s], [roomy]);
    expect(a.unplaced.get(hash('s'))).toBe('holders_draining');
    expect(a.waiting.has(hash('s'))).toBe(false);
    expect(a.preempt.size).toBe(0);
    // (b) a full draining h1 running a personal worker: nothing is asked of it for s.
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const full = { ...host('h1', [p1, s], [p1], 0), draining: true };
    const b = plan([p1, s], [full]);
    expect(b.waiting.has(hash('s'))).toBe(false);
    expect(asked(b, 'h1')).toEqual([]);
    // Another, undrained holder is still asked.
    const c = plan([p1, p2, s], [full, host('h2', [p2, s], [p2], 0)]);
    expect(c.waiting.has(hash('s'))).toBe(true);
    expect(asked(c, 'h1')).toEqual([]);
    expect(asked(c, 'h2')).toEqual([['w_p2', hash('s')]]);
    // Pinned to the draining host, it is placed there only, so room is made there.
    const pins = new Map([[hash('s'), 'h1']]);
    const d = place([p1, s], [full], NOW, new Set(), pins);
    planPreemption([p1, s], [full], d, NOW, inputs(), pins);
    expect(d.waiting.has(hash('s'))).toBe(true);
    expect(asked(d, 'h1')).toEqual([['w_p1', hash('s')]]);
  });

  it('asks for the fewest workers', () => {
    // Two candidates of 4224 MiB and one of 8448; the system-wide build needs 8000.
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const p3 = doc('p3', 8448 - workerOverheadMib, 3);
    const s = sys('s', 8000 - workerOverheadMib, 4);
    expect([costMib(p1.builds[0]!), costMib(p3.builds[0]!), costMib(s.builds[0]!)]).toEqual([
      4224, 8448, 8000,
    ]);
    const docs = [p1, p2, p3, s];
    // p1 and p2 started last: most-recent-first alone would pick both.
    const p = plan(
      docs,
      [host('h1', docs, [p1, p2, p3], 0)],
      NOW,
      inputs({
        startedAt: new Map([
          ['w_p1', 90],
          ['w_p2', 80],
          ['w_p3', 10],
        ]),
      }),
    );
    expect(p.unplaced.get(hash('s'))).toBe('memory');
    expect([...p.waiting]).toEqual([hash('s')]);
    expect(p.preempt.get('h1')).toEqual([
      { template: 'p3', buildId: hash('p3'), worker: 'w_p3', for: hash('s') },
    ]);
    // It never changes the placement.
    expect([...p.placed.keys()].sort()).toEqual([hash('p1'), hash('p2'), hash('p3')].sort());
  });

  it('asks a running personal worker with no lease, kept up by its live sandboxes', () => {
    // p1's lease ended, but its sandboxes keep it running (draining): it still gives way.
    const p1 = doc('p1', 4096, 1, { until: NOW - 1 });
    const s = sys('s', 4096, 4);
    const docs = [p1, s];
    const p = plan(docs, [host('h1', docs, [p1], 0)]);
    expect(p.placed.has(hash('p1'))).toBe(false);
    expect([...p.waiting]).toEqual([hash('s')]);
    expect(asked(p)).toEqual([['w_p1', hash('s')]]);
  });

  it('among equals, the most recently started', () => {
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const p3 = doc('p3', 4096, 3);
    const s = sys('s', 4096, 4);
    const docs = [p1, p2, p3, s];
    const started = (a: number, b: number, c: number) =>
      inputs({
        startedAt: new Map([
          ['w_p1', a],
          ['w_p2', b],
          ['w_p3', c],
        ]),
      });
    const hosts = [host('h1', docs, [p1, p2, p3], 0)];
    expect(asked(plan(docs, hosts, NOW, started(10, 30, 20)))).toEqual([['w_p2', hash('s')]]);
    expect(asked(plan(docs, hosts, NOW, started(30, 10, 20)))).toEqual([['w_p1', hash('s')]]);
    // Among holders: the most recent pick, whatever the host id.
    const two = [host('h1', [p1, s], [p1], 0), host('h2', [p2, s], [p2], 0)];
    const p = plan([p1, p2, s], two, NOW, started(10, 30, 0));
    expect([asked(p, 'h1'), asked(p, 'h2')]).toEqual([[], [['w_p2', hash('s')]]]);
  });

  it("asks nothing of a host whose agent doesn't handle preempt; a capable holder still is", () => {
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const s = sys('s', 4096, 3);
    const docs = [p1, s];
    // An older agent (no limits.preempt): no candidates, so the system-wide build is not waiting.
    const old = plan(docs, [host('h1', docs, [p1], 0, { preempt: false })]);
    expect([old.waiting.size, old.preempt.size]).toEqual([0, 0]);
    // The same build held also by a capable host: asked there only.
    const both = plan(
      [p1, p2, s],
      [host('h1', [p1, s], [p1], 0, { preempt: false }), host('h2', [p2, s], [p2], 0)],
    );
    expect([...both.waiting]).toEqual([hash('s')]);
    expect([asked(both, 'h1'), asked(both, 'h2')]).toEqual([[], [['w_p2', hash('s')]]]);
  });

  it('frees a slot as well as memory', () => {
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const s = sys('s', 4096, 3);
    const docs = [p1, p2, s];
    // No memory figures: the active limit alone.
    const p = plan(
      docs,
      [host('h1', docs, [p1, p2], null, { activeLimit: 2 })],
      NOW,
      inputs({ startedAt: new Map([['w_p1', 50]]) }),
    );
    expect(p.unplaced.get(hash('s'))).toBe('no_slot');
    expect(p.waiting.has(hash('s'))).toBe(true);
    expect(asked(p)).toEqual([['w_p1', hash('s')]]);
    // A slot short and memory short at once: one stop frees both (its cost and its VMs).
    const q = plan(
      docs,
      [host('h1', docs, [p1, p2], 0, { activeLimit: 2, vm: { w_p1: 100 } })],
      NOW,
      inputs({ startedAt: new Map([['w_p1', 50]]) }),
    );
    expect(q.unplaced.get(hash('s'))).toBe('no_slot');
    expect(asked(q)).toEqual([['w_p1', hash('s')]]);
  });

  it("counts a candidate's VMs as freed with it", () => {
    const p1 = doc('p1', 2048, 1);
    const p2 = doc('p2', 4096, 2);
    const s = sys('s', 4096, 3);
    const docs = [p1, p2, s];
    // p1 frees 2176 + 2048 of VMs = 4224: enough alone, and it started last.
    const p = plan(
      docs,
      [host('h1', docs, [p1, p2], 0, { vm: { w_p1: 2048 } })],
      NOW,
      inputs({
        startedAt: new Map([
          ['w_p1', 50],
          ['w_p2', 10],
        ]),
      }),
    );
    expect(asked(p)).toEqual([['w_p1', hash('s')]]);
  });

  it('never asks for a system-wide, declared, session-held or braked-host worker', () => {
    const s0 = sys('s0', 4096, 1); // system-wide, running
    const dcl = doc('dcl', 4096, 2, { owner: null }); // declared (owner null), running
    const p1 = doc('p1', 4096, 3); // personal, running, session-held
    const p2 = doc('p2', 4096, 4); // personal, running on a braked host
    const p3 = doc('p3', 4096, 5); // personal, running on a stale host
    const s = sys('s', 4096, 6);
    const docs = [s0, dcl, p1, p2, p3, s];
    const hosts = [
      host('h1', [s0, dcl, p1, s], [s0, dcl, p1], 0, { activeLimit: 3 }),
      host('h2', [p2, s], [p2], 0, { pressure: 50 }),
      host('h3', [p3, s], [p3], 0, { at: NOW - 61 }),
    ];
    const held = inputs({ sessionWorkers: new Set(['w_p1']) });
    const p = plan(docs, hosts, NOW, held);
    expect(p.unplaced.has(hash('s'))).toBe(true);
    expect(p.preempt.size).toBe(0);
    expect(p.waiting.size).toBe(0);
    // The session hold is all that keeps p1.
    expect(asked(plan(docs, hosts, NOW, inputs()))).toEqual([['w_p1', hash('s')]]);
  });

  it('not again within 600 s once it started again after a preemption; again after 600 s', () => {
    expect(PREEMPT_FLAP_S).toBe(600);
    const p1 = doc('p1', 4096, 1);
    const s = sys('s', 4096, 2);
    const docs = [p1, s];
    const hosts = (t: number) => [host('h1', docs, [p1], 0, { at: t })];
    const marks = inputs({
      preemptedAt: new Map([['w_p1', 1000]]),
      startedAt: new Map([['w_p1', 1100]]),
    });
    let p = plan(docs, hosts(1599), 1599, marks);
    expect(p.preempt.size).toBe(0);
    expect(p.waiting.size).toBe(0);
    p = plan(docs, hosts(1600), 1600, marks);
    expect(asked(p)).toEqual([['w_p1', hash('s')]]);
    // Preempted and not started since: the mark alone keeps nothing back.
    p = plan(docs, hosts(1100), 1100, inputs({ preemptedAt: new Map([['w_p1', 1000]]) }));
    expect(asked(p)).toEqual([['w_p1', hash('s')]]);
  });

  it('not within 60 s of a busy answer', () => {
    expect(PREEMPT_BUSY_S).toBe(60);
    const p1 = doc('p1', 4096, 1);
    const s = sys('s', 4096, 2);
    const docs = [p1, s];
    const reg = new HostRegistry();
    reg.markBusy('w_p1', 1000);
    expect(reg.preemptInputs(1000).busyUntil.get('w_p1')).toBe(1060);
    const at = (t: number) =>
      plan(docs, [host('h1', docs, [p1], 0, { at: t })], t, reg.preemptInputs(t));
    expect(at(1059).preempt.size).toBe(0);
    expect(asked(at(1060))).toEqual([['w_p1', hash('s')]]);
  });

  it('a build no preemption can fit is not waiting', () => {
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const s = sys('s', 9000, 3); // 9128 > 2 x 4224
    const docs = [p1, p2, s];
    const p = plan(docs, [host('h1', docs, [p1, p2], 0)]);
    expect(p.unplaced.get(hash('s'))).toBe('memory');
    expect(p.waiting.size).toBe(0);
    expect(p.preempt.size).toBe(0);
    // A personal build is never waiting, whatever is running.
    const q = plan([p1, doc('p9', 4096, 3)], [host('h1', [p1, doc('p9', 4096, 3)], [p1], 0)]);
    expect(q.unplaced.get(hash('p9'))).toBe('memory');
    expect([q.waiting.size, q.preempt.size]).toEqual([0, 0]);
  });

  it('counts as room a personal build placed after the waiting build, not running yet', () => {
    const p1 = doc('p1', 4096, 1); // running, 4224
    const s = sys('s', 8000 - workerOverheadMib, 2); // 8000
    const p2 = doc('p2', 4096, 3); // leased, not running: place() puts it in the 5000 left
    const docs = [p1, s, p2];
    const p = plan(docs, [host('h1', docs, [p1], 5000, { activeLimit: 2 })]);
    expect(p.placed.get(hash('p2'))).toBe('h1');
    expect(p.unplaced.get(hash('s'))).toBe('memory');
    // At s's turn the room was 5000 and a slot; stopping p1 gives 9224.
    expect([...p.waiting]).toEqual([hash('s')]);
    expect(asked(p)).toEqual([['w_p1', hash('s')]]);
  });

  it("two waiting builds don't share a candidate", () => {
    const p1 = doc('p1', 4096, 1);
    const p2 = doc('p2', 4096, 2);
    const p3 = doc('p3', 4096, 3);
    const s1 = sys('s1', 4096, 4);
    const s2 = sys('s2', 4096, 5);
    const docs = [p1, p2, p3, s1, s2];
    const started = inputs({
      startedAt: new Map([
        ['w_p1', 30],
        ['w_p2', 20],
        ['w_p3', 10],
      ]),
    });
    const p = plan(docs, [host('h1', docs, [p1, p2, p3], 0)], NOW, started);
    expect([...p.waiting].sort()).toEqual([hash('s1'), hash('s2')].sort());
    expect(asked(p)).toEqual([
      ['w_p1', hash('s1')],
      ['w_p2', hash('s2')],
    ]);
    // One candidate only: the first system-wide build gets it, the second is not waiting.
    const one = plan([p1, s1, s2], [host('h1', [p1, s1, s2], [p1], 0)], NOW, started);
    expect([...one.waiting]).toEqual([hash('s1')]);
    expect(asked(one)).toEqual([['w_p1', hash('s1')]]);
  });

  it('asks nothing once the system-wide lease is gone', () => {
    const p1 = doc('p1', 4096, 1);
    const docs = (until: number) => [p1, sys('s', 4096, 2, until)];
    const hosts = (d: TemplateDoc[]) => [host('h1', d, [p1], 0)];
    expect(asked(plan(docs(200), hosts(docs(200))))).toEqual([['w_p1', hash('s')]]);
    const p = plan(docs(50), hosts(docs(50)));
    expect([p.waiting.size, p.preempt.size]).toEqual([0, 0]);
  });

  it('a re-ask keeps the first ask time; an unanswered ask ages out and backs its worker off', () => {
    expect(PREEMPT_ASK_TTL_S).toBe(60);
    const reg = new HostRegistry();
    reg.ask('w_a', { for: hash('s'), host: 'h1', at: 100 });
    // The next poll's re-ask, for the same build: the ask still dates from 100.
    reg.ask('w_a', { for: hash('s'), host: 'h1', at: 150 });
    expect(reg.askedFor('w_a', 100 + PREEMPT_ASK_TTL_S)).toBe(hash('s'));
    expect(reg.preemptInputs(100 + PREEMPT_ASK_TTL_S).busyUntil.has('w_a')).toBe(false);
    // Never answered (an older agent ignores `preempt`): past the TTL it stops counting, and the
    // worker is backed off as a busy one is.
    const late = 101 + PREEMPT_ASK_TTL_S;
    expect(reg.askedFor('w_a', late)).toBeUndefined();
    expect(reg.preemptInputs(late).busyUntil.get('w_a')).toBe(late + PREEMPT_BUSY_S);
    // A slow stop still names the build it made room for.
    expect(reg.madeRoomFor('w_a')).toBe(hash('s'));
    // Asked again after the back-off: a new ask, aged from then.
    reg.ask('w_a', { for: hash('s'), host: 'h1', at: 300 });
    expect(reg.askedFor('w_a', 300 + PREEMPT_ASK_TTL_S)).toBe(hash('s'));
    // An ask for another build starts its own time.
    reg.ask('w_a', { for: hash('t'), host: 'h1', at: 350 });
    expect(reg.askedFor('w_a', 350 + PREEMPT_ASK_TTL_S)).toBe(hash('t'));
  });

  it('a plan that no longer lists an ask drops it, per host', () => {
    const reg = new HostRegistry();
    reg.ask('w_b', { for: hash('s'), host: 'h1', at: 100 });
    reg.ask('w_c', { for: hash('s'), host: 'h2', at: 100 });
    reg.dropAsksNotIn('h1', new Set());
    expect(reg.askedFor('w_b', 100)).toBeUndefined();
    expect(reg.madeRoomFor('w_b')).toBeUndefined();
    expect(reg.askedFor('w_c', 100)).toBe(hash('s'));
  });

  it('the host registry keeps the start times, the marks and the pending asks', () => {
    const reg = new HostRegistry();
    reg.markAttached('w_a', 10);
    reg.markPreempted('w_a', 20);
    reg.markBusy('w_b', 30);
    reg.ask('w_a', { for: hash('s'), host: 'h1', at: 20 });
    const inp = reg.preemptInputs(40);
    expect(inp.startedAt.get('w_a')).toBe(10);
    expect(inp.preemptedAt.get('w_a')).toBe(20);
    expect(inp.busyUntil.get('w_b')).toBe(30 + PREEMPT_BUSY_S);
    expect(reg.askedFor('w_a', 40)).toBe(hash('s'));
    expect(reg.askedFor('w_b', 40)).toBeUndefined();
    reg.markSessionUse(hash('a'), 'w_a', 100);
    expect([...reg.preemptInputs(40).sessionWorkers]).toEqual(['w_a']);
    // Marks past their window are dropped; a preemption mark once its worker started again.
    let later = reg.preemptInputs(20 + PREEMPT_FLAP_S + 1);
    expect([later.preemptedAt.has('w_a'), later.busyUntil.has('w_b')]).toEqual([true, false]);
    reg.markAttached('w_a', 30);
    later = reg.preemptInputs(20 + PREEMPT_FLAP_S + 1);
    expect(later.preemptedAt.has('w_a')).toBe(false);
  });
});
