import { useCallback, useState } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomThreadMode } from '../matrix/hooks/useRoomThreadMode';
import { getRoomThreadMode } from '../matrix/protocol/roomThreadMode';
import { canSendMessageInRoom } from '../matrix/room';
import { createSessionId, getActiveSession } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { isJoinedRoom } from '../navigation/routeVisibility';
import {
  isPendingLocalEchoThreadRoot,
  isThreadRouteReady,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';

type Append = (text: string) => boolean;

/** Only the room's main ThreadView can publish its own mounted composer's append command. */
export const useShownThreadComposer = (room: Room, threadId: string | undefined) => {
  const client = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const userId = client.getSafeUserId();
  const roomMode = useRoomThreadMode(room.roomId, !!threadId);
  const [mounted, setMounted] = useState<{ owner: object; append: Append }>();
  const mainThreadDraftRef = useCallback(
    (append: Append | null) => {
      if (!append || !threadId || !sessionId) return undefined;
      let live = true;
      const entry = {
        owner: mainThreadDraftRef,
        append: (text: string) =>
          live &&
          text.trim() !== '' &&
          getActiveSession()?.sessionId === sessionId &&
          client.getUserId() === userId &&
          isJoinedRoom(room) &&
          getRoomThreadMode(room) !== 'room' &&
          canSendMessageInRoom(room, userId) &&
          isThreadRouteReady(room, threadId) &&
          resolveCanonicalThreadRootId(room, threadId) === threadId &&
          !isPendingLocalEchoThreadRoot(room, threadId) &&
          append(text),
      };
      setMounted(entry);
      return () => {
        live = false;
        setMounted((current) => (current === entry ? undefined : current));
      };
    },
    [client, room, sessionId, threadId, userId]
  );
  const eligible =
    !!threadId &&
    !!sessionId &&
    sessionId === createSessionId(client.getHomeserverUrl(), userId) &&
    roomMode !== 'room' &&
    isJoinedRoom(room) &&
    canSendMessageInRoom(room, userId) &&
    !isPendingLocalEchoThreadRoot(room, threadId);
  const ref = eligible ? mainThreadDraftRef : undefined;
  return {
    mainThreadDraftRef: ref,
    appendToShownThread: mounted && mounted.owner === ref ? mounted.append : undefined,
  };
};
