import { atom, type createStore, type Getter } from 'jotai';
import type { IContent, MatrixError } from 'matrix-js-sdk';
import { createPasteMarker } from '../matrix/protocol/pasteAttachmentMarker';
import {
  createUploadAtom,
  isUploadItemReady,
  type TUploadAtom,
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

type BatchMember = { item: TUploadItem; rollbackOnly: boolean };

const createFileState = () => {
  const reservation = atom(0);
  const listeners = new Set<(status: number) => void>();
  const file = { upload: undefined as TUploadAtom | undefined, claims: 0, pastes: 0, reservation };
  const status = () => Number(file.claims > 0) + 2 * Number(file.pastes > 0);
  reservation.onMount = (set) => {
    listeners.add(set);
    set(status());
    return () => {
      listeners.delete(set);
    };
  };
  return Object.assign(file, { notify: () => listeners.forEach((set) => set(status())) });
};

// Withdrawal can reach a detached send, including across Fast Refresh or another store.
const hot = import.meta.hot?.data as
  | {
      claims?: Set<AttachmentBatch>;
      files?: WeakMap<TUploadContent, ReturnType<typeof createFileState>>;
    }
  | undefined;
const claims = hot?.claims ?? new Set<AttachmentBatch>();
const files = hot?.files ?? new WeakMap<TUploadContent, ReturnType<typeof createFileState>>();
if (hot) Object.assign(hot, { claims, files });

const fileState = (file: TUploadContent) => {
  const existing = files.get(file);
  if (existing) return existing;
  const state = createFileState();
  files.set(file, state);
  return state;
};

export const roomUploadAtomFamily = Object.assign(
  (file: TUploadContent) => (fileState(file).upload ??= createUploadAtom(file)),
  // Transport eviction must not evict a reservation on those same bytes.
  {
    remove: (file: TUploadContent) => {
      const state = files.get(file);
      if (state) state.upload = undefined;
    },
  }
);

export const isAttachmentClaimed = ({ file, originalFile }: TUploadItem, get?: Getter): boolean => {
  const upload = fileState(file);
  const original = fileState(originalFile);
  // Read the count directly even before the observer has mounted, including in another store.
  get?.(upload.reservation);
  get?.(original.reservation);
  return upload.claims > 0 || original.pastes > 0;
};

const changeReservation = (file: TUploadContent, kind: 'claims' | 'pastes', delta: 1 | -1) => {
  const state = fileState(file);
  state[kind] += delta;
  if (state[kind] === 0 || (state[kind] === 1 && delta === 1)) state.notify();
};

/** The recorder protects original paste bytes, independently of a delivery's upload file. */
export const protectPasteItems = (items: TUploadItem[]) => {
  const originals = items.flatMap(({ originalFile, metadata }) =>
    metadata.mindroomPasteAttachment ? [originalFile] : []
  );
  originals.forEach((file) => changeReservation(file, 'pastes', 1));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    originals.forEach((file) => changeReservation(file, 'pastes', -1));
  };
};

const reserveFiles = (before: TUploadItem[], after: TUploadItem[]) => {
  const oldFiles = new Set(before.map(({ file }) => file));
  const newFiles = new Set(after.map(({ file }) => file));
  oldFiles.forEach((file) => {
    if (!newFiles.has(file)) changeReservation(file, 'claims', -1);
  });
  newFiles.forEach((file) => {
    if (!oldFiles.has(file)) changeReservation(file, 'claims', 1);
  });
};

export const claimAttachmentBatch = (
  store: ReturnType<typeof createStore>,
  items: TUploadItem[],
  origin?: RoomInputAttachmentAccess,
  mode?: 'retain-unready'
) => {
  const member = (item: TUploadItem, rollbackOnly = false): BatchMember => ({ item, rollbackOnly });
  const initial = items.map((item) => member(item, mode === 'retain-unready' && !isUploadItemReady(item)));
  const entries = atom(initial);
  const members = atom((get) => get(entries).map(({ item }) => item));
  let active = true;
  const update = (next: BatchMember[]) => {
    if (!active) return;
    const before = batch.items;
    store.set(entries, next);
    if (next.length) claims.add(batch);
    else claims.delete(batch);
    reserveFiles(before, batch.items);
  };
  const batch = {
    members,
    origin,
    active: () => active,
    pastes: initial.flatMap(({ item, rollbackOnly }) =>
      !rollbackOnly && item.metadata.mindroomPasteAttachment ? [item] : []
    ),
    get items() {
      return store.get(members);
    },
    get sendItems() {
      return store.get(entries).flatMap(({ item, rollbackOnly }) => rollbackOnly ? [] : [item]);
    },
    update: (next: TUploadItem[]) => {
      const excluded = new Set(store.get(entries).filter(({ rollbackOnly }) => rollbackOnly).map(({ item }) => item.file));
      update(next.map((item) => member(item, excluded.has(item.file))));
    },
    replace: (file: TUploadContent, replacement?: TUploadItem) => {
      const current = store.get(entries);
      if (current.some(({ item }) => item.file === file))
        update(current.flatMap((entry) => entry.item.file !== file ? entry : replacement ? member(replacement, entry.rollbackOnly) : []));
    },
    settle: () => {
      if (!active) return;
      active = false;
      claims.delete(batch);
      reserveFiles(batch.items, []);
    },
  };
  if (items.length) {
    claims.add(batch);
    reserveFiles([], items);
  }
  return batch;
};

export const updateClaimedItem = (file: TUploadContent, replacement?: TUploadItem) =>
  claims.forEach((batch) => batch.replace(file, replacement));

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
  append: (roomId: string, items: TUploadItem[], scope?: { from?: StagedList; draftKey?: string }) => void;
  remove: (roomId: string, files: TUploadContent[]) => void;
  /** Takes files off the board without cancelling their uploads: another composer took them. */
  release: (roomId: string, files: TUploadContent[]) => void;
  deliveryError?: (roomId: string, item: TUploadItem, error: unknown) => void;
  claim: (items: TUploadItem[], mode?: 'retain-unready') => AttachmentBatch;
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
