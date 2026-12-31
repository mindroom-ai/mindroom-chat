import { type RefObject, useEffect, useId, useRef } from 'react';
import classNames from 'classnames';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import * as css from './InsetScrollbar.css';
import { blockSelection } from './dragSelection';

type InsetScrollbarProps = {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  label: string;
  className: string;
  /** Composite widgets retain their own arrow-key focus order. */
  tabIndex?: 0 | -1;
  /** Lets a windowed list measure its last screen before keyboard End. */
  beforeEnd?: () => void;
  /** Opts a projected list into end preparation and stable thumb proportions during pointer drags. */
  beforeDragEnd?: () => void;
};

/** Keep native scrolling, with an indicator bounded by the unobscured viewport. */
export function InsetScrollbar({
  scrollRef,
  contentRef,
  label,
  className,
  tabIndex = 0,
  beforeEnd,
  beforeDragEnd,
}: InsetScrollbarProps) {
  const id = useId();
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  // Read on demand without reinstalling listeners in the middle of a drag.
  const endCallbacks = useLatestRef({ beforeEnd, beforeDragEnd });

  // Ancestor scroll refs are attached after child layout effects.
  useEffect(() => {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!scroll || !content || !track || !thumb) return undefined;
    const previousId = scroll.id;
    scroll.id = previousId || id;
    track.setAttribute('aria-controls', scroll.id);
    let frame = 0;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    let drag:
      | {
          pointerId: number;
          grabOffset: number;
          thumbFraction?: number;
          requestedFraction?: number;
          extent?: number;
          pivot?: { fraction: number; position: number };
          unblock: () => void;
          preparedEnd?: boolean;
        }
      | undefined;

    const geometry = () => {
      const height = track.clientHeight;
      const maximum = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
      const thumbHeight = Math.min(
        height,
        Math.max(
          24,
          drag?.thumbFraction === undefined
            ? (height * height) / (maximum + height || 1)
            : height * drag.thumbFraction
        )
      );
      const travel = height - thumbHeight;
      const position = Math.max(0, Math.min(maximum, scroll.scrollTop));
      return { height, maximum, thumbHeight, travel, position };
    };
    let last:
      | {
          overflow: boolean;
          maximum: number;
          roundedPosition: number;
          thumbHeight: number;
          thumbY: number;
        }
      | undefined;
    const update = () => {
      frame = 0;
      const { maximum, thumbHeight, travel, position } = geometry();
      const overflow = maximum > 0 && travel > 0;
      const roundedPosition = Math.round(position);
      // Paint the pointer request, while ARIA continues to report the live scroll position.
      const thumbY = (drag?.requestedFraction ?? (maximum ? position / maximum : 0)) * travel;
      if (last?.overflow !== overflow) track.dataset.overflow = String(overflow);
      if (last?.maximum !== maximum) track.setAttribute('aria-valuemax', String(maximum));
      if (last?.roundedPosition !== roundedPosition)
        track.setAttribute('aria-valuenow', String(roundedPosition));
      if (last?.thumbHeight !== thumbHeight) thumb.style.height = `${thumbHeight}px`;
      if (last?.thumbY !== thumbY) thumb.style.transform = `translateY(${thumbY}px)`;
      last = { overflow, maximum, roundedPosition, thumbHeight, thumbY };
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const reveal = () => {
      if (track.dataset.active !== 'true') track.dataset.active = 'true';
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (!drag) track.dataset.active = 'false';
      }, 900);
    };
    const onScroll = () => {
      reveal();
      schedule();
    };
    const moveTo = (clientY: number) => {
      const held = drag;
      if (!held) return;
      const { height, maximum, thumbHeight, travel, position } = geometry();
      if (travel <= 0) return;
      const grip =
        held.thumbFraction === undefined ? held.grabOffset : held.grabOffset * thumbHeight;
      const offset = clientY - track.getBoundingClientRect().top - grip;
      const fraction = Math.max(0, Math.min(1, offset / travel));
      const atEndpoint = fraction === 0 || fraction === 1;
      const previous = held.requestedFraction;
      if (previous !== undefined && held.extent !== maximum) {
        // Rebase only when the extent changes so subpixel rounding cannot move the pivot.
        held.pivot = { fraction: previous, position };
        held.extent = maximum;
      }
      if (fraction === previous && !atEndpoint) return;
      let extent = maximum;
      if (fraction < 1) held.preparedEnd = false;
      else if (!held.preparedEnd && endCallbacks.current.beforeDragEnd) {
        if (held.thumbFraction === undefined) {
          held.thumbFraction = thumbHeight / height;
          held.grabOffset /= thumbHeight;
        }
        held.preparedEnd = true;
        endCallbacks.current.beforeDragEnd();
        extent = geometry().maximum;
      }
      let target = fraction * extent;
      if (held.thumbFraction !== undefined) {
        // Reattaining a stale endpoint replaces its pivot, but preserves an interior pivot.
        if (extent !== maximum || (atEndpoint && held.pivot?.fraction === fraction))
          held.pivot = undefined;
        const pivot = held.pivot;
        if (pivot && !atEndpoint) {
          target =
            fraction <= pivot.fraction
              ? (fraction / pivot.fraction) * pivot.position
              : pivot.position +
                ((fraction - pivot.fraction) / (1 - pivot.fraction)) * (extent - pivot.position);
        }
        held.requestedFraction = fraction;
        held.extent = extent;
        schedule();
      }
      scroll.scrollTop = target;
    };
    const onPointerDown = (event: PointerEvent) => {
      if (drag || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      if (tabIndex === 0 && event.pointerType !== 'touch') {
        // WebKit drops the page's selection when the track takes focus; it stays, as a drag's does,
        // but not a draft's: restoring that would pull the focus back into its editor.
        const sel = window.getSelection();
        const { anchorNode, anchorOffset, focusNode, focusOffset } = sel ?? ({} as Selection);
        const draft = [focusNode, focusNode?.parentElement].some(
          (node) => node instanceof HTMLElement && node.isContentEditable
        );
        track.focus({ preventScroll: true });
        if (sel?.rangeCount === 0 && anchorNode && focusNode && !draft) {
          sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
        }
      }
      const { height, thumbHeight, travel } = geometry();
      const grabOffset =
        event.target === thumb
          ? event.clientY - thumb.getBoundingClientRect().top
          : thumbHeight / 2;
      track.setPointerCapture(event.pointerId);
      const unblock = blockSelection(() => {
        drag = undefined;
        schedule();
      });
      // Ignore content-only measurements during a projected drag, but scale with the track.
      const projected = endCallbacks.current.beforeDragEnd && travel > 0;
      drag = {
        pointerId: event.pointerId,
        grabOffset: projected ? grabOffset / thumbHeight : grabOffset,
        thumbFraction: projected ? thumbHeight / height : undefined,
        unblock,
      };
      moveTo(event.clientY);
      reveal();
    };
    const onPointerMove = (event: PointerEvent) => {
      if (drag?.pointerId === event.pointerId) moveTo(event.clientY);
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (drag?.pointerId !== event.pointerId) return;
      // Touch capture can move from the thumb to the track; only losing the track ends the drag.
      if (event.type === 'lostpointercapture' && event.target !== track) return;
      drag.unblock();
      drag = undefined;
      if (track.hasPointerCapture(event.pointerId)) track.releasePointerCapture(event.pointerId);
      reveal();
      schedule();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'End') endCallbacks.current.beforeEnd?.();
      const { maximum } = geometry();
      const page = track.clientHeight;
      const positions: Record<string, number> = {
        ArrowUp: scroll.scrollTop - 40,
        ArrowDown: scroll.scrollTop + 40,
        PageUp: scroll.scrollTop - page,
        PageDown: scroll.scrollTop + page,
        Home: 0,
        End: maximum,
      };
      const position = positions[event.key];
      if (position === undefined) return;
      event.preventDefault();
      scroll.scrollTop = position;
      reveal();
    };

    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    if (observer) [scroll, content, track].forEach((element) => observer.observe(element));
    scroll.addEventListener('scroll', onScroll, { passive: true });
    track.addEventListener('pointerdown', onPointerDown);
    track.addEventListener('pointermove', onPointerMove);
    track.addEventListener('pointerup', onPointerEnd);
    track.addEventListener('pointercancel', onPointerEnd);
    track.addEventListener('lostpointercapture', onPointerEnd);
    track.addEventListener('keydown', onKeyDown);
    update();
    return () => {
      drag?.unblock();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(hideTimer);
      track.dataset.active = 'false';
      scroll.removeEventListener('scroll', onScroll);
      track.removeEventListener('pointerdown', onPointerDown);
      track.removeEventListener('pointermove', onPointerMove);
      track.removeEventListener('pointerup', onPointerEnd);
      track.removeEventListener('pointercancel', onPointerEnd);
      track.removeEventListener('lostpointercapture', onPointerEnd);
      track.removeEventListener('keydown', onKeyDown);
      if (!previousId && scroll.id === id) scroll.removeAttribute('id');
    };
  }, [scrollRef, contentRef, endCallbacks, id, tabIndex]);

  return (
    <div
      ref={trackRef}
      className={classNames(css.Track, className)}
      role="scrollbar"
      tabIndex={tabIndex}
      aria-label={label}
      aria-controls={id}
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={0}
      aria-valuenow={0}
      data-overflow="false"
    >
      <div ref={thumbRef} className={css.Thumb} data-scrollbar-thumb="true" />
    </div>
  );
}
