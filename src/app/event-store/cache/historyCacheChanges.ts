export type HistoryCacheChange = {
  roomId: string;
  ids: string[] | null;
  removed?: string[];
  coverageChanged?: boolean;
  plaintextScrub?: boolean;
  membershipLost?: boolean;
};
export type HistoryCacheMessage = HistoryCacheChange & { sessionId: string };

export type HistoryCacheChangeListener = (change: HistoryCacheChange) => void;
export const HISTORY_CACHE_CHANNEL = 'mindroom-cache-history';

type Publisher = (message: HistoryCacheMessage) => boolean;

// The signed-in reader delivers changes locally before posting to its channel.
// Startup writers still publish when no reader exists in their tab.
let publish: Publisher | undefined;
export const setHistoryCacheChangePublisher = (next: Publisher) => {
  publish = next;
};

/** Only identifiers cross tabs, and only after the transaction has committed. */
export const notifyHistoryCacheChange = (sessionId: string, change: HistoryCacheChange) => {
  if (change.ids?.length === 0 && !change.coverageChanged && !change.removed?.length) return;
  const message = { sessionId, ...change };
  try {
    if (publish?.(message)) return;
    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      const outgoing = new BroadcastChannel(HISTORY_CACHE_CHANNEL);
      try {
        outgoing.postMessage(message);
      } finally {
        outgoing.close();
      }
    }
  } catch {
    /* A restricted browsing context may not support cross-tab notifications. */
  }
};
