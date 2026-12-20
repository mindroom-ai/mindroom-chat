import { atom, type Atom, type createStore, type Getter } from 'jotai';
import type { IContent, MatrixError } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { BlockType } from '../editor/types';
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
};

export type AttachmentBatch = {
  members: Atom<TUploadItem[]>;
  origin?: RoomInputAttachmentAccess;
  readonly items: TUploadItem[];
  readonly sendItems: TUploadItem[];
  pastes: TUploadItem[];
  active: () => boolean;
  update: (items: TUploadItem[]) => void;
  retainPrepared: (files: ReadonlySet<TUploadContent>) => void;
  reclaim: (excluding: TUploadContent) => AttachmentBatch;
  replace: (file: TUploadContent, replacement?: TUploadItem) => void;
  withdraw: (file: TUploadContent) => void;
  pruneWithdrawnPastes: (fragment?: Descendant[]) => void;
  settle: () => void;
};

type BatchMember = { item: TUploadItem; rollbackOnly?: boolean; bound?: boolean };
// A companion capture enrolls only ready files and the exact caption's rollback remainder.
type CompanionCapture = { captionKey?: string; draftKey?: string };

export const targetsUploadDraft = (target: string | null | undefined, draftKey?: string) =>
  target === undefined || target === (draftKey ?? null);

const createFileState = () => {
  const reservation = atom(0);
  const listeners = new Set<(status: number) => void>();
  const file = {
    upload: undefined as TUploadAtom | undefined,
    batches: new Set<AttachmentBatch>(),
    pastes: 0,
    reservation,
  };
  // A file can be observed as upload bytes or as the original paste bytes of a different file.
  const status = () => Number(file.batches.size > 0) + 2 * Number(file.pastes > 0);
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
  { files?: WeakMap<TUploadContent, ReturnType<typeof createFileState>> } | undefined;
const files = hot?.files ?? new WeakMap<TUploadContent, ReturnType<typeof createFileState>>();
if (hot) hot.files = files;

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
  // Read live reservations even before the observer has mounted, including in another store.
  get?.(upload.reservation);
  get?.(original.reservation);
  return upload.batches.size > 0 || original.pastes > 0;
};

const changePasteLease = (file: TUploadContent, delta: 1 | -1) => {
  const state = fileState(file);
  state.pastes += delta;
  if (state.pastes === 0 || (state.pastes === 1 && delta === 1)) state.notify();
};

/** The recorder protects original paste bytes, independently of a delivery's upload file. */
export const protectPasteItems = (items: TUploadItem[]) => {
  const originals = items.flatMap(({ originalFile, metadata }) =>
    metadata.mindroomPasteAttachment ? [originalFile] : []
  );
  originals.forEach((file) => changePasteLease(file, 1));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    originals.forEach((file) => changePasteLease(file, -1));
  };
};

const reserveFiles = (batch: AttachmentBatch, before: TUploadItem[], after: TUploadItem[]) => {
  const oldFiles = new Set(before.map(({ file }) => file));
  const newFiles = new Set(after.map(({ file }) => file));
  const changed: ReturnType<typeof createFileState>[] = [];
  for (const file of oldFiles) {
    if (newFiles.has(file)) continue;
    const state = fileState(file);
    if (state.batches.delete(batch) && !state.batches.size) changed.push(state);
  }
  for (const file of newFiles) {
    if (oldFiles.has(file)) continue;
    const state = fileState(file);
    if (!state.batches.size) changed.push(state);
    state.batches.add(batch);
  }
  return () => changed.forEach((state) => state.notify());
};

export const claimAttachmentBatch = (
  store: ReturnType<typeof createStore>,
  selection: TUploadItem[] | CompanionCapture,
  origin?: RoomInputAttachmentAccess
): AttachmentBatch => {
  if (Array.isArray(selection))
    return createAttachmentBatch(
      store,
      selection.map((item) => ({ item })),
      origin
    );
  const { captionKey, draftKey } = selection;
  const members = origin?.board
    ? store.get(origin.board.rows).flatMap(({ item, key, caption }): BatchMember[] => {
        if (!targetsUploadDraft(key, draftKey) || isAttachmentClaimed(item)) return [];
        const bound = Boolean(caption) && key === captionKey;
        const rollbackOnly = !isUploadItemReady(item);
        return bound || !rollbackOnly ? [{ item, bound, rollbackOnly }] : [];
      })
    : [];
  return createAttachmentBatch(store, members, origin);
};

/** Edits a recovery snapshot, never the already-built wire caption. */
export const forgetDraftPastes = (
  nodes: Descendant[] = [],
  matches: (fileName: string) => boolean
): void => {
  nodes.forEach((node, index) => {
    if (!('children' in node)) return;
    if (node.type === BlockType.PasteMarker && matches(node.fileName))
      nodes.splice(index, 1, { text: '' });
    else forgetDraftPastes(node.children, matches);
  });
};

