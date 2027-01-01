import type { IEvent } from 'matrix-js-sdk';
import { cloneRawEvent } from '../../../matrix/editEvent';
import { notifyThreadCacheChanged } from '../threadCacheChanges';
import { isCacheWritable, reportCacheWriteError } from '../cacheHealth';
import {
  collectExplicitRedactedEventIds,
  type RelationSnapshotMode,
} from '../../../matrix/eventRevision';
import { maybeScheduleEvictionCheck } from './cacheEviction';
import { enqueueCacheWork } from './cacheScheduler';
import {
  openCacheStore,
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  type CacheStoreWriteLease,
} from './cacheStoreDb';
import { recordAllThreadsRemovals } from './cacheStoreAllThreads';
import { hasUnsavedRoomCacheGap, whenRoomCacheGapsSaved } from './cacheStoreGap';
import { withAttachmentWriteScope, type SnapshotAttachmentOwner } from './cacheStoreAttachments';
import {
  filterPageableCachedThreadEvents,
  isOtherRoomEvent,
  normalizeCachedRoomEvents,
  normalizeCachedThreadEvents,
} from './cacheStoreNormalize';
import { NO_EVENT_IDS } from './cacheStoreEventRows';
import {
  collectRedactedIdsWithoutMarker,
  runScrubRedactedRelationsTxn,
} from './cacheStoreRedactionScrub';
import {
  type RoomSave,
  type ThreadSave,
  type LeasedThreadSave,
  type PreparedThreadSave,
  type ChunkProgress,
  hasCurrentLease,
  runSaveRoomAndThreadBatchTxn,
} from './cacheStoreSaveTransaction';

const threadEvidence = ({ rawEvents, rootEvent }: ThreadSave) =>
  rootEvent ? [...rawEvents, rootEvent] : rawEvents;

const fenceRedactions = (lease: CacheStoreWriteLease, events: readonly Partial<IEvent>[]) => {
  const { roomId } = lease;
  if (roomId)
    recordAllThreadsRemovals(
      lease,
      collectExplicitRedactedEventIds(events.filter((raw) => !isOtherRoomEvent(raw, roomId)))
    );
};

const collectRedactedTombstones = (
  rawEvents: readonly Partial<IEvent>[]
): Map<string, Partial<IEvent>> => {
  const tombstones = new Map<string, Partial<IEvent>>();
  rawEvents.forEach((rawEvent) => {
    if (typeof rawEvent.event_id === 'string' && rawEvent.unsigned?.redacted_because) {
      tombstones.set(rawEvent.event_id, rawEvent);
    }
  });
  return tombstones;
};

/** Repair existing history independently of the disposable live write queue. */
export const scrubConfirmedSyncRedaction = (
  sessionId: string,
  roomId: string,
  raw: Partial<IEvent>,
  tombstone: Partial<IEvent> | undefined,
  loginCurrent: () => boolean
): Promise<void> => {
  const redacted = collectExplicitRedactedEventIds([raw]);
  if (!redacted.size) return Promise.resolve();
  const lease = captureCacheStoreWriteLease(sessionId, roomId, 'cache');
  const tombstones = collectRedactedTombstones(tombstone ? [cloneRawEvent(tombstone)] : []);
  // Retirement is not a revocation of an accepted loss, but login replacement or cache clear is.
  const current = () => loginCurrent() && isCacheStoreWriteLeaseCurrent(lease);
  return enqueueCacheWork(sessionId, 'write', async () => {
    if (!current()) return;
    const db = await openCacheStore(sessionId, 'existing');
    if (!db || !current()) return;
    const unmarked = await collectRedactedIdsWithoutMarker(db, roomId, redacted);
    if (!unmarked.size || !current()) return;
    recordAllThreadsRemovals(captureCacheStoreWriteLease(sessionId, roomId), unmarked);
    const roots = await runScrubRedactedRelationsTxn(
      db,
      sessionId,
      roomId,
      unmarked,
      tombstones,
      current
    );
    for (const threadId of roots) {
      if (current()) notifyThreadCacheChanged(sessionId, roomId, threadId);
    }
  }).catch((error: unknown) => {
    if (current()) reportCacheWriteError('roomEventCache.syncRedaction', error);
  });
};

export const saveRoomEventsToCacheCommitted = (
  sessionId: string,
  roomId: string,
  rawEvents: Partial<IEvent>[],
  beforeTokenForEarliest?: string | null,
  relationSnapshotMode: RelationSnapshotMode = 'partial',
  writeLease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId),
  attachmentOwners: readonly SnapshotAttachmentOwner[] = [],
  paginationAnchorEventIds?: ReadonlySet<string>
): Promise<boolean> =>
  saveRoomChunkToCacheCommitted({
    sessionId,
    roomId,
    writeLease,
    roomSave: {
      rawEvents,
      beforeTokenForEarliest,
      relationSnapshotMode,
      attachmentOwners,
      paginationAnchorEventIds,
    },
  });

