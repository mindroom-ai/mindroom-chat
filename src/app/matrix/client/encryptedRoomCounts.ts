import {
  ClientEvent,
  Direction,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  NotificationCountType,
  RelationType,
  RoomEvent,
  SyncState,
  type EventTimeline,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../../lib/isRecord';
import {
  exactThreadReceiptState,
  isAfterThreadReceipt,
  onReceiptProofHydrated,
  type ThreadReceiptState,
} from '../receiptReadTs';
import { getMainTimelineReadTs } from '../mainTimelineRead';
import { isSilentScheduledEvent } from '../protocol/silentScheduleRun';
import { isThreadLinkMarker } from '../protocol/threadLinks';
import { subscribeAgentTrust } from '../protocol/agentTrustStore';
import { hasThreadActivity, threadActivityOrder } from '../threadTailCoverage';
import { watchRoomThreads } from '../watchRoomThreads';
import { isClientClosed } from './closeClient';
import { getFinishingEdit, isStreamedReply } from './syncedEdits';

// The server cannot read an encrypted event, so in an encrypted room the SDK takes the server's
// unread count only when it is 0 and otherwise counts each event itself as it decrypts. Counting
// by decryption went wrong for MindRoom in several ways (L5-F012, P2-e2ee-F001, P2-lane2-F005):
// it never counted an agent's finished reply (the server counts its terminal edit), counted
// streaming edits and replies that still stream (the server counts neither), took no receipt on
// an edit as reading it, skipped events that decrypted before their thread existed, and kept what
// it had counted once: two devices of one account showed different counts, and a room read on
// another device came back unread after a reload.
//
// So the client counts an encrypted room again from what it holds whenever that changes, by the
// server's rules (mindroom-tuwunel): a context (the main timeline or a thread) counts the events
// after the user last read it that the push rules notify for. Reading is a receipt in the context
// up to the event it names (mindroom-tuwunel #140: an older receipt leaves the events after its
// event unread), an unthreaded receipt (it reads every context), an event of the user's own in the
// context (mindroom-tuwunel #139: one in a thread reads that thread, any other the main timeline;
// a state event reads nothing), or the user's own join, which reads the whole room. A reply that
// streams counts as
// one message once its terminal edit arrives, at that edit's time; the reply's first event, its
// other edits and reactions count as nothing. The thread's title notice counts on the server,
// whose push rules cannot read it, but not here, where they can (design decision #17).
//
// The client can count a context only from the events it holds after the read point. After a sync
// gap (a `limited` sync: a device offline for a while, a fresh sign-in, a reload whose saved sync
// starts after the gap) it holds the newest events only, and counted 20 of 25 messages, or nothing
// for an agent's finished reply whose first message came before the gap (P3-e2ee-F001, F002, F003,
// P3-lane5-F002). So a context whose read point is older than what the device holds takes the
// server's count instead, less the events it holds there that the server counts only because it
// cannot read them (title notices; a device without the keys cannot tell them from messages, and
// shows the server's count). The SDK keeps the server's count of an encrypted room only when it
// is 0; its patch keeps every sync's counts on the room (`serverUnreadNotifications`). A sync sets
// them before it announces the room's events, which count the room again.

/** Relations that never count as unread messages of their own. */
const UNCOUNTED_RELATIONS: ReadonlySet<string> = new Set([
  RelationType.Replace,
  RelationType.Annotation,
]);

type Counts = { total: number; highlight: number };

/** Counts as the server sends them (`unread_notifications`); one it leaves out is 0. */
const serverCountsOf = (
  counts: { notification_count?: number; highlight_count?: number } | undefined
): Counts | undefined =>
  counts && { total: counts.notification_count ?? 0, highlight: counts.highlight_count ?? 0 };

/**
 * Since when `timeline` holds every event of its context: from its first event on, or from the
 * context's start when nothing is before it.
 */
const heldSince = (timeline: EventTimeline): number =>
  timeline.getPaginationToken(Direction.Backward) === null
    ? -Infinity
    : (timeline.getEvents()[0]?.getTs() ?? Infinity);

const relationOf = (event: MatrixEvent): Record<string, unknown> | undefined => {
  // Relations stay unencrypted, so the wire content has them before decryption too.
  const relation: unknown = event.getWireContent()['m.relates_to'];
  return isRecord(relation) ? relation : undefined;
};

/** Whether the server counts `event` as a message of its own. */
const isCountedEvent = (event: MatrixEvent, userId: string): boolean => {
  if (
    event.getSender() === userId ||
    event.isRedacted() ||
    event.isState() ||
    isThreadLinkMarker(event)
  )
    return false;
  const relationType = relationOf(event)?.rel_type;
  return !(typeof relationType === 'string' && UNCOUNTED_RELATIONS.has(relationType));
};

const add = (counts: Counts, actions: ReturnType<MatrixClient['getPushActionsForEvent']>) => {
  if (actions?.notify) counts.total += 1;
  if (actions?.tweaks?.highlight) counts.highlight += 1;
};

/**
 * How the push rules take a finished reply: by its final content, once that is readable. The server
 * counts the terminal edit as a message, so one the client cannot read counts as one too (its
 * ciphertext's clear relation would make the push rules take it as an edit, which counts nothing).
 */
const finishedReplyActions = (
  mx: MatrixClient,
  room: Room,
  reply: MatrixEvent,
  edit: MatrixEvent
): ReturnType<MatrixClient['getPushActionsForEvent']> => {
  const finished: unknown = edit.isDecryptionFailure()
    ? undefined
    : edit.getContent()['m.new_content'];
  if (!isRecord(finished)) return { notify: true, tweaks: {} };
  const content = { ...finished };
  delete content['m.relates_to'];
  return mx.getPushActionsForEvent(
    new MatrixEvent({
      type: EventType.RoomMessage,
      room_id: room.roomId,
      sender: reply.getSender(),
      event_id: edit.getId(),
      origin_server_ts: edit.getTs(),
      content,
    })
  );
};

/**
 * The unread events of one context, newest first, by the rules above; `serverOnly` of them are
 * events the server counts because it cannot read them, which the client reads as not notifying.
 */
const countContext = (
  mx: MatrixClient,
  room: Room,
  events: readonly MatrixEvent[],
  threadId: string | undefined,
  readTs: number,
  userId: string,
  state?: ThreadReceiptState,
  finishFor: (event: MatrixEvent) => MatrixEvent | undefined = getFinishingEdit,
  coverage?: { after: ReturnType<typeof threadActivityOrder>; accounted: Set<string> | undefined }
): Counts & { serverOnly: number } => {
  const counts = { total: 0, highlight: 0, serverOnly: 0 };
  let pastRead = false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.getId() === threadId) continue;
    const silent = isSilentScheduledEvent(event, room);
    const streamed = isStreamedReply(event);
    if (streamed && event.getSender() !== userId) {
      const edit = finishFor(event);
      const editId = edit?.getId();
      const after =
        edit &&
        (coverage && editId
          ? coverage.after(editId, edit.getTs(), event.getId()) === true
          : state
            ? isAfterThreadReceipt(state, event, edit)
            : edit.getTs() > readTs);
      if (edit && after) {
        if (editId) coverage?.accounted?.add(editId);
        if (silent || isSilentScheduledEvent(edit, room)) {
          // The server counts the finishing edit, not the streaming original or other edits.
          if (isCountedEvent(event, userId) && edit.isEncrypted() && !edit.isRedacted())
            counts.serverOnly += 1;
        } else add(counts, finishedReplyActions(mx, room, event, edit));
      }
    }
    // A reply started before readTs can finish after a later event (such as a provisional thread
    // summary notice or follow-up) was read, so keep scanning for streamed replies while stopping
    // non-streamed counting once we reach readTs.
    const ts = event.getTs();
    if (ts < readTs || (!coverage && ts === readTs)) pastRead = true;
    if (pastRead || streamed) continue;
    const id = event.getId();
    if (ts === readTs && (!id || coverage?.after(id, ts) !== true)) continue;
    // A standalone edit has not been accounted for unless its streamed parent used it above.
    if (id && !event.isRelation(RelationType.Replace)) coverage?.accounted?.add(id);
    if (!isCountedEvent(event, userId)) continue;
    if (silent) {
      // The wire marker can identify a silent event even without its decryption key.
      if (event.isEncrypted()) counts.serverOnly += 1;
      continue;
    }
    const actions = mx.getPushActionsForEvent(event);
    add(counts, actions);
    if (!actions?.notify && event.isEncrypted() && !event.isDecryptionFailure())
      counts.serverOnly += 1;
  }
  return counts;
};

