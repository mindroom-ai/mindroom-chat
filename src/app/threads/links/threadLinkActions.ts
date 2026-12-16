import {
  EventType,
  MatrixEvent,
  Method,
  RelationType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import {
  endpointKey,
  threadLinkIndex,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkIndex';
import { getRoomStandaloneRoots } from '../../event-store/threads/roomStandaloneRoots';
import {
  getThreadRootCandidate,
  isVisibleThreadTextMessageEventType,
} from '../../event-store/threads/threadUtils';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { untilAborted } from '../../lib/mindroomRequestError';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { parseMatrixToRoomEvent } from '../../matrix/matrix-to';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';
import { linkRecordContent, MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { getRoomStatePermissions } from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';

export const canWriteThreadLink = (mx: MatrixClient, room: Room | null): room is Room => {
  const userId = mx.getUserId?.();
  if (
    !room ||
    !userId ||
    !isJoinedRoom(room) ||
    room.isSpaceRoom() ||
    room.currentState.getStateEvents(EventType.RoomTombstone, '')
  )
    return false;
  const permissions = getRoomStatePermissions(room);
  return (
    permissions.event(MINDROOM_THREAD_LINK, userId) &&
    (!room.hasEncryptionStateEvent() || permissions.event(EventType.RoomMessageEncrypted, userId))
  );
};

export const isLinkableMessage = (event: MatrixEvent) =>
  !event.status &&
  !event.isState() &&
  !event.isRedacted() &&
  !isUnreadableYet(event) &&
  (isVisibleThreadTextMessageEventType(event.getType()) ||
    matchesEnum(event.getType(), EventType.Sticker));

const threadForMessage = (event: MatrixEvent) => {
  const relation = event.getRelation();
  if (relation?.rel_type === RelationType.Replace) return undefined;
  return (
    event.threadRootId ??
    (relation?.rel_type === RelationType.Thread ? relation.event_id : event.getId())
  );
};

const findMessage = async (mx: MatrixClient, room: Room, eventId: string, signal: AbortSignal) => {
  const known =
    getThreadRootCandidate(room, eventId) ??
    getRoomStandaloneRoots(room).find((event) => event.getId() === eventId);
  if (known && !isUnreadableYet(known)) return known;
  const raw = known
    ? undefined
    : await mx.fetchRoomEvent(room.roomId, eventId, { abortSignal: signal });
  if (!known && (!raw || raw.event_id !== eventId || (raw.room_id && raw.room_id !== room.roomId)))
    return undefined;
  const event = known ?? new MatrixEvent({ ...raw, room_id: room.roomId });
  await untilAborted(mx.decryptEventIfNeeded(event), signal);
  return event;
};

export async function resolvePastedThread(
  mx: MatrixClient,
  href: string,
  signal: AbortSignal
): Promise<ThreadEndpoint | undefined> {
  const ref = parseMatrixToRoomEvent(href.trim(), { allowExtraParams: true });
  if (!ref || !isEventId(ref.eventId) || signal.aborted) return undefined;
  const deadline = abortDeadline(8_000, signal);
  try {
    const roomId =
      resolveKnownRoomId(mx, ref.roomIdOrAlias) ??
      (
        await untilAborted(
          mx.http.authedRequest<{ room_id: string }>(
            Method.Get,
            `/directory/room/${encodeURIComponent(ref.roomIdOrAlias)}`,
            undefined,
            undefined,
            { abortSignal: deadline.signal }
          ),
          deadline.signal
        )
      ).room_id;
    const room = mx.getRoom(roomId);
    if (!canWriteThreadLink(mx, room)) return undefined;
    const event = await findMessage(mx, room, ref.eventId, deadline.signal);
    const threadId = event && isLinkableMessage(event) ? threadForMessage(event) : undefined;
    return isEventId(threadId) && !deadline.signal.aborted && isJoinedRoom(room)
      ? { roomId, threadId }
      : undefined;
  } finally {
    deadline.stop();
  }
}

const connectionTo = (mx: MatrixClient, source: ThreadEndpoint, target: ThreadEndpoint) =>
  threadLinkIndex(mx)
    .connections(source)
    .find(({ other }) => endpointKey(other) === endpointKey(target));

async function write(
  mx: MatrixClient,
  { roomId, threadId }: ThreadEndpoint,
  op: 'link' | 'unlink',
  id: string
) {
  const room = mx.getRoom(roomId);
  if (!canWriteThreadLink(mx, room)) throw new Error('Room cannot accept a link');
  const index = threadLinkIndex(mx);
  const signal = index.roomSignal(roomId);
  const content = linkRecordContent({ op, id, threadId });
  const txnId = mx.makeTxnId();
  try {
    const { event_id: eventId } = await mx.sendEvent(
      roomId,
      MINDROOM_THREAD_LINK as never,
      content as never,
      txnId
    );
    if (!signal.aborted)
      index.record(
        new MatrixEvent({
          event_id: eventId,
          room_id: roomId,
          sender: mx.getSafeUserId(),
          type: MINDROOM_THREAD_LINK,
          content,
        })
      );
  } catch (error) {
    discardFailedLocalEcho(mx, room.getEventForTxnId(txnId));
    throw error;
  }
}

export async function addThreadLink(
  mx: MatrixClient,
  first: ThreadEndpoint,
  second: ThreadEndpoint,
  signal: AbortSignal
) {
  if (endpointKey(first) === endpointKey(second)) throw new Error('Cannot link a thread to itself');
  if (connectionTo(mx, first, second)) return;
  const deadline = abortDeadline(8_000, signal);
  try {
    await Promise.all(
      [first, second].map(async ({ roomId, threadId }) => {
        const room = mx.getRoom(roomId);
        if (!canWriteThreadLink(mx, room)) throw new Error('Unavailable room');
        const lease = threadLinkIndex(mx).roomSignal(roomId);
        const root = await findMessage(mx, room, threadId, deadline.signal);
        if (
          !root ||
          !isLinkableMessage(root) ||
          threadForMessage(root) !== threadId ||
          lease.aborted
        )
          throw new Error('Unavailable thread');
      })
    );
    deadline.signal.throwIfAborted();
  } finally {
    deadline.stop();
  }
  if (connectionTo(mx, first, second)) return;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  const results = await Promise.allSettled([
    write(mx, first, 'link', id),
    write(mx, second, 'link', id),
  ]);
  if (results.some(({ status }) => status === 'rejected'))
    throw new Error('Incomplete thread link');
}

export async function unlinkThreads(
  mx: MatrixClient,
  first: ThreadEndpoint,
  second: ThreadEndpoint
) {
  const ids = connectionTo(mx, first, second)?.ids ?? [];
  const writable = [first, second].filter(({ roomId }) =>
    canWriteThreadLink(mx, mx.getRoom(roomId))
  );
  await Promise.all(
    ids.map(async (id) => {
      const results = await Promise.allSettled(
        writable.map((endpoint) => write(mx, endpoint, 'unlink', id))
      );
      if (!results.some(({ status }) => status === 'fulfilled'))
        throw new Error('Unlink reached neither thread');
    })
  );
}
