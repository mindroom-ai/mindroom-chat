import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAtom } from 'jotai';
import { blockSelection } from '../../ui/dragSelection';
import { scrollHeaderHeight } from '../../ui/page/scrollHeaderInset';
import {
  DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT,
  MAX_RECENTLY_OPENED_PANEL_HEIGHT,
  MIN_RECENTLY_OPENED_PANEL_HEIGHT,
  RECENTLY_OPENED_PANEL_RESERVED_HEIGHT,
  makeRecentlyOpenedPanelHeightAtom,
  normalizeRecentlyOpenedPanelHeight,
} from '../../preferences/recentlyOpenedPanelHeight';
import * as css from './threadNav.css';

const KEYBOARD_RESIZE_STEP = 16;

type PanelBounds = { minHeight: number; maxHeight: number };

type DragState = {
  pointerId: number;
  startHeight: number;
  startY: number;
  lastHeight: number;
  bounds: PanelBounds;
  unblock: () => void;
};

const clampPanelHeight = (height: number, { minHeight, maxHeight }: PanelBounds): number =>
  Math.min(Math.max(minHeight, Math.round(height)), Math.max(minHeight, maxHeight));

const MIN_NAV_LIST_HEIGHT = 64;
const liveDockAvailableHeight = `calc(100% - max(${RECENTLY_OPENED_PANEL_RESERVED_HEIGHT}px, ${scrollHeaderHeight} + ${MIN_NAV_LIST_HEIGHT}px))`;

const getPanelBounds = (panel?: HTMLElement | null, chrome?: HTMLElement | null): PanelBounds => {
  const container = panel?.parentElement?.getBoundingClientRect();
  const containerHeight = container?.height;
  const fallbackHeight = typeof window === 'undefined' ? 0 : window.innerHeight;
  const availableHeight =
    typeof containerHeight === 'number' && Number.isFinite(containerHeight) && containerHeight > 0
      ? containerHeight
      : fallbackHeight;
  const reservedHeight =
    chrome && container
      ? Math.max(
          RECENTLY_OPENED_PANEL_RESERVED_HEIGHT,
          chrome.getBoundingClientRect().height + MIN_NAV_LIST_HEIGHT
        )
      : RECENTLY_OPENED_PANEL_RESERVED_HEIGHT;
  // At high Page Zoom the dock's controls take more of its saved height. Leave space for both
  // lists even when the room header must scroll away instead of keeping its full sticky inset.
  const zoom = chrome ? parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 : 1;
  const preferredMin = normalizeRecentlyOpenedPanelHeight(
    MIN_RECENTLY_OPENED_PANEL_HEIGHT * (zoom || 1)
  );
  const minHeight = chrome
    ? Math.max(0, Math.min(preferredMin, Math.floor(availableHeight - MIN_NAV_LIST_HEIGHT)))
    : MIN_RECENTLY_OPENED_PANEL_HEIGHT;
  const maxHeight = Math.min(
    MAX_RECENTLY_OPENED_PANEL_HEIGHT,
    Math.max(chrome ? minHeight : 0, Math.floor(availableHeight - reservedHeight))
  );
  return { minHeight, maxHeight };
};

type ResizableThreadNavPanelProps = {
  userId: string;
  closed: boolean;
  resizable: boolean;
  listId: string;
  resizeLabel: string;
  panelTestId: string;
  resizeTestId: string;
  /** The sticky title and controls above the list, whose height can change with the active tab. */
  chromeRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
};

