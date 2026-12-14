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

/**
 * A JPEG up to its frame header: SOI, a JFIF APP0, a DHT (a C-range marker that is not a frame
 * header), a fill byte, then the frame header `sof` (SOF0, baseline, by default), and EOI.
 */
export function jpeg(width: number, height: number, sof = 0xc0): Buffer {
  const seg = (marker: number, body: number[]) => {
    const len = body.length + 2;
    return [0xff, marker, len >> 8, len & 0xff, ...body];
  };
  return Buffer.from([
    0xff,
    0xd8,
    ...seg(0xe0, [...Buffer.from('JFIF\0', 'latin1'), 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...seg(0xc4, [0]),
    0xff,
    ...seg(sof, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]),
    0xff,
    0xd9,
  ]);
}

/** A GIF89a header: the logical screen's width and height, then flags, background and aspect. */
export const gif = (width: number, height: number): Buffer =>
  Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    u16le(width),
    u16le(height),
    Buffer.from([0, 0, 0]),
  ]);

/**
 * A WebP header with one chunk. `width` and `height` are the pixel sizes, except for `VP8 `, where
 * they are written as given, so a test can set the two scale bits above the 14-bit size.
 */
export function webp(kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): Buffer {
  const data =
    kind === 'VP8 '
      ? Buffer.concat([Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a]), u16le(width), u16le(height)])
      : kind === 'VP8L'
        ? Buffer.concat([Buffer.from([0x2f]), u32le((width - 1) | ((height - 1) << 14))])
        : Buffer.concat([Buffer.from([0, 0, 0, 0]), u24le(width - 1), u24le(height - 1)]);
  return Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    u32le(4 + 8 + data.length),
    Buffer.from('WEBP', 'latin1'),
    Buffer.from(kind, 'latin1'),
    u32le(data.length),
    data,
  ]);
}
