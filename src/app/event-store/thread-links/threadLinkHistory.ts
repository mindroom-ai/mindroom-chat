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
import { isThreadLinkCandidate, MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { threadLinkIndex } from './threadLinkIndex';

const PAGE_SIZE = 60;
const ROOM_LIMIT = 8;
const KEY_WAIT_MS = 2_000;
const HISTORY_WAIT_MS = 9_000;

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

/** Ingest one root's marker page, without searching any other room or root. */
export async function readThreadLinkRoot(
  mx: MatrixClient,
  room: Room | null,
  threadId: string,
  signal?: AbortSignal,
  requestSignal?: AbortSignal
) {
  if (!room || !isJoinedRoom(room) || signal?.aborted) return;
  const index = threadLinkIndex(mx);
  const timeline = room.getLiveTimeline();
  const lifetime = combineAbortSignals(signal, index.roomSignal(room.roomId));
  // An HTTP deadline must not discard readable markers from an already received page.
  const request = combineAbortSignals(lifetime.signal, requestSignal);
  try {
    const page = await mx.fetchRelations(
      room.roomId,
      threadId,
      RelationType.Reference,
      room.hasEncryptionStateEvent() ? null : MINDROOM_THREAD_LINK,
      {
        dir: Direction.Backward,
        limit: PAGE_SIZE,
        abortSignal: request.signal,
        localTimeoutMs: HISTORY_WAIT_MS,
      }
    );
    const markers = await readMarkerPage(mx, room, page.chunk, lifetime.signal);
    if (lifetime.signal.aborted || room.getLiveTimeline() !== timeline) return;
    markers.forEach((event) => {
      if (event.getRelation()?.event_id === threadId) index.record(event);
    });
  } finally {
    request.cleanup();
    lifetime.cleanup();
  }
}

/** Check the visited root, then scan a small recent window of joined rooms only if a counterpart
 * is missing. No persisted hints, foreign selectors, normal message intake, or room-history crawl. */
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
  const deadline = abortDeadline(HISTORY_WAIT_MS, lifetime.signal);
  try {
    await readThreadLinkRoot(mx, room, threadId, lifetime.signal, deadline.signal);
    if (lifetime.signal.aborted || room.getLiveTimeline() !== sourceTimeline) return;
    if (index.unpairedIds(source).size === 0 || deadline.signal.aborted) return;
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
          events.forEach(index.record);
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
