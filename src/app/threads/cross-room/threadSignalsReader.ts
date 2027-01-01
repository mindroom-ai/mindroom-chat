import { matchesEnum } from '../../lib/matchesEnum';
import { getAgentTrustVersion, subscribeAgentTrust } from '../../matrix/protocol/agentTrustStore';
import { useCallback, useSyncExternalStore } from 'react';
import { useThrottle } from '../../lib/hooks/useThrottle';
import {
  ClientEvent,
  EventType,
  MatrixEventEvent,
  KnownMembership,
  NotificationCountType,
  RoomEvent,
  RoomMemberEvent,
  SyncState,
  type SyncStateData,
} from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import type { ThreadSignalsEntry } from './crossRoomThreadIndex';
import { getBundledThreadReplyRevision } from '../../event-store/threads/threadBundledPreviews';
import {
  createThreadRecordChanges,
  markThreadRecordChange,
  type ThreadRecordChanges,
} from '../../event-store/threads/threadRecord';
import { notifyRoomAccessRevoked, onClientClose } from '../../matrix/client/closeClient';
import {
  getUnplacedEditThread,
  onSyncedEditForgotten,
  type EditTargetOwner,
} from '../../matrix/client/syncedEdits';
import { onReceiptProofHydrated, receiptEventsVersion } from '../../matrix/receiptReadTs';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import { changedThreadIds, receiptThreadIds } from '../overview/threadOverviewRefreshCounter';
import {
  readThreadSignals,
  type LocalThreadSignalEvents,
  type ThreadSignals,
} from './threadSignals';

type Cached = {
  signals: ThreadSignals;
  bundle?: WeakRef<NonNullable<LocalThreadSignalEvents['threadBundle']>>;
  involved: boolean;
  resolvedTs?: number;
  repliesRead?: boolean;
};

type CachedThread = {
  key: string;
  room: WeakRef<Room>;
  userId: string;
  live?: Cached;
  checkpoint?: Cached;
};

export type ThreadSignalsReader = {
  /** The thread's signals, read again only when something they depend on changed. */
  read: (
    room: Room,
    entry: ThreadSignalsEntry,
    userId: string,
    now: number,
    local?: LocalThreadSignalEvents,
    sdkHighlightCount?: number
  ) => ThreadSignals;
  /** Forgets every thread whose index key `keep` does not hold. */
  prune: (keep: ReadonlySet<string>) => void;
};

/**
 * A cache of thread signals. The index entry's `generation` tells of what the entry shows: the
 * thread's summary and root as the server gave them, its tags, whether the user takes part. The
 * signals depend on more than that: a reaction, an edit the thread holds back, a receipt from
 * another device. So a thread is read again whenever something was heard that it may show
 * (`threadChanges`, a count that goes up for the thread), and once what it waits on lapses
 * (`waitsUntil`).
 */
