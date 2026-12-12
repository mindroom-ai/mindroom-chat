import {
  ClientEvent,
  EventType,
  MatrixEventEvent,
  RelationsEvent,
  RelationType,
  RoomEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Relations,
  type Room,
} from 'matrix-js-sdk';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { fetchThreadRelationPage } from '../engine/threadRelationsFetcher';
import {
  POLL_RELATION_EVENT_TYPES,
  isPollEndEventType,
  isPollRelationEventType,
} from './pollProtocol';
import { isClientClosed, onClientClose } from '../../matrix/client/closeClient';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isSameSenderEditEvent } from '../../matrix/editEvent';
import { isConfirmedMatrixEventId } from '../threads/threadRouteUtils';
import {
  collectPollStartEdits,
  isConfirmedPollEvent,
  isUnreadablePollEvent,
  referencesPoll,
  replacesPollStart,
} from './pollTally';

type Mutation = { sender: string; answers?: string[]; eventId?: string };
type Snapshot = {
  events: MatrixEvent[];
  responsesLoaded: boolean;
  loadFailed: boolean;
  vote: Mutation | undefined;
  end: Mutation | undefined;
};

export const idlePollSnapshot: Snapshot = {
  events: [],
  responsesLoaded: false,
  loadFailed: false,
  vote: undefined,
  end: undefined,
};

const observers = new WeakMap<Room, Map<string, PollObserver>>();
const invalidatedSdkPolls = new WeakMap<Room, Set<string>>();
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const ROOM_EVENT_UPDATES = [RoomEvent.Timeline, RoomEvent.LocalEchoUpdated] as const;
const ROOT_UPDATES = [
  MatrixEventEvent.Replaced,
  MatrixEventEvent.BeforeRedaction,
  MatrixEventEvent.RelationsCreated,
] as const;

export const findPollObserver = (room: Room, pollId: string) => observers.get(room)?.get(pollId);

const isSdkBaselineInvalidated = (room: Room, pollId: string) =>
  invalidatedSdkPolls.get(room)?.has(pollId) ?? false;

// Prefer a confirmed, readable copy, then the live SDK object if the copies are tied.
const preferEvent = (
  current: MatrixEvent | undefined,
  event: MatrixEvent,
  preferCurrentOnTie?: boolean
): MatrixEvent => {
  if (!current || event.isRedacted()) return event;
  if (current.isRedacted()) return current;
  if (!!current.status !== !!event.status) return event.status ? current : event;
  const unreadable = isUnreadablePollEvent(event);
  if (unreadable !== isUnreadablePollEvent(current)) return unreadable ? current : event;
  return (preferCurrentOnTie ?? (unreadable || !!event.status)) ? current : event;
};

class PollObserver {
  private readonly listeners = new Map<() => void, { root: MatrixEvent; detach: () => void }>();
  private readonly observedEvents = new Set<MatrixEvent>();
  private readonly collections = new Set<Relations>();
  private readonly events = new Map<
    string,
    { event: MatrixEvent; version: number; live: boolean }
  >();
  private readonly redacted = new Set<string>();
  private scanVersion = 0;
  private hasBaseline = false;
  private request: AbortController | undefined;
  private readonly unsubscribeClose: () => void;
  private scheduled = false;
  private disposed = false;
  private snapshot = idlePollSnapshot;
  private vote: Mutation | undefined;
  private end: Mutation | undefined;

  constructor(
    private mx: MatrixClient,
    private room: Room,
    private pollId: string,
    private root: MatrixEvent
  ) {
    ROOM_EVENT_UPDATES.forEach((type) => room.on(type, this.onEvent));
    room.on(RoomEvent.TimelineReset, this.onTimelineReset);
    room.on(RoomEvent.Redaction, this.onRedaction);
    room.on(RoomEvent.CurrentStateUpdated, this.refresh);
    mx.on(ClientEvent.Event, this.onEvent);
    this.unsubscribeClose = onClientClose(mx, this.dispose);
  }

  getSnapshot() {
    return this.snapshot;
  }

