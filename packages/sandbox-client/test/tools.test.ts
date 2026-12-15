import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExecMachineryError,
  ExecRefusedError,
  ProcessError,
  processNameProblem,
  processSelector,
  type Exec,
  type ExecResult,
  type ProcessCall,
} from '../src/exec-conn.js';
import { execFailureText } from '../src/mcp-server.js';
import {
  FILE_TOOL_TIMEOUT_S,
  MAX_BYTES,
  MAX_IMAGE_BYTES,
  MAX_STDIN_BYTES,
  MAX_LINES,
  PROCESS_TOOL_NAMES,
  sandboxTools,
  TOOL_NAMES,
  ToolInputError,
  writeFileCommand,
  type SandboxTool,
  type ToolContent,
} from '../src/tools.js';
import { chunk, gif, jpeg, png, riff, vp8, vp8l, webp, webpChunk } from './helpers/images.js';

const res = (over: Partial<ExecResult> = {}): ExecResult => ({
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  exitCode: 0,
  truncated: false,
  lease: [],
  ...over,
});

interface Sent {
  command: string;
  stdin?: string;
  timeoutS?: number;
  signal?: AbortSignal;
}

/** A scripted exec: records each command and stdin, answers from a queue. */
function scripted(...answers: (ExecResult | Error)[]) {
  const sent: Sent[] = [];
  const exec: Exec = async (command, o = {}) => {
    sent.push({
      command,
      stdin: o.stdin ? Buffer.from(o.stdin).toString() : undefined,
      timeoutS: o.timeoutS,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    const a = answers.shift() ?? res();
    if (a instanceof Error) throw a;
    return a;
  };
  return { exec, sent };
}

/** A REAL shell over a temp dir standing in for /workspace: the tools' commands run for real. */
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    chmodSync(d, 0o755); // a test may have made it read-only
    rmSync(d, { recursive: true, force: true });
  }
});

function local() {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-ws-'));
  dirs.push(dir);
  let count = 0;
  const exec: Exec = (command, o = {}) =>
    new Promise((resolve) => {
      count++;
      const child = execFile(
        'bash',
        ['-c', command],
        { cwd: dir, encoding: 'buffer', maxBuffer: 64 << 20 },
        (err, stdout, stderr) =>
          resolve({
            stdout,
            stderr,
            exitCode: err ? ((err as { code?: number }).code ?? 1) : 0,
            truncated: false,
            lease: [],
          }),
      );
      // A command may exit without reading its stdin (a refused write): the pipe then closes, and
      // the EPIPE is the command's business, as it is on the real transport, not the test's.
      child.stdin!.on('error', () => {});
      if (o.stdin) child.stdin!.end(Buffer.from(o.stdin));
      else child.stdin!.end();
    });
  const tools = new Map(
    sandboxTools({ info: async () => 'INFO', workspace: dir }).map((t) => [t.name, t]),
  );
  return { dir, exec, tools, count: () => count };
}

const remote = () => new Map(sandboxTools({ info: async () => '' }).map((x) => [x.name, x]));
const t = (tools: Map<string, SandboxTool>, n: string) => tools.get(n)!;
/** The result's text. An image shows as `<image/png>`, so one never passes for text. */
const txt = (r: { content: ToolContent[] }) =>
  r.content.map((c) => (c.type === 'text' ? c.text : `<${c.mimeType}>`)).join('');
// The real-rg tests skip only off CI: CI installs ripgrep, so a missing rg there fails loudly.
const skipRg = !process.env.CI && Boolean(spawnSync('rg', ['--version']).error);

