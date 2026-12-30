// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { copyToClipboard } from '../../lib/dom';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { saveFile } from '../../native/nativeFileSave';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import { renderLive } from '../../rich-text/markdown/markdownCore';
import { FootnoteScopeContext } from '../../rich-text/Footnote';
import { LinkFaviconContext } from '../../rich-text/MessageLink';
import { MessageLinkCardContext, MessageLinkHostContext } from '../../rich-text/messageLinkCards';
import { DOWNLOAD_MIME_TYPE } from '../content/attachmentDownload';
import { MarkdownViewer } from './MarkdownViewer';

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
  saveFile: vi.fn(),
}));
vi.mock('../../rich-text/markdown/markdownCore', { spy: true });

const FILENAME = 'release-notes.md';
const client = createClient({ baseUrl: 'https://matrix.example.org' });
const encryption: EncryptedAttachmentInfo = {
  v: 'v2',
  iv: 'fixture-iv',
  hashes: { sha256: 'fixture-hash' },
  key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: 'fixture-key', ext: true },
};
const attachment = {
  url: 'mxc://example.org/notes',
  mimeType: 'text/markdown',
  encInfo: encryption,
};
const button = (name: string) => screen.getByRole('button', { name });
const tab = (name: string) => screen.getByRole('tab', { name });
const mockedDownload = vi.mocked(downloadCachedAttachment);
const mockedSave = vi.mocked(saveFile);

const view = (text: string, name = FILENAME, requestClose = vi.fn()) => (
  <MatrixClientProvider value={client}>
    <MarkdownViewer name={name} text={text} source={attachment} requestClose={requestClose} />
  </MatrixClientProvider>
);

beforeEach(() => {
  vi.clearAllMocks();
  mockedDownload.mockReset();
  mockedSave.mockReset().mockResolvedValue(true);
});
afterEach(cleanup);

it('renders the Markdown document and jumps to its own scoped footnotes', () => {
  const source = [
    '# Release notes',
    '',
    '- Faster exports',
    '- Clearer labels',
    '',
    '> Available in the next release.',
    '',
    '| Feature | Status |',
    '| --- | --- |',
    '| Export | Ready |',
    '',
    '```js',
    'const ready = true;',
    '```',
    '',
    'The limit is $x^2$.[^limit]',
    '',
    '[^limit]: Measured at startup.',
  ].join('\n');
  const { container } = render(
    <FootnoteScopeContext value="message">{view(source)}</FootnoteScopeContext>
  );

  expect(screen.getByRole('heading', { name: 'Release notes', level: 1 })).toBeTruthy();
  expect(screen.getByText('Faster exports').closest('ul')).not.toBeNull();
  expect(screen.getByText('Available in the next release.').closest('blockquote')).not.toBeNull();
  expect(screen.getByRole('cell', { name: 'Ready' }).closest('table')).not.toBeNull();
  expect(container.querySelector('pre code')?.textContent).toBe('const ready = true;');
  expect(container.querySelector('.katex')).not.toBeNull();

  const reference = screen.getByRole('link', { name: '[1]' });
  const note = screen.getByText('Measured at startup.', { exact: false }).closest('li');
  expect(note?.id).toBeTruthy();
  expect(note?.id).not.toMatch(/^(?:message-)?fn1$/);
  expect(reference.getAttribute('href')).toBe(`#${note?.id}`);
  fireEvent.click(reference);
  expect(document.activeElement).toBe(note);
  const backref = screen.getByRole('link', { name: 'Back to reference' });
  expect(backref.getAttribute('href')).toBe(`#${reference.id}`);
  fireEvent.click(backref);
  expect(document.activeElement).toBe(reference);
});

it.each([
  ['[Changelog](CHANGELOG.md)', 'Changelog'],
  ['[Docs](./docs/guide.md)', 'Docs'],
  ['[Root](/root)', 'Root'],
  ['[Readme](../README.md)', 'Readme'],
  ['[Protocol relative](//example.org)', 'Protocol relative'],
  ['[Install](#installation)', 'Install'],
  ['[Empty]()', 'Empty'],
  ['<a>Missing</a>', 'Missing'],
  ['[https://docs.example.org/guide](./offline-guide.md)', 'https://docs.example.org/guide'],
  [
    '<a href="  //example.org  ">https://docs.example.org/protocol</a>',
    'https://docs.example.org/protocol',
  ],
  ['<a href="javascript:alert(1)">https://docs.example.org/js</a>', 'https://docs.example.org/js'],
])('renders %s as readable text without an anchor', (source, label) => {
  const { container } = render(view(source));

  expect(screen.getByText(label)).toBeTruthy();
  expect(container.querySelector('a')).toBeNull();
});

