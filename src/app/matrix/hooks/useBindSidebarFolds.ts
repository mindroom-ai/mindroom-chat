import { useEffect } from 'react';
import { useStore } from 'jotai';
import {
  ClientEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type SyncStateData,
} from 'matrix-js-sdk';
import { listSessions, subscribeToSessionStore } from '../session/sessions';
import { sidebarFoldsPendingStorageKey } from '../../preferences/accountStorageKeys';
import {
  HOME_SPACE_FOLD_ID_PREFIX,
  SIDEBAR_FOLDS_EVENT_TYPE,
  STATIC_SIDEBAR_FOLD_DEFAULTS,
  type SidebarFoldsMap,
  clearLegacySidebarFoldsLocalStorage,
  computeLegacySidebarFoldsMigration,
  forgetOrphanedPendingSidebarFolds,
  loadPendingSidebarFolds,
  loadSidebarFoldsCache,
  mergeSidebarFolds,
  pendingSidebarFoldsAtom,
  readLegacySidebarFoldsSnapshot,
  readSidebarFolds,
  savePendingSidebarFolds,
  saveSidebarFoldsCache,
  sidebarFoldsAccountAtom,
  sidebarFoldsHomeDefaultsAtom,
} from '../../preferences/roamingSidebarFolds';

const EVENT = SIDEBAR_FOLDS_EVENT_TYPE as never;
const writes = new WeakMap<MatrixClient, Promise<void>>();
const isLive = (state: SyncState | null, data?: SyncStateData | null): boolean =>
  (state === SyncState.Prepared || state === SyncState.Syncing) && !data?.fromCache;
const withoutMatches = (folds: SidebarFoldsMap, other: SidebarFoldsMap): SidebarFoldsMap =>
  Object.fromEntries(Object.entries(folds).filter(([id, closed]) => other[id] !== closed));
const hasFolds = (folds: SidebarFoldsMap): boolean => Object.keys(folds).length > 0;
const loginKeys = () =>
  listSessions().map((s) => sidebarFoldsPendingStorageKey(s.userId, s.deviceId));

