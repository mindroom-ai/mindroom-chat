import {
  ClientEvent,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  RoomStateEvent,
  ThreadEvent,
  type IEvent,
  type MatrixClient,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { abortDeadline, combineAbortSignals } from '../../lib/combineAbortSignals';
import { matchesEnum } from '../../lib/matchesEnum';
import { createDecryptionWaits, isUnreadableYet } from '../../matrix/decryptionWaits';
import { cloneRawEvent, markUncheckedLinkEvent } from '../../matrix/editEvent';
import { MINDROOM_THREAD_LINK, readLinkRecord } from '../../matrix/protocol/threadLinks';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import {
  boundThreadLinkPointers,
  captureCacheStoreWriteLease,
  decryptDetachedEvents,
  forgetThreadLinkPointers,
  isCacheStoreWriteLeaseCurrent,
  loadThreadLinkPointers,
  rememberThreadLinkPointers,
  subscribeCacheStoreRevocation,
} from '../cache/eventRepository';
import { observeReconciledHistory } from '../engine/reconciledHistory';
import { fetchThreadRelationPage } from '../engine/threadRelationsFetcher';
import type { SyncEngine } from '../engine/types';
import { isPollStartEventType } from '../polls/pollProtocol';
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
  const encrypted = room.hasEncryptionStateEvent();
  const relations = (id: string, rel: RelationType, type: string, limit: number) =>
    fetchThreadRelationPage(mx, roomId, id, rel, {
      signal,
      localTimeoutMs: options.localTimeoutMs,
      eventType: encrypted ? null : type,
      limit,
    });
  const record = async (
    events: readonly Partial<IEvent>[],
    accept = (copies: readonly MatrixEvent[]) => copies.forEach(index.record)
  ) => {
    if (!active()) return;
    const copies = events
      .filter((raw) => !raw.room_id || raw.room_id === roomId)
      .map((raw) => new MatrixEvent({ ...raw, room_id: roomId }));
    const encrypted = copies.filter((copy) => copy.isEncrypted() && !copy.isRedacted());
    await decryptDetachedEvents(mx, encrypted, signal);
    if (!active()) return;
    // A missing key could hide an unlink or a citation-removing edit. Never publish half
    // of a checked group while the other half is unreadable.
    const pending = encrypted.filter(isUnreadableYet);
    const publish = () => {
      if (active() && !pending.some(isUnreadableYet)) accept(copies);
    };
    pending.forEach((copy) => waits.wait(copy, undefined, publish));
    publish();
  };
  const recordHistory = (events: readonly Partial<IEvent>[]) => {
    const groups = new Map<string | undefined, Partial<IEvent>[]>();
    for (const raw of events) {
      // Matrix keeps relations outside the ciphertext. An unreadable edit can only
      // change its own target, while reference sidebands can hide an unlink.
      const relation = raw.content?.['m.relates_to'];
      const sideband =
        raw.type === MINDROOM_THREAD_LINK ||
        (matchesEnum(raw.type, EventType.RoomMessageEncrypted) &&
          relation?.rel_type === RelationType.Reference);
      const target = relation?.rel_type === RelationType.Replace ? relation.event_id : raw.event_id;
      const key = sideband ? undefined : JSON.stringify([target, raw.sender]);
      const group = groups.get(key) ?? [];
      group.push(raw);
      groups.set(key, group);
    }
    return Promise.all([...groups.values()].map((group) => record(group)));
  };
  const loadExact = async (id: string) => {
    if (!active() || index.event(roomId, id)) return undefined;
    const owned = getThreadRootCandidate(room, id);
    if (owned && !isUnreadableYet(owned)) {
      index.record(owned);
      return undefined;
    }
    const raw = await mx.fetchRoomEvent(roomId, id, options);
    if (raw.event_id !== id) return undefined;
    await record([markUncheckedLinkEvent(cloneRawEvent(raw))]);
    return raw;
  };
  const checkMessage = async (
    id: string,
    accept: (copies?: readonly MatrixEvent[]) => void,
    pointBody?: Partial<IEvent>
  ) => {
    try {
      const raw = pointBody ?? (await mx.fetchRoomEvent(roomId, id, options));
      if (!active() || raw.event_id !== id || (raw.room_id && raw.room_id !== roomId))
        return accept();
      if (raw.unsigned?.redacted_because) {
        await record([raw], accept);
        return;
      }
      // A point response can carry an old original. A complete replacement page,
      // not the bundled aggregate or the SDK's copy, supplies its effective content.
      const type = isPollStartEventType(raw.type) ? raw.type : EventType.RoomMessage;
      const page = await relations(id, RelationType.Replace, type, 16);
      if (page.next_batch) return accept();
      const unsigned = { ...raw.unsigned };
      delete unsigned['m.relations'];
      await record(
        [
          ...page.chunk.filter((edit) => edit.sender === raw.sender),
          { ...cloneRawEvent(raw), unsigned },
        ],
        accept
      );
    } catch {
      accept();
    }
  };
  return { record, recordHistory, loadExact, checkMessage, active, encrypted, relations };
}

