import {
  Direction,
  EventStatus,
  EventType,
  type IEvent,
  type MatrixClient,
  MatrixEvent,
  NotificationCountType,
  ReceiptType,
  RelationType,
  type Room,
} from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { inMainTimelineForReceipt } from 'matrix-js-sdk/lib/client';
import { hasLoadedFirstThreadPage } from '../event-store/sdk/threadBootstrapSdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import {
  getBundledThreadPreviews,
  getRootThreadBundle,
} from '../event-store/threads/threadBundledPreviews';
import { resolveThreadRootRevision } from '../event-store/threads/threadRecord';
import { threadEditRevision } from '../event-store/threads/threadRevision';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { isVisibleThreadReplyEvent } from '../event-store/threads/threadUtils';
import { abortDeadline } from '../lib/combineAbortSignals';
import { isRecord } from '../lib/isRecord';
import { matchesEnum } from '../lib/matchesEnum';
import { untilAborted } from '../lib/mindroomRequestError';
import { isClientClosed } from '../matrix/client/closeClient';
import { getRetainedThreadSummaryReply } from '../matrix/client/unopenedThreadEdits';
import { getShallowSerializedReplacementEvent } from '../matrix/editEvent';
import { getMainTimelineReadTs } from '../matrix/mainTimelineRead';
import { hasOwnTerminalStreamMetadata } from '../matrix/protocol/aiRun';
import { isFoldedSecretRequestEvent } from '../matrix/protocol/secretRequestPreview';
import {
  isSilentScheduledEvent,
  isSilentScheduledRawEvent,
} from '../matrix/protocol/silentScheduleRun';
import { isThreadLinkMarker } from '../matrix/protocol/threadLinks';
import { isThreadSummaryContent, isUndecrypted } from '../matrix/protocol/threadSummary';
import { exactThreadReceiptState, setThreadReceiptFailed } from '../matrix/receiptReadTs';
import { confirmedReceiptTarget, threadTargetLookup } from '../matrix/receiptTargets';
import { getThreadRootReadAction } from '../matrix/room';
import { forgetReadThreadRoots, rememberSeenThreadRoot } from '../matrix/seenThreadRoots';
import { sendOwnReceipt } from '../matrix/state/roomToUnread';
import { rememberThreadReceiptTargets } from '../matrix/threadReceiptTargets';
import { threadReplyKeys, threadReplyWire } from '../matrix/threadReplyWire';

const receiptTypeFor = (hideActivity: boolean): ReceiptType =>
  hideActivity ? ReceiptType.ReadPrivate : ReceiptType.Read;

/** Only events the server has accepted can take a receipt. */
const isConfirmed = (event: MatrixEvent | undefined): event is MatrixEvent => {
  if (!event || !isConfirmedMatrixEventId(event.getId())) return false;
  const status = event.status;
  return (
    (status === null || status === undefined || status === EventStatus.SENT) &&
    !isThreadLinkMarker(event)
  );
};

/** The newer of two events; on equal timestamps, `preferred`. */
const newer = (
  current: MatrixEvent | undefined,
  preferred: MatrixEvent | undefined
): MatrixEvent | undefined => {
  if (!current) return preferred;
  if (!preferred) return current;
  return preferred.getTs() >= current.getTs() ? preferred : current;
};

const isConfirmedReply = (event: MatrixEvent, room: Room): boolean =>
  isConfirmed(event) && isVisibleThreadReplyEvent(event, room);

const isConfirmedUnreadReply: typeof isConfirmedReply = (event, room) =>
  isConfirmed(event) && isUnreadWorthyReply(event, room);

/**
 * The edit that finished a reply streamed in a thread. The server counts the finished reply as
 * new, so a receipt must reach it; earlier edits of the stream need none, and an edit of the root
 * belongs to the main timeline.
 */