/** Bottom panel shared with the original Recently Opened surface on Direct. */
export function ResizableThreadNavPanel({
  userId,
  closed,
  resizable,
  listId,
  resizeLabel,
  panelTestId,
  resizeTestId,
  chromeRef,
  children,
}: ResizableThreadNavPanelProps) {
  const panelHeightAtom = useMemo(() => makeRecentlyOpenedPanelHeightAtom(userId), [userId]);
  const [preferredPanelHeight, setPreferredPanelHeight] = useAtom(panelHeightAtom);
  const [previewPanelHeight, setPreviewPanelHeight] = useState<number>();
  const dragStateRef = useRef<DragState>(undefined);
  const panelRef = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState(() => getPanelBounds());
  const hasHeightBounds = resizable || !!chromeRef;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const container = panel?.parentElement;
    if (!hasHeightBounds || !container) return undefined;
    const chrome = chromeRef?.current;
    const measure = () => setBounds(getPanelBounds(panel, chrome));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (chrome) observer.observe(chrome);
    return () => observer.disconnect();
  }, [chromeRef, hasHeightBounds]);
  const panelHeight = previewPanelHeight ?? preferredPanelHeight;
  // A drag ends, unsaved, with the handle (the category folded, or the panel gone).
  useEffect(
    () => () => {
      dragStateRef.current?.unblock();
      dragStateRef.current = undefined;
      setPreviewPanelHeight(undefined);
    },
    [resizable]
  );
  const commitPanelHeight = (height: number, limits: PanelBounds) => {
    const nextHeight = clampPanelHeight(height, limits);
    setPreviewPanelHeight(undefined);
    setPreferredPanelHeight(nextHeight);
  };

  const handleResizePointerDown = (evt: PointerEvent<HTMLDivElement>) => {
    const panel = evt.currentTarget.parentElement;
    if (!panel || dragStateRef.current || evt.button > 0) return;

    evt.preventDefault();
    const limits = getPanelBounds(panel, chromeRef?.current);
    const startHeight = clampPanelHeight(preferredPanelHeight, limits);
    evt.currentTarget.setPointerCapture(evt.pointerId);
    dragStateRef.current = {
      pointerId: evt.pointerId,
      startHeight,
      startY: evt.clientY,
      lastHeight: startHeight,
      bounds: limits,
      unblock: blockSelection(() => {
        dragStateRef.current = undefined;
        setPreviewPanelHeight(undefined);
      }),
    };
  };

  const handleResizePointerMove = (evt: PointerEvent<HTMLDivElement>) => {
    const dragState = dragStateRef.current;
    if (!dragState || dragState.pointerId !== evt.pointerId) return;

    const nextHeight = clampPanelHeight(
      dragState.startHeight - (evt.clientY - dragState.startY),
      dragState.bounds
    );
    dragState.lastHeight = nextHeight;
    setPreviewPanelHeight(nextHeight);
  };

  const finishResize = (evt: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const dragState = dragStateRef.current;
    if (!dragState || dragState.pointerId !== evt.pointerId) return;

    dragStateRef.current = undefined;
    dragState.unblock();
    if (evt.currentTarget.hasPointerCapture(evt.pointerId)) {
      evt.currentTarget.releasePointerCapture(evt.pointerId);
    }
    if (commit) {
      commitPanelHeight(dragState.lastHeight, dragState.bounds);
    } else {
      setPreviewPanelHeight(undefined);
    }
  };

  const handleResizeKeyDown = (evt: KeyboardEvent<HTMLDivElement>) => {
    const panel = evt.currentTarget.parentElement;
    const limits = getPanelBounds(panel, chromeRef?.current);
    const currentHeight = clampPanelHeight(preferredPanelHeight, limits);
    let nextHeight: number | undefined;

    if (evt.key === 'ArrowUp') nextHeight = currentHeight + KEYBOARD_RESIZE_STEP;
    if (evt.key === 'ArrowDown') nextHeight = currentHeight - KEYBOARD_RESIZE_STEP;
    if (evt.key === 'Home') nextHeight = limits.minHeight;
    if (evt.key === 'End') nextHeight = limits.maxHeight;
    if (evt.key === 'Enter') nextHeight = DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT;
    if (nextHeight === undefined) return;

    evt.preventDefault();
    commitPanelHeight(nextHeight, limits);
  };

  const handleResizeDoubleClick = (evt: MouseEvent<HTMLDivElement>) => {
    commitPanelHeight(
      DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT,
      getPanelBounds(evt.currentTarget.parentElement, chromeRef?.current)
    );
  };

  // Live must leave navigation space even when empty or folded, without applying the saved height.
  const liveMaxHeight = `max(${bounds.minHeight}px, ${liveDockAvailableHeight})`;
  const maxHeight = chromeRef
    ? resizable
      ? `min(${Math.max(panelHeight, bounds.minHeight)}px, ${liveMaxHeight})`
      : liveMaxHeight
    : resizable
      ? `min(${panelHeight}px, calc(100% - ${RECENTLY_OPENED_PANEL_RESERVED_HEIGHT}px))`
      : undefined;
  const renderedPanelHeight = Math.min(clampPanelHeight(panelHeight, bounds), bounds.maxHeight);

  return (
    <div
      ref={panelRef}
      className={css.RecentlyOpenedPanel}
      data-collapsed={closed}
      data-live-dock={chromeRef ? '' : undefined}
      data-testid={panelTestId}
      style={{ maxHeight }}
    >
      {resizable && (
        <>
          {/* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
          <div
            aria-label={resizeLabel}
            aria-controls={listId}
            aria-orientation="horizontal"
            aria-valuemax={bounds.maxHeight}
            aria-valuemin={Math.min(bounds.minHeight, bounds.maxHeight)}
            aria-valuenow={renderedPanelHeight}
            className={css.RecentlyOpenedResizeHandle}
            data-testid={resizeTestId}
            onDoubleClick={handleResizeDoubleClick}
            onKeyDown={handleResizeKeyDown}
            onLostPointerCapture={(evt) => finishResize(evt, false)}
            onPointerCancel={(evt) => finishResize(evt, false)}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={(evt) => finishResize(evt, true)}
            role="separator"
            tabIndex={0}
          >
            <span aria-hidden="true" className={css.RecentlyOpenedResizeGrip} />
          </div>
          {/* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
        </>
      )}
      {children}
    </div>
  );
}
