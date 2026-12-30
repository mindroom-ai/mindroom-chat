import { isEventId, isRoomId } from '../../lib/matrixIds';

/**
 * Content key on a fork's root: the parent thread's root, the cutoff message, and the parent room
 * ID for a cross-room fork, optionally marked as a side question.
 */
export const THREAD_FORK_KEY = 'io.mindroom.fork';

export type ThreadForkRef = { roomId?: string; threadId: string; eventId: string; kind?: 'side' };

export const parseThreadForkRef = (content: unknown): ThreadForkRef | undefined => {
  if (typeof content !== 'object' || content === null) return undefined;
  const raw = (content as Record<string, unknown>)[THREAD_FORK_KEY];
  if (typeof raw !== 'object' || raw === null) return undefined;
  const {
    room_id: roomId,
    thread_id: threadId,
    event_id: eventId,
    kind,
  } = raw as Record<string, unknown>;
  if (roomId !== undefined && (typeof roomId !== 'string' || !isRoomId(roomId))) return undefined;
  if (!isEventId(threadId) || !isEventId(eventId)) return undefined;
  return {
    ...(roomId !== undefined && { roomId }),
    threadId,
    eventId,
    ...(kind === 'side' && { kind }),
  };
};
