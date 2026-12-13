import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  planCompleteAttachmentSends,
  type CompleteAttachmentSend,
} from '../event-store/timeline/completeAttachmentSends';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { SUBMISSION_CONTENT_KEY, readSubmissionPart } from '../matrix/protocol/submission';
import { getEventReactions } from '../matrix/room';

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
export const loadedAttachmentSendChildren = (room: Room, anchor: MatrixEvent) => {
  const id = anchor.getId();
  if (!id || readSubmissionPart(anchor.getOriginalContent()[SUBMISSION_CONTENT_KEY])?.index !== 0)
    return undefined;
  const thread = room.getThread(id);
  return thread?.events ?? thread?.timeline;
};

export const attachmentSendRows = ({
  rows,
  loadedChildren,
  getContent,
  isHidden,
  keepsRow,
  room,
}: {
  rows: readonly MatrixEvent[];
  loadedChildren?: (anchor: MatrixEvent) => readonly MatrixEvent[] | undefined;
  getContent?: (event: MatrixEvent) => Record<string, unknown>;
  isHidden?: (event: MatrixEvent) => boolean;
  keepsRow?: (event: MatrixEvent) => boolean;
  room?: Room;
}): AttachmentSendRows => {
  const extra = loadedChildren && rows.flatMap((row) => loadedChildren(row) ?? []);
  const groups = planCompleteAttachmentSends(extra?.length ? [...rows, ...extra] : rows, {
    getContent,
    isAvailable: (event) =>
      !isHidden?.(event) && !(room && isKnownRedactedEventId(room, event.getId()!)),
  });
  if (!groups.length) return EMPTY_ATTACHMENT_SEND_ROWS;

  const rowIds = new Set(rows.map((event) => event.getId()));
  const byAnchor = new Map<string, CompleteAttachmentSend>();
  const anchorByTail = new Map<string, string>();
  for (const group of groups) {
    const id = group.anchor.getId()!;
    const tail = group.members.slice(1);
    if (!rowIds.has(id) || tail.some((event) => keepsRow?.(event))) continue;
    byAnchor.set(id, group);
    tail.forEach((event) => anchorByTail.set(event.getId()!, id));
  }
  return byAnchor.size
    ? { byAnchor, anchorByTail, hiddenEventIds: new Set(anchorByTail.keys()) }
    : EMPTY_ATTACHMENT_SEND_ROWS;
};

/** A folded child still takes edits from the set that owns it. */
export const attachmentSendMemberTimelineSet = (
  room: Room,
  event: MatrixEvent,
  fallback: EventTimelineSet
) => {
  const root = event.threadRootId;
  return (
    (root && root !== event.getId() ? room.getThread(root)?.timelineSet : undefined) ?? fallback
  );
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
  const parentId = event.threadRootId;
  const parentSet = parentId && parentId !== id ? room.getThread(parentId)?.timelineSet : undefined;
  return (
    pinned.has(id) ||
    forks.has(id) ||
    (room.getThread(id)?.length ?? 0) > 0 ||
    !!getEventReactions(timelineSet, id)?.getRelations().length ||
    (!!parentSet && !!getEventReactions(parentSet, id)?.getRelations().length)
  );
};
