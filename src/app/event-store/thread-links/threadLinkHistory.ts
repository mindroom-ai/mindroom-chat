import {
  Direction,
  EventType,
  MatrixEvent,
  Method,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { untilAborted } from '../../lib/mindroomRequestError';
import { createDecryptionWaits, isUnreadableYet } from '../../matrix/decryptionWaits';
import {
  isThreadLinkCandidate,
  MINDROOM_THREAD_LINK,
  readLinkRecord,
} from '../../matrix/protocol/threadLinks';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { threadLinkIndex } from './threadLinkIndex';

const PAGE_SIZE = 60;
const ROOM_LIMIT = 8;

async function readMarkerPage(
  mx: MatrixClient,
  room: Room,
  chunk: readonly IEvent[],
  signal: AbortSignal
) {
  const candidates = chunk
    .slice(0, PAGE_SIZE)
    .filter((raw) => !raw.room_id || raw.room_id === room.roomId)
    .map((raw) => new MatrixEvent({ ...raw, room_id: room.roomId }))
    .filter((event) => !event.isState() && !event.isRedacted() && isThreadLinkCandidate(event));
  const encrypted = candidates.filter(isUnreadableYet);
  const waits = createDecryptionWaits();
  try {
    await untilAborted(
      Promise.all(
        encrypted.map(async (event) => {
          await mx.decryptEventIfNeeded(event);
          if (!signal.aborted && isUnreadableYet(event)) {
            await untilAborted(
              new Promise<void>((resolve) => waits.wait(event, 8_000, resolve)),
              signal
            );
          }
        })
      ),
      signal
    );
    // Apply a page as a unit, so a delayed key cannot briefly expose a pair unlinked in that page.
    return signal.aborted ? [] : candidates;
  } finally {
    waits.stop();
  }
}

/** Check the visited root, then only seek unresolved IDs in a small recent window of joined
 * rooms. No persisted hints, foreign selectors, normal message intake, or room-history crawl. */
export async function discoverThreadLinks(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  signal: AbortSignal
) {
  if (!isJoinedRoom(room) || signal.aborted) return;
  const index = threadLinkIndex(mx);
  const source = { roomId: room.roomId, threadId };
  const deadline = abortDeadline(9_000, signal, index.roomSignal(room.roomId));
  try {
    const page = await mx.fetchRelations(
      room.roomId,
      threadId,
      RelationType.Reference,
      room.hasEncryptionStateEvent() ? null : MINDROOM_THREAD_LINK,
      { dir: Direction.Backward, limit: PAGE_SIZE, abortSignal: deadline.signal }
    );
    const markers = await readMarkerPage(mx, room, page.chunk, deadline.signal);
    if (deadline.signal.aborted) return;
    markers.forEach((event) => {
      if (event.getRelation()?.event_id === threadId) index.record(event);
    });
    const ids = index.unpairedIds(source);
    if (ids.size === 0) return;
    const recent = mx
      .getRooms()
      .filter(
        (candidate) => isJoinedRoom(candidate) && !candidate.isSpaceRoom() && candidate !== room
      )
      .sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp());
    await Promise.allSettled(
      [room, ...recent.slice(0, ROOM_LIMIT - 1)].map(async (candidate) => {
        const candidateRead = abortDeadline(
          8_000,
          deadline.signal,
          index.roomSignal(candidate.roomId)
        );
        try {
          const types = candidate.hasEncryptionStateEvent()
            ? [MINDROOM_THREAD_LINK, EventType.RoomMessageEncrypted]
            : [MINDROOM_THREAD_LINK];
          const { chunk } = await mx.http.authedRequest<{ chunk: IEvent[] }>(
            Method.Get,
            `/rooms/${encodeURIComponent(candidate.roomId)}/messages`,
            { dir: Direction.Backward, limit: PAGE_SIZE, filter: JSON.stringify({ types }) },
            undefined,
            { abortSignal: candidateRead.signal }
          );
          const events = await readMarkerPage(mx, candidate, chunk, candidateRead.signal);
          events.forEach((event) => {
            const record = readLinkRecord(event.getOriginalContent());
            if (record && ids.has(record.id)) index.record(event);
          });
        } finally {
          candidateRead.stop();
        }
      })
    );
  } catch {
    // A failed or aborted history request must not affect thread opening or live links.
  } finally {
    deadline.stop();
  }
}
