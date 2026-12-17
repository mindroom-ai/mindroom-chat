import {
  EventStatus,
  EventType,
  RoomEvent,
  type MatrixClient,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { isClientDeactivated } from '../../matrix/client/closeClient';
// Startup needs only the wire parser; keep fork history and linked timelines out of first paint.
import { parseThreadForkRef } from '../../matrix/protocol/threadFork';

/** An outbound fork's local ID is replaced on acknowledgment, never when reading history. */
export function observeNewForkLinks(mx: MatrixClient) {
  const lifetime = new AbortController();
  const onEcho: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (event, { roomId }, oldId) => {
    if (typeof oldId !== 'string' || !oldId.startsWith(`~${roomId}:`)) return;
    const threadId = event.getId();
    if (
      !isEventId(threadId) ||
      (event.status && event.status !== EventStatus.SENT) ||
      event.getSender() !== mx.getUserId() ||
      !matchesEnum(event.getType(), EventType.RoomMessage) ||
      event.getRelation() ||
      isClientDeactivated(mx)
    )
      return;
    const parent = parseThreadForkRef(event.getOriginalContent());
    if (!parent) return;
    void import('./threadLinkActions')
      .then(({ addThreadLink }) => {
        if (lifetime.signal.aborted || isClientDeactivated(mx)) return;
        return addThreadLink(
          mx,
          { roomId: parent.roomId ?? roomId, threadId: parent.threadId },
          { roomId, threadId },
          lifetime.signal
        );
      })
      .catch(() => undefined);
  };
  mx.on(RoomEvent.LocalEchoUpdated, onEcho);
  return () => {
    mx.removeListener(RoomEvent.LocalEchoUpdated, onEcho);
    lifetime.abort();
  };
}
