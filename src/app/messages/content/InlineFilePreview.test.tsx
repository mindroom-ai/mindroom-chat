// @vitest-environment jsdom
import type { ReactNode } from 'react';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';
import { copyToClipboard } from '../../lib/dom';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { saveFile } from '../../native/nativeFileSave';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { DOWNLOAD_MIME_TYPE } from './attachmentDownload';
import { InlineFilePreview } from './InlineFilePreview';

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyToClipboard: vi.fn(async () => true),
}));
vi.mock('../../native/nativeFileSave', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native/nativeFileSave')>()),
  saveFile: vi.fn(async () => true),
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

const download = vi.mocked(downloadCachedAttachment);
const client = createClient({
  baseUrl: 'https://matrix.example.org',
  userId: '@reader:example.org',
});
const body = 'aurora\u202e.patch';
const shownName = 'aurora<U+202E>.patch';
const open = `Open ${shownName}`;
const downloadName = `Download ${shownName}`;
const url = 'mxc://example.org/aurora';
const fullView = 'Full view';
const manualLimit = 1_048_576;
const oversizeSource = 'x'.repeat(manualLimit + 1);
const diff = '--- a/orbit.txt\n+++ b/orbit.txt\n@@ -1,3 +1,3 @@\n-old\n+new\u202e\n context\n';

const card = (size: number | undefined, autoPreview = true, sourceUrl = url) => (
  <InlineFilePreview
    client={client}
    body={body}
    mimeType="application/octet-stream"
    url={sourceUrl}
    size={size}
    autoPreview={autoPreview}
    renderRow={(actions) => <div>{actions}</div>}
  >
    <button type="button">{downloadName}</button>
  </InlineFilePreview>
);

const embedded = (container: HTMLElement) => container.querySelector('[data-code-block-embedded]');
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const dialog = () => screen.findByRole('dialog', { name: shownName });
const provideFile = (text = diff) =>
  download.mockImplementationOnce(() => new Response(text).blob());

const deferredFile = () => {
  let resolve!: (blob: Blob) => void;
  const promise = new Promise<Blob>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
};

beforeEach(() => {
  download.mockReset();
  vi.mocked(saveFile).mockClear();
});
afterEach(cleanup);

it('loads a small diff once and opens it in full view with the drawer collapsed or expanded', async () => {
  const response = deferredFile();
  download.mockReturnValueOnce(response.promise);
  const { container } = render(card(diff.length));

  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(download).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({ mxcUri: url }),
    { signal: expect.any(AbortSignal), maxBytes: MAX_TEXT_HIGHLIGHT_LENGTH }
  );
  expect(screen.getByRole('button', { name: open }).closest('[data-file-actions]')).toBeTruthy();
  expect(screen.getByRole('button', { name: downloadName })).toBeTruthy();

  await act(async () => response.resolve(await new Response(diff).blob()));
  expect(embedded(container)?.querySelector('code')?.textContent).toContain('+new<U+202E>');
  const diffLabel = screen.getByText('diff', { exact: true });
  expect(diffLabel.closest('[data-code-block-embedded]')).toBe(embedded(container));
  expect(screen.queryByRole('button', { name: fullView })).toBeNull();
  expect(screen.getByRole('region', { name: 'Code' }).style.maxHeight).toBe('7.5em');
  click('Copy code');
  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(diff));

  click('Hide preview');
  expect(embedded(container)).toBeNull();
  const opener = screen.getByRole('button', { name: open });
  fireEvent.click(opener);
  const opened = await dialog();
  expect(opener.hasAttribute('data-message-disclosure-toggle')).toBe(true);
  expect(opened.querySelector('code')?.textContent).toContain('+new<U+202E>');
  expect(within(opened).queryByRole('tablist')).toBeNull();
  fireEvent.click(within(opened).getByRole('button', { name: 'Close' }));

  click('Preview');
  expect(embedded(container)).not.toBeNull();
  click(open);
  expect(await dialog()).toBeTruthy();
  expect(download).toHaveBeenCalledOnce();
});