it('keeps a bold URL label inside a blocked link inert in a list paragraph', () => {
  const { container } = render(
    view('- Guide:\n\n  [**https://docs.example.org/bold**](./offline-guide.md)')
  );

  const label = screen.getByText('https://docs.example.org/bold');
  expect(label.closest('li p strong')).not.toBeNull();
  expect(container.querySelector('a')).toBeNull();
});

it.each(['https:guide', 'https:/guide', 'HTTP:/guide', 'ftp:guide'])(
  'renders %s as a span because the URL has no explicit authority',
  (href) => {
    const { container } = render(view(`[Guide](${href})`));

    expect(screen.getByText('Guide').tagName).toBe('SPAN');
    expect(container.querySelector('a')).toBeNull();
  }
);

it.each([
  ['Read the guide', 'https://example.com/guide'],
  ['Email', 'mailto:help@example.com'],
  ['FTP guide', 'ftp://example.com/guide'],
])('keeps %s actionable as an external link', (label, href) => {
  render(view(`[${label}](${href})`));

  const link = screen.getByRole('link', { name: label });
  expect(link.getAttribute('href')).toBe(href);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
});

it('preserves authored room and user permalink labels as checked links', () => {
  const roomHref = 'https://matrix.to/#/%23help:example.org';
  const userHref = 'https://matrix.to/#/@support:example.org';
  render(view(`[**Ask for help**](${roomHref})\n\n[Contact support](${userHref})`));

  const roomLink = screen.getByRole('link', { name: 'Ask for help' });
  expect(roomLink.querySelector('strong')?.textContent).toBe('Ask for help');
  const userLink = screen.getByRole('link', { name: 'Contact support' });
  for (const [link, href] of [
    [roomLink, roomHref],
    [userLink, userHref],
  ] as const) {
    expect(link.getAttribute('href')).toBe(href);
    expect(link.getAttribute('title')).toBe(href);
    expect(link.hasAttribute('data-mention-id')).toBe(false);
  }
});

it('isolates attachment links from room link cards while retaining link checks', () => {
  const showCard = vi.fn(() => true);
  const prUrl = 'https://github.com/example/repo/pull/42';
  render(
    <MessageLinkCardContext value={showCard}>
      <MessageLinkHostContext value="timeline">
        {view(`[Pull request](${prUrl})\n\n[https://trusted.example](https://other.example)`)}
      </MessageLinkHostContext>
    </MessageLinkCardContext>
  );

  const normal = screen.getByRole('link', { name: 'Pull request' });
  const misleading = screen.getByRole('link', { name: 'https://trusted.example' });
  expect(normal.hasAttribute('data-message-link')).toBe(false);
  expect(misleading.hasAttribute('data-message-link')).toBe(false);
  expect(normal.getAttribute('title')).toBe(prUrl);
  expect(normal.getAttribute('target')).toBe('_blank');
  expect(normal.getAttribute('rel')).toBe('noreferrer noopener');

  expect(fireEvent.click(normal)).toBe(true);
  expect(showCard).not.toHaveBeenCalled();

  expect(fireEvent.click(misleading)).toBe(false);
  expect(within(screen.getByRole('dialog')).getByText('https://other.example/')).toBeTruthy();
});

it('keeps a blocked image badge link accessible by its alt text', () => {
  const { container } = render(
    view('[![Download guide](https://example.org/book.png)](https://example.org/guide)')
  );

  expect(screen.getByRole('link', { name: 'Download guide' }).getAttribute('href')).toBe(
    'https://example.org/guide'
  );
  expect(container.querySelector('img')).toBeNull();
});

it('renders HTML-like image alt text as plain text', () => {
  const { container } = render(
    view('![&lt;b&gt;alert&lt;/b&gt; &amp; review](https://example.org/x.png)')
  );

  expect(screen.getByText('<b>alert</b> & review').outerHTML).toBe(
    '<span>&lt;b&gt;alert&lt;/b&gt; &amp; review</span>'
  );
  expect(container.querySelector('b, img')).toBeNull();
});

it.each([
  ['Matrix cover', 'mxc://example.org/cover.png'],
  ['Relative cover', './cover.png'],
])('preserves the alt text %s without rendering an image', (label, src) => {
  const { container } = render(view(`![${label}](${src})`));

  expect(screen.getByText(label)).toBeTruthy();
  expect(container.querySelector('img')).toBeNull();
});

