import { useContext, useEffect, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { ClientPrefix, type MatrixClient } from 'matrix-js-sdk';
import { useAuthoritativeClientConfig } from '../../config/useClientConfig';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { authenticatedMediaRequestInit, mxcUrlToHttp } from '../../matrix/mediaUrl';
import { createMatrixFetchFn } from '../../matrix/client/matrixClientFactory';
import { onClientDeactivate } from '../../matrix/client/closeClient';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { observeElementVisibility } from '../../lib/hooks/usePauseWhenHidden';
import { getMimeTypeBase } from '../../lib/mimeTypes';
import { isRecord } from '../../lib/isRecord';
import { untilAborted } from '../../lib/mindroomRequestError';
import { readBounded } from '../../lib/readBounded';
import { settingsAtom } from '../../preferences/settings';
import { shouldShowLinkFavicons } from '../../rich-text/linkFaviconPolicy';
import { TimelineRowsPositioning } from './TimelineRowsPositioning';
import { fetchPreviewIcon } from './urlPreviewCache';
import * as css from './MessageFavicon.css';

const MAX_ICON_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;

function hasIconHeader(bytes: Uint8Array, type: string): boolean {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'image/x-icon') {
    // ICO directory sizes are one byte each (zero means 256). Leave decoding to the browser.
    return (
      bytes.length >= 22 && header.getUint32(0) === 0x00000100 && header.getUint16(4, true) > 0
    );
  }
  if (
    bytes.length < 33 ||
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452 // IHDR
  ) {
    return false;
  }
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  return width > 0 && width <= 256 && height > 0 && height <= 256;
}

