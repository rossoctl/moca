import { crc32, deflateSync } from 'node:zlib';

// Image files for the `read` tests (#1355). The PNG is a real one; the others are each format's
// header up to the size fields, which is all `read` looks at: nothing here decodes pixels.

const u16le = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32le = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const u24le = (n: number) => u32le(n).subarray(0, 3);

/** A PNG chunk: length, type, data and CRC. */
export function chunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const n = Buffer.alloc(4);
  n.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([n, body, crc]);
}

/** A real PNG, 8-bit RGB and all red. `before` goes ahead of IDAT: an acTL makes it an APNG. */
export function png(width: number, height: number, before: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([255, 0, 0]))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...before,
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND'),
  ]);
}

/** A JPEG segment: its marker, its length (the body's plus 2), then the body. */
const seg = (marker: number, body: number[]) => {
  const len = body.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...body];
};

/**
 * A JPEG: SOI, a JFIF APP0, a DHT (a C-range marker that is not a frame header), a fill byte, the
 * frame header `sof` (SOF0, baseline, by default) at `precision` bits, then a scan (a header and
 * a few bytes of data) and EOI. `scan: false` ends after the frame header, with EOI. `thumbnail`
 * puts an EXIF APP1 first that holds a whole small JPEG, its own SOI to EOI.
 */
export function jpeg(
  width: number,
  height: number,
  o: { sof?: number; precision?: number; scan?: boolean; thumbnail?: boolean } = {},
): Buffer {
  const frame = [o.precision ?? 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1];
  return Buffer.from([
    0xff,
    0xd8,
    ...(o.thumbnail
      ? seg(0xe1, [...Buffer.from('Exif\0\0', 'latin1'), 0xff, 0xd8, 0xff, 0xd9])
      : []),
    ...seg(0xe0, [...Buffer.from('JFIF\0', 'latin1'), 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...seg(0xc4, [0]),
    0xff,
    ...seg(o.sof ?? 0xc0, [...frame, 0x11, 0]),
    ...(o.scan === false ? [] : [...seg(0xda, [1, 1, 0, 0, 63, 0]), 0x12, 0xff, 0x00, 0x34]),
    0xff,
    0xd9,
  ]);
}

/** A GIF89a: the logical screen's width and height, flags, background and aspect, the trailer. */
export const gif = (width: number, height: number): Buffer =>
  Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    u16le(width),
    u16le(height),
    Buffer.from([0, 0, 0, 0x3b]),
  ]);

/** A RIFF chunk: its fourcc, its length and its data, padded to an even length. */
export const webpChunk = (fourcc: string, data: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from(fourcc, 'latin1'),
    u32le(data.length),
    data,
    Buffer.alloc(data.length & 1),
  ]);

/** A WebP file of the given chunks, its RIFF size theirs plus the `WEBP` fourcc. */
export const riff = (chunks: Buffer[]): Buffer => {
  const body = Buffer.concat(chunks);
  return Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    u32le(4 + body.length),
    Buffer.from('WEBP', 'latin1'),
    body,
  ]);
};

/** A VP8 frame's first bytes: the frame tag (`frameType` 0 is a keyframe), start code, size. */
export const vp8 = (width: number, height: number, frameType = 0): Buffer =>
  Buffer.concat([Buffer.from([frameType, 0, 0, 0x9d, 0x01, 0x2a]), u16le(width), u16le(height)]);

/** A VP8L stream's first bytes: the signature, then the 14-bit width and height less one. */
export const vp8l = (width: number, height: number): Buffer =>
  Buffer.concat([Buffer.from([0x2f]), u32le((width - 1) | ((height - 1) << 14))]);

/**
 * A WebP with one image. `width` and `height` are the pixel sizes, except for `VP8 `, where they
 * are written as given, so a test can set the two scale bits above the 14-bit size. `VP8X` is the
 * extended form: its canvas size, then the image as a VP8L chunk.
 */
export function webp(kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  if (kind === 'VP8 ') return riff([webpChunk('VP8 ', vp8(width, height))]);
  if (kind === 'VP8L') return riff([webpChunk('VP8L', vp8l(width, height))]);
  const canvas = Buffer.concat([Buffer.from([0, 0, 0, 0]), u24le(width - 1), u24le(height - 1)]);
  return riff([webpChunk('VP8X', canvas), webpChunk('VP8L', vp8l(width, height))]);
}
