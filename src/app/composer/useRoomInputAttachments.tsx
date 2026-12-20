import {
  ClipboardEvent,
  ReactNode,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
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
  uploadRecoveryAtomFamily,
  adoptUploadDraft,
  filesHeldForOtherDrafts,
  captureDraftGeneration,
  composerOfferAtom,
  getBlockedCaptionDraftKey,
  getRoomInputDraftKey,
  readBlockedCaption,
  readStoredMsgDraft,
  discardStagedUpload,
  roomIdToMsgDraftAtomFamily,
  keepStagedFileNames,
  roomIdToUploadItemsAtomFamily,
  roomUploadAtomFamily,
  composerUploadItemsAtom,
  type StagedList,
} from './roomInputDrafts';
import {
  ConversationDraftViewContext,
  useConversationDraftView,
} from '../navigation/conversationView';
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
import { isClientDeactivated } from '../matrix/client/closeClient';
import { captureAccountGuard } from './capture/liveCapture';
import { useMediaConfig } from '../matrix/hooks/useMediaConfig';
import {
  createPasteId,
  createPasteMarker,
  getPasteFileName,
  getPasteIdFromFileName,
} from '../matrix/protocol/pasteAttachmentMarker';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { shouldConvertPasteToAttachment } from './pasteAttachment';
import {
  getTooLargeError,
  hasSendableStagedFiles,
  MEDIA_UPLOAD_SIZE_KEY,
  attachmentClaimRevision,
  claimAttachmentBatch,
  isAttachmentClaimed,
  type AttachmentSnapshot,
  type DeferredPreparation,
  type RoomInputAttachmentAccess,
} from './roomInputAttachmentAccess';
import {
  claimedUploadFilesAtom,
  pendingUploadRecoveryWritesAtom,
  pendingUploadSendsAtom,
  type PendingUploadSend,
} from './pendingUploadSend';
import { conversationCoveredAtom } from '../navigation/conversationCover';
import { buildDiagnosticsExport } from '../diagnostics/diagnosticsExport';
import {
  createRoomUploadItems,
  needsUploadEncryption,
} from '../matrix/send/roomInputUploadPreparation';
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
  passive?: boolean;
  pendingUpload?: PendingUploadSend;
  uploadItem?: (item: TUploadItem) => Promise<string>;
};

