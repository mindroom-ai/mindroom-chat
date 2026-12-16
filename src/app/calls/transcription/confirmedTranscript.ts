import { RelationType, type MatrixClient } from 'matrix-js-sdk';
import { readCallRow } from '../../matrix/protocol/callRow';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import type { ExternalCallReceipt } from './externalCall';

/** A leave response only closes ingestion. A trusted room row edit is the delivery receipt. */
export function deliveredRow(
  mx: MatrixClient,
  roomId: string,
  callId: string,
  rowId: string | null
) {
  const room = mx.getRoom(roomId);
  if (!room || room.getMyMembership() !== 'join') return undefined;
  const events = room.getLiveTimeline().getEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const id = event?.getId();
    if (
      !id?.startsWith('$') ||
      (rowId !== null && id !== rowId) ||
      !event ||
      event.getType() !== 'm.room.message' ||
      event.isRedacted() ||
      event.isRelation(RelationType.Replace) ||
      !isTrustedMindroomAgent(event.getSender(), room.myUserId, room)
    )
      continue;
    const root = readCallRow(event.getOriginalContent());
    if (root?.callId !== callId || root.source !== 'external') continue;
    // Like the timeline, use only the replacement the SDK applied to this sender's root.
    const replacement = event.replacingEvent();
    if (replacement && (replacement.isRedacted() || replacement.getSender() !== event.getSender()))
      continue;
    const row = readCallRow(event.getContent());
    if (row?.callId === callId && row.source === 'external' && row.ended?.transcriptEventId)
      return id;
  }
  return undefined;
}

export function awaitTranscript(
  mx: MatrixClient,
  roomId: string,
  receipt: ExternalCallReceipt,
  signal: AbortSignal
) {
  return new Promise<string | undefined>((resolve) => {
    const until = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    if (until.aborted) {
      resolve(undefined);
      return;
    }
    const stop = (id?: string) => {
      clearInterval(timer);
      until.removeEventListener('abort', abort);
      resolve(id);
    };
    const abort = () => stop();
    const check = () => {
      const id = deliveredRow(mx, roomId, receipt.callId, receipt.rowEventId);
      if (id !== undefined) stop(id);
    };
    const timer = setInterval(check, 1_500);
    until.addEventListener('abort', abort, { once: true });
    check();
  });
}
