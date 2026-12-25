// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { Activity, StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import { copyTextPromiseToClipboard } from '../../lib/dom';
import * as nativeShell from '../../lib/nativeShell';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { MAX_CANVAS_DOCUMENT_BYTES } from '../../matrix/protocol/chatUiProtocol';
import { saveFile } from '../../native/nativeFileSave';
import {
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_PERMISSIONS,
  CANVAS_WRAPPER_SANDBOX,
  HTML_ATTACHMENT_CLOSE_MESSAGE,
  HTML_ATTACHMENT_READY_MESSAGE,
  canvasPolicy,
} from '../canvas/canvasDocument';
import { CANVAS_FRAME_READY, CANVAS_FRAME_SRC } from '../canvas/canvasFrame';
import { DOWNLOAD_MIME_TYPE } from '../content/attachmentDownload';
import { HtmlViewer } from './HtmlViewer';

vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
}));
vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyTextPromiseToClipboard: vi.fn(async (pending: Promise<string>) => Boolean(await pending)),
}));
vi.mock('../../native/nativeFileSave', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native/nativeFileSave')>()),
  saveFile: vi.fn(),
}));

const client = createClient({ baseUrl: 'https://matrix.example.org' });
const name = 'quarterly-report.html';
const source = { url: 'mxc://example.org/report', mimeType: 'text/html' };
const text = '<h1>Project metrics</h1>';
const toBlob = (html: string) => new Response(html).blob();
const blob = await toBlob(text);
const view = (html = blob, config?: ClientConfig, filename = name, requestClose = vi.fn()) => (
  <ClientConfigProvider value={config}>
    <MatrixClientProvider value={client}>
      <HtmlViewer name={filename} blob={html} source={source} requestClose={requestClose} />
    </MatrixClientProvider>
  </ClientConfigProvider>
);
const panel = () => screen.getByRole('tabpanel');
const frame = () => panel().querySelector('iframe')!;
const tab = (label: string) => screen.getByRole('tab', { name: label });
const button = (label: string) => screen.getByRole<HTMLButtonElement>('button', { name: label });
const post = (sender: Window | null, data: unknown, origin = 'null', ports: MessagePort[] = []) =>
  act(() =>
    window.dispatchEvent(new MessageEvent('message', { source: sender, origin, data, ports }))
  );