  getCandidateEvents() {
    const candidates = new Map<string, MatrixEvent>();
    const add = (event: MatrixEvent) => {
      const id = event.getId();
      if (id && !this.redacted.has(id)) candidates.set(id, preferEvent(candidates.get(id), event));
    };
    this.events.forEach(({ event }) => add(event));
    // The SDK retains child relations across timeline resets, even after an observer is disposed.
    if (!this.hasBaseline && !isSdkBaselineInvalidated(this.room, this.pollId))
      this.room.relations.getAllChildEventsForEvent(this.pollId).forEach(add);
    this.listeners.forEach(({ root }) =>
      collectPollStartEdits(root, this.room, this.pollId).forEach(add)
    );
    return [...candidates.values()].filter(
      (event) => referencesPoll(event, this.pollId) || this.isStartEdit(event)
    );
  }

  private isStartEdit(event: MatrixEvent) {
    return isSameSenderEditEvent(this.root, event) && replacesPollStart(event, this.pollId);
  }

  private remember(event: MatrixEvent, version: number, live: boolean) {
    const id = event.getId();
    const isPollResponseOrEnd =
      referencesPoll(event, this.pollId) &&
      (event.isEncrypted() || isPollRelationEventType(event.getType()));
    if (
      !isConfirmedMatrixEventId(id) ||
      this.redacted.has(id) ||
      !(isPollResponseOrEnd || (live && this.isStartEdit(event)))
    )
      return false;
    const current = this.events.get(id);
    const chosen = preferEvent(
      current?.event,
      event,
      current?.live === live ? undefined : current?.live
    );
    this.events.set(id, {
      event: chosen,
      version: Math.max(current?.version ?? 0, version),
      live: chosen === event ? live : !!current?.live,
    });
    return true;
  }

  private onEvent = (event: MatrixEvent) => {
    if (event.getRoomId() !== this.room.roomId) return;
    if (event.isRedaction()) this.onRedaction(event);
    if (event.getId() === this.pollId || event.getType() === 'm.room.power_levels') this.refresh();
    if (this.remember(event, this.scanVersion, true)) this.refresh();
  };

  private onTimelineReset = (_room: Room | undefined, timelineSet?: EventTimelineSet) => {
    if (this.disposed || (timelineSet && timelineSet !== this.room.getUnfilteredTimelineSet()))
      return;
    this.request?.abort();
    void this.hydrate();
  };

  private onRedaction = (event: MatrixEvent) => {
    const id = event.getAssociatedId();
    const sender = event.getSender();
    if (!id || !sender || event.status !== null || this.redacted.has(id)) return;
    const target =
      this.events.get(id)?.event ??
      this.snapshot.events.find((candidate) => candidate.getId() === id) ??
      this.getCandidateEvents().find((candidate) => candidate.getId() === id);
    if (!target) return;
    if (!(target.isRedacted() || this.room.currentState.maySendRedactionForEvent(target, sender)))
      return;
    this.discardRedacted(id, target);
  };

  private discardRedacted(id: string, target: MatrixEvent) {
    if (this.redacted.has(id)) return;
    this.redacted.add(id);
    this.events.delete(id);
    this.refresh();
    if (isPollEndEventType(target.getType()) && this.snapshot.loadFailed) this.retry();
  }

  private onRelationAdd = (event: MatrixEvent) => {
    if (this.remember(event, this.scanVersion, true)) this.refresh();
  };

  private onRelationRemove = (event: MatrixEvent) => {
    const id = event.getId();
    if (id) this.events.delete(id);
    this.refresh();
  };

  private onRelationRedaction = (event: MatrixEvent) => {
    // The SDK emits this before marking the event redacted, even for local echoes.
    queueMicrotask(() => {
      if (this.disposed) return;
      const id = event.getId();
      if (id && event.isRedacted() && !event.localRedactionEvent()) this.discardRedacted(id, event);
      this.refresh();
    });
  };

