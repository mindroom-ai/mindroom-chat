// Ported from the timeline minimap of T3 Code (https://github.com/pingdotgg/t3code,
// apps/web/src/components/chat/TimelineMinimap.tsx), Copyright (c) 2026 T3 Tools Inc.,
// MIT License. The license text is in licenses/T3-Code-MIT.txt; NOTICE lists the port.
import { useTranslation } from 'react-i18next';
import { MsgType, type MatrixEvent } from 'matrix-js-sdk';
import {
  MouseEvent,
  PointerEvent,
  RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getLocalizedThreadMessagePreviewText } from '../event-store/threads/threadMessagePreview';
import { formatNumber } from '../lib/localDigits';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCachedLongTextContent } from '../matrix/protocol/longText';
import { sanitizeContentForSender } from '../matrix/protocol/untrustedContent';
import { trimReplyFromBody } from '../matrix/room';
import { getFormattedMessageBody, getMediaCaption } from '../messages/content/bodyUrls';
import { RenderBody } from '../messages/content/RenderBody';
import { getRenderableLongTextSource } from '../messages/content/renderableLongText';
import { withTextBodyHtmlFallback } from '../messages/content/textBodyHtmlFallback';
import {
  getPassiveMessageHtmlParser,
  LINKIFY_OPTS,
} from '../messages/html/react-custom-html-parser';
import { revealDirectionControls } from '../ui/directional';
import { blockSelection } from '../ui/dragSelection';
import { useVerticalScrollFade } from '../ui/useVerticalScrollFade';
import {
  TIMELINE_MINIMAP_MAX_SLOTS,
  TIMELINE_MINIMAP_MIN_ITEMS,
  TimelineMinimapItem,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapSlotCount,
  resolveTimelineMinimapSlotIndex,
  resolveTimelineMinimapTopPercent,
} from './timelineMinimapViewModel';
import * as css from './TimelineMinimap.css';

const resolveStripClass = (distance: number | null): string => {
  if (distance === 0) return css.MinimapStrip.Active;
  if (distance === 1) return css.MinimapStrip.Close;
  if (distance === 2) return css.MinimapStrip.Near;
  return css.MinimapStrip.Rest;
};

/**
 * Keeps each stripe's `data-in-view` flag in sync with the scroll viewport
 * without re-rendering: stripes register DOM nodes in `stripMap` and this
 * hook mutates their dataset after scrolls and layout changes.
 */
