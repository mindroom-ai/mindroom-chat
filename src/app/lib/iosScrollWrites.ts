import { isIOS } from './user-agent';

/** How long after a write a scroll event can still show that momentum went on from before it. */
const DROP_SHOWS_WITHIN_MS = 1_000;

const kept = new WeakSet<HTMLElement>();

/**
 * Sent to a scroller when iOS went on from the position before a write. `detail` is the number of
 * pixels the write had added. It is sent before anyone else sees the older position: from the read
 * of `scrollTop` that finds it, or before other listeners get the scroll event.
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
 * iOS 27 drops a write made during momentum, or just before a finger lands, and goes on from the
 * older position. The page cannot always know: the touch event may still be waiting, and the end of
 * a flick can send no scroll events for a while. Writing again could be dropped too, so that is
 * announced with `IOS_SCROLL_WRITE_DROPPED_EVENT`.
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
  // Where iOS may go on from until `watchedUntil`, relative to the newest write.
  let resumable: number[] = [];
  let watchedUntil = 0;
  const watch = (until: number): void => {
    resumable = [...unapplied].map(({ top }) => top - written);
    watchedUntil = until;
  };
  const restore = (): number => {
    if (replaced.has(readNative())) native.set?.call(element, written);
    return readNative();
  };
  const read = (): number => {
    const top = restore();
    const step = top - written;
    if (!resumable.length || Math.abs(step) < 1) return top;
    // The first movement after a write decides: it goes on from the write or from before it. A
    // finger moves the list little until then, so the nearest of these positions is the right one.
    const moved = resumable.reduce(
      (best, from) => (Math.abs(step - from) < Math.abs(step - best) ? from : best),
      0
    );
    const late = performance.now() > watchedUntil;
    resumable = [];
    unapplied.clear();
    // At the end, a list that became shorter moved it.
    const atEnd = top + element.clientHeight >= element.scrollHeight - 1;
    if (moved && !late && !atEnd)
      element.dispatchEvent(new CustomEvent(IOS_SCROLL_WRITE_DROPPED_EVENT, { detail: -moved }));
    return top;
  };
  const track = (run: () => void): void => {
    const before = restore();
    run();
    const after = readNative();
    if (after === before) return;
    written = after;
    if (!replaced.size) view.requestAnimationFrame(() => replaced.clear());
    replaced.add(before);
    replaced.delete(after);
    const write = { top: before };
    unapplied.add(write);
    view.requestAnimationFrame(() => view.requestAnimationFrame(() => unapplied.delete(write)));
    watch(performance.now() + DROP_SHOWS_WITHIN_MS);
  };

  // The reader can only undo a write that iOS had not applied when they started.
  for (const name of ['touchstart', 'wheel', 'keydown'])
    element.addEventListener(name, () => watch(Infinity), { capture: true, passive: true });
  element.addEventListener('scroll', read, { capture: true, passive: true });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: read,
    set: (top: number) => track(() => native.set?.call(element, top)),
  });
  for (const name of ['scroll', 'scrollTo', 'scrollBy'] as const) {
    const scroll = element[name] as ((...args: unknown[]) => void) | undefined;
    if (!scroll) continue;
    element[name] = (...args: unknown[]) => {
      track(() => scroll.apply(element, args));
      // Its animation moves the list from here.
      if ((args[0] as ScrollToOptions | undefined)?.behavior !== 'smooth') return;
      resumable = [];
      unapplied.clear();
    };
  }
};
