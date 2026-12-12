import type { EventTimeline, MatrixEvent, Room } from 'matrix-js-sdk';
import { getKnownThreadReplyCount } from './threadUtils';
import { isConfirmedMatrixEventId } from './threadRouteUtils';
import { isRecord } from '../../lib/isRecord';
import { isEventOrderedAfter, isSameSenderEditEvent } from '../../matrix/editEvent';
import { hasLongTextMetadata } from '../../matrix/protocol/longText';
import { readSubmissionMarker } from '../../matrix/protocol/submission';
import { isReadableEdit } from '../../matrix/room';

export type SubmissionGroup = {
  anchor: MatrixEvent;
  caption?: MatrixEvent;
  attachments: MatrixEvent[];
  members: MatrixEvent[];
};

const textTypes = new Set(['m.text', 'm.notice', 'm.emote']);
const fileTypes = new Set(['m.image', 'm.video', 'm.audio', 'm.file']);

export const submissionMember = (event: MatrixEvent) => {
  const marker = readSubmissionMarker(event);
  const id = event.getId();
  if (
    !marker ||
    !isConfirmedMatrixEventId(id) ||
    event.getType() !== 'm.room.message' ||
    event.isRedacted()
  )
    return;
  const roomId = event.getRoomId();
  const sender = event.getSender();
  if (!roomId || !sender || event.getContent().msgtype === 'm.bad.encrypted') return;
  const content = event.getOriginalContent();
  const msgtype: unknown = content.msgtype;
  const caption =
    hasLongTextMetadata(content) || (typeof msgtype === 'string' && textTypes.has(msgtype));
  if (!caption && (typeof msgtype !== 'string' || !fileTypes.has(msgtype))) return;
  const relation: unknown = event.getWireContent()['m.relates_to'] ?? content['m.relates_to'];
  const rel = isRecord(relation) ? relation : undefined;
  const threadId = rel?.rel_type === 'm.thread' ? rel.event_id : undefined;
  if (
    (rel?.rel_type && rel.rel_type !== 'm.thread') ||
    (rel?.rel_type === 'm.thread' && (typeof threadId !== 'string' || !threadId || threadId === id))
  )
    return;
  const reply = rel?.['m.in_reply_to'];
  const quote = isRecord(reply) && rel?.is_falling_back !== true ? reply.event_id : undefined;
  if (quote !== undefined && (typeof quote !== 'string' || !quote)) return;
  return { event, id, marker, roomId, sender, caption, threadId, quote };
};

type Member = NonNullable<ReturnType<typeof submissionMember>>;
export const isRoomSubmissionUpload = (event: MatrixEvent) => {
  const member = submissionMember(event);
  return !!member && !member.caption && !member.threadId;
};

const joinsRoot = (root: Member, child: Member) =>
  !root.caption &&
  !root.threadId &&
  child.threadId === root.id &&
  !child.quote &&
  child.roomId === root.roomId &&
  child.sender === root.sender &&
  child.marker.id === root.marker.id;