const isConfirmedFinishingEdit = (event: MatrixEvent): boolean =>
  isConfirmed(event) &&
  event.isRelation(RelationType.Replace) &&
  !!event.threadRootId &&
  !inMainTimelineForReceipt(event) &&
  hasOwnTerminalStreamMetadata(event.getContent());

/** The confirmed edit that finished `reply` (`getFinishingEdit`). */
const finishingEditOf = (reply: MatrixEvent, thread: Thread): MatrixEvent | undefined => {
  const edit = getFinishingEdit(reply, thread);
  return isConfirmed(edit) ? edit : undefined;
};

/** The latest known activity for an explicit whole-thread read, including bundled finishes. */
const latestThreadReply = (thread: Thread): MatrixEvent | undefined => {
  const { room } = thread;
  const events = thread.events ?? [];
  const loaded = events.findLast(
    (event) => isConfirmedReply(event, room) || isConfirmedFinishingEdit(event)
  );
  const summary = thread.replyToEvent ?? undefined;
  // Don't move back to a summary already in the loaded stream, even if its timestamp is skewed.
  const hasSummary =
    summary &&
    isConfirmedReply(summary, room) &&
    !events.some((event) => event.getId() === summary.getId());
  const tail = hasSummary ? newer(loaded, summary) : loaded;
  let latest =
    tail && isConfirmedReply(tail, room) ? newer(tail, finishingEditOf(tail, thread)) : tail;
  for (const event of summary ? [...events, summary] : events) {
    if (event === tail) continue;
    const finish = isConfirmedReply(event, room)
      ? finishingEditOf(event, thread)
      : isConfirmedFinishingEdit(event)
        ? event
        : undefined;
    // An earlier reply's finish only wins if newer than the tail (not merely tied).
    latest = newer(finish, latest);
  }
  return latest;
};

/** Add receipt candidates without changing how any SDK copy contributes its own finish. */
const wholeThreadTail = (room: Room, thread: Thread, sdkTail = latestThreadReply(thread)) => {
  const { id: rootId, replyToEvent: summary } = thread;
  const root = resolveThreadRootRevision(room, rootId)?.event;
  const bundled = getBundledThreadPreviews(room, root).reply;
  const id = bundled?.getId();
  if (!id || !bundled || !isConfirmedReply(bundled, room)) return { target: sdkTail };
  const sdkCopy =
    thread.events?.find((event) => event.getId() === id) ??
    (summary?.getId() === id ? summary : undefined);
  if (sdkCopy ? sdkCopy.getSender() !== bundled.getSender() : hasLoadedFirstThreadPage(thread))
    return { target: sdkTail };

  let target = sdkTail;
  let parent: MatrixEvent | undefined;
  const coldCopy = sdkCopy ? undefined : room.findEventById(id);
  for (const reply of [bundled, coldCopy]) {
    if (!reply || reply.threadRootId !== rootId || reply.getSender() !== bundled.getSender())
      continue;
    if (!isConfirmedReply(reply, room)) continue;
    if (!sdkCopy && newer(reply, target) === reply) {
      target = reply;
      parent = reply;
    }
    const finish = finishingEditOf(reply, thread);
    if (!finish || !threadEditRevision(room, id, reply.getSender(), finish, reply.getType()))
      continue;
    // Keep SDK ties except that a finish advances its own reply, even at the same timestamp.
    if ((target?.getId() === id ? newer(target, finish) : newer(finish, target)) === finish) {
      target = finish;
      parent = reply;
    }
  }
  return { target, parent };
};

const send = (promise: Promise<unknown> | undefined): Promise<void> =>
  Promise.resolve(promise).then(
    () => undefined,
    // A receipt that fails to send leaves its thread unread (`sendThreadReceipt`) for the next
    // read to send again; it is never worth an error.
    () => undefined
  );

/**
 * Reads that are asked for together share one: a sync adds its events one by one and each arrival
 * asks to read the room, so a limited sync of ten events asked for ten receipts at once. The
 * shared read runs once the current task is over, on what the room holds then.
 */
