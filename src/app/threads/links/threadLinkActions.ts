import {
  EventType,
  MatrixEvent,
  Method,
  MsgType,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events';
import {
  confirmThreadLinkRoot,
  createThreadLinkHistoryReader,
} from '../../event-store/thread-links/threadLinkHistory';
import {
  endpointKey,
  hasManualLink,
  messageThread,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { untilAborted } from '../../lib/mindroomRequestError';
import {
  buildLongTextPreview,
  contentBytes,
  MAX_EVENT_CONTENT_BYTES,
} from '../../matrix/protocol/longText';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';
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

const canStartLinkedThread = (mx: MatrixClient, room: Room): boolean => {
  const user = mx.getUserId();
  return !!user && isJoinedRoom(room) && canSendMessageInRoom(room, user);
};

/** These link forms retain the user's input on failure and own the retry. */
async function sendFromLinkForm<T>(
  mx: MatrixClient,
  room: Room,
  send: (txnId: string) => Promise<T>
): Promise<T> {
  const txnId = mx.makeTxnId();
  try {
    return await send(txnId);
  } catch (error) {
    discardFailedLocalEcho(mx, room.getEventForTxnId(txnId));
    throw error;
  }
}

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
  const { event_id: id } = await sendFromLinkForm(mx, room, (txnId) =>
    mx.sendEvent(room.roomId, MINDROOM_THREAD_LINK as never, content as never, txnId)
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

const findConnection = (
  index: ReturnType<typeof threadLinkIndex>,
  first: ThreadEndpoint,
  second: ThreadEndpoint
) => index.connections(first).find(({ other }) => endpointKey(other) === endpointKey(second));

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
  const existing = findConnection(index, first, second);
  if (existing && hasManualLink(existing)) return;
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
  const active = findConnection(index, first, second);
  const ids = new Set(active?.evidence.flatMap(({ manualId }) => manualId ?? []));
  const writable = [first, second].filter(({ roomId }) =>
    canWriteThreadLink(mx, mx.getRoom(roomId))
  );
  const outcomes = await Promise.all(
    [...ids].map(async (id) => {
      const outcomesForId = await Promise.allSettled(
        writable.map((endpoint) => write(mx, endpoint, { op: 'unlink', id }))
      );
      return outcomesForId.some(({ status }) => status === 'fulfilled');
    })
  );
  if (outcomes.some((success) => !success)) throw new Error('Unlink did not reach either thread');
}

async function resolveDirectoryRoomId(mx: MatrixClient, alias: string, signal: AbortSignal) {
  const deadline = abortDeadline(8_000, signal);
  try {
    // getRoomIdForAlias doesn't accept a signal. Also bound any wait for SDK token refresh.
    const { room_id: roomId } = await untilAborted(
      mx.http.authedRequest<{ room_id: string }>(
        Method.Get,
        `/directory/room/${encodeURIComponent(alias)}`,
        undefined,
        undefined,
        { abortSignal: deadline.signal }
      ),
      deadline.signal
    );
    return roomId;
  } catch (error) {
    if (!signal.aborted) throw error;
    return undefined;
  } finally {
    deadline.stop();
  }
}

export async function resolvePastedThread(
  mx: MatrixClient,
  href: string,
  signal: AbortSignal
): Promise<ThreadEndpoint | undefined> {
  const ref = parseMatrixConversationPermalink(href.trim());
  if (!ref || signal.aborted) return undefined;
  const roomId =
    resolveKnownRoomId(mx, ref.roomIdOrAlias) ??
    (await resolveDirectoryRoomId(mx, ref.roomIdOrAlias, signal));
  if (signal.aborted) return undefined;
  const room = roomId ? mx.getRoom(roomId) : null;
  if (!canWriteThreadLink(mx, room)) return undefined;
  const index = threadLinkIndex(mx);
  const { loadExact } = createThreadLinkHistoryReader(mx, room, signal);
  const pointBody = await loadExact(ref.eventId);
  const targetEvent = index.event(room.roomId, ref.eventId);
  const rootId = ref.threadId ?? (targetEvent && messageThread(targetEvent, room));
  const rootBody = rootId && rootId !== ref.eventId ? await loadExact(rootId) : pointBody;
  const anchor = index.locate(room.roomId, ref.eventId, ref.threadId);
  if (anchor) await confirmThreadLinkRoot(mx, room, index.root(anchor), signal, rootBody);
  const target = index.locate(room.roomId, ref.eventId, ref.threadId);
  return signal.aborted || !target
    ? undefined
    : { roomId: target.roomId, threadId: target.threadId };
}

export type LinkedThreadSource = ThreadEndpoint & { event: MatrixEvent };

export async function startLinkedThread(
  mx: MatrixClient,
  source: LinkedThreadSource,
  body: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const room = mx.getRoom(source.roomId);
  if (!body.trim() || !room || !canStartLinkedThread(mx, room))
    throw new Error('Unavailable source');
  const index = threadLinkIndex(mx);
  index.record(source.event);
  const id = source.event.getId();
  const anchor = id ? index.locate(source.roomId, id, source.threadId) : undefined;
  if (!anchor) throw new Error('Unavailable source message');
  const content = {
    msgtype: MsgType.Text as const,
    body: body.trim(),
    [MINDROOM_THREAD_ORIGIN]: {
      v: 1,
      thread_id: source.threadId,
      event_id: anchor.eventId,
    },
  };
  let eventContent: RoomMessageEventContent = content;
  if (contentBytes(content) > MAX_EVENT_CONTENT_BYTES) {
    const { uploadLongTextSidecar } = await import('../../matrix/send/longTextSidecarUpload');
    signal?.throwIfAborted();
    const preview = buildLongTextPreview(content);
    const uploaded = await uploadLongTextSidecar(mx, room, content, preview);
    eventContent = { ...uploaded, msgtype: MsgType.File, body: preview.body };
    signal?.throwIfAborted();
    if (
      mx.getRoom(room.roomId) !== room ||
      !canStartLinkedThread(mx, room) ||
      !index.locate(room.roomId, anchor.eventId, source.threadId)
    )
      throw new Error('Unavailable source');
  }
  return sendFromLinkForm(mx, room, (txnId) => mx.sendMessage(room.roomId, eventContent, txnId));
}
