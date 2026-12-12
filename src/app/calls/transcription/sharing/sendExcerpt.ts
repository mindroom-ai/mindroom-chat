import { EventType, SyncState, type IContent, type MatrixClient } from 'matrix-js-sdk';
import type { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events';
import { isClientClosed } from '../../../matrix/client/closeClient';
import { buildLongTextPreview } from '../../../matrix/protocol/longText';
import { discardFailedLocalEcho } from '../../../matrix/protocol/pendingLocalEcho';
import { uploadLongTextSidecar } from '../../../matrix/send/longTextSidecarUpload';
import { getStateEvent } from '../../../matrix/room';
import { isJoined } from '../../../matrix/state/roomList';
import { needsLongTextSidecar, type ExcerptContent } from './formatExcerpt';
import { isShareDestination } from './roomCandidates';
import { shareStrings as s } from './strings';

export class ShareTargetError extends Error {}

/** Decide from live SDK state, never from a picker row or a previously confirmed snapshot. */
export const validateShareTarget = (mx: MatrixClient, sourceRoomId: string, destRoomId: string) => {
  const userId = mx.getUserId();
  const sync = mx.getSyncState();
  const source = mx.getRoom(sourceRoomId);
  const destination = mx.getRoom(destRoomId);
  if (
    !userId ||
    isClientClosed(mx) ||
    !(
      sync === SyncState.Syncing ||
      (sync === SyncState.Prepared && !mx.getSyncStateData()?.fromCache)
    ) ||
    !source ||
    !destination ||
    !getStateEvent(source, EventType.RoomCreate) ||
    !getStateEvent(destination, EventType.RoomCreate) ||
    !isJoined(source) ||
    !isShareDestination(destination, userId)
  ) {
    throw new ShareTargetError(s.unavailable);
  }
  if (source.hasEncryptionStateEvent() && !destination.hasEncryptionStateEvent()) {
    throw new ShareTargetError(s.blocked);
  }
  return destination;
};

export const sendTranscriptExcerpt = async (
  mx: MatrixClient,
  sourceRoomId: string,
  destRoomId: string,
  content: ExcerptContent,
  isCurrent: () => boolean = () => true
): Promise<string> => {
  const validate = () => {
    if (!isCurrent()) throw new ShareTargetError(s.unavailable);
    return validateShareTarget(mx, sourceRoomId, destRoomId);
  };
  let destination = validate();
  let eventContent: IContent = content;
  if (needsLongTextSidecar(content)) {
    const encrypted = destination.hasEncryptionStateEvent();
    eventContent = await uploadLongTextSidecar(
      mx,
      destination,
      content,
      buildLongTextPreview(content)
    );
    destination = validate();
    if (destination.hasEncryptionStateEvent() !== encrypted)
      throw new ShareTargetError(s.unavailable);
  }
  const txnId = mx.makeTxnId();
  try {
    const { event_id: eventId } = await mx.sendMessage(
      destination.roomId,
      eventContent as RoomMessageEventContent,
      txnId
    );
    return eventId;
  } catch (error) {
    discardFailedLocalEcho(mx, destination.getEventForTxnId(txnId));
    throw error;
  }
};
