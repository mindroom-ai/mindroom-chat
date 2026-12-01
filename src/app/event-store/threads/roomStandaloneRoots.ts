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
import {
  getSerializedReplacementEvent,
  getSerializedReplacementEventId,
  isSameSenderEditEvent,
} from '../../matrix/editEvent';
import { isKnownRedactedEventId, mergeSameIdEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';
import { hydrateCachedEvents } from '../cache/eventCacheEditUtils';
import {
  captureRoomCacheLease,
  createPreferLiveEventMapper,
  decryptWithoutCacheWriteThrough,
  isRawStandaloneRootCandidate,
  loadCachedStandaloneRootsForRoom,
  MAX_STANDALONE_ROOTS,
} from '../cache/eventRepository';
import type { OfflineRoomController } from '../engine/roomOfflineState';
import { getFirstLinkedTimeline } from '../timeline/linkedTimelines';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';

const PAGE_SIZE = 200;
const MAX_REMOTE_PAGES = 50; // At most 10,000 wire events, even with sparse pages.
type Status = 'loading' | 'partial' | 'complete' | 'error';
type Listener = (wake?: true) => void;
type Options = {
  room: Room;
  mx: MatrixClient;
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
const publish = (room: Room, catalog: Catalog, rootsChanged = false) => {
  if (rootsChanged) {
    delete catalog.snapshot;
    catalog.timer ??= setTimeout(() => publish(room, catalog), 150);
  } else {
    clearTimeout(catalog.timer);
    delete catalog.timer;
    if (catalog.isCurrent()) notify(room);
  }
};

export const subscribeRoomStandaloneRoots = (room: Room, listener: Listener) => {
  const subscriptions = listeners.get(room) ?? new Set<Listener>();
  listeners.set(room, subscriptions);
  subscriptions.add(listener);
  return () => {
    subscriptions.delete(listener);
  };
};
const standalone = (room: Room, event: MatrixEvent, id: string) => {
  const thread = room.getThread(id);
  return (
    !thread?.length &&
    !thread?.replyToEvent &&
    !isKnownRedactedEventId(room, id) &&
    !event.getUnsigned()['m.relations']?.['m.thread'] &&
    isZeroReplyStandaloneThreadRootEvent(event)
  );
};
export const getRoomStandaloneRoots = (room: Room): readonly MatrixEvent[] => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size) return emptyRoots;
  return (catalog.snapshot ??= [...catalog.roots]
    .flatMap(([id, root]) => {
      const event = room.findEventById(id) ?? root;
      return !root.isRedacted() && standalone(room, event, id) ? [event] : [];
    })
    .sort((a, b) => b.getTs() - a.getTs()));
};
export const findRoomStandaloneRootEvent = (room: Room, id: string) => {
  const root = currentCatalog(room)?.roots.get(id);
  return root && standalone(room, root, id) ? root : undefined;
};
export const getRoomStandaloneRootsStatus = (room: Room): Status =>
  currentCatalog(room)?.status ?? 'loading';

const server = (sender: string) => sender.slice(sender.indexOf(':') + 1);
const mayRedact = (room: Room, redaction: MatrixEvent, target: MatrixEvent) => {
  const sender = redaction.getSender();
  const author = target.getSender();
  return (
    !!sender &&
    (room.findEventById(redaction.getId() ?? '') ?? redaction).getAssociatedId() ===
      target.getId() &&
    ((!!author && server(sender) === server(author)) ||
      room.currentState.maySendRedactionForEvent(target, sender))
  );
};

