import {
  ClientEvent,
  EventStatus,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { onClientClose } from '../../matrix/client/closeClient';
import {
  isThreadLinkCandidate,
  isThreadLinkMarker,
  MINDROOM_THREAD_LINK,
  readLinkRecord,
  type LinkRecord,
} from '../../matrix/protocol/threadLinks';
import { isJoinedRoom } from '../../navigation/routeVisibility';

export type ThreadEndpoint = { roomId: string; threadId: string };
export type ThreadConnection = { other: ThreadEndpoint; ids: string[] };
export const endpointKey = ({ roomId, threadId }: ThreadEndpoint) =>
  JSON.stringify([roomId, threadId]);

type Marker = LinkRecord & { sender: string };
type RoomMarkers = {
  lifetime: AbortController;
  pending: WeakSet<MatrixEvent>;
  markers: Map<string, Marker>;
  redacted: Set<string>;
  readers: number;
  retained: boolean;
};

function createIndex(mx: MatrixClient) {
  const rooms = new Map<string, RoomMarkers>();
  const listeners = new Set<() => void>();
  let revision = 0;
  let gapRevision = 0;
  const refresh = () => {
    revision += 1;
    listeners.forEach((listener) => listener());
  };
  const roomData = (roomId: string, retain = false) => {
    let data = rooms.get(roomId);
    if (!data) {
      data = {
        lifetime: new AbortController(),
        pending: new WeakSet(),
        markers: new Map(),
        redacted: new Set(),
        readers: 0,
        retained: false,
      };
      rooms.set(roomId, data);
    }
    if (retain) data.retained = true;
    return data;
  };
  const redact = (roomId: string, eventId: string) => {
    const data = rooms.get(roomId);
    if (!data) return;
    // Also remember recent redactions during an in-flight history read.
    data.redacted.add(eventId);
    if (data.redacted.size > 512) data.redacted.delete(data.redacted.values().next().value!);
    if (data.markers.delete(eventId)) refresh();
  };
  const record = (event: MatrixEvent) => {
    if (event.getType() !== MINDROOM_THREAD_LINK || event.isState()) return;
    const roomId = event.getRoomId();
    const eventId = event.getId();
    const sender = event.getSender();
    if (!roomId || !isEventId(eventId) || !sender || !isJoinedRoom(mx.getRoom(roomId))) return;
    if (event.isRedacted()) {
      redact(roomId, eventId);
      return;
    }
    if (event.status && event.status !== EventStatus.SENT) return;
    const record = readLinkRecord(event.getOriginalContent());
    if (
      !record ||
      (record.op === 'link' &&
        record.peerRoomId === roomId &&
        record.peerThreadId === record.threadId)
    )
      return;
    const { markers, redacted } = roomData(roomId);
    if (markers.has(eventId) || redacted.has(eventId)) return;
    markers.set(eventId, { ...record, sender });
    refresh();
  };
  const declarations = ({ roomId, threadId }: ThreadEndpoint) => {
    const links = new Map<string, { id: string; peers: Map<string, ThreadEndpoint> }>();
    if (!isJoinedRoom(mx.getRoom(roomId))) return links;
    const canceled = new Set<string>();
    for (const marker of rooms.get(roomId)?.markers.values() ?? []) {
      if (marker.threadId !== threadId) continue;
      const { id, sender } = marker;
      if (marker.op === 'unlink') canceled.add(id);
      else if (!mx.isUserIgnored(sender)) {
        const pair = JSON.stringify([sender, id]);
        const { peers } = links.get(pair) ?? { peers: new Map<string, ThreadEndpoint>() };
        const peer = { roomId: marker.peerRoomId, threadId: marker.peerThreadId };
        peers.set(endpointKey(peer), peer);
        links.set(pair, { id, peers });
      }
    }
    for (const [pair, { id }] of links) if (canceled.has(id)) links.delete(pair);
    return links;
  };
  const project = (source: ThreadEndpoint) => {
    const connections = new Map<string, ThreadConnection>();
    const remote = new Map<string, ReturnType<typeof declarations>>();
    const here = endpointKey(source);
    for (const [pair, { id, peers }] of declarations(source)) {
      if (peers.size !== 1) continue;
      const [key, other] = peers.entries().next().value!;
      const links = remote.get(key) ?? declarations(other);
      remote.set(key, links);
      const reciprocal = links.get(pair)?.peers;
      if (reciprocal?.size !== 1 || !reciprocal.has(here)) continue;
      const connection = connections.get(key) ?? { other, ids: [] };
      if (!connection.ids.includes(id)) connection.ids.push(id);
      connections.set(key, connection);
    }
    return connections;
  };
  const peerCandidates = (source: ThreadEndpoint) => {
    const candidates = new Map<string, ThreadEndpoint>();
    for (const { peers } of declarations(source).values()) {
      for (const [key, peer] of peers) {
        if (isJoinedRoom(mx.getRoom(peer.roomId))) candidates.set(key, peer);
      }
    }
    return [...candidates.keys()].sort().map((key) => candidates.get(key)!);
  };
  const forget = (roomId: string) => {
    const data = rooms.get(roomId);
    data?.lifetime.abort();
    rooms.delete(roomId);
    // A room can be a candidate even before it has any indexed markers.
    refresh();
  };
  return {
    record,
    observe: (event: MatrixEvent) => {
      const roomId = event.getRoomId();
      if (
        roomId &&
        event.isEncrypted() &&
        !event.isState() &&
        isThreadLinkCandidate(event) &&
        isJoinedRoom(mx.getRoom(roomId))
      ) {
        roomData(roomId, true).pending.add(event);
      }
      record(event);
    },
    recordDecrypted: (event: MatrixEvent) => {
      if (rooms.get(event.getRoomId() ?? '')?.pending.has(event)) record(event);
    },
    redact,
    redactFromSync: (event: MatrixEvent) => {
      if (event.status || event.isState() || !isEventId(event.getId())) return;
      const roomId = event.getRoomId();
      const legacyId = event.event.redacts;
      const id = legacyId ?? event.getWireContent().redacts;
      const sender = event.getSender();
      if (!roomId || !isEventId(id) || !sender) return;
      const marker = rooms.get(roomId)?.markers.get(id);
      const room = mx.getRoom(roomId);
      // The SDK judges legacy redactions of held targets. For detached targets or
      // content-only redactions, check author or moderation power for the index.
      if (!marker || !room || !isJoinedRoom(room) || (legacyId && room.findEventById(id))) return;
      if (
        sender === marker.sender ||
        room.currentState.maySendRedactionForEvent(
          new MatrixEvent({ sender: marker.sender }),
          sender
        )
      ) {
        redact(roomId, id);
      }
    },
    invalidate: (roomId: string) => {
      const data = rooms.get(roomId);
      if (!data) return;
      // A gap can hide an unlink, but isn't evidence that an observed unlink was redacted.
      for (const [id, marker] of data.markers) {
        if (marker.op === 'link') data.markers.delete(id);
      }
      // SDK key retries can emit after the timeline and its evidence are gone.
      data.pending = new WeakSet();
      // Even an empty room projection can have a relations request in flight.
      gapRevision += 1;
      refresh();
    },
    refresh,
    forget,
    clear: () => [...rooms.keys()].forEach(forget),
    roomSignal: (roomId: string) => roomData(roomId, true).lifetime.signal,
    acquireRoomSignal: (roomId: string) => {
      const data = roomData(roomId);
      data.readers += 1;
      return {
        signal: data.lifetime.signal,
        release: () => {
          data.readers -= 1;
          // Keep live decryption tracking, explicit room signals, and cached evidence.
          if (
            data.readers === 0 &&
            !data.retained &&
            data.markers.size === 0 &&
            data.redacted.size === 0 &&
            rooms.get(roomId) === data
          )
            rooms.delete(roomId);
        },
      };
    },
    connectionTo: (source: ThreadEndpoint, target: ThreadEndpoint) =>
      project(source).get(endpointKey(target)),
    connections: (source: ThreadEndpoint) => [...project(source).values()],
    peerCandidates,
    getRevision: () => revision,
    getGapRevision: () => gapRevision,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const indexes = new WeakMap<MatrixClient, ReturnType<typeof createIndex>>();
export function threadLinkIndex(mx: MatrixClient) {
  const existing = indexes.get(mx);
  if (existing) return existing;
  const index = createIndex(mx);
  indexes.set(mx, index);
  return index;
}

/** Start with the client, before sync. Only marker content is retained. */
export function observeThreadLinks(mx: MatrixClient) {
  const index = threadLinkIndex(mx);
  const { observe, recordDecrypted, forget } = index;
  const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (event, _room, _older, removed) => {
    if (!removed) observe(event);
  };
  const onRedaction = (event: MatrixEvent, room: Room) => {
    const id = event.getAssociatedId();
    if (!event.status && isEventId(id)) index.redact(room.roomId, id);
  };
  const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (room, timelineSet) => {
    if (room && timelineSet === room.getUnfilteredTimelineSet()) index.invalidate(room.roomId);
  };
  const onSyncEvent = (event: MatrixEvent) => {
    if (matchesEnum(event.getWireType(), EventType.RoomRedaction)) index.redactFromSync(event);
    else observe(event);
    if (
      !event.isState() &&
      isEventId(event.getId()) &&
      isThreadLinkMarker(event) &&
      event.shouldAttemptDecryption() &&
      isJoinedRoom(mx.getRoom(event.getRoomId()))
    ) {
      // Cached sync may deliver a reference without placing it on a timeline. The mapped
      // event still emits Decrypted (including when a key arrives later).
      void mx.decryptEventIfNeeded(event).catch(() => {});
    }
  };
  const membership = (room: Room) => {
    if (!isJoinedRoom(room)) forget(room.roomId);
    else if (mx.getRoom(room.roomId) === room) index.refresh();
  };
  const onRoom = (room: Room) => {
    // A new room can emit MyMembership before becoming visible to getRoom.
    if (isJoinedRoom(room)) index.refresh();
  };
  const accountData = (event: MatrixEvent) => {
    if (matchesEnum(event.getType(), EventType.IgnoredUserList)) index.refresh();
  };
  mx.on(ClientEvent.Event, onSyncEvent);
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(RoomEvent.Redaction, onRedaction);
  mx.on(RoomEvent.MyMembership, membership);
  mx.on(ClientEvent.Room, onRoom);
  mx.on(ClientEvent.DeleteRoom, forget);
  mx.on(ClientEvent.AccountData, accountData);
  mx.on(MatrixEventEvent.Decrypted, recordDecrypted);
  const stop = () => {
    mx.removeListener(ClientEvent.Event, onSyncEvent);
    mx.removeListener(RoomEvent.Timeline, onTimeline);
    mx.removeListener(RoomEvent.TimelineReset, onReset);
    mx.removeListener(RoomEvent.Redaction, onRedaction);
    mx.removeListener(RoomEvent.MyMembership, membership);
    mx.removeListener(ClientEvent.Room, onRoom);
    mx.removeListener(ClientEvent.DeleteRoom, forget);
    mx.removeListener(ClientEvent.AccountData, accountData);
    mx.removeListener(MatrixEventEvent.Decrypted, recordDecrypted);
    index.clear();
  };
  const unregister = onClientClose(mx, stop);
  return () => {
    unregister();
    stop();
  };
}