  private syncCollections() {
    const relations = this.room.relations;
    const next = new Set(
      [...POLL_RELATION_EVENT_TYPES, EventType.RoomMessageEncrypted].map((type) =>
        relations.getChildEventsForEvent(this.pollId, RelationType.Reference, type)
      )
    );
    for (const type of [
      EventType.RoomMessage,
      EventType.RoomMessageEncrypted,
      this.root.getType(),
    ]) {
      next.add(relations.getChildEventsForEvent(this.pollId, RelationType.Replace, type));
    }
    for (const collection of this.collections) {
      if (!next.has(collection)) this.unbindCollection(collection);
    }
    for (const collection of next) {
      if (!collection || this.collections.has(collection)) continue;
      this.collections.add(collection);
      collection.on(RelationsEvent.Add, this.onRelationAdd);
      collection.on(RelationsEvent.Remove, this.onRelationRemove);
      collection.on(RelationsEvent.Redaction, this.onRelationRedaction);
      if (this.hasBaseline)
        collection.getRelations().forEach((event) => this.remember(event, this.scanVersion, true));
    }
  }

  private syncEventListeners(events: MatrixEvent[]) {
    const watched = new Set(events);
    for (const event of this.observedEvents) {
      if (!watched.has(event)) this.unbindEvent(event);
    }
    for (const event of watched) {
      if (this.observedEvents.has(event)) continue;
      this.observedEvents.add(event);
      event.on(MatrixEventEvent.BeforeRedaction, this.refresh);
      if (event.isEncrypted()) event.on(MatrixEventEvent.Decrypted, this.refresh);
    }
  }

  private unbindEvent(event: MatrixEvent) {
    this.observedEvents.delete(event);
    event.off(MatrixEventEvent.BeforeRedaction, this.refresh);
    event.off(MatrixEventEvent.Decrypted, this.refresh);
  }

  private unbindCollection(collection: Relations) {
    this.collections.delete(collection);
    collection.off(RelationsEvent.Add, this.onRelationAdd);
    collection.off(RelationsEvent.Remove, this.onRelationRemove);
    collection.off(RelationsEvent.Redaction, this.onRelationRedaction);
  }

  private publish(status?: Partial<Pick<Snapshot, 'responsesLoaded' | 'loadFailed'>>) {
    if (this.disposed) return;
    this.syncCollections();
    const events = this.getCandidateEvents();
    const echoed = (mutation: Mutation | undefined) => {
      const id = mutation?.eventId;
      return (
        id &&
        (this.redacted.has(id) ||
          isKnownRedactedEventId(this.room, id) ||
          events.some((event) => event.getId() === id && isConfirmedPollEvent(event, this.room)))
      );
    };
    if (echoed(this.vote)) this.vote = undefined;
    if (echoed(this.end)) this.end = undefined;
    this.syncEventListeners(events);
    this.snapshot = { ...this.snapshot, ...status, events, vote: this.vote, end: this.end };
    this.listeners.forEach((_entry, listener) => listener());
  }

