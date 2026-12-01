import { useCallback, useSyncExternalStore } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { getStreamStatusFromContent } from '../../matrix/protocol/aiRun';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { getLiveReplyStore } from './liveReplyStore';
import { getLatestReplyContent } from './useLiveReplyContent';

export function usePendingMidTurnStatus(
  mx: MatrixClient,
  room: Room,
  eventId: string,
  enabled: boolean
): LivePendingMidTurnState | undefined {
  const store = getLiveReplyStore(mx);
  const { roomId } = room;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!enabled) return () => undefined;
      let replyId: string | undefined;
      const refresh = (event: MatrixEvent) => {
        if (event.getRoomId() !== roomId) return;
        if (event.getId() === replyId || event.getAssociatedId() === replyId) onChange();
      };
      const watchReply = (watch: boolean) => {
        const method = watch ? 'on' : 'removeListener';
        room[method](RoomEvent.Timeline, refresh);
        room[method](RoomEvent.Redaction, refresh);
        mx[method](MatrixEventEvent.Replaced, refresh);
        mx[method](MatrixEventEvent.Decrypted, refresh);
      };
      const syncReply = () => {
        const next = store.getPendingMidTurn(roomId, eventId)?.replyEventId;
        if (!!next !== !!replyId) watchReply(!!next);
        replyId = next;
      };
      const unsubscribe = store.subscribePendingMidTurn(roomId, eventId, () => {
        syncReply();
        onChange();
      });
      syncReply();
      return () => {
        unsubscribe();
        if (replyId) watchReply(false);
      };
    },
    [enabled, eventId, mx, room, roomId, store]
  );
  return useSyncExternalStore(subscribe, () => {
    const entry = enabled ? store.getPendingMidTurn(roomId, eventId) : undefined;
    if (!entry || !isMindroomAgentUserIdForViewer(entry.sender, mx.getUserId() ?? undefined)) {
      return undefined;
    }
    const reply = room.findEventById(entry.replyEventId);
    if (reply) {
      if (reply.isRedacted() || reply.getSender() !== entry.sender) return undefined;
      const status = getStreamStatusFromContent(getLatestReplyContent(room, reply));
      if (status !== 'pending' && status !== 'streaming') return undefined;
    }
    return entry.state;
  });
}
