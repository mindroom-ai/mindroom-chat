// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { copyToClipboard } from '../../lib/dom';
import InlineAttachmentPeek from './InlineAttachmentPeek';
import JsonViewer from './JsonViewer';

vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyToClipboard: vi.fn(async () => true),
}));

const client = createClient({ baseUrl: 'https://example.org' });
const source = { url: 'mxc://example.org/json', mimeType: 'application/json' };
const open = (text: string) =>
  render(
    <MatrixClientProvider value={client}>
      <JsonViewer text={text} name="report.json" source={source} requestClose={vi.fn()} />
    </MatrixClientProvider>
  );
afterEach(cleanup);

it('keeps arbitrary JSON keys in the inline preview, full tree, and copied subtree', async () => {
  const key = 'io.mindroom.event_nonce';
  const branch = [{ [key]: 'nested property', other: 1 }];
  const text = JSON.stringify({ [key]: 'top-level property', branch });
  const peek = render(
    <InlineAttachmentPeek
      kind="json"
      name="sample.json"
      text={text}
      fallback={null}
      onOpenFull={vi.fn()}
    />
  );
  expect(peek.container.textContent).toContain('top-level property');
  peek.unmount();

  open(text);
  expect(screen.getAllByRole('button', { name: `Copy ${key}` })).toHaveLength(2);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy branch' }));
  });
  expect(vi.mocked(copyToClipboard).mock.lastCall?.[0]).toBe(JSON.stringify(branch, null, 2));
});

it('shares filtering, folding and per-field copy controls without Matrix-specific timestamps', () => {
  const { container } = open(
    '{"unsigned":{"color":"scarlet"},"origin_server_ts":1700000000000,"__proto__":{"safe":true}}'
  );
  expect(screen.getByRole('button', { name: 'Copy __proto__' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Copy color' })).toBeTruthy();
  expect(container.querySelector('.token.comment')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Collapse$/ }));
  expect(screen.queryByRole('button', { name: 'Copy color' })).toBeNull();
  const search = screen.getByRole('searchbox', { name: 'Filter keys or values…' });
  fireEvent.change(search, { target: { value: 'scarlet' } });
  expect(screen.getByRole('button', { name: 'Copy color' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Copy origin_server_ts' })).toBeNull();
  expect(Object.prototype).not.toHaveProperty('safe');
});

it('bounds highlights across the tree without masking matches beyond the budget', () => {
  const first = 'hit '.repeat(400);
  const middle = `${'hit '.repeat(200)}middle`;
  const last = `${'x'.repeat(20_000)}HIT at the end`;
  const { container } = open(JSON.stringify({ first, middle, last }));
  const search = screen.getByRole('searchbox', { name: 'Filter keys or values…' });
  fireEvent.change(search, { target: { value: 'hit' } });

  expect(container.querySelectorAll('mark')).toHaveLength(500);
  expect(screen.getByText('3 matches')).toBeTruthy();
  expect(
    Array.from(container.querySelectorAll('.token.string'), (node) => node.textContent)
  ).toEqual([JSON.stringify(first), JSON.stringify(middle), JSON.stringify(last)]);
});

it.each([
  ['{"broken":}', /Invalid JSON/],
  [' '.repeat(2_000_001), /too large/],
  [`${'['.repeat(10_000)}0${']'.repeat(10_000)}`, /too large/],
  [JSON.stringify(Array.from({ length: 5000 }, () => 0)), /too large/],
] as const)('uses Raw for an invalid or over-limit input (%#)', (text, reason) => {
  open(text);
  expect(screen.getByRole<HTMLButtonElement>('tab', { name: 'Rendered' }).disabled).toBe(true);
  expect(screen.getByRole('tab', { name: 'Raw' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText(reason)).toBeTruthy();
});
