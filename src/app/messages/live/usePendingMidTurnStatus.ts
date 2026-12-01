import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { getLiveReplyStore } from './liveReplyStore';

export function usePendingMidTurnStatus(
  mx: MatrixClient,
  { roomId }: Room,
  eventId: string,
  enabled: boolean
): LivePendingMidTurnState | undefined {
  const store = getLiveReplyStore(mx);
  const subscribe = useCallback(
    (onChange: () => void) =>
      enabled ? store.subscribePendingMidTurn(roomId, eventId, onChange) : () => undefined,
    [enabled, eventId, roomId, store]
  );
  return useSyncExternalStore(subscribe, () => {
    const entry = enabled ? store.getPendingMidTurn(roomId, eventId) : undefined;
    return entry && isMindroomAgentUserIdForViewer(entry.sender, mx.getUserId() ?? undefined)
      ? entry.state
      : undefined;
  });
}
