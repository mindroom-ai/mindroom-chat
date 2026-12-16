import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import { logTimelineDebug } from '../../diagnostics/timelineDebug';
import { reactionOrEditEvent } from '../../matrix/room';
import {
  getLoadedRoomThreadEvents,
  getLoadedRoomThreadSeedEvents,
  getLoadedThreadModelSeedEvents,
} from './threadBootstrap';
import { mergeThreadBackfillEvents } from '../../event-store/cache/threadCacheSnapshot';
import { getThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import { threadSeedHasGap } from './threadOpenFirstPaint';

type CreateThreadOpenSeedSessionOptions = {
  debugTraceId: string | undefined;
  room: Room;
  roomTimelineSet: EventTimelineSet;
  setSupplementalThreadEvents: (threadId: string, events: MatrixEvent[]) => void;
  loadLatestHistory: boolean;
  threadId: string;
};

export type ThreadOpenSeedSession = {
  applyInitialRoomThreadSeed: () => void;
  applyUntargetedThreadSeed: (options: { reread: boolean }) => void;
  getPendingInitialEvents: () => MatrixEvent[];
  /** Whether the rows the open has now leave out replies the thread is known to have. */
  hasGap: () => boolean;
};

export const createThreadOpenSeedSession = ({
  debugTraceId,
  room,
  roomTimelineSet,
  setSupplementalThreadEvents,
  loadLatestHistory,
  threadId,
}: CreateThreadOpenSeedSessionOptions): ThreadOpenSeedSession => {
  const initialRoomThreadEvents = getLoadedRoomThreadEvents(room, threadId);
  const hasInitialRoomThreadVisibleEvents = initialRoomThreadEvents.length > 0;
  const initialThreadMemorySeedEvents = loadLatestHistory
    ? getThreadOpenSeedSnapshot(room, threadId)
    : [];
  const initialThreadModelSeedEvents = loadLatestHistory
    ? getLoadedThreadModelSeedEvents(room, threadId, initialThreadMemorySeedEvents)
    : [];
  const initialRoomThreadSeedEvents = hasInitialRoomThreadVisibleEvents
    ? getLoadedRoomThreadSeedEvents(room, initialRoomThreadEvents)
    : [];

  const buildUntargetedThreadSeedEvents = (memorySeedEvents: MatrixEvent[]) =>
    mergeThreadBackfillEvents(
      memorySeedEvents,
      mergeThreadBackfillEvents(initialThreadModelSeedEvents, initialRoomThreadSeedEvents)
    );

  const initialUntargetedThreadSeedEvents = loadLatestHistory
    ? buildUntargetedThreadSeedEvents(initialThreadMemorySeedEvents)
    : [];

  logTimelineDebug(debugTraceId, 'thread-open-seed-scan', {
    localThreadMemorySeedCount: initialThreadMemorySeedEvents.length,
    localThreadModelSeedCount: initialThreadModelSeedEvents.length,
    mergedSeedVisibleCount: initialUntargetedThreadSeedEvents.filter(
      (mEvent) => !reactionOrEditEvent(mEvent) && !mEvent.isRedaction()
    ).length,
    mergedSeedCount: initialUntargetedThreadSeedEvents.length,
    seedRelationCount: Math.max(
      0,
      initialRoomThreadSeedEvents.length - initialRoomThreadEvents.length
    ),
    seedVisibleCount: initialRoomThreadEvents.length,
    threadId,
  });

  let untargetedThreadSeedApplied = false;

  const hydrateInitialRoomThreadSeedEvents = () => {
    if (!hasInitialRoomThreadVisibleEvents) return;
    hydrateCachedEvents({
      room,
      events: initialRoomThreadSeedEvents,
      timelineSets: [roomTimelineSet],
    });
  };

  const applyUntargetedThreadSeed = ({ reread }: { reread: boolean }): void => {
    if (!loadLatestHistory || untargetedThreadSeedApplied) return;

    const available = reread
      ? getThreadOpenSeedSnapshot(room, threadId)
      : initialThreadMemorySeedEvents;
    hydrateInitialRoomThreadSeedEvents();
    const prewarmedEvents =
      available.length > initialThreadMemorySeedEvents.length
        ? buildUntargetedThreadSeedEvents(available)
        : undefined;
    const fromPrewarm = prewarmedEvents !== undefined && prewarmedEvents.length > 0;
    const nextUntargetedThreadSeedEvents = fromPrewarm
      ? prewarmedEvents
      : initialUntargetedThreadSeedEvents;
    if (nextUntargetedThreadSeedEvents.length === 0) return;

    untargetedThreadSeedApplied = true;
    setSupplementalThreadEvents(threadId, nextUntargetedThreadSeedEvents);
    logTimelineDebug(debugTraceId, 'thread-open-live-seed-applied', {
      memorySeedCount: fromPrewarm ? available.length : initialThreadMemorySeedEvents.length,
      modelSeedVisibleCount: initialThreadModelSeedEvents.length,
      roomSeedVisibleCount: initialRoomThreadEvents.length,
      seedCount: nextUntargetedThreadSeedEvents.length,
      source: fromPrewarm ? 'room-prewarm' : 'initial',
      threadId,
    });
  };

  const applyInitialRoomThreadSeed = (): void => {
    if (!hasInitialRoomThreadVisibleEvents) return;

    hydrateInitialRoomThreadSeedEvents();
    setSupplementalThreadEvents(threadId, initialRoomThreadEvents);
    logTimelineDebug(debugTraceId, 'thread-open-seed-applied', {
      seedRelationCount: Math.max(
        0,
        initialRoomThreadSeedEvents.length - initialRoomThreadEvents.length
      ),
      seedVisibleCount: initialRoomThreadEvents.length,
      threadId,
    });
  };

  return {
    applyInitialRoomThreadSeed,
    applyUntargetedThreadSeed,
    getPendingInitialEvents: () =>
      untargetedThreadSeedApplied ? [] : initialUntargetedThreadSeedEvents,
    hasGap: () => threadSeedHasGap(room, threadId, initialUntargetedThreadSeedEvents),
  };
};
