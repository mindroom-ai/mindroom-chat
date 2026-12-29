// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from 'react';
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
import { ManualExpansionStateContext } from '../../ui/manualExpansionState';
import { AttachmentDockContext, describeAttachment } from '../viewers/attachmentDock';
import { AttachmentViewer } from '../viewers/AttachmentViewer';
import { DOWNLOAD_MIME_TYPE } from './attachmentDownload';
import { DockAttachmentButton, ViewerOverlay } from './FileContent';
import { InlineFilePreview } from './InlineFilePreview';
import { MessageRowBoundary } from './MessageRowBoundary';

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
vi.mock('../viewers/JsonTreeView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../viewers/JsonTreeView')>();
  return {
    ...actual,
    JsonTreeView: (props: ComponentProps<typeof actual.JsonTreeView>) => {
      if (props.context.compact && JSON.stringify(props.value) === brokenPeekSource) {
        throw new Error('Structured peek renderer failed');
      }
      return <actual.JsonTreeView {...props} />;
    },
  };
});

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
const fullView = (name: string) => `Full view: ${name}`;
const manualLimit = 1_048_576;
const fullLimit = 10 * 1024 * 1024;
const oversizeSource = 'x'.repeat(manualLimit + 1);
const diff = '--- a/orbit.txt\n+++ b/orbit.txt\n@@ -1,3 +1,3 @@\n-old\n+new\u202e\n context\n';
const brokenPeekSource = '{"station":"North","reading":42}';

const card = (size: number | undefined, autoPreview = true, sourceUrl = url) => (
  <MatrixClientProvider value={client}>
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
  </MatrixClientProvider>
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
  expect(screen.queryByRole('button', { name: /^Full view/ })).toBeNull();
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

const htmlLimit = 25 * 1024 * 1024;
const htmlName = 'report.html';
const htmlCard = (size?: number, revisionTs = 1) => (
  <MatrixClientProvider value={client}>
    <InlineFilePreview
      client={client}
      body={htmlName}
      mimeType="text/html"
      url={url}
      owner={{ roomId: '!room:example.org', eventId: '$report', revisionTs }}
      size={size}
      autoPreview
      renderRow={(actions) => <div>{actions}</div>}
    >
      <button type="button">Download report</button>
    </InlineFilePreview>
  </MatrixClientProvider>
);

it('only opens HTML in the full viewer, even with auto-load enabled', async () => {
  const text = '<style>h1 { color: navy; }</style><h1>Project metrics</h1>';
  provideFile(text);
  const { container } = render(htmlCard(text.length));
  expect(download).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
  expect(embedded(container)).toBeNull();

  click(`Open ${htmlName}`);
  const opened = await screen.findByRole('dialog', { name: htmlName });
  expect(within(opened).getByRole('tab', { name: 'Rendered', selected: true })).toBeTruthy();
  expect(opened.querySelector('iframe')?.title).toBe(htmlName);
  expect(embedded(container)).toBeNull();
  expect(download).toHaveBeenCalledOnce();
});

it('docks small HTML in Raw using its actual size despite a larger advertised size', async () => {
  const text = '<p>Report</p>';
  provideFile(text);
  const dock = vi.fn(() => true);
  render(
    <AttachmentDockContext value={{ roomId: '!room:example.org', dock }}>
      {htmlCard(12 * 1024 * 1024)}
    </AttachmentDockContext>
  );
  click(`Open ${htmlName}`);
  const viewer = within(await screen.findByRole('dialog', { name: htmlName }));
  fireEvent.click(viewer.getByRole('tab', { name: 'Raw' }));
  fireEvent.click(viewer.getByRole('button', { name: 'Open in side panel' }));
  expect(dock).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: 'html', size: text.length }),
    'raw'
  );
});

