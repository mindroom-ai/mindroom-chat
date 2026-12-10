import React, { ComponentProps, useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { FocusTrap } from 'focus-trap-react';
import { Overlay, OverlayBackdrop, OverlayCenter } from 'folds';
import { Modal } from '../../ui/glass/GlassPrimitives';
import { revealDirectionControls } from '../../ui/directional';
import { ImageViewer } from '../viewers/ImageViewer';
import { useViewerFrame, viewerTrapOptions } from './viewerFrame';
import { PINCH_SURFACE_ATTRIBUTE } from '../../theme/usePinchToZoom';
import {
  imageViewerNavigationCloseAtom,
  imageViewerOpenAtom,
} from '../../navigation/imageViewerState';
import {
  isInteractiveSwipeActive,
  wasInteractiveSwipeAbortedEvent,
} from '../../navigation/interactiveSwipe';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';

/** Marks the history entry pushed while an image viewer is open, so Back closes the viewer. */
const IMAGE_VIEWER_HISTORY_MARKER = '__mindroomImageViewer';

// The viewer pinches its own picture: the page zoom leaves pinches over its frame alone, its
// safe-area padding on a phone included (theme/usePinchToZoom.ts).
const PINCH_SURFACE = { [PINCH_SURFACE_ATTRIBUTE]: '' };

type HistoryState = Record<string, unknown> | null | undefined;

const hasViewerMarker = (state: HistoryState): boolean =>
  !!state && typeof state === 'object' && state[IMAGE_VIEWER_HISTORY_MARKER] === true;

const withoutViewerMarker = (state: HistoryState): Record<string, unknown> => {
  const rest = { ...state };
  delete rest[IMAGE_VIEWER_HISTORY_MARKER];
  return rest;
};

/**
 * While `open`, keeps one history entry for the viewer: Back (popstate) closes it, closing it
 * any other way consumes that entry, and leaving the page strips the marker so a reload does
 * not come back to a stale viewer entry. A new `close` each render keeps the same entry.
 */
const useViewerHistoryEntry = (open: boolean, close: () => void) => {
  const closeRef = useLatestRef(close);
  const setNavigationClose = useSetAtom(imageViewerNavigationCloseAtom);
  useEffect(() => {
    if (!open) return undefined;
    const { history } = window;
    history.pushState(
      { ...(history.state as HistoryState), [IMAGE_VIEWER_HISTORY_MARKER]: true },
      ''
    );
    let consumed = false;
    let navigateOnPop: (() => void) | undefined;

    const handlePopState = () => {
      consumed = true;
      const navigate = navigateOnPop;
      navigateOnPop = undefined;
      closeRef.current();
      navigate?.();
    };
    const handlePageHide = () => {
      if (consumed) return;
      consumed = true;
      if (hasViewerMarker(history.state as HistoryState)) {
        history.replaceState(withoutViewerMarker(history.state as HistoryState), '');
      }
    };
    const closeForNavigation = (navigate: () => void) => {
      if (navigateOnPop) return;
      if (!consumed && hasViewerMarker(history.state as HistoryState)) {
        // Pop before pushing the destination, so Back returns to the source only once.
        navigateOnPop = navigate;
        history.back();
      } else {
        closeRef.current();
        navigate();
      }
    };
    setNavigationClose(() => closeForNavigation);

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      setNavigationClose((current: typeof closeForNavigation | undefined) =>
        current === closeForNavigation ? undefined : current
      );
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pagehide', handlePageHide);
      if (!consumed && !navigateOnPop && hasViewerMarker(history.state as HistoryState)) {
        history.back();
      }
    };
  }, [open, closeRef, setNavigationClose]);
};

/** While `open`, the edge swipes leave the page alone (navigation/useEdgeSwipe.ts). */
const useImageViewerOpenFlag = (open: boolean) => {
  const setImageViewerOpen = useSetAtom(imageViewerOpenAtom);
  useEffect(() => {
    if (!open) return undefined;
    setImageViewerOpen(true);
    return () => setImageViewerOpen(false);
  }, [open, setImageViewerOpen]);
};

type ImageOverlayProps = ComponentProps<typeof ImageViewer> & {
  /** Opens before `src` is there, with the viewer's spinner; otherwise nothing opens until it is. */
  openWhileLoading?: boolean;
};

const keepContextMenu = (event: React.MouseEvent) => event.stopPropagation();

// A 2nd finger landing in the strip exposed by a right-drag aborts the swipe in capture phase
// and must not be treated by FocusTrap as an outside click that closes the viewer.
const shouldDeactivateOnOutsideInteraction = (event: MouseEvent | TouchEvent): boolean =>
  !wasInteractiveSwipeAbortedEvent(event) && !isInteractiveSwipeActive();

/**
 * The image viewer in a modal over the page, for message attachments, inline pictures and link
 * previews. Escape, a click outside, Back, the viewer's back button or, on phones, a swipe from
 * the left edge close it; however many pictures it pages through, it holds one history entry. The
 * dialog's name shows the direction controls of `alt`; the viewer gets it as it is, to save the
 * picture under it.
 */
export function ImageOverlay({ openWhileLoading = false, ...viewer }: ImageOverlayProps) {
  const { src, alt, requestClose } = viewer;
  const { centerClassName, modalClassName, modalStyle, modalAppearance } = useViewerFrame();
  // The whole modal, its safe-area padding too: on phones it is the viewer's screen.
  const screenRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const open = openWhileLoading || !!src;
  useViewerHistoryEntry(open, requestClose);
  useImageViewerOpenFlag(open);
  if (!open) return null;
  return (
    <Overlay
      ref={overlayRef}
      {...(phone ? PINCH_SURFACE : {})}
      open
      data-image-viewer-overlay=""
      backdrop={<OverlayBackdrop data-image-viewer-backdrop="" />}
    >
      <OverlayCenter className={centerClassName}>
        <FocusTrap
          focusTrapOptions={{
            ...viewerTrapOptions(requestClose),
            clickOutsideDeactivates: shouldDeactivateOnOutsideInteraction,
          }}
        >
          <Modal
            {...PINCH_SURFACE}
            ref={screenRef}
            role="dialog"
            aria-modal="true"
            aria-label={revealDirectionControls(alt)}
            size="500"
            appearance={modalAppearance}
            className={modalClassName}
            style={modalStyle}
            onContextMenu={keepContextMenu}
          >
            <ImageViewer
              {...viewer}
              edgeSwipeArea={phone ? screenRef : undefined}
              pinchSurfaceRef={phone ? overlayRef : undefined}
            />
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
