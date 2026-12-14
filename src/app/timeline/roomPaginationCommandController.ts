import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { Direction, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { prependCachedRoomTimeline } from '../event-store/sdk/roomTimelineSdk';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import { getRenderableEvents } from '../event-store/timeline/roomTimelineEvents';
import { takePageThreadEvents } from '../event-store/timeline/classicHistoryReplies';
import {
  keepCachedHistoryReplies,
  keepCachedRepliesAboveServerPage,
} from '../event-store/cache/cachedHistoryReplies';
import {
  recalibrateTimelinePagination,
  timelineToEventsCount,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import {
  createPreferLiveEventMapper,
  getEarliestLoadedRoomEvent,
  getRoomCursorAnchor,
  loadRoomCachedPaginationSnapshot,
} from '../event-store/cache/eventRepository';
import { ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE } from '../event-store/cache/preloadSettings';
import { compareCachedPaginationAnchors } from '../event-store/cache/eventCacheTokenUtils';
import type { PersistRoomEventCache } from '../event-store/engine/enginePersistFacade';

type RoomTimelineState = Timeline;

export const useRoomPaginationCommandController = ({
  alive,
  handleTimelinePagination,
  mx,
  beginRoomCacheWrite,
  recalibrateFilterOptsRef,
  room,
  roomIdRef,
  roomPaginatingBackRef,
  prefetchDepthRef,
  sessionId,
  setRoomHasMoreCachedBack,
  setTimeline,
  threadId,
  threadIdRef,
  timeline,
}: {
  alive: () => boolean;
  handleTimelinePagination: (backwards: boolean) => Promise<void>;
  mx: MatrixClient;
  beginRoomCacheWrite: () => PersistRoomEventCache;
  recalibrateFilterOptsRef: RefObject<RecalibrateFilterOpts | undefined>;
  room: Room;
  roomIdRef: MutableRefObject<string>;
  roomPaginatingBackRef: MutableRefObject<boolean>;
  prefetchDepthRef: MutableRefObject<number>;
  sessionId: string;
  setRoomHasMoreCachedBack: Dispatch<SetStateAction<boolean>>;
  setTimeline: Dispatch<SetStateAction<RoomTimelineState>>;
  threadId?: string;
  threadIdRef?: MutableRefObject<string | undefined>;
  timeline: RoomTimelineState;
}) => {
  const backPaginationPromiseRef = useRef<Promise<void>>(undefined);
  const linkedTimelinesRef = useLatestRef(timeline.linkedTimelines);
  const runBackwardPagination = useCallback(async () => {
    const persistRoomEventCache = beginRoomCacheWrite();
    roomPaginatingBackRef.current = true;
    try {
      const currentLinkedTimelines = linkedTimelinesRef.current;
      const firstTimeline = currentLinkedTimelines[0];
      if (!firstTimeline) return;
      const timelineSet = room.getUnfilteredTimelineSet();
      const stillRegistered = () => timelineSet.getTimelines().includes(firstTimeline);
      const liveAtStart = timelineSet.getLiveTimeline();
      const followsLive = currentLinkedTimelines.includes(liveAtStart);
      const matchesPageChain = (chain: Timeline['linkedTimelines']) =>
        chain === currentLinkedTimelines ||
        (chain.length === currentLinkedTimelines.length &&
          chain.every((tl, index) => tl === currentLinkedTimelines[index]));
      const stillViewingChain = () =>
        alive() &&
        roomIdRef.current === room.roomId &&
        !threadIdRef?.current &&
        matchesPageChain(linkedTimelinesRef.current) &&
        stillRegistered();

      // A forward page can link history behind the displayed edge after a jump to live.
      // Let the pager adopt the already-loaded rows without reading or updating the cache.
      if (
        firstTimeline.getNeighbouringTimeline(Direction.Backward) &&
        !firstTimeline.getPaginationToken(Direction.Backward)
      ) {
        if (stillViewingChain()) await handleTimelinePagination(true);
        return;
      }

      const rFilterOpts = recalibrateFilterOptsRef.current;
      const earliestLoadedEvent = getEarliestLoadedRoomEvent(room, currentLinkedTimelines);
      const earliestAnchor = getRoomCursorAnchor(earliestLoadedEvent?.event);
      const mapper = mx.getEventMapper();
      const cachePageLimit = Math.min(
        prefetchDepthRef.current,
        ROOM_TIMELINE_INTERACTIVE_BATCH_SIZE
      );
      const cachedPaginationSnapshot = await loadRoomCachedPaginationSnapshot({
        sessionId,
        roomId: room.roomId,
        earliestLoadedEvent,
        limit: cachePageLimit,
        mapEvent: createPreferLiveEventMapper(room, mapper),
      });

      if (!stillViewingChain()) return;
      if (followsLive && timelineSet.getLiveTimeline() !== liveAtStart) return;
      // A limited sync can relink a registered timeline before React shows the new chain.
      // The page's cursor and room-start proof apply only to the chain and anchor it read.
      const sdkChain = getLinkedTimelines(firstTimeline);
      if (!matchesPageChain(sdkChain)) return;
      const currentEarliest = getEarliestLoadedRoomEvent(room, sdkChain);
      if (
        compareCachedPaginationAnchors(
          earliestAnchor,
          getRoomCursorAnchor(currentEarliest?.event)
        ) !== 0
      ) {
        return;
      }

      if (cachedPaginationSnapshot.status === 'start-known') {
        if (firstTimeline.getPaginationToken(Direction.Backward) !== null) {
          firstTimeline.setPaginationToken(null, Direction.Backward);
          setTimeline((currentTimeline) =>
            matchesPageChain(currentTimeline.linkedTimelines)
              ? { ...currentTimeline }
              : currentTimeline
          );
        }
        setRoomHasMoreCachedBack(false);
        return;
      }

      // The room scope can hold events the room's timeline refuses, such as an edit of a thread
      // reply saved while the reply was unknown. A page of only those would add no row and keep
      // the earliest event, so every later page would read it again: the server pages instead.
      // So does a page of events the room holds already: cached pages run in (sent time, event
      // ID) order, so events sent in the earliest loaded event's millisecond can come back.
      const cachedEvents = cachedPaginationSnapshot.events;
      if (
        cachedPaginationSnapshot.status === 'cache-hit' &&
        cachedEvents.some((mEvent) => {
          const id = mEvent.getId() ?? '';
          return (
            !timelineSet.findEventById(id) &&
            room.eventShouldLiveIn(mEvent, cachedEvents).shouldLiveInRoom
          );
        })
      ) {
        // Count just before the prepend so a live tail append during the read does not shift
        // the window as if it were older history.
        const timelinesEventsCount = currentLinkedTimelines.map(timelineToEventsCount);
        const timelinesRenderableCounts = rFilterOpts
          ? currentLinkedTimelines.map(
              (tl) =>
                getRenderableEvents(
                  [tl],
                  rFilterOpts.room,
                  rFilterOpts.threadId,
                  rFilterOpts.ignoredUsersSet,
                  rFilterOpts.showHiddenEvents,
                  rFilterOpts.hideMembershipEvents,
                  rFilterOpts.hideNickAvatarEvents,
                  rFilterOpts.showThreadRepliesInRoom
                ).length
            )
          : undefined;
        await prependCachedRoomTimeline({
          mx,
          room,
          events: cachedEvents,
          firstTimeline,
          beforeToken: cachedPaginationSnapshot.beforeToken,
          showThreadRepliesInRoom: rFilterOpts?.showThreadRepliesInRoom ?? false,
        });
        // The prepend already happened. A permalink can still show this chain after a reset.
        if (!stillViewingChain()) return;
        // The Classic view also shows the page's thread replies, which the cache keeps apart.
        const oldestCached = getRoomCursorAnchor(cachedPaginationSnapshot.cachedPage?.events[0]);
        if (rFilterOpts?.showThreadRepliesInRoom && oldestCached) {
          await keepCachedHistoryReplies({
            mx,
            sessionId,
            room,
            timeline: firstTimeline,
            from: oldestCached,
            before: earliestAnchor,
          });
        }

        if (stillViewingChain()) {
          recalibrateTimelinePagination(
            setTimeline,
            currentLinkedTimelines,
            timelinesEventsCount,
            true,
            recalibrateFilterOptsRef.current ?? undefined,
            timelinesRenderableCounts
          );
          setRoomHasMoreCachedBack(cachedPaginationSnapshot.hasMoreCachedBack);
        }
        return;
      }

      setRoomHasMoreCachedBack(false);
      const preFetchEarliestId = currentEarliest?.getId();
      await handleTimelinePagination(true);
      if (!alive() || roomIdRef.current !== room.roomId || threadIdRef?.current) return;
      if (!stillRegistered()) return;

      // ISSUE-207 P3.3 (explicit-persist-point, option b): backward
      // pagination delivers events with `toStartOfTimeline=true`,
      // which the engine's live write-through deliberately skips.
      // Batch-persist the newly-fetched slice here per pagination
      // completion (not per event) so paginated history survives
      // the deletion of the P1.1 sweep.
      const backfilledTimeline =
        firstTimeline.getNeighbouringTimeline(Direction.Backward) ?? firstTimeline;
      const backfilledEvents = backfilledTimeline.getEvents();
      // Newly fetched events are OLDER than the pre-fetch earliest: the
      // SDK either prepends them into the same timeline (walk from the
      // oldest end and stop when the pre-fetch earliest is reached) or
      // places them in a separate backward neighbour timeline (the
      // pre-fetch earliest is absent and the whole slice is new).
      const eventsToPersist: MatrixEvent[] = [];
      for (const mEvent of backfilledEvents) {
        if (mEvent.getId() === preFetchEarliestId) break;
        eventsToPersist.push(mEvent);
      }
      // The Classic view's page also brought thread replies, which no timeline holds.
      eventsToPersist.push(...takePageThreadEvents(firstTimeline));
      if (eventsToPersist.length > 0) {
        // The batch contains the new overall-earliest cached event, so the
        // timeline's backward token is its continuity proof — the deleted
        // P1.1 sweep used to write exactly this pairing; without it a
        // reload cannot trust cached back-pagination past this point.
        // A server-confirmed start is null; a live barrier leaves no proof to save.
        const backwardToken = backfilledTimeline.getBackwardPaginationTokenForCache();
        persistRoomEventCache(eventsToPersist, backwardToken);
      }
      // The Classic view also shows the thread replies the cache holds just above this page.
      if (rFilterOpts?.showThreadRepliesInRoom && earliestAnchor) {
        await keepCachedRepliesAboveServerPage({
          mx,
          sessionId,
          room,
          edge: firstTimeline,
          before: earliestAnchor,
          setTimeline,
          isCurrent: () => alive() && roomIdRef.current === room.roomId && !threadIdRef?.current,
        });
      }
    } finally {
      roomPaginatingBackRef.current = false;
    }
  }, [
    alive,
    handleTimelinePagination,
    mx,
    beginRoomCacheWrite,
    recalibrateFilterOptsRef,
    room,
    roomIdRef,
    roomPaginatingBackRef,
    prefetchDepthRef,
    sessionId,
    setRoomHasMoreCachedBack,
    setTimeline,
    threadIdRef,
    linkedTimelinesRef,
  ]);

  return useCallback(
    (backwards: boolean): Promise<void> => {
      if (threadId) return Promise.resolve();
      if (!backwards) {
        return handleTimelinePagination(false);
      }

      const activePagination = backPaginationPromiseRef.current;
      if (activePagination) return activePagination;

      const work = runBackwardPagination();
      const trackedPagination = work.finally(() => {
        if (backPaginationPromiseRef.current === trackedPagination) {
          backPaginationPromiseRef.current = undefined;
        }
      });
      backPaginationPromiseRef.current = trackedPagination;
      return trackedPagination;
    },
    [handleTimelinePagination, runBackwardPagination, threadId]
  );
};
