import type { Virtualizer } from '@tanstack/react-virtual';
import { type RefObject, useLayoutEffect } from 'react';
import { LATEST_ROW_HEIGHT, ROOM_AREA_ATTRIBUTE } from '../ui/styles/threadHeaderInset';

const roomArea = (node: HTMLElement | null) =>
  node?.closest<HTMLElement>(`[${ROOM_AREA_ATTRIBUTE}]`);

/** Share the measured last tile with the floating upload cap, not the scroll ledger. */
export function useLatestRowHeight(
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'measurementsCache' | 'itemSizeCache'>,
  listRef: RefObject<HTMLElement | null>,
  enabled: boolean
) {
  // Skip zero-height relations and don't shrink the upload list based on estimated row sizes.
  const last = enabled
    ? virtualizer.measurementsCache.findLast((tile) => tile?.size > 0)
    : undefined;
  const height = last && virtualizer.itemSizeCache.get(last.key);
  useLayoutEffect(() => {
    const area = roomArea(listRef.current);
    if (!area) return undefined;
    const next = height ? `${Math.ceil(height)}px` : '';
    if (area.style.getPropertyValue(LATEST_ROW_HEIGHT) === next) return undefined;
    // Row measurements can commit inside ResizeObserver delivery. Let the upload stack's
    // observer see the new cap at the start of a resize pass, not mid-delivery.
    const frame = requestAnimationFrame(() => {
      if (next) area.style.setProperty(LATEST_ROW_HEIGHT, next);
      else area.style.removeProperty(LATEST_ROW_HEIGHT);
    });
    return () => cancelAnimationFrame(frame);
  }, [height, listRef]);

  useLayoutEffect(() => {
    const area = roomArea(listRef.current);
    return () => area?.style.removeProperty(LATEST_ROW_HEIGHT);
  }, [listRef]);
}