async function fetchIconResponse(mx: MatrixClient, url: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  const init = authenticatedMediaRequestInit(mx, url.href);
  if (!init) return undefined;
  const response = await createMatrixFetchFn()(url.href, {
    ...init,
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (response.ok && !response.redirected && !signal.aborted) return response;
  void response.body?.cancel().catch(() => undefined);
  return undefined;
}

async function loadIcon(
  mx: MatrixClient,
  iconUrl: string,
  signal: AbortSignal,
  allowedBySettings: () => boolean
) {
  if (!allowedBySettings()) return null;
  // The SDK's card-preview method follows redirects. Use only the authenticated endpoint here.
  const previewUrl = mx.http.getUrl('/media/preview_url', { url: iconUrl }, ClientPrefix.V1);
  const preview = await fetchIconResponse(mx, previewUrl, signal);
  if (!preview) return undefined;
  const metadata = await readBounded(preview.body, MAX_METADATA_BYTES, signal);
  const raw: unknown = JSON.parse(new TextDecoder().decode(metadata));
  if (!isRecord(raw)) return undefined;
  const mxc = raw['og:image'];
  const size = raw['matrix:image:size'];
  if (
    typeof mxc !== 'string' ||
    !mxc.startsWith('mxc://') ||
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size <= 0 ||
    size > MAX_ICON_BYTES ||
    Object.keys(raw).some(
      (key) => key !== 'matrix:image:size' && !/^og:image(?::(?:width|height|type))?$/.test(key)
    )
  )
    return undefined;
  // Use the original: the homeserver may not support thumbnailing ICO.
  const url = mxcUrlToHttp(mx, mxc, true, undefined, undefined, undefined, false, false);
  if (!url) return undefined;
  // The SDK implies allow_redirect for authenticated media; neither side should follow one.
  const target = new URL(url);
  target.searchParams.set('allow_redirect', 'false');
  if (!allowedBySettings()) return null;
  const response = await fetchIconResponse(mx, target, signal);
  if (!response) return undefined;
  const mime = getMimeTypeBase(response.headers.get('content-type') ?? '');
  const type = mime === 'image/vnd.microsoft.icon' ? 'image/x-icon' : mime;
  if (type !== 'image/x-icon' && type !== 'image/png') {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const bytes = await readBounded(response.body, size, signal);
  signal.throwIfAborted();
  if (!hasIconHeader(bytes, type)) return undefined;
  const blob = new Blob([bytes], { type });
  const src = URL.createObjectURL(blob);
  try {
    const probe = new Image();
    probe.src = src;
    await untilAborted(probe.decode(), signal);
    signal.throwIfAborted();
    return blob;
  } finally {
    URL.revokeObjectURL(src);
  }
}

async function loadActiveClientIcon(
  mx: MatrixClient,
  url: string,
  allowedBySettings: () => boolean
) {
  // One lifetime for the shared lookup, independent of the links that join it.
  const controller = new AbortController();
  const deadline = abortDeadline(15_000, controller.signal);
  const unsubscribe = onClientDeactivate(mx, () => controller.abort());
  try {
    return await loadIcon(mx, url, deadline.signal, allowedBySettings);
  } finally {
    unsubscribe();
    deadline.stop();
  }
}

function VisibleFavicon({ mx, url }: { mx: MatrixClient; url: string }) {
  const store = useStore();
  const marker = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<{ mx: MatrixClient; url: string; src: string }>();
  if (image && (image.mx !== mx || image.url !== url)) setImage(undefined);
  useEffect(() => {
    const link = marker.current?.parentElement;
    if (
      !link ||
      typeof IntersectionObserver !== 'function' ||
      typeof URL.createObjectURL !== 'function' ||
      typeof Image.prototype.decode !== 'function'
    )
      return undefined;
    // Callers already exclude encrypted rooms. Read live preferences without subscribing per link.
    const allowedBySettings = () => shouldShowLinkFavicons(store.get(settingsAtom), false);
    let cancelled = false;
    let src: string | undefined;
    let reveal: MutationObserver | undefined;
    const onVisibility = (visible: boolean) => {
      if (!visible) return;
      const coveredBy = link.closest('[inert]');
      if (coveredBy) {
        // Inert does not affect intersection. Ask for a fresh sample when the cover lifts.
        reveal ??= new MutationObserver(() => {
          reveal?.disconnect();
          stop();
          stop = observeElementVisibility(link, onVisibility);
        });
        reveal.observe(coveredBy, { attributeFilter: ['inert'] });
        return;
      }
      if (
        !link.getClientRects().length ||
        link.checkVisibility?.({ opacityProperty: true }) === false ||
        getComputedStyle(link).visibility !== 'visible'
      )
        return;
      stop();
      reveal?.disconnect();
      void fetchPreviewIcon(mx, url, () => loadActiveClientIcon(mx, url, allowedBySettings))
        .then((blob) => {
          if (cancelled || !blob) return;
          src = URL.createObjectURL(blob);
          setImage({ mx, url, src });
        })
        .catch(() => undefined);
    };
    let stop = observeElementVisibility(link, onVisibility);
    return () => {
      cancelled = true;
      reveal?.disconnect();
      stop();
      if (src) URL.revokeObjectURL(src);
    };
  }, [mx, store, url]);

  return (
    <>
      <span ref={marker} hidden />
      {image?.mx === mx && image.url === url && (
        <span aria-hidden="true" className={css.Adornment}>
          <img
            src={image.src}
            alt=""
            width={16}
            height={16}
            draggable={false}
            className={css.Icon}
            onError={() => setImage(undefined)}
          />
        </span>
      )}
    </>
  );
}

export function MessageFavicon({ url }: { url: string }) {
  const mx = useOptionalMatrixClient();
  const paused = usePanePaused();
  const positioning = useContext(TimelineRowsPositioning);
  const config = useAuthoritativeClientConfig();
  // A cached enabled value cannot start a lookup while the deployment switch is being refreshed.
  return mx &&
    !paused &&
    !positioning &&
    typeof config === 'object' &&
    config.messageRendering?.linkFavicons !== false ? (
    <VisibleFavicon mx={mx} url={url} />
  ) : null;
}
