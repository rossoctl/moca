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
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfigConflict,
  checkAgentConfig,
  takeBackAgentConfig,
  writeAgentConfig,
} from '../src/sbx/agent-config.js';
import { cleanupTmp, harness } from './helpers/sbx.js';

/**
 * #1231: an allow rule for a local tool in `.claude/settings.json` (a repository's
 * `Bash(make test:*)`, say) used to stop `sbx up`, and the user had to edit the file by hand. `up`
 * now moves such rules to `.claude/settings.local.json`, where the deny list it writes outranks
 * them, and `sbx rm` moves them back; `--no-move-allow` keeps the old stop.
 */

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  cleanupTmp();
});
const dir = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-allow-')));
  made.push(d);
  mkdirSync(join(d, '.git'));
  mkdirSync(join(d, '.claude'));
  return d;
};
const SETTINGS = '.claude/settings.json';
const LOCAL = '.claude/settings.local.json';
const text = (d: string, f: string) => readFileSync(join(d, f), 'utf8');
const json = (d: string, f: string) => JSON.parse(text(d, f));
const put = (d: string, f: string, body: string) => writeFileSync(join(d, f), body);
const conflictOf = (fn: () => unknown): ConfigConflict => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigConflict) return e;
    throw e;
  }
  throw new Error('no ConfigConflict');
};

// A repository's own settings, as the issue's: local-tool rules beside other keys and rules.
const MINE =
  '{\n' +
  '  "model": "opus",\n' +
  '  "permissions": {\n' +
  '    "allow": [\n' +
  '      "Bash(git status:*)",\n' +
  '      "mcp__github__*",\n' +
  '      "Bash(make test:*)"\n' +
  '    ],\n' +
  '    "ask": ["WebFetch"]\n' +
  '  }\n' +
  '}\n';
const RULES = ['Bash(git status:*)', 'Bash(make test:*)'];

describe('sbx up moves allow rules for local tools to settings.local.json (#1231)', () => {
  it('creates settings.local.json with the rules, and keeps the rest of settings.json', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const r = writeAgentConfig(d);
    expect(r.moved).toEqual(RULES);
    expect(r.changed).toContain(LOCAL);
    expect(json(d, LOCAL)).toEqual({ permissions: { allow: RULES } });
    const s = json(d, SETTINGS);
    expect(s.model).toBe('opus');
    expect(s.permissions.ask).toEqual(['WebFetch']);
    expect(s.permissions.allow).toEqual(['mcp__github__*', 'mcp__sandbox__*']);
    expect(s.permissions.deny).toContain('Bash');
    // The denied state holds: nothing for doctor to report.
    expect(checkAgentConfig(d)).toEqual([]);
  });

  it("merges into an existing settings.local.json, keeping the developer's keys and text", () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const local =
      '{\n  "env": { "FOO": "1" },\n  "permissions": { "allow": ["Bash(echo:*)"] }\n}\n';
    put(d, LOCAL, local);
    expect(writeAgentConfig(d).moved).toEqual(RULES);
    expect(json(d, LOCAL)).toEqual({
      env: { FOO: '1' },
      permissions: { allow: ['Bash(echo:*)', ...RULES] },
    });
    expect(text(d, LOCAL).startsWith('{\n  "env": { "FOO": "1" },\n')).toBe(true);
  });

  it('adds no second copy of a rule settings.local.json already has', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const local = JSON.stringify({ permissions: { allow: RULES } }, null, 2) + '\n';
    put(d, LOCAL, local);
    const r = writeAgentConfig(d);
    expect(r.moved).toEqual(RULES);
    expect(r.changed).not.toContain(LOCAL);
    expect(text(d, LOCAL)).toBe(local);
    expect(json(d, SETTINGS).permissions.allow).toEqual(['mcp__github__*', 'mcp__sandbox__*']);
  });

  it('is idempotent: a second up moves nothing and writes nothing', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    writeAgentConfig(d);
    const [s, l] = [text(d, SETTINGS), text(d, LOCAL)];
    const again = writeAgentConfig(d);
    expect(again).toEqual({ changed: [], moved: [], removed: [] });
    expect(text(d, SETTINGS)).toBe(s);
    expect(text(d, LOCAL)).toBe(l);
  });

  it('a dry run reports the move and writes nothing', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const r = writeAgentConfig(d, { dryRun: true });
    expect(r.moved).toEqual(RULES);
    expect(r.changed).toContain(LOCAL);
    expect(text(d, SETTINGS)).toBe(MINE);
    expect(existsSync(join(d, LOCAL))).toBe(false);
    expect(existsSync(join(d, '.sbx'))).toBe(false);
  });

  it.each([
    ['not valid JSON', '{ "permissions": ', /is not valid JSON/],
    ['not an object', '[]', /is not a JSON object/],
    ['an allow that is not a list', '{ "permissions": { "allow": "Bash" } }', /not a list/],
  ])('a settings.local.json that is %s stops up, and nothing is written', (_, body, why) => {
    const d = dir();
    put(d, SETTINGS, MINE);
    put(d, LOCAL, body);
    for (const dryRun of [true, false]) {
      const err = conflictOf(() => writeAgentConfig(d, { dryRun }));
      expect(err.file).toBe(LOCAL);
      expect(err.message).toMatch(why);
    }
    expect(text(d, SETTINGS)).toBe(MINE);
    expect(text(d, LOCAL)).toBe(body);
    expect(existsSync(join(d, '.mcp.json'))).toBe(false);
    expect(existsSync(join(d, '.sbx'))).toBe(false);
  });

  it('moveAllow: false (--no-move-allow) stops as before, naming the fix, and writes nothing', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const err = conflictOf(() => writeAgentConfig(d, { moveAllow: false }));
    expect(err.file).toBe(SETTINGS);
    expect(err.message).toContain('permissions.allow lists local built-in tools');
    expect(err.message).toContain(`move it to ${LOCAL} or delete it`);
    expect(text(d, SETTINGS)).toBe(MINE);
    expect(existsSync(join(d, LOCAL))).toBe(false);
    expect(existsSync(join(d, '.sbx'))).toBe(false);
  });

  it('Cortex mode, with no deny list to outrank the rule, still stops and says delete it', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const err = conflictOf(() => writeAgentConfig(d, { cortex: true }));
    expect(err.message).toMatch(/permissions\.allow .*; delete it/);
    expect(existsSync(join(d, LOCAL))).toBe(false);
  });

  it('changes nothing for a repository with no such rule', () => {
    const d = dir();
    const plain = JSON.stringify({ permissions: { allow: ['mcp__github__*'] } });
    put(d, SETTINGS, plain);
    const r = writeAgentConfig(d);
    expect(r.moved).toEqual([]);
    expect(r.changed).not.toContain(LOCAL);
    expect(existsSync(join(d, LOCAL))).toBe(false);
  });
});

