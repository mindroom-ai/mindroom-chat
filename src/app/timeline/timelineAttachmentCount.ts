import { MsgType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import type { CompleteAttachmentSend } from '../event-store/timeline/completeAttachmentSends';
import { hasLongTextMetadata } from '../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { captionShowsHiddenPaste, type PasteAttachmentPlan } from '../messages/pasteAttachments';

const ATTACHMENT_TYPES: ReadonlySet<unknown> = new Set([
  MsgType.File,
  MsgType.Image,
  MsgType.Video,
  MsgType.Audio,
]);

export function visibleSendAttachments(
  send: CompleteAttachmentSend,
  pastes: PasteAttachmentPlan | undefined,
  { includeCaptionPastes = false }: { includeCaptionPastes?: boolean } = {}
): MatrixEvent[] {
  const captionId = send.caption?.getId() ?? '';
  return send.members.filter(
    (member) =>
      member !== send.caption &&
      (includeCaptionPastes || !captionShowsHiddenPaste(pastes, captionId, member.getId() ?? ''))
  );
}

export function countTimelineAttachments(
  event: MatrixEvent,
  timelineSet: EventTimelineSet,
  send: CompleteAttachmentSend | undefined,
  pastes: PasteAttachmentPlan | undefined
): number {
  if (send) return visibleSendAttachments(send, pastes).length;
  if (event.getType() !== 'm.room.message') return 0;
  // The SDK's applied edit can still be encrypted. Count the version the reader sees.
  const content = getLatestMessageContent(
    event,
    getEditedEvent(event.getId() ?? '', event, timelineSet)
  );
  return Number(ATTACHMENT_TYPES.has(content.msgtype) && !hasLongTextMetadata(content));
}