export const createThreadSignalsReader = (
  threadChanges: (room: Room, threadRootId: string) => number = () => 0
): ThreadSignalsReader => {
  const cache = new Map<string, CachedThread>();
  return {
    read: (room, entry, userId, now, local, sdkHighlightCount) => {
      const bundle = entry.threadBundle;
      const resolvedTs = entry.isResolved ? (entry.resolvedTs ?? Infinity) : undefined;
      const readSignals = () => {
        const read = readThreadSignals(
          room,
          entry.threadRootId,
          userId,
          now,
          resolvedTs,
          (local || bundle) && { ...local, threadBundle: bundle, repliesRead: !entry.isUnread },
          sdkHighlightCount
        );
        // A question asks whoever the agent talks with, not a viewer outside the thread.
        const { pendingQuestion: _theirs, ...others } = read;
        return entry.isInvolved ? read : others;
      };
      // Detached All threads events belong to this visit, never the shared signals cache.
      if (local) return readSignals();
      const variant = entry.generation < 0 ? 'checkpoint' : 'live';
      const repliesRead = bundle ? !entry.isUnread : undefined;
      const thread = room.getThread(entry.threadRootId);
      const sdkRoot = thread?.rootEvent;
      const root =
        sdkRoot ?? room.getUnfilteredTimelineSet?.()?.findEventById?.(entry.threadRootId);
      const replyToEvent = thread?.replyToEvent;
      const events = thread?.events ?? [];
      const key = [
        // The checkpoint encodes the same live generation as -(generation + 1).
        variant === 'checkpoint' ? -entry.generation - 1 : entry.generation,
        getAgentTrustVersion(room.roomId),
        threadChanges(room, entry.threadRootId),
        // A root this device took for read, which sends no receipt and so no room event.
        isSeenThreadRoot(userId, room.roomId, entry.threadRootId),
        // An event a receipt names that the room came to hold or lost: the receipt reads up to it.
        receiptEventsVersion(room),
        // The user's first receipt in a thread, or one older than the others, changes how every
        // thread of the room is read (`exactThreadReceiptState`).
        room.getOldestThreadedReceiptTs(),
        // The server's count of the thread's mentions, which a sync changes with no event.
        sdkHighlightCount ??
          room.getThreadUnreadNotificationCount(
            entry.threadRootId,
            NotificationCountType.Highlight
          ),
        sdkRoot?.getId?.() ?? '',
        replyToEvent?.getId?.() ?? '',
        replyToEvent?.replacingEvent?.()?.getId?.() ?? replyToEvent?.replacingEventId?.() ?? '',
        // A thread listing can refresh the conversational reply while the SDK still shows a title.
        JSON.stringify(getBundledThreadReplyRevision(root)),
        events.length,
        events.at(-1)?.getId() ?? '',
      ].join(':');
      let cached = cache.get(entry.key);
      // A change in shared evidence invalidates both slots, even if the key later returns.
      if (cached?.key !== key || cached.room.deref() !== room || cached.userId !== userId) {
        cached = { key, room: new WeakRef(room), userId };
        cache.set(entry.key, cached);
      }
      const previous = cached[variant];
      const waitsUntil = previous?.signals.waitsUntil;
      const lapsed = waitsUntil !== undefined && now >= waitsUntil;
      if (
        previous &&
        (bundle ? previous.bundle?.deref() === bundle : !previous.bundle) &&
        previous.involved === entry.isInvolved &&
        previous.resolvedTs === resolvedTs &&
        previous.repliesRead === repliesRead &&
        !lapsed
      )
        return previous.signals;
      const signals = readSignals();
      cached[variant] = {
        signals,
        bundle: bundle && new WeakRef(bundle),
        involved: entry.isInvolved,
        resolvedTs,
        repliesRead,
      };
      return signals;
    },
    prune: (keep) => {
      for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key);
    },
  };
};

type ClientSignals = {
  retainedEditOwner?: EditTargetOwner;
  reader: ThreadSignalsReader;
  standaloneVersion: (room: Room) => { version: number; interrupted: boolean };
  version: (roomId: string, threadRootId?: string, contentOnly?: boolean) => number;
  /** Who listens to each room's changes, by room ID. */
  listeners: Map<string, Set<() => void>>;
};

const clients = new WeakMap<MatrixClient, ClientSignals>();

/**
 * The client's one signals cache and who listens to its rooms. What the client hears counts for
 * the thread it may show in (`changedThreadIds`), so the other threads of the room keep their
 * signals: an event (also one a thread holds back, or one a page of history brings), its
 * decryption, an edit put on or taken off it, a local echo's progress, a redaction, the user's
 * receipt in a thread, the thread's timeline starting over, and a message of the thread whose
 * kept edits a full store drops (`onSyncedEditForgotten`). It counts for every thread of the
 * room when the thread is unknown (an event related to one the room does not hold), for the
 * user's receipt outside a thread, a timeline of the room that starts over, and a member who
 * joins or leaves (an agent's presence decides whether a notice is listed). Signals read no one
 * else's receipts, no event without an ID (typing, a live reply frame, account data) and no
 * state event but the members', so those count for nothing and reach no listener.
 */
