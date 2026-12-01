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
} from '../cache/eventRepository';
import { getSerializedReplacementEvent, isSameSenderEditEvent } from '../../matrix/editEvent';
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
  captureLease?: () => (() => boolean) | undefined;
  offline?: Pick<OfflineRoomController, 'getSnapshot' | 'isHistoryDownloadActive'> | undefined;
  recoveryVersion?: () => number;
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
  recoveredIds?: Set<string> | undefined;
  recoveryVersion?: number | undefined;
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
  const isCurrent = captureLease?.() ?? captureRoomCacheLease(sessionId, room.roomId);
  const catalog: RoomStandaloneRootCatalog = {
    sessionId,
    isCurrent: () => isCurrent() && catalogs.get(room) === catalog,
    roots: new Map(),
    dirty: false,
    settled: false,
    exhausted: false,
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
  if (defer) {
    catalog.snapshot = undefined;
    catalog.timer ??= setTimeout(flush, 150);
  } else flush();
};

export const subscribeRoomStandaloneRoots = (room: Room, notify: () => void) => {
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
    .filter(([, root]) => !root.isRedacted())
    .map(([id, root]) => [id, room.findEventById(id) ?? root] as const)
    .filter(([id, event]) => standalone(room, event, id))
    .map(([, event]) => event)
    .sort((a, b) => b.getTs() - a.getTs()));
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

export const reconcileStandaloneThreadPromotion = (room: Room, id: string | undefined) => {
  const catalog = currentCatalog(room);
  if (id && catalog?.roots.has(id)) publish(room, catalog, true);
};

/** Keep detached copies in step with SDK edits, redactions, and first replies. */
export const reconcileRoomStandaloneRootEvent = (room: Room, event: MatrixEvent) => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size || (event.getRoomId() && event.getRoomId() !== room.roomId))
    return false;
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
  publish(room, catalog, true);
  return true;
};

/* eslint-disable no-await-in-loop -- Keep mapping, decryption, and page requests paced. */
const addEvents = async (
  options: Options,
  catalog: RoomStandaloneRootCatalog,
  events: (Partial<IEvent> & Pick<IEvent, 'event_id'>)[],
  updateKnown = false
) => {
  const { room, mx } = options;
  const mapEvent = mx.getEventMapper({ decrypt: false });
  const mapper = createPreferLiveEventMapper(room, mapEvent);
  let i = 0;
  while (i < events.length && catalog.isCurrent()) {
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
    if (!catalog.isCurrent()) return;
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
    if (batch.length) publish(room, catalog, true);
    if (i < events.length) await abortableDelay(0, options.signal);
  }
};

const downloading = ({ offline, room }: Options) =>
  offline?.isHistoryDownloadActive?.(room.roomId) ??
  offline?.getSnapshot(room.roomId).status === 'saving';

export const hydrateCachedStandaloneRootsForRoom = (
  options: Options,
  recovery: boolean | readonly MatrixEvent[] = false,
  more = false
): Promise<void> => {
  const { room, sessionId } = options;
  const catalog = catalogFor(options);
  if (
    recovery === true ||
    (recovery === false && catalog.recoveryVersion !== options.recoveryVersion?.())
  ) {
    catalog.dirty = true;
  } else if (typeof recovery !== 'boolean') {
    const recoveredIds = (catalog.recoveredIds ??= new Set());
    recovery.forEach((event) => {
      reconcileRoomStandaloneRootEvent(room, event);
      const id = event.getId();
      if (id && isRawStandaloneRootCandidate(event.event, room.roomId)) recoveredIds.add(id);
    });
  }
  if (catalog.cacheWork) return catalog.cacheWork;
  if (catalog.cache && !catalog.dirty && !catalog.recoveredIds && !more) return Promise.resolve();
  const read = async () => {
    do {
      const before = more ? catalog.cache?.nextBefore : undefined;
      const recoveredIds = catalog.recoveredIds;
      const eventIds =
        catalog.cache &&
        !catalog.dirty &&
        !before &&
        recoveredIds &&
        catalog.roots.size + recoveredIds.size <= MAX_STANDALONE_ROOTS
          ? [...recoveredIds]
          : undefined;
      const version = options.recoveryVersion?.();
      catalog.dirty = false;
      catalog.recoveredIds = undefined;
      const result = await loadCachedStandaloneRootsForRoom({
        sessionId,
        roomId: room.roomId,
        before,
        eventIds,
        maxRoots: before ? PAGE_SIZE : MAX_STANDALONE_ROOTS,
      }).catch(() => undefined);
      if (!catalog.isCurrent() || !result) return;
      const { events, ...cache } = result;
      await addEvents(options, catalog, events, !!eventIds);
      if (cache.hasGap && !catalog.cache?.hasGap) {
        catalog.exhausted = false;
        catalog.settled = false;
        delete catalog.remoteNextToken;
      }
      const nextBefore = eventIds ? catalog.cache?.nextBefore : cache.nextBefore;
      catalog.cache = { ...cache, nextBefore, truncated: !!nextBefore };
      catalog.recoveryVersion = version;
      if (!nextBefore && (cache.reachedRoomStart || (cache.offlineExhausted && !cache.hasGap))) {
        catalog.exhausted = true;
        catalog.settled = true;
      }
      more = false;
    } while (
      (catalog.dirty || catalog.recoveredIds) &&
      catalog.isCurrent() &&
      !options.signal.aborted
    );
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
  if (!catalog.isCurrent() || signal.aborted || catalog.exhausted) return;
  if (cache?.truncated) {
    catalog.settled = true;
    return;
  }
  if (downloading(options)) return;
  if (catalog.remoteNextToken === undefined) {
    const live = room.getLiveTimeline();
    catalog.remoteNextToken =
      !cache?.hasGap && typeof cache?.oldestBeforeToken === 'string'
        ? cache.oldestBeforeToken
        : (getFirstLinkedTimeline(live, Direction.Backward).getPaginationToken(
            Direction.Backward
          ) ?? null);
    catalog.bridging = cache?.hasGap;
  }
  // Only the pre-gap boundary proves we are back on the older cached segment.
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
    const response = await mx.createMessagesRequest(
      room.roomId,
      from,
      PAGE_SIZE,
      Direction.Backward,
      filter
    );
    if (!catalog.isCurrent()) return;
    const chunk: Partial<IEvent>[] = response.chunk ?? [];
    await addEvents(
      options,
      catalog,
      chunk
        .filter((raw) => isRawStandaloneRootCandidate(raw, room.roomId))
        .filter((raw) => !room.getThread(raw.event_id))
    );
    let next = response.end;
    if (catalog.bridging && chunk.some((raw) => raw.event_id && overlap.has(raw.event_id))) {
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
  if (!more && catalog.settled) return hydrateCachedStandaloneRootsForRoom(options);
  if (catalog.exhausted) return Promise.resolve();
  const wasSettled = catalog.settled;
  catalog.settled = false;
  catalog.remoteWork = scan(options, catalog, more)
    .catch(() => {
      // A transient request failure is not proof of exhaustion. The reader can retry at the end.
      catalog.settled = true;
    })
    .finally(() => {
      catalog.remoteWork = undefined;
      publish(options.room, catalog);
    });
  if (wasSettled) publish(options.room, catalog);
  return catalog.remoteWork;
};

export const loadRoomStandaloneRoots = (options: Options) => load(options, false);
export const loadMoreRoomStandaloneRoots = (options: Options) => load(options, true);
