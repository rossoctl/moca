import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  processNameError,
  processSelector,
  type Exec,
  type ExecResult,
  type ProcessCall,
  type ProcessSelector,
} from './exec-conn.js';
import type { LeaseEvent } from './gen/sandbox/v1/sandbox.js';
import {
  LeaseControlError,
  processRow,
  startedProcessText,
  type LeaseStatusView,
  type SandboxModeName,
} from './lease.js';
import { PI_SCHEMAS } from './schemas.js';

/**
 * The seven tools SBX0 serves (spec §6.4), with Pi's names and input schemas, reimplemented over an
 * Exec with no Pi dependency (ADR-0042), plus `sandbox_info` and the lease's `reset` (plan 4), and
 * at lease+processes the four process tools (plan 5, spec §7), each one process call. Each
 * Pi tool costs ONE Exec -- edit two -- using the command shapes the prototype measured (#504's
 * fewer-execs.ts): on the microVM tier every per-exec Exec is a fresh VM, so a probe before the real
 * work costs as much as the work.
 *
 * The tools only depend on the `Exec` function type, never on the connection class. A machinery
 * failure (`ExecMachineryError`) or a refusal (`ExecRefusedError`) is THROWN, never returned as
 * text: it is not the command's output, and the MCP server maps it to a tool error that says so.
 */
export const WORKSPACE = '/workspace';
/** Pi's DEFAULT_MAX_LINES. */
export const MAX_LINES = 2000;
/** Pi's DEFAULT_MAX_BYTES. */
export const MAX_BYTES = 50 * 1024;
/** Pi's GREP_MAX_LINE_LENGTH. */
const GREP_MAX_LINE = 500;
/**
 * The file tools' explicit timeout. Short, so it fits the token already held: an Exec with no
 * timeout defaults to the token's whole lifetime and mints a fresh token on every call (spec §6.5).
 */
export const FILE_TOOL_TIMEOUT_S = 60;
/**
 * The most stdin one Exec may carry: the gRPC message limit is 16 MiB, and the request around the
 * stdin needs some of it. `write`, `edit` and `mocactl sbx push`/`put` refuse more.
 */
export const MAX_STDIN_BYTES = 14 * 1024 * 1024;
/**
 * The largest image `read` returns (#1355): Pi's limit, 4.5 MB of base64, under Amazon Bedrock's
 * 5 MB per image (the Claude API takes 10 MB). Pi resizes a larger image; this package has no
 * image library (ADR-0042), so `read` refuses it and says how to make a smaller copy.
 */
export const MAX_IMAGE_BYTES = Math.floor((4.5 * 1024 * 1024) / 4) * 3;
/**
 * The longest side `read` sends. The API takes 8000 px, but once a request holds more than 20
 * images it applies a stricter limit to each one, counting the images of earlier turns and tool
 * results. A client resends the whole conversation, so a long session passes 20. The API docs give
 * 3000 px as safe on every platform. Claude 4.7 and later scale a long edge over 2576 px down
 * anyway, so the model loses no detail it would have seen.
 */
export const MAX_IMAGE_SIDE = 3000;
export const TOOL_NAMES = [
  'bash',
  'read',
  'write',
  'edit',
  'grep',
  'find',
  'ls',
  'sandbox_info',
  'reset',
] as const;
/** The tools of level 2 (spec §7), served after the nine at lease+processes only. */
export const PROCESS_TOOL_NAMES = [
  'process_start',
  'process_list',
  'process_logs',
  'process_stop',
] as const;

/**
 * The lease calls a tool may make (spec §8.3): `LeaseControl` status and reset. An abort of `signal`
 * cancels the call (a reset may wait up to grace_limit, 30 min).
 */
export type LeaseCall = (
  op: 'status' | 'reset',
  opts?: { signal?: AbortSignal },
) => Promise<LeaseStatusView>;

/**
 * What a lease mode tells the model in place of "every call is a fresh VM" (plan 4): one guest
 * may serve several calls, so /tmp may last, but still no process does.
 */
export const LEASE_RULE =
  'consecutive calls may share one guest until it restarts; no process survives a call; /tmp lasts until the guest restarts';
/**
 * LEASE_RULE at lease+processes (plan 5): a tracked process does survive a call, so the rule names
 * only what does not, and PROCESS_RULE follows it.
 */
export const LEASE_PROCESSES_RULE =
  'consecutive calls may share one guest until it restarts; a process started with `&`, `nohup` or `setsid` does not survive the call; /tmp lasts until the guest restarts';
/**
 * What the `bash` description and the rules add at lease+processes (spec §7): background jobs
 * still end with the call, a tracked process does not.
 */
export const PROCESS_RULE =
  '`&`, `nohup` and `setsid` do not survive the call, and `process_start` does, when the sandbox allows it.';
export const RESET_ENDED_TEXT = 'lease ended (reset): the next command starts a new guest';
export const RESET_NONE_TEXT = 'no lease to reset';

/** A tool result's content: text, or an image `read` returned, in MCP's ImageContent shape. */
export type ToolContent =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