const getClientSignals = (mx: MatrixClient): ClientSignals => {
  let client = clients.get(mx);
  if (!client) {
    const changes = new Map<string, ThreadRecordChanges>();
    let syncVersion = 0;
    let interrupted = false;
    const syncChanged = (
      state: SyncState | null,
      _before: SyncState | null,
      data?: SyncStateData
    ) => {
      const lost =
        state === SyncState.Error ||
        state === SyncState.Reconnecting ||
        state === SyncState.Stopped ||
        state === SyncState.Catchup ||
        data?.catchingUp === true;
      if (lost && !interrupted) syncVersion += 1;
      interrupted = lost;
    };
    syncChanged(mx.getSyncState?.() ?? null, null, mx.getSyncStateData?.() ?? undefined);
    mx.on(ClientEvent.Sync, syncChanged);
    const contentChanges = new Map<string, ThreadRecordChanges>();
    const listeners = new Map<string, Set<() => void>>();
    const recordChange = (
      changes: Map<string, ThreadRecordChanges>,
      roomId: string,
      threadRootId?: string
    ) => {
      let roomChanges = changes.get(roomId);
      if (!roomChanges) {
        roomChanges = createThreadRecordChanges();
        changes.set(roomId, roomChanges);
      }
      markThreadRecordChange(roomChanges, threadRootId);
    };
    /** Counts for one thread of the room, or without `threadRootId` for all of them. */
    const mark = (roomId: string, threadRootId?: string, receiptOnly = false) => {
      recordChange(changes, roomId, threadRootId);
      if (!receiptOnly) recordChange(contentChanges, roomId, threadRootId);
      listeners.get(roomId)?.forEach((listener) => listener());
    };
    const unplacedEditThread = (room: Room, eventOrId: MatrixEvent | string) =>
      getUnplacedEditThread(room, eventOrId, client?.retainedEditOwner);
    const markEvent = (event: MatrixEvent) => {
      const room = mx.getRoom(event.getRoomId());
      // A state event starts no thread; what signals read of the room's state is its members.
      if (!room || !event.getId() || event.isState()) return;
      changedThreadIds(room, event).forEach((threadId) =>
        mark(room.roomId, threadId ?? unplacedEditThread(room, event))
      );
    };
    mx.on(ClientEvent.Event, markEvent);
    mx.on(RoomEvent.Timeline, (event) => {
      // A loaded member event can supply the display name of a sender who left the room.
      if (event.getType() === (EventType.RoomMember as string)) {
        const roomId = event.getRoomId();
        if (roomId) mark(roomId);
      } else markEvent(event);
    });
    mx.on(MatrixEventEvent.Decrypted, markEvent);
    mx.on(MatrixEventEvent.Replaced, markEvent);
    mx.on(MatrixEventEvent.VisibilityChange, (event) => {
      const room = mx.getRoom(event.getRoomId());
      if (room) notifyRoomAccessRevoked(mx, room);
      markEvent(event);
    });
    mx.on(RoomEvent.LocalEchoUpdated, markEvent);
    mx.on(RoomEvent.MyMembership, (room) => {
      if (!matchesEnum(room.getMyMembership(), KnownMembership.Join))
        notifyRoomAccessRevoked(mx, room);
      mark(room.roomId);
    });
    // By then the redacted event has left its thread, which the room names.
    mx.on(RoomEvent.Redaction, (event, room, threadRootId) => {
      notifyRoomAccessRevoked(mx, room);
      if (threadRootId) mark(room.roomId, threadRootId);
      markEvent(event);
    });
    mx.on(RoomEvent.RedactionCancelled, markEvent);
    // A thread's timeline that starts over may have lost events of that thread, the room's of any.
    mx.on(RoomEvent.TimelineReset, (room, timelineSet) => {
      if (room) mark(room.roomId, timelineSet.thread?.id);
    });
    mx.on(RoomMemberEvent.Membership, (_event, member) => mark(member.roomId));
    mx.on(RoomMemberEvent.Name, (_event, member) => mark(member.roomId));
    mx.on(RoomEvent.Receipt, (receipt, room) => {
      const threadIds = receiptThreadIds(receipt, mx.getSafeUserId());
      if (threadIds) threadIds.forEach((threadId) => mark(room.roomId, threadId, true));
      else mark(room.roomId, undefined, true);
    });
    onReceiptProofHydrated(mx, (roomId) => mark(roomId, undefined, true));
    // The kept edit a thread's signals read of a message is gone, and no event tells of it. Every
    // client shares the store of kept edits, where this listener would keep its client in memory:
    // it stops when the client is closed. The listeners above are the client's own.
    const stopForgotten = onSyncedEditForgotten((messageId) => {
      for (const room of mx.getRooms()) {
        const held = room.findEventById(messageId);
        if (held) {
          changedThreadIds(room, held).forEach((threadId) => mark(room.roomId, threadId));
          return;
        }
        const rootId = unplacedEditThread(room, messageId);
        if (rootId) {
          mark(room.roomId, rootId);
          return;
        }
      }
    });
    const stopTrust = subscribeAgentTrust((roomId) => {
      if (!roomId) notifyRoomAccessRevoked(mx);
      else {
        const room = mx.getRoom(roomId);
        if (room) notifyRoomAccessRevoked(mx, room);
      }
      if (roomId) mark(roomId);
      else for (const id of listeners.keys()) mark(id);
    }, mx);
    onClientClose(mx, () => {
      stopForgotten();
      stopTrust();
    });
    const version: ClientSignals['version'] = (roomId, threadRootId, contentOnly) => {
      const change = (contentOnly ? contentChanges : changes).get(roomId);
      if (!change) return 0;
      return threadRootId ? (change.threads.get(threadRootId) ?? change.room) : change.count;
    };
    const reader = createThreadSignalsReader((room, threadRootId) =>
      version(room.roomId, threadRootId)
    );
    const standaloneVersion = (room: Room) => ({
      version: syncVersion + version(room.roomId),
      interrupted,
    });
    client = { reader, listeners, version, standaloneVersion };
    clients.set(mx, client);
  }
  return client;
};

