import { useEffect } from 'react';
import { useStore } from 'jotai';
import {
  ClientEvent,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { bindRoamingAccountData } from '../../matrix/hooks/bindRoamingAccountData';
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
  type IgnoredThreadEntry,
  type IgnoredThreadsByRoom,
} from '../../preferences/roamingIgnoredThreads';
import {
  eventDirectlyMentionsUser,
  findThreadIgnoreEditTarget,
  getThreadIgnoreEventRootId,
  isThreadCurrentlyIgnored,
  shouldEventWakeIgnoredThread,
} from './threadIgnoreWake';

export const bindIgnoredThreads = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>
): (() => void) => {
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (!userId || !deviceId) return () => undefined;
  const reconcileLoaded = () => {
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
  let account = { userId, rooms: {} };
  const ownsAccount = () => store.get(ignoredThreadsAccountAtom) === account;
  const setAccount = (rooms: IgnoredThreadsByRoom) => {
    account = { userId, rooms };
    store.set(ignoredThreadsAccountAtom, account);
  };
  const setPending = (edits: IgnoredThreadEdits) =>
    store.set(pendingIgnoredThreadsAtom, { userId, deviceId, edits });
  const { ownsBinding, stop } = bindRoamingAccountData<
    IgnoredThreadsByRoom,
    IgnoredThreadEdits,
    IgnoredThreadEntry | null,
    string
  >(mx, userId, deviceId, {
    eventType: IGNORED_THREADS_EVENT_TYPE,
    pendingKey: ignoredThreadsPendingStorageKey,
    pendingPrefix: IGNORED_THREADS_PENDING_STORAGE_KEY_PREFIX,
    read: readIgnoredThreads,
    loadCache: loadIgnoredThreadsCache,
    saveCache: saveIgnoredThreadsCache,
    loadPending: loadPendingIgnoredThreads,
    savePending: savePendingIgnoredThreads,
    ownsAccount,
    publish: setAccount,
    getPending: () => store.get(pendingIgnoredThreadsAtom)?.edits ?? {},
    setPending,
    subPending: (listener) => store.sub(pendingIgnoredThreadsAtom, listener),
    awaitingEcho: (edits) => setIgnoredThreadsAwaitingEcho(store, edits),
    reconcile: reconcileLoaded,
    at: (edits, roomId, rootId) => edits[roomId]?.[rootId],
    filter: filterIgnoredThreadEdits,
    equal: sameIgnoredThreadEdit,
    missing: null,
    overlay: (base, edits) => {
      for (const [roomId, roots] of Object.entries(edits))
        base[roomId] = { ...base[roomId], ...roots };
      return base;
    },
    plan: (content, patch) => {
      const next = mergeIgnoredThreads(content, patch);
      if (!next) return undefined;
      return { next, patch, expected: next.rooms };
    },
  });

  const wake = (event: MatrixEvent, room: Room | undefined, original?: MatrixEvent) => {
    if (!room) return;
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

  mx.on(ClientEvent.Event, onEvent);
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(RoomEvent.LocalEchoUpdated, onEcho);
  mx.on(MatrixEventEvent.Decrypted, onChanged);
  mx.on(MatrixEventEvent.Replaced, onReplaced);
  return () => {
    stop();
    if (ownsAccount()) store.set(pendingIgnoredThreadsAtom, undefined);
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
