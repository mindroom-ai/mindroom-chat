import { useContext, useEffect, useRef, useState } from 'react';
import { ClientPrefix, type MatrixClient } from 'matrix-js-sdk';
import { useAuthoritativeClientConfig } from '../../config/useClientConfig';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { authenticatedMediaRequestInit, mxcUrlToHttp } from '../../matrix/mediaUrl';
import { withCloudflareAccessToken } from '../../matrix/client/matrixClientFactory';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { observeElementVisibility } from '../../lib/hooks/usePauseWhenHidden';
import { getBlobSafeMimeType, getMimeTypeBase } from '../../lib/mimeTypes';
import { isRecord } from '../../lib/isRecord';
import { readBounded } from '../../lib/readBounded';
import { TimelineRowsPositioning } from './TimelineRowsPositioning';
import { fetchPreviewIcon } from './urlPreviewCache';

const MAX_ICON_BYTES = 256 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;

async function fetchIconResponse(mx: MatrixClient, url: URL, signal: AbortSignal) {
  const init = authenticatedMediaRequestInit(mx, url.href);
  if (!init) return undefined;
  const response = await fetch(
    url.href,
    withCloudflareAccessToken(url, {
      ...init,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal,
    })
  );
  if (response.ok && !response.redirected) return response;
  void response.body?.cancel().catch(() => undefined);
  return undefined;
}

async function loadIcon(mx: MatrixClient, iconUrl: string) {
  // The SDK's card-preview method follows redirects. Use only the authenticated endpoint here.
  const previewUrl = mx.http.getUrl('/media/preview_url', { url: iconUrl }, ClientPrefix.V1);
  const signal = AbortSignal.timeout(15_000);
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
  const response = await fetchIconResponse(mx, target, signal);
  if (!response) return undefined;
  const mime = getMimeTypeBase(response.headers.get('content-type') ?? '');
  const type =
    mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon'
      ? 'image/x-icon'
      : getBlobSafeMimeType(mime);
  if (!type.startsWith('image/')) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const bytes = await readBounded(response.body, size, signal);
  return bytes.length ? new Blob([bytes], { type }) : undefined;
}

function VisibleFavicon({ mx, url }: { mx: MatrixClient; url: string }) {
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
    let cancelled = false;
    let src: string | undefined;
    const stop = observeElementVisibility(link, (visible) => {
      if (
        !visible ||
        !link.getClientRects().length ||
        link.closest('[inert]') ||
        link.checkVisibility?.({ opacityProperty: true }) === false ||
        getComputedStyle(link).visibility !== 'visible'
      )
        return;
      stop();
      void fetchPreviewIcon(mx, url, () => loadIcon(mx, url))
        .then(async (blob) => {
          if (cancelled || !blob) return;
          src = URL.createObjectURL(blob);
          const probe = new Image();
          probe.src = src;
          await probe.decode();
          if (!cancelled) setImage({ mx, url, src });
        })
        .catch(() => {
          if (!cancelled && src) URL.revokeObjectURL(src);
          src = undefined;
        });
    });
    return () => {
      cancelled = true;
      stop();
      if (src) URL.revokeObjectURL(src);
    };
  }, [mx, url]);

  return (
    <>
      <span ref={marker} hidden />
      {image?.mx === mx && image.url === url && (
        <img
          src={image.src}
          alt=""
          aria-hidden="true"
          width={16}
          height={16}
          draggable={false}
          style={{
            display: 'inline-block',
            width: '1em',
            height: '1em',
            objectFit: 'contain',
            verticalAlign: '-0.125em',
            marginInlineEnd: '0.25em',
            backgroundColor: '#fff',
            borderRadius: '0.15em',
            padding: '1px',
            boxSizing: 'border-box',
          }}
          onError={() => setImage(undefined)}
        />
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
