import {
  ClientEvent,
  EventTimeline,
  EventType,
  KnownMembership,
  RelationType,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { MatrixRTCSessionEvent, type MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc';
import { createDecryptionWaits } from '../matrix/decryptionWaits';
import { RECENT_LIVE_EVENTS_MS, takeRecentLiveEvents } from '../matrix/client/recentLiveEvents';
import { matchesEnum } from '../lib/matchesEnum';
import {
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { activeMemberships } from './callMemberships';

/** A ring this device has not answered yet. */
export type IncomingRing = {
  roomId: string;
  eventId: string;
  sender: string;
  video: boolean;
  expiresAt: number;
};

/** Rooms with at most this many joined members ring on call start, even outside `m.direct`. */
export const MAX_RING_JOINED_MEMBERS = 3;

export type CallNotifyInputs = {
  peopleInCall: number;
  direct: boolean;
  joinedMembers: number;
};

export type CallNotifyChoice = 'ring' | 'notification' | undefined;

/**
 * Picks whether starting a call rings the room (`ring`), notifies a group (`notification`), or
 * sends nothing (`undefined`, when somebody is already in the call).
 */
export const chooseCallNotify = ({
  peopleInCall,
  direct,
  joinedMembers,
}: CallNotifyInputs): CallNotifyChoice => {
  if (peopleInCall > 0) return undefined;
  return direct || (joinedMembers >= 2 && joinedMembers <= MAX_RING_JOINED_MEMBERS)
    ? 'ring'
    : 'notification';
};

/** A notification ring lasts this long when it names no lifetime (MSC4075's default). */
const DEFAULT_RING_LIFETIME_MS = 30_000;
/**
 * A ring that claims to last longer is cut to this, so a stuck ring cannot stay forever; the
 * recorder that starts with the client keeps events as long.
 */
const MAX_RING_LIFETIME_MS = RECENT_LIVE_EVENTS_MS;

/**
 * Whether `event` is a call's ring (`org.matrix.msc4075.rtc.notification` of type `ring`), and
 * for a voice or a video call; undefined for any other event. It says nothing of whom it rings.
 */
export const readRingKind = (event: MatrixEvent): 'voice' | 'video' | undefined => {
  if (!matchesEnum(event.getType(), EventType.RTCNotification)) return undefined;
  const content = event.getContent();
  if (content.notification_type !== 'ring') return undefined;
  return content['m.call.intent'] === 'video' ? 'video' : 'voice';
};

/**
 * The ring an `org.matrix.msc4075.rtc.notification` event asks for, if it rings this account
 * now: sent by someone else, of type `ring`, mentioning the room or this account, and not
 * expired. The expiry counts from the sender's clock, capped by when the event was received.
 */
export const readRing = (
  event: MatrixEvent,
  myUserId: string,
  now = Date.now()
): IncomingRing | undefined => {
  const kind = readRingKind(event);
  if (!kind) return undefined;
  const sender = event.getSender();
  const roomId = event.getRoomId();
  const eventId = event.getId();
  if (!sender || sender === myUserId || !roomId || !eventId) return undefined;
  const content = event.getContent();
  const mentions = content['m.mentions'] as { room?: unknown; user_ids?: unknown } | undefined;
  const mentioned =
    mentions?.room === true ||
    (Array.isArray(mentions?.user_ids) && mentions.user_ids.includes(myUserId));
  if (!mentioned) return undefined;
  const lifetime =
    typeof content.lifetime === 'number' && content.lifetime > 0
      ? Math.min(content.lifetime, MAX_RING_LIFETIME_MS)
      : DEFAULT_RING_LIFETIME_MS;
  const sentAt = typeof content.sender_ts === 'number' ? content.sender_ts : event.getTs();
  const expiresAt = Math.min(sentAt, event.getTs()) + lifetime;
  if (expiresAt <= now) return undefined;
  return { roomId, eventId, sender, video: kind === 'video', expiresAt };
};

/** Says no to a ring (MSC4310), so the caller's other devices and clients stop ringing too. */
export const declineRing = (mx: MatrixClient, ring: IncomingRing) =>
  mx.sendEvent(
    ring.roomId,
    EventType.RTCDecline as never,
    {
      'm.relates_to': { rel_type: RelationType.Reference, event_id: ring.eventId },
    } as never
  );

/**
 * The ring an `org.matrix.msc4310.rtc.decline` event says no to, when this account sent it (from
 * any of its devices), so every device stops ringing.
 */
export const declinedRingId = (event: MatrixEvent, myUserId: string): string | undefined => {
  if (!matchesEnum(event.getType(), EventType.RTCDecline) || event.getSender() !== myUserId)
    return undefined;
  const relation = event.getContent()['m.relates_to'] as
    { rel_type?: unknown; event_id?: unknown } | undefined;
  if (relation?.rel_type !== RelationType.Reference) return undefined;
  return typeof relation.event_id === 'string' ? relation.event_id : undefined;
};

const handledRingKey = (userId: string) => `mindroom.call.handledRings:${userId}`;

const ringStorage = (): Storage | undefined => {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
};

const writeHandledRings = (store: Storage | undefined, key: string, rings: Map<string, number>) => {
  if (rings.size) setStorageItemSafe(store, key, JSON.stringify(Object.fromEntries(rings)));
  else removeStorageItemSafe(store, key);
};

const readHandledRings = (store: Storage | undefined, key: string) => {
  const rings = new Map<string, number>();
  const raw = getStorageItemSafe(store, key);
  if (!raw) return rings;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const entries = Object.entries(parsed) as [string, unknown][];
      const now = Date.now();
      for (const [id, expiry] of entries) {
        if (typeof expiry === 'number' && Number.isFinite(expiry) && expiry > now)
          rings.set(id, expiry);
      }
      if (rings.size === entries.length) return rings;
    }
  } catch {
    // Unreadable storage does not prevent incoming rings.
  }
  writeHandledRings(store, key, rings);
  return rings;
};

/** Keeps a handled ring from replaying on this tab's next load, without forcing a sync save. */
const rememberHandledRing = (userId: string, ring: IncomingRing): void => {
  if (ring.expiresAt <= Date.now()) return;
  const store = ringStorage();
  const key = handledRingKey(userId);
  const rings = readHandledRings(store, key);
  rings.set(ring.eventId, ring.expiresAt);
  writeHandledRings(store, key, rings);
};

/** A withdrawal must belong to the call that rang, not an earlier call in the same room. */
const callerWithdrawal = (room: Room, ring: IncomingRing, notification: MatrixEvent) => {
  const relation = notification.getContent()['m.relates_to'] as
    { rel_type?: unknown; event_id?: unknown } | undefined;
  const parentId =
    relation?.rel_type === RelationType.Reference && typeof relation.event_id === 'string'
      ? relation.event_id
      : undefined;
  const matches = (event: MatrixEvent, allowStateKey: boolean) => {
    if (
      !matchesEnum(event.getType(), EventType.GroupCallMemberPrefix) ||
      event.getSender() !== ring.sender ||
      event.isRedacted() ||
      Object.keys(event.getContent()).length > 0
    )
      return false;
    // A retried ring can reach the server after its exact linked withdrawal.
    if (parentId !== undefined && event.getUnsigned().replaces_state === parentId) return true;
    if (!allowStateKey || event.getTs() < notification.getTs()) return false;
    if (parentId === undefined) return true;
    const key = room.findEventById(parentId)?.getStateKey();
    return key !== undefined && event.getStateKey() === key;
  };
  return {
    linked: parentId !== undefined,
    matchesState: (event: MatrixEvent) => matches(event, true),
    matchesLink: (event: MatrixEvent) => matches(event, false),
  };
};

export type RingWatcher = {
  onRing: (ring: IncomingRing) => void;
  onCleared?: (eventId: string) => void;
};

/**
 * Follows the rings and declines that sync delivers to this account, starting with those it
 * delivered before this started, as the client's recorder kept them. An encrypted one whose
 * room key comes late (to-device lag, a forwarded or backed-up key) is read when the SDK decrypts it
 * again: a failed attempt announces itself as decrypted too, so the wait lasts until an attempt
 * works or no ring sent then could still be ringing. Owns completion of the displayed ring.
 */
export const watchRings = (mx: MatrixClient, watcher: RingWatcher) => {
  const myUserId = mx.getSafeUserId();
  let stopped = false;
  const decryptions = createDecryptionWaits();
  // A ring read after its decline (its room key came late) does not ring. The catch-up below reads
  // rings as their decryption ends: one that sync delivered before a ring that rang would replace a
  // newer ring, and does not ring either. The same applies when the SDK stores a room late.
  // Live rings that did not need to wait for their room still ring as their decryption ends.
  const declinedRings = new Set<string>();
  const caughtUp = takeRecentLiveEvents(mx);
  const caughtUpCount = caughtUp.length;
  let nextDelivery = caughtUpCount;
  let newestRung = -1;

  const pendingRooms = new Map<
    string,
    { ring: IncomingRing; read: () => void; timer: ReturnType<typeof setTimeout> }
  >();
  const removePending = (eventId: string) => {
    const pending = pendingRooms.get(eventId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRooms.delete(eventId);
  };
  const couldRing = (ring: IncomingRing, deliveredAt: number, waitedForRoom: boolean) =>
    !stopped &&
    ring.expiresAt > Date.now() &&
    ((!waitedForRoom && deliveredAt >= caughtUpCount) || deliveredAt >= newestRung) &&
    !declinedRings.has(ring.eventId) &&
    !readHandledRings(ringStorage(), handledRingKey(myUserId)).has(ring.eventId);

  let current: IncomingRing | undefined;
  let stopCurrent = () => {};
  let connectedRoom: string | undefined;
  const finish = (ring: IncomingRing, handled: boolean) => {
    if (stopped) return;
    if (handled) rememberHandledRing(myUserId, ring);
    if (current?.eventId !== ring.eventId) return;
    stopCurrent();
    stopCurrent = () => {};
    current = undefined;
    watcher.onCleared?.(ring.eventId);
  };

  const follow = (
    room: Room,
    session: MatrixRTCSession,
    ring: IncomingRing,
    event: MatrixEvent
  ) => {
    const withdrawal = callerWithdrawal(room, ring, event);
    const members = activeMemberships(session);
    const callerStillHere =
      !withdrawal.linked && members.some((member) => member.userId === ring.sender);
    const hasOtherParticipant = members.some(
      (member) => member.userId !== ring.sender && member.userId !== myUserId
    );
    // A redial can already have replaced the withdrawal in room state. In the loaded timeline,
    // require the exact replaced event: the same state key can belong to several calls.
    const callerWithdrew = () =>
      (!callerStillHere &&
        room
          .getLiveTimeline()
          .getState(EventTimeline.FORWARDS)
          ?.getStateEvents(EventType.GroupCallMemberPrefix)
          .some(withdrawal.matchesState)) ||
      (withdrawal.linked && room.getLiveTimeline().getEvents().some(withdrawal.matchesLink));
    if (
      connectedRoom === room.roomId ||
      members.some((member) => member.userId === myUserId) ||
      // The caller's withdrawal does not establish that another participant's call ended.
      (!hasOtherParticipant && callerWithdrew())
    ) {
      finish(ring, true);
      return false;
    }
    stopCurrent();
    current = ring;
    // Once displayed, Answer joins the room call, not the device that sent the ring.
    // An initially empty list can mean memberships have not loaded yet.
    let sawMembers = members.length > 0;
    const check = () => {
      const remaining = activeMemberships(session);
      if (
        remaining.some((member) => member.userId === myUserId) ||
        (sawMembers && remaining.length === 0)
      )
        finish(ring, true);
      else if (remaining.length > 0) sawMembers = true;
    };
    session.on(MatrixRTCSessionEvent.MembershipsChanged, check);
    const timeout = setTimeout(() => finish(ring, false), ring.expiresAt - Date.now());
    stopCurrent = () => {
      clearTimeout(timeout);
      session.off(MatrixRTCSessionEvent.MembershipsChanged, check);
    };
    return true;
  };

  const announce = async (
    room: Room,
    ring: IncomingRing,
    event: MatrixEvent,
    deliveredAt: number,
    waitedForRoom: boolean
  ) => {
    const session = mx.matrixRTC.getRoomSession(room);
    // Sync can emit the ring while a room still says invite, then apply the join in that batch.
    await session.ensureRecalculateSessionMembers().catch(() => undefined);
    if (declinedRings.has(ring.eventId)) {
      finish(ring, true);
      return;
    }
    if (
      !couldRing(ring, deliveredAt, waitedForRoom) ||
      !matchesEnum(room.getMyMembership(), KnownMembership.Join)
    )
      return;
    if (!follow(room, session, ring, event)) return;
    newestRung = Math.max(newestRung, deliveredAt);
    watcher.onRing(ring);
  };

  /** `deliveredAt` places a caught-up event in the order sync delivered it. */
  const read = (event: MatrixEvent, deliveredAt: number, waitedForRoom = false) => {
    const declined = declinedRingId(event, myUserId);
    if (declined) {
      declinedRings.add(declined);
      const ring = current?.eventId === declined ? current : pendingRooms.get(declined)?.ring;
      if (ring) finish(ring, true);
      removePending(declined);
      return;
    }
    const ring = readRing(event, myUserId);
    if (!ring) return;
    if (declinedRings.has(ring.eventId)) {
      finish(ring, true);
      return;
    }
    if (!couldRing(ring, deliveredAt, waitedForRoom)) return;
    const room = mx.getRoom(ring.roomId);
    if (room) {
      void announce(room, ring, event, deliveredAt, waitedForRoom).catch(() => undefined);
    } else if (!pendingRooms.has(ring.eventId)) {
      pendingRooms.set(ring.eventId, {
        ring,
        read: () => read(event, deliveredAt, true),
        timer: setTimeout(() => removePending(ring.eventId), ring.expiresAt - Date.now()),
      });
    }
  };

  const onRoomStored = (room: Room) => {
    // The SDK can deliver timeline events before it stores the room and announces it here.
    for (const [id, pending] of pendingRooms) {
      if (pending.ring.roomId !== room.roomId) continue;
      removePending(id);
      pending.read();
    }
  };

  const consider = async (event: MatrixEvent, deliveredAt: number) => {
    await mx.decryptEventIfNeeded(event).catch(() => undefined);
    if (stopped) return;
    if (!event.isDecryptionFailure()) {
      read(event, deliveredAt);
      return;
    }
    const left = MAX_RING_LIFETIME_MS - (Date.now() - event.getTs());
    decryptions.wait(event, left, () => read(event, deliveredAt));
  };

  const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (event, _room, older, gone, at) => {
    // Back-pagination and removals are history; only what the sync just delivered rings.
    if (older || gone || at?.liveEvent !== true) return;
    consider(event, nextDelivery++).catch(() => undefined);
  };
  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(ClientEvent.Room, onRoomStored);
  // Sync may have delivered rings before this started, while the app's pages still loaded.
  // The recorder was taken in the same step as the subscription, so no ring reaches both.
  // Rings of rooms the user has left since do not ring.
  caughtUp.forEach((event, index) => {
    const room = mx.getRoom(event.getRoomId());
    if (!room || !matchesEnum(room.getMyMembership(), KnownMembership.Leave)) {
      consider(event, index).catch(() => undefined);
    }
  });
  return {
    handle: (ring: IncomingRing) => finish(ring, true),
    setConnectedRoom: (roomId: string | undefined) => {
      connectedRoom = roomId;
      if (current && current.roomId === roomId) finish(current, true);
    },
    stop: () => {
      stopped = true;
      stopCurrent();
      decryptions.stop();
      mx.off(RoomEvent.Timeline, onTimeline);
      mx.off(ClientEvent.Room, onRoomStored);
      for (const id of pendingRooms.keys()) removePending(id);
    },
  };
};
