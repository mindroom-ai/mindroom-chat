import type { TFunction } from 'i18next';
import {
  EventStatus,
  EventType,
  SyncState,
  type IContent,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import type { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events';
import { isClientClosed } from '../../../matrix/client/closeClient';
import { buildLongTextPreview } from '../../../matrix/protocol/longText';
import { discardFailedLocalEcho } from '../../../matrix/protocol/pendingLocalEcho';
import { uploadLongTextSidecar } from '../../../matrix/send/longTextSidecarUpload';
import { getStateEvent } from '../../../matrix/room';
import { isJoined } from '../../../matrix/state/roomList';
import { needsLongTextSidecar, type ExcerptContent } from './formatExcerpt';
import { isBlockedByE2ee, isShareDestination } from './roomCandidates';

type ShareTargetErrorCode = 'unavailable' | 'blocked';

export class ShareTargetError extends Error {
  constructor(readonly code: ShareTargetErrorCode) {
    super(code);
  }
}

const shareErrorKeys = {
  unavailable: 'featureUi.transcriptSharing.unavailable',
  blocked: 'featureUi.transcriptSharing.blocked',
  failed: 'featureUi.transcriptSharing.failed',
} as const;

export type ShareErrorCode = keyof typeof shareErrorKeys;

export const translateShareError = (t: TFunction, code: ShareErrorCode): string =>
  t(shareErrorKeys[code]);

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
    throw new ShareTargetError('unavailable');
  }
  if (isBlockedByE2ee(source.hasEncryptionStateEvent(), destination.hasEncryptionStateEvent())) {
    throw new ShareTargetError('blocked');
  }
  return destination;
};

/** One confirmed payload and transaction. Each attempt still checks live room policy. */
export const createExcerptSender = (
  mx: MatrixClient,
  sourceRoomId: string,
  destRoomId: string,
  content: ExcerptContent
) => {
  let prepared:
    | {
        txnId: string;
        encrypted: boolean;
        eventContent: RoomMessageEventContent;
        echo?: MatrixEvent;
      }
    | undefined;

  return async function sendTranscriptExcerpt(
    isCurrent: () => boolean = () => true
  ): Promise<string> {
    const validate = () => {
      if (!isCurrent()) throw new ShareTargetError('unavailable');
      return validateShareTarget(mx, sourceRoomId, destRoomId);
    };
    let destination = validate();
    const encrypted = destination.hasEncryptionStateEvent();
    if (!prepared) {
      let eventContent: IContent = content;
      if (needsLongTextSidecar(content)) {
        eventContent = await uploadLongTextSidecar(
          mx,
          destination,
          content,
          buildLongTextPreview(content)
        );
        destination = validate();
        if (destination.hasEncryptionStateEvent() !== encrypted)
          throw new ShareTargetError('unavailable');
      }
      prepared = {
        txnId: mx.makeTxnId(),
        encrypted,
        eventContent: eventContent as RoomMessageEventContent,
      };
    }
    const { txnId, eventContent, echo } = prepared;
    const syncedId = echo?.status === null ? echo.getId() : undefined;
    if (syncedId) return syncedId;
    // A different encryption policy can change both the send endpoint and the sidecar.
    if (prepared.encrypted !== encrypted) throw new ShareTargetError('unavailable');

    try {
      // SDK cancellation hides the echo but keeps its transaction registered for /sync.
      // Reuse that event: sendMessage cannot register a second echo for the same transaction.
      if (echo?.status === EventStatus.CANCELLED && destination.getEventForTxnId(txnId) === echo) {
        echo.setStatus(EventStatus.NOT_SENT);
        return (await mx.resendEvent(echo, destination)).event_id;
      }
      const send = mx.sendMessage(destination.roomId, eventContent, txnId);
      prepared.echo = destination.getEventForTxnId(txnId);
      return (await send).event_id;
    } catch (error) {
      discardFailedLocalEcho(mx, destination.getEventForTxnId(txnId));
      throw error;
    }
  };
};
