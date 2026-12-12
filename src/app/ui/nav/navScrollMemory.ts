import { type RefObject, useLayoutEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { getNavScrollMemory, saveNavScrollMemory } from './navScrollMemoryState';
import { revealCurrentNavLink } from './useRevealCurrentNavLink';

export { makeNavScrollMemoryKey } from './navScrollMemoryState';

type NavVirtualizerOptions<TScrollElement extends Element, TItemElement extends Element> = Omit<
  Parameters<typeof useVirtualizer<TScrollElement, TItemElement>>[0],
  'initialOffset' | 'initialMeasurementsCache'
>;

/**
 * A navigation list virtualizer that reopens where the reader left it.
 * A virtualizer scrolls its newly attached viewport to its initial offset,
 * and restored measurements keep rows it had measured from settling again.
 * The key must stay the same for the component's lifetime.
 */
export function useNavVirtualizer<TScrollElement extends Element, TItemElement extends Element>(
  memoryKey: string,
  options: NavVirtualizerOptions<TScrollElement, TItemElement>
) {
  const restoredRef = useRef(getNavScrollMemory(memoryKey));
  const virtualizer = useVirtualizer<TScrollElement, TItemElement>({
    ...options,
    initialOffset: restoredRef.current?.scrollOffset ?? 0,
    initialMeasurementsCache: restoredRef.current?.measurements,
  });

  useLayoutEffect(() => {
    // Sizes measured from here on are newer, so a list that empties and
    // refills must not be seeded from the snapshot again.
    restoredRef.current = undefined;
    // Content that now fits clamps the restore to 0 without a scroll event,
    // which would leave the virtualizer rendering rows for the old offset.
    const { scrollElement, scrollOffset } = virtualizer;
    if (scrollElement && Math.abs(scrollElement.scrollTop - (scrollOffset ?? 0)) > 1) {
      scrollElement.dispatchEvent(new Event('scroll'));
    }
  }, [virtualizer]);

  useLayoutEffect(
    () => () => {
      saveNavScrollMemory(memoryKey, {
        scrollOffset: virtualizer.scrollOffset ?? 0,
        measurements: virtualizer.takeSnapshot(),
      });
    },
    [memoryKey, virtualizer]
  );

  return virtualizer;
}

/** Navigation panes that show ordinary rows use the same account-scoped scroll memory. */
export function useNavScrollPosition(
  memoryKey: string | undefined,
  scrollRef: RefObject<HTMLElement | null>,
  revealKey?: string
) {
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!memoryKey || !scroll) return undefined;
    scroll.scrollTop = getNavScrollMemory(memoryKey)?.scrollOffset ?? 0;
    // Save on scroll as the pane may already be detached when it unmounts.
    const remember = () =>
      saveNavScrollMemory(memoryKey, {
        revealKey: getNavScrollMemory(memoryKey)?.revealKey,
        scrollOffset: scroll.scrollTop,
        measurements: [],
      });
    scroll.addEventListener('scroll', remember, { passive: true });
    return () => scroll.removeEventListener('scroll', remember);
  }, [memoryKey, scrollRef]);
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (
      !memoryKey ||
      !revealKey ||
      !scroll ||
      getNavScrollMemory(memoryKey)?.revealKey === revealKey
    )
      return;
    if (revealCurrentNavLink(scroll)) {
      saveNavScrollMemory(memoryKey, {
        revealKey,
        scrollOffset: scroll.scrollTop,
        measurements: [],
      });
    }
  }, [memoryKey, scrollRef, revealKey]);
}
