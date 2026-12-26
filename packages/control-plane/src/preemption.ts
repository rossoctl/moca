import {
  costMib,
  hostManaged,
  isPersonal,
  runningOnHosts,
  wantedBuilds,
  type HostView,
  type Placement,
} from './activation.js';
import type { TemplateBuild, TemplateDoc } from './template-catalog.js';

/**
 * Preemption (self-serve templates §7.2): when a system-wide build fits none of its holders, for
 * memory headroom or for the host's active limit, the control plane asks its holders' agents to
 * stop idle personal workers to make room. This module only chooses: which unplaced system-wide
 * builds preemption can fit (`waiting`, so their lease is kept), and which personal workers to ask
 * (`preempt`). The worker itself says whether it is idle (`drain-if-idle`, §7.3); nothing here
 * changes the placement.
 */

/** One personal worker to ask to give way, and the system-wide build it makes room `for`. */
export interface Ask {
  template: string;
  buildId: string;
  worker: string;
  for: string;
}

/** What planPreemption reads from the host registry (in memory, §7.2). */
export interface PreemptInputs {
  /** The workers a pinned session's turn keeps (HostRegistry.sessionWorkers): never asked. */
  sessionWorkers: ReadonlySet<string>;
  /** worker -> epoch s of its last attach */
  startedAt: ReadonlyMap<string, number>;
  /** worker -> epoch s preemption stopped it */
  preemptedAt: ReadonlyMap<string, number>;
  /** worker -> epoch s before which it isn't asked again */
  busyUntil: ReadonlyMap<string, number>;
}

/** Not asked again for this long: a worker preemption stopped that has started since (no flap). */
export const PREEMPT_FLAP_S = 600;
/** A worker that answered busy (`preempt_refused`) is not asked again for this long. */
export const PREEMPT_BUSY_S = 60;
/**
 * A pending ask counts for this long from its FIRST ask (about four wanted polls; re-asks keep the
 * first time). A current agent answers within its run (§7.3), so an ask still unanswered past this
 * (an older agent that ignores `preempt`, a lost report) stops counting, and its worker is backed
 * off for PREEMPT_BUSY_S (§7.2).
 */
export const PREEMPT_ASK_TTL_S = 60;
/** The most subsets of one holder's candidates tried for one build before the greedy fallback. */
const SUBSET_CAP = 4096;

interface Candidate {
  template: string;
  buildId: string;
  worker: string;
  /** costMib plus its running VMs (vmCommittedMib): what stopping it frees on the host. */
  freesMib: number;
  /** Its last attach, epoch s; -Infinity when unknown (taken as the oldest). */
  started: number;
}

/**
 * Fills p.waiting and p.preempt (decisions 1–3, 6); never changes p.placed.
 *
 * Considered: the system-wide builds (not isPersonal) in p.unplaced for `memory` or `no_slot`, in
 * the wanted order. Candidates on a holder: the personal, registered, host-managed builds running
 * there (place()'s running set), placed there or unleased and not graced (draining: kept up by
 * their live sandboxes), most recently started first, except a worker held
 * by a session, one on a braked host (stale or under pressure: the whole host is skipped), one
 * preemption stopped less than PREEMPT_FLAP_S ago that has started again since, and one that
 * answered busy until its busyUntil. A holder whose agent does not report `limits.preempt: true`
 * (an older agent, §8.2) offers none. Each candidate goes to at most one waiting build per pass.
 *
 * Stopping a candidate frees one slot and its costMib plus its vmCommittedMib (decision 1). A
 * holder's room is its free slots and, where it reports memory, its headroom, with its graced
 * workers given way (place() displaces them for a wanted build). On each holder, the fewest
 * candidates that make the build fit, the first such set in most-recent-first order (subsets by
 * size, then lexicographic by recency rank, at most SUBSET_CAP per holder; past it, greedy
 * most-recent-first); between holders, the fewest, then the most recent pick, then the host id
 * (decision 2). A build that fits on no holder even with every candidate stopped is not waiting
 * (decision 3). The room a waiting build takes, and what its asks free, carry to the next one.
 * `pins`: place()'s, so a pinned build is considered on its pin alone.
 */
