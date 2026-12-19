// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { copyToClipboard } from '../../lib/dom';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import CsvViewer from './CsvViewer';

vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyToClipboard: vi.fn(async () => true),
}));
const client = createClient({ baseUrl: 'https://example.org' });
const source = { url: 'mxc://example.org/data', mimeType: 'text/tab-separated-values' };
const open = (text: string, { name = 'report.tsv', embedded = false } = {}) =>
  render(
    <MatrixClientProvider value={client}>
      <CsvViewer
        kind="tsv"
        text={text}
        name={name}
        source={source}
        requestClose={vi.fn()}
        embedded={embedded}
      />
    </MatrixClientProvider>
  );
afterEach(cleanup);

it('renders tabular columns and preserves the decoded source for Raw and Copy All', async () => {
  const text = '\ufeffname\tamount\r\n"Smith, Sam"\t12\r\n';
  const { container } = open(text);
  expect(screen.getByRole('table', { name: 'report.tsv' }).getAttribute('aria-rowcount')).toBe('2');
  expect(screen.getAllByRole('columnheader').map((col) => col.textContent)).toEqual([
    'name',
    'amount',
  ]);
  const copy = screen.getByRole('button', { name: 'Copy All' });
  const originalIcon = copy.querySelector('svg')?.innerHTML;
  fireEvent.click(copy);
  await waitFor(() => {
    expect(copyToClipboard).toHaveBeenCalledWith(text);
    expect(copy.querySelector('svg')?.innerHTML).not.toBe(originalIcon);
  });
  fireEvent.click(screen.getByRole('tab', { name: 'Raw' }));
  expect(container.querySelector('pre')?.textContent).toBe(text);
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
});

it('groups icon-only file actions beside the filename, separate from view modes', () => {
  const name = `${'inventory-'.repeat(20)}report.tsv`;
  open('name\tamount\nSample\t12', { name });
  const header = screen.getByTitle(name).closest('header');
  if (!header) throw new Error('Expected the filename in the viewer header');
  const actions = ['Copy All', 'Download', 'Close'].map((name) =>
    within(header).getByRole('button', { name })
  );
  expect(within(header).getAllByRole('button')).toEqual(actions);
  expect(actions.map((action) => action.textContent)).toEqual(['', '', '']);
  expect(header.contains(screen.getByRole('tablist', { name: 'View mode' }))).toBe(false);
});

it('puts file actions before view modes in the docked header without duplicating its title or close', () => {
  open('name\tamount\nSample\t12', { embedded: true });
  expect(screen.queryByTitle('report.tsv')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  const copy = screen.getByRole('button', { name: 'Copy All' });
  const download = screen.getByRole('button', { name: 'Download' });
  const tabs = screen.getByRole('tablist', { name: 'View mode' });
  const header = copy.closest('header');
  expect(header).not.toBeNull();
  expect(download.closest('header')).toBe(header);
  expect(tabs.closest('header')).toBe(header);
  expect(download.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('falls back to Raw with a reason instead of rendering malformed data', () => {
  open('name\tamount\n"unterminated');
  expect(screen.getByRole<HTMLButtonElement>('tab', { name: 'Rendered' }).disabled).toBe(true);
  expect(screen.getByText(/delimited text is malformed/)).toBeTruthy();
});
