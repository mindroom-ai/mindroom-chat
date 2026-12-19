import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { Overview } from './styles/RoomOverlay.css';
import {
  ROOM_AREA_ATTRIBUTE,
  ROOM_OVERVIEW_HEIGHT,
  ROOM_OVERVIEW_HEIGHT_FALLBACK,
} from './styles/threadHeaderInset';

/** First-commit inset until the slot can publish its live measurement. */
export const overviewInsetStyle = (height: number | string) =>
  ({
    [ROOM_OVERVIEW_HEIGHT_FALLBACK]: typeof height === 'number' ? `${height}px` : height,
  }) as CSSProperties;

/**
 * Holds the thread filter bar where it floats, under the header, and reports the height it takes
 * there (margins included) whenever that changes.
 */
export function FilterBarSlot({
  onHeight,
  children,
}: {
  onHeight: (height: number) => void;
  children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return undefined;
    // Share the measurement with the room footer; All Threads owns its inset locally.
    const owner = slot.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`) ?? slot.parentElement;
    let lastHeight: number | undefined;
    const report = () => {
      const next = slot.offsetHeight;
      if (next === lastHeight) return;
      lastHeight = next;
      // CSS takes the live height in this resize delivery, before React can commit its fallback.
      owner?.style.setProperty(ROOM_OVERVIEW_HEIGHT, `${next}px`);
      // Only a slot with layout updates the React measurement or warm cache.
      if (next > 0) onHeight(next);
    };
    report();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(report);
    observer?.observe(slot);
    return () => {
      observer?.disconnect();
      owner?.style.removeProperty(ROOM_OVERVIEW_HEIGHT);
    };
  }, [onHeight]);
  return (
    <div ref={slotRef} className={Overview}>
      {children}
    </div>
  );
}
