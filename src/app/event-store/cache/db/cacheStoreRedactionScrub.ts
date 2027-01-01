import { invalidateRecallSources, recallMutationStores } from './cacheStoreRecall';
import type { IEvent } from 'matrix-js-sdk';
import { notifyHistoryCacheChange } from '../historyCacheChanges';
import {
  mergeRawEventRevisions,
  stripRedactedRelationsFromRawEvent,
} from '../../../matrix/eventRevision';
import { loadKnownRedactedRelationEventIds } from './cacheStoreRedactions';
import { removeAllThreadsFactsForEvents } from './cacheStoreAllThreads';
import { createLedgerTracker } from './cacheStoreLedger';
import { invalidateCachedAttachmentReferences } from './cacheStoreAttachments';
import {
  EMBED_OWNER_EVENT,
  EMBED_OWNER_META,
  EMBEDDED_EVENTS_STORE,
  EVENTS_BY_SCOPE_TS_INDEX,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  ATTACHMENTS_STORE,
  ATTACHMENT_REFERENCES_STORE,
  MAX_EVENT_ID,
  MAX_EVENT_TS,
  META_STORE,
  PRE_V7_ROWS_KEY,
  ROOM_LEDGER_STORE,
  ROOM_SCOPE,
  THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX,
  THREAD_SUMMARIES_STORE,
  buildEmbeddedEventOwnersRange,
  buildEmbeddedSummaryOwnersRange,
  buildMetaKey,
  redactedRelationScope,
  buildRoomEmbedsListedKey,
  estimateRawEventBytes,
  type CachedEventRecord,
  type CachedMetaRecord,
  type CachedThreadSummaryRecord,
} from './cacheStoreSchema';
import { isOtherRoomEvent } from './cacheStoreNormalize';
import {
  abortTransaction,
  rootRevisionChanged,
  NO_EVENT_IDS,
  embeddedIdsOfEvent,
  embeddedIdsOfRoot,
  listEmbeddedEvents,
} from './cacheStoreEventRows';

/**
 * Return the subset of `redactedEventIds` that have no marker row yet
 * on the room's meta store. Callers use this to gate the scrub: once
 * an id is marked, every historical repair for it has been applied and
 * re-scrubbing on later saves is pure work.
 *
 * Thin wrapper over `loadKnownRedactedRelationEventIds`: the shared
 * helper already does the exact per-id `metaStore.get` fan-in with
 * first-error-wins reject semantics; we just resolve with the set
 * complement (redactedEventIds minus the marked set).
 */
