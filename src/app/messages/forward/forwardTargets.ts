import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { getThreadLastActivityTs } from '../../event-store/threads/useThreadLastActivityTs';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { getRoomActivityTimestamp } from '../../event-store/timeline/roomActivity';
import { hasActiveMindroomAgent } from '../../matrix/protocol/agentIdentity';
import { hasActiveRoomMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getThreadSummaryInfo, isUndecrypted } from '../../matrix/protocol/threadSummary';
import {
  canSendMessageInRoom,
  getEditedEvent,
  getLatestMessageContent,
  isEmojiRoom,
} from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';

export const isForwardTarget = (room: Room | null, userId: string): room is Room =>
  !!room &&
  isJoinedRoom(room) &&
  !room.isSpaceRoom() &&
  !isEmojiRoom(room) &&
  canSendMessageInRoom(room, userId);

// Federated agents can respond too. This is a consent check, not metadata trust.
export const hasActiveRoomAgentForForward = (
  room: Room | null | undefined,
  members = room?.getMembers() ?? []
): boolean =>
  !!room && (hasActiveRoomMindroomAgent(room, members) || hasActiveMindroomAgent(members));

export type ForwardTarget = {
  room: Room;
  name: string;
  dm: boolean;
  encrypted: boolean;
  blockedReason?: 'encrypted_to_plaintext';
};

export function getForwardTargets(
  mx: MatrixClient,
  roomIds: readonly string[],
  dmIds: ReadonlySet<string>,
  sourceEncrypted: boolean,
  query: string
): ForwardTarget[] {
  const userId = mx.getSafeUserId();
  const search = query.trim().toLowerCase();
  return roomIds
    .flatMap((id) => {
      const room = mx.getRoom(id);
      if (!isForwardTarget(room, userId)) return [];
      const name = room.name || id;
      if (
        ![name, room.getCanonicalAlias() ?? ''].some((value) =>
          value.toLowerCase().includes(search)
        )
      )
        return [];
      const encrypted = room.hasEncryptionStateEvent();
      const target: ForwardTarget = {
        room,
        name,
        dm: dmIds.has(id),
        encrypted,
        blockedReason: sourceEncrypted && !encrypted ? 'encrypted_to_plaintext' : undefined,
      };
      return [{ target, activity: getRoomActivityTimestamp(room) }];
    })
    .sort((a, b) => b.activity - a.activity || a.target.name.localeCompare(b.target.name))
    .map(({ target }) => target);
}

export function getForwardThreads(room: Room) {
  return room
    .getThreads()
    .flatMap((thread) => {
      if (!isConfirmedMatrixEventId(thread.id) || thread.rootEvent?.isRedacted()) return [];
      const root = thread.rootEvent;
      const content =
        root && !isUndecrypted(root)
          ? getLatestMessageContent(root, getEditedEvent(thread.id, root, thread.timelineSet))
          : undefined;
      return [
        {
          id: thread.id,
          title:
            (content && getThreadSummaryInfo(content)?.summaryText) ??
            getThreadMessagePreviewText(content),
          ts: getThreadLastActivityTs(room, thread.id) ?? 0,
        },
      ];
    })
    .sort((a, b) => b.ts - a.ts);
}