type RoomInputAttachments = {
  access: RoomInputAttachmentAccess;
  /** The atom holding this composer's staged file list. */
  itemsAtom: StagedList;
  /** The upload board above the composer, or null without staged files. */
  board: ReactNode;
  /** Reads whether the current board has any visible files, including claimed files. */
  hasVisibleFiles: (predicate?: (item: TUploadItem) => boolean) => boolean;
  /** Whether at least one staged file has no prep or upload error and can be sent. */
  hasSendableFiles: boolean;
  /** Whether any staged file is compressing or inline staging is in flight for this composer. */
  isPreparing: boolean;
  /** Synchronous check for whether Send should be blocked while attachments are preparing. */
  isPreparingNow: () => boolean;
  captionOnAnotherBoard: boolean;
  captionOnAnotherBoardNow: () => boolean;
  /** Prepares staged files for `targetRoom` (encrypting iff encrypted) right before upload. */
  prepareForSend: (
    targetRoom: Room,
    items?: TUploadItem[],
    options?: DeferredPreparation
  ) => Promise<TUploadItem[]>;
  onPaste: (event: ClipboardEvent<HTMLElement>) => void;
  /** Drops paste attachments whose marker left the editor. */
  onEditorChange: (draftBefore?: Descendant[]) => void;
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

// The recorder's lease follows the original paste bytes before a send exists.
const hotData = import.meta.hot?.data as
  { pasteLeases?: WeakMap<TUploadContent, number> } | undefined;
const pasteLeases = hotData?.pasteLeases ?? new WeakMap<TUploadContent, number>();
if (hotData) hotData.pasteLeases = pasteLeases;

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
  passive = false,
  pendingUpload,
  uploadItem,
}: UseRoomInputAttachmentsOptions): RoomInputAttachments => {
  const store = useStore();
  const deferUpload = stagedListKey !== undefined;
  const maxUploadSize = useMediaConfig()[MEDIA_UPLOAD_SIZE_KEY];
  // Another view of the room (a plugin's thread view) stages its own files, and keeps no names.
  const view = useConversationDraftView();
  const appDraft = useContext(ConversationDraftViewContext);
  const durable = appDraft?.view !== undefined;
  const getDraftKey = appDraft?.getDraftKey;
  const [sameAccount] = useState(() => captureAccountGuard(store));
  const active = useCallback(
    () => sameAccount() && !isClientDeactivated(mx) && (!getDraftKey || !!getDraftKey()),
    [getDraftKey, mx, sameAccount]
  );
  const current = useRef({ room, roomId, draftKey, editor, view, passive });
  current.current = { room, roomId, draftKey, editor, view, passive };
  const listKey = useCallback(
    (targetRoomId?: string) => stagedListKey ?? targetRoomId ?? current.current.roomId,
    [stagedListKey]
  );
  const boardKey = listKey(roomId);
  const itemsAtom = composerUploadItemsAtom(boardKey, view);
  const otherCaptionBoard = useMemo(
    () =>
      atom((get) => {
        const owner = draftKey && get(uploadRecoveryAtomFamily(draftKey)).held;
        return !!(
          owner &&
          owner.fragment.length &&
          owner.board !== itemsAtom &&
          get(owner.batch.members).length
        );
      }),
    [draftKey, itemsAtom]
  );
  const captionOnAnotherBoard = useAtomValue(otherCaptionBoard);
  const captionOnAnotherBoardNow = useCallback(
    () => store.get(otherCaptionBoard),
    [otherCaptionBoard, store]
  );
  const durableList = durable ? itemsAtom : undefined;
  // Detached sends and asynchronous preparation still address the list they started with.
  const getTargetAtom = useCallback(
    (targetRoomId?: string) => {
      const key = listKey(targetRoomId ?? roomId);
      return durableList ?? (key === boardKey ? itemsAtom : composerUploadItemsAtom(key, view));
    },
    [boardKey, durableList, itemsAtom, listKey, roomId, view]
  );
  const roomItems = useAtomValue(itemsAtom);
  const [boardOpen, setBoardOpen] = useState(true);
  useEffect(() => {
    if (pendingUpload) setBoardOpen(true);
  }, [pendingUpload]);

  // Which draft owns a staged paste file.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const owners = useRef(new WeakMap<TUploadContent, string | undefined>());
  useAtomValue(attachmentClaimRevision);
  const isClaimed = useCallback(
    (item: TUploadItem) => pasteLeases.has(item.originalFile) || isAttachmentClaimed(item.file),
    []
  );

  // The names of a composer's staged files follow every change, so a reload can say what it lost.
  const keepNames = useCallback(
    (targetRoomId: string) => {
      if (!active() || !userId || view !== undefined) return;
      const key = listKey(targetRoomId);
      keepStagedFileNames(
        stagedListKey ?? getRoomInputDraftKey(userId, targetRoomId),
        store.get(roomIdToUploadItemsAtomFamily(key)),
        store
      );
    },
    [active, listKey, stagedListKey, store, userId, view]
  );

  // Paste files belong to the draft they were pasted into; other files to the room's composer,
  // whichever conversation it shows.
  const visibleOnBoard = useCallback(
    (board: StagedList, items: TUploadItem[]) => {
      const key = current.current.draftKey;
      const elsewhere = filesHeldForOtherDrafts(store.get, board, key);
      return items.filter(
        (item) =>
          !elsewhere.has(item.file) &&
          (durable ||
            !isPasteItem(item) ||
            !owners.current.has(item.file) ||
            owners.current.get(item.file) === key)
      );
    },
    [durable, store]
  );

  const access = useMemo<RoomInputAttachmentAccess>(() => {
    const upload = (file: TUploadContent): Upload => store.get(roomUploadAtomFamily(file));

    const snapshot = (
      targetRoomId?: string,
      unclaimedOnly = targetRoomId === undefined
    ): AttachmentSnapshot => {
      const board = getTargetAtom(targetRoomId);
      const all = store.get(board);
      const visible =
        targetRoomId === undefined || unclaimedOnly ? visibleOnBoard(board, all) : all;
      const staged = unclaimedOnly ? visible.filter((item) => !isClaimed(item)) : visible;
      return { staged, uploads: staged.map(({ file }) => upload(file)) };
    };

    const append = (targetRoomId: string, items: TUploadItem[]) => {
      if (!active() || items.length === 0) return;
      const key = listKey(targetRoomId);
      const owner = key === listKey() ? current.current.draftKey : undefined;
      items.forEach((item) => {
        if (!owners.current.has(item.file)) owners.current.set(item.file, owner);
        // A file that could not be prepared shows its error on its card instead of uploading.
        if (item.prepError) store.set(roomUploadAtomFamily(item.file), { error: item.prepError });
      });
      const board = getTargetAtom(key);
      store.set(board, {
        type: 'PUT',
        item: items,
      });
      keepNames(targetRoomId);
    };

    const detach = (target: string, files: TUploadContent[], withdraw: boolean) => {
      if (!files.length || (withdraw && !active())) return;
      const list = getTargetAtom(target);
      const removed = new Set(files);
      if (withdraw)
        store.get(list).forEach((item) => {
          if (removed.has(item.file)) discardStagedUpload(store, mx, item);
        });
      store.set(list, { type: withdraw ? 'WITHDRAW' : 'DETACH', files });
      files.forEach((file) => owners.current.delete(file));
      keepNames(target);
    };

    const boardAccess: RoomInputAttachmentAccess = {
      board: itemsAtom,
      snapshot,
      upload,
      append,
      remove: (target, files) => detach(target, files, true),
      release: (target, files) => detach(target, files, false),
      deliveryError: (target, item, error) => {
        const next = { ...item, deliveryError: getMatrixUploadErrorMessage(error, 'send') };
        store.set(getTargetAtom(target), { type: 'REPLACE', item, replacement: next });
      },
      claim: (items) => claimAttachmentBatch(store, items, boardAccess),
      protectPasteItems: (items) => {
        const files = items.filter(isPasteItem).map((item) => item.originalFile);
        files.forEach((file) => pasteLeases.set(file, (pasteLeases.get(file) ?? 0) + 1));
        let released = false;
        return () => {
          if (released) return;
          released = true;
          files.forEach((file) => {
            const count = (pasteLeases.get(file) ?? 1) - 1;
            if (count > 0) pasteLeases.set(file, count);
            else pasteLeases.delete(file);
          });
        };
      },
      subscribe: (listener) => {
        let subscribed = true;
        const unsubscribe = store.sub(itemsAtom, () =>
          queueMicrotask(() => {
            if (subscribed) listener();
          })
        );
        return () => {
          subscribed = false;
          unsubscribe();
        };
      },
    };
    return boardAccess;
  }, [active, getTargetAtom, isClaimed, itemsAtom, keepNames, listKey, mx, store, visibleOnBoard]);

  const onEditorChange = useCallback(
    (draftBefore?: Descendant[]) => {
      if (current.current.passive) return;
      const { roomId: activeRoomId, editor: activeEditor } = current.current;
      const present = getRoomInputPasteMarkerFileNames(activeEditor.children);
      let previous: Set<string> | undefined;
      const orphans = access.snapshot().staged.filter((item) => {
        const name = pasteFileNameOf(item);
        if (!name || present.has(name)) return false;
        // Foreground prep errors fall back to inline text and never had a chip.
        return (
          !item.prepError ||
          (!!draftBefore && (previous ??= getRoomInputPasteMarkerFileNames(draftBefore)).has(name))
        );
      });
      access.remove(
        activeRoomId,
        orphans.map((item) => item.file)
      );
    },
    [access]
  );

  // Large pastes keep their text with the draft (keptPastes.ts), so a draft that comes back after
  // a reload gets its paste files back. A chip whose text was not kept leaves the draft with a
  // notice: no chip sends without its file. Restores run one after another.
  const [lostPastes, setLostPastes] = useState(false);
  const pasteRestores = useRef(Promise.resolve(true));
  // The paste chips in the editor whose file is not staged.
  const missingPastes = useCallback((): string[] => {
    const staged = new Set(access.snapshot(undefined, false).staged.map(pasteFileNameOf));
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

  const isLiveView = useCallback(
    () => active() && mounted.current && !current.current.passive && current.current.view === view,
    [active, view]
  );

  const prepareKeptPastes = useCallback(
    async (wanted: string[], keptKey?: string) => {
      const texts = await readKeptPasteTexts(userId, wanted, keptKey);
      return prepareLocalItems(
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
    },
    [prepareLocalItems, userId]
  );

  const restorePastes = useCallback((): Promise<boolean> => {
    const restore = async (): Promise<boolean> => {
      const { roomId: restoreRoomId, draftKey: restoreDraftKey } = current.current;
      if (current.current.passive || captionOnAnotherBoardNow()) return true;
      const wanted = missingPastes();
      if (wanted.length === 0 || !userId || !active() || current.current.view !== view) return true;
      const items = await prepareKeptPastes(
        wanted,
        stagedListKey !== undefined
          ? (restoreDraftKey ?? getRoomInputDraftKey(userId, restoreRoomId))
          : undefined
      );
      const {
        roomId: activeRoomId,
        draftKey: activeDraftKey,
        editor: activeEditor,
      } = current.current;
      if (
        !isLiveView() ||
        captionOnAnotherBoardNow() ||
        (stagedListKey === undefined && activeRoomId !== restoreRoomId) ||
        activeDraftKey !== restoreDraftKey
      ) {
        return true;
      }
      const nowMissing = missingPastes();
      const stillMissing = new Set(wanted.filter((name) => nowMissing.includes(name)));
      const usable = items.filter(
        (item) => !item.prepError && stillMissing.has(pasteFileNameOf(item) ?? '')
      );
      const held = restoreDraftKey && store.get(uploadRecoveryAtomFamily(restoreDraftKey)).held;
      if (
        held &&
        held.fragment.length &&
        held.board === itemsAtom &&
        held.batch.items.length &&
        usable.length
      )
        held.batch.update([...held.batch.items, ...usable]);
      access.append(activeRoomId, usable);
      usable.forEach((item) => stillMissing.delete(pasteFileNameOf(item) ?? ''));
      if (stillMissing.size === 0) return missingPastes().length === 0;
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
  }, [
    access,
    active,
    captionOnAnotherBoardNow,
    isLiveView,
    itemsAtom,
    missingPastes,
    prepareKeptPastes,
    stagedListKey,
    store,
    userId,
    view,
  ]);
  const restorePastesRef = useRef(restorePastes);
  restorePastesRef.current = restorePastes;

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
    const items = visibleOnBoard(target, store.get(target));
    return items.some((item) => item.compression?.status === 'compressing');
  }, [getTargetAtom, store, visibleOnBoard]);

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
    isClaimed,
    getTargetAtom,
    keepNames,
  });

  // The first eligible view adopts the parked batch before publishing its shared caption.
  useLayoutEffect(() => {
    if (passive || stagedListKey || !draftKey || !view) return undefined;
    const recovery = uploadRecoveryAtomFamily(draftKey);
    const blockedCaption = roomIdToMsgDraftAtomFamily(getBlockedCaptionDraftKey(draftKey));
    const eligibility = composerOfferAtom(
      draftKey,
      [],
      resolveCanonicalThreadRootId,
      undefined,
      view
    );
    const ready = atom((get) => {
      if (get(pendingUploadRecoveryWritesAtom).some(({ key }) => key === draftKey)) return false;
      const { held, parked } = get(recovery);
      if (held && get(held.batch.members).length) return false;
      if (get(blockedCaption).length) return get(eligibility) === 'empty';
      return !!parked?.batch.items.length && (!durable || get(eligibility) === 'empty');
    });
    let disposed = false;
    const sameGeneration = captureDraftGeneration(userId);
    const adopt = async () => {
      if (disposed || !sameGeneration() || !active()) return;
      const caption = readBlockedCaption(store, draftKey);
      if (!store.get(ready)) return;
      // Another tab can fill the normal draft without changing this store's eligibility.
      if (caption.length && readStoredMsgDraft(draftKey).length) return;
      const parkedPastes = new Set(store.get(recovery).parked?.batch.items.map(pasteFileNameOf));
      const missing = [...getRoomInputPasteMarkerFileNames(caption)].filter(
        (name) => !parkedPastes.has(name)
      );
      const restored = missing.length ? await prepareKeptPastes(missing, draftKey) : [];
      if (disposed || !sameGeneration() || !active()) return;
      if (missing.length) {
        if (readBlockedCaption(store, draftKey) !== caption) {
          scheduleAdoption();
          return;
        }
        if (!store.get(ready) || readStoredMsgDraft(draftKey).length) return;
      }
      const staged = new Set(store.get(itemsAtom).map((item) => item.file));
      const offer = store.get(recovery).parked;
      const items = [...(offer?.batch.items ?? []), ...restored.filter((item) => !item.prepError)];
      const batch = offer?.batch ?? access.claim([]);
      batch.update(items);
      batch.settle();
      store.set(recovery, (state) => ({ ...state, parked: undefined }));
      access.append(
        roomId,
        items.filter((item) => !staged.has(item.file))
      );
      adoptUploadDraft(
        store,
        itemsAtom,
        {
          key: draftKey,
          fragment: caption,
          batch,
          reply: offer?.fragment === caption ? offer.reply : undefined,
        },
        view
      );
      if (caption.length) {
        store.set(blockedCaption, []);
        if (
          missing.some(
            (name) => !restored.some((item) => !item.prepError && pasteFileNameOf(item) === name)
          )
        )
          void restorePastesRef.current().catch(() => undefined);
      }
    };
    // Recheck after Slate saves and the voice view registers in layout. Cleanup revokes a queued
    // adoption when its view leaves on Back or a step.
    const scheduleAdoption = () => {
      if (store.get(ready)) queueMicrotask(() => void adopt().catch(() => undefined));
    };
    const unsubscribe = store.sub(ready, scheduleAdoption);
    queueMicrotask(() => void adopt().catch(() => undefined));
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [
    access,
    active,
    draftKey,
    durable,
    itemsAtom,
    passive,
    prepareKeptPastes,
    roomId,
    stagedListKey,
    store,
    userId,
    view,
  ]);

  // Prepare for the current encryption requirement, including files that uploaded before it changed.
  const prepareForSend = useCallback(
    async (
      targetRoom: Room,
      explicitItems?: TUploadItem[],
      options?: DeferredPreparation
    ): Promise<TUploadItem[]> => {
      const targetAtom = getTargetAtom(targetRoom.roomId);
      const aborted = () => !active() || options?.isAborted?.();
      const readyForPrep = (item: TUploadItem) =>
        (options?.batch
          ? options.batch.active() &&
            options.batch.items.some((member) => member.file === item.file)
          : (options?.retry && item.prepError) || !isClaimed(item)) &&
        isUploadItemReady(options?.retry ? { ...item, prepError: undefined } : item);
      const candidates = (explicitItems ?? access.snapshot().staged).filter(readyForPrep);
      if (options?.allOrNothing && candidates.length !== explicitItems?.length) return [];
      if (candidates.length === 0) return candidates;

      const startGen = getMediaCompressionGeneration();
      const encrypted = targetRoom.hasEncryptionStateEvent();
      const ready: TUploadItem[] = [];
      for (const item of candidates) {
        if (aborted()) return [];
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
        if (getMediaCompressionGeneration() !== startGen || aborted()) return [];
        const liveAfter = store.get(targetAtom).find((entry) => entry.file === liveBefore.file);
        if (!prepared || !liveAfter || !readyForPrep(liveAfter)) continue;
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
        store.set(targetAtom, { type: 'REPLACE', item: liveAfter, replacement });
        if (replacement.file !== liveAfter.file) roomUploadAtomFamily.remove(liveAfter.file);
        const preparedTooLarge = !replacement.prepError
          ? getTooLargeError(replacement.file.size, maxUploadSize)
          : undefined;
        if (preparedTooLarge) {
          store.set(roomUploadAtomFamily(replacement.file), { error: preparedTooLarge });
        }
        const isReady = !replacement.prepError && !preparedTooLarge;
        if (isReady) ready.push(replacement);
        else if (options?.allOrNothing) break;
      }
      return ready;
    },
    [access, active, getTargetAtom, isClaimed, maxUploadSize, mx, store]
  );

  // A preview can display the text, but must not recover or clean up another board's pastes.
  useEffect(() => {
    if (passive) return;
    setLostPastes(false);
    restorePastesRef
      .current()
      .then(() => {
        const {
          roomId: activeRoomId,
          draftKey: activeDraftKey,
          editor: activeEditor,
        } = current.current;
        if (!userId || !isLiveView() || activeRoomId !== roomId || activeDraftKey !== draftKey) {
          return undefined;
        }
        const keptDraftKey = draftKey ?? getRoomInputDraftKey(userId, roomId);
        const held = getRoomInputPasteMarkerFileNames(activeEditor.children);
        // A pending send can still need its pastes after clearing the editor.
        for (const item of store.get(pendingUploadSendsAtom).get(keptDraftKey)?.batch.items ?? []) {
          const fileName = pasteFileNameOf(item);
          if (fileName) held.add(fileName);
        }
        const keys = [keptDraftKey, getBlockedCaptionDraftKey(keptDraftKey)];
        return forgetPastesOutsideDraft(userId, keptDraftKey, (name) => {
          // A recovery can publish before the cursor runs, including from another tab.
          return (
            held.has(name) ||
            keys.some((key) =>
              getRoomInputPasteMarkerFileNames(store.get(roomIdToMsgDraftAtomFamily(key))).has(name)
            ) ||
            keys.some((key) => getRoomInputPasteMarkerFileNames(readStoredMsgDraft(key)).has(name))
          );
        });
      })
      .catch(() => undefined);
  }, [draftKey, isLiveView, passive, roomId, store, userId]);

  // Synchronous when every chip has its file, so a plain send starts in the same task.
  const settlePastes = useCallback(
    (): true | Promise<boolean> =>
      missingPastes().length === 0 ? true : restorePastesRef.current(),
    [missingPastes]
  );
  const dismissLostPastes = useCallback(() => setLostPastes(false), []);

  const stageFiles = useCallback(
    async (files: File[], asked?: { roomId: string; draftKey?: string; alwaysZip?: boolean }) => {
      if (files.length === 0 || !active()) return;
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
        if (!active() || (!mounted.current && (!durable || asked))) return false;
        if (
          asked &&
          (current.current.roomId !== asked.roomId ||
            current.current.draftKey !== asked.draftKey ||
            current.current.view !== view)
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
      active,
      beginStaging,
      compressInlineImages,
      createPendingAutoZip,
      createPendingVideo,
      durable,
      mx,
      prepareLocalItems,
      store,
      view,
    ]
  );

  const pastePlainText = useCallback(
    async (text: string) => {
      const sameGeneration = captureDraftGeneration(userId);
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
        if (!active() || (!mounted.current && !durable)) return;
        const destination = getDraftKey?.() ?? pasteDraftKey;
        const [item] = items;
        if (!item) return;
        const here =
          mounted.current &&
          (stagedListKey !== undefined || current.current.roomId === pasteRoomId) &&
          current.current.draftKey === destination &&
          current.current.view === view;
        // An offscreen encryption error keeps the errored file and its chip, not raw draft text.
        const node =
          item.prepError && (here || !durable)
            ? { text }
            : createRoomInputPasteMarkerElement({
                ...marker,
                raw: createPasteMarker(marker),
              });

        // Completing offscreen must not add a disk copy of the pasted text.
        if (!item.prepError && userId && (here || !durable)) {
          const keptDraftKey = destination ?? getRoomInputDraftKey(userId, pasteRoomId);
          keepPasteText(userId, keptDraftKey, fileName, text, sameGeneration).catch(
            () => undefined
          );
        }

        if (here) {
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
        store.set(getTargetAtom(pasteRoomId), {
          type: 'PUT',
          item: items,
        });
        keepNames(pasteRoomId);
        if (destination) {
          const draftAtom = roomIdToMsgDraftAtomFamily(destination);
          store.set(draftAtom, appendToDraft(store.get(draftAtom), node));
        }
      } finally {
        finishStaging();
      }
    },
    [
      access,
      active,
      beginStaging,
      durable,
      getDraftKey,
      getTargetAtom,
      keepNames,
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
  const visibleItems = useStableList(visibleOnBoard(itemsAtom, roomItems));
  const claimed = useAtomValue(claimedUploadFilesAtom);
  // A claimed file can still be visible after its pending row finishes.
  const boardItems = useStableList(visibleItems.filter(({ file }) => !claimed.has(file)));
  // A foreground prep error leaves inline text, not a chip. Read the existing draft for the
  // Retry button, including on reopen before Slate hydrates; check the live editor on Retry.
  const failedPasteChips = useAtomValue(
    useMemo(
      () =>
        atom((get) =>
          !deferUpload &&
          durable &&
          draftKey &&
          boardItems.some((item) => item.prepError && isPasteItem(item))
            ? getRoomInputPasteMarkerFileNames(get(roomIdToMsgDraftAtomFamily(draftKey)))
            : undefined
        ),
      [boardItems, deferUpload, draftKey, durable]
    )
  );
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
    if (passive || deferUpload || !uploadItem || (boardOpen && !claimed.size)) return;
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
  }, [
    boardOpen,
    claimed,
    deferUpload,
    maxUploadSize,
    passive,
    room,
    store,
    uploadItem,
    visibleItems,
  ]);

  // "Remove all" on the board removes the board's files, and `remove` cancels those still
  // uploading. A file that is not on the board (a recording a send holds) keeps its upload.
  const cancelUploads = useCallback(
    (uploads: Upload[]) => {
      const canceled = new Set(uploads.map((upload) => upload.file));
      access.remove(
        current.current.roomId,
        access
          .snapshot(undefined, false)
          .staged.filter((item) => canceled.has(item.file))
          .map((item) => item.file)
      );
    },
    [access]
  );

  const replaceItem = (item: TUploadItem, replacement: TUploadItem) => {
    store.set(itemsAtom, { type: 'REPLACE', item, replacement });
    keepNames(roomId);
  };

  const retryPreparation = (item: TUploadItem) => {
    if (passive) return undefined;
    const pasteName = deferUpload ? undefined : pasteFileNameOf(item);
    const canRetry = deferUpload
      ? !!uploadItem && (!!item.prepError || !isClaimed(item))
      : pasteName === undefined
        ? needsUploadEncryption(room, item)
        : !!item.prepError && failedPasteChips?.has(pasteName);
    if (!canRetry) return undefined;
    return () => {
      const isAborted = () =>
        !isLiveView() ||
        current.current.room !== room ||
        current.current.draftKey !== draftKey ||
        (pasteName !== undefined &&
          !getRoomInputPasteMarkerFileNames(current.current.editor.children).has(pasteName));
      void prepareForSend(room, [item], { isAborted, retry: true })
        .then(([prepared]) =>
          deferUpload && prepared && !isAborted() ? uploadItem?.(prepared) : undefined
        )
        .catch(() => undefined);
    };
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
                autoUpload={!deferUpload && !passive}
                fileItem={item}
                setMetadata={(fileItem, metadata) =>
                  replaceItem(fileItem, { ...fileItem, metadata })
                }
                onRemove={(file) => access.remove(current.current.roomId, [file])}
                onUseOriginal={(fileItem) => void restoreOriginal(fileItem)}
                onCompressToZip={(fileItem) => void compressToZip(fileItem)}
                canUseOriginal={!isClaimed(item)}
                onPrepareRetry={retryPreparation(item)}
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
    hasVisibleFiles: (predicate) => {
      const pendingClaims = store.get(claimedUploadFilesAtom);
      return visibleOnBoard(itemsAtom, store.get(itemsAtom)).some(
        (item) => !pendingClaims.has(item.file) && (!predicate || predicate(item))
      );
    },
    hasSendableFiles,
    isPreparing,
    isPreparingNow,
    captionOnAnotherBoard,
    captionOnAnotherBoardNow,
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
