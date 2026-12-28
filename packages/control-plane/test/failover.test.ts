import { nextTurn, until } from '@moca/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { LIVE_V, MemoryBuildOwners, type BuildOwner } from '../src/build-owner.js';
import {
  DRAIN_HOLDS,
  drainDecisions,
  FAILOVER_SWEEP_MS,
  FailoverMemory,
  HOST_SILENT_S,
  orphanDecisions,
  orphanPlan,
  siblingsOwned,
  spentMoves,
  startFailoverSweep,
  sweepFailover,
  targetOf,
  targetsOf,
  type HostLive,
} from '../src/failover.js';
import {
  MemoryHostFenceStore,
  type FenceReport,
  type HostRecord,
  type SharedRoot,
} from '../src/host-fence.js';
import { HostRegistry, workerIdOf, type HostState } from '../src/host-handlers.js';
import {
  TEMPLATE_DOC_SCHEMA,
  type TemplateBuild,
  type TemplateDoc,
} from '../src/template-catalog.js';
import { makeDeps, NOW_MS, type TestDeps } from './helpers/deps.js';

const BUILD = `sha256:${'a'.repeat(64)}`;
const NOW_S = NOW_MS / 1000;
/** The defaults give T_fence = max(300 + 6, 40 + 30 + 60 + max(60, 20)) + 30 = 336 s. */
const FENCE: Required<FenceReport> = {
  sessionTimeoutS: 60,
  sessionAutocloseS: 300,
  blocklistOnTimeout: true,
  selfFenceS: 60,
  fsyncS: 30,
  detectS: 40,
  flushS: 60,
  freezeS: 6,
  stopWatchS: 20,
};
const FENCE_MS = 336_000;
const LIVE_S = 90;
/** The relay version mark a record keeps after crashed()'s attach and detach (relayCurrent). */
const CURRENT = { liveV: 2, liveVAt: NOW_MS - 3_600_000 };

/** A shared root the agent reports healthy (plan 4b D11). */
const OK: SharedRoot = { state: 'ok', since: NOW_S - 3600 };

/** A shared host's record: its fence block and, unless null, its sharedRoot (ok by default). */
const shared = (
  at: number,
  fence: FenceReport = FENCE,
  sharedRoot: SharedRoot | null = OK,
): HostRecord => ({
  at,
  shared: true,
  fence,
  ...(sharedRoot ? { sharedRoot } : {}),
});

/** Template t1 with one registered build of BUILD, built by host-a, a copy assigned to host-b. */
function docOf(over: Partial<TemplateBuild> = {}): TemplateDoc {
  return {
    schema: TEMPLATE_DOC_SCHEMA,
    id: 't1',
    owner: 'github:1',
    visibility: 'private',
    description: '',
    tags: {},
    createdAt: NOW_S,
    builds: [
      {
        handle: `b-${'1'.repeat(26)}`,
        buildId: BUILD,
        status: 'registered',
        profile: 'default',
        worker: 't1_b1',
        spec: { tools: [] },
        createdAt: NOW_S,
        claim: { host: 'host-a', at: NOW_S },
        copies: { 'host-b': { at: NOW_S } },
        ...over,
      },
    ],
  };
}

const view = (over: Partial<HostLive> = {}): HostLive => ({
  at: NOW_S,
  holds: { [BUILD]: 't1' },
  running: 0,
  shared: true,
  sharedRoot: OK,
  ...over,
});

/** The pure inputs: host-a owns BUILD and went silent 61 s ago; host-b is fresh and holds a copy. */
function input(
  over: {
    owner?: Partial<BuildOwner>;
    records?: Record<string, HostRecord>;
    malformed?: string[];
    docs?: TemplateDoc[];
    live?: Record<string, HostLive>;
    nowMs?: number;
    startedMs?: number;
    draining?: string[];
  } = {},
) {
  // The owner's relay has the live-lost drop (relayCurrent): liveV 2, its liveVAt the record's liveAt.
  const owner: BuildOwner = { host: 'host-a', epoch: 0, liveV: 2, ...over.owner };
  if (owner.liveAt !== undefined && !Object.hasOwn(over.owner ?? {}, 'liveVAt'))
    owner.liveVAt = owner.liveAt;
  return {
    owners: new Map([[BUILD, owner]]),
    hosts: {
      records: new Map(
        Object.entries(over.records ?? { 'host-a': shared(NOW_S - 61), 'host-b': shared(NOW_S) }),
      ),
      malformed: over.malformed ?? [],
    },
    docs: over.docs ?? [docOf()],
    live: new Map(Object.entries(over.live ?? { 'host-b': view() })),
    nowMs: over.nowMs ?? NOW_MS,
    silentS: HOST_SILENT_S,
    liveS: LIVE_S,
    marginS: 30,
    // A sweep running for an hour: past its start-up grace.
    startedMs: over.startedMs ?? NOW_MS - 3_600_000,
    draining: new Set(over.draining ?? []),
  };
}