export const saveRoomEventsToCache = async (
  ...args: Parameters<typeof saveRoomEventsToCacheCommitted>
): Promise<void> => {
  await saveRoomEventsToCacheCommitted(...args);
};

type QueuedThreadSave = LeasedThreadSave & { settle: (committed: boolean) => void };

const pendingThreadSaves = new Map<string, Map<string, QueuedThreadSave[]>>();

const saveCacheScopes = async (
  sessionId: string,
  roomId: string,
  roomSave: RoomSave | undefined,
  threadSaves: readonly LeasedThreadSave[],
  chunk?: ChunkProgress
): Promise<boolean | undefined> => {
  const current = () => (chunk ? hasCurrentLease(chunk) : threadSaves.some(hasCurrentLease));
  const writable = () => isCacheWritable() && current();
  if (!writable()) return false;
  try {
    const db = await openCacheStore(sessionId);
    if (!db || !writable()) return false;
    const inRoom = (raw: Partial<IEvent>) => !isOtherRoomEvent(raw, roomId);
    const roomEvents = roomSave?.rawEvents.filter(inRoom) ?? [];
    const normalizedEvents = normalizeCachedRoomEvents(roomEvents);
    const room =
      roomSave && normalizedEvents.length ? { ...roomSave, normalizedEvents } : undefined;
    const threads = threadSaves.filter(hasCurrentLease).map((save): PreparedThreadSave => {
      const rawEvents = save.rawEvents.filter(inRoom);
      return {
        ...save,
        rawEvents,
        rootEvent: isOtherRoomEvent(save.rootEvent, roomId) ? undefined : save.rootEvent,
        normalizedEvents: filterPageableCachedThreadEvents(
          normalizeCachedThreadEvents(rawEvents),
          save.threadId
        ),
      };
    });
    const evidence = () => [
      ...roomEvents,
      ...threads.filter(hasCurrentLease).flatMap(threadEvidence),
    ];
    const redacted = collectExplicitRedactedEventIds(evidence());
    let scrubbedRoots = NO_EVENT_IDS;
    if (redacted.size) {
      const unmarked = await collectRedactedIdsWithoutMarker(db, roomId, redacted);
      if (!writable()) return false;
      const liveEvidence = evidence();
      const scrub = new Set(
        [...collectExplicitRedactedEventIds(liveEvidence)].filter((id) => unmarked.has(id))
      );
      if (scrub.size) {
        scrubbedRoots = await runScrubRedactedRelationsTxn(
          db,
          sessionId,
          roomId,
          scrub,
          collectRedactedTombstones(liveEvidence),
          current
        );
      }
    }
    const writes = threads.filter((entry) => entry.normalizedEvents.length || entry.rootEvent);
    const gapPending = () => chunk && hasUnsavedRoomCacheGap(sessionId, roomId);
    let changed: string[] | null | undefined;
    try {
      changed = await enqueueCacheWork(sessionId, 'background', () => {
        if (!writable()) return Promise.resolve(undefined);
        // Release the slot so the marker can commit before this room batch retries.
        if (gapPending()) return Promise.resolve(null);
        const live = writes.filter(hasCurrentLease);
        const hasCheckpoint = chunk?.offlineProgressPatch;
        if (!room && !live.length && !hasCheckpoint) return Promise.resolve([]);
        const owners = [
          ...(room?.attachmentOwners ?? []),
          ...live.flatMap((save) => save.attachmentOwners ?? []),
        ];
        return withAttachmentWriteScope(db, roomId, owners, (scope) => {
          if (!writable()) return Promise.resolve(undefined);
          const ready = live.filter(hasCurrentLease);
          return room || ready.length || hasCheckpoint
            ? runSaveRoomAndThreadBatchTxn(db, sessionId, roomId, room, ready, scope, chunk)
            : Promise.resolve([]);
        });
      });
    } finally {
      // Let the batch settle before readers load its final state. An abort cannot undo the scrub.
      for (const threadId of scrubbedRoots) {
        if (current()) notifyThreadCacheChanged(sessionId, roomId, threadId);
      }
    }
    if (changed === null) return undefined;
    if (!changed) return false;
    for (const threadId of changed) {
      if (
        !scrubbedRoots.has(threadId) &&
        writes.some((save) => save.threadId === threadId && hasCurrentLease(save))
      )
        notifyThreadCacheChanged(sessionId, roomId, threadId);
    }
    if (!chunk?.skipEvictionCheck) maybeScheduleEvictionCheck(sessionId);
    return current();
  } catch (error) {
    if (current())
      reportCacheWriteError(chunk ? 'roomEventCache.save' : 'threadEventCache.save', error);
    return false;
  }
};

