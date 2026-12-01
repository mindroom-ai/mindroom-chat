import {
  Direction,
  Filter,
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { afterNextPaint } from '../../lib/nextPaint';
import { abortableDelay, waitForScheduledWork } from '../../lib/waitForScheduledWork';
import { isKnownRedactedEventId, mergeSameIdEventRevision } from '../../matrix/eventRevision';
import {
  isBackgroundInteractionBusy,
  waitForInteractionIdle,
} from '../../navigation/interactionIdle';
import { hydrateCachedEvents } from '../cache/eventCacheEditUtils';
import {
  captureRoomCacheLease,
  createPreferLiveEventMapper,
  decryptWithoutCacheWriteThrough,
  isRawStandaloneRootCandidate,
  loadCachedStandaloneRootsForRoom,
  MAX_STANDALONE_ROOTS,
} from '../cache/eventRepository';
import { getSerializedReplacementEvent, isSameSenderEditEvent } from '../../matrix/editEvent';
import type { OfflineRoomController } from '../engine/roomOfflineState';
import { getFirstLinkedTimeline } from '../timeline/linkedTimelines';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';

const PAGE_SIZE = 200;
const MAX_REMOTE_PAGES = 50; // At most 10,000 wire events, even with sparse pages.
type CacheRead = Omit<
  NonNullable<Awaited<ReturnType<typeof loadCachedStandaloneRootsForRoom>>>,
  'events'
>;
type CatalogStatus = 'loading' | 'partial' | 'complete';
type CatalogListener = (invalidated?: true) => void;
type Options = {
  room: Room;
  mx: MatrixClient;
  sessionId: string;
  captureLease?: () => (() => boolean) | undefined;
  offline?: Pick<OfflineRoomController, 'isHistoryDownloadActive'> | undefined;
  signal: AbortSignal;
};

type RoomStandaloneRootCatalog = {
  sessionId: string;
  isCurrent: () => boolean;
  roots: Map<string, MatrixEvent>;
  snapshot?: MatrixEvent[] | undefined;
  cache?: CacheRead;
  cacheWork?: Promise<void> | undefined;
  // null requests a full cache read; a set limits it to newly committed IDs.
  pendingRecovery?: ReadonlySet<string> | null;
  remoteWork?: Promise<void> | undefined;
  remoteNextToken?: string;
  status: CatalogStatus;
  timer?: ReturnType<typeof setTimeout> | undefined;
};

const catalogs = new WeakMap<Room, RoomStandaloneRootCatalog>();
const listeners = new WeakMap<Room, Set<CatalogListener>>();
const emptyRoots: readonly MatrixEvent[] = [];
const currentCatalog = (room: Room) => {
  const catalog = catalogs.get(room);
  return catalog?.isCurrent() ? catalog : undefined;
};
const catalogFor = ({ room, sessionId, captureLease }: Options) => {
  const existing = currentCatalog(room);
  if (existing?.sessionId === sessionId) return existing;
  const isCurrent = captureLease?.() ?? captureRoomCacheLease(sessionId, room.roomId);
  const catalog: RoomStandaloneRootCatalog = {
    sessionId,
    isCurrent: () => isCurrent() && catalogs.get(room) === catalog,
    roots: new Map(),
    status: 'loading',
  };
  catalogs.set(room, catalog);
  return catalog;
};

const publish = (
  room: Room,
  catalog: RoomStandaloneRootCatalog,
  change?: 'roots' | 'invalidated'
) => {
  if (!catalog.isCurrent()) return;
  const flush = () => {
    clearTimeout(catalog.timer);
    catalog.timer = undefined;
    if (catalog.isCurrent())
      listeners.get(room)?.forEach((notify) => notify(change === 'invalidated' ? true : undefined));
  };
  if (change === 'roots') {
    catalog.snapshot = undefined;
    catalog.timer ??= setTimeout(flush, 150);
  } else flush();
};

export const subscribeRoomStandaloneRoots = (room: Room, notify: CatalogListener) => {
  const subscriptions = listeners.get(room) ?? new Set();
  listeners.set(room, subscriptions);
  subscriptions.add(notify);
  return () => {
    subscriptions.delete(notify);
  };
};

const standalone = (room: Room, event: MatrixEvent, id: string) => {
  const thread = room.getThread(id);
  return (
    !isKnownRedactedEventId(room, id) &&
    isZeroReplyStandaloneThreadRootEvent(event) &&
    !thread?.length &&
    !thread?.replyToEvent &&
    !event.getUnsigned()['m.relations']?.['m.thread']
  );
};

export const getRoomStandaloneRoots = (room: Room): readonly MatrixEvent[] => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size) return emptyRoots;
  return (catalog.snapshot ??= [...catalog.roots]
    .map(([id, root]) => [id, room.findEventById(id) ?? root] as const)
    .filter(([id, event]) => standalone(room, event, id))
    .map(([, event]) => event)
    .sort((a, b) => b.getTs() - a.getTs()));
};
export const findRoomStandaloneRootEvent = (room: Room, eventId: string) => {
  const found = currentCatalog(room)?.roots.get(eventId);
  return found && standalone(room, found, eventId) ? found : undefined;
};
export const getRoomStandaloneRootsStatus = (room: Room): CatalogStatus =>
  currentCatalog(room)?.status ?? 'loading';