/** Check the revision of a root obtained only from a point lookup or the cache. */
export function confirmThreadLinkRoot(
  mx: MatrixClient,
  room: Room,
  root: MatrixEvent | undefined,
  signal: AbortSignal,
  pointBody?: Partial<IEvent>
): Promise<void> | undefined {
  const id = root?.getId();
  if (!id || !root || signal.aborted || room.getMyMembership?.() !== 'join') return;
  const { roomId } = room;
  const index = threadLinkIndex(mx);
  if (!index.needsRootCheck(roomId, root)) return;
  const accept = index.checkReplay(roomId, id, signal);
  if (!accept) return;
  signal.addEventListener('abort', () => index.cancelReplay(roomId, signal), { once: true });
  const reader = createThreadLinkHistoryReader(mx, room, signal);
  return reader.checkMessage(id, accept, pointBody);
}

export function recordThreadLinkHistory(mx: MatrixClient, engine?: SyncEngine): () => void {
  const index = threadLinkIndex(mx);
  const watchers = new Map<Room, () => void>();
  const sessionId = engine?.sessionId;
  const lastPointers = new Map<string, string>();
  const lifetime = new AbortController();
  const stopReconciledHistory = observeReconciledHistory(mx, (room, events, signal) => {
    if (signal.aborted || !isJoinedRoom(room)) return;
    const deadline = abortDeadline(8_000, signal, lifetime.signal);
    void createThreadLinkHistoryReader(mx, room, deadline.signal)
      .recordHistory(events)
      .catch(() => undefined);
  });
  const stopPointers =
    sessionId &&
    index.subscribePointers((byRoom) => {
      for (const [roomId, observed] of byRoom) {
        const pointers = boundThreadLinkPointers(observed);
        const revision = JSON.stringify(pointers);
        if (lastPointers.get(roomId) === revision) continue;
        lastPointers.set(roomId, revision);
        const valid = index.roomLease(roomId);
        void rememberThreadLinkPointers(
          sessionId,
          roomId,
          pointers,
          // Recheck in the cache transaction in case encryption started after projection.
          () =>
            !lifetime.signal.aborted &&
            valid() &&
            mx.getRoom(roomId)?.hasEncryptionStateEvent() === false
        ).catch(() => lastPointers.delete(roomId));
      }
    });
  const forget = (roomId: string) => {
    index.forgetRoom(roomId);
    lastPointers.delete(roomId);
    if (sessionId) void forgetThreadLinkPointers(sessionId, roomId).catch(() => undefined);
  };
  const departed = new WeakSet<Room>();
  const { record: onEvent } = index;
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
  const unwatch = (room: Room) => {
    departed.add(room);
    watchers.get(room)?.();
    watchers.delete(room);
  };
  const membership = (room: Room) => {
    if (isJoinedRoom(room)) watch(room);
    else {
      unwatch(room);
      forget(room.roomId);
    }
    index.refresh();
  };
  const roomDeleted = (roomId: string) => {
    for (const room of watchers.keys()) {
      if (room.roomId === roomId) unwatch(room);
    }
    forget(roomId);
  };
  const onAccountData = (event: MatrixEvent) => {
    if (matchesEnum(event.getType(), EventType.IgnoredUserList)) index.refresh();
  };
  const onState = (event: MatrixEvent) => {
    if (event.getStateKey() === '' && matchesEnum(event.getType(), EventType.RoomCanonicalAlias))
      index.refresh();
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
  mx.on(RoomStateEvent.Events, onState);
  // Applying a disk edit changes the displayed body, not the independent observations.
  mx.on(MatrixEventEvent.Replaced, index.refreshReplacement);
  mx.on(MatrixEventEvent.Decrypted, index.recordDecryption);
  mx.getRooms().forEach(watch);

  return () => {
    if (lifetime.signal.aborted) return;
    stopReconciledHistory();
    lifetime.abort();
    if (stopPointers) stopPointers();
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
    mx.off(RoomStateEvent.Events, onState);
    mx.off(MatrixEventEvent.Replaced, index.refreshReplacement);
    mx.off(MatrixEventEvent.Decrypted, index.recordDecryption);
    index.reset();
  };
}

/** Validate a bounded set of previously observed IDs in this room only. In particular, a
 * cached manual half cannot prove absence of a newer unlink on its own endpoint. */
async function replayObservedLinks(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  sessionId: string,
  signal: AbortSignal,
  localRelations: ReturnType<MatrixClient['fetchRelations']>
) {
  const { roomId } = room;
  const index = threadLinkIndex(mx);
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
  const joined = index.roomLease(roomId);
  const pointers = await loadThreadLinkPointers(sessionId, roomId);
  const manual = pointers.manualRoots.includes(threadId);
  // An unrelated visit stays at its one normal local relations read, however busy the room is.
  if (signal.aborted || !joined() || !isCacheStoreWriteLeaseCurrent(lease)) return;
  if (!pointers.events.includes(threadId)) return;
  const controller = new AbortController();
  const stop = subscribeCacheStoreRevocation(sessionId, (affected) => {
    if (affected === undefined || affected === roomId) controller.abort();
  });
  const { signal: replaySignal } = combineAbortSignals(signal, controller.signal);
  // Detached copies can still receive keys after the reads finish. Keep both cancellation
  // sources until the visit ends or the cache is revoked, when the helper detaches them.
  replaySignal.addEventListener(
    'abort',
    () => {
      stop();
      index.cancelReplay(roomId, replaySignal);
    },
    { once: true }
  );
  const { active, checkMessage, record, encrypted, relations } = createThreadLinkHistoryReader(
    mx,
    room,
    replaySignal
  );
  const validateManual = async () => {
    if (!manual) return;
    const local = await localRelations;
    if (!active() || local.next_batch) return;
    // With a complete cleartext page and no observed local half, no remote page can
    // complete a pair on this visit. Don't draw that conclusion from unreadable ciphertext.
    if (
      !encrypted &&
      !index.hasManualHalf(roomId, threadId) &&
      !local.chunk.some((raw) => {
        const marker = raw.type === MINDROOM_THREAD_LINK && readLinkRecord(raw.content);
        return marker && marker.op === 'link' && marker.threadId === threadId;
      })
    )
      return;
    const pages = await Promise.allSettled(
      pointers.manualRoots
        .filter((id) => id !== threadId)
        .map((id) => relations(id, RelationType.Reference, MINDROOM_THREAD_LINK, 50))
    );
    const counterparts = pages.flatMap((page) =>
      page.status === 'fulfilled' && !page.value.next_batch ? page.value.chunk : []
    );
    if (counterparts.length) await record([...local.chunk, ...counterparts]);
  };
  const validateMessages = async () => {
    // A small queue of exact reads, not a room or thread history walk.
    const checks = pointers.events.flatMap((id) => {
      const accept = index.checkReplay(roomId, id, replaySignal);
      return accept ? [{ id, accept }] : [];
    });
    /* eslint-disable no-await-in-loop -- Bound the concurrent point reads and decryption work. */
    for (let start = 0; active() && start < checks.length; start += 4) {
      await Promise.allSettled(
        checks.slice(start, start + 4).map(({ id, accept }) => checkMessage(id, accept))
      );
    }
    /* eslint-enable no-await-in-loop */
  };
  await Promise.all([validateManual(), validateMessages()]);
}

/** One page of local sideband relations on visit. The normal opener owns message history.
 * No opaque counterpart search: replay is limited to previously observed same-room evidence. */
export function primeThreadLinks(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  signal: AbortSignal,
  sessionId?: string
) {
  if (!isJoinedRoom(room) || signal.aborted) return;
  const { roomId } = room;
  const index = threadLinkIndex(mx);
  const { loadExact, relations, record } = createThreadLinkHistoryReader(mx, room, signal);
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
  const localRelations = relations(threadId, RelationType.Reference, MINDROOM_THREAD_LINK, 50);
  // An unreadable event or another page could unlink a readable half.
  void localRelations
    .then(({ chunk, next_batch }) => (next_batch ? undefined : record(chunk)))
    .catch(() => undefined);
  if (sessionId) {
    void replayObservedLinks(mx, room, threadId, sessionId, signal, localRelations).catch(
      () => undefined
    );
  }
}
