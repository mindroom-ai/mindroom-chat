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
import { abortDeadline, combineAbortSignals } from '../../lib/combineAbortSignals';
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
const KEY_WAIT_MS = 2_000;

async function readMarkerPage(
  mx: MatrixClient,
  room: Room,
  chunk: readonly IEvent[],
  signal: AbortSignal
) {
  if (signal.aborted) return [];
  const candidates = chunk
    .slice(0, PAGE_SIZE)
    .filter((raw) => !raw.room_id || raw.room_id === room.roomId)
    .map((raw) => new MatrixEvent({ ...raw, room_id: room.roomId }))
    .filter((event) => !event.isState() && !event.isRedacted() && isThreadLinkCandidate(event));
  const encrypted = candidates.filter(isUnreadableYet);
  if (encrypted.length) {
    const budget = abortDeadline(KEY_WAIT_MS, signal);
    const waits = createDecryptionWaits();
    try {
      await untilAborted(
        Promise.allSettled(
          encrypted.map(async (event) => {
            await mx.decryptEventIfNeeded(event);
            if (!budget.signal.aborted && isUnreadableYet(event)) {
              await new Promise<void>((resolve) => waits.wait(event, KEY_WAIT_MS, resolve));
            }
          })
        ),
        budget.signal
      );
    } catch {
      // A missing key ends the wait, not discovery of the markers already readable.
    } finally {
      waits.stop();
      budget.stop();
    }
  }
  // Apply the readable markers together; do not publish late decryptions from detached history.
  return signal.aborted
    ? []
    : candidates.filter((event) => event.getType() === MINDROOM_THREAD_LINK);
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
  const sourceTimeline = room.getLiveTimeline();
  const lifetime = combineAbortSignals(signal, index.roomSignal(room.roomId));
  const deadline = abortDeadline(9_000, lifetime.signal);
  try {
    const page = await mx.fetchRelations(
      room.roomId,
      threadId,
      RelationType.Reference,
      room.hasEncryptionStateEvent() ? null : MINDROOM_THREAD_LINK,
      { dir: Direction.Backward, limit: PAGE_SIZE, abortSignal: deadline.signal }
    );
    const markers = await readMarkerPage(mx, room, page.chunk, lifetime.signal);
    if (lifetime.signal.aborted || room.getLiveTimeline() !== sourceTimeline) return;
    markers.forEach((event) => {
      if (event.getRelation()?.event_id === threadId) index.record(event);
    });
    const ids = index.unpairedIds(source);
    if (ids.size === 0 || deadline.signal.aborted) return;
    const recent = mx
      .getRooms()
      .filter(
        (candidate) => isJoinedRoom(candidate) && !candidate.isSpaceRoom() && candidate !== room
      )
      .sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp());
    await Promise.allSettled(
      [room, ...recent.slice(0, ROOM_LIMIT - 1)].map(async (candidate) => {
        const candidateTimeline = candidate.getLiveTimeline();
        const candidateLifetime = combineAbortSignals(
          lifetime.signal,
          index.roomSignal(candidate.roomId)
        );
        const candidateRequest = combineAbortSignals(deadline.signal, candidateLifetime.signal);
        try {
          const types = candidate.hasEncryptionStateEvent()
            ? [MINDROOM_THREAD_LINK, EventType.RoomMessageEncrypted]
            : [MINDROOM_THREAD_LINK];
          const { chunk } = await mx.http.authedRequest<{ chunk: IEvent[] }>(
            Method.Get,
            `/rooms/${encodeURIComponent(candidate.roomId)}/messages`,
            { dir: Direction.Backward, limit: PAGE_SIZE, filter: JSON.stringify({ types }) },
            undefined,
            { abortSignal: candidateRequest.signal }
          );
          const events = await readMarkerPage(mx, candidate, chunk, candidateLifetime.signal);
          // Do not republish a page read across a limited-sync gap in either room.
          if (
            candidateLifetime.signal.aborted ||
            room.getLiveTimeline() !== sourceTimeline ||
            candidate.getLiveTimeline() !== candidateTimeline
          )
            return;
          events.forEach((event) => {
            const record = readLinkRecord(event.getOriginalContent());
            if (record && ids.has(record.id)) index.record(event);
          });
        } finally {
          candidateRequest.cleanup();
          candidateLifetime.cleanup();
        }
      })
    );
  } catch {
    // A failed or aborted history request must not affect thread opening or live links.
  } finally {
    deadline.stop();
    lifetime.cleanup();
  }
}
