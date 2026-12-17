import {
  RelationType,
  THREAD_RELATION_TYPE,
  type EventTimeline,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { getQuestionAnswerRelations } from '../../matrix/protocol/interactiveQuestion';
import { getEventReactions } from '../../matrix/room';
import { getLinkedTimelines } from './linkedTimelines';
import { isRenderableEvent } from './roomTimelineEvents';

/**
 * The thread replies that pages of room history bring, kept for the Classic view, which shows them
 * among the room's rows. The SDK keeps none of them: a page of room history adds only the room's
 * own events to its timeline, and a thread holds only the replies it loaded itself. Each timeline
 * keeps the replies of the pages it took, so they leave with it when the room's timelines are
 * replaced (a gappy sync, a jump to a time).
 */
const repliesByTimeline = new WeakMap<EventTimeline, MatrixEvent[]>();

const isThreadReply = (event: MatrixEvent): boolean => event.isRelation(THREAD_RELATION_TYPE.name);

/** The replies kept with `timelines`, in the order they came. */
export const getHistoryReplies = (timelines: EventTimeline[]): MatrixEvent[] =>
  timelines.flatMap((timeline) => repliesByTimeline.get(timeline) ?? []);

/** Look up one retained reply without copying the loaded history. */
export const findHistoryReply = (timelines: readonly EventTimeline[], eventId: string) => {
  for (const timeline of timelines) {
    const reply = repliesByTimeline.get(timeline)?.find((event) => event.getId() === eventId);
    if (reply) return reply;
  }
  return undefined;
};

/**
 * Keeps the thread replies among `threadedEvents` (events of a span of room history that live in
 * threads) with `timeline`, once per chain of timelines, and puts their edits and reactions where
 * rows look for them: the room's relations, which every timeline of the room shares. An edit that
 * came before its reply (with a newer page) now finds it. Returns the replies kept.
 */
export const keepHistoryReplies = (
  room: Room,
  timeline: EventTimeline,
  threadedEvents: MatrixEvent[]
): MatrixEvent[] => {
  const known = new Set(
    getHistoryReplies(getLinkedTimelines(timeline)).map((event) => event.getId())
  );
  const replies = threadedEvents.filter((event) => {
    const id = event.getId();
    if (!id || !isThreadReply(event) || known.has(id)) return false;
    known.add(id);
    return true;
  });
  threadedEvents.forEach((event) => {
    if (!isThreadReply(event)) room.relations.aggregateChildEvent(event);
  });
  replies.forEach((reply) => room.relations.aggregateParentEvent(reply));
  if (replies.length > 0) {
    repliesByTimeline.set(timeline, [...(repliesByTimeline.get(timeline) ?? []), ...replies]);
  }
  return replies;
};

/**
 * Events of a server page that bypassed the timeline, held until the cache saves them.
 */
const unsavedByTimeline = new WeakMap<EventTimeline, MatrixEvent[]>();

/**
 * Holds a page's thread events and out-of-timeline answers for the cache.
 * Relations can have arrived on a newer page before the parent was known.
 */
export const holdPageHistoryEvents = (
  room: Room,
  timeline: EventTimeline,
  threadedEvents: MatrixEvent[],
  kept: MatrixEvent[],
  placed: MatrixEvent[],
  unplaced: MatrixEvent[]
): void => {
  const timelineSet = room.getUnfilteredTimelineSet();
  const lateRelations = kept.flatMap((reply) => {
    const replyId = reply.getId();
    const rootId = reply.threadRootId;
    if (!replyId || !rootId) return [];
    return [
      ...(getEventReactions(timelineSet, replyId)?.getRelations() ?? []),
      ...(getQuestionAnswerRelations(timelineSet, replyId)?.getRelations() ?? []),
    ].filter((child) => {
      if (child.threadRootId) return false;
      child.setThreadId(rootId);
      return true;
    });
  });
  const roomAnswers = placed.flatMap((parent) => {
    const id = parent.getId();
    if (!id) return [];
    return (getQuestionAnswerRelations(timelineSet, id)?.getRelations() ?? []).filter(
      (answer) => !timelineSet.findEventById(answer.getId()!)
    );
  });
  // A same-page room parent can now be placed before its encrypted reference has a clear type.
  const sealedRoomReferences = unplaced.filter((event) => {
    if (!event.isEncrypted() || !event.isRelation(RelationType.Reference)) return false;
    if (event.getClearContent() && !event.isDecryptionFailure()) return false;
    const parentId = event.relationEventId;
    const parent = parentId ? timelineSet.findEventById(parentId) : undefined;
    return !!parent && parent.getSender() === event.getSender();
  });
  // A thread's root is a room event as well, saved with the room's own.
  const events = [
    ...threadedEvents.filter((event) => event.threadRootId !== event.getId()),
    ...lateRelations,
    ...roomAnswers,
    ...sealedRoomReferences,
  ];
  if (events.length === 0) return;
  unsavedByTimeline.set(timeline, [...(unsavedByTimeline.get(timeline) ?? []), ...events]);
};

/** The out-of-timeline events held for the cache with `timeline`, handed out once. */
export const takePageHistoryEvents = (timeline: EventTimeline): MatrixEvent[] => {
  const events = unsavedByTimeline.get(timeline) ?? [];
  unsavedByTimeline.delete(timeline);
  return events;
};

/** The filters a row of the room passes, thread replies included. */
export type HistoryReplyFilters = { ignoredUsersSet: Set<string> } & Record<
  'showHiddenEvents' | 'hideMembershipEvents' | 'hideNickAvatarEvents',
  boolean
>;

/** The kept replies of `timelines` that pass the filters of the room's rows. */
export const getShownHistoryReplies = (
  room: Room,
  timelines: EventTimeline[],
  filters: HistoryReplyFilters
): MatrixEvent[] =>
  getHistoryReplies(timelines).filter((event) =>
    isRenderableEvent(
      event,
      room,
      undefined,
      filters.ignoredUsersSet,
      filters.showHiddenEvents,
      filters.hideMembershipEvents,
      filters.hideNickAvatarEvents,
      true
    )
  );
