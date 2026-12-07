import { useEffect, useState } from 'react';
import type { MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { downloadCachedAttachment } from '../../event-store/cache/attachmentRepository';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../event-store/cache/db';
import { createSessionId } from '../../matrix/session/sessions';
import {
  MAX_CANVAS_DOCUMENT_BYTES,
  type ChatUiCanvas,
  type ChatUiCanvasDocument,
} from '../../matrix/protocol/chatUiProtocol';
import {
  getEventAttachmentOwnerForRevision,
  type EventAttachmentOwner,
} from '../../matrix/protocol/eventAttachments';

export type CanvasPage =
  { status: 'ready'; html: string } | { status: 'loading' } | { status: 'failed' };

export const MAX_CACHED_CANVAS_PAGES = 64;
let canvasPageCache = new WeakMap<MatrixClient, Map<string, string>>();
export const getCanvasDocumentCacheKey = ({ mxcUrl, encryptedFile }: ChatUiCanvasDocument) =>
  JSON.stringify([
    mxcUrl,
    // The digest identifies the ciphertext, not the plaintext returned by decryption.
    encryptedFile
      ? [encryptedFile.v, encryptedFile.key, encryptedFile.iv, encryptedFile.hashes.sha256]
      : null,
  ]);

export const getCachedCanvasDocument = (mx: MatrixClient, document: ChatUiCanvasDocument) => {
  const pages = canvasPageCache.get(mx);
  const key = getCanvasDocumentCacheKey(document);
  const html = pages?.get(key);
  if (pages && html !== undefined) {
    pages.delete(key);
    pages.set(key, html);
  }
  return html;
};

export const hydrateCachedCanvasDocument = async (
  mx: MatrixClient,
  roomId: string | undefined,
  document: ChatUiCanvasDocument,
  { owner, signal }: { owner?: EventAttachmentOwner; signal?: AbortSignal } = {}
): Promise<string | undefined> => {
  if (signal?.aborted) return undefined;
  const cached = getCachedCanvasDocument(mx, document);
  if (cached !== undefined) return cached;
  const cache = canvasPageCache;
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const writeLease = captureCacheStoreWriteLease(sessionId, owner?.roomId ?? roomId);
  const blob = await downloadCachedAttachment(
    mx,
    {
      mxcUri: document.mxcUrl,
      encryptedFile: document.encryptedFile,
      mimeType: 'text/html',
      tier: 'canvas',
    },
    { ...owner, maxBytes: MAX_CANVAS_DOCUMENT_BYTES, signal, writeLease }
  );
  const html = await blob.text();
  if (signal?.aborted || cache !== canvasPageCache || !isCacheStoreWriteLeaseCurrent(writeLease))
    return undefined;
  const pages = cache.get(mx) ?? new Map<string, string>();
  const key = getCanvasDocumentCacheKey(document);
  pages.delete(key);
  pages.set(key, html);
  if (pages.size > MAX_CACHED_CANVAS_PAGES) pages.delete(pages.keys().next().value!);
  cache.set(mx, pages);
  return html;
};

export const clearCanvasPageCache = (): void => {
  canvasPageCache = new WeakMap();
};

type Loaded = { mx: MatrixClient; key: string; page: CanvasPage };

/** Inline pages are ready at once; uploaded pages are fetched, decrypted, and cached. */
export function useCanvasPage(
  mx: MatrixClient,
  request: MatrixEvent,
  revisionEventId: string,
  canvas: ChatUiCanvas,
  attempt = 0
): CanvasPage {
  const document = 'document' in canvas ? canvas.document : undefined;
  // A retry is a new attempt at the same reference.
  const key = `${document ? getCanvasDocumentCacheKey(document) : ''}\n${attempt}`;
  const [loaded, setLoaded] = useState<Loaded>();
  const cached = document && getCachedCanvasDocument(mx, document);

  useEffect(() => {
    if (!document) return undefined;
    if (cached !== undefined) {
      // Keep showing this page even if it is later evicted from the shared cache.
      setLoaded({ mx, key, page: { status: 'ready', html: cached } });
      return undefined;
    }
    const controller = new AbortController();
    const finish = (page: CanvasPage) => {
      if (!controller.signal.aborted) setLoaded({ mx, key, page });
    };
    // The panel can show an older revision, which may be read but cannot claim the current owner.
    const owner = getEventAttachmentOwnerForRevision(request, revisionEventId);
    hydrateCachedCanvasDocument(mx, request.getRoomId(), document, {
      owner,
      signal: controller.signal,
    })
      .then((html) => finish(html === undefined ? { status: 'failed' } : { status: 'ready', html }))
      .catch(() => finish({ status: 'failed' }));
    return () => controller.abort();
    // The document's reference identifies its content. Cache eviction alone must not restart a load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mx, request, revisionEventId, key]);

  if ('html' in canvas) return { status: 'ready', html: canvas.html };
  if (cached !== undefined) return { status: 'ready', html: cached };
  return loaded?.mx === mx && loaded.key === key ? loaded.page : { status: 'loading' };
}