describe('orphanDecisions (host failover §6.4)', () => {
  it('a silent shared owner with no live marker is marked, then waits T_fence, then moves', () => {
    expect(orphanDecisions(input())).toEqual([
      { kind: 'mark', buildId: BUILD, epoch: 0 },
      { kind: 'wait', buildId: BUILD, until: NOW_MS + FENCE_MS },
    ]);
    const orphanAt = NOW_MS;
    const at = (nowMs: number) => ({
      nowMs,
      records: { 'host-a': shared(NOW_S - 61), 'host-b': shared(Math.floor(nowMs / 1000)) },
      live: { 'host-b': view({ at: Math.floor(nowMs / 1000) }) },
    });
    expect(orphanDecisions(input({ owner: { orphanAt }, ...at(orphanAt + FENCE_MS - 1) }))).toEqual(
      [{ kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS }],
    );
    expect(orphanDecisions(input({ owner: { orphanAt }, ...at(orphanAt + FENCE_MS) }))).toEqual([
      { kind: 'move', buildId: BUILD, epoch: 0, to: 'host-b', orphanAt },
    ]);
  });

  it('never moves on the tick that marks, even with a T_fence of 0', () => {
    const zero = {
      ...FENCE,
      sessionAutocloseS: 0,
      selfFenceS: 0,
      fsyncS: 0,
      detectS: 0,
      flushS: 0,
      freezeS: 0,
      stopWatchS: 0,
    };
    const records = { 'host-a': shared(NOW_S - 61, zero), 'host-b': shared(NOW_S, zero) };
    expect(orphanDecisions({ ...input({ records }), marginS: 0 })).toEqual([
      { kind: 'mark', buildId: BUILD, epoch: 0 },
      { kind: 'wait', buildId: BUILD, until: NOW_MS },
    ]);
  });

  it('the move uses the persisted orphanAt and the record epoch', () => {
    const orphanAt = NOW_MS - FENCE_MS;
    expect(orphanDecisions(input({ owner: { epoch: 3, orphanAt } }))).toEqual([
      { kind: 'move', buildId: BUILD, epoch: 3, to: 'host-b', orphanAt },
    ]);
  });

  it("the silence boundary: 60 s since the owner's last inventory is not silent, 60.001 s is", () => {
    const records = { 'host-a': shared(NOW_S - HOST_SILENT_S), 'host-b': shared(NOW_S) };
    expect(orphanDecisions(input({ records }))).toEqual([]);
    expect(orphanDecisions(input({ records, nowMs: NOW_MS + 1 })).map((d) => d.kind)).toEqual([
      'mark',
      'wait',
    ]);
  });

  it('the live-marker boundary: a marker under SH_OWNER_LIVE_SECONDS old holds off the mark', () => {
    expect(orphanDecisions(input({ owner: { liveAt: NOW_MS - LIVE_S * 1000 + 1 } }))).toEqual([]);
    expect(
      orphanDecisions(input({ owner: { liveAt: NOW_MS - LIVE_S * 1000 } })).map((d) => d.kind),
    ).toEqual(['mark', 'wait']);
  });

  it('a fresh owner or a live marker clears a mark; with no mark there is nothing to clear', () => {
    const fresh = { 'host-a': shared(NOW_S - 5), 'host-b': shared(NOW_S) };
    expect(orphanDecisions(input({ records: fresh, owner: { orphanAt: NOW_MS - 1 } }))).toEqual([
      { kind: 'clear', buildId: BUILD, epoch: 0 },
    ]);
    expect(orphanDecisions(input({ records: fresh }))).toEqual([]);
    expect(
      orphanDecisions(input({ owner: { orphanAt: NOW_MS - 1, epoch: 2, liveAt: NOW_MS - 1000 } })),
    ).toEqual([{ kind: 'clear', buildId: BUILD, epoch: 2 }]);
  });

  it("the owner's in-memory inventory counts: a failed Redis write does not make it silent", () => {
    expect(
      orphanDecisions(
        input({
          owner: { orphanAt: NOW_MS - FENCE_MS },
          live: { 'host-a': view({ at: NOW_S }), 'host-b': view() },
        }),
      ),
    ).toEqual([{ kind: 'clear', buildId: BUILD, epoch: 0 }]);
  });

  it('within silentS of the sweep start a silent owner is not marked, and a mark is kept: its wait or stuck, never a move', () => {
    const startedMs = NOW_MS - HOST_SILENT_S * 1000;
    expect(orphanDecisions(input({ startedMs }))).toEqual([]);
    // Marked before the start (#1453): the state the mint and the create answer, past until too.
    const orphanAt = NOW_MS - FENCE_MS;
    expect(orphanDecisions(input({ startedMs, owner: { orphanAt } }))).toEqual([
      { kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS },
    ]);
    // The fence's and the relay's refusals read from Redis: stuck as past the grace.
    expect(
      orphanDecisions(
        input({
          startedMs,
          owner: { orphanAt },
          records: { 'host-a': shared(NOW_S - 61, { ...FENCE, blocklistOnTimeout: false }) },
        }),
      ),
    ).toEqual([{ kind: 'stuck', buildId: BUILD, reason: 'blocklist_off' }]);
    expect(orphanDecisions(input({ startedMs, owner: { orphanAt, liveV: undefined } }))).toEqual([
      { kind: 'stuck', buildId: BUILD, reason: 'relay_too_old' },
    ]);
    // The target is not: no host has reported to this process yet, so the grace reads a wait.
    expect(orphanDecisions(input({ startedMs, owner: { orphanAt }, live: {} }))).toEqual([
      { kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS },
    ]);
    expect(
      orphanDecisions(input({ startedMs: NOW_MS - HOST_SILENT_S * 1000 - 1 })).map((d) => d.kind),
    ).toEqual(['mark', 'wait']);
    // A reporting owner is cleared in the grace too: that needs no listening time.
    const fresh = { 'host-a': shared(NOW_S - 5), 'host-b': shared(NOW_S) };
    expect(
      orphanDecisions(input({ startedMs: NOW_MS, records: fresh, owner: { orphanAt: 1 } })),
    ).toEqual([{ kind: 'clear', buildId: BUILD, epoch: 0 }]);
  });

  it('a build on an unshared owner is never orphaned, and a mark left on it is cleared', () => {
    const records = { 'host-a': { at: NOW_S - 9999 }, 'host-b': shared(NOW_S) };
    expect(orphanDecisions(input({ records }))).toEqual([]);
    expect(orphanDecisions(input({ records, owner: { orphanAt: NOW_MS - 1 } }))).toEqual([
      { kind: 'clear', buildId: BUILD, epoch: 0 },
    ]);
    // A fence block without `shared` is not enough.
    const fenceOnly = { 'host-a': { at: NOW_S - 9999, fence: FENCE }, 'host-b': shared(NOW_S) };
    expect(orphanDecisions(input({ records: fenceOnly }))).toEqual([]);
  });

  it('an owner with no record, or a malformed one, gets no decision, even with a mark', () => {
    expect(orphanDecisions(input({ records: { 'host-b': shared(NOW_S) } }))).toEqual([]);
    expect(
      orphanDecisions(
        input({ records: { 'host-b': shared(NOW_S) }, owner: { orphanAt: NOW_MS - FENCE_MS } }),
      ),
    ).toEqual([]);
    expect(
      orphanDecisions(
        input({
          records: { 'host-b': shared(NOW_S) },
          malformed: ['host-a'],
          owner: { orphanAt: NOW_MS - FENCE_MS },
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    ['incomplete', { 'host-b': shared(NOW_S, { ...FENCE, flushS: undefined }) }],
    ['blocklist_off', { 'host-b': shared(NOW_S, { ...FENCE, blocklistOnTimeout: false }) }],
    ['fsync_not_below_timeout', { 'host-b': shared(NOW_S, { ...FENCE, fsyncS: 60 }) }],
  ] as const)('stuck %s when the fence refuses: nothing moves', (reason, b) => {
    const records = { 'host-a': shared(NOW_S - 61), ...b } as Record<string, HostRecord>;
    expect(orphanDecisions(input({ records }))).toEqual([
      { kind: 'mark', buildId: BUILD, epoch: 0 },
      { kind: 'stuck', buildId: BUILD, reason },
    ]);
    expect(
      orphanDecisions(input({ records, owner: { orphanAt: NOW_MS - 10 * FENCE_MS } })),
    ).toEqual([{ kind: 'stuck', buildId: BUILD, reason }]);
  });

  it('stuck incomplete when another host record is malformed', () => {
    expect(
      orphanDecisions(input({ malformed: ['host-c'], owner: { orphanAt: NOW_MS - FENCE_MS } })),
    ).toEqual([{ kind: 'stuck', buildId: BUILD, reason: 'incomplete' }]);
  });

  it('stuck no_report cannot arise for a shared owner (its own record counts), so the fence answers first', () => {
    // The owner's own shared record with no block reads incomplete, never a shorter wait.
    const records = {
      'host-a': { at: NOW_S - 61, shared: true as const },
      'host-b': shared(NOW_S),
    };
    expect(orphanDecisions(input({ records, owner: { orphanAt: NOW_MS - FENCE_MS } }))).toEqual([
      { kind: 'stuck', buildId: BUILD, reason: 'incomplete' },
    ]);
  });

  it('stuck no_failover_target when no other fresh host qualifies, during the wait and after it', () => {
    expect(orphanDecisions(input({ live: {} }))).toEqual([
      { kind: 'mark', buildId: BUILD, epoch: 0 },
      { kind: 'stuck', buildId: BUILD, reason: 'no_failover_target' },
    ]);
    expect(orphanDecisions(input({ live: {}, owner: { orphanAt: NOW_MS - FENCE_MS } }))).toEqual([
      { kind: 'stuck', buildId: BUILD, reason: 'no_failover_target' },
    ]);
  });

  it("stuck relay_too_old, never a move, unless the record shows the owner's relay drops a session whose live writes fail", () => {
    const stuck = { kind: 'stuck', buildId: BUILD, reason: 'relay_too_old' };
    for (const owner of [
      // No live write from this release since the record was made: fails closed.
      { liveV: undefined },
      { liveV: 1 },
      // An older relay's live write came last: it kept liveV, but liveAt is not liveVAt.
      { liveAt: NOW_MS - 100_000, liveVAt: NOW_MS - 200_000 },
    ]) {
      expect(orphanDecisions(input({ owner }))).toEqual([
        { kind: 'mark', buildId: BUILD, epoch: 0 },
        stuck,
      ]);
      const late = { ...owner, orphanAt: NOW_MS - 10 * FENCE_MS };
      expect(orphanDecisions(input({ owner: late }))).toEqual([stuck]);
    }
    // The marker cleared by a clean detach, the mark kept: the relay that wrote it last is current.
    const orphanAt = NOW_MS - FENCE_MS;
    expect(
      orphanDecisions(input({ owner: { liveV: 2, liveVAt: NOW_MS - 3_600_000, orphanAt } })),
    ).toEqual([{ kind: 'move', buildId: BUILD, epoch: 0, to: 'host-b', orphanAt }]);
  });

  describe('an owner that reports its own shared root stale, unreachable or recovering is lost (plan 4b D12)', () => {
    const root = (state: SharedRoot['state']): SharedRoot => ({ state, since: NOW_S - 30 });
    /** host-a reporting fresh (5 s ago) with this shared root; host-b fresh and ok. */
    const reporting = (r: SharedRoot | null, atS = NOW_S - 5) => ({
      'host-a': shared(atS, FENCE, r),
      'host-b': shared(NOW_S),
    });

    it.each(['stale', 'unreachable', 'recovering'] as const)(
      'a fresh owner reporting %s is marked, waits the full T_fence from the mark, then moves',
      (state) => {
        const records = reporting(root(state));
        expect(orphanDecisions(input({ records }))).toEqual([
          { kind: 'mark', buildId: BUILD, epoch: 0, root: state },
          { kind: 'wait', buildId: BUILD, until: NOW_MS + FENCE_MS },
        ]);
        // The report starts the clock; it does not shorten it.
        const orphanAt = NOW_MS;
        const at = (nowMs: number) => {
          const s = Math.floor(nowMs / 1000);
          return {
            nowMs,
            records: reporting(root(state), s - 5),
            live: { 'host-b': view({ at: s }) },
          };
        };
        expect(
          orphanDecisions(input({ owner: { orphanAt }, ...at(orphanAt + FENCE_MS - 1) })),
        ).toEqual([{ kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS }]);
        expect(orphanDecisions(input({ owner: { orphanAt }, ...at(orphanAt + FENCE_MS) }))).toEqual(
          [{ kind: 'move', buildId: BUILD, epoch: 0, to: 'host-b', orphanAt }],
        );
      },
    );

    it.each(['stale', 'unreachable'] as const)(
      "a fresh owner reporting %s is still stuck on the fence's refusal, never a move",
      (state) => {
        const orphanAt = NOW_MS - 10 * FENCE_MS;
        for (const [reason, fence] of [
          ['incomplete', { ...FENCE, freezeS: undefined }],
          ['incomplete', { ...FENCE, stopWatchS: undefined }],
          ['blocklist_off', { ...FENCE, blocklistOnTimeout: false }],
        ] as const) {
          const records = {
            'host-a': shared(NOW_S - 5, fence, root(state)),
            'host-b': shared(NOW_S),
          };
          expect(orphanDecisions(input({ records })), reason).toEqual([
            { kind: 'mark', buildId: BUILD, epoch: 0, root: state },
            { kind: 'stuck', buildId: BUILD, reason },
          ]);
          expect(orphanDecisions(input({ records, owner: { orphanAt } })), reason).toEqual([
            { kind: 'stuck', buildId: BUILD, reason },
          ]);
        }
      },
    );

    it.each(['stale', 'unreachable'] as const)(
      'a fresh owner reporting %s is stuck relay_too_old without a live write from this release',
      (state) => {
        const records = reporting(root(state));
        const stuck = { kind: 'stuck', buildId: BUILD, reason: 'relay_too_old' };
        for (const owner of [{ liveV: undefined }, { liveV: 1 }]) {
          expect(orphanDecisions(input({ records, owner }))).toEqual([
            { kind: 'mark', buildId: BUILD, epoch: 0, root: state },
            stuck,
          ]);
          const late = { ...owner, orphanAt: NOW_MS - 10 * FENCE_MS };
          expect(orphanDecisions(input({ records, owner: late }))).toEqual([stuck]);
        }
      },
    );

    it('a live marker still holds off the mark: the gated workers must have detached', () => {
      const records = reporting(root('stale'));
      expect(orphanDecisions(input({ records, owner: { liveAt: NOW_MS - 1000 } }))).toEqual([]);
    });

    it('ok, unknown or no sharedRoot with freezeS is not lost while the owner reports', () => {
      for (const r of [root('ok'), root('unknown'), null])
        expect(orphanDecisions(input({ records: reporting(r) })), String(r?.state)).toEqual([]);
    });

    it('recovering is lost: a mark at once, and a mark from unreachable keeps its wait (release gate 2026-12-28)', () => {
      expect(orphanDecisions(input({ records: reporting(root('recovering')) }))).toEqual([
        { kind: 'mark', buildId: BUILD, epoch: 0, root: 'recovering' },
        { kind: 'wait', buildId: BUILD, until: NOW_MS + FENCE_MS },
      ]);
      // A remount that keeps failing: the host alternates unreachable and recovering; the wait runs on.
      const orphanAt = NOW_MS - 100_000;
      expect(
        orphanDecisions(input({ records: reporting(root('recovering')), owner: { orphanAt } })),
      ).toEqual([{ kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS }]);
    });

    it('an unknown, recovering or ok owner that goes silent is still lost by its silence', () => {
      for (const r of [root('recovering'), root('unknown'), null])
        expect(
          orphanDecisions(input({ records: reporting(r, NOW_S - 61) })),
          String(r?.state),
        ).toEqual([
          { kind: 'mark', buildId: BUILD, epoch: 0 },
          { kind: 'wait', buildId: BUILD, until: NOW_MS + FENCE_MS },
        ]);
    });

    it('ok again clears the mark', () => {
      const orphanAt = NOW_MS - 100_000;
      expect(
        orphanDecisions(input({ records: reporting(root('stale')), owner: { orphanAt } })),
      ).toEqual([{ kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS }]);
      expect(
        orphanDecisions(input({ records: reporting(root('ok')), owner: { orphanAt } })),
      ).toEqual([{ kind: 'clear', buildId: BUILD, epoch: 0 }]);
    });

    it('an unshared owner reporting stale is not lost', () => {
      const records = {
        'host-a': { at: NOW_S - 5, sharedRoot: root('stale') },
        'host-b': shared(NOW_S),
      };
      expect(orphanDecisions(input({ records }))).toEqual([]);
    });

    it('the newer report counts, by at: the in-memory view over an older persisted record, and back', () => {
      // Persisted stale 5 s ago; the in-memory inventory of now says ok (its Redis write failed).
      expect(
        orphanDecisions(
          input({
            records: reporting(root('stale'), NOW_S - 5),
            live: { 'host-a': view({ at: NOW_S, sharedRoot: root('ok') }), 'host-b': view() },
          }),
        ),
      ).toEqual([]);
      // Persisted ok 5 s ago; the in-memory inventory of now says stale.
      expect(
        orphanDecisions(
          input({
            records: reporting(root('ok'), NOW_S - 5),
            live: { 'host-a': view({ at: NOW_S, sharedRoot: root('stale') }), 'host-b': view() },
          }),
        ).map((d) => d.kind),
      ).toEqual(['mark', 'wait']);
      // The persisted record is the newer (another replica heard it): it wins over this view.
      expect(
        orphanDecisions(
          input({
            records: reporting(root('stale'), NOW_S),
            live: { 'host-a': view({ at: NOW_S - 5, sharedRoot: root('ok') }), 'host-b': view() },
          }),
        ).map((d) => d.kind),
      ).toEqual(['mark', 'wait']);
      // A newer in-memory view without sharedRoot (an older agent) is not lost by report.
      expect(
        orphanDecisions(
          input({
            records: reporting(root('stale'), NOW_S - 5),
            live: { 'host-a': view({ at: NOW_S, sharedRoot: undefined }), 'host-b': view() },
          }),
        ),
      ).toEqual([]);
    });

    it('within the start-up grace a fresh stale, unreachable or recovering report is marked at once, a silent owner is not', () => {
      // The grace answers silence (nobody listened), not a report: the report starts the full wait.
      const startedMs = NOW_MS - HOST_SILENT_S * 1000;
      for (const state of ['stale', 'unreachable', 'recovering'] as const) {
        const d = orphanDecisions(input({ records: reporting(root(state)), startedMs }));
        expect(d).toEqual([
          { kind: 'mark', buildId: BUILD, epoch: 0, root: state },
          { kind: 'wait', buildId: BUILD, until: NOW_MS + FENCE_MS },
        ]);
      }
      // The same owner, silent with a stale last report: no mark in the grace.
      expect(
        orphanDecisions(input({ records: reporting(root('stale'), NOW_S - 61), startedMs })),
      ).toEqual([]);
    });
  });

  describe('the target', () => {
    const after = { owner: { orphanAt: NOW_MS - FENCE_MS } };
    const target = (over: Parameters<typeof input>[0]) => {
      const d = orphanDecisions(input({ ...after, ...over }));
      return d[0]!.kind === 'move' ? (d[0] as { to: string }).to : d[0]!.kind;
    };
    const records = (...hosts: string[]) =>
      Object.fromEntries([
        ['host-a', shared(NOW_S - 61)],
        ...hosts.map((h) => [h, shared(NOW_S)] as const),
      ]);

    it('an assignee holding its copy is a target; one assigned a copy it does not hold is not', () => {
      expect(target({})).toBe('host-b');
      expect(target({ live: { 'host-b': view({ holds: {} }) } })).toBe('stuck');
    });

    it('a copy still in progress or failed, on the only other host, is no target', () => {
      // In progress: assigned, not yet held. Failed and not landed: the same, with its failure.
      expect(target({ live: { 'host-b': view({ holds: {} }) } })).toBe('stuck');
      const failed = { code: 'copy_failed' as const, reason: 'x', at: NOW_S };
      expect(
        target({
          docs: [docOf({ copies: { 'host-b': { at: NOW_S, failed } } })],
          live: { 'host-b': view({ holds: {} }) },
        }),
      ).toBe('stuck');
      // A failure kept after a retry that landed (held) does not refuse, as the worker token's rule.
      expect(target({ docs: [docOf({ copies: { 'host-b': { at: NOW_S, failed } } })] })).toBe(
        'host-b',
      );
    });

    it('an incompatible copy is no target, held or not', () => {
      const failed = { code: 'incompatible' as const, reason: 'probe', at: NOW_S };
      expect(target({ docs: [docOf({ copies: { 'host-b': { at: NOW_S, failed } } })] })).toBe(
        'stuck',
      );
    });

    it('a holder with no copy assignment is no target; the builder is one without', () => {
      expect(target({ docs: [docOf({ copies: {} })] })).toBe('stuck');
      // The builder is host-c; host-a owns it (moved there earlier), and host-c needs no copy entry.
      expect(
        target({
          docs: [docOf({ claim: { host: 'host-c', at: NOW_S }, copies: {} })],
          records: records('host-c'),
          live: { 'host-c': view() },
        }),
      ).toBe('host-c');
    });

    it('the owner itself is never the target', () => {
      expect(target({ live: { 'host-a': view({ at: NOW_S - 61 }) } })).toBe('stuck');
    });

    it('a target must be fresh: an inventory 60 s old is not', () => {
      expect(target({ live: { 'host-b': view({ at: NOW_S - HOST_SILENT_S }) } })).toBe('stuck');
      expect(target({ live: { 'host-b': view({ at: NOW_S - HOST_SILENT_S + 1 }) } })).toBe(
        'host-b',
      );
    });

    it('a target must be shared, in its view and in its persisted record with a fence block', () => {
      expect(target({ live: { 'host-b': view({ shared: false }) } })).toBe('stuck');
      expect(
        target({
          records: { 'host-a': shared(NOW_S - 61), 'host-b': { at: NOW_S, fence: FENCE } },
        }),
      ).toBe('stuck');
      expect(target({ records: { 'host-a': shared(NOW_S - 61) } })).toBe('stuck');
    });

    it('a retired build has no target', () => {
      expect(target({ docs: [docOf({ status: 'retired' })] })).toBe('stuck');
    });

    /** The decision's target, or its stuck reason. */
    const why = (over: Parameters<typeof input>[0]) => {
      const d = orphanDecisions(input({ ...after, ...over }))[0]!;
      return d.kind === 'move' ? d.to : d.kind === 'stuck' ? d.reason : d.kind;
    };
    const rooted = (r: SharedRoot | null, liveRoot: SharedRoot | undefined = OK) => ({
      records: { 'host-a': shared(NOW_S - 61), 'host-b': shared(NOW_S, FENCE, r) },
      live: { 'host-b': view({ sharedRoot: liveRoot }) },
    });

    it('a target must report sharedRoot ok (plan 4b D12)', () => {
      expect(why(rooted(OK))).toBe('host-b');
      for (const state of ['stale', 'unreachable', 'recovering', 'unknown'] as const)
        expect(why(rooted({ state, since: NOW_S }, { state, since: NOW_S })), state).toBe(
          'target_shared_root_not_ok',
        );
    });

    it('a target with freezeS and no sharedRoot is unknown, no target', () => {
      expect(why(rooted(null, undefined))).toBe('target_shared_root_not_ok');
    });

    it("the target's newer report counts, by at", () => {
      // Persisted ok; this process heard stale since.
      expect(
        why({
          records: { 'host-a': shared(NOW_S - 61), 'host-b': shared(NOW_S - 5) },
          live: { 'host-b': view({ sharedRoot: { state: 'stale', since: NOW_S } }) },
        }),
      ).toBe('target_shared_root_not_ok');
      // Persisted stale; this process heard ok since.
      expect(
        why({
          records: {
            'host-a': shared(NOW_S - 61),
            'host-b': shared(NOW_S - 5, FENCE, { state: 'stale', since: NOW_S - 5 }),
          },
        }),
      ).toBe('host-b');
    });

    it('no_failover_target when no host holds it, whatever the roots; not ok only when one does', () => {
      expect(
        why({ ...rooted({ state: 'stale', since: NOW_S }), docs: [docOf({ copies: {} })] }),
      ).toBe('no_failover_target');
      expect(why({ live: {} })).toBe('no_failover_target');
    });

    it('a not-ok holder is passed over for an ok one', () => {
      const copies = { 'host-b': { at: NOW_S }, 'host-c': { at: NOW_S } };
      expect(
        why({
          docs: [docOf({ copies })],
          records: {
            'host-a': shared(NOW_S - 61),
            'host-b': shared(NOW_S, FENCE, { state: 'unreachable', since: NOW_S }),
            'host-c': shared(NOW_S),
          },
          live: { 'host-b': view(), 'host-c': view({ running: 3 }) },
        }),
      ).toBe('host-c');
    });

    it('a draining host is never the target (plan 4c D2); another holder takes the build', () => {
      expect(why({ draining: ['host-b'] })).toBe('no_failover_target');
      // host-b would win the tie (fewer running); draining, host-c is picked.
      const copies = { 'host-b': { at: NOW_S }, 'host-c': { at: NOW_S } };
      const over = {
        docs: [docOf({ copies })],
        records: records('host-b', 'host-c'),
        live: { 'host-b': view(), 'host-c': view({ running: 3 }) },
      };
      expect(target(over)).toBe('host-b');
      expect(target({ ...over, draining: ['host-b'] })).toBe('host-c');
      // The exported rule itself, as drainDecisions and the release call it.
      const i = input({ ...over, draining: ['host-b'] });
      expect(
        targetOf(
          BUILD,
          'host-a',
          i.docs,
          i.live,
          i.hosts.records,
          NOW_MS,
          HOST_SILENT_S,
          i.draining,
        ),
      ).toEqual({ to: 'host-c' });
      expect(
        targetOf(
          BUILD,
          'host-a',
          i.docs,
          i.live,
          i.hosts.records,
          NOW_MS,
          HOST_SILENT_S,
          new Set(['host-b', 'host-c']),
        ),
      ).toEqual({ stuck: 'no_failover_target' });
    });

    it('ties go to the fewest workers running, then the host id', () => {
      const copies = { 'host-b': { at: NOW_S }, 'host-c': { at: NOW_S }, 'host-d': { at: NOW_S } };
      const docs = [docOf({ copies })];
      const recs = records('host-b', 'host-c', 'host-d');
      expect(
        target({
          docs,
          records: recs,
          live: {
            'host-d': view({ running: 1 }),
            'host-c': view({ running: 1 }),
            'host-b': view({ running: 2 }),
          },
        }),
      ).toBe('host-c');
      expect(
        target({
          docs,
          records: recs,
          live: {
            'host-d': view(),
            'host-c': view({ running: 1 }),
            'host-b': view({ running: 2 }),
          },
        }),
      ).toBe('host-d');
    });
  });
});

/** A host's in-memory state as an inventory sets it, with the given holds and running builds. */
const hostState = (
  at: number,
  holds: Record<string, string>,
  running: string[] = [],
): HostState => ({
  at,
  holds,
  running,
  limits: {
    activeLimit: 4,
    idleLimitSeconds: 600,
    buildConcurrency: 1,
    diskFreeGb: 100,
    diskFloorGb: 10,
    agentInstall: false,
    shared: true,
  },
  sharedRoot: OK,
});

describe('the failover sweep', () => {
  let errors: MockInstance<typeof console.error>;
  const lines = () => errors.mock.calls.map((c) => String(c[0]));
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    errors.mockRestore();
    vi.useRealTimers();
  });

  /** Shared stores, so a second control plane (a replica, or one after a restart) sees the same. */
  function stores() {
    return { owners: new MemoryBuildOwners(), fence: new MemoryHostFenceStore(), docs: [docOf()] };
  }
  type Stores = ReturnType<typeof stores>;

  /** A control plane on the stores, with its own clock, host registry and failover memory. */
  /**
   * `restarted`: this process's sweep starts at startMs (a control-plane start); otherwise it has
   * been running for an hour, past its start-up grace.
   */
  function plane(s: Stores, startMs = NOW_MS, restarted = false) {
    const clock = { ms: startMs };
    const failover = new FailoverMemory();
    failover.startedMs = restarted ? startMs : startMs - 3_600_000;
    const hosts = new HostRegistry();
    const d: TestDeps = makeDeps({
      config: { failover: true, ownerLiveS: LIVE_S, failoverMarginS: 30 },
      buildOwners: s.owners,
      hostFence: s.fence,
      failover,
      templates: { list: async () => s.docs, get: async () => null },
      hosts,
      now: () => clock.ms,
    });
    /** host-b's inventory: fresh now, in memory and in Redis. */
    const inventoryB = async () => {
      const at = Math.floor(clock.ms / 1000);
      hosts.set('host-b', hostState(at, { [BUILD]: 't1' }));
      await s.fence.put('host-b', shared(at));
    };
    return { d, clock, hosts, inventoryB };
  }

  /** host-a built and owns BUILD, last reported at `aAtS`; host-b holds a copy. */
  async function crashed(s: Stores, aAtS = NOW_S - 61) {
    await s.owners.ensure(BUILD, 'host-a');
    // Its worker attached through a relay at this release an hour ago, then detached (CURRENT).
    await s.owners.live(BUILD, 'host-a', 0, NOW_MS - 3_600_000);
    await s.owners.clearLive(BUILD, 'host-a', 0);
    await s.fence.put('host-a', shared(aAtS));
  }

  const audits = (d: TestDeps) => d.logLines.filter((l) => l.decision === 'build_moved');

  it('a full crash cycle: mark, wait T_fence from the first sighting, move once, audit', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS);
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + FENCE_MS });

    clock.ms = NOW_MS + FENCE_MS - 1;
    await inventoryB();
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      host: 'host-a',
      epoch: 0,
      ...CURRENT,
      orphanAt: NOW_MS,
    });
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + FENCE_MS });

    clock.ms = NOW_MS + FENCE_MS;
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
    expect(d.failover!.state(BUILD)).toBeUndefined();
    expect(lines()).toContain(
      `failover: build ${BUILD} moved from host-a to host-b at epoch 1 after 336 s`,
    );
    expect(audits(d)).toEqual([
      expect.objectContaining({
        subject: 'control-plane',
        decision: 'build_moved',
        buildId: BUILD,
        host: 'host-b',
        fromHost: 'host-a',
        ownerEpoch: 1,
      }),
    ]);
    // host-b is the owner now and fresh: nothing more happens.
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
    expect(audits(d)).toHaveLength(1);
  });

  it('does nothing with SH_FAILOVER off', async () => {
    const s = stores();
    await crashed(s);
    const { d, inventoryB } = plane(s);
    d.config = { ...d.config, failover: false };
    await inventoryB();
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-a', epoch: 0, ...CURRENT });
  });

  it('the owner coming back mid-wait: its live write clears the mark and nothing moves', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    await sweepFailover(d);
    clock.ms = NOW_MS + 100_000;
    expect(await s.owners.live(BUILD, 'host-a', 0, clock.ms)).toBe('ok');
    expect((await s.owners.get(BUILD))!.orphanAt).toBeUndefined();
    clock.ms = NOW_MS + 150_000;
    await inventoryB();
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      host: 'host-a',
      epoch: 0,
      liveAt: NOW_MS + 100_000,
      liveEpoch: 0,
      liveV: 2,
      liveVAt: NOW_MS + 100_000,
    });
    expect(d.failover!.state(BUILD)).toBeUndefined();
    // Its relay keeps the marker fresh; past the first sighting's T_fence nothing moves.
    expect(await s.owners.live(BUILD, 'host-a', 0, NOW_MS + FENCE_MS - 10_000)).toBe('ok');
    clock.ms = NOW_MS + FENCE_MS;
    await inventoryB();
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.host).toBe('host-a');
    expect((await s.owners.get(BUILD))!.orphanAt).toBeUndefined();
    expect(d.failover!.state(BUILD)).toBeUndefined();
  });

  it('the owner reporting again clears the mark', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    await sweepFailover(d);
    clock.ms = NOW_MS + 30_000;
    await s.fence.put('host-a', shared(Math.floor(clock.ms / 1000)));
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-a', epoch: 0, ...CURRENT });
    expect(d.failover!.state(BUILD)).toBeUndefined();
  });

  it('a live write landing between the sweep read and its move wins: it cleared the orphan, the move is reset', async () => {
    const s = stores();
    await crashed(s);
    await s.owners.markOrphan(BUILD, 0, NOW_MS - FENCE_MS, LIVE_S * 1000);
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    const move = s.owners.moveMany.bind(s.owners);
    s.owners.moveMany = async (...a) => {
      await s.owners.live(BUILD, 'host-a', 0, clock.ms);
      return move(...a);
    };
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.host).toBe('host-a');
    expect(audits(d)).toEqual([]);
    expect(lines()).toContain(
      `failover: build ${BUILD} not moved: its orphan mark was cleared since it was read; the wait starts again`,
    );
  });

  it('moves the two builds of one worker in one step, or neither (final review I1)', async () => {
    const OTHER = `sha256:${'e'.repeat(64)}`;
    const twin = async (raceOther: boolean) => {
      const s = stores();
      const a = s.docs[0]!;
      s.docs = [
        {
          ...a,
          builds: [
            a.builds[0]!,
            { ...a.builds[0]!, buildId: OTHER, copies: { 'host-b': { at: NOW_S } } },
          ],
        },
      ];
      await crashed(s);
      await s.owners.ensure(OTHER, 'host-a');
      await s.owners.live(OTHER, 'host-a', 0, NOW_MS - 3_600_000);
      await s.owners.clearLive(OTHER, 'host-a', 0);
      for (const id of [BUILD, OTHER])
        await s.owners.markOrphan(id, 0, NOW_MS - FENCE_MS, LIVE_S * 1000);
      const { d, hosts } = plane(s);
      hosts.set('host-b', hostState(NOW_S, { [BUILD]: 't1', [OTHER]: 't1' }));
      await s.fence.put('host-b', shared(NOW_S));
      if (raceOther) {
        // OTHER re-attached and detached cleanly after the read: its orphanAt is gone.
        const moveMany = s.owners.moveMany.bind(s.owners);
        s.owners.moveMany = async (...m) => {
          await s.owners.live(OTHER, 'host-a', 0, NOW_MS);
          await s.owners.clearLive(OTHER, 'host-a', 0);
          return moveMany(...m);
        };
      }
      await sweepFailover(d);
      return { s, d };
    };
    {
      const { s, d } = await twin(false);
      expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
      expect(await s.owners.get(OTHER)).toEqual({ host: 'host-b', epoch: 1 });
      expect(audits(d).map((l) => l.buildId)).toEqual([BUILD, OTHER]);
    }
    {
      const { s, d } = await twin(true);
      expect((await s.owners.get(BUILD))!.host).toBe('host-a');
      expect((await s.owners.get(OTHER))!.host).toBe('host-a');
      expect(audits(d)).toEqual([]);
      expect(d.failover!.state(BUILD)).toBeUndefined();
    }
  });

  it("a won move refuses the old owner's live write (stale)", async () => {
    const s = stores();
    await crashed(s);
    await s.owners.markOrphan(BUILD, 0, NOW_MS - FENCE_MS, LIVE_S * 1000);
    const { d, inventoryB } = plane(s);
    await inventoryB();
    await sweepFailover(d);
    expect(await s.owners.live(BUILD, 'host-a', 0, NOW_MS)).toBe('stale');
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
  });

  it('two sweeps on the same stores in one tick: one mark stands, and only one move lands', async () => {
    const s = stores();
    await crashed(s);
    const one = plane(s);
    const two = plane(s, NOW_MS + 1);
    await one.inventoryB();
    await two.inventoryB();
    await Promise.all([sweepFailover(one.d), sweepFailover(two.d)]);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS);
    one.clock.ms = two.clock.ms = NOW_MS + FENCE_MS;
    await one.inventoryB();
    await two.inventoryB();
    await Promise.all([sweepFailover(one.d), sweepFailover(two.d)]);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
    expect([...audits(one.d), ...audits(two.d)]).toHaveLength(1);
    expect(lines().filter((l) => l.includes('answered stale'))).toHaveLength(1);
    // The replica whose move was stale keeps no imminent wait for a build already moved.
    expect(one.d.failover!.state(BUILD)).toBeUndefined();
    expect(two.d.failover!.state(BUILD)).toBeUndefined();
  });

  it('a restart keeps orphanAt: the wait runs from the first sighting, not the restart', async () => {
    const s = stores();
    await crashed(s);
    const first = plane(s);
    await first.inventoryB();
    await sweepFailover(first.d);
    // A new control plane at +200 s: empty registry and memory, same Redis. In its start-up grace
    // the mark is kept, neither cleared nor acted on, and its wait is recorded (#1453).
    const second = plane(s, NOW_MS + 200_000, true);
    second.clock.ms = NOW_MS + 260_000;
    await sweepFailover(second.d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS);
    expect(second.d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + FENCE_MS });
    expect(second.d.failover!.settled).toBe(false);
    // Past the grace, before host-b reports: no target.
    second.clock.ms = NOW_MS + 260_001;
    await sweepFailover(second.d);
    expect(second.d.failover!.state(BUILD)).toEqual({
      kind: 'stuck',
      reason: 'no_failover_target',
    });
    expect(second.d.failover!.settled).toBe(true);
    await second.inventoryB();
    await sweepFailover(second.d);
    expect(second.d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + FENCE_MS });
    second.clock.ms = NOW_MS + FENCE_MS;
    await second.inventoryB();
    await sweepFailover(second.d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
  });

  it('a stored stale survives a control-plane restart: the owner is still lost, and a stale holder still no target (Review Focus 6)', async () => {
    const s = stores();
    const stale: SharedRoot = {
      state: 'stale',
      since: NOW_S - 30,
      reason: 'pid 7 outlived the cut',
    };
    // host-a owns BUILD and keeps reporting, its shared root stale; host-b, the only other holder,
    // reports stale too.
    await crashed(s, NOW_S);
    await s.fence.put('host-a', shared(NOW_S, FENCE, stale));
    await s.fence.put('host-b', shared(NOW_S, FENCE, stale));
    const first = plane(s);
    first.hosts.set('host-b', hostState(NOW_S, { [BUILD]: 't1' }));
    await sweepFailover(first.d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS);
    expect(first.d.failover!.state(BUILD)).toEqual({
      kind: 'stuck',
      reason: 'target_shared_root_not_ok',
    });
    expect(lines()).toContain(
      `failover: build ${BUILD} orphaned: owner host-a reports its shared root stale, no live worker`,
    );
    // A new control plane on the same stores: an empty registry and memory, past its grace.
    const second = plane(s, NOW_MS + 61_000, true);
    second.clock.ms = NOW_MS + 122_000;
    const t = Math.floor(second.clock.ms / 1000);
    await s.fence.put('host-a', shared(t, FENCE, stale));
    await s.fence.put('host-b', shared(t, FENCE, stale));
    second.hosts.set('host-b', hostState(t, { [BUILD]: 't1' }));
    await sweepFailover(second.d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS);
    expect(second.d.failover!.state(BUILD)).toEqual({
      kind: 'stuck',
      reason: 'target_shared_root_not_ok',
    });
    // The in-memory view is older than the stored stale: it does not make host-b ok.
    second.hosts.set('host-b', { ...hostState(t - 1, { [BUILD]: 't1' }), sharedRoot: OK });
    await sweepFailover(second.d);
    expect(second.d.failover!.state(BUILD)).toEqual({
      kind: 'stuck',
      reason: 'target_shared_root_not_ok',
    });
    // host-b recovers: a move once T_fence has passed from the first mark.
    second.clock.ms = NOW_MS + FENCE_MS;
    const u = Math.floor(second.clock.ms / 1000);
    await s.fence.put('host-a', shared(u, FENCE, stale));
    second.hosts.set('host-b', hostState(u, { [BUILD]: 't1' }));
    await s.fence.put('host-b', shared(u));
    await sweepFailover(second.d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
  });

  it("the sweep reads a host's in-memory shared root when it is newer than the persisted one", async () => {
    const s = stores();
    await crashed(s, NOW_S - 5);
    const { d, hosts, inventoryB } = plane(s);
    await inventoryB();
    // host-a's inventory of now said stale, but its Redis write failed: the record says ok, 5 s old.
    hosts.set('host-a', { ...hostState(NOW_S, {}), sharedRoot: { state: 'stale', since: NOW_S } });
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS);
    // host-b's inventory of now said unreachable, its record ok: no target.
    hosts.set('host-b', {
      ...hostState(NOW_S, { [BUILD]: 't1' }),
      sharedRoot: { state: 'unreachable', since: NOW_S },
    });
    await s.fence.put('host-b', shared(NOW_S - 1));
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual({
      kind: 'stuck',
      reason: 'target_shared_root_not_ok',
    });
  });

  it('a restart after a long outage marks no healthy host: silence counts from the sweep start', async () => {
    const s = stores();
    const OTHER = `sha256:${'c'.repeat(64)}`;
    // Every persisted report is an hour old: nobody listened, the hosts were not silent.
    await crashed(s, NOW_S - 3600);
    await s.owners.ensure(OTHER, 'host-c');
    await s.fence.put('host-c', shared(NOW_S - 3600));
    const { d, clock, hosts, inventoryB } = plane(s, NOW_MS, true);
    clock.ms = NOW_MS + 15_000;
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-a', epoch: 0, ...CURRENT });
    expect(await s.owners.get(OTHER)).toEqual({ host: 'host-c', epoch: 0 });
    // host-a's agent reports again; host-c stays silent.
    clock.ms = NOW_MS + 20_000;
    hosts.set('host-a', hostState(NOW_S + 20, {}));
    await s.fence.put('host-a', shared(NOW_S + 20));
    await inventoryB();
    clock.ms = NOW_MS + 60_000;
    await sweepFailover(d);
    expect(await s.owners.get(OTHER)).toEqual({ host: 'host-c', epoch: 0 });
    clock.ms = NOW_MS + 60_001;
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-a', epoch: 0, ...CURRENT });
    expect(await s.owners.get(OTHER)).toEqual({
      host: 'host-c',
      epoch: 0,
      orphanAt: NOW_MS + 60_001,
    });
  });

  it('settles only when a tick past the grace completes, not on a graced one or one that fails', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock } = plane(s, NOW_MS, true);
    await sweepFailover(d);
    expect(d.failover!.settled).toBe(false);
    clock.ms = NOW_MS + HOST_SILENT_S * 1000 + 1;
    const all = vi.spyOn(s.owners, 'all').mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(sweepFailover(d)).rejects.toThrow('ECONNRESET');
    expect(d.failover!.settled).toBe(false);
    all.mockRestore();
    await sweepFailover(d);
    expect(d.failover!.settled).toBe(true);
  });

  it('startFailoverSweep starts the grace when it is called, not at its first tick', async () => {
    const s = stores();
    const { d } = plane(s);
    d.failover = new FailoverMemory();
    const stop = startFailoverSweep(d);
    stop();
    expect(d.failover.startedMs).toBe(NOW_MS);
  });

  it('a re-attach and a clean detach between the read and the move: the move is reset, the wait restarts', async () => {
    const s = stores();
    await crashed(s);
    await s.owners.markOrphan(BUILD, 0, NOW_MS - FENCE_MS, LIVE_S * 1000);
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    const move = s.owners.moveMany.bind(s.owners);
    s.owners.moveMany = async (...a) => {
      // The tick's snapshot is already read: the owner's worker re-attaches, serves, detaches cleanly.
      await s.owners.live(BUILD, 'host-a', 0, clock.ms);
      await s.owners.clearLive(BUILD, 'host-a', 0);
      return move(...a);
    };
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      ...CURRENT,
      host: 'host-a',
      epoch: 0,
      liveVAt: clock.ms,
    });
    expect(audits(d)).toEqual([]);
    expect(d.failover!.state(BUILD)).toBeUndefined();
    expect(
      lines().filter((l) => l.includes('not moved: its orphan mark was cleared since it was read')),
    ).toHaveLength(1);
    // The next tick marks it anew: the wait runs from now, not from the first detach.
    s.owners.moveMany = move;
    clock.ms = NOW_MS + 15_000;
    await inventoryB();
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS + 15_000);
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + 15_000 + FENCE_MS });
  });

  it('orphanAt is the time of the mark write, not of the tick start', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    // A slow catalog read: the clock moves on between the snapshot and the write.
    d.templates = {
      list: async () => {
        clock.ms = NOW_MS + 5_000;
        return s.docs;
      },
      get: async () => null,
    };
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBe(NOW_MS + 5_000);
  });

  it('a fence term raised mid-wait extends the wait at once', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, hosts } = plane(s);
    const report = async (fence: FenceReport) => {
      const at = Math.floor(clock.ms / 1000);
      hosts.set('host-b', hostState(at, { [BUILD]: 't1' }));
      await s.fence.put('host-b', shared(at, fence));
    };
    await report(FENCE);
    await sweepFailover(d);
    clock.ms = NOW_MS + FENCE_MS;
    await report({ ...FENCE, sessionAutocloseS: 600 });
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      host: 'host-a',
      epoch: 0,
      ...CURRENT,
      orphanAt: NOW_MS,
    });
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + 636_000 });
  });

  it('an owner with no persisted report is unknown: never marked, logged once per process', async () => {
    const s = stores();
    await s.owners.ensure(BUILD, 'host-a');
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    await sweepFailover(d);
    clock.ms += FENCE_MS;
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-a', epoch: 0 });
    expect(d.failover!.state(BUILD)).toBeUndefined();
    const unknown = (l: string) => l.includes('host host-a has no readable report');
    expect(lines().filter(unknown)).toHaveLength(1);
    await sweepFailover(plane(s).d);
    expect(lines().filter(unknown)).toHaveLength(2);
  });

  it('only other host still copying, or its copy failed: stays orphaned, no_failover_target', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, hosts } = plane(s);
    // host-b has not landed the copy: its inventory lists it copying, holds nothing.
    hosts.set('host-b', { ...hostState(NOW_S, {}), copying: [BUILD] });
    await s.fence.put('host-b', shared(NOW_S));
    await sweepFailover(d);
    clock.ms = NOW_MS + 10 * FENCE_MS;
    hosts.set('host-b', { ...hostState(clock.ms / 1000, {}), copying: [BUILD] });
    await s.fence.put('host-b', shared(clock.ms / 1000));
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      host: 'host-a',
      epoch: 0,
      ...CURRENT,
      orphanAt: NOW_MS,
    });
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'stuck', reason: 'no_failover_target' });
    // Its copy failed: still none.
    s.docs = [
      docOf({
        copies: {
          'host-b': { at: NOW_S, failed: { code: 'hash_mismatch', reason: 'x', at: NOW_S } },
        },
      }),
    ];
    hosts.set('host-b', hostState(clock.ms / 1000, {}));
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      host: 'host-a',
      epoch: 0,
      ...CURRENT,
      orphanAt: NOW_MS,
    });
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'stuck', reason: 'no_failover_target' });
    expect(lines().filter((l) => l.includes('cannot fail over: no_failover_target'))).toHaveLength(
      1,
    );
  });

  it("a draining target in the host registry is passed over: the sweep reads the registry's drains", async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, hosts, inventoryB } = plane(s);
    hosts.setDrain('host-b', { graceSeconds: 300, by: 'github:1', since: NOW_S });
    await inventoryB();
    await sweepFailover(d);
    clock.ms = NOW_MS + FENCE_MS;
    await inventoryB();
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.host).toBe('host-a');
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'stuck', reason: 'no_failover_target' });
    // Undrained, it is the target again.
    hosts.setDrain('host-b', undefined);
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-b', epoch: 1 });
  });

  it('a build with no live write from a relay at this release is marked and stuck relay_too_old; it never moves', async () => {
    const s = stores();
    await s.owners.ensure(BUILD, 'host-a');
    await s.fence.put('host-a', shared(NOW_S - 61));
    const { d, clock, inventoryB } = plane(s);
    await inventoryB();
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'stuck', reason: 'relay_too_old' });
    clock.ms = NOW_MS + 10 * FENCE_MS;
    await inventoryB();
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({ host: 'host-a', epoch: 0, orphanAt: NOW_MS });
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'stuck', reason: 'relay_too_old' });
    expect(lines().filter((l) => l.includes('cannot fail over: relay_too_old'))).toHaveLength(1);
  });

  it('a fence refusal keeps the build marked with its reason, and nothing moves', async () => {
    const s = stores();
    await crashed(s);
    const { d, clock, hosts } = plane(s);
    await s.fence.put('host-b', shared(NOW_S, { ...FENCE, blocklistOnTimeout: false }));
    hosts.set('host-b', hostState(NOW_S, { [BUILD]: 't1' }));
    await sweepFailover(d);
    clock.ms = NOW_MS + 10 * FENCE_MS;
    await sweepFailover(d);
    expect(await s.owners.get(BUILD)).toEqual({
      host: 'host-a',
      epoch: 0,
      ...CURRENT,
      orphanAt: NOW_MS,
    });
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'stuck', reason: 'blocklist_off' });
  });

  it('a store error costs only its build: the next one is still decided', async () => {
    const s = stores();
    const OTHER = `sha256:${'b'.repeat(64)}`;
    await crashed(s);
    await s.owners.ensure(OTHER, 'host-a');
    s.docs = [
      docOf(),
      { ...docOf(), id: 't2', builds: [{ ...docOf().builds[0]!, buildId: OTHER }] },
    ];
    const { d, inventoryB, hosts } = plane(s);
    await inventoryB();
    hosts.set('host-b', hostState(NOW_S, { [BUILD]: 't1', [OTHER]: 't2' }));
    const mark = s.owners.markOrphan.bind(s.owners);
    s.owners.markOrphan = async (id, ...a) => {
      if (id === BUILD) throw new Error('redis down');
      return mark(id, ...a);
    };
    await sweepFailover(d);
    expect((await s.owners.get(BUILD))!.orphanAt).toBeUndefined();
    expect(d.failover!.state(BUILD)).toBeUndefined();
    expect((await s.owners.get(OTHER))!.orphanAt).toBe(NOW_MS);
    expect(lines()).toContain(`failover: build ${BUILD}: mark failed: redis down`);
  });

  it('clearOrphan is called only for a marked build', async () => {
    const s = stores();
    await s.owners.ensure(BUILD, 'host-a');
    await s.fence.put('host-a', shared(NOW_S));
    const { d } = plane(s);
    const clear = vi.spyOn(s.owners, 'clearOrphan');
    await sweepFailover(d);
    expect(clear).not.toHaveBeenCalled();
    await s.owners.markOrphan(BUILD, 0, NOW_MS - 1, LIVE_S * 1000);
    await sweepFailover(d);
    expect(clear).toHaveBeenCalledWith(BUILD, 0);
  });

  it('startFailoverSweep runs one tick at a time', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = stores();
    await crashed(s);
    const { d } = plane(s);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const all = s.owners.all.bind(s.owners);
    s.owners.all = async () => {
      calls += 1;
      if (calls === 1) await held;
      return all();
    };
    const stop = startFailoverSweep(d);
    vi.advanceTimersByTime(FAILOVER_SWEEP_MS);
    await until(() => calls === 1);
    vi.advanceTimersByTime(FAILOVER_SWEEP_MS);
    vi.advanceTimersByTime(FAILOVER_SWEEP_MS);
    await nextTurn();
    expect(calls).toBe(1);
    release();
    await until(async () => (await s.owners.get(BUILD))?.orphanAt !== undefined || calls > 1);
    await nextTurn();
    vi.advanceTimersByTime(FAILOVER_SWEEP_MS);
    await until(() => calls === 2);
    stop();
    vi.advanceTimersByTime(FAILOVER_SWEEP_MS);
    await nextTurn();
    expect(calls).toBe(2);
  });
});

