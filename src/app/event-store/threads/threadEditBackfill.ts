import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { mapEventDetached } from '../../matrix/eventRevision';
import { MessageEvent } from '../../matrix/types/room';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { matchesEnum } from '../../lib/matchesEnum';

const getThreadEditBackfillPhase = (threadTailLoaded: boolean): number =>
  threadTailLoaded ? 1 : 0;

export const hasLikelyIncompleteStreamingBody = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  const normalized = value.trim();
  if (!normalized) return false;

  return (
    normalized === 'Thinking...' ||
    normalized === 'Thinking…' ||
    normalized === 'Thinking... ⋯' ||
    normalized === 'Thinking...  ⋯' ||
    (normalized.startsWith('Thinking') &&
      (normalized.includes('...') || normalized.includes('…') || normalized.includes('⋯')))
  );
};

const likelyNeedsStreamingEditRepair = (mEvent: MatrixEvent): boolean => {
  const content = mEvent.getContent();
  return (
    hasLikelyIncompleteStreamingBody(content?.body) ||
    hasLikelyIncompleteStreamingBody(content?.formatted_body)
  );
};

export const shouldFetchThreadEditBackfill = (
  mEvent: MatrixEvent,
  attemptedEvents: WeakMap<MatrixEvent, number>,
  threadTailLoaded: boolean,
  targetedOpen: boolean
): boolean => {
  if (!threadTailLoaded) return false;
  if (!mEvent.getId()) return false;
  if (mEvent.isRedacted()) return false;

  const currentPhase = getThreadEditBackfillPhase(threadTailLoaded);
  const lastAttemptPhase = attemptedEvents.get(mEvent);
  if (typeof lastAttemptPhase === 'number' && lastAttemptPhase >= currentPhase) return false;

  const eventType = mEvent.getType();
  const supportedEventType =
    matchesEnum(eventType, MessageEvent.RoomMessage) ||
    matchesEnum(eventType, MessageEvent.RoomMessageEncrypted) ||
    eventType === MINDROOM_TOOL_APPROVAL_EVENT;
  if (!supportedEventType) return false;

  if (targetedOpen) return true;
  if (eventType === MINDROOM_TOOL_APPROVAL_EVENT) return true;
  return likelyNeedsStreamingEditRepair(mEvent);
};

export const markThreadEditBackfillAttempted = (
  mEvent: MatrixEvent,
  attemptedEvents: WeakMap<MatrixEvent, number>,
  threadTailLoaded: boolean
): void => {
  attemptedEvents.set(mEvent, getThreadEditBackfillPhase(threadTailLoaded));
};

export const applyEditBackfillRedaction = (
  mx: MatrixClient,
  room: Room,
  events: MatrixEvent[],
  original: MatrixEvent | null | undefined
): boolean => {
  const id = events[0]?.getId();
  if (!original || !id || original.getId() !== id || original.localRedactionEvent()) return false;
  const cause = original.getUnsigned().redacted_because;
  if (!cause) return false;

  const redaction = mapEventDetached(room, mx.getEventMapper({ decrypt: false }), cause);
  // The SDK mapper may have merged unsigned without pruning the held instance.
  for (const event of new Set([...events, room.findEventById(id)])) {
    if (event && (!event.isRedacted() || Object.keys(event.getWireContent()).length > 0)) {
      event.makeRedacted(redaction, room, false);
    }
  }
  return true;
};
