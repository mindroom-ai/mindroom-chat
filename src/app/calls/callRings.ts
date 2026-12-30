import {
  EventType,
  KnownMembership,
  RelationType,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { createDecryptionWaits } from '../matrix/decryptionWaits';
import { RECENT_LIVE_EVENTS_MS, takeRecentLiveEvents } from '../matrix/client/recentLiveEvents';
import { matchesEnum } from '../lib/matchesEnum';
import { getStorageItemSafe, setStorageItemSafe } from '../lib/safeLocalStorage';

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

const readHandledRings = (store: Storage | undefined, key: string, now = Date.now()) => {
  const rings = new Map<string, number>();
  const raw = getStorageItemSafe(store, key);
  if (!raw) return rings;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rings;
    for (const [id, expiry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof expiry === 'number' && Number.isFinite(expiry) && expiry > now)
        rings.set(id, expiry);
    }
  } catch {
    // Unreadable storage does not prevent incoming rings.
  }
  return rings;
};

/** Keeps a handled ring quiet on this account's next load in the same tab. */
export const rememberHandledRing = (userId: string, eventId: string, expiresAt: number): void => {
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return;
  const store = ringStorage();
  const key = handledRingKey(userId);
  const rings = readHandledRings(store, key, now);
  rings.set(eventId, Math.max(expiresAt, rings.get(eventId) ?? 0));
  setStorageItemSafe(store, key, JSON.stringify(Object.fromEntries(rings)));
};

/** What a {@link watchRings} caller hears about. */
export type RingWatcher = {
  onRing: (ring: IncomingRing) => void;
  /** This account said no to the ring with this event ID, on this device or another. */
  onDeclined: (ringEventId: string) => void;
};

/**
 * Follows the rings and declines that sync delivers to this account, starting with those it
 * delivered before this started, as the client's recorder kept them. An encrypted one whose
 * room key comes late (to-device lag, a forwarded or backed-up key) is read when the SDK decrypts it
 * again: a failed attempt announces itself as decrypted too, so the wait lasts until an attempt
 * works or no ring sent then could still be ringing. Returns what stops following.
 */
export const watchRings = (mx: MatrixClient, watcher: RingWatcher): (() => void) => {
  const myUserId = mx.getSafeUserId();
  const handledKey = handledRingKey(myUserId);
  let stopped = false;
  const decryptions = createDecryptionWaits();
  // A ring read after its decline (its room key came late) does not ring. The catch-up below reads
  // rings as their decryption ends: one that sync delivered before a ring that rang would replace a
  // newer ring, and does not ring either. Live rings all come after the caught-up ones.
  const declinedRings = new Set<string>();
  let newestRung = -1;

  /** `deliveredAt` places a caught-up event in the order sync delivered them. */
  const read = (event: MatrixEvent, deliveredAt = Infinity) => {
    const declined = declinedRingId(event, myUserId);
    if (declined) {
      declinedRings.add(declined);
      rememberHandledRing(myUserId, declined, event.getTs() + MAX_RING_LIFETIME_MS);
      watcher.onDeclined(declined);
      return;
    }
    const ring = readRing(event, myUserId);
    if (!ring || declinedRings.has(ring.eventId) || deliveredAt < newestRung) return;
    if (readHandledRings(ringStorage(), handledKey).has(ring.eventId)) return;
    newestRung = deliveredAt;
    watcher.onRing(ring);
  };

  const consider = async (event: MatrixEvent, deliveredAt?: number) => {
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
    consider(event).catch(() => undefined);
  };
  mx.on(RoomEvent.Timeline, onTimeline);
  // Sync may have delivered rings before this started, while the app's pages still loaded. Taken
  // in the same step as the subscription, none of them reaches the listener too. Rings of rooms the
  // user has left since do not ring.
  takeRecentLiveEvents(mx)
    .filter((event) =>
      matchesEnum(mx.getRoom(event.getRoomId())?.getMyMembership(), KnownMembership.Join)
    )
    .forEach((event, index) => {
      consider(event, index).catch(() => undefined);
    });
  return () => {
    stopped = true;
    decryptions.stop();
    mx.off(RoomEvent.Timeline, onTimeline);
  };
};
