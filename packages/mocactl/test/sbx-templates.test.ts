import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leaseNotice } from '@moca/sandbox-client';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, errorFromResponse } from '../src/api/errors.js';
import { saveAuth } from '../src/config.js';
import { openSbxRuntime, sbxMain, sbxPaths } from '../src/sbx/cli.js';
import type { SbxBuild, SbxHost, SbxPolicyView } from '../src/sbx/api.js';
import { UNAVAILABLE } from '../src/sbx/unavailable.js';
import { refusalText, SBX_EXIT } from '../src/sbx/commands.js';
import { dryRun } from '../src/sbx/dry-run.js';
import {
  cmdActivate,
  cmdRetire,
  RETIRE_TIMEOUT_S,
  sizedActivateTimeoutS,
} from '../src/sbx/templates.js';
import {
  cleanupTmp,
  fakeCp,
  leaseEnd,
  withLeaseEvents,
  policyView,
  sandbox,
  SBX,
  setup,
  TOKEN,
  URL_,
  workspaces,
  type Handler,
  LOGIN,
  MADE_UP_NAME,
} from './helpers/sbx.js';

// The template commands of mocactl (template lifecycle spec §4, §8): `sbx templates` with readiness
// and tags, `templates show`, `create --template ID[@BUILD] --seed`, and the authoring commands
// (`quota`, `policy`, `templates create|build|follow|cancel`, `--dry-run`); and activation (§6.3):
// `templates activate` and `templates deactivate`; and the hosts' slots and memory (§6.2):
// `sbx hosts`, and why an unavailable build waits; and cold-start pacing (§6.5): the start line, the
// sized `activate --wait`, the idle grace and `deactivate --stop-now`; and retire (§5.1):
// `templates retire`. example.com hosts only.

afterEach(cleanupTmp);

const BUILD_ID = `sha256:${'b'.repeat(64)}`;
const IMPORTED = 'imported:0123456789ab';
const build = (over: Record<string, unknown> = {}) => ({
  buildId: BUILD_ID,
  status: 'registered',
  profile: 'base',
  readiness: 'inactive',
  capacity: null,
  lastUsedAt: null,
  tags: ['default'],
  createdAt: 1_800_000_000,
  provenance: `sha256:${'c'.repeat(64)}`,
  ...over,
});
const template = (over: Record<string, unknown> = {}) => ({
  id: 'my-python',
  description: 'Python 3.12',
  tools: ['bash'],
  owner: 'github:1',
  visibility: 'private',
  onboarding: 'registered',
  readiness: 'inactive',
  tags: { default: BUILD_ID },
  builds: [build()],
  ...over,
});

/** A fake clock the waits run on: sleep advances it. */
function clock() {
  let t = 1_800_000_000_000;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    slept,
  };
}

function world(routes: Record<string, Handler>) {
  const s = setup();
  const cp = fakeCp(routes);
  const c = clock();
  const run = (argv: string[], over: Record<string, unknown> = {}) => {
    s.io.outs.length = 0;
    s.io.errs.length = 0;
    return sbxMain(argv, s.env, s.io, {
      home: s.home,
      fetchImpl: cp.fetchImpl,
      sleep: c.sleep,
      now: c.now,
      ...over,
    });
  };
  return {
    ...s,
    cp,
    clock: c,
    run,
    out: () => s.io.outs.join(''),
    err: () => s.io.errs.join('\n'),
  };
}

describe('sbx templates: readiness and tags', () => {
  it('shows each template with its readiness and tags', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [
            template({ readiness: 'active', tags: { default: BUILD_ID, stable: BUILD_ID } }),
            template({ id: 'node22', description: 'Node 22', readiness: 'unknown' }),
          ],
          hosts: [],
        },
      }),
    });
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).toBe(
      'ID         KIND      ONBOARDING  READINESS  TAGS            DESCRIPTION\n' +
        'my-python  personal  registered  active     default,stable  Python 3.12\n' +
        'node22     personal  registered  unknown    default         Node 22\n',
    );
  });

  it('shows a template not yet usable by its onboarding, and why one that ended badly did', async () => {
    const ended = { readiness: null, tags: {} };
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [
            template({
              id: 'mrw-2g',
              description: 'Remote worker, 2 GiB',
              onboarding: 'failed',
              ...ended,
              // Oldest first, so the hint is seen to follow createdAt, not the list's order.
              builds: [
                build({
                  status: 'failed',
                  readiness: null,
                  createdAt: 1_800_000_000,
                  reason: { message: 'pull_failed: could not pull', step: 'pull' },
                }),
                build({
                  status: 'failed',
                  readiness: null,
                  createdAt: 1_800_000_100,
                  reason: { message: 'build_failed: guest agent never reachable', step: 'build' },
                }),
              ],
            }),
            template({
              id: 'strict',
              onboarding: 'rejected',
              ...ended,
              builds: [
                build({
                  status: 'rejected',
                  readiness: null,
                  reason: { message: 'not a trusted gate record', rule: 'X1.trusted' },
                }),
              ],
            }),
            // Cancelled by its owner: failed, with the reason the control plane records for a
            // cancel (step `cancelled`, which names no step a build reached).
            template({
              id: 'gone',
              onboarding: 'failed',
              ...ended,
              builds: [
                build({
                  status: 'failed',
                  readiness: null,
                  reason: { message: 'cancelled by github:1', step: 'cancelled' },
                }),
              ],
            }),
            template({
              id: 'slow',
              onboarding: 'building',
              ...ended,
              builds: [build({ status: 'building', readiness: null })],
            }),
          ],
          hosts: [],
        },
      }),
    });
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).toBe(
      'ID      KIND      ONBOARDING  READINESS  TAGS  DESCRIPTION\n' +
        'mrw-2g  personal  failed      -          -     Remote worker, 2 GiB\n' +
        'strict  personal  rejected    -          -     Python 3.12\n' +
        'gone    personal  failed      -          -     Python 3.12\n' +
        'slow    personal  building    -          -     Python 3.12\n' +
        '\n' +
        'mrw-2g: build failed at build (mocactl sbx templates show mrw-2g)\n' +
        'strict: build rejected by rule X1.trusted (mocactl sbx templates show strict)\n' +
        'gone: build cancelled (mocactl sbx templates show gone)\n',
    );
  });

  it('marks a missing readiness or tag set with -, and prints nothing for no templates', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [
            template({ tags: {} }),
            template({ id: 'a-much-longer-template-id', readiness: undefined }),
          ],
          hosts: [],
        },
      }),
    });
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).toBe(
      'ID                         KIND      ONBOARDING  READINESS  TAGS     DESCRIPTION\n' +
        'my-python                  personal  registered  inactive   -        Python 3.12\n' +
        'a-much-longer-template-id  personal  registered  -          default  Python 3.12\n',
    );
    const empty = world({
      'GET /v1/templates': () => ({ status: 200, body: { templates: [], hosts: [] } }),
    });
    expect(await empty.run(['templates', 'list'])).toBe(0);
    expect(empty.out()).toBe('');
  });
});

describe('templates list: retired templates, --mine, --all and MEMORY', () => {
  const retired = (over: Record<string, unknown> = {}) =>
    template({
      onboarding: 'retired',
      readiness: null,
      tags: {},
      builds: [build({ status: 'retired', readiness: null, tags: [] })],
      ...over,
    });
  const templates = [
    template({ id: 'mine' }),
    retired({ id: 'mine-old' }),
    retired({ id: 'mine-held' }),
    retired({ id: 'theirs-old', owner: 'github:2' }),
    // One retired build and one registered: it still starts sandboxes, so it is listed.
    template({
      id: 'theirs',
      owner: 'github:2',
      builds: [build({ status: 'retired', buildId: IMPORTED }), build()],
    }),
  ];
  const quota = {
    subject: 'github:1',
    templates: { limit: 100, used: 3 },
    buildsQueued: { limit: 10, used: 0 },
    active: { limit: 8, used: 1 },
    memory: {
      limitMib: 16384,
      usedMib: 7424,
      source: 'subject',
      charged: [
        { template: 'mine', buildId: BUILD_ID, costMib: 4224 },
        { template: 'mine', buildId: IMPORTED, costMib: 2176 },
        { template: 'mine-held', buildId: BUILD_ID, costMib: 1024 },
      ],
    },
  };
  const listing = (q: Handler = () => ({ status: 200, body: quota })) =>
    world({
      'GET /v1/templates': () => ({ status: 200, body: { templates, hosts: [] } }),
      'GET /v1/quota': q,
    });

  it('leaves out retired templates but your charged one, counts them, and shows your memory', async () => {
    const w = listing();
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).toBe(
      'ID         KIND      ONBOARDING  READINESS  TAGS     MEMORY    DESCRIPTION\n' +
        'mine       personal  registered  inactive   default  6400 MiB  Python 3.12\n' +
        'mine-held  personal  retired     -          -        1024 MiB  Python 3.12\n' +
        'theirs     personal  registered  inactive   default  -         Python 3.12\n' +
        '\n' +
        '2 retired templates not shown (--all to list them)\n',
    );
    expect(w.err()).toBe('');
  });

  it('lists a template with no build yet, and one from a control plane that sends no builds', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [
            template({ id: 'new', builds: [] }),
            template({ id: 'old', builds: undefined }),
          ],
          hosts: [],
        },
      }),
      'GET /v1/quota': () => ({ status: 200, body: quota }),
    });
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).not.toContain('not shown');
    expect(w.out()).toMatch(/^new .*\nold /m);
  });

  it('--all lists every template, --mine only yours, --owner only theirs, and they combine', async () => {
    const w = listing();
    // The table's ids: the rows before the blank line that comes before the count.
    const ids = () =>
      w
        .out()
        .split('\n\n')[0]!
        .split('\n')
        .slice(1)
        .filter(Boolean)
        .map((l) => l.split(' ')[0]);
    expect(await w.run(['templates', 'list', '--all'])).toBe(0);
    expect(ids()).toEqual(['mine', 'mine-old', 'mine-held', 'theirs-old', 'theirs']);
    expect(await w.run(['templates', 'list', '--mine'])).toBe(0);
    expect(w.out()).toBe(
      'ID         KIND      ONBOARDING  READINESS  TAGS     MEMORY    DESCRIPTION\n' +
        'mine       personal  registered  inactive   default  6400 MiB  Python 3.12\n' +
        'mine-held  personal  retired     -          -        1024 MiB  Python 3.12\n' +
        '\n' +
        '1 retired template not shown (--all to list them)\n',
    );
    expect(await w.run(['templates', 'list', '--mine', '--all'])).toBe(0);
    expect(ids()).toEqual(['mine', 'mine-old', 'mine-held']);
    // Another owner's: their retired one is left out (it is not charged to the caller).
    expect(await w.run(['templates', 'list', '--owner', 'github:2'])).toBe(0);
    expect(w.out()).toMatch(/^theirs .*\n\n1 retired template not shown/m);
    expect(w.out()).not.toContain('MEMORY'); // the charges are the caller's, not theirs
    expect(await w.run(['templates', 'list', '--owner', 'github:1'])).toBe(0);
    expect(w.out()).toContain('6400 MiB');
    expect(await w.run(['templates', 'list', '--owner', ' github:2 ', '--all'])).toBe(0);
    expect(ids()).toEqual(['theirs-old', 'theirs']);
    expect(await w.run(['templates', 'list', '--owner', 'github:9'])).toBe(0);
    expect(w.out()).toBe('');
  });

  it('--json is every template the server sent; --json with --mine, --owner or --all is refused', async () => {
    const w = listing();
    expect(await w.run(['templates', 'list', '--json'])).toBe(0);
    expect(JSON.parse(w.out()).map((t: { id: string }) => t.id)).toEqual(
      templates.map((t) => t.id),
    );
    const sent = w.cp.calls.length;
    for (const [flag, ...value] of [['--mine'], ['--all'], ['--owner', 'github:2']]) {
      expect(await w.run(['templates', 'list', '--json', flag!, ...value])).toBe(SBX_EXIT.usage);
      expect(w.out()).toBe('');
      expect(w.err()).toContain(
        `--json prints every template the server sends; ${flag} filters the table only`,
      );
    }
    expect(w.cp.calls.length).toBe(sent);
  });

  it('shows your retired templates, and no MEMORY, when the quota read fails', async () => {
    const w = listing(() => ({ status: 500, body: { error: 'internal', message: 'down' } }));
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).toBe(
      'ID         KIND      ONBOARDING  READINESS  TAGS     DESCRIPTION\n' +
        'mine       personal  registered  inactive   default  Python 3.12\n' +
        'mine-old   personal  retired     -          -        Python 3.12\n' +
        'mine-held  personal  retired     -          -        Python 3.12\n' +
        'theirs     personal  registered  inactive   default  Python 3.12\n' +
        '\n' +
        '1 retired template not shown (--all to list them)\n',
    );
    expect(w.err()).toContain('sbx: your retired templates are listed: the quota read failed');
    // --mine still knows whose they are, from the login.
    expect(await w.run(['templates', 'list', '--mine'])).toBe(0);
    expect(w.out()).toMatch(/^mine .*\nmine-old .*\nmine-held /m);
    expect(w.out()).not.toContain('theirs');
  });

  it('has no MEMORY column where no allowance applies', async () => {
    const w = listing(() => ({ status: 200, body: { ...quota, memory: null } }));
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out().split('\n')[0]).toBe(
      'ID      KIND      ONBOARDING  READINESS  TAGS     DESCRIPTION',
    );
  });

  it('prints only the count when every template is left out', async () => {
    const none = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: { templates: [retired({ owner: 'github:2' })], hosts: [] },
      }),
      'GET /v1/quota': () => ({ status: 200, body: quota }),
    });
    expect(await none.run(['templates', 'list'])).toBe(0);
    expect(none.out()).toBe('1 retired template not shown (--all to list them)\n');
  });
});

describe('templates show', () => {
  it('a template and its builds, or one build, with readiness, capacity and tags', async () => {
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          owner: null,
          visibility: 'deployment',
          readiness: 'active',
          builds: [
            build({
              readiness: 'active',
              capacity: { running: 3, inUse: 1 },
              spec: { guest_mb: 2048, vcpus: 1, tools: ['bash'] },
            }),
            build({ buildId: IMPORTED, status: 'failed', readiness: null, tags: [] }),
          ],
        }),
      }),
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body: build({ spec: { seed: 'true', tools: ['bash'] } }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    const id = (b: string) => b.padEnd(BUILD_ID.length);
    expect(w.out()).toBe(
      'template    my-python\n' +
        'owner       the deployment\n' +
        'visibility  deployment (every user of this deployment)\n' +
        'status      registered\n' +
        'readiness   active\n' +
        "memory      2048 MiB (the default build's)\n" +
        "vcpus       1 (the default build's)\n" +
        '\n' +
        `  ${id('BUILD')}  STATUS      CREATED   READINESS                      TAGS\n` +
        `* ${BUILD_ID}  registered  just now  active (capacity 3, in use 1)  default\n` +
        `  ${id(IMPORTED)}  failed      just now  -                              -\n` +
        '\n' +
        '* the default build: the one mocactl sbx create --template my-python starts\n',
    );
    // One build alone: no mark, as no other build is there to tell it from.
    expect(await w.run(['templates', 'show', 'my-python', '--build', BUILD_ID])).toBe(0);
    expect(w.out()).toBe(
      `${id('BUILD')}  STATUS      CREATED   READINESS  TAGS\n` +
        `${BUILD_ID}  registered  just now  inactive   default\n`,
    );
    expect(await w.run(['templates', 'show', 'my-python', '--build', BUILD_ID, '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toMatchObject({ spec: { seed: 'true' } });
  });

  it('with no default build, or one whose spec gives no size: - for memory and vcpus, and no mark', async () => {
    const OTHER = `sha256:${'d'.repeat(64)}`;
    const noDefault = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          tags: {},
          builds: [build({ tags: ['large'], spec: { guest_mb: 2048, vcpus: 1 } })],
        }),
      }),
    });
    expect(await noDefault.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(noDefault.out()).toContain('memory      -\nvcpus       -\n\nBUILD');
    expect(noDefault.out()).not.toContain('*');
    expect(noDefault.out()).toContain('visibility  private (only its owner and admins)\n');
    const unsized = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          tags: { default: BUILD_ID },
          builds: [
            build({ buildId: OTHER, tags: [], spec: { guest_mb: 4096, vcpus: 2 } }),
            build({ spec: { tools: ['bash'], guest_mb: 'big', vcpus: 0 } }),
          ],
        }),
      }),
    });
    expect(await unsized.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(unsized.out()).toContain('memory      -\nvcpus       -\n');
    expect(unsized.out()).toContain(`\n  ${OTHER}  registered`);
    expect(unsized.out()).toContain(`\n* ${BUILD_ID}  registered`);
    expect(unsized.out()).not.toContain('not in this list');
    // A default tag on a build not listed: named, as create --template still starts it.
    const unlisted = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          tags: { default: OTHER },
          builds: [build({ tags: [], spec: { guest_mb: 2048, vcpus: 1 } })],
        }),
      }),
    });
    expect(await unlisted.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(unlisted.out()).toContain('memory      -\nvcpus       -\n\nBUILD');
    expect(unlisted.out()).not.toContain('*');
    expect(unlisted.out()).toMatch(
      new RegExp(`\\n\\nthe default tag names build ${OTHER}, which is not in this list\\n$`),
    );
  });

  it('an older control plane with no builds or tag map, or a default tag not a string: no crash', async () => {
    const { builds: _b, tags: _t, ...bare } = template();
    const old = world({ 'GET /v1/templates/my-python': () => ({ status: 200, body: bare }) });
    expect(await old.run(['templates', 'show', 'my-python', '--json'])).toBe(0);
    expect(JSON.parse(old.out())).toEqual(bare);
    expect(await old.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(old.out()).toContain('memory      -\nvcpus       -\n\nno builds\n');
    for (const tagged of [null, '', 7]) {
      const w = world({
        'GET /v1/templates/my-python': () => ({
          status: 200,
          body: template({ tags: { default: tagged }, builds: [build({ tags: [] })] }),
        }),
      });
      expect(await w.run(['templates', 'show', 'my-python']), String(tagged)).toBe(0);
      expect(w.out()).toContain('memory      -\n');
      expect(w.out()).not.toContain('*');
      expect(w.out()).not.toContain('not in this list');
    }
  });

  it('marks the build whose tags say default, as TAGS does, not another with its build id', async () => {
    // A registered build a rebuild of the same snapshot superseded keeps its id, retired; the tag
    // is the build's that took it over (the control plane's buildById).
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          builds: [
            build({
              status: 'retired',
              readiness: null,
              tags: [],
              spec: { guest_mb: 1024, vcpus: 1 },
            }),
            build({ spec: { guest_mb: 2048, vcpus: 2 } }),
          ],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(w.out()).toContain(
      "memory      2048 MiB (the default build's)\nvcpus       2 (the default build's)\n",
    );
    expect(w.out()).toContain(`\n  ${BUILD_ID}  retired `);
    expect(w.out()).toContain(`\n* ${BUILD_ID}  registered`);
    expect(w.out().match(/^\* sha256/gm)).toHaveLength(1);
    expect(w.out()).not.toContain('not in this list');
  });

  it('a default build no longer registered is marked, and its note says create refuses it', async () => {
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        // Retiring the last registered build leaves the default tag on it.
        body: template({
          onboarding: 'retired',
          readiness: null,
          builds: [
            build({ status: 'retired', readiness: null, spec: { guest_mb: 2048, vcpus: 1 } }),
          ],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(w.out()).toContain(`\n* ${BUILD_ID}  retired `);
    expect(w.out()).toMatch(
      /\n\n\* the default build; it is retired, so mocactl sbx create --template my-python refuses it until a new build registers\n$/,
    );
    expect(w.out()).not.toContain('starts');
  });

  it('names why an unavailable build waits (readinessReason), on the template and the build', async () => {
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          readiness: 'unavailable',
          readinessReason: 'memory',
          builds: [build({ readiness: 'unavailable', readinessReason: 'memory' })],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(w.out()).toContain('readiness   unavailable (memory)\n');
    expect(w.out()).not.toContain('why ');
    expect(w.out()).toContain(`${BUILD_ID}  registered  just now  unavailable (memory)  default\n`);
  });

  it('names not_installed, start_failed and install_failed, saying why in a sentence on the template', async () => {
    const why = {
      not_installed:
        'unavailable: its worker is not installed on its host (an operator installs it)',
      start_failed:
        'unavailable: its worker failed to start on its host (an operator must look at the host)',
      install_failed:
        'unavailable: installing its worker failed; the host tries again every 5 minutes',
    };
    for (const [reason, sentence] of Object.entries(why)) {
      const w = world({
        'GET /v1/templates/my-python': () => ({
          status: 200,
          body: template({
            readiness: 'unavailable',
            readinessReason: reason,
            builds: [build({ readiness: 'unavailable', readinessReason: reason })],
          }),
        }),
      });
      expect(await w.run(['templates', 'show', 'my-python']), reason).toBe(0);
      expect(w.out()).toContain(`readiness   unavailable (${reason})\nwhy         ${sentence}\n`);
      // A build's row keeps the code only.
      expect(w.out()).toContain(
        `${BUILD_ID}  registered  just now  unavailable (${reason})  default\n`,
      );
      expect(w.out().match(/its worker|installing its worker/g), reason).toHaveLength(1);
    }
  });

  it('says where a build waits in its host start line, or that it is in its idle grace', async () => {
    const OTHER = `sha256:${'d'.repeat(64)}`;
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          readiness: 'activating',
          builds: [
            build({ readiness: 'activating', queued: true, queuePosition: 6 }),
            build({
              buildId: OTHER,
              readiness: 'deactivating',
              graced: true,
              gracedUntil: 1_800_000_600,
              tags: [],
            }),
          ],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    const graced = `deactivating (graced until ${new Date(1_800_000_600_000).toISOString()})`;
    expect(w.out()).toContain(
      `${BUILD_ID}  registered  just now  ${'activating (queued at 6)'.padEnd(graced.length)}  default\n`,
    );
    expect(w.out()).toContain(`${OTHER}  registered  just now  ${graced}  -\n`);
  });

  it('reports 404 template_not_found as itself, not as a control plane without sandbox routes', async () => {
    const w = world({
      'GET /v1/templates/nope': () => ({
        status: 404,
        body: { error: 'template_not_found', message: 'no such template' },
      }),
    });
    expect(await w.run(['templates', 'show', 'nope'])).toBe(1);
    expect(w.err()).toContain('no such template');
    expect(w.err()).not.toContain('no sandbox routes');
  });

  it('refuses bad usage locally, before any request', async () => {
    const w = world({});
    for (const argv of [
      ['templates', 'show'],
      ['templates', 'show', 'a', 'b'],
      ['templates', 'nope'],
      ['templates', '--build', BUILD_ID],
      ['list', '--build', BUILD_ID],
      ['templates', 'show', 'a', '--build', ' '],
      ['list', '--seed'],
    ]) {
      expect(await w.run(argv), argv.join(' ')).toBe(2);
    }
    expect(w.cp.calls).toEqual([]);
  });
});

describe('create --template id@build, --seed', () => {
  it('passes create --template id@build through as given', async () => {
    const w = world({
      'POST /v1/sandboxes': (req) => ({
        status: 201,
        body: sandbox({ template: (req.body as { template: string }).template }),
      }),
    });
    expect(await w.run(['create', '--template', `my-python@${BUILD_ID}`])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({
      template: `my-python@${BUILD_ID}`,
      name: expect.stringMatching(MADE_UP_NAME),
    });
  });

  const seeded = (
    seed: string | undefined,
    more: Parameters<typeof world>[0] = {},
    served = BUILD_ID,
  ) => {
    const ws = workspaces();
    const w = world({
      ...more,
      'POST /v1/sandboxes': () => ({
        status: 201,
        body: {
          ...sandbox({ template: 'my-python' }),
          buildId: served,
          templateManifestHash: served.startsWith('sha256:') ? served : null,
        },
      }),
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          builds: [
            build({ spec: { ...(seed !== undefined ? { seed } : {}), tools: ['bash'] } }),
            build({
              buildId: IMPORTED,
              tags: [],
              spec: { seed: 'echo the other build; exit 9', tools: ['bash'] },
            }),
          ],
        }),
      }),
      [`POST /v1/sandboxes/${SBX}/token`]: () => ({ status: 200, body: TOKEN }),
    });
    return { w, ws, run: (argv: string[]) => w.run(argv, { execFactory: ws.factory }) };
  };
  const GIT_SEED =
    'git init -q /workspace && cd /workspace && echo hi > a && git add a && ' +
    'git -c user.email=t@example.invalid -c user.name=t -c commit.gpgSign=false commit -qm base';

  it('--seed says the lease events its Execs carried (plan-4 M2)', async () => {
    const s = seeded(GIT_SEED);
    const end = leaseEnd({ reason: 'idle' });
    expect(
      await s.w.run(['create', '--template', 'my-python', '--seed'], {
        execFactory: withLeaseEvents(s.ws.factory, [[end]]),
      }),
    ).toBe(0);
    expect(s.w.io.errs).toContain(leaseNotice(end, Date.now()));
  });

  it('--seed: runs the seed first, then finds a clean tree and its HEAD', async () => {
    const s = seeded(GIT_SEED);
    expect(await s.run(['create', '--template', 'my-python', '--seed', '--json'])).toBe(0);
    const out = JSON.parse(s.w.out()) as { seed: { clean: boolean; head: string } };
    expect(out.seed).toMatchObject({ seed: GIT_SEED, exitCode: 0, clean: true });
    expect(out.seed.head).toMatch(/^[0-9a-f]{40}$/);
    expect(s.ws.get(SBX).sent[0]!.command).toBe(GIT_SEED);
    expect(s.w.err()).toContain(`seeded ${SBX}: a clean tree at ${out.seed.head}`);
  });

  it('--seed: runs the seed of the build the create was served, not the default one', async () => {
    const s = seeded(GIT_SEED, {}, IMPORTED);
    expect(await s.run(['create', '--template', `my-python@${IMPORTED}`, '--seed'])).toBe(1);
    expect(s.ws.get(SBX).sent[0]!.command).toBe('echo the other build; exit 9');
    expect(s.w.err()).toContain('the seed exited 9');
  });

  it("--seed: the seed's clean tree becomes the baseline, so a plain rm deletes it (no unpulled changes)", async () => {
    let deleted = 0;
    const s = seeded(GIT_SEED, {
      [`DELETE /v1/sandboxes/${SBX}`]: () => {
        deleted++;
        return {
          status: 200,
          body: { ...sandbox({ template: 'my-python' }), state: 'terminated' },
        };
      },
    });
    expect(await s.run(['create', '--template', 'my-python', '--seed'])).toBe(0);
    expect(await s.run(['rm', SBX])).toBe(0);
    expect(deleted).toBe(1);
    expect(s.w.err()).not.toContain('not yet pulled');
  });

  it('--seed: a failing seed, a dirty tree, or a build with no seed is exit 1; an empty seed runs nothing', async () => {
    let s = seeded('exit 3');
    expect(await s.run(['create', '--template', 'my-python', '--seed'])).toBe(1);
    expect(s.w.err()).toContain('the seed exited 3');
    expect(s.w.out()).toBe(`${SBX}\n`);
    s = seeded(`${GIT_SEED} && echo x > b`);
    expect(await s.run(['create', '--template', 'my-python', '--seed'])).toBe(1);
    expect(s.w.err()).toContain('has 1 changed or untracked paths: not a clean tree');
    s = seeded(undefined);
    expect(await s.run(['create', '--template', 'my-python', '--seed', '--json'])).toBe(1);
    expect(JSON.parse(s.w.out())).toMatchObject({
      id: SBX,
      seed: { error: 'the build of my-python names no seed' },
    });
    s = seeded('');
    expect(await s.run(['create', '--template', 'my-python', '--seed'])).toBe(0);
    expect(s.w.err()).toContain('the template has no seed');
    expect(s.ws.get(SBX).sent).toEqual([]);
  });

  describe('--seed: a refusal from the API while seeding still names the sandbox', () => {
    const refusedAt = (routes: Parameters<typeof world>[0]) => {
      const ws = workspaces();
      const w = world({
        'POST /v1/sandboxes': () => ({
          status: 201,
          body: { ...sandbox({ template: 'my-python' }), buildId: BUILD_ID },
        }),
        'GET /v1/templates/my-python': () => ({
          status: 200,
          body: template({ builds: [build({ spec: { seed: 'true', tools: ['bash'] } })] }),
        }),
        ...routes,
      });
      return { w, run: (argv: string[]) => w.run(argv, { execFactory: ws.factory }) };
    };
    const expectNamed = async (
      routes: Parameters<typeof world>[0],
      code: string,
      message: string,
    ) => {
      let s = refusedAt(routes);
      expect(await s.run(['create', '--template', 'my-python', '--seed', '--json'])).toBe(1);
      expect(JSON.parse(s.w.out())).toMatchObject({
        id: SBX,
        seed: { error: expect.stringContaining(message), code },
      });
      expect(s.w.err()).toContain(`sbx: ${SBX}: created, but its seed failed`);
      expect(s.w.err()).toContain(`sbx: ${message}`);
      s = refusedAt(routes);
      expect(await s.run(['create', '--template', 'my-python', '--seed'])).toBe(1);
      expect(s.w.out()).toBe(`${SBX}\n`);
    };

    it('the template read (409 template_busy)', async () => {
      await expectNamed(
        {
          'GET /v1/templates/my-python': () => ({
            status: 409,
            body: { error: 'template_busy', message: 'the template is busy' },
          }),
        },
        'template_busy',
        'the template is busy',
      );
    });

    it('the exec token mint (503 server_busy)', async () => {
      await expectNamed(
        {
          [`POST /v1/sandboxes/${SBX}/token`]: () => ({
            status: 503,
            body: { error: 'server_busy', message: 'the server is busy' },
            headers: { 'retry-after': '5' },
          }),
        },
        'server_busy',
        // A 503 is worded as the control plane's unavailability (describeError), as today.
        'the control plane is unavailable — try again shortly',
      );
    });
  });
});

