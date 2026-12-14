// `@mindroom/client-sdk/matrix`, the client SDK's subpath for plugins that read the signed-in
// account's Matrix data (docs/client-plugins.md "matrix"): the account's client, a room's
// members as the app follows them and the names it shows for them, the app's answers to whether a
// MindRoom agent is among them and whether a user ID is an agent's, what a room lets a user do, and
// the URLs the app's media use.
// Like `/core` it only grows, and each addition raises CLIENT_PLUGIN_API_VERSION.
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useAgentTrustVersion } from '../app/matrix/hooks/useAgentTrustVersion';
import { useOptionalMatrixClient } from '../app/matrix/hooks/useMatrixClient';
import { getPowersLevelFromMatrixEvent, usePowerLevels } from '../app/matrix/hooks/usePowerLevels';
import { getRoomCreators, useRoomCreators } from '../app/matrix/hooks/useRoomCreators';
import { useRoomMembers } from '../app/matrix/hooks/useRoomMembers';
import {
  getRoomPermissionsAPI,
  useRoomPermissions as useAppRoomPermissions,
} from '../app/matrix/hooks/useRoomPermissions';
import { mxcUrlToHttp as appMxcUrlToHttp } from '../app/matrix/mediaUrl';
import { getStateEvent } from '../app/matrix/room';
import { StateEvent } from '../app/matrix/types/room';

import {
  hasActiveRoomMindroomAgent,
  isTrustedMindroomAgent,
} from '../app/matrix/protocol/agentTrustStore';

export { hasActiveRoomMindroomAgent, useAgentTrustVersion, useRoomMembers };

/** Passive silent-run snapshots (SDK v86), without opening a thread or loading history. */
export {
  getLoadedThreadSilentRuns,
  subscribeLoadedThreadSilentRuns,
  type LoadedThreadSilentRuns,
} from '../app/event-store/threads/loadedThreadSilentRuns';

/** Whether this room's viewing account can trust agent-authored metadata from `userId`. */
export const isRoomMindroomAgent = (room: Room, userId: unknown): boolean =>
  isTrustedMindroomAgent(userId, room.myUserId, room);

/** The answer `isRoomMindroomAgent` gives, rendered again when the room's agent trust changes. */
export const useRoomMindroomAgent = (room: Room | null | undefined, userId: unknown): boolean => {
  useAgentTrustVersion(room?.roomId);
  return !!room && isRoomMindroomAgent(room, userId);
};

/** Whether a trusted agent has joined or been invited, following membership and agent trust. */
export const useHasActiveRoomMindroomAgent = (room: Room | null | undefined): boolean => {
  const activeClient = useOptionalMatrixClient();
  const client = room?.client ?? activeClient;
  const members = useRoomMembers(client as MatrixClient, client && room ? room.roomId : undefined);
  // Keep the trust subscription alive through client disposal so it sees discovery revoked.
  useAgentTrustVersion(room?.roomId);
  return (
    !!room &&
    hasActiveRoomMindroomAgent(
      room,
      client?.getRoom?.(room.roomId) === room ? members : room.getMembers()
    )
  );
};

export { AuthenticatedImage } from '../app/avatars/AuthenticatedImage';
export { useMatrixClient } from '../app/matrix/hooks/useMatrixClient';
export { useMediaAuthentication } from '../app/matrix/hooks/useMediaAuthentication';
export { getMemberDisplayName } from '../app/matrix/room';
export {
  hasActiveMindroomAgent,
  isMindroomAgentUserId,
} from '../app/matrix/protocol/agentIdentity';

/**
 * What `room` lets a user do, as the app answers it from the room's power levels and, from room
 * version 12, its creators, who outrank every level; it answers again when either changes.
 */
export const useRoomPermissions = (room: Room) =>
  useAppRoomPermissions(useRoomCreators(room), usePowerLevels(room));

/**
 * What `room` lets a user do, the answer `useRoomPermissions(room)` gives, read once from the room's
 * current state, for code outside a component; read it again for a later answer.
 */
export const getRoomPermissions = (room: Room) => {
  const createEvent = getStateEvent(room, StateEvent.RoomCreate);
  return getRoomPermissionsAPI(
    createEvent ? getRoomCreators(createEvent) : new Set<string>(),
    getPowersLevelFromMatrixEvent(getStateEvent(room, StateEvent.RoomPowerLevels))
  );
};

/**
 * The HTTP URL of an `mxc://` URI as the app's own media use it, a thumbnail when a size is given;
 * pass `useMediaAuthentication()` as `useAuthentication` and render it with `AuthenticatedImage`.
 */
export const mxcUrlToHttp: (
  client: MatrixClient,
  mxcUrl: string,
  useAuthentication: boolean,
  width?: number,
  height?: number,
  method?: 'crop' | 'scale'
) => string | null = appMxcUrlToHttp;
