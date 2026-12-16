import { useSyncExternalStore } from 'react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
  parsePerTagStateKey,
  type TagMetadata,
  type ThreadTagsContent,
} from '../../event-store/threads/threadTags';
import { getStateEvent } from '../../matrix/room';

// A sync with no proof of the acknowledged removal leaves the overlay until expiry.
const PENDING_TIMEOUT_MS = 15000;

type TagWriteReceipt = { eventId?: string };
type PendingTagWrite = { metadata: TagMetadata | null; receipt?: TagWriteReceipt };

/** This client's tag writes that room state does not show yet, one per tag and thread. */
const pendingTags = new Map<string, Map<string, PendingTagWrite>>();
const pendingTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
type PendingThreadTagsListener = (roomId: string, threadRootId: string, local: boolean) => void;
const pendingListeners = new Set<PendingThreadTagsListener>();
let pendingVersion = 0;

const pendingKey = (roomId: string, threadRootId: string): string => `${roomId}\0${threadRootId}`;

export const hasPendingThreadTags = (
  roomId: string,
  threadRootId: string,
  tagName?: string
): boolean => {
  const writes = pendingTags.get(pendingKey(roomId, threadRootId));
  return tagName === undefined ? writes !== undefined : writes?.has(tagName) === true;
};

const emitPendingChange = (roomId: string, threadRootId: string, local = true) => {
  pendingVersion += 1;
  pendingListeners.forEach((listener) => listener(roomId, threadRootId, local));
};

const clearPendingTimeout = (key: string) => {
  const timeout = pendingTimeouts.get(key);
  if (timeout !== undefined) {
    clearTimeout(timeout);
    pendingTimeouts.delete(key);
  }
};

export const subscribePendingThreadTags = (listener: PendingThreadTagsListener): (() => void) => {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
};

const getPendingVersion = () => pendingVersion;

export const usePendingThreadTagsVersion = () =>
  useSyncExternalStore(subscribePendingThreadTags, getPendingVersion, getPendingVersion);

const clearPendingThreadTags = (roomId: string, threadRootId: string) => {
  const key = pendingKey(roomId, threadRootId);
  const had = pendingTags.delete(key);
  clearPendingTimeout(key);
  // Expiry is local because it rolls back this client's optimistic write.
  if (had) emitPendingChange(roomId, threadRootId);
};

/** Records a tag write this client is sending: the tag's metadata, or `null` to remove it. */
export const setPendingThreadTag = (
  roomId: string,
  threadRootId: string,
  tagName: string,
  metadata: TagMetadata | null,
  receipt?: TagWriteReceipt
) => {
  const key = pendingKey(roomId, threadRootId);
  const writes = pendingTags.get(key) ?? new Map<string, PendingTagWrite>();
  writes.set(tagName, { metadata, receipt });
  pendingTags.set(key, writes);
  clearPendingTimeout(key);
  pendingTimeouts.set(
    key,
    setTimeout(() => {
      clearPendingThreadTags(roomId, threadRootId);
    }, PENDING_TIMEOUT_MS)
  );
  emitPendingChange(roomId, threadRootId);
};

/** Forgets one tag write without clearing a replacement. */
export const clearPendingThreadTag = (
  roomId: string,
  threadRootId: string,
  tagName: string,
  expected?: TagWriteReceipt,
  local = true
) => {
  const key = pendingKey(roomId, threadRootId);
  const writes = pendingTags.get(key);
  if (!writes || (expected && writes.get(tagName)?.receipt !== expected) || !writes.delete(tagName))
    return;
  if (writes.size === 0) {
    pendingTags.delete(key);
    clearPendingTimeout(key);
  }
  emitPendingChange(roomId, threadRootId, local);
};

const stateConfirmsRemoval = (room: Room, stateKey: string, eventId: string) => {
  const current = getStateEvent(room, MINDROOM_THREAD_TAGS_EVENT, stateKey);
  return (
    !!current?.getId() &&
    (current.getId() === eventId || current.getUnsigned().replaces_state === eventId)
  );
};

