// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { saveFile } from '../../native/nativeFileSave';
import { DOWNLOAD_TYPE } from './api';
import { deferred, entry, quota, ROOM_ID, testApi, version } from './fixtures.test.shared';
import { RoomFilePreview } from './RoomFilePreview';

const image = vi.hoisted(() =>
  vi.fn((_props: { alt: string; src: string; downloadBlob: Blob }) => null)
);
vi.mock('../../messages/viewers/ImageViewer', () => ({ ImageViewer: image }));
vi.mock('../../native/nativeFileSave', async (original) => ({
  ...(await original<typeof import('../../native/nativeFileSave')>()),
  saveFile: vi.fn(),
}));

const mx = createClient({ baseUrl: 'https://matrix.example.test' });
const createUrl = vi.fn((_blob: Blob) => 'blob:https://files.example.test/fixture');
const revokeUrl = vi.fn();
const preview = (
  name: string,
  mime_type: string,
  api: ReturnType<typeof testApi>,
  version_number = 1
) => (
  <MatrixClientProvider value={mx}>
    <RoomFilePreview
      roomId={ROOM_ID}
      api={api}
      quota={quota}
      entry={{ ...entry, name }}
      version={{ ...version, mime_type, version_number }}
      onBack={vi.fn()}
    />
  </MatrixClientProvider>
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = createUrl;
      static override revokeObjectURL = revokeUrl;
    }
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('renders the selected Markdown version without remote images, active HTML or link favicons', async () => {
  const api = testApi();
  const content =
    '# Notes\n\n[Safe](https://example.test/path) [Unsafe](javascript:alert%281%29)\n\n![Remote](https://example.test/pixel.png)\n\n<iframe src="https://example.test/frame"></iframe>';
  api.content.mockResolvedValue({ entry, version, encoding: 'utf-8', content });
  const { container } = render(preview('notes.md', 'text/markdown', api, 7));
  expect(await screen.findByRole('heading', { name: 'Notes' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Safe' }).getAttribute('href')).toBe(
    'https://example.test/path'
  );
  expect(container.querySelector('img, iframe, a[href^="javascript:"]')).toBeNull();
  expect(api.content).toHaveBeenCalledWith(entry.entry_id, 7, expect.any(AbortSignal));
  fireEvent.click(screen.getByRole('tab', { name: 'Raw' }));
  expect(screen.queryByRole('heading', { name: 'Notes' })).toBeNull();
});

it('labels the Markdown footnote return link', async () => {
  const api = testApi();
  api.content.mockResolvedValue({
    entry,
    version,
    encoding: 'utf-8',
    content: 'Text[^1]\n\n[^1]: Note',
  });
  render(preview('notes.md', 'text/markdown', api));

  const backref = await screen.findByRole('link', { name: 'Back to reference' });
  expect(backref.getAttribute('title')).toBe('Back to reference');
});

it('defaults HTML to raw and renders only in a sandboxed srcdoc with a restrictive CSP', async () => {
  const api = testApi();
  api.content.mockResolvedValue({
    entry,
    version,
    encoding: 'utf-8',
    content:
      '<h1>Sandbox</h1><script>parent.bad = true</script><link rel="dns-prefetch" href="//example.test">',
  });
  const { container } = render(preview('page.html', 'text/html', api));
  const rendered = await screen.findByRole('tab', { name: 'Rendered' });
  expect(container.querySelector('iframe')).toBeNull();
  fireEvent.click(rendered);
  const frame = container.querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).toBe('');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  const doc = frame.getAttribute('srcdoc');
  expect(doc).toMatch(
    /^<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;"/
  );
  expect(doc).toContain('<h1>Sandbox</h1>');
  expect(doc).not.toMatch(/<script|dns-prefetch/);
});

it('uses a PDF blob URL, revokes it on version switch, and saves a downloaded PDF as octet-stream', async () => {
  const api = testApi();
  const { rerender, unmount } = render(preview('document.pdf', 'application/pdf', api));
  const frame = await screen.findByTitle('document.pdf');
  expect(frame.getAttribute('src')).toContain(
    encodeURIComponent('blob:https://files.example.test/fixture')
  );
  expect(createUrl.mock.calls[0]?.[0].type).toBe('application/pdf');
  fireEvent.click(screen.getAllByRole('button', { name: 'Download' })[0]!);
  await waitFor(() =>
    expect(saveFile).toHaveBeenCalledWith(
      expect.objectContaining({ type: DOWNLOAD_TYPE }),
      'document.pdf',
      DOWNLOAD_TYPE
    )
  );
  expect(api.fetchBytes).toHaveBeenCalledTimes(1);
  rerender(preview('document.pdf', 'application/pdf', api, 2));
  expect(revokeUrl).toHaveBeenCalledTimes(1);
  await screen.findByTitle('document.pdf');
  unmount();
  expect(revokeUrl).toHaveBeenCalledTimes(2);
});

it('finishes a download started during loading even when the text preview resolves first', async () => {
  const api = testApi();
  const content = deferred<Awaited<ReturnType<typeof api.content>>>();
  const bytes = deferred<Blob>();
  api.content.mockReturnValueOnce(content.promise);
  api.fetchBytes.mockReturnValueOnce(bytes.promise);
  render(preview('notes.txt', 'text/plain', api));
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  const signal = api.fetchBytes.mock.calls[0]?.[3];

  await act(async () => {
    content.resolve({ entry, version, encoding: 'utf-8', content: 'hello' });
    await content.promise;
  });
  expect(await screen.findByText('hello')).toBeTruthy();
  expect(signal?.aborted).toBe(false);
  expect(screen.getByRole('button', { name: 'Downloading…' })).toHaveProperty('disabled', true);
  expect(saveFile).not.toHaveBeenCalled();

  await act(async () => {
    bytes.resolve(new Blob(['hello'], { type: 'text/plain' }));
    await bytes.promise;
  });
  expect(saveFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: DOWNLOAD_TYPE }),
    'notes.txt',
    DOWNLOAD_TYPE
  );
});

it('gives ImageViewer a durable blob download rather than its expiring ticket', async () => {
  const api = testApi();
  const blob = new Blob(['image'], { type: DOWNLOAD_TYPE });
  api.fetchBytes.mockResolvedValue(blob);
  const { unmount } = render(preview('pixel.png', 'image/png', api));
  await waitFor(() =>
    expect(image.mock.lastCall?.[0]).toMatchObject({
      alt: 'pixel.png',
      downloadBlob: blob,
      src: 'blob:https://files.example.test/fixture',
    })
  );
  unmount();
  expect(revokeUrl).toHaveBeenCalledWith('blob:https://files.example.test/fixture');
});

it('refreshes an expired media ticket only once, stopping the old range stream', async () => {
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  const api = testApi();
  api.mintRawTicket
    .mockResolvedValueOnce({ ticket: 'old-fixture', expires_at: 1 })
    .mockResolvedValueOnce({ ticket: 'new-fixture', expires_at: 2 });
  const { container } = render(preview('clip.mp4', 'video/mp4', api, 4));
  const media = container.querySelector('video')!;
  await waitFor(() => expect(media.getAttribute('src')).toContain('old-fixture'));
  fireEvent.error(media);
  await waitFor(() => expect(media.getAttribute('src')).toContain('new-fixture'));
  fireEvent.error(media);
  expect(await screen.findByText('Could not preview this version.')).toBeTruthy();
  expect(api.mintRawTicket.mock.calls.map(([, number]) => number)).toEqual([4, 4]);
  expect(media.hasAttribute('src')).toBe(false);
  expect(pause).toHaveBeenCalledTimes(2);
});