/** The model's input was malformed: reported as a tool error, and nothing was sent. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export interface SandboxTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * Exec cost: 1 for every tool, 2 for edit, 0 for sandbox_info and reset. Throws `ToolInputError` on
   * malformed input (nothing sent), and rethrows the Exec's own errors unchanged. The process
   * tools make their one Exec through `process`.
   */
  run(
    args: Record<string, unknown>,
    exec: Exec,
    signal?: AbortSignal,
    process?: ProcessCall,
  ): Promise<ToolResult>;
}

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const err = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** POSIX single-quoting for a shell word. */
export const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The command that writes its stdin to `path` ATOMICALLY: the `write` tool's, `edit`'s write-back
 * and `mocactl sbx put`'s (one implementation of the write).
 *
 * The content goes to a temp file beside the target, which then replaces it with `mv`, so a full
 * disk or a killed VM leaves either the old file or the new one, never a cut one. It creates the
 * parent directories, keeps an existing target's mode (a new file gets the umask's), and writes
 * through a symlink to the file it points to, keeping the link. On any failure it removes the temp
 * file and exits non-zero. A read-only target is refused, as a plain write would refuse it. A
 * hard link to the target is not updated (the inode is replaced), and a kill mid-write can leave a
 * hidden `.sbx-*` temp beside the target.
 *
 * `expectSha256` (edit's write-back) makes the write conditional: the target's sha256, taken after
 * the temp file is complete and just before the rename, must equal it, or nothing is written and
 * the command exits `WRITE_CONFLICT_EXIT` (a target that no longer exists has changed too). The
 * check and the rename are one shell step apart, not one atomic operation: a writer landing in
 * that instant is not caught, one landing at any point between the read and the write is.
 */
export function writeFileCommand(path: string, o: { expectSha256?: string } = {}): string {
  const want = o.expectSha256;
  if (want !== undefined && !/^[0-9a-f]{64}$/.test(want)) {
    throw new RangeError('expectSha256 must be a lowercase hex sha256');
  }
  // GNU `chmod --reference` on the sandbox; `stat -f %Lp` is the BSD fallback (local tests).
  const mode =
    'if [ -e "$p" ]; then chmod --reference="$p" -- "$t" 2>/dev/null || ' +
    'chmod "$(stat -c %a -- "$p" 2>/dev/null || stat -f %Lp "$p")" "$t"; ' +
    `else chmod "$(printf '%o' $(( 0666 & ~$(umask) )))" "$t"; fi`;
  // coreutils `sha256sum` in the sandbox image; `shasum -a 256` is the BSD fallback (local tests).
  const unchanged =
    want === undefined
      ? ''
      : '{ [ -f "$p" ] && h=$({ sha256sum -- "$p" 2>/dev/null || shasum -a 256 -- "$p"; } | ' +
        `cut -d ' ' -f 1) && [ "$h" = ${q(want)} ] || ` +
        `{ rm -f -- "$t"; echo "$p: changed since it was read" >&2; exit ${WRITE_CONFLICT_EXIT}; }; } && `;
  return (
    `p=${q(path)}; if [ -L "$p" ]; then ` +
    'p=$(readlink -f -- "$p") || { echo "$p: cannot resolve the symlink" >&2; exit 1; }; fi; ' +
    'if [ -d "$p" ]; then echo "$p: Is a directory" >&2; exit 1; fi; ' +
    // The rename would replace a read-only file in a writable directory; refuse it, as a plain write would.
    'if [ -e "$p" ] && [ ! -w "$p" ]; then echo "$p: Permission denied" >&2; exit 1; fi; ' +
    'd=$(dirname -- "$p"); mkdir -p -- "$d" || exit 1; ' +
    't=$(mktemp "$d/.sbx-XXXXXX") || exit 1; ' +
    `if cat > "$t" && { ${mode}; } && ${unchanged}mv -f -- "$t" "$p"; then exit 0; fi; ` +
    'rm -f -- "$t"; exit 1'
  );
}
/** `writeFileCommand`'s exit status when `expectSha256` did not match: nothing was written. */
export const WRITE_CONFLICT_EXIT = 3;

/** Pi's line-ending and BOM handling for `edit` (edit-diff.ts), so CRLF files stay CRLF. */
function detectLineEnding(content: string): '\r\n' | '\n' {
  const crlf = content.indexOf('\r\n');
  const lf = content.indexOf('\n');
  if (lf === -1 || crlf === -1) return '\n';
  return crlf < lf ? '\r\n' : '\n';
}
/** CRLF beside a lone LF, or a bare CR: one ending cannot be restored to every line. */
const mixedLineEndings = (text: string): boolean =>
  /\r(?!\n)/.test(text) || (text.includes('\r\n') && /(?<!\r)\n/.test(text));
const normalizeToLF = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
const restoreLineEndings = (text: string, ending: '\r\n' | '\n'): string =>
  ending === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
const stripBom = (content: string): { bom: string; text: string } =>
  content.startsWith('\uFEFF')
    ? { bom: '\uFEFF', text: content.slice(1) }
    : { bom: '', text: content };

/** A model-supplied string must not carry NUL: no shell word or path can hold one. */
function noNul(k: string, v: string): string {
  if (v.includes('\0')) throw new ToolInputError(`${k} must not contain NUL characters`);
  return v;
}

function str(a: Record<string, unknown>, k: string): string {
  const v = a[k];
  if (typeof v !== 'string' || v.length === 0) {
    throw new ToolInputError(`${k} is required and must be a non-empty string`);
  }
  return noNul(k, v);
}
function optStr(a: Record<string, unknown>, k: string): string | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length === 0) {
    throw new ToolInputError(`${k} must be a non-empty string`);
  }
  return noNul(k, v);
}
function optInt(
  a: Record<string, unknown>,
  k: string,
  min: number,
  max?: number,
): number | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (max !== undefined) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      throw new ToolInputError(`${k} must be a whole number from ${min} to ${max}`);
    }
    return v;
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
    throw new ToolInputError(`${k} must be a whole number of at least ${min}`);
  }
  return v;
}

/** The most a uint32 proto field holds: ProcessArgs.tail's cap (PR #814 review). */
export const MAX_UINT32 = 0xffffffff;
const optBool = (a: Record<string, unknown>, k: string): boolean => a[k] === true;

/** Pi's formatSize. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ascii = (b: Buffer, at: number, s: string): boolean =>
  b.length >= at + s.length && b.toString('latin1', at, at + s.length) === s;

/**
 * The image types `read` returns as images (Pi's: jpg, png, gif, webp), told by their first bytes
 * as Pi's `detectSupportedImageMimeType` tells them, so no image library is needed. Pi leaves out
 * an animated PNG and a JPEG-LS file, so this does too: both are then binary files. One change: a
 * GIF needs its whole signature, not just `GIF`. Pi decodes every image and drops one that fails,
 * but nothing decodes here, so a text file starting "GIFs are…" would go to the API as an image.
 */
export function imageMimeType(b: Buffer): string | undefined {
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return b[3] === 0xf7 ? undefined : 'image/jpeg';
  }
  if (
    b.length >= 16 &&
    b.subarray(0, 8).equals(PNG_SIGNATURE) &&
    b.readUInt32BE(8) === 13 &&
    ascii(b, 12, 'IHDR')
  ) {
    return animatedPng(b) ? undefined : 'image/png';
  }
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return 'image/gif';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'image/webp';
  return undefined;
}

/** A PNG with an `acTL` chunk before its first `IDAT` is animated (APNG). */
function animatedPng(b: Buffer): boolean {
  for (let at = 8; at + 8 <= b.length;) {
    if (ascii(b, at + 4, 'acTL')) return true;
    if (ascii(b, at + 4, 'IDAT')) return false;
    at += 12 + b.readUInt32BE(at);
  }
  return false;
}

/** What `checkImage` finds: the image's size, or why the model's API would refuse it. */
export type ImageCheck =
  | { width: number; height: number }
  | {
      problem: string;
      /** `wait`: the file ends early (still being written?); `convert`: a JPEG kind to convert. */
      fix?: 'wait' | 'convert';
    };

