import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  planCompleteAttachmentSends,
  relatedAttachmentIdentity,
  type CompleteAttachmentSend,
} from '../event-store/timeline/completeAttachmentSends';
import { getThreadTimelineEvents } from '../event-store/timeline/linkedTimelines';
import { isThreadReplyEvent } from '../event-store/threads/threadUtils';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { SUBMISSION_CONTENT_KEY, readSubmissionPart } from '../matrix/protocol/submission';
import { getEventReactions } from '../matrix/room';

export type AttachmentSendRows = {
  byAnchor: ReadonlyMap<string, CompleteAttachmentSend>;
  hiddenEventIds: ReadonlySet<string>;
};

export const EMPTY_ATTACHMENT_SEND_ROWS: AttachmentSendRows = {
  byAnchor: new Map(),
  hiddenEventIds: new Set(),
};

export const hiddenBeforeAttachmentSendFolding =
  (sends: AttachmentSendRows, isHiddenWithPastes: (event: MatrixEvent) => boolean) =>
  (event: MatrixEvent): boolean => {
    const id = event.getId() ?? '';
    return sends.hiddenEventIds.has(id) || (!sends.byAnchor.has(id) && isHiddenWithPastes(event));
  };

/** Room views that draw only roots can use children already available in the SDK thread. */
export const loadedAttachmentSendChildren = (room: Room, anchor: MatrixEvent) => {
  const id = anchor.getId();
  if (!id || readSubmissionPart(anchor.getOriginalContent()[SUBMISSION_CONTENT_KEY])?.index !== 0)
    return undefined;
  const thread = room.getThread(id);
  return thread?.events ?? thread?.timeline;
};

/** Find peers without fetching history, visiting each loaded timeline at most once. */
export const loadedRoomAttachmentSiblings = (
  room: Room,
  rows: readonly MatrixEvent[],
  relatedContentKeys: readonly string[],
  includeThreads = false
): MatrixEvent[] | undefined => {
  if (!relatedContentKeys.length) return undefined;
  const times = new Map<string, Set<number>>();
  for (const row of rows) {
    const identity = relatedAttachmentIdentity(row, relatedContentKeys);
    if (!identity) continue;
    const { sender, ts } = identity;
    if (!times.has(sender)) times.set(sender, new Set());
    times.get(sender)!.add(ts);
  }
  if (!times.size) return undefined;

  const matches = (event: MatrixEvent) => times.get(event.getSender() ?? '')?.has(event.getTs());
  const siblings = room
    .getUnfilteredTimelineSet()
    .getTimelines()
    .flatMap((timeline) =>
      timeline
        .getEvents()
        .filter(
          (event) => !isThreadReplyEvent(event.getId() ?? '', event.threadRootId) && matches(event)
        )
    );
  if (includeThreads) {
    const roots = new Set(rows.flatMap((row) => row.threadRootId ?? []));
    for (const id of roots) {
      const thread = room.getThread(id);
      if (!thread) continue;
      for (const event of getThreadTimelineEvents(thread)) {
        if (matches(event)) siblings.push(event);
      }
    }
  }
  return siblings;
};

export const memberTimelineSet = (room: Room, event: MatrixEvent, fallback: EventTimelineSet) => {
  const root = event.threadRootId;
  return root && root !== event.getId()
    ? (room.getThread(root)?.timelineSet ?? fallback)
    : room.getUnfilteredTimelineSet();
};

export const attachmentSendRows = ({
  rows,
  loadedChildren,
  relatedContentKeys,
  extraEvents,
  getContent,
  isHidden,
  keepsRow,
  room,
}: {
  rows: readonly MatrixEvent[];
  relatedContentKeys?: readonly string[];
  extraEvents?: readonly MatrixEvent[];
  loadedChildren?: (anchor: MatrixEvent) => readonly MatrixEvent[] | undefined;
  getContent?: (event: MatrixEvent) => Record<string, unknown>;
  isHidden?: (event: MatrixEvent) => boolean;
  keepsRow?: (event: MatrixEvent) => boolean;
  room?: Room;
}): AttachmentSendRows => {
  const extra = loadedChildren && rows.flatMap((row) => loadedChildren(row) ?? []);
  const events =
    extra?.length || extraEvents?.length
      ? [...rows, ...(extra ?? []), ...(extraEvents ?? [])]
      : rows;
  const groups = planCompleteAttachmentSends(events, {
    relatedContentKeys,
    getContent,
    isAvailable: (event) =>
      !isHidden?.(event) && !(room && isKnownRedactedEventId(room, event.getId()!)),
  });
  if (!groups.length) return EMPTY_ATTACHMENT_SEND_ROWS;

  const rowIds = new Set(rows.map((event) => event.getId()));
  const byAnchor = new Map<string, CompleteAttachmentSend>();
  const hiddenEventIds = new Set<string>();
  for (const group of groups) {
    const id = group.anchor.getId()!;
    const tail = group.members.filter((event) => event !== group.anchor);
    if (!rowIds.has(id) || tail.some((event) => keepsRow?.(event))) continue;
    byAnchor.set(id, group);
    tail.forEach((event) => hiddenEventIds.add(event.getId()!));
  }
  return byAnchor.size ? { byAnchor, hiddenEventIds } : EMPTY_ATTACHMENT_SEND_ROWS;
};

/** Include a drawn anchor's members for gallery and paste matching, once each. */
export const expandAttachmentSendRows = (
  rows: readonly MatrixEvent[],
  sends: AttachmentSendRows
) => {
  if (sends.byAnchor.size === 0) return rows;
  return rows.flatMap((event) => {
    const id = event.getId() ?? '';
    if (sends.hiddenEventIds.has(id)) return [];
    return sends.byAnchor.get(id)?.members ?? event;
  });
};

/** Keep reactions, forks and independently started threads on their own addressable rows. */
export const ownsAttachmentSendRow = (
  room: Room,
  event: MatrixEvent,
  timelineSet: EventTimelineSet,
  pinned: ReadonlySet<string>,
  forks: ReadonlyMap<string, unknown>
): boolean => {
  const id = event.getId()!;
  const memberSet = memberTimelineSet(room, event, timelineSet);
  return (
    pinned.has(id) ||
    forks.has(id) ||
    (room.getThread(id)?.length ?? 0) > 0 ||
    !!getEventReactions(timelineSet, id)?.getRelations().length ||
    (memberSet !== timelineSet && !!getEventReactions(memberSet, id)?.getRelations().length)
  );
};
