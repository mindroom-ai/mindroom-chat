import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { Overview } from './styles/RoomOverlay.css';

export const overviewInsetStyle = (height: number | string) =>
  ({
    '--room-overview-height': typeof height === 'number' ? `${height}px` : height,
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
    let lastHeight: number | undefined;
    // A slot that has no layout (hidden, or a test document) leaves the inset at its gap.
    const report = () => {
      const next = slot.offsetHeight;
      if (next > 0 && next !== lastHeight) {
        lastHeight = next;
        onHeight(next);
      }
    };
    report();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(report);
    observer?.observe(slot);
    return () => observer?.disconnect();
  }, [onHeight]);
  return (
    <div ref={slotRef} className={Overview}>
      {children}
    </div>
  );
}
