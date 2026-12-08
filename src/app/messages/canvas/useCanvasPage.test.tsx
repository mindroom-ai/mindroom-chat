// @vitest-environment jsdom

import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';
import { MatrixEvent, createClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatUiCanvas, ChatUiCanvasDocument } from '../../matrix/protocol/chatUiProtocol';
import {
  type CanvasPage,
  clearCanvasPageCache,
  hydrateCachedCanvasDocument,
  useCanvasPage,
} from './useCanvasPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const download = vi.hoisted(() => vi.fn());
vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: download,
}));

let container: HTMLDivElement;
let root: Root;
let page: CanvasPage | undefined;
const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
const request = new MatrixEvent({
  room_id: '!room:example.org',
  event_id: '$canvas',
  origin_server_ts: 10,
  type: 'm.room.message',
  content: {},
});
const owner = { roomId: '!room:example.org', eventId: '$canvas', revisionTs: 10, revisionId: '' };
const encryptedFile = {
  url: 'mxc://example.org/enc',
  v: 'v2',
  key: { alg: 'A256CTR', key_ops: ['decrypt'], kty: 'oct', k: 'first' },
  iv: 'first-iv',
  hashes: { sha256: 'ciphertext-digest' },
};

function Probe({ canvas, attempt }: { canvas: ChatUiCanvas; attempt: number }) {
  page = useCanvasPage(mx, request, '$canvas', canvas, attempt);
  return null;
}

const render = async (canvas: ChatUiCanvas, attempt = 0) => {
  await act(async () => {
    root.render(<Probe canvas={canvas} attempt={attempt} />);
  });
  // Let the download promise chain settle.
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
  download.mockReset();
  clearCanvasPageCache();
});

afterEach(() => {
  act(() => root.unmount());
});

describe('useCanvasPage', () => {
  it('uses inline HTML as is', async () => {
    await render({ title: 'T', html: '<p>hi</p>' });
    expect(page).toEqual({ status: 'ready', html: '<p>hi</p>' });
    expect(download).not.toHaveBeenCalled();
  });

  it('downloads and decrypts an uploaded page within the page limit', async () => {
    download.mockResolvedValue({ text: async () => '<h1>Report</h1>' });
    await render({
      title: 'T',
      document: { mxcUrl: 'mxc://example.org/enc', encryptedFile, size: 15 },
    });
    expect(page).toEqual({ status: 'ready', html: '<h1>Report</h1>' });
    expect(download).toHaveBeenCalledWith(
      mx,
      { mxcUri: 'mxc://example.org/enc', encryptedFile, mimeType: 'text/html', tier: 'canvas' },
      expect.objectContaining({
        ...owner,
        maxBytes: 4 * 1024 * 1024,
      })
    );
  });

  it('renders a previously loaded upload synchronously when its row remounts', async () => {
    const canvas = { title: 'T', document: { mxcUrl: 'mxc://example.org/remount', size: 15 } };
    const html = '<p>Report</p>';
    download.mockResolvedValue({ text: async () => html });
    await render(canvas);
    expect(page).toEqual({ status: 'ready', html });
    act(() => root.render(null));
    download.mockReturnValue(new Promise(() => undefined));
    act(() => root.render(<Probe canvas={canvas} attempt={0} />));
    expect(page).toEqual({ status: 'ready', html });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['key', { ...encryptedFile, key: { ...encryptedFile.key, k: 'other' } }],
    ['IV', { ...encryptedFile, iv: 'other-iv' }],
    ['plain reference', undefined],
  ] as const)(
    'does not reuse decrypted HTML for a different %s at the same URL',
    async (_, changed) => {
      const document: ChatUiCanvasDocument = { mxcUrl: encryptedFile.url, encryptedFile, size: 15 };
      download.mockResolvedValueOnce({ text: async () => '<p>First</p>' });
      await render({ title: 'T', document });
      expect(page).toEqual({ status: 'ready', html: '<p>First</p>' });

      download.mockReturnValueOnce(new Promise(() => undefined));
      act(() =>
        root.render(
          <Probe
            canvas={{ title: 'T', document: { ...document, encryptedFile: changed } }}
            attempt={0}
          />
        )
      );
      expect(page).toEqual({ status: 'loading' });
      expect(download).toHaveBeenCalledTimes(2);
    }
  );

  it('uses a warmed document on the first render until the cache is cleared', async () => {
    const document = { mxcUrl: 'mxc://example.org/warmed', size: 15 };
    const canvas = { title: 'T', document };
    const html = '<p>Warmed</p>';
    download.mockResolvedValueOnce({ text: async () => html });
    await expect(hydrateCachedCanvasDocument(mx, owner.roomId, document, { owner })).resolves.toBe(
      html
    );
    await expect(hydrateCachedCanvasDocument(mx, owner.roomId, document, { owner })).resolves.toBe(
      html
    );
    act(() => root.render(<Probe canvas={canvas} attempt={0} />));
    expect(page).toEqual({ status: 'ready', html });
    expect(download).toHaveBeenCalledTimes(1);

    act(() => root.render(null));
    clearCanvasPageCache();
    download.mockReturnValue(new Promise(() => undefined));
    act(() => root.render(<Probe canvas={canvas} attempt={0} />));
    expect(page).toEqual({ status: 'loading' });
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('does not repopulate the cache from a download started before cleanup', async () => {
    const document = { mxcUrl: 'mxc://example.org/stale', size: 15 };
    let finish!: (blob: { text: () => Promise<string> }) => void;
    download.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const loading = hydrateCachedCanvasDocument(mx, owner.roomId, document, { owner });
    clearCanvasPageCache();
    finish({ text: async () => '<p>Old session</p>' });
    await expect(loading).resolves.toBeUndefined();
  });

  it('reports a page that cannot be loaded', async () => {
    download.mockRejectedValue(new Error('404'));
    await render({ title: 'T', document: { mxcUrl: 'mxc://example.org/gone', size: 10 } });
    expect(page).toEqual({ status: 'failed' });
  });

  it('retries when the document download fails validation', async () => {
    const document = { mxcUrl: 'mxc://example.org/page', size: 10 };
    download.mockRejectedValueOnce(new Error('Empty canvas document'));
    await render({ title: 'T', document });
    expect(page).toEqual({ status: 'failed' });
    download.mockResolvedValueOnce({ text: async () => '<p>ok</p>' });
    await render({ title: 'T', document }, 1);
    expect(page).toEqual({ status: 'ready', html: '<p>ok</p>' });
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('abandons a download when the page reference changes', async () => {
    let finishFirst: (value: { text: () => Promise<string> }) => void = () => undefined;
    download.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        })
    );
    download.mockResolvedValueOnce({ text: async () => '<p>second</p>' });
    await render({ title: 'T', document: { mxcUrl: 'mxc://example.org/one', size: 10 } });
    await render({ title: 'T', document: { mxcUrl: 'mxc://example.org/two', size: 10 } });
    await act(async () => finishFirst({ text: async () => '<p>first</p>' }));
    expect(page).toEqual({ status: 'ready', html: '<p>second</p>' });
    expect(download.mock.calls[0]![2].signal.aborted).toBe(true);
  });
});
