import {
  MsgType,
  RelationType,
  type IContent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { bytesToSize } from '../../lib/common';
import { isRecord } from '../../lib/isRecord';
import { customHtmlEqualsPlainText } from '../../editor/output';
import { keepThreadForkRef } from '../../event-store/threads/threadFork';
import { isClientClosed } from '../../matrix/client/closeClient';
import { uploadContent } from '../../matrix/matrix';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../matrix/protocol/longText';
import {
  getFileMsgContent,
  getImageMsgContent,
  MEDIA_SPOILER_PROPERTY,
} from '../../matrix/send/msgContent';
import { createRoomUploadItems } from '../../matrix/send/roomInputUploadPreparation';
import { hasMxcFile, isMxc, type EditableMediaContent } from './canEditMessageEvent';
import { mediaEditStrings } from './strings';

/** Only these known errors can be shown verbatim in the editor. */
export class MediaEditError extends Error {}

export const isImageFile = (file: File): boolean => file.type.startsWith('image/');

export const getMediaFilename = (content: Record<string, unknown>): string => {
  const { filename, body } = content;
  if (typeof filename === 'string' && filename) return filename;
  return typeof body === 'string' && body ? body : mediaEditStrings.defaultFilename;
};

/** Recheck event evidence after an await, when the latest revision or room state may have changed. */
export const assertMediaEditEventEncryptionSafe = (
  room: Room,
  mEvent: MatrixEvent,
  revisionEvent: MatrixEvent,
  ...contents: Record<string, unknown>[]
): void => {
  if (room.hasEncryptionStateEvent()) return;
  const originalContent: unknown = mEvent.getOriginalContent();
  // Even a malformed encrypted file descriptor is evidence that the edit needs encryption.
  if (
    mEvent.isEncrypted() ||
    revisionEvent.isEncrypted() ||
    contents.some((content) => content.file !== undefined) ||
    (isRecord(originalContent) && originalContent.file !== undefined)
  ) {
    throw new MediaEditError(mediaEditStrings.encryptionUnavailable);
  }
};

const assertCryptoAllowsPlaintext = async (
  client: MatrixClient,
  room: Room,
  signal?: AbortSignal
): Promise<void> => {
  // The SDK can remember encryption even when the current sync snapshot lacks the state event.
  const crypto = client.getCrypto?.();
  if (!crypto) return;
  let cryptoEncrypted: boolean;
  try {
    cryptoEncrypted = await crypto.isEncryptionEnabledInRoom(room.roomId);
  } catch {
    throw new MediaEditError(mediaEditStrings.encryptionUnavailable);
  }
  signal?.throwIfAborted();
  if (cryptoEncrypted) throw new MediaEditError(mediaEditStrings.encryptionUnavailable);
};

export const assertMediaEditEncryptionSafe = async (
  client: MatrixClient,
  room: Room,
  mEvent: MatrixEvent,
  revisionEvent: MatrixEvent,
  content: Record<string, unknown>,
  signal?: AbortSignal
): Promise<void> => {
  signal?.throwIfAborted();
  if (room.hasEncryptionStateEvent()) return;
  assertMediaEditEventEncryptionSafe(room, mEvent, revisionEvent, content);
  await assertCryptoAllowsPlaintext(client, room, signal);
};

export type MediaCaption = {
  plain: string;
  html?: string;
  mentions?: { user_ids?: string[]; room?: boolean };
  /** Keep the original HTML when an attachment-only edit need not serialize it through Slate. */
  preserveHtml?: boolean;
};

export const readMentions = (mentions: unknown): MediaCaption['mentions'] =>
  isRecord(mentions)
    ? {
        ...(Array.isArray(mentions.user_ids)
          ? { user_ids: mentions.user_ids.filter((id): id is string => typeof id === 'string') }
          : {}),
        ...(mentions.room === true ? { room: true } : {}),
      }
    : undefined;

/** The attachment fields allowed in a replacement, not the original event's metadata. */
const mediaFields = (latest: EditableMediaContent, filename: string): IContent => {
  const { msgtype, file, url, info } = latest;
  const source = hasMxcFile(file) ? { file } : isMxc(url) ? { url } : undefined;
  if (!source) throw new MediaEditError(mediaEditStrings.invalidSource);
  return {
    msgtype,
    filename,
    ...source,
    ...(isRecord(info) ? { info: { ...info } } : {}),
    ...(msgtype === MsgType.Image && latest[MEDIA_SPOILER_PROPERTY] === true
      ? { [MEDIA_SPOILER_PROPERTY]: true }
      : {}),
  };
};

/** Matrix 1.10: `body` is the filename unless it carries a caption instead. */
export const applyCaptionToMediaContent = (
  baseMediaContent: IContent,
  filename: string,
  caption: MediaCaption,
  originalContent: unknown
): IContent => {
  const trimmed = caption.plain.trim();
  const hasCaption = trimmed.length > 0 && trimmed !== filename;
  const { format: _format, formatted_body: _formattedBody, ...attachment } = baseMediaContent;
  const html =
    hasCaption &&
    caption.html &&
    (caption.preserveHtml || !customHtmlEqualsPlainText(caption.html, caption.plain))
      ? { format: 'org.matrix.custom.html', formatted_body: caption.html }
      : {};
  return keepThreadForkRef(originalContent, {
    ...attachment,
    filename,
    body: hasCaption ? caption.plain : filename,
    ...html,
    'm.mentions': hasCaption ? (caption.mentions ?? {}) : {},
  });
};

export const buildCaptionOnlyMediaContent = (
  latest: EditableMediaContent,
  originalContent: unknown,
  caption: MediaCaption
): IContent => {
  const filename = getMediaFilename(latest);
  return applyCaptionToMediaContent(
    mediaFields(latest, filename),
    filename,
    caption,
    originalContent
  );
};

export const uploadReplacementMedia = async (
  client: MatrixClient,
  room: Room,
  file: File,
  {
    preserveSpoiler,
    signal,
    uploadLimit,
  }: { preserveSpoiler: boolean; signal?: AbortSignal; uploadLimit?: number }
): Promise<IContent> => {
  const assertUploadActive = () => {
    signal?.throwIfAborted();
    if (isClientClosed(client)) throw new DOMException('Client closed', 'AbortError');
  };
  assertUploadActive();
  if (
    typeof uploadLimit === 'number' &&
    Number.isFinite(uploadLimit) &&
    uploadLimit >= 0 &&
    file.size > uploadLimit
  ) {
    throw new MediaEditError(mediaEditStrings.fileTooLarge(bytesToSize(uploadLimit)));
  }
  const encrypted = room.hasEncryptionStateEvent();
  if (!encrypted) {
    await assertCryptoAllowsPlaintext(client, room, signal);
    assertUploadActive();
    if (room.hasEncryptionStateEvent() !== encrypted) {
      throw new MediaEditError(mediaEditStrings.encryptionFailed);
    }
  }
  const isImage = isImageFile(file);
  const [item] = await createRoomUploadItems([file], room, () => ({
    markedAsSpoiler: isImage && preserveSpoiler,
  }));
  assertUploadActive();
  if (!item || item.prepError) throw new MediaEditError(mediaEditStrings.preparationFailed);
  if (Boolean(item.encInfo) !== encrypted || room.hasEncryptionStateEvent() !== encrypted) {
    throw new MediaEditError(mediaEditStrings.encryptionFailed);
  }
  const mxc = await new Promise<string>((resolve, reject) => {
    uploadContent(client, item.file, {
      hideFilename: encrypted,
      fileType: encrypted ? 'application/octet-stream' : file.type || 'application/octet-stream',
      name: encrypted ? undefined : file.name,
      onSuccess: resolve,
      onError: reject,
    }).catch(reject);
  });
  assertUploadActive();
  if (!isMxc(mxc)) throw new MediaEditError(mediaEditStrings.invalidUpload);
  if (room.hasEncryptionStateEvent() !== encrypted) {
    throw new MediaEditError(mediaEditStrings.encryptionFailed);
  }
  const msgtype = isImage ? MsgType.Image : MsgType.File;
  const content = isImage
    ? await getImageMsgContent(client, item, mxc)
    : getFileMsgContent(item, mxc);
  assertUploadActive();
  if (room.hasEncryptionStateEvent() !== encrypted) {
    throw new MediaEditError(mediaEditStrings.encryptionFailed);
  }
  const validSource = encrypted
    ? hasMxcFile(content.file) && !('url' in content)
    : isMxc(content.url) && !('file' in content);
  if (!validSource) throw new MediaEditError(mediaEditStrings.invalidUpload);
  return { ...mediaFields({ ...content, msgtype }, file.name), body: file.name };
};

export const buildMediaEditEnvelope = (
  mEvent: MatrixEvent,
  newContent: IContent,
  previousContent?: Record<string, unknown>
): IContent => {
  const targetEventId = mEvent.getId();
  if (!targetEventId) throw new MediaEditError(mediaEditStrings.targetUnavailable);
  const newMentions = readMentions(newContent['m.mentions']);
  const previousMentions = readMentions(previousContent?.['m.mentions']);
  const previousUsers = new Set(previousMentions?.user_ids);
  const addedUsers = newMentions?.user_ids?.filter((id) => !previousUsers.has(id));
  const envelope = {
    ...newContent,
    body: `* ${String(newContent.body ?? '')}`,
    // MSC3952: only newly added mentions should notify.
    'm.mentions': {
      ...(addedUsers?.length ? { user_ids: addedUsers } : {}),
      ...(newMentions?.room === true && previousMentions?.room !== true ? { room: true } : {}),
    },
    'm.new_content': newContent,
    'm.relates_to': { rel_type: RelationType.Replace, event_id: targetEventId },
  };
  if (contentBytes(envelope) > MAX_EVENT_CONTENT_BYTES) {
    throw new MediaEditError(mediaEditStrings.captionTooLong);
  }
  return envelope;
};
