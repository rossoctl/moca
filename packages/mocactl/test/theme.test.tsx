import { render } from 'ink-testing-library';
import { useEffect } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DARK_TOKENS, SYSTEM_TOKENS, resolveTheme, toChalk } from '../src/theme/tokens.js';
import { SPINNER_FRAME_MS, Spinner } from '../src/views/Spinner.js';
import { withTheme } from './helpers/ink.js';
import { until } from './helpers/until.js';

describe('resolveTheme', () => {
  it('maps the system theme onto ANSI colour names and leaves text to the terminal', () => {
    const t = resolveTheme('system', {}, false);
    expect(t.tokens).toBe(SYSTEM_TOKENS);
    expect(t.tokens.error).toBe('red');
    expect(t.tokens.text).toBeUndefined();
  });

  it('uses truecolor values for the dark theme', () => {
    expect(resolveTheme('dark', {}, false).tokens.primary).toMatch(/^#[0-9a-f]{6}$/i);
    expect(DARK_TOKENS.diffAdd).toBeDefined();
  });

  it('empties every token under NO_COLOR, but ignores an empty NO_COLOR', () => {
    expect(resolveTheme('dark', { NO_COLOR: '1' }, false)).toMatchObject({
      tokens: {},
      noColor: true,
    });
    expect(resolveTheme('dark', { NO_COLOR: '' }, false).noColor).toBe(false);
  });
});

describe('toChalk', () => {
  it('is the identity for no colour and for an unknown name', () => {
    expect(toChalk(undefined)('x')).toBe('x');
    expect(toChalk('not-a-colour')('x')).toBe('x');
  });

  it('returns a function for ANSI names and hex values', () => {
    expect(typeof toChalk('red')).toBe('function');
    expect(toChalk('#ff0000')('x')).toContain('x');
  });
});

/** Its effect runs in the same commit as its siblings', so once it has, the Spinner's has too. */
function EffectsRan({ done }: { done: () => void }) {
  useEffect(done, [done]);
  return null;
}

/** The Spinner under a fake interval clock, once its mount effect has run. */
async function spinner(theme?: ReturnType<typeof resolveTheme>) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => void vi.useRealTimers());
  let ran = false;
  const r = render(
    withTheme(
      <>
        <Spinner label="waiting" />
        <EffectsRan done={() => (ran = true)} />
      </>,
      theme,
    ),
  );
  await until(() => ran);
  return r;
}

describe('Spinner', () => {
  it('renders a static ellipsis with reduced motion', async () => {
    const { lastFrame } = await spinner();
    const first = lastFrame();
    expect(first).toBe('… waiting');
    expect(vi.getTimerCount()).toBe(0); // nothing to animate it
    vi.advanceTimersByTime(3_600_000);
    expect(lastFrame()).toBe(first);
  });

  it('animates otherwise', async () => {
    const { lastFrame, unmount } = await spinner(resolveTheme('system', {}, false));
    const first = lastFrame();
    expect(vi.getTimerCount()).toBe(1);
    // Pinned, since the step below takes it from the constant: a slower frame rate still fails.
    expect(SPINNER_FRAME_MS).toBe(80);
    vi.advanceTimersByTime(SPINNER_FRAME_MS); // one frame of the spinner's interval
    await until(() => lastFrame() !== first, lastFrame);
    unmount();
  });
});