it('leaves HTML compact with auto-load enabled but can preview source or open the sandbox', async () => {
  const name = 'quarterly-report.html';
  const text = '<style>h1 { color: navy; }</style><h1>Project metrics</h1>';
  provideFile(text);
  const { container } = render(
    <MatrixClientProvider value={client}>
      <InlineFilePreview
        client={client}
        body={name}
        mimeType="text/html"
        url="mxc://example.org/report"
        size={text.length}
        autoPreview
        renderRow={(actions) => <div>{actions}</div>}
      >
        <button type="button">Download report</button>
      </InlineFilePreview>
    </MatrixClientProvider>
  );
  expect(download).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Preview', expanded: false })).toBeTruthy();
  expect(embedded(container)).toBeNull();

  click('Preview');
  await waitFor(() => expect(embedded(container)?.querySelector('code')?.textContent).toBe(text));
  click('Hide preview');
  click(`Open ${name}`);
  const opened = await screen.findByRole('dialog', { name });
  expect(within(opened).getByRole('tab', { name: 'Rendered', selected: true })).toBeTruthy();
  expect(opened.querySelector('iframe')?.title).toBe(name);
  expect(embedded(container)).toBeNull();
  expect(download).toHaveBeenCalledOnce();
});

const encryption: EncryptedAttachmentInfo = {
  v: 'v2',
  iv: 'fixture-iv',
  hashes: { sha256: 'fixture-hash' },
  key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: 'fixture-key', ext: true },
};
const markdownUrl = 'mxc://example.org/notes';
const owner = { roomId: '!room:example.org', eventId: '$notes', revisionTs: 123 };
const markdownCard = (encInfo?: EncryptedAttachmentInfo) => (
  <MatrixClientProvider value={client}>
    <InlineFilePreview
      client={client}
      body="release-notes.md"
      mimeType="text/markdown"
      url={markdownUrl}
      encInfo={encInfo}
      owner={owner}
      autoPreview={false}
      renderRow={(actions) => <div>{actions}</div>}
    >
      <button type="button">Download release-notes.md</button>
    </InlineFilePreview>
  </MatrixClientProvider>
);
const openMarkdown = async () => {
  click('Open release-notes.md');
  return screen.findByRole('dialog', { name: 'release-notes.md' });
};

it.each([
  ['unencrypted', undefined],
  ['encrypted', encryption],
] as const)(
  'reopens %s Markdown from preview text and retries downloading its original bytes',
  async (_, encInfo) => {
    const source = '# Release notes';
    const bytes = new TextEncoder().encode(`\uFEFF${source}`);
    const blob = await new Response(bytes, { headers: { 'Content-Type': 'text/markdown' } }).blob();
    download
      .mockResolvedValueOnce(blob)
      .mockRejectedValueOnce(new Error('Download failed'))
      .mockResolvedValueOnce(blob.slice(0, blob.size, DOWNLOAD_MIME_TYPE));
    const { container } = render(markdownCard(encInfo));

    click('Preview');
    await waitFor(() =>
      expect(embedded(container)?.querySelector('code')?.textContent).toBe(source)
    );
    const opened = within(await openMarkdown());
    expect(opened.getByRole('heading', { name: 'Release notes' })).toBeTruthy();
    fireEvent.click(opened.getByRole('button', { name: 'Close' }));

    const reopened = within(await openMarkdown());
    expect(reopened.getByRole('heading', { name: 'Release notes' })).toBeTruthy();
    const previewSource = {
      owner,
      mxcUri: markdownUrl,
      mimeType: 'text/markdown',
      encryptedFile: encInfo && { ...encInfo, url: markdownUrl },
    };
    expect(download).toHaveBeenCalledExactlyOnceWith(client, previewSource, {
      signal: expect.any(AbortSignal),
      maxBytes: manualLimit,
    });

    fireEvent.click(reopened.getByRole('button', { name: 'Download' }));
    const retry = await reopened.findByRole('button', { name: 'Retry Download' });
    expect(saveFile).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(reopened.queryByRole('button', { name: 'Retry Download' })).toBeNull();
    const downloadSource = { ...previewSource, mimeType: DOWNLOAD_MIME_TYPE };
    expect(download.mock.calls.slice(1)).toEqual([
      [client, downloadSource],
      [client, downloadSource],
    ]);
    const [saved] = vi.mocked(saveFile).mock.calls[0]!;
    expect(saveFile).toHaveBeenCalledExactlyOnceWith(saved, 'release-notes.md');
    if (typeof saved === 'string') throw new Error('Expected a downloaded blob');
    expect(saved.type).toBe(DOWNLOAD_MIME_TYPE);
    expect([...new Uint8Array(await saved.arrayBuffer())]).toEqual([...bytes]);
  }
);