describe('orphanDecisions: one worker, two builds (final review I1)', () => {
  // BUILD and OTHER, one template, one worker (t1_b1), both owned by the silent host-a and marked.
  const OTHER = `sha256:${'e'.repeat(64)}`;
  const orphanAt = NOW_MS - FENCE_MS;
  const both = { [BUILD]: 't1', [OTHER]: 't1' };
  type Copies = TemplateBuild['copies'];
  function twins(
    o: {
      copiesA?: Copies;
      copiesB?: Copies;
      live?: Record<string, HostLive>;
      other?: Partial<BuildOwner>;
    } = {},
  ) {
    const base = input({
      owner: { orphanAt },
      records: { 'host-a': shared(NOW_S - 400), 'host-b': shared(NOW_S), 'host-c': shared(NOW_S) },
      live: o.live ?? {
        'host-b': view({ holds: both }),
        'host-c': view({ holds: both, running: 3 }),
      },
    });
    const a = docOf({ copies: o.copiesA ?? { 'host-b': { at: NOW_S }, 'host-c': { at: NOW_S } } });
    base.docs = [
      {
        ...a,
        builds: [
          a.builds[0]!,
          { ...a.builds[0]!, buildId: OTHER, copies: o.copiesB ?? { 'host-c': { at: NOW_S } } },
        ],
      },
    ];
    base.owners.set(OTHER, { host: 'host-a', epoch: 4, liveV: 2, orphanAt, ...o.other });
    return orphanDecisions(base);
  }
  const at = { at: NOW_S };

  it('moves both to a host that has both, not to the best host for one of them', () => {
    // host-b runs nothing and has BUILD's copy, but not OTHER's: both go to host-c.
    expect(twins()).toEqual([
      { kind: 'move', buildId: BUILD, epoch: 0, to: 'host-c', orphanAt },
      { kind: 'move', buildId: OTHER, epoch: 4, to: 'host-c', orphanAt },
    ]);
  });

  it('holds both stuck when no host has both (no_failover_target)', () => {
    expect(twins({ copiesA: { 'host-b': at }, copiesB: { 'host-c': at } })).toEqual([
      { kind: 'stuck', buildId: BUILD, reason: 'no_failover_target' },
      { kind: 'stuck', buildId: OTHER, reason: 'no_failover_target' },
    ]);
  });

  it("moves neither while one's own T_fence wait is not over: both wait for the later one", () => {
    const later = orphanAt + 5_000;
    expect(twins({ other: { orphanAt: later } })).toEqual([
      { kind: 'wait', buildId: BUILD, until: later + FENCE_MS },
      { kind: 'wait', buildId: OTHER, until: later + FENCE_MS },
    ]);
    // Just marked this tick (no orphanAt yet): the same.
    expect(twins({ other: { orphanAt: undefined } }).filter((d) => d.kind !== 'mark')).toEqual([
      { kind: 'wait', buildId: BUILD, until: NOW_MS + FENCE_MS },
      { kind: 'wait', buildId: OTHER, until: NOW_MS + FENCE_MS },
    ]);
  });

  it('moves neither while the other is stuck (its reason for both), or not orphaned at all', () => {
    expect(twins({ other: { liveV: undefined } })).toEqual([
      { kind: 'stuck', buildId: BUILD, reason: 'relay_too_old' },
      { kind: 'stuck', buildId: OTHER, reason: 'relay_too_old' },
    ]);
    // OTHER's marker is fresh: its worker, which BUILD's is, may still be attached.
    expect(
      twins({
        other: { orphanAt: undefined, liveAt: NOW_MS - 1, liveVAt: NOW_MS - 1, liveEpoch: 4 },
      }),
    ).toEqual([{ kind: 'wait', buildId: BUILD, until: orphanAt + FENCE_MS }]);
  });
});

