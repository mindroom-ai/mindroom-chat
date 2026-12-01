import { Direction, Filter, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterNextPaint } from '../../lib/nextPaint';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { waitForScheduledWork } from '../../lib/waitForScheduledWork';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import {
  captureRoomCacheLease,
  isRawStandaloneRootCandidate,
  loadCachedStandaloneRootsForRoom,
  MAX_STANDALONE_ROOTS,
} from '../cache/eventRepository';
import type { OfflineRoomController } from '../engine/roomOfflineState';
import { getFirstLinkedTimeline } from '../timeline/linkedTimelines';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';
import {
  hydrateStandaloneRoots,
  reconcileStandaloneRoot,
  isStandaloneRoot,
  stripStaleThreadBundle,
  type RawRoot,
} from './roomStandaloneRootEvents';
import { createThreadListRetry } from './threadListRetry';

const PAGE_SIZE = 200;
const MAX_REMOTE_PAGES = 50; // At most 10,000 wire events, even with sparse pages.
type Status = 'loading' | 'partial' | 'complete' | 'error';
type Listener = (wake?: true) => void;
type Options = {
  room: Room;
  sessionId: string;
  offline?: Pick<OfflineRoomController, 'isHistoryDownloadActive'> | undefined;
  signal: AbortSignal;
};
type CacheRead = Omit<
  NonNullable<Awaited<ReturnType<typeof loadCachedStandaloneRootsForRoom>>>,
  'events'
>;
type Catalog = {
  isCurrent: () => boolean;
  onThreadDelete: (thread: Thread) => void;
  roots: Map<string, MatrixEvent>;
  cachedIds: Set<string>;
  deletedRoots: Set<string>;
  snapshot?: MatrixEvent[];
  cache?: CacheRead | null; // undefined: unchecked; null: unavailable.
  nextToken?: string;
  status: Status;
  work?: { owner: AbortSignal; abort: AbortController; promise: Promise<void> };
  timer?: ReturnType<typeof setTimeout>;
};
const settled = (catalog: Catalog, more: boolean) =>
  catalog.cache !== undefined &&
  (catalog.status === 'complete' || (catalog.status === 'partial' && !more));
const catalogs = new WeakMap<Room, Catalog>();
const listeners = new WeakMap<Room, Set<Listener>>();
const emptyRoots: readonly MatrixEvent[] = [];
const currentCatalog = (room: Room) => {
  const catalog = catalogs.get(room);
  return catalog?.isCurrent() ? catalog : undefined;
};
const notify = (room: Room, wake?: true) =>
  listeners.get(room)?.forEach((listener) => listener(wake));
const changed = (room: Room, catalog: Catalog) => {
  delete catalog.snapshot;
  catalog.timer ??= setTimeout(() => {
    delete catalog.timer;
    if (catalog.isCurrent()) notify(room);
  }, 150);
};

export const subscribeRoomStandaloneRoots = (room: Room, listener: Listener) => {
  const subscriptions = listeners.get(room) ?? new Set<Listener>();
  listeners.set(room, subscriptions);
  subscriptions.add(listener);
  return () => {
    subscriptions.delete(listener);
  };
};
export const getRoomStandaloneRoots = (room: Room): readonly MatrixEvent[] => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size) return emptyRoots;
  return (catalog.snapshot ??= [...catalog.roots]
    .flatMap(([id, root]) => {
      if (root.isRedacted()) return [];
      const event = room.findEventById(id) ?? root;
      return isStandaloneRoot(room, event, id) ? [event] : [];
    })
    .sort((a, b) => b.getTs() - a.getTs()));
};
export const findRoomStandaloneRootEvent = (room: Room, id: string) => {
  const root = currentCatalog(room)?.roots.get(id);
  return root && isStandaloneRoot(room, root, id) ? root : undefined;
};
export const isRoomStandaloneRootRedacted = (room: Room, id: string) =>
  currentCatalog(room)?.roots.get(id)?.isRedacted() === true;
export const isRoomStandaloneRootCached = (room: Room, id: string) =>
  currentCatalog(room)?.cachedIds.has(id) === true;
export const isDeletedThreadStandaloneRoot = (room: Room, id: string): boolean => {
  if (!currentCatalog(room)?.deletedRoots.has(id)) return false;
  const thread = room.getThread(id);
  return !thread?.length && !thread?.replyToEvent;
};

