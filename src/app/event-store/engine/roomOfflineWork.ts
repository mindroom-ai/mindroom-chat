import type { IEvent, MatrixEvent, Room } from 'matrix-js-sdk';
import { collectEventAttachments } from '../../matrix/protocol/eventAttachments';
import type { BackfillJobPriority, BackfillScheduler } from './backfillScheduler';
import type { HistoryPage } from './deepHistoryJob';
import type { OfflineRoomStatus, RoomIntent } from './roomOfflineState';

/** Automatic saving keeps message bodies only; explicit download also saves eligible media. */
export const selectEligibleAttachmentEvents = (
  events: MatrixEvent[],
  intent: RoomIntent | undefined
): MatrixEvent[] => {
  if (!events.length) return [];
  const owners = new Map(collectEventAttachments(events).map((owner) => [owner.eventId, owner]));
  const essential = (event: MatrixEvent) =>
    owners.get(event.getId()!)?.attachments.some((item) => item.essential);
  return events
    .filter((event) =>
      owners
        .get(event.getId()!)
        ?.attachments.some(
          (attachment) =>
            attachment.essential ||
            (intent?.explicit && (attachment.autoDownload || intent.includeAllMedia))
        )
    )
    .sort((a, b) => Number(essential(b)) - Number(essential(a)));
};

export const saveOfflineAttachmentBatch = async ({
  roomId,
  events,
  scheduler,
  intent,
  live,
  priority,
  current,
  canSave,
  prefetch,
}: {
  roomId: string;
  events: MatrixEvent[];
  scheduler: BackfillScheduler;
  intent: RoomIntent;
  live: boolean;
  priority: BackfillJobPriority;
  current: () => boolean;
  canSave: () => Promise<boolean>;
  prefetch: (
    event: MatrixEvent,
    signal: AbortSignal,
    canDownload: () => Promise<boolean>
  ) => Promise<void>;
}) => {
  if (!events.length || !current()) return;
  const ordered = selectEligibleAttachmentEvents(events, intent);
  if (!ordered.length) return;
  for (const event of ordered) {
    if (!current()) return;
    let admitted = true;
    // A newer live revision cannot join the older revision's in-flight download.
    if (live) scheduler.abort(roomId, event.getId(), 'room-attachments');
    await scheduler
      .enqueue({
        roomId,
        threadId: live ? event.getId() : undefined,
        kind: 'room-attachments',
        priority,
        execute: async (signal) => {
          if (!current()) return;
          await prefetch(event, signal, async () => {
            admitted = await canSave();
            return admitted && current();
          });
        },
      })
      .catch((error: unknown) => {
        if (!live || !(error instanceof Error) || error.name !== 'AbortError') throw error;
      });
    if (!admitted || !(await canSave())) return false;
  }
  return true;
};

type EventsSaved = { events: MatrixEvent[] } | undefined;
type RetryBatch = { events: Partial<IEvent>[]; nextEventId?: string };