describe('drainDecisions: release or hold, per build (plan 4c D3)', () => {
  /** host-a drains BUILD, which it owns at epoch 3 and holds; host-b is fresh and holds a copy. */
  const DRAIN = { graceSeconds: 120, by: 'github:admin', since: NOW_S - 10 };
  type Over = {
    owner?: Partial<BuildOwner> | null;
    records?: Record<string, HostRecord>;
    live?: Record<string, HostLive>;
    docs?: TemplateDoc[];
    draining?: string[];
    failover?: boolean;
    workerTokens?: boolean;
    drainCapable?: boolean;
    drainFailed?: Record<string, { reason: string }>;
  };
  /** The build's epoch-fenced worker id: the one its handle names (workerIdOf). */
  const HANDLE = `b-${'1'.repeat(26)}`;
  const FENCED = workerIdOf('t1', HANDLE);
  const fenced = (over: Partial<TemplateBuild> = {}) => docOf({ worker: FENCED, ...over });
  function dIn(over: Over = {}) {
    // A relay of this release made the build's last live write (relayCurrent), its session gone.
    const owner =
      over.owner === null
        ? undefined
        : { host: 'host-a', epoch: 3, liveV: LIVE_V, liveVAt: NOW_MS - 60_000, ...over.owner };
    return {
      host: 'host-a',
      drain: DRAIN,
      owners: new Map<string, BuildOwner>(owner ? [[BUILD, owner]] : []),
      hosts: {
        records: new Map(
          // host-a's persisted record a second older than its view: the view is the newer report.
          Object.entries(over.records ?? { 'host-a': shared(NOW_S - 1), 'host-b': shared(NOW_S) }),
        ),
        malformed: [],
      },
      docs: over.docs ?? [fenced()],
      live: new Map(Object.entries(over.live ?? { 'host-a': view(), 'host-b': view() })),
      draining: new Set(over.draining ?? ['host-a']),
      drainFailed: over.drainFailed ?? {},
      nowMs: NOW_MS,
      silentS: HOST_SILENT_S,
      failover: over.failover ?? true,
      workerTokens: over.workerTokens ?? true,
      drainCapable: over.drainCapable ?? true,
    };
  }
  const holdOf = (over: Over) => {
    const ds = drainDecisions(dIn(over));
    expect(ds).toHaveLength(1);
    return ds[0]!.kind === 'hold' ? ds[0]!.reason : ds[0]!.kind;
  };
  const STALE: SharedRoot = { state: 'stale', since: NOW_S - 5 };

  it('releases a build the draining host owns and holds, to the target, with its epoch and the grace', () => {
    expect(drainDecisions(dIn())).toEqual([
      {
        kind: 'release',
        buildId: BUILD,
        worker: FENCED,
        epoch: 3,
        to: 'host-b',
        graceS: 120,
        since: NOW_S - 10,
      },
    ]);
  });

  it('names the first failing condition, in order (each row also breaks every later one)', () => {
    const noTarget = { 'host-a': view({ sharedRoot: STALE }) };
    const failed = { [BUILD]: { reason: 'cgroup_left' } };
    const unfenced = [docOf({ worker: 'sbx_t1_3d3e705ff379' })];
    const rows: [Over, (typeof DRAIN_HOLDS)[number]][] = [
      [
        {
          failover: false,
          workerTokens: false,
          docs: unfenced,
          drainFailed: failed,
          drainCapable: false,
          live: { 'host-a': view({ shared: false }) },
        },
        'failover_off',
      ],
      [
        {
          workerTokens: false,
          docs: unfenced,
          drainFailed: failed,
          drainCapable: false,
          live: { 'host-a': view({ shared: false }) },
        },
        'worker_tokens_off',
      ],
      [
        {
          docs: unfenced,
          drainFailed: failed,
          drainCapable: false,
          live: { 'host-a': view({ shared: false }) },
        },
        'static_worker',
      ],
      [
        {
          owner: { liveV: undefined },
          drainFailed: failed,
          drainCapable: false,
          live: { 'host-a': view({ shared: false }) },
        },
        'relay_unchecked',
      ],
      [
        { drainFailed: failed, drainCapable: false, live: { 'host-a': view({ shared: false }) } },
        'drain_failed',
      ],
      [
        { drainCapable: false, live: { 'host-a': view({ shared: false, sharedRoot: STALE }) } },
        'not_shared',
      ],
      [{ drainCapable: false, live: noTarget }, 'agent_too_old'],
      [{ live: noTarget }, 'shared_root_not_ok'],
      [{ live: { 'host-a': view() } }, 'no_failover_target'],
      [
        {
          records: { 'host-a': shared(NOW_S - 1), 'host-b': shared(NOW_S - 1) },
          live: {
            'host-a': view(),
            'host-b': view({ sharedRoot: { state: 'recovering', since: NOW_S } }),
          },
        },
        'target_shared_root_not_ok',
      ],
    ];
    for (const [over, reason] of rows) expect(holdOf(over)).toBe(reason);
    // worker_shared and no_common_target are judged after every build's own decision (below).
    expect(
      [...new Set(rows.map(([, r]) => r)), 'worker_shared', 'no_common_target'].sort(),
    ).toEqual([...DRAIN_HOLDS].sort());
  });

  it('holds a build whose worker is not the one its handle names: no epoch fences it (static_worker)', () => {
    // A worker registered with tokens off (sbx_<template>_<digest12>), an operator-installed one on
    // static relay tokens, a build with no handle: the relay would not refuse the old host's attach.
    for (const b of [{ worker: 'sbx_t1_3d3e705ff379' }, { worker: 't1_b1' }, { handle: undefined }])
      expect(holdOf({ docs: [fenced(b)] })).toBe('static_worker');
    expect(holdOf({ docs: [fenced()] })).toBe('release');
  });

  it('holds a build no relay epoch-checked since its record was made or moved (relay_unchecked)', () => {
    // An operator-installed worker on a static relay token, named from its handle: the relay admits
    // it by that token alone, and writes no liveV mark.
    expect(holdOf({ owner: { liveV: undefined, liveVAt: undefined } })).toBe('relay_unchecked');
    // An older relay's mark, or an older relay's liveAt written after this release's mark.
    expect(holdOf({ owner: { liveV: 1 } })).toBe('relay_unchecked');
    expect(holdOf({ owner: { liveAt: NOW_MS - 1000 } })).toBe('relay_unchecked');
    expect(holdOf({ owner: {} })).toBe('release');
  });

  it("holds a build the agent failed to drain, with the agent's reason, until the drain is set again", () => {
    const ds = drainDecisions(
      dIn({ drainFailed: { [BUILD]: { reason: 'unit_failed: exit-code/76' } } }),
    );
    expect(ds).toEqual([
      { kind: 'hold', buildId: BUILD, reason: 'drain_failed', detail: 'unit_failed: exit-code/76' },
    ]);
    // Another build's failure holds nothing here.
    expect(holdOf({ drainFailed: { 'sha256:other': { reason: 'no_answer' } } })).toBe('release');
  });

  it('holds every release whose worker another build carries that is not released too (worker_shared)', () => {
    // Two builds of t1 whose handles agree in the 12 hex characters a worker id keeps: one worker.
    const OTHER = `sha256:${'e'.repeat(64)}`;
    const twin = (over: Partial<TemplateBuild>) => ({
      ...fenced().builds[0]!,
      handle: `b-${'1'.repeat(12)}${'2'.repeat(14)}`,
      buildId: OTHER,
      ...over,
    });
    const docs = (over: Partial<TemplateBuild>) => [
      { ...fenced(), builds: [fenced().builds[0]!, twin(over)] },
    ];
    const mark = { liveV: LIVE_V, liveVAt: NOW_MS - 60_000 };
    const owners = (b: BuildOwner) =>
      new Map([
        [BUILD, { host: 'host-a', epoch: 3, ...mark }],
        [OTHER, { ...mark, ...b }],
      ]);
    const holdsBoth = view({ holds: { [BUILD]: 't1', [OTHER]: 't1' } });
    const run = (o: Over, other: BuildOwner) => {
      const i = dIn({ live: { 'host-a': holdsBoth, 'host-b': holdsBoth }, ...o });
      i.owners = owners(other);
      return drainDecisions(i).map((d) => [d.buildId, d.kind === 'hold' ? d.reason : d.kind]);
    };
    // Both released: the worker goes with both.
    expect(run({ docs: docs({}) }, { host: 'host-a', epoch: 1 })).toEqual([
      [BUILD, 'release'],
      [OTHER, 'release'],
    ]);
    // The twin is held (its own drain failed): the release becomes a hold.
    expect(
      run(
        { docs: docs({}), drainFailed: { [OTHER]: { reason: 'no_answer' } } },
        { host: 'host-a', epoch: 1 },
      ),
    ).toEqual([
      [BUILD, 'worker_shared'],
      [OTHER, 'drain_failed'],
    ]);
    // The twin is owned by another host, or retired (not judged at all): held too.
    expect(run({ docs: docs({}) }, { host: 'host-b', epoch: 1 })).toEqual([
      [BUILD, 'worker_shared'],
    ]);
    expect(run({ docs: docs({ status: 'retired' }) }, { host: 'host-a', epoch: 1 })).toEqual([
      [BUILD, 'worker_shared'],
    ]);
  });

  it('releases the builds one worker carries to one target they all have, or holds them all (no_common_target)', () => {
    // Final review C1: the report releases a worker's builds as one unit, so to one host.
    const OTHER = `sha256:${'e'.repeat(64)}`;
    const twin = (copies: TemplateBuild['copies']) => ({
      ...fenced().builds[0]!,
      handle: `b-${'1'.repeat(12)}${'2'.repeat(14)}`,
      buildId: OTHER,
      copies,
    });
    const both = { [BUILD]: 't1', [OTHER]: 't1' };
    const mark = { liveV: LIVE_V, liveVAt: NOW_MS - 60_000 };
    const run = (
      copiesA: TemplateBuild['copies'],
      copiesB: TemplateBuild['copies'],
      live: Record<string, HostLive>,
    ) => {
      const i = dIn({
        docs: [{ ...fenced(), builds: [fenced({ copies: copiesA }).builds[0]!, twin(copiesB)] }],
        records: { 'host-a': shared(NOW_S - 1), 'host-b': shared(NOW_S), 'host-c': shared(NOW_S) },
        live: { 'host-a': view({ holds: both }), ...live },
      });
      i.owners = new Map([
        [BUILD, { host: 'host-a', epoch: 3, ...mark }],
        [OTHER, { host: 'host-a', epoch: 1, ...mark }],
      ]);
      return drainDecisions(i).map((d) => [d.buildId, d.kind === 'hold' ? d.reason : d.to]);
    };
    const at = { at: NOW_S };
    // host-b is BUILD's best target (no worker running) but has no copy of OTHER: both go to host-c.
    expect(
      run(
        { 'host-b': at, 'host-c': at },
        { 'host-c': at },
        {
          'host-b': view({ holds: both }),
          'host-c': view({ holds: both, running: 3 }),
        },
      ),
    ).toEqual([
      [BUILD, 'host-c'],
      [OTHER, 'host-c'],
    ]);
    // Both hosts hold both: the best of them, for both.
    expect(
      run(
        { 'host-b': at, 'host-c': at },
        { 'host-b': at, 'host-c': at },
        {
          'host-b': view({ holds: both, running: 2 }),
          'host-c': view({ holds: both, running: 1 }),
        },
      ),
    ).toEqual([
      [BUILD, 'host-c'],
      [OTHER, 'host-c'],
    ]);
    // Each has a target, none in common: both held.
    expect(
      run(
        { 'host-b': at },
        { 'host-c': at },
        {
          'host-b': view({ holds: both }),
          'host-c': view({ holds: both }),
        },
      ),
    ).toEqual([
      [BUILD, 'no_common_target'],
      [OTHER, 'no_common_target'],
    ]);
  });

  it("holds on any shared root of the host's but ok, by its newer report", () => {
    for (const state of ['stale', 'unreachable', 'recovering', 'unknown'] as const)
      expect(
        holdOf({
          live: { 'host-a': view({ sharedRoot: { state, since: NOW_S } }), 'host-b': view() },
        }),
      ).toBe('shared_root_not_ok');
    // No sharedRoot at all (an older agent's record and view): not ok either.
    expect(
      holdOf({
        records: { 'host-a': shared(NOW_S, FENCE, null), 'host-b': shared(NOW_S) },
        live: { 'host-a': view({ sharedRoot: undefined }), 'host-b': view() },
      }),
    ).toBe('shared_root_not_ok');
    // A stale record with a newer ok view is ok; an ok view older than a stale record is not.
    expect(
      holdOf({ records: { 'host-a': shared(NOW_S - 30, FENCE, STALE), 'host-b': shared(NOW_S) } }),
    ).toBe('release');
    expect(
      holdOf({
        records: { 'host-a': shared(NOW_S + 1, FENCE, STALE), 'host-b': shared(NOW_S) },
      }),
    ).toBe('shared_root_not_ok');
  });

  it('never picks a draining host, or the draining host itself, as the target', () => {
    expect(holdOf({ draining: ['host-a', 'host-b'] })).toBe('no_failover_target');
  });

  it('lists only the builds the host owns by its record and holds', () => {
    expect(drainDecisions(dIn({ owner: { host: 'host-b' } }))).toEqual([]);
    expect(drainDecisions(dIn({ owner: null }))).toEqual([]);
    expect(
      drainDecisions(dIn({ live: { 'host-a': view({ holds: {} }), 'host-b': view() } })),
    ).toEqual([]);
    expect(drainDecisions(dIn({ docs: [docOf({ status: 'retired' })] }))).toEqual([]);
    // Not host-managed (a declared build's id is no manifest hash): no ownership to release, even
    // with a record and a holding that name it.
    const i = dIn({ docs: [docOf({ buildId: 't1-declared' })] });
    i.owners = new Map([['t1-declared', { host: 'host-a', epoch: 3 }]]);
    i.live = new Map([
      ['host-a', view({ holds: { 't1-declared': 't1' } })],
      ['host-b', view({ holds: { 't1-declared': 't1' } })],
    ]);
    expect(drainDecisions(i)).toEqual([]);
  });
});

