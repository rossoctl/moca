import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { SelectList, type ListItem } from '../src/views/SelectList.js';
import { KEY, withTheme } from './helpers/ink.js';
import { until, typed as typeKey } from './helpers/until.js';

const items: ListItem<string>[] = [
  { key: 'a', label: 'Fix payment bug', detail: '3h ago', value: 'a' },
  { key: 'b', label: 'Refactor auth', detail: '1d ago', value: 'b' },
  { key: 'c', label: 'Write docs', value: 'c' },
];

function setup(props: Partial<Parameters<typeof SelectList<string>>[0]> = {}) {
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  const r = render(
    withTheme(
      <SelectList
        items={items}
        onSelect={onSelect}
        onCancel={onCancel}
        filter="slash"
        {...props}
      />,
    ),
  );
  // A key that moves the cursor or edits the filter repaints: wait for that frame before the next
  // key, which is otherwise handled against the state from before this one.
  const typed = (key: string) => typeKey(r, key);
  const called = (fn: { mock: { calls: unknown[] } }) =>
    until(() => fn.mock.calls.length > 0, r.lastFrame);
  const shown = (text: string) => until(() => (r.lastFrame() ?? '').includes(text), r.lastFrame);
  return { ...r, onSelect, onCancel, typed, called, shown };
}

describe('SelectList', () => {
  it('moves with the arrows and selects with Enter', async () => {
    const { stdin, onSelect, typed, called } = setup();
    await typed(KEY.down);
    stdin.write(KEY.enter);
    await called(onSelect);
    expect(onSelect).toHaveBeenCalledWith('b');
  });

  it('starts on initialKey', async () => {
    const { stdin, onSelect, called } = setup({ initialKey: 'c' });
    stdin.write(KEY.enter);
    await called(onSelect);
    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('cancels with Esc', async () => {
    const { stdin, onCancel, called } = setup();
    stdin.write(KEY.escape);
    await called(onCancel);
  });

  it('dispatches single-letter keys to handlers in slash mode', async () => {
    const del = vi.fn();
    const { stdin, typed, called } = setup({ keys: { d: del } });
    await typed(KEY.down);
    stdin.write('d');
    await called(del);
    expect(del).toHaveBeenCalledWith('b');
  });

  it('filters after / and leaves filter mode on the first Esc', async () => {
    const { stdin, lastFrame, onCancel, typed, shown } = setup();
    await typed('/');
    stdin.write('auth');
    await until(() => !(lastFrame() ?? '').includes('Write docs'), lastFrame);
    expect(lastFrame()).toContain('Refactor auth');
    stdin.write(KEY.escape);
    await shown('Write docs'); // the filter left
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('always filters in palette mode', async () => {
    const { stdin, lastFrame, onSelect, called } = setup({ filter: 'always' });
    stdin.write('docs');
    await until(() => !(lastFrame() ?? '').includes('Refactor auth'), lastFrame);
    stdin.write(KEY.enter);
    await called(onSelect);
    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('shows emptyText and still runs key handlers with no items', async () => {
    const make = vi.fn();
    const { stdin, lastFrame, called } = setup({
      items: [],
      emptyText: 'no sessions yet',
      keys: { n: make },
    });
    expect(lastFrame()).toContain('no sessions yet');
    stdin.write('n');
    await called(make);
    expect(make).toHaveBeenCalledWith(undefined);
  });

  it('windows long lists to maxRows around the cursor', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      key: String(i),
      label: `item ${i}`,
      value: String(i),
    }));
    const { stdin, lastFrame, shown } = setup({ items: many, maxRows: 5 });
    for (let i = 0; i < 10; i++) stdin.write(KEY.down);
    await shown('item 10');
    expect(lastFrame()).not.toContain('item 0\n');
  });
});