const createAttachmentBatch = (
  store: ReturnType<typeof createStore>,
  initial: BatchMember[],
  origin?: RoomInputAttachmentAccess,
  withdrawnPastes = new Set<string>()
): AttachmentBatch => {
  const entries = atom(initial);
  const members = atom((get) => get(entries).map(({ item }) => item));
  let active = true;
  const update = (next: BatchMember[]) => {
    if (!active) return;
    // Cross-store subscribers can run during publication. Move the reservation first.
    const notify = reserveFiles(
      batch,
      batch.items,
      next.map(({ item }) => item)
    );
    try {
      store.set(entries, next);
    } finally {
      notify();
    }
  };
  const batch: AttachmentBatch = {
    members,
    origin,
    active: () => active,
    // Keep the press-time wire expectations even after an explicit withdrawal.
    pastes: initial.flatMap(({ item, rollbackOnly }) =>
      !rollbackOnly && item.metadata.mindroomPasteAttachment ? [item] : []
    ),
    get items() {
      return store.get(members);
    },
    /** Admitted members, including any whose preparation later failed. */
    get sendItems() {
      return store.get(entries).flatMap(({ item, rollbackOnly }) => (rollbackOnly ? [] : [item]));
    },
    update: (next: TUploadItem[]) => {
      const current = new Map(store.get(entries).map((entry) => [entry.item.file, entry]));
      update(next.map((item) => ({ ...current.get(item.file), item })));
    },
    retainPrepared: (files: ReadonlySet<TUploadContent>) => {
      update(
        store
          .get(entries)
          .flatMap((entry) =>
            files.has(entry.item.file)
              ? [entry]
              : entry.bound
                ? [{ ...entry, rollbackOnly: true }]
                : []
          )
      );
    },
    reclaim: (excluding) =>
      createAttachmentBatch(
        store,
        store.get(entries).filter(({ item }) => item.file !== excluding),
        batch.origin,
        withdrawnPastes
      ),
    replace: (file: TUploadContent, replacement?: TUploadItem) => {
      const current = store.get(entries);
      if (current.some(({ item }) => item.file === file))
        update(
          current.flatMap((entry) =>
            entry.item.file !== file ? entry : replacement ? { ...entry, item: replacement } : []
          )
        );
    },
    withdraw: (file) => {
      const paste = batch.items.find((item) => item.file === file)?.metadata
        .mindroomPasteAttachment;
      if (paste) withdrawnPastes.add(paste.fileName);
      batch.replace(file);
    },
    pruneWithdrawnPastes: (fragment) => {
      if (withdrawnPastes.size) forgetDraftPastes(fragment, (name) => withdrawnPastes.has(name));
    },
    settle: () => {
      if (!active) return;
      active = false;
      reserveFiles(batch, batch.items, [])();
    },
  };
  reserveFiles(batch, [], batch.items)();
  return batch;
};

export const updateClaimedItem = (file: TUploadContent, action: TUploadItem | 'withdraw') => {
  const batches = files.get(file)?.batches;
  // Changes can notify subscribers which claim the same file for another attempt.
  if (batches)
    [...batches].forEach((batch) => {
      if (action === 'withdraw') batch.withdraw(file);
      else batch.replace(file, action);
    });
};

/** Whether a composer attachment snapshot holds at least one file without a prep or upload error. */
export const hasSendableStagedFiles = ({
  staged,
  uploads,
}: {
  staged: TUploadItem[];
  uploads: Upload[];
}): boolean => {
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
  append: (
    roomId: string,
    items: TUploadItem[],
    scope?: { from?: StagedList; draftKey?: string; accepted?: TUploadContent[] }
  ) => void;
  remove: (roomId: string, files: TUploadContent[], reason?: 'acknowledged') => void;
  /** Takes files off the board without cancelling their uploads: another composer took them. */
  release: (roomId: string, files: TUploadContent[]) => void;
  deliveryError?: (roomId: string, item: TUploadItem, error: unknown) => void;
  claim: (selection: TUploadItem[] | CompanionCapture) => AttachmentBatch;
  protectPasteItems: (items: TUploadItem[]) => () => void;
  subscribe: (listener: () => void) => () => void;
};

/** Transfers only live members accepted by the destination, without cancelling their uploads. */
export const transferAttachmentBatch = (
  batch: AttachmentBatch | undefined,
  target: RoomInputAttachmentAccess,
  roomId: string,
  include?: (item: TUploadItem) => boolean
) => {
  const origin = batch?.origin;
  if (!batch?.active() || !origin?.board || origin.board === target.board) return;
  const accepted: TUploadContent[] = [];
  target.append(roomId, include ? batch.items.filter(include) : batch.items, {
    from: origin.board,
    accepted,
  });
  if (!accepted.length) return;
  origin.release(roomId, accepted);
  batch.origin = target;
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
