import { render } from 'ink-testing-library';
import { ApiError } from '../src/api/errors.js';
import { describe, expect, it, vi } from 'vitest';
import type { CredentialDescriptor } from '../src/api/types.js';
import { NewSessionOverlay } from '../src/views/overlays/NewSession.js';
import { credential, fakeControlPlane } from './helpers/fakes.js';
import { KEY, inputReady, withTheme } from './helpers/ink.js';
import { until, nextTurn } from './helpers/until.js';

const cpWith = (...names: string[]) =>
  fakeControlPlane({ listCredentials: async () => names.map((n) => credential(n)) });

function setup(cp = cpWith('a'), over: Partial<Parameters<typeof NewSessionOverlay>[0]> = {}) {
  const onCreate = vi.fn(() => new Promise<void>(() => undefined));
  const onBlocked = vi.fn();
  const r = render(
    withTheme(
      <NewSessionOverlay
        cp={cp}
        lastUsed={{}}
        presets={[]}
        onCreate={onCreate}
        onBlocked={onBlocked}
        onCancel={vi.fn()}
        {...over}
      />,
    ),
  );
  return { ...r, onCreate, onBlocked };
}

describe('NewSessionOverlay', () => {
  it('shows a pending config bundle as an info line', async () => {
    const { lastFrame } = setup(cpWith('a', 'b'), {
      bundle: { digest: 'sha256:' + 'a'.repeat(64), skills: 2, dropped: 1 },
    });
    await until(() => (lastFrame() ?? '').includes('config bundle sha256:aaaaaaaaaaaa'), lastFrame);
    expect(lastFrame()).toContain('2 skills, 1 dropped');
  });

  it('creates straight away with a single credential', async () => {
    const { onCreate, lastFrame } = setup();
    await until(() => onCreate.mock.calls.length > 0, lastFrame);
    expect(onCreate).toHaveBeenCalledWith(
      { credentials: { inference: 'a' } },
      { inferenceCredential: 'a' },
    );
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain('creating session');
  });

  it('routes to credentials when there is none and the server refuses a session without one', async () => {
    const { onBlocked, lastFrame } = setup(cpWith(), {
      onCreate: vi.fn(async () => {
        throw new ApiError(
          'control-plane',
          400,
          'credential_required',
          'no credential with consumer: inference',
        );
      }),
    });
    await until(() => onBlocked.mock.calls.length > 0, lastFrame);
    expect(onBlocked).toHaveBeenCalledWith('add an inference credential to start');
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it('creates a session with no credential of its own when there is none, for the operator fallback (#368)', async () => {
    const { onCreate, onBlocked, lastFrame } = setup(cpWith());
    await until(() => onCreate.mock.calls.length > 0, lastFrame);
    expect(onCreate).toHaveBeenCalledWith({}, {});
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('asks when there are several, preselecting the last used', async () => {
    const { stdin, onCreate, lastFrame } = setup(cpWith('a', 'b'), {
      lastUsed: { inferenceCredential: 'b' },
    });
    await until(
      () => (lastFrame() ?? '').includes('Inference credential') && inputReady(stdin),
      lastFrame,
    );
    expect(lastFrame()).toContain('Inference credential');
    stdin.write(KEY.enter);
    await until(() => onCreate.mock.calls.length > 0, lastFrame);
    expect(onCreate).toHaveBeenCalledWith(
      { credentials: { inference: 'b' } },
      { inferenceCredential: 'b' },
    );
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('uses a preset, and notes preset fields the client no longer knows', async () => {
    const { stdin, onCreate, lastFrame } = setup(cpWith('a', 'b'), {
      presets: [{ name: 'work', values: { inferenceCredential: 'b', unknown: 'value' } }],
    });
    await until(() => (lastFrame() ?? '').includes('work') && inputReady(stdin), lastFrame);
    expect(lastFrame()).toContain('work');
    stdin.write(KEY.enter);
    await until(() => onCreate.mock.calls.length > 0, lastFrame);
    expect(onCreate).toHaveBeenCalledWith(
      { credentials: { inference: 'b' } },
      { inferenceCredential: 'b' },
    );
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(lastFrame()).toContain('ignoring preset fields this version does not know: unknown');
  });

  it('shows a creation error', async () => {
    const onCreate = vi.fn(async () => {
      throw new Error('credential_required');
    });
    const { lastFrame } = setup(cpWith('a'), { onCreate });
    await until(() => (lastFrame() ?? '').includes('credential_required'), lastFrame);
    expect(lastFrame()).toContain('credential_required');
  });

  it('shows credential labels with escape sequences stripped', async () => {
    const hostileName = 'evil\u001b]52;c;ZXZpbA==\u0007';
    const hostileEndpoint = 'https://x\u001b[8m.example';
    const cp = fakeControlPlane({
      listCredentials: async () => [
        credential(hostileName, { endpoint: hostileEndpoint }),
        credential('b'),
      ],
    });
    const { stdin, lastFrame } = setup(cp);
    await until(() => (lastFrame() ?? '').includes('evil') && inputReady(stdin), lastFrame);
    expect(lastFrame()).not.toMatch(/\u001b|\u0007/);
    expect(lastFrame()).toContain('evil');
    expect(lastFrame()).toContain('https://x.example');
  });

  it('does not call onCreate if unmounted while credential listing is still pending', async () => {
    let resolveList: ((creds: CredentialDescriptor[]) => void) | undefined;
    const cp = fakeControlPlane({
      listCredentials: () =>
        new Promise<CredentialDescriptor[]>((resolve) => {
          resolveList = resolve;
        }),
    });
    const { unmount, onCreate } = setup(cp);
    await until(() => resolveList !== undefined);
    unmount();
    resolveList!([credential('a')]);
    // What the resolved listing sets off runs as microtasks, all of them before the next turn.
    await nextTurn();
    expect(onCreate).not.toHaveBeenCalled();
  });
});
