import { useCallback, useEffect, useId, useRef, useState, type Ref, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Box, Icon, Icons, Spinner, Text, as } from 'folds';
import { KitButton } from '../../ui/kit/Button';
import { useZoom } from '../../lib/hooks/useZoom';
import { usePan } from '../../lib/hooks/usePan';
import { downloadMedia } from '../../matrix/matrix';
import { saveFile } from '../../native/nativeFileSave';
import { DOWNLOAD_MIME_TYPE } from '../content/attachmentDownload';
import { documentIsRightToLeft, revealDirectionControls } from '../../ui/directional';
import type { EventAttachmentOwner } from '../../matrix/protocol/eventAttachments';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import {
  animateSwipeElements,
  SWIPE_PRIORITY,
  type InteractiveSwipeBegin,
} from '../../navigation/interactiveSwipe';
import { useEdgeSwipe } from '../../navigation/useEdgeSwipe';
import {
  ImageViewerControls,
  STEPS,
  stepIcon,
  stepLabel,
  type DownloadState,
  type StepDelta,
} from './ImageViewerControls';
import { useImageViewerPress } from './useImageViewerPress';
import { getImageDownloadName } from './imageDownloadName';
import * as css from './ImageViewer.css';

const ZOOM_STEP = 0.2;
// A double press switches between fitting the image and this closer look.
const CLOSE_LOOK_ZOOM = 2;
const MAX_DOTS = 10;

type UncappedDownload = { key: string; load: () => Promise<Blob> };

/**
 * Saves the picture as `fileName`. A failed save keeps its bytes for Retry while that picture
 * is still active. Successful saves and paging both release the retry data.
 */
const useSaveMedia = (
  src: string | undefined,
  fileName: string,
  inferDownloadExtension: boolean,
  downloadBlob?: Blob,
  uncappedDownload?: UncappedDownload
) => {
  const mediaKey: string | Blob | undefined = downloadBlob ?? src ?? uncappedDownload?.key;
  const [saved, setSaved] = useState<{
    key: string | Blob;
    state: DownloadState;
    retryBlob?: Blob;
  }>();
  if (saved && saved.key !== mediaKey) setSaved(undefined);
  const state = saved?.state ?? 'idle';

  const save = async () => {
    if (!mediaKey || state === 'saving') return;
    const saving = { key: mediaKey, state: 'saving' } as const;
    // Compare attempts, not keys: the viewer may have left and returned to the same picture.
    const finish = (next: typeof saved) => setSaved((prev) => (prev === saving ? next : prev));
    setSaved(saving);
    let blob = saved?.retryBlob;
    try {
      blob ??= downloadBlob ?? (await (uncappedDownload?.load() ?? downloadMedia(src ?? '')));
      const name = inferDownloadExtension ? getImageDownloadName(fileName, blob.type) : fileName;
      await saveFile(new Blob([blob], { type: DOWNLOAD_MIME_TYPE }), name);
      finish(undefined);
    } catch {
      finish({ key: mediaKey, state: 'failed', retryBlob: blob });
    }
  };

  return [state, save] as const;
};

export type ImageViewerProps = {
  alt: string;
  /** The picture; until it is there the image area shows a spinner. */
  src?: string;
  /** Original attachment bytes to save, even if no display image is available. */
  downloadBlob?: Blob;
  /** Suggest a missing image suffix when alt text is used instead of an attachment filename. */
  inferDownloadExtension?: boolean;
  allowDownload?: boolean;
  attachmentOwner?: EventAttachmentOwner;
  /** Retryable explicit download when the original exceeds the preview budget. */
  uncappedDownload?: UncappedDownload;
  maxZoom?: number;
  requestClose: () => void;
  /** Closes More if open, so the overlay can give it first refusal on Escape. */
  dismissMenuRef?: Ref<() => boolean>;
  /** Set when the picture failed to load: the image area offers Retry in its place. */
  onRetry?: () => void;
  /** The picture downloaded but does not decode. */
  onImageError?: () => void;
  /** Where the picture sits among the conversation's; with more than one the viewer pages. */
  position?: { index: number; count: number };
  /**
   * A key or a swipe asks for every step, past the ends `position` knows of too, since a picture
   * may have arrived since: the owner stops at the real ends. The arrows stop at the known ones.
   */
  onStep?: (delta: StepDelta) => void;
  /** On phones, the viewer's screen: a swipe from its left edge closes the viewer at fit. */
  edgeSwipeArea?: RefObject<Element | null>;
  /** On phones, the overlay surface wrapping the viewer and backdrop so pinches spanning the exposed strip still zoom the image. */
  pinchSurfaceRef?: RefObject<HTMLElement | null>;
  /** The whole dialog, including the More shield, receives modifier-wheel zoom. */
  wheelSurfaceRef?: RefObject<HTMLElement | null>;
};

