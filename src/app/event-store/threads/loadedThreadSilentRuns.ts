import {
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type EventTimeline,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { LIVE_TIMELINE_CHAIN_CHANGED } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { isRecord } from '../../lib/isRecord';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
  silentRunTargets,
  silentRunWireReference,
} from '../../matrix/protocol/silentScheduleRun';
import { getLinkedTimelines } from '../timeline/linkedTimelines';
import { compareThreadRenderOrder } from './threadRenderUtils';

/** Already-loaded silent checks and whether the active thread loaders cover reference history. */
export type LoadedThreadSilentRuns = {
  readonly events: readonly MatrixEvent[];
  readonly complete: boolean;
};

const EMPTY_SNAPSHOT: LoadedThreadSilentRuns = Object.freeze({
  events: Object.freeze([]),
  complete: false,
});
const noop = () => undefined;
const usableId = (id: unknown): id is string =>
  typeof id === 'string' && !!id.trim() && !id.startsWith('~');

export const isUnreadableSilentRunCandidate = (event: MatrixEvent): boolean =>
  event.isEncrypted() && (!event.getClearContent() || isUnreadableYet(event));

const resolveSilentRunThreadTarget = (room: Room, event: MatrixEvent, unreadable = false) => {
  if (
    event.getRoomId() !== room.roomId ||
    event.getStateKey() !== undefined ||
    event.status ||
    !usableId(event.getId())
  )
    return undefined;
  if (unreadable) {
    const root = silentRunWireReference(event);
    return usableId(root) && !event.isRedacted() && event.getSender() ? root : undefined;
  }
  if (!readSilentRun(event)) return undefined;
  const targets = silentRunTargets(event);
  const root = targets[0];
  if (!usableId(root) || !targets.every((target) => target === root)) return undefined;
  // getRelation() ignores malformed wire relations, which may be absent from decrypted content.
  const wire: unknown = event.getWireContent()['m.relates_to'];
  if (isRecord(wire) && wire.rel_type === RelationType.Reference && wire.event_id !== root)
    return undefined;
  return root;
};

type IndexedRun = { root: string; event: MatrixEvent; unreadable: boolean };
const indexRun = (room: Room, event: MatrixEvent): IndexedRun | undefined => {
  const unreadable = isUnreadableSilentRunCandidate(event);
  const root = resolveSilentRunThreadTarget(room, event, unreadable);
  return root ? { root, event, unreadable } : undefined;
};
const newIndex = () => ({
  byId: new Map<string, IndexedRun>(),
  byRoot: new Map<string, Map<string, IndexedRun>>(),
});
type LiveIndex = ReturnType<typeof newIndex>;

const setIndexedRun = ({ byId, byRoot }: LiveIndex, id: string, next?: IndexedRun) => {
  const old = byId.get(id);
  if (old) {
    const events = byRoot.get(old.root)!;
    events.delete(id);
    if (!events.size) byRoot.delete(old.root);
    byId.delete(id);
  }
  if (next) {
    const events = byRoot.get(next.root) ?? new Map<string, IndexedRun>();
    events.set(id, next);
    byRoot.set(next.root, events);
    byId.set(id, next);
  }
};

const scanLive = (room: Room, lists: MatrixEvent[][]) => {
  const index = newIndex();
  for (const events of lists)
    for (const event of events) {
      const run = indexRun(room, event);
      if (run) setIndexedRun(index, event.getId()!, run);
    }
  return index;
};

const sameItems = <T>(a: readonly T[], b: readonly T[] | undefined) =>
  a.length === b?.length && a.every((item, i) => item === b[i]);

const rooms = new WeakMap<Room, RoomSilentRunsProjection>();
type ClientDecryptedMux = (projection: RoomSilentRunsProjection) => () => void;
const clients = new WeakMap<MatrixClient, ClientDecryptedMux>();
const bindDecrypted = (projection: RoomSilentRunsProjection) => {
  const client = projection.room.client;
  let bind = clients.get(client);
  if (!bind) {
    const byRoom = new Map<string, Set<RoomSilentRunsProjection>>();
    const decrypted = (event: MatrixEvent) => {
      const id = event.getRoomId();
      if (id && !isClientClosed(client)) byRoom.get(id)?.forEach((room) => room.onDecrypted(event));
    };
    client.on(MatrixEventEvent.Decrypted, decrypted);
    const unbindClose = onClientClose(client, () =>
      byRoom.forEach((group) => group.forEach((room) => room.close()))
    );
    bind = (room) => {
      const id = room.room.roomId;
      const group = byRoom.get(id) ?? new Set<RoomSilentRunsProjection>();
      byRoom.set(id, group.add(room));
      return () => {
        group.delete(room);
        if (!group.size) byRoom.delete(id);
        if (byRoom.size) return;
        client.off(MatrixEventEvent.Decrypted, decrypted);
        unbindClose();
        clients.delete(client);
      };
    };
    clients.set(client, bind);
  }
  return bind(projection);
};

