import {
  ClipboardEvent,
  ReactNode,
  RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { Text, Transforms, type Descendant, type Editor } from 'slate';
import type { InlineContent } from '../editor/slate';
import { BlockType } from '../editor/types';
import { moveCursor } from '../editor/utils';
import { toMatrixCustomHTML, toPlainText } from '../editor/output';
import { insertLinkPaste, insertSmartPaste } from '../editor/smartPaste';
import { UploadBoard, UploadBoardContent, UploadBoardHeader } from './upload/UploadBoard';
import { UploadCardRenderer } from './upload/UploadCardRenderer';
import { useFileDropZone } from '../lib/hooks/useFileDrop';
import { useFilePicker } from '../lib/hooks/useFilePicker';
import {
  getRoomInputDraftKey,
  roomIdToMsgDraftAtomFamily,
  keepStagedFileNames,
  roomIdToUploadItemsAtomFamily,
  roomUploadAtomFamily,
  composerUploadItemsAtom,
  type StagedList,
} from './roomInputDrafts';
import { useConversationDraftView } from '../navigation/conversationView';
import { forgetPastesOutsideDraft, keepPasteText, readKeptPasteTexts } from './keptPastes';
import {
  createUploadFamilyObserverAtom,
  isUploadItemReady,
  type TUploadItem,
  type TUploadMetadata,
  type Upload,
  UploadStatus,
} from '../matrix/state/upload';
import { getDataTransferFiles } from '../lib/dom';
import { desktopBridge } from '../lib/nativeShell';
import { getMatrixUploadErrorMessage, type TUploadContent } from '../matrix/matrix';
import { useMediaConfig } from '../matrix/hooks/useMediaConfig';
import {
  createPasteId,
  createPasteMarker,
  getPasteFileName,
  getPasteIdFromFileName,
} from '../matrix/protocol/pasteAttachmentMarker';
import { shouldConvertPasteToAttachment } from './pasteAttachment';
import {
  getTooLargeError,
  hasSendableStagedFiles,
  MEDIA_UPLOAD_SIZE_KEY,
  trackedAttachments,
  type AttachmentSnapshot,
  type DeferredPreparation,
  type RoomInputAttachmentAccess,
} from './roomInputAttachmentAccess';
import {
  claimedUploadFilesAtom,
  pendingUploadSendsAtom,
  type PendingUploadSend,
} from './pendingUploadSend';
import { conversationCoveredAtom } from '../navigation/conversationCover';
import { buildDiagnosticsExport } from '../diagnostics/diagnosticsExport';
import { createRoomUploadItems } from '../matrix/send/roomInputUploadPreparation';
import {
  createRoomInputPasteMarkerElement,
  getRoomInputPasteMarkerFileNames,
  isRoomInputPasteMarkerElement,
} from './RoomInputExtensions';
import { settingsAtom } from '../preferences/settings';
import { getMediaCompressionGeneration } from './mediaCompressionJobs';
import { useMediaCompression, type PendingBackgroundCompression } from './useMediaCompression';

type CreateRoomInputUploadItems = (
  files: File[],
  getMetadata?: (file: File, index: number) => TUploadMetadata
) => Promise<TUploadItem[]>;

type UseRoomInputAttachmentsOptions = {
  mx: MatrixClient;
  /** The account whose composer this is; the names of its staged files are kept under it. */
  userId: string;
  room: Room;
  roomId: string;
  /** The thread draft the composer shows; its paste attachments belong to that draft. */
  draftKey?: string;
  editor: Editor;
  isMarkdown: boolean;
  linkSchemes?: readonly string[];
  parseCommands?: boolean;
  fileDropContainerRef: RefObject<HTMLElement | null>;
  createUploadItems: CreateRoomInputUploadItems;
  /** Fixed staged-file key across target switches; also defers upload/encryption and renders the board inline. */
  stagedListKey?: string;
  pendingUpload?: PendingUploadSend;
  uploadItem?: (item: TUploadItem) => Promise<string>;
};

type RoomInputAttachments = {
  access: RoomInputAttachmentAccess;
  /** The atom holding this composer's staged file list. */
  itemsAtom: StagedList;
  /** The upload board above the composer, or null without staged files. */
  board: ReactNode;
  /** Whether at least one staged file has no prep or upload error and can be sent. */
  hasSendableFiles: boolean;
  /** Whether any staged file is compressing or inline staging is in flight for this composer. */
  isPreparing: boolean;
  /** Synchronous check for whether Send should be blocked while attachments are preparing. */
  isPreparingNow: () => boolean;
  /** Prepares deferred staged files for `targetRoom` (encrypting iff encrypted) right before upload. */
  prepareForSend: (
    targetRoom: Room,
    items?: TUploadItem[],
    options?: DeferredPreparation
  ) => Promise<TUploadItem[]>;
  onPaste: (event: ClipboardEvent<HTMLElement>) => void;
  /** Drops paste attachments whose marker left the editor. */
  onEditorChange: () => void;
  pickFiles: () => void;
  /** Stages this device's diagnostics export as a file, sent with the next message. */
  attachAppLogs: () => void;
  dropZoneVisible: boolean;
  /** A paste chip of the draft lost its text in a reload and left the draft. */
  lostPastes: boolean;
  /** Hides the lost pastes' notice. */
  dismissLostPastes: () => void;
  /**
   * Before a send: gives each paste chip without its file the text kept for it, or takes the chip
   * out of the draft with the notice. False when a chip went, so the person sees what changed;
   * true at once when every chip has its file.
   */
  settlePastes: () => true | Promise<boolean>;
};

type ReleaseClaim = (files: ReadonlySet<TUploadContent>) => void;

// Removal reaches every claim by file identity, including sends whose composer has unmounted.
// Keep their callbacks across Fast Refresh so new boards can still release those claims.
const hotData = import.meta.hot?.data as { claims?: Set<ReleaseClaim> } | undefined;
const claims = hotData?.claims ?? new Set<ReleaseClaim>();
if (hotData) hotData.claims = claims;

const createEnrollment = (store: ReturnType<typeof useStore>) => {
  const items = atom<TUploadItem[]>([]);
  const files = atom((get) => new Set(get(items).map((item) => item.file)));
  const get = () => store.get(items);
  const has = (file: TUploadContent) => store.get(files).has(file);
  const set = (next: TUploadItem[]) => {
    if (next.length) claims.add(release);
    else claims.delete(release);
    store.set(items, next);
  };
  const enroll = (batch: TUploadItem[]) => {
    const known = store.get(files);
    const added = batch.filter((item) => !known.has(item.file));
    if (added.length) set([...get(), ...added]);
  };
  const release = (removed: ReadonlySet<TUploadContent>) => {
    const current = get();
    const next = current.filter((item) => !removed.has(item.file));
    if (next.length !== current.length) set(next);
  };
  const replace = (matches: (item: TUploadItem) => boolean, replacement: TUploadItem) => {
    const current = get();
    if (current.some(matches)) set(current.map((item) => (matches(item) ? replacement : item)));
  };
  return { files, get, has, enroll, release, replace };
};

const isPasteItem = (item: TUploadItem): boolean => !!item.metadata.mindroomPasteAttachment;

const pasteFileNameOf = (item: TUploadItem): string | undefined =>
  item.metadata.mindroomPasteAttachment?.fileName;

/** The same array while it holds the same items, so observers built from it stay put. */
const useStableList = <T,>(items: T[]): T[] => {
  const previous = useRef(items);
  const same =
    previous.current.length === items.length &&
    previous.current.every((item, index) => item === items[index]);
  if (!same) previous.current = items;
  return previous.current;
};

const appendToDraft = (draft: Descendant[], node: InlineContent): Descendant[] => [
  ...draft,
  // This write bypasses Slate normalization; a lone inline needs text leaves on both sides.
  {
    type: BlockType.Paragraph,
    children: Text.isText(node) ? [node] : [{ text: '' }, node, { text: '' }],
  },
];

/**
 * The composer's staged files: picked, dropped, pasted, and large text pastes turned into a
 * file with a marker in the message. Paste files belong to the thread draft they were pasted
 * into, so another thread's composer neither shows nor sends them. Listeners hear about changes
 * after the change that caused them has finished.
 */
export const useRoomInputAttachments = ({
  mx,
  userId,
  room,
  roomId,
  draftKey,
  editor,
  isMarkdown,
  linkSchemes,
  parseCommands,
  fileDropContainerRef,
  createUploadItems,
  stagedListKey,
  pendingUpload,
  uploadItem,
}: UseRoomInputAttachmentsOptions): RoomInputAttachments => {
  const store = useStore();
  const deferUpload = stagedListKey !== undefined;
  const maxUploadSize = useMediaConfig()[MEDIA_UPLOAD_SIZE_KEY];
  // Another view of the room (a plugin's thread view) stages its own files, and keeps no names.
  const view = useConversationDraftView();
  const current = useRef({ room, roomId, draftKey, editor });
  current.current = { room, roomId, draftKey, editor };
  const listKey = useCallback(
    (targetRoomId?: string) => stagedListKey ?? targetRoomId ?? current.current.roomId,
    [stagedListKey]
  );
  const itemsAtom = composerUploadItemsAtom(listKey(roomId), view);
  const roomItems = useAtomValue(itemsAtom);
  const [boardOpen, setBoardOpen] = useState(true);
  useEffect(() => {
    if (pendingUpload) setBoardOpen(true);
  }, [pendingUpload]);

  // Which draft owns a staged paste file.
  const owners = useRef(new Map<TUploadContent, string | undefined>());
  // A send keeps its original enrollment even if the board refreshes or changes stores.
  const [enrollments] = useState(
    () => new WeakMap<ReturnType<typeof useStore>, ReturnType<typeof createEnrollment>>()
  );
  const existingEnrollment = enrollments.get(store);
  const enrollment = existingEnrollment ?? createEnrollment(store);
  if (!existingEnrollment) enrollments.set(store, enrollment);
  const enrolledFiles = useAtomValue(enrollment.files);
  const leases = useRef(new Map<TUploadContent, number>());
  const listeners = useRef(new Set<() => void>());
  const notifyQueued = useRef(false);
  const mounted = useRef(true);

  const notify = useCallback(() => {
    if (notifyQueued.current) return;
    notifyQueued.current = true;
    queueMicrotask(() => {
      notifyQueued.current = false;
      Array.from(listeners.current).forEach((listener) => {
        if (listeners.current.has(listener)) listener();
      });
    });
  }, []);

  // The names of a composer's staged files follow every change, so a reload can say what it lost.
  const keepNames = useCallback(
    (targetRoomId: string) => {
      if (!userId || view !== undefined) return;
      const key = listKey(targetRoomId);
      keepStagedFileNames(
        stagedListKey ?? getRoomInputDraftKey(userId, targetRoomId),
        store.get(roomIdToUploadItemsAtomFamily(key)),
        store
      );
    },
    [listKey, stagedListKey, store, userId, view]
  );

  // Paste files belong to the draft they were pasted into; other files to the room's composer,
  // whichever conversation it shows.
  const ownedByCurrent = useCallback(
    (item: TUploadItem) =>
      !isPasteItem(item) ||
      !owners.current.has(item.file) ||
      owners.current.get(item.file) === current.current.draftKey,
    []
  );

  // Upload progress of every staged or claimed file wakes the listeners too: a send session
  // waits on uploads, which change outside this hook.
  const uploadWatches = useRef(new Map<TUploadContent, () => void>());
  const watchedRooms = useRef(new Set<string>([listKey(roomId)]));
  watchedRooms.current.add(listKey(roomId));
  const syncUploadWatches = useCallback(() => {
    if (!mounted.current) return;
    const needed = new Set(store.get(enrollment.files));
    watchedRooms.current.forEach((watchedRoomId) =>
      store
        .get(composerUploadItemsAtom(watchedRoomId, view))
        .forEach((item) => needed.add(item.file))
    );
    uploadWatches.current.forEach((unsubscribe, file) => {
      if (needed.has(file)) return;
      unsubscribe();
      uploadWatches.current.delete(file);
    });
    needed.forEach((file) => {
      if (uploadWatches.current.has(file)) return;
      uploadWatches.current.set(file, store.sub(roomUploadAtomFamily(file), notify));
    });
  }, [enrollment, notify, store, view]);

  // An unmounted composer has no listeners left to wake; the next one watches the files again.
  useEffect(() => {
    mounted.current = true;
    const watches = uploadWatches.current;
    return () => {
      mounted.current = false;
      watches.forEach((unsubscribe) => unsubscribe());
      watches.clear();
    };
  }, []);

  const access = useMemo<RoomInputAttachmentAccess>(() => {
    const uploadOf = (item: TUploadItem): Upload => store.get(roomUploadAtomFamily(item.file));

    const snapshot = (targetRoomId?: string): AttachmentSnapshot => {
      const all = store.get(composerUploadItemsAtom(listKey(targetRoomId), view));
      const claimed = store.get(claimedUploadFilesAtom);
      const staged =
        targetRoomId === undefined
          ? all.filter((item) => ownedByCurrent(item) && !claimed.has(item.file))
          : all;
      const files = new Set(staged.map((item) => item.file));
      const held = enrollment.get();
      const tracked = [...staged, ...held.filter((item) => !files.has(item.file))];
      return { staged, enrolled: [...held], uploads: tracked.map(uploadOf) };
    };

    const append = (targetRoomId: string, items: TUploadItem[]) => {
      if (items.length === 0) return;
      const key = listKey(targetRoomId);
      const owner = key === listKey() ? current.current.draftKey : undefined;
      items.forEach((item) => {
        if (!owners.current.has(item.file)) owners.current.set(item.file, owner);
        // A file that could not be prepared shows its error on its card instead of uploading.
        if (item.prepError) store.set(roomUploadAtomFamily(item.file), { error: item.prepError });
      });
      store.set(composerUploadItemsAtom(key, view), {
        type: 'PUT',
        item: items,
      });
      keepNames(targetRoomId);
      watchedRooms.current.add(key);
      syncUploadWatches();
      notify();
    };

    const remove = (targetRoomId: string, files: TUploadContent[]) => {
      if (files.length === 0) return;
      const removed = new Set(files);
      const listAtom = composerUploadItemsAtom(listKey(targetRoomId), view);
      const items = store.get(listAtom).filter((item) => removed.has(item.file));
      // A removed file's compression or upload in flight is cancelled; its card would otherwise finish it.
      items.forEach((item) => {
        if (item.compression?.status === 'compressing') {
          item.compression.cancel();
          roomUploadAtomFamily.remove(item.file);
          return;
        }
        const upload = store.get(roomUploadAtomFamily(item.file));
        if (upload.status !== UploadStatus.Loading) return;
        mx.cancelUpload(upload.promise);
        store.set(roomUploadAtomFamily(item.file), { status: UploadStatus.Idle });
      });
      if (items.length > 0) {
        store.set(listAtom, { type: 'DELETE', item: items });
        keepNames(targetRoomId);
      }
      files.forEach((file) => owners.current.delete(file));
      claims.forEach((release) => release(removed));
      syncUploadWatches();
      notify();
    };

    // A send another composer took over goes on there: its files leave this board and this
    // composer's claim, their uploads going on. A composer that went watches nothing again.
    const release = (targetRoomId: string, files: TUploadContent[]) => {
      if (files.length === 0) return;
      const released = new Set(files);
      const listAtom = composerUploadItemsAtom(listKey(targetRoomId), view);
      const items = store.get(listAtom).filter((item) => released.has(item.file));
      if (items.length > 0) {
        store.set(listAtom, { type: 'DELETE', item: items });
        keepNames(targetRoomId);
      }
      files.forEach((file) => owners.current.delete(file));
      enrollment.release(released);
      syncUploadWatches();
      notify();
    };

    return {
      snapshot,
      append,
      remove,
      release,
      deliveryError: (target, file, error) => {
        const item = trackedAttachments(snapshot(target)).get(file);
        if (!item) return;
        const next = { ...item, deliveryError: getMatrixUploadErrorMessage(error, 'send') };
        enrollment.replace((entry) => entry.file === file, next);
        const list = composerUploadItemsAtom(listKey(target), view);
        store.set(list, { type: 'REPLACE', item, replacement: next });
      },
      restage: (target, files, key) => {
        const items = trackedAttachments(snapshot(target));
        const item = files.flatMap((file) => items.get(file) ?? []);
        release(target, files);
        store.set(roomIdToUploadItemsAtomFamily(key), { type: 'PUT', item });
        if (!userId) return;
        for (const entry of item) {
          const paste = entry.metadata.mindroomPasteAttachment;
          if (paste && entry.originalFile instanceof Blob)
            void entry.originalFile
              .text()
              .then((text) => keepPasteText(userId, key, paste.fileName, text))
              .catch(() => undefined);
        }
      },
      enroll: (items) => {
        enrollment.enroll(items);
        syncUploadWatches();
        notify();
      },
      clearEnrollment: (files) => {
        enrollment.release(new Set(files));
        syncUploadWatches();
        notify();
      },
      protectPasteItems: (items) => {
        const files = items.map((item) => item.originalFile);
        files.forEach((file) => leases.current.set(file, (leases.current.get(file) ?? 0) + 1));
        let released = false;
        return () => {
          if (released) return;
          released = true;
          files.forEach((file) => {
            const count = (leases.current.get(file) ?? 1) - 1;
            if (count > 0) leases.current.set(file, count);
            else leases.current.delete(file);
          });
        };
      },
      subscribe: (listener) => {
        listeners.current.add(listener);
        return () => {
          listeners.current.delete(listener);
        };
      },
    };
  }, [
    enrollment,
    keepNames,
    listKey,
    mx,
    notify,
    ownedByCurrent,
    store,
    syncUploadWatches,
    userId,
    view,
  ]);

  // Files staged from outside (another composer instance, a restored draft) are watched as well.
  useEffect(() => {
    syncUploadWatches();
    notify();
  }, [notify, roomItems, syncUploadWatches]);

  const onEditorChange = useCallback(() => {
    const { roomId: activeRoomId, editor: activeEditor } = current.current;
    const present = getRoomInputPasteMarkerFileNames(activeEditor.children);
    const orphans = access.snapshot().staged.filter(
      (item) =>
        isPasteItem(item) &&
        !item.prepError &&
        !leases.current.has(item.originalFile) &&
        // A file a send session claimed stays until the session sends or drops it.
        !enrollment.has(item.file) &&
        !present.has(item.metadata.mindroomPasteAttachment!.fileName)
    );
    access.remove(
      activeRoomId,
      orphans.map((item) => item.file)
    );
  }, [access, enrollment]);

  // Large pastes keep their text with the draft (keptPastes.ts), so a draft that comes back after
  // a reload gets its paste files back. A chip whose text was not kept leaves the draft with a
  // notice: no chip sends without its file. Restores run one after another.
  const [lostPastes, setLostPastes] = useState(false);
  const pasteRestores = useRef(Promise.resolve(true));
  // The paste chips in the editor whose file is not staged.
  const missingPastes = useCallback((): string[] => {
    const staged = new Set(access.snapshot().staged.map(pasteFileNameOf));
    return [...getRoomInputPasteMarkerFileNames(current.current.editor.children)].filter(
      (fileName) => !staged.has(fileName)
    );
  }, [access]);
  const prepareLocalItems = useMemo<CreateRoomInputUploadItems>(
    () =>
      deferUpload
        ? (files, getMetadata) =>
            Promise.resolve(
              files.map((file, index) => ({
                file,
                originalFile: file,
                encInfo: undefined,
                metadata: getMetadata?.(file, index) ?? { markedAsSpoiler: false },
              }))
            )
        : createUploadItems,
    [createUploadItems, deferUpload]
  );

  const restorePastes = useCallback((): Promise<boolean> => {
    const restore = async (): Promise<boolean> => {
      const { roomId: restoreRoomId, draftKey: restoreDraftKey } = current.current;
      const wanted = missingPastes();
      if (wanted.length === 0 || !userId) return true;
      const texts = await readKeptPasteTexts(
        userId,
        wanted,
        stagedListKey !== undefined
          ? (restoreDraftKey ?? getRoomInputDraftKey(userId, restoreRoomId))
          : undefined
      );
      const items = await prepareLocalItems(
        [...texts].map(([fileName, text]) => new File([text], fileName, { type: 'text/plain' })),
        (file) => ({
          markedAsSpoiler: false,
          mindroomPasteAttachment: {
            id: getPasteIdFromFileName(file.name) ?? file.name,
            chars: texts.get(file.name)?.length ?? 0,
            fileName: file.name,
          },
        })
      );
      const {
        roomId: activeRoomId,
        draftKey: activeDraftKey,
        editor: activeEditor,
      } = current.current;
      if (
        !mounted.current ||
        (stagedListKey === undefined && activeRoomId !== restoreRoomId) ||
        activeDraftKey !== restoreDraftKey
      ) {
        return true;
      }
      const stillMissing = new Set(missingPastes());
      const usable = items.filter(
        (item) => !item.prepError && stillMissing.has(pasteFileNameOf(item) ?? '')
      );
      access.append(activeRoomId, usable);
      usable.forEach((item) => stillMissing.delete(pasteFileNameOf(item) ?? ''));
      if (stillMissing.size === 0) return true;
      Transforms.removeNodes(activeEditor, {
        at: [],
        match: (node) => isRoomInputPasteMarkerElement(node) && stillMissing.has(node.fileName),
      });
      setLostPastes(true);
      return false;
    };
    const next = pasteRestores.current.then(restore, restore);
    pasteRestores.current = next.catch(() => true);
    return next;
  }, [access, missingPastes, prepareLocalItems, stagedListKey, userId]);
  const restorePastesRef = useRef(restorePastes);
  restorePastesRef.current = restorePastes;

  const getTargetAtom = useCallback(
    (targetRoomId: string) => composerUploadItemsAtom(listKey(targetRoomId), view),
    [listKey, view]
  );
  const beginStaging = useCallback(
    (targetRoomId: string) => {
      const { pendingStaging } = getTargetAtom(targetRoomId);
      store.set(pendingStaging, (count) => count + 1);
      return () => store.set(pendingStaging, (count) => count - 1);
    },
    [getTargetAtom, store]
  );

  const isPreparingNow = useCallback((): boolean => {
    const target = getTargetAtom(current.current.roomId);
    if (store.get(target.pendingStaging) > 0) return true;
    const items = store.get(target).filter(ownedByCurrent);
    return items.some((item) => item.compression?.status === 'compressing');
  }, [getTargetAtom, ownedByCurrent, store]);

  const {
    compressInlineImages,
    createPendingVideo,
    createPendingAutoZip,
    useOriginal: restoreOriginal,
    compressToZip,
  } = useMediaCompression({
    mx,
    store,
    current,
    deferUpload,
    sendingDeferred: deferUpload && !!pendingUpload,
    maxUploadSize,
    owners,
    isEnrolled: enrollment.has,
    getTargetAtom,
    keepNames,
    syncUploadWatches,
    notify,
  });

  // A new view of a thread takes files left under its durable draft key.
  useEffect(() => {
    if (!draftKey || !view || stagedListKey) return undefined;
    const parked = roomIdToUploadItemsAtomFamily(draftKey);
    const adopt = () => {
      const items = store.get(parked);
      if (!items.length) return;
      store.set(parked, { type: 'RESET' });
      access.append(roomId, items);
    };
    adopt();
    return store.sub(parked, adopt);
  }, [access, draftKey, roomId, stagedListKey, store, view]);

  // Commits deferred staged files to `targetRoom` at Send time: encrypts iff `targetRoom` is
  // encrypted, resets transient errors for retry, and blocks files over the server's size limit.
  const prepareForSend = useCallback(
    async (
      targetRoom: Room,
      explicitItems?: TUploadItem[],
      options?: DeferredPreparation
    ): Promise<TUploadItem[]> => {
      const targetAtom = composerUploadItemsAtom(listKey(targetRoom.roomId), view);
      const enrolledSet = store.get(enrollment.files);
      const readyForPrep = (item: TUploadItem) =>
        isUploadItemReady(options?.retry ? { ...item, prepError: undefined } : item);
      const candidates = (
        explicitItems ?? access.snapshot().staged.filter((item) => !enrolledSet.has(item.file))
      ).filter(readyForPrep);
      if (options?.allOrNothing && candidates.length !== explicitItems?.length) return [];
      if (!deferUpload || candidates.length === 0) return candidates;

      const startGen = getMediaCompressionGeneration();
      const encrypted = targetRoom.hasEncryptionStateEvent();
      const ready: TUploadItem[] = [];
      for (const item of candidates) {
        if (options?.isAborted?.()) return [];
        const liveBefore = store.get(targetAtom).find((entry) => entry.file === item.file);
        if (!liveBefore || !readyForPrep(liveBefore)) continue;
        const tooLarge = getTooLargeError(liveBefore.originalFile.size, maxUploadSize);
        if (tooLarge) {
          store.set(roomUploadAtomFamily(liveBefore.file), { error: tooLarge });
          if (options?.allOrNothing) break;
          continue;
        }
        const upload = store.get(roomUploadAtomFamily(liveBefore.file));
        const needsPrep =
          !!liveBefore.encInfo !== encrypted ||
          upload.status === UploadStatus.Error ||
          !!liveBefore.prepError;
        if (!needsPrep) {
          ready.push(liveBefore);
          continue;
        }
        if (upload.status === UploadStatus.Loading) {
          mx.cancelUpload(upload.promise);
          store.set(roomUploadAtomFamily(liveBefore.file), { status: UploadStatus.Idle });
        }
        const hasOwner = owners.current.has(liveBefore.file);
        const owner = owners.current.get(liveBefore.file);
        // eslint-disable-next-line no-await-in-loop
        const [prepared] = await createRoomUploadItems(
          [liveBefore.originalFile],
          targetRoom,
          () => liveBefore.metadata
        );
        if (getMediaCompressionGeneration() !== startGen || options?.isAborted?.()) return [];
        const liveAfter = store.get(targetAtom).find((entry) => entry.file === liveBefore.file);
        if (!prepared || !liveAfter) continue;
        const replacement: TUploadItem = {
          ...prepared,
          metadata: liveAfter.metadata,
          ...(liveAfter.compression && !prepared.prepError
            ? { compression: liveAfter.compression }
            : {}),
        };
        if (replacement.file !== liveAfter.file) {
          owners.current.delete(liveAfter.file);
          if (hasOwner) owners.current.set(replacement.file, owner);
        }
        if (replacement.prepError) {
          store.set(roomUploadAtomFamily(replacement.file), { error: replacement.prepError });
        } else if (
          store.get(roomUploadAtomFamily(replacement.file)).status === UploadStatus.Error
        ) {
          store.set(roomUploadAtomFamily(replacement.file), { status: UploadStatus.Idle });
        }
        options?.onReplace?.(liveAfter, replacement);
        store.set(targetAtom, { type: 'REPLACE', item: liveAfter, replacement });
        if (replacement.file !== liveAfter.file) roomUploadAtomFamily.remove(liveAfter.file);
        const preparedTooLarge = !replacement.prepError
          ? getTooLargeError(replacement.file.size, maxUploadSize)
          : undefined;
        if (preparedTooLarge) {
          store.set(roomUploadAtomFamily(replacement.file), { error: preparedTooLarge });
        }
        const isReady = !replacement.prepError && !preparedTooLarge;
        if (isReady) enrollment.replace((entry) => entry.file === liveAfter.file, replacement);
        else enrollment.release(new Set([liveAfter.file]));
        syncUploadWatches();
        notify();
        if (isReady) ready.push(replacement);
        else if (options?.allOrNothing) break;
      }
      return ready;
    },
    [
      access,
      deferUpload,
      enrollment,
      listKey,
      maxUploadSize,
      mx,
      notify,
      store,
      syncUploadWatches,
      view,
    ]
  );

  // The draft this composer shows now, restored from storage after a reload above all.
  useEffect(() => {
    setLostPastes(false);
    restorePastesRef
      .current()
      .then(() => {
        const {
          roomId: activeRoomId,
          draftKey: activeDraftKey,
          editor: activeEditor,
        } = current.current;
        if (!userId || !mounted.current || activeRoomId !== roomId || activeDraftKey !== draftKey) {
          return undefined;
        }
        const keptDraftKey = draftKey ?? getRoomInputDraftKey(userId, roomId);
        const held = getRoomInputPasteMarkerFileNames(activeEditor.children);
        // A pending send can still need its pastes after clearing the editor.
        for (const item of store.get(pendingUploadSendsAtom).get(keptDraftKey)?.items ?? []) {
          const fileName = pasteFileNameOf(item);
          if (fileName) held.add(fileName);
        }
        return forgetPastesOutsideDraft(userId, keptDraftKey, held);
      })
      .catch(() => undefined);
  }, [draftKey, roomId, store, userId]);

  // Synchronous when every chip has its file, so a plain send starts in the same task.
  const settlePastes = useCallback(
    (): true | Promise<boolean> =>
      missingPastes().length === 0 ? true : restorePastesRef.current(),
    [missingPastes]
  );
  const dismissLostPastes = useCallback(() => setLostPastes(false), []);

  const stageFiles = useCallback(
    async (files: File[], asked?: { roomId: string; draftKey?: string; alwaysZip?: boolean }) => {
      if (files.length === 0) return;
      const targetRoomId = asked?.roomId ?? current.current.roomId;
      const targetRoom =
        (asked && typeof mx.getRoom === 'function' ? mx.getRoom(targetRoomId) : undefined) ??
        current.current.room;
      const { mediaCompression: preset, autoZipLargeFiles } = store.get(settingsAtom);
      const alwaysZip = asked?.alwaysZip === true;

      const backgroundJobs: Array<{ index: number; job: PendingBackgroundCompression }> = [];
      const inlineFiles: Array<{ index: number; file: File }> = [];
      files.forEach((file, index) => {
        const job =
          createPendingVideo(file, preset, targetRoom, targetRoomId) ??
          (alwaysZip || autoZipLargeFiles
            ? createPendingAutoZip(file, targetRoom, targetRoomId, { ignoreMinSize: alwaysZip })
            : undefined);
        if (job) backgroundJobs.push({ index, job });
        else inlineFiles.push({ index, file });
      });

      const stagedItems = new Array<TUploadItem>(files.length);
      const commit = (): boolean => {
        if (!mounted.current) return false;
        if (
          asked &&
          (current.current.roomId !== asked.roomId || current.current.draftKey !== asked.draftKey)
        ) {
          // eslint-disable-next-line no-console
          console.warn('[composer] files not attached: the conversation changed');
          return false;
        }
        backgroundJobs.forEach(({ index, job }) => {
          stagedItems[index] = job.placeholder;
        });
        access.append(targetRoomId, stagedItems);
        backgroundJobs.forEach(({ job }) => job.start());
        return true;
      };
      if (inlineFiles.length === 0) {
        if (!commit()) backgroundJobs.forEach(({ job }) => job.cancel());
        return;
      }

      let committed = false;
      const startGen = getMediaCompressionGeneration();
      const finishStaging = beginStaging(targetRoomId);
      try {
        const compressed = await compressInlineImages(
          inlineFiles.map((entry) => entry.file),
          preset
        );
        const prepared = await prepareLocalItems(compressed.map((entry) => entry.file));
        if (getMediaCompressionGeneration() !== startGen) return;
        prepared.forEach((item, idx) => {
          const itemCompression = compressed[idx]?.compression;
          stagedItems[inlineFiles[idx]!.index] =
            itemCompression && !item.prepError ? { ...item, compression: itemCompression } : item;
        });
        committed = commit();
      } finally {
        if (!committed) backgroundJobs.forEach(({ job }) => job.cancel());
        finishStaging();
      }
    },
    [
      access,
      beginStaging,
      compressInlineImages,
      createPendingAutoZip,
      createPendingVideo,
      mx,
      prepareLocalItems,
      store,
    ]
  );

  const pastePlainText = useCallback(
    async (text: string) => {
      const pasteRoomId = current.current.roomId;
      const pasteDraftKey = current.current.draftKey;
      const id = createPasteId();
      const fileName = getPasteFileName(id);
      const marker = { id, chars: text.length, fileName };
      const file = new File([text], fileName, { type: 'text/plain' });
      const finishStaging = beginStaging(pasteRoomId);
      try {
        const items = await prepareLocalItems([file], () => ({
          markedAsSpoiler: false,
          mindroomPasteAttachment: marker,
        }));
        // A paste finishing after sign-out or unmount has nowhere left to go.
        if (!mounted.current) return;
        const [item] = items;
        if (!item) return;
        const node = item.prepError
          ? { text }
          : createRoomInputPasteMarkerElement({
              ...marker,
              raw: createPasteMarker(marker),
            });

        // The text is kept with the draft too, so a reload does not lose it.
        if (!item.prepError && userId) {
          const keptDraftKey = pasteDraftKey ?? getRoomInputDraftKey(userId, pasteRoomId);
          keepPasteText(userId, keptDraftKey, fileName, text).catch(() => undefined);
        }

        if (
          (stagedListKey !== undefined || current.current.roomId === pasteRoomId) &&
          current.current.draftKey === pasteDraftKey
        ) {
          access.append(pasteRoomId, items);
          const activeEditor = current.current.editor;
          if (item.prepError) activeEditor.insertText(text);
          else {
            activeEditor.insertNode(node);
            moveCursor(activeEditor);
          }
          return;
        }
        // The composer moved to another conversation meanwhile; the paste goes back to its own draft.
        owners.current.set(
          item.file,
          pasteRoomId === current.current.roomId ? pasteDraftKey : undefined
        );
        if (item.prepError) {
          store.set(roomUploadAtomFamily(item.file), { error: item.prepError });
        }
        store.set(composerUploadItemsAtom(listKey(pasteRoomId), view), {
          type: 'PUT',
          item: items,
        });
        keepNames(pasteRoomId);
        if (pasteDraftKey) {
          const draftAtom = roomIdToMsgDraftAtomFamily(pasteDraftKey);
          store.set(draftAtom, appendToDraft(store.get(draftAtom), node));
        }
        notify();
      } finally {
        finishStaging();
      }
    },
    [
      access,
      beginStaging,
      keepNames,
      listKey,
      notify,
      prepareLocalItems,
      stagedListKey,
      store,
      userId,
      view,
    ]
  );

  const onPaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      const { clipboardData } = event;
      const files = getDataTransferFiles(clipboardData);
      if (files && files.length > 0) {
        event.preventDefault();
        stageFiles(files).catch(() => undefined);
        return;
      }
      const text = clipboardData.getData('text/plain');
      if (!text) return;
      const activeEditor = current.current.editor;
      const plainText = toPlainText(activeEditor.children);
      const formattedBody = toMatrixCustomHTML(activeEditor.children, { markdown: isMarkdown });
      const attachText = () => {
        event.preventDefault();
        pastePlainText(text).catch(() => undefined);
      };
      const exceedsBudget = (body: string, html: string, pastedText = '') =>
        shouldConvertPasteToAttachment({
          currentPlainText: body,
          currentFormattedBody: html,
          pastedText,
        });
      if (exceedsBudget(plainText, formattedBody, text)) {
        attachText();
        return;
      }
      const link = insertLinkPaste(activeEditor, text, {
        markdown: isMarkdown,
        exceedsBudget,
        linkSchemes,
        parseCommands,
      });
      if (link) {
        if (link === 'attachment') attachText();
        else event.preventDefault();
        return;
      }
      if (stagedListKey) return;
      const bridge = desktopBridge();
      if (!bridge?.getPasteSource || !event.nativeEvent.isTrusted || !text.trim()) return;
      const source = bridge.getPasteSource();
      if (source === 'none') return;
      const result = insertSmartPaste(
        activeEditor,
        text,
        source,
        clipboardData,
        isMarkdown,
        (payload) =>
          exceedsBudget(
            `${plainText}\n${toPlainText(payload)}`,
            formattedBody + toMatrixCustomHTML(payload, { markdown: isMarkdown })
          )
      );
      if (result === 'attachment') attachText();
      else if (result === 'inserted') event.preventDefault();
    },
    [isMarkdown, linkSchemes, parseCommands, pastePlainText, stageFiles, stagedListKey]
  );

  const attachAppLogs = useCallback(() => {
    // The export takes a moment, and this composer can move to another room or thread meanwhile:
    // the logs go only to the conversation they were asked for in.
    const { roomId, draftKey } = current.current;
    const finishStaging = beginStaging(roomId);
    void buildDiagnosticsExport()
      .then(({ blob, fileName }) =>
        stageFiles([new File([blob], fileName, { type: 'application/json' })], {
          roomId,
          draftKey,
          alwaysZip: true,
        })
      )
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('[composer] could not attach app logs', error);
      })
      .finally(finishStaging);
  }, [beginStaging, stageFiles]);

  const pickFiles = useFilePicker(
    useCallback((files: File[]) => void stageFiles(files).catch(() => undefined), [stageFiles]),
    true
  );
  // A plugin's cover over the room page's conversation takes no files for the composer under it;
  // another view of the room is not under it.
  const covered = useAtomValue(conversationCoveredAtom) && view === undefined;
  const dropZoneActive = useFileDropZone(
    fileDropContainerRef,
    useCallback(
      (files: File[]) => {
        if (view === undefined && store.get(conversationCoveredAtom)) return;
        void stageFiles(files).catch(() => undefined);
      },
      [stageFiles, store, view]
    )
  );
  const dropZoneVisible = dropZoneActive && !covered;

  // Rendering reads the owner map, so a staged list change re-renders through `roomItems`.
  const visibleItems = useStableList(roomItems.filter(ownedByCurrent));
  const claimed = useAtomValue(claimedUploadFilesAtom);
  const boardItems = useStableList(visibleItems.filter((item) => !claimed.has(item.file)));
  const visibleFiles = useMemo(() => boardItems.map((item) => item.file), [boardItems]);
  const observerAtom = useMemo(
    () => createUploadFamilyObserverAtom(roomUploadAtomFamily, visibleFiles),
    [visibleFiles]
  );
  const compressingCount = useMemo(
    () => visibleItems.filter((item) => item.compression?.status === 'compressing').length,
    [visibleItems]
  );
  const pendingStaging = useAtomValue(itemsAtom.pendingStaging);
  const isPreparing = compressingCount > 0 || pendingStaging > 0;
  const hasSendableFiles = useAtomValue(
    useMemo(
      () =>
        atom((get) =>
          deferUpload
            ? boardItems.some(
                (item) =>
                  isUploadItemReady(item) &&
                  !getTooLargeError(item.originalFile.size, maxUploadSize)
              )
            : hasSendableStagedFiles({
                staged: boardItems,
                uploads: boardItems.map((item) => get(roomUploadAtomFamily(item.file))),
              })
        ),
      [boardItems, deferUpload, maxUploadSize]
    )
  );

  // Collapsed or claimed cards are unmounted; auto-upload newly ready items here.
  useEffect(() => {
    if (deferUpload || !uploadItem || (boardOpen && !claimed.size)) return;
    const encrypted = room.hasEncryptionStateEvent();
    for (const item of visibleItems) {
      if (boardOpen && !claimed.has(item.file)) continue;
      if (!isUploadItemReady(item) || (encrypted && !item.encInfo)) continue;
      const uploadAtom = roomUploadAtomFamily(item.file);
      if (store.get(uploadAtom).status !== UploadStatus.Idle) continue;
      const tooLarge = getTooLargeError(item.file.size, maxUploadSize);
      if (tooLarge) {
        store.set(uploadAtom, { error: tooLarge });
        continue;
      }
      void uploadItem(item).catch(() => undefined);
    }
  }, [boardOpen, claimed, deferUpload, maxUploadSize, room, store, uploadItem, visibleItems]);

  // "Remove all" on the board removes the board's files, and `remove` cancels those still
  // uploading. A file that is not on the board (a recording a send holds) keeps its upload.
  const cancelUploads = useCallback(
    (uploads: Upload[]) => {
      const canceled = new Set(uploads.map((upload) => upload.file));
      access.remove(
        current.current.roomId,
        access
          .snapshot()
          .staged.filter((item) => canceled.has(item.file))
          .map((item) => item.file)
      );
    },
    [access]
  );

  const replaceItem = (item: TUploadItem, replacement: TUploadItem) => {
    store.set(itemsAtom, { type: 'REPLACE', item, replacement });
    // A send that claimed the file sends it as changed (a spoiler set after Send, say).
    enrollment.replace((entry) => entry === item, replacement);
    keepNames(roomId);
  };

  const board =
    boardItems.length > 0 ? (
      <UploadBoard
        inline={deferUpload}
        header={
          <UploadBoardHeader
            open={boardOpen}
            onToggle={() => setBoardOpen((open) => !open)}
            uploadFamilyObserverAtom={observerAtom}
            compressingCount={compressingCount}
            onCancel={cancelUploads}
          />
        }
      >
        {boardOpen && (
          <UploadBoardContent>
            {boardItems.map((item) => (
              <UploadCardRenderer
                key={`${visibleFiles.indexOf(item.file)}:${item.file.name}`}
                isEncrypted={room.hasEncryptionStateEvent()}
                autoUpload={!deferUpload}
                fileItem={item}
                setMetadata={(fileItem, metadata) =>
                  replaceItem(fileItem, { ...fileItem, metadata })
                }
                onRemove={(file) => access.remove(current.current.roomId, [file])}
                onUseOriginal={(fileItem) => void restoreOriginal(fileItem)}
                onCompressToZip={(fileItem) => void compressToZip(fileItem)}
                canUseOriginal={!enrolledFiles.has(item.file)}
                onDeferredRetry={
                  deferUpload && uploadItem
                    ? () => {
                        const isAborted = () => current.current.room !== room;
                        void prepareForSend(room, [item], { isAborted, retry: true })
                          .then(([prepared]) =>
                            prepared && !isAborted() ? uploadItem(prepared) : undefined
                          )
                          .catch(() => undefined);
                      }
                    : undefined
                }
              />
            ))}
          </UploadBoardContent>
        )}
      </UploadBoard>
    ) : null;

  return {
    access,
    itemsAtom,
    board,
    hasSendableFiles,
    isPreparing,
    isPreparingNow,
    prepareForSend,
    onPaste,
    onEditorChange,
    pickFiles,
    attachAppLogs,
    dropZoneVisible,
    lostPastes,
    dismissLostPastes,
    settlePastes,
  };
};
