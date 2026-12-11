import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * #1231: `up` moves allow rules for local tools from settings.json to settings.local.json. The
 * two files are written one after the other, so the order matters: settings.local.json first, so
 * that a failure between the writes leaves the rules in a settings file (both, in fact), never
 * only in .sbx/agent-config.json. The failure is simulated at the second of the two settings
 * files' renames, whichever it is (writeAtomic puts every file in place with a rename): written
 * the other way round, settings.json would lose the rules before settings.local.json had them.
 */

const fail = vi.hoisted(() => ({ armed: false, seen: [] as string[] }));
const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      const settings = SETTINGS_FILES.find((f) => String(to).endsWith(f));
      if (fail.armed && settings !== undefined) {
        if (fail.seen.length > 0) {
          throw Object.assign(new Error(`EIO: simulated failure writing ${to}`), { code: 'EIO' });
        }
        fail.seen.push(settings);
      }
      return fs.renameSync(from, to);
    },
  };
});

const { takeBackAgentConfig, writeAgentConfig } = await import('../src/sbx/agent-config.js');

const made: string[] = [];
afterEach(() => {
  fail.armed = false;
  fail.seen.length = 0;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const SETTINGS = '.claude/settings.json';
const LOCAL = '.claude/settings.local.json';
const MINE =
  '{\n  "permissions": {\n    "allow": ["Bash(make test:*)", "mcp__github__*"]\n  }\n}\n';

describe('the move survives a failure between its two writes (#1231)', () => {
  it('leaves the rules in a settings file, and rm restores settings.json as it was', () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-allow-crash-')));
    made.push(d);
    mkdirSync(join(d, '.git'));
    mkdirSync(join(d, '.claude'));
    writeFileSync(join(d, SETTINGS), MINE);

    fail.armed = true;
    expect(() => writeAgentConfig(d)).toThrow(/simulated failure/);
    fail.armed = false;

    // settings.local.json was written first, so the rules are there; settings.json never changed.
    expect(fail.seen).toEqual([LOCAL]);
    expect(existsSync(join(d, LOCAL)), 'the rules are in settings.local.json').toBe(true);
    const local = JSON.parse(readFileSync(join(d, LOCAL), 'utf8'));
    expect(local.permissions.allow).toEqual(['Bash(make test:*)']);
    expect(readFileSync(join(d, SETTINGS), 'utf8')).toBe(MINE);
    // The record was written before either, so rm knows what to take back.
    expect(existsSync(join(d, '.sbx/agent-config.json'))).toBe(true);

    const t = takeBackAgentConfig(d);
    expect(t.recordKept).toBe(false);
    expect(readFileSync(join(d, SETTINGS), 'utf8')).toBe(MINE);
    // The copy up made in settings.local.json is taken back, and the file it created is gone.
    expect(existsSync(join(d, LOCAL))).toBe(false);
  });
});