describe('sbx templates activate and deactivate (§6.3)', () => {
  const LEASE = {
    templateId: 'my-python',
    buildId: BUILD_ID,
    leaseUntil: 1_800_003_600,
    host: 'host-1',
  };

  it('takes a lease, naming the build and its length, and prints it', async () => {
    const w = world({
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
    });
    expect(
      await w.run(['templates', 'activate', 'my-python', '--build', BUILD_ID, '--lease', '600']),
    ).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({ build: BUILD_ID, leaseSeconds: 600 });
    expect(w.out()).toBe(
      `my-python ${BUILD_ID} leased until ${new Date(1_800_003_600_000).toISOString()} on host-1\n`,
    );
    expect(await w.run(['templates', 'activate', 'my-python', '--json'])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({});
    expect(JSON.parse(w.out())).toEqual(LEASE);
  });

  it('releases the leases', async () => {
    const w = world({
      'POST /v1/templates/my-python/deactivate': () => ({
        status: 200,
        body: { templateId: 'my-python', released: 1 },
      }),
    });
    expect(await w.run(['templates', 'deactivate', 'my-python'])).toBe(0);
    expect(w.out()).toBe('my-python: released 1 lease\n');
    expect(w.cp.calls.at(-1)!.body).toEqual({});
  });

  it('--stop-now: releases with stopNow, skipping the host idle grace, and says so', async () => {
    const w = world({
      'POST /v1/templates/my-python/deactivate': () => ({
        status: 200,
        body: { templateId: 'my-python', released: 1 },
      }),
    });
    expect(await w.run(['templates', 'deactivate', 'my-python', '--stop-now'])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({ stopNow: true });
    expect(w.out()).toBe('my-python: released 1 lease, stopped now (no idle grace)\n');
    const calls = w.cp.calls.length;
    for (const argv of [
      ['templates', 'activate', 'my-python', '--stop-now'],
      ['hosts', '--stop-now'],
    ]) {
      expect(await w.run(argv), argv.join(' ')).toBe(2);
    }
    expect(w.cp.calls).toHaveLength(calls);
  });

  it('templates deactivate --all sends all: true', async () => {
    const w = world({
      'POST /v1/templates/my-python/deactivate': () => ({
        status: 200,
        body: { templateId: 'my-python', released: 3 },
      }),
    });
    expect(await w.run(['templates', 'deactivate', 'my-python', '--all'])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({ all: true });
    expect(w.out()).toBe("my-python: released 3 leases (everyone's)\n");
    expect(await w.run(['templates', 'deactivate', 'my-python', '--all', '--stop-now'])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({ all: true, stopNow: true });
    expect(w.out()).toBe(
      "my-python: released 3 leases (everyone's), stopped now (no idle grace)\n",
    );
  });

  it('fails a refused activation at once, naming the refusal', async () => {
    const w = world({
      'POST /v1/templates/my-python/activate': () => ({
        status: 409,
        body: {
          error: 'template_unavailable',
          message: "no host holds this build's snapshot",
          readiness: 'unavailable',
        },
      }),
    });
    expect(await w.run(['templates', 'activate', 'my-python', '--wait'])).toBe(1);
    expect(w.err()).toContain("no host holds this build's snapshot");
    expect(w.cp.calls.filter((c) => c.path.includes('/activate'))).toHaveLength(1);
  });

  it('refuses a bad --lease, --wait or --timeout where they do not apply, and a missing ID', async () => {
    const w = world({});
    for (const argv of [
      ['templates', 'activate', 'my-python', '--lease', '30'],
      ['templates', 'activate', 'my-python', '--lease', '1h'],
      ['templates', 'show', 'my-python', '--wait'],
      ['templates', 'activate', 'my-python', '--timeout', '60'],
      ['templates', 'deactivate', 'my-python', '--build', BUILD_ID],
      ['templates', 'activate'],
      ['templates', 'deactivate', 'a', 'b'],
      ['create', '--lease', '600'],
    ]) {
      expect(await w.run(argv), argv.join(' ')).toBe(2);
    }
    expect(w.cp.calls).toHaveLength(0);
  });

  /** cmdActivate on a scripted control plane, with a fake clock: what it slept and said. */
  function waiting(routes: Record<string, Handler>) {
    const s = setup();
    const cp = fakeCp(routes);
    const { rt, api } = openSbxRuntime(URL_, s.env, { home: s.home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    return { ...s, cp, slept, c: { rt, api, url: URL_, io: s.io, json: false } };
  }

  it('--wait: retries no_active_slot after its Retry-After, then reads the build until active, saying why it waits', async () => {
    let tries = 0;
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        ++tries < 2
          ? {
              status: 409,
              body: { error: 'no_active_slot', message: 'full', readiness: 'unavailable' },
              headers: { 'retry-after': '20' },
            }
          : { status: 200, body: LEASE },
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body: build({ readiness: ++reads < 3 ? 'activating' : 'active' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([20_000, 5000, 5000]);
    const errs = w.io.errs.join('');
    expect(errs).toContain('my-python: waiting: no active slot');
    // Said once, however many reads say the same.
    expect(errs.match(/waiting: activating: its host is starting its worker/g)).toHaveLength(1);
    expect(w.io.outs.join('')).toContain(`my-python ${BUILD_ID} active, leased until`);
  });

  it('--wait: says when it waits for memory, from the refusal and from the build', async () => {
    let tries = 0;
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        ++tries < 2
          ? {
              status: 409,
              body: {
                error: 'no_active_slot',
                message: 'no memory',
                readiness: 'unavailable',
                reason: 'memory',
              },
              headers: { 'retry-after': '20' },
            }
          : { status: 200, body: LEASE },
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body:
          ++reads < 2
            ? build({ readiness: 'unavailable', readinessReason: 'memory' })
            : build({ readiness: 'active' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    const errs = w.io.errs.join('');
    expect(errs).toContain(
      'my-python: waiting: no host holding it has the memory for its worker now',
    );
    expect(errs).toContain(
      'my-python: waiting: unavailable: no host holding it has the memory for its worker now',
    );
    expect(errs).not.toContain('no active slot');
  });

  it("--wait: waits out a build its host hasn't listed yet, saying so, then activates", async () => {
    let tries = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        ++tries < 2
          ? {
              status: 409,
              body: {
                error: 'no_active_slot',
                message: "its host has not listed this build's snapshot yet",
                readiness: 'unavailable',
                reason: 'not_held',
              },
              headers: { 'retry-after': '15' },
            }
          : { status: 200, body: LEASE },
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body: build({ readiness: 'active' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept[0]).toBe(15_000);
    expect(w.io.errs.join('')).toContain(
      'my-python: waiting: its host has not listed the new build yet (at its next inventory)',
    );
  });

  it('--wait: stops with exit 1 on not_installed, start_failed and memfile_mismatch, saying why', async () => {
    const said = {
      memfile_mismatch:
        "cannot become active: unavailable: every host holding it reports its memory file missing or not the guest's size (rebuild it)",
      not_installed:
        'cannot become active: unavailable: its worker is not installed on its host (an operator installs it)',
      start_failed:
        'cannot become active: unavailable: its worker failed to start on its host (an operator must look at the host)',
    };
    for (const [reason, text] of Object.entries(said)) {
      const path = `/v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`;
      const w = waiting({
        'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
        [`GET ${path}`]: () => ({
          status: 200,
          body: build({ readiness: 'unavailable', readinessReason: reason }),
        }),
      });
      expect(await cmdActivate(w.c, 'my-python', { wait: true }), reason).toBe(SBX_EXIT.failed);
      expect(w.io.errs.join(''), reason).toContain(`sbx: my-python ${BUILD_ID} ${text}`);
      expect(
        w.cp.calls.filter((x) => x.path === path),
        reason,
      ).toHaveLength(1);
      expect(w.slept, reason).toEqual([]);
    }
  });

  it('--wait: keeps waiting on install_failed, saying so', async () => {
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body:
          ++reads < 2
            ? build({ readiness: 'unavailable', readinessReason: 'install_failed' })
            : build({ readiness: 'active' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.io.errs.join('')).toContain(
      'my-python: waiting: unavailable: installing its worker failed; the host tries again every 5 minutes',
    );
    expect(w.io.outs.join('')).toContain(`my-python ${BUILD_ID} active, leased until`);
  });

  it('preempted reads as its sentence; a waiting system-wide build says waiting for room', async () => {
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body:
          ++reads === 1
            ? build({ readiness: 'unavailable', readinessReason: 'preempted' })
            : reads === 2
              ? build({ readiness: 'activating', queued: true })
              : build({ readiness: 'active' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    const errs = w.io.errs.join('');
    expect(errs).toContain(
      'my-python: waiting: unavailable: stopped to make room for a system-wide template; it starts again when there is room',
    );
    expect(errs).toContain(
      'my-python: waiting: activating: waiting for room (an idle personal template is being stopped)',
    );
    expect(errs).not.toContain('queued at ?');
    expect(w.io.outs.join('')).toContain(`my-python ${BUILD_ID} active, leased until`);
  });

  it('sizes --wait from the start line: (ceil(position / concurrency) + 1) start times plus a quarter, 1800 s to 4 h', () => {
    const host = (concurrency: number, seconds: number | null) =>
      ({ id: 'host-1', start: { concurrency, seconds, starting: 4, queued: 16 } }) as SbxHost;
    // Position 20 behind 4 at a time, 300 s a start: (5 + 1) x 300 x 1.25.
    expect(sizedActivateTimeoutS({ queued: true, queuePosition: 20 }, host(4, 300))).toBe(2250);
    expect(sizedActivateTimeoutS({ queued: true, queuePosition: 2 }, host(4, 300))).toBe(1800);
    expect(sizedActivateTimeoutS({ queued: true, queuePosition: 20 }, host(4, null))).toBe(1800);
    expect(sizedActivateTimeoutS({ queued: false }, host(4, 300))).toBe(1800);
    expect(sizedActivateTimeoutS(undefined, undefined)).toBe(1800);
    // A host reporting an outlier start time (hours) is capped at 4 h.
    expect(sizedActivateTimeoutS({ queued: true, queuePosition: 20 }, host(4, 7200))).toBe(14_400);
  });

  it("--wait with no --timeout: sized from the host's start line, saying so; --timeout wins", async () => {
    const hosts = {
      templates: [],
      hosts: [
        {
          id: 'host-1',
          active: { limit: 20, used: 20 },
          idleLimitSeconds: 3600,
          disk: { freeGb: 400, floorGb: 60 },
          start: { concurrency: 4, seconds: 300, starting: 4, queued: 16 },
        },
      ],
    };
    const routes = {
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
      'GET /v1/templates': () => ({ status: 200, body: hosts }),
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body: build({ readiness: 'activating', queued: true, queuePosition: 20 }),
      }),
    };
    let w = waiting(routes);
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.timedOut);
    let errs = w.io.errs.join('');
    expect(errs).toContain('my-python: queued at 20; waiting up to 2250 s');
    expect(errs).toContain("waiting: activating: queued at 20 in its host's start line");
    expect(errs).toContain('timed out after 2250 s');
    expect(w.slept.reduce((a, b) => a + b, 0)).toBe(2_250_000);
    w = waiting(routes);
    expect(await cmdActivate(w.c, 'my-python', { wait: true, timeoutS: 60 })).toBe(
      SBX_EXIT.timedOut,
    );
    errs = w.io.errs.join('');
    expect(errs).not.toContain('waiting up to');
    expect(errs).toContain('timed out after 60 s');
    expect(w.cp.calls.some((c) => c.method === 'GET' && c.path === '/v1/templates')).toBe(false);
  });

  /** An activation refused 503 host_unavailable (host failover §6.4, §6.5). */
  const hostUnavailable = (extra: Record<string, unknown>, retryAfter: string) => ({
    status: 503,
    body: {
      error: 'host_unavailable',
      message: "template 'my-python' build b1's host is unavailable: retry after the wait",
      readiness: 'unavailable',
      reason: 'host_unavailable',
      ...extra,
    },
    headers: { 'retry-after': retryAfter },
  });
  const BUILD_PATH = `GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`;

  it('--wait: waits out a 503 host_unavailable after each Retry-After, saying why, then reads the build', async () => {
    let tries = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        ++tries === 1
          ? hostUnavailable({ draining: true, until: 600 }, '5')
          : tries === 2
            ? hostUnavailable({ until: 900 }, '7')
            : { status: 200, body: LEASE },
      [BUILD_PATH]: () => ({ status: 200, body: build({ readiness: 'active' }) }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([5_000, 7_000]);
    expect(w.io.errs).toEqual([
      'my-python: waiting: its host is being drained for maintenance; it moves to another host by 1970-01-01T00:10:00Z',
      'my-python: waiting: its host is unavailable; another host is due to take it over at 1970-01-01T00:15:00Z',
    ]);
    expect(w.io.outs.join('')).toContain(`my-python ${BUILD_ID} active, leased until`);
  });

  it("--wait: a migrating worker's 503 is waited on, naming the template, never as its host's (plan 5 D8)", async () => {
    let tries = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        ++tries === 1
          ? hostUnavailable({ migrating: true, until: 600 }, '5')
          : { status: 200, body: LEASE },
      [BUILD_PATH]: () => ({ status: 200, body: build({ readiness: 'active' }) }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([5_000]);
    expect(w.io.errs).toEqual([
      "my-python: waiting: template my-python's worker is being migrated (or moved back), or a migration is moving sandboxes onto it; it serves again by 1970-01-01T00:10:00Z",
    ]);
  });

  it("without --wait, a migrating worker's 503 fails at once naming the template", async () => {
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        hostUnavailable({ migrating: true, until: 600 }, '5'),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: false })).toBe(SBX_EXIT.failed);
    expect(w.io.errs.join('')).toContain(
      "template my-python's worker is being migrated (or moved back), or a migration is moving sandboxes onto it; it serves again by 1970-01-01T00:10:00Z; run it again with --wait to wait for it",
    );
  });

  it('--wait: exits 5 when host_unavailable outlasts --timeout', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        hostUnavailable({ stuck: 'no_failover_target' }, '30'),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true, timeoutS: 40 })).toBe(
      SBX_EXIT.timedOut,
    );
    expect(w.slept).toEqual([30_000, 10_000]);
    expect(w.io.errs.join('')).toContain('timed out after 40 s');
    // Said once, however many answers say the same.
    expect(w.io.errs.filter((e) => e.includes('no other host holds a verified copy'))).toHaveLength(
      1,
    );
  });

  it('without --wait, host_unavailable fails at once, in words', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        hostUnavailable({ draining: true, until: 600 }, '5'),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: false })).toBe(SBX_EXIT.failed);
    expect(w.slept).toEqual([]);
    expect(w.cp.calls).toHaveLength(1);
    // It names the template, and says how to wait for it (N1).
    expect(w.io.errs.join('')).toContain(
      "template my-python's host is being drained for maintenance; it moves to another host by 1970-01-01T00:10:00Z; run it again with --wait to wait for it",
    );
    expect(w.io.errs.join('')).not.toContain('retry after the wait');
  });

  it('--wait: a sleep that moves no clock still spends the timeout on host_unavailable (as create and mint)', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/activate': () =>
        hostUnavailable({ stuck: 'no_failover_target' }, '30'),
    });
    w.c.rt.sleep = async (ms: number) => void w.slept.push(ms);
    w.c.rt.now = () => 0;
    expect(await cmdActivate(w.c, 'my-python', { wait: true, timeoutS: 40 })).toBe(
      SBX_EXIT.timedOut,
    );
    expect(w.slept).toEqual([30_000, 10_000]);
  });

  it('--wait: a build read host_unavailable is polled, never stopped, saying each takeover once', async () => {
    const lost = (over: Partial<SbxBuild>) =>
      build({ readiness: 'unavailable', readinessReason: 'host_unavailable', ...over });
    const reads = [
      lost({ takeoverAt: 600, takeoverDraining: true }),
      lost({ takeoverAt: 600, takeoverDraining: true }),
      lost({ takeoverAt: 600, takeoverDraining: true, takeoverStuck: 'drain_overdue' }),
      lost({ takeoverStuck: 'incomplete' }),
      // An older control plane: no takeover fields.
      lost({}),
    ];
    let n = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
      [BUILD_PATH]: () => ({ status: 200, body: reads[n++] ?? build({ readiness: 'active' }) }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(n).toBe(6);
    expect(w.io.errs).toEqual([
      'my-python: waiting: unavailable: its host is being drained for maintenance; it moves to another host by 1970-01-01T00:10:00Z',
      'my-python: waiting: unavailable: its host is being drained for maintenance; its move, due at 1970-01-01T00:10:00Z, is overdue',
      "my-python: waiting: unavailable: its host is unavailable, and no other host can take it over yet: a host's fence report is incomplete",
      `my-python: waiting: ${UNAVAILABLE.host_unavailable}`,
    ]);
    expect(w.io.outs.join('')).toContain(`my-python ${BUILD_ID} active, leased until`);
  });

  it('--wait: a build read holders_draining is polled, never stopped, saying why (API 1.67.0)', async () => {
    let n = 0;
    const w = waiting({
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
      [BUILD_PATH]: () => ({
        status: 200,
        body:
          n++ < 2
            ? build({ readiness: 'unavailable', readinessReason: 'holders_draining' })
            : build({ readiness: 'active' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.io.errs).toContain(
      'my-python: waiting: unavailable: every host holding it is draining for maintenance; it starts once an operator undrains one',
    );
  });

  it('--wait: exits 5 when the build is not active within --timeout', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/activate': () => ({ status: 200, body: LEASE }),
      [`GET /v1/templates/my-python/builds/${encodeURIComponent(BUILD_ID)}`]: () => ({
        status: 200,
        body: build({ readiness: 'activating' }),
      }),
    });
    expect(await cmdActivate(w.c, 'my-python', { wait: true, timeoutS: 12 })).toBe(
      SBX_EXIT.timedOut,
    );
    expect(w.slept).toEqual([5000, 5000, 2000]);
    expect(w.io.errs.join('')).toContain('timed out after 12 s');
  });
});

describe('sbx templates retire (§5.1)', () => {
  const HANDLE = 'b-0123456789abcdef0123456789';
  const RECORD = `sha256:${'d'.repeat(64)}`;
  const retiredBuild = (record: string | null = RECORD) => ({
    build: HANDLE,
    buildId: BUILD_ID,
    readiness: 'retired',
    record,
  });
  const BUILD_PATH = `GET /v1/templates/my-python/builds/${HANDLE}`;

  it('retires a template with a reason, and prints each build; one already retired says so', async () => {
    const w = world({
      'POST /v1/templates/my-python/retire': () => ({
        status: 200,
        body: {
          templateId: 'my-python',
          subject: 'github:1',
          status: 'retired',
          builds: [retiredBuild(), { ...retiredBuild(null), build: 'b-old' }],
        },
      }),
    });
    expect(await w.run(['templates', 'retire', 'my-python', '--reason', 'superseded'])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({ reason: 'superseded' });
    expect(w.out()).toBe(
      `retired my-python ${HANDLE}\nretired my-python b-old (already retired)\n`,
    );
    expect(await w.run(['templates', 'retire', 'my-python', '--json'])).toBe(0);
    expect(w.cp.calls.at(-1)!.body).toEqual({});
    expect(JSON.parse(w.out())).toMatchObject({ templateId: 'my-python', status: 'retired' });
  });

  it('retires one build with --build, by DELETE', async () => {
    const w = world({
      [`DELETE /v1/templates/my-python/builds/${HANDLE}`]: () => ({
        status: 200,
        body: {
          templateId: 'my-python',
          subject: 'github:1',
          status: 'retired',
          ...retiredBuild(),
        },
      }),
    });
    expect(await w.run(['templates', 'retire', 'my-python', '--build', HANDLE])).toBe(0);
    expect(w.cp.calls.at(-1)!.method).toBe('DELETE');
    expect(w.out()).toBe(`retired my-python ${HANDLE}\n`);
  });

  it('fails a refused retire, naming the refusal', async () => {
    const w = world({
      'POST /v1/templates/my-python/retire': () => ({
        status: 409,
        body: { error: 'build_in_use', message: `build ${HANDLE} still serves a live sandbox` },
      }),
    });
    expect(await w.run(['templates', 'retire', 'my-python', '--wait'])).toBe(1);
    expect(w.err()).toContain('still serves a live sandbox');
    expect(w.cp.calls).toHaveLength(1);
  });

  it('says in words that a retired template is never served again', async () => {
    const w = world({
      'POST /v1/sandboxes': () => ({
        status: 410,
        body: { error: 'template_retired', message: "template 'my-python' is retired" },
      }),
    });
    expect(await w.run(['create', '--template', 'my-python'])).toBe(1);
    expect(w.err()).toContain("template 'my-python' is retired");
    expect(w.err()).toContain('never served again');
  });

  it("a template retired after its worker's migration: the control plane's own advice, said once (plan 5 Task 12 N1)", async () => {
    const w = world({
      'POST /v1/sandboxes': () => ({
        status: 410,
        body: {
          error: 'template_retired',
          message:
            "template 'default-w2' is retired: its worker was migrated to template 'default'; create with 'default'",
        },
      }),
    });
    expect(await w.run(['create', '--template', 'default-w2'])).toBe(1);
    expect(w.err()).toBe(
      "sbx: template 'default-w2' is retired: its worker was migrated to template 'default'; create with 'default'",
    );
  });

  it('refuses --reason with --build or elsewhere, and --timeout without --wait', async () => {
    const w = world({});
    for (const argv of [
      ['templates', 'retire', 'my-python', '--build', HANDLE, '--reason', 'x'],
      ['templates', 'show', 'my-python', '--reason', 'x'],
      ['templates', 'retire', 'my-python', '--timeout', '60'],
      ['templates', 'retire', 'my-python', '--lease', '600'],
      ['templates', 'retire'],
    ]) {
      expect(await w.run(argv), argv.join(' ')).toBe(2);
    }
    expect(w.cp.calls).toHaveLength(0);
  });

  /** cmdRetire on a scripted control plane, with a fake clock: what it slept and said. */
  function waiting(routes: Record<string, Handler>) {
    const s = setup();
    const cp = fakeCp(routes);
    const { rt, api } = openSbxRuntime(URL_, s.env, { home: s.home, fetchImpl: cp.fetchImpl });
    const slept: number[] = [];
    let t = 0;
    rt.sleep = async (ms: number) => {
      slept.push(ms);
      t += ms;
    };
    rt.now = () => t;
    return { ...s, cp, slept, c: { rt, api, url: URL_, io: s.io, json: false } };
  }
  const retireRoute = () => ({
    status: 200,
    body: {
      templateId: 'my-python',
      subject: 'github:1',
      status: 'retired',
      builds: [retiredBuild()],
    },
  });

  const RUNNING = { running: 3, inUse: 1 };
  const retiredRead = (capacity: unknown, heldBy: unknown = ['host-1']) =>
    build({ status: 'retired', readiness: 'retired', capacity, heldBy });

  it('--wait: reads the build until its worker stops and its host removes it, saying each step once', async () => {
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      // Two reads running, two stopped but still held, then removed from every host.
      [BUILD_PATH]: () => {
        ++reads;
        return {
          status: 200,
          body: retiredRead(reads < 3 ? RUNNING : null, reads < 5 ? ['host-1'] : []),
        };
      },
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([5000, 5000, 5000, 5000]);
    const errs = w.io.errs.join('');
    // Said once, however many reads say the same.
    expect(errs.match(/retired, its worker still runs \(1 in use\)/g)).toHaveLength(1);
    expect(errs.match(/retired, its worker stopped; still held by host-1/g)).toHaveLength(1);
    expect(errs).toContain(
      `my-python ${HANDLE}: retired, its worker stopped and removed from every host`,
    );
  });

  it("--wait: keeps waiting while its worker's state cannot be read (running null)", async () => {
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => ({
        status: 200,
        body: ++reads < 3 ? retiredRead({ running: null, inUse: null }) : retiredRead(null, []),
      }),
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([5000, 5000]);
    const errs = w.io.errs.join('');
    expect(errs.match(/its worker's state cannot be read; still waiting/g)).toHaveLength(1);
    expect(errs).toContain('retired, its worker stopped and removed from every host');
  });

  it('--wait: done at once without host agents (heldBy null)', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => ({ status: 200, body: retiredRead(RUNNING, null) }),
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([]);
    expect(w.io.errs.join('')).toContain(
      `my-python ${HANDLE}: retired; no host agent holds it, so its worker is not host-managed`,
    );
    expect(w.io.errs.join('')).not.toContain('removed from every host');
  });

  it('--wait: done at once when no host holds the build (heldBy empty, worker attached)', async () => {
    // Host agents exist, but none holds this build (an imported template's operator-run worker):
    // none will stop its worker, so waiting could only time out.
    for (const capacity of [RUNNING, { running: null, inUse: null }]) {
      const w = waiting({
        'POST /v1/templates/my-python/retire': retireRoute,
        [BUILD_PATH]: () => ({ status: 200, body: retiredRead(capacity, []) }),
      });
      expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
      expect(w.slept).toEqual([]);
      const errs = w.io.errs.join('');
      expect(errs).toContain('no host agent holds it, so its worker is not host-managed');
      expect(errs).not.toContain('its worker still runs');
    }
  });

  it('--wait: done at once when heldBy is empty from the start and its worker stopped', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => ({ status: 200, body: retiredRead(null, []) }),
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([]);
    const errs = w.io.errs.join('');
    expect(errs).toContain(`my-python ${HANDLE}: retired, its worker stopped`);
    expect(errs).not.toContain('removed from every host');
  });

  it('--wait: a build its host held waits for its stop too once heldBy empties', async () => {
    // Held at first, then no host holds it while its worker still runs: not done until it stops,
    // and never taken for a build no host agent manages.
    let reads = 0;
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => {
        ++reads;
        return {
          status: 200,
          body: retiredRead(reads < 3 ? RUNNING : null, reads < 2 ? ['host-1'] : []),
        };
      },
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([5000, 5000]);
    const errs = w.io.errs.join('');
    expect(errs).not.toContain('not host-managed');
    expect(errs).toContain(
      `my-python ${HANDLE}: retired, its worker stopped and removed from every host`,
    );
  });

  it('--wait: done at once for a shared build, its worker kept for a build neither retired nor rejected', async () => {
    // Two builds of one template from one image share a worker id; the other is still wanted.
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => ({ status: 200, body: { ...retiredRead(null), shared: true } }),
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true })).toBe(SBX_EXIT.ok);
    expect(w.slept).toEqual([]);
    const errs = w.io.errs.join('');
    expect(errs).toContain(
      `my-python ${HANDLE}: retired; its worker also serves a build neither retired nor rejected`,
    );
    expect(errs).not.toContain('its worker stopped');
  });

  it('--wait: exits 5 when its worker still runs at --timeout', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => ({ status: 200, body: retiredRead(RUNNING) }),
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true, timeoutS: 12 })).toBe(SBX_EXIT.timedOut);
    expect(w.slept).toEqual([5000, 5000, 2000]);
    expect(w.io.errs.join('')).toContain(
      `timed out after 12 s waiting for my-python ${HANDLE} to stop its worker and be removed from every host`,
    );
  });

  it('--wait: exits 5 when a host still holds it at --timeout, its worker stopped', async () => {
    const w = waiting({
      'POST /v1/templates/my-python/retire': retireRoute,
      [BUILD_PATH]: () => ({ status: 200, body: retiredRead(null, ['host-1', 'host-2']) }),
    });
    expect(await cmdRetire(w.c, 'my-python', { wait: true, timeoutS: 6 })).toBe(SBX_EXIT.timedOut);
    expect(w.slept).toEqual([5000, 1000]);
    const errs = w.io.errs.join('');
    expect(errs.match(/retired, its worker stopped; still held by host-1, host-2/g)).toHaveLength(
      1,
    );
    expect(errs).toContain('to stop its worker and be removed from every host');
  });
});

