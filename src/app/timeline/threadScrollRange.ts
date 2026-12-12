import { type Range, type Virtualizer } from '@tanstack/react-virtual';

type TimelineVirtualizer = Virtualizer<HTMLDivElement, Element>;

/** Keep real content ready for a fast swipe, even across zero-height edits. */
const threadScrollBounds = (range: Range, virtualizer: TimelineVirtualizer) => {
  const height = virtualizer.scrollRect?.height ?? virtualizer.options.initialRect?.height ?? 0;
  // virtual-core computes these before invoking the range extractor.
  const measurements = virtualizer.measurementsCache;
  const firstVisible = measurements[range.startIndex];
  const lastVisible = measurements[range.endIndex];
  if (height <= 0 || !firstVisible || !lastVisible) {
    return {
      start: Math.max(0, range.startIndex - range.overscan),
      end: Math.min(range.count - 1, range.endIndex + range.overscan),
    };
  }

  // Binary-search pixel boundaries instead of walking potentially thousands
  // of invisible relation events.
  const buffer = height * 2;
  const first = virtualizer.getVirtualItemForOffset(firstVisible.start - buffer);
  const last = virtualizer.getVirtualItemForOffset(lastVisible.end + buffer);
  return {
    start: Math.min(range.startIndex, first?.index ?? 0),
    end: Math.max(range.endIndex, last?.index ?? range.count - 1),
  };
};

export const threadScrollRange = (
  range: Range,
  virtualizer: TimelineVirtualizer,
  pinLeadingItem = false
): number[] => {
  const { start, end } = threadScrollBounds(range, virtualizer);
  // Keep event indices contiguous: skipped relations still advance render context.
  const indexes = Array.from({ length: end - start + 1 }, (_, index) => start + index);
  return pinLeadingItem && indexes.length > 0 && start > 0 ? [0, ...indexes] : indexes;
};

/** The first event in the base window, excluding the control and any selection pins. */
export const firstThreadWindowEventIndex = (
  virtualizer: TimelineVirtualizer,
  leadingOffset: number
) => {
  const range = virtualizer.range;
  if (!range) return undefined;
  const { count, overscan, lanes } = virtualizer.options;
  const { start, end } = threadScrollBounds({ ...range, count, overscan, lanes }, virtualizer);
  return leadingOffset <= end ? Math.max(start, leadingOffset) - leadingOffset : undefined;
};