const PNG_IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const UNREADABLE: ImageCheck = { problem: 'has a header that cannot be read' };
const cutShort = (why: string): ImageCheck => ({ problem: `is cut short (${why})`, fix: 'wait' });
/** The file ends before its header does: a screenshot caught mid-write, or a partial download. */
const HEADER_CUT = cutShort('it ends inside its header');

/**
 * An image's width and height, or why the model's API would refuse it (#1355). A refused image
 * stays in the conversation the client resends, so it can fail every later request too. Nothing
 * here decodes pixels, so this checks what a header and the file's end show: the header itself,
 * a file cut short (a screenshot still being written, a partial download), and the JPEG kinds a
 * decoder may not take. A file damaged in its middle still gets through; only decoding finds that.
 */
export function checkImage(b: Buffer, mimeType: string): ImageCheck {
  let c: ImageCheck;
  try {
    if (mimeType === 'image/png') c = checkPng(b);
    else if (mimeType === 'image/gif') c = checkGif(b);
    else if (mimeType === 'image/jpeg') c = checkJpeg(b);
    else c = checkWebp(b);
  } catch {
    // A read past the end (RangeError): the file ends where its header says there is more.
    return HEADER_CUT;
  }
  return 'problem' in c || (c.width > 0 && c.height > 0) ? c : UNREADABLE;
}

/** IHDR's size, and an IEND chunk. Bytes after IEND are allowed. */
function checkPng(b: Buffer): ImageCheck {
  const size = { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  return b.includes(PNG_IEND) ? size : cutShort('no IEND chunk');
}

/** The logical screen's size, and the trailer byte a GIF ends with. */
function checkGif(b: Buffer): ImageCheck {
  const size = { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  return b[b.length - 1] === 0x3b ? size : cutShort('no GIF trailer');
}

/** The frame kinds besides baseline (SOF0), extended (SOF1) and progressive (SOF2). */
const JPEG_KINDS: Record<number, string> = {
  0xc3: 'lossless',
  0xc5: 'hierarchical',
  0xc6: 'hierarchical',
  0xc7: 'hierarchical',
  0xc9: 'arithmetic-coded',
  0xca: 'arithmetic-coded',
  0xcb: 'arithmetic-coded',
  0xcd: 'hierarchical arithmetic-coded',
  0xce: 'hierarchical arithmetic-coded',
  0xcf: 'hierarchical arithmetic-coded',
};

/**
 * The first frame header's size, walking the segments to the first scan, and an end-of-image
 * marker after that scan's start. An EXIF thumbnail ends with its own EOI before the frame
 * header, so it does not count; data after the EOI (a phone's motion photo) is allowed. Only an
 * 8-bit baseline, extended or progressive frame is taken, the kinds every decoder reads.
 */
function checkJpeg(b: Buffer): ImageCheck {
  let size: { width: number; height: number } | undefined;
  let at = 2;
  // While a marker is left: an EOI can be a file's last two bytes. A segment's length or frame
  // header past the end throws, and checkImage takes that as a file cut short.
  while (at + 2 <= b.length) {
    if (b[at] !== 0xff) return UNREADABLE;
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at++; // a fill byte
      continue;
    }
    // TEM, RSTn and SOI have no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9) {
      // EOI before any scan: the file is whole, but holds no image, so waiting will not help.
      return size
        ? { problem: 'has no image data (no scan before its end-of-image marker)' }
        : UNREADABLE;
    }
    if (marker === 0xda) {
      if (!size) return UNREADABLE; // a scan before any frame header
      return b.indexOf(JPEG_EOI, at + 2) >= 0
        ? size
        : cutShort('no end-of-image marker after its scan');
    }
    // SOF0-SOF15 less DHT (C4), JPG (C8) and DAC (CC): length, precision, height, width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const kind = JPEG_KINDS[marker];
      if (kind) {
        return {
          problem: `is a ${kind} JPEG (SOF${marker - 0xc0}), which the model's API may not decode`,
          fix: 'convert',
        };
      }
      const precision = b.readUInt8(at + 4);
      if (precision !== 8) {
        return {
          problem: `is a ${precision}-bit JPEG, which the model's API may not decode`,
          fix: 'convert',
        };
      }
      size = { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    }
    at += 2 + b.readUInt16BE(at + 2);
  }
  // The segments ran to the file's end with no scan. A phone's EXIF block, tens of KB, comes
  // before the frame header, so a partial download often stops there.
  return HEADER_CUT;
}

/**
 * The canvas size from a WebP's chunks. The RIFF size must fit the file and no chunk may run past
 * it, and there must be image data: a VP8 keyframe, a VP8L stream or an animation frame (ANMF).
 */
function checkWebp(b: Buffer): ImageCheck {
  const end = 8 + b.readUInt32LE(4);
  if (end > b.length) {
    return cutShort(`its RIFF header gives ${end} bytes, and the file has ${b.length}`);
  }
  let size: { width: number; height: number } | undefined;
  let image = false;
  for (let at = 12; at + 8 <= end;) {
    const fourcc = b.toString('latin1', at, at + 4);
    const n = b.readUInt32LE(at + 4);
    const data = at + 8;
    if (data + n > end) return cutShort(`its ${fourcc.trim()} chunk runs past the end`);
    if (fourcc === 'VP8X') {
      // Shorter than its 10 bytes, the canvas size would be read from the next chunk.
      if (n < 10) return UNREADABLE;
      size ??= { width: 1 + b.readUIntLE(data + 4, 3), height: 1 + b.readUIntLE(data + 7, 3) };
    } else if (fourcc === 'VP8 ') {
      // A keyframe: the frame-type bit clear, then the start code 9d 01 2a.
      if (n < 10 || (b[data]! & 1) !== 0 || b.readUIntBE(data + 3, 3) !== 0x9d012a) {
        return { problem: 'has no VP8 keyframe' };
      }
      size ??= {
        width: b.readUInt16LE(data + 6) & 0x3fff,
        height: b.readUInt16LE(data + 8) & 0x3fff,
      };
      image = true;
    } else if (fourcc === 'VP8L') {
      if (n < 5 || b[data] !== 0x2f) return { problem: 'has a VP8L chunk without its signature' };
      const v = b.readUInt32LE(data + 1);
      size ??= { width: 1 + (v & 0x3fff), height: 1 + ((v >>> 14) & 0x3fff) };
      image = true;
    } else if (fourcc === 'ANMF') {
      image = true;
    }
    at = data + n + (n & 1); // a chunk is padded to an even length
  }
  if (!image) return { problem: 'has no image data (no VP8, VP8L or ANMF chunk)' };
  return size ?? UNREADABLE;
}

