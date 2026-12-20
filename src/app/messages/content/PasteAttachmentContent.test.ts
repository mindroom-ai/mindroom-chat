// @vitest-environment jsdom
import React, { type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { PasteAttachmentContent } from './PasteAttachmentContent';

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

const client = createClient({ baseUrl: 'https://example.org' });
const download = vi.mocked(downloadCachedAttachment);
const fileName = 'mindroom-paste-example.txt';
const limit = 10 * 1024 * 1024;
const show = (size: number) =>
  render(
    React.createElement(
      MatrixClientProvider,
      { value: client },
      React.createElement(PasteAttachmentContent, {
        attachment: {
          id: 'paste-example',
          chars: size,
          fileName,
          mxcUri: 'mxc://example.org/paste',
          mimeType: 'text/plain',
          size,
        },
      })
    )
  );

afterEach(() => {
  cleanup();
  download.mockReset();
});

it('retries on the card and reopens a paste larger than the inline cap without fetching', async () => {
  const text = 'Paste\0source'.padEnd(1_224_043, 'x');
  download.mockRejectedValueOnce(new Error('Offline'));
  download.mockImplementationOnce(() => new Response(text).blob());
  show(text.length);
  expect(screen.getByText('Pasted text')).toBeTruthy();
  expect(screen.getByText('1,224,043 characters')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  const dialog = await screen.findByRole('dialog', { name: fileName });
  expect(dialog.querySelector('pre code')?.textContent).toBe(text);
  expect(download).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenLastCalledWith(client, expect.anything(), {
    signal: expect.any(AbortSignal),
    maxBytes: limit,
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog', { name: fileName })).toBeNull();
  download.mockRejectedValue(new Error('Offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(download).toHaveBeenCalledTimes(2);
  expect(
    screen.getByRole('dialog', { name: fileName }).querySelector('pre code')?.textContent
  ).toBe(text);
});

it('shows the full preview limit for an advertised oversized paste without fetching', () => {
  show(limit + 1);
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  const dialog = within(screen.getByRole('dialog', { name: fileName }));
  expect(dialog.getByRole('alert').textContent).toMatch(/exceeds the preview limits/);
  expect(dialog.getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(download).not.toHaveBeenCalled();
});
