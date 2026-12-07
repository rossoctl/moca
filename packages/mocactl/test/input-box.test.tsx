import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { InputBox } from '../src/views/InputBox.js';
import { KEY, withTheme } from './helpers/ink.js';
import { until, nextTurn, typed as typeKey } from './helpers/until.js';

function setup(over: Partial<Parameters<typeof InputBox>[0]> = {}) {
  const onSubmit = vi.fn();
  const onHelp = vi.fn();
  const r = render(
    withTheme(
      <InputBox
        active
        history={['older', 'newest']}
        onSubmit={onSubmit}
        onHelp={onHelp}
        {...over}
      />,
    ),
  );
  // Keys are handled in order, so a visible key typed after one that shows nothing is a barrier:
  // once it is on screen, the key before it has been handled.
  const shown = (text: string) => until(() => (r.lastFrame() ?? '').includes(text), r.lastFrame);
  // A key that changes the input repaints it: wait for that frame before the next key, which is
  // otherwise handled against the state from before this one.
  const typed = (key: string) => typeKey(r, key);
  return { ...r, onSubmit, onHelp, shown, typed };
}

describe('InputBox', () => {
  it('submits trimmed text on Enter and clears', async () => {
    const { stdin, lastFrame, onSubmit, shown } = setup();
    stdin.write(' hi ');
    await shown('hi');
    stdin.write(KEY.enter);
    await until(
      () => onSubmit.mock.calls.length > 0 && !(lastFrame() ?? '').includes('hi'),
      lastFrame,
    );
    expect(onSubmit).toHaveBeenCalledWith('hi');
    expect(lastFrame()).not.toContain('hi');
  });

  it('ignores Enter on an empty input', async () => {
    const { stdin, onSubmit, shown } = setup();
    stdin.write(KEY.enter);
    stdin.write('z');
    await shown('z');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('inserts a newline on alt+enter instead of submitting', async () => {
    const { stdin, lastFrame, onSubmit, shown, typed } = setup();
    stdin.write('a');
    await shown('a');
    await typed('\u001b\r');
    stdin.write('b');
    await shown('b');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).toMatch(/a[^\n]*\n[^\n]*b/);
  });

  it('inserts a pasted multi-line chunk verbatim', async () => {
    const { stdin, lastFrame, onSubmit, shown } = setup();
    stdin.write('line1\nline2');
    await shown('line2');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('line1');
    expect(lastFrame()).toContain('line2');
  });

  it('deletes with backspace', async () => {
    const { stdin, lastFrame, shown } = setup();
    stdin.write('abc');
    await shown('abc');
    stdin.write(KEY.backspace);
    await until(() => !(lastFrame() ?? '').includes('abc'), lastFrame);
    expect(lastFrame()).toContain('ab');
    expect(lastFrame()).not.toContain('abc');
  });

  it('walks history newest first with the arrow keys', async () => {
    const { stdin, shown } = setup();
    stdin.write(KEY.up);
    await shown('newest');
    stdin.write(KEY.up);
    await shown('older');
    stdin.write(KEY.down);
    await shown('newest');
  });

  it('clamps the history index so extra downs on an empty input do not strand it', async () => {
    const { stdin, shown } = setup();
    // Each down shows nothing, so it is given an event-loop turn, in which Ink commits a key's
    // update, before the next: handled against stale state, extra downs could not strand it.
    for (let i = 0; i < 3; i++) {
      stdin.write(KEY.down);
      await nextTurn();
    }
    stdin.write(KEY.up);
    await shown('newest');
  });

  it('opens help on ? in an empty input, but types ? otherwise', async () => {
    const { stdin, onHelp, shown } = setup();
    stdin.write('?');
    await until(() => onHelp.mock.calls.length > 0);
    expect(onHelp).toHaveBeenCalledTimes(1);
    stdin.write('x');
    await shown('x');
    stdin.write('?');
    await shown('x?');
    expect(onHelp).toHaveBeenCalledTimes(1);
  });

  it('ignores keys while inactive', async () => {
    const { stdin, lastFrame, onSubmit, rerender, shown } = setup({ active: false });
    stdin.write('hi');
    stdin.write(KEY.enter);
    // The barrier: made active, a key typed now shows, and nothing of the earlier ones came first.
    rerender(withTheme(<InputBox active history={[]} onSubmit={onSubmit} onHelp={vi.fn()} />));
    await until(() => stdin.listenerCount('readable') > 0);
    stdin.write('z');
    await shown('z');
    expect(lastFrame()).not.toContain('hi');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('leaves ctrl chords to the app', async () => {
    const { stdin, lastFrame, shown } = setup();
    stdin.write(KEY.ctrl('p'));
    stdin.write('z');
    await shown('z'); // typed after the chord: the chord inserted nothing before it
    expect(lastFrame()).not.toContain('pz');
    expect(lastFrame()).not.toContain('\u0010');
  });

  it('applies a prefill', async () => {
    const { lastFrame, rerender } = setup();
    rerender(
      withTheme(
        <InputBox
          active
          history={[]}
          onSubmit={vi.fn()}
          onHelp={vi.fn()}
          prefill={{ text: '/rename ', nonce: 1 }}
        />,
      ),
    );
    await until(() => (lastFrame() ?? '').includes('/rename'), lastFrame);
  });
});