it('offers an unrestricted download immediately on Open for advertised oversized HTML', async () => {
  const original = new Blob(['<p>Report</p>'], { type: DOWNLOAD_MIME_TYPE });
  download.mockResolvedValue(original);
  render(htmlCard(htmlLimit + 1));
  click(`Open ${htmlName}`);
  const viewer = within(screen.getByRole('dialog', { name: htmlName }));
  expect(viewer.getByRole('alert').textContent).toMatch(/exceeds the preview limits/);
  expect(download).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(viewer.getByRole('button', { name: 'Download' }));
  });
  expect(download).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({ mxcUri: url, mimeType: DOWNLOAD_MIME_TYPE })
  );
  expect(saveFile).toHaveBeenCalledExactlyOnceWith(original, htmlName);
  fireEvent.click(viewer.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([undefined, 42])(
  'checks actual HTML bytes before decoding (declared size %s)',
  async (size) => {
    const blob = await new Response('<p>Report</p>').blob();
    Object.defineProperty(blob, 'size', { value: htmlLimit + 1 });
    const sniff = vi.spyOn(blob, 'slice');
    const decode = vi.spyOn(blob, 'arrayBuffer');
    download.mockResolvedValue(blob);
    render(htmlCard(size));
    await act(async () => {
      click(`Open ${htmlName}`);
    });
    expect(screen.getByRole('alert').textContent).toMatch(/exceeds the preview limits/);
    expect(sniff).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledExactlyOnceWith(client, expect.anything(), {
      signal: expect.any(AbortSignal),
      maxBytes: htmlLimit,
    });
  }
);

it('opens HTML above the Raw limit without reading the full blob in Chat, and releases it on close', async () => {
  const blob = await new Response('<p>Report</p>').blob();
  Object.defineProperty(blob, 'size', { value: htmlLimit });
  const read = vi.spyOn(blob, 'arrayBuffer');
  const pending = deferredFile();
  download.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(blob);
  render(htmlCard(htmlLimit));
  const opener = screen.getByRole<HTMLButtonElement>('button', { name: `Open ${htmlName}` });
  fireEvent.click(opener);
  expect(opener.disabled).toBe(true);
  await act(async () => pending.resolve(blob));
  const viewer = within(await screen.findByRole('dialog', { name: htmlName }));
  expect(viewer.getByRole('tab', { name: 'Rendered', selected: true })).toBeTruthy();
  expect(viewer.getByRole<HTMLButtonElement>('tab', { name: 'Raw' }).disabled).toBe(true);
  expect(viewer.queryByRole('button', { name: 'Copy All' })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(viewer.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(opener);
  await screen.findByRole('dialog', { name: htmlName });
  expect(download).toHaveBeenCalledTimes(2);
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([
    htmlLimit,
    htmlLimit,
  ]);
  expect(read).not.toHaveBeenCalled();
});

it('aborts an HTML preview on attachment revision and discards the late response', async () => {
  const pending = deferredFile();
  download.mockReturnValueOnce(pending.promise);
  const { rerender } = render(htmlCard());
  click(`Open ${htmlName}`);
  const signal = download.mock.calls[0]?.[2]?.signal;
  rerender(htmlCard(undefined, 2));
  expect(signal?.aborted).toBe(true);
  await act(async () => pending.resolve(await new Response('<h1>Old report</h1>').blob()));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps a binary HTML attachment out of the renderer', async () => {
  provideFile('not html\0');
  render(htmlCard());
  await act(async () => click(`Open ${htmlName}`));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: `Open ${htmlName}` })).toBeNull();
});

