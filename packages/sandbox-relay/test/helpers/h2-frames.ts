/** The HTTP/2 frame types the keepalive suites tell apart (RFC 9113 §6.7, §6.8). */
export const H2_PING = 0x6;
export const H2_GOAWAY = 0x7;
export const H2_ACK = 0x1;
/** The client connection preface, `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`, sent before any frame. */
const PREFACE_BYTES = 24;

/**
 * A parser for one direction of a cleartext HTTP/2 connection: feed it the bytes as they arrive and
 * it calls `onFrame` with each frame's type and flags. `fromClient` skips the client preface.
 */
export function h2Frames(onFrame: (type: number, flags: number) => void, fromClient: boolean) {
  let buf = Buffer.alloc(0);
  let skip = fromClient ? PREFACE_BYTES : 0;
  return (chunk: Buffer): void => {
    buf = Buffer.concat([buf, chunk]);
    if (skip > 0) {
      const n = Math.min(skip, buf.length);
      buf = buf.subarray(n);
      skip -= n;
    }
    // A frame is a 9-byte header (24-bit length, type, flags, stream id) and its payload.
    while (buf.length >= 9) {
      const len = buf.readUIntBE(0, 3);
      if (buf.length < 9 + len) return;
      onFrame(buf[3]!, buf[4]!);
      buf = buf.subarray(9 + len);
    }
  };
}