describe('sbx hosts (§6.2)', () => {
  const HOST = {
    id: 'host-1',
    active: { limit: 8, used: 3 },
    idleLimitSeconds: 3600,
    disk: { freeGb: 400, floorGb: 60 },
  };
  const MEMORY = {
    totalMib: 65536,
    availableMib: 40000,
    floorMib: 6553,
    usedMib: 12672,
    headroomMib: 33447,
    pressureFull10: 0.1,
    pressureLimit: 10,
    brake: null,
    runningWorkers: 3,
    memfileMismatch: [],
    reportedAt: 1_800_000_000,
  };

  it('prints each host: active slots, memory headroom and floor (with a brake), disk', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [],
          hosts: [
            { ...HOST, memory: MEMORY },
            {
              ...HOST,
              id: 'host-2',
              memory: { ...MEMORY, headroomMib: 0, brake: 'stale', memfileMismatch: [BUILD_ID] },
            },
            { ...HOST, id: 'host-3' },
          ],
        },
      }),
    });
    expect(await w.run(['hosts'])).toBe(0);
    expect(w.out()).toBe(
      'host-1           active 3 of 8; memory 33447 MiB headroom of 65536 (floor 6553); disk 400 GB free (floor 60)\n' +
        'host-2           active 3 of 8; memory 0 MiB headroom of 65536 (floor 6553), brake: stale, 1 memory file mismatch; disk 400 GB free (floor 60)\n' +
        'host-3           active 3 of 8; disk 400 GB free (floor 60)\n',
    );
    expect(await w.run(['hosts', '--json'])).toBe(0);
    expect(JSON.parse(w.out())[0]).toEqual({ ...HOST, memory: MEMORY });
  });

  it('prints the start line and the idle grace, from an agent that reports them', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [],
          hosts: [
            {
              ...HOST,
              start: { concurrency: 4, seconds: 40.4, starting: 4, queued: 2 },
              idleGraceSeconds: 600,
              graced: 1,
            },
            {
              ...HOST,
              id: 'host-2',
              start: { concurrency: 2, seconds: null, starting: null, queued: null },
            },
          ],
        },
      }),
    });
    expect(await w.run(['hosts'])).toBe(0);
    expect(w.out()).toBe(
      'host-1           active 3 of 8; start 4 starting, 2 queued (at most 4 at once, 40 s each); grace 600 s (1 graced); disk 400 GB free (floor 60)\n' +
        'host-2           active 3 of 8; start ? starting, ? queued (at most 2 at once); disk 400 GB free (floor 60)\n',
    );
  });

  it('prints the moca version an agent reports (#1344), first, beside the host facts', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [],
          hosts: [
            { ...HOST, version: 'dc5a8323' },
            { ...HOST, id: 'host-2' },
          ],
        },
      }),
    });
    expect(await w.run(['hosts'])).toBe(0);
    const lines = w.out().split('\n');
    expect(lines[0].startsWith('host-1           moca dc5a8323; ')).toBe(true);
    // an older agent reports none: no moca column, the facts as before
    expect(lines[1].startsWith('host-2           active ')).toBe(true);
    expect(lines[1]).not.toContain('moca');
  });

  it('marks a host whose limits an admin narrowed (#1210)', async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [],
          hosts: [
            { ...HOST, active: { limit: 1, used: 1 }, narrowed: true },
            { ...HOST, id: 'host-2' },
          ],
        },
      }),
    });
    expect(await w.run(['hosts'])).toBe(0);
    expect(w.out()).toBe(
      'host-1           active 1 of 1 (narrowed by an admin); disk 400 GB free (floor 60)\n' +
        'host-2           active 3 of 8; disk 400 GB free (floor 60)\n',
    );
  });

  it('says when no host has reported, and refuses an argument', async () => {
    const w = world({
      'GET /v1/templates': () => ({ status: 200, body: { templates: [], hosts: [] } }),
    });
    expect(await w.run(['hosts'])).toBe(0);
    expect(w.out()).toBe('no host has reported yet\n');
    const calls = w.cp.calls.length;
    expect(await w.run(['hosts', 'host-1'])).toBe(2);
    expect(w.cp.calls).toHaveLength(calls);
  });
});

// The authoring commands: create, build, follow, cancel, quota, policy, and --dry-run.
const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE = `team/moca-microvm@${DIGEST}`;
const SPEC = {
  schema: 'moca-sbx-template-spec/1',
  id: 'my-python',
  image: IMAGE,
  guest_ram_mb: 4096,
  vcpus: 2,
  egress: false,
  seed: '',
  tools: ['bash', 'git', 'python3'],
  probe: { cmd: 'python3 -V', timeout_s: 60, expect_rc: 0, expect: ['^Python 3'] },
  description: 'Python 3.12',
};
const HANDLE = 'b-0123456789abcdef0123456789';
const BUILD_PATH = `/v1/templates/my-python/builds/${HANDLE}`;
const QUEUED = { templateId: 'my-python', buildId: null, build: BUILD_PATH, status: 'queued' };
const handled = (over: Record<string, unknown> = {}) =>
  build({ handle: HANDLE, reason: null, ...over });

/** Files in a temp directory: a spec, a gate record, anything a create reads. */
function files(o: Record<string, unknown>): Record<string, string> & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sbx-tpl-'));
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(o)) {
    out[name] = join(dir, name);
    writeFileSync(out[name], typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  }
  return { dir, ...out };
}

describe('errors keep the rule and the quota', () => {
  it('reads rule and quota from the body, and prints them', async () => {
    const res = (status: number, body: object) => new Response(JSON.stringify(body), { status });
    const p = await errorFromResponse(
      'control-plane',
      res(422, {
        error: 'policy_refused',
        message: "spec.id must be the create's id",
        rule: 'M7.spec_id',
      }),
    );
    expect(p).toMatchObject({ code: 'policy_refused', rule: 'M7.spec_id' });
    expect(refusalText(p)).toBe(
      "refused by policy rule M7.spec_id: spec.id must be the create's id",
    );
    const q = await errorFromResponse(
      'control-plane',
      res(429, {
        error: 'quota_exceeded',
        message: 'at most 10 builds queued per subject',
        quota: 'buildsQueued',
      }),
    );
    expect(refusalText(q)).toBe(
      'over your buildsQueued quota: at most 10 builds queued per subject',
    );
    const m = await errorFromResponse(
      'control-plane',
      res(429, {
        error: 'quota_exceeded',
        message:
          'your memory allowance (512 MiB) is full: this build takes 384 MiB, and your active templates hold 768 MiB',
        quota: 'memory',
        costMib: 384,
        limitMib: 512,
        heldBy: [
          { template: 'u2-py', buildId: 'sha256:aa', costMib: 384 },
          { template: 'u2-two', buildId: 'sha256:bb', costMib: 384 },
          { template: 7, costMib: 1 },
        ],
      }),
    );
    expect(m.heldBy).toEqual([
      { template: 'u2-py', costMib: 384 },
      { template: 'u2-two', costMib: 384 },
    ]);
    expect(m.costMib).toBe(384);
    expect(m.limitMib).toBe(512);
    expect(refusalText(m)).toBe(
      'your memory allowance (512 MiB) is full: this build takes 384 MiB, and your active ' +
        'templates hold 768 MiB (u2-py 384 MiB, u2-two 384 MiB)',
    );
    // A build over the whole allowance: the held builds cannot make room for it, so they are not
    // named beside the message, which already says only a bigger allowance helps.
    const w = await errorFromResponse(
      'control-plane',
      res(429, {
        error: 'quota_exceeded',
        message: 'this build takes 4224 MiB, more than your whole memory allowance (2048 MiB)',
        quota: 'memory',
        costMib: 4224,
        limitMib: 2048,
        heldBy: [{ template: 'u1', buildId: 'sha256:cc', costMib: 384 }],
      }),
    );
    expect(refusalText(w)).toBe(
      'this build takes 4224 MiB, more than your whole memory allowance (2048 MiB)',
    );
    // An admin acting for another owner: the owner's sentence, with no "over your" prefix.
    const o = await errorFromResponse(
      'control-plane',
      res(429, {
        error: 'quota_exceeded',
        message:
          "the owner's memory allowance is full (github:2: this build takes 384 MiB, and their active templates hold 800 of 512 MiB)",
        quota: 'memory',
        heldBy: [],
      }),
    );
    expect(refusalText(o)).toBe(
      "the owner's memory allowance is full (github:2: this build takes 384 MiB, and their active templates hold 800 of 512 MiB)",
    );
    const n = await errorFromResponse(
      'control-plane',
      res(404, { error: 'template_not_found', message: 'no such template', rule: 7 }),
    );
    expect(n.rule).toBeUndefined();
    expect(refusalText(n)).toBe('no such template');
    expect(new ApiError('control-plane', 0, 'network_error', 'x', 5).rule).toBeUndefined();
  });

  it('prints a policy refusal with its rule, exit 1', async () => {
    const f = files({ 'spec.json': SPEC });
    const w = world({
      'POST /v1/templates': () => ({
        status: 422,
        body: { error: 'policy_refused', message: 'needs a gate record (X10)', rule: 'X10' },
      }),
    });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!])).toBe(1);
    expect(w.err()).toContain('sbx: refused by policy rule X10: needs a gate record (X10)');
  });
});