describe('sbx rm moves them back (#1231)', () => {
  it('restores settings.json byte for byte and deletes the settings.local.json up created', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    writeAgentConfig(d);
    writeAgentConfig(d); // a second up records nothing new
    const t = takeBackAgentConfig(d);
    expect(t.warnings).toEqual([]);
    expect(text(d, SETTINGS)).toBe(MINE);
    expect(existsSync(join(d, LOCAL))).toBe(false);
  });

  it('restores a settings.json whose allow list held only local-tool rules', () => {
    const d = dir();
    const only = '{ "permissions": { "allow": ["Bash(ls:*)"] }, "model": "x" }\n';
    put(d, SETTINGS, only);
    expect(writeAgentConfig(d).moved).toEqual(['Bash(ls:*)']);
    expect(json(d, SETTINGS).permissions.allow).toEqual(['mcp__sandbox__*']);
    expect(takeBackAgentConfig(d).warnings).toEqual([]);
    expect(text(d, SETTINGS)).toBe(only);
  });

  it('restores an existing settings.local.json byte for byte', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    const local =
      '{\n  "env": { "FOO": "1" },\n  "permissions": { "allow": ["Bash(echo:*)"] }\n}\n';
    put(d, LOCAL, local);
    writeAgentConfig(d);
    takeBackAgentConfig(d);
    expect(text(d, SETTINGS)).toBe(MINE);
    expect(text(d, LOCAL)).toBe(local);
  });

  it('puts the rules back at the end of the list when settings.json changed since, and says so', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    writeAgentConfig(d);
    const s = json(d, SETTINGS);
    s.permissions.allow.push('mcp__linear__*');
    put(d, SETTINGS, JSON.stringify(s, null, 2) + '\n');
    const t = takeBackAgentConfig(d);
    expect(json(d, SETTINGS).permissions.allow).toEqual([
      'mcp__github__*',
      'mcp__linear__*',
      ...RULES,
    ]);
    expect(t.warnings.join('\n')).toMatch(/put the allow rules sbx up moved .* back at the end/);
    expect(existsSync(join(d, LOCAL))).toBe(false);
  });

  it('keeps the rules in settings.local.json when settings.json is gone', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    writeAgentConfig(d);
    rmSync(join(d, SETTINGS));
    const t = takeBackAgentConfig(d);
    expect(json(d, LOCAL).permissions.allow).toEqual(RULES);
    expect(t.warnings.join('\n')).toMatch(/kept the allow rules sbx up moved there/);
  });

  it('refuses a record whose move names a rule that is not a local tool, and edits nothing', () => {
    const d = dir();
    put(d, SETTINGS, MINE);
    writeAgentConfig(d);
    const rec = json(d, '.sbx/agent-config.json');
    const mv = rec.json.find((r: { op: string }) => r.op === 'moved');
    mv.value = ['mcp__other__*'];
    put(d, '.sbx/agent-config.json', JSON.stringify(rec));
    const before = text(d, SETTINGS);
    const t = takeBackAgentConfig(d);
    expect(t.recordKept).toBe(true);
    expect(t.warnings.join('\n')).toMatch(/malformed json entry/);
    expect(text(d, SETTINGS)).toBe(before);
  });

  it.each([
    ['to', '.mcp.json'],
    ['to', 'opencode.json'],
    ['to', SETTINGS],
    ['file', LOCAL],
    ['file', '.pi/settings.json'],
  ])(
    'refuses a record whose move names %s as %s, another file than its end, and edits nothing',
    (key, name) => {
      const d = dir();
      put(d, SETTINGS, MINE);
      writeAgentConfig(d);
      const rec = json(d, '.sbx/agent-config.json');
      const mv = rec.json.find((r: { op: string }) => r.op === 'moved');
      mv[key] = name;
      put(d, '.sbx/agent-config.json', JSON.stringify(rec));
      const before = { settings: text(d, SETTINGS), local: text(d, LOCAL) };
      const t = takeBackAgentConfig(d);
      expect(t.recordKept).toBe(true);
      expect(t.warnings.join('\n')).toMatch(/malformed json entry/);
      expect({ settings: text(d, SETTINGS), local: text(d, LOCAL) }).toEqual(before);
    },
  );
});

