import { useEffect } from 'react';
import { useStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { getLocalStorageItem, setLocalStorageItem } from '../../lib/state/atomWithLocalStorage';
import { bindRoamingAccountData } from '../../matrix/hooks/bindRoamingAccountData';
import {
  SAVED_THREAD_VIEWS_PENDING_STORAGE_KEY_PREFIX,
  savedThreadViewsCacheStorageKey,
  savedThreadViewsPendingStorageKey,
  savedThreadViewsStorageKey,
} from '../../preferences/accountStorageKeys';
import { deserializeThreadFilterState } from './roomThreadOverviewModel';
import {
  SAVED_THREAD_VIEWS_EVENT_TYPE,
  SAVED_THREAD_VIEWS_VERSION,
  canonicalFilterMatchKey,
  loadLegacySavedThreadViews,
  mergeSavedThreadViews,
  pendingSavedThreadViewsAtom,
  readSavedThreadViewEdits,
  readSavedThreadViews,
  sameSavedThreadViewEdit,
  savedThreadViewsAccountAtom,
  setSavedThreadViewsAwaitingEcho,
  type SavedThreadViewEdits,
  type SavedThreadViewsMap,
  type StoredSavedThreadView,
} from './savedThreadViews';

const signature = ({ name, state }: StoredSavedThreadView): string =>
  JSON.stringify([
    name,
    canonicalFilterMatchKey(deserializeThreadFilterState(state), {
      grouped: false,
      hasMindroomAgents: true,
    }),
  ]);

export const bindSavedThreadViews = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>
): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  let account = { userId, views: {}, legacyViews: loadLegacySavedThreadViews(userId) };
  let migration: { ids: string[]; accepted: boolean } | undefined;
  const ownsAccount = () => store.get(savedThreadViewsAccountAtom) === account;
  const publish = (views: SavedThreadViewsMap, canRetire: boolean) => {
    const retire = canRetire && migration?.ids.every((id) => Object.hasOwn(views, id));
    if (retire) {
      setLocalStorageItem(savedThreadViewsStorageKey(userId), undefined);
      migration = undefined;
    }
    account = { userId, views, legacyViews: retire ? {} : account.legacyViews };
    store.set(savedThreadViewsAccountAtom, account);
  };
  const getPending = () => store.get(pendingSavedThreadViewsAtom)?.edits ?? {};
  const { stop } = bindRoamingAccountData<
    SavedThreadViewsMap,
    SavedThreadViewEdits,
    StoredSavedThreadView | null,
    undefined
  >(mx, userId, deviceId, {
    eventType: SAVED_THREAD_VIEWS_EVENT_TYPE,
    pendingKey: savedThreadViewsPendingStorageKey,
    pendingPrefix: SAVED_THREAD_VIEWS_PENDING_STORAGE_KEY_PREFIX,
    read: readSavedThreadViews,
    loadCache: (user) =>
      readSavedThreadViews(
        getLocalStorageItem<unknown>(savedThreadViewsCacheStorageKey(user), null)
      ),
    saveCache: (user, views) => {
      setLocalStorageItem(savedThreadViewsCacheStorageKey(user), {
        version: SAVED_THREAD_VIEWS_VERSION,
        views,
      });
    },
    loadPending: (user, device) =>
      readSavedThreadViewEdits(
        getLocalStorageItem<unknown>(savedThreadViewsPendingStorageKey(user, device), null)
      ),
    savePending: (user, device, edits) => {
      setLocalStorageItem(
        savedThreadViewsPendingStorageKey(user, device),
        Object.keys(edits).length ? edits : undefined
      );
    },
    ownsAccount,
    publish: (views, content, echo) =>
      publish(views, echo && isRecord(content) && content.version === SAVED_THREAD_VIEWS_VERSION),
    getPending,
    setPending: (edits) => store.set(pendingSavedThreadViewsAtom, { userId, deviceId, edits }),
    subPending: (listener) => store.sub(pendingSavedThreadViewsAtom, listener),
    awaitingEcho: (edits) => setSavedThreadViewsAwaitingEcho(store, edits),
    needsMigration: () => !migration?.accepted && Object.keys(account.legacyViews).length > 0,
    at: (edits, id) => (Object.hasOwn(edits, id) ? edits[id] : undefined),
    filter: (edits, keep) =>
      Object.fromEntries(Object.entries(edits).filter(([id, edit]) => keep(edit, id, undefined))),
    equal: sameSavedThreadViewEdit,
    missing: null,
    overlay: (base, edits) => ({ ...base, ...edits }),
    plan: (content, patch, server) => {
      let edits = patch;
      let ids = migration?.ids;
      if (!migration?.accepted && Object.keys(account.legacyViews).length) {
        const serverIds = new Map(Object.entries(server).map(([id, row]) => [signature(row), id]));
        const pending = getPending();
        const migrationPatch = new Map<string, StoredSavedThreadView>();
        ids = Object.entries(account.legacyViews).map(([id, row]) => {
          // A pending delete may have already matched the GET and be absent from `patch`.
          if (Object.hasOwn(server, id) || Object.hasOwn(pending, id)) return id;
          const existing = serverIds.get(signature(row));
          if (existing) return existing;
          migrationPatch.set(id, row);
          return id;
        });
        edits = { ...Object.fromEntries(migrationPatch), ...patch };
      }
      const next = mergeSavedThreadViews(content, edits);
      if (!next) return undefined;
      if (ids) {
        // A follow-up edit may delete a migrated view before the migration's echo arrives.
        migration = {
          ids: ids.filter((id) => Object.hasOwn(next.views, id)),
          accepted: !!migration?.accepted,
        };
      }
      const accept = () => {
        if (!migration) return;
        migration.accepted = true;
        // Keep the local view and disk copy until the synced views can take over.
        publish(account.views, true);
      };
      if (!Object.keys(edits).length) accept();
      return { next, patch: edits, expected: next.views, onAccepted: accept };
    },
  });
  return () => {
    stop();
    if (ownsAccount()) {
      store.set(savedThreadViewsAccountAtom, null);
      store.set(pendingSavedThreadViewsAtom, undefined);
    }
  };
};

export const useBindSavedThreadViews = (mx: MatrixClient): void => {
  const store = useStore();
  useEffect(() => bindSavedThreadViews(mx, store), [mx, store]);
};