const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const readMainTimeline = async (
  mx: MatrixClient,
  roomId: string,
  hideActivity: boolean
): Promise<void> => {
  const room = mx.getRoom(roomId);
  const events = room?.getLiveTimeline().getEvents() ?? [];
  // An edit or reaction belongs where its target does: one whose target is a thread reply, or is
  // not loaded and may be one, would make the server refuse a main receipt.
  const byId = new Map(events.map((event) => [event.getId(), event]));
  const relatesToMain = (event: MatrixEvent) => {
    const targetId = event.relationEventId;
    if (!targetId) return true;
    const relatedTo = byId.get(targetId);
    return !!relatedTo && inMainTimelineForReceipt(relatedTo);
  };
  const target = events.findLast(
    (event) => isConfirmed(event) && inMainTimelineForReceipt(event) && relatesToMain(event)
  );
  if (!room || !target) return;
  const userId = mx.getUserId();
  // A receipt never moves back: none on an event at or before the reader's receipt, nor, while
  // the receipt's event is not loaded (a reload restores the room in steps), on one sent before
  // the receipt was.
  const readUpTo = userId ? room.getEventReadUpTo(userId) : null;
  const readIndex = readUpTo ? events.findIndex((event) => event.getId() === readUpTo) : -1;
  if (readIndex >= events.indexOf(target)) return;
  if (readIndex === -1 && userId && target.getTs() <= getMainTimelineReadTs(room, userId)) return;
  await send(
    sendOwnReceipt(() =>
      mx.sendReceipt(target, receiptTypeFor(hideActivity), { thread_id: MAIN_ROOM_TIMELINE })
    )
  );
};

const queuedMainReads = new WeakMap<MatrixClient, Map<string, Promise<void>>>();

/**
 * Reads the room's main timeline: a `main` receipt on its newest event outside threads, unless
 * the reader's receipt is on it or after it already. Thread replies stay unread. Calls for a
 * room in the same task send one receipt.
 */
export const markMainTimelineAsRead = (
  mx: MatrixClient,
  roomId: string,
  hideActivity: boolean
): Promise<void> => {
  const queued = queuedMainReads.get(mx) ?? new Map<string, Promise<void>>();
  queuedMainReads.set(mx, queued);
  const waiting = queued.get(roomId);
  if (waiting) return waiting;
  const read = nextTask().then(() => {
    queued.delete(roomId);
    return readMainTimeline(mx, roomId, hideActivity);
  });
  queued.set(roomId, read);
  return read;
};

const fetchNewestRelation = async (
  mx: MatrixClient,
  roomId: string,
  parentId: string,
  relationType: RelationType
): Promise<MatrixEvent | undefined> => {
  try {
    const response = await mx.fetchRelations(roomId, parentId, relationType, null, {
      dir: Direction.Backward,
      limit: 1,
    });
    const raw = response.chunk[0];
    return raw ? mx.getEventMapper()(raw) : undefined;
  } catch {
    return undefined;
  }
};

/** The server's newest reply in the thread, or the edit that finished it when it was streamed. */
const fetchThreadTail = async (
  mx: MatrixClient,
  roomId: string,
  rootId: string
): Promise<{ target: MatrixEvent; reply: MatrixEvent } | undefined> => {
  const reply = await fetchNewestRelation(mx, roomId, rootId, RelationType.Thread);
  const replyId = reply?.getId();
  if (!reply || !replyId) return undefined;
  // The server bundles the reply's newest edit with it; only without one is it asked for.
  const bundled = getFinishingEdit(reply);
  if (bundled) return { target: bundled, reply };
  const edit = await fetchNewestRelation(mx, roomId, replyId, RelationType.Replace);
  return {
    target:
      edit && hasOwnTerminalStreamMetadata(edit.getContent())
        ? (newer(reply, edit) ?? reply)
        : reply,
    reply,
  };
};

/**
 * `event` as the SDK needs it for a receipt in room `roomId`: the SDK builds the request path from
 * the event's room, and an edit the server bundles with its reply carries none.
 */
