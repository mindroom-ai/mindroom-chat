import { isRecord } from '../../lib/isRecord';
import { isEventId, isRoomId } from '../../lib/matrixIds';

export const FORWARD_SOURCE_KEY = 'io.mindroom.forward_source';

export type ForwardSourceRef = {
  room_id: string;
  event_id: string;
  thread_root_id?: string;
};

// A route segment must not contain controls or unpaired surrogates.
const invalidIdChars = /[\p{Cc}\p{Cs}]/u;
const isRoutableEventId = (id: unknown): id is string => isEventId(id) && !invalidIdChars.test(id);

export function readForwardSourceRef(raw: unknown): ForwardSourceRef | undefined {
  if (!isRecord(raw)) return undefined;
  const { room_id, event_id, thread_root_id } = raw;
  if (typeof room_id !== 'string' || !isRoomId(room_id) || invalidIdChars.test(room_id))
    return undefined;
  if (!isRoutableEventId(event_id)) return undefined;
  if (thread_root_id !== undefined && !isRoutableEventId(thread_root_id)) return undefined;
  return { room_id, event_id, ...(thread_root_id !== undefined && { thread_root_id }) };
}
