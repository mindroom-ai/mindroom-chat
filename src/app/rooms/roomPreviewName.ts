import type { Room } from 'matrix-js-sdk';
import { isRoomAlias, isRoomId } from '../matrix/matrix';

export const previewName = (name?: string): string | undefined =>
  name?.trim() && !isRoomId(name) && name !== 'Empty room' ? name : undefined;

/** A room's last known name or alias, never the SDK's placeholder for missing state. */
export const knownPreviewName = (room: Room | null): string | undefined => {
  const alias = room?.getCanonicalAlias?.();
  return previewName(room?.name) ?? (isRoomAlias(alias) ? (alias ?? undefined) : undefined);
};