export const findKnownThreadRootEvent = (
  room: Pick<Room, 'getThread'> & Partial<Pick<Room, 'getUnfilteredTimelineSet' | 'findEventById'>>,
  id: string
): MatrixEvent | undefined => {
  const thread = room.getThread(id);
  if (thread?.rootEvent) return thread.rootEvent;
  const timeline = room.getUnfilteredTimelineSet?.();
  return (
    (timeline?.findEventById ? timeline.findEventById(id) : room.findEventById?.(id)) ??
    thread?.findEventById?.(id) ??
    findRoomStandaloneRootEvent(room as Room, id)
  );
};
export const getRoomStandaloneRootsStatus = (room: Room): Status =>
  currentCatalog(room)?.status ?? 'loading';

export const reconcileRoomStandaloneRootEvent = (
  room: Room,
  event: MatrixEvent | string,
  live = false
) => {
  const catalog = currentCatalog(room);
  if (!catalog) return;
  const id = typeof event === 'string' ? event : (event.threadRootId ?? event.getId());
  if (id && !isDeletedThreadStandaloneRoot(room, id)) catalog.deletedRoots.delete(id);
  if (reconcileStandaloneRoot(room, catalog.roots, event, live)) changed(room, catalog);
};

const adoptDeletedThreadStandaloneRoot = (
  room: Room,
  catalog: Catalog,
  root: MatrixEvent | undefined
) => {
  const id = root?.getId();
  if (!root || !id || !isZeroReplyStandaloneThreadRootEvent(root)) return;
  if (isKnownRedactedEventId(room, id) || catalog.roots.get(id)?.isRedacted()) return;
  stripStaleThreadBundle(root);
  catalog.deletedRoots.add(id);
  catalog.roots.set(id, root);
  changed(room, catalog);
};

const invalidate = (room: Room, reset: boolean, events?: readonly MatrixEvent[]) => {
  const catalog = catalogs.get(room);
  if (!catalog) return;
  catalog.work?.abort.abort();
  if (!catalog.isCurrent()) {
    room.removeListener(ThreadEvent.Delete, catalog.onThreadDelete);
    catalogs.delete(room);
  } else {
    events?.forEach((event) => reconcileRoomStandaloneRootEvent(room, event));
    delete catalog.cache;
    if (reset || catalog.status !== 'error') delete catalog.nextToken;
    if (reset) catalog.status = 'loading';
  }
  notify(room, true);
};
export const notifyStandaloneRootRecovery = (room: Room, events?: readonly MatrixEvent[]) =>
  invalidate(room, false, events);
export const reopenStandaloneRootScan = (room: Room) => invalidate(room, true);

const atActiveRootLimit = (roots: Catalog['roots']) =>
  [...roots.values()].filter((root) => !root.isRedacted()).length >= MAX_STANDALONE_ROOTS;

