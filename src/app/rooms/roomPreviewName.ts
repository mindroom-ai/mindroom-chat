import { EventType, type Room } from 'matrix-js-sdk';
import { isRoomAlias, isRoomId } from '../matrix/matrix';

export const previewName = (name?: string): string | undefined => {
  const trimmed = name?.trim();
  return trimmed && !isRoomId(trimmed) ? name : undefined;
};

export const previewAlias = (alias?: string | null): string | undefined =>
  isRoomAlias(alias) ? (alias ?? undefined) : undefined;

/** A room's last known name or alias, never the SDK's placeholder for missing state. */
export const knownPreviewName = (room: Room | null): string | undefined =>
  (room?.name === 'Empty room' &&
  room.currentState?.getStateEvents(EventType.RoomName, '')?.getContent().name !== room.name
    ? undefined
    : previewName(room?.name)) ?? previewAlias(room?.getCanonicalAlias?.());
