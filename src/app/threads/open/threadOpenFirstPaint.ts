import {
  Direction,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import { confirmedSdkThreadReplyCount } from '../../matrix/client/threadReplyCounts';
import {
  getAuthoritativeCachedThreadReplyCount,
  matchesServerThreadSummary,
  resolveExpectedThreadReplyCount,
} from '../../event-store/cache/threadCacheSnapshot';
import { hasUnloadedOlderThreadSlice } from '../../event-store/cache/threadCacheCoverage';
import {
  countLoadedThreadReplies,
  getThreadRootCandidate,
} from '../../event-store/threads/threadUtils';
import type { ThreadCacheCoverage } from '../../event-store/threads/types';
import {
  getFirstLinkedTimeline,
  getThreadTimelineEvents,
} from '../../event-store/timeline/linkedTimelines';
import {
  getEventAttachmentOwnerForEdit,
  getEventAttachmentOwnerForRevision,
} from '../../matrix/protocol/eventAttachments';
import { readCanvasNoticeRevision } from '../../matrix/protocol/chatUiProtocol';
import {
  getCachedCanvasDocument,
  getCanvasDocumentCacheKey,
  MAX_CACHED_CANVAS_PAGES,
  hydrateCachedCanvasDocument,
} from '../../messages/canvas/useCanvasPage';
import {
  getCachedLongTextContent,
  getLongTextSource,
  getLongTextSourceIdentity,
  type LongTextSource,
} from '../../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent, reactionOrEditEvent } from '../../matrix/room';

/** How long a first open waits for a view without missing replies before it paints what it has. */
export const THREAD_FIRST_PAINT_CAP_MS = 600;
/** Waits for messages count timer ticks: a page too busy to tick is too busy to take them in. */
export const FIRST_PAINT_TICKS = 12;
export const FIRST_PAINT_TICK_MS = THREAD_FIRST_PAINT_CAP_MS / FIRST_PAINT_TICKS;
/** The last rows whose long texts load before the first paint, so they mount whole. */
const FIRST_PAINT_LONG_TEXT_ROWS = 10;
/** Newest replies in one piece that fill a screen: what loads above them is out of view. */
export const SCREEN_REPLIES = 20;
/** Do not speculatively retain every parsed sidecar in a large thread. */
const MAX_WARM_LONG_TEXTS = 32;

/** A count can predate a sync gap, so it cannot prove the seed joins the live replies. */
export const threadSeedMayMissReplies = (
  thread: Thread | null | undefined,
  coverage: ThreadCacheCoverage | null | undefined,
  loadedReplies: number,
  sdkReplies?: number
): boolean => {
  if (!thread || (coverage !== undefined && !coverage?.hasSyncGap)) return false;
  sdkReplies ??= countLoadedThreadReplies(thread.id, [], getThreadTimelineEvents(thread));
  if (!hasLoadedFirstThreadPage(thread)) return sdkReplies > 0 && loadedReplies > sdkReplies;
  if (sdkReplies >= SCREEN_REPLIES) return false;
  const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
  return (
    getFirstLinkedTimeline(live, Direction.Backward).getBackwardPaginationTokenForCache() !== null
  );
};

/**
 * Whether the seed and SDK slice leave out known replies before the first page. `coverage` is
 * undefined until the cache is read, and null when it holds no page.
 */
export const threadSeedHasGap = (
  room: Room,
  threadId: string,
  seed: MatrixEvent[],
  coverage?: ThreadCacheCoverage | null
): boolean => {
  const thread = room.getThread(threadId);
  const firstPageLoaded = !!thread && hasLoadedFirstThreadPage(thread);
  const sdkEvents = thread ? getThreadTimelineEvents(thread) : [];
  const sdkReplies = countLoadedThreadReplies(threadId, [], sdkEvents);
  const loadedReplies = countLoadedThreadReplies(threadId, seed, sdkEvents);
  if (
    threadSeedMayMissReplies(thread, coverage, loadedReplies, sdkReplies) &&
    !matchesServerThreadSummary(thread, [...seed, ...sdkEvents])
  )
    return true;
  const knownReplyCount = getAuthoritativeCachedThreadReplyCount({
    rootEvent: getThreadRootCandidate(room, threadId, thread ?? null),
    expectedReplyCount: coverage?.expectedReplyCount,
  });
  const expectedReplyCount = resolveExpectedThreadReplyCount(
    knownReplyCount,
    confirmedSdkThreadReplyCount(thread)
  );
  return hasUnloadedOlderThreadSlice({
    coverage: coverage ?? undefined,
    loadedReplyCount: loadedReplies,
    expectedReplyCount,
    firstPageLoaded,
    targetedOpen: false,
  });
};

/** The long texts of the last rows the thread shows, read from their shown versions. */
export const getTailLongTextSources = (
  rows: readonly MatrixEvent[],
  timelineSet: Pick<EventTimelineSet, 'relations'> | undefined
): LongTextSource[] => {
  const sources: LongTextSource[] = [];
  let scannedRows = 0;
  for (
    let index = rows.length - 1;
    index >= 0 && scannedRows < FIRST_PAINT_LONG_TEXT_ROWS;
    index -= 1
  ) {
    const row = rows[index]!;
    if (reactionOrEditEvent(row) || row.isRedaction()) continue;
    scannedRows += 1;
    const edit = getEditedEvent(row.getId() ?? '', row, timelineSet);
    const source = getLongTextSource(getLatestMessageContent(row, edit));
    if (source) sources.push({ ...source, owner: getEventAttachmentOwnerForEdit(row, edit) });
  }
  return sources.reverse();
};

const isColdLongTextSource = (source: LongTextSource, mx: MatrixClient) =>
  !getCachedLongTextContent(source, mx);

export const hasColdLongTextSource = (sources: readonly LongTextSource[], mx: MatrixClient) =>
  sources.some((source) => isColdLongTextSource(source, mx));

/** Warm the rows outside the paint gate, favoring those nearest the tail. */
export const warmThreadContentCache = async (
  mx: MatrixClient,
  rows: readonly MatrixEvent[],
  timelineSet: Pick<EventTimelineSet, 'relations'> | undefined,
  signal: AbortSignal
): Promise<void> => {
  function* coldLoads() {
    const canvasPages = new Set<string>();
    const longTexts = new Set<string>();
    for (let index = rows.length - 1; index >= 0 && !signal.aborted; index -= 1) {
      const row = rows[index]!;
      const eventId = row.getId();
      if (!eventId || row.isRedacted() || row.isRedaction() || reactionOrEditEvent(row)) continue;
      const edit = getEditedEvent(eventId, row, timelineSet);
      const content = getLatestMessageContent(row, edit);
      const readOwner = () =>
        getEventAttachmentOwnerForRevision(row, edit?.getId() ?? eventId, edit);
      const source = getLongTextSource(content);
      if (source && longTexts.size < MAX_WARM_LONG_TEXTS) {
        const key = getLongTextSourceIdentity(source);
        if (!longTexts.has(key)) {
          longTexts.add(key);
          if (isColdLongTextSource(source, mx)) {
            yield () => hydrateCachedLongText(mx, { ...source, owner: readOwner() }, signal);
          }
        }
      }
      // Loading more than this (including already warm pages) would evict the tail again.
      if (canvasPages.size >= MAX_CACHED_CANVAS_PAGES) continue;
      const shown = readCanvasNoticeRevision(row, edit);
      if (!shown || !('document' in shown.canvas)) continue;
      const { document } = shown.canvas;
      const key = getCanvasDocumentCacheKey(document);
      if (canvasPages.has(key)) continue;
      canvasPages.add(key);
      if (getCachedCanvasDocument(mx, document) === undefined) {
        yield () =>
          hydrateCachedCanvasDocument(mx, row.getRoomId(), document, {
            owner: getEventAttachmentOwnerForRevision(row, shown.revisionEventId, edit),
            signal,
          });
      }
    }
  }
  const loads = coldLoads();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (!signal.aborted) {
        const next = loads.next();
        if (next.done) return;
        // eslint-disable-next-line no-await-in-loop
        await next.value().catch(() => undefined);
      }
    })
  );
};

