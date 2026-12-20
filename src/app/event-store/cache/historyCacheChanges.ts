import { isRecord } from '../../lib/isRecord';

export type HistoryCacheChange = {
  roomId: string;
  ids: string[] | null;
  removed?: string[];
  confirmed?: string[];
};
type Listener = (change: HistoryCacheChange) => void;
const listeners = new Map<string, Set<Listener>>();
let channel: BroadcastChannel | undefined;
const deliver = (sessionId: string, change: HistoryCacheChange) =>
  listeners.get(sessionId)?.forEach((listener) => {
    try {
      listener(change);
    } catch {
      /* Optional readers cannot interrupt the committed write. */
    }
  });

export const subscribeHistoryCacheChanges = (sessionId: string, listener: Listener) => {
  const group = listeners.get(sessionId) ?? new Set();
  group.add(listener);
  listeners.set(sessionId, group);
  const safeIds = (value: unknown) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : undefined;
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel('mindroom-cache-history');
    } catch {
      /* Local reads remain available. */
    }
    if (channel)
      channel.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (
          isRecord(data) &&
          typeof data.sessionId === 'string' &&
          typeof data.roomId === 'string' &&
          (data.ids === null ||
            (Array.isArray(data.ids) && data.ids.every((id) => typeof id === 'string')))
        )
          deliver(data.sessionId, {
            roomId: data.roomId,
            ids: data.ids,
            removed: safeIds(data.removed),
            confirmed: safeIds(data.confirmed),
          });
      };
  }
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(sessionId);
    if (!listeners.size) {
      channel?.close();
      channel = undefined;
    }
  };
};

/** Only identifiers cross tabs, and only after the transaction has committed. */
export const notifyHistoryCacheChange = (
  sessionId: string,
  roomId: string,
  ids: string[] | null,
  removed?: string[],
  confirmed?: string[]
) => {
  if (ids?.length === 0 && !confirmed?.length) return;
  const message = { sessionId, roomId, ids, removed, confirmed };
  deliver(sessionId, message);
  try {
    if (channel) channel.postMessage(message);
    else if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      const outgoing = new BroadcastChannel('mindroom-cache-history');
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
