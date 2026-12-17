import type { MatrixEvent } from 'matrix-js-sdk';
import { getThreadSummaryInfo, isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { isRowlessTimelineEvent } from '../timeline/timelineRowTypes';

export type ThreadSummaryMarkerPlan = {
  /** The thread's first summary: it titled the thread rather than updating the title. */
  first: boolean;
  previousSummaryText?: string;
};

export type ThreadSummaryTimelinePlan = {
  hiddenEventIds: ReadonlySet<string>;
  markersByEventId: ReadonlyMap<string, ThreadSummaryMarkerPlan>;
};

/** What is known about thread history older than the events given. */
export type ThreadSummaryHistory = {
  sdkLoaded: boolean;
  canPaginateBack: boolean;
  hasMoreCachedBack: boolean;
};

export type ThreadSummaryPlanOptions = {
  history: ThreadSummaryHistory;
  /** Events the route or a jump opened stay visible even when they repeat the previous summary. */
  revealedEventIds?: ReadonlySet<string>;
  /** The content an event's row shows, after its latest edit. */
  getContent?: (event: MatrixEvent) => Record<string, unknown>;
  /** Visibility before title folding. Without a view-specific rule, redacted rows are hidden. */
  isHidden?: (event: MatrixEvent) => boolean;
  isFoldBreak?: (eventId: string) => boolean;
};

// MindRoom posts a summary after the first reply and then every ten messages,
// and it is meant to stay the same while the thread's topic does. In a thread,
// a summary that repeats the previous one is hidden; the others become markers.
// Markers with no other row between them (a provisional title while the reply
// streams, then the title after it) show as one: the last of the run, which
// keeps the first marker's place in the thread (`first`, the text it replaces).
export const planThreadSummaryTimeline = (
  events: readonly MatrixEvent[],
  {
    history,
    revealedEventIds,
    getContent = (event) => event.getContent(),
    isHidden = (event) => event.isRedacted(),
    isFoldBreak,
  }: ThreadSummaryPlanOptions
): ThreadSummaryTimelinePlan => {
  // Only then is the earliest summary given also the thread's first.
  const historyStartLoaded =
    history.sdkLoaded && !history.canPaginateBack && !history.hasMoreCachedBack;
  const hiddenEventIds = new Set<string>();
  const markersByEventId = new Map<string, ThreadSummaryMarkerPlan>();
  let previousSummaryText: string | undefined;
  // The last marker planned, while no other row has followed it, with the plan
  // its run started from (`first`, the title before the run).
  let lastMarker: { eventId: string; run: ThreadSummaryMarkerPlan } | undefined;

  events.forEach((event) => {
    const eventId = event.getId();
    if (!eventId) return;
    if (isFoldBreak?.(eventId)) {
      lastMarker = undefined;
      return;
    }
    if (isRowlessTimelineEvent(event) || isHidden(event)) return;
    // Parse as the timeline row does, so only rows that would show a marker are planned.
    const summaryText = isThreadSummaryEvent(event)
      ? getThreadSummaryInfo(getContent(event))?.summaryText
      : undefined;
    if (!summaryText) {
      lastMarker = undefined;
      return;
    }

    const repeated = summaryText === previousSummaryText;
    if (repeated && !revealedEventIds?.has(eventId)) {
      hiddenEventIds.add(eventId);
      return;
    }
    let run: ThreadSummaryMarkerPlan = {
      first: previousSummaryText === undefined && historyStartLoaded,
      ...(previousSummaryText !== undefined && !repeated ? { previousSummaryText } : {}),
    };
    if (lastMarker && !repeated && !revealedEventIds?.has(lastMarker.eventId)) {
      hiddenEventIds.add(lastMarker.eventId);
      markersByEventId.delete(lastMarker.eventId);
      run = lastMarker.run;
    }
    // A run that comes back to the title before it replaces nothing.
    markersByEventId.set(
      eventId,
      run.previousSummaryText === summaryText ? { first: run.first } : run
    );
    lastMarker = { eventId, run };
    previousSummaryText = summaryText;
  });

  return { hiddenEventIds, markersByEventId };
};
