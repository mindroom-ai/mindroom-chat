import { OverlayLayer } from '../../ui/OverlayLayer';
import React, { useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { FocusTrap } from 'focus-trap-react';
import { revealDirectionControls } from '../../ui/directional';
import { DialogFrame } from '../../ui/noticeSlots';
import { ImageViewer, type ImageViewerProps } from '../viewers/ImageViewer';
import { stopPropagation } from '../../lib/keyboard';
import { Backdrop, Screen } from '../viewers/ImageViewer.css';
import { PINCH_SURFACE_ATTRIBUTE } from '../../theme/usePinchToZoom';
import { imageViewerOpenAtom } from '../../navigation/imageViewerState';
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
  useEffect(() => {
    if (!open) return undefined;
    const { history } = window;
    history.pushState(
      { ...(history.state as HistoryState), [IMAGE_VIEWER_HISTORY_MARKER]: true },
      ''
    );
    let consumed = false;

    const handlePopState = () => {
      consumed = true;
      closeRef.current();
    };
    const handlePageHide = () => {
      if (consumed) return;
      consumed = true;
      if (hasViewerMarker(history.state as HistoryState)) {
        history.replaceState(withoutViewerMarker(history.state as HistoryState), '');
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pagehide', handlePageHide);
      if (!consumed && hasViewerMarker(history.state as HistoryState)) history.back();
    };
  }, [open, closeRef]);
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

type ImageOverlayProps = Omit<
  ImageViewerProps,
  'dismissMenuRef' | 'edgeSwipeArea' | 'pinchSurfaceRef' | 'wheelSurfaceRef'
> & {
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
 * previews. Escape, a click outside, Back, the viewer's Close button or, on phones, a swipe from
 * the left edge close it; however many pictures it pages through, it holds one history entry. The
 * dialog's name shows the direction controls of `alt`; the viewer gets it as it is.
 */
export function ImageOverlay({ openWhileLoading = false, ...viewer }: ImageOverlayProps) {
  const { src, alt, requestClose } = viewer;
  // The entire screen, safe-area gutters included.
  const screenRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dismissMenuRef = useRef<() => boolean>(null);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const open = openWhileLoading || !!src;
  useViewerHistoryEntry(open, requestClose);
  useImageViewerOpenFlag(open);
  if (!open) return null;
  return (
    <OverlayLayer
      ref={overlayRef}
      {...(phone ? PINCH_SURFACE : {})}
      open
      data-image-viewer-overlay=""
      backdrop={{ 'data-image-viewer-backdrop': '', className: Backdrop }}
    >
      <FocusTrap
        focusTrapOptions={{
          onDeactivate: requestClose,
          initialFocus: () =>
            screenRef.current?.querySelector<HTMLButtonElement>('[data-corner="close"]') ?? false,
          clickOutsideDeactivates: shouldDeactivateOnOutsideInteraction,
          fallbackFocus: () => screenRef.current!,
          escapeDeactivates: (event) => {
            if (!stopPropagation(event)) return false;
            if (!dismissMenuRef.current?.()) return true;
            event.preventDefault();
            return false;
          },
        }}
      >
        <DialogFrame
          {...PINCH_SURFACE}
          ref={screenRef}
          className={Screen}
          data-image-viewer="true"
          aria-modal="true"
          tabIndex={-1}
          aria-label={revealDirectionControls(alt)}
          onContextMenu={keepContextMenu}
        >
          <ImageViewer
            {...viewer}
            dismissMenuRef={dismissMenuRef}
            edgeSwipeArea={phone ? screenRef : undefined}
            pinchSurfaceRef={phone ? overlayRef : undefined}
            wheelSurfaceRef={screenRef}
          />
        </DialogFrame>
      </FocusTrap>
    </OverlayLayer>
  );
}
