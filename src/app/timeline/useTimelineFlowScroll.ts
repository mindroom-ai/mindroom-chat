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
type Pane = { el: HTMLElement; inner: HTMLElement };
type Intent =
  | { kind: 'follow'; smooth?: boolean }
  | { kind: 'anchor'; anchor?: FlowAnchor; explicit?: boolean }
  | ({ kind: 'reveal' } & (
      { key: string; placement: Placement; smooth?: boolean } | { schedule: () => void }
    ));

const TOLERANCE = 0.5;
const READER_EVENTS = [
  'wheel',
  'touchstart',
  'keydown',
  'pointerdown',
  STATUS_BAR_SCROLL_TOP_EVENT,
];
const HISTORY_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
const SCROLL_KEYS = new Set([...HISTORY_KEYS, 'ArrowDown', 'PageDown', 'End', ' ']);
const TEXT_INPUT = 'textarea, input, select, [contenteditable="true"]';
const SCROLL_CONTROL = '[role="scrollbar"], [data-testid="timeline-minimap"]';
const endOffset = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);

/** The thread pane's only writer. A saved anchor is the last pre-layout, readable position. */
export function useTimelineFlowScroll(options: {
  viewKey: string;
  scrollRef: RefObject<HTMLElement | null>;
  scrollElement: HTMLElement | null;
  contentRef: RefObject<HTMLElement | null>;
  rowsRef: RefObject<HTMLElement | null>;
  anchorSkipLeading?: number;
  isPrepending?: () => boolean;
  opensAtLatest: boolean;
  onReader: () => void;
  onAtLatest: (latest: boolean) => void;
}) {
  const { scrollRef, contentRef, rowsRef, viewKey } = options;
  const latest = useLatestRef(options);
  const owner = useMemo(() => {
    let pane: Pane | undefined;
    let intent: Intent;
    let generation = 0;
    let lastTop = 0;
    let lastWidth = 0;
    let lastHeight = 0;
    let lastScrollHeight = 0;
    let lastInset = 0;
    let wasNearLatest = false;
    let frame = 0;
    let motion: ReturnType<typeof setTimeout> | undefined;
    let motionDir = 0;
    let motionTarget = 0;

    const clearMotion = () => {
      clearTimeout(motion);
      motion = undefined;
      motionDir = 0;
      motionTarget = 0;
    };
    const clearFrame = () => {
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const bottomInset = () => {
      const content = contentRef.current;
      return content ? Number.parseFloat(getComputedStyle(content).paddingBottom) || 0 : 0;
    };
    const noteGeometry = (el: HTMLElement, inset = bottomInset()) => {
      lastTop = el.scrollTop;
      lastHeight = el.clientHeight;
      lastScrollHeight = el.scrollHeight;
      lastInset = inset;
    };
    const sameLayout = (el: HTMLElement) =>
      el.clientWidth === lastWidth &&
      el.clientHeight === lastHeight &&
      el.scrollHeight === lastScrollHeight;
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
      if (pane?.el === el && pane.inner === inner) return pane;
      clearFrame();
      clearMotion();
      pane = { el, inner };
      generation += 1;
      noteGeometry(el);
      lastWidth = el.clientWidth;
      wasNearLatest = false;
      intent = latest.current.opensAtLatest ? { kind: 'follow' } : { kind: 'anchor' };
      return pane;
    };
    const prependSkip = () =>
      latest.current.isPrepending?.() ? (latest.current.anchorSkipLeading ?? 0) : 0;
    const snapshot = (element?: Element, explicit = !!element, skipLeading = prependSkip()) => {
      const active = current();
      if (!active) return;
      const { el, inner } = active;
      intent = {
        kind: 'anchor',
        anchor: captureFlowAnchor(el, inner, element, skipLeading),
        explicit,
      };
      noteGeometry(el);
    };
    const publish = (el: HTMLElement, inset?: number) => {
      noteGeometry(el, inset);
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
        motionDir = Math.sign(top - el.scrollTop);
        motionTarget = top;
        el.scrollTo({ top, behavior: 'smooth' });
        motion = setTimeout(() => {
          if (el === scrollRef.current) finishMotion();
        }, 750);
      }
      return true;
    };
    const restore = (): boolean => {
      const active = current();
      if (!active || motion !== undefined) return false;
      const { el, inner } = active;
      const width = el.clientWidth;
      const sameWidth = width === lastWidth;
      if (!sameWidth && intent.kind === 'anchor' && intent.anchor) {
        clearFrame();
        if (wasNearLatest && !intent.explicit) intent = { kind: 'follow' };
      }
      lastWidth = width;
      const nextInset = bottomInset();
      const covered = nextInset - lastInset + (lastHeight - el.clientHeight);
      let moved = false;
      if (intent.kind === 'follow') {
        moved = write(el, endOffset(el), true, intent.smooth);
        intent.smooth = false;
      } else if (intent.kind === 'reveal') {
        if ('schedule' in intent) {
          intent.schedule();
          return false;
        }
        const row = getEventElementById(findFlowRow(inner, intent.key) ?? el, intent.key);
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
      } else if (sameWidth && covered > 0 && !intent.explicit && wasNearLatest) {
        // Keep the newest reply clear of the composer or keyboard without resuming follow.
        moved = write(el, el.scrollTop + covered, true);
        snapshot();
      } else {
        const { anchor } = intent;
        const row = anchor && findFlowRow(inner, anchor.key);
        if (row && anchor) {
          const residual = flowAnchorResidual(el, row, anchor);
          moved = write(el, el.scrollTop + residual, false);
        } else if (!frame) snapshot();
      }
      publish(el, nextInset);
      return moved;
    };
    function finishMotion() {
      if (motion === undefined) return;
      clearMotion();
      restore();
    }
    // Start a new request, invalidating delayed work from the previous intent.
    const begin = (next: Intent) => {
      const active = current();
      if (!active || (next.kind === 'follow' && intent.kind === 'follow' && motion !== undefined))
        return undefined;
      const { el } = active;
      if (motion !== undefined) el.scrollTo({ top: el.scrollTop, behavior: 'instant' });
      clearMotion();
      clearFrame();
      generation += 1;
      intent = next;
      return active;
    };
    const cancel = () => {
      if (begin({ kind: 'anchor' })) scheduleCapture();
    };
    const scheduleCapture = (reengageFollow = false) => {
      clearFrame();
      const expected = pane;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const active = current();
        if (!active || active !== expected || motion !== undefined) return;
        const { el } = active;
        // A browser clamp or anchor adjustment can arrive before the resize notification.
        if (intent.kind === 'follow' || !sameLayout(el)) restore();
        else if (reengageFollow && endOffset(el) - el.scrollTop <= 1) {
          intent = { kind: 'follow' };
          restore();
        } else {
          snapshot();
          publish(el);
        }
      });
    };
    const revealKey: TimelineScrollPort['revealKey'] = (key, placement = {}) =>
      !!begin({ kind: 'reveal', key, placement, smooth: placement.behavior === 'smooth' }) &&
      restore();
    const port: TimelineScrollPort = {
      revealKey,
      scrollToElement: (element, placement) => {
        const active = current();
        const key = element.getAttribute('data-message-id');
        return !!key && !!active?.inner.contains(element) && revealKey(key, placement);
      },
      followLatest: (smooth) => {
        if (begin({ kind: 'follow', smooth })) restore();
      },
      cancel,
      canWrite: () => current() !== undefined,
      readGeneration: () => generation,
      revealBy: (delta) => {
        const active = begin({ kind: 'anchor' });
        if (!active) return false;
        const { el } = active;
        const moved = write(el, el.scrollTop + delta, true);
        snapshot(undefined, true);
        publish(el);
        return moved;
      },
    };
    return {
      port,
      restore,
      // Capture before SDK inserts can render, and again when pagination reaches scroll rest.
      beforeLayout: (takeOver = false) => {
        const active = current();
        if (!active) return;
        const skipLeading = latest.current.anchorSkipLeading ?? 0;
        if (intent.kind === 'anchor') {
          clearFrame();
          const { anchor, explicit } = intent;
          if (explicit) {
            const row = anchor && skipLeading > 0 && findFlowRow(active.inner, anchor.key);
            if (!row || Array.from(active.inner.children).indexOf(row) >= skipLeading) return;
          }
        } else if (takeOver) begin({ kind: 'anchor' });
        else return;
        snapshot(undefined, false, skipLeading);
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
          const reveal = { kind: 'reveal', schedule } as const;
          if (stillCurrent()) begin(reveal);
          const owns = () => stillCurrent() && current() && intent === reveal;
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
        const readerTakesOver = () => {
          cancel();
          latest.current.onReader();
        };
        const onScrollEnd = () => {
          if (motion === undefined) return;
          const stoppedEarly = Math.abs(el.scrollTop - motionTarget) > 2;
          if (stoppedEarly && stillCurrent() && current() && sameLayout(el)) readerTakesOver();
          else finishMotion();
        };
        const onScroll = () => {
          if (!stillCurrent() || !current() || el.scrollTop === lastTop) return;
          const top = el.scrollTop;
          const unchanged = sameLayout(el);
          if (motion !== undefined) {
            if (unchanged && (top - lastTop) * motionDir < -TOLERANCE) readerTakesOver();
            else lastTop = top;
            return;
          }
          if (intent.kind === 'reveal') return;
          if (!unchanged) scheduleCapture();
          else if (intent.kind === 'anchor') scheduleCapture(top > lastTop);
          else if (endOffset(el) - top > 1) readerTakesOver();
          else lastTop = top;
        };
        const onReader = (event: Event) => {
          if (!stillCurrent() || !current()) return;
          const key = event instanceof KeyboardEvent ? event : undefined;
          const target = event.target instanceof Element ? event.target : null;
          if (
            key &&
            (!SCROLL_KEYS.has(key.key) || key.defaultPrevented || target?.closest(TEXT_INPUT))
          )
            return;
          // A click in the rows may reflow a panel; the scrollbar and minimap own reader drags.
          if (event.type === 'pointerdown' && target !== el && !target?.closest(SCROLL_CONTROL))
            return;
          // Reserve early cancellation for input that may leave the end before its first scroll.
          const towardHistory =
            event.type === STATUS_BAR_SCROLL_TOP_EVENT ||
            event.type === 'pointerdown' ||
            (event instanceof WheelEvent && event.deltaY < 0) ||
            (key && (HISTORY_KEYS.has(key.key) || (key.key === ' ' && key.shiftKey)));
          if (intent.kind === 'follow' && motion === undefined && !towardHistory) return;
          readerTakesOver();
        };
        const onClick = (event: MouseEvent) => {
          const clicked = clickedAnchorTarget(event.target);
          if (!clicked || !stillCurrent() || !rowsRef.current?.contains(clicked)) return;
          if (!begin({ kind: 'anchor' })) return;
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
          readerTakesOver();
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
        const listeners = new AbortController();
        const { signal } = listeners;
        const capture = { capture: true, signal };
        el.addEventListener('scroll', onScroll, { passive: true, signal });
        el.addEventListener('scrollend', onScrollEnd, { signal });
        el.addEventListener('click', onClick, capture);
        el.addEventListener('focusin', onFocusIn, { signal });
        el.ownerDocument.addEventListener('keydown', onTab, capture);
        const reader = { ...capture, passive: true };
        READER_EVENTS.forEach((type) => el.addEventListener(type, onReader, reader));
        return () => {
          listeners.abort();
          observer?.disconnect();
          unregisterDisclosure();
          clearFrame();
          clearMotion();
          cancelAnimationFrame(tabFrame);
        };
      },
    };
    // An intent belongs to a route and its mounted pane, not to a previous thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef, latest, rowsRef, scrollRef, viewKey]);
  // Reconcile the committed DOM before paint; the observer handles layout outside React.
  useLayoutEffect(() => void owner.restore());
  const { scrollElement } = options;
  // The element is published by the viewport's ref; attach on the initial commit too.
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    return scroll && content ? owner.attach(scroll, content) : undefined;
  }, [contentRef, owner, scrollElement, scrollRef]);
  return owner;
}