export function planPreemption(
  docs: TemplateDoc[],
  hosts: HostView[],
  p: Placement,
  nowS: number,
  inp: PreemptInputs,
  pins?: ReadonlyMap<string, string>,
): void {
  p.waiting.clear();
  p.preempt.clear();
  const wanted = wantedBuilds(docs, nowS).filter(({ doc, build }) => {
    const why = p.unplaced.get(build.buildId);
    return !isPersonal(doc) && (why === 'memory' || why === 'no_slot');
  });
  if (wanted.length === 0) return;
  const { runningBuilds } = runningOnHosts(docs, hosts);
  const docOf = new Map<string, { doc: TemplateDoc; build: TemplateBuild }>();
  for (const doc of docs)
    for (const build of doc.builds)
      if (build.status === 'registered' && !docOf.has(build.buildId))
        docOf.set(build.buildId, { doc, build });
  const flapping = (w: string): boolean => {
    const stopped = inp.preemptedAt.get(w);
    if (stopped === undefined || nowS - stopped >= PREEMPT_FLAP_S) return false;
    return (inp.startedAt.get(w) ?? -Infinity) > stopped;
  };
  // Per usable holder: its room (slots, and memory or null with no memory figures) and its
  // candidates, most recently started first. A braked host is not usable at all.
  interface Room {
    h: HostView;
    slots: number;
    memMib: number | null;
    cands: Candidate[];
  }
  const rooms = new Map<string, Room>();
  for (const h of hosts) {
    const u = p.memory.get(h.id);
    if (u && u.brake !== null) continue;
    let memMib: number | null = null;
    if (u) {
      const m = h.memory!;
      const inv = new Set(m.running ?? []);
      // place()'s headroom, unclamped: the displaced graced workers the inventory shows are free
      // on its MemAvailable side once stopped (they are already off `used`).
      let freed = 0;
      for (const [id, at] of p.displaced) {
        const e = docOf.get(id);
        if (at === h.id && e && inv.has(e.build.worker)) freed += costMib(e.build);
      }
      memMib = Math.min(
        m.totalMib! - m.floorMib! - u.usedMib,
        m.availableMib! - m.floorMib! - u.pendingMib + freed,
      );
    }
    // Graced workers give way to a wanted build: their slot and their memory count as room.
    let graced = 0;
    for (const [id, g] of p.graced) {
      if (g.host !== h.id) continue;
      const e = docOf.get(id);
      graced += e ? costMib(e.build) : 0;
    }
    if (memMib !== null) memMib += graced;
    // A personal build placed here but not running was placed after every system-wide build (the
    // wanted order): at a waiting build's turn its slot and its cost (in `used` and, as pending,
    // in both memory bounds) were still free, and it loses its place to a system-wide one (§7.1).
    let later = 0;
    let laterMib = 0;
    const runs = runningBuilds.get(h.id) ?? new Set<string>();
    for (const [id, at] of p.placed) {
      const e = docOf.get(id);
      if (at !== h.id || runs.has(id) || !e || !isPersonal(e.doc)) continue;
      later += 1;
      laterMib += costMib(e.build);
    }
    if (memMib !== null) memMib += laterMib;
    // Only a host whose agent says it handles `preempt` (inventory `limits.preempt: true`) offers
    // candidates: an older agent ignores the list, so asking it would stop nothing and only hold
    // the system-wide build (and the asked workers' mints) waiting (§8.2).
    const cands: Candidate[] = [];
    for (const id of h.preempt === true ? (runningBuilds.get(h.id) ?? []) : []) {
      const e = docOf.get(id);
      if (!e || !hostManaged(e.build) || !isPersonal(e.doc)) continue;
      // Placed here (leased), or running here with no lease, kept up by its live sandboxes
      // (draining): either is a running personal worker (§7.2), and the worker's own drain check
      // keeps a command or a lease VM safe (§7.3). A graced one is counted as room already; one
      // placed on another host is that host's to stop.
      const at = p.placed.get(id);
      if (at !== undefined ? at !== h.id : p.graced.has(id)) continue;
      const w = e.build.worker;
      if (w === '' || inp.sessionWorkers.has(w) || flapping(w)) continue;
      if ((inp.busyUntil.get(w) ?? -Infinity) > nowS) continue;
      cands.push({
        template: e.doc.id,
        buildId: id,
        worker: w,
        freesMib: costMib(e.build) + (h.memory?.vmCommittedMib?.[w] ?? 0),
        started: inp.startedAt.get(w) ?? -Infinity,
      });
    }
    cands.sort((a, b) => b.started - a.started || (a.worker < b.worker ? -1 : 1));
    rooms.set(h.id, { h, slots: h.activeLimit - (p.used.get(h.id) ?? 0) + later, memMib, cands });
  }
  const taken = new Set<string>();
  for (const { build } of wanted) {
    const cost = costMib(build);
    let best: { room: Room; pick: Candidate[] } | undefined;
    for (const room of [...rooms.values()].sort((a, b) => (a.h.id < b.h.id ? -1 : 1))) {
      const { h } = room;
      if (h.holds[build.buildId] === undefined) continue;
      // place()'s pin: room made on any other holder could never place it.
      const pin = pins?.get(build.buildId);
      if (pin !== undefined && h.id !== pin) continue;
      // place()'s drain (plan 4c D2): a draining host takes no unpinned build, so no room there.
      if (pin === undefined && h.draining === true) continue;
      if ((h.memory?.memfileMismatch ?? []).includes(build.buildId)) continue;
      const pick = fewest(
        room.cands.filter((c) => !taken.has(c.worker)),
        room.slots,
        room.memMib,
        cost,
      );
      if (pick === null) continue;
      if (!best || better(pick, best.pick)) best = { room, pick };
    }
    if (!best) continue;
    const { room, pick } = best;
    p.waiting.add(build.buildId);
    room.slots += pick.length - 1;
    if (room.memMib !== null) room.memMib += pick.reduce((s, c) => s + c.freesMib, 0) - cost;
    if (pick.length === 0) continue;
    const asks = p.preempt.get(room.h.id) ?? [];
    for (const c of pick) {
      taken.add(c.worker);
      asks.push({ template: c.template, buildId: c.buildId, worker: c.worker, for: build.buildId });
    }
    p.preempt.set(room.h.id, asks);
  }
}

