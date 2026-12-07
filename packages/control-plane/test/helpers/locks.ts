import { onTestFinished, vi } from 'vitest';
import { SubjectQueue } from '../../src/subject-document.js';

type Watcher = { subject: string; queue?: SubjectQueue; queued: number; started: number };

const original = SubjectQueue.prototype.run;
let watchers: Set<Watcher> | undefined;

/** One spy per test, however many locks it watches, each run counted by every watcher it matches. */
function watch(w: Watcher) {
  if (!watchers) {
    const all = (watchers = new Set());
    const counted = function (this: SubjectQueue, s: string, op: () => Promise<unknown>) {
      const mine = [...all].filter((x) => x.subject === s && (!x.queue || x.queue === this));
      for (const x of mine) x.queued++;
      return original.call(this, s, () => {
        for (const x of mine) x.started++;
        return op();
      });
    };
    const run = vi
      .spyOn(SubjectQueue.prototype, 'run')
      .mockImplementation(counted as typeof SubjectQueue.prototype.run);
    onTestFinished(() => {
      run.mockRestore();
      watchers = undefined;
    });
  }
  watchers.add(w);
}

/**
 * The operations run on `subject`'s lock (a SubjectQueue run) since this was called: `queued`, how
 * many called it, and `held`, how many of those are waiting behind another (called, their op not yet
 * started), which nothing else shows. With `queue`, only that instance's runs count; without it, every
 * SubjectQueue's runs on `subject` do (TemplateCatalog.update queues on template ids too). A lock that
 * is removed outright leaves both at 0, so a test waiting on them fails at its timeout.
 */
export function lockOn(subject: string, queue?: SubjectQueue) {
  const w: Watcher = { subject, queue, queued: 0, started: 0 };
  watch(w);
  return { queued: () => w.queued, held: () => w.queued - w.started };
}

/** How many operations have queued on `subject`'s lock since this was called (see lockOn). */
export function queuedOn(subject: string, queue?: SubjectQueue): () => number {
  return lockOn(subject, queue).queued;
}
