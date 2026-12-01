import { Direction, Filter, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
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
import {
  hydrateStandaloneRoots,
  reconcileStandaloneRoot,
  isStandaloneRoot,
  type RawRoot,
} from './roomStandaloneRootEvents';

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
  roots: Map<string, MatrixEvent>;
  cachedIds: Set<string>;
  snapshot?: MatrixEvent[];
  cache?: CacheRead;
  nextToken?: string;
  status: Status;
  work?: { owner: AbortSignal; abort: AbortController; promise: Promise<void> };
  timer?: ReturnType<typeof setTimeout>;
};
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
      const event = room.findEventById(id) ?? root;
      return !root.isRedacted() && isStandaloneRoot(room, event, id) ? [event] : [];
    })
    .sort((a, b) => b.getTs() - a.getTs()));
};
export const findRoomStandaloneRootEvent = (room: Room, id: string) => {
  const root = currentCatalog(room)?.roots.get(id);
  return root && isStandaloneRoot(room, root, id) ? root : undefined;
};
export const getRoomStandaloneRootsStatus = (room: Room): Status =>
  currentCatalog(room)?.status ?? 'loading';

export const reconcileRoomStandaloneRootEvent = (
  room: Room,
  event: MatrixEvent | string,
  live = false
) => {
  const catalog = currentCatalog(room);
  if (catalog?.roots.size && reconcileStandaloneRoot(room, catalog.roots, event, live))
    changed(room, catalog);
};

const invalidate = (room: Room, reset: boolean, events?: readonly MatrixEvent[]) => {
  const catalog = catalogs.get(room);
  if (!catalog) return;
  catalog.work?.abort.abort();
  if (!catalog.isCurrent()) catalogs.delete(room);
  else {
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

/* eslint-disable no-await-in-loop -- Keep mapping, decryption, and page requests paced. */
const scan = async (options: Options, catalog: Catalog, signal: AbortSignal, more: boolean) => {
  const { room, sessionId, offline } = options;
  const { client: mx, roomId } = room;
  const current = () => !signal.aborted && catalog.isCurrent();
  const downloading = () => offline?.isHistoryDownloadActive(room.roomId);
  const add = async (events: RawRoot[], cached = false) => {
    await hydrateStandaloneRoots(room, events, catalog, signal, cached);
    if (current() && events.length) changed(room, catalog);
  };
  const before = more ? catalog.cache?.nextBefore : undefined;
  if (!catalog.cache || before) {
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
          if (!ids.has(id)) catalog.roots.delete(id);
        });
        catalog.cachedIds = ids;
        delete catalog.snapshot;
      }
      catalog.cache = cache;
      if (!cache.nextBefore && !cache.hasGap && cache.offline.exhausted)
        catalog.status = 'complete';
    } else delete catalog.cache;
  }
  const cache = catalog.cache;
  if (cache?.nextBefore && (!cache.hasGap || more || catalog.status === 'complete')) {
    catalog.status = 'partial';
    return;
  }
  if (
    (cache && catalog.status === 'complete') ||
    downloading() ||
    (!more && catalog.status === 'partial')
  )
    return;
  const first = getFirstLinkedTimeline(room.getLiveTimeline(), Direction.Backward);
  const from =
    catalog.nextToken ??
    (cache && !cache.hasGap ? cache.offline.nextToken : undefined) ??
    first.getPaginationToken(Direction.Backward);
  if (from === null) {
    // An empty pre-sync timeline has a null token too. Wait for its live edge.
    if (cache?.nextBefore) catalog.status = 'partial';
    else if (!cache?.hasGap && first.getEvents().length > 0) catalog.status = 'complete';
    return;
  }
  catalog.nextToken = from;
  const filter = Filter.fromJson(mx.getUserId() ?? '', '', {
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  const visited = new Set<string>();
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    if (page > 0) {
      await waitForScheduledWork(signal, afterNextPaint);
      await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
    }
    if (!current() || downloading()) return;
    const token: string = catalog.nextToken;
    visited.add(token);
    // Filtered cursors skip state and must never be persisted or added to a timeline.
    const response = await mx.createMessagesRequest(
      roomId,
      token,
      PAGE_SIZE,
      Direction.Backward,
      filter
    );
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
      catalog.status = cache?.nextBefore ? 'partial' : 'complete';
      return;
    }
    catalog.nextToken = response.end;
    if (visited.has(response.end) || (!more && catalog.roots.size >= MAX_STANDALONE_ROOTS)) break;
  }
  catalog.status = 'partial';
};
/* eslint-enable no-await-in-loop */

export const loadRoomStandaloneRoots = (options: Options, more = false): Promise<void> => {
  const { room, sessionId, signal: owner } = options;
  if (owner.aborted) return Promise.resolve();
  let catalog = currentCatalog(room);
  if (!catalog) {
    const leaseIsCurrent = captureRoomCacheLease(sessionId, room.roomId);
    const created: Catalog = {
      isCurrent: () => leaseIsCurrent() && catalogs.get(room) === created,
      roots: new Map(),
      cachedIds: new Set(),
      status: 'loading',
    };
    catalogs.set(room, created);
    catalog = created;
  }
  const active = catalog.work;
  if (active?.owner === owner && !active.abort.signal.aborted) return active.promise;
  if (catalog.cache && (catalog.status === 'complete' || (catalog.status === 'partial' && !more)))
    return Promise.resolve();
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