/** Keep detached copies in step with SDK edits, redactions, and thread promotions. */
export const reconcileRoomStandaloneRootEvent = (room: Room, event: MatrixEvent | string) => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size) return false;
  if (typeof event === 'string') {
    if (!catalog.roots.has(event)) return false;
    publish(room, catalog, 'roots');
    return true;
  }
  if (event.getRoomId() && event.getRoomId() !== room.roomId) return false;
  const id = event.getId();
  const target = event.getAssociatedId();
  const direct = catalog.roots.get(target ?? id ?? '');
  const root =
    direct ??
    (event.isRedaction() && target
      ? [...catalog.roots.values()].find(
          (candidate) => candidate.replacingEvent()?.getId() === target
        )
      : undefined);
  if (!root && (!id || !catalog.roots.has(id))) return false;
  const relation = event.getRelation()?.rel_type;
  if (root && (event.isRedaction() || relation === RelationType.Replace)) {
    const edit = root.replacingEvent();
    hydrateCachedEvents({ room, events: [root, ...(edit ? [edit] : []), event] });
  }
  publish(room, catalog, 'roots');
  return true;
};

/** Cache progress changed independently of the filtered scan. Read its committed cursor again. */
export const notifyStandaloneRootRecovery = (room: Room, events?: readonly MatrixEvent[]) => {
  const catalog = currentCatalog(room);
  if (!catalog) return;
  if (!events) catalog.pendingRecovery = null;
  else {
    const ids = new Set(catalog.pendingRecovery);
    for (const event of events) {
      reconcileRoomStandaloneRootEvent(room, event);
      if (isRawStandaloneRootCandidate(event.event, room.roomId)) ids.add(event.event.event_id);
    }
    if (catalog.pendingRecovery !== null) catalog.pendingRecovery = ids;
  }
  delete catalog.remoteNextToken;
  publish(room, catalog, 'invalidated');
};

export const reopenStandaloneRootScan = (room: Room) => {
  const catalog = currentCatalog(room);
  if (!catalog) return;
  catalog.status = 'loading';
  notifyStandaloneRootRecovery(room, []);
};

/* eslint-disable no-await-in-loop -- Keep mapping, decryption, and page requests paced. */
const addEvents = async (
  options: Options,
  catalog: RoomStandaloneRootCatalog,
  events: (Partial<IEvent> & Pick<IEvent, 'event_id'>)[],
  updateKnown = false
) => {
  const { room, mx, signal } = options;
  const mapEvent = mx.getEventMapper({ decrypt: false });
  const mapper = createPreferLiveEventMapper(room, mapEvent);
  let i = 0;
  while (i < events.length && !signal.aborted && catalog.isCurrent()) {
    const deadline = performance.now() + 8;
    const batch: MatrixEvent[] = [];
    do {
      const raw = events[i++]!;
      const held = catalog.roots.get(raw.event_id);
      if ((!held || updateKnown) && !isKnownRedactedEventId(room, raw.event_id)) {
        const rawEvent = raw.room_id ? raw : { ...raw, room_id: room.roomId };
        batch.push(
          held && !room.findEventById(raw.event_id)
            ? mergeSameIdEventRevision({ room, mapEvent, liveEvent: held, rawEvent })
            : mapper(rawEvent)
        );
      }
    } while (i < events.length && performance.now() < deadline);
    await Promise.all(
      batch.map(async (event) => {
        await decryptWithoutCacheWriteThrough(mx, event);
        const edit = event.replacingEvent() ?? getSerializedReplacementEvent(event);
        if (edit) {
          edit.event.room_id ??= room.roomId;
          await decryptWithoutCacheWriteThrough(mx, edit);
          if (
            edit.getClearContent() &&
            !edit.isDecryptionFailure() &&
            isSameSenderEditEvent(event, edit)
          )
            event.makeReplaced(edit);
        }
      })
    );
    if (signal.aborted || !catalog.isCurrent()) return;
    hydrateCachedEvents({ room, events: batch });
    batch.forEach((event) => {
      const id = event.getId();
      if (id && standalone(room, event, id)) {
        catalog.roots.set(id, event);
        const edit = room
          .getUnfilteredTimelineSet()
          .relations?.getChildEventsForEvent(id, RelationType.Replace, event.getType())
          ?.getRelations();
        edit?.forEach((replacement) => reconcileRoomStandaloneRootEvent(room, replacement));
      }
    });
    if (batch.length) publish(room, catalog, 'roots');
    if (i < events.length) await abortableDelay(0, options.signal);
  }
};

