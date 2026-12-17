// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyToClipboard } from '../../lib/dom';
import { DataTable } from './DataTable';

vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyToClipboard: vi.fn(async () => true),
}));

beforeEach(() => {
  // Give the real virtualizer a viewport in jsdom; no replacement for sort, filter or measurement.
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(280);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  document.documentElement.dir = '';
});

const cells = () => screen.getAllByRole('cell');
const headings = () => screen.getAllByRole('columnheader');
const table = () => screen.getByRole('table', { name: 'measurements' });

it('shares proportional column tracks between the header and body with fixed row numbers', () => {
  render(
    <DataTable
      name="measurements"
      data={{ headers: ['ID', 'Notes'], rows: [['1', 'x'.repeat(80)]] }}
      showRowNumbers
    />
  );
  const [header, row] = within(table()).getAllByRole('row');
  const tracks = header?.style.gridTemplateColumns;
  expect(tracks?.match(/^\d+ch|\d+fr\b/g)).toEqual(['7ch', '6fr', '40fr']);
  expect(row?.style.gridTemplateColumns).toBe(tracks);
});

it('only mounts a viewport of rows, supports tri-state numeric sort, and keeps blanks last', () => {
  const data = {
    headers: ['Value'],
    rows: [['10'], [''], ['2'], ...Array.from({ length: 1000 }, (_, i) => [String(i + 11)])],
  };
  render(<DataTable name="measurements" data={data} />);
  expect(table().getAttribute('aria-rowcount')).toBe('1004');
  expect(cells().length).toBeLessThan(30);
  expect(cells()[0]?.textContent).toBe('10');
  const sort = within(headings()[0]!).getByRole('button', { name: 'Value' });
  fireEvent.click(sort);
  expect(headings()[0]?.getAttribute('aria-sort')).toBe('ascending');
  expect(cells()[0]?.textContent).toBe('2');
  fireEvent.click(sort);
  expect(headings()[0]?.getAttribute('aria-sort')).toBe('descending');
  expect(cells()[0]?.textContent).toBe('1010');
  fireEvent.click(sort);
  expect(headings()[0]?.getAttribute('aria-sort')).toBe('none');
  expect(
    cells()
      .slice(0, 3)
      .map((cell) => cell.textContent)
  ).toEqual(['10', '', '2']);
  expect(data.rows[0]).toEqual(['10']);
});

it('sorts mixed labels naturally, filters safely displayed text, and Escape clears before closing', async () => {
  const outsideEscape = vi.fn();
  render(
    <div onKeyDown={outsideEscape}>
      <DataTable
        name="measurements"
        data={{ headers: ['Item'], rows: [['v10'], [''], ['v2'], ['م\u202elabel']] }}
      />
    </div>
  );
  const button = screen.getByRole('button', { name: 'Item' });
  fireEvent.click(button);
  expect(
    cells()
      .map((cell) => cell.textContent)
      .filter((text) => text?.startsWith('v'))
  ).toEqual(['v2', 'v10']);
  fireEvent.click(button);
  expect(cells().at(-1)?.textContent).toBe('');
  const input = screen.getByRole('searchbox', { name: 'Filter rows…' });
  fireEvent.change(input, { target: { value: '<U+202E>' } });
  await waitFor(() => expect(cells().map((cell) => cell.textContent)).toEqual(['م<U+202E>label']));
  expect(screen.getByRole('status').textContent).toContain('Matches: 1');
  const clear = screen.getByRole('button', { name: 'Clear search' });
  act(() => clear.focus());
  expect(document.activeElement).toBe(clear);
  fireEvent.keyDown(clear, { key: 'Escape' });
  expect(document.activeElement).toBe(input);
  expect(outsideEscape).not.toHaveBeenCalled();
  await waitFor(() => expect(cells()).toHaveLength(4));
});