const inRoom = (event: MatrixEvent, roomId: string): MatrixEvent =>
  event.getRoomId() === roomId ? event : new MatrixEvent({ ...event.event, room_id: roomId });

/**
 * `event` as the SDK needs it for a receipt in thread `rootId` of room `roomId` (`inRoom`): the
 * SDK also sets the receipt's `thread_id` from the event's own thread. An edit fetched from the
 * server or bundled with its reply has none, so its receipt would go to the main timeline, which
 * the server refuses for an edit of a thread reply.
 */
const forThreadReceipt = (event: MatrixEvent, roomId: string, rootId: string): MatrixEvent => {
  if (event.threadRootId === rootId && event.getRoomId() === roomId) return event;
  const copy = new MatrixEvent({ ...event.event, room_id: roomId });
  copy.setThreadId(rootId);
  return copy;
};

/** The SDK echoes the receipt before the server answers; a failed request takes that read back. */
const sendThreadReceipt = async (
  mx: MatrixClient,
  room: Room,
  rootId: string,
  event: MatrixEvent,
  hideActivity: boolean,
  parent?: MatrixEvent
) => {
  if (isClientClosed(mx)) return;
  const type = receiptTypeFor(hideActivity);
  const userId = mx.getUserId();
  if (userId) {
    const raw = confirmedReceiptTarget(event);
    const find = threadTargetLookup(room.getThread?.(rootId), (id) =>
      confirmedReceiptTarget(parent?.getId() === id ? parent : room.findEventById?.(id))
    );
    rememberThreadReceiptTargets(userId, room.roomId, [
      {
        threadId: rootId,
        raw,
        find,
        alreadyHeld: !!raw && raw === room.findEventById?.(event.getId() ?? '')?.event,
      },
    ]);
  }
  const eventId = event.getId() ?? '';
  setThreadReceiptFailed(mx, room, eventId, false);
  try {
    await mx.sendReceipt(forThreadReceipt(event, room.roomId, rootId), type, { thread_id: rootId });
  } catch (error) {
    setThreadReceiptFailed(mx, room, eventId, true);
    throw error;
  }
};

/**
 * Whether the reader's receipt in the thread, public or private, already reads `target`: it names
 * `target`, an event after it in the thread, or the edit that finished it. A receipt never moves
 * back, so none is sent then, though timestamps may tie.
 */
const threadReceiptReads = (
  room: Room,
  thread: Thread,
  userId: string | null,
  target: MatrixEvent,
  parent?: MatrixEvent
) => {
  const targetId = target.getId();
  if (!targetId) return true;
  if (!userId) return false;
  const finish = getFinishingEdit(target, thread);
  const { readPositions } = exactThreadReceiptState(room, userId, thread.id, {
    thread,
    knownEvents: [target, parent, finish],
    includeUnresolvedUnthreaded: false,
  });
  const events = thread.events ?? [];
  const position = (id: string | undefined) => events.findIndex((event) => event.getId() === id);
  const targetPosition = position(targetId);
  const finishId = finish?.getId();
  for (const [id, ts] of readPositions) {
    if (id && (id === targetId || id === finishId)) return true;
    const readPosition = position(id);
    if (
      targetPosition >= 0 && readPosition >= 0 ? readPosition > targetPosition : ts > target.getTs()
    )
      return true;
  }
  return false;
};