/** The echo may have arrived before the PUT response, even if state_after superseded it. */
export const acknowledgePendingThreadTagRemoval = (
  room: Room,
  threadRootId: string,
  tagName: string,
  receipt: TagWriteReceipt,
  eventId: string
) => {
  const write = pendingTags.get(pendingKey(room.roomId, threadRootId))?.get(tagName);
  if (!eventId || write?.receipt !== receipt) return;
  receipt.eventId = eventId;
  const stateKey = buildPerTagStateKey(threadRootId, tagName);
  const timelines = room.getUnfilteredTimelineSet();
  const holder = timelines.getTimelineForEvent(eventId);
  if (
    stateConfirmsRemoval(room, stateKey, eventId) ||
    (holder && timelines.isTimelineInLiveChain(holder))
  ) {
    clearPendingThreadTag(room.roomId, threadRootId, tagName, receipt, false);
  }
};

/** Only the acknowledged removal or its current direct successor confirms it. */
export const observePendingThreadTagEcho = (room: Room, event: MatrixEvent, live = false) => {
  if (event.getType() !== MINDROOM_THREAD_TAGS_EVENT) return;
  const eventId = event.getId();
  const stateKey = event.getStateKey();
  const parsed = stateKey && parsePerTagStateKey(stateKey);
  if (!eventId || !parsed) return;
  const { threadRootId, tagName } = parsed;
  const receipt = pendingTags.get(pendingKey(room.roomId, threadRootId))?.get(tagName)?.receipt;
  if (
    receipt?.eventId &&
    stateKey === buildPerTagStateKey(threadRootId, tagName) &&
    (live ? eventId === receipt.eventId : stateConfirmsRemoval(room, stateKey, receipt.eventId))
  ) {
    clearPendingThreadTag(room.roomId, threadRootId, tagName, receipt, false);
  }
};

const isWriteInState = (tag: TagMetadata | undefined, write: TagMetadata) =>
  !!tag && tag.set_by === write.set_by && tag.set_at === write.set_at;

/** The thread's live tags with this client's pending writes on top; `live` itself without any. */
export const withPendingThreadTags = (
  roomId: string,
  threadRootId: string,
  live: ThreadTagsContent
): ThreadTagsContent => {
  const writes = pendingTags.get(pendingKey(roomId, threadRootId));
  if (!writes) return live;
  const tags = { ...live.tags };
  writes.forEach(({ metadata }, tagName) => {
    if (metadata) tags[tagName] = metadata;
    else delete tags[tagName];
  });
  return {
    tags: Object.fromEntries(
      Object.entries(tags).sort(([left], [right]) => left.localeCompare(right))
    ),
  };
};

/** Matching aggregate metadata still settles additions, limited to one tag for per-tag events. */
export const settlePendingThreadTags = (
  roomId: string,
  threadRootId: string,
  live: ThreadTagsContent,
  echoedTagName?: string
) => {
  const key = pendingKey(roomId, threadRootId);
  const writes = pendingTags.get(key);
  if (!writes) return;
  const before = writes.size;
  writes.forEach(({ metadata }, tagName) => {
    if (echoedTagName !== undefined && tagName !== echoedTagName) return;
    if (metadata && isWriteInState(live.tags[tagName], metadata)) writes.delete(tagName);
  });
  if (writes.size === before) return;
  if (writes.size === 0) {
    pendingTags.delete(key);
    clearPendingTimeout(key);
  }
  emitPendingChange(roomId, threadRootId, false);
};

/** The threads of the room with pending tag writes. */
export const getPendingThreadTagRootIds = (roomId: string): string[] => {
  const prefix = `${roomId}\0`;
  return [...pendingTags.keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
};

export const resetPendingThreadTagsForTests = () => {
  pendingTags.forEach((_, key) => {
    const separator = key.indexOf('\0');
    clearPendingThreadTags(key.slice(0, separator), key.slice(separator + 1));
  });
};
