import {
  ClientEvent,
  Direction,
  EventType,
  MatrixEventEvent,
  PollEvent,
  RelationsEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Poll,
  type Relations,
  type Room,
} from 'matrix-js-sdk';
import {
  POLL_RELATION_EVENT_TYPES,
  isPollEndEventType,
  isPollRelationEventType,
} from './pollProtocol';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isConfirmedPollEvent, referencesPoll } from './pollTally';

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
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export const findPollObserver = (room: Room, pollId: string) => observers.get(room)?.get(pollId);

export class PollObserver {
  private readonly listeners = new Set<() => void>();
  private readonly observedEvents = new Set<MatrixEvent>();
  private readonly collections = new Set<Relations>();
  private readonly history = new Map<string, MatrixEvent>();
  private readonly live = new Map<string, MatrixEvent>();
  private readonly redacted = new Set<string>();
  private request: AbortController | undefined;
  private poll: Poll | undefined;
  private sdkResponses: Relations | undefined;
  private scheduled = false;
  private disposed = false;
  private snapshot = idlePollSnapshot;
  private vote: Mutation | undefined;
  private end: Mutation | undefined;

  constructor(
    private mx: MatrixClient,
    private room: Room,
    private pollId: string
  ) {
    room.on(PollEvent.New, this.onPoll);
    room.on(RoomEvent.Timeline, this.onEvent);
    room.on(RoomEvent.LocalEchoUpdated, this.onEvent);
    room.on(RoomEvent.Redaction, this.onRedaction);
    room.on(RoomEvent.CurrentStateUpdated, this.refresh);
    mx.on(ClientEvent.Event, this.onEvent);
  }

  getSnapshot = () => this.snapshot;

  getCandidateEvents = () => {
    const events = new Set([
      ...this.history.values(),
      ...this.live.values(),
      ...this.room.relations.getAllChildEventsForEvent(this.pollId),
    ]);
    this.sdkResponses?.getRelations().forEach((event) => events.add(event));
    const endId = this.poll?.endEventId;
    const end = endId ? this.room.findEventById(endId) : undefined;
    if (end) events.add(end);
    return [...events].filter((event) => {
      const id = event.getId();
      return id && !this.redacted.has(id) && referencesPoll(event, this.pollId);
    });
  };

  private bindPoll(poll: Poll | undefined) {
    this.poll?.off(PollEvent.Responses, this.onResponses);
    this.poll?.off(PollEvent.End, this.refresh);
    this.poll?.off(PollEvent.UndecryptableRelations, this.refresh);
    if (this.poll !== poll) this.sdkResponses = undefined;
    this.poll = poll;
    poll?.on(PollEvent.Responses, this.onResponses);
    poll?.on(PollEvent.End, this.refresh);
    poll?.on(PollEvent.UndecryptableRelations, this.refresh);
  }

  private onResponses = (responses: Relations) => {
    this.sdkResponses = responses;
    this.refresh();
  };

  private onPoll = (poll: Poll) => {
    if (poll.pollId !== this.pollId) return;
    this.bindPoll(poll);
    this.refresh();
  };

  private onEvent = (event: MatrixEvent) => {
    if (event.getRoomId() !== this.room.roomId) return;
    if (event.isRedaction()) this.onRedaction(event);
    if (event.getId() === this.pollId || event.getType() === EventType.RoomPowerLevels)
      this.refresh();
    const id = event.getId();
    if (!id?.startsWith('$') || !referencesPoll(event, this.pollId)) return;
    if (event.isEncrypted() || isPollRelationEventType(event.getType())) {
      this.live.set(id, event);
      this.refresh();
    }
  };

  private onRedaction = (event: MatrixEvent) => {
    const id = event.getAssociatedId();
    const sender = event.getSender();
    if (!id || !sender || event.status !== null || this.redacted.has(id)) return;
    const target = this.getCandidateEvents().find((candidate) => candidate.getId() === id);
    if (!target) return;
    if (!(target.isRedacted() || this.room.currentState.maySendRedactionForEvent(target, sender)))
      return;
    this.redacted.add(id);
    this.refresh();
    if (isPollEndEventType(target.getType()) && this.snapshot.loadFailed) this.retry();
  };

  private syncListeners(events: MatrixEvent[]) {
    const relations = this.room.relations;
    const next = new Set(
      [...POLL_RELATION_EVENT_TYPES, EventType.RoomMessageEncrypted].map((type) =>
        relations.getChildEventsForEvent(this.pollId, RelationType.Reference, type)
      )
    );
    next.add(this.sdkResponses);
    for (const collection of this.collections) {
      if (!next.has(collection)) this.unbindCollection(collection);
    }
    for (const collection of next) {
      if (!collection || this.collections.has(collection)) continue;
      this.collections.add(collection);
      collection.on(RelationsEvent.Add, this.refresh);
      collection.on(RelationsEvent.Remove, this.refresh);
      collection.on(RelationsEvent.Redaction, this.refresh);
    }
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
    collection.off(RelationsEvent.Add, this.refresh);
    collection.off(RelationsEvent.Remove, this.refresh);
    collection.off(RelationsEvent.Redaction, this.refresh);
  }

