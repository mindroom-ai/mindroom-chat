import { useLayoutEffect, useMemo, type RefObject } from 'react';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { STATUS_BAR_SCROLL_TOP_EVENT } from '../native/statusBarTapScroll';
import { registerDisclosureScrollOwner } from '../ui/disclosureReveal';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import {
  captureFlowAnchor,
  clickedAnchorTarget,
  findFlowRow,
  flowAnchorResidual,
  type FlowAnchor,
} from './flowScrollAnchor';
import { isNearLatestEnd } from './roomTimelineScroll';
import type { TimelineScrollPort } from './timelineScrollPort';

type Placement = NonNullable<Parameters<TimelineScrollPort['revealKey']>[1]>;
type Intent =
  | { kind: 'follow'; smooth?: boolean }
  | { kind: 'anchor'; anchor?: FlowAnchor; explicit?: boolean }
  | ({ kind: 'reveal'; generation: number } & (
      { key: string; placement: Placement; smooth?: boolean } | { schedule: () => void }
    ));

const TOLERANCE = 0.5;
const READER_EVENTS = [
  'wheel',
  'touchstart',
  'touchmove',
  'keydown',
  'pointerdown',
  STATUS_BAR_SCROLL_TOP_EVENT,
];
const TOWARD_LATEST_KEYS = ['ArrowDown', 'PageDown', 'End', ' '];
const SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home', ...TOWARD_LATEST_KEYS]);
const endOffset = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);

