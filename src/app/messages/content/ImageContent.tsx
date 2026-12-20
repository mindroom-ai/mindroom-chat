import { floatingChipSurface } from '../../ui/glass/Surface.css';
import React, {
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Icon, Icons, Spinner, Text, as } from 'folds';
import classNames from 'classnames';
import type { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { KitButton } from '../../ui/kit/Button';
import type { IEncryptedFile, IImageInfo } from '../../matrix/types/common';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { BlurHash, getInfoBlurHash } from '../../ui/media/BlurHash';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { AsyncStatus, useAsyncCallback } from '../../lib/hooks/useAsyncCallback';
import { revokeBlobUrl, useBlobUrlCleanup } from '../../lib/hooks/useBlobUrlCleanup';
import {
  AttachmentByteLimitError,
  downloadCachedAttachment,
} from '../../event-store/cache/attachmentRepository';
import { canUseServerThumbnail, loadServerScaledPicture } from './serverThumbnail';
import { revealDirectionControls } from '../../ui/directional';
import { Chip } from '../../ui/glass/GlassPrimitives';
import { useRowInteraction } from '../../ui/rowInteraction';
import { getBlobSafeMimeType, FALLBACK_MIMETYPE, isHeicMimeType } from '../../lib/mimeTypes';
import { HeicDecodeError, loadImageOriginal } from './imageOriginal';
import { useLongPress } from '../../lib/hooks/useLongPress';
import { hasAttachmentLink } from '../MessageCopyLinkItem';
import { AttachmentActions } from './AttachmentActions';
import { ImageGallery } from './ImageGallery';
import { ImageSlidesContext, type ImageSlide } from './imageSlides';
import * as css from './style.css';

type RenderImageContentProps = {
  src: string;
  alt: string;
  title: string;
  tabIndex: number;
  onClick: () => void;
  /** Opens the viewer on Enter, since the image is focusable. */
  onKeyDown: (evt: React.KeyboardEvent<HTMLElement>) => void;
  onLoad: () => void;
  onError: () => void;
};

type ImageContentProps = {
  body: string;
  attachmentKey: string;
  mimeType?: string;
  url: string;
  info?: IImageInfo;
  encInfo?: EncryptedAttachmentInfo;
  owner?: EventAttachmentOwner;
  /** Show contextual attachment actions on Matrix photos, not stickers. */
  showAttachmentShortcuts?: boolean;
  groupedAttachment?: boolean;
  /** Load the image right away instead of on a click. */
  autoPlay?: boolean;
  markedAsSpoiler?: boolean;
  onFallbackToFile?: () => void;
  fallback?: ReactNode;
  albumMore?: number;
  renderImage: (props: RenderImageContentProps) => ReactNode;
};

type ImageThumbnail = {
  mxcUri: string;
  mimeType: string;
  encryptedFile?: IEncryptedFile;
};

/** The thumbnail the sender attached (plain or encrypted), if any. */
const getImageThumbnail = (info: IImageInfo | undefined): ImageThumbnail | undefined => {
  const encryptedFile = info?.thumbnail_file;
  const mxcUri = encryptedFile?.url ?? info?.thumbnail_url;
  if (typeof mxcUri !== 'string' || !mxcUri) return undefined;
  const declared = info?.thumbnail_info?.mimetype;
  if (typeof declared === 'string' && isHeicMimeType(declared)) return undefined;
  return {
    mxcUri,
    encryptedFile,
    mimeType: declared ? getBlobSafeMimeType(declared) : FALLBACK_MIMETYPE,
  };
};

/** A layer over the whole image box that centres what it holds, such as a button or spinner. */
function CenteredLayer({ children, aboveBadge }: { children: ReactNode; aboveBadge?: boolean }) {
  return (
    <Box
      className={classNames(css.AbsoluteContainer, aboveBadge && css.AbovePhotoMore)}
      alignItems="Center"
      justifyContent="Center"
    >
      {children}
    </Box>
  );
}

/**
 * An `m.image` attachment: loads the image (right away, or on "View" without `autoPlay`), keeps
 * a spoiler blurred until it is revealed, and opens the full viewer on click or Enter, which
 * pages on through the conversation's other pictures (ImageGallery.tsx).
 */
export const ImageContent = as<'div', ImageContentProps>(
  (
    {
      body,
      attachmentKey,
      url,
      mimeType,
      info,
      encInfo,
      owner,
      showAttachmentShortcuts,
      groupedAttachment,
      autoPlay = true,
      markedAsSpoiler = false,
      onFallbackToFile,
      fallback,
      albumMore,
      renderImage,
      className,
      style,
      ...props
    },
    ref
  ) => {
    const { t } = useTranslation();
    const filenameId = useId();
    const mx = useMatrixClient();
    const imageSlides = useContext(ImageSlidesContext);
    const [localSlide, setLocalSlide] = useState<ImageSlide>();
    const [loaded, setLoaded] = useState(false);
    const [failed, setFailed] = useState(false);
    const [spoilerRevealed, setSpoilerRevealed] = useState(!markedAsSpoiler);

    // Callers rebuild the owner and file objects on each render; the load follows what they
    // identify (the event revision and the file), not their identity.
    const ownerRef = useRef(owner);
    ownerRef.current = owner;
    const encInfoRef = useRef(encInfo);
    encInfoRef.current = encInfo;
    const ownerKey = owner ? `${owner.roomId}|${owner.eventId}|${owner.revisionTs}` : '';
    const encKey = encInfo ? `${encInfo.iv}|${encInfo.hashes?.sha256 ?? ''}` : '';

    // The timeline shows the sender's thumbnail when there is one, else for an unencrypted photo
    // one the homeserver scales; the viewer loads the original.
    const thumbnail = getImageThumbnail(info);
    const serverScaled = !thumbnail && canUseServerThumbnail(mimeType, !!encInfo);
    const thumbnailRef = useRef(thumbnail);
    thumbnailRef.current = thumbnail;
    const thumbnailKey = thumbnail ? `${thumbnail.mxcUri}|${thumbnail.mimeType}` : '';

    const abortRef = useRef<AbortController>(undefined);
    const onFallbackRef = useRef(onFallbackToFile);
    onFallbackRef.current = onFallbackToFile;
    useEffect(() => () => abortRef.current?.abort(), []);

    const loadOriginal = useCallback(async () => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const { src } = await loadImageOriginal(mx, {
          owner: ownerRef.current,
          url,
          encInfo: encInfoRef.current,
          mimeType,
          signal: controller.signal,
        });
        return src;
      } catch (error) {
        if (
          !controller.signal.aborted &&
          (error instanceof HeicDecodeError || error instanceof AttachmentByteLimitError)
        ) {
          onFallbackRef.current?.();
        }
        throw error;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mx, ownerKey, url, encKey, mimeType]);

    const [srcState, loadSrc] = useAsyncCallback(
      useCallback(async () => {
        const preview = thumbnailRef.current;
        if (!preview && serverScaled)
          return loadServerScaledPicture(mx, url, loadOriginal, ownerRef.current);
        if (!preview) return loadOriginal();
        const blob = await downloadCachedAttachment(mx, {
          owner: ownerRef.current,
          mxcUri: preview.mxcUri,
          encryptedFile: preview.encryptedFile,
          mimeType: preview.mimeType,
        });
        return URL.createObjectURL(blob);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [mx, ownerKey, thumbnailKey, serverScaled, url, loadOriginal]),
      revokeBlobUrl
    );
    useBlobUrlCleanup(srcState);

    // The failure shows through `srcState`; a replaced request needs nothing.
    const load = useCallback(() => {
      Promise.resolve(loadSrc()).catch(() => undefined);
    }, [loadSrc]);

    useEffect(() => {
      if (autoPlay) load();
    }, [autoPlay, load]);

    const closeLocalViewer = useCallback(() => setLocalSlide(undefined), []);

    const src = srcState.status === AsyncStatus.Success ? srcState.data : undefined;
    const ready = !!src && loaded && !failed && spoilerRevealed;
    const needsLoad = !autoPlay && srcState.status === AsyncStatus.Idle;
    const loadFailed = failed || srcState.status === AsyncStatus.Error;
    const unavailable = needsLoad || loadFailed || (!!src && !spoilerRevealed);
    const shortcuts = showAttachmentShortcuts && hasAttachmentLink(owner);
    const viewerOpen = !!localSlide || (!!owner && owner.eventId === imageSlides?.openingEventId);
    useRowInteraction(viewerOpen);
    const showActions =
      shortcuts &&
      !viewerOpen &&
      (spoilerRevealed || groupedAttachment || (!autoPlay && (needsLoad || loadFailed)));
    const showFilename = showActions && (needsLoad || loadFailed);
    const photoGesture = ready && shortcuts;
    const longPress = useLongPress(
      (_x, _y, element) => element.focus({ preventScroll: true }),
      (evt) =>
        evt.target instanceof Element &&
        evt.currentTarget.contains(evt.target) &&
        !!evt.target.closest('[data-photo-preview]')
    );
    const blurHash = getInfoBlurHash(info);
    const aspectRatio = info?.w && info?.h ? `${info.w} / ${info.h}` : undefined;
    // The name shows its direction controls, so `scan<U+202E>gpj.exe` cannot pass for a JPEG; the
    // viewer gets it as it is, to show it the same way and save the file under it.
    const shownName = revealDirectionControls(body);
    const caption = { alt: shownName, title: shownName };
    const showViewer = () => {
      if (!spoilerRevealed) return;
      // The viewer loads and saves the original, never the timeline's thumbnail.
      const slide: ImageSlide = {
        eventId: owner?.eventId ?? '',
        body,
        url,
        mimeType: mimeType ?? FALLBACK_MIMETYPE,
        info: info ?? {},
        encInfo,
        owner,
      };
      if (owner && imageSlides?.openViewer) imageSlides.openViewer(slide, attachmentKey);
      else setLocalSlide(slide);
    };
    const showViewerOnEnter = (evt: React.KeyboardEvent<HTMLElement>) => {
      if (evt.key !== 'Enter') return;
      evt.preventDefault();
      showViewer();
    };

    const actions = showActions && (
      <>
        {showFilename && (
          <Text as="span" id={filenameId} size="T200" className={css.PhotoFilename}>
            {shownName}
          </Text>
        )}
        <Box
          className={unavailable ? undefined : css.PhotoActions}
          alignItems="Center"
          gap="100"
          data-file-actions=""
        >
          <AttachmentActions
            filename={body}
            url={url}
            mimeType={mimeType ?? FALLBACK_MIMETYPE}
            encInfo={encInfo}
            owner={owner}
          />
        </Box>
      </>
    );

    const more = !!albumMore && !markedAsSpoiler && (
      <KitButton
        type="button"
        fill="None"
        pill
        className={classNames(css.PhotoMore, !fallback && css.PhotoMoreOverlay)}
        aria-label={t('sharedUi.imageContent.viewMorePhotos', { count: albumMore })}
        onClick={showViewer}
      >
        <Text as="span" size="B300" dir="ltr">
          {t('sharedUi.imageContent.morePhotos', { count: albumMore })}
        </Text>
      </KitButton>
    );
    const previewStyle = albumMore === undefined ? (style ?? { aspectRatio }) : undefined;
    const preview = (
      <Box
        className={classNames(
          css.RelativeBase,
          photoGesture && css.PhotoFrame,
          shortcuts && unavailable && css.PhotoUnavailable,
          albumMore !== undefined && css.AlbumPhoto,
          className
        )}
        // The frame clips the spoiler's filter output; the revealed action tray can overflow.
        style={spoilerRevealed ? previewStyle : { ...previewStyle, overflow: 'hidden' }}
        {...props}
        {...(photoGesture && longPress)}
        tabIndex={photoGesture ? -1 : undefined}
        ref={ref}
      >
        {blurHash && !loaded && <BlurHash hash={blurHash} className={css.PhotoPreview} />}
        {src && (
          <Box
            className={classNames(
              css.AbsoluteContainer,
              css.PhotoPreview,
              !spoilerRevealed && css.Blur
            )}
            data-photo-preview={photoGesture ? '' : undefined}
            onContextMenu={
              photoGesture
                ? (evt) => {
                    // Touch holds belong to the photo, but a desktop right-click still opens the message menu.
                    const { nativeEvent } = evt;
                    const pointer = 'pointerType' in nativeEvent && nativeEvent.pointerType;
                    if (
                      pointer
                        ? pointer === 'touch'
                        : globalThis.matchMedia?.('(hover: none)').matches
                    ) {
                      evt.preventDefault();
                      evt.stopPropagation();
                    }
                  }
                : undefined
            }
          >
            {renderImage({
              src,
              ...caption,
              tabIndex: spoilerRevealed ? 0 : -1,
              onClick: showViewer,
              onKeyDown: showViewerOnEnter,
              onLoad: () => setLoaded(true),
              onError: () =>
                isHeicMimeType(mimeType ?? '') && onFallbackRef.current
                  ? onFallbackRef.current()
                  : setFailed(true),
            })}
          </Box>
        )}
        {!spoilerRevealed && src && !loadFailed && (
          <CenteredLayer>
            <Chip
              className={floatingChipSurface({ variant: 'Secondary' })}
              variant="Secondary"
              radii="Pill"
              data-message-disclosure-toggle=""
              onClick={() => setSpoilerRevealed(true)}
            >
              <Text size="B300">{t('sharedUi.imageContent.spoiler')}</Text>
            </Chip>
          </CenteredLayer>
        )}
        {needsLoad && (
          <CenteredLayer aboveBadge={!!more}>
            <KitButton
              fill="Solid"
              aria-labelledby={showFilename ? `${filenameId}-view ${filenameId}` : undefined}
              data-message-disclosure-toggle=""
              onClick={load}
            >
              <Text as="span" id={`${filenameId}-view`} size="B300">
                {t('sharedUi.imageContent.view')}
              </Text>
            </KitButton>
          </CenteredLayer>
        )}
        {(srcState.status === AsyncStatus.Loading || (src && !loaded && !failed)) &&
          (spoilerRevealed || !src) && (
            <CenteredLayer>
              <Spinner variant="Secondary" size="400" />
            </CenteredLayer>
          )}
        {loadFailed && (
          <CenteredLayer aboveBadge={!!more}>
            <KitButton
              tone="critical"
              aria-labelledby={showFilename ? `${filenameId}-retry ${filenameId}` : undefined}
              data-message-disclosure-toggle=""
              onClick={() => {
                setFailed(false);
                setLoaded(false);
                load();
              }}
              before={<Icon size="50" src={Icons.Warning} />}
            >
              <Text as="span" id={`${filenameId}-retry`} size="B300">
                {t('sharedUi.imageContent.retry')}
              </Text>
            </KitButton>
          </CenteredLayer>
        )}
        {ready && actions}
        {more}
      </Box>
    );

    return (
      <>
        {fallback ? (
          <>
            {fallback}
            {more}
          </>
        ) : (
          <>
            {shortcuts && albumMore === undefined ? (
              <div className={css.PhotoTraySpace} style={{ inlineSize: style?.width }}>
                {preview}
              </div>
            ) : (
              preview
            )}
            {unavailable && actions}
          </>
        )}
        {localSlide && <ImageGallery slide={localSlide} requestClose={closeLocalViewer} />}
      </>
    );
  }
);
