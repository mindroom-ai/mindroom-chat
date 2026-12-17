import { parseMatrixToRoom, parseMatrixToRoomEvent } from '../../matrix/matrix-to';
import { isRoomAlias, isRoomId } from '../../matrix/matrix';
import { getHomeRoomPath, withSearchParam } from '../../routes/pathUtils';

export type JoinAddress = {
  roomIdOrAlias: string;
  viaServers?: string[];
  eventId?: string;
};

/**
 * Reads typed or pasted text as a room alias, a room ID, or a link to a room or event: matrix.to,
 * a `matrix:` URI or a link into this app, whatever else its query says (a thread, a tracking tag).
 */
export const parseJoinAddress = (value: string): JoinAddress | undefined => {
  const address = value.trim();
  if (isRoomAlias(address) || isRoomId(address)) return { roomIdOrAlias: address };
  const options = { allowExtraParams: true };
  return parseMatrixToRoomEvent(address, options) ?? parseMatrixToRoom(address, options);
};

export const getJoinedHomeRoomPath = (address: string, via?: string[], eventId?: string): string =>
  withSearchParam(getHomeRoomPath(address, eventId), {
    viaServers: via?.length ? via.join(',') : undefined,
  });