export const useTimelineMinimapInView = (
  scrollRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
  items: readonly TimelineMinimapItem[],
  stripMap: Map<string, HTMLSpanElement>,
  enabled: boolean
): void => {
  const active = enabled && items.length >= TIMELINE_MINIMAP_MIN_ITEMS;
  const slotStateRef = useRef<{ slotCount: number; itemSlotById: Map<string, number> }>({
    slotCount: 0,
    itemSlotById: new Map(),
  });
  const scheduleRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    if (!active) {
      slotStateRef.current = { slotCount: 0, itemSlotById: new Map() };
      return;
    }
    const slotCount = resolveTimelineMinimapSlotCount(items.length);
    const itemSlotById = new Map<string, number>();
    items.forEach((item, index) => {
      itemSlotById.set(item.id, resolveTimelineMinimapSlotIndex(index, items.length, slotCount));
    });
    slotStateRef.current = { slotCount, itemSlotById };
    scheduleRef.current?.();
  }, [active, items]);

  useEffect(() => {
    const scrollElement = scrollRef.current;
    if (!active || !scrollElement) return undefined;

    let frame = 0;
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(update);
    };
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    let observed = new Set<Element>();
    let observedContent: Element | null = null;
    let observedDirty = true;
    const syncObserved = () => {
      if (!resizeObserver) return;
      const content = contentRef.current;
      if (!observedDirty && content === observedContent) return;
      observedDirty = false;
      observedContent = content;
      const next = new Set<Element>([scrollElement]);
      if (content) next.add(content);
      // Leading siblings can move the rows without resizing the scroller or content.
      for (const child of scrollElement.children) {
        next.add(child);
        if (child === content) break;
      }
      for (const element of observed) {
        if (!next.has(element)) resizeObserver.unobserve(element);
      }
      for (const element of next) {
        if (!observed.has(element)) resizeObserver.observe(element);
      }
      observed = next;
    };
    const update = () => {
      frame = 0;
      // Register ResizeObserver targets in rAF so passive effects flushed by flushSync
      // during a row ResizeObserver pass never observe the shallower scroller mid-loop.
      syncObserved();
      const { slotCount, itemSlotById } = slotStateRef.current;
      const containerRect = scrollElement.getBoundingClientRect();
      // Single DOM pass per frame: anchor each stripe at its message's top
      // edge and extend its range down to the next stripe's anchor, so
      // scrolling through a tall agent reply still highlights the question
      // that reply belongs to.
      const anchors: { id: string; top: number }[] = [];
      scrollElement.querySelectorAll<HTMLElement>('[data-message-id]').forEach((element) => {
        const messageId = element.getAttribute('data-message-id');
        if (messageId && itemSlotById.has(messageId)) {
          anchors.push({ id: messageId, top: element.getBoundingClientRect().top });
        }
      });
      anchors.sort((a, b) => a.top - b.top);
      const inViewSlots = new Set<number>();
      anchors.forEach((anchor, index) => {
        const rangeEnd =
          index + 1 < anchors.length ? anchors[index + 1]!.top : Number.POSITIVE_INFINITY;
        if (rangeEnd > containerRect.top && anchor.top < containerRect.bottom) {
          const slotIndex = itemSlotById.get(anchor.id);
          if (slotIndex !== undefined) inViewSlots.add(slotIndex);
        }
      });
      for (let slotIndex = 0; slotIndex < slotCount; slotIndex += 1) {
        const strip = stripMap.get(String(slotIndex));
        if (!strip) continue;
        const next = inViewSlots.has(slotIndex) ? 'true' : 'false';
        if (strip.dataset.inView !== next) strip.dataset.inView = next;
      }
    };

    scheduleRef.current = schedule;
    schedule();
    scrollElement.addEventListener('scroll', schedule, { passive: true });
    const mutationObserver =
      typeof MutationObserver === 'undefined'
        ? undefined
        : new MutationObserver(() => {
            observedDirty = true;
            schedule();
          });
    mutationObserver?.observe(scrollElement, { childList: true });
    return () => {
      scheduleRef.current = undefined;
      scrollElement.removeEventListener('scroll', schedule);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [scrollRef, contentRef, stripMap, active]);
};

type TimelineMinimapProps = {
  items: readonly TimelineMinimapItem[];
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  stripMap: Map<string, HTMLSpanElement>;
  scrollRef?: RefObject<HTMLElement | null>;
  onSelect: (item: TimelineMinimapItem) => void;
  onScrub?: (item: TimelineMinimapItem) => void;
};

function MinimapMessageBody({
  roomId,
  body,
  customBody,
}: {
  roomId?: string;
  body: string;
  customBody?: string;
}) {
  const mx = useMatrixClient();
  const parserOptions = useMemo(() => getPassiveMessageHtmlParser(mx, roomId, true), [mx, roomId]);
  return (
    <RenderBody
      body={body}
      customBody={customBody}
      htmlReactParserOptions={parserOptions}
      linkifyOpts={LINKIFY_OPTS}
      noninteractive
    />
  );
}