/** Reconcile before filtering history pages for new roots. */
export const reconcileRoomStandaloneRootEvent = (room: Room, event: MatrixEvent | string) => {
  const catalog = currentCatalog(room);
  if (!catalog?.roots.size) return;
  if (typeof event === 'string') {
    if (catalog.roots.has(event)) publish(room, catalog, true);
    return;
  }
  if (event.getRoomId() && event.getRoomId() !== room.roomId) return;
  const id = event.getId();
  const targetId = event.getAssociatedId();
  const redactedId = event.isRedaction() ? targetId : event.isRedacted() ? id : undefined;
  const root =
    catalog.roots.get(id ?? '') ??
    catalog.roots.get(targetId ?? '') ??
    (redactedId &&
      [...catalog.roots.values()].find(
        (candidate) =>
          getAppliedEdit(candidate)?.getId() === redactedId ||
          getSerializedReplacementEventId(candidate) === redactedId
      ));
  if (!root) return;
  const edit = [getAppliedEdit(root), getSerializedReplacementEvent(root)].find(
    (candidate) => candidate && (!redactedId || candidate.getId() === redactedId)
  );
  if (event.isRedaction()) {
    const target = root.getId() === targetId ? root : edit;
    if (!target || !mayRedact(room, event, target)) return;
  }
  if (id && event.isRedacted() && root.getId() === id) catalog.roots.set(id, event);
  else if (redactedId || event.getRelation()?.rel_type === RelationType.Replace)
    hydrateCachedEvents({ room, events: [root, ...(edit ? [edit] : []), event] });
  publish(room, catalog, true);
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
  const { room, mx, sessionId, offline } = options;
  const current = () => !signal.aborted && catalog.isCurrent();
  const downloading = () => offline?.isHistoryDownloadActive(room.roomId);
  const mapEvent = mx.getEventMapper({ decrypt: false });
  const mapper = createPreferLiveEventMapper(room, mapEvent);
  const add = async (events: (Partial<IEvent> & Pick<IEvent, 'event_id'>)[], refresh: boolean) => {
    for (let offset = 0; offset < events.length && current(); offset += PAGE_SIZE) {
      const batch = events.slice(offset, offset + PAGE_SIZE).flatMap((raw) => {
        const held = catalog.roots.get(raw.event_id);
        if ((!refresh && held) || isKnownRedactedEventId(room, raw.event_id)) return [];
        const rawEvent = raw.room_id ? raw : { ...raw, room_id: room.roomId };
        return [
          held && !room.findEventById(raw.event_id)
            ? mergeSameIdEventRevision({ room, mapEvent, liveEvent: held, rawEvent })
            : mapper(rawEvent),
        ];
      });
      await Promise.all(
        batch.map(async (event) => {
          await decryptWithoutCacheWriteThrough(mx, event);
          const edit = getAppliedEdit(event) ?? getSerializedReplacementEvent(event);
          if (!edit) return;
          edit.event.room_id ??= room.roomId;
          await decryptWithoutCacheWriteThrough(mx, edit);
          if (
            edit.getClearContent() &&
            !edit.isDecryptionFailure() &&
            isSameSenderEditEvent(event, edit)
          )
            event.makeReplaced(edit);
        })
      );
      if (!current()) return;
      hydrateCachedEvents({ room, events: batch });
      batch.forEach((event) => {
        const id = event.getId();
        if (!id || !standalone(room, event, id)) return;
        catalog.roots.set(id, event);
        room
          .getUnfilteredTimelineSet()
          .relations?.getChildEventsForEvent(id, RelationType.Replace, event.getType())
          ?.getRelations()
          .forEach((edit) => reconcileRoomStandaloneRootEvent(room, edit));
      });
      if (batch.length) publish(room, catalog, true);
      if (offset + PAGE_SIZE < events.length) await abortableDelay(0, signal);
    }
  };

  const before = more ? catalog.cache?.nextBefore : undefined;
  if (!catalog.cache || before) {
    const result = await loadCachedStandaloneRootsForRoom({
      sessionId,
      roomId: room.roomId,
      before,
      signal,
      maxRoots: before ? PAGE_SIZE : Math.max(MAX_STANDALONE_ROOTS, catalog.cachedIds.size),
    });
    if (!current() || !result) return;
    const { events, ...cache } = result;
    await add(events, true);
    if (!current()) return;
    const ids = new Set(events.map((event) => event.event_id));
    if (before) ids.forEach((id) => catalog.cachedIds.add(id));
    else {
      catalog.cachedIds.forEach((id) => {
        if (!ids.has(id)) catalog.roots.delete(id);
      });
      catalog.cachedIds = ids;
      delete catalog.snapshot;
    }
    catalog.cache = cache;
    if (!cache.nextBefore && !cache.hasGap && cache.offline?.exhausted) catalog.status = 'complete';
  }
  const cache = catalog.cache;
  if (catalog.status === 'complete' || downloading() || (!more && catalog.status === 'partial'))
    return;
  if (cache.nextBefore && (!cache.hasGap || more)) {
    catalog.status = 'partial';
    return;
  }
  const first = getFirstLinkedTimeline(room.getLiveTimeline(), Direction.Backward);
  const from =
    catalog.nextToken ??
    (!cache.hasGap ? cache.offline?.nextToken : undefined) ??
    first.getPaginationToken(Direction.Backward);
  if (from === null) {
    // An empty pre-sync timeline has a null token too. Wait for its live edge.
    if (!cache.hasGap && first.getEvents().length > 0) catalog.status = 'complete';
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
      await waitForInteractionIdle(signal);
    }
    if (!current() || downloading()) return;
    const token = catalog.nextToken;
    visited.add(token);
    // Filtered cursors skip state and must never be persisted or added to a timeline.
    const response = await mx.createMessagesRequest(
      room.roomId,
      token,
      PAGE_SIZE,
      Direction.Backward,
      filter
    );
    if (!current()) return;
    const chunk: Partial<IEvent>[] = response.chunk ?? [];
    await add(
      chunk.filter((raw) => isRawStandaloneRootCandidate(raw, room.roomId)),
      false
    );
    if (!current()) return;
    if (!response.end) {
      delete catalog.nextToken;
      catalog.status = 'complete';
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
      if (!abort.signal.aborted) publish(room, catalog);
    });
  catalog.work = { owner, abort, promise };
  return promise;
};
