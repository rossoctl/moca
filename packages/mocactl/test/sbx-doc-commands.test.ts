import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { usageEntries, wordMatches } from '../src/core/usage.js';
import { SBX_USAGE } from '../src/sbx/cli.js';

/**
 * Every `mocactl sbx ...` in a fenced shell block must name a command SBX_USAGE has (#1012). #999
 * and #1000 made bare `sbx templates` and `sbx credentials` usage errors, and a how-to kept each
 * bare form; reviewers caught them, nothing failed. sbx-reference.test.ts pins only the reference
 * page's generated block.
 *
 * Checked: the fenced shell blocks of the docs people follow, blockquoted ones included. Inline code
 * in prose is not checked, and neither are indented code blocks. Specs, ADRs, notes, plans and the
 * archive are dated records, left as they were written. A block that shows a wrong form on purpose
 * (a troubleshooting page showing the error) opts out with `<!-- usage-check: skip -->` as the last
 * line before its fence.
 *
 * The check is against the help text, not the parser: `ls` still works where help names `list`
 * (#1183), and a doc should name what help does, so `sbx templates ls` fails here.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const HEAD = '  mocactl sbx ';
const RECORDS = /^docs\/(specs|adrs|notes|plans|archive)\//;
const SHELL = new Set(['bash', 'sh', 'shell', 'console', 'zsh']);
const SKIP = '<!-- usage-check: skip -->';

/** The Markdown files the check reads, relative to the repository root. */
function docFiles(): string[] {
  const under = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.md') && !f.includes('node_modules'))
      .map((f) => join(dir, f));
  return [...under('docs'), ...under('deploy/sbx'), 'README.md']
    .filter((f) => !RECORDS.test(f))
    .sort();
}

/** Each full command's words in SBX_USAGE: `templates list`, `admin subjects enroll|unenroll`. */
const HEADS = usageEntries(SBX_USAGE, HEAD).flatMap((e) => e.heads);

/**
 * Whether `words` (as typed, up to the first flag, placeholder or quote) start with a full command:
 * `rm my-box` does (`rm`), `credentials` does not, though `commandUsage` resolves it to the group.
 */
function isCommand(words: string[]): boolean {
  return HEADS.some(
    (h) => h.length > 0 && h.length <= words.length && h.every((w, i) => wordMatches(w, words[i]!)),
  );
}

interface Invocation {
  line: number;
  text: string;
}

/**
 * The `mocactl sbx` invocations in the shell blocks of `md`, wherever on a line they are (`$(...)`,
 * after `eval`, either side of a pipe), with a line ending in `\` joined to the next.
 */
function invocations(md: string): Invocation[] {
  const found: Invocation[] = [];
  // A blockquote's `>` markers come off first, so a fence (and its skip marker) inside one is seen.
  const lines = md.split('\n').map((l) => l.replace(/^(?:[ \t]*>[ \t]?)+/, ''));
  let fence: { marker: string; check: boolean } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(lines[i]!);
    if (m && !fence) {
      const before = lines
        .slice(0, i)
        .reverse()
        .find((l) => l.trim() !== '');
      fence = { marker: m[1]!, check: SHELL.has(m[2]!) && before?.trim() !== SKIP };
      continue;
    }
    if (m && fence && m[1]!.startsWith(fence.marker) && m[2] === '') {
      fence = undefined;
      continue;
    }
    if (!fence?.check) continue;
    const start = i;
    let text = lines[i]!;
    while (text.endsWith('\\') && i + 1 < lines.length) text = text.slice(0, -1) + lines[++i];
    for (const inv of text.matchAll(/\bmocactl sbx\b[^|;&)`"']*/g)) {
      found.push({
        line: start + 1,
        text: inv[0]
          .replace(/\s#.*$/, '')
          .replace(/\s+/g, ' ')
          .trim(),
      });
    }
  }
  return found;
}

/** The command words of an invocation: those before the first flag, placeholder or quote. */
function typed(invocation: string): string[] {
  const words: string[] = [];
  for (const w of invocation.split(' ').slice(2)) {
    if (!/^[a-z][a-z+-]*$/.test(w)) break;
    words.push(w);
  }
  return words;
}

/** `file:line: invocation` for each invocation in `md` that names no full command. */
function wrong(md: string, file: string): string[] {
  return invocations(md)
    .filter((inv) => typed(inv.text).length > 0 && !isCommand(typed(inv.text)))
    .map((inv) => `${file}:${inv.line}: ${inv.text}`);
}

describe('the mocactl sbx commands in the docs', () => {
  it('each name a command in mocactl sbx --help', () => {
    const files = docFiles();
    expect(files).toContain('docs/get-started/sandbox-quickstart.md');
    const all = files.flatMap((f) => invocations(readFileSync(join(ROOT, f), 'utf8')));
    // A parse that finds nothing would pass vacuously.
    expect(all.length).toBeGreaterThan(50);
    expect(files.flatMap((f) => wrong(readFileSync(join(ROOT, f), 'utf8'), f))).toEqual([]);
  });

  it('would catch a group typed bare, and pass its arguments', () => {
    const md = [
      '```bash',
      'mocactl sbx credentials   # bare: a usage error since #1000',
      'mocactl sbx templates ls',
      'eval "$(mocactl sbx templates)"',
      'mocactl sbx templates list | head',
      'mocactl sbx rm my-box --force',
      'mocactl sbx run -- ls',
      'mocactl sbx mode lease+processes',
      'mocactl sbx admin subjects enroll github:1',
      'mocactl sbx templates show <id>',
      'mocactl sbx templates \\',
      '  create --spec f.yaml',
      'mocactl sbx --help',
      '```',
    ].join('\n');
    expect(wrong(md, 'x.md')).toEqual([
      'x.md:2: mocactl sbx credentials',
      'x.md:3: mocactl sbx templates ls',
      'x.md:4: mocactl sbx templates',
    ]);
  });

  it('reads only shell blocks, and skips one marked to be skipped', () => {
    const md = [
      'Run `mocactl sbx credentials` in prose is not checked.',
      '```text',
      'mocactl sbx credentials',
      '```',
      SKIP,
      '',
      '```bash',
      'mocactl sbx credentials',
      '```',
      '```sh',
      'mocactl sbx proc',
      '```',
    ].join('\n');
    expect(wrong(md, 'x.md')).toEqual(['x.md:11: mocactl sbx proc']);
  });

  it('reads a shell block inside a blockquote, and its skip marker', () => {
    const md = [
      '> Note:',
      '>',
      '> ```bash',
      '> mocactl sbx credentials',
      '> ```',
      '>',
      `> ${SKIP}`,
      '> ```bash',
      '> mocactl sbx templates',
      '> ```',
    ].join('\n');
    expect(wrong(md, 'x.md')).toEqual(['x.md:4: mocactl sbx credentials']);
  });
});