// Keys typed into a field, or into another dialog over the viewer (Settings), are not for it.
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

const keyIsElsewhere = (target: EventTarget | null, viewer: Element | null): boolean => {
  if (!(target instanceof Element)) return false;
  if (target.closest(EDITABLE)) return true;
  const dialog = target.closest('[role="dialog"]');
  return !!dialog && !dialog.contains(viewer);
};

/**
 * The step of the right arrow key (`rightward`) or the left one, which follow the reading
 * direction. A swipe to the left steps as the right arrow does.
 */
const arrowStep = (rightward: boolean): StepDelta =>
  rightward !== documentIsRightToLeft() ? 1 : -1;

/**
 * Shows an image full size with zoom, pan, and a download that can be retried. Given a
 * `position` among several pictures, its arrows, the arrow keys and a swipe at fit step to the
 * previous or next one; the ends stop. Given an `edgeSwipeArea`, a swipe from its left edge at fit
 * closes it.
 */
export const ImageViewer = as<'div', ImageViewerProps>(
  (
    {
      requestClose,
      alt,
      src,
      downloadBlob,
      inferDownloadExtension = false,
      allowDownload = true,
      attachmentOwner,
      uncappedDownload,
      maxZoom,
      onRetry,
      onImageError,
      dismissMenuRef,
      position,
      onStep,
      edgeSwipeArea,
      pinchSurfaceRef,
      wheelSurfaceRef,
      className,
      ...props
    },
    ref
  ) => {
    const { t } = useTranslation();
    const [downloadState, download] = useSaveMedia(
      src,
      alt,
      inferDownloadExtension,
      downloadBlob,
      uncappedDownload
    );
    const [quiet, setQuiet] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    // The shown name reveals direction controls; they are not changed for the download.
    const shownAlt = revealDirectionControls(alt);
    const nameId = useId();
    const canZoom = !!src && !onRetry;
    const imageRef = useRef<HTMLImageElement>(null);
    const pictureRef = useRef<HTMLButtonElement>(null);
    const gestureAreaRef = useRef<HTMLDivElement>(null);
    // Zoom around the cursor or fingers. Only events call this, so `panning` is set by then.
    const { zoom, zoomIn, zoomOut, setZoom, zoomAtPoint, zoomTargetRef, isZooming, aimed } =
      useZoom(
        ZOOM_STEP,
        undefined,
        maxZoom,
        (step) => {
          const image = imageRef.current;
          panning.zoomAround(
            step,
            image ? { width: image.offsetWidth, height: image.offsetHeight } : undefined
          );
        },
        { touchTarget: pinchSurfaceRef, wheelTarget: wheelSurfaceRef ?? gestureAreaRef }
      );
    // Suspended through a pinch: with its second finger on the backdrop strip a close drag
    // exposed, the image area sees one pointer, whose drag would pan on top of `zoomAround`.
    const panning = usePan(zoom !== 1, isZooming);
    const { pan, cursor, isPanning } = panning;

    // Another picture starts at fit; usePan recenters with it.
    useEffect(() => setZoom(1), [src, canZoom, setZoom]);

    const paging = !!position && position.count > 1;
    const canStep = (delta: StepDelta) =>
      !!position && position.index + delta >= 0 && position.index + delta < position.count;
    const stepRef = useLatestRef(onStep);

    const atFit = zoom === 1 && !isZooming;
    const press = useImageViewerPress({
      pictureRef,
      src,
      atFit,
      phone: !!edgeSwipeArea,
      close: requestClose,
      onBackdropTap: quiet && zoom !== 1 ? () => setQuiet(false) : undefined,
      toggleChrome: () => {
        // Keep focus in the dialog if hiding the chrome removes the focused button.
        pictureRef.current?.focus({ preventScroll: true });
        setQuiet((hidden) => !hidden);
      },
      toggleZoom: ({ x, y }) => zoomAtPoint(zoom === 1 ? CLOSE_LOOK_ZOOM : 1, x, y),
      onSwipe: paging ? (leftward) => stepRef.current?.(arrowStep(leftward)) : undefined,
    });
    const { cancelTap } = press;

    // On the window, before anything under the viewer sees them: focus may still sit on the
    // timeline's picture, and the arrows must not scroll it.
    useEffect(() => {
      if (!paging) return undefined;
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        if (keyIsElsewhere(event.target, gestureAreaRef.current)) return;
        cancelTap();
        event.preventDefault();
        event.stopPropagation();
        stepRef.current?.(arrowStep(event.key === 'ArrowRight'));
      };
      window.addEventListener('keydown', handleKeyDown, true);
      return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [paging, cancelTap, stepRef]);

    const requestCloseRef = useLatestRef(requestClose);
    // Zoomed in, a drag from the edge pans.
    const edgeCloses = !!edgeSwipeArea && atFit;
    const edgeClosesRef = useLatestRef(edgeCloses);

    const beginEdgeClose = useCallback<InteractiveSwipeBegin>(
      ({ dirSign }) => {
        const modal = edgeSwipeArea?.current;
        if (!(modal instanceof HTMLElement)) return null;
        const extent = modal.getBoundingClientRect().width;
        if (extent <= 0) return null;

        const backdrop = modal
          .closest('[data-image-viewer-overlay]')
          ?.querySelector<HTMLElement>('[data-image-viewer-backdrop]');
        modal.setAttribute('data-swiping', '');
        modal.setAttribute('data-swipe-shadow', '');
        backdrop?.setAttribute('data-swiping', '');

        const clearStyles = () => {
          modal.style.translate = '';
          modal.removeAttribute('data-swiping');
          modal.removeAttribute('data-swipe-shadow');
          if (backdrop) {
            backdrop.style.opacity = '';
            backdrop.removeAttribute('data-swiping');
          }
        };

        return {
          extent,
          update(offsetPx, progress) {
            modal.style.translate = `${offsetPx * dirSign}px 0`;
            if (backdrop) {
              backdrop.style.opacity = String(1 - progress);
            }
          },
          settle(commit, durationMs, currentOffsetPx) {
            const clampedOffset = Math.max(0, Math.min(extent, currentOffsetPx));
            const currentProgress = Math.max(0, Math.min(1, clampedOffset / extent));
            const targetOffset = commit ? extent : 0;
            const animations: Array<{ element: HTMLElement; keyframes: Keyframe[] }> = [
              {
                element: modal,
                keyframes: [
                  { translate: `${clampedOffset * dirSign}px 0` },
                  { translate: `${targetOffset * dirSign}px 0` },
                ],
              },
            ];
            if (backdrop) {
              animations.push({
                element: backdrop,
                keyframes: [
                  { opacity: String(1 - currentProgress) },
                  { opacity: commit ? '0' : '1' },
                ],
              });
            }
            return animateSwipeElements(animations, durationMs);
          },
          commit() {
            if (!modal.isConnected || !edgeClosesRef.current) return;
            flushSync(() => {
              requestCloseRef.current();
            });
            clearStyles();
          },
          cleanup: clearStyles,
        };
      },
      [edgeSwipeArea, edgeClosesRef, requestCloseRef]
    );
    useEdgeSwipe({
      direction: 'back',
      enabled: edgeCloses,
      priority: SWIPE_PRIORITY.OVERLAY,
      onSwipe: requestClose,
      within: edgeSwipeArea,
      begin: beginEdgeClose,
    });
    const imageTransform = `translate(${pan.translateX}px, ${pan.translateY}px) scale(${zoom})`;
    const showDots = paging && position.count <= MAX_DOTS;
    const positionText = paging ? `${position.index + 1} / ${position.count}` : undefined;
    const floatingPosition = zoom !== 1 || !src || !!onRetry;
    const indicator = paging && (!quiet || onRetry) && (
      <div
        className={css.GalleryPosition}
        data-dotted={showDots || undefined}
        data-floating={floatingPosition || undefined}
        data-gallery-position=""
        aria-hidden="true"
      >
        <span className={css.PositionText} dir="ltr">
          {positionText}
        </span>
        {showDots && (
          <span className={css.Dots} data-gallery-dots="">
            {Array.from({ length: position.count }, (_, index) => (
              <span
                key={index}
                className={css.Dot}
                data-current={index === position.index || undefined}
              />
            ))}
          </span>
        )}
      </div>
    );

    return (
      <div
        data-quiet={quiet && !onRetry ? '' : undefined}
        className={classNames(css.ImageViewer, className)}
        {...props}
        ref={ref}
        onFocus={(event) => {
          // Act after another control takes focus. WebKit can focus the dialog before a menu tap.
          if (
            menuOpen &&
            event.target instanceof HTMLButtonElement &&
            !event.target.closest('[role="menu"], [data-corner="more"]')
          ) {
            setMenuOpen(false);
          }
        }}
        onPointerDownCapture={(event) => {
          if (!gestureAreaRef.current?.contains(event.target as Node)) press.cancel();
        }}
        onTouchStartCapture={(event) => {
          if (event.touches.length > 1) press.cancel();
        }}
      >
        <ImageViewerControls
          filename={shownAlt}
          attachmentOwner={attachmentOwner}
          zoom={zoom}
          zoomIn={zoomIn}
          zoomOut={zoomOut}
          fit={() => setZoom(1)}
          canZoom={canZoom}
          requestClose={requestClose}
          menuOpen={menuOpen}
          setMenuOpen={setMenuOpen}
          dismissMenuRef={dismissMenuRef}
          download={
            allowDownload
              ? {
                  state: downloadState,
                  enabled: !!(src || downloadBlob || uncappedDownload),
                  save: download,
                }
              : undefined
          }
          gallery={paging ? { canStep, step: (delta) => onStep?.(delta) } : undefined}
        />
        <div
          ref={gestureAreaRef}
          className={css.GestureArea}
          role="presentation"
          onPointerDown={(event) => {
            panning.onPointerDown(event);
            press.onPointerDown(event);
          }}
          onPointerMove={(event) => {
            if (press.onPointerMove(event)) panning.onPointerMove(event);
          }}
          onPointerUp={(event) => {
            panning.onPointerUp(event);
            press.onPointerUp(event);
          }}
          onPointerCancel={(event) => {
            panning.onPointerCancel(event);
            press.onPointerCancel(event);
          }}
          onLostPointerCapture={(event) => {
            panning.onLostPointerCapture(event);
            press.onPointerCancel(event);
          }}
          onClick={press.onClick}
        >
          <div
            ref={canZoom ? zoomTargetRef : undefined}
            className={css.ImageViewerStage}
            data-gallery={paging || undefined}
            data-zoomed={zoom !== 1 || undefined}
            style={{ cursor }}
          >
            <div className={css.Picture}>
              {/* Keep focus here as paging swaps the picture for its loading spinner. */}
              {!onRetry && (
                // eslint-disable-next-line mindroom/no-raw-button -- The image host owns gestures and the transform independently of viewer chrome.
                <button
                  ref={pictureRef}
                  type="button"
                  className={css.Picture}
                  aria-label={t('sharedUi.imageViewer.controls')}
                  aria-describedby={nameId}
                  aria-pressed={!quiet}
                >
                  {src ? (
                    <img
                      ref={imageRef}
                      className={css.ImageViewerImg}
                      data-gesture={isZooming || isPanning || aimed}
                      style={{ transform: imageTransform }}
                      src={src}
                      alt={shownAlt}
                      draggable={false}
                      onError={onImageError}
                    />
                  ) : (
                    <Spinner variant="Secondary" size="400" />
                  )}
                </button>
              )}
              {!floatingPosition && indicator}
            </div>
          </div>
          {floatingPosition && indicator}
        </div>
        <span className={css.GalleryStatus} role={paging ? 'status' : undefined}>
          {paging && (
            <>
              <bdi dir="ltr">{positionText}</bdi>
              {' · '}
            </>
          )}
          <bdi id={nameId}>{shownAlt}</bdi>
        </span>
        {onRetry && (
          // Outside the gesture area, whose pointer capture would take Retry's click.
          <Box className={css.Error} direction="Column" alignItems="Center" gap="300">
            <Text size="T300">{t('sharedUi.imageContent.failedToLoadImage')}</Text>
            <KitButton
              type="button"
              tone="critical"
              onClick={onRetry}
              before={<Icon size="50" src={Icons.Warning} />}
            >
              <Text as="span" size="B300">
                {t('sharedUi.imageContent.retry')}
              </Text>
            </KitButton>
          </Box>
        )}
        {paging &&
          STEPS.map((delta) => (
            // eslint-disable-next-line mindroom/no-raw-button -- The viewer step owns the positioned edge strip and guarded unavailable state.
            <button
              key={delta}
              type="button"
              className={classNames(css.ChromeButton, css.ImageViewerStep)}
              data-edge={delta < 0 ? 'start' : 'end'}
              aria-label={t(stepLabel(delta))}
              aria-disabled={!canStep(delta)}
              onClick={() => {
                if (canStep(delta)) onStep?.(delta);
              }}
            >
              <Icon src={stepIcon(delta)} size="100" data-directional aria-hidden />
            </button>
          ))}
      </div>
    );
  }
);
