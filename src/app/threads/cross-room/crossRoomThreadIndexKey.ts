const KEY_SEPARATOR = '\u0000';

export const getCrossRoomThreadIndexKey = (roomId: string, threadRootId: string): string =>
  `${roomId}${KEY_SEPARATOR}${threadRootId}`;

export const parseCrossRoomThreadIndexKey = (
  key: string
): { roomId: string; threadRootId: string } | undefined => {
  const separatorIndex = key.indexOf(KEY_SEPARATOR);
  if (separatorIndex <= 0 || separatorIndex >= key.length - 1) return undefined;

  return {
    roomId: key.slice(0, separatorIndex),
    threadRootId: key.slice(separatorIndex + KEY_SEPARATOR.length),
  };
};
