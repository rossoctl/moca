import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RELAY_LIVENESS_CAPABILITY, RELAY_LIVENESS_MS } from '../src/relay.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const LIVENESS_GO = resolve(REPO_ROOT, 'remote-worker/internal/session/liveness.go');

/**
 * Loud-throw reader, as message-size-coupling's: a renamed or reformatted Go constant must fail
 * the extraction rather than limp through as NaN and pass the comparison by accident.
 */
function readGo(re: RegExp, what: string): RegExpExecArray {
  const match = re.exec(readFileSync(LIVENESS_GO, 'utf8'));
  if (!match) {
    throw new Error(`could not find ${what} in liveness.go — constant renamed or reformatted?`);
  }
  return match;
}

describe("the relay's liveness frame is pinned to the worker's deadline (host failover §6.4)", () => {
  it("fits three RELAY_LIVENESS_MS intervals in the worker's LivenessDeadline", () => {
    // The worker ends an attach that goes LivenessDeadline without a frame, and accepts a relay
    // only when at least three frames fit in it, so one lost or late frame never ends an attach.
    // A relay interval above a third of the deadline would be refused by every worker that
    // requires the frames (SH_RELAY_LIVENESS=1), and unused by the rest.
    const m = readGo(
      /LivenessDeadline = (\d+) \* time\.Second/,
      '`LivenessDeadline = N * time.Second`',
    );
    expect(3 * RELAY_LIVENESS_MS).toBeLessThanOrEqual(Number(m[1]) * 1000);
  });

  it("names the worker's LivenessCapability", () => {
    const m = readGo(/LivenessCapability = "([^"]+)"/, '`LivenessCapability = "..."`');
    expect(RELAY_LIVENESS_CAPABILITY).toBe(m[1]);
  });
});
