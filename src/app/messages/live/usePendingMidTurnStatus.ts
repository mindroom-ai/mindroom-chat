import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { getLiveReplyStore } from './liveReplyStore';

export function usePendingMidTurnStatus(
  mx: MatrixClient,
  roomId: string,
  eventIds: readonly string[]
): LivePendingMidTurnState | undefined {
  const store = getLiveReplyStore(mx);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const cleanups = eventIds.map((id) => store.subscribePendingMidTurn(roomId, id, onChange));
      return () => cleanups.forEach((cleanup) => cleanup());
    },
    [eventIds, roomId, store]
  );
  return useSyncExternalStore(subscribe, () => {
    let state: LivePendingMidTurnState | undefined;
    for (const id of eventIds) {
      const pending = store.getPendingMidTurn(roomId, id);
      if (pending === 'steering') return pending;
      state ??= pending;
    }
    return state;
  });
}
