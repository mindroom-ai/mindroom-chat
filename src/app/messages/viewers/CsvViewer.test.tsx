// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const open = (text: string) =>
  render(
    <MatrixClientProvider value={client}>
      <CsvViewer kind="tsv" text={text} name="report.tsv" source={source} requestClose={vi.fn()} />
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
  fireEvent.click(screen.getByRole('button', { name: 'Copy All' }));
  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(text));
  fireEvent.click(screen.getByRole('tab', { name: 'Raw' }));
  expect(container.querySelector('pre')?.textContent).toBe(text);
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
});

it('falls back to Raw with a reason instead of rendering malformed data', () => {
  open('name\tamount\n"unterminated');
  expect(screen.getByRole<HTMLButtonElement>('tab', { name: 'Rendered' }).disabled).toBe(true);
  expect(screen.getByText(/delimited text is malformed/)).toBeTruthy();
});
