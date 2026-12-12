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
import {
  DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT,
  MAX_RECENTLY_OPENED_PANEL_HEIGHT,
  MIN_RECENTLY_OPENED_PANEL_HEIGHT,
  RECENTLY_OPENED_PANEL_RESERVED_HEIGHT,
  makeRecentlyOpenedPanelHeightAtom,
} from '../../preferences/recentlyOpenedPanelHeight';
import * as css from './threadNav.css';

const KEYBOARD_RESIZE_STEP = 16;

type DragState = {
  pointerId: number;
  startHeight: number;
  startY: number;
  lastHeight: number;
  maxHeight: number;
  unblock: () => void;
};

const clampPanelHeight = (height: number, maxHeight: number): number =>
  Math.min(
    Math.max(MIN_RECENTLY_OPENED_PANEL_HEIGHT, Math.round(height)),
    Math.max(MIN_RECENTLY_OPENED_PANEL_HEIGHT, Math.round(maxHeight))
  );

const MIN_NAV_LIST_HEIGHT = 64;

const getPanelMaxHeight = (panel?: HTMLElement | null, chrome?: HTMLElement | null): number => {
  const container = panel?.parentElement?.getBoundingClientRect();
  const containerHeight = container?.height;
  const fallbackHeight = typeof window === 'undefined' ? 0 : window.innerHeight;
  const availableHeight =
    typeof containerHeight === 'number' &&
    Number.isFinite(containerHeight) &&
    containerHeight > 0
      ? containerHeight
      : fallbackHeight;
  const reservedHeight =
    chrome && container
      ? Math.max(
          RECENTLY_OPENED_PANEL_RESERVED_HEIGHT,
          chrome.getBoundingClientRect().bottom - container.top + MIN_NAV_LIST_HEIGHT
        )
      : RECENTLY_OPENED_PANEL_RESERVED_HEIGHT;
  return Math.min(
    MAX_RECENTLY_OPENED_PANEL_HEIGHT,
    Math.max(0, Math.floor(availableHeight - reservedHeight))
  );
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
  const [maxPanelHeight, setMaxPanelHeight] = useState(() => getPanelMaxHeight());
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const container = panel?.parentElement;
    if (!resizable || !container) return undefined;
    const chrome = chromeRef?.current;
    const measure = () => setMaxPanelHeight(getPanelMaxHeight(panel, chrome));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (chrome) observer.observe(chrome);
    return () => observer.disconnect();
  }, [chromeRef, resizable]);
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
  const commitPanelHeight = (height: number, maxHeight: number) => {
    const nextHeight = clampPanelHeight(height, maxHeight);
    setPreviewPanelHeight(undefined);
    setPreferredPanelHeight(nextHeight);
  };

  const handleResizePointerDown = (evt: PointerEvent<HTMLDivElement>) => {
    const panel = evt.currentTarget.parentElement;
    if (!panel || dragStateRef.current || evt.button > 0) return;

    evt.preventDefault();
    const maxHeight = getPanelMaxHeight(panel, chromeRef?.current);
    const startHeight = clampPanelHeight(preferredPanelHeight, maxHeight);
    evt.currentTarget.setPointerCapture(evt.pointerId);
    dragStateRef.current = {
      pointerId: evt.pointerId,
      startHeight,
      startY: evt.clientY,
      lastHeight: startHeight,
      maxHeight,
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
      dragState.maxHeight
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
      commitPanelHeight(dragState.lastHeight, dragState.maxHeight);
    } else {
      setPreviewPanelHeight(undefined);
    }
  };

  const handleResizeKeyDown = (evt: KeyboardEvent<HTMLDivElement>) => {
    const panel = evt.currentTarget.parentElement;
    const maxHeight = getPanelMaxHeight(panel, chromeRef?.current);
    const currentHeight = clampPanelHeight(preferredPanelHeight, maxHeight);
    let nextHeight: number | undefined;

    if (evt.key === 'ArrowUp') nextHeight = currentHeight + KEYBOARD_RESIZE_STEP;
    if (evt.key === 'ArrowDown') nextHeight = currentHeight - KEYBOARD_RESIZE_STEP;
    if (evt.key === 'Home') nextHeight = MIN_RECENTLY_OPENED_PANEL_HEIGHT;
    if (evt.key === 'End') nextHeight = maxHeight;
    if (evt.key === 'Enter') nextHeight = DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT;
    if (nextHeight === undefined) return;

    evt.preventDefault();
    commitPanelHeight(nextHeight, maxHeight);
  };

  const handleResizeDoubleClick = (evt: MouseEvent<HTMLDivElement>) => {
    commitPanelHeight(
      DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT,
      getPanelMaxHeight(evt.currentTarget.parentElement, chromeRef?.current)
    );
  };

  const renderedPanelHeight = Math.min(panelHeight, maxPanelHeight);

  return (
    <div
      ref={panelRef}
      className={css.RecentlyOpenedPanel}
      data-collapsed={closed}
      data-testid={panelTestId}
      style={
        !resizable
          ? undefined
          : {
              maxHeight: chromeRef
                ? renderedPanelHeight
                : `min(${panelHeight}px, calc(100% - ${RECENTLY_OPENED_PANEL_RESERVED_HEIGHT}px))`,
            }
      }
    >
      {resizable && (
        <>
          {/* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
          <div
            aria-label={resizeLabel}
            aria-controls={listId}
            aria-orientation="horizontal"
            aria-valuemax={maxPanelHeight}
            aria-valuemin={Math.min(MIN_RECENTLY_OPENED_PANEL_HEIGHT, maxPanelHeight)}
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
