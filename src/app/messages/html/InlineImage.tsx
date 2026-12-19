import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useState,
} from 'react';
import classNames from 'classnames';
import type { MatrixClient } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { AuthenticatedImage } from '../../avatars/AuthenticatedImage';
import { ImagePlaceholder } from '../../avatars/AuthenticatedImage.css';
import { useAvatarImage, useSyncReconnectCount } from '../../avatars/useAvatarImage';
import { revokeBlobUrl } from '../../lib/hooks/useBlobUrlCleanup';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import type { InlineMediaEntry, InlineMediaMap } from '../../matrix/protocol/inlineMedia';
import * as css from '../../rich-text/CustomHtml.css';
import { revealDirectionControls } from '../../ui/directional';
import { findScrollContainer } from '../../ui/disclosureReveal';
import { ImageOverlay } from '../content/ImageOverlay';
import { loadImageOriginal, type LoadedImageOriginal } from '../content/imageOriginal';
import {
  encryptedInlineImageSizeKey,
  getInlineImageSize,
  plainInlineImageSizeKey,
  rememberInlineImageSize,
  type InlineImageSize,
} from './inlineImageSizeCache';

export type InlineImageKind = 'standalone' | 'linked' | 'emoticon';

export type InlineMediaContextValue = { entries: InlineMediaMap; owner?: EventAttachmentOwner };

export const InlineMediaContext = createContext<InlineMediaContextValue | undefined>(undefined);

const displayAlt = (alt: string, kind: InlineImageKind): string =>
  kind === 'emoticon' ? alt : revealDirectionControls(alt);

const inlineImageClassName = (kind: InlineImageKind): string =>
  kind === 'emoticon' ? css.Emoticon() : css.InlineImage;

const resolveTimelineImageObserverOptions = (sentinel: HTMLElement): IntersectionObserverInit => ({
  root: findScrollContainer(sentinel),
  rootMargin: '800px 0px',
});

type ImageBoxProps = Pick<ComponentPropsWithoutRef<'img'>, 'width' | 'height' | 'style' | 'onLoad'>;

const hasExplicitSize = ({ width, height, style }: ImageBoxProps): boolean =>
  width !== undefined ||
  height !== undefined ||
  style?.width !== undefined ||
  style?.height !== undefined ||
  style?.inlineSize !== undefined ||
  style?.blockSize !== undefined ||
  style?.aspectRatio !== undefined;

const pendingBox = { width: '24rem', aspectRatio: '4 / 3' };

function useInlineImageBox(
  client: MatrixClient,
  sizeKey: string,
  kind: InlineImageKind,
  props: ImageBoxProps
) {
  const standalone = kind === 'standalone';
  const readSize = (): {
    client: MatrixClient;
    key: string;
    size?: InlineImageSize;
    loadedKey?: string;
  } => ({
    client,
    key: sizeKey,
    size: standalone ? getInlineImageSize(client, sizeKey) : undefined,
  });
  const [state, setState] = useState(readSize);
  let current = state;
  if (state.client !== client || state.key !== sizeKey) {
    current = readSize();
    setState(current);
  }

  const { size, loadedKey } = current;
  const reserveBox = standalone && !hasExplicitSize(props);
  const loading = reserveBox && !size && loadedKey !== sizeKey;
  let boxStyle = props.style;
  if (reserveBox && size) {
    const { width, height } = size;
    boxStyle = {
      ...boxStyle,
      width: `min(${width}px, calc(24rem * ${width / height}))`,
      aspectRatio: `${width} / ${height}`,
    };
  } else if (loading) boxStyle = { ...boxStyle, ...pendingBox };

  const onLoad: ImageBoxProps['onLoad'] = (event) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    const measured = rememberInlineImageSize(client, sizeKey, naturalWidth, naturalHeight);
    setState({ ...current, size: measured ?? size, loadedKey: sizeKey });
    props.onLoad?.(event);
  };
  return { boxStyle, hasKnownSize: !!size, loading, onLoad: standalone ? onLoad : props.onLoad };
}

function InlineImageButton(props: {
  alt: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  viewerSrc: string | undefined;
  downloadBlob?: Blob;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const label = props.alt || t('sharedUi.imageContent.view');
  return (
    <>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The inline image itself opens zoom without activating the parent message. */}
      <button
        type="button"
        className={css.InlineImageButton}
        data-message-disclosure-toggle=""
        aria-label={revealDirectionControls(label)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          props.onToggle(true);
        }}
      >
        {props.children}
      </button>
      {props.open && (
        <ImageOverlay
          src={props.viewerSrc}
          downloadBlob={props.downloadBlob}
          alt={label}
          inferDownloadExtension
          requestClose={() => props.onToggle(false)}
        />
      )}
    </>
  );
}