describe('sandbox tools (SBX0 §6.4)', () => {
  it('serves the seven Pi tools plus sandbox_info, in that order', () => {
    expect(sandboxTools({ info: async () => '' }).map((x) => x.name)).toEqual([...TOOL_NAMES]);
  });

  describe('bash', () => {
    it("one Exec, no timeout of its own (the sandbox's cap), stdout then stderr, Pi's exit wording", async () => {
      const s = scripted(
        res({ stdout: Buffer.from('out\n'), stderr: Buffer.from('err\n'), exitCode: 2 }),
      );
      const r = await t(remote(), 'bash').run({ command: 'make test' }, s.exec);
      expect(s.sent).toEqual([{ command: 'make test', stdin: undefined, timeoutS: undefined }]);
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe('out\nerr\n\n\nCommand exited with code 2');
    });

    it('exit 0 is text; no output says so', async () => {
      const s = scripted(res({ stdout: Buffer.from('hi\n') }), res());
      const r = await t(remote(), 'bash').run({ command: 'echo hi' }, s.exec);
      expect(r.isError).toBeUndefined();
      expect(txt(r)).toBe('hi\n');
      expect(txt(await t(remote(), 'bash').run({ command: 'true' }, s.exec))).toBe('(no output)');
    });

    it("honours timeout; a timeout is Pi's 'Command timed out after N seconds'", async () => {
      const s = scripted(res({ exitCode: -1, timedOutS: 5, stdout: Buffer.from('partial\n') }));
      // timing: a value the scripted exec only records; no timer runs
      const r = await t(remote(), 'bash').run({ command: 'sleep 999', timeout: 5 }, s.exec);
      expect(s.sent[0]!.timeoutS).toBe(5);
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe('partial\n\n\nCommand timed out after 5 seconds');
    });

    it('a capped timeout says so: on a timeout, and as a note when the command finished', async () => {
      const s = scripted(
        res({ exitCode: -1, timedOutS: 840, capped: true }),
        res({ stdout: Buffer.from('done\n'), capped: true }),
      );
      // timing: values the scripted exec only records; no timer runs
      const timedOut = await t(remote(), 'bash').run({ command: 'x', timeout: 3600 }, s.exec);
      expect(txt(timedOut)).toBe(
        "Command timed out after 840 seconds (timeout capped at 840s, the sandbox token's lifetime)",
      );
      const finished = await t(remote(), 'bash').run({ command: 'x', timeout: 3600 }, s.exec); // timing: as above
      expect(finished.isError).toBeUndefined();
      expect(txt(finished)).toBe(
        "done\n\n\n[timeout capped below the requested 3600s, the sandbox token's lifetime]",
      );
    });

    it('a kill that is not a timeout is an error, not output', async () => {
      const s = scripted(res({ exitCode: -1 }));
      const r = await t(remote(), 'bash').run({ command: 'eat-memory' }, s.exec);
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe('Command was killed (out of memory or a signal)');
    });

    it('tail-truncates long output by lines', async () => {
      const long = Array.from({ length: MAX_LINES + 50 }, (_, i) => `line ${i + 1}`).join('\n');
      const s = scripted(res({ stdout: Buffer.from(`${long}\n`) }));
      const out = txt(await t(remote(), 'bash').run({ command: 'seq' }, s.exec));
      expect(out).toMatch(/^\[Showing the last 2000 of 2050 lines\]\nline 51\n/);
      expect(out.endsWith('line 2050\n')).toBe(true);
      expect(out).not.toContain('line 50\n');
    });

    it('tail-truncates long output by bytes, and a single huge line to its last bytes', async () => {
      const big = Array.from({ length: 100 }, (_, i) => `${i}`.padEnd(1023, '.')).join('\n'); // 100 KiB
      const huge = 'x'.repeat(MAX_BYTES * 2);
      const s = scripted(res({ stdout: Buffer.from(big) }), res({ stdout: Buffer.from(huge) }));
      const out = txt(await t(remote(), 'bash').run({ command: 'big' }, s.exec));
      const [note, ...rest] = out.split('\n');
      expect(note).toMatch(/^\[Showing the last (\d+) of 100 lines\]$/);
      expect(Buffer.byteLength(rest.join('\n'))).toBeLessThanOrEqual(MAX_BYTES);
      expect(Number(/last (\d+)/.exec(note!)![1])).toBe(rest.length);
      const one = txt(await t(remote(), 'bash').run({ command: 'huge' }, s.exec));
      expect(one).toMatch(/^\[Showing the last 50\.0KB of line 1 \(100\.0KB\)\]\nx+$/);
      expect(one.split('\n')[1]!.length).toBe(MAX_BYTES);
    });

    it("says when stdout hit the sandbox's 8 MiB cap", async () => {
      const s = scripted(res({ stdout: Buffer.from('a\n'), truncated: true }));
      expect(txt(await t(remote(), 'bash').run({ command: 'x' }, s.exec))).toContain('8 MiB cap');
    });

    it('passes the abort signal through', async () => {
      const s = scripted(res());
      const ac = new AbortController();
      await t(remote(), 'bash').run({ command: 'x' }, s.exec, ac.signal);
      expect(s.sent[0]!.signal).toBe(ac.signal);
    });
  });

  it('refuses malformed input as a tool input error, sending nothing', async () => {
    const tools = remote();
    const s = scripted();
    await expect(t(tools, 'bash').run({}, s.exec)).rejects.toThrow(ToolInputError);
    await expect(t(tools, 'bash').run({}, s.exec)).rejects.toThrow(/command/);
    await expect(t(tools, 'bash').run({ command: 'x', timeout: 0 }, s.exec)).rejects.toThrow(
      /timeout/,
    );
    await expect(t(tools, 'read').run({ path: 'a', offset: -1 }, s.exec)).rejects.toThrow(/offset/);
    await expect(t(tools, 'read').run({ path: 'a', limit: 1.5 }, s.exec)).rejects.toThrow(/limit/);
    await expect(t(tools, 'write').run({ path: 'a' }, s.exec)).rejects.toThrow(/content/);
    await expect(t(tools, 'edit').run({ path: 'a', edits: [] }, s.exec)).rejects.toThrow(
      /at least one/,
    );
    await expect(
      t(tools, 'edit').run({ path: 'a', edits: [{ oldText: '', newText: 'x' }] }, s.exec),
    ).rejects.toThrow(/oldText/);
    await expect(t(tools, 'grep').run({ pattern: 'x', path: 3 }, s.exec)).rejects.toThrow(/path/);
    expect(s.sent).toEqual([]);
  });

  it('a machinery failure or a refusal is thrown, never returned as command output', async () => {
    const tools = remote();
    const calls: [string, Record<string, unknown>][] = [
      ['bash', { command: 'x' }],
      ['read', { path: 'a' }],
      ['write', { path: 'a', content: 'x' }],
      ['edit', { path: 'a', edits: [{ oldText: 'a', newText: 'b' }] }],
      ['grep', { pattern: 'x' }],
      ['find', { pattern: '*' }],
      ['ls', {}],
    ];
    for (const [name, args] of calls) {
      const boom = new ExecMachineryError('sandbox failure: vm boot', 14);
      await expect(t(tools, name).run(args, scripted(boom).exec)).rejects.toBe(boom);
      const no = new ExecRefusedError('denied', 7);
      await expect(t(tools, name).run(args, scripted(no).exec)).rejects.toBe(no);
    }
    // edit's second Exec too: the write's failure is thrown, not a tool result.
    const boom = new ExecMachineryError('sandbox failure: dropped', 14);
    const s = scripted(res({ stdout: Buffer.from('a\n') }), boom);
    await expect(
      t(tools, 'edit').run({ path: 'f', edits: [{ oldText: 'a', newText: 'b' }] }, s.exec),
    ).rejects.toBe(boom);
  });

  it(`the file tools send a short explicit timeout (${FILE_TOOL_TIMEOUT_S} s), so the held token serves them`, async () => {
    const tools = remote();
    const s = scripted(
      res({ stdout: Buffer.from('x\n') }), // read
      res(), // write
      res({ stdout: Buffer.from('a\n') }), // edit: read
      res(), // edit: write
      res({ exitCode: 1 }), // grep
      res({ stdout: Buffer.from('__total:0\n'), exitCode: 1 }), // find
      res(), // ls
    );
    await t(tools, 'read').run({ path: 'f' }, s.exec);
    await t(tools, 'write').run({ path: 'f', content: 'x' }, s.exec);
    await t(tools, 'edit').run({ path: 'f', edits: [{ oldText: 'a', newText: 'b' }] }, s.exec);
    await t(tools, 'grep').run({ pattern: 'x' }, s.exec);
    await t(tools, 'find').run({ pattern: '*' }, s.exec);
    await t(tools, 'ls').run({}, s.exec);
    expect(FILE_TOOL_TIMEOUT_S).toBe(60);
    expect(s.sent.map((x) => x.timeoutS)).toEqual(Array(7).fill(60));
  });

  it('write then read round-trips through a real shell, one Exec each; relative paths land in the workspace', async () => {
    const l = local();
    expect(
      txt(
        await t(l.tools, 'write').run({ path: 'sub/dir/a.txt', content: "it's\nfine\n" }, l.exec),
      ),
    ).toBe(`Successfully wrote 10 bytes to ${l.dir}/sub/dir/a.txt`);
    expect(readFileSync(join(l.dir, 'sub/dir/a.txt'), 'utf8')).toBe("it's\nfine\n");
    expect(txt(await t(l.tools, 'read').run({ path: 'sub/dir/a.txt' }, l.exec))).toBe(
      "it's\nfine\n",
    );
    expect(l.count()).toBe(2);
  });

  it('write: the byte count is UTF-8 bytes; absolute paths are used as given; writeFileCommand is the command', async () => {
    const l = local();
    const abs = join(l.dir, 'abs', 'é.txt');
    expect(txt(await t(l.tools, 'write').run({ path: abs, content: 'é' }, l.exec))).toBe(
      `Successfully wrote 2 bytes to ${abs}`,
    );
    expect(readFileSync(abs, 'utf8')).toBe('é');
    const s = scripted(res({ exitCode: 1, stderr: Buffer.from('Read-only file system') }));
    const r = await t(remote(), 'write').run({ path: "it's/a", content: 'x' }, s.exec);
    expect(s.sent[0]!.command).toBe(writeFileCommand("/workspace/it's/a"));
    expect(writeFileCommand("/workspace/it's/a")).toMatch(/^p='\/workspace\/it'\\''s\/a'; /);
    expect(s.sent[0]!.stdin).toBe('x');
    expect(r.isError).toBe(true);
    expect(txt(r)).toBe("Could not write /workspace/it's/a: Read-only file system");
  });

  describe('writeFileCommand: atomic, through a real shell', () => {
    const put = (l: ReturnType<typeof local>, path: string, content: string) =>
      l.exec(writeFileCommand(path), { stdin: Buffer.from(content) });

    it('replaces the file whole, keeps its mode, and leaves no temp file', async () => {
      const l = local();
      const f = join(l.dir, 'run.sh');
      writeFileSync(f, 'old\n');
      chmodSync(f, 0o751);
      expect((await put(l, f, 'new\n')).exitCode).toBe(0);
      expect(readFileSync(f, 'utf8')).toBe('new\n');
      expect(statSync(f).mode & 0o777).toBe(0o751);
      expect(readdirSync(l.dir)).toEqual(['run.sh']);
    });

    it('a new file gets the umask mode, and its parents are created', async () => {
      const l = local();
      const f = join(l.dir, 'a', 'b', 'new.txt');
      expect((await put(l, f, 'x')).exitCode).toBe(0);
      expect(readFileSync(f, 'utf8')).toBe('x');
      const umask = process.umask();
      expect(statSync(f).mode & 0o777).toBe(0o666 & ~umask);
    });

    it('writes through a symlink to its target, and the link stays a link', async () => {
      const l = local();
      mkdirSync(join(l.dir, 'real'));
      writeFileSync(join(l.dir, 'real', 'conf'), 'old');
      symlinkSync('real/conf', join(l.dir, 'conf'));
      expect((await put(l, join(l.dir, 'conf'), 'new')).exitCode).toBe(0);
      expect(lstatSync(join(l.dir, 'conf')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(l.dir, 'conf'))).toBe('real/conf');
      expect(readFileSync(join(l.dir, 'real', 'conf'), 'utf8')).toBe('new');
      expect(readdirSync(join(l.dir, 'real'))).toEqual(['conf']);
    });

    it('a failed write leaves the original intact and removes its temp file', async () => {
      const l = local();
      const f = join(l.dir, 'keep.txt');
      writeFileSync(f, 'precious\n');
      // The content write fails part-way: a 1-block file-size limit, and more than a block sent.
      const r = await l.exec(`ulimit -f 1; ${writeFileCommand(f)}`, {
        stdin: Buffer.alloc(64 * 1024, 'y'),
      });
      expect(r.exitCode).not.toBe(0);
      expect(readFileSync(f, 'utf8')).toBe('precious\n');
      expect(readdirSync(l.dir)).toEqual(['keep.txt']);
    });

    it.skipIf(process.getuid?.() === 0)(
      'a directory it cannot write into fails, and the original is intact',
      async () => {
        const l = local();
        const f = join(l.dir, 'ro.txt');
        writeFileSync(f, 'precious\n');
        chmodSync(l.dir, 0o555);
        const w = await t(l.tools, 'write').run({ path: 'ro.txt', content: 'gone' }, l.exec);
        chmodSync(l.dir, 0o755);
        expect(w.isError).toBe(true);
        expect(txt(w)).toMatch(/^Could not write .*ro\.txt: /);
        expect(readFileSync(f, 'utf8')).toBe('precious\n');
        expect(readdirSync(l.dir)).toEqual(['ro.txt']);
      },
    );

    it.skipIf(process.getuid?.() === 0)(
      'a read-only file is refused, as a plain write would refuse it',
      async () => {
        const l = local();
        const f = join(l.dir, 'locked.txt');
        writeFileSync(f, 'precious\n');
        chmodSync(f, 0o444);
        const r = await put(l, f, 'gone');
        chmodSync(f, 0o644);
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr.toString()).toMatch(/Permission denied/);
        expect(readFileSync(f, 'utf8')).toBe('precious\n');
        expect(readdirSync(l.dir)).toEqual(['locked.txt']);
      },
    );

    it('a symlink it cannot resolve says so', async () => {
      const l = local();
      symlinkSync('loop', join(l.dir, 'loop'));
      const r = await put(l, join(l.dir, 'loop'), 'x');
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toMatch(/cannot resolve the symlink/);
    });

    it('a directory at the path is refused', async () => {
      const l = local();
      mkdirSync(join(l.dir, 'd'));
      const r = await put(l, join(l.dir, 'd'), 'x');
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toMatch(/Is a directory/);
    });
  });

  it(`write refuses content over ${MAX_STDIN_BYTES} bytes before sending`, async () => {
    expect(MAX_STDIN_BYTES).toBe(14 * 1024 * 1024);
    const s = scripted();
    await expect(
      t(remote(), 'write').run({ path: 'big', content: 'x'.repeat(MAX_STDIN_BYTES + 1) }, s.exec),
    ).rejects.toThrow(ToolInputError);
    await expect(
      t(remote(), 'write').run({ path: 'big', content: 'x'.repeat(MAX_STDIN_BYTES + 1) }, s.exec),
    ).rejects.toThrow(/14\.0MB/);
    expect(s.sent).toEqual([]);
  });

  it('refuses NUL in a model-supplied string, sending nothing', async () => {
    const s = scripted();
    await expect(t(remote(), 'read').run({ path: 'a\0b' }, s.exec)).rejects.toThrow(
      /path must not contain NUL/,
    );
    await expect(t(remote(), 'grep').run({ pattern: 'x', glob: '*\0' }, s.exec)).rejects.toThrow(
      ToolInputError,
    );
    expect(s.sent).toEqual([]);
  });

  it('read: offset and limit, the continuation note, and an offset past the end', async () => {
    const l = local();
    writeFileSync(
      join(l.dir, 'f'),
      Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n') + '\n',
    );
    const r = txt(await t(l.tools, 'read').run({ path: 'f', offset: 3, limit: 2 }, l.exec));
    expect(r).toBe('l3\nl4\n\n[Showing lines 3-4 of 10. Use offset=5 to continue.]');
    expect(txt(await t(l.tools, 'read').run({ path: 'f', offset: 9 }, l.exec))).toBe('l9\nl10\n');
    const past = await t(l.tools, 'read').run({ path: 'f', offset: 11 }, l.exec);
    expect(past.isError).toBe(true);
    expect(txt(past)).toBe('Offset 11 is beyond end of file (10 lines total)');
    const missing = await t(l.tools, 'read').run({ path: 'nope' }, l.exec);
    expect(missing.isError).toBe(true);
    expect(txt(missing)).toMatch(/^Could not read .*nope: .*No such file/);
  });

  it('read: an empty file is empty; past its end is an error', async () => {
    const l = local();
    writeFileSync(join(l.dir, 'e'), '');
    expect(txt(await t(l.tools, 'read').run({ path: 'e' }, l.exec))).toBe('');
    expect(txt(await t(l.tools, 'read').run({ path: 'e', offset: 2 }, l.exec))).toBe(
      'Offset 2 is beyond end of file (0 lines total)',
    );
  });

  it('read: head-truncates to 2,000 lines / 50 KB with the continuation note', async () => {
    const tools = remote();
    const lines = Array.from({ length: 2500 }, (_, i) => `r${i + 1}`).join('\n');
    const wide = Array.from({ length: 100 }, () => 'w'.repeat(1023)).join('\n');
    const s = scripted(
      res({ stdout: Buffer.from(lines) }),
      res({ stdout: Buffer.from(wide) }),
      res({ stdout: Buffer.from(`short\n${'z'.repeat(MAX_BYTES + 1)}\n`) }),
    );
    const byLines = txt(await t(tools, 'read').run({ path: 'f' }, s.exec));
    expect(
      byLines.endsWith('r2000\n\n[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]'),
    ).toBe(true);
    const byBytes = txt(await t(tools, 'read').run({ path: 'f' }, s.exec));
    expect(byBytes).toMatch(
      /\n\[Showing lines 1-50 of 100 \(50\.0KB limit\)\. Use offset=51 to continue\.\]$/,
    );
    const longLine = await t(tools, 'read').run({ path: 'f', offset: 2 }, s.exec);
    expect(txt(longLine)).toBe(
      "[Line 2 is 50.0KB, exceeds 50.0KB limit. Use bash: sed -n '2p' '/workspace/f' | head -c 51200]",
    );
  });

  it('read: a binary file is described, not dumped; an 8 MiB-capped file is refused', async () => {
    const l = local();
    writeFileSync(join(l.dir, 'b'), Buffer.from([0, 1, 2, 3]));
    expect(txt(await t(l.tools, 'read').run({ path: 'b' }, l.exec))).toBe(
      `${l.dir}/b is a binary file (4 bytes); not shown`,
    );
    const s = scripted(res({ stdout: Buffer.from('x'), truncated: true }));
    const big = await t(remote(), 'read').run({ path: 'big' }, s.exec);
    expect(big.isError).toBe(true);
    expect(txt(big)).toMatch(/larger than 8 MiB/);
  });

  describe('read: images (#1355)', () => {
    /** `read` of /workspace/pic, whose `cat` answers `stdout`. */
    const readOf = async (stdout: Buffer, over: Partial<ExecResult> = {}) =>
      t(remote(), 'read').run({ path: 'pic' }, scripted(res({ stdout, ...over })).exec);
    const copy = (what: string) =>
      `make ${what} with bash and read that: \`mkdir -p '/workspace/.sbx' && magick ` +
      "'/workspace/pic[0]' -resize '2000x2000>' -background white -flatten -quality 85 " +
      "'/workspace/.sbx/small.jpg'` (`convert` in ImageMagick 6; Python's Pillow works too). " +
      'Keep the copy under /workspace/.sbx: it outlasts the call, and a pull never brings it back';
    const SHRINK = copy('a smaller copy');
    /** The refusal of an image the model's API would refuse, and what to do instead. */
    const refused = (mimeType: string, problem: string, then = '') =>
      `/workspace/pic is an ${mimeType} image that ${problem}; not sent, as the model's API ` +
      `would refuse it${then}`;
    const WAIT = '. If it is still being written, read it again once it is complete';
    /** Why an image cut inside its header is cut short. */
    const HEADER_CUT = 'it ends inside its header';
    const CONVERT = `; to see it, ${copy('a copy')}`;

    it("a PNG comes back as the image after Pi's text line, from one cat through a real shell", async () => {
      const l = local();
      const file = png(3, 2);
      writeFileSync(join(l.dir, 'p.png'), file);
      const r = await t(l.tools, 'read').run({ path: 'p.png' }, l.exec);
      expect(r).toEqual({
        content: [
          { type: 'text', text: `Read image file [image/png] (3x2, ${file.length}B)` },
          { type: 'image', data: file.toString('base64'), mimeType: 'image/png' },
        ],
      });
      expect(l.count()).toBe(1);
    });

    it.each([
      [
        'a PNG with a chunk before its IDAT',
        png(5, 4, [chunk('tEXt', Buffer.from('k\0v'))]),
        'image/png',
        '5x4',
      ],
      [
        'a JPEG: its frame header after an APP0, a DHT and a fill byte',
        jpeg(640, 480),
        'image/jpeg',
        '640x480',
      ],
      ['an extended JPEG (SOF1)', jpeg(800, 600, { sof: 0xc1 }), 'image/jpeg', '800x600'],
      ['a progressive JPEG (SOF2)', jpeg(800, 600, { sof: 0xc2 }), 'image/jpeg', '800x600'],
      [
        'a JPEG with an EXIF thumbnail and data after its end (a motion photo)',
        Buffer.concat([jpeg(320, 240, { thumbnail: true }), Buffer.from('....ftypmp42')]),
        'image/jpeg',
        '320x240',
      ],
      [
        'a PNG with bytes after its IEND',
        Buffer.concat([png(6, 2), Buffer.from('trailing')]),
        'image/png',
        '6x2',
      ],
      ['a GIF', gif(300, 200), 'image/gif', '300x200'],
      [
        'a lossy WebP, its scale bits masked off',
        webp('VP8 ', 640 | 0x8000, 480 | 0x4000),
        'image/webp',
        '640x480',
      ],
      ['a lossless WebP', webp('VP8L', 500, 400), 'image/webp', '500x400'],
      ['an extended WebP', webp('VP8X', 1024, 768), 'image/webp', '1024x768'],
      [
        'a WebP with an odd-length chunk before its image: chunks are padded to an even length',
        riff([
          webpChunk('VP8X', Buffer.from([0x10, 0, 0, 0, 63, 0, 0, 47, 0, 0])),
          webpChunk('ALPH', Buffer.alloc(3)),
          webpChunk('VP8 ', vp8(64, 48)),
        ]),
        'image/webp',
        '64x48',
      ],
      [
        'an animated WebP: the canvas size, and a frame in an ANMF chunk',
        riff([
          webpChunk('VP8X', Buffer.from([0x02, 0, 0, 0, 99, 0, 0, 49, 0, 0])),
          webpChunk('ANMF', Buffer.alloc(16)),
        ]),
        'image/webp',
        '100x50',
      ],
    ])('%s is sent with its type and size', async (_, file, mimeType, dims) => {
      const r = await readOf(file);
      expect(r.isError).toBeFalsy();
      expect(r.content).toEqual([
        { type: 'text', text: `Read image file [${mimeType}] (${dims}, ${file.length}B)` },
        { type: 'image', data: file.toString('base64'), mimeType },
      ]);
    });

    it('an animated PNG and a JPEG-LS file are binary files, as Pi has them', async () => {
      const apng = png(2, 2, [chunk('acTL', Buffer.alloc(8))]);
      expect(txt(await readOf(apng))).toBe(
        `/workspace/pic is a binary file (${apng.length} bytes); not shown`,
      );
      const jls = Buffer.from([0xff, 0xd8, 0xff, 0xf7, 0, 11, 8, 0, 2, 0, 2]);
      expect(txt(await readOf(jls))).toBe('/workspace/pic is a binary file (11 bytes); not shown');
    });

    it('a text file that starts with "GIF" is text: a GIF needs its whole signature', async () => {
      expect(txt(await readOf(Buffer.from('GIFs are short animations\n')))).toBe(
        'GIFs are short animations\n',
      );
    });

    it('a file that starts like an image but whose header cannot be read is not sent', async () => {
      const noScan = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0]); // a scan before any frame header
      const shortVp8x = webpChunk('VP8X', Buffer.alloc(4)); // too short for its canvas size
      for (const [file, mimeType] of [
        [png(0, 2), 'image/png'], // width 0
        [noScan, 'image/jpeg'],
        [riff([shortVp8x]), 'image/webp'],
        // With a chunk after it, unchecked, its canvas was read from that chunk: 3690583x1357.
        [riff([shortVp8x, webpChunk('VP8L', vp8l(64, 64))]), 'image/webp'],
      ] as const) {
        const r = await readOf(file);
        expect(r.isError).toBe(true);
        expect(txt(r)).toBe(refused(mimeType, 'has a header that cannot be read'));
      }
    });

    it('an image cut short (still being written, or a partial download) is not sent', async () => {
      const whole = jpeg(320, 240, { thumbnail: true });
      const lossy = webp('VP8 ', 64, 64);
      for (const [file, mimeType, why] of [
        [png(4, 4).subarray(0, -12), 'image/png', 'no IEND chunk'],
        [gif(8, 8).subarray(0, -1), 'image/gif', 'no GIF trailer'],
        // The thumbnail's own EOI comes before the scan, so it does not count.
        [whole.subarray(0, -2), 'image/jpeg', 'no end-of-image marker after its scan'],
        // Cut inside the header: a screenshot caught in its first write, or a partial download.
        [png(2, 2).subarray(0, 18), 'image/png', HEADER_CUT], // inside IHDR, before the height
        [gif(8, 8).subarray(0, 8), 'image/gif', HEADER_CUT], // before the screen's height
        [jpeg(640, 480).subarray(0, 32), 'image/jpeg', HEADER_CUT], // inside the frame header
        [whole.subarray(0, 12), 'image/jpeg', HEADER_CUT], // inside EXIF, before the frame header
        [
          lossy.subarray(0, -1),
          'image/webp',
          `its RIFF header gives ${lossy.length} bytes, and the file has ${lossy.length - 1}`,
        ],
        [
          // The RIFF size fits the file, but the VP8L chunk claims more than it holds.
          riff([Buffer.concat([Buffer.from('VP8L', 'latin1'), Buffer.from([40, 0, 0, 0])])]),
          'image/webp',
          'its VP8L chunk runs past the end',
        ],
      ] as const) {
        const r = await readOf(file);
        expect(r.isError).toBe(true);
        expect(txt(r)).toBe(refused(mimeType, `is cut short (${why})`, WAIT));
      }
    });

    it('a JPEG that ends before any scan is whole, so it is not sent and not waited for', async () => {
      const r = await readOf(jpeg(8, 8, { scan: false }));
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe(
        refused('image/jpeg', 'has no image data (no scan before its end-of-image marker)'),
      );
    });

    it('a WebP without image data is not sent', async () => {
      for (const [file, problem] of [
        [riff([webpChunk('VP8 ', vp8(64, 64, 1))]), 'has no VP8 keyframe'], // an interframe
        [
          riff([webpChunk('VP8 ', Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2b, 64, 0, 64, 0]))]),
          'has no VP8 keyframe', // a damaged start code
        ],
        [
          riff([webpChunk('VP8L', Buffer.from([0x2e, 0, 0, 0, 0]))]),
          'has a VP8L chunk without its signature',
        ],
        [
          riff([webpChunk('VP8X', Buffer.from([0, 0, 0, 0, 9, 0, 0, 9, 0, 0]))]),
          'has no image data (no VP8, VP8L or ANMF chunk)',
        ],
      ] as const) {
        expect(txt(await readOf(file))).toBe(refused('image/webp', problem));
      }
    });

    it.each([
      ['SOF3', 0xc3, 'lossless'],
      ['SOF5', 0xc5, 'hierarchical'],
      ['SOF9', 0xc9, 'arithmetic-coded'],
      ['SOF13', 0xcd, 'hierarchical arithmetic-coded'],
    ])('a JPEG frame of kind %s is refused with how to convert it', async (_, sof, kind) => {
      const r = await readOf(jpeg(64, 64, { sof }));
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe(
        refused(
          'image/jpeg',
          `is a ${kind} JPEG (SOF${sof - 0xc0}), which the model's API may not decode`,
          CONVERT,
        ),
      );
    });

    it('a 12-bit JPEG is refused with how to convert it', async () => {
      const r = await readOf(jpeg(64, 64, { sof: 0xc1, precision: 12 }));
      expect(txt(r)).toBe(
        refused('image/jpeg', "is a 12-bit JPEG, which the model's API may not decode", CONVERT),
      );
    });

    it('with images off, an image is described, not sent, and the description says so', async () => {
      const off = new Map(
        sandboxTools({ info: async () => '', images: false }).map((x) => [x.name, x]),
      );
      const file = png(3, 2);
      const r = await t(off, 'read').run({ path: 'pic' }, scripted(res({ stdout: file })).exec);
      expect(r).toEqual({
        content: [
          {
            type: 'text',
            text:
              `/workspace/pic is an image/png image (${file.length}B); not shown, since images ` +
              'are turned off for this server',
          },
        ],
      });
      const capped = await t(off, 'read').run(
        { path: 'pic' },
        scripted(res({ stdout: file, truncated: true })).exec,
      );
      expect(txt(capped)).toMatch(/is an image\/png image \(over 8 MiB\); not shown/);
      expect(t(off, 'read').description).toMatch(
        /^Read the contents of a text file in the sandbox\. Images are turned off for this server, so an image file is described, not shown\. Output is truncated/,
      );
      // Text files read as before.
      const text = await t(off, 'read').run(
        { path: 'f' },
        scripted(res({ stdout: Buffer.from('hi\n') })).exec,
      );
      expect(txt(text)).toBe('hi\n');
    });

    it('3000 pixels a side is sent, 3001 is refused with how to shrink it', async () => {
      for (const file of [png(3000, 1), png(1, 3000)]) {
        expect((await readOf(file)).content[1]).toMatchObject({ type: 'image' });
      }
      for (const [w, h] of [
        [3001, 1],
        [1, 3001],
      ]) {
        const r = await readOf(png(w!, h!));
        expect(r.isError).toBe(true);
        expect(txt(r)).toBe(
          `/workspace/pic is a ${w}x${h} image/png image, over the 3000 pixels a side an image ` +
            `can be sent at; ${SHRINK}`,
        );
      }
    });

    it('3.4 MB, 4.5 MB as base64, is sent; a byte more is refused with how to shrink it', async () => {
      const head = png(1, 1);
      const sized = (n: number) => Buffer.concat([head, Buffer.alloc(n - head.length)]);
      const at = await readOf(sized(MAX_IMAGE_BYTES));
      expect(at.isError).toBeFalsy();
      const image = at.content[1]!;
      expect(image.type === 'image' && image.data.length).toBe(4.5 * 1024 * 1024);
      const over = await readOf(sized(MAX_IMAGE_BYTES + 1));
      expect(over.isError).toBe(true);
      expect(txt(over)).toBe(
        `/workspace/pic is an image/png image of 3.4MB, over the 3.4MB an image can be sent at; ${SHRINK}`,
      );
    });

    it('an image cut at the 8 MiB cap is refused as an image, not sent to sed', async () => {
      const r = await readOf(png(1, 1), { truncated: true });
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe(
        `/workspace/pic is an image/png image larger than 8 MiB, the sandbox's output cap; ${SHRINK}`,
      );
    });

    it('the description says which images it sends, and their limits', () => {
      expect(t(remote(), 'read').description).toContain(
        'Supports text files and images (jpg, png, gif, webp); an image is sent as an attachment, ' +
          'not resized, up to 3.4MB and 3000 pixels a side.',
      );
    });
  });

  it('a file tool that ran out of its timeout says so', async () => {
    const s = scripted(res({ exitCode: -1, timedOutS: 60 }));
    const r = await t(remote(), 'read').run({ path: 'f' }, s.exec);
    expect(r.isError).toBe(true);
    expect(txt(r)).toBe('Could not read /workspace/f: timed out after 60 seconds');
  });

  describe('edit', () => {
    it('two Execs; unique, non-overlapping replacements against the original', async () => {
      const l = local();
      writeFileSync(join(l.dir, 'e.py'), 'a = 1\nb = 2\nc = 3\n');
      const ok = await t(l.tools, 'edit').run(
        {
          path: 'e.py',
          edits: [
            { oldText: 'a = 1', newText: 'a = 10' },
            { oldText: 'c = 3', newText: 'c = 30' },
          ],
        },
        l.exec,
      );
      expect(txt(ok)).toBe(`Successfully replaced 2 block(s) in ${l.dir}/e.py.`);
      expect(readFileSync(join(l.dir, 'e.py'), 'utf8')).toBe('a = 10\nb = 2\nc = 30\n');
      expect(l.count()).toBe(2);
      writeFileSync(join(l.dir, 'd.py'), 'x\nx\n');
      const dup = await t(l.tools, 'edit').run(
        { path: 'd.py', edits: [{ oldText: 'x', newText: 'y' }] },
        l.exec,
      );
      expect(dup.isError).toBe(true);
      expect(txt(dup)).toBe(
        `Found 2 occurrences of the text in ${l.dir}/d.py. The text must be unique. Please provide more context to make it unique.`,
      );
      const absent = await t(l.tools, 'edit').run(
        { path: 'd.py', edits: [{ oldText: 'zzz', newText: 'y' }] },
        l.exec,
      );
      expect(txt(absent)).toBe(
        `Could not find the exact text in ${l.dir}/d.py. The old text must match exactly including all whitespace and newlines.`,
      );
      writeFileSync(join(l.dir, 'o.py'), 'abcdef\n');
      const overlap = await t(l.tools, 'edit').run(
        {
          path: 'o.py',
          edits: [
            { oldText: 'abcd', newText: '1' },
            { oldText: 'cdef', newText: '2' },
          ],
        },
        l.exec,
      );
      expect(txt(overlap)).toBe(
        `edits[0] and edits[1] overlap in ${l.dir}/o.py. Merge them into one edit or target disjoint regions.`,
      );
      expect(readFileSync(join(l.dir, 'o.py'), 'utf8')).toBe('abcdef\n'); // nothing written on refusal
    });

    it('replacement text is taken literally ($& and friends are not patterns)', async () => {
      const l = local();
      writeFileSync(join(l.dir, 'r'), 'price\n');
      await t(l.tools, 'edit').run(
        { path: 'r', edits: [{ oldText: 'price', newText: "$& $1 $$ it's" }] },
        l.exec,
      );
      expect(readFileSync(join(l.dir, 'r'), 'utf8')).toBe("$& $1 $$ it's\n");
    });

    it('a missing file and a no-op edit are errors; nothing is written', async () => {
      const l = local();
      const missing = await t(l.tools, 'edit').run(
        { path: 'nope', edits: [{ oldText: 'a', newText: 'b' }] },
        l.exec,
      );
      expect(missing.isError).toBe(true);
      expect(txt(missing)).toMatch(/^Could not edit file: .*nope\. .*No such file/);
      writeFileSync(join(l.dir, 'same'), 'a\n');
      const same = await t(l.tools, 'edit').run(
        { path: 'same', edits: [{ oldText: 'a', newText: 'a' }] },
        l.exec,
      );
      expect(txt(same)).toMatch(/^No changes made to .*same\./);
      expect(l.count()).toBe(2); // one read each, no write
    });

    it('refuses BEFORE writing when its read came back truncated (no data loss)', async () => {
      const s = scripted(res({ stdout: Buffer.from('a = 1\n'), truncated: true }));
      const r = await t(remote(), 'edit').run(
        { path: 'big.log', edits: [{ oldText: 'a = 1', newText: 'a = 2' }] },
        s.exec,
      );
      expect(r.isError).toBe(true);
      expect(txt(r)).toMatch(
        /^Could not edit file: \/workspace\/big\.log\. It is larger than 8 MiB/,
      );
      expect(s.sent).toHaveLength(1); // the read only: nothing was written back
    });

    it('refuses a file that is not valid UTF-8, which a round-trip would corrupt', async () => {
      const l = local();
      const bytes = Buffer.from([0x61, 0x0a, 0xff, 0xfe, 0x0a]);
      writeFileSync(join(l.dir, 'latin1'), bytes);
      const r = await t(l.tools, 'edit').run(
        { path: 'latin1', edits: [{ oldText: 'a', newText: 'b' }] },
        l.exec,
      );
      expect(r.isError).toBe(true);
      expect(txt(r)).toMatch(/not valid UTF-8/);
      expect(readFileSync(join(l.dir, 'latin1'))).toEqual(bytes);
      expect(l.count()).toBe(1);
    });

    it("sends the original's read, then the atomic write of the new content", async () => {
      const s = scripted(res({ stdout: Buffer.from('a\nb\n') }), res());
      await t(remote(), 'edit').run(
        { path: 'x/f', edits: [{ oldText: 'b', newText: 'B' }] },
        s.exec,
      );
      expect(s.sent.map(({ command, stdin }) => ({ command, stdin }))).toEqual([
        { command: "cat -- '/workspace/x/f'", stdin: undefined },
        {
          command: writeFileCommand('/workspace/x/f', {
            expectSha256: createHash('sha256').update('a\nb\n').digest('hex'),
          }),
          stdin: 'a\nB\n',
        },
      ]);
    });

    it('refuses, writing nothing, when the file changed between its read and its write (review #554)', async () => {
      const l = local();
      const f = join(l.dir, 'c.py');
      writeFileSync(f, 'a = 1\n');
      // Another client writes the file after edit's read, before its write-back.
      let n = 0;
      const racing: Exec = async (command, o) => {
        const r = await l.exec(command, o);
        if (++n === 1) writeFileSync(f, 'a = 1\nb = 2\n');
        return r;
      };
      const r = await t(l.tools, 'edit').run(
        { path: 'c.py', edits: [{ oldText: 'a = 1', newText: 'a = 10' }] },
        racing,
      );
      expect(r.isError).toBe(true);
      expect(txt(r)).toBe(
        `Could not edit file: ${f}. It changed since it was read, so nothing was written; read it again and redo the edit.`,
      );
      expect(readFileSync(f, 'utf8')).toBe('a = 1\nb = 2\n');
      expect(readdirSync(l.dir)).toEqual(['c.py']); // no temp file left
      // Deleted in between: also a change, and not recreated.
      writeFileSync(f, 'x\n');
      n = 0;
      const deleting: Exec = async (command, o) => {
        const res = await l.exec(command, o);
        if (++n === 1) rmSync(f);
        return res;
      };
      const gone = await t(l.tools, 'edit').run(
        { path: 'c.py', edits: [{ oldText: 'x', newText: 'y' }] },
        deleting,
      );
      expect(txt(gone)).toMatch(/It changed since it was read, so nothing was written/);
      expect(readdirSync(l.dir)).toEqual([]);
    });

    it('writeFileCommand with expectSha256 writes when the file is unchanged, through a symlink too', async () => {
      const l = local();
      writeFileSync(join(l.dir, 'real'), 'old\n');
      symlinkSync('real', join(l.dir, 'link'));
      const sha = createHash('sha256').update('old\n').digest('hex');
      const w = await l.exec(writeFileCommand(join(l.dir, 'link'), { expectSha256: sha }), {
        stdin: Buffer.from('new\n'),
      });
      expect(w.exitCode).toBe(0);
      expect(readFileSync(join(l.dir, 'real'), 'utf8')).toBe('new\n');
      expect(lstatSync(join(l.dir, 'link')).isSymbolicLink()).toBe(true);
      expect(() => writeFileCommand('f', { expectSha256: 'not-hex; rm -rf /' })).toThrow(/sha256/);
    });

    it.each([
      ['CRLF beside LF', 'a\r\nb\nc\r\n'],
      ['a bare CR', 'a\rb\nc\n'],
    ])(
      'refuses a file with mixed line endings (%s), which a round-trip would rewrite whole (review #554)',
      async (_what, content) => {
        const l = local();
        writeFileSync(join(l.dir, 'm.txt'), content);
        const r = await t(l.tools, 'edit').run(
          { path: 'm.txt', edits: [{ oldText: 'c', newText: 'C' }] },
          l.exec,
        );
        expect(r.isError).toBe(true);
        expect(txt(r)).toBe(
          `Could not edit file: ${l.dir}/m.txt. It has mixed line endings (CRLF beside LF, or a bare ` +
            "CR), and editing it here would rewrite every line's ending; use bash instead.",
        );
        expect(readFileSync(join(l.dir, 'm.txt'), 'utf8')).toBe(content);
        expect(l.count()).toBe(1);
      },
    );

    it('keeps CRLF line endings: matches LF-normalized, writes CRLF back', async () => {
      const l = local();
      writeFileSync(join(l.dir, 'w.bat'), 'echo a\r\necho b\r\necho c\r\n');
      const r = await t(l.tools, 'edit').run(
        { path: 'w.bat', edits: [{ oldText: 'echo a\necho b', newText: 'echo A\necho B' }] },
        l.exec,
      );
      expect(txt(r)).toBe(`Successfully replaced 1 block(s) in ${l.dir}/w.bat.`);
      expect(readFileSync(join(l.dir, 'w.bat'), 'utf8')).toBe('echo A\r\necho B\r\necho c\r\n');
      // An oldText sent with CRLF matches too.
      await t(l.tools, 'edit').run(
        { path: 'w.bat', edits: [{ oldText: 'echo B\r\necho c', newText: 'echo C' }] },
        l.exec,
      );
      expect(readFileSync(join(l.dir, 'w.bat'), 'utf8')).toBe('echo A\r\necho C\r\n');
    });

    it('keeps a UTF-8 BOM, which oldText never includes', async () => {
      const l = local();
      writeFileSync(join(l.dir, 'b.cs'), '\uFEFFusing System;\n');
      const r = await t(l.tools, 'edit').run(
        { path: 'b.cs', edits: [{ oldText: 'using System;', newText: 'using System.IO;' }] },
        l.exec,
      );
      expect(r.isError).toBeUndefined();
      expect(readFileSync(join(l.dir, 'b.cs'), 'utf8')).toBe('\uFEFFusing System.IO;\n');
    });

    it(`refuses a result over ${MAX_STDIN_BYTES} bytes before writing, pointing to bash`, async () => {
      const s = scripted(res({ stdout: Buffer.from('seed\n') }));
      const r = await t(remote(), 'edit').run(
        { path: 'f', edits: [{ oldText: 'seed', newText: 'z'.repeat(MAX_STDIN_BYTES) }] },
        s.exec,
      );
      expect(r.isError).toBe(true);
      expect(txt(r)).toMatch(/over the 14\.0MB one call can carry; use bash/);
      expect(s.sent).toHaveLength(1);
    });
  });

  it('ls: one Exec, directories marked, sorted case-insensitively, empty directory, missing path, limit', async () => {
    const l = local();
    mkdirSync(join(l.dir, 'src'));
    writeFileSync(join(l.dir, 'README'), 'x');
    writeFileSync(join(l.dir, '.env'), 'x');
    writeFileSync(join(l.dir, 'b'), 'x');
    expect(txt(await t(l.tools, 'ls').run({}, l.exec))).toBe('.env\nb\nREADME\nsrc/');
    expect(txt(await t(l.tools, 'ls').run({ path: 'src' }, l.exec))).toBe('(empty directory)');
    const missing = await t(l.tools, 'ls').run({ path: 'nope' }, l.exec);
    expect(missing.isError).toBe(true);
    expect(txt(missing)).toBe(`Path not found or not a directory: ${l.dir}/nope`);
    expect(txt(await t(l.tools, 'ls').run({ limit: 2 }, l.exec))).toBe(
      '.env\nb\n\n[2 of 4 entries shown. Use limit to see more.]',
    );
    expect(l.count()).toBe(4);
  });

  describe('grep', () => {
    it('one Exec with rg flags (-H included); workspace-relative paths; no matches; rg errors', async () => {
      const tools = remote();
      const s = scripted(
        res({ stdout: Buffer.from('/workspace/src/a.ts:3:const x = 1\n') }),
        res({ exitCode: 1 }),
        res({ exitCode: 2, stderr: Buffer.from('regex parse error') }),
      );
      const hit = await t(tools, 'grep').run(
        { pattern: 'const x', glob: '*.ts', ignoreCase: true, literal: true, context: 1 },
        s.exec,
      );
      expect(txt(hit)).toBe('src/a.ts:3:const x = 1');
      expect(s.sent[0]!.command).toMatch(
        /rg -n -H --no-heading --color=never --hidden -i -F -C 1 --glob '\*\.ts' --glob '!\.git' -e 'const x' -- '\/workspace'/,
      );
      expect(txt(await t(tools, 'grep').run({ pattern: 'q' }, s.exec))).toBe('No matches found');
      const bad = await t(tools, 'grep').run({ pattern: '(' }, s.exec);
      expect(bad.isError).toBe(true);
      expect(txt(bad)).toBe('regex parse error');
      expect(s.sent).toHaveLength(3);
    });

    it('a single-file grep keeps the file name (-H)', async () => {
      const s = scripted(res({ stdout: Buffer.from('/workspace/lib/a.py:7:def f():\n') }));
      const r = await t(remote(), 'grep').run({ pattern: 'def', path: 'lib/a.py' }, s.exec);
      expect(s.sent[0]!.command).toContain(' -H ');
      expect(s.sent[0]!.command).toContain("-- '/workspace/lib/a.py'");
      expect(txt(r)).toBe('lib/a.py:7:def f():');
    });

    it('caps lines at the limit, and long lines at 500 chars', async () => {
      const many = Array.from({ length: 4 }, (_, i) => `/workspace/a:${i + 1}:m`).join('\n');
      const s = scripted(
        res({ stdout: Buffer.from(many) }),
        res({ stdout: Buffer.from(`/workspace/a:1:${'y'.repeat(600)}\n`) }),
      );
      const r = txt(await t(remote(), 'grep').run({ pattern: 'm', limit: 2 }, s.exec));
      // One line past the cap is fetched, to tell "exactly limit" from "more than limit".
      expect(s.sent[0]!.command).toContain('head -n 3 ');
      expect(r).toBe(
        'a:1:m\na:2:m\n\n[2 matches limit reached. Use limit=4 for more, or refine pattern]',
      );
      const long = txt(await t(remote(), 'grep').run({ pattern: 'y' }, s.exec));
      expect(long).toBe(
        `a:1:${'y'.repeat(496)}... [truncated]\n\n[Some lines truncated to 500 chars. Use read tool to see full lines]`,
      );
    });

    it.skipIf(skipRg)('against a real rg: a single file, a directory, and no match', async () => {
      const l = local();
      mkdirSync(join(l.dir, 'src'));
      writeFileSync(join(l.dir, 'src', 'a.ts'), 'const x = 1\nconst y = 2\n');
      writeFileSync(join(l.dir, 'notes.md'), 'nothing\n');
      expect(txt(await t(l.tools, 'grep').run({ pattern: 'y =', path: 'src/a.ts' }, l.exec))).toBe(
        'src/a.ts:2:const y = 2',
      );
      expect(txt(await t(l.tools, 'grep').run({ pattern: 'const', glob: '*.ts' }, l.exec))).toBe(
        'src/a.ts:1:const x = 1\nsrc/a.ts:2:const y = 2',
      );
      expect(txt(await t(l.tools, 'grep').run({ pattern: 'zzz' }, l.exec))).toBe(
        'No matches found',
      );
      expect(l.count()).toBe(3);
      // A user glob cannot re-admit .git: ripgrep's later --glob wins, and '!.git' is last.
      mkdirSync(join(l.dir, '.git'));
      writeFileSync(join(l.dir, '.git', 'config'), 'const z = 3\n');
      for (const glob of ['*', '**/*']) {
        const out = txt(await t(l.tools, 'grep').run({ pattern: 'const', glob }, l.exec));
        expect(out).toContain('src/a.ts:1:');
        expect(out).not.toContain('.git');
      }
    });
  });

  describe('find', () => {
    it('one Exec; sorted relative paths; the limit note; none found; a missing path', async () => {
      const tools = remote();
      const s = scripted(
        res({ stdout: Buffer.from('__total:3\na.ts\nb.ts\n') }),
        res({ exitCode: 1, stdout: Buffer.from('__total:0\n') }),
        res({
          exitCode: 3,
          stderr: Buffer.from('bash: line 1: cd: /workspace/x: No such file or directory\n'),
        }),
      );
      const r = txt(await t(tools, 'find').run({ pattern: '*.ts', limit: 2 }, s.exec));
      expect(r).toBe('a.ts\nb.ts\n\n[2 of 3 results shown. Use limit to see more.]');
      expect(s.sent[0]!.command).toMatch(
        /^cd -- '\/workspace' \|\| exit 3; .*rg --files --hidden --glob '\*\.ts' --glob '!\.git'/,
      );
      expect(s.sent[0]!.command).toContain('| head -n 2;');
      expect(txt(await t(tools, 'find').run({ pattern: '*.rs' }, s.exec))).toBe(
        'No files found matching pattern',
      );
      const missing = await t(tools, 'find').run({ pattern: '*', path: 'x' }, s.exec);
      expect(missing.isError).toBe(true);
      expect(txt(missing)).toBe('Path not found or not a directory: /workspace/x');
    });

    it.skipIf(skipRg)(
      'against a real rg: relative, sorted, .git excluded, hidden included',
      async () => {
        const l = local();
        mkdirSync(join(l.dir, '.git'));
        mkdirSync(join(l.dir, 'src'));
        writeFileSync(join(l.dir, '.git', 'x.ts'), '');
        writeFileSync(join(l.dir, 'src', 'b.ts'), '');
        writeFileSync(join(l.dir, '.a.ts'), '');
        writeFileSync(join(l.dir, 'c.md'), '');
        expect(txt(await t(l.tools, 'find').run({ pattern: '*.ts' }, l.exec))).toBe(
          '.a.ts\nsrc/b.ts',
        );
        expect(txt(await t(l.tools, 'find').run({ pattern: '*.ts', path: 'src' }, l.exec))).toBe(
          'b.ts',
        );
        expect(txt(await t(l.tools, 'find').run({ pattern: '*.rs' }, l.exec))).toBe(
          'No files found matching pattern',
        );
        expect((await t(l.tools, 'find').run({ pattern: '*', path: 'nope' }, l.exec)).isError).toBe(
          true,
        );
        // A user glob cannot re-admit .git: ripgrep's later --glob wins, and '!.git' is last.
        mkdirSync(join(l.dir, '.git', 'objects'));
        writeFileSync(join(l.dir, '.git', 'objects', 'ab'), '');
        for (const pattern of ['*', '**/*']) {
          const out = txt(await t(l.tools, 'find').run({ pattern }, l.exec));
          expect(out).toBe('.a.ts\nc.md\nsrc/b.ts');
        }
      },
    );
  });

  it('sandbox_info: no Exec, the host text', async () => {
    const tools = new Map(
      sandboxTools({ info: async () => 'template default, expires …' }).map((x) => [x.name, x]),
    );
    const s = scripted();
    expect(txt(await t(tools, 'sandbox_info').run({}, s.exec))).toBe('template default, expires …');
    expect(s.sent).toEqual([]);
  });
});