describe('sbx settings (§6.2.1)', () => {
  const view = {
    schema: 'moca-my-settings/1',
    subject: 'github:1',
    policy: { digest: 'sha256:abc', record: 'r-1' },
    settings: [
      {
        key: 'quota.templates',
        scope: 'user',
        value: { limit: 5, used: 2 },
        source: 'policy:quotaBySubject',
        writeRole: 'admin',
        writer: 'mocactl sbx templates quota github:1 --templates N (an admin)',
      },
      {
        key: 'quota.memoryMib',
        scope: 'user',
        value: { limitMib: 4096, usedMib: 1152, source: 'subject', charged: [] },
        source: 'policy:quotaBySubject',
        writeRole: 'admin',
        writer: 'mocactl sbx templates quota github:1 --memory-mib N (an admin)',
      },
      {
        key: 'policy.maintenance',
        scope: 'policy',
        value: false,
        source: 'policy:maintenance',
        writeRole: 'admin',
        writer: 'set by your admin (PUT /v1/policy)',
      },
      {
        key: 'policy.defaultProfile',
        scope: 'policy',
        value: 'base',
        source: 'policy:defaultProfile',
        writeRole: 'admin',
        writer: 'set by your admin (PUT /v1/policy)',
      },
      {
        key: 'policy.allowedRepositories',
        scope: 'policy',
        value: { 'quay.io': ['team/*', 'library/python'] },
        source: 'policy:allowedRepositories',
        writeRole: 'admin',
        writer: 'set by your admin (PUT /v1/policy; adding one needs a settings admin)',
      },
      {
        key: 'policy.profiles.base',
        scope: 'policy',
        value: {
          default: true,
          requires: [],
          envelope: { maxGuestMb: 16384, maxVcpus: 8, maxWorkspaceMb: 16384 },
          exactSizeChecked: false,
          selfAttest: false,
          selfAttestEgress: false,
          requireOfflineGate: true,
        },
        source: 'policy:profiles',
        writeRole: 'admin',
        writer: 'set by your admin (PUT /v1/policy)',
      },
      {
        key: 'policy.profiles.team',
        scope: 'policy',
        value: {
          default: false,
          requires: ['X1', 'X15'],
          envelope: { maxGuestMb: 8192, maxVcpus: 4, maxWorkspaceMb: 8192 },
          exactSizeChecked: false,
          selfAttest: true,
          selfAttestEgress: true,
          requireOfflineGate: false,
        },
        source: 'policy:profiles',
        writeRole: 'admin',
        writer: 'set by your admin (PUT /v1/policy)',
      },
      {
        key: 'policy.profiles.benchmark',
        scope: 'policy',
        value: {
          default: false,
          requires: ['X1', 'X15'],
          envelope: {
            maxGuestMb: 4096,
            maxVcpus: 2,
            maxWorkspaceMb: 8192,
            exact: { guestMb: 4096, vcpus: 2 },
          },
          exactSizeChecked: true,
          selfAttest: false,
          selfAttestEgress: false,
          requireOfflineGate: true,
        },
        source: 'policy:profiles',
        writeRole: 'admin',
        writer: 'set by your admin (PUT /v1/policy)',
      },
      {
        key: 'sandbox.modesAllowed',
        scope: 'deployment',
        value: ['per-exec', 'lease'],
        source: 'env:SH_SANDBOX_MODES_ALLOWED',
        writeRole: 'operator',
        writer: 'set by your operator (deploy/sbx/setup.sh SBX_MODES_ALLOWED)',
      },
      {
        key: 'sandbox.idleCeilingS',
        scope: 'deployment',
        value: 1800,
        source: 'env:SH_SANDBOX_IDLE_CEILING_S',
        writeRole: 'operator',
        writer: 'set by your operator (deploy/sbx/setup.sh SBX_IDLE_CEILING_S)',
      },
      {
        key: 'sandbox.maxPerSubject',
        scope: 'deployment',
        value: { limit: 3, used: 1 },
        source: 'env:SH_SANDBOX_MAX_PER_SUBJECT',
        writeRole: 'operator',
        writer: 'set by your operator (deploy/sbx/setup.sh SBX_MAX_PER_SUBJECT)',
      },
      {
        key: 'egress.byHost',
        scope: 'deployment',
        value: { 'kvm-a': true, 'kvm-b': false },
        source: 'env:SH_EGRESS_HOSTS',
        writeRole: 'operator',
        writer: 'set by your operator (deploy/sbx/setup.sh SBX_EGRESS_HOSTS)',
      },
    ],
  };

  it('prints a table of each setting, its value, source and who changes it; --json as sent', async () => {
    const w = world({ 'GET /v1/me/settings': () => ({ status: 200, body: view }) });
    expect(await w.run(['settings'])).toBe(0);
    expect(w.out()).toBe(
      'github:1\n' +
        'SETTING                     VALUE                                                                                                                                                         SOURCE                          CHANGED BY\n' +
        'quota.templates             2 of 5                                                                                                                                                        policy:quotaBySubject           mocactl sbx templates quota github:1 --templates N (an admin)\n' +
        'quota.memoryMib             1152 of 4096 MiB                                                                                                                                              policy:quotaBySubject           mocactl sbx templates quota github:1 --memory-mib N (an admin)\n' +
        'policy.maintenance          off                                                                                                                                                           policy:maintenance              set by your admin (PUT /v1/policy)\n' +
        'policy.defaultProfile       base (used without --profile; requires no rule)                                                                                                               policy:defaultProfile           set by your admin (PUT /v1/policy)\n' +
        'policy.allowedRepositories  quay.io: team/*, library/python                                                                                                                               policy:allowedRepositories      set by your admin (PUT /v1/policy; adding one needs a settings admin)\n' +
        'policy.profiles.base        guest <= 16384 MiB, vcpus <= 8, workspace <= 16384 MiB; requires no rule (a gate record you send must have its floor checked offline); default                policy:profiles                 set by your admin (PUT /v1/policy)\n' +
        'policy.profiles.team        guest <= 8192 MiB, vcpus <= 4, workspace <= 8192 MiB; requires X1, X15; X15 fails: no exact size; own gate record ok (offline floor not required), egress ok  policy:profiles                 set by your admin (PUT /v1/policy)\n' +
        'policy.profiles.benchmark   guest = 4096 MiB, vcpus = 2, workspace <= 8192 MiB; requires X1, X15; admin-trusted gate record (offline floor required)                                      policy:profiles                 set by your admin (PUT /v1/policy)\n' +
        'sandbox.modesAllowed        per-exec, lease                                                                                                                                               env:SH_SANDBOX_MODES_ALLOWED    set by your operator (deploy/sbx/setup.sh SBX_MODES_ALLOWED)\n' +
        'sandbox.idleCeilingS        1800 s                                                                                                                                                        env:SH_SANDBOX_IDLE_CEILING_S   set by your operator (deploy/sbx/setup.sh SBX_IDLE_CEILING_S)\n' +
        'sandbox.maxPerSubject       1 of 3                                                                                                                                                        env:SH_SANDBOX_MAX_PER_SUBJECT  set by your operator (deploy/sbx/setup.sh SBX_MAX_PER_SUBJECT)\n' +
        'egress.byHost               kvm-a yes, kvm-b no                                                                                                                                           env:SH_EGRESS_HOSTS             set by your operator (deploy/sbx/setup.sh SBX_EGRESS_HOSTS)\n',
    );
    expect(w.cp.calls.map((k) => `${k.method} ${k.path}`)).toContain('GET /v1/me/settings');
    expect(await w.run(['settings', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(view);
  });

  it("says beside a profile's gate record, or one a create sends, whether its floor must be checked offline", async () => {
    const profile = (value: Record<string, unknown>) => ({
      ...view,
      settings: [
        {
          key: 'policy.profiles.p',
          scope: 'policy',
          value: {
            default: false,
            requires: ['X1'],
            envelope: { maxGuestMb: 4096, maxVcpus: 2, maxWorkspaceMb: 8192 },
            exactSizeChecked: false,
            selfAttest: true,
            selfAttestEgress: false,
            ...value,
          },
          source: 'policy:profiles',
          writeRole: 'admin',
          writer: 'set by your admin (PUT /v1/policy)',
        },
      ],
    });
    for (const [value, text] of [
      [{ requireOfflineGate: true }, 'own gate record ok (offline floor required)'],
      [{ requireOfflineGate: false }, 'own gate record ok (offline floor not required)'],
      // Absent, as from a control plane that does not send it: required, checkCreate's default.
      [{}, 'own gate record ok (offline floor required)'],
      [
        { selfAttest: false, requireOfflineGate: false },
        'admin-trusted gate record (offline floor not required)',
      ],
    ] as const) {
      const w = world({ 'GET /v1/me/settings': () => ({ status: 200, body: profile(value) }) });
      expect(await w.run(['settings'])).toBe(0);
      expect(w.out(), JSON.stringify(value)).toContain(`; requires X1; ${text}  `);
    }
    // A profile that requires no gate record still checks the floor of one a create sends
    // (checkCreate's X1.offline runs whenever a gate record is sent), unless it says not.
    for (const [value, text] of [
      [
        { requireOfflineGate: true },
        '; requires no rule (a gate record you send must have its floor checked offline)  ',
      ],
      [{}, '; requires no rule (a gate record you send must have its floor checked offline)  '],
      [
        { requires: ['X15'] },
        '; requires X15 (a gate record you send must have its floor checked offline); X15 fails: no exact size  ',
      ],
    ] as const) {
      const w = world({
        'GET /v1/me/settings': () => ({
          status: 200,
          body: profile({ requires: [], selfAttest: false, ...value }),
        }),
      });
      expect(await w.run(['settings'])).toBe(0);
      expect(w.out(), JSON.stringify(value)).toContain(text);
    }
    const n = world({
      'GET /v1/me/settings': () => ({
        status: 200,
        body: profile({ requires: [], selfAttest: false, requireOfflineGate: false }),
      }),
    });
    expect(await n.run(['settings'])).toBe(0);
    expect(n.out()).toContain('; requires no rule  ');
    expect(n.out()).not.toContain('offline');
  });

  it('says so when nothing applies, and shows a null value as none', async () => {
    const w = world({
      'GET /v1/me/settings': () => ({
        status: 200,
        body: { ...view, policy: null, settings: [] },
      }),
    });
    expect(await w.run(['settings'])).toBe(0);
    expect(w.out()).toBe('github:1\nno settings apply on this deployment\n');
    const n = world({
      'GET /v1/me/settings': () => ({
        status: 200,
        body: { ...view, settings: [{ ...view.settings[1]!, value: null, source: 'none' }] },
      }),
    });
    expect(await n.run(['settings'])).toBe(0);
    expect(n.out()).toContain('quota.memoryMib  none   none');
  });

  it('keeps a server value from forging an output line', async () => {
    const w = world({
      'GET /v1/me/settings': () => ({
        status: 200,
        body: { ...view, settings: [{ ...view.settings[2]!, writer: 'x\nforged line' }] },
      }),
    });
    expect(await w.run(['settings'])).toBe(0);
    expect(w.out().split('\n').filter(Boolean)).toHaveLength(3);
  });

  it('says the control plane is too old, naming the release, when the route 404s', async () => {
    // An older control plane's bare 404 for the unmounted route: not "no sandbox routes".
    const w = world({
      'GET /v1/me/settings': () => ({ status: 404, body: { error: 'not_found' } }),
    });
    expect(await w.run(['settings'])).toBe(1);
    expect(w.err()).toContain('this control plane is too old for `sbx settings`');
    expect(w.err()).toContain('v0.13.0');
    expect(w.err()).not.toContain('no sandbox routes');
  });

  it('takes no argument, and reports a refusal as any read does', async () => {
    const w = world({
      'GET /v1/me/settings': () => ({
        status: 403,
        body: { error: 'not_enrolled', message: 'github:1 is not enrolled' },
      }),
    });
    expect(await w.run(['settings', 'extra'])).toBe(2);
    expect(w.cp.calls).toEqual([]);
    expect(await w.run(['settings'])).toBe(1);
    expect(w.err()).toContain('not enrolled');
  });
});

describe('sbx quota, policy', () => {
  it('quota: limit and use, and --json', async () => {
    const q = {
      subject: 'github:1',
      templates: { limit: 100, used: 3 },
      buildsQueued: { limit: 10, used: 1 },
      active: { limit: 8, used: 0 },
      owned: { limit: 200, used: 4 },
      ownedSource: 'default',
      sandboxes: { limit: 3, used: 1 },
    };
    const w = world({ 'GET /v1/quota': () => ({ status: 200, body: q }) });
    expect(await w.run(['quota'])).toBe(0);
    expect(w.out()).toBe(
      'github:1\n' +
        'templates      3 of 100\n' +
        'buildsQueued   1 of 10\n' +
        'active         0 of 8\n' +
        'owned          4 of 200\n' +
        'sandboxes      1 of 3\n',
    );
    expect(await w.run(['quota', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(q);
  });

  it('sbx quota prints the memory line and its charges, none when null', async () => {
    const base = {
      subject: 'github:1',
      templates: { limit: 100, used: 3 },
      buildsQueued: { limit: 10, used: 1 },
      active: { limit: 8, used: 0 },
      sandboxes: { limit: 3, used: 1 },
    };
    const OTHER = `sha256:${'c'.repeat(64)}`;
    const q = {
      ...base,
      memory: {
        limitMib: 4096,
        usedMib: 2432,
        source: 'subject',
        charged: [
          { template: 'my-python', buildId: BUILD_ID, costMib: 1152 },
          { template: 'my-node', buildId: OTHER, costMib: 1280 },
        ],
      },
    };
    const w = world({ 'GET /v1/quota': () => ({ status: 200, body: q }) });
    expect(await w.run(['quota'])).toBe(0);
    expect(w.out()).toBe(
      'github:1\n' +
        'templates      3 of 100\n' +
        'buildsQueued   1 of 10\n' +
        'active         0 of 8\n' +
        'memory         2432 of 4096 MiB (subject)\n' +
        `  my-python ${'b'.repeat(12)} 1152 MiB\n` +
        `  my-node ${'c'.repeat(12)} 1280 MiB\n` +
        'sandboxes      1 of 3\n',
    );
    const w2 = world({ 'GET /v1/quota': () => ({ status: 200, body: { ...base, memory: null } }) });
    expect(await w2.run(['quota'])).toBe(0);
    expect(w2.out()).not.toContain('memory');
    expect(w2.out()).toContain('active         0 of 8\nsandboxes      1 of 3\n');
  });

  it('sbx quota names where the live-sandbox cap comes from, when the control plane says (#1208)', async () => {
    const q = {
      subject: 'github:1',
      templates: { limit: 100, used: 3 },
      buildsQueued: { limit: 10, used: 1 },
      active: { limit: 8, used: 0 },
      sandboxes: { limit: 1, used: 1, source: 'subject' },
    };
    const w = world({ 'GET /v1/quota': () => ({ status: 200, body: q }) });
    expect(await w.run(['quota'])).toBe(0);
    expect(w.out()).toContain('active         0 of 8\nsandboxes      1 of 1 (subject)\n');
  });

  it('policy: the profiles as a table, the rules they require, the registries, the quota', async () => {
    const w = world({ 'GET /v1/policy': () => ({ status: 200, body: policyView() }) });
    expect(await w.run(['policy'])).toBe(0);
    expect(w.out()).toBe(
      [
        'PROFILE         GUEST MiB  VCPUS  WORKSPACE MiB  EGRESS   GATE RECORD    REQUIRES',
        'base (default)  <= 16384   <= 8   <= 16384       allowed  none           -',
        'benchmark       = 4096     = 2    <= 8192        no       admin-trusted  X1 X10 X11 X12 X14 X15',
        '',
        "X1   a gate record for this image, trusted under the profile's rule, whose gate passed in full",
        "X10  the spec names the image's gate record (source_record_digest)",
        'X11  no network (egress false)',
        'X12  the git identity check is skipped only where the gate record shows commits refused',
        "X14  spec.probe_status says the probe's expectation was measured in a VM or under emulation",
        "X15  size exactly the profile's",
        '',
        'Images',
        "  without a registry host  team/image@sha256:...  pulled from the build host's own registry (set by the operator)",
        '  other registries         no explicit container registries allowed',
        '',
        'Default quota per user  templates 100, builds queued 10, active 8, owned not set; sbx quota shows yours',
        'Trusted gate records    0',
        '',
      ].join('\n'),
    );
    // The digests only with --verbose: an admin's compare-and-set reads the digest, a user rarely.
    expect(w.out()).not.toContain('sha256:ddd');
    // #1066: the maintenance line only while it is set, so a create's 503 has a name here.
    expect(w.out()).not.toContain('maintenance');
    expect(await w.run(['policy', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(policyView());
  });

  it("policy: the default quota's memory allowance, when it sets one", async () => {
    const q = { templates: 100, buildsQueued: 10, active: 8, owned: 200, memoryMib: 4096 };
    const w = world({
      'GET /v1/policy': () => ({ status: 200, body: policyView({ quota: q }) }),
    });
    expect(await w.run(['policy'])).toBe(0);
    expect(w.out()).toContain(
      'Default quota per user  templates 100, builds queued 10, active 8, owned 200, memory 4096 MiB; sbx quota shows yours\n',
    );
    const z = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ quota: { ...q, memoryMib: 0 } }),
      }),
    });
    expect(await z.run(['policy'])).toBe(0);
    expect(z.out()).toContain('owned 200, memory 0 MiB; sbx quota shows yours\n');
  });

  it('policy --verbose: adds the digest and the provenance record', async () => {
    const q = { templates: 100, buildsQueued: 10, active: 8, owned: 200 };
    const w = world({
      'GET /v1/policy': () => ({ status: 200, body: policyView({ quota: q }) }),
    });
    expect(await w.run(['policy', '--verbose'])).toBe(0);
    expect(w.out()).toContain(
      'Default quota per user  templates 100, builds queued 10, active 8, owned 200; sbx quota shows yours\n' +
        'Trusted gate records    0\n' +
        `Policy digest           sha256:${'d'.repeat(64)}\n` +
        `Policy record           sha256:${'e'.repeat(64)}\n`,
    );
    expect(await w.run(['list', '--verbose'])).toBe(2);
    expect(w.err()).toContain('sbx: --verbose only applies to policy');
  });

  it('policy: maintenance first; self-attested profiles; named registries and repositories', async () => {
    const envelope = {
      maxGuestMb: 4096,
      maxVcpus: 2,
      maxWorkspaceMb: 8192,
      exact: { guestMb: 4096, vcpus: 2 },
    };
    const w = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({
          maintenance: true,
          profiles: {
            'general-self': {
              requires: ['X1', 'X10', 'X12', 'X14', 'X15'],
              selfAttest: true,
              selfAttestEgress: true,
              envelope,
            },
            'quiet-self': { requires: ['X1', 'X99'], selfAttest: true, envelope },
          },
          defaultProfile: 'general-self',
          allowedRegistries: ['GHCR.io', 'docker.io'],
          allowedRepositories: { 'docker.io': ['library/python', 'library/*'] },
        }),
      }),
    });
    expect(await w.run(['policy'])).toBe(0);
    const out = w.out();
    expect(out.startsWith('maintenance ON: new sandboxes and activations are refused')).toBe(true);
    expect(out).toMatch(
      /^general-self \(default\) .* allowed +own ok \(private\) +X1 X10 X12 X14 X15$/m,
    );
    // A self-attested profile that does not allow egress takes it only with a trusted record.
    expect(out).toMatch(/^quiet-self .* trusted record only +own ok \(private\) +X1 X99$/m);
    // A rule this mocactl has no line for is listed all the same.
    expect(out).toContain('X99  not described by this mocactl\n');
    expect(out).toContain(
      'Images\n' +
        '  without a registry host  not allowed: name the registry host\n' +
        '  ghcr.io                  every repository\n' +
        '  docker.io                only library/python, library/*\n',
    );
  });

  it('policy: no registry at all is one line, refusing every image', async () => {
    const w = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({ allowedRegistries: [] }),
      }),
    });
    expect(await w.run(['policy'])).toBe(0);
    // Not "name the registry host" beside "no explicit registries": naming one admits nothing.
    expect(w.out()).toContain(
      '\nImages\n  not allowed: the policy lists no registries\n\nDefault quota per user',
    );
  });

  it("policy: the build host's registry narrowed to some repositories, by a key in any case", async () => {
    const w = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({
          allowedRegistries: ['<default>'],
          // Every key naming the registry, in any case, adds its list, as the control plane reads it.
          allowedRepositories: { '<default>': ['team/*'], '<DEFAULT>': ['other/tool'] },
        }),
      }),
    });
    expect(await w.run(['policy'])).toBe(0);
    expect(w.out()).toContain(
      'Images\n' +
        "  without a registry host  team/image@sha256:...  pulled from the build host's own registry (set by the operator); only team/*, other/tool\n" +
        '  other registries         no explicit container registries allowed\n',
    );
  });

  it('policy: a newline or tab in a server value stays inside its cell', async () => {
    const envelope = { maxGuestMb: 1024, maxVcpus: 1, maxWorkspaceMb: 1024 };
    const w = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({
          profiles: { 'evil\nforged-profile': { requires: ['X1\n\tforged-rule'], envelope } },
          defaultProfile: 'evil\nforged-profile',
          allowedRegistries: ['<default>', 'reg\tistry.example.com'],
          allowedRepositories: { 'reg\tistry.example.com': ['team/a\nforged-repo'] },
        }),
      }),
    });
    expect(await w.run(['policy'])).toBe(0);
    const out = w.out();
    // No value starts a line of its own, so none can pass for a row, a rule or a registry.
    expect(out).not.toMatch(/^\s*forged/m);
    expect(out).not.toContain('\t');
    expect(out).toMatch(/^evil forged-profile \(default\) +<= 1024 .* X1 forged-rule$/m);
    expect(out).toContain('X1 forged-rule  not described by this mocactl\n');
    expect(out).toMatch(/^ {2}reg istry\.example\.com +only team\/a forged-repo$/m);
  });

  it("policy: each rule's line is the server's (rules, #1131), else this mocactl's; --json as sent", async () => {
    const envelope = { maxGuestMb: 1024, maxVcpus: 1, maxWorkspaceMb: 1024 };
    const view = {
      ...policyView({
        profiles: {
          base: { requires: [], envelope },
          gated: { requires: ['X1', 'X11', 'X12', 'X14', 'X77', 'X99'], envelope },
        },
      }),
      rules: {
        X1: { summary: 'the server says: gated in full' },
        // A rule this mocactl has never heard of, described by the server.
        X77: { summary: 'a rule\nnewer than\tthis mocactl' },
        // Not a usable line: this mocactl's own, else none.
        X11: { summary: 42 },
        X12: { summary: '  ' },
        X14: 'not an object',
      },
    };
    const w = world({ 'GET /v1/policy': () => ({ status: 200, body: view }) });
    expect(await w.run(['policy'])).toBe(0);
    expect(w.out()).toContain(
      'X1   the server says: gated in full\n' +
        'X11  no network (egress false)\n' +
        'X12  the git identity check is skipped only where the gate record shows commits refused\n' +
        "X14  spec.probe_status says the probe's expectation was measured in a VM or under emulation\n" +
        'X77  a rule newer than this mocactl\n' +
        'X99  not described by this mocactl\n',
    );
    expect(await w.run(['policy', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(view);
  });
});

describe('sbx policy apply (#1206; admins)', () => {
  const READ = policyView().digest;
  const NEW = `sha256:${'f'.repeat(64)}`;
  const GATE = `sha256:${'a'.repeat(64)}`;
  /** The policy as read, edited: a trusted record, a narrower base, a new profile, maintenance. */
  const edited = () => {
    const v = policyView({ trustedGateRecords: [GATE], maintenance: true });
    v.policy.profiles.base.envelope.maxGuestMb = 8192;
    (v.policy.profiles as Record<string, unknown>)['team-small'] = {
      requires: [],
      envelope: { maxGuestMb: 2048, maxVcpus: 1, maxWorkspaceMb: 4096 },
    };
    return v;
  };
  const CHANGES = [
    'maintenance: added true',
    'profiles.base.envelope.maxGuestMb: 16384 -> 8192',
    'profiles.team-small: added {"envelope":{"maxGuestMb":2048,"maxVcpus":1,"maxWorkspaceMb":4096},"requires":[]}',
    `trustedGateRecords: + ${GATE}`,
    '',
  ].join('\n');
  const file = (doc: unknown) => {
    const f = join(mkdtempSync(join(tmpdir(), 'sbx-policy-')), 'policy.json');
    writeFileSync(f, JSON.stringify(doc));
    return f;
  };
  const puts = (w: ReturnType<typeof world>) => w.cp.calls.filter((r) => r.method === 'PUT');
  const routes = (put?: Handler, digest = READ): Record<string, Handler> => ({
    'GET /v1/policy': () => ({ status: 200, body: { ...policyView(), digest } }),
    ...(put ? { 'PUT /v1/policy': put } : {}),
  });

  it('without --yes: prints what changes, field by field, and writes nothing', async () => {
    const w = world(routes());
    expect(await w.run(['policy', 'apply', '--file', file(edited())])).toBe(0);
    expect(w.out()).toBe(CHANGES);
    expect(w.err()).toContain(
      'preview: no policy stored or changed, no audit entry: run again with --yes to write it',
    );
    expect(puts(w)).toEqual([]);
  });

  it('with --yes: writes the whole policy as a compare-and-set on the digest read', async () => {
    const w = world(
      routes((req) => ({
        status: 200,
        body: {
          policy: req.body,
          digest: NEW,
          record: `sha256:${'9'.repeat(64)}`,
          narrowed: [{ template: 'team-py', buildId: BUILD_ID }],
        },
      })),
    );
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--yes'])).toBe(0);
    const [put] = puts(w);
    expect(put!.path).toBe(`/v1/policy?expect=${encodeURIComponent(READ)}`);
    expect(put!.body).toEqual(edited().policy);
    expect(w.err()).toContain(`admin write to ${URL_}`);
    expect(w.out()).toBe(
      CHANGES +
        `policy written: digest ${NEW}, record sha256:${'9'.repeat(64)}\n` +
        `  now private: team-py build ${BUILD_ID}\n`,
    );
  });

  it('--json: the changes, and whether it wrote', async () => {
    const w = world(
      routes((req) => ({ status: 200, body: { policy: req.body, digest: NEW, record: NEW } })),
    );
    const f = file(edited());
    expect(await w.run(['policy', 'apply', '--file', f, '--json'])).toBe(0);
    const preview = JSON.parse(w.out());
    expect(preview).toEqual({
      written: false,
      digest: READ,
      changes: CHANGES.trimEnd().split('\n'),
      // This fake control plane has no dry run.
      check: { verdict: 'unavailable' },
    });
    expect(await w.run(['policy', 'apply', '--file', f, '--yes', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toMatchObject({ written: true, digest: NEW, record: NEW });
  });

  it('a bare policy takes --expect; one without a digest is refused before any request', async () => {
    const w = world(
      routes((req) => ({ status: 200, body: { policy: req.body, digest: NEW, record: NEW } })),
    );
    const bare = file(edited().policy);
    expect(await w.run(['policy', 'apply', '--file', bare, '--yes'])).toBe(2);
    expect(w.err()).toContain('has no digest: give --expect DIGEST');
    expect(w.cp.calls).toEqual([]);
    expect(await w.run(['policy', 'apply', '--file', bare, '--expect', READ, '--yes'])).toBe(0);
    expect(puts(w)[0]!.path).toBe(`/v1/policy?expect=${encodeURIComponent(READ)}`);
  });

  it('refuses a file that is not a policy, a malformed or contradicting --expect', async () => {
    const w = world(routes());
    expect(await w.run(['policy', 'apply', '--file', file({ templates: [] })])).toBe(2);
    expect(w.err()).toContain('is not a policy');
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--expect', 'abc'])).toBe(2);
    expect(w.err()).toContain('--expect must be a policy digest');
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--expect', NEW])).toBe(2);
    expect(w.err()).toContain('is not the digest --file');
    expect(await w.run(['policy', 'apply'])).toBe(2);
    expect(w.err()).toContain('policy apply needs --file F');
    expect(await w.run(['policy', '--yes'])).toBe(2);
    expect(w.err()).toContain('--yes only applies to policy apply');
    expect(await w.run(['policy', 'apply', 'extra', '--file', file(edited())])).toBe(2);
    expect(w.cp.calls).toEqual([]);
  });

  it('a policy changed since the file was read is never replaced', async () => {
    // Changed before this command: seen at the read, nothing sent.
    const w = world(routes(() => ({ status: 200, body: {} }), NEW));
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--yes'])).toBe(1);
    expect(w.err()).toContain(
      `nothing written: the policy changed since the file was read (read ${READ}, now ${NEW})`,
    );
    expect(puts(w)).toEqual([]);
    // Changed between this command's read and its write: the control plane's 409.
    let reads = 0;
    const w2 = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: { ...policyView(), digest: reads++ === 0 ? READ : NEW },
      }),
      'PUT /v1/policy': () => ({
        status: 409,
        body: {
          error: 'policy_changed',
          message: 'the policy changed since it was read',
          digest: NEW,
        },
      }),
    });
    expect(await w2.run(['policy', 'apply', '--file', file(edited()), '--yes'])).toBe(1);
    expect(w2.err()).toContain(`(read ${READ}, now ${NEW})`);
  });

  it("prints the control plane's refusal as it gave it", async () => {
    const w = world(
      routes(() => ({
        status: 403,
        body: {
          error: 'forbidden',
          message:
            'widening trustedGateRecords requires an admin named in the settings (SH_ADMIN_SUBJECTS)',
        },
      })),
    );
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--yes'])).toBe(1);
    expect(w.err()).toContain(
      'widening trustedGateRecords requires an admin named in the settings',
    );
  });

  /** A control plane with the dry run: it answers `dry` and records each request. */
  const withDryRun = (dry: Handler, put?: Handler) =>
    world({ ...routes(put), 'POST /v1/policy/dry-run': dry });
  const dries = (w: ReturnType<typeof world>) =>
    w.cp.calls.filter((r) => r.method === 'POST' && r.path.startsWith('/v1/policy/dry-run'));
  const WOULD = (req: { body?: unknown }) => ({
    status: 200,
    body: {
      dryRun: true,
      policy: req.body,
      digest: NEW,
      narrowed: [{ template: 'team-py', buildId: BUILD_ID }],
    },
  });

  it("the preview shows the control plane's dry run: would apply, and the builds it would make private", async () => {
    const w = withDryRun(WOULD);
    expect(await w.run(['policy', 'apply', '--file', file(edited())])).toBe(0);
    const [dry] = dries(w);
    expect(dry!.path).toBe(`/v1/policy/dry-run?expect=${encodeURIComponent(READ)}`);
    expect(dry!.body).toEqual(edited().policy);
    expect(w.out()).toBe(
      CHANGES +
        `control plane check: would apply, digest ${NEW}\n` +
        `  would turn private: team-py build ${BUILD_ID}\n`,
    );
    expect(w.err()).toContain(
      'preview: no policy stored or changed, no audit entry: run again with --yes to write it',
    );
    expect(w.err()).not.toContain('no policy dry run');
    expect(puts(w)).toEqual([]);
  });

  it('a refusal in the dry run is printed as the control plane gave it, and nothing is written, --yes or not', async () => {
    const refuse: Handler = () => ({
      status: 403,
      body: {
        error: 'forbidden',
        message:
          'widening trustedGateRecords requires an admin named in the settings (SH_ADMIN_SUBJECTS)',
      },
    });
    const w = withDryRun(refuse, () => ({ status: 200, body: {} }));
    for (const extra of [[], ['--yes'], ['--dry-run']]) {
      expect(await w.run(['policy', 'apply', '--file', file(edited()), ...extra])).toBe(1);
      expect(w.err()).toContain(
        'no policy stored or changed, no audit entry: the control plane would refuse this write ' +
          '(forbidden): widening ' +
          'trustedGateRecords requires an admin named in the settings',
      );
    }
    expect(puts(w)).toEqual([]);
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--json'])).toBe(1);
    expect(JSON.parse(w.out())).toMatchObject({
      written: false,
      check: { verdict: 'refused', status: 403, error: 'forbidden' },
    });
    // A policy changed since the read: the compare-and-set's message, as for the write.
    const w2 = withDryRun(() => ({
      status: 409,
      body: { error: 'policy_changed', message: 'the policy changed', digest: NEW },
    }));
    expect(await w2.run(['policy', 'apply', '--file', file(edited())])).toBe(1);
    expect(w2.err()).toContain(
      `nothing written: the policy changed since the file was read (read ${READ}`,
    );
  });

  it('--dry-run stops after the check: no policy stored, exit 0; not with --yes', async () => {
    const w = withDryRun(WOULD, () => ({ status: 200, body: {} }));
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--dry-run'])).toBe(0);
    expect(w.out()).toContain(`control plane check: would apply, digest ${NEW}`);
    expect(w.err()).toContain('dry run: no policy stored or changed, no audit entry');
    expect(dries(w)).toHaveLength(1);
    expect(puts(w)).toEqual([]);
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--dry-run', '--json'])).toBe(
      0,
    );
    expect(JSON.parse(w.out())).toMatchObject({
      written: false,
      check: { verdict: 'apply', digest: NEW, narrowed: [{ template: 'team-py' }] },
    });
    const calls = w.cp.calls.length;
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--dry-run', '--yes'])).toBe(
      2,
    );
    expect(w.err()).toContain('takes --dry-run or --yes, not both');
    expect(w.cp.calls.length).toBe(calls);
  });

  it('with --yes: the dry run first, then the write', async () => {
    const w = withDryRun(WOULD, (req) => ({
      status: 200,
      body: { policy: req.body, digest: NEW, record: NEW },
    }));
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--yes'])).toBe(0);
    expect(w.cp.calls.map((r) => `${r.method} ${r.path.split('?')[0]}`)).toEqual(
      expect.arrayContaining(['POST /v1/policy/dry-run', 'PUT /v1/policy']),
    );
    const order = w.cp.calls.map((r) => r.method);
    expect(order.indexOf('POST')).toBeLessThan(order.indexOf('PUT'));
    expect(w.out()).toContain(`policy written: digest ${NEW}, record ${NEW}`);
  });

  it('an older control plane without the dry run (404): the preview alone, with a note', async () => {
    const w = world(
      routes((req) => ({ status: 200, body: { policy: req.body, digest: NEW, record: NEW } })),
    );
    expect(await w.run(['policy', 'apply', '--file', file(edited())])).toBe(0);
    expect(w.out()).toBe(CHANGES);
    expect(w.err()).toContain('this control plane has no policy dry run (API before 1.55.0)');
    expect(w.err()).toContain('preview: no policy stored or changed, no audit entry');
    expect(puts(w)).toEqual([]);
    // --dry-run there: the same note, and still no policy stored.
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--dry-run'])).toBe(0);
    expect(w.err()).toContain('no policy dry run');
    expect(puts(w)).toEqual([]);
    // --yes there writes, as before the dry run.
    expect(await w.run(['policy', 'apply', '--file', file(edited()), '--yes'])).toBe(0);
    expect(puts(w)).toHaveLength(1);
  });

  it('no change: nothing to write, and nothing sent', async () => {
    const w = world(routes(() => ({ status: 200, body: {} })));
    expect(await w.run(['policy', 'apply', '--file', file(policyView()), '--yes'])).toBe(0);
    expect(w.err()).toContain("no change: the file's policy is the stored one");
    expect(w.out()).toBe('');
    expect(puts(w)).toEqual([]);
  });
});

