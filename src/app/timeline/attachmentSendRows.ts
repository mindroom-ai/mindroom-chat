import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  relatedAttachmentIdentity,
  type CompleteAttachmentSend,
} from '../event-store/timeline/completeAttachmentSends';
import {
  getLinkedTimelines,
  getThreadTimelineEvents,
} from '../event-store/timeline/linkedTimelines';
import {
  hasAttachmentSendRowOwner,
  projectAttachmentSends,
  type RelatedAttachmentContext,
} from '../event-store/timeline/attachmentSendPresentation';
import { isThreadReplyEvent } from '../event-store/threads/threadUtils';
import { SUBMISSION_CONTENT_KEY, readSubmissionPart } from '../matrix/protocol/submission';

export type AttachmentSendRows = {
  byAnchor: ReadonlyMap<string, CompleteAttachmentSend>;
  anchorByTail: ReadonlyMap<string, string>;
  hiddenEventIds: ReadonlySet<string>;
};

export const EMPTY_ATTACHMENT_SEND_ROWS: AttachmentSendRows = {
  byAnchor: new Map(),
  anchorByTail: new Map(),
  hiddenEventIds: new Set(),
};

export const hiddenBeforeAttachmentSendFolding =
  (sends: AttachmentSendRows, isHiddenWithPastes: (event: MatrixEvent) => boolean) =>
  (event: MatrixEvent): boolean => {
    const id = event.getId() ?? '';
    return sends.hiddenEventIds.has(id) || (!sends.byAnchor.has(id) && isHiddenWithPastes(event));
  };

/** Room views that draw only roots can use children already available in the SDK thread. */
const loadedAttachmentSendChildren = (room: Room, anchor: MatrixEvent) => {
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
  orderedRows?: readonly MatrixEvent[]
): MatrixEvent[] | undefined => {
  if (!relatedContentKeys.length) return undefined;
  const times = new Map<string, Set<number>>();
  const roots = new Set<string>();
  for (const row of rows) {
    const identity = relatedAttachmentIdentity(row, relatedContentKeys);
    if (!identity) continue;
    const { sender, ts } = identity;
    if (!times.has(sender)) times.set(sender, new Set());
    times.get(sender)!.add(ts);
    if (row.threadRootId && row.threadRootId !== row.getId()) roots.add(row.threadRootId);
  }
  if (!times.size) return undefined;

  const matches = (event: MatrixEvent) => times.get(event.getSender() ?? '')?.has(event.getTs());
  // Prefer the full history projection's order, including replies retained only by Classic.
  const siblings = orderedRows?.filter(matches) ?? [];
  const roomSet = room.getUnfilteredTimelineSet();
  // The SDK registers segments in creation order, not history order.
  const timelines = new Set([
    ...getLinkedTimelines(roomSet.getLiveTimeline()),
    ...roomSet.getTimelines(),
  ]);
  for (const timeline of timelines) {
    for (const event of timeline.getEvents()) {
      if (!isThreadReplyEvent(event.getId() ?? '', event.threadRootId) && matches(event)) {
        siblings.push(event);
      }
    }
  }
  for (const id of roots) {
    const thread = room.getThread(id);
    if (thread) siblings.push(...getThreadTimelineEvents(thread).filter(matches));
  }
  return siblings;
};

export const attachmentSendRows = ({
  room,
  rows,
  relatedAttachments,
  loadedPeers,
  includeNativeChildren,
  timelineSet = room.getUnfilteredTimelineSet(),
  isHidden,
  keepIds,
  editingEventId,
  forksByPoint,
}: {
  room: Room;
  rows: readonly MatrixEvent[];
  relatedAttachments?: RelatedAttachmentContext;
  loadedPeers?: readonly MatrixEvent[];
  includeNativeChildren?: boolean;
  timelineSet?: EventTimelineSet;
  isHidden?: (event: MatrixEvent) => boolean;
  keepIds?: ReadonlySet<string>;
  editingEventId?: string;
  forksByPoint?: ReadonlyMap<string, unknown>;
}): AttachmentSendRows => {
  // Drawn related captions supply their edits; loaded peers still set the media order.
  const captions = loadedPeers?.length
    ? rows.filter((row) => {
        const original = row.getOriginalContent();
        return original.msgtype === 'm.text' && !Object.hasOwn(original, SUBMISSION_CONTENT_KEY);
      })
    : [];
  const children = includeNativeChildren
    ? rows.flatMap((row) => loadedAttachmentSendChildren(room, row) ?? [])
    : [];
  const events =
    loadedPeers?.length || children.length
      ? [...new Set([...captions, ...(loadedPeers ?? []), ...rows, ...children])]
      : rows;
  const { sends } = projectAttachmentSends(room, events, relatedAttachments, timelineSet);
  if (!sends.length) return EMPTY_ATTACHMENT_SEND_ROWS;

  const rowIds = new Set(rows.map((event) => event.getId()));
  const byAnchor = new Map<string, CompleteAttachmentSend>();
  const anchorByTail = new Map<string, string>();
  for (const send of sends) {
    const id = send.anchor.getId()!;
    if (!rowIds.has(id) || isHidden?.(send.anchor)) continue;
    const isRelated = send.anchor === send.caption;
    const tail = send.members.slice(1);
    const excluded = (event: MatrixEvent) => isHidden?.(event) || keepIds?.has(event.getId()!);
    if (
      !isRelated &&
      tail.some((event) => {
        const memberId = event.getId()!;
        return (
          excluded(event) ||
          forksByPoint?.has(memberId) ||
          hasAttachmentSendRowOwner(room, event, timelineSet, room.getThread(memberId)?.length ?? 0)
        );
      })
    )
      continue;
    const attached = isRelated
      ? tail.filter((event) => event.getId() !== editingEventId && !excluded(event))
      : tail;
    if (!attached.length) continue;
    byAnchor.set(
      id,
      attached.length === tail.length ? send : { ...send, members: [send.anchor, ...attached] }
    );
    attached.forEach((event) => anchorByTail.set(event.getId()!, id));
  }
  return byAnchor.size
    ? { byAnchor, anchorByTail, hiddenEventIds: new Set(anchorByTail.keys()) }
    : EMPTY_ATTACHMENT_SEND_ROWS;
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
