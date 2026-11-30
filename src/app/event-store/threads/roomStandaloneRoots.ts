import { Direction, Filter, RelationType, type IEvent, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
import { abortableDelay, waitForScheduledWork } from '../../lib/waitForScheduledWork';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isBackgroundInteractionBusy, waitForInteractionIdle } from '../../navigation/interactionIdle';
import { hydrateCachedEvents } from '../cache/eventCacheEditUtils';
import { createPreferLiveEventMapper, decryptWithoutCacheWriteThrough, isRawStandaloneRootCandidate, loadCachedStandaloneRootsForRoom } from '../cache/eventRepository';
import type { OfflineRoomController } from '../engine/roomOffline';
import { getFirstLinkedTimeline } from '../timeline/linkedTimelines';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';

const PAGE_SIZE = 200;
const MAX_REMOTE_PAGES = 50; // At most 10,000 wire events, even with sparse pages.
const MAX_STANDALONE_ROOTS = 2_000;
type CacheRead = Omit<Awaited<ReturnType<typeof loadCachedStandaloneRootsForRoom>>, 'events'>;
type Options = {
  room: Room;
  mx: MatrixClient;
  sessionId: string;
  captureLease: () => () => boolean;
  offline?: Pick<OfflineRoomController, 'getSnapshot'> | undefined;
  signal: AbortSignal;
};

type RoomStandaloneRootCatalog = {
  sessionId: string;
  isCurrent: () => boolean;
  roots: Map<string, MatrixEvent>;
  snapshot?: MatrixEvent[] | undefined;
  cache?: CacheRead;
  cacheWork?: Promise<void> | undefined;
  dirty: boolean;
  remoteWork?: Promise<void> | undefined;
  remoteNextToken?: string | null;
  bridging?: boolean | undefined;
  settled: boolean;
  exhausted: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
};

const catalogs = new WeakMap<Room, RoomStandaloneRootCatalog>();
const listeners = new WeakMap<Room, Set<() => void>>();
const emptyRoots: readonly MatrixEvent[] = [];
const currentCatalog = (room: Room) => {
  const catalog = catalogs.get(room);
  return catalog?.isCurrent() ? catalog : undefined;
};
const catalogFor = ({ room, sessionId, captureLease }: Options) => {
  const existing = currentCatalog(room);
  if (existing?.sessionId === sessionId) return existing;
  const isCurrent = captureLease();
  const catalog: RoomStandaloneRootCatalog = {
    sessionId, isCurrent: () => isCurrent() && catalogs.get(room) === catalog,
    roots: new Map(), dirty: false, settled: false, exhausted: false,
  };
  catalogs.set(room, catalog);
  return catalog;
};

const publish = (room: Room, catalog: RoomStandaloneRootCatalog, defer = false) => {
  if (!catalog.isCurrent()) return;
  const flush = () => {
    clearTimeout(catalog.timer);
    catalog.timer = undefined;
    if (catalog.isCurrent()) listeners.get(room)?.forEach((notify) => notify());
  };
  catalog.snapshot = undefined;
  if (defer) catalog.timer ??= setTimeout(flush, 150);
  else flush();
};

export const subscribeRoomStandaloneRoots = (room: Room, notify: () => void) => {
  const subscriptions = listeners.get(room) ?? new Set();
  listeners.set(room, subscriptions);
  subscriptions.add(notify);
  return () => { subscriptions.delete(notify); };
};

const standalone = (room: Room, event: MatrixEvent, id: string) =>
  !isKnownRedactedEventId(room, id) && isZeroReplyStandaloneThreadRootEvent(event) &&
  !event.getUnsigned()['m.relations']?.['m.thread'];

export const getRoomStandaloneRoots = (room: Room): readonly MatrixEvent[] => {
  const catalog = currentCatalog(room);
  if (!catalog) return emptyRoots;
  return catalog.snapshot ??= [...catalog.roots]
    .map(([id, root]) => [id, room.findEventById(id) ?? root] as const)
    .filter(([id, event]) => standalone(room, event, id))
    .map(([, event]) => event)
    .sort((a, b) => b.getTs() - a.getTs());
};
export const findRoomStandaloneRootEvent = (room: Room, eventId: string) => {
  const found = currentCatalog(room)?.roots.get(eventId);
  return found && standalone(room, found, eventId) ? found : undefined;
};
export const roomStandaloneRootsIsSettled = (room: Room) => currentCatalog(room)?.settled === true;
export const roomStandaloneRootsHasMore = (room: Room) => {
  const catalog = currentCatalog(room);
  return !!catalog?.settled && !catalog.exhausted;
};

/** Keep detached copies in step with SDK edits, redactions, and first replies. */
export const reconcileRoomStandaloneRootEvent = (room: Room, event: MatrixEvent) => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size) return false;
  const id = event.getId();
  const target = event.getAssociatedId();
  const direct = catalog.roots.get(target ?? id ?? '');
  const root = direct ?? (event.isRedaction() && target
    ? [...catalog.roots.values()].find((candidate) => candidate.replacingEvent()?.getId() === target)
    : undefined);
  if (!root) return false;
  const relation = event.getRelation()?.rel_type;
  if (event.isRedaction() || relation === RelationType.Replace) {
    const edit = root.replacingEvent();
    hydrateCachedEvents({ room, events: [root, ...(edit ? [edit] : []), event] });
  }
  publish(room, catalog, true);
  return true;
};