describe('templates create, build, follow, cancel', () => {
  it('posts the spec with its own id and image, and the gate record byte for byte', async () => {
    const gate = '{ "schema": "example-builder/moca-microvm/1",\n  "gate": {"passed": true} }\n';
    const f = files({ 'spec.json': SPEC, 'gate.json': gate });
    const w = world({ 'POST /v1/templates': () => ({ status: 202, body: QUEUED }) });
    expect(
      await w.run([
        'templates',
        'create',
        '--spec',
        f['spec.json']!,
        '--profile',
        'benchmark',
        '--visibility',
        'private',
        '--gate-record',
        f['gate.json']!,
      ]),
    ).toBe(0);
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/v1/templates',
      body: {
        id: 'my-python',
        image: IMAGE,
        spec: SPEC,
        profile: 'benchmark',
        visibility: 'private',
        gateRecord: gate,
      },
    });
    expect(w.out()).toBe(`my-python ${HANDLE} queued\n`);
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!, '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(QUEUED);
  });

  it('says when the create was answered with a build of the same inputs', async () => {
    const f = files({ 'spec.json': SPEC });
    const w = world({
      'POST /v1/templates': () => ({
        status: 200,
        body: {
          templateId: 'my-python',
          buildId: BUILD_ID,
          build: `/v1/templates/my-python/builds/${BUILD_ID}`,
          status: 'registered',
          reused: true,
        },
      }),
    });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!])).toBe(0);
    expect(w.out()).toBe(
      `my-python ${BUILD_ID} registered (reused: the same inputs as this build)\n`,
    );
  });

  it("reads a gate record's template block as the spec, and refuses an id or image that differs (M7)", async () => {
    const f = files({ 'rec.json': { schema: 'example-builder/moca-microvm/1', template: SPEC } });
    const w = world({ 'POST /v1/templates': () => ({ status: 202, body: QUEUED }) });
    expect(await w.run(['templates', 'create', '--spec', f['rec.json']!])).toBe(0);
    expect((w.cp.calls.at(-1)!.body as { spec: unknown }).spec).toEqual(SPEC);
    const n = w.cp.calls.length;
    expect(await w.run(['templates', 'create', '--spec', f['rec.json']!, '--id', 'other'])).toBe(1);
    expect(w.err()).toContain('refused by policy rule M7.spec_id');
    expect(
      await w.run([
        'templates',
        'create',
        '--spec',
        f['rec.json']!,
        '--image',
        `team/x@sha256:${'f'.repeat(64)}`,
      ]),
    ).toBe(1);
    expect(w.err()).toContain('M7.spec_image');
    expect(w.cp.calls.length).toBe(n);
  });

  it('names what is wrong with each bad usage, specs and gate records included, before any request', async () => {
    const { id: _id, image: _image, ...anon } = SPEC;
    const f = files({
      'spec.json': SPEC,
      'a.json': SPEC,
      'bad.json': 'not json',
      'anon.json': anon,
    });
    const w = world({});
    const usage = async (argv: string[], msg: RegExp) => {
      expect(await w.run(argv), argv.join(' ')).toBe(2);
      expect(w.err()).toMatch(msg);
    };
    await usage(['templates', 'create'], /templates create needs --spec F/);
    await usage(['templates', 'create', '--spec', f['bad.json']!], /cannot read --spec/);
    await usage(['templates', 'create', '--spec', join(f.dir, 'none.json')], /cannot read --spec/);
    await usage(['templates', 'create', '--spec', f['anon.json']!], /names no id: pass --id ID/);
    await usage(
      ['templates', 'create', '--spec', f['anon.json']!, '--id', 'my-python'],
      /names no image: pass --image REF/,
    );
    await usage(
      ['templates', 'create', '--spec', f['spec.json']!, '--gate-record', join(f.dir, 'no.json')],
      /cannot read --gate-record/,
    );
    await usage(
      ['templates', 'create', '--spec', f['spec.json']!, '--spec', f['a.json']!, '--id', 'x'],
      /--id and --image name one template/,
    );
    // A gate record goes with one spec, and is sized before it is read.
    writeFileSync(join(f.dir, 'gate.json'), '{}');
    await usage(
      [
        'templates',
        'create',
        '--spec',
        f['spec.json']!,
        '--spec',
        f['a.json']!,
        '--gate-record',
        join(f.dir, 'gate.json'),
      ],
      /--gate-record is one image's record: give one --spec with it/,
    );
    writeFileSync(join(f.dir, 'big.tar'), Buffer.alloc(1024 * 1024 + 1));
    await usage(
      ['templates', 'create', '--spec', f['spec.json']!, '--gate-record', join(f.dir, 'big.tar')],
      /big\.tar is 1048577 bytes: a gate record is at most 1 MiB/,
    );
    await usage(['templates', 'create', 'my-python', '--spec', f['spec.json']!], /takes no ID/);
    await usage(
      ['templates', 'build', 'my-python', '--spec', f['spec.json']!, '--id', 'x'],
      /--id only applies to templates create/,
    );
    await usage(
      ['templates', 'build', 'my-python', '--spec', f['spec.json']!, '--spec', f['a.json']!],
      /templates build takes one --spec/,
    );
    await usage(
      ['templates', 'build', 'my-python', '--spec', f['spec.json']!, '--visibility', 'private'],
      /--visibility only applies to templates create/,
    );
    await usage(['templates', 'build', '--spec', f['spec.json']!], /takes one template ID/);
    await usage(
      ['templates', 'show', 'my-python', '--spec', f['spec.json']!],
      /--spec only applies to templates create and build/,
    );
    await usage(['templates', 'show', 'my-python', '--dry-run'], /--dry-run only applies/);
    await usage(['templates', 'cancel', 'my-python'], /templates cancel needs --build BUILD/);
    await usage(
      ['templates', 'create', '--spec', f['spec.json']!, '--build', HANDLE],
      /--build only applies to templates show, follow, cancel/,
    );
    await usage(
      ['templates', 'follow', 'my-python', '--timeout', '0'],
      /--timeout must be a whole number/,
    );
    await usage(
      ['templates', 'show', 'my-python', '--timeout', '9'],
      /--timeout only applies to run and templates follow, create, build/,
    );
    await usage(['list', '--timeout', '9'], /--timeout only applies to run and templates/);
    await usage(['templates', 'follow'], /templates follow takes one template ID/);
    await usage(['quota', 'x'], /too many arguments for quota/);
    expect(w.cp.calls).toEqual([]);
  });

  it('build ID: posts to /builds, with ID as the template', async () => {
    const { id: _id, ...spec } = SPEC;
    const f = files({ 'spec.json': spec });
    const w = world({
      'POST /v1/templates/my-python/builds': () => ({ status: 202, body: QUEUED }),
    });
    expect(await w.run(['templates', 'build', 'my-python', '--spec', f['spec.json']!])).toBe(0);
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/v1/templates/my-python/builds',
      body: { id: 'my-python', image: IMAGE },
    });
    expect(w.out()).toBe(`my-python ${HANDLE} queued\n`);
  });

  it('409 template_exists on an id read as your own: the refusal as sent, no answer made up', async () => {
    const f = files({ 'spec.json': SPEC });
    const w = world({
      'POST /v1/templates': () => ({
        status: 409,
        body: { error: 'template_exists', message: "template 'my-python' exists" },
      }),
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({ builds: [handled({ status: 'building', readiness: null })] }),
      }),
    });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!, '--json'])).toBe(1);
    expect(w.cp.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(w.out()).toBe('');
    expect(w.err()).toContain("template 'my-python' exists");
    expect(w.err()).not.toContain('following');
  });

  it("409 template_exists: names another's owner, and a declared one", async () => {
    const f = files({ 'spec.json': SPEC });
    let owner: string | null = 'github:1001';
    const w = world({
      'POST /v1/templates': () => ({ status: 409, body: { error: 'template_exists' } }),
      'GET /v1/templates/my-python': () => ({ status: 200, body: template({ owner }) }),
    });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!])).toBe(1);
    expect(w.err()).toContain('my-python belongs to github:1001: pick another id');
    owner = null;
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!])).toBe(1);
    expect(w.err()).toContain('my-python is a template the deployment declared: pick another id');
  });

  it('many creates: one refused does not stop the next; a lost control plane does', async () => {
    const f = files({ 'a.json': SPEC, 'b.json': { ...SPEC, id: 'my-python-2' } });
    let down = false;
    const w = world({
      'POST /v1/templates': (req) =>
        (req.body as { id: string }).id === 'my-python'
          ? down
            ? new TypeError('fetch failed')
            : {
                status: 422,
                body: {
                  error: 'policy_refused',
                  message: 'outside the envelope',
                  rule: 'envelope',
                },
              }
          : { status: 202, body: { ...QUEUED, templateId: 'my-python-2' } },
    });
    expect(
      await w.run(['templates', 'create', '--spec', f['a.json']!, '--spec', f['b.json']!]),
    ).toBe(1);
    expect(w.err()).toContain('refused by policy rule envelope');
    expect(w.out()).toBe(`my-python-2 ${HANDLE} queued\n`);
    down = true;
    const before = w.cp.calls.length;
    expect(
      await w.run(['templates', 'create', '--spec', f['a.json']!, '--spec', f['b.json']!]),
    ).toBe(4);
    expect(w.cp.calls.slice(before).map((c) => (c.body as { id: string }).id)).not.toContain(
      'my-python-2',
    );
  });

  it('many creates: waits for a queue slot at 429 buildsQueued, then times out with exit 5', async () => {
    const f = files({ 'a.json': SPEC, 'b.json': { ...SPEC, id: 'my-python-2' } });
    let full = 2;
    const w = world({
      'POST /v1/templates': (req) =>
        (req.body as { id: string }).id === 'my-python-2' && full-- > 0
          ? {
              status: 429,
              body: { error: 'quota_exceeded', message: 'at most 1', quota: 'buildsQueued' },
              headers: { 'retry-after': '20' },
            }
          : { status: 202, body: { ...QUEUED, templateId: (req.body as { id: string }).id } },
    });
    expect(
      await w.run(['templates', 'create', '--spec', f['a.json']!, '--spec', f['b.json']!]),
    ).toBe(0);
    expect(w.out()).toBe(`my-python ${HANDLE} queued\nmy-python-2 ${HANDLE} queued\n`);
    expect(w.err()).toContain('1 waiting for a queue slot');
    expect(w.clock.slept).toEqual([20_000, 20_000]);
    full = 1000;
    expect(await w.run(['templates', 'create', '--spec', f['b.json']!, '--timeout', '60'])).toBe(5);
    expect(w.err()).toMatch(
      /timed out after 60 s waiting for a queue slot for my-python-2 \(exit 5\)/,
    );
  });

  it('many creates: Ctrl-C during the wait for a queue slot is exit 130, and posts nothing more', async () => {
    const f = files({
      'a.json': SPEC,
      'b.json': { ...SPEC, id: 'my-python-2' },
      'c.json': { ...SPEC, id: 'my-python-3' },
    });
    const w = world({
      'POST /v1/templates': () => ({
        status: 429,
        body: { error: 'quota_exceeded', message: 'at most 1', quota: 'buildsQueued' },
        headers: { 'retry-after': '20' },
      }),
    });
    const ac = new AbortController();
    const argv = ['templates', 'create', '--spec', f['a.json']!, '--spec', f['b.json']!];
    expect(
      await w.run([...argv, '--spec', f['c.json']!], {
        signal: ac.signal,
        sleep: async () => ac.abort(),
      }),
    ).toBe(130);
    expect(w.cp.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(w.err()).toContain('sbx: interrupted (exit 130)');
    expect(w.err()).not.toContain('over your buildsQueued quota');
    // Interrupted before the first POST: none is sent.
    const before = w.cp.calls.length;
    expect(await w.run(argv, { signal: ac.signal })).toBe(130);
    expect(w.cp.calls.length).toBe(before);
  });

  it('a templates quota refusal is not waited out: it fails at once', async () => {
    const f = files({ 'spec.json': SPEC });
    const w = world({
      'POST /v1/templates': () => ({
        status: 429,
        body: { error: 'quota_exceeded', message: 'at most 100 templates', quota: 'templates' },
      }),
    });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!])).toBe(1);
    expect(w.err()).toContain('over your templates quota: at most 100 templates');
    expect(w.clock.slept).toEqual([]);
  });

  it('show: a build with its handle, and why it failed', async () => {
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          builds: [
            handled({
              buildId: HANDLE,
              status: 'rejected',
              readiness: null,
              tags: [],
              reason: { message: 'the gate record is not trusted', rule: 'X1.trusted' },
            }),
            handled({ handle: 'b-1', buildId: BUILD_ID }),
          ],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    const id = (b: string) => b.padEnd(`b-1 ${BUILD_ID}`.length);
    expect(w.out()).toContain(
      `  ${id('BUILD')}  STATUS      CREATED   READINESS  TAGS     REASON\n` +
        `  ${id(HANDLE)}  rejected    just now  -          -        rule X1.trusted: the gate record is not trusted\n` +
        `* b-1 ${BUILD_ID}  registered  just now  inactive   default  -\n`,
    );
  });

  it('follow: through each status and a 5xx to registered (exit 0); a cancel is 1, with its reason', async () => {
    const seq = [
      { status: 503, body: { error: 'redis_unavailable' } },
      { status: 200, body: handled({ buildId: HANDLE, status: 'queued', readiness: null }) },
      { status: 200, body: handled({ buildId: HANDLE, status: 'building', readiness: null }) },
      { status: 200, body: handled({ status: 'registered' }) },
    ];
    let i = 0;
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({ builds: [handled({ buildId: HANDLE, status: 'queued' })] }),
      }),
      [`GET ${BUILD_PATH}`]: () => seq[Math.min(i++, seq.length - 1)]!,
    });
    expect(await w.run(['templates', 'follow', 'my-python'])).toBe(0);
    expect(w.err()).toContain(`my-python ${HANDLE}: queued`);
    expect(w.err()).toContain(`my-python ${HANDLE}: building`);
    expect(w.err()).toMatch(/polling again/);
    expect(w.out()).toBe(`my-python ${HANDLE} ${BUILD_ID}  registered  inactive  tags default\n`);
    seq.splice(0, seq.length, {
      status: 200,
      body: handled({
        buildId: HANDLE,
        status: 'failed',
        readiness: null,
        tags: [],
        reason: { message: 'cancelled by github:1', step: 'cancelled' },
      }),
    });
    i = 0;
    expect(await w.run(['templates', 'follow', 'my-python', '--build', HANDLE, '--json'])).toBe(1);
    expect(JSON.parse(w.out())).toMatchObject({ status: 'failed' });
    expect(w.err()).toContain(`${HANDLE} was cancelled: step cancelled: cancelled by github:1`);
  });

  it('follow: a 404 is a refusal, at once; past --timeout is exit 5; no build is exit 1', async () => {
    let missing = true;
    const w = world({
      [`GET ${BUILD_PATH}`]: () =>
        missing
          ? { status: 404, body: { error: 'template_not_found', message: 'no such build' } }
          : { status: 200, body: handled({ buildId: HANDLE, status: 'probing', readiness: null }) },
      'GET /v1/templates/empty': () => ({
        status: 200,
        body: template({ id: 'empty', builds: [], tags: {} }),
      }),
    });
    expect(await w.run(['templates', 'follow', 'my-python', '--build', HANDLE])).toBe(1);
    expect(w.err()).toContain('no such build');
    missing = false;
    expect(
      await w.run(['templates', 'follow', 'my-python', '--build', HANDLE, '--timeout', '12']),
    ).toBe(5);
    expect(w.clock.slept).toEqual([5000, 5000, 2000]);
    expect(w.err()).toContain('timed out after 12 s');
    expect(await w.run(['templates', 'follow', 'empty'])).toBe(1);
    expect(w.err()).toContain('empty has no build to follow');
  });

  it('follow: Ctrl-C is exit 130, not a failed build', async () => {
    const w = world({
      [`GET ${BUILD_PATH}`]: () => ({
        status: 200,
        body: handled({ buildId: HANDLE, status: 'building', readiness: null }),
      }),
    });
    const ac = new AbortController();
    expect(
      await w.run(['templates', 'follow', 'my-python', '--build', HANDLE], {
        signal: ac.signal,
        sleep: async () => ac.abort(),
      }),
    ).toBe(130);
    expect(w.err()).toContain('sbx: interrupted (exit 130)');
    expect(w.out()).toBe('');
  });

  it('cancel: posts the cancel, and reports a build past cancelling', async () => {
    let ok = true;
    const w = world({
      [`POST ${BUILD_PATH}/cancel`]: () =>
        ok
          ? { status: 200, body: { templateId: 'my-python', build: HANDLE, status: 'failed' } }
          : {
              status: 400,
              body: { error: 'invalid_request', message: 'the build is registered' },
            },
    });
    expect(await w.run(['templates', 'cancel', 'my-python', '--build', HANDLE])).toBe(0);
    expect(w.out()).toBe(`cancelled my-python ${HANDLE}\n`);
    ok = false;
    expect(await w.run(['templates', 'cancel', 'my-python', '--build', HANDLE])).toBe(1);
    expect(w.err()).toContain('the build is registered');
  });
});

