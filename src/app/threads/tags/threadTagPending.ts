import { useCallback, useSyncExternalStore } from 'react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  MINDROOM_THREAD_TAGS_EVENT,
  parsePerTagStateKey,
  RESOLVED_TAG,
  type TagMetadata,
  type ThreadTagsContent,
} from '../../event-store/threads/threadTags';
import { getStateEvent } from '../../matrix/room';

// A sync with no proof of the acknowledged removal leaves the overlay until expiry.
const PENDING_TIMEOUT_MS = 15000;

type TagWriteReceipt = { readonly stateKey: string; eventId?: string };
type PendingTagWrite = { metadata: TagMetadata | null; receipt?: TagWriteReceipt };

type PendingThread = {
  writes: Map<string, PendingTagWrite>;
  timeout: ReturnType<typeof setTimeout>;
};

/** Pending writes belong to the SDK room that sent them, not any room with the same ID. */
const pendingTags = new Map<Room, { threads: Map<string, PendingThread>; version: number }>();
let pendingVersion = 0;
type PendingThreadTagsListener = (room: Room, threadRootId: string, local: boolean) => void;
const pendingListeners = new Set<PendingThreadTagsListener>();

export const hasPendingThreadTags = (
  room: Room,
  threadRootId: string,
  tagName?: string
): boolean => {
  const writes = pendingTags.get(room)?.threads.get(threadRootId)?.writes;
  return tagName === undefined ? writes !== undefined : writes?.has(tagName) === true;
};

/** This client's write time for provisional Done ordering only, not a server receipt. */
export const pendingResolveOrderTs = (room: Room | undefined, threadRootId: string) => {
  const tag =
    room && pendingTags.get(room)?.threads.get(threadRootId)?.writes.get(RESOLVED_TAG)?.metadata;
  if (!tag) return undefined;
  const ts = Date.parse(tag.set_at);
  return Number.isFinite(ts) ? ts : undefined;
};

const emitPendingChange = (room: Room, threadRootId: string, local = true) => {
  const pending = pendingTags.get(room);
  if (pending) pending.version = ++pendingVersion;
  pendingListeners.forEach((listener) => listener(room, threadRootId, local));
};

const deletePendingThread = (room: Room, threadRootId: string) => {
  const threads = pendingTags.get(room)?.threads;
  const pending = threads?.get(threadRootId);
  if (!threads || !pending) return;
  clearTimeout(pending.timeout);
  threads.delete(threadRootId);
  if (threads.size === 0) pendingTags.delete(room);
};

export const subscribePendingThreadTags = (listener: PendingThreadTagsListener): (() => void) => {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
};

export const usePendingThreadTagsVersion = (room: Room) => {
  const subscribe = useCallback(
    (change: () => void) =>
      subscribePendingThreadTags((changedRoom) => {
        if (changedRoom === room) change();
      }),
    [room]
  );
  const getVersion = useCallback(() => pendingTags.get(room)?.version ?? 0, [room]);
  return useSyncExternalStore(subscribe, getVersion, getVersion);
};

/** Records a tag write this client is sending: the tag's metadata, or `null` to remove it. */
export const setPendingThreadTag = (
  room: Room,
  threadRootId: string,
  tagName: string,
  metadata: TagMetadata | null,
  receipt?: TagWriteReceipt
) => {
  const current = pendingTags.get(room);
  const owner = current ?? { threads: new Map<string, PendingThread>(), version: 0 };
  const { threads } = owner;
  const pending = threads.get(threadRootId);
  if (pending) clearTimeout(pending.timeout);
  const writes = pending?.writes ?? new Map<string, PendingTagWrite>();
  writes.set(tagName, { metadata, receipt });
  const timeout = setTimeout(() => {
    deletePendingThread(room, threadRootId);
    // Expiry is local because it rolls back this client's optimistic write.
    emitPendingChange(room, threadRootId);
  }, PENDING_TIMEOUT_MS);
  threads.set(threadRootId, { writes, timeout });
  pendingTags.set(room, owner);
  emitPendingChange(room, threadRootId);
};

/** Forgets one tag write without clearing a replacement. */
export const clearPendingThreadTag = (
  room: Room,
  threadRootId: string,
  tagName: string,
  expected?: TagWriteReceipt,
  local = true
) => {
  const writes = pendingTags.get(room)?.threads.get(threadRootId)?.writes;
  if (!writes || (expected && writes.get(tagName)?.receipt !== expected) || !writes.delete(tagName))
    return;
  if (writes.size === 0) deletePendingThread(room, threadRootId);
  emitPendingChange(room, threadRootId, local);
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
  const write = pendingTags.get(room)?.threads.get(threadRootId)?.writes.get(tagName);
  if (!eventId || write?.receipt !== receipt) return;
  receipt.eventId = eventId;
  const timelines = room.getUnfilteredTimelineSet();
  const holder = timelines.getTimelineForEvent(eventId);
  if (
    stateConfirmsRemoval(room, receipt.stateKey, eventId) ||
    (holder && timelines.isTimelineInLiveChain(holder))
  ) {
    clearPendingThreadTag(room, threadRootId, tagName, receipt, false);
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
  const receipt = pendingTags.get(room)?.threads.get(threadRootId)?.writes.get(tagName)?.receipt;
  if (
    receipt?.eventId &&
    stateKey === receipt.stateKey &&
    (live ? eventId === receipt.eventId : stateConfirmsRemoval(room, stateKey, receipt.eventId))
  ) {
    clearPendingThreadTag(room, threadRootId, tagName, receipt, false);
  }
};

const isWriteInState = (tag: TagMetadata | undefined, write: TagMetadata) =>
  !!tag && tag.set_by === write.set_by && tag.set_at === write.set_at;

/** The thread's live tags with this client's pending writes on top; `live` itself without any. */
export const withPendingThreadTags = (
  room: Room,
  threadRootId: string,
  live: ThreadTagsContent
): ThreadTagsContent => {
  const writes = pendingTags.get(room)?.threads.get(threadRootId)?.writes;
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

/** Aggregate metadata matches additions only. Removals need proof of the acknowledged event ID. */
export const settlePendingThreadTags = (
  room: Room,
  threadRootId: string,
  live: ThreadTagsContent,
  echoedTagName?: string
) => {
  const writes = pendingTags.get(room)?.threads.get(threadRootId)?.writes;
  if (!writes) return;
  const before = writes.size;
  writes.forEach(({ metadata }, tagName) => {
    if (echoedTagName !== undefined && tagName !== echoedTagName) return;
    if (metadata && isWriteInState(live.tags[tagName], metadata)) writes.delete(tagName);
  });
  if (writes.size === before) return;
  if (writes.size === 0) deletePendingThread(room, threadRootId);
  emitPendingChange(room, threadRootId, false);
};

/** The threads of the room with pending tag writes. */
export const getPendingThreadTagRootIds = (room: Room): string[] => [
  ...(pendingTags.get(room)?.threads.keys() ?? []),
];

export const resetPendingThreadTagsForTests = (): void => {
  pendingTags.forEach(({ threads }) => threads.forEach(({ timeout }) => clearTimeout(timeout)));
  pendingTags.clear();
};
