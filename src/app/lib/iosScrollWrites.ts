import { isIOS } from './user-agent';

const kept = new WeakSet<HTMLElement>();

/**
 * Makes the newest scroll write to `element` win on iOS.
 *
 * iOS WebKit scrolls in another process, which reports every position it applied back to the page.
 * When the page writes A, a frame is sent, and the page writes B, the report of A arrives after B
 * and puts `scrollTop` back to A. Nothing tells the page: it looks as if the reader scrolled from B
 * to A, so a timeline whose rows grow while it opens leaves its newest message, once per lost write.
 *
 * The report always arrives before the next frame's scroll events. So until the next animation
 * frame, a `scrollTop` that equals a position this page has just replaced is that report, and
 * reading it writes the newest position again. Any other position is the reader's or the browser's
 * and stays. No-op on other platforms and for an element that already has it.
 */
export const keepIOSScrollWrites = (element: HTMLElement): void => {
  if (kept.has(element) || !isIOS()) return;
  const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  const view = element.ownerDocument.defaultView;
  if (!native?.get || !native.set || !view) return;
  kept.add(element);

  const readNative = (): number => native.get?.call(element);
  const replaced = new Set<number>();
  let written = 0;
  const read = (): number => {
    if (replaced.has(readNative())) native.set?.call(element, written);
    return readNative();
  };
  const write = (run: () => void): void => {
    const before = read();
    run();
    written = readNative();
    if (written !== before) {
      if (!replaced.size) view.requestAnimationFrame(() => replaced.clear());
      replaced.add(before);
    }
    replaced.delete(written);
  };

  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: read,
    set: (top: number) => write(() => native.set?.call(element, top)),
  });
  for (const name of ['scroll', 'scrollTo', 'scrollBy'] as const) {
    const scroll = element[name] as ((...args: unknown[]) => void) | undefined;
    if (scroll) element[name] = (...args: unknown[]) => write(() => scroll.apply(element, args));
  }
};