const ready = { type: HTML_ATTACHMENT_READY_MESSAGE };

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it.each([
  [false, false],
  [true, false],
  [false, true],
] as const)(
  'fixes the wrapper and page policies (libraries=%s, remote=%s) without a bridge',
  async (libraries, remote) => {
    const markup =
      '<!doctype html><head><style>h1 { color: navy; }</style></head>' +
      '<body><h1>Project metrics</h1><script>document.title = "Metrics";</script></body>';
    render(
      view(
        await toBlob(markup),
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
    const inner = JSON.parse(/frame\.srcdoc = ("(?:[^"\\]|\\.)*") \+/.exec(doc)![1]!) as string;
    expect(inner).toContain(
      `<!doctype html><html><head><meta charset="utf-8">${policy}` +
        '<meta name="viewport" content="width=device-width, initial-scale=1"><script>'
    );
    expect(inner.indexOf('RTCPeerConnection')).toBeGreaterThan(inner.indexOf(policy));
    expect(inner).toMatch(/<\/script><\/head><body>$/);
    expect(doc).not.toContain('Project metrics');
    expect(doc).toContain('new MessageChannel()');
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
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(HTML_ATTACHMENT_READY_MESSAGE),
    '*'
  );
  expect(write.mock.calls[0]?.[0]).not.toContain('Project metrics');
  const channel = new MessageChannel();
  channel.port1.close();
  const send = vi.spyOn(channel.port2, 'postMessage');
  await post(sender, ready, 'null', [channel.port2]);
  expect(send).toHaveBeenCalledExactlyOnceWith(blob);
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

it.each(['payload', 'policy'] as const)(
  'replaces the wrapper when the %s changes',
  async (change) => {
    const { rerender } = render(view());
    const old = frame().contentWindow;
    const replacement = change === 'payload' ? await toBlob('<p>Revised report</p>') : blob;
    const config =
      change === 'policy' ? { mindroom: { canvas: { remoteAssets: true } } } : undefined;
    rerender(view(replacement, config));
    const current = frame().contentWindow;
    expect(current).not.toBe(old);

    const channel = new MessageChannel();
    channel.port1.close();
    const send = vi.spyOn(channel.port2, 'postMessage');
    await post(old, ready, 'null', [channel.port2]);
    expect(send).not.toHaveBeenCalled();
    await post(current, ready, 'null', [channel.port2]);
    expect(send).toHaveBeenCalledExactlyOnceWith(replacement);
  }
);

it('closes only on a request from the current focused opaque wrapper', async () => {
  const close = vi.fn();
  render(view(blob, undefined, name, close));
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

it('switches from the sandbox to a focusable highlighted source panel and back', async () => {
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
  await waitFor(() =>
    expect(panel().querySelector('pre.language-html code')?.textContent).toBe(text)
  );
  expect(panel().querySelector('code .token.tag')).not.toBeNull();
  expect(frame()).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  fireEvent.keyDown(raw, { key: 'Home' });
  expect(document.activeElement).toBe(rendered);
  expect(frame()).not.toBeNull();
});

it('uses one port from the current opaque wrapper and retries after transport failure', async () => {
  render(view());
  const first = frame().contentWindow;
  const channel = new MessageChannel();
  const send = vi.spyOn(channel.port2, 'postMessage');
  const close = vi.spyOn(channel.port2, 'close');
  await post(window, ready, 'null', [channel.port2]);
  await post(first, ready, 'https://example.org', [channel.port2]);
  expect(send).not.toHaveBeenCalled();
  await post(first, ready, 'null', [channel.port2]);
  await post(first, ready, 'null', [channel.port2]);
  expect(send).toHaveBeenCalledExactlyOnceWith(blob);
  fireEvent.click(button('Reload'));
  expect(close).toHaveBeenCalledOnce();
  await post(first, ready, 'null', [channel.port2]);
  expect(send).toHaveBeenCalledOnce();
  channel.port1.close();

  const failed = new MessageChannel();
  vi.spyOn(failed.port2, 'postMessage').mockImplementation(() => {
    throw new Error('Could not clone');
  });
  await post(frame().contentWindow, ready, 'null', [failed.port2]);
  failed.port1.close();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(frame()).toBeNull();
  fireEvent.click(button('Reload'));
  expect(frame()).toBeTruthy();
});

it('times out without a ready port and starts a fresh wrapper on Reload', async () => {
  vi.useFakeTimers();
  render(view());
  const first = frame();
  await post(first.contentWindow, ready);
  expect(frame()).toBe(first);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(screen.getByRole('alert').textContent).toBe('Failed to load file!');
  expect(frame()).toBeNull();

  fireEvent.click(button('Reload'));
  const current = frame();
  expect(current).not.toBe(first);
  const { port1, port2 } = new MessageChannel();
  port1.close();
  await post(current.contentWindow, ready, 'null', [port2]);
  await act(() => port2.onmessage?.(new MessageEvent('message', { data: true })));
  expect(current.getAttribute('aria-busy')).toBe('false');
});

const activityView = (mode: 'visible' | 'hidden') => <Activity mode={mode}>{view()}</Activity>;

it('keeps the ready iframe past its startup deadline after effects reconnect', async () => {
  vi.useFakeTimers();
  const { rerender } = render(activityView('visible'));
  const first = frame();
  const { port1, port2 } = new MessageChannel();
  port1.close();
  await post(first.contentWindow, ready, 'null', [port2]);
  await act(() => port2.onmessage?.(new MessageEvent('message', { data: true })));
  expect(first.getAttribute('aria-busy')).toBe('false');

  rerender(activityView('hidden'));
  expect(first.isConnected).toBe(true);
  rerender(activityView('visible'));
  expect(frame()).toBe(first);
  await act(() => vi.advanceTimersByTimeAsync(15_001));
  expect(frame()).toBe(first);

  await post(first.contentWindow, { type: CANVAS_ESCAPE_MESSAGE });
  expect(screen.getByRole('alert').textContent).toMatch(/was stopped/);
});

it('replaces an interrupted iframe whose one-shot port was closed', async () => {
  const { rerender } = render(activityView('visible'));
  const first = frame();
  const stale = first.contentWindow;
  const { port1, port2 } = new MessageChannel();
  port1.close();
  const closePort = vi.spyOn(port2, 'close');
  await post(stale, ready, 'null', [port2]);

  rerender(activityView('hidden'));
  expect(first.isConnected).toBe(true);
  expect(closePort).toHaveBeenCalledOnce();
  rerender(activityView('visible'));
  const current = frame();
  expect(current).not.toBe(first);
  expect(first.isConnected).toBe(false);

  const next = new MessageChannel();
  next.port1.close();
  const send = vi.spyOn(next.port2, 'postMessage');
  await post(stale, ready, 'null', [next.port2]);
  expect(send).not.toHaveBeenCalled();
  await post(current.contentWindow, ready, 'null', [next.port2]);
  expect(send).toHaveBeenCalledExactlyOnceWith(blob);
});

it('can finish startup after Strict Mode replays its effects', async () => {
  render(<StrictMode>{view()}</StrictMode>);
  const { port1, port2 } = new MessageChannel();
  port1.close();
  await post(frame().contentWindow, ready, 'null', [port2]);
  await act(() => port2.onmessage?.(new MessageEvent('message', { data: true })));
  expect(frame().getAttribute('aria-busy')).toBe('false');
});

it('renders after the old canvas limit, without decoding until Raw or Copy All is requested', async () => {
  const markup = await toBlob(`<!--${'x'.repeat(MAX_CANVAS_DOCUMENT_BYTES)}-->`);
  const read = vi.spyOn(markup, 'arrayBuffer');
  render(view(markup));
  expect(frame()).not.toBeNull();
  expect(tab('Rendered').getAttribute('aria-selected')).toBe('true');
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(button('Copy All'));
  const copy = vi.mocked(copyTextPromiseToClipboard);
  expect(copy).toHaveBeenCalledOnce();
  expect((await copy.mock.calls[0]?.[0])?.length).toBe(markup.size);
  await act(async () => undefined);
  expect(frame()).not.toBeNull();
});

it('skips unavailable Raw during keyboard navigation and keeps Download', async () => {
  const large = await toBlob(text);
  Object.defineProperty(large, 'size', { value: 10 * 1024 * 1024 + 1 });
  const read = vi.spyOn(large, 'arrayBuffer');
  render(view(large));
  const rendered = tab('Rendered');
  rendered.focus();
  fireEvent.keyDown(rendered, { key: 'End' });
  expect(document.activeElement).toBe(rendered);
  expect(rendered.getAttribute('aria-selected')).toBe('true');
  expect(tab('Raw')).toHaveProperty('disabled', true);
  expect(tab('Raw').getAttribute('aria-description')).toMatch(/exceeds the preview limits/);
  expect(screen.queryByRole('button', { name: 'Copy All' })).toBeNull();
  expect(button('Download')).toBeTruthy();
  expect(frame()).not.toBeNull();
  expect(read).not.toHaveBeenCalled();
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
