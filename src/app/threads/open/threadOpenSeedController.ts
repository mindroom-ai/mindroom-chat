import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  type CacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../event-store/cache/eventRepository';
import type { ThreadRenderPort } from './threadSessionTypes';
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
  setSupplementalThreadEvents: ThreadRenderPort['append'];
  cacheLease: CacheStoreWriteLease;
  shouldScrollToLatestOnOpen: boolean;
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
  cacheLease,
  debugTraceId,
  room,
  roomTimelineSet,
  setSupplementalThreadEvents,
  shouldScrollToLatestOnOpen,
  threadId,
}: CreateThreadOpenSeedSessionOptions): ThreadOpenSeedSession => {
  const initialRoomThreadEvents = getLoadedRoomThreadEvents(room, threadId);
  const hasInitialRoomThreadVisibleEvents = initialRoomThreadEvents.length > 0;
  const initialThreadMemorySeedEvents = shouldScrollToLatestOnOpen
    ? getThreadOpenSeedSnapshot(room, threadId)
    : [];
  const initialThreadModelSeedEvents = shouldScrollToLatestOnOpen
    ? getLoadedThreadModelSeedEvents(room, threadId, [])
    : [];
  const initialRoomThreadSeedEvents = hasInitialRoomThreadVisibleEvents
    ? getLoadedRoomThreadSeedEvents(room, initialRoomThreadEvents)
    : [];

  const buildUntargetedThreadSeedEvents = (memorySeedEvents: MatrixEvent[]) =>
    mergeThreadBackfillEvents(
      memorySeedEvents,
      mergeThreadBackfillEvents(initialThreadModelSeedEvents, initialRoomThreadSeedEvents)
    );

  const liveSeedEvents = buildUntargetedThreadSeedEvents([]);
  const initialUntargetedThreadSeedEvents = shouldScrollToLatestOnOpen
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
    if (!shouldScrollToLatestOnOpen || untargetedThreadSeedApplied) return;

    if (!isCacheStoreWriteLeaseCurrent(cacheLease)) {
      if (liveSeedEvents.length) setSupplementalThreadEvents(threadId, liveSeedEvents);
      untargetedThreadSeedApplied = true;
      return;
    }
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
    const live = new Set(liveSeedEvents);
    if (nextUntargetedThreadSeedEvents.every((event) => live.has(event))) {
      setSupplementalThreadEvents(threadId, nextUntargetedThreadSeedEvents);
    } else {
      setSupplementalThreadEvents(
        threadId,
        nextUntargetedThreadSeedEvents,
        cacheLease,
        liveSeedEvents
      );
    }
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
      untargetedThreadSeedApplied
        ? []
        : isCacheStoreWriteLeaseCurrent(cacheLease)
          ? initialUntargetedThreadSeedEvents
          : liveSeedEvents,
    hasGap: () => threadSeedHasGap(room, threadId, initialUntargetedThreadSeedEvents),
  };
};
