import type { IEvent } from 'matrix-js-sdk';
import { countCacheProbe } from '../cacheProbe';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import { purgeRecallVectors } from './cacheStoreRecall';
import {
  scheduleRecallReceipts,
  scheduleUnverifiedHistory,
  type RecallObservation,
} from './cacheStoreRecallAccess';
import {
  collectEmbeddedRelationEventIds,
  describeRawEventRevision,
  mergeRawEventRevisions,
  stripRedactedRelationsFromRawEvent,
  type RelationSnapshotMode,
} from '../../../matrix/eventRevision';
import { mergeCachedPaginationTokens } from '../eventCacheTokenUtils';
import { loadKnownRedactedRelationEventIds } from './cacheStoreRedactions';
import { isCacheStoreWriteLeaseCurrent, type CacheStoreWriteLease } from './cacheStoreDb';
import { createLedgerTracker, type LedgerTracker } from './cacheStoreLedger';
import {
  applyRoomOfflineProgressPatch,
  OFFLINE_SCOPE,
  type RoomOfflineProgressPatch,
} from './cacheStoreMeta';
import {
  replaceCachedAttachmentReferences,
  type AttachmentWriteScope,
  type SnapshotAttachmentOwner,
} from './cacheStoreAttachments';
import {
  EMBED_OWNER_EVENT,
  EMBED_OWNER_META,
  EMBEDDED_EVENTS_STORE,
  EVENTS_STORE,
  META_STORE,
  ROOM_LEDGER_STORE,
  ROOM_SCOPE,
  buildEventCacheKey,
  buildMetaKey,
  estimateRawEventBytes,
  standaloneReplacementKey,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';
import {
  isRawLocalEchoEventPublic,
  mergeThreadCacheFlag,
  mergeThreadExpectedReplyCount,
  normalizeExpectedReplyCount,
  type CachedRoomEvent,
  type CachedThreadEvent,
} from './cacheStoreNormalize';
import { openCacheWriteTransaction } from './cacheStoreTrace';
import {
  abortTransaction,
  rootRevisionChanged,
  embeddedIdsOfEvent,
  embeddedIdsOfRoot,
  listEmbeddedEvents,
} from './cacheStoreEventRows';

/** Ownership is derived only from the revision accepted by this event transaction. */
const getAcceptedAttachmentOwner = (
  rawEvent: Partial<IEvent>,
  owners: readonly SnapshotAttachmentOwner[]
): SnapshotAttachmentOwner | undefined => {
  const owner = owners.find((candidate) => candidate.eventId === rawEvent.event_id);
  if (!owner || rawEvent.unsigned?.redacted_because) return undefined;
  const revision = describeRawEventRevision(rawEvent);
  return owner.revisionTs === (revision.replacement?.ts ?? rawEvent.origin_server_ts) &&
    (owner.revisionId ?? '') === (revision.replacement?.eventId ?? '')
    ? owner
    : undefined;
};

const writeAttachmentOwner = (
  transaction: IDBTransaction,
  owner: SnapshotAttachmentOwner,
  pending?: Map<string, Promise<void>>
): void => {
  const write = () => replaceCachedAttachmentReferences(transaction, owner);
  const previous = pending?.get(owner.eventId);
  const result = previous ? previous.then(write) : write();
  pending?.set(owner.eventId, result);
  void result.catch(() => abortTransaction(transaction));
};

const stripKnownRedactedRelations = <T extends Partial<IEvent>>(
  rawEvents: readonly T[],
  redactedEventIds: ReadonlySet<string>
): T[] =>
  rawEvents.map((rawEvent) => stripRedactedRelationsFromRawEvent(rawEvent, redactedEventIds) as T);

const buildMergedEventRecord = (
  roomId: string,
  scope: string,
  incoming: CachedRoomEvent | CachedThreadEvent,
  previous: CachedEventRecord | undefined,
  relationSnapshotMode: RelationSnapshotMode
): CachedEventRecord => {
  const rawEvent = mergeRawEventRevisions(previous?.rawEvent, incoming, relationSnapshotMode);
  return {
    cacheKey: buildEventCacheKey(roomId, scope, incoming.event_id),
    roomId,
    scope,
    eventId: incoming.event_id,
    ts:
      typeof rawEvent.origin_server_ts === 'number' && Number.isFinite(rawEvent.origin_server_ts)
        ? rawEvent.origin_server_ts
        : incoming.origin_server_ts,
    rawEvent,
    approxBytes: estimateRawEventBytes(rawEvent),
  };
};

const canPersistMarkedEvent = (
  rawEvent: Partial<IEvent>,
  previousRawEvent: Partial<IEvent> | undefined,
  redactedEventIds: ReadonlySet<string>
): boolean => {
  const eventId = rawEvent.event_id;
  return (
    typeof eventId !== 'string' ||
    !redactedEventIds.has(eventId) ||
    !!rawEvent.unsigned?.redacted_because ||
    !!previousRawEvent?.unsigned?.redacted_because
  );
};

const collectRedactionMarkerCandidateIds = (rawEvents: readonly Partial<IEvent>[]): Set<string> => {
  const eventIds = collectEmbeddedRelationEventIds(rawEvents);
  rawEvents.forEach((rawEvent) => {
    if (typeof rawEvent.event_id === 'string') {
      eventIds.add(rawEvent.event_id);
    }
  });
  return eventIds;
};

/** Schedule the puts for one scope, reporting the earliest accepted pagination anchor. */
type SchedulePutsOptions = {
  eventStore: IDBObjectStore;
  embeddedStore: IDBObjectStore;
  ledger: LedgerTracker | undefined;
  roomId: string;
  scope: string;
  eventsToConsider: readonly (CachedRoomEvent | CachedThreadEvent)[];
  paginationAnchorEventIds?: ReadonlySet<string>;
  knownRedactedEventIds: ReadonlySet<string>;
  relationSnapshotMode: RelationSnapshotMode;
  probeKey: 'roomEventPuts' | 'threadEventPuts';
  attachmentOwners: readonly SnapshotAttachmentOwner[];
  onComplete: (earliestPersistedEventId: string | undefined) => void;
  onChanged?: (raw: Partial<IEvent>, previous?: Partial<IEvent>) => void;
  onAttachmentOwner: (owner: SnapshotAttachmentOwner) => void;
};

const scheduleEventPutsWithLedger = ({
  eventStore,
  embeddedStore,
  ledger,
  roomId,
  scope,
  eventsToConsider,
  paginationAnchorEventIds,
  knownRedactedEventIds,
  relationSnapshotMode,
  probeKey,
  attachmentOwners,
  onComplete,
  onChanged,
  onAttachmentOwner,
}: SchedulePutsOptions): void => {
  const persistedAnchorIds: Array<string | undefined> = new Array(eventsToConsider.length);
  let pendingPuts = eventsToConsider.length;
  if (pendingPuts === 0) {
    onComplete(undefined);
    return;
  }
  const finishPut = (): void => {
    pendingPuts -= 1;
    if (pendingPuts !== 0) return;
    onComplete(persistedAnchorIds.find((eventId) => eventId !== undefined));
  };
  eventsToConsider.forEach((rawEvent, index) => {
    const cacheKey = buildEventCacheKey(roomId, scope, rawEvent.event_id);
    const previousRequest = eventStore.get(cacheKey);
    previousRequest.onsuccess = () => {
      const previous = previousRequest.result as CachedEventRecord | undefined;
      if (!canPersistMarkedEvent(rawEvent, previous?.rawEvent, knownRedactedEventIds)) {
        finishPut();
        return;
      }
      const eventRecord = buildMergedEventRecord(
        roomId,
        scope,
        rawEvent,
        previous,
        relationSnapshotMode
      );
      onChanged?.(eventRecord.rawEvent, previous?.rawEvent);
      countCacheProbe(probeKey);
      if (ledger) ledger.notePut(eventRecord, previous);
      eventStore.put(eventRecord);
      const replacement = standaloneReplacementKey(roomId, eventRecord.rawEvent);
      if (replacement) embeddedStore.put(1, replacement);
      listEmbeddedEvents(
        embeddedStore,
        roomId,
        EMBED_OWNER_EVENT,
        cacheKey,
        embeddedIdsOfEvent(previous?.rawEvent),
        embeddedIdsOfEvent(eventRecord.rawEvent)
      );
      const owner = getAcceptedAttachmentOwner(eventRecord.rawEvent, attachmentOwners);
      if (owner) onAttachmentOwner(owner);
      if (!paginationAnchorEventIds || paginationAnchorEventIds.has(rawEvent.event_id))
        persistedAnchorIds[index] = rawEvent.event_id;
      finishPut();
    };
  });
};

type ScopeSave = {
  rawEvents: Partial<IEvent>[];
  beforeTokenForEarliest?: string | null;
  relationSnapshotMode?: RelationSnapshotMode;
  attachmentOwners?: readonly SnapshotAttachmentOwner[];
};

export type RoomSave = ScopeSave & {
  /** When supplied, only events from the fetched page can carry its cursor. */
  paginationAnchorEventIds?: ReadonlySet<string>;
};

export type ThreadSave = ScopeSave & {
  threadId: string;
  rootEvent?: Partial<IEvent>;
  tailLoaded?: boolean;
  snapshotComplete?: boolean;
  expectedReplyCount?: number;
  relationSnapshotComplete?: boolean;
};

export type LeasedThreadSave = ThreadSave & { writeLease: CacheStoreWriteLease };

type PreparedRoomSave = RoomSave & { normalizedEvents: CachedRoomEvent[] };

export type PreparedThreadSave = LeasedThreadSave & { normalizedEvents: CachedThreadEvent[] };

export type ChunkProgress = {
  skipEvictionCheck?: boolean;
  writeLease: CacheStoreWriteLease;
  offlineProgressPatch?: RoomOfflineProgressPatch;
  recallObservation?: RecallObservation | null;
};

export const hasCurrentLease = ({ writeLease }: ChunkProgress) =>
  isCacheStoreWriteLeaseCurrent(writeLease);

export const runSaveRoomAndThreadBatchTxn = (
  db: IDBDatabase,
  sessionId: string,
  roomId: string,
  roomSave: PreparedRoomSave | undefined,
  threadSaves: readonly PreparedThreadSave[],
  attachmentScope: AttachmentWriteScope,
  chunk?: ChunkProgress
): Promise<string[]> =>
  new Promise((resolve, reject) => {
    type Save = PreparedRoomSave | PreparedThreadSave;
    const entries: readonly Save[] = roomSave ? [roomSave, ...threadSaves] : threadSaves;
    const byScope = new Map<string, Save[]>();
    for (const entry of entries) {
      const scope = 'threadId' in entry ? entry.threadId : ROOM_SCOPE;
      const saves = byScope.get(scope) ?? [];
      saves.push(entry);
      byScope.set(scope, saves);
    }
    const hasEvents = entries.some(({ normalizedEvents }) => normalizedEvents.length > 0);
    const transaction = openCacheWriteTransaction(
      db,
      [
        EVENTS_STORE,
        META_STORE,
        EMBEDDED_EVENTS_STORE,
        ...attachmentScope.stores,
        ...(hasEvents || chunk?.recallObservation?.ids.length ? [ROOM_LEDGER_STORE] : []),
      ],
      chunk ? 'save_room_events' : 'save_thread_events'
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const embeddedStore = transaction.objectStore(EMBEDDED_EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const ledgerStore = hasEvents ? transaction.objectStore(ROOM_LEDGER_STORE) : undefined;
    const ledger = hasEvents ? createLedgerTracker(roomId) : undefined;
    const acceptedOwners = new Map<Save, SnapshotAttachmentOwner[]>();
    let coverageChanged = false;
    const historyChanges = new Set<string>();
    let recallReceipts: string[] = [];
    const changed = new Set<string>();
    const fail = () => {
      /* Request errors abort the transaction; wait for onabort. */
    };
    const evidence = entries.flatMap((entry) =>
      'threadId' in entry && entry.rootEvent
        ? [...entry.normalizedEvents, entry.rootEvent]
        : entry.normalizedEvents
    );

    const scheduleEntry = (
      entry: Save,
      knownRedactedEventIds: ReadonlySet<string>,
      done: () => void
    ) => {
      const { normalizedEvents, beforeTokenForEarliest, relationSnapshotMode = 'partial' } = entry;
      const thread = 'threadId' in entry ? entry : undefined;
      const scope = thread?.threadId ?? ROOM_SCOPE;
      const attachmentOwners = attachmentScope.stores.length ? (entry.attachmentOwners ?? []) : [];
      const acceptOwner = (owner: SnapshotAttachmentOwner) => {
        const owners = acceptedOwners.get(entry) ?? [];
        owners.push(owner);
        acceptedOwners.set(entry, owners);
      };
      const metaKey = buildMetaKey(roomId, scope);
      const {
        rootEvent,
        expectedReplyCount,
        snapshotComplete,
        relationSnapshotComplete,
        tailLoaded,
      } = thread ?? {};
      const normalizedExpectedReplyCount = normalizeExpectedReplyCount(expectedReplyCount);
      const incomingRootEvent = rootEvent
        ? stripKnownRedactedRelations([rootEvent], knownRedactedEventIds)[0]
        : undefined;
      const scheduleMetaPut = (earliestPersistedEventId: string | undefined): void => {
        // Room metadata tracks pagination only; thread metadata also holds root snapshot state.
        if (!thread && (beforeTokenForEarliest === undefined || !earliestPersistedEventId)) {
          done();
          return;
        }
        const metaRequest = metaStore.get(metaKey);
        metaRequest.onsuccess = () => {
          const currentMeta = metaRequest.result as CachedMetaRecord | undefined;
          const beforeTokens = mergeCachedPaginationTokens(
            currentMeta?.beforeTokens,
            earliestPersistedEventId,
            beforeTokenForEarliest
          );
          if (!thread) {
            // Keep the durable gap marker until the gap filler explicitly clears it.
            metaStore.put({
              ...currentMeta,
              metaKey,
              roomId,
              scope,
              beforeTokens,
              updatedAt: Date.now(),
            } satisfies CachedMetaRecord);
            done();
            return;
          }
          const previousRoot = currentMeta?.rootEvent;
          const cacheableRootEvent =
            incomingRootEvent &&
            !isRawLocalEchoEventPublic(incomingRootEvent) &&
            canPersistMarkedEvent(incomingRootEvent, previousRoot, knownRedactedEventIds)
              ? incomingRootEvent
              : undefined;
          const nextRoot = cacheableRootEvent
            ? mergeRawEventRevisions(previousRoot, cacheableRootEvent, relationSnapshotMode)
            : previousRoot;
          if (rootRevisionChanged(previousRoot, nextRoot)) {
            changed.add(scope);
            historyChanges.add(scope);
          }
          const nextMeta: CachedMetaRecord = {
            metaKey,
            roomId,
            scope,
            beforeTokens,
            rootEvent: nextRoot,
            expectedReplyCount: mergeThreadExpectedReplyCount(
              currentMeta?.expectedReplyCount,
              normalizedExpectedReplyCount,
              snapshotComplete
            ),
            snapshotComplete: mergeThreadCacheFlag(currentMeta?.snapshotComplete, snapshotComplete),
            relationSnapshotComplete: mergeThreadCacheFlag(
              currentMeta?.relationSnapshotComplete,
              relationSnapshotComplete
            ),
            tailLoaded: mergeThreadCacheFlag(currentMeta?.tailLoaded, tailLoaded),
            threadReconcileContinuation: currentMeta?.threadReconcileContinuation,
            updatedAt: Date.now(),
            lastOpenedTs: currentMeta?.lastOpenedTs,
          };
          metaStore.put(nextMeta);
          listEmbeddedEvents(
            embeddedStore,
            roomId,
            EMBED_OWNER_META,
            metaKey,
            embeddedIdsOfRoot(previousRoot),
            embeddedIdsOfRoot(nextRoot)
          );
          const owner = nextRoot && getAcceptedAttachmentOwner(nextRoot, attachmentOwners);
          if (owner) acceptOwner(owner);
          done();
        };
      };

      countCacheProbe(thread ? 'threadSaveCalls' : 'roomSaveCalls');
      if (thread || beforeTokenForEarliest !== undefined)
        countCacheProbe(thread ? 'threadMetaPuts' : 'roomMetaPuts');
      scheduleEventPutsWithLedger({
        eventStore,
        embeddedStore,
        attachmentOwners,
        onAttachmentOwner: acceptOwner,
        ledger,
        roomId,
        scope,
        eventsToConsider: stripKnownRedactedRelations(normalizedEvents, knownRedactedEventIds),
        paginationAnchorEventIds: thread ? undefined : roomSave?.paginationAnchorEventIds,
        knownRedactedEventIds,
        relationSnapshotMode,
        probeKey: thread ? 'threadEventPuts' : 'roomEventPuts',
        onComplete: scheduleMetaPut,
        onChanged: (raw, previous) => {
          if (thread && JSON.stringify(previous) !== JSON.stringify(raw)) changed.add(scope);
          if (!rootRevisionChanged(previous, raw)) return;
          if (raw.event_id) historyChanges.add(raw.event_id);
          const relation = raw.content?.['m.relates_to'];
          if (relation?.rel_type === 'm.replace' && typeof relation.event_id === 'string')
            historyChanges.add(relation.event_id);
        },
      });
    };
    const finish = () => {
      // Queue the event ledger write before receipts read it to add their charge.
      if (ledger && ledgerStore) ledger.finalize(ledgerStore);
      // A root may also be a reply. Reconcile owners in entry order, not IDB callback order.
      const pendingOwners = new Map<string, Promise<void>>();
      entries.forEach((save) =>
        acceptedOwners
          .get(save)
          ?.forEach((owner) => writeAttachmentOwner(transaction, owner, pendingOwners))
      );
      if (chunk?.recallObservation) {
        const observation = chunk.recallObservation;
        scheduleRecallReceipts(metaStore, roomId, observation, (ids) => {
          if (!ids) abortTransaction(transaction);
          else {
            recallReceipts = ids;
            // Refresh recall coverage even if ordinary download coverage did not change.
            coverageChanged ||= !!observation.verification?.exhausted;
          }
        });
      } else if (chunk?.recallObservation === null) {
        scheduleUnverifiedHistory(metaStore, roomId, () => {
          coverageChanged = true;
        });
      }
      if (chunk?.offlineProgressPatch) {
        const { offlineProgressPatch, writeLease } = chunk;
        const metaKey = buildMetaKey(roomId, OFFLINE_SCOPE);
        const request = metaStore.get(metaKey);
        request.onsuccess = () => {
          if (!isCacheStoreWriteLeaseCurrent(writeLease)) {
            abortTransaction(transaction);
            return;
          }
          const existing = request.result as CachedMetaRecord | undefined;
          const { offline, changed } = applyRoomOfflineProgressPatch(
            existing?.offline,
            offlineProgressPatch
          );
          coverageChanged ||= !!offline.exhausted !== !!existing?.offline?.exhausted;
          if (changed)
            metaStore.put({
              metaKey,
              roomId,
              scope: OFFLINE_SCOPE,
              offline,
              updatedAt: Date.now(),
            } satisfies CachedMetaRecord);
        };
      }
    };
    const scheduleBatch = () => {
      loadKnownRedactedRelationEventIds(
        metaStore,
        roomId,
        collectRedactionMarkerCandidateIds(evidence),
        new Set(),
        (knownRedactedEventIds) => {
          const schedule = () => {
            let pending = byScope.size;
            if (!pending) finish();
            // Independent scopes run in parallel; replay writes to the same scope in arrival order.
            byScope.forEach((saves) => {
              const next = (index: number): void => {
                const entry = saves[index];
                if (entry) scheduleEntry(entry, knownRedactedEventIds, () => next(index + 1));
                else if (--pending === 0) finish();
              };
              next(0);
            });
          };
          if (ledger && ledgerStore) ledger.readBaseline(ledgerStore, eventStore, schedule);
          else schedule();
        },
        fail
      );
    };
    // A guarded eviction can revoke the lease while this transaction waits for its stores.
    // A key read gets us into the active transaction before even the attachment epoch is put.
    const start = metaStore.getKey(buildMetaKey(roomId, ROOM_SCOPE));
    start.onsuccess = () => {
      if (
        (chunk && !hasCurrentLease(chunk)) ||
        threadSaves.some((save) => !hasCurrentLease(save))
      ) {
        abortTransaction(transaction);
        return;
      }
      attachmentScope.schedule(transaction, scheduleBatch);
    };
    transaction.oncomplete = () => {
      notifyHistoryCacheChange(sessionId, {
        roomId,
        ids: [...new Set([...historyChanges, ...recallReceipts])],
        coverageChanged,
      });
      if (historyChanges.size)
        void purgeRecallVectors(sessionId, roomId, [...historyChanges]).catch(() => undefined);
      resolve([...changed]);
    };
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException('Cache write aborted', 'AbortError'));
  });
