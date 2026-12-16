import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { Overview } from './styles/RoomOverlay.css';
import { ROOM_AREA_ATTRIBUTE, ROOM_OVERVIEW_HEIGHT } from './styles/threadHeaderInset';

export const overviewInsetStyle = (height: number | string) =>
  ({
    [ROOM_OVERVIEW_HEIGHT]: typeof height === 'number' ? `${height}px` : height,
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
    const area = slot.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`);
    let lastHeight: number | undefined;
    const report = () => {
      const next = slot.offsetHeight;
      if (next === lastHeight) return;
      lastHeight = next;
      // Share the visible height with the footer's upload cap, outside the timeline box.
      // All Threads has no conversation area and still uses its own local inset.
      area?.style.setProperty(ROOM_OVERVIEW_HEIGHT, `${next}px`);
      // Only a slot with layout updates the timeline's local measurement or warm cache.
      if (next > 0) onHeight(next);
    };
    report();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(report);
    observer?.observe(slot);
    return () => {
      observer?.disconnect();
      area?.style.removeProperty(ROOM_OVERVIEW_HEIGHT);
    };
  }, [onHeight]);
  return (
    <div ref={slotRef} className={Overview}>
      {children}
    </div>
  );
}