type Watch = { snapshot: LoadedThreadSilentRuns; listeners: Set<() => void> };
type Loader = { snapshot: LoadedThreadSilentRuns };
const notify = (watch: Watch, snapshot: LoadedThreadSilentRuns) => {
  if (watch.snapshot === snapshot) return;
  watch.snapshot = snapshot;
  for (const listener of [...watch.listeners]) {
    if (!watch.listeners.has(listener)) continue;
    try {
      listener();
    } catch (error) {
      console.warn('[loadedThreadSilentRuns] listener failed:', error);
    }
  }
};

class RoomSilentRunsProjection {
  private live: LiveIndex | undefined;
  private links: EventTimeline[] = [];
  private transient: { key: unknown[]; index: LiveIndex } | undefined;
  private unbindDecrypted: (() => void) | undefined;
  private readonly watches = new Map<string, Watch>();
  private readonly loaders = new Map<string, Set<Loader>>();
  // Preserve identity for readers holding a snapshot without retaining detached or old live events.
  private readonly snapshots = new Map<string, WeakRef<LoadedThreadSilentRuns>>();

  constructor(readonly room: Room) {}

  private readLive() {
    if (this.live) return this.live;
    const lists = getLinkedTimelines(this.room.getLiveTimeline()).map((timeline) =>
      timeline.getEvents()
    );
    const key = lists.flatMap((events) => [events, events.length, events[0], events.at(-1)]);
    if (this.transient && sameItems(key, this.transient.key)) return this.transient.index;
    if (!this.transient)
      queueMicrotask(() => {
        this.transient = undefined;
      });
    const index = scanLive(this.room, lists);
    this.transient = { key, index };
    return index;
  }

  get(root: string): LoadedThreadSilentRuns {
    const merged = new Map<string, MatrixEvent>();
    const merge = (event: MatrixEvent) => {
      if (resolveSilentRunThreadTarget(this.room, event) === root)
        merged.set(event.getId()!, event);
    };
    const loaders = [...(this.loaders.get(root) ?? [])];
    loaders.forEach(({ snapshot }) => snapshot.events.forEach(merge));
    let complete = loaders.length > 0 && loaders.every(({ snapshot }) => snapshot.complete);
    const live = this.readLive().byRoot.get(root);
    live?.forEach(({ event, unreadable }, id) => {
      if (!unreadable) return merge(event); // Prefer the room's readable copy.
      // Room backfill can include encrypted references that /relations omitted.
      if (!merged.has(id) && !event.isRedacted()) complete = false;
    });
    if (!complete && !merged.size) {
      this.snapshots.delete(root);
      return EMPTY_SNAPSHOT;
    }
    const events = [...merged.values()].sort((a, b) => compareThreadRenderOrder(a, b, root));
    const previous = this.snapshots.get(root)?.deref();
    if (previous?.complete === complete && sameItems(events, previous.events)) return previous;
    const snapshot = Object.freeze({ events: Object.freeze(events), complete });
    this.snapshots.set(root, new WeakRef(snapshot));
    return snapshot;
  }

  private notify(root: string) {
    const watch = this.watches.get(root);
    if (watch) notify(watch, this.get(root));
  }

  register(root: string) {
    const loaders = this.loaders.get(root) ?? new Set<Loader>();
    const loader = { snapshot: EMPTY_SNAPSHOT };
    this.loaders.set(root, loaders.add(loader));
    this.notify(root);
    return {
      update: (events: readonly MatrixEvent[], complete: boolean) => {
        if (!loaders.has(loader) || isClientClosed(this.room.client)) return;
        loader.snapshot = { events, complete };
        this.notify(root);
      },
      dispose: () => {
        if (!loaders.delete(loader)) return;
        loader.snapshot = EMPTY_SNAPSHOT;
        if (!loaders.size) this.loaders.delete(root);
        this.notify(root);
      },
    };
  }

  private update(event: MatrixEvent, removed = false) {
    const id = event.getId();
    if (!this.live || !id) return;
    const previous = this.live.byId.get(id);
    if (removed && previous?.event !== event) return;
    const next = removed ? undefined : indexRun(this.room, event);
    const root = next?.root;
    if (
      previous?.event === event &&
      previous.root === root &&
      previous.unreadable === next?.unreadable
    )
      return;
    previous?.event.off(MatrixEventEvent.BeforeRedaction, this.onBeforeRedaction);
    setIndexedRun(this.live, id, next);
    if (root) event.on(MatrixEventEvent.BeforeRedaction, this.onBeforeRedaction);
    if (previous && previous.root !== root) this.notify(previous.root);
    if (root) this.notify(root);
  }

  private redact(target: MatrixEvent) {
    if (target.isRedacted()) this.update(target, true);
  }

  private onBeforeRedaction = (event: MatrixEvent) => queueMicrotask(() => this.redact(event));
  private onRedaction = (event: MatrixEvent) => {
    const id: unknown = event.event.redacts ?? event.getWireContent().redacts;
    const target = typeof id === 'string' && this.live?.byId.get(id)?.event;
    if (target) this.redact(target);
  };

