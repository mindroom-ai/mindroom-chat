import { useEffect } from 'react';
import { useStore } from 'jotai';
import {
  ClientEvent,
  HTTPError,
  MatrixError,
  MatrixEvent,
  MatrixEventEvent,
  Method,
  RelationType,
  RoomEvent,
  SyncState,
  type MatrixClient,
  type Room,
  type RoomEventHandlerMap,
  type SyncStateData,
} from 'matrix-js-sdk';
import {
  getSafeLocalStorage,
  getStorageKeysSafe,
  removeStorageItemSafe,
} from '../../lib/safeLocalStorage';
import { listSessions } from '../../matrix/session/sessions';
import { AccountDataEvent } from '../../matrix/types/accountData';
import {
  IGNORED_THREADS_PENDING_STORAGE_KEY_PREFIX,
  ignoredThreadsPendingStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  IGNORED_THREADS_EVENT_TYPE,
  effectiveIgnoredThreadsAtom,
  filterIgnoredThreadEdits,
  ignoredThreadsAccountAtom,
  loadIgnoredThreadsCache,
  loadPendingIgnoredThreads,
  mergeIgnoredThreads,
  pendingIgnoredThreadsAtom,
  readIgnoredThreads,
  sameIgnoredThreadEdit,
  saveIgnoredThreadsCache,
  savePendingIgnoredThreads,
  setIgnoredThreadsAwaitingEcho,
  unignoreThread,
  type IgnoredThreadEdits,
  type IgnoredThreadsByRoom,
} from '../../preferences/roamingIgnoredThreads';
import {
  eventDirectlyMentionsUser,
  findThreadIgnoreEditTarget,
  getThreadIgnoreEventRootId,
  isThreadCurrentlyIgnored,
  shouldEventWakeIgnoredThread,
} from './threadIgnoreWake';

const EVENT = AccountDataEvent.MindroomClientIgnoredThreads as never;
const writes = new WeakMap<MatrixClient, Promise<void>>();
const isLive = (state: SyncState | null, data?: SyncStateData | null): boolean =>
  (state === SyncState.Prepared || state === SyncState.Syncing) && !data?.fromCache;
const hasEdits = (edits: IgnoredThreadEdits): boolean => Object.keys(edits).length > 0;

// Bypass the SDK's sync copy for the merge and use its HTTP-acknowledged setter.
const fetchIgnoredThreads = (mx: MatrixClient, userId: string): Promise<unknown> =>
  mx.http
    .authedRequest<unknown>(
      Method.Get,
      `/user/${encodeURIComponent(userId)}/account_data/${IGNORED_THREADS_EVENT_TYPE}`
    )
    .catch((error: unknown) => {
      if (error instanceof MatrixError && error.errcode === 'M_NOT_FOUND') return undefined;
      throw error;
    });