describe('a queued build says why it waits (#1142)', () => {
  it('follow prints the reason with queued, and again when it changes', async () => {
    const seq = [
      {
        status: 200,
        body: handled({
          buildId: HANDLE,
          status: 'queued',
          readiness: null,
          waitingReason: 'no_fresh_host',
        }),
      },
      {
        status: 200,
        body: handled({
          buildId: HANDLE,
          status: 'queued',
          readiness: null,
          waitingReason: 'no_fresh_host',
        }),
      },
      {
        status: 200,
        body: handled({
          buildId: HANDLE,
          status: 'queued',
          readiness: null,
          waitingReason: 'hosts_busy',
        }),
      },
      { status: 200, body: handled({ buildId: HANDLE, status: 'queued', readiness: null }) },
      { status: 200, body: handled({ status: 'registered' }) },
    ];
    let i = 0;
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({ builds: [handled({ buildId: HANDLE, status: 'queued' })] }),
      }),
      [`GET ${BUILD_PATH}`]: () => seq[Math.min(i++, seq.length - 1)]!,
    });
    expect(await w.run(['templates', 'follow', 'my-python'])).toBe(0);
    const lines = w
      .err()
      .split('\n')
      .filter((l) => l.startsWith(`my-python ${HANDLE}:`));
    expect(lines).toEqual([
      `my-python ${HANDLE}: queued: no build host has reported recently; its host agent may not be installed or running (ask your operator)`,
      `my-python ${HANDLE}: queued: every build host is busy with other builds; it is claimed when one finishes`,
      `my-python ${HANDLE}: queued`,
    ]);
  });

  it("show gives the newest queued build's reason as a why line", async () => {
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          onboarding: 'queued',
          readiness: null,
          builds: [
            handled({
              buildId: HANDLE,
              status: 'queued',
              readiness: null,
              tags: [],
              waitingReason: 'disk_floor',
            }),
          ],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(w.out()).toContain(
      'status      queued\n' +
        'why         every build host is below its disk floor; it is claimed once one has room (ask your operator if this lasts)\n',
    );
  });

  it("show gives each build's age, so a build long queued is seen to be (and - for no number or 0)", async () => {
    // The fake clock is 1_800_000_000 epoch seconds.
    const DECLARED = 'imported:fedcba987654';
    const w = world({
      'GET /v1/templates/my-python': () => ({
        status: 200,
        body: template({
          onboarding: 'queued',
          readiness: null,
          builds: [
            handled({
              buildId: HANDLE,
              status: 'queued',
              readiness: null,
              tags: [],
              createdAt: 1_800_000_000 - 3 * 3600 - 59,
              waitingReason: 'hosts_busy',
            }),
            build({ createdAt: 1_800_000_000 - 2 * 86_400 }),
            build({
              buildId: IMPORTED,
              status: 'failed',
              readiness: null,
              tags: [],
              createdAt: null,
            }),
            // A declared build on a control plane without SH_PROVENANCE_DIR: createdAt 0, not 1970.
            build({ buildId: DECLARED, tags: [], createdAt: 0 }),
          ],
        }),
      }),
    });
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    const id = (b: string) => b.padEnd(BUILD_ID.length);
    expect(w.out()).toContain(
      `  ${id('BUILD')}  STATUS      CREATED  READINESS  TAGS\n` +
        `  ${id(HANDLE)}  queued      3h ago   -          -\n` +
        `* ${BUILD_ID}  registered  2d ago   inactive   default\n` +
        `  ${id(IMPORTED)}  failed      -        -          -\n` +
        `  ${id(DECLARED)}  registered  -        inactive   -\n`,
    );
  });

  it('names the operator on a create no host can build', async () => {
    const f = files({ 'spec.json': SPEC });
    const w = world({
      'POST /v1/templates': () => ({
        status: 503,
        body: {
          error: 'no_build_host',
          message:
            'this deployment has no host that builds templates, so a new template could never be built; ask your operator to add a template host',
        },
      }),
    });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!])).toBe(1);
    expect(w.err()).toContain('ask your operator to add a template host');
    // A 503 that can't clear is not retried.
    expect(w.cp.calls.filter((x) => x.method === 'POST').length).toBe(1);
  });
});

describe('templates create --dry-run', () => {
  const pol = policyView().policy;
  const ok: { id: string; image: string; spec: Record<string, unknown> } = {
    id: 'my-python',
    image: IMAGE,
    spec: SPEC,
  };
  const fails = (input: Partial<typeof ok> & { profile?: string; gateRecord?: string }) =>
    dryRun({ ...ok, ...input }, pol).failed?.rule;

  it('passes a good spec, under either name for the guest memory', () => {
    expect(dryRun(ok, pol)).toMatchObject({ profile: 'base', notes: [] });
    expect(dryRun(ok, pol).failed).toBeUndefined();
    const { guest_ram_mb: _g, ...rest } = SPEC;
    expect(fails({ spec: { ...rest, guest_mb: 4096 } })).toBeUndefined();
    // A host with a port, in any case (hosts compare case-insensitively): M1 passes.
    const hosted = `Registry.Example.com:5000/team/moca-microvm@${DIGEST}`;
    const { image: _i, ...noImage } = SPEC;
    expect(fails({ image: hosted, spec: noImage })).toBeUndefined();
    expect(dryRun({ ...ok, spec: { ...SPEC, guest_mb: 4096 } }, pol).failed?.message).toBe(
      'spec takes guest_ram_mb or its alias guest_mb, not both',
    );
  });

  it('checks a gate record sent or named, and X12, under every profile', () => {
    const rec = (o: object) =>
      JSON.stringify({ gate: { passed: true }, image: { digest: DIGEST }, ...o });
    // base: a record sent is checked (passed, for this image), not trusted.
    expect(fails({ gateRecord: rec({ gate: { passed: false } }) })).toBe('X1');
    expect(fails({ gateRecord: rec({ image: { digest: 'x' } }) })).toBe('X1.image');
    expect(fails({ spec: { ...SPEC, source_record_digest: DIGEST } })).toBe('X10.record');
    // X12: an unbacked skip of the git identity check is refused under base too.
    const skip = { ...SPEC, skip_git_identity_check: true };
    expect(fails({ spec: skip })).toBe('X12');
    expect(dryRun({ ...ok, spec: skip }, pol).failed?.message).toMatch(/needs a gate record/);
    expect(fails({ spec: skip, gateRecord: rec({}) })).toBe('X12');
    expect(
      fails({
        spec: skip,
        gateRecord: rec({
          observed: { testbed: { agent_can_commit: 'no' }, guest: { git_identity: 'none' } },
        }),
      }),
    ).toBeUndefined();
  });

  it.each([
    ['M7.id', { id: 'My_Python' }],
    ['M7.id', { id: 'x'.repeat(32) }],
    ['M1', { image: 'team/moca-microvm:latest' }],
    ['M1', { image: 'team/moca-microvm@sha256:<64 hex>' }],
    // The distribution reference grammar, as the server's: no tag, lowercase path, no empty part.
    ['M1', { image: `team/moca-microvm:v1@${DIGEST}` }],
    ['M1', { image: `Team/moca-microvm@${DIGEST}` }],
    ['M1', { image: `team//moca-microvm@${DIGEST}` }],
    ['M1', { image: `-team/moca-microvm@${DIGEST}` }],
    ['M1', { image: `../moca-microvm@${DIGEST}` }],
    ['M1', { image: `bad_host.example.com/moca-microvm@${DIGEST}` }],
    ['M7.spec_id', { id: 'other' }],
    ['M7.spec_image', { image: `team/other@sha256:${'f'.repeat(64)}` }],
    ['profile', { profile: 'nope' }],
  ] as const)('refuses %s', (rule, input) => {
    expect(fails(input)).toBe(rule);
  });

  it.each([
    ['M7.guest', { guest_ram_mb: 64 }],
    ['M7.guest', { guest_mb: 4096 }],
    ['M7.vcpus', { vcpus: 0 }],
    ['M7.workspace', { workspace_mb: 100 }],
    ['M7.home', { guest_home: '/home/x' }],
    ['M7.egress', { egress: 'no' }],
    ['M7.seed', { seed: 1 }],
    ['M7.probe', { probe: { cmd: '', timeout_s: 60, expect_rc: 0 } }],
    ['M7.tools', { tools: ['bash', 'bash'] }],
    ['M7.description', { description: '' }],
    ['M7.skip_git_identity_check', { skip_git_identity_check: 'yes' }],
    ['M8', { guest_home_gitconfig: true }],
    ['M9', { probe_status: 'unmeasured' }],
    ['envelope', { guest_ram_mb: 32_768 }],
    ['X10', { source_record_digest: `sha256:${'9'.repeat(64)}` }],
  ] as const)('refuses a spec failing %s', (rule, change) => {
    expect(fails({ spec: { ...SPEC, ...change } })).toBe(rule);
  });

  it("the benchmark profile needs a passed gate record for this image; the record's trust is the server's", () => {
    const benchmark = { profile: 'benchmark' };
    const bench = {
      ...SPEC,
      probe_status: 'vm',
      source_record_digest: DIGEST,
      skip_git_identity_check: true,
    };
    expect(fails({ ...benchmark, spec: bench })).toBe('X10.record');
    const gate = (o: object) =>
      JSON.stringify({
        schema: 'example-builder/moca-microvm/1',
        gate: { passed: true },
        image: { digest: DIGEST },
        observed: { testbed: { agent_can_commit: 'no' }, guest: { git_identity: 'none' } },
        ...o,
      });
    // Not in the policy's trusted list (it is empty), yet passed: X1.trusted is the server's to check.
    const r = dryRun({ ...ok, ...benchmark, spec: bench, gateRecord: gate({}) }, pol);
    expect(r.failed).toBeUndefined();
    expect(r.results.map((x) => x.rule)).not.toContain('X1.trusted');
    expect(
      fails({ ...benchmark, spec: bench, gateRecord: gate({ gate: { passed: false } }) }),
    ).toBe('X1');
    expect(fails({ ...benchmark, spec: bench, gateRecord: gate({ image: { digest: 'x' } }) })).toBe(
      'X1.image',
    );
    expect(fails({ ...benchmark, spec: { ...bench, egress: true }, gateRecord: gate({}) })).toBe(
      'X11',
    );
    expect(
      fails({ ...benchmark, spec: { ...bench, probe_status: undefined }, gateRecord: gate({}) }),
    ).toBe('X14');
    expect(fails({ ...benchmark, spec: { ...bench, vcpus: 1 }, gateRecord: gate({}) })).toBe('X15');
    expect(
      fails({
        ...benchmark,
        spec: bench,
        gateRecord: gate({ observed: { testbed: { agent_can_commit: 'yes' } } }),
      }),
    ).toBe('X12');
    expect(fails({ ...benchmark, spec: bench, gateRecord: 'not json' })).toBe('gate.json');
    // A record sent with a profile that requires none is admitted, and said to be untrusted.
    const base = dryRun({ ...ok, gateRecord: gate({}) }, pol);
    expect(base.failed).toBeUndefined();
    expect(base.notes.join('\n')).toContain(
      'the base profile requires no gate record (X1): it is checked and stored with the build, not trusted',
    );
  });

  it('fails X15, as the server does, on a profile that requires X15 and pins no exact size (#1081)', () => {
    const sized = {
      ...pol,
      profiles: {
        ...pol.profiles,
        sized: {
          requires: ['X15'],
          envelope: { maxGuestMb: 8192, maxVcpus: 4, maxWorkspaceMb: 16_384 },
        },
      },
    } as typeof pol;
    const r = dryRun({ ...ok, profile: 'sized' }, sized);
    expect(r.failed).toMatchObject({
      rule: 'X15',
      message: 'the sized profile requires X15 but sets no envelope.exact (X15)',
    });
  });

  it('passes the onboarding examples, each under the profile it is made for', () => {
    const ex = (name: string) =>
      readFileSync(
        new URL(`../../../deploy/sbx/template-onboarding/examples/${name}`, import.meta.url),
        'utf8',
      );
    const def = JSON.parse(ex('default.json')) as Record<string, unknown>;
    expect(
      dryRun({ id: def.id as string, image: def.image as string, spec: def }, pol).failed,
    ).toBeUndefined();
    const swe = JSON.parse(ex('django__django-11133.json')) as Record<string, unknown>;
    const r = dryRun(
      {
        id: swe.id as string,
        image: swe.image as string,
        spec: swe,
        profile: 'benchmark',
        gateRecord: ex('django__django-11133.gate-record.json'),
      },
      pol,
    );
    expect(r.failed).toBeUndefined();
  });

  it('runs from the CLI: reads the policy, creates nothing, exit 1 with the rule', async () => {
    const f = files({ 'good.json': SPEC, 'bad.json': { ...SPEC, id: 'other-id', vcpus: 64 } });
    const w = world({ 'GET /v1/policy': () => ({ status: 200, body: policyView() }) });
    expect(await w.run(['templates', 'create', '--spec', f['good.json']!, '--dry-run'])).toBe(0);
    expect(w.out()).toBe('my-python: passes the local checks (base)\n');
    expect(
      await w.run([
        'templates',
        'create',
        '--spec',
        f['good.json']!,
        '--spec',
        f['bad.json']!,
        '--dry-run',
        '--json',
      ]),
    ).toBe(1);
    const lines = w
      .out()
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { failed?: { rule: string } });
    expect(lines.map((l) => l.failed?.rule)).toEqual([undefined, 'M7.vcpus']);
    expect(w.err()).toContain('other-id');
    expect(w.err()).toContain('would be refused by policy rule M7.vcpus: spec.vcpus must be 1-32');
    expect(
      await w.run(['templates', 'build', 'my-python', '--spec', f['good.json']!, '--dry-run']),
    ).toBe(0);
    expect(w.cp.calls.every((c) => c.method === 'GET' && c.path === '/v1/policy')).toBe(true);
  });

  it("sanitizes the policy's text (a profile name, an envelope value) in what it prints", async () => {
    const evil = 'ev\u001b[2Jil';
    const gate = JSON.stringify({ gate: { passed: true }, image: { digest: IMAGE.split('@')[1] } });
    const f = files({ 'spec.json': SPEC, 'gate.json': gate });
    const w = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: policyView({
          profiles: {
            [evil]: {
              requires: [],
              envelope: { maxGuestMb: '\u001b]0;title\u0007', maxVcpus: 8, maxWorkspaceMb: 16_384 },
            },
          },
          defaultProfile: evil,
        }),
      }),
    });
    expect(
      await w.run([
        'templates',
        'create',
        '--spec',
        f['spec.json']!,
        '--gate-record',
        f['gate.json']!,
        '--dry-run',
      ]),
    ).toBe(1);
    expect(w.err()).toContain('would be refused by policy rule envelope');
    expect(w.err()).toContain('evil profile requires no gate record');
    expect(w.err()).not.toMatch(/[\u001b\u0007]/);
  });
});

