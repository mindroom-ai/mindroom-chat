// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import * as nativeShell from '../../lib/nativeShell';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { MAX_CANVAS_DOCUMENT_BYTES } from '../../matrix/protocol/chatUiProtocol';
import { saveFile } from '../../native/nativeFileSave';
import { MAX_TEXT_HIGHLIGHT_LENGTH } from '../../rich-text/code/codeHighlightLimits';
import {
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_PERMISSIONS,
  CANVAS_WRAPPER_SANDBOX,
  HTML_ATTACHMENT_CLOSE_MESSAGE,
  canvasPolicy,
} from '../canvas/canvasDocument';
import { CANVAS_FRAME_READY, CANVAS_FRAME_SRC } from '../canvas/canvasFrame';
import { DOWNLOAD_MIME_TYPE } from '../content/attachmentDownload';
import { HtmlViewer } from './HtmlViewer';

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('../../native/nativeFileSave', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native/nativeFileSave')>()),
  saveFile: vi.fn(),
}));

const client = createClient({ baseUrl: 'https://matrix.example.org' });
const name = 'quarterly-report.html';
const source = { url: 'mxc://example.org/report', mimeType: 'text/html' };
const text = '<h1>Project metrics</h1>';
const view = (html = text, config?: ClientConfig, filename = name, requestClose = vi.fn()) => (
  <ClientConfigProvider value={config}>
    <MatrixClientProvider value={client}>
      <HtmlViewer name={filename} text={html} source={source} requestClose={requestClose} />
    </MatrixClientProvider>
  </ClientConfigProvider>
);
const panel = () => screen.getByRole('tabpanel');
const frame = () => panel().querySelector('iframe')!;
const tab = (label: string) => screen.getByRole('tab', { name: label });
const button = (label: string) => screen.getByRole<HTMLButtonElement>('button', { name: label });
const post = (sender: Window | null, data: unknown, origin = 'null') =>
  act(() => window.dispatchEvent(new MessageEvent('message', { source: sender, origin, data })));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it.each([
  [false, false],
  [true, false],
  [false, true],
] as const)(
  'fixes the wrapper and page policies (libraries=%s, remote=%s) without a bridge',
  (libraries, remote) => {
    const markup =
      '<!doctype html><head><style>h1 { color: navy; }</style></head>' +
      '<body><h1>Project metrics</h1><script>document.title = "Metrics";</script></body>';
    render(
      view(
        markup,
        { mindroom: { canvas: { libraries, remoteAssets: remote } } },
        'report\u202e</script>.html'
      )
    );
    expect(frame().title).toBe('report<U+202E></script>.html');
    expect(frame().getAttribute('sandbox')).toBe(CANVAS_WRAPPER_SANDBOX);
    expect(frame().getAttribute('allow')).toBe(CANVAS_PERMISSIONS);
    expect(frame().getAttribute('referrerpolicy')).toBe('no-referrer');
    const doc = frame().srcdoc;
    const policy = `<meta http-equiv="Content-Security-Policy" content="${canvasPolicy(libraries, remote)}">`;
    expect(doc.indexOf(policy)).toBeGreaterThan(0);
    expect(doc.indexOf(policy)).toBeLessThan(doc.indexOf('<script>'));
    expect(doc.split('</script>')).toHaveLength(2);
    const inner = JSON.parse(/frame\.srcdoc = ("(?:[^"\\]|\\.)*");/.exec(doc)![1]!) as string;
    expect(inner).toContain(
      `<!doctype html><html><head><meta charset="utf-8">${policy}` +
        '<meta name="viewport" content="width=device-width, initial-scale=1"><script>'
    );
    expect(inner.indexOf('RTCPeerConnection')).toBeGreaterThan(inner.indexOf(policy));
    expect(inner.indexOf('RTCPeerConnection')).toBeLessThan(inner.indexOf(markup));
    expect(inner).toContain(`</script></head><body>${markup}</body></html>`);
    expect(doc).not.toMatch(/mindroom\.submit|mindroom\.saveState|mindroom\.canvas\.submit/);
  }
);

it('uses the desktop frame handshake without also setting srcdoc', async () => {
  vi.spyOn(nativeShell, 'isDesktopApp').mockReturnValue(true);
  render(view());
  expect(frame().getAttribute('src')).toBe(CANVAS_FRAME_SRC);
  expect(frame().hasAttribute('srcdoc')).toBe(false);
  const sender = frame().contentWindow!;
  const write = vi.spyOn(sender, 'postMessage');
  await post(sender, CANVAS_FRAME_READY);
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Project metrics'), '*');
});