/** Sets a context's counts; each change announces itself, so only changes are set. */
const setCounts = (room: Room, threadId: string | undefined, counts: Counts): void => {
  const set = (type: NotificationCountType, value: number) => {
    if (threadId) {
      if (room.getThreadUnreadNotificationCount(threadId, type) !== value) {
        room.setThreadUnreadNotificationCount(threadId, type, value);
      }
    } else if (room.getRoomUnreadNotificationCount(type) !== value) {
      room.setUnreadNotificationCount(type, value);
    }
  };
  set(NotificationCountType.Total, counts.total);
  set(NotificationCountType.Highlight, counts.highlight);
};

/** When the user joined the room, which reads all of it; a profile change reads nothing. */
const ownJoinTsOf = (room: Room, userId: string): number => {
  const member = room.currentState.getStateEvents(EventType.RoomMember, userId);
  const joined = (content: Record<string, unknown> | undefined) => content?.membership === 'join';
  return member && joined(member.getContent()) && !joined(member.getPrevContent())
    ? member.getTs()
    : -Infinity;
};

/** The newest event of the user's own in a context, which reads the context; not its root. */
const ownLastTsIn = (
  room: Room,
  events: readonly MatrixEvent[],
  userId: string,
  threadId?: string
): number => {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event?.getSender() === userId &&
      !isSilentScheduledEvent(event, room) &&
      !isThreadLinkMarker(event) &&
      !event.isState() &&
      event.getId() !== threadId
    ) {
      return event.getTs();
    }
  }
  return -Infinity;
};

