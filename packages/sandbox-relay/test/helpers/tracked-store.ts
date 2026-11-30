import { RedisRecordStore, type SandboxRecord } from '@moca/harness';

/** A RedisRecordStore that keeps every write issued to it, so a test can wait for them to land. */
export class TrackedRecordStore extends RedisRecordStore {
  private writes: Promise<unknown>[] = [];
  private track(p: Promise<void>): Promise<void> {
    this.writes.push(p.catch(() => {}));
    return p;
  }
  override put(rec: SandboxRecord) {
    return this.track(super.put(rec));
  }
  override remove(sandboxId: string) {
    return this.track(super.remove(sandboxId));
  }
  override markDetached(sandboxId: string, atMs: number, ttlMs: number) {
    return this.track(super.markDetached(sandboxId, atMs, ttlMs));
  }
  override clearDetached(sandboxId: string) {
    return this.track(super.clearDetached(sandboxId));
  }
  /** Resolves once every write issued so far has settled. */
  async landed(): Promise<void> {
    while (this.writes.length) await Promise.all(this.writes.splice(0));
  }
}