/**
 * How to make a copy the model can take, with bash: a JPEG under the workspace's `.sbx/`. In
 * per-exec mode only the workspace outlasts the call (`/tmp` is gone by the next one), and a pull
 * never brings `.sbx/` back. `[0]`: an animation's first frame (otherwise one file per frame);
 * `>`: only ever shrink; JPEG at quality 85: a PNG of a photo can be larger than the original;
 * flattened on white: a JPEG has no transparency, and a transparent area would turn black.
 */
function copyHint(what: string, path: string, ws: string): string {
  const dir = posix.join(ws, '.sbx');
  const copy = posix.join(dir, 'small.jpg');
  return (
    `make ${what} with bash and read that: \`mkdir -p ${q(dir)} && magick ${q(`${path}[0]`)} ` +
    `-resize '2000x2000>' -background white -flatten -quality 85 ${q(copy)}\` (\`convert\` in ` +
    `ImageMagick 6; Python's Pillow works too). Keep the copy under ${dir}: it outlasts the ` +
    'call, and a pull never brings it back'
  );
}

/**
 * `read`'s answer for an image (#1355): the image itself, after a text line as Pi's has it, or a
 * refusal that says what to do instead. Never resized (see MAX_IMAGE_BYTES). With `images` off,
 * for a client whose model takes none, the image is only described.
 */
function imageResult(
  path: string,
  mimeType: string,
  r: ExecResult,
  ws: string,
  images: boolean,
): ToolResult {
  if (!images) {
    const bytes = r.truncated ? 'over 8 MiB' : formatSize(r.stdout.length);
    return ok(
      `${path} is an ${mimeType} image (${bytes}); not shown, since images are turned off for ` +
        'this server',
    );
  }
  const shrink = copyHint('a smaller copy', path, ws);
  if (r.truncated) {
    return err(
      `${path} is an ${mimeType} image larger than 8 MiB, the sandbox's output cap; ${shrink}`,
    );
  }
  if (r.stdout.length > MAX_IMAGE_BYTES) {
    return err(
      `${path} is an ${mimeType} image of ${formatSize(r.stdout.length)}, over the ` +
        `${formatSize(MAX_IMAGE_BYTES)} an image can be sent at; ${shrink}`,
    );
  }
  const size = checkImage(r.stdout, mimeType);
  if ('problem' in size) {
    const then =
      size.fix === 'wait'
        ? '. If it is still being written, read it again once it is complete'
        : size.fix === 'convert'
          ? `; to see it, ${copyHint('a copy', path, ws)}`
          : '';
    return err(
      `${path} is an ${mimeType} image that ${size.problem}; not sent, as the model's API ` +
        `would refuse it${then}`,
    );
  }
  const dims = `${size.width}x${size.height}`;
  if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE) {
    return err(
      `${path} is a ${dims} ${mimeType} image, over the ${MAX_IMAGE_SIDE} pixels a side an ` +
        `image can be sent at; ${shrink}`,
    );
  }
  return {
    content: [
      {
        type: 'text',
        text: `Read image file [${mimeType}] (${dims}, ${formatSize(r.stdout.length)})`,
      },
      { type: 'image', data: r.stdout.toString('base64'), mimeType },
    ],
  };
}

/** The last `max` bytes of `s`, starting on a character boundary. */
function lastBytes(s: string, max: number): string {
  const b = Buffer.from(s);
  let start = Math.max(0, b.length - max);
  while (start < b.length && (b[start]! & 0xc0) === 0x80) start++;
  return b.subarray(start).toString();
}

/** Keep the LAST lines (bash: the end of a build log is what matters), within both limits. */
function tail(text: string): string {
  const nl = text.endsWith('\n') ? '\n' : '';
  const lines = (nl ? text.slice(0, -1) : text).split('\n');
  if (lines.length <= MAX_LINES && Buffer.byteLength(text) <= MAX_BYTES) return text;
  let kept = lines.slice(-MAX_LINES);
  let bytes = Buffer.byteLength(kept.join('\n') + nl);
  while (bytes > MAX_BYTES && kept.length > 1) {
    bytes -= Buffer.byteLength(kept[0]!) + 1;
    kept = kept.slice(1);
  }
  if (bytes > MAX_BYTES) {
    const line = kept[0]!;
    return (
      `[Showing the last ${formatSize(MAX_BYTES)} of line ${lines.length} ` +
      `(${formatSize(Buffer.byteLength(line))})]\n${lastBytes(line, MAX_BYTES)}`
    );
  }
  return `[Showing the last ${kept.length} of ${lines.length} lines]\n${kept.join('\n')}${nl}`;
}

