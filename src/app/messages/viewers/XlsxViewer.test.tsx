// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import XlsxViewer from './XlsxViewer';
import { fixtureZip, workbookParts } from './zipFixture.test.shared';

const client = createClient({ baseUrl: 'https://example.org' });
const source = {
  url: 'mxc://example.org/xlsx',
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const viewer = (blob: NodeBlob) => (
  <MatrixClientProvider value={client}>
    <XlsxViewer
      blob={blob as unknown as Blob}
      name="report.xlsx"
      source={source}
      requestClose={vi.fn()}
    />
  </MatrixClientProvider>
);
const open = (blob: NodeBlob) => render(viewer(blob));
afterEach(() => {
  cleanup();
  document.documentElement.dir = '';
});

it('tabs through local worksheets in RTL, reveals names, and retains the original download action', async () => {
  document.documentElement.dir = 'rtl';
  open(new NodeBlob([fixtureZip(workbookParts)]));
  const tabs = await screen.findByRole('tablist', { name: 'Worksheets' });
  const first = within(tabs).getByRole('tab', { name: 'Quarter 1' });
  const second = within(tabs).getByRole('tab', { name: 'Quarter <U+202E>2' });
  expect(second.tabIndex).toBe(-1);
  const firstTable = await screen.findByRole('table', { name: 'Quarter 1' });
  expect(
    within(firstTable)
      .getAllByRole('columnheader')
      .map((el) => el.textContent)
  ).toEqual(['#', 'A', 'B']);
  fireEvent.keyDown(first, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(second);
  expect(second.getAttribute('aria-selected')).toBe('true');
  expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(second.id);
  await screen.findByRole('table', { name: 'Quarter <U+202E>2' });
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(screen.queryByRole('tab', { name: 'Raw' })).toBeNull();
});

it('drops the active tab and cached worksheets when the blob changes', async () => {
  const { rerender } = open(new NodeBlob([fixtureZip(workbookParts)]));
  await screen.findByRole('table', { name: 'Quarter 1' });
  fireEvent.click(screen.getByRole('tab', { name: 'Quarter <U+202E>2' }));
  await screen.findByRole('table', { name: 'Quarter <U+202E>2' });

  const replacement = fixtureZip({
    ...workbookParts,
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row><c r="C1"><v>7</v></c></row></sheetData></worksheet>',
  });
  rerender(viewer(new NodeBlob([replacement])));
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('tablist')).toBeNull();
  const table = await screen.findByRole('table', { name: 'Quarter 1' });
  expect(within(table).getByRole('columnheader', { name: 'C' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Quarter 1', selected: true })).toBeTruthy();
});

it('offers download when only an encrypted or legacy workbook is available', async () => {
  open(new NodeBlob([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])]));
  expect((await screen.findByRole('alert')).textContent).toMatch(/Encrypted and legacy/);
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
});
