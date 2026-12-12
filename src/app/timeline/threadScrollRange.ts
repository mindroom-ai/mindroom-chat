import { type Range, type Virtualizer } from '@tanstack/react-virtual';

type TimelineVirtualizer = Virtualizer<HTMLDivElement, Element>;
type ScrollDirection = NonNullable<TimelineVirtualizer['scrollDirection']>;

const projectionGrowth = (height: number, projectionPx: number) => {
  const base = 2 * height;
  return Math.min(height + 2 * base, Math.max(0, Math.abs(projectionPx) - base));
};

/** Keep real content ready for a fast swipe, even across zero-height edits. */
const threadScrollBounds = (range: Range, virtualizer: TimelineVirtualizer, projectionPx = 0) => {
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
  const growth = projectionGrowth(height, projectionPx);
  const trailing = buffer - Math.min(height, growth);
  const before = projectionPx < 0 ? buffer + growth : trailing;
  const after = projectionPx > 0 ? buffer + growth : trailing;
  const first = virtualizer.getVirtualItemForOffset(firstVisible.start - before);
  const last = virtualizer.getVirtualItemForOffset(lastVisible.end + after);
  return {
    start: Math.min(range.startIndex, first?.index ?? 0),
    end: Math.max(range.endIndex, last?.index ?? range.count - 1),
  };
};

export const threadScrollRange = (
  range: Range,
  virtualizer: TimelineVirtualizer,
  pinLeadingItem = false,
  projectionPx = 0
): number[] => {
  const { start, end } = threadScrollBounds(range, virtualizer, projectionPx);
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

type MotionSample = { offset: number; timeMs: number; direction: ScrollDirection };

const projectMotion = (
  sample: MotionSample,
  previous: MotionSample | undefined,
  previousSpeed: number,
  commitMs: number
) => {
  const dt = sample.timeMs - (previous?.timeMs ?? sample.timeMs);
  if (!previous || sample.direction !== previous.direction || dt <= 0) {
    return { speed: 0, distance: 0 };
  }
  const displacement = sample.offset - previous.offset;
  const sign = sample.direction === 'forward' ? 1 : -1;
  const speed = (sign * displacement) / dt;
  if (speed <= 0) return { speed: 0, distance: 0 };
  // Cover one delivery interval plus the last commit, but don't extrapolate a stall.
  const horizon = dt + Math.min(dt, commitMs);
  // Native smooth scroll can accelerate sharply. Don't price in deceleration: the
  // next delivery may still land at the current speed.
  const acceleration = previousSpeed > 0 ? Math.max(0, speed - previousSpeed) / dt : 0;
  return { speed, distance: sign * (speed * horizon + (acceleration * horizon ** 2) / 2) };
};

/** Samples are accepted raw movement, unaffected by held layout corrections. */
export const createThreadScrollProjector = () => {
  let previous: MotionSample | undefined;
  let previousSpeed = 0;
  let commitMs = 0;
  let awaitingCommitAt: number | undefined;
  let distance = 0;
  let bucket = 0;
  const reset = () => {
    const changed = bucket !== 0;
    previous = undefined;
    previousSpeed = 0;
    commitMs = 0;
    awaitingCommitAt = undefined;
    distance = 0;
    bucket = 0;
    return changed;
  };
  return {
    reset,
    distance: () => distance,
    sample(offset: number, timeMs: number, direction: ScrollDirection | null, height: number) {
      if (!direction || height <= 0) return reset();
      const sample = { offset, timeMs, direction };
      const next = projectMotion(sample, previous, previousSpeed, commitMs);
      previous = sample;
      previousSpeed = next.speed;
      awaitingCommitAt = timeMs;
      distance = next.distance;
      // Visible index changes use the exact projection. Same-index scrolls need a new
      // extraction only when the added buffer crosses a screen (or returns to base).
      const nextBucket =
        Math.sign(distance) * Math.ceil(projectionGrowth(height, distance) / height);
      const changed = bucket !== nextBucket;
      bucket = nextBucket;
      return changed;
    },
    committed(timeMs: number) {
      if (awaitingCommitAt === undefined) return;
      commitMs = Math.max(0, timeMs - awaitingCommitAt);
      awaitingCommitAt = undefined;
    },
  };
};