/* eslint-disable no-await-in-loop -- Keep mapping, decryption, and page requests paced. */
const scan = async (options: Options, catalog: Catalog, signal: AbortSignal, more: boolean) => {
  const { room, sessionId, offline } = options;
  const { client: mx, roomId } = room;
  const direction = Direction.Backward;
  const current = () => !signal.aborted && catalog.isCurrent();
  const downloading = () => Boolean(catalog.cache && offline?.isHistoryDownloadActive(room.roomId));
  const add = async (events: RawRoot[], cached = false) => {
    await hydrateStandaloneRoots(room, events, catalog, signal, cached);
    if (current() && events.length) changed(room, catalog);
  };
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    const before = catalog.cache?.nextBefore;
    if (catalog.cache !== undefined && (!before || (!more && atActiveRootLimit(catalog.roots))))
      break;
    const result = await loadCachedStandaloneRootsForRoom({
      sessionId,
      roomId,
      before,
      signal,
      maxRoots: before ? PAGE_SIZE : Math.max(MAX_STANDALONE_ROOTS, catalog.cachedIds.size),
    }).catch(() => undefined); // Unreadable coverage is not an empty cache.
    if (!current()) return;
    if (result) {
      const { events, ...cache } = result;
      await add(events, true);
      if (!current()) return;
      if (!before && !cache.nextBefore) {
        const ids = new Set(events.map((event) => event.event_id));
        catalog.cachedIds.forEach((id) => {
          if (!ids.has(id) && !catalog.roots.get(id)?.isRedacted()) catalog.roots.delete(id);
        });
        catalog.cachedIds = ids;
        delete catalog.snapshot;
      }
      catalog.cache = cache;
      if (!cache.nextBefore && !cache.hasGap && cache.offline.exhausted)
        catalog.status = 'complete';
    } else {
      catalog.cache = null;
      // An invalidated completion is not authoritative if its cache cannot be reread.
      if (catalog.status === 'complete') catalog.status = 'loading';
    }
  }
  const cache = catalog.cache;
  if (cache?.nextBefore) {
    catalog.status = 'partial';
    return;
  }
  if (settled(catalog, more) || downloading()) return;
  const first = getFirstLinkedTimeline(room.getLiveTimeline(), direction);
  const from =
    catalog.nextToken ??
    (cache && !cache.hasGap ? cache.offline.nextToken : undefined) ??
    first.getPaginationToken(direction);
  if (from === null) {
    // An empty pre-sync timeline has a null token too. Wait for its live edge.
    if (!cache?.hasGap && first.getEvents().length > 0) catalog.status = 'complete';
    return;
  }
  catalog.nextToken = from;
  if (!more && atActiveRootLimit(catalog.roots)) {
    catalog.status = 'partial';
    return;
  }
  const filter = Filter.fromJson(mx.getUserId() ?? '', '', {
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  const visited = new Set<string>();
  const retry = createThreadListRetry(room, current);
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    if (page > 0) {
      await waitForScheduledWork(signal, afterNextPaint);
      await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
    }
    if (!current() || downloading()) return;
    const token: string = catalog.nextToken;
    visited.add(token);
    // Filtered cursors skip state and must never be persisted or added to a timeline.
    let response;
    try {
      response = await mx.createMessagesRequest(roomId, token, PAGE_SIZE, direction, filter);
    } catch (error) {
      const wait = retry.after(error, token);
      if (!wait) throw error;
      signal.addEventListener('abort', retry.wake, { once: true });
      if (current() && catalog.status === 'loading') {
        catalog.status = 'error';
        notify(room);
      }
      if (!(await wait.finally(() => signal.removeEventListener('abort', retry.wake)))) throw error;
      page -= 1;
      continue;
    }
    if (!current()) return;
    await add(
      (response.chunk ?? []).filter(
        (raw) =>
          (catalog.roots.has(raw.event_id) &&
            (raw.room_id === undefined || raw.room_id === roomId)) ||
          isRawStandaloneRootCandidate(raw, roomId)
      )
    );
    if (!current()) return;
    if (!response.end || response.end === token) {
      delete catalog.nextToken;
      catalog.status = 'complete';
      return;
    }
    catalog.nextToken = response.end;
    if (visited.has(response.end) || (!more && atActiveRootLimit(catalog.roots))) break;
  }
  catalog.status = 'partial';
};
/* eslint-enable no-await-in-loop */

export const loadRoomStandaloneRoots = (options: Options, more = false): Promise<void> => {
  const { room, sessionId, signal: owner } = options;
  if (owner.aborted) return Promise.resolve();
  let catalog = currentCatalog(room);
  if (!catalog) {
    const previous = catalogs.get(room);
    if (previous) room.removeListener(ThreadEvent.Delete, previous.onThreadDelete);
    const leaseIsCurrent = captureRoomCacheLease(sessionId, room.roomId);
    const onThreadDelete = (thread: Thread) => {
      if (created.isCurrent()) adoptDeletedThreadStandaloneRoot(room, created, thread.rootEvent);
      else room.removeListener(ThreadEvent.Delete, onThreadDelete);
    };
    const created: Catalog = {
      isCurrent: () => leaseIsCurrent() && catalogs.get(room) === created,
      onThreadDelete,
      roots: new Map(),
      cachedIds: new Set(),
      deletedRoots: new Set(),
      status: 'loading',
    };
    catalogs.set(room, created);
    room.on(ThreadEvent.Delete, onThreadDelete);
    catalog = created;
  }
  const active = catalog.work;
  if (active?.owner === owner && !active.abort.signal.aborted) return active.promise;
  if (settled(catalog, more)) return Promise.resolve();
  active?.abort.abort();
  const abort = new AbortController();
  const cancel = () => abort.abort();
  owner.addEventListener('abort', cancel, { once: true });
  const promise = scan(options, catalog, abort.signal, more)
    .catch(() => {
      if (!abort.signal.aborted && catalog.isCurrent()) catalog.status = 'error';
    })
    .finally(() => {
      owner.removeEventListener('abort', cancel);
      if (catalog.work?.abort !== abort) return;
      delete catalog.work;
      if (!abort.signal.aborted && catalog.isCurrent()) notify(room);
    });
  catalog.work = { owner, abort, promise };
  return promise;
};