const encryption: EncryptedAttachmentInfo = {
  v: 'v2',
  iv: 'fixture-iv',
  hashes: { sha256: 'fixture-hash' },
  key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: 'fixture-key', ext: true },
};
const markdownUrl = 'mxc://example.org/notes';
const owner = { roomId: '!room:example.org', eventId: '$notes', revisionTs: 123 };
const markdownCard = (encInfo?: EncryptedAttachmentInfo, size?: number) => (
  <MatrixClientProvider value={client}>
    <InlineFilePreview
      client={client}
      body="release-notes.md"
      mimeType="text/markdown"
      url={markdownUrl}
      encInfo={encInfo}
      owner={owner}
      size={size}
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
    const source =
      '# Release notes\n\n[Guide](https://example.org/guide) ![Chart](https://example.org/chart.png)';
    const bytes = new TextEncoder().encode(`\uFEFF${source}`);
    const blob = await new Response(bytes, { headers: { 'Content-Type': 'text/markdown' } }).blob();
    download
      .mockResolvedValueOnce(blob)
      .mockRejectedValueOnce(new Error('Download failed'))
      .mockResolvedValueOnce(blob.slice(0, blob.size, DOWNLOAD_MIME_TYPE));
    const { container } = render(markdownCard(encInfo));

    click('Preview');
    const drawer = within(container);
    expect(await drawer.findByRole('heading', { name: 'Release notes' })).toBeTruthy();
    expect(drawer.getByText('Chart')).toBeTruthy();
    expect(drawer.queryByRole('img')).toBeNull();
    expect(drawer.queryByRole('link', { name: 'Guide' })).toBeNull();
    expect(drawer.queryByRole('tablist')).toBeNull();
    expect(embedded(container)).toBeNull();
    click(fullView('release-notes.md'));
    const opened = within(await screen.findByRole('dialog', { name: 'release-notes.md' }));
    expect(opened.getByRole('heading', { name: 'Release notes' })).toBeTruthy();
    expect(opened.getByRole('link', { name: 'Guide' })).toBeTruthy();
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

it('does not replay an unfinished manual preview for an oversized file on remount', async () => {
  const pending = deferredFile();
  download.mockReturnValueOnce(pending.promise);
  download.mockRejectedValueOnce(new AttachmentByteLimitError(manualLimit));
  provideFile(oversizeSource);
  const attachment = (
    <ManualExpansionStateContext value={new Map()}>{markdownCard()}</ManualExpansionStateContext>
  );
  const { unmount } = render(attachment);
  click('Preview');
  expect(screen.getByRole('button', { name: 'Hide preview', expanded: true })).toBeTruthy();
  unmount();

  render(attachment);
  await act(async () => pending.resolve(await new Response(oversizeSource).blob()));
  expect(download).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Preview', expanded: false })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('restores a confirmed manual peek on remount until a size edit exceeds the limit', async () => {
  const manualExpansion = new Map<string, boolean>();
  const sizedCard = (size: number) => (
    <ManualExpansionStateContext value={manualExpansion}>
      {markdownCard(undefined, size)}
    </ManualExpansionStateContext>
  );
  const text = '# Release notes';
  provideFile(text);
  const small = sizedCard(text.length);
  const initial = render(small);
  click('Preview');
  expect(await screen.findByRole('heading', { name: 'Release notes' })).toBeTruthy();
  initial.unmount();

  provideFile(text);
  const { rerender, unmount } = render(small);
  expect(await screen.findByRole('heading', { name: 'Release notes' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Hide preview', expanded: true })).toBeTruthy();

  const oversized = sizedCard(manualLimit + 1);
  rerender(oversized);
  expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Release notes' })).toBeNull();

  unmount();
  render(oversized);
  expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Release notes' })).toBeNull();
  expect(download).toHaveBeenCalledTimes(2);
});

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
    { signal: expect.any(AbortSignal), maxBytes: fullLimit }
  );
});

it('opens an unknown-size file with the full limit and drops non-inline text on close', async () => {
  provideFile(oversizeSource);
  provideFile(oversizeSource);
  render(card(undefined));

  click(open);
  const opened = await dialog();
  expect(download).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({ mxcUri: url }),
    { signal: expect.any(AbortSignal), maxBytes: fullLimit }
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
  expect(viewer.getByRole('button', { name: 'Download' })).toBeTruthy();
  expect(viewer.queryByRole('tablist')).toBeNull();
  fireEvent.click(viewer.getByRole('button', { name: 'Close' }));

  click('Preview');
  expect(embedded(container)).not.toBeNull();
  expect(download).toHaveBeenCalledOnce();
});

it('opens the full viewer when Preview exceeds only the manual byte limit', async () => {
  download.mockRejectedValueOnce(new AttachmentByteLimitError(manualLimit));
  provideFile(oversizeSource);
  const { container } = render(card(undefined, false));

  click('Preview');
  const opened = await dialog();
  expect(opened.querySelector('pre code')?.textContent).toBe(oversizeSource);
  expect(embedded(container)).toBeNull();
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([
    manualLimit,
    fullLimit,
  ]);
});

it('bounds the full viewer fallback when a fresh preview exceeds the manual byte limit', async () => {
  download
    .mockRejectedValueOnce(new AttachmentByteLimitError(manualLimit))
    .mockRejectedValueOnce(new AttachmentByteLimitError(fullLimit));
  const { container } = render(card(undefined, false));

  click('Preview');
  expect(within(await dialog()).getByRole('alert').textContent).toMatch(
    /exceeds the preview limits/
  );
  expect(embedded(container)).toBeNull();
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([
    manualLimit,
    fullLimit,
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

const peekOwner = { roomId: '!room:example.org', eventId: '$report', revisionTs: 1 };
const peekCard = (name = 'report.csv', mimeType = 'text/csv', autoPreview = false) => (
  <MatrixClientProvider value={client}>
    <InlineFilePreview
      client={client}
      body={name}
      owner={peekOwner}
      mimeType={mimeType}
      url={url}
      size={400}
      autoPreview={autoPreview}
      renderRow={(actions) => (
        <div>
          <span>{name}</span>
          {actions}
        </div>
      )}
    >
      <button type="button">Download {name}</button>
    </InlineFilePreview>
  </MatrixClientProvider>
);

it('renders five bidi-safe CSV rows and opens the complete viewer from the footer without fetching again', async () => {
  provideFile('name,amount\r\npear\u202e,10\r\nplum,2\r\nplum,3\r\nplum,4\r\nplum,5\r\nlast,6');
  const name = 'report<U+202E>.csv';
  const { container } = render(peekCard('report\u202e.csv'));
  click('Preview');
  const peek = within(await screen.findByRole('region', { name }));
  const table = within(peek.getByRole('table'));
  expect(peek.queryByRole('table', { name })).toBeNull();
  expect(table.getAllByRole('row')).toHaveLength(6);
  expect(table.getByRole('columnheader', { name: 'amount' })).toBeTruthy();
  expect(table.getByRole('cell', { name: 'pear<U+202E>' }).querySelector('bdi')).toBeTruthy();
  expect(table.queryByRole('cell', { name: 'last' })).toBeNull();
  expect(screen.getByText('Showing 5 of 6 rows')).toBeTruthy();
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(embedded(container)).toBeNull();
  click(fullView(name));
  const viewer = within(await screen.findByRole('dialog', { name }));
  expect(await viewer.findByRole('searchbox')).toBeTruthy();
  expect(download).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'honors dock acceptance (%s) from the full CSV viewer header',
  async (accepted) => {
    provideFile('name,amount\nSample,12');
    const dock = vi.fn(() => accepted);
    render(
      <AttachmentDockContext value={{ roomId: peekOwner.roomId, dock }}>
        {peekCard()}
      </AttachmentDockContext>
    );
    click('Open report.csv');
    const dialog = await screen.findByRole('dialog', { name: 'report.csv' });
    fireEvent.click(await within(dialog).findByRole('tab', { name: 'Raw' }));
    const copy = within(dialog).getByRole('button', { name: 'Copy All' });
    const openInPanel = within(dialog).getByRole('button', { name: 'Open in side panel' });
    expect(openInPanel.closest('header')).toBe(copy.closest('header'));
    openInPanel.focus();
    fireEvent.click(openInPanel);
    expect(dock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'csv' }), 'raw');
    expect(screen.queryByRole('dialog', { name: 'report.csv' })).toBe(accepted ? null : dialog);
    if (!accepted) expect(document.activeElement).toBe(openInPanel);
  }
);

it('keeps a labelled Dock button when a popped-out text preview cannot load', async () => {
  download.mockRejectedValueOnce(new Error('Preview unavailable'));
  const descriptor = describeAttachment(
    { owner: peekOwner, url, mimeType: 'text/csv' },
    'csv',
    'report.csv'
  );
  const dock = vi.fn(() => true);
  const close = vi.fn();
  render(
    <MatrixClientProvider value={client}>
      <AttachmentDockContext value={{ roomId: peekOwner.roomId, dock }}>
        <ViewerOverlay label={descriptor.name} onClose={close}>
          <AttachmentViewer
            descriptor={descriptor}
            requestClose={close}
            headerActions={<DockAttachmentButton descriptor={descriptor} />}
          />
        </ViewerOverlay>
      </AttachmentDockContext>
    </MatrixClientProvider>
  );
  await screen.findByRole('alert');
  const openInPanel = screen.getByRole('button', { name: 'Open in side panel' });
  expect(within(openInPanel).getByText('Open in side panel')).toBeTruthy();
  fireEvent.click(openInPanel);
  expect(dock).toHaveBeenCalledExactlyOnceWith(descriptor, undefined);
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ['metrics.tsv', 'text/tab-separated-values', 'sample\tunit\nrain\tmm', 'rain'],
  ['events.jsonl', 'application/x-ndjson', '{"sample":"rain"}', 'rain'],
])('renders %s as a table with its total row count', async (name, mime, text, value) => {
  provideFile(text);
  render(peekCard(name, mime));
  click('Preview');
  const table = within(within(await screen.findByRole('region', { name })).getByRole('table'));
  expect(table.getByRole('columnheader', { name: 'sample' })).toBeTruthy();
  expect(table.getByRole('cell', { name: value })).toBeTruthy();
  expect(screen.getByText('Rows: 1')).toBeTruthy();
});

it('renders a shallow JSON peek without hidden controls and keeps the full tree in the viewer', async () => {
  const name = 'config.json';
  const description = 'Long description '.repeat(10);
  provideFile(JSON.stringify({ mode: 'demo', nested: { detail: 'deeper' }, description }));
  render(peekCard(name, 'application/json'));
  click('Preview');
  expect(await screen.findByText('"mode"')).toBeTruthy();
  expect(screen.getByText('1 key')).toBeTruthy();
  expect(screen.queryByText('"detail"')).toBeNull();
  expect(screen.getByText(/^"Long description .*…/).closest('button')).toBeNull();
  expect(screen.queryByRole('button', { name: /expand|copy/i })).toBeNull();
  click(fullView(name));
  const viewer = within(await screen.findByRole('dialog', { name }));
  expect(await viewer.findByText('"detail"')).toBeTruthy();
});

it('falls back to source without losing the attachment row and recovers when the peek kind changes', async () => {
  provideFile(brokenPeekSource);
  const row = (name: string) => <MessageRowBoundary render={() => peekCard(name, 'text/plain')} />;
  const { container, rerender } = render(row('report.json'), { onCaughtError: () => undefined });
  click('Preview');
  await waitFor(() =>
    expect(embedded(container)?.querySelector('code')?.textContent).toBe(brokenPeekSource)
  );
  expect(screen.getByText('report.json')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Hide preview', expanded: true })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open report.json' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Download report.json' })).toBeTruthy();

  rerender(row('report.jsonl'));
  expect(await screen.findByRole('cell', { name: 'North' })).toBeTruthy();
  expect(embedded(container)).toBeNull();
  expect(download).toHaveBeenCalledOnce();
});

it.each([
  ['metrics.csv', 'text/csv', 'sample,unit\n"unterminated'],
  ['metrics.tsv', 'text/tab-separated-values', 'sample'],
  ['config.json', 'application/json', '{not JSON'],
  ['events.jsonl', 'application/jsonl', '{"sample":1}\nbroken'],
  ['notes.md', 'text/markdown', '# Notes\n'.padEnd(MAX_TEXT_HIGHLIGHT_LENGTH + 1, 'x')],
])(
  'falls back to five source lines when %s cannot be rendered as a peek',
  async (name, mime, text) => {
    provideFile(text);
    const { container } = render(peekCard(name, mime));
    click('Preview');
    await waitFor(() => expect(embedded(container)?.querySelector('code')?.textContent).toBe(text));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Full view/ })).toBeNull();
  }
);

it('folds a previously automatic peek on live arrival, but keeps a manual opening and its cached text', async () => {
  provideFile();
  const { container, rerender } = render(card(diff.length));
  await waitFor(() => expect(embedded(container)).not.toBeNull());

  rerender(card(diff.length, false));
  expect(screen.getByRole('button', { name: 'Preview', expanded: false })).toBeTruthy();
  expect(embedded(container)).toBeNull();
  click('Preview');
  expect(embedded(container)?.querySelector('code')?.textContent).toContain('+new<U+202E>');
  expect(download).toHaveBeenCalledOnce();

  rerender(card(diff.length));
  rerender(card(diff.length, false));
  expect(screen.getByRole('button', { name: 'Hide preview', expanded: true })).toBeTruthy();
});

it.each(['table', 'full view', 'card', 'dialog'] as const)(
  'folds an automatic peek without losing focus from %s',
  async (target) => {
    const name = 'report.csv';
    provideFile('item,count\npear,2');
    const { rerender } = render(peekCard(name, 'text/csv', true));
    const table = await screen.findByRole('region', { name });
    const fromDrawer = target === 'table' || target === 'full view';
    const fullViewButton = screen.getByRole('button', { name: fullView(name) });
    if (target === 'dialog') fireEvent.click(fullViewButton);
    const focused = {
      table,
      'full view': fullViewButton,
      card: screen.getByRole('button', { name: `Open ${name}` }),
      dialog:
        target === 'dialog'
          ? await within(await screen.findByRole('dialog', { name })).findByRole('button', {
              name: 'Close',
            })
          : undefined,
    }[target]!;
    focused.focus();
    expect(document.activeElement).toBe(focused);

    await act(async () => {
      rerender(peekCard(name, 'text/csv'));
    });
    const toggle = screen.getByRole('button', { name: 'Preview', expanded: false });
    expect(screen.queryByRole('region', { name })).toBeNull();
    expect(document.activeElement).toBe(fromDrawer ? toggle : focused);
  }
);

it('keeps the preview limit across filename edits, including a switch to plain text', async () => {
  download.mockRejectedValue(new AttachmentByteLimitError(fullLimit));
  const { rerender } = render(peekCard('report.tsv', 'text/plain'));
  click('Open report.tsv');
  expect((await screen.findByRole('alert')).textContent).toMatch(/exceeds the preview limits/);

  rerender(peekCard('renamed.tsv', 'text/plain'));
  expect(screen.getByRole('dialog', { name: 'renamed.tsv' })).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(download).toHaveBeenCalledOnce();

  rerender(peekCard('renamed.txt', 'text/plain'));
  expect(screen.queryByRole('dialog')).toBeNull();
  click('Open renamed.txt');
  const opened = await screen.findByRole('dialog', { name: 'renamed.txt' });
  expect(within(opened).getByRole('alert')).toBeTruthy();
  expect(download.mock.calls.map(([, , options]) => options?.maxBytes)).toEqual([
    fullLimit,
    fullLimit,
  ]);
});

it('enforces a hard structured-text download cap and still offers an original download', async () => {
  download.mockRejectedValueOnce(new AttachmentByteLimitError(fullLimit));
  render(peekCard());
  click('Open report.csv');
  const opened = await screen.findByRole('dialog', { name: 'report.csv' });
  expect(within(opened).getByRole('alert').textContent).toMatch(/exceeds the preview limits/);
  expect(within(opened).getByRole('button', { name: 'Download' }).textContent).toBe('Download');
  expect(download).toHaveBeenCalledExactlyOnceWith(client, expect.anything(), {
    signal: expect.any(AbortSignal),
    maxBytes: fullLimit,
  });
});
