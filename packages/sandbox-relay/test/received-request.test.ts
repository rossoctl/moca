import { describe, expect, it } from 'vitest';
import { LeaseHintRequest, SandboxExecService } from '@moca/k8s-sandbox';
import { keepReceived, receivedOf } from '../src/received-request.js';

// keepReceived wraps a method's deserializer so the handler can forward the bytes it was sent.

const def = keepReceived(SandboxExecService, ['leaseHint'], 16);
const deserialize = (b: Buffer) => def.leaseHint.requestDeserialize(b) as LeaseHintRequest;

describe('keepReceived', () => {
  it('records a copy of the bytes beside the decoded request', () => {
    const wire = Buffer.from(
      LeaseHintRequest.encode(LeaseHintRequest.fromPartial({ sessionId: 's1' })).finish(),
    );
    const req = deserialize(wire);
    expect(req.sessionId).toBe('s1');
    const got = receivedOf(req)!;
    expect(got.size).toBe(wire.length);
    expect(Array.from(got.bytes!)).toEqual(Array.from(wire));
    wire.fill(0); // the buffer grpc-js handed over may be reused
    expect(LeaseHintRequest.decode(got.bytes!).sessionId).toBe('s1');
  });

  it('does not decode or copy a request over the cap: an empty request with its size only', () => {
    const wire = Buffer.from(
      LeaseHintRequest.encode(LeaseHintRequest.fromPartial({ sessionId: 'x'.repeat(40) })).finish(),
    );
    const req = deserialize(wire);
    expect(req.sessionId).toBe('');
    expect(receivedOf(req)).toEqual({ size: wire.length });
  });

  it('leaves the other methods as they were', () => {
    expect(def.exec).toBe(SandboxExecService.exec);
    expect(receivedOf(LeaseHintRequest.fromPartial({}))).toBeUndefined();
  });
});