it('accepts escape reports only from its opaque wrapper and reloads a fresh frame', async () => {
  render(view());
  const first = frame();
  const sender = first.contentWindow;
  const data = { type: CANVAS_ESCAPE_MESSAGE };
  await post(window, data);
  await post(sender, data, 'https://example.org');
  await post(sender, { type: 'unrelated' });
  expect(frame()).toBe(first);
  expect(screen.queryByRole('alert')).toBeNull();

  await post(sender, data);
  expect(screen.getByRole('alert').textContent).toMatch(/was stopped/);
  expect(frame()).toBeNull();
  fireEvent.click(button('Reload'));
  expect(frame()).not.toBe(first);
  expect(frame().srcdoc).toBe(first.srcdoc);
  await post(sender, data);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('closes only on a request from the current focused opaque wrapper', async () => {
  const close = vi.fn();
  render(view(text, undefined, name, close));
  const stale = frame().contentWindow;
  fireEvent.click(button('Reload'));
  const current = frame();
  const sender = current.contentWindow;
  const data = { type: HTML_ATTACHMENT_CLOSE_MESSAGE };
  await post(sender, data); // No focus in the preview.
  current.focus();
  expect(document.activeElement).toBe(current);
  await post(window, data);
  await post(stale, data);
  await post(sender, data, 'https://example.org');
  expect(close).not.toHaveBeenCalled();

  await post(sender, data);
  expect(close).toHaveBeenCalledTimes(1);
});

it('switches from the sandbox to a focusable highlighted source panel and back', () => {
  render(view());
  const rendered = tab('Rendered');
  const raw = tab('Raw');
  expect(frame().getAttribute('tabindex')).toBe('0');
  expect(panel().getAttribute('aria-labelledby')).toBe(rendered.id);
  expect(panel().hasAttribute('data-y-scrollbar-width')).toBe(false);
  fireEvent.keyDown(rendered, { key: 'End' });
  expect(document.activeElement).toBe(raw);
  expect(raw.getAttribute('aria-controls')).toBe(panel().id);
  expect(panel().getAttribute('aria-labelledby')).toBe(raw.id);
  expect(panel().hasAttribute('data-y-scrollbar-width')).toBe(true);
  expect(panel().tabIndex).toBe(0);
  expect(panel().querySelector('pre.language-html code')?.textContent).toBe(text);
  expect(panel().querySelector('code .token.tag')).not.toBeNull();
  expect(frame()).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  fireEvent.keyDown(raw, { key: 'Home' });
  expect(document.activeElement).toBe(rendered);
  expect(frame()).not.toBeNull();
});

it('renders beyond the source highlighting limit but disables rendering past the canvas limit', () => {
  const { rerender } = render(view(`<!--${'x'.repeat(MAX_TEXT_HIGHLIGHT_LENGTH)}-->`));
  expect(frame()).not.toBeNull();
  expect(tab('Rendered').getAttribute('aria-selected')).toBe('true');

  rerender(view('x'.repeat(MAX_CANVAS_DOCUMENT_BYTES + 1)));
  expect(tab('Rendered').hasAttribute('disabled')).toBe(true);
  expect(tab('Raw').getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText(/too large for a formatted preview/)).toBeTruthy();
  expect(frame()).toBeNull();
  expect(panel().querySelector('code')?.textContent?.length).toBe(MAX_CANVAS_DOCUMENT_BYTES + 1);
});

it('keeps Download busy during a save and retries with the original blob', async () => {
  const blob = new Blob([`\uFEFF${text}`], { type: DOWNLOAD_MIME_TYPE });
  vi.mocked(downloadCachedAttachment).mockResolvedValueOnce(blob);
  let reject!: (err: Error) => void;
  vi.mocked(saveFile)
    .mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail;
      })
    )
    .mockResolvedValueOnce(true);
  render(view());

  await act(async () => {
    fireEvent.click(button('Download'));
  });
  expect(button('Download').disabled).toBe(true);
  expect(button('Download').getAttribute('aria-busy')).toBe('true');
  await act(async () => reject(new Error('Save failed')));
  await act(async () => {
    fireEvent.click(button('Retry Download'));
  });
  expect(button('Download').disabled).toBe(false);
  expect(downloadCachedAttachment).toHaveBeenCalledExactlyOnceWith(
    client,
    expect.objectContaining({
      mxcUri: source.url,
      mimeType: DOWNLOAD_MIME_TYPE,
    })
  );
  expect(saveFile).toHaveBeenNthCalledWith(1, blob, name);
  expect(saveFile).toHaveBeenNthCalledWith(2, blob, name);
});