function EncryptedInlineImage({
  alt = '',
  client,
  entry,
  owner,
  kind,
  onError,
  src: _plainSrc,
  ...props
}: ComponentPropsWithoutRef<'img'> & {
  client: MatrixClient;
  entry: InlineMediaEntry;
  owner?: EventAttachmentOwner;
  kind: InlineImageKind;
}) {
  const [viewerSrc, setViewerSrc] = useState<string>();
  const [retryCount, setRetryCount] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    loaded?: LoadedImageOriginal;
    failedAt?: number;
  }>();
  const reconnectCount = useSyncReconnectCount(client);
  const latestRef = useLatestRef({ entry, owner, reconnectCount });
  const { file, mimeType } = entry;
  const entryKey = `${file.url}|${file.iv}|${file.hashes.sha256}|${file.key.k}|${mimeType ?? ''}`;
  const { boxStyle, hasKnownSize, loading, onLoad } = useInlineImageBox(
    client,
    encryptedInlineImageSizeKey(file.url, file.hashes.sha256),
    kind,
    props
  );

  if (
    result?.key === entryKey &&
    result.failedAt !== undefined &&
    result.failedAt < reconnectCount
  ) {
    setResult(undefined);
    setRetryCount((n) => n + 1);
  }

  useEffect(() => {
    const { entry: cur, owner: curOwner } = latestRef.current;
    const controller = new AbortController();
    let createdUrl: string | undefined;
    loadImageOriginal(client, {
      url: cur.file.url,
      mimeType: cur.mimeType,
      encInfo: cur.file,
      owner: curOwner,
      signal: controller.signal,
    }).then(
      (loaded) => {
        if (controller.signal.aborted) revokeBlobUrl(loaded.src);
        else {
          createdUrl = loaded.src;
          setResult({ key: entryKey, loaded });
        }
      },
      () =>
        !controller.signal.aborted &&
        setResult({ key: entryKey, failedAt: latestRef.current.reconnectCount })
    );
    return () => {
      controller.abort();
      if (createdUrl) revokeBlobUrl(createdUrl);
    };
  }, [client, entryKey, latestRef, retryCount]);

  const current = result?.key === entryKey ? result : undefined;
  const loaded = current?.loaded;
  const shownAlt = displayAlt(alt, kind);
  if (!loaded && !current && kind === 'standalone') {
    return (
      <span className={css.InlineImagePlaceholderWrap}>
        <span
          aria-hidden="true"
          className={classNames(
            ImagePlaceholder,
            css.InlineImage,
            !hasKnownSize && css.InlineImageLoading
          )}
          style={boxStyle}
        />
      </span>
    );
  }
  if (!loaded) return current || kind === 'linked' ? <>{shownAlt}</> : null;
  const img = (
    <img
      {...props}
      src={loaded.src}
      alt={shownAlt}
      className={classNames(inlineImageClassName(kind), loading && css.InlineImageLoading)}
      style={boxStyle}
      onLoad={onLoad}
      loading="lazy"
      onError={(event) => {
        setResult({ key: entryKey });
        onError?.(event);
      }}
    />
  );
  if (kind !== 'standalone') return img;
  return (
    <InlineImageButton
      alt={alt}
      open={viewerSrc === loaded.src}
      onToggle={(open) => setViewerSrc(open ? loaded.src : undefined)}
      viewerSrc={loaded.src}
      downloadBlob={loaded.downloadBlob}
    >
      {img}
    </InlineImageButton>
  );
}

function PlainInlineImage({
  alt = '',
  client,
  mxcUri,
  src,
  ...props
}: ComponentPropsWithoutRef<'img'> & { client: MatrixClient; mxcUri: string }) {
  const [viewerOpen, setViewerOpen] = useState(false);
  // Resolve a live URL on open so an inline image whose cached blob was evicted still opens.
  const viewer = useAvatarImage(viewerOpen ? src : undefined, client);
  const shownAlt = displayAlt(alt, 'standalone');
  const { boxStyle, loading, onLoad } = useInlineImageBox(
    client,
    plainInlineImageSizeKey(mxcUri),
    'standalone',
    props
  );
  return (
    <InlineImageButton
      alt={alt}
      open={viewerOpen}
      onToggle={setViewerOpen}
      viewerSrc={viewer.imageSrc}
      downloadBlob={viewer.downloadBlob}
    >
      <AuthenticatedImage
        {...props}
        client={client}
        src={src}
        alt={shownAlt}
        fallback={alt ? shownAlt : null}
        className={classNames(css.InlineImage, loading && css.InlineImageLoading)}
        style={boxStyle}
        onLoad={onLoad}
        getObserverOptions={resolveTimelineImageObserverOptions}
        loading="lazy"
      />
    </InlineImageButton>
  );
}

/** An inline homeserver image opens the same full-size viewer as link preview pictures. */
export function InlineImage({
  mxcUri,
  client,
  alt = '',
  kind = 'standalone',
  ...props
}: ComponentPropsWithoutRef<'img'> & {
  client: MatrixClient;
  mxcUri: string;
  kind?: InlineImageKind;
}) {
  const inlineMedia = useContext(InlineMediaContext);
  const shownAlt = displayAlt(alt, kind);
  const entry = inlineMedia?.entries.get(mxcUri);
  if (entry === null) return <>{shownAlt}</>;
  if (entry) {
    return (
      <EncryptedInlineImage
        {...props}
        client={client}
        entry={entry}
        owner={inlineMedia?.owner}
        alt={alt}
        kind={kind}
      />
    );
  }
  if (kind !== 'standalone') {
    return (
      <AuthenticatedImage
        {...props}
        client={client}
        alt={shownAlt}
        fallback={shownAlt}
        showFallbackWhileLoading={kind === 'linked'}
        getObserverOptions={kind === 'linked' ? resolveTimelineImageObserverOptions : undefined}
        className={inlineImageClassName(kind)}
        loading="lazy"
      />
    );
  }
  return <PlainInlineImage {...props} client={client} mxcUri={mxcUri} alt={alt} />;
}
