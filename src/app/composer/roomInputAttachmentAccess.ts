import { atom, type createStore, type PrimitiveAtom } from 'jotai';
import type { IContent, MatrixError } from 'matrix-js-sdk';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import {
  isUploadItemReady,
  UploadStatus,
  type TUploadItem,
  type Upload,
} from '../matrix/state/upload';
import { canZipOversizedFile } from '../lib/media/mediaCompressionEligibility';
import { toMatrixUploadError, type TUploadContent } from '../matrix/matrix';
import type { StagedList } from './roomInputDrafts';

export const MEDIA_UPLOAD_SIZE_KEY = 'm.upload.size' as const;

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
  uploads: Upload[];
};

export type AttachmentBatch = ReturnType<typeof claimAttachmentBatch>;

// Withdrawal can reach a detached send, including across Fast Refresh or another store.
const hot = import.meta.hot?.data as
  { claims?: Set<AttachmentBatch>; revision?: PrimitiveAtom<number> } | undefined;
const claims = hot?.claims ?? new Set<AttachmentBatch>();
export const attachmentClaimRevision = hot?.revision ?? atom(0);
if (hot) Object.assign(hot, { claims, revision: attachmentClaimRevision });

export const isAttachmentClaimed = (file: TUploadContent): boolean => {
  for (const batch of claims) if (batch.items.some((item) => item.file === file)) return true;
  return false;
};

export const claimAttachmentBatch = (
  store: ReturnType<typeof createStore>,
  items: TUploadItem[],
  origin?: RoomInputAttachmentAccess
) => {
  const members = atom(items);
  const changed = () => store.set(attachmentClaimRevision, (revision) => revision + 1);
  let active = true;
  const batch = {
    members,
    origin,
    active: () => active,
    pastes: items.filter((item) => item.metadata.mindroomPasteAttachment),
    get items() {
      return store.get(members);
    },
    update: (next: TUploadItem[]) => {
      store.set(members, next);
      if (active) {
        if (next.length) claims.add(batch);
        else claims.delete(batch);
        changed();
      }
    },
    settle: () => {
      active = false;
      if (claims.delete(batch)) changed();
    },
  };
  if (items.length) {
    claims.add(batch);
    changed();
  }
  return batch;
};

export const updateBatchItem = (
  batch: AttachmentBatch,
  file: TUploadContent,
  replacement?: TUploadItem
) => {
  if (batch.items.some((item) => item.file === file))
    batch.update(batch.items.flatMap((item) => (item.file === file ? (replacement ?? []) : item)));
};

export const updateClaimedItem = (file: TUploadContent, replacement?: TUploadItem) =>
  claims.forEach((batch) => updateBatchItem(batch, file, replacement));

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
  /** The view's actual staged board, distinct from a send's live membership. */
  board?: StagedList;
  /** The current draft defaults to unclaimed files; an explicit room defaults to its full board. */
  snapshot: (roomId?: string, unclaimedOnly?: boolean) => AttachmentSnapshot;
  upload: (file: TUploadContent) => Upload | undefined;
  append: (roomId: string, items: TUploadItem[]) => void;
  remove: (roomId: string, files: TUploadContent[]) => void;
  /** Takes files off the board without cancelling their uploads: another composer took them. */
  release: (roomId: string, files: TUploadContent[]) => void;
  deliveryError?: (roomId: string, item: TUploadItem, error: unknown) => void;
  claim: (items: TUploadItem[]) => AttachmentBatch;
  protectPasteItems: (items: TUploadItem[]) => () => void;
  subscribe: (listener: () => void) => () => void;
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

export type DeferredPreparation = {
  isAborted?: () => boolean;
  batch?: AttachmentBatch;
  /** Stop preparing the rest of the batch on a preparation error. */
  allOrNothing?: boolean;
  retry?: boolean;
};