export const bindSidebarFolds = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>
): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  const key = sidebarFoldsPendingStorageKey(userId, deviceId);
  const keys = loginKeys();
  forgetOrphanedPendingSidebarFolds([...keys, key]);

  // The binding gate runs this before any sidebar defaults are initialized.
  let legacy: ReturnType<typeof readLegacySidebarFoldsSnapshot> | undefined =
    readLegacySidebarFoldsSnapshot(userId);
  let online = isLive(mx.getSyncState(), mx.getSyncStateData());
  const event = mx.getAccountData(EVENT);
  let account = {
    userId,
    folds: event ? readSidebarFolds(event.getContent()) : loadSidebarFoldsCache(userId),
  };
  if (event && online) saveSidebarFoldsCache(userId, account.folds);
  let previous = loadPendingSidebarFolds(userId, deviceId);
  store.set(sidebarFoldsAccountAtom, account);
  store.set(pendingSidebarFoldsAtom, { userId, deviceId, folds: previous });
  store.set(sidebarFoldsHomeDefaultsAtom, undefined);

  let bound = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  let sending = false;
  // setAccountData can resolve on another device's echo. Don't mistake an older copy for
  // confirmation of an edit that reverses a write sync hasn't shown us yet.
  let unseen: SidebarFoldsMap = {};
  const ownsBinding = () => bound && store.get(sidebarFoldsAccountAtom) === account;
  const pending = () => {
    const value = store.get(pendingSidebarFoldsAtom);
    return value?.userId === userId && value.deviceId === deviceId ? value.folds : {};
  };
  const confirm = (sent: SidebarFoldsMap) => {
    if (!ownsBinding()) return;
    const edits = pending();
    const folds = Object.fromEntries(
      Object.entries(edits).filter(
        ([id, closed]) =>
          sent[id] !== closed || account.folds[id] !== closed || Object.hasOwn(unseen, id)
      )
    );
    if (Object.keys(folds).length !== Object.keys(edits).length) {
      store.set(pendingSidebarFoldsAtom, { userId, deviceId, folds });
    }
  };

  const flush = async () => {
    queued = false;
    if (!online || !ownsBinding() || timer !== undefined) return;
    // While live, the SDK's getAccountDataFromServer also reads this copy.
    const content: unknown = mx.getAccountData(EVENT)?.getContent();
    const server = readSidebarFolds(content);
    const home = store.get(sidebarFoldsHomeDefaultsAtom);
    // Home is route-scoped. Wait to classify its legacy IDs until it has applied its policy.
    const awaitingHome =
      home?.userId !== userId &&
      legacy &&
      [...legacy.closed, ...legacy.initialized].some(
        (id) => id.startsWith(HOME_SPACE_FOLD_ID_PREFIX) && !Object.hasOwn(server, id)
      );
    const migrate = awaitingHome ? undefined : legacy;
    const migration = migrate
      ? computeLegacySidebarFoldsMigration(
          migrate.closed,
          migrate.initialized,
          new Set([...STATIC_SIDEBAR_FOLD_DEFAULTS, ...(home?.ids ?? [])]),
          server
        )
      : {};
    const sent = pending();
    const patch = {
      ...migration,
      ...Object.fromEntries(
        Object.entries(sent).filter(
          ([id, closed]) => server[id] !== closed || Object.hasOwn(unseen, id)
        )
      ),
    };
    const next = mergeSidebarFolds(content, patch);
    if (!next) return;
    if (hasFolds(patch)) {
      sending = true;
      try {
        await mx.setAccountData(EVENT, next as never);
      } finally {
        sending = false;
      }
      if (!ownsBinding() || !mergeSidebarFolds(mx.getAccountData(EVENT)?.getContent(), {})) return;
      unseen = withoutMatches(patch, account.folds);
    }
    // An unrelated sync echo need not contain what we just migrated. Keep the snapshot then.
    if (migrate && Object.keys(migration).every((id) => Object.hasOwn(account.folds, id))) {
      clearLegacySidebarFoldsLocalStorage(userId);
      legacy = undefined;
    }
    confirm(sent);
  };

  const schedule = () => {
    if (!online || !ownsBinding() || (!legacy && !hasFolds(pending()))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (queued) return;
      queued = true;
      // Only an edit, a defaults registration or reconnect can trigger another attempt.
      writes.set(mx, (writes.get(mx) ?? Promise.resolve()).then(flush).catch(() => undefined));
    }, 200);
  };
  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    if (state === SyncState.Stopped) {
      stop();
      return;
    }
    const live = isLive(state, data);
    const reconnected = live && !online;
    online = live;
    if (reconnected) schedule();
  };
  const onAccountData = (incoming: MatrixEvent) => {
    if (incoming.getType() !== SIDEBAR_FOLDS_EVENT_TYPE || !ownsBinding()) return;
    const folds = readSidebarFolds(incoming.getContent());
    saveSidebarFoldsCache(userId, folds);
    unseen = withoutMatches(unseen, folds);
    account = { userId, folds };
    store.set(sidebarFoldsAccountAtom, account);
    if (!sending && !queued && timer === undefined) confirm(pending());
  };
  const stopPending = store.sub(pendingSidebarFoldsAtom, () => {
    if (!ownsBinding()) return;
    const folds = pending();
    savePendingSidebarFolds(userId, deviceId, folds);
    const edited = hasFolds(withoutMatches(folds, previous));
    previous = folds;
    if (edited) schedule();
  });
  const stopDefaults = store.sub(sidebarFoldsHomeDefaultsAtom, () => {
    if (legacy) schedule();
  });
  const stopRegistry = keys.includes(key)
    ? subscribeToSessionStore(() => {
        if (!loginKeys().includes(key)) stop();
      })
    : undefined;
  const stop = () => {
    if (!bound) return;
    bound = false;
    clearTimeout(timer);
    stopPending();
    stopDefaults();
    stopRegistry?.();
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.AccountData, onAccountData);
  };
  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.AccountData, onAccountData);
  schedule();
  return stop;
};

export const useBindSidebarFolds = (mx: MatrixClient): void => {
  const store = useStore();
  useEffect(() => bindSidebarFolds(mx, store), [mx, store]);
};