/** Whether pick `a` is preferred to `b` on another holder: fewer, then more recently started. */
function better(a: Candidate[], b: Candidate[]): boolean {
  if (a.length !== b.length) return a.length < b.length;
  for (let i = 0; i < a.length; i++)
    if (a[i]!.started !== b[i]!.started) return a[i]!.started > b[i]!.started;
  return false; // equal: the earlier host id (the caller's order) keeps it
}

/**
 * On one holder, the fewest of `cands` (most recently started first) whose stop lets a build of
 * `cost` MiB fit: [] when it fits already, null when it does not fit even with all of them stopped.
 */
function fewest(
  cands: Candidate[],
  slots: number,
  memMib: number | null,
  cost: number,
): Candidate[] | null {
  const fits = (k: number, freed: number) =>
    slots + k >= 1 && (memMib === null || memMib + freed >= cost);
  const all = cands.reduce((s, c) => s + c.freesMib, 0);
  if (!fits(cands.length, all)) return null;
  if (fits(0, 0)) return [];
  let tried = 0;
  for (let k = 1; k <= cands.length; k++) {
    // k-subsets of the ranks 0..n-1 in lexicographic order.
    const idx = Array.from({ length: k }, (_, i) => i);
    for (;;) {
      if (++tried > SUBSET_CAP) return greedy(cands, fits);
      const freed = idx.reduce((s, i) => s + cands[i]!.freesMib, 0);
      if (fits(k, freed)) return idx.map((i) => cands[i]!);
      let i = k - 1;
      while (i >= 0 && idx[i] === cands.length - k + i) i--;
      if (i < 0) break;
      idx[i] = idx[i]! + 1;
      for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1]! + 1;
    }
  }
  return null;
}

/**
 * Past the subset cap: most recently started first, until the build fits. This may ask for more
 * workers than the true minimum (decision 2 allows it).
 */
function greedy(cands: Candidate[], fits: (k: number, freed: number) => boolean): Candidate[] {
  let freed = 0;
  for (let k = 1; k <= cands.length; k++) {
    freed += cands[k - 1]!.freesMib;
    if (fits(k, freed)) return cands.slice(0, k);
  }
  return cands; // unreachable: the caller checked that all of them fit
}