export const collectRedactedIdsWithoutMarker = async (
  db: IDBDatabase,
  roomId: string,
  redactedEventIds: ReadonlySet<string>
): Promise<Set<string>> => {
  if (redactedEventIds.size === 0) return new Set();
  return new Promise<Set<string>>((resolve, reject) => {
    const transaction = db.transaction(META_STORE, 'readonly');
    const metaStore = transaction.objectStore(META_STORE);
    loadKnownRedactedRelationEventIds(
      metaStore,
      roomId,
      redactedEventIds,
      new Set<string>(),
      (marked) => resolve(new Set([...redactedEventIds].filter((id) => !marked.has(id)))),
      reject
    );
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
};

/**
 * Mark `redactedEventIds` redacted and repair the room's rows that hold one of them: the event's
 * own copies (deleted, or merged with its tombstone), the rows that embed it, and the thread
 * summary made from it. The rows are found by key (`EVENTS_BY_ROOM_EVENT_INDEX`,
 * `EMBEDDED_EVENTS_STORE`), so the work follows the redaction, not the room's size. Only a room
 * whose rows an earlier schema wrote is read whole, once, which lists its rows for the next time.
 */
export const runScrubRedactedRelationsTxn = async (
  db: IDBDatabase,
  sessionId: string,
  roomId: string,
  redactedEventIds: ReadonlySet<string>,
  tombstones: ReadonlyMap<string, Partial<IEvent>>,
  current: () => boolean
): Promise<ReadonlySet<string>> =>
  new Promise((resolve, reject) => {
    const changedRoots = new Set<string>();
    const historyChanges = new Set(redactedEventIds);
    const transaction = db.transaction(
      [
        EVENTS_STORE,
        META_STORE,
        ROOM_LEDGER_STORE,
        ATTACHMENTS_STORE,
        ATTACHMENT_REFERENCES_STORE,
        THREAD_SUMMARIES_STORE,
        EMBEDDED_EVENTS_STORE,
        ...recallMutationStores(db),
      ],
      'readwrite'
    );
    const eventStore = transaction.objectStore(EVENTS_STORE);
    const metaStore = transaction.objectStore(META_STORE);
    const ledgerStore = transaction.objectStore(ROOM_LEDGER_STORE);
    const summaryStore = transaction.objectStore(THREAD_SUMMARIES_STORE);
    const embeddedStore = transaction.objectStore(EMBEDDED_EVENTS_STORE);
    const ledger = createLedgerTracker(roomId);
    const listAfterCursors: (() => void)[] = [];
    // Both summary lookups per ID and the event/meta repair contribute changed owners.
    let pendingRepairs = 1 + 2 * redactedEventIds.size;
    const repairDone = () => {
      if (--pendingRepairs !== 0) return;
      ledger.finalize(ledgerStore);
      void invalidateRecallSources(transaction, roomId, historyChanges, redactedEventIds).catch(
        () => abortTransaction(transaction)
      );
      listAfterCursors.forEach((list) => list());
    };
    const deleteSummary = ({ cacheKey, threadRootId }: CachedThreadSummaryRecord) => {
      summaryStore.delete(cacheKey);
      historyChanges.add(threadRootId);
    };

    const markRedactions = () => {
      removeAllThreadsFactsForEvents(metaStore, sessionId, roomId, redactedEventIds, ledger);
      void invalidateCachedAttachmentReferences(transaction, roomId, redactedEventIds).catch(() =>
        abortTransaction(transaction)
      );
      redactedEventIds.forEach((eventId) => {
        const scope = redactedRelationScope(eventId);
        metaStore.put({
          metaKey: buildMetaKey(roomId, scope),
          roomId,
          scope,
          updatedAt: Date.now(),
        } satisfies CachedMetaRecord);

        // A redacted summary notice must not remain a thread's cached title.
        const summaryRequest = summaryStore
          .index(THREAD_SUMMARIES_BY_ROOM_EVENT_INDEX)
          .getAll(IDBKeyRange.only([roomId, eventId]));
        summaryRequest.onsuccess = () => {
          (summaryRequest.result as CachedThreadSummaryRecord[]).forEach(deleteSummary);
          repairDone();
        };

        const ownersRequest = embeddedStore.getAllKeys(
          buildEmbeddedSummaryOwnersRange(roomId, eventId)
        );
        ownersRequest.onsuccess = () => {
          const keys = ownersRequest.result as [string, string, number, string][];
          pendingRepairs += keys.length;
          keys.forEach((key) => {
            embeddedStore.delete(key);
            const row = summaryStore.get(key[3]);
            row.onsuccess = () => {
              const info = row.result as CachedThreadSummaryRecord | undefined;
              // The association can outlive an edit that was superseded.
              if (info?.replacingEventId && redactedEventIds.has(info.replacingEventId))
                deleteSummary(info);
              repairDone();
            };
          });
          repairDone();
        };
      });
    };

    const repairRawEvent = (
      rawEvent: Partial<IEvent>,
      eventId?: string
    ): Partial<IEvent> | undefined => {
      const tombstone = eventId ? tombstones.get(eventId) : undefined;
      if (
        eventId &&
        redactedEventIds.has(eventId) &&
        !tombstone &&
        !rawEvent.unsigned?.redacted_because
      ) {
        return undefined;
      }
      const merged = tombstone ? mergeRawEventRevisions(rawEvent, tombstone) : rawEvent;
      return stripRedactedRelationsFromRawEvent(merged, redactedEventIds);
    };

    // Reading a whole room, the lookup keys are written after its two cursors end: a write
    // between a cursor's steps makes Chromium's next step slow (5 times the whole read at 10,000
    // rows, where 4 rows in 10 have a key to write). The few repaired rows are written at once.
    let openCursors = 2;
    const cursorEnded = (): void => {
      openCursors -= 1;
      if (openCursors !== 0) return;
      listAfterCursors.push(() => embeddedStore.put(1, buildRoomEmbedsListedKey(roomId)));
      repairDone();
    };

    /** `listed`: whether the row's keys in `EMBEDDED_EVENTS_STORE` are known to exist. */
    const repairEventRecord = (previous: CachedEventRecord, listed: boolean): void => {
      const { scope, rawEvent: before, eventId } = previous;
      const rawEvent = repairRawEvent(before, eventId);
      // A reconciled root edit may live in the tail instead of the root metadata.
      const relation = before.content?.['m.relates_to'];
      if (rawEvent !== before) {
        historyChanges.add(eventId);
        if (relation?.rel_type === 'm.replace' && typeof relation.event_id === 'string')
          historyChanges.add(relation.event_id);
      }
      if (
        scope !== ROOM_SCOPE &&
        relation?.rel_type === 'm.replace' &&
        relation.event_id === scope &&
        !before.unsigned?.redacted_because &&
        (!rawEvent || rawEvent.unsigned?.redacted_because) &&
        !isOtherRoomEvent(before, roomId)
      )
        changedRoots.add(scope);
      // What waits for the cursors holds the row's key and IDs, not the row.
      const { cacheKey } = previous;
      const previousIds = listed ? embeddedIdsOfEvent(before) : NO_EVENT_IDS;
      const nextIds = embeddedIdsOfEvent(rawEvent);
      const list = (): void =>
        listEmbeddedEvents(
          embeddedStore,
          roomId,
          EMBED_OWNER_EVENT,
          cacheKey,
          previousIds,
          nextIds
        );
      if (listed) list();
      else if (nextIds.size > 0) listAfterCursors.push(list);
      if (!rawEvent) {
        ledger.noteDelete(previous);
        eventStore.delete(previous.cacheKey);
      } else if (rawEvent !== before) {
        const nextRecord: CachedEventRecord = {
          ...previous,
          rawEvent,
          approxBytes: estimateRawEventBytes(rawEvent),
        };
        ledger.notePut(nextRecord, previous);
        eventStore.put(nextRecord);
      }
    };

    const repairMetaRecord = (currentMeta: CachedMetaRecord, listed: boolean): void => {
      if (!currentMeta.rootEvent) return;
      const previousRoot = currentMeta.rootEvent;
      const rootEvent = repairRawEvent(previousRoot, previousRoot.event_id);
      const { metaKey } = currentMeta;
      const previousIds = listed ? embeddedIdsOfRoot(previousRoot) : NO_EVENT_IDS;
      const nextIds = embeddedIdsOfRoot(rootEvent);
      const list = (): void =>
        listEmbeddedEvents(embeddedStore, roomId, EMBED_OWNER_META, metaKey, previousIds, nextIds);
      if (listed) list();
      else listAfterCursors.push(list);
      if (rootEvent !== previousRoot) {
        if (previousRoot.event_id) historyChanges.add(previousRoot.event_id);
        metaStore.put({ ...currentMeta, rootEvent, updatedAt: Date.now() });
        if (!isOtherRoomEvent(previousRoot, roomId) && rootRevisionChanged(previousRoot, rootEvent))
          changedRoots.add(currentMeta.scope);
      }
    };

    /** Rows an earlier schema wrote are not listed: repair every row of the room, and list it. */
    const repairEveryRow = (): void => {
      const cursorRequest = eventStore
        .index(EVENTS_BY_SCOPE_TS_INDEX)
        .openCursor(
          IDBKeyRange.bound(
            [roomId, ROOM_SCOPE, 0, ''],
            [roomId, MAX_EVENT_ID, MAX_EVENT_TS, MAX_EVENT_ID]
          )
        );
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          cursorEnded();
          return;
        }
        repairEventRecord(cursor.value as CachedEventRecord, false);
        cursor.continue();
      };

      const metaCursorRequest = metaStore.openCursor(
        IDBKeyRange.bound(buildMetaKey(roomId, ROOM_SCOPE), buildMetaKey(roomId, '%'), false, true)
      );
      metaCursorRequest.onsuccess = () => {
        const cursor = metaCursorRequest.result;
        if (!cursor) {
          cursorEnded();
          return;
        }
        repairMetaRecord(cursor.value as CachedMetaRecord, false);
        cursor.continue();
      };
    };

    const repairListedRows = (): void => {
      const eventKeys = new Set<IDBValidKey>();
      const metaKeys = new Set<IDBValidKey>();
      // A tombstone is merged into its event's copies even when an earlier save marked the event.
      const eventIds = new Set([...redactedEventIds, ...tombstones.keys()]);
      let pendingLookups = 2 * eventIds.size;
      const repairFound = (): void => {
        pendingLookups -= 1;
        if (pendingLookups !== 0) return;
        // Both kinds of row contribute to recall invalidation, and either set can be empty.
        let pendingRows = metaKeys.size + eventKeys.size + 1;
        const rowDone = (): void => {
          pendingRows -= 1;
          if (pendingRows === 0) repairDone();
        };
        metaKeys.forEach((metaKey) => {
          const request = metaStore.get(metaKey);
          request.onsuccess = () => {
            if (request.result) repairMetaRecord(request.result as CachedMetaRecord, true);
            rowDone();
          };
        });
        eventKeys.forEach((cacheKey) => {
          const request = eventStore.get(cacheKey);
          request.onsuccess = () => {
            if (request.result) repairEventRecord(request.result as CachedEventRecord, true);
            rowDone();
          };
        });
        rowDone();
      };
      eventIds.forEach((eventId) => {
        const ownRequest = eventStore
          .index(EVENTS_BY_ROOM_EVENT_INDEX)
          .getAllKeys(IDBKeyRange.only([roomId, eventId]));
        ownRequest.onsuccess = () => {
          ownRequest.result.forEach((cacheKey) => eventKeys.add(cacheKey));
          repairFound();
        };
        const ownersRequest = embeddedStore.getAllKeys(
          buildEmbeddedEventOwnersRange(roomId, eventId)
        );
        ownersRequest.onsuccess = () => {
          (ownersRequest.result as [string, string, number, string][]).forEach(
            ([, , ownerKind, ownerKey]) => {
              if (ownerKind === EMBED_OWNER_EVENT) eventKeys.add(ownerKey);
              else if (ownerKind === EMBED_OWNER_META) metaKeys.add(ownerKey);
            }
          );
          repairFound();
        };
      });
    };

    ledger.readBaseline(ledgerStore, eventStore, () => {
      if (!current()) {
        abortTransaction(transaction);
        return;
      }
      markRedactions();
      const preV7Request = embeddedStore.get(PRE_V7_ROWS_KEY);
      const listedRequest = embeddedStore.get(buildRoomEmbedsListedKey(roomId));
      listedRequest.onsuccess = () => {
        if (preV7Request.result && !listedRequest.result) repairEveryRow();
        else repairListedRows();
      };
    });

    transaction.oncomplete = () => {
      notifyHistoryCacheChange(sessionId, {
        roomId,
        ids: [...historyChanges],
        removed: [...redactedEventIds],
      });
      resolve(changedRoots);
    };
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException('Cache write aborted', 'AbortError'));
  });