  private publish(status?: Pick<Snapshot, 'responsesLoaded' | 'loadFailed'>) {
    if (this.disposed) return;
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
    this.syncListeners(events);
    this.snapshot = { ...this.snapshot, ...status, events, vote: this.vote, end: this.end };
    this.listeners.forEach((listener) => listener());
  }

  refresh = () => {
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
    const controller = new AbortController();
    this.request = controller;
    const { signal } = controller;
    this.publish({ responsesLoaded: false, loadFailed: false });
    try {
      // PollEvent.Responses supplies SDK aggregates without touching its private cache.
      // Calling getResponses() can start an unbounded detached page loop, wedge on
      // errors, and miss valid ends. Scan all references directly instead.
      const visited = new Set<string>();
      const loadedIds = new Set<string>();
      let from: string | undefined;
      /* eslint-disable no-await-in-loop -- Page cursors are serial; decrypt one bounded page at a time. */
      for (let i = 0; i < MAX_PAGES && !signal.aborted; i += 1) {
        const page = await this.mx.relations(
          this.room.roomId,
          this.pollId,
          RelationType.Reference,
          undefined,
          {
            dir: Direction.Backward,
            from,
            limit: PAGE_SIZE,
            abortSignal: signal,
            localTimeoutMs: 15_000,
          }
        );
        if (signal.aborted) return;
        await Promise.all(page.events.map((event) => this.mx.decryptEventIfNeeded(event)));
        if (signal.aborted) return;
        page.events.forEach((event) => {
          const id = event.getId();
          if (!id || !referencesPoll(event, this.pollId)) return;
          loadedIds.add(id);
          this.history.set(id, event);
        });
        if (!page.nextBatch) {
          this.history.forEach((_, id) => {
            if (!loadedIds.has(id)) this.history.delete(id);
          });
          this.publish({ responsesLoaded: true, loadFailed: false });
          return;
        }
        this.publish();
        if (visited.has(page.nextBatch)) break;
        visited.add(page.nextBatch);
        from = page.nextBatch;
      }
      /* eslint-enable no-await-in-loop */
      if (!signal.aborted) this.publish({ responsesLoaded: false, loadFailed: true });
    } catch {
      if (!signal.aborted) this.publish({ responsesLoaded: false, loadFailed: true });
    } finally {
      this.request = undefined;
    }
  }

  subscribe(root: MatrixEvent, listener: () => void) {
    this.listeners.add(listener);
    root.on(MatrixEventEvent.Replaced, this.refresh);
    root.on(MatrixEventEvent.BeforeRedaction, this.refresh);
    if (this.listeners.size === 1) {
      this.bindPoll(this.room.polls.get(this.pollId));
      if (!this.poll) void this.room.processPollEvents([root]);
      if (!this.snapshot.responsesLoaded && !this.snapshot.loadFailed) this.retry();
    }
    return () => {
      this.listeners.delete(listener);
      root.off(MatrixEventEvent.Replaced, this.refresh);
      root.off(MatrixEventEvent.BeforeRedaction, this.refresh);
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

  private dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.request?.abort();
    this.room.off(PollEvent.New, this.onPoll);
    this.room.off(RoomEvent.Timeline, this.onEvent);
    this.room.off(RoomEvent.LocalEchoUpdated, this.onEvent);
    this.room.off(RoomEvent.Redaction, this.onRedaction);
    this.room.off(RoomEvent.CurrentStateUpdated, this.refresh);
    this.mx.off(ClientEvent.Event, this.onEvent);
    this.bindPoll(undefined);
    this.collections.forEach((collection) => this.unbindCollection(collection));
    this.observedEvents.forEach((event) => this.unbindEvent(event));
    observers.get(this.room)?.delete(this.pollId);
  }
}

export const observePoll = (
  mx: MatrixClient,
  room: Room,
  pollId: string,
  root: MatrixEvent,
  listener: () => void
) => {
  let entries = observers.get(room);
  if (!entries) {
    entries = new Map();
    observers.set(room, entries);
  }
  let observer = entries.get(pollId);
  if (!observer) {
    observer = new PollObserver(mx, room, pollId);
    entries.set(pollId, observer);
  }
  return observer.subscribe(root, listener);
};
