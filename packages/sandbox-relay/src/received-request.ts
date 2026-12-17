import type { ServiceDefinition } from '@grpc/grpc-js';

/**
 * The bytes a unary request arrived as, for the methods the relay forwards unchanged (lease
 * hints): LeaseHint and LeaseKeepalive. The generated handlers get the decoded request, which
 * drops fields the relay's generated code does not know; forwarding the received bytes instead
 * lets a newer client's fields reach a newer worker through an older relay.
 */
export interface Received {
  /** The encoded request; absent when it exceeded the cap given to keepReceived. */
  bytes?: Uint8Array;
  /** Its length in bytes. */
  size: number;
}

const RECEIVED = new WeakMap<object, Received>();

/**
 * `def` with each named method's deserializer also recording the bytes it decoded, read back with
 * receivedOf(request). A request over `maxBytes` is neither decoded nor copied: the handler gets an
 * empty request with only the size recorded, and refuses it. Otherwise the decoded request is
 * unchanged, so the handlers and their checks see what they always did.
 */
export function keepReceived<D extends ServiceDefinition>(
  def: D,
  methods: ReadonlyArray<keyof D & string>,
  maxBytes: number,
): D {
  const out = { ...def };
  for (const name of methods) {
    const m = def[name];
    if (!m) throw new Error(`keepReceived: no method ${name}`);
    out[name] = {
      ...m,
      requestDeserialize: (value: Buffer) => {
        if (value.length > maxBytes) {
          const empty = m.requestDeserialize(Buffer.alloc(0)) as object;
          RECEIVED.set(empty, { size: value.length });
          return empty;
        }
        const req = m.requestDeserialize(value) as object;
        // A copy: grpc-js may hand over a view into a larger buffer.
        RECEIVED.set(req, { bytes: new Uint8Array(value), size: value.length });
        return req;
      },
    } as D[typeof name];
  }
  return out;
}

/** What keepReceived recorded for `request`, or undefined for one it did not decode. */
export function receivedOf(request: object): Received | undefined {
  return RECEIVED.get(request);
}