it('discards the oversized Markdown viewer payload on close instead of reusing it', async () => {
  provideFile(oversizeSource);
  provideFile('# Release notes');
  render(markdownCard());

  const opened = within(await openMarkdown());
  expect(opened.getByRole<HTMLButtonElement>('tab', { name: 'Rendered' }).disabled).toBe(true);
  expect(opened.getByRole('tab', { name: 'Raw', selected: true })).toBeTruthy();
  fireEvent.click(opened.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();

  const reopened = within(await openMarkdown());
  expect(reopened.getByRole('heading', { name: 'Release notes' })).toBeTruthy();
  expect(download).toHaveBeenCalledTimes(2);
});

it.each([
  ['over the automatic limit', MAX_TEXT_HIGHLIGHT_LENGTH + 1, true],
  ['unknown size', undefined, true],
  ['zero size', 0, true],
  ['auto-load off', 400, false],
])('leaves %s as one row until Preview is clicked', async (_case, size, autoPreview) => {
  provideFile();
  const { container } = render(card(size, autoPreview));

  expect(embedded(container)).toBeNull();
  expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  expect(download).not.toHaveBeenCalled();

  click('Preview');
  await waitFor(() => expect(embedded(container)).not.toBeNull());
  expect(download).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({ mxcUri: url }),
    { signal: expect.any(AbortSignal), maxBytes: manualLimit }
  );
});

it('drops source actions when bytes look binary but keeps Download', async () => {
  provideFile('header\0binary');
  const { container } = render(card(400));

  await waitFor(() => expect(screen.queryByRole('button', { name: open })).toBeNull());
  expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
  expect(screen.getByRole('button', { name: downloadName })).toBeTruthy();
  expect(embedded(container)).toBeNull();
});

it('goes directly to the viewer for a known file over 1 MiB', async () => {
  provideFile(oversizeSource);
  const { container } = render(card(manualLimit + 1));
  expect(download).not.toHaveBeenCalled();

  click(open);
  expect(await dialog()).toBeTruthy();
  expect(embedded(container)).toBeNull();
  expect(download).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({ mxcUri: url }),
    { signal: expect.any(AbortSignal) }
  );
});

it('opens an unknown-size file without a bounded probe and drops oversized text on close', async () => {
  provideFile(oversizeSource);
  provideFile(oversizeSource);
  render(card(undefined));

  click(open);
  const opened = await dialog();
  expect(download).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({ mxcUri: url }),
    { signal: expect.any(AbortSignal) }
  );
  fireEvent.click(within(opened).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();

  click(open);
  expect(await dialog()).toBeTruthy();
  expect(download).toHaveBeenCalledTimes(2);
});

it('opens a small non-Markdown file in TextViewer and reuses it for Preview', async () => {
  provideFile();
  const { container } = render(card(undefined));
  click(open);
  const opened = await dialog();
  const viewer = within(opened);
  expect(opened.querySelector('pre code')?.textContent).toBe(diff.replace('\u202e', '<U+202E>'));
  expect(viewer.getByRole('button', { name: 'Copy All' })).toBeTruthy();
  expect(viewer.queryByRole('tablist')).toBeNull();
  fireEvent.click(viewer.getByRole('button', { name: 'Close' }));

  click('Preview');
  expect(embedded(container)).not.toBeNull();
  expect(download).toHaveBeenCalledOnce();
});

it('falls back to the full viewer only when the manual byte limit is exceeded', async () => {
  download.mockRejectedValueOnce(new AttachmentByteLimitError(manualLimit));
  provideFile(oversizeSource);
  const { container } = render(card(undefined));

  click('Preview');
  expect(await dialog()).toBeTruthy();
  expect(embedded(container)).toBeNull();
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([
    manualLimit,
    undefined,
  ]);
});