/** Only a receipt reaching the known live tail can clear the whole thread's counts. */
const receiptReachesKnownTail = (
  thread: Thread,
  target: MatrixEvent,
  loadedTail?: readonly MatrixEvent[],
  source?: 'classic'
): boolean => {
  const { room } = thread;
  const classic = source === 'classic';
  const isReply = classic ? isConfirmedUnreadReply : isConfirmedReply;
  const isLater = (event: MatrixEvent | undefined) =>
    !!event && event.getId() !== target.getId() && event.getTs() >= target.getTs();
  const follows = (event: MatrixEvent | null | undefined, bundled = false) => {
    if (!event) return false;
    if (!isReply(event, room)) return isConfirmedFinishingEdit(event) && isLater(event);
    const id = event.getId();
    if (id !== target.relationEventId && isLater(event)) return true;
    const finish = finishingEditOf(event, thread);
    return (
      !!finish &&
      isLater(finish) &&
      (!bundled ||
        (!!id && !!threadEditRevision(room, id, event.getSender(), finish, event.getType())))
    );
  };
  if (
    !loadedTail ||
    loadedTail.some((event) => follows(event)) ||
    thread.events?.some((event) => follows(event)) ||
    follows(thread.replyToEvent)
  )
    return false;
  if (!classic) return true;
  if (follows(getRetainedThreadSummaryReply(thread))) return false;
  // A fresh listing can know replies before repair puts them in an already initialized thread.
  const root = resolveThreadRootRevision(room, thread.id)?.event;
  const rootBundle = getRootThreadBundle(root);
  const listing = thread.serverThreadSummary;
  const followsBundledReply = (bundle: unknown, serverListing: boolean) =>
    isRecord(bundle) &&
    threadReplyKeys.some((key) => {
      const wire = threadReplyWire(room, thread, bundle[key]);
      if (!wire) return false;
      const { raw, copies } = wire;
      if (matchesEnum(raw.type, EventType.RoomMessageEncrypted)) {
        // The opaque standard slot proves only an unseen reply, never an edit or a target.
        return (
          serverListing &&
          key === 'latest_event' &&
          raw.event_id !== target.getId() &&
          raw.event_id !== target.relationEventId &&
          !loadedTail.some((row) => row.getId() === raw.event_id) &&
          raw.origin_server_ts > target.getTs() &&
          !isSilentScheduledRawEvent(raw, room) &&
          !copies.some(
            (copy) =>
              copy &&
              (isSilentScheduledEvent(copy, room) ||
                (!isUndecrypted(copy) &&
                  (isThreadLinkMarker(copy) ||
                    !isUnreadWorthyReply(copy, room) ||
                    isFoldedSecretRequestEvent(copy, room.myUserId, room))))
          )
        );
      }
      if (isThreadSummaryContent(raw.content)) return false;
      const reply = new MatrixEvent({ ...raw, room_id: room.roomId });
      const edit = getShallowSerializedReplacementEvent(reply);
      if (edit) {
        if (threadEditRevision(room, raw.event_id, raw.sender, edit, raw.type))
          reply.makeReplaced(edit);
        else {
          const relations = { ...reply.getUnsigned()['m.relations'] };
          delete relations['m.replace'];
          reply.setUnsigned({ ...reply.getUnsigned(), 'm.relations': relations });
        }
      }
      return !isFoldedSecretRequestEvent(reply, room.myUserId, room) && follows(reply, true);
    });
  return !(
    followsBundledReply(listing, true) ||
    (rootBundle !== listing && followsBundledReply(rootBundle, false))
  );
};

/** Read exactly the finish the reader saw, without picking a different reply from the tail. */
export const markThreadFinishAsRead = async (
  mx: MatrixClient,
  thread: Thread,
  finish: MatrixEvent,
  hideActivity: boolean,
  loadedTail?: readonly MatrixEvent[]
): Promise<void> => {
  const userId = mx.getUserId();
  if (!userId || finish.getSender() === userId || !isConfirmed(finish)) return;
  // Let the viewport's layout/scroll update complete before emitting the local receipt echo.
  await Promise.resolve();
  const parent =
    loadedTail?.find((event) => event.getId() === finish.relationEventId) ??
    thread.replyToEvent ??
    undefined;
  if (threadReceiptReads(thread.room, thread, userId, finish, parent)) return;

  const sendFinish = () =>
    sendThreadReceipt(mx, thread.room, thread.id, finish, hideActivity, parent);
  await send(
    receiptReachesKnownTail(thread, finish, loadedTail) ? sendOwnReceipt(sendFinish) : sendFinish()
  );
};

