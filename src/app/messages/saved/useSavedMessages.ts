import { useCallback, useState, useSyncExternalStore } from 'react';
import { ClientEvent, Method, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  applySavedDelta,
  createSavedDelta,
  parseSavedMessages,
  SAVED_MESSAGES_EVENT,
  SavedMessagesError,
  serializeSavedMutation,
  type SavedDelta,
  type SavedMessage,
} from './savedMessages';

const readFresh = async (mx: MatrixClient): Promise<unknown> => {
  try {
    // The SDK's getAccountDataFromServer can answer from its sync cache.
    return await mx.http.authedRequest<unknown>(
      Method.Get,
      `/user/${encodeURIComponent(mx.getSafeUserId())}/account_data/${SAVED_MESSAGES_EVENT}`
    );
  } catch (error) {
    if ((error as { errcode?: string } | null)?.errcode === 'M_NOT_FOUND') return undefined;
    throw error;
  }
};

function createStore(mx: MatrixClient) {
  const listeners = new Set<() => void>();
  const pending = new Map<string, SavedDelta>();
  let lastSeen = mx.getAccountData(SAVED_MESSAGES_EVENT as never);
  let confirmed = parseSavedMessages(lastSeen?.getContent());
  let snapshot = confirmed;
  let ids = new Set(snapshot.items.map(({ event_id }) => event_id));
  let queue = Promise.resolve();
  const publish = () => {
    let { items } = confirmed;
    if (!confirmed.unsupportedVersion) {
      for (const delta of pending.values()) items = applySavedDelta(items, delta);
    }
    snapshot = { items, unsupportedVersion: confirmed.unsupportedVersion };
    ids = new Set(items.map(({ event_id }) => event_id));
    listeners.forEach((listener) => listener());
  };
  const onAccountData = (event: MatrixEvent) => {
    if (event.getType() !== SAVED_MESSAGES_EVENT || event === lastSeen) return;
    lastSeen = event;
    confirmed = parseSavedMessages(event.getContent());
    publish();
  };
  const mutate = async (reference: Omit<SavedMessage, 'saved_at'>) => {
    if (confirmed.unsupportedVersion) throw new SavedMessagesError('unsupportedVersion');
    if (pending.has(reference.event_id)) return;
    const delta = createSavedDelta(reference, ids.has(reference.event_id));
    pending.set(reference.event_id, delta);
    const task = queue.then(async () => {
      try {
        let fresh;
        for (let attempt = 0; ; attempt += 1) {
          const beforeGet = confirmed;
          fresh = parseSavedMessages(await readFresh(mx));
          if (confirmed.unsupportedVersion && !fresh.unsupportedVersion)
            throw new SavedMessagesError('unsupportedVersion');
          // Retry an overlapping sync without waiting indefinitely for a quiet interval.
          if (confirmed === beforeGet || fresh.unsupportedVersion || attempt >= 2) break;
        }
        confirmed = fresh;
        const next = serializeSavedMutation(fresh, delta);
        await mx.setAccountDataRaw(SAVED_MESSAGES_EVENT as never, next as never);
        if (confirmed === fresh) confirmed = { items: next.items, unsupportedVersion: false };
      } finally {
        pending.delete(reference.event_id);
        publish();
      }
    });
    queue = task.catch(() => undefined);
    publish();
    return task;
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        mx.on(ClientEvent.AccountData, onAccountData);
        const current = mx.getAccountData(SAVED_MESSAGES_EVENT as never);
        if (current) onAccountData(current);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) mx.removeListener(ClientEvent.AccountData, onAccountData);
      };
    },
    getSnapshot: () => snapshot,
    has: (eventId: string) => ids.has(eventId),
    isPending: (eventId?: string) => eventId !== undefined && pending.has(eventId),
    mutate,
  };
}

const stores = new WeakMap<MatrixClient, ReturnType<typeof createStore>>();
export function getSavedMessagesStore(mx: MatrixClient) {
  const existing = stores.get(mx);
  if (existing) return existing;
  const store = createStore(mx);
  stores.set(mx, store);
  return store;
}

export function useSavedMessageItems() {
  const store = getSavedMessagesStore(useMatrixClient());
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useIsMessageSaved(eventId: string) {
  const store = getSavedMessagesStore(useMatrixClient());
  const getSnapshot = useCallback(() => store.has(eventId), [store, eventId]);
  return useSyncExternalStore(store.subscribe, getSnapshot);
}

export function useIsMessageSavePending(eventId?: string) {
  const store = getSavedMessagesStore(useMatrixClient());
  const getPending = useCallback(() => store.isPending(eventId), [store, eventId]);
  return useSyncExternalStore(store.subscribe, getPending);
}

export function useToggleSaveMessage(eventId?: string) {
  const store = getSavedMessagesStore(useMatrixClient());
  const pending = useIsMessageSavePending(eventId);
  const [failure, setFailure] = useState<{
    store: typeof store;
    code: SavedMessagesError['code'] | 'network';
  }>();
  const toggleSave = async (reference: Omit<SavedMessage, 'saved_at'>) => {
    setFailure(undefined);
    try {
      await store.mutate(reference);
      return true;
    } catch (error) {
      setFailure({ store, code: error instanceof SavedMessagesError ? error.code : 'network' });
      return false;
    }
  };
  return { toggleSave, pending, error: failure?.store === store ? failure.code : undefined };
}