export function TimelineMinimap({
  items,
  getContent,
  stripMap,
  scrollRef,
  onSelect,
  onScrub,
}: TimelineMinimapProps) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const railRef = useRef<HTMLButtonElement>(null);
  const previewBodyRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; lastItemId: string; unblock: () => void } | null>(
    null
  );

  const endDrag = useCallback((rail: HTMLButtonElement | null, nextActiveIndex?: number | null) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    drag.unblock();
    try {
      if (rail?.hasPointerCapture?.(drag.pointerId)) {
        rail.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // Ignore environments where capture was already released.
    }
    if (nextActiveIndex !== undefined) {
      setActiveIndex(nextActiveIndex);
    }
  }, []);

  const shouldHide = items.length < TIMELINE_MINIMAP_MIN_ITEMS;
  useEffect(() => {
    if (!shouldHide) return;
    endDrag(null, null);
  }, [shouldHide, endDrag]);

  useEffect(
    () => () => {
      dragRef.current?.unblock();
      dragRef.current = null;
    },
    []
  );

  useEffect(() => {
    const rail = railRef.current;
    if (shouldHide || !rail || !scrollRef) return undefined;

    const handleWheel = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.deltaY === 0 ||
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
      ) {
        return;
      }
      const scrollElement = scrollRef.current;
      if (!scrollElement) return;
      let { deltaY } = event;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
        deltaY *= 16;
      } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
        deltaY *= scrollElement.clientHeight;
      }
      if (deltaY === 0) return;
      event.preventDefault();
      scrollElement.scrollTop += deltaY;
    };

    rail.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      rail.removeEventListener('wheel', handleWheel);
    };
  }, [scrollRef, shouldHide]);

  const slotCount = resolveTimelineMinimapSlotCount(items.length);
  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeSlotIndex =
    resolvedActiveIndex === null
      ? null
      : resolveTimelineMinimapSlotIndex(resolvedActiveIndex, items.length, slotCount);
  const activeItem = resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null);
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const railHeight = resolveTimelineMinimapHeightStyle(items.length);
  const bodyEvent = shouldHide ? undefined : activeItem?.bodyEvent;
  const rowContent = bodyEvent && getContent(bodyEvent);
  const sidecar = rowContent && getRenderableLongTextSource(rowContent, false, bodyEvent);
  // Like Thread Peek, use the already-loaded body or its formatted preview without hydrating.
  const content = sidecar
    ? sanitizeContentForSender(
        getCachedLongTextContent(sidecar, mx) ?? sidecar.previewContent,
        bodyEvent?.getSender(),
        false
      )
    : rowContent;
  const text =
    !!sidecar ||
    content?.msgtype === MsgType.Text ||
    content?.msgtype === MsgType.Notice ||
    content?.msgtype === MsgType.Emote;
  const rawBody = content
    ? text && typeof content.body === 'string'
      ? content.body
      : getMediaCaption(content)
    : undefined;
  const messageLabel = t('mindroomUi.threads.timelineMinimap.message');
  const body =
    (rawBody === undefined
      ? content && getLocalizedThreadMessagePreviewText(content, t)
      : trimReplyFromBody(rawBody)) || messageLabel;
  const customBody = content
    ? getFormattedMessageBody(
        text ? withTextBodyHtmlFallback({ ...content, body }, false) : content
      )
    : undefined;
  const valueText = customBody
    ? undefined
    : revealDirectionControls(body.replace(/\s+/g, ' ').trim()) || messageLabel;

  useVerticalScrollFade(previewBodyRef, bodyEvent ? 1 : 0, customBody ?? body);

  useLayoutEffect(() => {
    if (shouldHide || !customBody) return;
    const preview = previewBodyRef.current;
    if (!preview) return;
    // The passive preview omits hidden content that the Matrix fallback can still contain.
    // Read the rendered text so block boundaries become spaces without parsing the body again.
    const renderedText = (preview.innerText ?? preview.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    railRef.current?.setAttribute('aria-valuetext', renderedText || messageLabel);
  }, [customBody, messageLabel, shouldHide]);

  const resolveActiveIndexFromPointer = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return resolveTimelineMinimapIndexFromPointer({
        itemCount: items.length,
        railTop: rect.top,
        railHeight: rect.height,
        pointerY: event.clientY,
      });
    },
    [items.length]
  );

  const moveActiveIndex = useCallback(
    (delta: number) => {
      setActiveIndex((current) => {
        const base = current ?? 0;
        return Math.max(0, Math.min(items.length - 1, base + delta));
      });
    },
    [items.length]
  );

  const clearHover = () => {
    if (!dragRef.current) setActiveIndex(null);
  };
  const cancelDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      endDrag(event.currentTarget, null);
    }
  };

  if (shouldHide) {
    return null;
  }

  return (
    <div className={css.MinimapContainer} data-testid="timeline-minimap">
      <div className={css.MinimapBody}>
        {/* eslint-disable-next-line mindroom/no-raw-button -- The minimap rail owns scrub coordinates and keyboard positioning. */}
        <button
          ref={railRef}
          type="button"
          className={css.MinimapRail}
          data-expanded={resolvedActiveIndex !== null ? 'true' : 'false'}
          style={{ height: railHeight }}
          role="slider"
          aria-label={t('mindroomUi.threads.timelineMinimap.jumpToMessage')}
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={items.length - 1}
          aria-valuenow={resolvedActiveIndex ?? undefined}
          aria-valuetext={valueText}
          onBlur={clearHover}
          onFocus={() => setActiveIndex((current) => current ?? 0)}
          onPointerDown={(event) => {
            if (dragRef.current || !event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            const nextIndex = resolveActiveIndexFromPointer(event);
            const nextItem = nextIndex === null ? null : (items[nextIndex] ?? null);
            if (nextIndex === null || !nextItem) return;
            const rail = event.currentTarget;
            setActiveIndex(nextIndex);
            try {
              rail.setPointerCapture?.(event.pointerId);
            } catch {
              // Synthetic pointer events with an invalid pointerId cannot be captured;
              // select once without entering a drag that could never release.
              onSelect(nextItem);
              return;
            }
            const unblock = blockSelection(() => endDrag(rail, null));
            dragRef.current = {
              pointerId: event.pointerId,
              lastItemId: nextItem.id,
              unblock,
            };
            onSelect(nextItem);
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (drag) {
              if (drag.pointerId !== event.pointerId) return;
              const nextIndex = resolveActiveIndexFromPointer(event);
              setActiveIndex(nextIndex);
              const nextItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (nextItem && nextItem.id !== drag.lastItemId) {
                drag.lastItemId = nextItem.id;
                (onScrub ?? onSelect)(nextItem);
              }
              return;
            }
            if (event.buttons !== 0) return;
            setActiveIndex(resolveActiveIndexFromPointer(event));
          }}
          onPointerUp={(event) => {
            if (dragRef.current?.pointerId !== event.pointerId) return;
            const rail = event.currentTarget;
            // Capture delivers the release even when the pointer is off the rail's hit area.
            const hit = rail.ownerDocument.elementFromPoint(event.clientX, event.clientY);
            const nextIndex = rail.contains(hit) ? resolveActiveIndexFromPointer(event) : null;
            rail.blur();
            endDrag(rail, nextIndex);
          }}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={cancelDrag}
          onPointerLeave={clearHover}
          onMouseLeave={clearHover}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={(event) => {
            if (event.detail > 0) return;
            const nextIndex = resolveActiveIndexFromPointer(event);
            const nextItem = nextIndex === null ? null : (items[nextIndex] ?? null);
            if (nextItem) {
              onSelect(nextItem);
            }
            event.currentTarget.blur();
          }}
          onKeyDown={(event) => {
            // A key another listener took (the voice key, Ctrl+Shift+Space) is not the rail's;
            // that listener cancels its release too.
            if (event.defaultPrevented) return;
            const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              moveActiveIndex(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              moveActiveIndex(-1);
            } else if (event.key === 'Home') {
              event.preventDefault();
              setActiveIndex(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              setActiveIndex(items.length - 1);
            } else if (event.key === 'Enter' || event.key === ' ') {
              // Always cancelled, so the button's own click (at the top, on release) never jumps.
              event.preventDefault();
              if (plain && activeItem) {
                onSelect(activeItem);
              }
            }
          }}
        >
          {Array.from({ length: slotCount }, (_, slotIndex) => {
            const slotKey = String(slotIndex);
            const distance =
              activeSlotIndex === null ? null : Math.abs(slotIndex - activeSlotIndex);
            return (
              <span
                key={slotIndex}
                aria-hidden="true"
                className={resolveStripClass(distance)}
                data-in-view="false"
                data-minimap-strip
                ref={(node) => {
                  if (node) {
                    stripMap.set(slotKey, node);
                  } else {
                    stripMap.delete(slotKey);
                  }
                }}
                style={{ top: `${resolveTimelineMinimapTopPercent(slotIndex, slotCount)}%` }}
              />
            );
          })}
        </button>
        {activeItem && resolvedActiveIndex !== null && (
          <div
            className={css.MinimapPreviewCard}
            aria-hidden="true"
            inert
            style={{
              top: `clamp(${css.previewSafeInset}, 50% + max(0px, ${railHeight}) * ${activeTopPercent / 100 - 0.5}, 100% - ${css.previewSafeInset})`,
            }}
          >
            {items.length > TIMELINE_MINIMAP_MAX_SLOTS && (
              <div className={css.MinimapPreviewMeta}>
                {`${formatNumber(resolvedActiveIndex + 1, i18n?.language)} / ${formatNumber(
                  items.length,
                  i18n?.language
                )}`}
              </div>
            )}
            <div
              className={css.MinimapPreviewBody}
              ref={previewBodyRef}
              dir="auto"
              style={{ whiteSpace: customBody ? 'normal' : 'pre-wrap' }}
            >
              <MinimapMessageBody
                roomId={activeItem.bodyEvent.getRoomId()}
                body={body}
                customBody={customBody}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