describe("the sweep's drain state (plan 4c D7)", () => {
  let errors: MockInstance<typeof console.error>;
  const lines = () => errors.mock.calls.map((c) => String(c[0]));
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  const HANDLE = `b-${'1'.repeat(26)}`;
  const DRAIN = { graceSeconds: 120, by: 'github:admin', since: NOW_S - 10 };
  /** max(the drain's since, its first release here: now) + grace + DRAIN_CLOSE_S (90), epoch ms. */
  const UNTIL = (NOW_S + 120 + 90) * 1000;
  const DRAINING = { kind: 'drain', until: UNTIL, host: 'host-a' };

  /**
   * host-a owns BUILD (its epoch-fenced worker, a relay of this release checked an attach of it,
   * since detached), holds it and drains; host-b holds a copy. Both report now: shared, root ok,
   * their agents able to drain. Failover and worker tokens on; the sweep past its grace unless
   * `restarted`.
   */
  async function drainingPlane(o: { restarted?: boolean } = {}) {
    const owners = new MemoryBuildOwners();
    const fence = new MemoryHostFenceStore();
    const docs = [docOf({ worker: workerIdOf('t1', HANDLE), handle: HANDLE })];
    await owners.ensure(BUILD, 'host-a');
    await owners.live(BUILD, 'host-a', 0, NOW_MS - 3_600_000);
    await owners.clearLive(BUILD, 'host-a', 0);
    const clock = { ms: NOW_MS };
    const failover = new FailoverMemory();
    failover.startedMs = o.restarted ? NOW_MS : NOW_MS - 3_600_000;
    // A restarted process knows the drains from the hosts store before any inventory.
    const hosts = new HostRegistry([], undefined, [['host-a', DRAIN]]);
    const d: TestDeps = makeDeps({
      config: { failover: true, workerTokens: true, ownerLiveS: LIVE_S, failoverMarginS: 30 },
      buildOwners: owners,
      hostFence: fence,
      failover,
      templates: { list: async () => docs, get: async () => null },
      hosts,
      now: () => clock.ms,
    });
    /** A host's inventory now, in memory and in Redis. */
    const report = async (host: string, r: { root?: SharedRoot; drain?: boolean } = {}) => {
      const at = Math.floor(clock.ms / 1000);
      const st = hostState(at, { [BUILD]: 't1' });
      hosts.set(host, {
        ...st,
        limits: { ...st.limits, drain: r.drain ?? true },
        sharedRoot: r.root ?? OK,
      });
      await fence.put(host, shared(at, FENCE, r.root ?? OK));
    };
    if (!o.restarted) {
      await report('host-a');
      await report('host-b');
    }
    return { d, clock, hosts, owners, fence, report };
  }

  it('a released build gets the drain state, until its first release + grace + 90 s; a held one has none', async () => {
    const { d, report } = await drainingPlane();
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
    expect(lines()).toContain(
      `failover: build ${BUILD} is being drained off host-a; due to move by 2025-09-04T15:36:50Z`,
    );
    // Held (its agent cannot drain): no state, so it answers as before (ruling 2).
    await report('host-a', { drain: false });
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toBeUndefined();
  });

  it('due from when this process first released it, never before the drain began; a hold forgets that', async () => {
    const { d, clock, report } = await drainingPlane();
    const tick = async (ms: number, drain = true) => {
      clock.ms = ms;
      await report('host-a', { drain });
      await report('host-b');
      await sweepFailover(d);
    };
    // Held for an hour, then released: due an hour later than the drain's since would say.
    await tick(NOW_MS, false);
    await tick(NOW_MS + 3_600_000);
    expect(d.failover!.state(BUILD)).toEqual({ ...DRAINING, until: UNTIL + 3_600_000 });
    await tick(NOW_MS + 3_700_000);
    expect(d.failover!.state(BUILD)).toEqual({ ...DRAINING, until: UNTIL + 3_600_000 });
    // Held again, then released again: due from the new release.
    await tick(NOW_MS + 3_800_000, false);
    expect(d.failover!.state(BUILD)).toBeUndefined();
    await tick(NOW_MS + 3_900_000);
    expect(d.failover!.state(BUILD)).toEqual({ ...DRAINING, until: UNTIL + 3_900_000 });
    // A drain whose since is later than the first release (an undrain and a new drain): from since.
    const later = { ...DRAIN, since: NOW_S + 4000 };
    d.hosts!.setDrain('host-a', later);
    await tick(NOW_MS + 3_950_000);
    expect(d.failover!.state(BUILD)).toEqual({ ...DRAINING, until: (NOW_S + 4000 + 210) * 1000 });
    // An orphan's wait in between forgets it too.
    d.failover!.set(BUILD, { kind: 'wait', until: 1 });
    d.hosts!.setDrain('host-a', DRAIN);
    await tick(NOW_MS + 5_000_000);
    expect(d.failover!.state(BUILD)).toEqual({ ...DRAINING, until: UNTIL + 5_000_000 });
  });

  it('with SH_FAILOVER off, no state', async () => {
    const { d } = await drainingPlane();
    d.config = { ...d.config, failover: false };
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toBeUndefined();
  });

  it('an undrain clears it at the next tick; dropDrains clears it at once, for that host only', async () => {
    const { d, hosts } = await drainingPlane();
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
    hosts.setDrain('host-a', undefined);
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toBeUndefined();
    hosts.setDrain('host-a', DRAIN);
    await sweepFailover(d);
    d.failover!.set('other', { kind: 'drain', until: UNTIL, host: 'host-c' });
    d.failover!.set('waiting', { kind: 'wait', until: UNTIL });
    d.failover!.dropDrains('host-a');
    expect(d.failover!.state(BUILD)).toBeUndefined();
    expect(d.failover!.state('other')).toEqual({ kind: 'drain', until: UNTIL, host: 'host-c' });
    expect(d.failover!.state('waiting')).toEqual({ kind: 'wait', until: UNTIL });
  });

  it("a draining host gone silent: the crash path's wait with the full T_fence, never the drain", async () => {
    const { d, clock, owners, report } = await drainingPlane();
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
    // host-a stops reporting; host-b goes on.
    clock.ms = NOW_MS + 61_000;
    await report('host-b');
    await sweepFailover(d);
    expect((await owners.get(BUILD))!.orphanAt).toBe(NOW_MS + 61_000);
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + 61_000 + FENCE_MS });
    await report('host-b');
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: NOW_MS + 61_000 + FENCE_MS });
  });

  it('a draining host this process has not heard from for HOST_SILENT_S, though another replica has: no state (its holds and drain failures here are stale)', async () => {
    const { d, clock, fence, report } = await drainingPlane();
    clock.ms = NOW_MS + HOST_SILENT_S * 1000 + 1;
    // Another replica heard host-a now: its persisted record is fresh, so it is not orphaned.
    await fence.put('host-a', shared(Math.floor(clock.ms / 1000)));
    await report('host-b');
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toBeUndefined();
    expect((await d.buildOwners!.get(BUILD))!.orphanAt).toBeUndefined();
  });

  it('a draining host that reports its root stale is held, not drained: no state while a relay holds the build live, then the wait', async () => {
    const { d, clock, owners, report } = await drainingPlane();
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
    const stale: SharedRoot = { state: 'stale', since: NOW_S };
    expect(await owners.live(BUILD, 'host-a', 0, NOW_MS)).toBe('ok');
    await report('host-a', { root: stale });
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toBeUndefined();
    expect((await owners.get(BUILD))!.orphanAt).toBeUndefined();
    // The marker lapses: lost by its own report, the crash path owns it.
    clock.ms = NOW_MS + LIVE_S * 1000;
    await report('host-a', { root: stale });
    await report('host-b');
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual({ kind: 'wait', until: clock.ms + FENCE_MS });
  });

  it('a leftover orphan mark on a draining host that reports: the mark is cleared and the drain state stands throughout', async () => {
    const { d, owners } = await drainingPlane();
    expect(await owners.markOrphan(BUILD, 0, NOW_MS - 1000, 0)).toBe('marked');
    d.failover!.set(BUILD, DRAINING as never);
    const clear = owners.clearOrphan.bind(owners);
    const during: unknown[] = [];
    vi.spyOn(owners, 'clearOrphan').mockImplementation(async (id, e) => {
      during.push(d.failover!.state(BUILD));
      return clear(id, e);
    });
    await sweepFailover(d);
    expect(during).toEqual([DRAINING]);
    expect((await owners.get(BUILD))!.orphanAt).toBeUndefined();
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
  });

  it('after a restart: no state before the draining host reports, the drain state from its first inventory, in the grace too', async () => {
    const { d, report } = await drainingPlane({ restarted: true });
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toBeUndefined();
    await report('host-a');
    await report('host-b');
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
    expect(d.failover!.settled).toBe(false);
  });

  it('past its until with no release the state stands, logged overdue once', async () => {
    const { d, clock, report } = await drainingPlane();
    await sweepFailover(d);
    clock.ms = UNTIL;
    await report('host-a');
    await report('host-b');
    await sweepFailover(d);
    const overdue = (l: string) => l.includes('overdue');
    expect(lines().filter(overdue)).toEqual([]);
    clock.ms = UNTIL + 1;
    await sweepFailover(d);
    await sweepFailover(d);
    expect(d.failover!.state(BUILD)).toEqual(DRAINING);
    expect(lines().filter(overdue)).toEqual([
      `failover: build ${BUILD}'s drain off host-a is overdue: due by 2025-09-04T15:36:50Z, not released`,
    ]);
  });
});

