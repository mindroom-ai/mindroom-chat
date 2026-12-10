import { useCallback, useSyncExternalStore } from 'react';
import { getAgentTrustVersion, subscribeAgentTrust } from '../protocol/agentTrustStore';

/** Changes when trusted sender classification in this room (or any room, if omitted) can change. */
export const useAgentTrustVersion = (roomId?: string): number => {
  const read = useCallback(() => getAgentTrustVersion(roomId), [roomId]);
  return useSyncExternalStore(subscribeAgentTrust, read, read);
};