/**
 * Reads the root of an opened thread, which belongs to the main timeline: a main receipt once
 * nothing else there is unread, else a record on this device (see `getThreadRootReadAction`).
 * Never an unthreaded receipt, which would read every thread.
 */
const markThreadRootAsRead = async (
  mx: MatrixClient,
  room: Room,
  rootId: string,
  hideActivity: boolean
): Promise<void> => {
  const userId = mx.getUserId();
  const root = room.findEventById(rootId) ?? room.getThread(rootId)?.rootEvent;
  if (!userId || !isConfirmed(root)) return;
  const action = getThreadRootReadAction(mx, room, root);
  if (action === 'seen') {
    rememberSeenThreadRoot(userId, room.roomId, root, getMainTimelineReadTs(room, userId));
  } else if (action === 'receipt') {
    await markMainTimelineAsRead(mx, room.roomId, hideActivity);
    // The receipt's local echo moved the read time past the roots seen before.
    forgetReadThreadRoots(userId, room.roomId, getMainTimelineReadTs(room, userId));
  }
};

/**
 * What a view that renders the thread's `shown` events has read: the newest reply among them, or
 * a finishing edit of that reply or the render tail. A view that renders no reply has read none.
 */
const reachedReply = (
  shown: readonly MatrixEvent[],
  thread: Thread | null,
  room: Room
): MatrixEvent | undefined => {
  const last = shown.findLastIndex((event) => isConfirmedReply(event, room));
  const renderTail = shown[last];
  if (!renderTail || !thread) return renderTail;

  let reply = renderTail;
  // Advance only to a tied, shown reply the SDK orders later; otherwise keep render order.
  for (let i = last - 1; i >= 0; i -= 1) {
    const candidate = shown[i]!;
    if (candidate.getTs() !== reply.getTs()) break;
    const replyId = reply.getId();
    const candidateId = candidate.getId();
    if (
      replyId &&
      candidateId &&
      isConfirmedReply(candidate, room) &&
      (thread.timelineSet?.compareEventOrdering(replyId, candidateId) ?? 0) < 0
    ) {
      reply = candidate;
    }
  }
  const target = newer(reply, finishingEditOf(reply, thread));
  // Changing the reply on a tie must not skip a strictly newer finish on the render tail.
  return reply === renderTail ? target : newer(finishingEditOf(renderTail, thread), target);
};

/**
 * Reads one thread: its root (`markThreadRootAsRead`), then a receipt scoped to the thread on its
 * newest reply or the edit that finished one (`latestThreadReply`), or on `seen`, an event of the
 * thread the reader saw arrive, when that is newer. When the SDK's thread model knows neither, the
 * server's latest reply is fetched. A reply the user already read gets no new receipt. With
 * `shown`, the thread's events the reader's view renders, the receipt reads up to the newest
 * reply among them only (`reachedReply`): the thread model can know replies not rendered yet.
 */