describe('process tools (plan 5, spec §7)', () => {
  const l2 = () =>
    new Map(
      sandboxTools({ info: async () => '', mode: 'lease+processes' }).map((x) => [x.name, x]),
    );
  /** A scripted process call: records each op and its args, answers from `answer`. */
  function procs(answer: (op: string, args: Record<string, unknown>) => unknown = () => []) {
    const sent: { op: string; args: Record<string, unknown>; signal?: AbortSignal }[] = [];
    const process = (async (
      op: string,
      args: Record<string, unknown>,
      o?: { signal?: AbortSignal },
    ) => {
      sent.push({ op, args, ...(o?.signal ? { signal: o.signal } : {}) });
      const a = answer(op, args);
      if (a instanceof Error) throw a;
      return { result: a, lease: [] };
    }) as unknown as ProcessCall;
    return { process, sent };
  }
  const view = (over: Record<string, unknown> = {}) => ({
    id: '3',
    name: 'web',
    pid: 412,
    state: 'running',
    code: 0,
    ageMs: 130_000,
    memoryBytes: 12 * 1024 * 1024,
    ...over,
  });
  const noExec: Exec = async () => {
    throw new Error('a process tool never sends a command Exec');
  };

  it('serves the four process tools at lease+processes only, after the nine', () => {
    expect(PROCESS_TOOL_NAMES).toEqual([
      'process_start',
      'process_list',
      'process_logs',
      'process_stop',
    ]);
    expect([...l2().keys()]).toEqual([...TOOL_NAMES, ...PROCESS_TOOL_NAMES]);
    for (const mode of ['per-exec', 'lease'] as const) {
      expect(sandboxTools({ info: async () => '', mode }).map((x) => x.name)).toEqual([
        ...TOOL_NAMES,
      ]);
    }
  });

  it('schemas as in spec §7', () => {
    const tools = l2();
    expect(t(tools, 'process_start').inputSchema).toMatchObject({
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        name: { type: 'string' },
      },
    });
    // The name rule, as the guest and both clients refuse it (P5-R8, P5-R33; final review P2).
    expect(
      (t(tools, 'process_start').inputSchema.properties as Record<string, { description: string }>)
        .name!.description,
    ).toBe(
      'A name for it, unique among the running processes: 1-64 characters of [A-Za-z0-9._-], not shaped like an id (p<n>)',
    );
    expect(t(tools, 'process_list').inputSchema).toEqual({ type: 'object', properties: {} });
    expect(t(tools, 'process_logs').inputSchema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, tail: { type: 'integer' } },
    });
    expect(t(tools, 'process_stop').inputSchema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, signal: { type: 'string' } },
    });
    expect(t(tools, 'process_logs').description).toMatch(/default 200/);
    expect(t(tools, 'process_stop').description).toMatch(/TERM/);
    expect(t(tools, 'process_stop').description).toMatch(/10 s/);
  });

  it('process_start sends the command, cwd and name, and answers id, name and pid', async () => {
    const p = procs(() => ({ id: '3', name: 'web', pid: 412 }));
    const ac = new AbortController();
    const r = await t(l2(), 'process_start').run(
      { command: 'python3 -m http.server 8080', cwd: 'app', name: 'web' },
      noExec,
      ac.signal,
      p.process,
    );
    expect(r.isError).toBeFalsy();
    expect(txt(r)).toBe('started p3 web (pid 412)');
    expect(p.sent).toEqual([
      {
        op: 'start',
        args: { command: 'python3 -m http.server 8080', cwd: 'app', name: 'web' },
        signal: ac.signal,
      },
    ]);
    await t(l2(), 'process_start').run({ command: 'make watch' }, noExec, undefined, p.process);
    expect(p.sent[1]!.args).toEqual({ command: 'make watch' });
  });

  it('process_start shows an unnamed process once, by its id (final review M3)', async () => {
    // The guest names an unnamed process p<id>; an empty name reads the same.
    for (const name of ['p7', '']) {
      const p = procs(() => ({ id: '7', name, pid: 9 }));
      const r = await t(l2(), 'process_start').run(
        { command: 'sleep 100' },
        noExec,
        undefined,
        p.process,
      );
      expect(txt(r), name).toBe('started p7 (pid 9)');
    }
  });

  it('process_list answers one row per process, or says there are none', async () => {
    const p = procs(() => [
      view(),
      view({ id: '4', name: 'p4', pid: 9, state: 'exited', code: 1, ageMs: 5_000, memoryBytes: 0 }),
    ]);
    expect(txt(await t(l2(), 'process_list').run({}, noExec, undefined, p.process))).toBe(
      'p3 web (pid 412): running, 2m10s, 12.0 MiB\np4 (pid 9): exited(1), 0.0 MiB',
    );
    const none = procs(() => []);
    expect(txt(await t(l2(), 'process_list').run({}, noExec, undefined, none.process))).toBe(
      'no tracked processes',
    );
  });

  it('process_logs sends the id or name and the tail, and keeps the last lines within the limits', async () => {
    const p = procs(() => 'a\nb\n');
    expect(
      txt(await t(l2(), 'process_logs').run({ name: 'web' }, noExec, undefined, p.process)),
    ).toBe('a\nb\n');
    await t(l2(), 'process_logs').run({ id: '3', tail: 20 }, noExec, undefined, p.process);
    expect(p.sent.map((s) => s.args)).toEqual([{ name: 'web' }, { id: '3', tail: 20 }]);
    const empty = procs(() => '');
    expect(
      txt(await t(l2(), 'process_logs').run({ id: '3' }, noExec, undefined, empty.process)),
    ).toBe('(no output)');
    const big = procs(() => `${'x'.repeat(100)}\n`.repeat(MAX_LINES + 5));
    expect(
      txt(
        await t(l2(), 'process_logs').run({ id: '3', tail: 5000 }, noExec, undefined, big.process),
      ),
    ).toMatch(/^\[Showing the last \d+ of \d+ lines\]/);
  });

  it('process_stop sends the id or name and the signal, and answers the final state', async () => {
    const p = procs(() => view({ state: 'killed', code: 15, memoryBytes: 0 }));
    expect(
      txt(
        await t(l2(), 'process_stop').run(
          { name: 'web', signal: 'INT' },
          noExec,
          undefined,
          p.process,
        ),
      ),
    ).toBe('final state: p3 web (pid 412): killed(15), 0.0 MiB');
    expect(p.sent[0]!.args).toEqual({ name: 'web', signal: 'INT' });
  });

  it('a p<n> or decimal id (and an id-shaped name) reaches the guest as the id (P5-R6, P5-R33)', async () => {
    const p = procs((op) => (op === 'logs' ? 'log\n' : view({ state: 'killed', code: 15 })));
    for (const args of [{ id: 'p3' }, { id: '3' }, { name: 'p3' }, { id: 'p3', name: 'web' }]) {
      await t(l2(), 'process_stop').run(args, noExec, undefined, p.process);
      await t(l2(), 'process_logs').run(args, noExec, undefined, p.process);
    }
    expect(p.sent.map((s) => s.args)).toEqual(Array(8).fill({ id: '3' }));
    await t(l2(), 'process_logs').run({ name: 'web' }, noExec, undefined, p.process);
    expect(p.sent.at(-1)!.args).toEqual({ name: 'web' });
    expect(processSelector('p3')).toEqual({ id: '3' });
    expect(processSelector('3')).toEqual({ id: '3' });
    expect(processSelector('web')).toEqual({ name: 'web' });
    expect(processSelector('p3x')).toEqual({ name: 'p3x' });
    // Leading zeros name the same id (final review P1): the guest compares id strings.
    expect(processSelector('p007')).toEqual({ id: '7' });
    expect(processSelector('007')).toEqual({ id: '7' });
    expect(processSelector('p0')).toEqual({ id: '0' });
    expect(processSelector('000')).toEqual({ id: '0' });
  });

  it('process_start refuses a name the guest would, id-shaped ones included, sending nothing (P5-R33)', async () => {
    const p = procs();
    const WANT = 'want 1-64 characters of [A-Za-z0-9._-], not shaped like an id (p<n>)';
    for (const [name, detail] of [
      ['p3', `"p3": ${WANT}`],
      ['12', `"12": ${WANT}`],
      ['a b', `"a b": ${WANT}`],
      ['x'.repeat(65), `a name of 65 bytes: ${WANT}`],
    ] as const) {
      const err = await t(l2(), 'process_start')
        .run({ command: 'x', name }, noExec, undefined, p.process)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProcessError);
      expect(err).toMatchObject({ code: 'process_name_invalid', detail });
      expect(execFailureText(err)).toBe(`invalid name: ${detail}`);
      expect(processNameProblem(name)).toBe(detail);
    }
    expect(p.sent).toEqual([]);
    for (const ok of ['web', 'p3x', 'dev-server_2.1'])
      expect(processNameProblem(ok)).toBeUndefined();
  });

  it('refuses malformed input, sending nothing', async () => {
    const p = procs();
    const tools = l2();
    for (const [name, args] of [
      ['process_start', {}],
      ['process_start', { command: '' }],
      ['process_start', { command: 'x', name: 3 }],
      ['process_start', { command: 'x', cwd: '' }],
      ['process_logs', {}],
      ['process_logs', { id: '3', tail: 0 }],
      ['process_logs', { id: '3', tail: 1.5 }],
      ['process_stop', {}],
      ['process_stop', { name: '' }],
      ['process_stop', { id: '3', signal: 9 }],
    ] as const) {
      await expect(
        t(tools, name).run(args as Record<string, unknown>, noExec, undefined, p.process),
        `${name} ${JSON.stringify(args)}`,
      ).rejects.toBeInstanceOf(ToolInputError);
    }
    expect(p.sent).toEqual([]);
  });

  // PR #814 review: tail is a uint32 on the wire; above 2^32-1 the writer throws, which would
  // surface as an internal serialization failure. It is invalid input instead.
  it('process_logs caps tail at 4294967295, a ToolInputError above it', async () => {
    const p = procs(() => 'a\n');
    for (const tail of [4294967296, 5e9]) {
      await expect(
        t(l2(), 'process_logs').run({ id: '3', tail }, noExec, undefined, p.process),
        `tail ${tail}`,
      ).rejects.toThrow(new ToolInputError('tail must be a whole number from 1 to 4294967295'));
    }
    expect(p.sent).toEqual([]);
    await t(l2(), 'process_logs').run({ id: '3', tail: 4294967295 }, noExec, undefined, p.process);
    expect(p.sent).toHaveLength(1);
    const schema = t(l2(), 'process_logs').inputSchema as {
      properties: { tail: { maximum?: number } };
    };
    expect(schema.properties.tail.maximum).toBe(4294967295);
  });

  it("rethrows the process call's own errors unchanged", async () => {
    const boom = new ExecMachineryError('sandbox failure: worker gone');
    const p = procs(() => boom);
    await expect(t(l2(), 'process_list').run({}, noExec, undefined, p.process)).rejects.toBe(boom);
  });
});
