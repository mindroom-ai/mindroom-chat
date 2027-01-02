import { useCallback, useSyncExternalStore } from 'react';
import { EventTimeline, type MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  aggregateThreadTagEvents,
  isDraftReopenTombstone,
  MINDROOM_THREAD_TAGS_EVENT,
  parsePerTagStateKey,
  type TagMetadata,
  type ThreadTagsContent,
} from '../../event-store/threads/threadTags';
import { getStateEvent } from '../../matrix/room';

// An unconfirmed optimistic write expires if sync never proves that it landed.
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
/** The key of a single write, whether a new addition or a removal (including rollback). */
type PendingThreadTagChange = { tagName: string; added: boolean };
type PendingThreadTagsListener = (
  room: Room,
  threadRootId: string,
  local: boolean,
  change?: PendingThreadTagChange
) => void;
const pendingListeners = new Set<PendingThreadTagsListener>();

export const hasPendingThreadTags = (
  room: Room,
  threadRootId: string,
  tagName?: string
): boolean => {
  const writes = pendingTags.get(room)?.threads.get(threadRootId)?.writes;
  return tagName === undefined ? writes !== undefined : writes?.has(tagName) === true;
};

const emitPendingChange = (
  room: Room,
  threadRootId: string,
  local = true,
  change?: PendingThreadTagChange
) => {
  const pending = pendingTags.get(room);
  if (pending) pending.version = ++pendingVersion;
  pendingListeners.forEach((listener) => listener(room, threadRootId, local, change));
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

/** Moves with every change to the room's pending writes; 0 without any. */
export const getPendingThreadTagsVersion = (room: Room) => pendingTags.get(room)?.version ?? 0;

export const usePendingThreadTagsVersion = (room: Room) => {
  const subscribe = useCallback(
    (change: () => void) =>
      subscribePendingThreadTags((changedRoom) => {
        if (changedRoom === room) change();
      }),
    [room]
  );
  const getVersion = useCallback(() => getPendingThreadTagsVersion(room), [room]);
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
  emitPendingChange(room, threadRootId, true, { tagName, added: metadata !== null });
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
  emitPendingChange(room, threadRootId, local, { tagName, added: false });
};

const stateConfirmsWrite = (room: Room, stateKey: string, eventId: string) => {
  const current = getStateEvent(room, MINDROOM_THREAD_TAGS_EVENT, stateKey);
  return (
    !!current?.getId() &&
    (current.getId() === eventId || current.getUnsigned().replaces_state === eventId)
  );
};

const timelineConfirmsWrite = (room: Room, eventId: string) => {
  const timelines = room.getUnfilteredTimelineSet?.();
  const holder = timelines?.getTimelineForEvent?.(eventId);
  return !!(holder && timelines?.isTimelineInLiveChain(holder));
};

const receiptIsConfirmed = (room: Room, { stateKey, eventId }: TagWriteReceipt) =>
  !!eventId &&
  (stateConfirmsWrite(room, stateKey, eventId) || timelineConfirmsWrite(room, eventId));

const pendingReceipt = (room: Room, threadRootId: string, tagName: string) =>
  pendingTags.get(room)?.threads.get(threadRootId)?.writes.get(tagName)?.receipt;

/** Reconcile confirmed writes even when no index subscriber observed the sync. */
const reconcilePendingThreadTagWrite = (room: Room, threadRootId: string, tagName: string) => {
  const receipt = pendingReceipt(room, threadRootId, tagName);
  if (receipt && receiptIsConfirmed(room, receipt)) {
    clearPendingThreadTag(room, threadRootId, tagName, receipt, false);
  }
};

/** The echo may have arrived before the PUT response, even if state_after superseded it. */
export const acknowledgePendingThreadTagWrite = (
  room: Room,
  threadRootId: string,
  tagName: string,
  receipt: TagWriteReceipt,
  eventId: string | undefined
) => {
  if (!eventId || pendingReceipt(room, threadRootId, tagName) !== receipt) return;
  receipt.eventId = eventId;
  reconcilePendingThreadTagWrite(room, threadRootId, tagName);
};

/** Settle on the acknowledged live echo, or when current state proves the write landed. */
export const observePendingThreadTagEcho = (room: Room, event: MatrixEvent, live = false) => {
  if (event.getType() !== MINDROOM_THREAD_TAGS_EVENT) return;
  const eventId = event.getId();
  const stateKey = event.getStateKey();
  const parsed = stateKey && parsePerTagStateKey(stateKey);
  if (!eventId || !parsed) return;
  const { threadRootId, tagName } = parsed;
  const receipt = pendingReceipt(room, threadRootId, tagName);
  if (
    receipt?.eventId &&
    stateKey === receipt.stateKey &&
    (live ? eventId === receipt.eventId : receiptIsConfirmed(room, receipt))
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

export const getEffectiveThreadTags = (room: Room, threadRootId: string): ThreadTagsContent => {
  const events =
    room
      .getLiveTimeline()
      .getState(EventTimeline.FORWARDS)
      ?.getStateEvents(MINDROOM_THREAD_TAGS_EVENT) ?? [];
  const live = aggregateThreadTagEvents(events).get(threadRootId) ?? { tags: {} };
  return withPendingThreadTags(room, threadRootId, live);
};

export const getDraftReopenTombstone = (room: Room, stateKey: string) => {
  const canonical = getStateEvent(room, MINDROOM_THREAD_TAGS_EVENT, stateKey);
  return isDraftReopenTombstone(canonical?.getContent()) ? canonical : undefined;
};

/** Reconcile a pending write before deciding whether a redundant removal would erase provenance. */
export const reconcileAndShouldSkipDraftReopenRemoval = (
  room: Room,
  threadRootId: string,
  tagName: string,
  stateKey: string,
  priorDraftTombstoneId?: string
): boolean => {
  reconcilePendingThreadTagWrite(room, threadRootId, tagName);
  const tombstone = getDraftReopenTombstone(room, stateKey);
  // The tombstone Undo's Resolve started from does not prove that Resolve was superseded.
  if (
    !tombstone ||
    (priorDraftTombstoneId !== undefined && tombstone.getId() === priorDraftTombstoneId)
  ) {
    return false;
  }
  return !getEffectiveThreadTags(room, threadRootId).tags[tagName];
};

/** The receipt is proof for a tracked write; only untracked additions can match aggregate metadata. */
export const settlePendingThreadTags = (
  room: Room,
  threadRootId: string,
  live: ThreadTagsContent,
  echoedTagName?: string
) => {
  const writes = pendingTags.get(room)?.threads.get(threadRootId)?.writes;
  if (!writes) return;
  const before = writes.size;
  writes.forEach(({ metadata, receipt }, tagName) => {
    if (echoedTagName !== undefined && tagName !== echoedTagName) return;
    // Undo can restore the same set_at as an older event. That event doesn't prove this PUT landed.
    const confirmed = receipt
      ? receiptIsConfirmed(room, receipt)
      : metadata && isWriteInState(live.tags[tagName], metadata);
    if (confirmed) writes.delete(tagName);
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
