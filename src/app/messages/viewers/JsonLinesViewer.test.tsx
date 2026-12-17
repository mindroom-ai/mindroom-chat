// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import JsonLinesViewer from './JsonLinesViewer';

const client = createClient({ baseUrl: 'https://example.org' });
const source = { url: 'mxc://example.org/jsonl', mimeType: 'application/x-ndjson' };
const open = (text: string) =>
  render(
    <MatrixClientProvider value={client}>
      <JsonLinesViewer text={text} name="stream.ndjson" source={source} requestClose={vi.fn()} />
    </MatrixClientProvider>
  );
afterEach(cleanup);

it('reports malformed records without hiding the usable table', () => {
  open('{"name":"One"}\nerror\n{"name":"Two"}');
  expect(screen.getByText('Invalid lines skipped: 1')).toBeTruthy();
  expect(screen.getByRole('table', { name: 'stream.ndjson' }).getAttribute('aria-rowcount')).toBe(
    '3'
  );
  expect(screen.getAllByRole('columnheader').map((el) => el.textContent)).toEqual(['#', 'name']);
});

it('offers a Raw fallback when there are no object records', () => {
  open('1\n[2]\ntrue');
  expect(screen.getByText(/No JSON object records/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('tab', { name: 'Rendered' }).disabled).toBe(true);
});
