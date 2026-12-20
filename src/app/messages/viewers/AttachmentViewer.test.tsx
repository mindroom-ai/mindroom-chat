// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { describeAttachment } from './attachmentDock';
import { AttachmentViewer } from './AttachmentViewer';
import type { WorkbookViewerProps } from './lazyAttachmentViewers';

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('./lazyAttachmentViewers', () => ({
  LazyXlsxViewer: ({ blob }: WorkbookViewerProps) => <div>{blob.size} bytes</div>,
}));

const download = vi.mocked(downloadCachedAttachment);
const client = createClient({ baseUrl: 'https://example.org' });

afterEach(() => {
  cleanup();
  download.mockReset();
});

it('keeps a workbook preview through equivalent descriptors and reloads it for a new owner', async () => {
  const url = 'mxc://example.org/workbook';
  const view = (eventId: string) => (
    <MatrixClientProvider value={client}>
      <AttachmentViewer
        embedded
        descriptor={describeAttachment(
          {
            url,
            mimeType: 'application/octet-stream',
            owner: { roomId: '!room:example.org', eventId, revisionTs: 1 },
          },
          'xlsx',
          'workbook.xlsx'
        )}
        requestClose={vi.fn()}
      />
    </MatrixClientProvider>
  );
  download.mockResolvedValueOnce(new Blob(['first'])).mockResolvedValue(new Blob(['second']));

  const { rerender } = render(view('$first'));
  rerender(view('$first'));
  expect(download).toHaveBeenCalledTimes(1);
  await screen.findByText('5 bytes');

  rerender(view('$second'));
  expect(screen.queryByText('5 bytes')).toBeNull();
  await screen.findByText('6 bytes');
  expect(download).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenLastCalledWith(
    client,
    expect.objectContaining({
      mxcUri: url,
      owner: expect.objectContaining({ eventId: '$second' }),
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
});

it.each([true, false])('bounds HTML opened in Raw mode (embedded: %s)', async (embedded) => {
  const limit = 10 * 1024 * 1024;
  const blob = await new Response('<p>Report</p>').blob();
  Object.defineProperty(blob, 'size', { value: limit + 1 });
  const decode = vi.spyOn(blob, 'arrayBuffer');
  download.mockResolvedValueOnce(blob);
  const descriptor = describeAttachment(
    { url: 'mxc://example.org/report', mimeType: 'text/html' },
    'html',
    'report.html'
  );
  render(
    <MatrixClientProvider value={client}>
      <AttachmentViewer
        descriptor={descriptor}
        embedded={embedded}
        mode="raw"
        requestClose={vi.fn()}
      />
    </MatrixClientProvider>
  );
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceeds the preview limits/);
  expect(decode).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(download).toHaveBeenCalledExactlyOnceWith(client, expect.anything(), {
    signal: expect.any(AbortSignal),
    maxBytes: limit,
  });
});
