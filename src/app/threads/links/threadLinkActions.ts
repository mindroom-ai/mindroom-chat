import {
  EventStatus,
  EventType,
  MatrixEvent,
  Method,
  RelationType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { readThreadLinkRoot } from '../../event-store/thread-links/threadLinkHistory';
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
import { isClientDeactivated } from '../../matrix/client/closeClient';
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

// A stored link is only a reference. Check its message author at every entry point.
export const isThreadLinkAuthorVisible = (event: MatrixEvent, ignored: readonly string[]) => {
  const sender = event.getSender();
  return !sender || !ignored.includes(sender);
};

export const isLinkableMessage = (event: MatrixEvent) =>
  !event.status &&
  !event.isState() &&
  !event.isRedacted() &&
  !isUnreadableYet(event) &&
  (isVisibleThreadTextMessageEventType(event.getType()) ||
    matchesEnum(event.getType(), EventType.Sticker));

const threadForMessage = (event: MatrixEvent | undefined, ignored: readonly string[]) => {
  if (!event || !isLinkableMessage(event) || !isThreadLinkAuthorVisible(event, ignored))
    return undefined;
  const relation = event.getRelation();
  if (relation?.rel_type === RelationType.Replace) return undefined;
  return (
    event.threadRootId ??
    (relation?.rel_type === RelationType.Thread ? relation.event_id : event.getId())
  );
};

export const findMessage = async (
  mx: MatrixClient,
  room: Room,
  eventId: string,
  signal: AbortSignal,
  decrypt = true
) => {
  const candidate =
    getThreadRootCandidate(room, eventId) ??
    getRoomStandaloneRoots(room).find((event) => event.getId() === eventId);
  // The send response assigns the server ID before /sync clears SENT. Validate the server copy.
  const known =
    decrypt && candidate?.status === EventStatus.SENT && !candidate.isRedacted()
      ? undefined
      : candidate;
  if (known && (!decrypt || !isUnreadableYet(known))) return known;
  const raw = known
    ? undefined
    : await mx.fetchRoomEvent(room.roomId, eventId, { abortSignal: signal });
  if (!known && (!raw || raw.event_id !== eventId || (raw.room_id && raw.room_id !== room.roomId)))
    return undefined;
  const event = known ?? new MatrixEvent({ ...raw, room_id: room.roomId });
  if (decrypt) await untilAborted(mx.decryptEventIfNeeded(event), signal);
  return event;
};

export async function resolvePastedThread(
  mx: MatrixClient,
  href: string,
  signal: AbortSignal
): Promise<ThreadEndpoint | undefined> {
  const ref = parseMatrixToRoomEvent(href.trim());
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
    const message = await findMessage(mx, room, ref.eventId, deadline.signal);
    const threadId = threadForMessage(message, mx.getIgnoredUsers());
    return isEventId(threadId) && !deadline.signal.aborted && isJoinedRoom(room)
      ? { roomId, threadId }
      : undefined;
  } finally {
    deadline.stop();
  }
}

type LeasedEndpoint = ThreadEndpoint & { lease: AbortSignal };

const holdEndpoints = (mx: MatrixClient, endpoints: ThreadEndpoint[]): LeasedEndpoint[] => {
  const index = threadLinkIndex(mx);
  return endpoints.map((endpoint) => ({ ...endpoint, lease: index.roomSignal(endpoint.roomId) }));
};

async function write(
  mx: MatrixClient,
  { roomId, threadId, lease }: LeasedEndpoint,
  id: string,
  peer?: ThreadEndpoint
) {
  const room = mx.getRoom(roomId);
  if (isClientDeactivated(mx) || lease.aborted || !canWriteThreadLink(mx, room))
    throw new Error('Room cannot accept a link');
  const index = threadLinkIndex(mx);
  const content = linkRecordContent(
    peer
      ? { op: 'link', id, threadId, peerRoomId: peer.roomId, peerThreadId: peer.threadId }
      : { op: 'unlink', id, threadId }
  );
  const txnId = mx.makeTxnId();
  try {
    const { event_id: eventId } = await mx.sendEvent(
      roomId,
      MINDROOM_THREAD_LINK as never,
      content as never,
      txnId
    );
    if (!lease.aborted && !isClientDeactivated(mx))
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

const readKnownRoots = (
  mx: MatrixClient,
  endpoints: LeasedEndpoint[],
  signal?: AbortSignal,
  requestSignal?: AbortSignal
) =>
  Promise.allSettled(
    endpoints
      .filter(({ lease }) => !lease.aborted)
      .map(({ roomId, threadId }) =>
        readThreadLinkRoot(mx, mx.getRoom(roomId), threadId, signal, requestSignal)
      )
  );

export async function addThreadLink(
  mx: MatrixClient,
  first: ThreadEndpoint,
  second: ThreadEndpoint,
  signal: AbortSignal
) {
  if (endpointKey(first) === endpointKey(second)) throw new Error('Cannot link a thread to itself');
  const index = threadLinkIndex(mx);
  if (index.connectionTo(first, second)) return;
  const endpoints = holdEndpoints(mx, [first, second]);
  const validation = new AbortController();
  const deadline = abortDeadline(8_000, signal, validation.signal);
  try {
    await Promise.all(
      endpoints.map(async ({ roomId, threadId, lease }) => {
        const room = mx.getRoom(roomId);
        if (!canWriteThreadLink(mx, room)) throw new Error('Unavailable room');
        const root = await findMessage(mx, room, threadId, deadline.signal);
        if (threadForMessage(root, mx.getIgnoredUsers()) !== threadId || lease.aborted)
          throw new Error('Unavailable thread');
      })
    );
    deadline.signal.throwIfAborted();
    await readKnownRoots(mx, endpoints, signal, deadline.signal);
    signal.throwIfAborted();
  } finally {
    validation.abort();
    deadline.stop();
  }
  // Neither half of an add may start if either original membership expired.
  if (endpoints.some(({ lease }) => lease.aborted)) throw new Error('Unavailable thread');
  if (index.connectionTo(first, second)) return;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  const results = await Promise.allSettled(
    endpoints.map((endpoint, i) => write(mx, endpoint, id, i === 0 ? second : first))
  );
  if (results.some(({ status }) => status === 'rejected'))
    throw new Error('Incomplete thread link');
}

export async function unlinkThreads(
  mx: MatrixClient,
  first: ThreadEndpoint,
  second: ThreadEndpoint
) {
  const index = threadLinkIndex(mx);
  const ids = new Set(index.connectionTo(first, second)?.ids);
  const endpoints = holdEndpoints(mx, [first, second]);
  await readKnownRoots(mx, endpoints);
  index.connectionTo(first, second)?.ids.forEach((id) => ids.add(id));
  await Promise.all(
    [...ids].map(async (id) => {
      const results = await Promise.allSettled(
        endpoints.map((endpoint) => write(mx, endpoint, id))
      );
      if (!results.some(({ status }) => status === 'fulfilled'))
        throw new Error('Unlink reached neither thread');
    })
  );
}