it('does not produce a navigable link from an unsafe Markdown destination', () => {
  const { container } = render(view('[Click](javascript:alert(1))'));

  expect(container.querySelector('a[href]')).toBeNull();
});

it('still auto-links a URL in ordinary prose', () => {
  const url = 'https://docs.example.org/live';
  render(view(`Visit ${url}`));

  expect(screen.getByRole('link', { name: url }).getAttribute('href')).toBe(url);
});

it('sanitizes untrusted HTML and does not mount attachment images or site icons', () => {
  const source = [
    '<script>console.log("draft")</script>',
    '',
    '<!-- draft-only comment -->',
    '',
    '<a href="javascript:void(0)">Invalid script link</a>',
    '<a href="data:text/plain,draft">Invalid data link</a>',
    '',
    '<img src="https://example.org/cover.png" onerror="console.log(1)" alt="Remote cover">',
    '<img src="mxc://example.org/cover" alt="Matrix cover">',
    '',
    '[Guide](https://example.org/guide) or https://example.org/notes',
  ].join('\n');
  const { container } = render(
    <LinkFaviconContext value={() => <img alt="Unexpected site icon" />}>
      {view(source)}
    </LinkFaviconContext>
  );

  expect(container.querySelector('script, img, [onerror]')).toBeNull();
  expect(container.innerHTML).not.toContain('draft-only comment');
  expect(screen.getByText('Invalid script link').getAttribute('href')).toBeNull();
  expect(screen.getByText('Invalid data link').getAttribute('href')).toBeNull();
  expect(container.textContent).toContain('Matrix cover');
  const link = screen.getByRole('link', { name: 'Guide' });
  expect(link.getAttribute('href')).toBe('https://example.org/guide');
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(screen.getByRole('link', { name: 'https://example.org/notes' })).toBeTruthy();
});

it('switches modes by click and keyboard, leaves Escape alone and copies raw source', async () => {
  const requestClose = vi.fn();
  const onKeyDown = vi.fn();
  const name = 'release\u202e-notes.md';
  const text = '# Release notes\n\nReady \u202efor review\n';
  const { container } = render(<div onKeyDown={onKeyDown}>{view(text, name, requestClose)}</div>);
  const rendered = tab('Rendered');
  const raw = tab('Raw');
  const panel = screen.getByRole('tabpanel');
  expect(screen.getByRole('tablist', { name: 'View mode' })).toBeTruthy();
  expect([rendered.id, raw.id, panel.id].every(Boolean)).toBe(true);
  expect(new Set([rendered.id, raw.id, panel.id]).size).toBe(3);
  expect(rendered.getAttribute('aria-controls')).toBe(panel.id);
  expect(raw.getAttribute('aria-controls')).toBe(panel.id);
  expect(panel.getAttribute('aria-labelledby')).toBe(rendered.id);
  expect(panel.getAttribute('data-y-scrollbar-width')).toBe('0');
  expect(panel.tabIndex).toBe(0);
  panel.focus();
  expect(document.activeElement).toBe(panel);
  expect(rendered.getAttribute('aria-selected')).toBe('true');
  expect(screen.getByTitle('release<U+202E>-notes.md')).toBeTruthy();
  fireEvent.click(button('Copy All'));
  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(text));

  fireEvent.click(raw);
  expect(raw.getAttribute('aria-selected')).toBe('true');
  expect(panel.getAttribute('aria-labelledby')).toBe(raw.id);
  expect(rendered.tabIndex).toBe(-1);
  expect(raw.tabIndex).toBe(0);
  expect(container.querySelector('pre code')?.textContent).toBe(text.replace('\u202e', '<U+202E>'));
  expect(screen.queryByRole('heading', { name: 'Release notes' })).toBeNull();
  expect(renderLive).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(raw, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(rendered);
  expect(panel.getAttribute('aria-labelledby')).toBe(rendered.id);
  expect(screen.getByRole('heading', { name: 'Release notes' })).toBeTruthy();
  fireEvent.keyDown(rendered, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(raw);
  fireEvent.keyDown(raw, { key: 'Home' });
  expect(document.activeElement).toBe(rendered);
  fireEvent.keyDown(rendered, { key: 'End' });
  expect(document.activeElement).toBe(raw);
  expect(fireEvent.keyDown(raw, { key: 'Escape' })).toBe(true);
  expect(onKeyDown).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'Escape' }));
  expect(panel.getAttribute('data-y-scrollbar-width')).toBe('0');
  expect(panel.tabIndex).toBe(0);
  panel.focus();
  expect(document.activeElement).toBe(panel);

  fireEvent.click(button('Close'));
  expect(requestClose).toHaveBeenCalledOnce();
});