export type CountHelpers = {
  countContext: typeof countContext;
  ownJoinTsOf: typeof ownJoinTsOf;
  ownLastTsIn: typeof ownLastTsIn;
};

type Recovery = ReturnType<typeof import('./threadMentionRecovery').recoverThreadMentions>;
type Recover = (
  room: Room,
  threadId: string,
  thread: Thread | undefined,
  unread: boolean,
  eligible: boolean
) => number | undefined;

const recount = (mx: MatrixClient, room: Room, recover: Recover): void => {
  const userId = mx.getUserId();
  if (!userId) return;
  const ownJoinTs = ownJoinTsOf(room, userId);
  // A thread's events come with the room's sync, so a thread holds no more than the room does.
  const roomSince = heldSince(room.getLiveTimeline());
  const count = (events: readonly MatrixEvent[], since: number, thread?: Thread): Counts => {
    const threadId = thread?.id;
    const state = thread && exactThreadReceiptState(room, userId, thread.id, { thread });
    const ownTs = Math.max(ownJoinTs, ownLastTsIn(room, events, userId, threadId));
    const receiptTs = state ? (state.readUpToTs ?? -Infinity) : getMainTimelineReadTs(room, userId);
    const readTs = Math.max(ownTs, receiptTs);
    const fromServer = serverCountsOf(
      threadId ? room.serverThreadUnreadNotifications?.[threadId] : room.serverUnreadNotifications
    );
    const unread = (fromServer?.total ?? 0) > 0;
    const receiptState = ownTs <= receiptTs ? state : undefined;
    const coverage = thread && {
      after: threadActivityOrder(thread, readTs, receiptState?.readPositions),
      accounted: unread && readTs >= since ? new Set<string>() : undefined,
    };
    const local = countContext(
      mx,
      room,
      events,
      threadId,
      readTs,
      userId,
      receiptState,
      undefined,
      coverage
    );
    const recovered =
      threadId && recover(room, threadId, thread, unread, readTs < since && local.highlight === 0);
    // A room history page can make the total local without filling the thread's gap.
    if (recovered) local.highlight = Math.max(local.highlight, recovered);
    // Crossing the back-pagination boundary does not fill a newer gap known to the listing.
    if (
      !fromServer ||
      (readTs >= since &&
        !(
          thread &&
          coverage?.accounted &&
          (local.total < fromServer.total || local.highlight < fromServer.highlight) &&
          hasThreadActivity(
            thread,
            (id, ts, parent) =>
              !coverage.accounted?.has(id) && coverage.after(id, ts, parent) !== false
          )
        ))
    )
      return local;
    return {
      total: Math.max(local.total, fromServer.total - local.serverOnly),
      highlight: Math.max(local.highlight, fromServer.highlight),
    };
  };
  setCounts(room, undefined, count(room.getLiveTimeline().getEvents(), roomSince));
  room.getThreads().forEach((thread) => {
    const since = Math.max(roomSince, heldSince(thread.liveTimeline));
    setCounts(room, thread.id, count(thread.events, since, thread));
  });
  // A thread the server counts of which the device holds nothing.
  Object.entries(room.serverThreadUnreadNotifications ?? {}).forEach(([threadId, counts]) => {
    const fromServer = serverCountsOf(counts);
    if (fromServer && !room.getThread(threadId)) {
      setCounts(room, threadId, fromServer);
      recover(room, threadId, undefined, fromServer.total > 0, true);
    }
  });
};

/**
 * Keeps the unread counts of the client's encrypted rooms in line with the server's rules for the
 * events the client can read; call it before the client starts. Returns a function that stops it.
 */