describe('retire --wait default', () => {
  it("outlasts the 600 s a host keeps shipping an ended sandbox's egress before the removal", () => {
    expect(RETIRE_TIMEOUT_S).toBeGreaterThan(600);
  });
});

describe('sbx templates promote and the kind in templates list (self-serve §6.1)', () => {
  const RECORD = `sha256:${'e'.repeat(64)}`;
  const answer = (systemWide: boolean, record: string | null = RECORD) => ({
    status: 200,
    body: { templateId: 'my-python', systemWide, subject: 'github:1', record },
  });

  it('templates promote ID posts promote; --demote posts demote', async () => {
    const w = world({
      'POST /v1/templates/my-python/promote': () => answer(true),
      'POST /v1/templates/my-python/demote': () => answer(false),
    });
    expect(await w.run(['templates', 'promote', 'my-python'])).toBe(0);
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/v1/templates/my-python/promote',
    });
    expect(w.out()).toBe('my-python: system-wide\n');
    expect(await w.run(['templates', 'promote', 'my-python', '--demote'])).toBe(0);
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/v1/templates/my-python/demote',
    });
    expect(w.out()).toBe('my-python: personal\n');
    expect(await w.run(['templates', 'promote', 'my-python', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(answer(true).body);
  });

  it('says (no change) for record null', async () => {
    const w = world({
      'POST /v1/templates/my-python/promote': () => answer(true, null),
      'POST /v1/templates/my-python/demote': () => answer(false, null),
    });
    expect(await w.run(['templates', 'promote', 'my-python'])).toBe(0);
    expect(w.out()).toBe('my-python: system-wide (no change)\n');
    expect(await w.run(['templates', 'promote', 'my-python', '--demote'])).toBe(0);
    expect(w.out()).toBe('my-python: personal (no change)\n');
  });

  it('fails a refused promotion, naming the refusal', async () => {
    const w = world({
      'POST /v1/templates/my-python/promote': () => ({
        status: 409,
        body: { error: 'not_shareable', message: 'a build of my-python is self-attested' },
      }),
    });
    expect(await w.run(['templates', 'promote', 'my-python'])).toBe(1);
    expect(w.err()).toContain('a build of my-python is self-attested');
    expect(w.out()).toBe('');
  });

  it('--demote only applies to templates promote', async () => {
    const w = world({});
    expect(await w.run(['templates', 'show', 'my-python', '--demote'])).toBe(2);
    expect(w.err()).toContain('--demote only applies to templates promote');
    expect(await w.run(['list', '--demote'])).toBe(2);
    expect(await w.run(['templates', 'promote'])).toBe(2);
    expect(w.err()).toContain('templates promote takes one template ID');
    expect(await w.run(['templates', 'promote', 'a', 'b'])).toBe(2);
    expect(w.cp.calls).toEqual([]);
  });

  it("ls shows built-in, system and personal, and personal for an older control plane's owned template", async () => {
    const w = world({
      'GET /v1/templates': () => ({
        status: 200,
        body: {
          templates: [
            template({ id: 'node22', owner: null, kind: 'built-in', systemWide: false }),
            template({ id: 'shared', kind: 'system', systemWide: true }),
            template({ id: 'mine', kind: 'personal', systemWide: false }),
            // An older control plane: no kind; owner null is built-in, an owner personal.
            template({ id: 'old-own' }),
            template({ id: 'old-decl', owner: null }),
          ],
          hosts: [],
        },
      }),
    });
    expect(await w.run(['templates', 'list'])).toBe(0);
    expect(w.out()).toBe(
      'ID        KIND      ONBOARDING  READINESS  TAGS     DESCRIPTION\n' +
        'node22    built-in  registered  inactive   default  Python 3.12\n' +
        'shared    system    registered  inactive   default  Python 3.12\n' +
        'mine      personal  registered  inactive   default  Python 3.12\n' +
        'old-own   personal  registered  inactive   default  Python 3.12\n' +
        'old-decl  built-in  registered  inactive   default  Python 3.12\n',
    );
  });
});

describe('sbx templates owners [--enable] (self-serve §8.2; admins)', () => {
  const BUILD2 = `sha256:${'2'.repeat(64)}`;
  const OWNERS = {
    owners: [
      {
        owner: 'github:7',
        templates: [{ id: 'shared', kind: 'system', buildId: BUILD_ID, costMib: 2176 }],
        neededMib: 0,
        allowance: { limitMib: 0, source: 'unset' },
      },
      {
        owner: 'github:8',
        templates: [{ id: 'r8', kind: 'personal', buildId: BUILD_ID, costMib: 1024 }],
        neededMib: 1024,
        allowance: { limitMib: 2048, source: 'subject' },
      },
      {
        owner: 'github:9',
        templates: [
          { id: 't1', kind: 'personal', buildId: BUILD_ID, costMib: 4224 },
          { id: 't2', kind: 'system', buildId: BUILD2, costMib: 2176 },
        ],
        neededMib: 4224,
        allowance: { limitMib: 0, source: 'unset' },
      },
      {
        owner: 'oidc:abc',
        templates: [{ id: 'o1', kind: 'personal', buildId: BUILD2, costMib: 2176 }],
        neededMib: 2176,
        allowance: null,
      },
    ],
  };
  const LINES =
    'github:7  needs 0 MiB  allowance 0 (unset)  shared:system:2176\n' +
    'github:8  needs 1024 MiB  allowance 2048 (subject)  r8:personal:1024\n' +
    'github:9  needs 4224 MiB  allowance 0 (unset)  t1:personal:4224 t2:system:2176\n' +
    'oidc:abc  needs 2176 MiB  allowance none  o1:personal:2176\n';
  const POLICY = `sha256:${'5'.repeat(64)}`;
  const REC = `sha256:${'6'.repeat(64)}`;
  const written = (target: string, body: unknown) => ({
    status: 200,
    body: {
      target,
      subject: 'github:1',
      quota: { templates: 100, buildsQueued: 10, active: 8, ...(body as object) },
      before: null,
      policy: POLICY,
      record: REC,
    },
  });
  const ifNone = `?${new URLSearchParams({ expect: 'null' })}`;
  const routes = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
    'GET /v1/template-owners': () => ({ status: 200, body: OWNERS }),
    'GET /v1/policy': () => ({
      status: 200,
      body: policyView({
        quotaBySubject: {
          'github:8': { templates: 3, buildsQueued: 1, active: 1, memoryMib: 2048 },
        },
      }),
    }),
    'PUT /v1/quota/github%3A9': (req) => written('github:9', req.body),
    'PUT /v1/quota/oidc%3Aabc': (req) => written('oidc:abc', req.body),
    ...over,
  });

  it('templates owners prints one line per owner', async () => {
    const w = world(routes());
    expect(await w.run(['templates', 'owners'])).toBe(0);
    expect(w.out()).toBe(LINES);
    expect(w.cp.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/template-owners']);
    expect(await w.run(['templates', 'owners', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(OWNERS);
  });

  it('--enable writes an override for each owner with none, at the allowance printed', async () => {
    const w = world(routes());
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(0);
    expect(w.err()).toContain(`admin write to ${URL_}`);
    const calls = w.cp.calls.map((c) => `${c.method} ${c.path}`);
    expect(calls).toEqual([
      'GET /v1/policy',
      'GET /v1/template-owners',
      `PUT /v1/quota/github%3A9${ifNone}`,
      `PUT /v1/quota/oidc%3Aabc${ifNone}`,
    ]);
    // Step 5's partial write: the memory alone; a new override copies the default's counters.
    expect(w.cp.calls[2]!.body).toEqual({ memoryMib: 4224 });
    expect(w.cp.calls[3]!.body).toEqual({ memoryMib: 2176 });
    expect(w.out()).toContain(LINES);
    expect(w.out()).toContain(
      `github:9: the default -> templates 100, builds queued 10, active 8, memoryMib 4224 (policy ${POLICY}, record ${REC})\n`,
    );
    expect(w.out()).toContain(
      `oidc:abc: the default -> templates 100, builds queued 10, active 8, memoryMib 2176 (policy ${POLICY}, record ${REC})\n`,
    );
  });

  it('--enable skips an owner with an override and one needing 0', async () => {
    const w = world(routes());
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(0);
    expect(w.out()).toContain('github:7: nothing to enable\n');
    expect(w.out()).toContain('github:8: has an override; not changed\n');
    expect(w.cp.calls.some((c) => c.path.startsWith('/v1/quota/github%3A7'))).toBe(false);
    expect(w.cp.calls.some((c) => c.path.startsWith('/v1/quota/github%3A8'))).toBe(false);
    expect(await w.run(['templates', 'owners', '--enable', '--json'])).toBe(0);
    const j = JSON.parse(w.out());
    expect(j.owners).toEqual(OWNERS.owners);
    expect(j.enable.map((e: { owner: string; result: string }) => [e.owner, e.result])).toEqual([
      ['github:7', 'nothing_to_enable'],
      ['github:8', 'has_override'],
      ['github:9', 'written'],
      ['oidc:abc', 'written'],
    ]);
  });

  it('--enable skips an owner whose default allowance already covers it (above or equal), writes one below', async () => {
    const own = (owner: string, neededMib: number, limitMib: number) => ({
      owner,
      templates: [
        { id: `${owner.slice(-1)}t`, kind: 'personal', buildId: BUILD_ID, costMib: neededMib },
      ],
      neededMib,
      allowance: { limitMib, source: 'default' },
    });
    const body = {
      owners: [
        own('github:1', 2048, 4096),
        own('github:2', 2048, 2048),
        own('github:3', 2048, 1024),
      ],
    };
    const w = world(
      routes({
        'GET /v1/template-owners': () => ({ status: 200, body }),
        'PUT /v1/quota/github%3A3': (req) => written('github:3', req.body),
      }),
    );
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(0);
    expect(w.out()).toContain('github:1: allowance 4096 MiB (default) covers it; not changed\n');
    expect(w.out()).toContain('github:2: allowance 2048 MiB (default) covers it; not changed\n');
    expect(w.cp.calls.filter((c) => c.method === 'PUT').map((c) => c.path)).toEqual([
      `/v1/quota/github%3A3${ifNone}`,
    ]);
    expect(w.cp.calls.at(-1)!.body).toEqual({ memoryMib: 2048 });
    expect(await w.run(['templates', 'owners', '--enable', '--json'])).toBe(0);
    const j = JSON.parse(w.out());
    expect(j.enable.map((e: { owner: string; result: string }) => [e.owner, e.result])).toEqual([
      ['github:1', 'covered'],
      ['github:2', 'covered'],
      ['github:3', 'written'],
    ]);
  });

  it('--enable reports a quota_changed owner, writes the rest, and exits 1', async () => {
    const w = world(
      routes({
        'PUT /v1/quota/github%3A9': () => ({
          status: 409,
          body: { error: 'quota_changed', message: "github:9's quota changed since it was read" },
        }),
      }),
    );
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(1);
    expect(w.out()).toContain('github:9: changed by someone else since the read; not written\n');
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'PUT',
      path: `/v1/quota/oidc%3Aabc${ifNone}`,
    });
    expect(w.out()).toContain(
      'oidc:abc: the default -> templates 100, builds queued 10, active 8, memoryMib 2176 ',
    );
  });

  it('--enable falls back to memoryMib N when the answer carries no quota', async () => {
    const w = world(
      routes({
        'PUT /v1/quota/github%3A9': () => ({
          status: 200,
          body: {
            target: 'github:9',
            subject: 'github:1',
            before: null,
            policy: POLICY,
            record: REC,
          },
        }),
      }),
    );
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(0);
    expect(w.out()).toContain(
      `github:9: the default -> memoryMib 4224 (policy ${POLICY}, record ${REC})\n`,
    );
  });

  it('--enable goes on after a failed write, reports it, and exits 1', async () => {
    const w = world(
      routes({
        'PUT /v1/quota/github%3A9': () => ({
          status: 403,
          body: { error: 'forbidden', message: 'admins only' },
        }),
      }),
    );
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(1);
    expect(w.out()).toContain('github:9: not written (forbidden: admins only)\n');
    // The owner after it is still written.
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'PUT',
      path: `/v1/quota/oidc%3Aabc${ifNone}`,
    });
    expect(w.out()).toContain('oidc:abc: the default -> ');
  });

  it('--enable --json records a failed write and the writes after it', async () => {
    const w = world(
      routes({
        'PUT /v1/quota/github%3A9': () => ({
          status: 403,
          body: { error: 'forbidden', message: 'admins only' },
        }),
      }),
    );
    expect(await w.run(['templates', 'owners', '--enable', '--json'])).toBe(1);
    const j = JSON.parse(w.out());
    expect(j.owners).toEqual(OWNERS.owners);
    expect(j.enable.map((e: { owner: string; result: string }) => [e.owner, e.result])).toEqual([
      ['github:7', 'nothing_to_enable'],
      ['github:8', 'has_override'],
      ['github:9', 'failed'],
      ['oidc:abc', 'written'],
    ]);
    expect(j.enable[2]).toEqual({ owner: 'github:9', result: 'failed', error: 'forbidden' });
  });

  it("--enable refuses another deployment's login, before any read or write", async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const other = `${b64({ alg: 'EdDSA' })}.${b64({ iss: 'sh-control-plane', sub: 'github:1' })}.sig`;
    const w = world(
      routes({
        'GET /v1/discovery': () => ({ status: 200, body: { profile: 'sandbox' } }),
      }),
    );
    saveAuth(sbxPaths(w.paths), { ...LOGIN, apiToken: other });
    expect(await w.run(['templates', 'owners', '--enable'])).toBe(1);
    expect(w.err()).toContain("refused: the login was issued by 'sh-control-plane'");
    expect(w.cp.calls.map((c) => c.path)).toEqual(['/v1/discovery']);
  });

  it('--enable only applies to templates owners', async () => {
    const w = world({});
    expect(await w.run(['templates', 'list', '--enable'])).toBe(2);
    expect(w.err()).toContain('--enable only applies to templates owners');
    expect(await w.run(['list', '--enable'])).toBe(2);
    expect(await w.run(['templates', 'owners', 'github:9'])).toBe(2);
    expect(w.err()).toContain('templates owners takes no argument');
    expect(w.cp.calls).toEqual([]);
  });
});

