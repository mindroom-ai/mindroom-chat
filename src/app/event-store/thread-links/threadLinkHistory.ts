import {
  Direction,
  MatrixEvent,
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

const PAGE_SIZE = 100;
const PEER_CONCURRENCY = 6;
const KEY_WAIT_MS = 2_000;
export const HISTORY_WAIT_MS = 9_000;

async function readMarkerPage(
  mx: MatrixClient,
  room: Room,
  chunk: readonly IEvent[],
  signal: AbortSignal,
  keyWaitSignal: AbortSignal
) {
  if (signal.aborted) return [];
  const candidates = chunk
    .slice(0, PAGE_SIZE)
    .filter((raw) => !raw.room_id || raw.room_id === room.roomId)
    .map((raw) => new MatrixEvent({ ...raw, room_id: room.roomId }))
    .filter((event) => !event.isState() && !event.isRedacted() && isThreadLinkCandidate(event));
  const encrypted = candidates.filter(isUnreadableYet);
  if (encrypted.length) {
    const budget = abortDeadline(KEY_WAIT_MS, signal, keyWaitSignal);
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
      // A missing key ends the wait, not loading of the markers already readable.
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

/** Ingest one root's references, without searching any other room or root. */
export async function readThreadLinkRoot(
  mx: MatrixClient,
  room: Room | null,
  threadId: string,
  signal?: AbortSignal,
  requestSignal?: AbortSignal,
  retainRoom = true
) {
  if (!room || !isJoinedRoom(room) || signal?.aborted) return;
  const index = threadLinkIndex(mx);
  const timeline = room.getLiveTimeline();
  const lease = retainRoom ? undefined : index.acquireRoomSignal(room.roomId);
  const lifetime = combineAbortSignals(signal, lease?.signal ?? index.roomSignal(room.roomId));
  // An HTTP deadline must not discard readable markers from an already received page.
  const request = combineAbortSignals(lifetime.signal, requestSignal);
  const encrypted = room.hasEncryptionStateEvent();
  const type = encrypted ? null : MINDROOM_THREAD_LINK;
  try {
    let from: string | undefined;
    for (let i = 0; i < (encrypted ? 3 : 1) && !request.signal.aborted; i += 1) {
      const opts = {
        dir: Direction.Backward,
        limit: PAGE_SIZE,
        ...(from && { from }),
        abortSignal: request.signal,
        localTimeoutMs: HISTORY_WAIT_MS,
      };
      const page = await untilAborted(
        mx.fetchRelations(room.roomId, threadId, RelationType.Reference, type, opts),
        request.signal
      );
      if (room.getLiveTimeline() !== timeline) return;
      const events = await readMarkerPage(mx, room, page.chunk, lifetime.signal, request.signal);
      if (lifetime.signal.aborted || room.getLiveTimeline() !== timeline) return;
      // Let live redactions see this page before fetching the next one.
      for (const event of events) {
        if (event.getRelation()?.event_id === threadId) index.record(event);
      }
      from = page.next_batch;
      if (!from || room.getLiveTimeline() !== timeline) break;
    }
  } finally {
    request.cleanup();
    lifetime.cleanup();
    lease?.release();
  }
}

async function resolveHistory(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  signal: AbortSignal,
  includeFocus: boolean
) {
  if (!isJoinedRoom(room) || signal.aborted) return;
  const index = threadLinkIndex(mx);
  const sourceTimeline = room.getLiveTimeline();
  const lifetime = combineAbortSignals(signal, index.roomSignal(room.roomId));
  const deadline = abortDeadline(HISTORY_WAIT_MS, lifetime.signal);
  const read = (target: Room | null, root: string, retain: boolean) =>
    readThreadLinkRoot(mx, target, root, lifetime.signal, deadline.signal, retain).catch(() => {
      // A failed or aborted read must not block other peers or live links.
    });
  try {
    if (includeFocus) await read(room, threadId, true);
    const candidates = index.peerCandidates({ roomId: room.roomId, threadId });
    const peers = candidates.values();
    await Promise.all(
      Array.from({ length: Math.min(PEER_CONCURRENCY, candidates.length) }, async () => {
        while (!deadline.signal.aborted && room.getLiveTimeline() === sourceTimeline) {
          const peer = peers.next().value;
          if (!peer) return;
          await read(mx.getRoom(peer.roomId), peer.threadId, false);
        }
      })
    );
  } finally {
    deadline.stop();
    lifetime.cleanup();
  }
}

/** Resolve only the focus root and the joined peers it declares. */
export function resolveThreadLinks(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  signal: AbortSignal
) {
  return resolveHistory(mx, room, threadId, signal, true);
}

/** Read the joined peers already declared by the focus root, without rereading it. */
export function resolveThreadLinkPeers(
  mx: MatrixClient,
  room: Room,
  threadId: string,
  signal: AbortSignal
) {
  return resolveHistory(mx, room, threadId, signal, false);
}
