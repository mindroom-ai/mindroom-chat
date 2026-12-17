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

type Marker = LinkRecord & { roomId: string; sender: string };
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
    if (!record) return;
    const { markers, redacted } = roomData(roomId);
    if (markers.has(eventId) || redacted.has(eventId)) return;
    markers.set(eventId, { ...record, roomId, sender });
    refresh();
  };
  const project = (source: ThreadEndpoint) => {
    const connections = new Map<string, ThreadConnection>();
    const unpaired = new Set<string>();
    const local = rooms.get(source.roomId);
    if (!local || !isJoinedRoom(mx.getRoom(source.roomId))) return { connections, unpaired };
    const here = endpointKey(source);
    const ids = new Set(
      [...local.markers.values()]
        .filter(
          (marker) =>
            marker.op === 'link' &&
            marker.threadId === source.threadId &&
            !mx.isUserIgnored(marker.sender)
        )
        .map(({ id }) => id)
    );
    if (!ids.size) return { connections, unpaired };
    const links = new Map<string, Map<string, Marker>>();
    const unlinks = new Map<string, Set<string>>();
    rooms.forEach(({ markers }, roomId) => {
      if (!isJoinedRoom(mx.getRoom(roomId))) return;
      markers.forEach((marker) => {
        const { id, sender, op } = marker;
        if (!ids.has(id)) return;
        const key = endpointKey(marker);
        if (op === 'unlink') {
          const removed = unlinks.get(id) ?? new Set<string>();
          removed.add(key);
          unlinks.set(id, removed);
        } else if (!mx.isUserIgnored(sender)) {
          const pair = JSON.stringify([id, sender]);
          const endpoints = links.get(pair) ?? new Map<string, Marker>();
          endpoints.set(key, marker);
          links.set(pair, endpoints);
        }
      });
    });
    links.forEach((endpoints) => {
      const first = endpoints.get(here);
      if (!first || endpoints.size > 2) return;
      const removed = unlinks.get(first.id);
      if (removed?.has(here)) return;
      if (endpoints.size === 1) {
        unpaired.add(first.id);
        return;
      }
      endpoints.forEach(({ roomId, threadId }, key) => {
        if (key === here || removed?.has(key)) return;
        const connection = connections.get(key) ?? { other: { roomId, threadId }, ids: [] };
        if (!connection.ids.includes(first.id)) connection.ids.push(first.id);
        connections.set(key, connection);
      });
    });
    return { connections, unpaired };
  };
  const forget = (roomId: string) => {
    const data = rooms.get(roomId);
    data?.lifetime.abort();
    if (rooms.delete(roomId)) refresh();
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
      // Even an empty room projection can have a discovery request in flight.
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
      project(source).connections.get(endpointKey(target)),
    connections: (source: ThreadEndpoint) => [...project(source).connections.values()],
    unpairedIds: (source: ThreadEndpoint) => project(source).unpaired,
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
  };
  const accountData = (event: MatrixEvent) => {
    if (matchesEnum(event.getType(), EventType.IgnoredUserList)) index.refresh();
  };
  mx.on(ClientEvent.Event, onSyncEvent);
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(RoomEvent.TimelineReset, onReset);
  mx.on(RoomEvent.Redaction, onRedaction);
  mx.on(RoomEvent.MyMembership, membership);
  mx.on(ClientEvent.DeleteRoom, forget);
  mx.on(ClientEvent.AccountData, accountData);
  mx.on(MatrixEventEvent.Decrypted, recordDecrypted);
  const stop = () => {
    mx.removeListener(ClientEvent.Event, onSyncEvent);
    mx.removeListener(RoomEvent.Timeline, onTimeline);
    mx.removeListener(RoomEvent.TimelineReset, onReset);
    mx.removeListener(RoomEvent.Redaction, onRedaction);
    mx.removeListener(RoomEvent.MyMembership, membership);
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