describe('sbx policy: the targeted verbs (#1393; admins)', () => {
  const READ = policyView().digest;
  const NEW = `sha256:${'f'.repeat(64)}`;
  const REC = `sha256:${'9'.repeat(64)}`;
  const GATE = `sha256:${'a'.repeat(64)}`;
  const OTHER_GATE = `sha256:${'c'.repeat(64)}`;
  /** A control plane with the dry run and the write; `over` changes the policy it serves. */
  const cpWith = (
    over: Record<string, unknown> = {},
    handlers: { dry?: Handler; put?: Handler } = {},
  ) =>
    world({
      'GET /v1/policy': () => ({ status: 200, body: policyView(over) }),
      'POST /v1/policy/dry-run':
        handlers.dry ??
        ((req) => ({
          status: 200,
          body: { dryRun: true, policy: req.body, digest: NEW },
        })),
      'PUT /v1/policy':
        handlers.put ??
        ((req) => ({ status: 200, body: { policy: req.body, digest: NEW, record: REC } })),
    });
  const puts = (w: ReturnType<typeof world>) => w.cp.calls.filter((r) => r.method === 'PUT');
  const dries = (w: ReturnType<typeof world>) =>
    w.cp.calls.filter((r) => r.method === 'POST' && r.path.startsWith('/v1/policy/dry-run'));
  /** The one write's body, checked to be a compare-and-set on the digest read. */
  const written = (w: ReturnType<typeof world>) => {
    const p = puts(w);
    expect(p).toHaveLength(1);
    expect(p[0]!.path).toBe(`/v1/policy?expect=${encodeURIComponent(READ)}`);
    return p[0]!.body as SbxPolicyView['policy'];
  };
  const file = (doc: unknown) => {
    const f = join(mkdtempSync(join(tmpdir(), 'sbx-policy-')), 'doc.json');
    writeFileSync(f, typeof doc === 'string' ? doc : JSON.stringify(doc));
    return f;
  };

  it('trust add: the dry run, then the write with ?expect=, and the new digest and record', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'trust', 'add', GATE])).toBe(0);
    expect(written(w)).toEqual(policyView({ trustedGateRecords: [GATE] }).policy);
    expect(dries(w)[0]!.path).toBe(`/v1/policy/dry-run?expect=${encodeURIComponent(READ)}`);
    expect(w.out()).toBe(
      `trustedGateRecords: + ${GATE}\n` +
        `control plane check: would apply, digest ${NEW}\n` +
        `policy written: digest ${NEW}, record ${REC}\n`,
    );
    expect(w.err()).toContain(`admin write to ${URL_}`);
  });

  it('trust add of a record already trusted: no change, nothing sent', async () => {
    const w = cpWith({ trustedGateRecords: [GATE] });
    expect(await w.run(['policy', 'trust', 'add', GATE])).toBe(0);
    expect(w.err()).toContain(`no change: the policy already trusts ${GATE}; nothing to write`);
    expect(dries(w)).toEqual([]);
    expect(puts(w)).toEqual([]);
  });

  it('trust remove: shows the builds that would turn private and writes only with --yes', async () => {
    const dry: Handler = (req) => ({
      status: 200,
      body: {
        dryRun: true,
        policy: req.body,
        digest: NEW,
        narrowed: [{ template: 'team-py', buildId: BUILD_ID }],
      },
    });
    const w = cpWith({ trustedGateRecords: [GATE, OTHER_GATE] }, { dry });
    expect(await w.run(['policy', 'trust', 'remove', GATE])).toBe(0);
    expect(w.out()).toBe(
      `trustedGateRecords: - ${GATE}\n` +
        `control plane check: would apply, digest ${NEW}\n` +
        `  would turn private: team-py build ${BUILD_ID}\n`,
    );
    expect(w.err()).toContain('run again with --yes to write it');
    expect(puts(w)).toEqual([]);
    expect(await w.run(['policy', 'trust', 'remove', GATE, '--yes'])).toBe(0);
    expect(written(w).trustedGateRecords).toEqual([OTHER_GATE]);
  });

  it('trust remove: refused while a system-wide template depends on the record, --yes or not', async () => {
    const dry: Handler = () => ({
      status: 409,
      body: {
        error: 'system_wide',
        message:
          'removing that trust would make system-wide template team-py self-attested: demote it first',
      },
    });
    const w = cpWith({ trustedGateRecords: [GATE] }, { dry });
    expect(await w.run(['policy', 'trust', 'remove', GATE, '--yes'])).toBe(1);
    expect(w.err()).toContain('the control plane would refuse this write (system_wide)');
    expect(w.err()).toContain('demote it first');
    expect(puts(w)).toEqual([]);
  });

  it('trust remove of a record not trusted: refused, nothing sent', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'trust', 'remove', GATE, '--yes'])).toBe(1);
    expect(w.err()).toContain(`nothing written: the policy does not trust ${GATE}`);
    expect(dries(w)).toEqual([]);
    expect(puts(w)).toEqual([]);
  });

  it('trust: its help states the swap rule; a malformed SHA is a usage error', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'trust', '--help'])).toBe(0);
    expect(w.out().replace(/\s+/g, ' ')).toContain(
      'add the new record first, then remove the old one',
    );
    expect(await w.run(['policy', 'trust', 'add', 'abc'])).toBe(2);
    expect(w.err()).toContain("a gate record's sha256, 'sha256:<64 hex>'");
    expect(await w.run(['policy', 'trust', 'add'])).toBe(2);
    expect(await w.run(['policy', 'trust', 'drop', GATE])).toBe(2);
    expect(w.cp.calls).toEqual([]);
  });

  it('a policy changed between the read and the write: nothing written, exit 1', async () => {
    const w = cpWith(
      {},
      {
        put: () => ({
          status: 409,
          body: { error: 'policy_changed', message: 'the policy changed', digest: NEW },
        }),
      },
    );
    expect(await w.run(['policy', 'trust', 'add', GATE])).toBe(1);
    expect(w.err()).toContain(
      `nothing written: the policy changed since it was read (read ${READ}, now ${READ}): run the command again`,
    );
    expect(puts(w)).toHaveLength(1);
  });

  it('a widening refused for an admin by API grant is printed as the control plane gave it', async () => {
    const dry: Handler = () => ({
      status: 403,
      body: {
        error: 'forbidden',
        message:
          'widening trustedGateRecords requires an admin named in the settings (SH_ADMIN_SUBJECTS)',
      },
    });
    const w = cpWith({}, { dry });
    expect(await w.run(['policy', 'trust', 'add', GATE])).toBe(1);
    expect(w.err()).toContain(
      'widening trustedGateRecords requires an admin named in the settings',
    );
    expect(puts(w)).toEqual([]);
  });

  it('--dry-run on a verb: the check alone; --yes only for apply and trust remove', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'registry', 'add', 'ghcr.io', '--dry-run'])).toBe(0);
    expect(w.out()).toContain(`control plane check: would apply, digest ${NEW}`);
    expect(w.err()).toContain('dry run: no policy stored or changed, no audit entry');
    expect(puts(w)).toEqual([]);
    const calls = w.cp.calls.length;
    expect(await w.run(['policy', 'registry', 'add', 'ghcr.io', '--yes'])).toBe(2);
    expect(w.err()).toContain(
      '--yes only applies to policy apply, policy trust remove and credentials grant --only',
    );
    expect(await w.run(['policy', 'trust', 'remove', GATE, '--yes', '--dry-run'])).toBe(2);
    expect(await w.run(['policy', 'maintenance', 'on', '--verbose'])).toBe(2);
    expect(await w.run(['policy', 'maintenance', 'on', '--expect', READ])).toBe(2);
    expect(await w.run(['policy', 'frob'])).toBe(2);
    expect(w.err()).toContain("unknown policy command 'frob'");
    expect(w.cp.calls.length).toBe(calls);
  });

  it('--json: the changes, the check and the write', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'maintenance', 'on', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toMatchObject({
      written: true,
      changes: ['maintenance: added true'],
      check: { verdict: 'apply', digest: NEW },
      digest: NEW,
      record: REC,
    });
  });

  it('registry add and remove; a removed registry takes its repository list with it', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'registry', 'add', 'ghcr.io'])).toBe(0);
    expect(written(w).allowedRegistries).toEqual(['<default>', 'ghcr.io']);
    const w2 = cpWith({ allowedRegistries: ['<default>', 'GHCR.io'] });
    expect(await w2.run(['policy', 'registry', 'add', 'ghcr.io'])).toBe(0);
    expect(w2.err()).toContain('no change: ghcr.io is already an allowed registry');
    expect(puts(w2)).toEqual([]);
    const w3 = cpWith({
      allowedRegistries: ['<default>', 'docker.io'],
      allowedRepositories: { 'docker.io': ['library/python'], '<default>': ['team/*'] },
    });
    expect(await w3.run(['policy', 'registry', 'remove', 'docker.io'])).toBe(0);
    expect(w3.out()).toContain('allowedRegistries: - docker.io\n');
    expect(w3.out()).toContain('allowedRepositories.docker.io: removed\n');
    const body = written(w3);
    expect(body.allowedRegistries).toEqual(['<default>']);
    expect(body.allowedRepositories).toEqual({ '<default>': ['team/*'] });
    const w4 = cpWith();
    expect(await w4.run(['policy', 'registry', 'remove', 'ghcr.io'])).toBe(1);
    expect(w4.err()).toContain('nothing written: ghcr.io is not an allowed registry');
    expect(puts(w4)).toEqual([]);
  });

  it('repo add and remove: the registry must be allowed, and its last repository stays', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'repo', 'add', 'docker.io', 'library/python'])).toBe(1);
    expect(w.err()).toContain(
      'docker.io is not an allowed registry: add it first (mocactl sbx policy registry add docker.io)',
    );
    expect(puts(w)).toEqual([]);
    // A registry with no list allowed every repository: the first one narrows it.
    const w2 = cpWith({ allowedRegistries: ['<default>', 'docker.io'] });
    expect(await w2.run(['policy', 'repo', 'add', 'docker.io', 'library/python'])).toBe(0);
    expect(w2.err()).toContain(
      'note: docker.io had no repository list (every repository allowed): now only the ones listed',
    );
    expect(written(w2).allowedRepositories).toEqual({ 'docker.io': ['library/python'] });
    const listed = {
      allowedRegistries: ['docker.io'],
      allowedRepositories: { 'docker.io': ['a/b', 'c/*'] },
    };
    const w3 = cpWith(listed);
    expect(await w3.run(['policy', 'repo', 'add', 'Docker.IO', 'x/y'])).toBe(0);
    expect(written(w3).allowedRepositories).toEqual({ 'docker.io': ['a/b', 'c/*', 'x/y'] });
    const w4 = cpWith(listed);
    expect(await w4.run(['policy', 'repo', 'remove', 'docker.io', 'a/b'])).toBe(0);
    expect(written(w4).allowedRepositories).toEqual({ 'docker.io': ['c/*'] });
    const w5 = cpWith({
      allowedRegistries: ['docker.io'],
      allowedRepositories: { 'docker.io': ['a/b'] },
    });
    expect(await w5.run(['policy', 'repo', 'remove', 'docker.io', 'a/b'])).toBe(1);
    expect(w5.err()).toContain("a/b is docker.io's last listed repository");
    expect(puts(w5)).toEqual([]);
    const w6 = cpWith(listed);
    expect(await w6.run(['policy', 'repo', 'remove', 'docker.io', 'q/r'])).toBe(1);
    expect(w6.err()).toContain("nothing written: q/r is not in docker.io's repository list");
    expect(await w6.run(['policy', 'repo', 'add', 'docker.io'])).toBe(2);
  });

  it('default-profile: its help, the change, and a warning for a profile that requires no X rule', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'default-profile', '--help'])).toBe(0);
    expect(w.out().replace(/\s+/g, ' ')).toContain('without --profile uses this profile');
    expect(w.out().replace(/\s+/g, ' ')).toContain('base requires no X rule');
    expect(await w.run(['policy', 'default-profile', 'benchmark'])).toBe(0);
    expect(w.out()).toContain('defaultProfile: "base" -> "benchmark"\n');
    expect(written(w).defaultProfile).toBe('benchmark');
    expect(w.err()).not.toContain('warning');
    const w2 = cpWith({ defaultProfile: 'benchmark' });
    expect(await w2.run(['policy', 'default-profile', 'base'])).toBe(0);
    expect(w2.err()).toContain('warning: profile base requires no X rule');
    expect(written(w2).defaultProfile).toBe('base');
    const w3 = cpWith();
    expect(await w3.run(['policy', 'default-profile', 'nope'])).toBe(1);
    expect(w3.err()).toContain('nothing written: no profile nope (mocactl sbx policy lists them)');
    expect(await w3.run(['policy', 'default-profile', 'base'])).toBe(0);
    expect(w3.err()).toContain('no change: base is already the default profile');
    expect(puts(w3)).toEqual([]);
  });

  it('maintenance on and off', async () => {
    const w = cpWith();
    expect(await w.run(['policy', 'maintenance', 'on'])).toBe(0);
    expect(written(w).maintenance).toBe(true);
    const w2 = cpWith({ maintenance: true });
    expect(await w2.run(['policy', 'maintenance', 'off'])).toBe(0);
    expect(w2.out()).toContain('maintenance: true -> false\n');
    expect(written(w2).maintenance).toBe(false);
    const w3 = cpWith();
    expect(await w3.run(['policy', 'maintenance', 'off'])).toBe(0);
    expect(w3.err()).toContain('no change: maintenance is already off');
    expect(puts(w3)).toEqual([]);
    expect(await w3.run(['policy', 'maintenance', 'maybe'])).toBe(2);
    expect(await w3.run(['policy', 'maintenance', '--help'])).toBe(0);
    expect(w3.out().replace(/\s+/g, ' ')).toContain('refuses only new sandboxes and activations');
  });

  it('profile set NAME --file: adds or replaces one profile', async () => {
    const small = {
      requires: [],
      envelope: { maxGuestMb: 2048, maxVcpus: 1, maxWorkspaceMb: 4096 },
    };
    const w = cpWith();
    expect(await w.run(['policy', 'profile', 'set', 'team-small', '--file', file(small)])).toBe(0);
    expect(w.out()).toContain(
      'profiles.team-small: added {"envelope":{"maxGuestMb":2048,"maxVcpus":1,"maxWorkspaceMb":4096},"requires":[]}\n',
    );
    expect(written(w).profiles).toEqual({ ...policyView().policy.profiles, 'team-small': small });
    const w2 = cpWith();
    const narrower = {
      requires: [],
      envelope: { maxGuestMb: 8192, maxVcpus: 8, maxWorkspaceMb: 16_384 },
    };
    expect(await w2.run(['policy', 'profile', 'set', 'base', '--file', file(narrower)])).toBe(0);
    expect(w2.out()).toContain('profiles.base.envelope.maxGuestMb: 16384 -> 8192\n');
    expect(await w2.run(['policy', 'profile', 'set', 'base'])).toBe(2);
    expect(w2.err()).toContain('policy profile set needs --file PROFILE.json');
    expect(
      await w2.run(['policy', 'profile', 'set', 'base', '--file', file({ envelope: 1 })]),
    ).toBe(2);
    expect(w2.err()).toContain('is not a profile');
    expect(await w2.run(['policy', 'trust', 'add', GATE, '--file', file(small)])).toBe(2);
    expect(w2.err()).toContain('--file only applies to policy apply and policy profile set');
  });

  it('edit: opens the policy read in the editor, then applies it with the digest it read', async () => {
    const w = cpWith();
    const seen: string[] = [];
    const editor = (f: string) => {
      const doc = JSON.parse(readFileSync(f, 'utf8'));
      seen.push(doc.digest);
      doc.policy.maintenance = true;
      writeFileSync(f, JSON.stringify(doc));
      return 0;
    };
    expect(await w.run(['policy', 'edit'], { editor })).toBe(0);
    expect(seen).toEqual([READ]);
    expect(written(w)).toEqual(policyView({ maintenance: true }).policy);
    expect(w.out()).toContain('maintenance: added true\n');
    // Left as it was: nothing to write.
    const w2 = cpWith();
    expect(await w2.run(['policy', 'edit'], { editor: () => 0 })).toBe(0);
    expect(w2.err()).toContain('no change: the edited policy is the stored one; nothing to write');
    expect(puts(w2)).toEqual([]);
    // --dry-run: the check alone.
    const w3 = cpWith();
    expect(await w3.run(['policy', 'edit', '--dry-run'], { editor })).toBe(0);
    expect(dries(w3)).toHaveLength(1);
    expect(puts(w3)).toEqual([]);
  });

  it('edit: an editor that cannot start, or an edit that is not a policy, writes nothing and keeps the file', async () => {
    const w = cpWith();
    const missing = () => {
      throw new Error('could not start editor "nope": spawnSync nope ENOENT');
    };
    expect(await w.run(['policy', 'edit'], { editor: missing })).toBe(1);
    expect(w.err()).toContain('nothing written: could not start editor "nope"');
    expect(puts(w)).toEqual([]);
    const w2 = cpWith();
    let kept = '';
    const broken = (f: string) => {
      kept = f;
      writeFileSync(f, '{ not json');
      return 0;
    };
    expect(await w2.run(['policy', 'edit'], { editor: broken })).toBe(1);
    expect(w2.err()).toContain(`nothing written: cannot read --file ${kept}`);
    expect(w2.err()).toContain(`your edit is kept in ${kept}`);
    expect(readFileSync(kept, 'utf8')).toBe('{ not json');
    expect(puts(w2)).toEqual([]);
    expect(await w2.run(['policy', 'edit', 'extra'], { editor: broken })).toBe(2);
  });
  /** An editor that turns maintenance on, saving the file's path in `at.file`. */
  const maintenanceOn =
    (at: { file: string }, status = 0) =>
    (f: string) => {
      at.file = f;
      const doc = JSON.parse(readFileSync(f, 'utf8'));
      doc.policy.maintenance = true;
      writeFileSync(f, JSON.stringify(doc));
      return status;
    };

  it('edit --dry-run: the check alone, and the edit is kept with how to apply it', async () => {
    const w = cpWith();
    const at = { file: '' };
    expect(await w.run(['policy', 'edit', '--dry-run'], { editor: maintenanceOn(at) })).toBe(0);
    expect(dries(w)).toHaveLength(1);
    expect(puts(w)).toEqual([]);
    expect(w.err()).toContain(
      `your edit is kept in ${at.file}: write it with mocactl sbx policy apply --file ${at.file} --yes`,
    );
    expect(JSON.parse(readFileSync(at.file, 'utf8'))).toMatchObject({
      digest: READ,
      policy: { maintenance: true },
    });
    // The kept file applies as it is: its digest is the one read.
    expect(await w.run(['policy', 'apply', '--file', at.file, '--yes'])).toBe(0);
    expect(written(w).maintenance).toBe(true);
  });

  it('edit: an editor that exits non-zero cancels the write and keeps the file', async () => {
    const w = cpWith();
    const at = { file: '' };
    expect(await w.run(['policy', 'edit'], { editor: maintenanceOn(at, 1) })).toBe(1);
    expect(w.err()).toContain(
      `nothing written: the editor exited 1 (your edit is kept in ${at.file})`,
    );
    expect(dries(w)).toEqual([]);
    expect(puts(w)).toEqual([]);
    expect(JSON.parse(readFileSync(at.file, 'utf8')).policy.maintenance).toBe(true);
  });

  it('edit: a policy changed between the read and the write keeps the edit, to redo on the new one', async () => {
    const w = cpWith(
      {},
      {
        put: () => ({
          status: 409,
          body: { error: 'policy_changed', message: 'the policy changed', digest: NEW },
        }),
      },
    );
    const at = { file: '' };
    expect(await w.run(['policy', 'edit'], { editor: maintenanceOn(at) })).toBe(1);
    expect(w.err()).toContain(
      `nothing written: the policy changed since it was read (read ${READ}, now ${READ}): run ` +
        `policy edit again and redo the change (your edit is kept in ${at.file})`,
    );
    expect(w.err()).not.toContain('run the command again');
    expect(JSON.parse(readFileSync(at.file, 'utf8')).policy.maintenance).toBe(true);
    // Changed while the editor was open: seen at the second read, nothing sent.
    let reads = 0;
    const w2 = world({
      'GET /v1/policy': () => ({
        status: 200,
        body: { ...policyView(), digest: reads++ === 0 ? READ : NEW },
      }),
    });
    expect(await w2.run(['policy', 'edit'], { editor: maintenanceOn(at) })).toBe(1);
    expect(w2.err()).toContain(
      `(read ${READ}, now ${NEW}): run policy edit again and redo the change (your edit is kept in ${at.file})`,
    );
    expect(w2.cp.calls.filter((r) => r.method !== 'GET')).toEqual([]);
  });
});

describe('templates build --replicas and the replica column (host failover plan 5 D2, D11)', () => {
  const H0 = 'b-00000000000000000000000000';
  const H1 = 'b-11111111111111111111111111';
  const R0 = `sha256:${'0'.repeat(64)}`;
  const R1 = `sha256:${'1'.repeat(64)}`;
  const replicasAnswer = {
    templateId: 'default',
    buildId: null,
    build: `/v1/templates/default/builds/${H0}`,
    status: 'queued',
    replicas: [
      {
        replica: 0,
        handle: H0,
        buildId: null,
        build: `/v1/templates/default/builds/${H0}`,
        status: 'queued',
      },
      { replica: 1, handle: H1, buildId: R1, build: R1, status: 'registered', reused: true },
    ],
  };
  const specFile = () => {
    const { id: _id, ...spec } = SPEC;
    return files({ 'spec.json': spec })['spec.json']!;
  };

  it('build ID --replicas N --hosts A,B: sends replicas with the hosts, and lists every replica', async () => {
    const w = world({
      'POST /v1/templates/default/builds': () => ({ status: 202, body: replicasAnswer }),
    });
    const spec = specFile();
    expect(
      await w.run([
        'templates',
        'build',
        'default',
        '--spec',
        spec,
        '--replicas',
        '2',
        '--hosts',
        'hf5-a,hf5-b',
      ]),
    ).toBe(0);
    expect(w.cp.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/v1/templates/default/builds',
      body: { id: 'default', image: IMAGE, replicas: { n: 2, hosts: ['hf5-a', 'hf5-b'] } },
    });
    expect(w.out()).toBe(
      `default replica 0 ${H0} queued\n` +
        `default replica 1 ${R1} registered (reused: the same inputs as this build)\n`,
    );
    // No --hosts: n alone (the control plane picks the hosts).
    expect(await w.run(['templates', 'build', 'default', '--spec', spec, '--replicas', '3'])).toBe(
      0,
    );
    expect(w.cp.calls.at(-1)!.body).toMatchObject({ replicas: { n: 3 } });
    expect((w.cp.calls.at(-1)!.body as { replicas: object }).replicas).toEqual({ n: 3 });
    expect(
      await w.run(['templates', 'build', 'default', '--spec', spec, '--replicas', '2', '--json']),
    ).toBe(0);
    expect(JSON.parse(w.out())).toEqual(replicasAnswer);
  });

  it('templates create takes --replicas too (one spec)', async () => {
    const f = files({ 'spec.json': SPEC });
    const w = world({ 'POST /v1/templates': () => ({ status: 202, body: QUEUED }) });
    expect(await w.run(['templates', 'create', '--spec', f['spec.json']!, '--replicas', '1'])).toBe(
      0,
    );
    expect(w.cp.calls.at(-1)!.body).toMatchObject({ id: 'my-python', replicas: { n: 1 } });
  });

  it('usage: --replicas 1 to 8, --hosts needs it and names N distinct host ids, one spec', async () => {
    const spec = specFile();
    const f = files({ 'a.json': SPEC, 'b.json': { ...SPEC, id: 'other' } });
    const w = world({});
    for (const [argv, msg] of [
      [['--replicas', '0'], /--replicas must be a whole number, 1 to 8/],
      [['--replicas', '9'], /--replicas must be a whole number, 1 to 8/],
      [['--replicas', 'two'], /--replicas must be a whole number, 1 to 8/],
      [['--hosts', 'hf5-a'], /--hosts needs --replicas N/],
      [['--replicas', '2', '--hosts', 'hf5-a'], /--hosts names 1 host for 2 replicas/],
      [['--replicas', '2', '--hosts', 'hf5-a,hf5-a'], /--hosts names hf5-a twice/],
      [['--replicas', '1', '--hosts', 'HF5_A'], /--hosts: 'HF5_A' is not a host id/],
    ] as const) {
      w.io.errs.length = 0;
      expect(
        await w.run(['templates', 'build', 'default', '--spec', spec, ...argv]),
        argv.join(' '),
      ).toBe(2);
      expect(w.err()).toMatch(msg);
    }
    expect(
      await w.run([
        'templates',
        'create',
        '--spec',
        f['a.json']!,
        '--spec',
        f['b.json']!,
        '--replicas',
        '2',
      ]),
    ).toBe(2);
    expect(w.err()).toMatch(/--replicas makes one template's replica set: give one --spec/);
    expect(
      await w.run([
        'templates',
        'build',
        'default',
        '--spec',
        spec,
        '--replicas',
        '2',
        '--dry-run',
      ]),
    ).toBe(2);
    expect(w.err()).toMatch(/--dry-run checks one build's inputs: it takes no --replicas/);
    expect(await w.run(['templates', 'show', 'default', '--replicas', '2'])).toBe(2);
    expect(w.err()).toMatch(/--replicas only applies to templates create and build/);
    expect(w.cp.calls).toEqual([]);
  });

  it("templates show: a REPLICA column, and each replica's owner host from the admin view", async () => {
    const detail = template({
      id: 'default',
      owner: null,
      visibility: 'deployment',
      tags: { default: BUILD_ID },
      builds: [
        build({ buildId: R0, tags: [], replica: 0, readiness: 'active' }),
        build({ buildId: R1, tags: [], replica: 1, readiness: 'active' }),
        build({ buildId: BUILD_ID }),
      ],
    });
    const view = {
      replicaSets: [
        {
          template: 'default',
          coLocated: false,
          members: [
            { buildId: R0, replica: 0, worker: 'sbx_default_000000000000', owner: 'hf5-a' },
            { buildId: R1, replica: 1, worker: 'sbx_default_111111111111', owner: null },
          ],
        },
      ],
    };
    const w = world({
      'GET /v1/templates/default': () => ({ status: 200, body: detail }),
      'GET /v1/admin/failover': () => ({ status: 200, body: view }),
    });
    expect(await w.run(['templates', 'show', 'default'])).toBe(0);
    const lines = w.out().split('\n');
    expect(lines.find((l) => l.includes('BUILD'))).toMatch(
      /BUILD +STATUS +CREATED +READINESS +TAGS +REPLICA +OWNER$/,
    );
    expect(lines.find((l) => l.includes(R0))).toMatch(/active +- +0 +hf5-a$/);
    expect(lines.find((l) => l.includes(R1))).toMatch(/active +- +1 +-$/);
    expect(lines.find((l) => l.includes(BUILD_ID))).toMatch(/default +- +-$/);
    // --build: that replica's row, with its owner too.
    const one = world({
      [`GET /v1/templates/default/builds/${encodeURIComponent(R0)}`]: () => ({
        status: 200,
        body: build({ buildId: R0, tags: [], replica: 0 }),
      }),
      'GET /v1/admin/failover': () => ({ status: 200, body: view }),
    });
    expect(await one.run(['templates', 'show', 'default', '--build', R0])).toBe(0);
    expect(one.out().split('\n')[0]).toMatch(/TAGS +REPLICA +OWNER$/);
    expect(one.out().split('\n')[1]).toMatch(/- +0 +hf5-a$/);
    // --json: the template as answered, no view read.
    const calls = w.cp.calls.length;
    expect(await w.run(['templates', 'show', 'default', '--json'])).toBe(0);
    expect(JSON.parse(w.out())).toEqual(detail);
    expect(w.cp.calls.slice(calls).map((c) => c.path)).toEqual(['/v1/templates/default']);
  });

  it('templates show: no OWNER column for a caller the view refuses, and no view read without replicas', async () => {
    const detail = template({
      id: 'default',
      builds: [build({ buildId: R0, replica: 0 }), build({ buildId: R1, replica: 1, tags: [] })],
    });
    const w = world({
      'GET /v1/templates/default': () => ({ status: 200, body: detail }),
      'GET /v1/admin/failover': () => ({ status: 403, body: { error: 'forbidden' } }),
      'GET /v1/templates/my-python': () => ({ status: 200, body: template() }),
    });
    expect(await w.run(['templates', 'show', 'default'])).toBe(0);
    const header = w
      .out()
      .split('\n')
      .find((l) => l.includes('BUILD'))!;
    expect(header).toMatch(/TAGS +REPLICA$/);
    expect(w.err()).toBe('');
    expect(await w.run(['templates', 'show', 'my-python'])).toBe(0);
    expect(w.out()).not.toContain('REPLICA');
    expect(w.cp.calls.filter((c) => c.path === '/v1/admin/failover')).toHaveLength(1);
  });
});