export const bindIgnoredThreads = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>
): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  const key = ignoredThreadsPendingStorageKey(userId, deviceId);
  const keys = listSessions().map((s) => ignoredThreadsPendingStorageKey(s.userId, s.deviceId));
  const storage = getSafeLocalStorage();
  const remembered = keys.includes(key);
  for (const oldKey of getStorageKeysSafe(storage)) {
    if (
      oldKey.startsWith(IGNORED_THREADS_PENDING_STORAGE_KEY_PREFIX) &&
      oldKey !== key &&
      !keys.includes(oldKey)
    ) {
      removeStorageItemSafe(storage, oldKey);
    }
  }
  let online = isLive(mx.getSyncState(), mx.getSyncStateData());
  const initial = mx.getAccountData(EVENT);
  let account = {
    userId,
    rooms:
      initial || online
        ? readIgnoredThreads(initial?.getContent())
        : loadIgnoredThreadsCache(userId),
  };
  if (online) saveIgnoredThreadsCache(userId, account.rooms);
  let previous = loadPendingIgnoredThreads(userId, deviceId);
  store.set(ignoredThreadsAccountAtom, account);
  store.set(pendingIgnoredThreadsAtom, { userId, deviceId, edits: previous });
  setIgnoredThreadsAwaitingEcho(store, {});

  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryOnSync = false;
  const ownsBinding = () =>
    active &&
    store.get(ignoredThreadsAccountAtom) === account &&
    (!remembered || listSessions().some((s) => s.userId === userId && s.deviceId === deviceId));
  const pending = () => store.get(pendingIgnoredThreadsAtom)?.edits ?? {};
  const setPending = (edits: IgnoredThreadEdits) =>
    store.set(pendingIgnoredThreadsAtom, { userId, deviceId, edits });
  let accepted: { edits: IgnoredThreadEdits; rooms: IgnoredThreadsByRoom } | undefined;
  // Sync can arrive before or after the PUT resolves. Only remove acknowledged edits whose
  // expected values have made it into sync, never a reversal the writer hasn't seen yet.
  const confirm = () => {
    if (!accepted) return;
    const written = accepted.rooms;
    const matchesEcho = (_: unknown, roomId: string, rootId: string) =>
      sameIgnoredThreadEdit(written[roomId]?.[rootId], account.rooms[roomId]?.[rootId]);
    const confirmed = filterIgnoredThreadEdits(accepted.edits, matchesEcho);
    if (!hasEdits(confirmed)) return;
    accepted.edits = filterIgnoredThreadEdits(
      accepted.edits,
      (edit, roomId, rootId) => !matchesEcho(edit, roomId, rootId)
    );
    setIgnoredThreadsAwaitingEcho(store, accepted.edits);
    setPending(
      filterIgnoredThreadEdits(
        pending(),
        (edit, roomId, rootId) => !sameIgnoredThreadEdit(edit, confirmed[roomId]?.[rootId])
      )
    );
  };
  const publish = (content: unknown, fromEcho = true) => {
    account = { userId, rooms: readIgnoredThreads(content) };
    saveIgnoredThreadsCache(userId, account.rooms);
    store.set(ignoredThreadsAccountAtom, account);
    if (fromEcho) confirm();
  };

  const flush = async () => {
    retryOnSync = false;
    if (!online || !ownsBinding() || !hasEdits(pending())) return;
    const content = await fetchIgnoredThreads(mx, userId);
    if (!online || !ownsBinding() || timer !== undefined) return;
    const sent = pending();
    if (!hasEdits(sent)) return;
    const server = readIgnoredThreads(content);
    const patch = filterIgnoredThreadEdits(
      sent,
      (edit, roomId, rootId) => !sameIgnoredThreadEdit(edit, server[roomId]?.[rootId] ?? null)
    );
    const next = mergeIgnoredThreads(content, patch);
    if (!next) return;
    const before = account;
    const writing = hasEdits(patch);
    if (writing) {
      accepted = undefined;
      setIgnoredThreadsAwaitingEcho(store, sent);
      await mx.setAccountDataRaw(EVENT, next as never);
    }
    if (!ownsBinding()) return;
    accepted = { edits: sent, rooms: readIgnoredThreads(next) };
    setIgnoredThreadsAwaitingEcho(store, sent);
    if (!writing || account !== before) confirm();
  };

  const schedule = () => {
    if (!online || !ownsBinding()) return;
    clearTimeout(timer);
    const ticket = setTimeout(() => {
      const task = (writes.get(mx) ?? Promise.resolve())
        .then(() => {
          if (timer !== ticket) return;
          timer = undefined;
          return flush();
        })
        .catch((error: unknown) => {
          const status = error instanceof HTTPError ? error.httpStatus : undefined;
          retryOnSync = status === undefined || status === 408 || status === 429 || status >= 500;
        });
      writes.set(mx, task);
    }, 200);
    timer = ticket;
  };
  const reconcileLoaded = () => {
    if (!ownsBinding()) return;
    // The client can already hold a reply or bundled edit without emitting another live event.
    for (const [roomId, roots] of Object.entries(store.get(effectiveIgnoredThreadsAtom))) {
      const room = mx.getRoom(roomId);
      if (!room) continue;
      for (const [threadRootId, entry] of Object.entries(roots)) {
        if (!isThreadCurrentlyIgnored({ room, threadRootId, userId, entry })) {
          unignoreThread(store, roomId, threadRootId);
        }
      }
    }
  };
  const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
    if (state === SyncState.Stopped) active = false;
    const live = isLive(state, data);
    const reconnected = live && !online;
    online = live;
    if (reconnected && ownsBinding()) {
      if (!mx.getAccountData(EVENT)) publish(undefined, false);
      reconcileLoaded();
      schedule();
    } else if (live && retryOnSync && timer === undefined) schedule();
  };
  const onAccountData = (event: MatrixEvent) => {
    if (event.getType() !== IGNORED_THREADS_EVENT_TYPE || !ownsBinding()) return;
    publish(event.getContent());
    reconcileLoaded();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key || !storage || event.storageArea !== storage || !ownsBinding()) return;
    try {
      if (storage.getItem(key) !== event.newValue) return;
    } catch {
      return;
    }
    const edits = loadPendingIgnoredThreads(userId, deviceId);
    const added = filterIgnoredThreadEdits(
      edits,
      (edit, roomId, rootId) => !sameIgnoredThreadEdit(edit, previous[roomId]?.[rootId])
    );
    previous = edits;
    setPending(edits);
    if (hasEdits(added)) schedule();
  };
  const stopPending = store.sub(pendingIgnoredThreadsAtom, () => {
    if (!ownsBinding()) return;
    const edits = pending();
    if (edits === previous) return;
    const added = filterIgnoredThreadEdits(
      edits,
      (edit, roomId, rootId) => !sameIgnoredThreadEdit(edit, previous[roomId]?.[rootId])
    );
    const persisted = filterIgnoredThreadEdits(
      loadPendingIgnoredThreads(userId, deviceId),
      (edit, roomId, rootId) =>
        edits[roomId]?.[rootId] !== undefined ||
        !sameIgnoredThreadEdit(edit, previous[roomId]?.[rootId])
    );
    for (const [roomId, roots] of Object.entries(added))
      persisted[roomId] = { ...persisted[roomId], ...roots };
    savePendingIgnoredThreads(userId, deviceId, persisted);
    previous = edits;
    if (hasEdits(added)) schedule();
  });

  const wake = (event: MatrixEvent, room: Room | undefined, original?: MatrixEvent) => {
    if (!active || !room) return;
    const roots = store.get(effectiveIgnoredThreadsAtom)[room.roomId];
    if (!roots) return;
    const rootId = original
      ? (original.threadRootId ?? original.getId())
      : getThreadIgnoreEventRootId(room, event);
    const entry = rootId ? roots[rootId] : undefined;
    if (
      rootId &&
      entry &&
      ownsBinding() &&
      shouldEventWakeIgnoredThread({ room, event, userId, entry, original })
    ) {
      unignoreThread(store, room.roomId, rootId);
    }
  };
  const prepended = new WeakSet<MatrixEvent>();
  const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
    event,
    room,
    toStartOfTimeline,
    removed
  ) => {
    if (toStartOfTimeline) prepended.add(event);
    else if (!removed) {
      prepended.delete(event);
      wake(event, room);
    }
  };
  const onEcho: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (event, room) =>
    wake(event, room);
  const roomFor = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    return roomId ? (mx.getRoom(roomId) ?? undefined) : undefined;
  };
  const fetchedEdits = new WeakSet<MatrixEvent>();
  const onChanged = (event: MatrixEvent) => {
    if (prepended.has(event)) return;
    const room = roomFor(event);
    wake(event, room);
    if (
      !room ||
      !event.isRelation(RelationType.Replace) ||
      fetchedEdits.has(event) ||
      !store.get(effectiveIgnoredThreadsAtom)[room.roomId]
    )
      return;
    const id = event.getRelation()?.event_id;
    const sender = event.getSender();
    if (
      !id ||
      !sender ||
      sender === userId ||
      event.status ||
      findThreadIgnoreEditTarget(room, event) ||
      !eventDirectlyMentionsUser(room, event, userId) ||
      !ownsBinding()
    )
      return;
    fetchedEdits.add(event);
    void mx
      .fetchRoomEvent(room.roomId, id)
      .then(async (raw) => {
        if (!ownsBinding()) return;
        // A detached event supplies evidence without re-emitting it as a live arrival.
        const original = new MatrixEvent({ ...raw, room_id: room.roomId });
        await mx.decryptEventIfNeeded(original);
        if (mx.getRoom(room.roomId) === room)
          wake(event, room, findThreadIgnoreEditTarget(room, event) ?? original);
      })
      .catch(() => undefined);
  };
  const onReplaced = (event: MatrixEvent) => {
    const edit = event.replacingEvent();
    // A live edit can replace a previously paginated original.
    if (edit && !prepended.has(edit)) wake(event, roomFor(event));
  };
  const onEvent = (event: MatrixEvent) => {
    // Edits of unopened replies can be buffered by the SDK outside all timelines.
    if (event.isRelation(RelationType.Replace)) onChanged(event);
  };

  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.AccountData, onAccountData);
  mx.on(ClientEvent.Event, onEvent);
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(RoomEvent.LocalEchoUpdated, onEcho);
  mx.on(MatrixEventEvent.Decrypted, onChanged);
  mx.on(MatrixEventEvent.Replaced, onReplaced);
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  reconcileLoaded();
  schedule();
  return () => {
    active = false;
    clearTimeout(timer);
    stopPending();
    if (store.get(ignoredThreadsAccountAtom) === account) setIgnoredThreadsAwaitingEcho(store, {});
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.AccountData, onAccountData);
    mx.removeListener(ClientEvent.Event, onEvent);
    mx.removeListener(RoomEvent.Timeline, onTimeline);
    mx.removeListener(RoomEvent.LocalEchoUpdated, onEcho);
    mx.removeListener(MatrixEventEvent.Decrypted, onChanged);
    mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
  };
};

export const useBindIgnoredThreads = (mx: MatrixClient): void => {
  const store = useStore();
  useEffect(() => bindIgnoredThreads(mx, store), [mx, store]);
};