export const saveRoomChunkToCacheCommitted = async ({
  sessionId,
  roomId,
  roomSave,
  threadSaves = [],
  writeLease,
  offlineProgressPatch,
  skipEvictionCheck,
}: ChunkProgress & {
  sessionId: string;
  roomId: string;
  roomSave?: RoomSave;
  threadSaves?: readonly ThreadSave[];
}): Promise<boolean> => {
  if (!isCacheWritable() || !isCacheStoreWriteLeaseCurrent(writeLease)) return false;
  if (writeLease.roomId === roomId && writeLease.sessionId === sessionId)
    fenceRedactions(writeLease, [
      ...(roomSave?.rawEvents ?? []),
      ...threadSaves.flatMap(threadEvidence),
    ]);
  const entries = threadSaves.map((entry) => ({ ...entry, writeLease }));
  while (isCacheWritable() && isCacheStoreWriteLeaseCurrent(writeLease)) {
    // Do not hold the session's write slot while this room's gap marker is pending.
    await whenRoomCacheGapsSaved(sessionId, roomId);
    const committed = await enqueueCacheWork(sessionId, 'write', async () => {
      if (hasUnsavedRoomCacheGap(sessionId, roomId)) return undefined;
      return saveCacheScopes(sessionId, roomId, roomSave, entries, {
        writeLease,
        offlineProgressPatch,
        skipEvictionCheck,
      });
    });
    if (committed !== undefined) return committed;
  }
  return false;
};

const drainThreadSaves = async (sessionId: string, rooms: Map<string, QueuedThreadSave[]>) => {
  for (const [roomId, entries] of rooms) {
    const committed = await saveCacheScopes(sessionId, roomId, undefined, entries);
    entries.forEach((entry) => entry.settle(committed === true && hasCurrentLease(entry)));
  }
};

export const saveThreadEventsToCacheCommitted = async (
  sessionId: string,
  roomId: string,
  threadId: string,
  eventsOfAnyRoom: Partial<IEvent>[],
  rootOfAnyRoom?: Partial<IEvent>,
  beforeTokenForEarliest?: string | null,
  tailLoaded?: boolean,
  snapshotComplete?: boolean,
  expectedReplyCount?: number,
  relationSnapshotComplete?: boolean,
  relationSnapshotMode: RelationSnapshotMode = 'partial',
  writeLease: CacheStoreWriteLease = captureCacheStoreWriteLease(sessionId, roomId),
  attachmentOwners: readonly SnapshotAttachmentOwner[] = []
): Promise<boolean> => {
  if (!isCacheWritable() || !isCacheStoreWriteLeaseCurrent(writeLease)) return false;
  if (writeLease.roomId === roomId && writeLease.sessionId === sessionId)
    fenceRedactions(
      writeLease,
      rootOfAnyRoom ? [...eventsOfAnyRoom, rootOfAnyRoom] : eventsOfAnyRoom
    );
  return new Promise((settle) => {
    let rooms = pendingThreadSaves.get(sessionId);
    if (!rooms) {
      const pending = new Map<string, QueuedThreadSave[]>();
      pendingThreadSaves.set(sessionId, pending);
      queueMicrotask(() => {
        // Seal the same-turn batch even while IDB is busy. Slow storage must not turn
        // several network pages into one long transaction that blocks the next reader.
        pendingThreadSaves.delete(sessionId);
        void enqueueCacheWork(sessionId, 'write', () => drainThreadSaves(sessionId, pending));
      });
      rooms = pending;
    }
    const entries = rooms.get(roomId) ?? [];
    entries.push({
      threadId,
      rawEvents: eventsOfAnyRoom,
      rootEvent: rootOfAnyRoom,
      beforeTokenForEarliest,
      tailLoaded,
      snapshotComplete,
      expectedReplyCount,
      relationSnapshotComplete,
      relationSnapshotMode,
      writeLease,
      attachmentOwners,
      settle,
    });
    rooms.set(roomId, entries);
  });
};

export const saveThreadEventsToCache = async (
  ...args: Parameters<typeof saveThreadEventsToCacheCommitted>
): Promise<void> => {
  await saveThreadEventsToCacheCommitted(...args);
};