export const hydrateCachedStandaloneRootsForRoom = (
  options: Options,
  more = false
): Promise<void> => {
  const { room, sessionId, signal } = options;
  const catalog = catalogFor(options);
  if (catalog.cacheWork) return catalog.cacheWork;
  if (catalog.cache && catalog.pendingRecovery === undefined && !more) return Promise.resolve();
  const read = async () => {
    do {
      const recovery = catalog.pendingRecovery;
      const before = more && recovery === undefined ? catalog.cache?.nextBefore : undefined;
      const eventIds =
        catalog.cache && recovery && catalog.roots.size + recovery.size <= MAX_STANDALONE_ROOTS
          ? [...recovery]
          : undefined;
      const result = await loadCachedStandaloneRootsForRoom({
        sessionId,
        roomId: room.roomId,
        before,
        eventIds,
        signal,
        maxRoots: before ? PAGE_SIZE : MAX_STANDALONE_ROOTS,
      }).catch(() => undefined);
      if (!catalog.isCurrent() || signal.aborted || !result) return;
      const { events, ...cache } = result;
      await addEvents(options, catalog, events, !!eventIds);
      if (!catalog.isCurrent() || signal.aborted) return;
      const nextBefore = eventIds ? catalog.cache?.nextBefore : cache.nextBefore;
      catalog.cache = { ...cache, nextBefore };
      if (catalog.pendingRecovery !== recovery) continue;
      delete catalog.pendingRecovery;
      if (!nextBefore && !cache.hasGap && cache.offline?.exhausted) catalog.status = 'complete';
      if (recovery === undefined || !nextBefore) return;
    } while (more || catalog.pendingRecovery !== undefined);
  };
  catalog.cacheWork = read().finally(() => {
    catalog.cacheWork = undefined;
    publish(room, catalog);
  });
  return catalog.cacheWork;
};

const scan = async (options: Options, catalog: RoomStandaloneRootCatalog, more: boolean) => {
  const { room, mx, offline, signal } = options;
  const current = () => !signal.aborted && catalog.isCurrent();
  const downloading = () => offline?.isHistoryDownloadActive(room.roomId);
  await hydrateCachedStandaloneRootsForRoom(options, more && !!catalog.cache?.nextBefore);
  const cache = catalog.cache;
  if (!current() || catalog.status === 'complete' || downloading()) return;
  if (cache?.nextBefore && (!cache.hasGap || more)) {
    catalog.status = 'partial';
    return;
  }
  if (catalog.remoteNextToken === undefined) {
    const first = getFirstLinkedTimeline(room.getLiveTimeline(), Direction.Backward);
    const from = !cache?.hasGap
      ? (cache?.offline?.nextToken ?? first.getPaginationToken(Direction.Backward))
      : first.getPaginationToken(Direction.Backward);
    if (from === null) {
      // The SDK also gives an empty pre-sync timeline a null token. Wait for its live edge.
      if (!cache?.hasGap && first.getEvents().length > 0) catalog.status = 'complete';
      return;
    }
    catalog.remoteNextToken = from;
  }
  const filter = Filter.fromJson(mx.getUserId() ?? '', '', {
    room: { timeline: { types: ['m.room.message', 'm.room.encrypted'] } },
  });
  const visited = new Set<string>();
  for (let page = 0; page < (more ? 1 : MAX_REMOTE_PAGES); page += 1) {
    if (page > 0) {
      await waitForScheduledWork(signal, afterNextPaint);
      await waitForInteractionIdle(signal, isBackgroundInteractionBusy);
    }
    const from: string | undefined = catalog.remoteNextToken;
    if (!current() || from === undefined || downloading()) return;
    visited.add(from);
    // The filtered cursor skips state. Never persist it or attach it to a room timeline.
    const response = await mx.createMessagesRequest(
      room.roomId,
      from,
      PAGE_SIZE,
      Direction.Backward,
      filter
    );
    if (!current() || catalog.remoteNextToken !== from) return;
    const chunk: Partial<IEvent>[] = response.chunk ?? [];
    await addEvents(
      options,
      catalog,
      chunk.filter((raw) => isRawStandaloneRootCandidate(raw, room.roomId))
    );
    if (!current() || catalog.remoteNextToken !== from) return;
    const next = response.end;
    if (!next) {
      delete catalog.remoteNextToken;
      catalog.status = 'complete';
      return;
    }
    catalog.remoteNextToken = next;
    if (visited.has(next) || (!more && catalog.roots.size >= MAX_STANDALONE_ROOTS)) break;
  }
  catalog.status = 'partial';
};
/* eslint-enable no-await-in-loop */

const load = (options: Options, more: boolean) => {
  const catalog = catalogFor(options);
  if (catalog.remoteWork) return catalog.remoteWork;
  if ((!more && catalog.status !== 'loading') || catalog.status === 'complete') {
    return hydrateCachedStandaloneRootsForRoom(options);
  }
  catalog.remoteWork = scan(options, catalog, more)
    .catch(() => {
      // A transient request failure is not proof of exhaustion. The reader can retry at the end.
      if (!options.signal.aborted && catalog.remoteNextToken !== undefined)
        catalog.status = 'partial';
    })
    .finally(() => {
      catalog.remoteWork = undefined;
      publish(options.room, catalog);
    });
  return catalog.remoteWork;
};

export const loadRoomStandaloneRoots = (options: Options) => load(options, false);
export const loadMoreRoomStandaloneRoots = (options: Options) => load(options, true);
