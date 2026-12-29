import { useRoomAliasDirectory } from '../matrix/hooks/useRoomAliasDirectory';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId, isRoomAlias } from '../matrix/matrix';

export const resolveKnownRoomId = (
  mx: ReturnType<typeof useMatrixClient>,
  roomIdOrAlias: string | undefined
): string | undefined => {
  if (!roomIdOrAlias) return undefined;
  if (!isRoomAlias(roomIdOrAlias)) return roomIdOrAlias;
  return getCanonicalAliasRoomId(mx, roomIdOrAlias);
};

export const useResolvedRoomIdOrAlias = (roomIdOrAlias: string | undefined) => {
  const mx = useMatrixClient();
  const knownRoomId = resolveKnownRoomId(mx, roomIdOrAlias);
  const alias = isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const directory = useRoomAliasDirectory(alias, !knownRoomId);
  const serverRoomId = directory.data?.answer?.room_id;

  return {
    roomId: serverRoomId ?? knownRoomId,
    serverRoomId,
    isResolvingAlias: !!alias && !knownRoomId && directory.isPending,
  };
};
