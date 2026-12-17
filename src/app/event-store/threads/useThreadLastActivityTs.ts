import { MatrixEvent, Room } from 'matrix-js-sdk';
import { DEFAULT_THREAD_TAIL_EVENT_COUNT, getThreadTailEvents } from '../../matrix/thread';
import { isVisibleThreadReplyEvent, isVisibleThreadReplyEventType } from './threadUtils';
import { isAiRunStreaming } from '../../matrix/protocol/aiRun';
import { canReadAgentWireMetadata } from '../../matrix/protocol/untrustedContent';
import { isQuietBeforeDelivery } from '../../matrix/client/syncedEdits';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { isRecord } from '../../lib/isRecord';
import { getRootThreadBundle, type ThreadBundleEvidence } from './threadBundledPreviews';

import {
  isSilentScheduledEvent,
  isSilentScheduledRawEvent,
  isTrustedQuietRawEvent,
} from '../../matrix/protocol/silentScheduleRun';

const isStreamingEdit = (edit: MatrixEvent, roomId: string): boolean => {
  if (!isUnreadableYet(edit)) return isAiRunStreaming(edit.getContent());
  // After a failed decryption, getContent() is the SDK's error placeholder, not the wire status.
  return (
    canReadAgentWireMetadata(edit.getSender(), edit.getRoomId?.() ?? roomId) &&
    isAiRunStreaming(edit.getWireContent())
  );
};

// An agent's reply counts from when it was sent, not from each edit while it streams.
export const getThreadEditActivityTs = (
  edit: MatrixEvent | null | undefined,
  target: MatrixEvent | undefined,
  room: Room
): number | undefined =>
  edit &&
  (!target || edit.getSender() === target.getSender()) &&
  !isSilentScheduledEvent(edit, room) &&
  !isStreamingEdit(edit, room.roomId)
    ? edit.getTs()
    : undefined;

export const getThreadEventActivityTs = (
  event: MatrixEvent | null | undefined,
  room: Room,
  getSentTs: (event: MatrixEvent) => number = (event) => event.getTs()
): number | undefined => {
  if (!event || isSilentScheduledEvent(event, room) || isQuietBeforeDelivery(event, room))
    return undefined;

  return Math.max(
    getSentTs(event),
    getThreadEditActivityTs(event.replacingEvent(), event, room) ?? 0
  );
};

const getPositiveTs = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

export const getBundledThreadLatestEventTs = (bundle: unknown, room: Room): number | undefined => {
  const latestEvent = isRecord(bundle) ? bundle.latest_event : undefined;

  if (!isRecord(latestEvent) || isSilentScheduledRawEvent(latestEvent, room)) return undefined;
  if (
    !isVisibleThreadReplyEventType(
      typeof latestEvent.type === 'string' ? latestEvent.type : undefined
    )
  ) {
    return undefined;
  }

  const latestEventTs = getPositiveTs(latestEvent.origin_server_ts);
  const latestEdit = getSameSenderBundledEdit(latestEvent);
  if (
    isTrustedQuietRawEvent(
      latestEvent,
      latestEdit ? latestEdit.content?.['m.new_content'] : latestEvent.content,
      room
    )
  )
    return undefined;
  // As for an edit put on a loaded reply: one that still streams moves no
  // card. The stream status stays outside an encrypted edit's payload.
  const latestEditTs =
    latestEdit &&
    !isSilentScheduledRawEvent(latestEdit, room) &&
    !(
      canReadAgentWireMetadata(latestEdit.sender, room.roomId) &&
      isAiRunStreaming(latestEdit.content ?? {})
    )
      ? getPositiveTs(latestEdit.origin_server_ts)
      : undefined;

  if (latestEventTs === undefined) return latestEditTs;
  if (latestEditTs === undefined) return latestEventTs;
  return Math.max(latestEventTs, latestEditTs);
};

export const getThreadLastActivityTs = (
  room: Room | undefined,
  threadRootId: string | undefined,
  evidence?: ThreadBundleEvidence
): number | undefined => {
  if (!room || !threadRootId) return undefined;
  const thread = room.getThread(threadRootId);
  const rootEvent = thread?.rootEvent ?? room.findEventById(threadRootId);
  // The replies of the loaded tail, the newest one the thread knows and the one its summary names.
  const replies = [
    ...getThreadTailEvents(thread, DEFAULT_THREAD_TAIL_EVENT_COUNT),
    thread?.lastReply?.(),
    thread?.replyToEvent,
  ].filter(
    (event): event is MatrixEvent =>
      !!event &&
      (evidence?.through === undefined ||
        event.status !== null ||
        event.getTs() <= evidence.through) &&
      isVisibleThreadReplyEvent(event, room)
  );
  const trackedEvents = [...replies, rootEvent];
  const liveActivityTs = trackedEvents
    .map((mEvent) => getThreadEventActivityTs(mEvent, room))
    .reduce<number | undefined>((latestTs, candidateTs) => {
      if (candidateTs === undefined) return latestTs;
      if (latestTs === undefined) return candidateTs;
      return candidateTs > latestTs ? candidateTs : latestTs;
    }, undefined);
  const bundledActivityTs = getBundledThreadLatestEventTs(
    evidence ? evidence.bundle : getRootThreadBundle(rootEvent),
    room
  );
  if (liveActivityTs === undefined) return bundledActivityTs;
  if (bundledActivityTs === undefined) return liveActivityTs;
  return Math.max(liveActivityTs, bundledActivityTs);
};
