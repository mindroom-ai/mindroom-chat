import { documentIsRightToLeft } from '../ui/directional';
import { maxHeightRem, widthRem } from './ThreadPeek.css';

const placeThreadPeek = (
  rect: DOMRect,
  table: DOMRect | undefined,
  { width, height, rem, rtl }: { width: number; height: number; rem: number; rtl: boolean }
) => {
  const gap = 8;
  const minSide = widthRem * rem + gap + rem;
  const above = rect.top;
  const below = height - rect.bottom;
  const horizontal = table && Math.max(width - table.right, table.left) >= minSide ? table : rect;
  const right = width - horizontal.right;
  const left = horizontal.left;
  const side = Math.max(right, left) >= minSide;
  const openRight = rtl ? left < minSide : right >= minSide;
  const cap = maxHeightRem * rem;
  const maxBlockSize = Math.min(cap, (side ? height : Math.max(above, below)) - gap - rem);
  // Reserve space in the placement calculation, not in the card. Incoming frames cannot shift
  // its top on the side of a link, even at the foot of the viewport.
  const anchor = side
    ? new DOMRect(
        horizontal.x,
        Math.min(rect.y, height - maxBlockSize - rem),
        horizontal.width,
        rect.height
      )
    : rect;
  return {
    anchor,
    gap,
    maxBlockSize,
    position: side ? (openRight !== rtl ? 'Right' : 'Left') : above > below ? 'Top' : 'Bottom',
  } as const;
};

export const measureThreadPeekPlacement = (link: HTMLAnchorElement, rect: DOMRect) =>
  placeThreadPeek(rect, link.closest('table')?.getBoundingClientRect(), {
    width: window.innerWidth,
    height: window.innerHeight,
    rem: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
    rtl: documentIsRightToLeft(),
  });

/** The part of this row between the opener and a card beside the table, including the gap. */
export const isThreadPeekTableTransit = (
  link: HTMLAnchorElement | undefined,
  surface: HTMLElement | null,
  { clientX: x, clientY: y }: PointerEvent
) => {
  if (!link || !surface) return false;
  const row = link.closest('tr')?.getBoundingClientRect();
  if (!row || y < row.top || y >= row.bottom) return false;
  const opener = link.getBoundingClientRect();
  const card = surface.getBoundingClientRect();
  return (
    (card.left >= row.right && x >= opener.right && x <= card.left) ||
    (card.right <= row.left && x <= opener.left && x >= card.right)
  );
};
