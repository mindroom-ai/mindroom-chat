export const FOLD_CUE = 'data-motion-fold';
export const FOLD_COPY = 'data-motion-fold-copy';
const FOLD_HOLD_MS = 420;
export const FOLD_DURATION_MS = 280;
export const FOLD_PROPERTIES = ['clip-path', 'opacity'];

/** A row and where it showed on the page. */
export type RowPlace = { row: HTMLElement; rect: DOMRect };

/** Marks a live row now. Only a removal during this cue can turn it into a fold. */
export const cueListFold = (row: HTMLElement, onClear: () => void): (() => void) => {
  row.setAttribute(FOLD_CUE, `${performance.now() + FOLD_HOLD_MS}`);
  const clear = () => {
    row.removeAttribute(FOLD_CUE);
    window.clearTimeout(timer);
    onClear();
  };
  const timer = window.setTimeout(clear, FOLD_HOLD_MS + FOLD_DURATION_MS);
  return clear;
};

const overlapsOnScreen = (a: DOMRect, b: DOMRect) =>
  Math.max(0, a.top, b.top) < Math.min(window.innerHeight, a.bottom, b.bottom) &&
  Math.max(0, a.left, b.left) < Math.min(window.innerWidth, a.right, b.right);

/** A fold is optional: hold the old positions only if they still fit the new layout. */
export const findListFold = (
  list: HTMLElement,
  offset: { top: number; left: number },
  leaving: readonly RowPlace[],
  moving: readonly { from: DOMRect }[],
  entering: readonly RowPlace[],
  clipped: boolean
) => {
  const now = performance.now();
  const place = leaving.find(({ row }) => Number(row.getAttribute(FOLD_CUE)) > now);
  if (!place) return undefined;
  const extent = list.getBoundingClientRect();
  // If anchoring or clamping moved the list, the copy would no longer land at its old position.
  if (
    Math.abs(offset.top + extent.top + list.clientTop - list.scrollTop) >= 0.5 ||
    Math.abs(offset.left + extent.left + list.clientLeft - list.scrollLeft) >= 0.5 ||
    place.rect.bottom + offset.top > extent.height + 0.5
  )
    return undefined;

  const parentRect = clipped ? list.parentElement?.getBoundingClientRect() : undefined;
  const viewport =
    parentRect && parentRect.width > 0 && parentRect.height > 0 ? parentRect : undefined;
  // A clipped column only folds a single departure without introducing anything visible.
  if (
    clipped &&
    (leaving.length !== 1 || entering.some(({ rect }) => overlapsOnScreen(rect, viewport ?? rect)))
  )
    return undefined;

  // Entering rows and marked static dividers don't wait for the fold.
  const obstructs = (rect: DOMRect) =>
    overlapsOnScreen(rect, place.rect) || moving.some(({ from }) => overlapsOnScreen(rect, from));
  if (entering.some(({ rect }) => obstructs(rect))) return undefined;
  for (const divider of list.querySelectorAll('[data-motion-fold-obstacle]')) {
    if (obstructs(divider.getBoundingClientRect())) return undefined;
  }

  // A virtual column clips at its new extent, which must still contain each visible mover.
  if (
    viewport &&
    moving.some(({ from }) => {
      const shownTop = Math.max(from.top, viewport.top);
      const shownBottom = Math.min(from.bottom, viewport.bottom);
      return (
        shownBottom > shownTop && (shownTop < extent.top - 0.5 || shownBottom > extent.bottom + 0.5)
      );
    })
  )
    return undefined;

  return { place, at: Number(place.row.getAttribute(FOLD_CUE)) };
};
