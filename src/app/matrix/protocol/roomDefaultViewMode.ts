import type { Room } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';

/** Shared presentation default, at the empty state key. Classic is a personal choice only. */
export const ROOM_DEFAULT_VIEW_MODE_EVENT = 'io.mindroom.default_view_mode';

export type RoomDefaultViewMode = 'compact' | 'threaded';

export const getRoomDefaultViewMode = (
  room: Room | null | undefined
): RoomDefaultViewMode | undefined => {
  const content: unknown = room?.currentState
    ?.getStateEvents(ROOM_DEFAULT_VIEW_MODE_EVENT, '')
    ?.getContent();
  if (!isRecord(content)) return undefined;
  const { mode } = content;
  return mode === 'compact' || mode === 'threaded' ? mode : undefined;
};
