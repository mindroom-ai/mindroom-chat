import { createContext, useContext, useEffect, useMemo, useReducer } from 'react';
import { type MatrixEvent, MatrixEventEvent } from 'matrix-js-sdk';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  getPendingCostEdits,
  summarizeThreadConversationCost,
  type CostEditRelations,
  type ThreadConversationCost,
} from './threadConversationCost';

type ThreadConversationCostContext = {
  cost?: ThreadConversationCost;
  status?: 'loading' | 'failed' | 'unavailable';
  loadFullCost?: (options?: { force?: boolean }) => Promise<void>;
};
const Context = createContext<ThreadConversationCostContext | undefined>(undefined);

export const ThreadConversationCostProvider = Context.Provider;
export const useThreadConversationCost = () => useContext(Context);

type SummaryOptions = {
  historyComplete: boolean;
  getTimelineSet?: (event: MatrixEvent) => CostEditRelations | undefined;
  ignoredUserIds: ReadonlySet<string>;
  viewerId?: string;
};

export const useThreadConversationCostSummary = (
  events: readonly MatrixEvent[] | undefined,
  { historyComplete, getTimelineSet, ignoredUserIds, viewerId }: SummaryOptions
): ThreadConversationCost | undefined => {
  // An agent reply or its edit can decrypt after it arrives, so the sums are taken again then.
  const [decryptions, countDecryption] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const encrypted = new Set(
      (events ?? []).flatMap((event) => {
        if (!isMindroomAgentUserIdForViewer(event.getSender(), viewerId)) return [];
        return [event, ...getPendingCostEdits(event, getTimelineSet?.(event))].filter(
          isUnreadableYet
        );
      })
    );
    const decrypted = () => countDecryption();
    encrypted.forEach((event) => event.on(MatrixEventEvent.Decrypted, decrypted));
    return () => {
      encrypted.forEach((event) => event.off(MatrixEventEvent.Decrypted, decrypted));
    };
  }, [events, getTimelineSet, viewerId]);

  return useMemo(() => {
    // Sums again once an agent reply is readable.
    void decryptions;
    if (!events) return undefined;
    return summarizeThreadConversationCost(events, {
      historyComplete,
      getTimelineSet,
      ignoredUserIds,
      isTrustedSender: (userId) => isMindroomAgentUserIdForViewer(userId, viewerId),
    });
  }, [events, historyComplete, getTimelineSet, ignoredUserIds, viewerId, decryptions]);
};