/** The thread pane's only writer. A saved anchor is the last pre-layout, readable position. */
export function useTimelineFlowScroll(options: {
  viewKey: string;
  scrollRef: RefObject<HTMLElement | null>;
  scrollElement: HTMLElement | null;
  contentRef: RefObject<HTMLElement | null>;
  rowsRef: RefObject<HTMLElement | null>;
  opensAtLatest: boolean;
  onReader: () => void;
  onAtLatest: (latest: boolean) => void;
}) {
  const { scrollRef, contentRef, rowsRef, viewKey } = options;
  const latest = useLatestRef(options);
  const owner = useMemo(() => {
    let pane: HTMLElement | null = null;
    let rows: HTMLElement | null = null;
    let intent: Intent;
    let generation = 0;
    let lastTop = 0;
    let lastWidth = 0;
    let wasNearLatest = false;
    let frame = 0;
    let motion: ReturnType<typeof setTimeout> | undefined;

    const clearMotion = () => {
      clearTimeout(motion);
      motion = undefined;
    };
    const clearFrame = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    };
    const current = () => {
      const el = scrollRef.current;
      const inner = rowsRef.current;
      if (
        latest.current.viewKey !== viewKey ||
        !el ||
        !inner ||
        !el.isConnected ||
        !el.contains(inner) ||
        el.closest('[inert]') ||
        !el.clientHeight ||
        !el.clientWidth
      )
        return undefined;
      if (pane !== el || rows !== inner) {
        clearFrame();
        clearMotion();
        pane = el;
        rows = inner;
        generation += 1;
        lastTop = el.scrollTop;
        lastWidth = el.clientWidth;
        wasNearLatest = false;
        intent = latest.current.opensAtLatest ? { kind: 'follow' } : { kind: 'anchor' };
      }
      return { el, inner };
    };
    const snapshot = (element?: Element, explicit = !!element) => {
      const active = current();
      if (!active) return;
      const { el, inner } = active;
      intent = { kind: 'anchor', anchor: captureFlowAnchor(el, inner, element), explicit };
      lastTop = el.scrollTop;
    };
    const publish = (el: HTMLElement) => {
      lastTop = el.scrollTop;
      const nearLatest = isNearLatestEnd(el, false);
      // Keep the pre-reflow reading until restore has handled the width change.
      if (el.clientWidth === lastWidth)
        wasNearLatest = nearLatest && (lastTop > 0 || endOffset(el) === 0);
      latest.current.onAtLatest(nearLatest);
    };
    const write = (el: HTMLElement, target: number, bounded: boolean, smooth = false) => {
      const max = endOffset(el);
      if (!bounded && (target < -TOLERANCE || target > max + TOLERANCE)) return false;
      const top = Math.max(0, Math.min(max, target));
      if (Math.abs(top - el.scrollTop) <= TOLERANCE) return false;
      if (!smooth) el.scrollTop = top;
      else {
        el.scrollTo({ top, behavior: 'smooth' });
        motion = setTimeout(() => {
          if (el === scrollRef.current) finishMotion();
        }, 750);
      }
      return true;
    };
    const target = (el: HTMLElement, inner: HTMLElement, key: string) =>
      getEventElementById(findFlowRow(inner, key) ?? el, key);
    const restore = (): boolean => {
      const active = current();
      if (!active || motion !== undefined) return false;
      const { el, inner } = active;
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        if (intent.kind === 'anchor' && intent.anchor) {
          clearFrame();
          if (wasNearLatest && !intent.explicit) intent = { kind: 'follow' };
        }
      }
      let moved = false;
      if (intent.kind === 'follow') {
        moved = write(el, endOffset(el), true, intent.smooth);
        intent.smooth = false;
      } else if (intent.kind === 'reveal') {
        if (intent.generation !== generation) return false;
        if ('schedule' in intent) {
          intent.schedule();
          return false;
        }
        const row = target(el, inner, intent.key);
        if (!row) return false;
        const { top, bottom } = readableScrollBounds(el);
        const rect = row.getBoundingClientRect();
        const { align = 'center', offset = 0, stopInView } = intent.placement;
        if (!stopInView || rect.top < top || rect.bottom > bottom) {
          const space = bottom - top - rect.height;
          const aligned = align === 'start' || space < 0 ? 0 : align === 'end' ? space : space / 2;
          moved = write(el, el.scrollTop + rect.top - top - aligned - offset, true, intent.smooth);
        }
        if (motion === undefined) snapshot(row);
        else intent.smooth = false;
      } else {
        const { anchor } = intent;
        const row = anchor && findFlowRow(inner, anchor.key);
        if (row && anchor) {
          const residual = flowAnchorResidual(el, row, anchor);
          moved = write(el, el.scrollTop + residual, false);
        } else if (!frame) snapshot();
      }
      publish(el);
      return moved;
    };
    function finishMotion() {
      if (motion === undefined) return;
      clearMotion();
      restore();
    }
    const cancel = (allowFollow = false) => {
      const active = current();
      if (!active) return;
      const { el } = active;
      if (motion !== undefined) el.scrollTo({ top: el.scrollTop, behavior: 'instant' });
      clearMotion();
      clearFrame();
      generation += 1;
      intent = { kind: 'anchor' };
      // Let the gesture's default scroll run before picking a new reading position.
      scheduleCapture(allowFollow, allowFollow ? el.scrollTop : undefined);
    };
    const scheduleCapture = (allowFollow: boolean, beforeGesture?: number) => {
      clearFrame();
      const expected = pane;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const active = current();
        if (!active || active.el !== expected || motion !== undefined) return;
        const { el } = active;
        // Native scroll adjustments can arrive before the resize notification. Only a
        // reader gesture, not that transient offset, relinquishes an active follow.
        if (intent.kind === 'follow' || el.clientWidth !== lastWidth) {
          restore();
          return;
        }
        // The tail can grow before a tap's frame settles, without the reader having moved.
        if (allowFollow && (endOffset(el) - el.scrollTop <= 1 || el.scrollTop === beforeGesture)) {
          intent = { kind: 'follow' };
          restore();
          return;
        }
        snapshot();
        publish(el);
      });
    };
    const revealKey: TimelineScrollPort['revealKey'] = (key, placement = {}) => {
      const active = current();
      if (!active) return false;
      cancel();
      clearFrame();
      intent = {
        kind: 'reveal',
        key,
        placement,
        generation,
        smooth: placement.behavior === 'smooth',
      };
      return restore();
    };
    const port: TimelineScrollPort = {
      revealKey,
      scrollToElement: (element, placement) => {
        const active = current();
        const key = element.getAttribute('data-message-id');
        return !!key && !!active?.inner.contains(element) && revealKey(key, placement);
      },
      followLatest: (smooth) => {
        const active = current();
        if (!active) return;
        if (intent.kind === 'follow' && motion !== undefined) return;
        cancel();
        clearFrame();
        intent = { kind: 'follow', smooth };
        restore();
      },
      cancel,
      canWrite: () => current() !== undefined,
      readGeneration: () => generation,
      revealBy: (delta) => {
        const active = current();
        if (!active) return false;
        const { el } = active;
        cancel();
        clearFrame();
        const moved = write(el, el.scrollTop + delta, true);
        snapshot(undefined, true);
        publish(el);
        return moved;
      },
    };
    return {
      port,
      restore,
      // Capture the reader's position at rest before prepending older rows.
      beforeLayout: () => {
        if (current() && intent.kind === 'anchor' && !intent.explicit) snapshot();
      },
      beforeHeaderResize: () => {
        const active = current();
        if (!active || intent.kind !== 'anchor' || intent.explicit) return;
        // A reader at the very start is looking at the header, not scrolling under it.
        if (active.el.scrollTop <= TOLERANCE) intent = { kind: 'anchor' };
        // A width reflow can resize the header too. Don't replace a pre-reflow anchor
        // with post-reflow geometry simply because the header's observer was delivered first.
        else if (!intent.anchor || frame) snapshot();
      },
      attach: (el: HTMLElement, content: HTMLElement) => {
        const stillCurrent = () => el === scrollRef.current && content === contentRef.current;
        const unregisterDisclosure = registerDisclosureScrollOwner(el, (schedule) => {
          const active = current();
          if (active && stillCurrent()) {
            cancel();
            clearFrame();
            intent = { kind: 'reveal', schedule, generation };
          }
          const owns = () =>
            stillCurrent() &&
            current() &&
            intent.kind === 'reveal' &&
            'schedule' in intent &&
            intent.schedule === schedule &&
            intent.generation === generation;
          return {
            write: (delta) => {
              if (!owns()) return;
              write(el, el.scrollTop + delta, true);
              publish(el);
            },
            release: () => {
              if (owns()) snapshot();
            },
          };
        });
        const onScroll = () => {
          if (!stillCurrent() || !current() || motion !== undefined) return;
          if (intent.kind !== 'reveal' && el.scrollTop !== lastTop) scheduleCapture(true);
        };
        const onReader = (event: Event) => {
          if (!stillCurrent() || !current()) return;
          // A tap may have resumed follow before the finger starts to drag.
          if (event.type === 'touchmove' && intent.kind !== 'follow') return;
          if (
            event instanceof KeyboardEvent &&
            (!SCROLL_KEYS.has(event.key) ||
              event.defaultPrevented ||
              (event.target instanceof Element &&
                event.target.closest('textarea, input, select, [contenteditable="true"]')))
          )
            return;
          // A click in the rows may reflow a panel; the scrollbar and minimap own reader drags.
          if (
            event.type === 'pointerdown' &&
            !(
              event.target instanceof Element &&
              (event.target === el ||
                event.target.closest('[role="scrollbar"], [data-testid="timeline-minimap"]'))
            )
          )
            return;
          // Native scroll animations may not move by the first frame. An input requesting
          // older rows must release follow even when it initially appears stationary.
          const mayStayAtEnd =
            event.type === 'touchstart' ||
            (event instanceof WheelEvent && event.deltaY >= 0) ||
            (event instanceof KeyboardEvent &&
              TOWARD_LATEST_KEYS.includes(event.key) &&
              !(event.key === ' ' && event.shiftKey));
          cancel(intent.kind === 'follow' && mayStayAtEnd);
          latest.current.onReader();
        };
        const onClick = (event: MouseEvent) => {
          const active = stillCurrent() && current();
          if (!active) return;
          const clicked = clickedAnchorTarget(event.target);
          if (!clicked || !active.inner.contains(clicked)) return;
          cancel();
          clearFrame();
          snapshot(clicked);
          latest.current.onReader();
        };
        let tabKey: KeyboardEvent | undefined;
        let tabFrame = 0;
        const onTab = (event: KeyboardEvent) => {
          if (event.key !== 'Tab') return;
          tabKey = event;
          if (!tabFrame)
            tabFrame = requestAnimationFrame(() => {
              tabKey = undefined;
              tabFrame = 0;
            });
        };
        const onFocusIn = (event: FocusEvent) => {
          // Tab and Shift+Tab can start outside the pane. In-app focus restores using
          // preventScroll (such as closing Find) must not cancel a jump anchor.
          if (!tabKey || tabKey.defaultPrevented) return;
          const active = stillCurrent() && current();
          const focused = event.target;
          if (!active || !(focused instanceof Element) || !active.inner.contains(focused)) return;
          const { top, bottom } = readableScrollBounds(el);
          const rect = focused.getBoundingClientRect();
          // Yield when the focus move needs (or has already caused) a browser scroll.
          if (el.scrollTop === lastTop && rect.top >= top && rect.bottom <= bottom) return;
          cancel();
          latest.current.onReader();
        };
        const observer =
          typeof ResizeObserver === 'undefined'
            ? undefined
            : new ResizeObserver(() => {
                if (stillCurrent()) restore();
              });
        observer?.observe(el);
        // The floating composer's inset changes padding, not the content box.
        observer?.observe(content, { box: 'border-box' });
        el.addEventListener('scroll', onScroll, { passive: true });
        el.addEventListener('scrollend', finishMotion);
        el.addEventListener('click', onClick, true);
        el.addEventListener('focusin', onFocusIn);
        el.ownerDocument.addEventListener('keydown', onTab, true);
        READER_EVENTS.forEach((type) =>
          el.addEventListener(type, onReader, { capture: true, passive: true })
        );
        return () => {
          observer?.disconnect();
          unregisterDisclosure();
          clearFrame();
          clearMotion();
          if (tabFrame) cancelAnimationFrame(tabFrame);
          el.ownerDocument.removeEventListener('keydown', onTab, true);
          el.removeEventListener('scroll', onScroll);
          el.removeEventListener('scrollend', finishMotion);
          el.removeEventListener('click', onClick, true);
          el.removeEventListener('focusin', onFocusIn);
          READER_EVENTS.forEach((type) => el.removeEventListener(type, onReader, true));
        };
      },
    };
    // An intent belongs to a route and its mounted pane, not to a previous thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef, latest, rowsRef, scrollRef, viewKey]);
  // Reconcile the committed DOM before paint; the observer handles layout outside React.
  useLayoutEffect(() => {
    owner.restore();
  });
  const { scrollElement } = options;
  // The element is published by the viewport's ref; attach on the initial commit too.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (scroll && content) return owner.attach(scroll, content);
    return undefined;
  }, [contentRef, owner, scrollElement, scrollRef]);
  return owner;
}
