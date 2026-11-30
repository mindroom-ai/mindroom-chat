import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { prefetchEventAttachments } from '../cache/attachmentRepository';
import { isCacheWritable } from '../cache/cacheHealth';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  clearRoomCachedContent,
  readRoomAttachmentStorage,
  setRoomAttachmentPinned,
  runCacheEvictionIfOverBudget,
  loadRoomTailDiscontinuity,
  loadCachedEventsAcrossRoomScopes,
  setEvictionDownloadingRoomIds,
  getCacheStoreByteBudget,
  readRoomLedgerBytes,
  readSessionTotalCachedBytes,
  type CacheStoreWriteLease,
} from '../cache/db';
import { readRoomOfflineProgress, updateRoomOfflineProgress } from '../cache/db/cacheStoreMeta';
import { loadRoomOfflineEventBatch } from '../cache/db/cacheStoreEvents';
import { readRoomMissingAttachmentEventIds } from '../cache/db/cacheStoreAttachments';
import { persistRoomChunkWithPreferLive } from '../cache/eventRepository';
import { clearRoomThreadOpenSeedSnapshots } from '../cache/threadOpenSeedCache';
import { enqueueRoomDeepHistoryJob } from './deepHistoryJob';
import { createOfflineConnection, type OfflineConnection } from './offlineConnection';
import { CURRENT_ROOM_DEEP_HISTORY_TARGET, type PrefetchConfig } from './prefetchPolicy';
import type { BackfillScheduler } from './backfillScheduler';

import { createBackgroundPrefetchSweep } from './backgroundPrefetchSweep';
import { createBackgroundPrefetchWork } from './backgroundPrefetchWork';
import { createBackgroundStorageGate } from './backgroundStorageGate';
import { isRoomEligibleForBackgroundPrefetch, readDirectRoomIds } from './backgroundPrefetchPolicy';
import {
  createOfflineRoomRegistry,
  initialSnapshot,
  type OfflineRoomController,
  type OfflineRoomStatus,
} from './roomOfflineState';
import {
  createOfflineAllowance,
  prepareOfflineRetry,
  runRoomOfflinePass,
  saveOfflineAttachmentBatch,
  selectEligibleAttachmentEvents,
} from './roomOfflineWork';

export type {
  OfflineRoomController,
  OfflineRoomSnapshot,
  OfflineRoomStatus,
} from './roomOfflineState';

/** Engine-owned intent and coverage. CacheStore owns durable state and leases;
 * BackfillScheduler owns all work slots and deduplication. */