/** Pi's `appendStatus`: output, a blank line, then the status. */
const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ''}${status}`;

/** Why a file tool's Exec did not succeed, for its error text. */
const why = (r: ExecResult): string =>
  r.timedOutS !== undefined
    ? `timed out after ${r.timedOutS} seconds`
    : r.stderr.toString().trim() || `exit ${r.exitCode}`;

const capNote = (requested: number | undefined) =>
  requested === undefined
    ? "[timeout capped below the default, to fit the sandbox token's remaining lifetime]"
    : `[timeout capped below the requested ${requested}s, the sandbox token's lifetime]`;

export function sandboxTools(o: {
  info: () => Promise<string>;
  workspace?: string;
  /** The sandbox's mode, for the texts: a lease mode says calls may share a guest. */
  mode?: SandboxModeName;
  /** `reset`'s lease calls. Without them, `reset` fails as unavailable. */
  lease?: LeaseCall;
  /** The mode `reset` acts on, asked at each call (default `mode`): it may change mid-session. */
  currentMode?: () => Promise<SandboxModeName>;
  /**
   * Whether the pending event a reset answered with is the end this reset made (default: an end
   * with reason `reset`). The MCP server also marks it seen, so the next result does not repeat it.
   */
  resetEnded?: (pending: LeaseEvent | undefined) => boolean;
  /**
   * Whether `read` sends an image file as an image (default true). Off, for a client whose model
   * takes no images, it describes one instead: the server cannot tell what the model takes.
   */
  images?: boolean;
}): SandboxTool[] {
  const ws = o.workspace ?? WORKSPACE;
  const images = o.images ?? true;
  const leased = (o.mode ?? 'per-exec') !== 'per-exec'; // the texts' mode
  const level2 = o.mode === 'lease+processes';
  const at = (p: string): string => (posix.isAbsolute(p) ? posix.normalize(p) : posix.join(ws, p));
  const rel = (line: string): string =>
    line.startsWith(`${ws}/`) ? line.slice(ws.length + 1) : line;
  const fileOpts = (signal?: AbortSignal) => ({ timeoutS: FILE_TOOL_TIMEOUT_S, signal });
  const rules = leased
    ? `It runs in a remote sandbox whose working directory is ${ws}: ` +
      `${level2 ? LEASE_PROCESSES_RULE : LEASE_RULE}. There is no network beyond the ` +
      `operator's egress allowlist, and files under ${ws} persist. Calls run one at a time, so ` +
      'batch the work.'
    : `It runs in a remote sandbox whose working directory is ${ws}. Every call is a fresh VM: no ` +
      `process survives it, there is no network beyond the operator's egress allowlist, and files ` +
      `under ${ws} persist. Calls run one at a time, so batch the work.`;
  const size = `${MAX_LINES} lines or ${MAX_BYTES / 1024}KB`;

  const bash: SandboxTool = {
    name: 'bash',
    description:
      `Execute a bash command in ${ws}. ${rules} Returns stdout and stderr; output is truncated to ` +
      `the last ${size} (whichever is hit first). ` +
      (level2
        ? `${PROCESS_RULE} Start a server or watcher that must keep running with \`process_start\`. `
        : 'Never start background jobs or servers expecting them to keep running; chain the work ' +
          'into one command instead. ') +
      "Optionally provide a timeout in seconds; the default, and the maximum, is the sandbox's cap " +
      '(its token lifetime less 60 s).',
    inputSchema: PI_SCHEMAS.bash as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const command = str(a, 'command');
      const timeout = a.timeout;
      if (
        timeout !== undefined &&
        !(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0)
      ) {
        throw new ToolInputError('timeout must be a positive number of seconds');
      }
      // No timeout of our own: the connection defaults to, and caps at, the token's lifetime − 60 s.
      const r = await exec(command, { timeoutS: timeout, signal });
      const out = r.stdout.toString();
      const errText = r.stderr.toString();
      let body = tail(errText ? (out && !out.endsWith('\n') ? `${out}\n` : out) + errText : out);
      if (r.truncated) body += "\n[stdout exceeded the sandbox's 8 MiB cap and was cut]";
      if (r.timedOutS !== undefined) {
        const capped = r.capped
          ? ` (timeout capped at ${r.timedOutS}s, the sandbox token's lifetime)`
          : '';
        return err(appendStatus(body, `Command timed out after ${r.timedOutS} seconds${capped}`));
      }
      if (r.exitCode < 0) {
        return err(appendStatus(body, 'Command was killed (out of memory or a signal)'));
      }
      if (r.exitCode !== 0)
        return err(appendStatus(body, `Command exited with code ${r.exitCode}`));
      const text = body || '(no output)';
      return ok(r.capped ? appendStatus(text, capNote(timeout)) : text);
    },
  };

  const read: SandboxTool = {
    name: 'read',
    description:
      (images
        ? 'Read the contents of a file in the sandbox. Supports text files and images (jpg, png, ' +
          'gif, webp); an image is sent as an attachment, not resized, up to ' +
          `${formatSize(MAX_IMAGE_BYTES)} and ${MAX_IMAGE_SIDE} pixels a side. For a text file, ` +
          'output'
        : 'Read the contents of a text file in the sandbox. Images are turned off for this ' +
          'server, so an image file is described, not shown. Output') +
      ` is truncated to ${size} (whichever is hit first); use offset/limit for large ` +
      `files, and continue with offset until complete. ${rules}`,
    inputSchema: PI_SCHEMAS.read as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const path = at(str(a, 'path'));
      // Pi treats offset 0 as the start; so does this.
      const offset = Math.max(1, optInt(a, 'offset', 0) ?? 1);
      const limit = optInt(a, 'limit', 1);
      const r = await exec(`cat -- ${q(path)}`, fileOpts(signal));
      if (r.exitCode !== 0) return err(`Could not read ${path}: ${why(r)}`);
      // Before the 8 MiB check: a cut-off image still starts with its signature, and reading it
      // in parts with sed is no use.
      const mimeType = imageMimeType(r.stdout);
      if (mimeType) return imageResult(path, mimeType, r, ws, images);
      if (r.truncated) {
        return err(
          `${path} is larger than 8 MiB, the sandbox's output cap; read it in parts with bash ` +
            `(sed -n '1,${MAX_LINES}p' ${q(path)})`,
        );
      }
      if (r.stdout.includes(0)) {
        return ok(`${path} is a binary file (${r.stdout.length} bytes); not shown`);
      }
      const text = r.stdout.toString();
      const nl = text.endsWith('\n') ? '\n' : '';
      const lines = text === '' ? [] : (nl ? text.slice(0, -1) : text).split('\n');
      const total = lines.length;
      if (offset > Math.max(total, 1)) {
        return err(`Offset ${offset} is beyond end of file (${total} lines total)`);
      }
      const start = offset - 1;
      const want = lines.slice(start, limit === undefined ? undefined : start + limit);
      const shown: string[] = [];
      let bytes = 0;
      let byBytes = false;
      for (const l of want) {
        const b = Buffer.byteLength(l) + (shown.length > 0 ? 1 : 0);
        if (shown.length >= MAX_LINES) break;
        if (bytes + b > MAX_BYTES) {
          byBytes = true;
          break;
        }
        shown.push(l);
        bytes += b;
      }
      if (shown.length === 0 && want.length > 0) {
        // Pi's wording: the first line alone is over the byte limit.
        return ok(
          `[Line ${offset} is ${formatSize(Buffer.byteLength(want[0]!))}, exceeds ` +
            `${formatSize(MAX_BYTES)} limit. Use bash: sed -n '${offset}p' ${q(path)} | head -c ${MAX_BYTES}]`,
        );
      }
      const end = start + shown.length;
      if (end === total) return ok(shown.join('\n') + (shown.length ? nl : ''));
      const limitNote = byBytes ? ` (${formatSize(MAX_BYTES)} limit)` : '';
      return ok(
        `${shown.join('\n')}\n\n[Showing lines ${offset}-${end} of ${total}${limitNote}. ` +
          `Use offset=${end + 1} to continue.]`,
      );
    },
  };

  const write: SandboxTool = {
    name: 'write',
    description:
      'Write content to a file in the sandbox. Creates the file if it does not exist, overwrites ' +
      `it if it does, and creates parent directories. ${rules}`,
    inputSchema: PI_SCHEMAS.write as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const path = at(str(a, 'path'));
      if (typeof a.content !== 'string') {
        throw new ToolInputError('content is required and must be a string');
      }
      const data = Buffer.from(a.content);
      if (data.length > MAX_STDIN_BYTES) {
        throw new ToolInputError(
          `content is ${formatSize(data.length)}, over the ${formatSize(MAX_STDIN_BYTES)} one call ` +
            'can carry; write it in parts (write the first part, then append with bash)',
        );
      }
      const r = await exec(writeFileCommand(path), { stdin: data, ...fileOpts(signal) });
      if (r.exitCode !== 0) return err(`Could not write ${path}: ${why(r)}`);
      return ok(`Successfully wrote ${data.length} bytes to ${path}`);
    },
  };

  const edit: SandboxTool = {
    name: 'edit',
    description:
      'Edit a single file in the sandbox using exact text replacement. Every edits[].oldText must ' +
      'match a unique, non-overlapping region of the original file. If two changes affect the same ' +
      `block or nearby lines, merge them into one edit instead of emitting overlapping edits. ${rules}`,
    inputSchema: PI_SCHEMAS.edit as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const path = at(str(a, 'path'));
      const edits = a.edits;
      if (!Array.isArray(edits) || edits.length === 0) {
        throw new ToolInputError(
          'Edit tool input is invalid. edits must contain at least one replacement.',
        );
      }
      const many = edits.length > 1;
      const parsed = edits.map((e, i) => {
        const x = (typeof e === 'object' && e !== null ? e : {}) as Record<string, unknown>;
        if (typeof x.oldText !== 'string' || x.oldText === '' || typeof x.newText !== 'string') {
          throw new ToolInputError(
            `${many ? `edits[${i}]` : 'the edit'} needs a non-empty oldText and a newText`,
          );
        }
        return { oldText: x.oldText, newText: x.newText };
      });
      const r = await exec(`cat -- ${q(path)}`, fileOpts(signal));
      if (r.exitCode !== 0) return err(`Could not edit file: ${path}. ${why(r)}.`);
      // A cut read would be written back cut: refuse BEFORE writing (data loss otherwise).
      if (r.truncated) {
        return err(
          `Could not edit file: ${path}. It is larger than 8 MiB, the sandbox's output cap, so it ` +
            'cannot be edited whole; use bash (sed -i) instead.',
        );
      }
      const raw = r.stdout.toString();
      // Bytes that are not UTF-8 would come back as U+FFFD: refuse instead of corrupting them.
      if (!Buffer.from(raw).equals(r.stdout)) {
        return err(
          `Could not edit file: ${path}. It is not valid UTF-8 text, and editing it here would ` +
            'corrupt it; use bash instead.',
        );
      }
      // Pi's matching: on LF-normalized text without the BOM (the model never sends an invisible
      // BOM or CRs); the endings and the BOM are restored on write. Pi's fuzzy pass (NFKC, smart
      // quotes, trailing spaces) is left out on purpose: when it matches, Pi writes the WHOLE file
      // back in normalized form, which rewrites lines the edit never touched.
      const { bom, text: unbom } = stripBom(raw);
      // Normalizing and restoring one ending would rewrite the lines with the other: refuse, as
      // Pi's fuzzy pass is refused above, rather than touch lines the edit never named.
      if (mixedLineEndings(unbom)) {
        return err(
          `Could not edit file: ${path}. It has mixed line endings (CRLF beside LF, or a bare CR), ` +
            "and editing it here would rewrite every line's ending; use bash instead.",
        );
      }
      const ending = detectLineEnding(unbom);
      const original = normalizeToLF(unbom);
      const wanted = parsed.map((e) => ({
        oldText: normalizeToLF(e.oldText),
        newText: normalizeToLF(e.newText),
      }));
      const spans: { i: number; start: number; end: number; newText: string }[] = [];
      for (const [i, e] of wanted.entries()) {
        const first = original.indexOf(e.oldText);
        if (first < 0) {
          return err(
            many
              ? `Could not find edits[${i}] in ${path}. The oldText must match exactly including all whitespace and newlines.`
              : `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
          );
        }
        const count = original.split(e.oldText).length - 1;
        if (count > 1) {
          return err(
            many
              ? `Found ${count} occurrences of edits[${i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`
              : `Found ${count} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
          );
        }
        spans.push({ i, start: first, end: first + e.oldText.length, newText: e.newText });
      }
      spans.sort((x, y) => x.start - y.start);
      for (let k = 1; k < spans.length; k++) {
        if (spans[k]!.start < spans[k - 1]!.end) {
          return err(
            `edits[${spans[k - 1]!.i}] and edits[${spans[k]!.i}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
          );
        }
      }
      let next = '';
      let pos = 0;
      for (const s of spans) {
        next += original.slice(pos, s.start) + s.newText;
        pos = s.end;
      }
      next += original.slice(pos);
      if (next === original) {
        return err(
          many
            ? `No changes made to ${path}. The replacements produced identical content.`
            : `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
        );
      }
      const out = Buffer.from(bom + restoreLineEndings(next, ending));
      if (out.length > MAX_STDIN_BYTES) {
        return err(
          `Could not edit file: ${path}. The result is ${formatSize(out.length)}, over the ` +
            `${formatSize(MAX_STDIN_BYTES)} one call can carry; use bash (sed -i) instead.`,
        );
      }
      // Optimistic concurrency: written only if the file is still the one read, so a concurrent
      // writer (another client, or a cancelled call still running remotely) is never overwritten.
      const read = createHash('sha256').update(r.stdout).digest('hex');
      const w = await exec(writeFileCommand(path, { expectSha256: read }), {
        stdin: out,
        ...fileOpts(signal),
      });
      if (w.exitCode === WRITE_CONFLICT_EXIT && w.timedOutS === undefined) {
        return err(
          `Could not edit file: ${path}. It changed since it was read, so nothing was written; ` +
            'read it again and redo the edit.',
        );
      }
      if (w.exitCode !== 0) return err(`Could not edit file: ${path}. ${why(w)}.`);
      return ok(`Successfully replaced ${spans.length} block(s) in ${path}.`);
    },
  };

  const grep: SandboxTool = {
    name: 'grep',
    description:
      'Search file contents in the sandbox with ripgrep (hidden files included, .git excluded; ' +
      'respects .gitignore). Returns matching lines as path:line:text, with paths relative to ' +
      `${ws}. Output is truncated to limit matches (default 100) or ${MAX_BYTES / 1024}KB; long ` +
      `lines are cut to ${GREP_MAX_LINE} chars. ${rules}`,
    inputSchema: PI_SCHEMAS.grep as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const pattern = str(a, 'pattern');
      const path = at(optStr(a, 'path') ?? ws);
      const glob = optStr(a, 'glob');
      const context = optInt(a, 'context', 0) ?? 0;
      const limit = optInt(a, 'limit', 1) ?? 100;
      const flags = [
        // -H: a single-file search still prints the file name, as Pi's does.
        '-n -H --no-heading --color=never --hidden',
        optBool(a, 'ignoreCase') ? '-i' : '',
        optBool(a, 'literal') ? '-F' : '',
        context ? `-C ${context}` : '',
        glob ? `--glob ${q(glob)}` : '',
        // LAST: in ripgrep the later --glob wins, so a user glob such as '*' cannot re-admit .git.
        "--glob '!.git'",
      ]
        .filter(Boolean)
        .join(' ');
      // The most lines `limit` matches can take: each with its context, and `--` between groups.
      const cap = limit * (2 * context + 1) + (context ? limit - 1 : 0);
      const r = await exec(
        `f=$(mktemp) || exit 2; rg ${flags} -e ${q(pattern)} -- ${q(path)} > "$f"; code=$?; ` +
          `head -n ${cap + 1} "$f"; rm -f "$f"; exit $code`,
        fileOpts(signal),
      );
      if (r.timedOutS !== undefined) return err(`grep ${why(r)}`);
      if (r.exitCode === 1) return ok('No matches found');
      if (r.exitCode !== 0) {
        return err(r.stderr.toString().trim() || `ripgrep exited with code ${r.exitCode}`);
      }
      const all = r.stdout
        .toString()
        .split('\n')
        .filter((l) => l.length > 0);
      if (all.length === 0) return ok('No matches found');
      const notices: string[] = [];
      let lines = all;
      if (lines.length > cap) {
        lines = lines.slice(0, cap);
        notices.push(
          `${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`,
        );
      }
      let cut = false;
      lines = lines.map((l) => {
        const x = rel(l);
        if (x.length <= GREP_MAX_LINE) return x;
        cut = true;
        return `${x.slice(0, GREP_MAX_LINE)}... [truncated]`;
      });
      const head = headBytes(lines);
      if (head.cut) notices.push(`${formatSize(MAX_BYTES)} limit reached`);
      if (cut) {
        notices.push(
          `Some lines truncated to ${GREP_MAX_LINE} chars. Use read tool to see full lines`,
        );
      }
      return ok(head.text + (notices.length ? `\n\n[${notices.join('. ')}]` : ''));
    },
  };

  const find: SandboxTool = {
    name: 'find',
    description:
      'Search for files by glob pattern in the sandbox (hidden files included, .git excluded; ' +
      'respects .gitignore). Returns matching file paths relative to the search directory, sorted. ' +
      `Output is truncated to limit results (default 1000) or ${MAX_BYTES / 1024}KB. ${rules}`,
    inputSchema: PI_SCHEMAS.find as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const pattern = str(a, 'pattern');
      const path = at(optStr(a, 'path') ?? ws);
      const limit = optInt(a, 'limit', 1) ?? 1000;
      // Exit 3 (which rg never uses) says the directory is missing.
      const r = await exec(
        `cd -- ${q(path)} || exit 3; f=$(mktemp) || exit 2; ` +
          // '!.git' LAST: the later --glob wins in ripgrep, so '*' or '**/*' cannot list .git.
          `rg --files --hidden --glob ${q(pattern)} --glob '!.git' > "$f"; code=$?; ` +
          `echo "__total:$(wc -l < "$f" | tr -d ' ')"; LC_ALL=C sort "$f" | head -n ${limit}; ` +
          `rm -f "$f"; exit $code`,
        fileOpts(signal),
      );
      if (r.timedOutS !== undefined) return err(`find ${why(r)}`);
      if (r.exitCode === 3) return err(`Path not found or not a directory: ${path}`);
      const [first, ...rest] = r.stdout.toString().split('\n');
      const total = Number(/^__total:(\d+)$/.exec(first ?? '')?.[1] ?? 0);
      if (r.exitCode !== 0 && r.exitCode !== 1) {
        return err(r.stderr.toString().trim() || `ripgrep exited with code ${r.exitCode}`);
      }
      if (total === 0) return ok('No files found matching pattern');
      const head = headBytes(rest.filter((l) => l.length > 0));
      const notices: string[] = [];
      if (total > head.shown)
        notices.push(`${head.shown} of ${total} results shown. Use limit to see more.`);
      if (head.cut) notices.push(`${formatSize(MAX_BYTES)} limit reached`);
      return ok(head.text + (notices.length ? `\n\n[${notices.join(' ')}]` : ''));
    },
  };

  const ls: SandboxTool = {
    name: 'ls',
    description:
      'List directory contents in the sandbox. Returns entries sorted alphabetically, with / ' +
      `suffix for directories. Includes dotfiles. Output is truncated to limit entries (default ` +
      `500) or ${MAX_BYTES / 1024}KB. ${rules}`,
    inputSchema: PI_SCHEMAS.ls as unknown as Record<string, unknown>,
    async run(a, exec, signal) {
      const path = at(optStr(a, 'path') ?? ws);
      const limit = optInt(a, 'limit', 1) ?? 500;
      const r = await exec(`cd -- ${q(path)} && ls -1Ap`, fileOpts(signal));
      if (r.timedOutS !== undefined) return err(`ls ${why(r)}`);
      if (r.exitCode !== 0) return err(`Path not found or not a directory: ${path}`);
      // Pi's order: case-insensitive, whatever the sandbox's locale.
      const entries = r.stdout
        .toString()
        .split('\n')
        .filter((l) => l.length > 0)
        .sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase()));
      if (entries.length === 0) return ok('(empty directory)');
      const head = headBytes(entries.slice(0, limit));
      const notices: string[] = [];
      if (entries.length > head.shown) {
        notices.push(`${head.shown} of ${entries.length} entries shown. Use limit to see more.`);
      }
      if (head.cut) notices.push(`${formatSize(MAX_BYTES)} limit reached`);
      return ok(head.text + (notices.length ? `\n\n[${notices.join(' ')}]` : ''));
    },
  };

  const sandboxInfo: SandboxTool = {
    name: 'sandbox_info',
    description: "The sandbox's template, expiry, rules and lease. Costs no VM.",
    inputSchema: { type: 'object', properties: {} },
    run: async () => ok(await o.info()),
  };

  const lease: LeaseCall =
    o.lease ??
    (async () => {
      throw new LeaseControlError('unavailable', 'this client has no lease calls');
    });
  const resetEnded =
    o.resetEnded ?? ((p: LeaseEvent | undefined) => p?.state === 'end' && p.reason === 'reset');
  const reset: SandboxTool = {
    name: 'reset',
    description:
      "End the sandbox's current guest, so the next command starts a new guest: /tmp, installs " +
      `outside ${ws} and background processes are gone; files under ${ws} stay. Use it when the ` +
      'guest is in a bad state. Costs no VM.',
    inputSchema: { type: 'object', properties: {} },
    async run(_a, _exec, signal) {
      // A per-exec sandbox has no lease (and its worker may have no lease calls): nothing to ask.
      const m = o.currentMode ? await o.currentMode() : (o.mode ?? 'per-exec');
      if (m === 'per-exec') return ok(RESET_NONE_TEXT);
      // The worker holds a reset behind another client's running Exec: a cancelled call stops
      // waiting, so it does not hold the MCP server's call queue past its cancel. A reset of no
      // lease is a no-op there, so no status is asked first: the text comes from the reset's own
      // answer, the end it left pending, with no check-then-act between two calls.
      const after = await lease('reset', { signal });
      return ok(resetEnded(after.pending) ? RESET_ENDED_TEXT : RESET_NONE_TEXT);
    },
  };

  const nine = [bash, read, write, edit, grep, find, ls, sandboxInfo, reset];
  return level2 ? [...nine, ...processTools(ws)] : nine;
}

