import type { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { getShownHistoryReplies } from '../event-store/timeline/classicHistoryReplies';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import {
  getRenderableEventEntries,
  type TimelineEventEntry,
} from '../event-store/timeline/roomTimelineEvents';
import type { RecalibrateFilterOpts } from '../event-store/timeline/timelinePagination';

type RowFilters = {
  ignoredUsersSet: Set<string>;
  readonly showHiddenEvents: boolean;
  readonly hideMembershipEvents: boolean;
  readonly hideNickAvatarEvents: boolean;
};

/** Sent time, then event ID, so replies of the same moment keep one order. */
const sentBefore = (a: MatrixEvent, b: MatrixEvent): boolean => {
  const byTime = a.getTs() - b.getTs();
  return byTime === 0 ? (a.getId() ?? '') < (b.getId() ?? '') : byTime < 0;
};

/** Cache prepends can place tied events in either ID order. Stop at the first different time. */
export const getClassicHistoryStart = (chain: EventTimeline[]): MatrixEvent | undefined => {
  let first: MatrixEvent | undefined;
  for (const part of chain) {
    for (const event of part.getEvents()) {
      if (first && event.getTs() !== first.getTs()) return first;
      if (!first || sentBefore(event, first)) first = event;
    }
  }
  return first;
};

/**
 * The classic view reads like a plain chat: thread replies join the room's rows by the time they
 * were sent, although the client keeps them apart from the room's timeline: the replies each
 * thread holds, and `historyReplies`, those the room's history pages brought
 * (classicHistoryReplies); a reply both hold shows once, as its thread holds it. Replies sent
 * before `historyStart`, the first event of the history the room holds, wait for the page that
 * brings their part of the room. The room rows stay in timeline order, whatever their clocks say.
 * A reply's position lies between those of the rows around it, so the unread divider, which
 * compares positions with the read marker, treats it like a room row sent at the same moment.
 */
export const buildClassicRoomRowEntries = (
  room: Room,
  roomEntries: TimelineEventEntry[],
  historyReplies: MatrixEvent[],
  { ignoredUsersSet, showHiddenEvents, hideMembershipEvents, hideNickAvatarEvents }: RowFilters,
  historyStart?: MatrixEvent
): TimelineEventEntry[] => {
  const known = new Set(roomEntries.map(({ event }) => event.getId()));
  const replies: MatrixEvent[] = [];
  const inHistory = (event: MatrixEvent) => !historyStart || !sentBefore(event, historyStart);
  (room.getThreads?.() ?? []).forEach((thread) => {
    const threadTimeline = thread.liveTimeline;
    if (!threadTimeline) return;
    const threadEntries = getRenderableEventEntries(
      getLinkedTimelines(threadTimeline),
      room,
      undefined,
      ignoredUsersSet,
      showHiddenEvents,
      hideMembershipEvents,
      hideNickAvatarEvents,
      true
    );
    threadEntries.forEach(({ event }) => {
      const id = event.getId();
      if (!id || id === thread.id || known.has(id) || !inHistory(event)) return;
      known.add(id);
      replies.push(event);
    });
  });
  historyReplies.forEach((event) => {
    const id = event.getId();
    if (!id || known.has(id) || !inHistory(event)) return;
    known.add(id);
    replies.push(event);
  });
  if (replies.length === 0) return roomEntries;
  replies.sort((a, b) => (sentBefore(a, b) ? -1 : 1));

  const merged: TimelineEventEntry[] = [];
  let next = 0;
  // The replies sent before `row`, at positions after the row above it (or just before `row`).
  const placeRepliesBefore = (row: TimelineEventEntry | undefined, above: number) => {
    const start = next;
    const due = (reply: MatrixEvent | undefined) =>
      reply !== undefined && (!row || sentBefore(reply, row.event));
    while (due(replies[next])) next += 1;
    const count = next - start;
    replies.slice(start, next).forEach((event, offset) => {
      merged.push({ event, absoluteIndex: above + (offset + 1) / (count + 1) });
    });
  };
  roomEntries.forEach((row, index) => {
    placeRepliesBefore(row, roomEntries[index - 1]?.absoluteIndex ?? row.absoluteIndex - 1);
    merged.push(row);
  });
  const lastRow = roomEntries[roomEntries.length - 1];
  placeRepliesBefore(undefined, lastRow ? lastRow.absoluteIndex : -1);
  return merged;
};

/** Also used by event opens so their anchors address the same rows as the room view. */
export const getRoomRowEntries = (chain: EventTimeline[], filters: RecalibrateFilterOpts) => {
  const {
    room,
    threadId,
    ignoredUsersSet,
    showHiddenEvents,
    hideMembershipEvents,
    hideNickAvatarEvents,
    showThreadRepliesInRoom,
  } = filters;
  const entries = getRenderableEventEntries(
    chain,
    room,
    threadId,
    ignoredUsersSet,
    showHiddenEvents,
    hideMembershipEvents,
    hideNickAvatarEvents,
    showThreadRepliesInRoom
  );
  return {
    roomEntryCount: entries.length,
    renderableEventEntries:
      showThreadRepliesInRoom && !threadId
        ? buildClassicRoomRowEntries(
            room,
            entries,
            getShownHistoryReplies(room, chain, filters),
            filters,
            getClassicHistoryStart(chain)
          )
        : entries,
  };
};