export const keepEncryptedRoomCounts = (mx: MatrixClient): (() => void) => {
  const queued = new Set<string>();
  const schedule = (roomId: string | undefined) => {
    if (!roomId || queued.has(roomId) || isClientClosed(mx)) return;
    queued.add(roomId);
    queueMicrotask(() => {
      if (!queued.delete(roomId) || isClientClosed(mx)) return;
      const room = mx.getRoom(roomId);
      if (room?.hasEncryptionStateEvent()) recount(mx, room, recover);
    });
  };
  let recovery: Recovery;
  let loading: Promise<void> | undefined;
  let stopped = false;
  // Undefined until a recount finds an unread thread that needs recovery.
  let attempts: number | undefined;
  const loadRecovery = () => {
    if (
      attempts === undefined ||
      attempts >= 3 ||
      loading ||
      stopped ||
      mx.getSyncState() !== SyncState.Syncing
    )
      return;
    attempts += 1;
    loading = import('./threadMentionRecovery')
      .then(({ recoverThreadMentions }) => {
        if (!stopped)
          recovery = recoverThreadMentions(mx, schedule, {
            countContext,
            ownJoinTsOf,
            ownLastTsIn,
          });
      })
      .catch(() => {
        loading = undefined;
      });
  };
  // Room history can cross the read point before the thread's missing replies arrive.
  const threadGaps = new Set<string>();
  const recover: Recover = (room, threadId, thread, unread, eligible) => {
    if (!unread) threadGaps.delete(threadId);
    else if (eligible) threadGaps.add(threadId);
    const hasGap = threadGaps.has(threadId);
    if (hasGap && attempts === undefined) {
      attempts = 0;
      loadRecovery();
    }
    return thread && recovery?.highlight(room, thread, unread, hasGap);
  };
  const previousCounts = new WeakMap<Room, Room['serverThreadUnreadNotifications']>();
  const onSync = () => {
    const rooms = mx.getRooms();
    // A count-only sync can clear a gap before the reader or thread exists.
    if (threadGaps.size) {
      for (const id of threadGaps)
        if (
          !rooms.some(
            (room) => (room.serverThreadUnreadNotifications?.[id]?.notification_count ?? 0) > 0
          )
        )
          threadGaps.delete(id);
    }
    // The SDK may ignore a nonzero encrypted count without emitting an unread event.
    for (const room of rooms) {
      if (!room.hasEncryptionStateEvent()) continue;
      const next = room.serverThreadUnreadNotifications;
      const previous = previousCounts.get(room);
      if (next === previous) continue;
      previousCounts.set(room, next);
      const ids = new Set([...Object.keys(next ?? {}), ...Object.keys(previous ?? {})]);
      for (const id of ids) {
        if (
          (next?.[id]?.notification_count ?? 0) !== (previous?.[id]?.notification_count ?? 0) ||
          (next?.[id]?.highlight_count ?? 0) !== (previous?.[id]?.highlight_count ?? 0)
        ) {
          schedule(room.roomId);
          break;
        }
      }
    }
    loadRecovery();
  };
  const onEvent = (event: MatrixEvent) => schedule(event.getRoomId());
  const onRoomChange = (_event: MatrixEvent, room: Room | undefined) => schedule(room?.roomId);
  const unsubscribeProof = onReceiptProofHydrated(mx, schedule);
  const stopWatchingThreads = watchRoomThreads(mx, {
    onThread: (room, thread) => {
      if ((thread.replyToEvent || thread.serverThreadSummary) && room.hasEncryptionStateEvent())
        schedule(room.roomId);
    },
  });
  const unsubscribeTrust = subscribeAgentTrust((roomId) => {
    if (roomId !== undefined) schedule(roomId);
    else {
      for (const room of mx.getRooms()) {
        if (room.hasEncryptionStateEvent()) schedule(room.roomId);
      }
    }
  }, mx);

  // An event can reach its thread after the sync announced it, so a timeline change counts too.
  mx.on(ClientEvent.Sync, onSync);
  mx.on(ClientEvent.Event, onEvent);
  mx.on(MatrixEventEvent.Decrypted, onEvent);
  mx.on(RoomEvent.Timeline, onEvent);
  mx.on(RoomEvent.Redaction, onRoomChange);
  mx.on(RoomEvent.Receipt, onRoomChange);
  return () => {
    stopped = true;
    recovery?.stop();
    stopWatchingThreads();
    unsubscribeProof();
    unsubscribeTrust();
    queued.clear();
    threadGaps.clear();
    mx.removeListener(ClientEvent.Sync, onSync);
    mx.removeListener(ClientEvent.Event, onEvent);
    mx.removeListener(MatrixEventEvent.Decrypted, onEvent);
    mx.removeListener(RoomEvent.Timeline, onEvent);
    mx.removeListener(RoomEvent.Redaction, onRoomChange);
    mx.removeListener(RoomEvent.Receipt, onRoomChange);
  };
};
