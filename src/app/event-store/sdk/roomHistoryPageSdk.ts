import {
  Direction,
  RelationType,
  THREAD_RELATION_TYPE,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { noUnsafeEventProps } from 'matrix-js-sdk/lib/utils';
import { confirmLinkHistoryBody } from '../../matrix/editEvent';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { threadLinkIndex } from '../thread-links/threadLinkIndex';
import { holdPageThreadEvents, keepHistoryReplies } from '../timeline/classicHistoryReplies';
import { getLinkedTimelines } from '../timeline/linkedTimelines';

/**
 * The events of a page the room's timeline takes, in the order it adds them, and the others.
 * Partitioning places a redaction, an edit or a reaction of an older event of the same page where
 * that event lives, in the room. But the timeline checks each event as it adds it, and a page read
 * backwards adds the newest first, before the older event is in it: it finds no parent, refuses the
 * event and warns ("cannot be added to any timeline"; an agent's room warned for every stop
 * reaction its agents had removed). The others are kept as relations, as the timeline kept them
 * before it refused them.
 */
export const splitTimelinePage = (
  room: Room,
  events: MatrixEvent[]
): [taken: MatrixEvent[], others: MatrixEvent[]] => {
  const taken: MatrixEvent[] = [];
  const others: MatrixEvent[] = [];
  events.forEach((event) => {
    // The timeline then holds the room's events and the ones of the page added before this one.
    const { shouldLiveInRoom, shouldLiveInThread } = room.eventShouldLiveIn(event, taken);
    (shouldLiveInRoom || shouldLiveInThread ? taken : others).push(event);
  });
  return [taken, others];
};

/**
 * One page of the room's own history at `edge`, loaded as `MatrixClient.paginateEventTimeline`
 * loads it, with two differences: events the timeline would refuse are kept as relations only
 * (`splitTimelinePage`), and with `keepReplies` (the Classic view) the page's thread replies,
 * which the SDK drops, are kept with `edge`, and decrypted in an encrypted room; they wait there
 * for the cache (`takePageThreadEvents`). Resolves to whether more history lies that way.
 */
export const paginateRoomHistory = (
  mx: MatrixClient,
  room: Room,
  edge: EventTimeline,
  backwards: boolean,
  limit: number,
  keepReplies: boolean
): Promise<boolean> => {
  const timelineSet = edge.getTimelineSet();
  if (!backwards && edge === timelineSet.getLiveTimeline()) return Promise.resolve(false);
  const dir = backwards ? Direction.Backward : Direction.Forward;
  const token = edge.getPaginationToken(dir);
  if (!edge.canApplyPagination(dir, token)) return Promise.resolve(false);
  const pending = edge.paginationRequests[dir];
  if (pending) return pending;
  const request = mx
    .createMessagesRequest(room.roomId, token, limit, dir, edge.getFilter())
    .then(async (response) => {
      if (!edge.canApplyPagination(dir, token)) return false;
      const liveTimeline = timelineSet.getLiveTimeline();
      if (!backwards && edge === liveTimeline) return false;
      const mapper = mx.getEventMapper();
      if (response.state) {
        edge
          .getState(dir)
          ?.setUnknownStateEvents(response.state.filter(noUnsafeEventProps).map(mapper));
      }
      const chunk = response.chunk.filter(noUnsafeEventProps);
      const events = chunk.map(mapper);
      let pageEvents = events;
      let hitLiveBarrier = false;
      // Cut the page before partitioning: Classic's thread events bypass the room timeline.
      if (backwards && edge !== liveTimeline) {
        const barrierIndex = events.findIndex((event) => {
          const id = event.getId();
          return id !== undefined && timelineSet.getTimelineForEvent(id) === liveTimeline;
        });
        if (barrierIndex !== -1) {
          pageEvents = events.slice(0, barrierIndex);
          hitLiveBarrier = true;
        }
      }
      // The mapper can reuse a body from disk or a point lookup. Confirm only what survived
      // the pagination barrier, and observe it even if the SDK skips a duplicate timeline row.
      const links = threadLinkIndex(mx);
      const confirmed = pageEvents.filter((event, i) => {
        const raw = chunk[i]!;
        return (
          raw.room_id === room.roomId && !event.isRedaction() && confirmLinkHistoryBody(raw, event)
        );
      });
      const [roomEvents, threadedEvents, unknownRelations] =
        room.partitionThreadedEvents(pageEvents);
      const [placed, relations] = splitTimelinePage(room, roomEvents);
      const complete =
        timelineSet.addEventsToTimeline(
          placed,
          backwards,
          false,
          edge,
          hitLiveBarrier ? undefined : response.end
        ) && !hitLiveBarrier;
      if (hitLiveBarrier) {
        for (const t of new Set([edge, getLinkedTimelines(edge)[0] ?? edge])) {
          t.stopBackPaginationAtLiveBarrier();
        }
      }
      mx.processAggregatedTimelineEvents(room, roomEvents);
      mx.processThreadRoots(
        room,
        roomEvents.filter((event) => event.getServerAggregatedRelation(THREAD_RELATION_TYPE.name)),
        false
      );
      for (const event of [...unknownRelations, ...relations]) {
        room.relations.aggregateChildEvent(event);
        // These sidebands never emit Timeline; a later page may bring their target.
        if (
          event.getType() === MINDROOM_THREAD_LINK ||
          event.isRelation(RelationType.Replace) ||
          (event.isEncrypted() && event.isRelation(RelationType.Reference))
        )
          links.record(event);
      }
      confirmed.forEach(links.recordConfirmedBody);
      const atEnd = response.end === undefined || response.end === response.start;
      // The forward token stays, so a gappy sync can still be filled.
      if (backwards && complete && atEnd) edge.setPaginationToken(null, dir);
      if (keepReplies) {
        if (threadedEvents.length && room.hasEncryptionStateEvent()) {
          const appliedToken = edge.getPaginationToken(dir);
          await Promise.all(
            threadedEvents.map((event) => mx.decryptEventIfNeeded(event).catch(() => undefined))
          );
          if (!edge.canApplyPagination(dir, appliedToken)) return false;
        }
        const kept = keepHistoryReplies(room, edge, threadedEvents, 'server');
        holdPageThreadEvents(room, edge, threadedEvents, kept);
      }
      return complete && !atEnd;
    })
    .finally(() => {
      edge.paginationRequests[dir] = null;
    });
  edge.paginationRequests[dir] = request;
  return request;
};