/* eslint-disable no-await-in-loop -- Keep mapping, decryption, and page requests paced. */
const addEvents = async (options: Options, catalog: RoomStandaloneRootCatalog, events: IEvent[]) => {
  const { room, mx } = options;
  const mapper = createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false }));
  let i = 0;
  while (i < events.length && catalog.isCurrent()) {
    const deadline = performance.now() + 8;
    const batch: MatrixEvent[] = [];
    do {
      const raw = events[i++]!;
      if (!catalog.roots.has(raw.event_id) && !isKnownRedactedEventId(room, raw.event_id)) {
        batch.push(mapper(raw.room_id ? raw : { ...raw, room_id: room.roomId }));
      }
    } while (i < events.length && performance.now() < deadline);
    await Promise.all(batch.map(async (event) => {
      await decryptWithoutCacheWriteThrough(mx, event);
      const edit = event.replacingEvent();
      if (edit) await decryptWithoutCacheWriteThrough(mx, edit);
    }));
    if (!catalog.isCurrent()) return;
    hydrateCachedEvents({ room, events: batch });
    batch.forEach((event) => {
      const id = event.getId();
      if (id && standalone(room, event, id)) catalog.roots.set(id, event);
    });
    if (batch.length) publish(room, catalog, true);
    if (i < events.length) await abortableDelay(0, options.signal);
  }
};

const downloading = ({ offline, room }: Options) => offline?.getSnapshot(room.roomId).status === 'saving';

export const hydrateCachedStandaloneRootsForRoom = (options: Options, refresh = false, more = false): Promise<void> => {
  const { room, sessionId } = options;
  const catalog = catalogFor(options);
  if (refresh) catalog.dirty = true;
  if (catalog.cacheWork) return catalog.cacheWork;
  if (catalog.cache && !catalog.dirty && !more) return Promise.resolve();
  const before = more ? catalog.cache?.nextBefore : undefined;
  const read = async () => {
    do {
      catalog.dirty = false;
      const { events, ...cache } = await loadCachedStandaloneRootsForRoom({
        sessionId, roomId: room.roomId, before, maxRoots: before ? PAGE_SIZE : MAX_STANDALONE_ROOTS,
      }).catch(() => ({ events: [], hasGap: false, offlineExhausted: false,
        reachedRoomStart: false, oldestBeforeToken: undefined, truncated: false,
        nextBefore: undefined, overlapEventIds: undefined }));
      if (!catalog.isCurrent()) return;
      await addEvents(options, catalog, events);
      catalog.cache = cache;
      if (!cache.truncated && (cache.reachedRoomStart || (cache.offlineExhausted && !cache.hasGap))) {
        catalog.exhausted = true;
        catalog.settled = true;
      }
    } while (catalog.dirty && catalog.isCurrent() && !options.signal.aborted);
  };
  catalog.cacheWork = read().finally(() => {
    catalog.cacheWork = undefined;
    publish(room, catalog);
  });
  return catalog.cacheWork;
};

const scan = async (options: Options, catalog: RoomStandaloneRootCatalog, more: boolean) => {
  const { room, mx, signal } = options;
  await hydrateCachedStandaloneRootsForRoom(options, false, more && !!catalog.cache?.truncated);
  const cache = catalog.cache;
  if (!catalog.isCurrent() || signal.aborted || catalog.exhausted || downloading(options)) return;
  if (cache?.truncated) {
    catalog.settled = true;
    return;
  }
  if (catalog.remoteNextToken === undefined) {
    const live = room.getLiveTimeline();
    catalog.remoteNextToken = !cache?.hasGap && typeof cache?.oldestBeforeToken === 'string'
      ? cache.oldestBeforeToken
      : getFirstLinkedTimeline(live, Direction.Backward).getPaginationToken(Direction.Backward) ?? null;
    catalog.bridging = cache?.hasGap;
  }
  const overlap = new Set(cache?.overlapEventIds);
  const filter = Filter.fromJson(mx.getUserId() ?? '', '', {
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  const visited = new Set<string | null>();
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    if (page > 0) {
      await waitForScheduledWork(signal, afterNextPaint);
      await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
    }
    if (signal.aborted || !catalog.isCurrent() || catalog.exhausted || downloading(options)) return;
    const from = catalog.remoteNextToken;
    visited.add(from);
    // The filtered cursor skips state and must never be persisted or attached to a room timeline.
    const response = await mx.createMessagesRequest(room.roomId, from, PAGE_SIZE, Direction.Backward, filter);
    if (!catalog.isCurrent()) return;
    const chunk = response.chunk ?? [];
    await addEvents(options, catalog, chunk.filter((raw) =>
      isRawStandaloneRootCandidate(raw, room.roomId) && !room.getThread(raw.event_id)
    ));
    let next = response.end;
    if (catalog.bridging && chunk.some((raw) => overlap.has(raw.event_id))) {
      catalog.bridging = false;
      if (cache?.oldestBeforeToken !== undefined) next = cache.oldestBeforeToken ?? undefined;
    }
    catalog.remoteNextToken = next ?? null;
    if (!next || visited.has(next)) {
      catalog.exhausted = !next;
      break;
    }
    if (!more && catalog.roots.size >= MAX_STANDALONE_ROOTS) break;
  }
  catalog.settled = true;
};
/* eslint-enable no-await-in-loop */

const load = (options: Options, more: boolean) => {
  const catalog = catalogFor(options);
  if (catalog.remoteWork) return catalog.remoteWork;
  if (catalog.exhausted || (catalog.settled && !more)) return Promise.resolve();
  catalog.settled = false;
  catalog.remoteWork = scan(options, catalog, more).catch(() => {
    // A transient request failure is not proof of exhaustion. The reader can retry at the end.
    catalog.settled = true;
  }).finally(() => {
    catalog.remoteWork = undefined;
    publish(options.room, catalog);
  });
  publish(options.room, catalog);
  return catalog.remoteWork;
};

export const loadRoomStandaloneRoots = (options: Options) => load(options, false);
export const loadMoreRoomStandaloneRoots = (options: Options) => load(options, true);