  private replaceLive(links?: EventTimeline[]) {
    this.live?.byId.forEach(({ event }) =>
      event.off(MatrixEventEvent.BeforeRedaction, this.onBeforeRedaction)
    );
    this.links = links ?? [];
    this.live =
      links &&
      scanLive(
        this.room,
        links.map((timeline) => timeline.getEvents())
      );
    this.live?.byId.forEach(({ event }) =>
      event.on(MatrixEventEvent.BeforeRedaction, this.onBeforeRedaction)
    );
  }

  private rebuildLive = () => {
    if (!this.live) return;
    const affected = new Set(this.live.byRoot.keys());
    this.replaceLive(getLinkedTimelines(this.room.getLiveTimeline()));
    this.live.byRoot.forEach((_, root) => affected.add(root));
    // Let loaders invalidate coverage on a reset before notifying subscribers.
    queueMicrotask(() => affected.forEach((root) => this.notify(root)));
  };

  private onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
    event,
    _room,
    _toStart,
    removed,
    data
  ) => {
    if (data?.timeline && this.links.includes(data.timeline)) this.update(event, removed);
  };

  onDecrypted(event: MatrixEvent) {
    const set = this.room.getUnfilteredTimelineSet();
    const id = event.getId();
    if (!id || (event.getType() !== SILENT_SCHEDULE_RUN_EVENT_TYPE && !this.live?.byId.has(id)))
      return;
    const timeline = set.getTimelineForEvent(id);
    if (timeline && this.links.includes(timeline) && set.findEventById(id) === event)
      this.update(event);
  }

  private onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timelineSet) => {
    if (timelineSet === this.room.getUnfilteredTimelineSet()) this.rebuildLive();
  };

  subscribe(root: string, listener: () => void) {
    if (!this.live) {
      this.replaceLive(getLinkedTimelines(this.room.getLiveTimeline()));
      this.room.on(RoomEvent.Timeline, this.onTimeline);
      this.room.getUnfilteredTimelineSet().on(LIVE_TIMELINE_CHAIN_CHANGED, this.rebuildLive);
      this.room.on(RoomEvent.Redaction, this.onRedaction);
      // Reindex before existing loaders publish their incomplete reset snapshots.
      this.room.prependListener(RoomEvent.TimelineReset, this.onReset);
      this.unbindDecrypted = bindDecrypted(this);
    }
    const watch = this.watches.get(root) ?? {
      snapshot: this.get(root),
      listeners: new Set<() => void>(),
    };
    const notify = () => listener();
    watch.listeners.add(notify);
    this.watches.set(root, watch);
    return () => {
      if (!watch.listeners.delete(notify) || watch.listeners.size) return;
      watch.snapshot = EMPTY_SNAPSHOT;
      this.watches.delete(root);
      if (this.watches.size) return;
      this.stop();
      // React can unsubscribe and immediately resubscribe when its adapter changes.
      queueMicrotask(() => {
        if (!this.watches.size) this.snapshots.clear();
      });
    };
  }

  private stop() {
    this.unbindDecrypted?.();
    this.unbindDecrypted = undefined;
    this.room.off(RoomEvent.Timeline, this.onTimeline);
    this.room.getUnfilteredTimelineSet().off(LIVE_TIMELINE_CHAIN_CHANGED, this.rebuildLive);
    this.room.off(RoomEvent.Redaction, this.onRedaction);
    this.room.off(RoomEvent.TimelineReset, this.onReset);
    this.replaceLive();
    this.transient = undefined;
  }

  close() {
    this.stop();
    this.snapshots.clear();
    this.loaders.forEach((loaders) =>
      loaders.forEach((loader) => {
        loader.snapshot = EMPTY_SNAPSHOT;
      })
    );
    this.loaders.clear();
    // Do not run plugin callbacks inside the client's synchronous teardown.
    this.watches.forEach((watch) =>
      queueMicrotask(() => {
        notify(watch, EMPTY_SNAPSHOT);
        watch.listeners.clear();
      })
    );
    this.watches.clear();
  }
}

const projection = (room: Room) => {
  const current = rooms.get(room);
  if (current) return current;
  const next = new RoomSilentRunsProjection(room);
  rooms.set(room, next);
  return next;
};

/** Read loaded silent checks without opening a thread, fetching history, or requesting decryption. */
export const getLoadedThreadSilentRuns = (room: Room, threadId: string): LoadedThreadSilentRuns =>
  usableId(threadId) && !isClientClosed(room.client)
    ? projection(room).get(threadId)
    : EMPTY_SNAPSHOT;

/** Follow changes to the loaded snapshot; call the returned function to unsubscribe. */
export const subscribeLoadedThreadSilentRuns = (
  room: Room,
  threadId: string,
  listener: () => void
): (() => void) =>
  usableId(threadId) && !isClientClosed(room.client)
    ? projection(room).subscribe(threadId, listener)
    : noop;

/** Give each mounted thread view its own history contribution. */
export const registerThreadSilentRunsLoader = (room: Room, threadId: string) =>
  usableId(threadId) && !isClientClosed(room.client)
    ? projection(room).register(threadId)
    : { update: noop, dispose: noop };