  private refresh = () => {
    if (this.scheduled || this.disposed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.publish();
    });
  };

  retry = () => {
    if (!this.request && !this.disposed) void this.hydrate();
  };

  private async hydrate() {
    const scan = ++this.scanVersion;
    const controller = new AbortController();
    this.request = controller;
    const { signal } = controller;
    this.publish({ responsesLoaded: false, loadFailed: false });
    try {
      // Read only the relation page, not the extra root fetch performed by mx.relations().
      const map = this.mx.getEventMapper({ decrypt: false, preventReEmit: true });
      const visited = new Set<string>();
      const loadedIds = new Set<string>();
      let from: string | undefined;
      /* eslint-disable no-await-in-loop -- Page cursors are serial; decrypt one bounded page at a time. */
      for (let i = 0; i < MAX_PAGES && !signal.aborted; i += 1) {
        const pageDeadline = abortDeadline(15_000, signal);
        const page = await fetchThreadRelationPage(
          this.mx,
          this.room.roomId,
          this.pollId,
          RelationType.Reference,
          {
            from,
            limit: PAGE_SIZE,
            signal: pageDeadline.signal,
          }
        ).finally(pageDeadline.stop);
        if (signal.aborted) return;
        const events = page.chunk.map((raw) => map({ ...raw, room_id: this.room.roomId }));
        await Promise.all(events.map((event) => this.mx.decryptEventIfNeeded(event)));
        if (signal.aborted) return;
        events.forEach((event) => {
          const id = event.getId();
          if (id) loadedIds.add(id);
          this.remember(event, scan, false);
        });
        if (!page.next_batch) {
          // A complete scan replaces the old reference baseline, not the live delta or edits.
          this.hasBaseline = true;
          let pruned = false;
          this.events.forEach(({ event, version }, id) => {
            if (version < scan && referencesPoll(event, this.pollId)) {
              this.events.delete(id);
              pruned = true;
            }
          });
          const sdkHasStaleRelations = () =>
            this.room.relations.getAllChildEventsForEvent(this.pollId).some((event) => {
              const id = event.getId();
              return (
                !!id &&
                !loadedIds.has(id) &&
                (this.events.get(id)?.version ?? 0) < scan &&
                referencesPoll(event, this.pollId) &&
                isConfirmedPollEvent(event, this.room)
              );
            });
          if (pruned || sdkHasStaleRelations()) {
            const invalidated = invalidatedSdkPolls.get(this.room) ?? new Set<string>();
            invalidated.add(this.pollId);
            invalidatedSdkPolls.set(this.room, invalidated);
          }
          this.publish({ responsesLoaded: true, loadFailed: false });
          return;
        }
        this.publish();
        if (visited.has(page.next_batch)) break;
        visited.add(page.next_batch);
        from = page.next_batch;
      }
      /* eslint-enable no-await-in-loop */
      if (!signal.aborted) this.publish({ responsesLoaded: false, loadFailed: true });
    } catch {
      if (!signal.aborted) this.publish({ responsesLoaded: false, loadFailed: true });
    } finally {
      if (this.request === controller) this.request = undefined;
    }
  }

  subscribe(root: MatrixEvent, listener: () => void) {
    const refresh = () => this.refresh();
    ROOT_UPDATES.forEach((type) => root.on(type, refresh));
    const detach = () => ROOT_UPDATES.forEach((type) => root.off(type, refresh));
    this.listeners.set(listener, { root, detach });
    if (this.listeners.size === 1 && !this.snapshot.responsesLoaded && !this.snapshot.loadFailed)
      this.retry();
    return () => {
      if (!this.listeners.delete(listener)) return;
      detach();
      if (this.listeners.size === 0)
        queueMicrotask(() => {
          if (!this.listeners.size) this.dispose();
        });
    };
  }

  startMutation(kind: 'vote' | 'end', mutation: Mutation) {
    const previous = this[kind];
    if (previous && !previous.eventId) throw new Error('Poll mutation already in progress');
    this[kind] = mutation;
    this.publish();
    return (eventId?: string) => {
      if (this[kind] !== mutation) return;
      this[kind] = eventId ? { ...mutation, eventId } : previous;
      this.publish();
    };
  }

  private dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.request?.abort();
    this.unsubscribeClose();
    ROOM_EVENT_UPDATES.forEach((type) => this.room.off(type, this.onEvent));
    this.room.off(RoomEvent.TimelineReset, this.onTimelineReset);
    this.room.off(RoomEvent.Redaction, this.onRedaction);
    this.room.off(RoomEvent.CurrentStateUpdated, this.refresh);
    this.mx.off(ClientEvent.Event, this.onEvent);
    this.collections.forEach((collection) => this.unbindCollection(collection));
    this.observedEvents.forEach((event) => this.unbindEvent(event));
    observers.get(this.room)?.delete(this.pollId);
    this.listeners.forEach(({ detach }, listener) => {
      detach();
      listener();
    });
    this.listeners.clear();
  };
}

export const observePoll = (
  mx: MatrixClient,
  room: Room,
  pollId: string,
  root: MatrixEvent,
  listener: () => void
) => {
  if (isClientClosed(mx)) return () => undefined;
  let entries = observers.get(room);
  if (!entries) {
    entries = new Map();
    observers.set(room, entries);
  }
  let observer = entries.get(pollId);
  if (!observer) {
    observer = new PollObserver(mx, room, pollId, root);
    entries.set(pollId, observer);
  }
  return observer.subscribe(root, listener);
};