it('leaves modified and composing header keys alone while plain arrows move focus', () => {
  render(<DataTable name="measurements" data={{ headers: ['A', 'B'], rows: [] }} />);
  const first = screen.getByRole('button', { name: 'A' });
  const second = screen.getByRole('button', { name: 'B' });
  act(() => first.focus());
  for (const modifier of [
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(first, { key: 'ArrowLeft', ...modifier })).toBe(true);
    expect(document.activeElement).toBe(first);
  }
  expect(fireEvent.keyDown(first, { key: 'ArrowLeft' })).toBe(false);
  expect(document.activeElement).toBe(second);
});

it.each(['keyboard', 'button'])(
  'keeps %s copy feedback on the original source row after sorting',
  async (method) => {
    let finishCopy!: (success: boolean) => void;
    vi.mocked(copyToClipboard).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCopy = resolve;
      })
    );
    render(<DataTable name="measurements" data={{ headers: ['Value'], rows: [['10'], ['2']] }} />);
    const copied = screen.getByRole('cell', { name: '10' });
    const copyButton = (cell: HTMLElement) => {
      fireEvent.pointerEnter(cell);
      return within(cell).getByRole('button', { name: 'Copy value' });
    };
    const button = copyButton(copied);
    const idleIcon = button.innerHTML;
    if (method === 'keyboard') fireEvent.keyDown(copied, { key: 'Enter' });
    else fireEvent.click(button);
    expect(copyToClipboard).toHaveBeenCalledWith('10', method === 'keyboard' ? copied : button);

    fireEvent.pointerLeave(copied);
    fireEvent.click(screen.getByRole('button', { name: 'Value' }));
    await act(async () => finishCopy(true));
    const [first, second] = cells();
    expect(first?.textContent).toBe('2');
    expect(second?.textContent).toBe('10');
    expect(copyButton(first!).innerHTML).toBe(idleIcon);
    expect(copyButton(second!).innerHTML).not.toBe(idleIcon);
  }
);

it('bounds cell display without losing the original text for filtering or copying', async () => {
  const prefix = 'x'.repeat(4094);
  const value = `\u202e${prefix}🌱hidden suffix`;
  render(
    <DataTable name="measurements" data={{ headers: ['Item'], rows: [[value], ['short']] }} />
  );
  const input = screen.getByRole('searchbox', { name: 'Filter rows…' });
  fireEvent.change(input, { target: { value: 'hidden suffix' } });
  await waitFor(() => expect(cells()).toHaveLength(1));
  const cell = cells()[0]!;
  expect(cell.textContent).toBe(`<U+202E>${prefix}…`);
  fireEvent.keyDown(cell, { key: 'Enter' });
  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(value, cell));
});

it('shows line breaks in headers and cells without changing what cell copy writes', async () => {
  const value = 'first\r\n\r\n\n\rlast';
  const data = { headers: ['Line\nnotes'], rows: [[value]] };
  render(<DataTable name="measurements" data={data} />);
  expect(headings()[0]?.textContent).toBe('Line ↵ notes');
  const cell = cells()[0]!;
  expect(cell.textContent).toBe('first ↵  ↵  ↵  ↵ last');
  fireEvent.keyDown(cell, { key: 'Enter' });
  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(value, cell));
});

it('moves one cell tab stop in RTL and copies original values without a button tab stop', async () => {
  document.documentElement.dir = 'rtl';
  render(
    <DataTable
      name="measurements"
      data={{
        headers: ['A', 'B'],
        rows: [
          ['one', 'two\u202e'],
          ['three', 'four'],
        ],
      }}
    />
  );
  const first = cells()[0]!;
  expect(cells().filter((el) => el.tabIndex === 0)).toEqual([first]);
  act(() => first.focus());
  fireEvent.keyDown(first, { key: 'ArrowLeft' });
  const second = cells()[1]!;
  expect(document.activeElement).toBe(second);
  expect(cells().filter((el) => el.tabIndex === 0)).toEqual([second]);
  expect(
    within(second).getByRole<HTMLButtonElement>('button', { name: 'Copy value' }).tabIndex
  ).toBe(-1);
  fireEvent.keyDown(second, { key: 'Enter' });
  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith('two\u202e', second));
  expect(second.querySelector('[dir="auto"]')?.textContent).toBe('two<U+202E>');
});