describe('anti-affinity: a replica moves to a host that owns none of its siblings (plan 5 D4)', () => {
  /** Replica k of template `default`'s one set: its build id, its handle and its worker. */
  const RID = (k: number) => `sha256:${'c'.repeat(63)}${k}`;
  const RHANDLE = (k: number) => `b-${String(k).padStart(12, '0')}${'f'.repeat(14)}`;
  const RWORKER = (k: number) => workerIdOf('default', RHANDLE(k));
  const HOSTS = ['host-a', 'host-b', 'host-c', 'host-d', 'host-e'];
  const at = { at: NOW_S };
  const replica = (k: number, over: Partial<TemplateBuild> = {}): TemplateBuild => ({
    handle: RHANDLE(k),
    buildId: RID(k),
    status: 'registered',
    profile: 'default',
    worker: RWORKER(k),
    spec: { tools: [] },
    request: { image: 'quay.io/moca/default@sha256:1', spec: { tools: [] } },
    replica: k,
    createdAt: NOW_S,
    claim: { host: 'host-a', at: NOW_S },
    copies: Object.fromEntries(HOSTS.map((h) => [h, at])),
    ...over,
  });
  /** Template `default` with `n` replicas of one set, and any `extra` build beside them. */
  const setDoc = (n: number, extra: TemplateBuild[] = []): TemplateDoc => ({
    schema: TEMPLATE_DOC_SCHEMA,
    id: 'default',
    owner: null,
    visibility: 'deployment',
    description: '',
    tags: {},
    createdAt: NOW_S,
    builds: [...extra, ...Array.from({ length: n }, (_, k) => replica(k))],
  });
  const ownedBy = (hosts: (string | undefined)[], o: Partial<BuildOwner> = {}) =>
    new Map<string, BuildOwner>(
      hosts.flatMap((h, k) =>
        h === undefined ? [] : [[RID(k), { host: h, epoch: 1, liveV: LIVE_V, ...o }]],
      ),
    );
  /** Fresh shared views of `hosts`, each holding every replica (and `extra`), running as given. */
  const lives = (running: Record<string, number>, extra: string[] = []) =>
    Object.fromEntries(
      Object.entries(running).map(([h, r]) => [
        h,
        view({
          running: r,
          holds: Object.fromEntries(
            [...[0, 1, 2, 3].map(RID), ...extra].map((b) => [b, 'default']),
          ),
        }),
      ]),
    );
  const recordsOf = (lost: string, fresh: string[]) =>
    Object.fromEntries([
      [lost, shared(NOW_S - 61)],
      ...fresh.map((h) => [h, shared(NOW_S)] as const),
    ]);

  describe('the crash path', () => {
    /** host-a silent; its builds orphaned T_fence ago, so each moves this tick. */
    function crash(
      docs: TemplateDoc[],
      owners: Map<string, BuildOwner>,
      running: Record<string, number>,
      extra: string[] = [],
    ) {
      const i = input({
        docs,
        records: recordsOf('host-a', Object.keys(running)),
        live: lives(running, extra),
      });
      i.owners = owners;
      return orphanDecisions(i);
    }
    const movesOf = (ds: ReturnType<typeof orphanDecisions>) =>
      Object.fromEntries(ds.flatMap((d) => (d.kind === 'move' ? [[d.buildId, d.to]] : [])));
    const orphaned = { orphanAt: NOW_MS - FENCE_MS };

    it('three hosts (odd), a set of three, host-a lost: to the host with no sibling, else the one with fewer running', () => {
      // host-d owns no sibling: it wins over less busy hosts that own one.
      const owners = () => {
        const m = ownedBy([undefined, 'host-b', 'host-c']);
        m.set(RID(0), { host: 'host-a', epoch: 1, liveV: LIVE_V, ...orphaned });
        return m;
      };
      expect(
        movesOf(crash([setDoc(3)], owners(), { 'host-b': 0, 'host-c': 1, 'host-d': 5 })),
      ).toEqual({ [RID(0)]: 'host-d' });
      // Three hosts: host-b and host-c each own one; the one with fewer running.
      expect(movesOf(crash([setDoc(3)], owners(), { 'host-b': 2, 'host-c': 1 }))).toEqual({
        [RID(0)]: 'host-c',
      });
      expect(movesOf(crash([setDoc(3)], owners(), { 'host-b': 1, 'host-c': 2 }))).toEqual({
        [RID(0)]: 'host-b',
      });
    });

    it("counts the pass's own moves: replicas lost together spread over the targets, the third by running", () => {
      // host-a carried three replicas; host-b runs fewer than host-c. Unit order: by worker id.
      const owners = ownedBy(['host-a', 'host-a', 'host-a'], orphaned);
      expect(movesOf(crash([setDoc(3)], owners, { 'host-b': 0, 'host-c': 3 }))).toEqual({
        [RID(0)]: 'host-b',
        [RID(1)]: 'host-c',
        // One sibling on each: the fewest running.
        [RID(2)]: 'host-b',
      });
      // In id order whatever order the records are read in (a Redis scan's is not fixed).
      const reversed = new Map([...ownedBy(['host-a', 'host-a'], orphaned)].reverse());
      expect(movesOf(crash([setDoc(2)], reversed, { 'host-b': 0, 'host-c': 3 }))).toEqual({
        [RID(0)]: 'host-b',
        [RID(1)]: 'host-c',
      });
      // Five hosts (odd), four targets: one each.
      expect(
        movesOf(
          crash([setDoc(3)], ownedBy(['host-a', 'host-a', 'host-a'], orphaned), {
            'host-b': 0,
            'host-c': 3,
            'host-d': 1,
            'host-e': 2,
          }),
        ),
      ).toEqual({ [RID(0)]: 'host-b', [RID(1)]: 'host-d', [RID(2)]: 'host-e' });
    });

    it('the units moving this tick choose first, then the waiting ones, whose targets count too', () => {
      // Review S1: RID(1) moves off host-a this tick; RID(0), on host-a too, waits (just marked). A
      // wait must not keep the better host from a move: RID(1) takes host-b, and RID(0)'s target (the
      // view's, and where it goes once the wait is over) is host-c, though RID(0) comes first by id.
      const owners = ownedBy(['host-a', 'host-a']);
      owners.set(RID(1), { ...owners.get(RID(1))!, ...orphaned });
      const i = input({
        docs: [setDoc(2)],
        records: recordsOf('host-a', ['host-b', 'host-c']),
        live: lives({ 'host-b': 0, 'host-c': 3 }),
      });
      i.owners = owners;
      const plan = orphanPlan(i);
      expect(plan.targets.get(RID(0))).toBe('host-c');
      expect(plan.targets.get(RID(1))).toBe('host-b');
      expect(plan.decisions.filter((d) => d.kind === 'move')).toEqual([
        expect.objectContaining({ buildId: RID(1), to: 'host-b' }),
      ]);
    });

    it('a ready replica is never sent to its sibling by a waiting one (review S1, two lost hosts)', () => {
      // RID(0) on host-a just marked (waits); RID(1) on host-e orphaned T_fence ago (ready); RID(2)
      // owned by host-b. host-b and host-c tie on running: RID(1) moves to host-c, which owns no
      // sibling, and the waiting RID(0) is shown going to host-b (one sibling on each, then by id).
      const owners = new Map<string, BuildOwner>([
        [RID(0), { host: 'host-a', epoch: 1, liveV: LIVE_V }],
        [RID(1), { host: 'host-e', epoch: 1, liveV: LIVE_V, ...orphaned }],
        [RID(2), { host: 'host-b', epoch: 1, liveV: LIVE_V }],
      ]);
      const i = input({
        docs: [setDoc(3)],
        records: {
          'host-a': shared(NOW_S - 61),
          'host-e': shared(NOW_S - 61),
          'host-b': shared(NOW_S),
          'host-c': shared(NOW_S),
        },
        live: lives({ 'host-b': 0, 'host-c': 0 }),
      });
      i.owners = owners;
      const plan = orphanPlan(i);
      expect(plan.decisions.filter((d) => d.kind === 'move')).toEqual([
        expect.objectContaining({ buildId: RID(1), to: 'host-c' }),
      ]);
      expect(plan.decisions).toContainEqual(
        expect.objectContaining({ kind: 'wait', buildId: RID(0) }),
      );
      expect(plan.targets.get(RID(1))).toBe('host-c');
      expect(plan.targets.get(RID(0))).toBe('host-b');
    });

    it('the only target owns a sibling: the move still goes through (a preference, never a hold)', () => {
      const owners = ownedBy([undefined, 'host-b']);
      owners.set(RID(0), { host: 'host-a', epoch: 1, liveV: LIVE_V, ...orphaned });
      expect(crash([setDoc(2)], owners, { 'host-b': 0 })).toEqual([
        { kind: 'move', buildId: RID(0), epoch: 1, to: 'host-b', orphanAt: NOW_MS - FENCE_MS },
      ]);
    });

    it("a unit's builds are ranked by the unit's siblings, so their common target is the unit's best", () => {
      // A build with no index carries replica 0's worker (fixture only: a replica's worker is its
      // own, D2): the unit is both, and replica 0's sibling on host-b steers both to host-c.
      const X = `sha256:${'d'.repeat(64)}`;
      const x = replica(0, { buildId: X, replica: undefined, request: undefined });
      const owners = new Map<string, BuildOwner>([
        [X, { host: 'host-a', epoch: 1, liveV: LIVE_V, ...orphaned }],
        ...ownedBy(['host-a', 'host-b'], orphaned),
      ]);
      expect(movesOf(crash([setDoc(2, [x])], owners, { 'host-b': 0, 'host-c': 3 }, [X]))).toEqual({
        [X]: 'host-c',
        [RID(0)]: 'host-c',
      });
    });

    it('a build with no index: no siblings, the rank as before', () => {
      const X = `sha256:${'d'.repeat(64)}`;
      const x = replica(5, { buildId: X, replica: undefined });
      const owners = new Map<string, BuildOwner>([
        [X, { host: 'host-a', epoch: 1, liveV: LIVE_V, ...orphaned }],
        ...ownedBy([undefined, 'host-b']),
      ]);
      expect(movesOf(crash([setDoc(2, [x])], owners, { 'host-b': 0, 'host-c': 3 }, [X]))).toEqual({
        [X]: 'host-b',
      });
    });
  });

  describe('the drain', () => {
    const DRAIN = { graceSeconds: 120, by: 'github:admin', since: NOW_S - 10 };
    const mark = { liveV: LIVE_V, liveVAt: NOW_MS - 60_000 };
    function dIn(
      owners: Map<string, BuildOwner>,
      running: Record<string, number>,
      docs = [setDoc(3)],
    ) {
      return {
        host: 'host-a',
        drain: DRAIN,
        owners,
        hosts: {
          records: new Map(
            Object.entries({
              'host-a': shared(NOW_S - 1),
              ...Object.fromEntries(Object.keys(running).map((h) => [h, shared(NOW_S)])),
            }),
          ),
          malformed: [],
        },
        docs,
        live: new Map(Object.entries(lives({ 'host-a': 0, ...running }))),
        draining: new Set(['host-a']),
        drainFailed: {},
        nowMs: NOW_MS,
        silentS: HOST_SILENT_S,
        failover: true,
        workerTokens: true,
        drainCapable: true,
      };
    }
    const tos = (ds: ReturnType<typeof drainDecisions>) =>
      Object.fromEntries(ds.map((d) => [d.buildId, d.kind === 'hold' ? d.reason : d.to]));

    it('a host owning two replicas, two free targets: one to each (the pass counts its releases)', () => {
      const owners = ownedBy(['host-a', 'host-a'], mark);
      expect(tos(drainDecisions(dIn(owners, { 'host-b': 0, 'host-c': 3 })))).toEqual({
        [RID(0)]: 'host-b',
        [RID(1)]: 'host-c',
      });
      // By worker id, whatever the catalog's order.
      const rev = setDoc(2);
      rev.builds.reverse();
      expect(tos(drainDecisions(dIn(owners, { 'host-b': 0, 'host-c': 3 }, [rev])))).toEqual({
        [RID(0)]: 'host-b',
        [RID(1)]: 'host-c',
      });
      // Three replicas, two targets (three hosts): the third to the one with fewer running.
      const three = ownedBy(['host-a', 'host-a', 'host-a'], mark);
      expect(tos(drainDecisions(dIn(three, { 'host-b': 0, 'host-c': 3 })))).toEqual({
        [RID(0)]: 'host-b',
        [RID(1)]: 'host-c',
        [RID(2)]: 'host-b',
      });
    });

    it('each `released` decides again, in either order, to the same hosts', () => {
      // The handler decides on each report from the records as they are then (releaseOwnership).
      for (const first of [0, 1]) {
        const owners = ownedBy(['host-a', 'host-a'], mark);
        const i = dIn(owners, { 'host-b': 0, 'host-c': 3 });
        const want = tos(drainDecisions(i));
        owners.set(RID(first), { host: want[RID(first)]!, epoch: 2 });
        const second = 1 - first;
        expect(tos(drainDecisions(i))).toEqual({ [RID(second)]: want[RID(second)] });
      }
    });

    it('three replicas over two targets: each order of reports gives the same split, two and one (review S2)', () => {
      // A release's `to` is provisional: each `released` decides again from the records as they are
      // then, so with more replicas than free targets which replica lands where can follow the
      // reports' order. The split cannot: two on one target, one on the other.
      const orders = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ];
      for (const order of orders) {
        const owners = ownedBy(['host-a', 'host-a', 'host-a'], mark);
        const i = dIn(owners, { 'host-b': 0, 'host-c': 3 });
        for (const k of order) {
          const to = tos(drainDecisions(i))[RID(k)]!;
          expect(['host-b', 'host-c']).toContain(to);
          owners.set(RID(k), { host: to, epoch: 2 });
        }
        const on = (h: string) => [0, 1, 2].filter((k) => owners.get(RID(k))!.host === h).length;
        expect([on('host-b'), on('host-c')].sort()).toEqual([1, 2]);
      }
    });

    it('two hosts: the replica goes to the one that owns its sibling, released, not held', () => {
      const owners = ownedBy(['host-a', 'host-b'], mark);
      expect(drainDecisions(dIn(owners, { 'host-b': 0 }, [setDoc(2)]))).toEqual([
        {
          kind: 'release',
          buildId: RID(0),
          worker: RWORKER(0),
          epoch: 1,
          to: 'host-b',
          graceS: 120,
          since: NOW_S - 10,
        },
      ]);
    });

    it("a worker's builds are released to the unit's best, ranked by the unit's siblings", () => {
      const X = `sha256:${'d'.repeat(64)}`;
      const x = replica(0, { buildId: X, replica: undefined, request: undefined });
      const owners = new Map<string, BuildOwner>([
        [X, { host: 'host-a', epoch: 1, ...mark }],
        ...ownedBy(['host-a', 'host-b'], mark),
      ]);
      const i = dIn(owners, { 'host-b': 0, 'host-c': 3 }, [setDoc(2, [x])]);
      for (const h of i.live.values()) h.holds[X] = 'default';
      expect(tos(drainDecisions(i))).toEqual({ [X]: 'host-c', [RID(0)]: 'host-c' });
    });
  });

  it('targetsOf: `avoid` ranks first, then running, then id; it removes no target', () => {
    const i = input({
      docs: [docOf({ copies: { 'host-b': at, 'host-c': at, 'host-d': at } })],
      records: recordsOf('host-a', ['host-b', 'host-c', 'host-d']),
      live: { 'host-b': view(), 'host-c': view({ running: 3 }), 'host-d': view({ running: 1 }) },
    });
    const of = (avoid?: Map<string, number>) =>
      targetsOf(
        BUILD,
        'host-a',
        i.docs,
        i.live,
        i.hosts.records,
        NOW_MS,
        HOST_SILENT_S,
        i.draining,
        avoid,
      );
    expect(of()).toEqual({ to: ['host-b', 'host-d', 'host-c'] });
    expect(of(new Map([['host-b', 1]]))).toEqual({ to: ['host-d', 'host-c', 'host-b'] });
    expect(
      of(
        new Map([
          ['host-b', 1],
          ['host-d', 2],
          ['host-c', 1],
        ]),
      ),
    ).toEqual({
      to: ['host-b', 'host-c', 'host-d'],
    });
  });

  it("siblingsOwned: the unit's sibling workers per host, a decided move counted at its target", () => {
    const docs = [setDoc(4)];
    const owners = ownedBy(['host-a', 'host-b', 'host-b', 'host-c']);
    expect(siblingsOwned([RID(0)], owners, docs, new Map())).toEqual(
      new Map([
        ['host-b', 2],
        ['host-c', 1],
      ]),
    );
    expect(siblingsOwned([RID(0)], owners, docs, new Map([[RID(3), 'host-d']]))).toEqual(
      new Map([
        ['host-b', 2],
        ['host-d', 1],
      ]),
    );
    // Two templates with the same inputs: two sets, so another template's replicas are no siblings.
    const OID = (k: number) => `sha256:${'e'.repeat(63)}${k}`;
    const other: TemplateDoc = {
      ...setDoc(0),
      id: 'other',
      builds: [0, 1].map((k) => ({
        ...replica(k),
        buildId: OID(k),
        worker: workerIdOf('other', RHANDLE(k)),
      })),
    };
    const both = new Map([
      ...ownedBy(['host-a', 'host-b']),
      [OID(0), { host: 'host-c', epoch: 1 }],
      [OID(1), { host: 'host-c', epoch: 1 }],
    ]);
    expect(siblingsOwned([RID(0)], both, [setDoc(2), other], new Map())).toEqual(
      new Map([['host-b', 1]]),
    );
    // Two members carrying one worker (fixture only: D2 gives each its own) are one sibling unit.
    const twinned = setDoc(4);
    twinned.builds[2] = { ...twinned.builds[2]!, worker: RWORKER(1) };
    expect(siblingsOwned([RID(0)], owners, [twinned], new Map())).toEqual(
      new Map([
        ['host-b', 1],
        ['host-c', 1],
      ]),
    );
    // A retired member is no sibling; a build with no index has none.
    const retired = setDoc(4);
    retired.builds[1] = { ...retired.builds[1]!, status: 'retired' };
    expect(siblingsOwned([RID(0)], owners, [retired], new Map())).toEqual(
      new Map([
        ['host-b', 1],
        ['host-c', 1],
      ]),
    );
    const X = `sha256:${'d'.repeat(64)}`;
    expect(
      siblingsOwned(
        [X],
        owners,
        [setDoc(4, [replica(9, { buildId: X, replica: undefined })])],
        new Map(),
      ),
    ).toEqual(new Map());
  });
});

