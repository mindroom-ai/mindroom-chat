import type { MatrixEvent } from 'matrix-js-sdk';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import type { ThreadServerHead } from './editRelationsView';
import type { ThreadHistory } from './loadThreadHistory';
import {
  MAX_FORK_DEPTH,
  cutThreadAtForkPoint,
  parseThreadForkRef,
  type ThreadForkRef,
} from '../../event-store/threads/threadFork';

/** The parent conversation a fork shows before its own messages. */
export type ThreadForkPrefix = {
  /** Each parent's messages up to its fork point, the oldest parent first. */
  events: MatrixEvent[];
  edits?: MatrixEvent[];
  serverHeads?: ReadonlyMap<string, ThreadServerHead>;
  complete: boolean;
  unavailable?: boolean;
  /** The root's own reference; undefined when the root is no fork. */
  parent?: ThreadForkRef;
};

/** Reads a thread in `roomId`; `forkPointId` is the last of its events the prefix needs. */
export type LoadThreadEvents = (
  roomId: string,
  threadId: string,
  forkPointId: string
) => Promise<ThreadHistory>;

const visitKey = (roomId: string, threadId: string | undefined) => `${roomId}\0${threadId ?? ''}`;

/**
 * Follows the fork references from `root` through its parents. Each hop resolves an omitted
 * `room_id` relative to the owning room of the previous hop, cuts the parent at its fork point,
 * and puts it in front of what was resolved before it. A parent without its fork point among its
 * own messages ends the walk there, as do the depth cap and a cycle, which log.
 */
export const loadThreadForkPrefix = async (
  { loadThreadEvents, roomId }: { loadThreadEvents: LoadThreadEvents; roomId?: string },
  root: MatrixEvent
): Promise<ThreadForkPrefix> => {
  let currentRoomId = roomId ?? root.getRoomId() ?? '';
  const parent = parseThreadForkRef(root.getOriginalContent());
  const segments: MatrixEvent[][] = [];
  const edits: MatrixEvent[] = [];
  const serverHeads = new Map<string, ThreadServerHead>();
  const visited = new Set([visitKey(currentRoomId, root.getId())]);
  let complete = !isUnreadableYet(root);
  const prefix = (whole: boolean, unavailable = false): ThreadForkPrefix => ({
    events: segments.flat(),
    ...(edits.length ? { edits } : {}),
    ...(serverHeads.size ? { serverHeads } : {}),
    parent,
    complete: whole,
    ...(unavailable ? { unavailable } : {}),
  });

  let ref = parent;
  while (ref) {
    const hopRoomId = ref.roomId ?? currentRoomId;
    const { threadId, eventId } = ref;
    const key = visitKey(hopRoomId, threadId);
    if (segments.length >= MAX_FORK_DEPTH || visited.has(key)) {
      console.warn('[threadFork] fork chain stopped', {
        rootId: root.getId(),
        roomId: hopRoomId,
        threadId,
        depth: segments.length,
      });
      return prefix(false, true);
    }
    visited.add(key);
    const hop = await loadThreadEvents(hopRoomId, threadId, eventId);
    const { events } = hop;
    complete &&= hop.complete;
    const cut = cutThreadAtForkPoint(threadId, events, eventId);
    if (!cut || hop.unavailable) return prefix(false, hop.unavailable || hop.complete);
    segments.unshift(cut);
    if (hop.serverHead)
      cut.forEach((event) => serverHeads.set(event.getId() ?? '', hop.serverHead!));
    if (hop.edits) edits.push(...hop.edits);
    const parentRoot = events.find((event) => event.getId() === threadId);
    if (!parentRoot) return prefix(false, hop.complete);
    if (isUnreadableYet(parentRoot)) return prefix(false);
    currentRoomId = hopRoomId;
    ref = parseThreadForkRef(parentRoot.getOriginalContent());
  }
  return prefix(complete);
};
