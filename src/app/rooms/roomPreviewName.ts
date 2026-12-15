import type { Room } from 'matrix-js-sdk';
import { isRoomAlias, isRoomId } from '../matrix/matrix';

export const previewName = (name?: string): string | undefined =>
  name?.trim() && !isRoomId(name) && name !== 'Empty room' ? name : undefined;

/** A room's address or last known name, never the SDK's placeholder for missing state. */
export const knownPreviewName = (room: Room | null): string | undefined => {
  const alias = room?.getCanonicalAlias?.();
  return isRoomAlias(alias) ? (alias ?? undefined) : previewName(room?.name);
};
