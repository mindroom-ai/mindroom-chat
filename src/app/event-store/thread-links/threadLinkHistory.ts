import {
  ClientEvent,
  Direction,
  EventType,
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
import { matchesEnum } from '../../lib/matchesEnum';
import { createDecryptionWaits, isUnreadableYet } from '../../matrix/decryptionWaits';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { decryptDetachedEvents } from '../cache/eventRepository';
import type { SyncEngine } from '../engine/types';
import {
  getRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../threads/roomStandaloneRoots';
import { getThreadRootCandidate } from '../threads/threadUtils';
import { getLinkedTimelines, getThreadTimelineEvents } from '../timeline/linkedTimelines';
import { threadLinkIndex } from './threadLinkIndex';

/** Detached reads are bounded by callers. Observe each copy directly until its visit ends. */
export function createThreadLinkHistoryReader(mx: MatrixClient, room: Room, signal: AbortSignal) {
  const { roomId } = room;
  const index = threadLinkIndex(mx);
  const valid = index.roomLease(roomId);
  const active = () => !signal.aborted && valid();
  const waits = createDecryptionWaits();
  signal.addEventListener('abort', waits.stop, { once: true });
  const options = { abortSignal: signal, localTimeoutMs: 8_000 };
  const record = async (events: readonly Partial<IEvent>[]) => {
    if (!active()) return;
    const copies = events
      .filter((raw) => !raw.room_id || raw.room_id === roomId)
      .map((raw) => new MatrixEvent({ ...raw, room_id: roomId }));
    const encrypted = copies.filter((copy) => copy.isEncrypted() && !copy.isRedacted());
    for (const copy of copies) {
      if (!copy.isEncrypted() || copy.isRedacted()) index.record(copy, false);
    }
    await decryptDetachedEvents(mx, encrypted, signal);
    if (!active()) return;
    for (const copy of encrypted) {
      if (isUnreadableYet(copy)) {
        waits.wait(copy, undefined, () => {
          if (active()) index.record(copy, false);
        });
      } else index.record(copy, false);
    }
  };
  const loadExact = async (id: string) => {
    if (!active() || index.event(roomId, id)) return;
    const owned = getThreadRootCandidate(room, id);
    if (owned && !isUnreadableYet(owned)) index.record(owned);
    else {
      const raw = await mx.fetchRoomEvent(roomId, id, options);
      if (raw.event_id === id) await record([raw]);
    }
  };
  return { record, loadExact, options };
}

export function recordThreadLinkHistory(mx: MatrixClient, engine?: SyncEngine): () => void {
  const index = threadLinkIndex(mx);
  const watchers = new Map<Room, () => void>();
  const departed = new WeakSet<Room>();
  const onEvent = (event: MatrixEvent) => index.record(event);
  const onTimeline = (
    event: MatrixEvent,
    _room: Room | undefined,
    _older?: boolean,
    removed?: boolean
  ) => {
    if (removed) index.refresh();
    else onEvent(event);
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
        else index.refresh();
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
  const onAccountData = (event: MatrixEvent) => {
    if (matchesEnum(event.getType(), EventType.IgnoredUserList)) index.refresh();
  };
  mx.on(ClientEvent.AccountData, onAccountData);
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

  return () => {
    watchers.forEach((stop) => stop());
    mx.off(ClientEvent.AccountData, onAccountData);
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

/** One page of local sideband relations on visit. The normal thread opener owns message history.
 * No search for an opaque counterpart: it appears when its own half is observed. */
export function primeThreadLinks(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  signal: AbortSignal
) {
  if (!isJoinedRoom(room) || signal.aborted) return;
  const { roomId } = room;
  const index = threadLinkIndex(mx);
  const { loadExact, options, record } = createThreadLinkHistoryReader(mx, room, signal);
  const attempted = new Set<string>();
  // A cold open may load the destination and its edit, but not the older same-room source.
  // Resolve only the exact IDs carried by original messages in this thread, once per visit.
  const resolveLocalOrigins = () => {
    for (const id of index.localOriginIds({ roomId, threadId })) {
      if (attempted.size >= 8) break;
      if (attempted.has(id) || index.event(roomId, id)) continue;
      attempted.add(id);
      void loadExact(id).catch(() => undefined);
    }
  };
  const stop = index.subscribe(resolveLocalOrigins);
  signal.addEventListener('abort', stop, { once: true });
  resolveLocalOrigins();
  void mx
    .fetchRelations(
      room.roomId,
      threadId,
      RelationType.Reference,
      room.hasEncryptionStateEvent() ? null : MINDROOM_THREAD_LINK,
      { ...options, dir: Direction.Backward, limit: 50 }
    )
    .then(({ chunk }) => record(chunk))
    .catch(() => undefined);
}
