import type { MatrixClient } from 'matrix-js-sdk';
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
    if (
      !event ||
      event.isRedacted() ||
      !isTrustedMindroomAgent(event.getSender(), room.myUserId, room)
    )
      continue;
    const relation = event.getRelation();
    const isEdit = relation?.rel_type === 'm.replace';
    const id = isEdit ? relation.event_id : event.getId();
    if (!id?.startsWith('$') || (rowId !== null && id !== rowId)) continue;
    const content = event.getContent();
    const row = readCallRow(
      isEdit ? ((content['m.new_content'] as Record<string, unknown> | undefined) ?? {}) : content
    );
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
