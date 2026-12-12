// Room versions from 12 on (and the hydra test version) make the room's creators privileged:
// they outrank every power level and cannot be demoted.
const PRIVILEGED_CREATOR_ROOM_VERSIONS = new Set(['org.matrix.hydra.11']);

const roomVersionHasPrivilegedCreators = (roomVersion: string | undefined): boolean => {
  if (!roomVersion) return false;
  if (PRIVILEGED_CREATOR_ROOM_VERSIONS.has(roomVersion)) return true;
  return /^\d+$/.test(roomVersion) && Number(roomVersion) >= 12;
};

/**
 * The privileged creators of a room from its `m.room.create` event: the sender plus
 * `additional_creators`. Empty for room versions without privileged creators.
 */
export const readRoomCreators = (
  content: Record<string, unknown>,
  sender?: string
): Set<string> => {
  const roomVersion = typeof content.room_version === 'string' ? content.room_version : '1';
  const creators = new Set<string>();
  if (!roomVersionHasPrivilegedCreators(roomVersion)) return creators;

  if (sender) creators.add(sender);
  const additional: unknown = content.additional_creators;
  if (Array.isArray(additional)) {
    additional.forEach((userId) => {
      if (typeof userId === 'string') creators.add(userId);
    });
  }
  return creators;
};
