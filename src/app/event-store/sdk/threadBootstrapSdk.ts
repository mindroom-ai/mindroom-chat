import {
  Direction,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';

/** An unopened thread has not loaded its first page, so its empty backward token proves nothing. */
export const hasLoadedFirstThreadPage = (
  thread: Partial<Pick<Thread, 'initialEventsFetched'>>
): boolean => thread.initialEventsFetched === true;

/** Null is terminal only after an initialized first page or a successful request on this window. */
export const readSdkBackwardToken = (
  thread: Thread,
  first: EventTimeline | undefined,
  paginated: boolean
): string | null | undefined => {
  const token = first?.getBackwardPaginationTokenForCache();
  return token === null && !paginated && !hasLoadedFirstThreadPage(thread) ? undefined : token;
};

/** Confirm an accepted terminal cursor only while the SDK still proves it. */
export const confirmBackwardStart = (start: EventTimeline) =>
  start.getBackwardPaginationTokenForCache() === null ? start : undefined;

/** Caller supplies an identified root and retains the subsequent server bootstrap. */
export function createInitializedThreadForRoot(room: Room, root: MatrixEvent): Thread {
  const thread = room.createThread(root.getId()!, root, [], false);
  // Constructor-started metadata must not reset replies arriving before that request completes.
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  return thread;
}

/** Keep the constructor's root processing when initialize would otherwise fetch this root again. */
export const useFetchedThreadRootForInitialization = (thread: Thread): void => {
  (thread as unknown as { initializationDeferred: boolean }).initializationDeferred = false;
};

/** One bounded fallback page; mapping and cancellation belong to the caller. */
export function fetchThreadBootstrapRelations(
  mx: MatrixClient,
  roomId: string,
  threadId: string
): ReturnType<MatrixClient['fetchRelations']> {
  return mx.fetchRelations(roomId, threadId, 'm.thread', null, {
    dir: Direction.Backward,
    limit: 50,
  });
}

/** Preserve SDK metadata, then join known historical events through native pagination. */
export function appendThreadBootstrapRelations({
  thread,
  events,
  nextBatch,
}: {
  thread: Thread;
  events: MatrixEvent[];
  nextBatch: string | undefined;
}): void {
  // The SDK selects the new live segment synchronously and observes conversion failures.
  // Relations already supply their own cursor; conversion must not block fetched replies.
  void thread.flushPendingTimelineReset();
  events.forEach((event) => thread.setEventMetadata(event));
  const timelineSet = thread.getUnfilteredTimelineSet();
  // Thread.addEvents skips IDs already indexed in another segment. The pagination
  // API joins those segments and preserves their existing cursor on overlap.
  timelineSet.addEventsToTimeline(
    events.slice().reverse(),
    true,
    false,
    timelineSet.getLiveTimeline(),
    nextBatch ?? null
  );
}
