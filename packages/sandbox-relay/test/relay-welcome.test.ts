import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createRelay } from '../src/relay.js';
import type { SandboxRecord, RecordStore } from '@moca/harness';

// fakeRecords and fakeAttach are copied from relay-attach.test.ts, where they are file-local.
function fakeRecords() {
  const map = new Map<string, SandboxRecord>();
  const store: RecordStore = {
    put: vi.fn(async (r) => void map.set(r.sandboxId, r)),
    remove: vi.fn(async (id) => void map.delete(id)),
    list: async () => [...map.values()],
  };
  return { store, map };
}

/** Fake bidi Attach stream. Worker writes via emitData; relay writes via .write. */
function fakeAttach(token?: string) {
  const s = new EventEmitter() as EventEmitter & {
    metadata: { get: (k: string) => string[] };
    write: (f: unknown) => void;
    end: () => void;
    written: unknown[];
    emitData: (f: unknown) => void;
  };
  s.metadata = { get: (k) => (k === 'authorization' && token ? [`Bearer ${token}`] : []) };
  s.written = [];
  s.write = (f) => s.written.push(f);
  s.end = () => s.emit('end');
  s.emitData = (f) => s.emit('data', f);
  return s;
}

const hello = (sandboxId: string, capabilities: string[]) => ({
  hello: {
    sandboxId,
    labels: { team: 't1' },
    capabilities,
    image: 'img',
    arch: 'amd64',
    capacityMax: 4,
    trust: 'trusted',
  },
});

// The relay accepts a Hello synchronously inside the stream's data event, so the welcome (or its
// absence) is asserted as soon as the Hello is emitted.
describe('relay welcome frame', () => {
  it('sends welcome with epochChecked false to a worker advertising sbx:welcome-v1', () => {
    const { store } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => true } as never);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', ['python3', 'sbx:welcome-v1']));
    expect(s.written).toEqual([{ welcome: { epochChecked: false, livenessIntervalMs: 0 } }]);
  });

  it('sends no welcome to a worker without the capability', () => {
    const { store } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => true } as never);
    const s = fakeAttach('good');
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', ['python3']));
    expect(relay.parked()).toContain('sbx-1');
    expect(s.written).toEqual([]);
  });

  it('sends no welcome to a Hello refused for a bad token', () => {
    const { store } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => false } as never);
    const s = fakeAttach('bad');
    let ended = false;
    s.on('end', () => (ended = true));
    relay.onAttach(s as never);
    s.emitData(hello('sbx-1', ['python3', 'sbx:welcome-v1']));
    expect(ended).toBe(true);
    expect(relay.parked()).not.toContain('sbx-1');
    expect(s.written).toEqual([]);
  });

  it('sends no welcome to a refused duplicate', () => {
    const { store } = fakeRecords();
    const relay = createRelay({ records: store, validateToken: () => true } as never);
    const s1 = fakeAttach('good');
    relay.onAttach(s1 as never);
    s1.emitData(hello('sbx-1', ['python3', 'sbx:welcome-v1']));

    const s2 = fakeAttach('good');
    let s2Ended = false;
    s2.on('end', () => (s2Ended = true));
    relay.onAttach(s2 as never);
    s2.emitData(hello('sbx-1', ['python3', 'sbx:welcome-v1']));
    expect(s2Ended).toBe(true);
    expect(s2.written).toEqual([]);
  });
});
