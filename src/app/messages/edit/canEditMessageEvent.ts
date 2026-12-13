import {
  EventType,
  MsgType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { getLongTextSource } from '../../matrix/protocol/longText';
import {
  getPasteAttachmentFile,
  MINDROOM_PASTE_ATTACHMENT_CONTENT_KEY,
} from '../../matrix/protocol/pasteAttachmentMarker';
import { readSubmissionPart, SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { canEditEvent } from '../../matrix/room';
import { MessageEvent } from '../../matrix/types/room';

export type EditableMediaContent = Record<string, unknown> & {
  msgtype: MsgType.Image | MsgType.File;
};

export const isMxc = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('mxc://');

export const hasMxcFile = (value: unknown): value is Record<string, unknown> & { url: string } =>
  isRecord(value) && isMxc(value.url);

export const isEditableMediaContent = (content: unknown): content is EditableMediaContent => {
  if (!isRecord(content)) return false;
  const prototype: unknown = Object.getPrototypeOf(content);
  return (
    (prototype === Object.prototype || prototype === null) &&
    (content.msgtype === MsgType.Image || content.msgtype === MsgType.File) &&
    !isRecord(content['io.mindroom.long_text']) &&
    !getLongTextSource(content) &&
    !getPasteAttachmentFile(content) &&
    !(MINDROOM_PASTE_ATTACHMENT_CONTENT_KEY in content) &&
    (hasMxcFile(content.file) || isMxc(content.url))
  );
};

/** Keep the text edit rules and add standalone images and files. */
export const canEditMessageEvent = (mx: MatrixClient, mEvent: MatrixEvent): boolean => {
  if (canEditEvent(mx, mEvent)) return true;
  if (
    mEvent.getSender() !== mx.getUserId() ||
    mEvent.isRedacted() ||
    mEvent.isDecryptionFailure?.() ||
    !matchesEnum(mEvent.getType(), MessageEvent.RoomMessage)
  ) {
    return false;
  }
  const original = mEvent.getOriginalContent();
  if (readSubmissionPart(original[SUBMISSION_CONTENT_KEY])) return false;
  const relations: unknown[] = [
    mEvent.getWireContent?.()?.['m.relates_to'],
    original['m.relates_to'],
  ];
  if (
    relations.some(
      (relation) =>
        relation !== undefined &&
        (!isRecord(relation) ||
          (relation.rel_type !== undefined && relation.rel_type !== RelationType.Thread))
    )
  ) {
    return false;
  }
  const replacing = getAppliedEdit(mEvent);
  if (
    replacing &&
    (replacing.isDecryptionFailure?.() ||
      matchesEnum(replacing.getType(), EventType.RoomMessageEncrypted))
  ) {
    return false;
  }
  return isEditableMediaContent(replacing?.getContent()['m.new_content'] ?? mEvent.getContent());
};
