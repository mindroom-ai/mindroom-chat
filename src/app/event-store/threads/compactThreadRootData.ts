import { Direction, MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import {
  getEditedEvent,
  getLatestMessageContent,
  isHiddenReferenceEvent,
  isEventOrderedAfter,
} from '../../matrix/room';
import { isRecord } from '../../lib/isRecord';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { getLinkedTimelines } from '../timeline/linkedTimelines';
import { hasLoadedFirstThreadPage } from '../sdk/threadBootstrapSdk';
import {
  getEffectiveThreadRootActivityTs,
  isPendingLocalEchoThreadRootEvent,
} from './threadRouteUtils';
import { getThreadMessagePreviewText } from './threadMessagePreview';
import { isUnmarkedNotice } from '../../matrix/protocol/conversationNotice';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import {
  findThreadRootEvent,
  getKnownThreadReplyCount,
  getPreferredVisibleThreadReplyEvents,
  hasLoadedThreadReplyEvents,
  isVisibleThreadReplyEvent,
  isVisibleThreadReplyEventType,
  isVisibleThreadTextMessageEventType,
} from './threadUtils';
import { getThreadEditActivityTs, getThreadEventActivityTs } from './useThreadLastActivityTs';

export type CompactThreadRootData = {
  ids: string[];
  indexMap: Map<string, number>;
  eventMap: Map<string, MatrixEvent>;
};

export type CompactThreadRootEntry = {
  event: MatrixEvent;
  absoluteIndex: number;
};

const getThreadRelationTargetId = (event: MatrixEvent | undefined): string | undefined => {
  if (!event) return undefined;

  const relation = typeof event.getRelation === 'function' ? event.getRelation() : undefined;
  if (relation?.rel_type === 'm.thread' && typeof relation.event_id === 'string') {
    return relation.event_id;
  }

  const content = event.getContent();
  if (!isRecord(content)) return undefined;
  const relatesTo = content['m.relates_to'];
  if (!isRecord(relatesTo)) return undefined;
  if (relatesTo.rel_type !== 'm.thread') return undefined;
  return typeof relatesTo.event_id === 'string' ? relatesTo.event_id : undefined;
};

export const isNestedThreadReplyEvent = (event: MatrixEvent | undefined): boolean => {
  const eventId = event?.getId();
  if (!eventId) return false;

  const targetId = getThreadRelationTargetId(event);
  return !!targetId && targetId !== eventId;
};

const isEditRelationEvent = (event: MatrixEvent | undefined): boolean =>
  event?.getRelation?.()?.rel_type === 'm.replace';

/** Catalogs keep opaque references as candidates in case they decrypt to messages. */
export const isZeroReplyStandaloneThreadRootCandidate = (
  event: MatrixEvent | undefined,
  now = Date.now(),
  room?: Room
): boolean => {
  const eventId = event?.getId();
  if (!event || !eventId) return false;
  if (!isVisibleThreadTextMessageEventType(event.getType())) return false;
  if (isSilentScheduledEvent(event, room)) return false;
  if (isUnmarkedNotice(event)) return false;
  if (typeof event.isRedacted === 'function' && event.isRedacted()) return false;
  if (event.threadRootId && event.threadRootId !== eventId) return false;
  if (isNestedThreadReplyEvent(event) || isEditRelationEvent(event)) return false;
  const activityTs = getEffectiveThreadRootActivityTs(event, now);
  if (!isPendingLocalEchoThreadRootEvent(event) && activityTs <= 0) return false;
  return true;
};

export const isZeroReplyStandaloneThreadRootEvent = (
  event: MatrixEvent | undefined,
  now = Date.now(),
  room?: Room
): boolean =>
  !!event &&
  isZeroReplyStandaloneThreadRootCandidate(event, now, room) &&
  !isHiddenReferenceEvent(event);

const hasRawThreadActivity = (thread: Thread): boolean =>
  !!thread.replyToEvent ||
  (thread.events?.length ?? 0) > 0 ||
  (thread.timeline?.length ?? 0) > 0 ||
  (typeof thread.length === 'number' && thread.length > 0);

const getLinkedThreadReplyState = (
  thread: Thread
): { hasLoadedEvents: boolean; hasVisibleReply: boolean; historyComplete: boolean } | undefined => {
  const timelineSet = thread.getUnfilteredTimelineSet?.();
  const liveTimeline = timelineSet?.getLiveTimeline?.();
  if (!liveTimeline) return undefined;

  const linkedTimelines = getLinkedTimelines(liveTimeline);
  const firstTimeline = linkedTimelines[0];
  if (!firstTimeline) return undefined;

  const linkedEvents = linkedTimelines.flatMap((timeline) => timeline.getEvents());

  return {
    hasLoadedEvents: linkedEvents.length > 0,
    hasVisibleReply: linkedEvents.some((event) => isVisibleThreadReplyEvent(event, thread.room)),
    historyComplete:
      hasLoadedFirstThreadPage(thread) &&
      firstTimeline.getPaginationToken(Direction.Backward) === null,
  };
};

export const hasCompactThreadActivity = (
  thread: Thread,
  rootEvent: MatrixEvent | undefined
): boolean => {
  const hasActivity = hasRawThreadActivity(thread);
  if (!hasActivity || !rootEvent?.isRedacted()) {
    return hasActivity;
  }

  const linkedReplyState = getLinkedThreadReplyState(thread);
  const hasVisibleReply =
    getPreferredVisibleThreadReplyEvents(thread).length > 0 ||
    (!!thread.replyToEvent && isVisibleThreadReplyEvent(thread.replyToEvent, thread.room)) ||
    linkedReplyState?.hasVisibleReply;
  if (hasVisibleReply) return true;

  // A summary-backed SDK count can reach zero before the thread's history is loaded.
  // Without a summary, the SDK's initial zero does not establish that history is empty.
  if (
    thread.length === 0 &&
    (thread.serverThreadSummary?.count === 0 ||
      getKnownThreadReplyCount(thread.rootEvent ?? rootEvent) === 0)
  ) {
    return false;
  }

  if (!hasLoadedThreadReplyEvents(thread) && !linkedReplyState?.hasLoadedEvents) return true;
  return linkedReplyState ? !linkedReplyState.historyComplete : false;
};

/** Only for deciding whether to request missing edits, not for card presentation. */
export const getCompactThreadRootBodyPreviewText = (
  event: MatrixEvent | undefined,
  options?: {
    eventId?: string;
    room?: Pick<Room, 'getUnfilteredTimelineSet'>;
  }
): string | undefined => {
  if (!event) return undefined;

  let editedEvent = event.replacingEvent() ?? undefined;
  if (options?.eventId && options.room) {
    const synced = getSyncedEdit(options.eventId);
    if (
      !editedEvent ||
      (synced &&
        synced.getRoomId() === event.getRoomId() &&
        isEventOrderedAfter(synced, editedEvent))
    )
      editedEvent =
        getEditedEvent(options.eventId, event, options.room.getUnfilteredTimelineSet?.()) ??
        editedEvent;
  }
  const content = getLatestMessageContent(event, editedEvent) as
    Record<string, unknown> | null | undefined;
  return getThreadMessagePreviewText(content);
};

/** Read activity from an overview page without attaching any edits to its events. */
export const getCompactThreadActivityTs = (
  threadId: string,
  events: readonly MatrixEvent[],
  room: Room
): number | undefined => {
  const eventsById = new Map(events.map((event) => [event.getId(), event]));
  return events.reduce<number | undefined>((latestTs, event) => {
    const isRoot = event.getId() === threadId;
    const relation = event.getRelation();
    const isReply = relation?.rel_type === 'm.thread';
    const isEdit = relation?.rel_type === 'm.replace';

    if (!isRoot && !isReply && !isEdit) return latestTs;
    if (!isRoot && event.isRedacted()) return latestTs;
    const isVisibleType = isReply
      ? isVisibleThreadReplyEventType(event.getType())
      : isVisibleThreadTextMessageEventType(event.getType());
    if (!isVisibleType) return latestTs;

    const target = isEdit && relation.event_id ? eventsById.get(relation.event_id) : undefined;
    const activityTs = isEdit
      ? getThreadEditActivityTs(event, target, room)
      : getThreadEventActivityTs(
          event,
          room,
          isRoot ? getEffectiveThreadRootActivityTs : undefined
        );
    if (activityTs === undefined || !Number.isFinite(activityTs)) return latestTs;
    return latestTs === undefined ? activityTs : Math.max(latestTs, activityTs);
  }, undefined);
};

/**
 * The room's listed threads that have replies and whose root is no reply itself, with their roots,
 * in the list's order; the roots in `known` stay out.
 */
export const listedThreadRoots = (
  room: Pick<Room, 'getThread' | 'getUnfilteredTimelineSet'>,
  threads: Thread[],
  known: ReadonlySet<string>
): { id: string; rootEvent: MatrixEvent | undefined }[] => {
  const seen = new Set(known);
  return threads.flatMap((thread) => {
    if (!thread.id || seen.has(thread.id) || !hasRawThreadActivity(thread)) return [];
    const rootEvent = findThreadRootEvent(room, thread.id) ?? thread.rootEvent;
    if (!hasCompactThreadActivity(thread, rootEvent) || isNestedThreadReplyEvent(rootEvent)) {
      return [];
    }
    seen.add(thread.id);
    return [{ id: thread.id, rootEvent }];
  });
};

export const buildCompactThreadRootData = ({
  room,
  visibleIds,
  visibleIndexMap,
  visibleEventMap,
  threads,
}: {
  room: Pick<Room, 'getThread' | 'getUnfilteredTimelineSet'>;
  visibleIds: string[];
  visibleIndexMap: Map<string, number>;
  visibleEventMap: Map<string, MatrixEvent>;
  threads: Thread[];
}): CompactThreadRootData => {
  const ids = [...visibleIds];
  const indexMap = new Map(visibleIndexMap);
  const eventMap = new Map(visibleEventMap);
  let nextIndex =
    visibleIndexMap.size > 0 ? Math.max(...Array.from(visibleIndexMap.values())) + 1 : 0;

  listedThreadRoots(room, threads, new Set(ids)).forEach(({ id, rootEvent }) => {
    ids.push(id);
    indexMap.set(id, nextIndex);
    nextIndex += 1;

    if (rootEvent) eventMap.set(id, rootEvent);
  });

  return {
    ids,
    indexMap,
    eventMap,
  };
};

export const buildCompactZeroReplyRootData = ({
  room,
  roomSurfaceEntries,
  knownThreadRootIds,
  now = Date.now(),
}: {
  room: Room;
  roomSurfaceEntries: CompactThreadRootEntry[];
  knownThreadRootIds: Iterable<string>;
  now?: number;
}): CompactThreadRootData => {
  const ids: string[] = [];
  const indexMap = new Map<string, number>();
  const eventMap = new Map<string, MatrixEvent>();
  const seenKnownIds = new Set(knownThreadRootIds);

  roomSurfaceEntries.forEach(({ event, absoluteIndex }) => {
    const eventId = event.getId();
    if (!eventId || seenKnownIds.has(eventId)) return;
    if (!isZeroReplyStandaloneThreadRootEvent(event, now, room)) return;

    seenKnownIds.add(eventId);
    ids.push(eventId);
    indexMap.set(eventId, absoluteIndex);

    eventMap.set(eventId, event);
  });

  return {
    ids,
    indexMap,
    eventMap,
  };
};

export const mergeCompactThreadRootData = (
  primary: CompactThreadRootData,
  secondary: CompactThreadRootData
): CompactThreadRootData => {
  if (secondary.ids.length === 0) {
    return primary;
  }

  const ids = Array.from(new Set([...primary.ids, ...secondary.ids]));
  const indexMap = new Map(primary.indexMap);
  secondary.indexMap.forEach((value, key) => {
    indexMap.set(key, value);
  });
  const eventMap = new Map([...primary.eventMap, ...secondary.eventMap]);
  const originalOrder = new Map<string, number>();

  [...primary.ids, ...secondary.ids].forEach((id) => {
    if (!originalOrder.has(id)) {
      originalOrder.set(id, originalOrder.size);
    }
  });

  ids.sort((leftId, rightId) => {
    const leftIndex = indexMap.get(leftId) ?? Number.MAX_SAFE_INTEGER;
    const rightIndex = indexMap.get(rightId) ?? Number.MAX_SAFE_INTEGER;
    if (leftIndex !== rightIndex) return leftIndex - rightIndex;
    return (originalOrder.get(leftId) ?? 0) - (originalOrder.get(rightId) ?? 0);
  });

  return {
    ids,
    indexMap,
    eventMap,
  };
};
