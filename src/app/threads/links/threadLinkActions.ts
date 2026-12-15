import { EventType, MatrixEvent, MsgType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { detachedThreadLinkEvents } from '../../event-store/thread-links/threadLinkHistory';
import {
  endpointKey,
  messageThread,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { parseMatrixConversationPermalink } from '../../matrix/matrix-to';
import {
  linkRecordContent,
  MINDROOM_THREAD_LINK,
  MINDROOM_THREAD_ORIGIN,
} from '../../matrix/protocol/threadLinks';
import { canSendMessageInRoom, getRoomStatePermissions } from '../../matrix/room';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';

export const canWriteThreadLink = (mx: MatrixClient, room: Room | null): room is Room => {
  const userId = mx.getUserId?.();
  return (
    !!room &&
    !!userId &&
    isJoinedRoom(room) &&
    !room.isSpaceRoom() &&
    !room.currentState.getStateEvents(EventType.RoomTombstone, '') &&
    getRoomStatePermissions(room).event(MINDROOM_THREAD_LINK, userId) &&
    (!room.hasEncryptionStateEvent() ||
      getRoomStatePermissions(room).event(EventType.RoomMessageEncrypted, userId))
  );
};

export const canStartLinkedThread = (mx: MatrixClient, room: Room): boolean => {
  const user = mx.getUserId();
  return !!user && isJoinedRoom(room) && canSendMessageInRoom(room, user);
};

async function write(
  mx: MatrixClient,
  endpoint: ThreadEndpoint,
  payload: { op: 'link' | 'unlink'; id: string }
) {
  const index = threadLinkIndex(mx);
  const room = mx.getRoom(endpoint.roomId);
  if (!canWriteThreadLink(mx, room) || !index.root(endpoint))
    throw new Error('Unavailable endpoint');
  const stillJoined = index.roomLease(endpoint.roomId);
  const content = linkRecordContent({ ...payload, threadId: endpoint.threadId });
  const { event_id: id } = await mx.sendEvent(
    room.roomId,
    MINDROOM_THREAD_LINK as never,
    content as never
  );
  // Publish confirmed halves without waiting for sync; the server's event ID deduplicates its
  // eventual echo. Do not route this through the cache or manufacture a pending event ID.
  if (stillJoined())
    index.record(
      new MatrixEvent({
        sender: mx.getSafeUserId(),
        room_id: room.roomId,
        event_id: id,
        type: MINDROOM_THREAD_LINK,
        content,
      })
    );
}

export async function addThreadLink(
  mx: MatrixClient,
  first: ThreadEndpoint,
  second: ThreadEndpoint
) {
  if (endpointKey(first) === endpointKey(second)) throw new Error('Self link');
  const index = threadLinkIndex(mx);
  index.flush();
  if (
    ![first, second].every(
      (endpoint) => index.root(endpoint) && canWriteThreadLink(mx, mx.getRoom(endpoint.roomId))
    )
  )
    throw new Error('Unavailable endpoint');
  if (
    index
      .connections(first)
      .some(
        ({ other, evidence }) =>
          endpointKey(other) === endpointKey(second) &&
          evidence.some(({ kind }) => kind === 'manual')
      )
  )
    return;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  const results = await Promise.allSettled([
    write(mx, first, { op: 'link', id }),
    write(mx, second, { op: 'link', id }),
  ]);
  if (results.some(({ status }) => status === 'rejected')) throw new Error('Incomplete link');
}

export async function unlinkThreads(
  mx: MatrixClient,
  first: ThreadEndpoint,
  second: ThreadEndpoint
) {
  const index = threadLinkIndex(mx);
  index.flush();
  if (!index.root(first) || !index.root(second)) throw new Error('Unavailable endpoint');
  const active = index
    .connections(first)
    .find(({ other }) => endpointKey(other) === endpointKey(second));
  const ids = new Set(active?.evidence.flatMap(({ manualId }) => manualId ?? []));
  const outcomes = await Promise.all(
    [...ids].map(async (id) => {
      const outcomesForId = await Promise.allSettled(
        [first, second]
          .filter(({ roomId }) => canWriteThreadLink(mx, mx.getRoom(roomId)))
          .map((endpoint) => write(mx, endpoint, { op: 'unlink', id }))
      );
      return outcomesForId.some(({ status }) => status === 'fulfilled');
    })
  );
  if (outcomes.some((success) => !success)) throw new Error('Unlink did not reach both threads');
}

export async function resolvePastedThread(
  mx: MatrixClient,
  href: string,
  signal: AbortSignal
): Promise<ThreadEndpoint | undefined> {
  const ref = parseMatrixConversationPermalink(href.trim());
  if (!ref) return undefined;
  const roomId = resolveKnownRoomId(mx, ref.roomIdOrAlias);
  const room = roomId ? mx.getRoom(roomId) : null;
  if (!canWriteThreadLink(mx, room)) return undefined;
  const index = threadLinkIndex(mx);
  const read = detachedThreadLinkEvents(mx, room.roomId, signal);
  const load = async (id: string) => {
    const loaded =
      room.getKnownEvent?.(id) ?? room.getThread(id)?.rootEvent ?? room.findEventById(id);
    if (loaded) index.record(loaded);
    else if (!index.event(room.roomId, id))
      await read([
        await mx.fetchRoomEvent(room.roomId, id, { abortSignal: signal, localTimeoutMs: 8_000 }),
      ]);
  };
  await load(ref.eventId);
  const targetEvent = index.event(room.roomId, ref.eventId);
  const rootId = ref.threadId ?? (targetEvent && messageThread(targetEvent));
  if (rootId && rootId !== ref.eventId) await load(rootId);
  const target = index.locate(room.roomId, ref.eventId, ref.threadId);
  return signal.aborted || !target
    ? undefined
    : { roomId: target.roomId, threadId: target.threadId };
}

export async function startLinkedThread(
  mx: MatrixClient,
  source: ThreadEndpoint & { event: MatrixEvent },
  body: string
) {
  const room = mx.getRoom(source.roomId);
  if (!body.trim() || !room || !canStartLinkedThread(mx, room))
    throw new Error('Unavailable source');
  const index = threadLinkIndex(mx);
  index.record(source.event);
  if (!index.root(source)) throw new Error('Unavailable source root');
  const id = source.event.getId();
  const anchor = id ? index.locate(source.roomId, id, source.threadId) : undefined;
  if (!anchor && id && index.event(source.roomId, id)) throw new Error('Wrong source thread');
  const content = {
    msgtype: MsgType.Text as const,
    body: body.trim(),
    [MINDROOM_THREAD_ORIGIN]: {
      v: 1,
      thread_id: source.threadId,
      event_id: anchor?.eventId ?? source.threadId,
    },
  };
  return mx.sendMessage(source.roomId, content);
}