export const createRoomOfflineController = ({
  mx,
  sessionId,
  scheduler,
  connection = createOfflineConnection(),
  getPrefetchConfig,
  isLive = () => true,
  onChanged,
  onPolicyChange,
}: {
  mx: MatrixClient;
  sessionId: string;
  scheduler: BackfillScheduler;
  connection?: OfflineConnection;
  getPrefetchConfig: () => PrefetchConfig;
  isLive?: () => boolean;
  onChanged: (roomId: string) => void;
  onPolicyChange?: () => void;
}) => {
  const { rooms, state, publish, subscribe, isObserved } = createOfflineRoomRegistry();
  let focused: string | undefined;
  let activeSpaceId: string | undefined;
  let started = false;
  let unsubscribe: (() => void) | undefined;
  // Eviction frees whole unprotected rooms; a requested download must not be one.
  const protectDownloads = () =>
    setEvictionDownloadingRoomIds(
      sessionId,
      [...rooms].filter(([, intent]) => intent.explicit).map(([roomId]) => roomId)
    );
  const isForegroundRoom = (roomId: string) =>
    focused === roomId || rooms.get(roomId)?.explicit === true;
  const eligible = (roomId: string) => {
    if (rooms.get(roomId)?.canceled) return false;
    if (isForegroundRoom(roomId)) return true;
    const scope = getPrefetchConfig().scope;
    return (
      scope === 'all-rooms' ||
      (scope === 'private-and-agent-rooms' &&
        connection.getSnapshot().unmetered &&
        isRoomEligibleForBackgroundPrefetch(mx.getRoom(roomId), scope, readDirectRoomIds(mx)))
    );
  };
  const pauseReason = (roomId: string, checkAllowance = true): OfflineRoomStatus | undefined => {
    const intent = rooms.get(roomId);
    if (!started || !eligible(roomId)) return 'idle';
    if (globalThis.document?.hidden || globalThis.document?.visibilityState === 'hidden')
      return 'hidden';
    if (!connection.getSnapshot().connected) return 'offline';
    if (!isCacheWritable()) return 'read-only';
    if (checkAllowance && !intent?.explicit && (intent?.used ?? 0) >= historyBudget())
      return 'limited';
    return undefined;
  };
  const historyBudget = () =>
    connection.getSnapshot().unmetered ? CURRENT_ROOM_DEEP_HISTORY_TARGET : 200;
  const { allowance, reservePage } = createOfflineAllowance({
    state,
    budget: historyBudget,
    isPaused: (roomId) => !!pauseReason(roomId),
    currentWrites: (roomId) => {
      const lease = captureCacheStoreWriteLease(sessionId, roomId);
      return () => isCacheStoreWriteLeaseCurrent(lease);
    },
  });
  const refresh = async (
    roomId: string,
    lease = captureCacheStoreWriteLease(sessionId, roomId)
  ) => {
    try {
      const [progress, attachments, gap] = await Promise.all([
        readRoomOfflineProgress(sessionId, roomId),
        readRoomAttachmentStorage(sessionId, roomId),
        loadRoomTailDiscontinuity(sessionId, roomId),
      ]);
      if (!isCacheStoreWriteLeaseCurrent(lease)) return;
      publish(roomId, {
        ...attachments,
        loaded: true,
        opened: progress.opened === true,
        historyExhausted: progress.exhausted === true,
        historyComplete: progress.exhausted === true && !gap,
        hasGap: !!gap,
        savedEvents: progress.savedEvents ?? 0,
        undecryptedEvents: progress.undecryptedEventIds?.length ?? 0,
        unresolvedRelations: Object.keys(progress.unresolvedRelations ?? {}).length,
      });
    } catch {
      if (isCacheStoreWriteLeaseCurrent(lease))
        publish(roomId, { loaded: true, storageAvailable: false, status: 'unavailable' });
    }
  };
  const bodyBatch = (
    roomId: string,
    events: MatrixEvent[],
    lease: CacheStoreWriteLease,
    live = false
  ) => {
    const intent = state(roomId);
    const current = () => !pauseReason(roomId, false) && isCacheStoreWriteLeaseCurrent(lease);
    const backgroundWork = !isForegroundRoom(roomId);
    const canSave = () => admitRoomWrite(roomId, lease);
    return saveOfflineAttachmentBatch({
      roomId,
      events,
      scheduler,
      intent,
      live,
      priority: live && !backgroundWork ? 1 : 4,
      current,
      canSave,
      prefetch: (event, signal, canDownload) =>
        prefetchEventAttachments(mx, [event], {
          signal,
          writeLease: lease,
          includeAllMedia: intent.includeAllMedia,
          essentialOnly: !intent.explicit,
          skipEvictionCheck: backgroundWork || !isForegroundRoom(roomId),
          canDownload,
        }),
    });
  };
  const canSavePage = async (
    roomId: string,
    lease = captureCacheStoreWriteLease(sessionId, roomId)
  ) => {
    const pressure = (await runCacheEvictionIfOverBudget(sessionId)).underPressure;
    if (!isCacheStoreWriteLeaseCurrent(lease)) return false;
    if (pressure) publish(roomId, { status: 'space' });
    return !pressure;
  };
  const readProgress = (roomId: string) => readRoomOfflineProgress(sessionId, roomId);
  const missingAttachmentIds = (roomId: string) =>
    readRoomMissingAttachmentEventIds(sessionId, roomId);
  const saveRecent = async (
    room: Room,
    recent: MatrixEvent[],
    lease: CacheStoreWriteLease,
    skipEvictionCheck = false
  ) =>
    persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk: recent.map((event) => event.event),
      mappedEvents: recent,
      roomTailLoaded: !(await loadRoomTailDiscontinuity(sessionId, room.roomId)),
      writeLease: lease,
      skipEvictionCheck,
    });
  const storageGate = createBackgroundStorageGate({
    readTotalBytes: () => readSessionTotalCachedBytes(sessionId),
    getBudget: getCacheStoreByteBudget,
  });
  const admitRoomWrite = async (roomId: string, lease?: CacheStoreWriteLease) => {
    if (pauseReason(roomId, false)) return false;
    if (isForegroundRoom(roomId)) return canSavePage(roomId, lease);
    const admitted = await storageGate.canContinue();
    if (!admitted && isObserved(roomId)) publish(roomId, { status: 'space' });
    return admitted && !pauseReason(roomId, false);
  };
  const gapFillAllowance = (roomId: string) =>
    isForegroundRoom(roomId) || connection.getSnapshot().unmetered ? allowance(roomId) : 0;
  const background = createBackgroundPrefetchSweep({
    mx,
    connection,
    isRunning: () => started && isLive(),
    isCacheWritable,
    hasActiveForegroundOfflineWork: () =>
      [...rooms].some(
        ([id, intent]) => intent.running && !intent.canceled && (id === focused || intent.explicit)
      ),
    getScope: () => getPrefetchConfig().scope,
    getActiveSpace: () => activeSpaceId,
    getFocusedRoom: () => focused,
    isExcluded: (id) => !!(rooms.get(id)?.canceled || rooms.get(id)?.explicit),
    storageGate,
    readProgress,
    readLedgerBytes: (id) => readRoomLedgerBytes(sessionId, id),
    warmTimeline: async (room) => {
      const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
      const recent = room.getLiveTimeline?.()?.getEvents?.().slice(-200) ?? [];
      return recent.length ? ((await saveRecent(room, recent, lease, true))?.events ?? []) : [];
    },
    fetchPage: async (room, canRun, admitPage) => {
      const roomId = room.roomId;
      const lease = captureCacheStoreWriteLease(sessionId, roomId);
      const page = await enqueueRoomDeepHistoryJob({
        mx,
        sessionId,
        scheduler,
        roomId,
        writeLease: lease,
        canRun,
        admitPage,
        reservePage: () => ({ limit: 200, settle: () => undefined }),
        skipEvictionCheck: true,
      });
      if (page) {
        if (isObserved(roomId)) await refresh(roomId, lease);
        onChanged(roomId);
      }
      return page?.events;
    },
    readMissingEventIds: missingAttachmentIds,
    ...createBackgroundPrefetchWork({
      mx,
      scheduler,
      readEvents: (id, ids) => loadCachedEventsAcrossRoomScopes(sessionId, id, ids),
      attachmentWriter: (roomId) => {
        const writeLease = captureCacheStoreWriteLease(sessionId, roomId);
        return async (events, options) => {
          await prefetchEventAttachments(mx, events, { ...options, writeLease });
          if (isObserved(roomId)) await refresh(roomId, writeLease);
        };
      },
    }),
  });

  const run = async (roomId: string): Promise<void> => {
    const intent = state(roomId);
    if (intent.running) {
      intent.dirty = true;
      return;
    }
    intent.running = true;
    intent.dirty = false;
    const lease = captureCacheStoreWriteLease(sessionId, roomId);
    const current = () =>
      started &&
      isCacheStoreWriteLeaseCurrent(lease) &&
      !intent.canceled &&
      (focused === roomId || intent.explicit);
    const pause = (checkAllowance?: boolean) => pauseReason(roomId, checkAllowance);
    const update = (patch: Parameters<typeof updateRoomOfflineProgress>[2]) =>
      updateRoomOfflineProgress(sessionId, roomId, patch, lease);
    const saveBodies = (events: MatrixEvent[]) => bodyBatch(roomId, events, lease);
    const publishStatus = (status: OfflineRoomStatus) => publish(roomId, { status });
    try {
      await refresh(roomId, lease);
      if (!current() || !intent.snapshot.storageAvailable) return;
      const room = mx.getRoom(roomId);
      if (!room) return;
      await runRoomOfflinePass({
        room,
        intent,
        current,
        pause,
        publishStatus,
        isCacheWritable,
        protectDownloads,
        scanLimit: historyBudget,
        open: () => update({ opened: true }),
        warm: (events) => saveRecent(room, events, lease),
        saveBodies,
        prepareRetry: () =>
          prepareOfflineRetry({
            intent,
            readProgress: () => readProgress(roomId),
            readMissingIds: () => missingAttachmentIds(roomId),
            loadAll: (cursor) => loadRoomOfflineEventBatch(sessionId, roomId, cursor),
            loadPending: (ids) => loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids),
          }),
        saveRetry: (chunk: Partial<IEvent>[]) =>
          persistRoomChunkWithPreferLive({
            mx,
            sessionId,
            room,
            chunk,
            roomTailLoaded: false,
            writeLease: lease,
          }),
        checkpointRetry: (after) => update({ retryAfterEventId: after ?? null }),
        canSavePage: () => canSavePage(roomId),
        fetchPage: () =>
          enqueueRoomDeepHistoryJob({
            mx,
            sessionId,
            scheduler,
            roomId,
            writeLease: lease,
            reservePage,
            canRun: () => current() && !pause(),
          }),
        waitForGap: () =>
          Promise.allSettled(
            scheduler
              .pendingJobs()
              .filter((job) => job.roomId === roomId && job.kind === 'gap-fill')
              .map((job) => job.promise)
          ),
        refresh: () => refresh(roomId, lease),
        onChanged: () => onChanged(roomId),
      });
    } catch (error) {
      if (current())
        publishStatus(
          pause() ?? (error instanceof Error && error.name === 'AbortError' ? 'idle' : 'error')
        );
    } finally {
      intent.running = false;
      if (intent.dirty && current() && !pause()) void run(roomId);
      background.kick();
    }
  };
  const abortOfflineJobs = (roomId: string, all = false) => {
    for (const job of scheduler.pendingJobs()) {
      if (
        job.roomId === roomId &&
        (all || ['room-deep-history', 'room-attachments', 'gap-fill'].includes(job.kind))
      )
        scheduler.abort(roomId, job.threadId, job.kind);
    }
  };
  const recheck = () => {
    rooms.forEach((intent, roomId) => {
      const pause = pauseReason(roomId);
      if (pause) {
        abortOfflineJobs(roomId);
        publish(roomId, { status: pause });
      } else if (roomId === focused || intent.explicit) void run(roomId);
    });
    onPolicyChange?.();
    background.resetImageAttempts();
    background.kick();
  };
  const abortRoomBackfill = (roomId: string) => {
    scheduler.abort(roomId, undefined, 'room-deep-history');
    scheduler.abort(roomId, undefined, 'room-attachments');
  };
  const controller: OfflineRoomController = {
    getSnapshot: (roomId) => state(roomId).snapshot,
    subscribe: (roomId, listener) => {
      const unsubscribeRoom = subscribe(roomId, listener);
      void refresh(roomId).catch(() => undefined);
      return unsubscribeRoom;
    },
    download: (roomId, options) => {
      const intent = state(roomId);
      if (!intent.running && !intent.explicit && focused !== roomId) abortRoomBackfill(roomId);
      intent.explicit = true;
      intent.fullScanPending = true;
      intent.canceled = false;
      intent.includeAllMedia = options?.includeAllMedia === true;
      protectDownloads();
      onPolicyChange?.();
      void run(roomId);
    },
    cancel: (roomId) => {
      const intent = state(roomId);
      intent.explicit = false;
      intent.fullScanPending = false;
      intent.canceled = true;
      intent.dirty = false;
      protectDownloads();
      abortOfflineJobs(roomId);
      publish(roomId, { status: 'idle' });
    },
    setPinned: async (roomId, pinned) => {
      await setRoomAttachmentPinned(sessionId, roomId, pinned);
      await refresh(roomId);
    },
    clear: async (roomId) => {
      controller.cancel(roomId);
      state(roomId).warmed = false;
      abortOfflineJobs(roomId, true);
      await clearRoomCachedContent(sessionId, roomId);
      const room = mx.getRoom(roomId);
      if (room) clearRoomThreadOpenSeedSnapshots(room);
      publish(roomId, {
        ...initialSnapshot(),
        loaded: true,
        storageAvailable: state(roomId).snapshot.storageAvailable,
        status: isCacheWritable() ? 'idle' : 'read-only',
      });
      onChanged(roomId);
      onPolicyChange?.();
      background.kick();
    },
  };
  return {
    controller,
    allowance,
    canSavePage,
    gapFillAllowance,
    canSaveForGapFill: async (id: string) => gapFillAllowance(id) > 0 && admitRoomWrite(id),
    isForegroundRoom,
    reservePage,
    recheck,
    setActiveSpace: (spaceId: string | undefined) => {
      if (spaceId === activeSpaceId) return;
      activeSpaceId = spaceId;
      background.kick();
    },
    focus: (roomId: string) => {
      if (focused === roomId) return;
      const previous = focused;
      focused = roomId;
      const intent = state(roomId);
      if (!intent.running && !intent.explicit) abortRoomBackfill(roomId);
      intent.used = 0;
      intent.reserved = 0;
      intent.visit += 1;
      if (previous && !state(previous).explicit) abortRoomBackfill(previous);
      void run(roomId);
    },
    blur: (roomId: string) => {
      if (focused === roomId) {
        focused = undefined;
        recheck();
      }
    },
    observe: async (
      events: MatrixEvent[],
      roomId: string,
      lease = captureCacheStoreWriteLease(sessionId, roomId)
    ): Promise<void> => {
      try {
        if (!started || !isCacheStoreWriteLeaseCurrent(lease) || rooms.get(roomId)?.canceled)
          return;
        if (
          !isObserved(roomId) &&
          (pauseReason(roomId, false) ||
            selectEligibleAttachmentEvents(events, rooms.get(roomId)).length === 0)
        )
          return;
        const progress = await readRoomOfflineProgress(sessionId, roomId);
        if (
          !progress.opened ||
          !started ||
          !isCacheStoreWriteLeaseCurrent(lease) ||
          rooms.get(roomId)?.canceled
        )
          return;
        await bodyBatch(roomId, events, lease, true);
        if (isObserved(roomId)) await refresh(roomId, lease);
      } catch {
        /* Live paint and ordinary sync persistence remain available. */
      }
    },
    start: () => {
      started = true;
      // stop() released the protection; downloads it paused resume on recheck.
      protectDownloads();
      unsubscribe = connection.subscribe(recheck);
      background.kick();
      void (typeof navigator === 'undefined' ? undefined : navigator.storage?.persist?.())?.catch(
        () => undefined
      );
    },
    stop: () => {
      started = false;
      background.stop();
      setEvictionDownloadingRoomIds(sessionId, []);
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
};
