import { createContext, useContext, useEffect, useMemo, useReducer } from 'react';
import { MatrixEvent, MatrixEventEvent, type EventTimelineSet } from 'matrix-js-sdk';
import { getPendingEdits } from '../../matrix/room';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  summarizeThreadConversationCost,
  type ThreadConversationCost,
} from './threadConversationCost';
import type { ThreadSummaryHistory } from './threadSummaryTimeline';

type LoadFullCost = () => Promise<{
  cost: ThreadConversationCost | undefined;
  failed: boolean;
  unavailable?: boolean;
}>;
type ThreadConversationCostContext = { cost?: ThreadConversationCost; loadFullCost?: LoadFullCost };
const Context = createContext<ThreadConversationCostContext | undefined>(undefined);

export const ThreadConversationCostProvider = Context.Provider;

/**
 * Reply costs and tokens of the open thread, for Reply details; undefined outside a thread or when
 * no reply carries either. A summary is no evidence of spend: an unpriced thread has tokens only.
 */
export const useThreadConversationCost = () => useContext(Context)?.cost;
export const useThreadConversationCostLoader = () => useContext(Context)?.loadFullCost;

type SummaryOptions = {
  history: ThreadSummaryHistory;
  /** The content an event's row shows, after its latest edit; keep it stable. */
  getContent?: (event: MatrixEvent) => Record<string, unknown>;
  getTimelineSet?: (event: MatrixEvent) => EventTimelineSet | undefined;
  ignoredUserIds: ReadonlySet<string>;
  viewerId?: string;
};

export const useThreadConversationCostSummary = (
  events: readonly MatrixEvent[] | undefined,
  { history, getContent, getTimelineSet, ignoredUserIds, viewerId }: SummaryOptions
): ThreadConversationCost | undefined => {
  // An agent reply or its edit can decrypt after it arrives, so the sums are taken again then.
  const [decryptions, countDecryption] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const encrypted = new Set(
      (events ?? []).flatMap((event) => {
        if (!isMindroomAgentUserIdForViewer(event.getSender(), viewerId)) return [];
        return [
          event,
          ...getPendingEdits(event.getId() ?? '', event, getTimelineSet?.(event)),
        ].filter(isUnreadableYet);
      })
    );
    const decrypted = () => countDecryption();
    encrypted.forEach((event) => event.on(MatrixEventEvent.Decrypted, decrypted));
    return () => {
      encrypted.forEach((event) => event.off(MatrixEventEvent.Decrypted, decrypted));
    };
  }, [events, getTimelineSet, viewerId]);

  const { sdkLoaded, canPaginateBack, hasMoreCachedBack, prefixComplete } = history;
  return useMemo(() => {
    // Sums again once an agent reply is readable.
    void decryptions;
    if (!events) return undefined;
    return summarizeThreadConversationCost(events, {
      history: { sdkLoaded, canPaginateBack, hasMoreCachedBack, prefixComplete },
      getContent,
      getTimelineSet,
      ignoredUserIds,
      isTrustedSender: (userId) => isMindroomAgentUserIdForViewer(userId, viewerId),
    });
  }, [
    events,
    sdkLoaded,
    canPaginateBack,
    hasMoreCachedBack,
    prefixComplete,
    getContent,
    getTimelineSet,
    ignoredUserIds,
    viewerId,
    decryptions,
  ]);
};
