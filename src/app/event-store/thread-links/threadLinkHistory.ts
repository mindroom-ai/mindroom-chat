import {
  ClientEvent,
  Direction,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  ThreadEvent,
  type IEvent,
  type MatrixClient,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import {
  decryptDetachedEvents,
  loadLatestCachedRoomEvents,
  loadLatestCachedThreadEvents,
  loadLatestCachedThreadEventsBatch,
  yieldMacrotask,
} from '../cache/eventRepository';
import type { SyncEngine } from '../engine/types';
import {
  getRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../threads/roomStandaloneRoots';
import { getLinkedTimelines, getThreadTimelineEvents } from '../timeline/linkedTimelines';
import { threadLinkIndex } from './threadLinkIndex';

/** A bounded, detached read. Cache and SDK still own history and key retries. */
export function detachedThreadLinkEvents(mx: MatrixClient, roomId: string, signal: AbortSignal) {
  const index = threadLinkIndex(mx);
  const valid = index.roomLease(roomId);
  return async (events: readonly Partial<IEvent>[]) => {
    if (signal.aborted || !valid()) return;
    const copies = events
      .filter((raw) => !raw.room_id || raw.room_id === roomId)
      .map((raw) => new MatrixEvent({ ...raw, room_id: roomId }));
    const encrypted = copies.filter((copy) => copy.isEncrypted() && !copy.isRedacted());
    for (const copy of copies) {
      if (!copy.isEncrypted() || copy.isRedacted()) index.record(copy, false);
    }
    await decryptDetachedEvents(mx, encrypted, signal);
    if (signal.aborted || !valid()) return;
    for (const copy of encrypted) index.record(copy, false);
  };
}

export function recordThreadLinkHistory(mx: MatrixClient, engine?: SyncEngine): () => void {
  const index = threadLinkIndex(mx);
  const active = new AbortController();
  const watchers = new Map<Room, () => void>();
  const departed = new WeakSet<Room>();
  const onEvent = (event: MatrixEvent) => index.record(event);
  const onTimeline = (
    event: MatrixEvent,
    _room: Room | undefined,
    _older?: boolean,
    removed?: boolean
  ) => {
    if (!removed) onEvent(event);
  };
  const replay = (room?: Room) => {
    if (!room || !isJoinedRoom(room)) return;
    getLinkedTimelines(room.getUnfilteredTimelineSet().getLiveTimeline()).forEach((timeline) =>
      timeline.getEvents().forEach(onEvent)
    );
  };
  const watch = (room: Room) => {
    if (!isJoinedRoom(room) || watchers.has(room)) return;
    const onThread = (thread: Thread) => {
      if (thread.rootEvent) onEvent(thread.rootEvent);
      if (thread.replyToEvent) onEvent(thread.replyToEvent);
    };
    const onKnown = (_room: Room, ids: readonly string[]) => {
      for (const id of ids) {
        const event = room.getKnownEvent?.(id);
        if (event) onEvent(event);
      }
    };
    const seenRoots = new WeakSet<MatrixEvent>();
    const standalone = () =>
      getRoomStandaloneRoots(room).forEach((root) => {
        if (!seenRoots.has(root)) {
          seenRoots.add(root);
          onEvent(root);
        }
      });
    if (!departed.has(room)) {
      replay(room);
      room.getThreads().forEach((thread) => {
        onThread(thread);
        getThreadTimelineEvents(thread).forEach(onEvent);
      });
      standalone();
    }
    const stopStandalone = subscribeRoomStandaloneRoots(room, standalone);
    const stopRecovery = engine?.subscribeRoomRecovery(room.roomId, (events) =>
      events?.forEach(onEvent)
    );
    room.on(ThreadEvent.New, onThread);
    room.on(ThreadEvent.Update, onThread);
    room.on(RoomEvent.KnownEventsChanged, onKnown);
    watchers.set(room, () => {
      stopStandalone();
      stopRecovery?.();
      room.off(ThreadEvent.New, onThread);
      room.off(ThreadEvent.Update, onThread);
      room.off(RoomEvent.KnownEventsChanged, onKnown);
    });
  };
  const membership = (room: Room) => {
    if (isJoinedRoom(room)) watch(room);
    else {
      departed.add(room);
      watchers.get(room)?.();
      watchers.delete(room);
      index.forgetRoom(room.roomId);
    }
    index.refresh();
  };
  const roomDeleted = (roomId: string) => {
    for (const [room, stop] of watchers) {
      if (room.roomId !== roomId) continue;
      stop();
      watchers.delete(room);
      departed.add(room);
    }
    index.forgetRoom(roomId);
  };
  mx.on(ClientEvent.Event, onEvent);
  mx.on(ClientEvent.Room, watch);
  mx.on(ClientEvent.DeleteRoom, roomDeleted);
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(RoomEvent.TimelineReset, replay);
  mx.on(RoomEvent.Redaction, onEvent);
  mx.on(RoomEvent.MyMembership, membership);
  mx.on(RoomEvent.Name, index.refresh);
  mx.on(MatrixEventEvent.Decrypted, onEvent);
  mx.on(MatrixEventEvent.Replaced, onEvent);
  mx.getRooms().forEach(watch);

  // History already downloaded by the client is useful immediately after a restart. Read only
  // a recent window, one room at a time; further coverage comes from normal history backfill.
  const warm = async () => {
    if (!engine) return;
    const recent = mx
      .getRooms()
      .filter(isJoinedRoom)
      .sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp())
      .slice(0, 16);
    /* eslint-disable no-await-in-loop -- Keep IndexedDB and decryption work serial across rooms. */
    for (const room of recent) {
      await yieldMacrotask();
      if (active.signal.aborted) return;
      const read = detachedThreadLinkEvents(mx, room.roomId, active.signal);
      const tail = await loadLatestCachedRoomEvents(engine.sessionId, room.roomId, 96);
      await read(tail.events);
      const recentThreads = room
        .getThreads()
        .sort((a, b) => (b.replyToEvent?.getTs() ?? 0) - (a.replyToEvent?.getTs() ?? 0))
        .slice(0, 4);
      const pages = await loadLatestCachedThreadEventsBatch(
        engine.sessionId,
        room.roomId,
        recentThreads.map(({ id }) => id),
        24
      );
      for (const { rootEvent, events } of pages.values()) {
        await read(rootEvent ? [rootEvent, ...events] : events);
      }
    }
    /* eslint-enable no-await-in-loop */
  };
  void warm().catch(() => undefined);
  return () => {
    active.abort();
    watchers.forEach((stop) => stop());
    mx.off(ClientEvent.Event, onEvent);
    mx.off(ClientEvent.Room, watch);
    mx.off(ClientEvent.DeleteRoom, roomDeleted);
    mx.off(RoomEvent.Timeline, onTimeline);
    mx.off(RoomEvent.TimelineReset, replay);
    mx.off(RoomEvent.Redaction, onEvent);
    mx.off(RoomEvent.MyMembership, membership);
    mx.off(RoomEvent.Name, index.refresh);
    mx.off(MatrixEventEvent.Decrypted, onEvent);
    mx.off(MatrixEventEvent.Replaced, onEvent);
    index.reset();
  };
}

/** One page of local sideband relations and the cached tail of the thread being read. No recursive
 * requests for the opaque counterpart: it appears when its own half is observed. */
export function primeThreadLinks(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  sessionId: string | undefined,
  signal: AbortSignal
) {
  if (!isJoinedRoom(room)) return;
  const index = threadLinkIndex(mx);
  const held = room.getThread(threadId)?.rootEvent ?? room.getKnownEvent?.(threadId);
  if (held) index.record(held);
  const read = detachedThreadLinkEvents(mx, room.roomId, signal);
  if (sessionId)
    void loadLatestCachedThreadEvents(sessionId, room.roomId, threadId, 96)
      .then(({ rootEvent, events }) => read(rootEvent ? [rootEvent, ...events] : events))
      .catch(() => undefined);
  const options = { abortSignal: signal, localTimeoutMs: 8_000 };
  if (!held)
    void mx
      .fetchRoomEvent(room.roomId, threadId, options)
      .then((raw) => read([raw]))
      .catch(() => undefined);
  void mx
    .fetchRelations(
      room.roomId,
      threadId,
      RelationType.Reference,
      room.hasEncryptionStateEvent() ? null : MINDROOM_THREAD_LINK,
      { ...options, dir: Direction.Backward, limit: 50 }
    )
    .then(({ chunk }) => read(chunk))
    .catch(() => undefined);
}