describe('mocactl sbx up and rm with a local-tool allow rule (#1231)', () => {
  it('up moves the rules, says what it moved, and rm moves them back', async () => {
    const h = harness();
    mkdirSync(join(h.r, '.claude'), { recursive: true });
    writeFileSync(join(h.r, SETTINGS), MINE);
    expect(await h.run(['up'])).toBe(0);
    const err = h.err();
    expect(err).toContain(
      `moved 2 allow rules for local tools from ${SETTINGS} to ${LOCAL}, where the deny list up ` +
        'writes outranks them (mocactl sbx rm moves them back; --no-move-allow stops up ' +
        `instead): ${RULES.join(', ')}`,
    );
    expect(err).toContain(LOCAL);
    expect(JSON.parse(readFileSync(join(h.r, LOCAL), 'utf8')).permissions.allow).toEqual(RULES);
    expect(checkAgentConfig(h.r)).toEqual([]);
    // The next up has nothing to move, and says nothing about it.
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).not.toContain('moved');
    expect(await h.run(['rm'])).toBe(0);
    expect(readFileSync(join(h.r, SETTINGS), 'utf8')).toBe(MINE);
    expect(existsSync(join(h.r, LOCAL))).toBe(false);
  });

  it('up --no-move-allow stops before anything is created, and leaves the files alone', async () => {
    const h = harness();
    mkdirSync(join(h.r, '.claude'), { recursive: true });
    writeFileSync(join(h.r, SETTINGS), MINE);
    expect(await h.run(['up', '--no-move-allow'])).toBe(1);
    expect(h.err()).toContain(`sbx: ${SETTINGS}: permissions.allow lists local built-in tools`);
    expect(h.cp.calls).toEqual([]);
    expect(readFileSync(join(h.r, SETTINGS), 'utf8')).toBe(MINE);
    expect(existsSync(join(h.r, LOCAL))).toBe(false);
    expect(existsSync(join(h.r, '.sbx'))).toBe(false);
  });

  it('says nothing about a move when there is nothing to move', async () => {
    const h = harness();
    expect(await h.run(['up'])).toBe(0);
    expect(h.err()).not.toContain('moved');
    expect(existsSync(join(h.r, LOCAL))).toBe(false);
  });

  it('refuses --no-move-allow with --no-agent-config, and on commands other than up', async () => {
    const h = harness();
    expect(await h.run(['up', '--no-move-allow', '--no-agent-config'])).toBe(2);
    expect(h.err()).toContain('--no-move-allow is a choice about the agent configuration');
    expect(await h.run(['push', '--no-move-allow'])).toBe(2);
    expect(h.cp.calls).toEqual([]);
  });
});