/** The warm checkpoint can resolve edits while no Threads view is mounted. */
export const setRetainedThreadEditOwner = (mx: MatrixClient, owner: EditTargetOwner) => {
  getClientSignals(mx).retainedEditOwner = owner;
};

/** The client's one signals cache, shared by Activity and the Threads page. */
export const getThreadSignalsReader = (mx: MatrixClient): ThreadSignalsReader =>
  getClientSignals(mx).reader;

/** Checkpoint rows reconcile the same SDK events and read receipts as the signal reader. */
export const getThreadSignalChangeReader = (mx: MatrixClient) => getClientSignals(mx).version;

/** A pure probe: the signal producer must run continuously from the authoritative read. */
export const getStandaloneSignalVersion = (room: Room) =>
  clients.get(room.client)?.standaloneVersion(room);

export const canTrackSignals = (mx: MatrixClient): boolean =>
  typeof mx.on === 'function' &&
  typeof mx.removeListener === 'function' &&
  typeof mx.getRoom === 'function' &&
  typeof mx.getRooms === 'function';

/** The card content version excludes read receipts. */
export const getThreadChangeVersion = (
  mx: MatrixClient,
  roomId: string,
  threadRootId: string
): number => (canTrackSignals(mx) ? getClientSignals(mx).version(roomId, threadRootId, true) : 0);

/**
 * Calls `onChange` each time the room hears what any of its threads' signals are read again for,
 * so a view that shows one thread's signals can follow them. Returns the unsubscribe.
 */
export const subscribeRoomSignals = (
  mx: MatrixClient,
  roomId: string,
  onChange: () => void
): (() => void) => {
  if (!canTrackSignals(mx)) return () => {};
  const { listeners } = getClientSignals(mx);
  const roomListeners = listeners.get(roomId) ?? new Set();
  roomListeners.add(onChange);
  listeners.set(roomId, roomListeners);
  return () => {
    roomListeners.delete(onChange);
    if (roomListeners.size === 0 && listeners.get(roomId) === roomListeners) {
      listeners.delete(roomId);
    }
  };
};

/** A row observes its thread content; a board observes room content and checks each thread. */
export const useThreadSignalsVersion = (
  mx: MatrixClient,
  roomId?: string,
  threadRootId?: string
): number => {
  // Opening a thread emits timeline, edit and decryption events one by one. Keep versions
  // current, but don't synchronously lay out the entire Compact board for each event.
  const refreshBoard = useThrottle((notify: () => void) => notify(), { immediate: true });
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!roomId || !canTrackSignals(mx)) return () => {};
      const batch = !threadRootId && mx.getRoom(roomId)?.hasEncryptionStateEvent();
      return subscribeRoomSignals(mx, roomId, batch ? () => refreshBoard(listener) : listener);
    },
    [mx, roomId, threadRootId, refreshBoard]
  );
  const snapshot = useCallback(
    () =>
      roomId && canTrackSignals(mx) ? getClientSignals(mx).version(roomId, threadRootId, true) : 0,
    [mx, roomId, threadRootId]
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
};