const PROCESS_SELECTOR = {
  id: { type: 'string', description: 'The process id, as process_start or process_list gave it' },
  name: { type: 'string', description: 'The process name, instead of the id' },
};

/** The process call, or a failure saying this client has none. */
function need(process: ProcessCall | undefined): ProcessCall {
  if (!process) throw new Error('this client has no process calls');
  return process;
}

/**
 * `id` or `name`, at least one: the process a call selects, read as `mocactl sbx proc` reads it
 * (processSelector). The id wins, as in the guest; `p<n>` (as the rows show ids) or `n` is the id
 * even for a named process, which the guest's lookup alone would not find by `p<n>`.
 */
function selector(a: Record<string, unknown>): ProcessSelector {
  const id = optStr(a, 'id');
  const name = optStr(a, 'name');
  const given = id ?? name;
  if (given === undefined) throw new ToolInputError('id or name is required');
  return processSelector(given);
}

/** The four tools of level 2 (spec §7): each one process call, a tracked process in the guest. */
function processTools(ws: string): SandboxTool[] {
  const start: SandboxTool = {
    name: 'process_start',
    description:
      'Start a tracked process in the sandbox that keeps running after this call: a server, a ' +
      'watcher, a long build. It runs in its own session, with stdin from /dev/null, until it ' +
      'exits, process_stop stops it, or the guest restarts. Its stdout and stderr go to a log that ' +
      `process_logs reads (the last 4 MiB). cwd is inside ${ws} (default ${ws}); name is optional ` +
      'and unique among the running processes. A few may run at once (4 by default; exited ones ' +
      'do not count). Later calls reach it through localhost ports or files in the workspace; ' +
      'nothing outside the sandbox can. Returns its id, name and pid.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The bash command to run' },
        cwd: { type: 'string', description: `Its working directory, inside ${ws}` },
        name: {
          type: 'string',
          description:
            'A name for it, unique among the running processes: 1-64 characters of [A-Za-z0-9._-], not shaped like an id (p<n>)',
        },
      },
      required: ['command'],
    },
    async run(a, _exec, signal, process) {
      const command = str(a, 'command');
      const cwd = optStr(a, 'cwd');
      const name = optStr(a, 'name');
      // Refused here as the guest would refuse it (P5-R33): nothing is sent.
      const bad = name !== undefined ? processNameError(name) : undefined;
      if (bad) throw bad;
      const r = await need(process)(
        'start',
        { command, ...(cwd !== undefined ? { cwd } : {}), ...(name !== undefined ? { name } : {}) },
        { signal },
      );
      const p = r.result;
      return ok(`started ${startedProcessText(p)} (pid ${p.pid})`);
    },
  };
  const list: SandboxTool = {
    name: 'process_list',
    description:
      "List the sandbox's tracked processes, one per line: id, name, pid, state (running, " +
      'exited(code) or killed(signal)), age and memory. An exited process stays listed until the ' +
      'guest restarts, so you can read why it died.',
    inputSchema: { type: 'object', properties: {} },
    async run(_a, _exec, signal, process) {
      const r = await need(process)('list', {}, { signal });
      return ok(r.result.length ? r.result.map(processRow).join('\n') : 'no tracked processes');
    },
  };
  const logs: SandboxTool = {
    name: 'process_logs',
    description:
      "The last lines of a tracked process's combined stdout and stderr, by its id or name. tail " +
      `is the number of lines (default 200); output is truncated to the last ${MAX_LINES} lines or ` +
      `${MAX_BYTES / 1024}KB.`,
    inputSchema: {
      type: 'object',
      properties: {
        ...PROCESS_SELECTOR,
        tail: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_UINT32,
          description: 'Lines to show (default 200)',
        },
      },
    },
    async run(a, _exec, signal, process) {
      const sel = selector(a);
      const n = optInt(a, 'tail', 1, MAX_UINT32);
      const r = await need(process)(
        'logs',
        { ...sel, ...(n !== undefined ? { tail: n } : {}) },
        { signal },
      );
      return ok(tail(r.result) || '(no output)');
    },
  };
  const stop: SandboxTool = {
    name: 'process_stop',
    description:
      'Stop a tracked process, by its id or name: signal (default TERM) goes to everything it ' +
      'started, and whatever is left is killed after 10 s. Returns its final state. A stopped ' +
      'process stays in process_list until the guest restarts.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PROCESS_SELECTOR,
        signal: {
          type: 'string',
          description: 'The signal to send first, e.g. INT (default TERM)',
        },
      },
    },
    async run(a, _exec, signal, process) {
      const sel = selector(a);
      const sig = optStr(a, 'signal');
      const r = await need(process)(
        'stop',
        { ...sel, ...(sig !== undefined ? { signal: sig } : {}) },
        { signal },
      );
      return ok(`final state: ${processRow(r.result)}`);
    },
  };
  return [start, list, logs, stop];
}

/** The first lines that fit in MAX_BYTES, joined. */
function headBytes(lines: string[]): { text: string; shown: number; cut: boolean } {
  let bytes = 0;
  let n = 0;
  for (const l of lines) {
    const b = Buffer.byteLength(l) + (n > 0 ? 1 : 0);
    if (bytes + b > MAX_BYTES) break;
    bytes += b;
    n++;
  }
  return { text: lines.slice(0, n).join('\n'), shown: n, cut: n < lines.length };
}