export const markThreadAsRead = async (
  mx: MatrixClient,
  roomId: string,
  rootId: string,
  hideActivity: boolean,
  seen?: MatrixEvent,
  shown?: readonly MatrixEvent[]
): Promise<void> => {
  // A thread still being created has nothing the server could acknowledge.
  if (!isConfirmedMatrixEventId(rootId)) return;
  const room = mx.getRoom(roomId);
  if (!room) return;
  // What the reader has seen is taken now: an edit that arrives while the root is read was not.
  const thread = room.getThread(rootId);
  const sdkTail = thread && !shown ? latestThreadReply(thread) : undefined;
  const tail = thread && !shown ? wholeThreadTail(room, thread, sdkTail) : undefined;
  const known = newer(tail?.target, isConfirmed(seen) ? seen : undefined);
  const shownTarget = shown ? reachedReply(shown, thread, room) : undefined;
  // The root first, so views that update on the thread receipt find the root read too.
  await markThreadRootAsRead(mx, room, rootId, hideActivity);
  const fetched = !shown && !known ? await fetchThreadTail(mx, roomId, rootId) : undefined;
  const target = shown
    ? shownTarget
    : (known ??
      fetched?.target ??
      room
        .getLiveTimeline()
        .getEvents()
        .findLast((event) => isConfirmedReply(event, room) && event.threadRootId === rootId));
  const targetId = target?.getId();
  if (!target || !targetId || !isConfirmed(target)) return;
  const current = shown ? thread : room.getThread(rootId);
  const parent =
    fetched?.reply ??
    shown?.find((event) => event.getId() === target.relationEventId) ??
    (target === tail?.target ? tail.parent : undefined) ??
    sdkTail;
  if (current && threadReceiptReads(room, current, mx.getUserId(), target, parent)) return;
  const sendTarget = () => sendThreadReceipt(mx, room, rootId, target, hideActivity, parent);
  // Keep the click target, but avoid clearing counts for activity that arrived while it sent.
  const liveTail = !shown && current ? wholeThreadTail(room, current).target : undefined;
  const reachesTail = shown
    ? !current || receiptReachesKnownTail(current, target, shown)
    : !liveTail || liveTail.getTs() <= target.getTs();
  await send(reachesTail ? sendOwnReceipt(sendTarget) : sendTarget());
};

const readShownThreadReplies = async (
  mx: MatrixClient,
  roomId: string,
  shown: MatrixEvent[],
  hideActivity: boolean
): Promise<void> => {
  const room = mx.getRoom(roomId);
  if (!room) return;
  const byThread = new Map<string, { rows: MatrixEvent[]; seen: MatrixEvent }>();
  shown.forEach((event) => {
    const rootId = event.threadRootId;
    if (!rootId || !isConfirmedMatrixEventId(rootId)) return;
    if (!isConfirmedReply(event, room) && !isConfirmedFinishingEdit(event)) return;
    const group = byThread.get(rootId) ?? { rows: [], seen: event };
    byThread.set(rootId, group);
    group.rows.push(event);
    group.seen = newer(group.seen, event) ?? event;
  });
  const userId = mx.getUserId();
  await Promise.all(
    [...byThread].map(async ([rootId, { rows, seen }]) => {
      const thread = room.getThread(rootId);
      const target =
        thread && !seen.isRelation(RelationType.Replace)
          ? (newer(seen, finishingEditOf(seen, thread)) ?? seen)
          : seen;
      const parent = shown.find((event) => event.getId() === target.relationEventId);
      if (thread && threadReceiptReads(room, thread, userId, target, parent)) return;
      const sendTarget = () => sendThreadReceipt(mx, room, rootId, target, hideActivity, parent);
      const reachesTail = thread && receiptReachesKnownTail(thread, target, rows, 'classic');
      await send(reachesTail ? sendOwnReceipt(sendTarget) : sendTarget());
    })
  );
};

const queuedShownReplies = new WeakMap<
  MatrixClient,
  Map<string, { shown: MatrixEvent[]; read: Promise<void> }>
>();

/**
 * Reads the threads of replies the reader saw outside them (the classic view shows replies among
 * the room's rows): each thread up to its newest reply in `shown`, or the edit that finished that
 * reply, with a receipt scoped to the thread, unless the reader's receipt there already reads it.
 * An edit in `shown` that finished a reply counts as that reply read to its end. The roots are
 * main timeline rows and are read with the main timeline. Calls for a room in the same task
 * share their replies and send one receipt per thread.
 */