it('folds after an automatic limit failure and retries bounded after a manual network failure', async () => {
  download.mockRejectedValueOnce(new AttachmentByteLimitError(MAX_TEXT_HIGHLIGHT_LENGTH));
  download.mockRejectedValueOnce(new Error('Network unavailable'));
  provideFile();
  const { container } = render(card(400));

  fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
  await waitFor(() => expect(embedded(container)).not.toBeNull());
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([
    MAX_TEXT_HIGHLIGHT_LENGTH,
    manualLimit,
    manualLimit,
  ]);
});

it('aborts on replacement and unmount, discarding a late result', async () => {
  const stale = deferredFile();
  const pending = deferredFile();
  download.mockReturnValueOnce(stale.promise).mockReturnValueOnce(pending.promise);
  const { container, rerender, unmount } = render(card(400));
  const firstSignal = download.mock.calls[0]?.[2]?.signal;

  rerender(card(undefined, true, 'mxc://example.org/aurora-edited'));
  expect(firstSignal?.aborted).toBe(true);
  await act(async () => stale.resolve(await new Response('old source').blob()));
  expect(embedded(container)).toBeNull();
  expect(screen.getByRole('button', { name: 'Preview' })).toBeTruthy();

  click('Preview');
  const secondSignal = download.mock.calls[1]?.[2]?.signal;
  unmount();
  expect(secondSignal?.aborted).toBe(true);
});

const csvCard = (name = 'report.csv', mimeType = 'text/csv') => (
  <MatrixClientProvider value={client}>
    <InlineFilePreview
      client={client}
      body={name}
      mimeType={mimeType}
      url={url}
      autoPreview={false}
      renderRow={(actions) => <div>{actions}</div>}
    >
      <span>Original download</span>
    </InlineFilePreview>
  </MatrixClientProvider>
);

it('keeps CSV in the collapsed source drawer and lazy-loads a table in the full viewer', async () => {
  const source = 'name,amount\r\npear,10\r\nplum,2';
  provideFile(source);
  const { container } = render(csvCard());
  click('Preview');
  await waitFor(() =>
    expect(embedded(container)?.querySelector('code')?.textContent).toContain('pear,10')
  );
  expect(screen.queryByRole('table')).toBeNull();
  click('Open report.csv');
  expect(await screen.findByRole('table', { name: 'report.csv' })).toBeTruthy();
  expect(download).toHaveBeenCalledTimes(1);
});

it('drops the byte-limit result only when a filename edit crosses the structured boundary', async () => {
  const limit = 10 * 1024 * 1024;
  download.mockRejectedValueOnce(new AttachmentByteLimitError(limit));
  provideFile('plain source');
  const { rerender } = render(csvCard('report.tsv', 'text/plain'));
  click('Open report.tsv');
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceeds the preview limits/);

  rerender(csvCard('renamed.tsv', 'text/plain'));
  expect(screen.getByRole('dialog', { name: 'renamed.tsv' })).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(download).toHaveBeenCalledOnce();

  rerender(csvCard('renamed.txt', 'text/plain'));
  expect(screen.queryByRole('dialog')).toBeNull();
  click('Open renamed.txt');
  const opened = await screen.findByRole('dialog', { name: 'renamed.txt' });
  expect(opened.querySelector('pre code')?.textContent).toBe('plain source');
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([limit, undefined]);
});

it('enforces a hard structured-text download cap and still offers an original download', async () => {
  download.mockRejectedValueOnce(new AttachmentByteLimitError(10 * 1024 * 1024));
  render(csvCard());
  click('Open report.csv');
  const opened = await screen.findByRole('dialog', { name: 'report.csv' });
  expect(within(opened).getByRole('alert').textContent).toMatch(/exceeds the preview limits/);
  expect(within(opened).getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(download).toHaveBeenCalledExactlyOnceWith(client, expect.anything(), {
    signal: expect.any(AbortSignal),
    maxBytes: 10 * 1024 * 1024,
  });
});
