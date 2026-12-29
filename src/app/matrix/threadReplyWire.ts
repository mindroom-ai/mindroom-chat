import { RelationType, type IEvent, type Room, type Thread } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { isEventId } from '../lib/matrixIds';
import { isKnownRedactedEventId } from './eventRevision';

export const threadReplyKeys = ['latest_event', 'io.mindroom.latest_reply'] as const;

type WireReply = Partial<IEvent> & {
  event_id: string;
  sender: string;
  origin_server_ts: number;
  type: string;
  content: Record<string, unknown>;
};

const directlyRepliesTo = (content: unknown, root: string) => {
  const relation = isRecord(content) && content['m.relates_to'];
  return (
    isRecord(relation) && relation.rel_type === RelationType.Thread && relation.event_id === root
  );
};

/** The wire envelope can prove a reply exists, even when its content is unreadable. */
export const threadReplyWire = (room: Room, thread: Thread, candidate: unknown) => {
  if (!isRecord(candidate)) return undefined;
  const {
    event_id: id,
    type,
    sender,
    origin_server_ts: ts,
    content,
    room_id,
    state_key,
    unsigned,
  } = candidate;
  if (
    !isEventId(id) ||
    id === thread.id ||
    typeof type !== 'string' ||
    !type ||
    typeof sender !== 'string' ||
    !sender ||
    typeof ts !== 'number' ||
    !Number.isFinite(ts) ||
    (room_id !== undefined && room_id !== room.roomId) ||
    state_key !== undefined ||
    !directlyRepliesTo(content, thread.id) ||
    (isRecord(unsigned) && unsigned.redacted_because) ||
    isKnownRedactedEventId(room, id)
  )
    return undefined;
  const summary = thread.replyToEvent;
  const copies = [
    thread.findEventById?.(id),
    summary?.getId() === id ? summary : undefined,
    room.findEventById?.(id),
  ];
  if (
    copies.some(
      (event) =>
        event &&
        (event.isRedacted() ||
          event.isState() ||
          event.getSender() !== sender ||
          event.getWireType() !== type ||
          event.getTs() !== ts ||
          (event.getRoomId() !== undefined && event.getRoomId() !== room.roomId) ||
          !directlyRepliesTo(event.getWireContent(), thread.id))
    )
  )
    return undefined;
  return { raw: candidate as WireReply, copies };
};
