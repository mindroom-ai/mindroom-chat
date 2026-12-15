import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';
import { isPendingLocalEchoThreadRootEvent } from './threadRouteUtils';
import { getValidThreadRootEvent } from './threadUtils';

export const getResolvableThreadRootEvent = (
  room: Room,
  threadRootId?: string,
  // Compact already reads the candidate for its card. A thread's root and the room's
  // standalone event can differ, so retain the room lookup as the fallback for the former.
  known?: { event: MatrixEvent | undefined; fromThread: boolean }
): MatrixEvent | undefined => {
  if (!threadRootId) return undefined;

  const sdkRoot = getValidThreadRootEvent(room, threadRootId, known);
  if (sdkRoot) return sdkRoot;

  const candidateRoot = known && !known.fromThread ? known.event : room.findEventById(threadRootId);
  if (!candidateRoot || candidateRoot.getId() !== threadRootId) {
    return undefined;
  }

  if (isPendingLocalEchoThreadRootEvent(candidateRoot)) {
    return undefined;
  }

  return isZeroReplyStandaloneThreadRootEvent(candidateRoot, undefined, room)
    ? candidateRoot
    : undefined;
};