it.each([
  ['UTF-8', [0xef, 0xbb, 0xbf, 0x23, 0x20, 0x41]],
  ['UTF-16LE', [0xff, 0xfe, 0x23, 0, 0x20, 0, 0x41, 0]],
  ['UTF-16BE', [0xfe, 0xff, 0, 0x23, 0, 0x20, 0, 0x41]],
] as const)('saves the original %s bytes, including the BOM, as octet-stream', async (_, bytes) => {
  mockedDownload.mockResolvedValueOnce(
    await new Response(new Uint8Array(bytes), {
      headers: { 'Content-Type': DOWNLOAD_MIME_TYPE },
    }).blob()
  );
  render(view('# A'));
  await act(async () => {
    fireEvent.click(button('Download'));
  });

  expect(mockedDownload).toHaveBeenCalledExactlyOnceWith(client, {
    owner: undefined,
    mxcUri: attachment.url,
    mimeType: DOWNLOAD_MIME_TYPE,
    encryptedFile: { ...encryption, url: attachment.url },
  });
  const [saved] = mockedSave.mock.calls[0]!;
  expect(mockedSave).toHaveBeenCalledExactlyOnceWith(saved, FILENAME);
  if (typeof saved === 'string') throw new Error('Expected a downloaded blob');
  expect(saved.type).toBe(DOWNLOAD_MIME_TYPE);
  expect(new Uint8Array(await saved.arrayBuffer())).toEqual(new Uint8Array(bytes));
});

it('disables Download while pending and retries a failed save without downloading again', async () => {
  const text = '# Release notes';
  const blob = new Blob([text], { type: DOWNLOAD_MIME_TYPE });
  mockedDownload.mockResolvedValueOnce(blob);
  let reject!: (error: Error) => void;
  const promise = new Promise<boolean>((_resolve, fail) => {
    reject = fail;
  });
  mockedSave.mockReturnValueOnce(promise);
  render(view(text));

  await act(async () => {
    fireEvent.click(button('Download'));
  });
  expect((button('Download') as HTMLButtonElement).disabled).toBe(true);
  expect(button('Download').getAttribute('aria-busy')).toBe('true');
  fireEvent.click(button('Download'));
  expect(mockedSave).toHaveBeenCalledOnce();
  await act(async () => reject(new Error('Save failed')));

  const retry = button('Retry Download') as HTMLButtonElement;
  expect(retry.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(retry);
  });
  expect(screen.queryByRole('button', { name: 'Retry Download' })).toBeNull();
  expect((button('Download') as HTMLButtonElement).disabled).toBe(false);
  expect(mockedDownload).toHaveBeenCalledOnce();
  expect(mockedSave).toHaveBeenCalledTimes(2);
  expect(mockedSave).toHaveBeenLastCalledWith(blob, FILENAME);
});

it('never formats a document above the text length limit, even on keyboard navigation', () => {
  const text = `# Release notes\n\n${'x'.repeat(MAX_TEXT_HIGHLIGHT_LENGTH)}`;
  const { container, rerender } = render(view(text));
  const rendered = tab('Rendered') as HTMLButtonElement;
  const raw = tab('Raw');
  const panel = screen.getByRole('tabpanel');
  expect(rendered.disabled).toBe(true);
  expect(raw.getAttribute('aria-selected')).toBe('true');
  expect(panel.getAttribute('aria-labelledby')).toBe(raw.id);
  expect(screen.getByText(/too large for a formatted preview/)).toBeTruthy();
  expect(container.querySelector('pre code')?.textContent).toBe(text);
  fireEvent.keyDown(raw, { key: 'Home' });
  expect(document.activeElement).toBe(raw);
  expect(panel.getAttribute('aria-labelledby')).toBe(raw.id);
  expect(panel.tabIndex).toBe(0);
  panel.focus();
  expect(document.activeElement).toBe(panel);
  expect(renderLive).not.toHaveBeenCalled();

  rerender(view('# Release notes'));
  fireEvent.click(rendered);
  expect(screen.getByRole('heading', { name: 'Release notes' })).toBeTruthy();
  rerender(view(text));
  expect(rendered.disabled).toBe(true);
  expect(raw.getAttribute('aria-selected')).toBe('true');
  expect(panel.getAttribute('aria-labelledby')).toBe(raw.id);
  expect(screen.queryByRole('heading', { name: 'Release notes' })).toBeNull();
  expect(renderLive).toHaveBeenCalledOnce();
});
