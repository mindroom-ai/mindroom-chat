import { requestBottomPin, type ScrollToBottomState } from './bottomFollowOwner';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { NavigateRoomThreadOptions } from '../navigation/threadNavigation';
import { UNSAFE_LocationContext } from 'react-router-dom';
import {
  RelationType,
  EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import to from 'await-to-js';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import type { ScrollToElement, ScrollToItem } from './useVirtualPaginator';
import type { RoomViewMode } from '../navigation/roomViewMode';
import type {
  ThreadFilterState,
  ThreadSortFreezeState,
} from '../event-store/threads/roomThreadOverviewModel';
import {
  getRenderableEventEntries,
  isRenderableEvent,
} from '../event-store/timeline/roomTimelineEvents';
import {
  getEmptyTimeline,
  getInitialTimeline,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import {
  getEventElementById,
  getTimelineTargetAnchor,
  getUnreadTargetAnchor,
} from '../event-store/timeline/timelineScrollUtils';
import { captureCacheStoreWriteLease } from '../event-store/cache/eventRepository';
import {
  isEventContextTransportError,
  useEventTimelineLoader,
  type RoomEventLoadContext,
} from './timelinePaginationController';
import {
  fetchRoomEventThreadTarget,
  isRoomEventThreadRedirectActive,
  resolveRoomEventThreadRedirect,
} from '../routes/roomDeepLink';
import { getRoomEventFocusTarget } from '../threads/threadRoomFocus';
import {
  buildVisibleThreadReplyCountMap,
  eventBelongsToThread,
} from '../event-store/threads/threadUtils';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';
import type { ThreadScheduledStatus } from '../event-store/threads/threadScheduledStatus';
import type { ThreadResolutionState } from '../threads/tags/useRoomThreadTags';
import { DIRECT_ROOM_TIMELINE_FILTER_STATE } from '../event-store/timeline/roomTimelineViewState';
import { countsRoomRows } from './roomTimelineClassicRows';
import { InRoomEventRouteContext } from './inRoomEventRoute';
import { openCachedRoomPermalink } from './roomCachedPermalink';

export type OpenRoomEventOptions = {
  behavior?: ScrollBehavior;
  stopInView?: boolean;
  updateFocus?: boolean;
};

export type OpenRoomEventHandler = (
  eventId: string,
  highlight?: boolean,
  onScroll?: (scrolled: boolean) => void,
  options?: OpenRoomEventOptions
) => Promise<void>;

/**
 * Opens the event a room's address names. `returned`: the entry is a return to the room
 * (`RETURN_TO_ROOM_STATE`), which stays the room: its event would open the thread that was left.
 * Returns true when the route settles in the room, not a thread.
 */
export type OpenRoomEventRoute = (
  eventId: string,
  isCurrentRoute: () => boolean,
  returned: boolean
) => Promise<boolean>;
type OpenRoomEventArgs = [...Parameters<OpenRoomEventHandler>, context?: RoomEventLoadContext];

export type ApplyLoadedEventTimeline = (
  eventId: string,
  linkedTimelines: EventTimeline[],
  absoluteIndex: number,
  options: { highlight: boolean; scrollTo: boolean; unread?: boolean; cachedPermalink?: boolean }
) => void;

const EMPTY_LIST: never[] = [];
const EMPTY_MAP = new Map<never, never>();
const EMPTY_REF: RefObject<undefined> = { current: undefined };

export const useRoomEventOpenController = (opts: {
  alive: () => boolean;
  cancelThreadBottomSettle?: () => void;
  effectiveViewMode: RoomViewMode;
  eventId?: string;
  focusEventInRoom?: boolean;
  hasMindroomAgents?: boolean;
  hasPendingThreadOrigin?: (eventId: string) => boolean;
  clearPendingThreadOrigin?: (eventId: string) => void;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
  ignoredUsersSet: Set<string>;
  mx: MatrixClient;
  navigateRoomThread: (
    roomId: string,
    threadId: string,
    eventId?: string,
    opts?: NavigateRoomThreadOptions
  ) => void;
  overviewThreadRootIds?: string[];
  threadTargets?: ThreadTargetCommands;
  readUptoEventIdRef?: RefObject<string | undefined>;
  recalibrateFilterOptsRef?: RefObject<RecalibrateFilterOpts | undefined>;
  room: Room;
  roomOverviewOrderActive?: boolean;
  roomThreadListThreads?: Thread[];
  prefetchDepth?: number;
  prefetchDepthRef?: MutableRefObject<number>;
  scheduledStatusMap?: Map<string, ThreadScheduledStatus>;
  scrollRef: RefObject<HTMLElement | null>;
  scrollThreadEventIntoView?: (eventId: string) => boolean;
  scrollToBottomRef: MutableRefObject<ScrollToBottomState>;
  scrollToElement: ScrollToElement;
  scrollToItem?: ScrollToItem;
  searchQuery?: string;
  sessionId?: string;
  setFocusItem: Dispatch<SetStateAction<RoomTimelineFocusItem | undefined>>;
  notifyThreadEventsChanged?: () => void;
  setTimeline: Dispatch<SetStateAction<Timeline>>;
  showHiddenEvents: boolean;
  threadEventIndexMapRef?: MutableRefObject<Map<string, number>>;
  threadFilteredEvents?: MatrixEvent[];
  /** Live ref to the current room rows, when provided by a mounted rows viewport bridge. */
  threadFilteredEventsRef?: MutableRefObject<MatrixEvent[]>;
  /**
   * The row of each loaded event that a closed fold of the room's rows holds, by event ID
   * (`RoomRowProjection`). A jump to any of them unfolds the run instead of scrolling to a row.
   */
  foldedRows?: ReadonlyMap<string, number>;
  /** Live ref to `foldedRows`, when provided by a mounted rows viewport bridge. */
  foldedRowsRef?: MutableRefObject<ReadonlyMap<string, number> | undefined>;
  threadFilterStateRef?: MutableRefObject<ThreadFilterState>;
  threadId?: string;
  threadParticipantMap?: Map<string, string[]>;
  threadReplyCountMap?: Map<string, number>;
  threadResolutionMap?: Map<string, ThreadResolutionState>;
  threadSortControlSignature?: string;
  threadSortFreezeState?: ThreadSortFreezeState | null;
  threadSummaryInfoMap?: Map<string, ThreadSummaryInfo>;
}): {
  handleOpenEvent: OpenRoomEventHandler;
  openRoomEventRoute: OpenRoomEventRoute;
  applyLoadedEventTimeline: ApplyLoadedEventTimeline;
} => {
  const optsRef = useLatestRef(opts);
  const threadJumpGenerationRef = useRef(0);
  const releaseSavedTargetRef = useRef<() => void>(undefined);
  const releaseSavedTarget = useCallback(() => {
    const release = releaseSavedTargetRef.current;
    releaseSavedTargetRef.current = undefined;
    release?.();
  }, []);
  useEffect(
    () => releaseSavedTarget,
    [opts.room, opts.mx, opts.sessionId, opts.eventId, releaseSavedTarget]
  );

  const openThreadTarget = useCallback(
    (target: { threadId: string; eventId?: string }, routedEventId?: string) => {
      const o = optsRef.current;
      o.navigateRoomThread(o.room.roomId, target.threadId, target.eventId, {
        replace: true,
        ...(routedEventId && {
          resolvingRoomEventRoute: true,
          ...(o.hasPendingThreadOrigin?.(routedEventId) && { preserveOverviewOrigin: true }),
        }),
      });
    },
    [optsRef]
  );

  const redirectRoomEventDeepLink = useCallback(
    (targetEventId: string, linkedTimelines?: EventTimeline[], fromRoute = false): boolean => {
      const o = optsRef.current;
      const isUnreadJump = !fromRoute && targetEventId === o.readUptoEventIdRef?.current;
      // A pending Compact link can load its first thread root before the cards are active.
      const redirectRoutedRoot =
        fromRoute &&
        ((o.effectiveViewMode === 'compact' &&
          o.hasPendingThreadOrigin?.(targetEventId) === true) ||
          (o.effectiveViewMode === 'threaded' && o.hasMindroomAgents === true));
      const threadTarget = resolveRoomEventThreadRedirect({
        eventId: targetEventId,
        room: o.room,
        linkedTimelines,
        roomThreads: o.roomThreadListThreads ?? EMPTY_LIST,
        classicView: o.effectiveViewMode === 'classic',
        redirectThreadRoots:
          !isUnreadJump && (o.roomOverviewOrderActive === true || redirectRoutedRoot),
        threadId: o.threadId,
        focusEventInRoom: o.focusEventInRoom,
      });
      if (!threadTarget) return false;
      openThreadTarget(threadTarget, fromRoute ? targetEventId : undefined);
      return true;
    },
    [openThreadTarget, optsRef]
  );

  const applyLoadedEventTimeline = useCallback<ApplyLoadedEventTimeline>(
    (
      evtId,
      linkedTimelines,
      eventAbsoluteIndex,
      { highlight, scrollTo, unread, cachedPermalink }
    ) => {
      const o = optsRef.current;
      if (!o.alive()) return;
      if (!cachedPermalink) releaseSavedTarget();
      const filterOpts = o.recalibrateFilterOptsRef?.current;
      const renderableEntries = getRenderableEventEntries(
        linkedTimelines,
        o.room,
        o.threadId,
        filterOpts?.ignoredUsersSet ?? o.ignoredUsersSet,
        filterOpts?.showHiddenEvents ?? o.showHiddenEvents,
        filterOpts?.hideMembershipEvents ?? o.hideMembershipEvents,
        filterOpts?.hideNickAvatarEvents ?? o.hideNickAvatarEvents,
        filterOpts?.showThreadRepliesInRoom ?? o.effectiveViewMode === 'classic'
      );
      const loadedRenderableEvents = renderableEntries.map(({ event }) => event);
      const loadedThreadReplyCountMap = buildVisibleThreadReplyCountMap(
        linkedTimelines.flatMap((timeline) => timeline.getEvents()),
        o.room
      );
      const anchor = unread
        ? getUnreadTargetAnchor({
            renderableEntries,
            eventId: evtId,
            absoluteIndex: eventAbsoluteIndex,
          })
        : getTimelineTargetAnchor({
            linkedTimelines,
            renderableEntries,
            eventId: evtId,
            absoluteIndex: eventAbsoluteIndex,
          });
      const {
        index: focusIndex,
        count,
        canFocus,
      } = anchor
        ? getRoomEventFocusTarget({
            eventId: anchor.eventId,
            renderableEvents: loadedRenderableEvents,
            room: o.room,
            threadResolutionMap: o.threadResolutionMap ?? EMPTY_MAP,
            threadId: o.threadId,
            threadFilterState: o.threadFilterStateRef?.current ?? DIRECT_ROOM_TIMELINE_FILTER_STATE,
            threadReplyCountMap: loadedThreadReplyCountMap,
            scheduledStatusMap: o.scheduledStatusMap ?? EMPTY_MAP,
            threadReplyCountMapForMeta: o.threadReplyCountMap ?? EMPTY_MAP,
            threadParticipantMap: o.threadParticipantMap ?? EMPTY_MAP,
            summaryMap: o.threadSummaryInfoMap ?? EMPTY_MAP,
            currentUserId: o.mx.getSafeUserId(),
            searchQuery: o.searchQuery ?? '',
            threadSortFreezeState: o.threadSortFreezeState ?? null,
            threadSortControlSignature: o.threadSortControlSignature ?? '',
            viewMode: o.effectiveViewMode,
            roomThreads: o.roomThreadListThreads ?? EMPTY_LIST,
            orderedRoomOverviewEventIds: o.roomOverviewOrderActive
              ? (o.overviewThreadRootIds ?? EMPTY_LIST)
              : undefined,
          })
        : { index: 0, count: loadedRenderableEvents.length, canFocus: false };

      o.setFocusItem(
        anchor && canFocus
          ? {
              eventId: anchor.eventId,
              index: focusIndex,
              scrollTo,
              highlight,
            }
          : undefined
      );
      const depth = o.prefetchDepthRef?.current ?? 0;
      o.setTimeline({
        linkedTimelines,
        ...(cachedPermalink && { cachedPermalinkEventId: evtId }),
        range: { start: Math.max(focusIndex - depth, 0), end: Math.min(focusIndex + depth, count) },
      });
    },
    [optsRef, releaseSavedTarget]
  );

  const loadEventTimeline = useEventTimelineLoader(
    opts.mx,
    opts.room,
    (evtId, linkedTimelines, eventAbsoluteIndex, context) => {
      const o = optsRef.current;
      if (!o.alive() || context?.isCurrentRoute?.() === false) return;
      if (
        !context?.returned &&
        redirectRoomEventDeepLink(evtId, linkedTimelines, context?.fromRoute)
      ) {
        context?.onRedirect?.();
        return;
      }
      const unread = evtId === o.readUptoEventIdRef?.current;
      applyLoadedEventTimeline(evtId, linkedTimelines, eventAbsoluteIndex, {
        highlight: !unread,
        scrollTo: !o.threadId,
        unread,
      });
    },
    (context) => {
      const o = optsRef.current;
      if (!o.alive() || context?.isCurrentRoute?.() === false) return;
      releaseSavedTarget();
      const filterOpts = o.recalibrateFilterOptsRef?.current;
      o.setTimeline(
        countsRoomRows(
          getInitialTimeline(o.room, o.prefetchDepth ?? 0, {
            threadId: o.threadId,
            ignoredUsersSet: filterOpts?.ignoredUsersSet ?? o.ignoredUsersSet,
            showHiddenEvents: filterOpts?.showHiddenEvents ?? o.showHiddenEvents,
            hideMembershipEvents: filterOpts?.hideMembershipEvents ?? o.hideMembershipEvents,
            hideNickAvatarEvents: filterOpts?.hideNickAvatarEvents ?? o.hideNickAvatarEvents,
            showThreadRepliesInRoom:
              filterOpts?.showThreadRepliesInRoom ?? o.effectiveViewMode === 'classic',
          })
        )
      );
      requestBottomPin(o.scrollToBottomRef);
    },
    opts.recalibrateFilterOptsRef ?? EMPTY_REF
  );

  const handleOpenEvent = useCallback(
    async (...[evtId, highlight = true, onScroll, options, context]: OpenRoomEventArgs) => {
      const o = optsRef.current;
      const { threadId, room, mx, setFocusItem, setTimeline } = o;
      if (threadId && evtId !== threadId) {
        // The render index map is authoritative thread membership: events loaded through the
        // MindRoom thread cache may be absent from the SDK room/thread structures.
        if (!o.threadEventIndexMapRef?.current.has(evtId)) {
          const targetEvent = room.findEventById(evtId);
          if (!targetEvent || !eventBelongsToThread(targetEvent, threadId)) {
            onScroll?.(false);
            return;
          }
        }
      }

      if (threadId) {
        const threadItemIndex = o.threadEventIndexMapRef?.current.get(evtId);
        if (typeof threadItemIndex === 'number') {
          o.cancelThreadBottomSettle?.();
          // Every jump supersedes any prior jump's retry chain, including mounted-target jumps.
          threadJumpGenerationRef.current += 1;
          const behavior = options?.behavior ?? 'smooth';
          const stopInView = options?.stopInView ?? true;
          const target = getEventElementById(o.scrollRef.current, evtId);
          if (options?.updateFocus ?? true) {
            setFocusItem({ eventId: evtId, index: threadItemIndex, scrollTo: false, highlight });
          }
          if (target) {
            o.scrollToElement(target, { behavior, align: 'center', stopInView });
            onScroll?.(true);
            return;
          }
          // Under thread virtualization a loaded-but-distant row is unmounted; scroll its virtual
          // index into view and retry until the row mounts and measures.
          if (o.scrollThreadEventIntoView?.(evtId)) {
            const generation = threadJumpGenerationRef.current;
            let attempts = 0;
            const retryScrollToMountedTarget = () => {
              const cur = optsRef.current;
              if (!cur.alive() || threadJumpGenerationRef.current !== generation) return;
              if (context?.isCurrentRoute?.() === false) return;
              const retryTarget = getEventElementById(cur.scrollRef.current, evtId);
              if (retryTarget) {
                cur.scrollToElement(retryTarget, { behavior, align: 'center', stopInView });
                onScroll?.(true);
                return;
              }
              attempts += 1;
              if (attempts < 12) {
                cur.scrollThreadEventIntoView?.(evtId);
                requestAnimationFrame(retryScrollToMountedTarget);
                return;
              }
              onScroll?.(false);
            };
            requestAnimationFrame(retryScrollToMountedTarget);
            return;
          }
          onScroll?.(false);
          return;
        }
      }

      const activeFoldedRows = o.foldedRowsRef ? o.foldedRowsRef.current : o.foldedRows;
      const foldedRow = threadId ? undefined : activeFoldedRows?.get(evtId);
      if (foldedRow !== undefined) {
        // Loaded, inside a closed fold: the focus keeps its position outside the fold on rerender.
        setFocusItem({ eventId: evtId, index: foldedRow, scrollTo: true, highlight });
        onScroll?.(true);
        return;
      }

      const activeFilteredEvents =
        (o.threadFilteredEventsRef ? o.threadFilteredEventsRef.current : o.threadFilteredEvents) ??
        EMPTY_LIST;
      const filteredIndex = activeFilteredEvents.findIndex((event) => event.getId() === evtId);
      if (filteredIndex !== -1) {
        const scrolled =
          o.scrollToItem?.(filteredIndex, {
            behavior: 'smooth',
            align: 'center',
            stopInView: true,
          }) ?? false;
        onScroll?.(scrolled);
        setFocusItem({ eventId: evtId, index: filteredIndex, scrollTo: false, highlight });
        return;
      }

      if (threadId) {
        let currentThreadTimelineSet = room.getThread(threadId)?.getUnfilteredTimelineSet();
        if (!currentThreadTimelineSet) {
          const [threadErr] = await to(
            mx.getThreadTimeline(room.getUnfilteredTimelineSet(), threadId)
          );
          if (threadErr) {
            onScroll?.(false);
            return;
          }
          currentThreadTimelineSet =
            room.getThread(threadId)?.getUnfilteredTimelineSet() ?? room.getUnfilteredTimelineSet();
        }
        const [err, threadEventTimeline] = await to(
          mx.getEventTimeline(currentThreadTimelineSet, evtId)
        );
        if (context?.isCurrentRoute?.() === false) return;
        if (err || !threadEventTimeline) {
          onScroll?.(false);
          return;
        }
        optsRef.current.threadTargets?.queue({ threadId, eventId: evtId, highlight, onScroll });
        setTimeline((currentTimeline) => ({ ...currentTimeline }));
        optsRef.current.notifyThreadEventsChanged?.();
        return;
      }
      // A route lookup can be abandoned. Keep the current rows until it commits a result.
      if (!context?.fromRoute) {
        releaseSavedTarget();
        setTimeline(getEmptyTimeline());
      }
      await loadEventTimeline(evtId, context);
    },
    [loadEventTimeline, optsRef, releaseSavedTarget]
  );

  // The SDK loads no room timeline at a thread reply, so a route to a reply that is not loaded
  // asks the server for its thread before anything replaces the room timeline.
  const openRoomEventRoute = useCallback<OpenRoomEventRoute>(
    async (targetEventId, isCurrentRoute, returned) => {
      const o = optsRef.current;
      if (!o.alive() || !isCurrentRoute()) return false;
      if (!returned && redirectRoomEventDeepLink(targetEventId, undefined, true)) return false;
      // An edit that is loaded without the event it replaces says nothing of its thread either.
      const loaded = o.room.findEventById(targetEventId);
      let redirected = false;
      const isCurrent = () =>
        o.alive() &&
        isCurrentRoute() &&
        optsRef.current.room === o.room &&
        optsRef.current.sessionId === o.sessionId &&
        optsRef.current.mx === o.mx &&
        optsRef.current.threadId === o.threadId;
      const lease =
        !o.threadId && o.sessionId
          ? captureCacheStoreWriteLease(o.sessionId, o.room.roomId)
          : undefined;
      const openSaved = async (isCurrentLoad: () => boolean) => {
        if (!lease) return false;
        return openCachedRoomPermalink(
          o.mx,
          o.room,
          lease,
          targetEventId,
          () => isCurrentLoad() && !o.room.getTimelineForEvent(targetEventId),
          (event) => {
            const filters = optsRef.current.recalibrateFilterOptsRef?.current ?? optsRef.current;
            return isRenderableEvent(
              event,
              o.room,
              undefined,
              filters.ignoredUsersSet,
              filters.showHiddenEvents,
              filters.hideMembershipEvents,
              filters.hideNickAvatarEvents
            );
          },
          ({ event, release }) => {
            // A single display row, with no SDK timeline placement, links, or pagination tokens.
            const detached = new EventTimeline(o.room.getUnfilteredTimelineSet());
            detached.getEvents().push(event);
            redirected = !returned && redirectRoomEventDeepLink(targetEventId, [detached], true);
            if (redirected) return false;
            releaseSavedTargetRef.current = release ?? releaseSavedTargetRef.current;
            applyLoadedEventTimeline(targetEventId, [detached], 0, {
              cachedPermalink: true,
              highlight: true,
              scrollTo: true,
            });
            return true;
          }
        );
      };
      const offline = navigator.onLine === false;
      if (offline && lease) {
        const opened = await openSaved(isCurrent);
        if (opened && isCurrent()) optsRef.current.clearPendingThreadOrigin?.(targetEventId);
        if (!isCurrent() || opened || redirected) return opened && isCurrent();
      }
      let replaySavedAllowed = !offline && !!lease;
      if (
        !returned &&
        isRoomEventThreadRedirectActive({
          classicView: o.effectiveViewMode === 'classic',
          focusEventInRoom: o.focusEventInRoom,
          threadId: o.threadId,
        }) &&
        (!loaded || loaded.getRelation()?.rel_type === RelationType.Replace)
      ) {
        const target = await fetchRoomEventThreadTarget(o.mx, o.room, targetEventId, (error) => {
          if (!isEventContextTransportError(error)) replaySavedAllowed = false;
        });
        if (!isCurrent()) return false;
        if (target) {
          openThreadTarget(target, targetEventId);
          return false;
        }
      }
      // A timeline lookup can still find the thread. Clear only once the room open settles,
      // including hits already in the viewport and the loader's missing-event fallback.
      try {
        await handleOpenEvent(targetEventId, true, undefined, undefined, {
          fromRoute: true,
          returned,
          isCurrentRoute: isCurrent,
          openSavedAfterTransportFailure: replaySavedAllowed
            ? async (isCurrentLoad) => (await openSaved(isCurrentLoad)) || redirected
            : undefined,
          onRedirect: () => {
            redirected = true;
          },
        });
      } finally {
        if (!redirected && isCurrent()) {
          optsRef.current.clearPendingThreadOrigin?.(targetEventId);
        }
      }
      return !redirected && !o.threadId && isCurrent();
    },
    [
      applyLoadedEventTimeline,
      handleOpenEvent,
      openThreadTarget,
      optsRef,
      redirectRoomEventDeepLink,
    ]
  );

  return { handleOpenEvent, openRoomEventRoute, applyLoadedEventTimeline };
};

export const useRoomEventRouteOpenController = ({
  effectiveViewMode,
  entryReturned = false,
  eventId,
  focusEventInRoom,
  hasMindroomAgents = false,
  openRoomEventRoute,
  roomId,
  roomOverviewOrderActive,
  threadId,
}: {
  effectiveViewMode: RoomViewMode;
  /** Whether the app's Back put the entry in a thread's place: `OpenRoomEventRoute`. */
  entryReturned?: boolean;
  eventId?: string;
  focusEventInRoom?: boolean;
  hasMindroomAgents?: boolean;
  openRoomEventRoute: OpenRoomEventRoute;
  roomId: string;
  roomOverviewOrderActive: boolean;
  threadId?: string;
}) => {
  const openRoomEventRouteRef = useLatestRef(openRoomEventRoute);
  const setInRoomEventRoute = useContext(InRoomEventRouteContext);
  const location = useContext(UNSAFE_LocationContext)?.location;
  // A pin can replace a thread permalink with itself to jump to the reply again.
  const threadEntryKey = threadId ? location?.key : undefined;

  useEffect(() => {
    if (!eventId) return;
    // Activity can disconnect this effect without letting it observe the intervening thread route.
    let current = true;
    const publish = threadId ? undefined : setInRoomEventRoute;
    void openRoomEventRouteRef
      .current(eventId, () => current, entryReturned)
      .then((inRoom) => {
        if (current && inRoom) publish?.({ roomId, eventId });
      });
    return () => {
      current = false;
      publish?.(undefined);
    };
  }, [
    effectiveViewMode,
    entryReturned,
    eventId,
    focusEventInRoom,
    hasMindroomAgents,
    openRoomEventRouteRef,
    roomId,
    roomOverviewOrderActive,
    setInRoomEventRoute,
    threadEntryKey,
    threadId,
  ]);
};
