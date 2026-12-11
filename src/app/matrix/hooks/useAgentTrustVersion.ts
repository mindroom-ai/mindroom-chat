import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getAgentTrustVersion, subscribeAgentTrust } from '../protocol/agentTrustStore';

/** Changes when trusted sender classification in this room (or any room, if omitted) can change. */
export const useAgentTrustVersion = (roomId?: string, client?: MatrixClient): number => {
  const read = useCallback(() => getAgentTrustVersion(roomId), [roomId]);
  const subscribe = useCallback(
    (listener: () => void) => subscribeAgentTrust(listener, client),
    [client]
  );
  return useSyncExternalStore(subscribe, read, read);
};