/** Cache, SDK bootstrap and history can all provide rows. Run one worker pool at a time. */
export const createThreadContentWarmup = (
  warm: (signal: AbortSignal) => Promise<void> | undefined,
  onError: () => void
) => {
  const controller = new AbortController();
  let cancelScheduled: (() => void) | undefined;
  let work = Promise.resolve();
  return {
    schedule: () => {
      if (controller.signal.aborted || cancelScheduled) return;
      cancelScheduled = afterNextPaint(() => {
        cancelScheduled = undefined;
        work = work
          .then(() => (controller.signal.aborted ? undefined : warm(controller.signal)))
          .catch(onError);
      });
    },
    cancel: () => {
      cancelScheduled?.();
      controller.abort();
    },
  };
};

/**
 * Holds an open's first paint until the tail `readTail` gives, read again after each load, has
 * no long text left that is neither cached nor tried, or until the cap has passed since the open.
 * Only the wait for replies leaves out the time the page was busy: long texts alone are not worth
 * more. The cap releases the view; only closing the gate cancels its downloads.
 * A gate made without `held` is open from the start.
 */
export const createThreadFirstPaintGate = ({
  held,
  mx,
  readTail,
  onRelease,
}: {
  held: boolean;
  mx: MatrixClient;
  readTail: () => LongTextSource[];
  onRelease: () => void;
}) => {
  let open = !held;
  const openedAt = performance.now();
  let ticks = FIRST_PAINT_TICKS;
  let tailLoad: AbortController | undefined;
  const tried = new Set<string>();
  const release = () => {
    if (open) return;
    open = true;
    clearInterval(timer);
    onRelease();
  };
  const tick = () => {
    ticks -= 1;
    const overdue = performance.now() - openedAt >= THREAD_FIRST_PAINT_CAP_MS;
    if (ticks === 0 || (tailLoad && overdue)) release();
  };
  const timer = held ? setInterval(tick, FIRST_PAINT_TICK_MS) : undefined;
  const loadTail = async (signal: AbortSignal) => {
    while (!open) {
      const cold = readTail().filter((source) => {
        const key = getLongTextSourceIdentity(source);
        if (tried.has(key) || !isColdLongTextSource(source, mx)) return false;
        tried.add(key);
        return true;
      });
      if (cold.length === 0) return;
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(cold.map((source) => hydrateCachedLongText(mx, source, signal)));
    }
  };
  return {
    held,
    isOpen: () => open,
    /** The view has every reply: load its tail, then paint. A call while loading reads it again. */
    ready: () => {
      if (open || tailLoad) return;
      tailLoad = new AbortController();
      void loadTail(tailLoad.signal).then(release, release);
    },
    cancel: () => {
      open = true;
      clearInterval(timer);
      tailLoad?.abort();
    },
  };
};
