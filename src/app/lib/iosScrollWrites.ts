import { isIOS } from './user-agent';

const kept = new WeakSet<HTMLElement>();

/**
 * Sent to a scroller when iOS went on from the position before a write. `detail` is the number of
 * pixels the write had added. The scroll event that showed it reaches other listeners afterwards.
 */
export const IOS_SCROLL_WRITE_DROPPED_EVENT = 'mindroom-ios-scroll-write-dropped';

/**
 * Makes scroll writes to `element` survive iOS, which scrolls in another process.
 *
 * iOS 26 reports every position it applied back to the page. When the page writes A, a frame is
 * sent, and the page writes B, the report of A arrives after B and puts `scrollTop` back to A. It
 * always arrives before the next frame's scroll events. So until the next animation frame, a
 * `scrollTop` that equals a position this page has just replaced is that report, and reading it
 * writes the newest position again.
 *
 * iOS 27 drops a write when a finger lands before it was applied: the touch goes on from the older
 * position. Writing again would be dropped too, so that is announced with
 * `IOS_SCROLL_WRITE_DROPPED_EVENT`.
 *
 * Any other position is the reader's or the browser's and stays. No-op on other platforms and for
 * an element that already has it.
 */
export const keepIOSScrollWrites = (element: HTMLElement): void => {
  if (kept.has(element) || !isIOS()) return;
  const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  const view = element.ownerDocument.defaultView;
  if (!native?.get || !native.set || !view) return;
  kept.add(element);

  const readNative = (): number => native.get?.call(element);
  const replaced = new Set<number>();
  // The positions before writes that iOS may not have applied yet: it has once a second frame runs.
  const unapplied = new Set<{ top: number }>();
  let written = 0;
  // Where the current touch may go on from, relative to the newest write, and the last position seen.
  let resumable: number[] = [];
  let seen = 0;
  const read = (): number => {
    if (replaced.has(readNative())) native.set?.call(element, written);
    return readNative();
  };
  const track = (run: () => void): void => {
    const before = read();
    run();
    written = readNative();
    if (written !== before) {
      if (!replaced.size) view.requestAnimationFrame(() => replaced.clear());
      replaced.add(before);
      const write = { top: before };
      unapplied.add(write);
      view.requestAnimationFrame(() =>
        view.requestAnimationFrame(() => unapplied.delete(write))
      );
    }
    replaced.delete(written);
    resumable = [];
  };
  const onTouchStart = (): void => {
    resumable = [...unapplied].map(({ top }) => top - written);
    seen = written;
  };
  const onScroll = (): void => {
    if (!resumable.length) return;
    const top = read();
    const step = top - seen;
    seen = top;
    // A finger moves the list little between two events, so the nearest explanation is the right one.
    const moved = resumable.reduce(
      (best, from) => (Math.abs(step - from) < Math.abs(step - best) ? from : best),
      0
    );
    if (!moved) return;
    resumable = [];
    element.dispatchEvent(new CustomEvent(IOS_SCROLL_WRITE_DROPPED_EVENT, { detail: -moved }));
  };

  element.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  element.addEventListener('scroll', onScroll, { capture: true, passive: true });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: read,
    set: (top: number) => track(() => native.set?.call(element, top)),
  });
  for (const name of ['scroll', 'scrollTo', 'scrollBy'] as const) {
    const scroll = element[name] as ((...args: unknown[]) => void) | undefined;
    if (scroll) element[name] = (...args: unknown[]) => track(() => scroll.apply(element, args));
  }
};
