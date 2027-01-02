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
  parentOwnsInset = false,
  children,
}: {
  onHeight: (height: number) => void;
  /** Publish measured heights on the parent, leaving it to clear the inset after the list saves. */
  parentOwnsInset?: boolean;
  children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return undefined;
    const owner = parentOwnsInset
      ? slot.parentElement
      : (slot.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`) ?? slot.parentElement);
    let lastHeight: number | undefined;
    const report = () => {
      const next = slot.offsetHeight;
      if (next === lastHeight) return;
      lastHeight = next;
      // CSS takes the live height in this resize delivery, before React can commit its fallback.
      const value = `${next}px`;
      if (owner && owner.style.getPropertyValue(ROOM_OVERVIEW_HEIGHT) !== value) {
        owner.style.setProperty(ROOM_OVERVIEW_HEIGHT, value);
      }
      // A zero-height measurement can update live CSS, but not the fallback or warm hint.
      if (next > 0) onHeight(next);
    };
    report();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(report);
    observer?.observe(slot, parentOwnsInset ? { box: 'border-box' } : undefined);
    return () => {
      observer?.disconnect();
      if (!parentOwnsInset) owner?.style.removeProperty(ROOM_OVERVIEW_HEIGHT);
    };
  }, [onHeight, parentOwnsInset]);
  return (
    <div ref={slotRef} className={Overview}>
      {children}
    </div>
  );
}