/** The first copy wins; callers put live events (including redactions) ahead of cached copies. */
export const distinctSubmissionEvents = (events: readonly (MatrixEvent | null | undefined)[]) => {
  const seen = new Set<string>();
  return events.filter((event): event is MatrixEvent => {
    const id = event?.getId();
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};

// An unsigned revision timestamp alone does not mean the edit is readable or was applied.
const displayedEdit = (event: MatrixEvent) => {
  const edit = event.replacingEvent?.();
  return edit && !edit.isRedacted() && isSameSenderEditEvent(event, edit) && isReadableEdit(edit)
    ? edit
    : undefined;
};

/** Redactions win across copies; otherwise prefer the newer displayed edit, keeping source order on ties. */
export const distinctNonRedactedSubmissionEvents = (
  events: readonly (MatrixEvent | null | undefined)[]
) => {
  const byId = new Map<string, MatrixEvent | null>();
  for (const event of events) {
    const id = event?.getId();
    if (!id || !event) continue;
    if (event.isRedacted?.()) byId.set(id, null);
    else {
      const previous = byId.get(id);
      if (previous === undefined) byId.set(id, event);
      else if (previous) {
        const edit = displayedEdit(event);
        const previousEdit = edit && displayedEdit(previous);
        if (edit && (!previousEdit || isEventOrderedAfter(edit, previousEdit))) byId.set(id, event);
      }
    }
  }
  return [...byId.values()].filter((event): event is MatrixEvent => event !== null);
};

/** Merge by ID and revision. Only detached copies may be inserted by sent time. */
export const mergeSubmissionEvidence = (
  placed: readonly MatrixEvent[],
  detached: readonly (MatrixEvent | null | undefined)[],
  detachedBefore?: (a: MatrixEvent, b: MatrixEvent) => boolean
): readonly MatrixEvent[] => {
  if (!detached.length) return placed;
  const copies = distinctNonRedactedSubmissionEvents([...placed, ...detached]);
  if (!detachedBefore) return copies;
  const placedIds = new Set(placed.map((event) => event.getId()));
  const extras = copies.filter((event) => !placedIds.has(event.getId()));
  extras.sort((a, b) => (detachedBefore(a, b) ? -1 : 1));
  const events: MatrixEvent[] = [];
  let next = 0;
  for (const event of copies) {
    if (!placedIds.has(event.getId())) continue;
    while (next < extras.length && detachedBefore(extras[next]!, event))
      events.push(extras[next++]!);
    events.push(event);
  }
  return [...events, ...extras.slice(next)];
};

/** Group in timeline order. The closing marker does not split manual retries from their send. */
export const planSubmissions = (
  events: readonly MatrixEvent[],
  segment: (event: MatrixEvent) => string | number | boolean | undefined = () => undefined
): SubmissionGroup[] => {
  const members = distinctSubmissionEvents(events).flatMap(
    (event) => submissionMember(event) ?? []
  );
  const byId = new Map(members.map((member) => [member.id, member]));
  const roots = new Map<string, Member>();
  for (const child of members) {
    const root = typeof child.threadId === 'string' ? byId.get(child.threadId) : undefined;
    if (root && joinsRoot(root, child) && segment(root.event) === segment(child.event)) {
      roots.set(child.id, root);
      roots.set(root.id, root);
    }
  }
  // After the first upload fails, the composer can send a room caption before retrying
  // the upload root. Only associate it when there is one matching root and no thread caption.
  const context = ({ roomId, sender, marker, event, threadId, quote }: Member) =>
    JSON.stringify([roomId, sender, marker.id, segment(event), threadId, quote]);
  const uploadRoots = new Map<string, Member | null>();
  const rootsWithCaption = new Set<Member>();
  for (const member of members) {
    const root = roots.get(member.id);
    if (root === member) {
      const key = context(member);
      uploadRoots.set(key, uploadRoots.has(key) ? null : member);
    } else if (root && member.caption) rootsWithCaption.add(root);
  }
  for (const member of members) {
    if (!member.caption || member.threadId) continue;
    const root = uploadRoots.get(context(member));
    if (root && !rootsWithCaption.has(root)) roots.set(member.id, root);
  }
  const groups = new Map<string, SubmissionGroup>();
  for (const member of members) {
    const { event, caption } = member;
    const root = roots.get(member.id);
    const key = root ? root.id : context(member);
    const group = groups.get(key) ?? { anchor: root?.event ?? event, members: [], attachments: [] };
    if (caption && group.caption) continue;
    if (caption) group.caption = event;
    else if (event === group.anchor) group.attachments.unshift(event);
    else group.attachments.push(event);
    group.members.push(event);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group) => {
    if (group.members.length < 2) return [];
    const { anchor, caption, attachments } = group;
    // A sole room upload can arrive after its caption without any children to establish its root.
    // Choose the upload as in the bridged case, without moving the members in transport order.
    if (anchor === caption && attachments.length === 1 && !byId.get(anchor.getId()!)!.threadId)
      group.anchor = attachments[0]!;
    return [group];
  });
};

/** Display-only companions of the anchor in its loaded room segment, never thread replies. */
export const createRoomSubmissionMemberLookup = (room: Room) => {
  const segments = new Map<EventTimeline, Map<string, MatrixEvent[]>>();
  return (root: MatrixEvent | undefined) => {
    if (!root || root.getRoomId?.() !== room.roomId || !isRoomSubmissionUpload(root)) return;
    const id = root.getId()!;
    const timeline = room.getUnfilteredTimelineSet?.().getTimelineForEvent?.(id);
    if (!timeline) return;
    let companions = segments.get(timeline);
    if (!companions) {
      companions = new Map();
      for (const { anchor, members } of planSubmissions(
        timeline.getEvents().filter((event) => !submissionMember(event)?.threadId)
      )) {
        companions.set(
          anchor.getId()!,
          members.filter(
            (event) =>
              event !== anchor &&
              (getKnownThreadReplyCount(event) ?? 0) <= 0 &&
              (room.getThread(event.getId()!)?.length ?? 0) <= 0
          )
        );
      }
      segments.set(timeline, companions);
    }
    return companions.get(id);
  };
};

export const getSubmissionCaption = (members: readonly MatrixEvent[] | undefined) =>
  members?.find((event) => submissionMember(event)?.caption);

export const getRoomSubmissionPeerAnchors = (
  room: Room,
  roots: ReadonlyMap<string, MatrixEvent> | undefined,
  pinnedIds: readonly string[] = []
) => {
  const anchors = new Map<string, string>();
  if (!roots?.size) return anchors;
  const membersFor = createRoomSubmissionMemberLookup(room);
  for (const [anchorId, event] of roots) {
    for (const member of membersFor(event) ?? []) {
      const id = member.getId()!;
      if (roots.has(id) && !pinnedIds.includes(id)) anchors.set(id, anchorId);
    }
  }
  return anchors;
};

export const getRootSubmissionGroup = (
  root: MatrixEvent | undefined,
  replies: readonly MatrixEvent[]
) => {
  if (!root) return undefined;
  const parent = submissionMember(root);
  if (!parent || parent.caption || parent.threadId) return undefined;
  const children = distinctSubmissionEvents(replies).filter((event) => {
    const child = submissionMember(event);
    return !!child && joinsRoot(parent, child);
  });
  return planSubmissions([root, ...children])[0];
};

export const getRootSubmissionChildren = (
  root: MatrixEvent | undefined,
  replies: readonly MatrixEvent[]
) => getRootSubmissionGroup(root, replies)?.members.filter((event) => event !== root) ?? [];