/** One focused or explicit offline pass, using the controller's room-scoped cache lease. */
export const runRoomOfflinePass = async ({
  room,
  intent,
  current,
  pause,
  publishStatus,
  isCacheWritable,
  protectDownloads,
  scanLimit,
  open,
  warm,
  saveBodies,
  prepareRetry,
  saveRetry,
  checkpointRetry,
  canSavePage,
  fetchPage,
  waitForGap,
  refresh,
  onChanged,
}: {
  room: Room;
  intent: RoomIntent;
  current: () => boolean;
  pause: (checkAllowance?: boolean) => OfflineRoomStatus | undefined;
  publishStatus: (status: OfflineRoomStatus) => void;
  isCacheWritable: () => boolean;
  protectDownloads: () => void;
  scanLimit: () => number;
  open: () => Promise<boolean>;
  warm: (events: MatrixEvent[]) => Promise<EventsSaved>;
  saveBodies: (events: MatrixEvent[]) => Promise<boolean | undefined>;
  prepareRetry: () => Promise<{
    after: string | undefined;
    load: (after: string | undefined) => Promise<RetryBatch>;
  }>;
  saveRetry: (chunk: Partial<IEvent>[]) => Promise<EventsSaved>;
  checkpointRetry: (after: string | undefined) => Promise<boolean>;
  canSavePage: () => Promise<boolean>;
  fetchPage: () => Promise<HistoryPage | undefined>;
  waitForGap: () => Promise<unknown>;
  refresh: () => Promise<void>;
  onChanged: () => void;
}) => {
  const reason = pause();
  if (reason) {
    publishStatus(reason);
    return;
  }
  // Eviction clears the progress too; a previously warmed room can come back empty.
  const evictedSinceWarm = !intent.snapshot.opened;
  if (!(await open())) {
    publishStatus(isCacheWritable() ? 'error' : 'read-only');
    return;
  }
  publishStatus('saving');
  const saveBodiesOrRefresh = async (saved: EventsSaved) => {
    if (saved && (await saveBodies(saved.events)) === false) {
      await refresh();
      return false;
    }
    return true;
  };
  const recent = room.getLiveTimeline()?.getEvents?.().slice(-200) ?? [];
  if (
    (!intent.warmed || evictedSinceWarm) &&
    recent.length &&
    !(await saveBodiesOrRefresh(await warm(recent)))
  )
    return;
  intent.warmed = true;

  // Explicit downloads also repair old retained data skipped by automatic continuation.
  const retry = await prepareRetry();
  let { after } = retry;
  intent.fullScanPending = false;
  let retried = 0;
  do {
    if (!current() || pause()) break;
    const batch = await retry.load(after);
    if (!(await saveBodiesOrRefresh(await saveRetry(batch.events)))) return;
    if (!current() || pause(false)) return;
    after = batch.nextEventId;
    if (!(await checkpointRetry(after)) || intent.fullScanPending) return;
    retried += batch.events.length;
  } while (after && (intent.explicit || retried < scanLimit()));

  while (current() && !pause()) {
    if (!(await canSavePage())) return;
    const page = await fetchPage();
    if (!current()) return;
    if (!page) {
      // A gap page can hold the allowance; keep the active status until it settles.
      await waitForGap();
      if (current()) publishStatus(pause() ?? 'idle');
      return;
    }
    const bodiesAdmitted = await saveBodies(page.events);
    await refresh();
    onChanged();
    if (bodiesAdmitted === false || intent.fullScanPending) return;
    if (page.exhausted) {
      intent.explicit = intent.explicit && intent.snapshot.hasGap;
      protectDownloads();
      publishStatus('ready');
      return;
    }
  }
  if (current()) publishStatus(pause() ?? 'idle');
};

export const prepareOfflineRetry = async ({
  intent,
  readProgress,
  readMissingIds,
  loadAll,
  loadPending,
}: {
  intent: RoomIntent;
  readProgress: () => Promise<{
    retryAfterEventId?: string | null;
    undecryptedEventIds?: string[];
    unresolvedRelations?: Record<string, string>;
  }>;
  readMissingIds: () => Promise<string[]>;
  loadAll: (cursor: string | undefined) => Promise<RetryBatch>;
  loadPending: (ids: string[]) => Promise<Map<string, Partial<IEvent>>>;
}) => {
  const progress = await readProgress();
  const after = intent.explicit ? undefined : (progress.retryAfterEventId ?? undefined);
  const ids = intent.explicit
    ? []
    : [
        ...new Set([
          ...(await readMissingIds()),
          ...(progress.undecryptedEventIds ?? []),
          ...Object.keys(progress.unresolvedRelations ?? {}),
        ]),
      ].sort();
  return {
    after,
    load: async (cursor: string | undefined) => {
      if (intent.explicit) return loadAll(cursor);
      const next = ids.filter((id) => !cursor || id > cursor).slice(0, 200);
      const loaded = await loadPending(next);
      return {
        events: next.map((id) => loaded.get(id)).filter((event) => event !== undefined),
        nextEventId: ids.some((id) => id > (next.at(-1) ?? cursor ?? '')) ? next.at(-1) : undefined,
      };
    },
  };
};

/** Focused history and limited-sync gaps share a per-visit allowance. */
export const createOfflineAllowance = ({
  state,
  budget,
  isPaused,
  currentWrites,
}: {
  state: (roomId: string) => RoomIntent;
  budget: () => number;
  isPaused: (roomId: string) => boolean;
  currentWrites: (roomId: string) => () => boolean;
}) => {
  const allowance = (roomId: string) => {
    if (isPaused(roomId)) return 0;
    const intent = state(roomId);
    return intent.explicit
      ? 200
      : Math.max(0, Math.min(200, budget() - intent.used - intent.reserved));
  };
  return {
    allowance,
    reservePage: (roomId: string) => {
      const limit = allowance(roomId);
      if (!limit) return undefined;
      const intent = state(roomId);
      const visit = intent.visit;
      const current = currentWrites(roomId);
      intent.reserved += limit;
      return {
        limit,
        settle: (count: number) => {
          if (intent.visit !== visit) return;
          intent.reserved -= limit;
          if (current()) intent.used += count;
        },
      };
    },
  };
};