describe('drainDecisions: a one-build move on a host that does not drain (plan 5 D7)', () => {
  const HANDLE = `b-${'1'.repeat(26)}`;
  const FENCED = workerIdOf('t1', HANDLE);
  const OTHER = `sha256:${'b'.repeat(64)}`;
  const OTHER_HANDLE = `b-${'2'.repeat(26)}`;
  /** A handle naming BUILD's worker: its first 12 hex agree. */
  const TWIN = `b-${'1'.repeat(12)}${'2'.repeat(14)}`;
  const MOVE = { graceS: 30, since: NOW_S - 5 };
  /** t1 with BUILD (and OTHER, its own worker), both owned by host-a and held there; b and c copies. */
  function docs(): TemplateDoc[] {
    const d = docOf({
      worker: FENCED,
      copies: { 'host-b': { at: NOW_S }, 'host-c': { at: NOW_S } },
    });
    d.builds.push({
      ...d.builds[0]!,
      buildId: OTHER,
      handle: OTHER_HANDLE,
      worker: workerIdOf('t1', OTHER_HANDLE),
    });
    return [d];
  }
  const holds = { [BUILD]: 't1', [OTHER]: 't1' };
  function mIn(
    moves: Map<string, { to?: string; graceS: number; since: number }>,
    over: { failover?: boolean; liveV?: boolean; drain?: boolean } = {},
  ) {
    const owner = (): BuildOwner => ({
      host: 'host-a',
      epoch: 3,
      ...(over.liveV === false ? {} : { liveV: LIVE_V, liveVAt: NOW_MS - 60_000 }),
    });
    return {
      host: 'host-a',
      ...(over.drain
        ? { drain: { graceSeconds: 120, by: 'github:admin', since: NOW_S - 10 } }
        : {}),
      moves,
      owners: new Map<string, BuildOwner>([
        [BUILD, owner()],
        [OTHER, owner()],
      ]),
      hosts: {
        records: new Map(
          Object.entries({
            'host-a': shared(NOW_S - 1),
            'host-b': shared(NOW_S),
            'host-c': shared(NOW_S),
          }),
        ),
        malformed: [],
      },
      docs: docs(),
      live: new Map(
        Object.entries({
          'host-a': view({ holds }),
          'host-b': view({ holds }),
          'host-c': view({ holds }),
        }),
      ),
      draining: new Set<string>(),
      drainFailed: {},
      nowMs: NOW_MS,
      silentS: HOST_SILENT_S,
      failover: over.failover ?? true,
      workerTokens: true,
      drainCapable: true,
    };
  }

  it("decides only the moved build's worker, with the move's grace and since, to the best target", () => {
    expect(drainDecisions(mIn(new Map([[BUILD, MOVE]])))).toEqual([
      {
        kind: 'release',
        buildId: BUILD,
        worker: FENCED,
        epoch: 3,
        to: 'host-b',
        graceS: 30,
        since: NOW_S - 5,
      },
    ]);
  });

  it('a `to` among the targets is the target; one that is not, the best', () => {
    const to = (t: string) =>
      drainDecisions(mIn(new Map([[BUILD, { ...MOVE, to: t }]]))).map((d) =>
        d.kind === 'release' ? d.to : d.reason,
      );
    expect(to('host-c')).toEqual(['host-c']);
    expect(to('host-z')).toEqual(['host-b']);
  });

  it('every drain hold applies to a moved build (relay_unchecked, failover_off)', () => {
    const hold = (over: Parameters<typeof mIn>[1]) =>
      drainDecisions(mIn(new Map([[BUILD, MOVE]]), over)).map((d) =>
        d.kind === 'hold' ? d.reason : d.kind,
      );
    expect(hold({ liveV: false })).toEqual(['relay_unchecked']);
    expect(hold({ failover: false })).toEqual(['failover_off']);
  });

  it("no move asked and no drain: nothing is decided; a drain decides every build with the drain's grace", () => {
    expect(drainDecisions(mIn(new Map()))).toEqual([]);
    const ds = drainDecisions(mIn(new Map([[BUILD, MOVE]]), { drain: true }));
    expect(ds.map((d) => d.buildId).sort()).toEqual([BUILD, OTHER].sort());
    expect(ds.every((d) => d.kind === 'release' && d.graceS === 120)).toBe(true);
  });

  it("on a shared worker, the earliest request decides the unit's grace, since and `to`; equal, the first by id (review R10)", () => {
    const i = mIn(
      new Map([
        [BUILD, { graceS: 30, since: NOW_S - 1, to: 'host-c' }],
        [OTHER, { graceS: 90, since: NOW_S - 9 }],
      ]),
    );
    Object.assign(i.docs[0]!.builds[1]!, { worker: FENCED, handle: TWIN });
    expect(
      drainDecisions(i).map((d) => (d.kind === 'release' ? [d.graceS, d.since, d.to] : d.reason)),
    ).toEqual([
      [90, NOW_S - 9, 'host-b'],
      [90, NOW_S - 9, 'host-b'],
    ]);
    // Asked at the same second: BUILD (the smaller id) decides.
    const j = mIn(
      new Map([
        [BUILD, { graceS: 30, since: NOW_S - 1, to: 'host-c' }],
        [OTHER, { graceS: 90, since: NOW_S - 1 }],
      ]),
    );
    Object.assign(j.docs[0]!.builds[1]!, { worker: FENCED, handle: TWIN });
    expect(BUILD < OTHER).toBe(true);
    expect(
      drainDecisions(j).map((d) => (d.kind === 'release' ? [d.graceS, d.to] : d.reason)),
    ).toEqual([
      [30, 'host-c'],
      [30, 'host-c'],
    ]);
  });

  it('spentMoves: a request whose record does not parse is not spent (review R6)', () => {
    const hosts = new HostRegistry();
    hosts.setMove(BUILD, { graceSeconds: 60, host: 'host-a', epoch: 3, by: 'a', since: NOW_S });
    const d = makeDeps({ hosts });
    expect(spentMoves(d, new Map(), [BUILD], docs())).toEqual(new Map());
    expect(spentMoves(d, new Map(), [], docs())).toEqual(new Map([[BUILD, 'owner_changed']]));
  });

  it('two moved replicas of one set on one host go to two hosts (in-pass counting, D4)', () => {
    const i = mIn(
      new Map([
        [BUILD, MOVE],
        [OTHER, MOVE],
      ]),
    );
    for (const b of i.docs[0]!.builds) {
      b.replica = b.buildId === BUILD ? 0 : 1;
      b.request = { image: 'img@sha256:1', spec: {} };
    }
    const to = drainDecisions(i).map((d) => (d.kind === 'release' ? d.to : d.reason));
    expect(new Set(to)).toEqual(new Set(['host-b', 'host-c']));
  });
});
