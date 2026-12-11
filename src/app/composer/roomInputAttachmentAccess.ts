import type { IContent, MatrixError, Room } from 'matrix-js-sdk';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import {
  isUploadItemReady,
  UploadStatus,
  type TUploadItem,
  type Upload,
} from '../matrix/state/upload';
import { canZipOversizedFile } from '../lib/media/mediaCompressionEligibility';
import { isTooLargeError, toMatrixUploadError, type TUploadContent } from '../matrix/matrix';
import type { RoomInputSendSessionState } from './roomInputSendSession';

export const MEDIA_UPLOAD_SIZE_KEY = 'm.upload.size' as const;

/** A room may have enabled encryption since the attachment was prepared. */
export const getUnencryptedUploadError = (
  encrypted: boolean | undefined,
  encInfo: TUploadItem['encInfo']
): MatrixError | undefined =>
  encrypted && !encInfo
    ? toMatrixUploadError(new Error('The file was not encrypted.'), 'create')
    : undefined;

/**
 * An error that blocks the upload before it starts: the file is larger than the server accepts.
 * The message names both sizes.
 */
export const getTooLargeError = (
  fileSize: number,
  maxUploadSize: number | undefined
): MatrixError | undefined =>
  maxUploadSize !== undefined && fileSize > maxUploadSize
    ? toMatrixUploadError({ httpStatus: 413, message: 'File too large' }, 'upload')
    : undefined;

/** Whether a staged upload item is eligible for client-side lossless `.zip` compression. */
export const canZipUploadItem = (item: TUploadItem): boolean =>
  isUploadItemReady(item) &&
  item.metadata.mindroomPasteAttachment === undefined &&
  canZipOversizedFile(item.originalFile);

export type AttachmentSnapshot = {
  staged: TUploadItem[];
  enrolled: TUploadItem[];
  uploads: Upload[];
};

/** Whether a composer attachment snapshot holds at least one file without a prep or upload error. */
export const hasSendableStagedFiles = ({
  staged,
  uploads,
}: Pick<AttachmentSnapshot, 'staged' | 'uploads'>): boolean => {
  if (staged.length === 0) return false;
  const uploadByFile = new Map(uploads.map((upload) => [upload.file, upload]));
  return staged.some(
    (item) => isUploadItemReady(item) && uploadByFile.get(item.file)?.status !== UploadStatus.Error
  );
};

export type RoomInputAttachmentAccess = {
  /** Without a room, returns the active composer; explicit rooms include all staged drafts. */
  snapshot: (roomId?: string) => AttachmentSnapshot;
  append: (roomId: string, items: TUploadItem[]) => void;
  remove: (roomId: string, files: TUploadContent[]) => void;
  /** Takes files off the board without cancelling their uploads: another composer took them. */
  release: (roomId: string, files: TUploadContent[]) => void;
  enroll: (items: TUploadItem[]) => void;
  /** Releases the files a send session claimed with `enroll`. */
  clearEnrollment: (files: TUploadContent[]) => void;
  protectPasteItems: (items: TUploadItem[]) => () => void;
  subscribe: (listener: () => void) => () => void;
};

type AttachmentOwner = {
  roomId: string;
  uploads?: Upload[];
  composer: { attachments: RoomInputAttachmentAccess };
};

export const getSessionUploads = ({
  roomId,
  uploads,
  composer,
}: AttachmentOwner): [Upload[], TUploadContent[]] => {
  const { staged, enrolled, uploads: current } = composer.attachments.snapshot(roomId);
  return [uploads ?? current, [...staged, ...enrolled].map(({ file }) => file)];
};

/** Move a claim to the adopting composer, leaving files already on its board in place. */
export const transferUploadClaims = (
  previous: RoomInputAttachmentAccess,
  next: RoomInputAttachmentAccess,
  roomId: string,
  items: TUploadItem[]
) => {
  if (previous === next || items.length === 0) return;
  const staged = new Map(next.snapshot(roomId).staged.map((item) => [item.file, item]));
  const move: TUploadContent[] = [];
  const keep: TUploadContent[] = [];
  for (const { file } of items) (staged.has(file) ? keep : move).push(file);
  previous.release(roomId, move);
  if (keep.length) previous.clearEnrollment(keep);
  const adopted = items.map((item) => staged.get(item.file) ?? item);
  next.append(roomId, adopted);
  next.enroll(adopted);
};

type SessionAttachments = AttachmentOwner &
  Pick<
    RoomInputSendSessionState,
    'orderedFiles' | 'sentFiles' | 'failedFiles' | 'holdTextOnFailure' | 'firstSendStarted'
  >;

export const isReleasableTooLargeItem = (
  item: TUploadItem | undefined,
  upload: Upload | undefined
): boolean =>
  item !== undefined &&
  item.metadata.mindroomPasteAttachment === undefined &&
  upload?.status === UploadStatus.Error &&
  isTooLargeError(upload.error);