export const markShownThreadRepliesAsRead = (
  mx: MatrixClient,
  roomId: string,
  shown: MatrixEvent[],
  hideActivity: boolean
): Promise<void> => {
  const queued =
    queuedShownReplies.get(mx) ?? new Map<string, { shown: MatrixEvent[]; read: Promise<void> }>();
  queuedShownReplies.set(mx, queued);
  const waiting = queued.get(roomId);
  if (waiting) {
    waiting.shown.push(...shown);
    return waiting.read;
  }
  const batch = [...shown];
  const read = nextTask().then(() => {
    queued.delete(roomId);
    return readShownThreadReplies(mx, roomId, batch, hideActivity);
  });
  queued.set(roomId, { shown: batch, read });
  return read;
};

const latestRoomEvent = (room: Room): MatrixEvent | undefined => {
  let latest: MatrixEvent | undefined = room.getLiveTimeline().getEvents().findLast(isConfirmed);
  room.getThreads().forEach((thread) => {
    // A thread's tail wins a tie with a main event: it is what the room still shows as unread.
    latest = newer(latest, latestThreadReply(thread));
  });
  return latest;
};

const fetchLatestRoomEvent = async (
  mx: MatrixClient,
  roomId: string
): Promise<{ ok: true; event: MatrixEvent | undefined } | { ok: false }> => {
  if (typeof mx.createMessagesRequest !== 'function') return { ok: true, event: undefined };
  const deadline = abortDeadline(9_000);
  try {
    const map = mx.getEventMapper?.() ?? ((raw: Partial<IEvent>) => new MatrixEvent(raw));
    // The explicit unthreaded read still needs to reach unloaded activity behind quiet metadata.
    let from: string | null = null;
    const visited = new Set<string>();
    while (!deadline.signal.aborted) {
      const request: ReturnType<MatrixClient['createMessagesRequest']> = mx.createMessagesRequest(
        roomId,
        from,
        from ? 30 : 1,
        Direction.Backward
      );
      // eslint-disable-next-line no-await-in-loop
      const { chunk, end } = await untilAborted(request, deadline.signal);
      for (const event of chunk ?? []) {
        const candidate = map(event);
        if (isConfirmed(candidate)) return { ok: true, event: candidate };
      }
      if (!from && !end && !chunk?.length) return { ok: true, event: undefined };
      if (!end || visited.has(end)) break;
      visited.add(end);
      from = end;
    }
  } catch {
    // An unavailable room head cannot justify clearing all local counts.
  } finally {
    deadline.stop();
  }
  return { ok: false };
};

/**
 * Reads the whole room, threads included, with an unthreaded receipt. Check the server's newest
 * event when unread counts may come from events the client hasn't loaded.
 */
export const markRoomAndThreadsAsRead = async (
  mx: MatrixClient,
  roomId: string,
  hideActivity: boolean
): Promise<void> => {
  const room = mx.getRoom(roomId);
  if (!room) return;
  const localLatest = latestRoomEvent(room);
  const userId = mx.getUserId();
  const needsServerHead =
    !localLatest ||
    (room.hasThreadUnreadNotification?.() ?? false) ||
    (((room.getUnreadNotificationCount?.(NotificationCountType.Total) ?? 0) > 0 ||
      (room.getUnreadNotificationCount?.(NotificationCountType.Highlight) ?? 0) > 0) &&
      !!userId &&
      localLatest.getTs() <= getMainTimelineReadTs(room, userId));
  const remote = needsServerHead ? await fetchLatestRoomEvent(mx, roomId) : undefined;
  const latestLocal = needsServerHead ? latestRoomEvent(room) : localLatest;
  // A live event can arrive during the lookup. The server head wins a tie with a local event.
  const target = newer(latestLocal, remote?.ok ? remote.event : undefined);
  if (!target) return;
  const sendReceipt = () =>
    mx.sendReadReceipt(inRoom(target, roomId), receiptTypeFor(hideActivity), true);
  try {
    await (remote?.ok === false ? sendReceipt() : sendOwnReceipt(sendReceipt));
  } catch {
    // The SDK echoes even a failed receipt locally. Keep the seen roots for the next reload.
    return;
  }
  if (userId) forgetReadThreadRoots(userId, roomId, target.getTs());
};