// Too-large (413 / M_TOO_LARGE) ordinary uploads cannot be retried as-is: release them from the
// active send session while keeping them staged on the board so Compress (.zip) is available
// immediately. Large paste attachments are not zip-eligible and keep their existing enrollment.
export const releaseTooLargeUploads = (session: SessionAttachments, paneWatched: boolean) => {
  if (paneWatched && session.holdTextOnFailure && !session.firstSendStarted) return false;
  const { staged, enrolled, uploads } = session.composer.attachments.snapshot(session.roomId);
  const itemsByFile = new Map([...enrolled, ...staged].map((item) => [item.file, item]));
  const uploadMap = new Map((session.uploads ?? uploads).map((upload) => [upload.file, upload]));
  const droppedFiles = session.orderedFiles.filter(
    (file) =>
      !session.sentFiles.has(file) &&
      isReleasableTooLargeItem(itemsByFile.get(file), uploadMap.get(file))
  );
  if (droppedFiles.length === 0) return false;
  const dropped = new Set(droppedFiles);
  session.orderedFiles = session.orderedFiles.filter((file) => !dropped.has(file));
  droppedFiles.forEach((file) => session.failedFiles.delete(file));
  session.composer.attachments.clearEnrollment(droppedFiles);
  return true;
};

/** Whether `textContent` references a large-paste marker belonging to any item in `items`. */
export const hasPasteMarkerInText = (
  textContent: IContent | undefined,
  items: readonly TUploadItem[]
): boolean => {
  if (!textContent) return false;
  const textValues = [textContent.body, textContent.formatted_body].filter(
    (value): value is string => typeof value === 'string'
  );
  if (textValues.length === 0) return false;

  return items.some((item) => {
    const paste = item.metadata.mindroomPasteAttachment;
    if (!paste) return false;
    let marker: string;
    try {
      marker = createPasteMarker({
        id: paste.id,
        chars: paste.chars,
        fileName: paste.fileName,
      });
    } catch {
      return false;
    }
    return textValues.some((text) => text.includes(marker));
  });
};

/**
 * Whether `textContent` references a large-paste marker whose file was in `batchItems` (staged
 * or prepared for this send) but is not among `uploadedItems` ready to send.
 */
export const hasMissingPasteAttachmentForText = (
  textContent: IContent | undefined,
  batchItems: readonly TUploadItem[],
  uploadedItems: readonly TUploadItem[]
): boolean => {
  const uploadedPasteFiles = new Set(
    uploadedItems
      .filter((item) => !item.prepError)
      .map((item) => item.metadata.mindroomPasteAttachment?.fileName)
      .filter((name): name is string => name !== undefined)
  );
  return hasPasteMarkerInText(
    textContent,
    batchItems.filter((item) => {
      const fileName = item.metadata.mindroomPasteAttachment?.fileName;
      return fileName !== undefined && !uploadedPasteFiles.has(fileName);
    })
  );
};

export type DeferredAttachmentSendResult = {
  aborted: boolean;
  prepared: TUploadItem[];
  uploadedItems: TUploadItem[];
  missingPasteMarker: boolean;
};

/**
 * Commits deferred staged attachments for `room` at Send time: prepares/encrypts them, uploads
 * each prepared item in parallel, and checks whether `textContent` still references any paste
 * marker whose attachment failed preparation or upload.
 */
export const prepareAndUploadDeferredAttachments = async ({
  room,
  items,
  batchItems,
  textContent,
  prepareForSend,
  uploadItem,
  onPrepared,
  isAborted,
}: {
  room: Room;
  items?: TUploadItem[];
  batchItems: readonly TUploadItem[];
  textContent: IContent | undefined;
  prepareForSend: (
    room: Room,
    items?: TUploadItem[],
    isAborted?: () => boolean
  ) => Promise<TUploadItem[]>;
  uploadItem?: (item: TUploadItem) => Promise<TUploadItem | undefined>;
  onPrepared?: (prepared: TUploadItem[]) => void;
  isAborted?: () => boolean;
}): Promise<DeferredAttachmentSendResult> => {
  const prepared = await prepareForSend(room, items, isAborted);
  if (isAborted?.()) {
    return { aborted: true, prepared, uploadedItems: [], missingPasteMarker: false };
  }
  onPrepared?.(prepared);
  const uploaded = uploadItem
    ? await Promise.all(prepared.map((item) => uploadItem(item)))
    : prepared;
  const uploadedItems = uploaded.filter(
    (item): item is TUploadItem => item !== undefined && !item.prepError
  );
  if (isAborted?.()) {
    return { aborted: true, prepared, uploadedItems, missingPasteMarker: false };
  }
  const missingPasteMarker = hasMissingPasteAttachmentForText(
    textContent,
    [...batchItems, ...prepared],
    uploadedItems
  );
  return { aborted: false, prepared, uploadedItems, missingPasteMarker };
};
