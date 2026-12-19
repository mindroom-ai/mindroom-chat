import type { createStore } from 'jotai';
import type { IContent, MatrixClient, Room } from 'matrix-js-sdk';
import {
  createEditor,
  Range as SlateRange,
  Transforms,
  type BaseRange,
  type Descendant,
  type Editor,
} from 'slate';
import { createParagraphElement, isEmptyEditor, withInlineElements } from '../../editor/utils';
import type { ThreadForkRef } from '../../event-store/threads/threadFork';
import { isSignalBridgeRoom } from '../../matrix/bridgeDetection';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { MID_TURN_MODE_KEY } from '../../matrix/protocol/midTurn';
import type { ThreadModelContent } from '../../matrix/protocol/threadModel';
import { getActiveSession } from '../../matrix/session/sessions';
import type { TUploadContent } from '../../matrix/matrix';
import { isUploadItemReady, UploadStatus, type TUploadItem } from '../../matrix/state/upload';
import { needsUploadEncryption } from '../../matrix/send/roomInputUploadPreparation';
import { getPendingThreadModelChange } from '../../models/modelController';
import type { MidTurnMode } from '../../preferences/midTurnModes';
import type { SlashCommand } from '../commands/useCommands';
import { composeTextMessage, withMention } from '../composeTextMessage';
import {
  hasMissingPasteAttachmentForText,
  prepareAndUploadDeferredAttachments,
  type DeferredPreparation,
  type RoomInputAttachmentAccess,
} from '../roomInputAttachmentAccess';
import {
  detachedDictationErrorAtom,
  detachedDictationSendsAtom,
  adoptedCaptionOf,
  draftRecoveryEligibility,
  parseSpaceThreadsDraftKey,
  restoreTextToDraft,
  roomUploadAtomFamily,
  spaceThreadsDestinationAtomFamily,
  spaceThreadsHasContentDraftAtom,
  spaceThreadsHasDraftAtom,
  type DetachedDictationError,
  type DetachedDictationSend,
  type IReplyDraft,
} from '../roomInputDrafts';
import { settleUploadDraft, type UploadDraftRecovery } from '../recoverUploadDraft';
import { readActingCommand, readUnknownCommand } from '../slashCommandQuery';
import type { AgentCommandItem } from '../commands/agentCommands';
import {
  forgetDeliveredPaste,
  LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR,
  LIFECYCLE_COMPLETE_UNFINISHED_ERROR,
  skipsRootModel,
  type RoomInputSendContext,
  type StartRoomInputSendSessionOptions,
} from '../useRoomInputSendSessionController';
import { deleteCapture, releaseCapture } from '../capture/captureJournal';
import {
  captureAccountGuard,
  restoreDictationCapture,
  trackCaptureDiscard,
} from '../capture/liveCapture';
import type { DictationFinishResult, DictationSession } from './dictationSession';
import { resolveErrorTarget } from './dictationErrorTarget';
import { insertDictatedText } from './insertDictatedText';

export {
  detachedDictationErrorAtom,
  detachedDictationSendsAtom,
  type DetachedDictationError,
  type DetachedDictationSend,
};

type JotaiStore = ReturnType<typeof createStore>;

type ComposerContext = { roomId: string; threadId: string | undefined };

export type MountedDictationOwner = {
  insertDictatedText: (text: string, focus: boolean, session: DictationSession) => void;
  restoreText: (fragment: Descendant[]) => void;
  restoreReplyDraft: (replyDraft: IReplyDraft) => void;
  restoreAttachments: (roomId: string, items: TUploadItem[]) => void;
  onCommandProblem: (unknownCommand: string, explicitMode?: MidTurnMode) => void;
  onNoSpeech: () => void;
};

const mountedOwnersByStore = new WeakMap<JotaiStore, Map<string, Set<MountedDictationOwner>>>();

/** Tracks mounted composers per stable send key so background completions reach a live view. */
export const registerMountedDictationOwner = (
  store: JotaiStore,
  sendKey: string,
  owner: MountedDictationOwner
): (() => void) => {
  let map = mountedOwnersByStore.get(store);
  if (!map) {
    map = new Map();
    mountedOwnersByStore.set(store, map);
  }
  let set = map.get(sendKey);
  if (!set) {
    set = new Set();
    map.set(sendKey, set);
  }
  set.add(owner);
  return () => {
    set.delete(owner);
    if (set.size === 0) map.delete(sendKey);
  };
};

export const getMountedOwner = (
  store: JotaiStore,
  sendKey: string
): MountedDictationOwner | undefined => {
  const set = mountedOwnersByStore.get(store)?.get(sendKey);
  return set && set.size > 0 ? [...set][set.size - 1] : undefined;
};

const hasDocContent = (children: Descendant[]): boolean => !isEmptyEditor({ children });

/** Merges dictated text into a cloned Slate document off-DOM, keeping inline nodes and marks. */
export const mergeDictatedDoc = (
  docSnapshot: Descendant[],
  rawText: string,
  savedSelection: BaseRange | null,
  pendingMarks: Record<string, unknown> | null
): Editor => {
  const scratch = withInlineElements(createEditor());
  scratch.children =
    docSnapshot.length > 0 ? structuredClone(docSnapshot) : [createParagraphElement()];
  if (pendingMarks && (!savedSelection || SlateRange.isCollapsed(savedSelection))) {
    if (savedSelection) {
      try {
        Transforms.select(scratch, savedSelection);
      } catch {
        // Out-of-bounds selection falls back to end of doc in insertDictatedText.
      }
    }
    scratch.marks = { ...pendingMarks };
  }
  insertDictatedText(scratch, rawText, savedSelection, { focus: false });
  return scratch;
};

const VOICE_SEND_FALLBACK_ERROR = 'Could not send voice message.';

export type CreateVoiceUploadItems = (
  file: File,
  duration: number,
  waveform: number[] | undefined,
  targetRoom?: Room
) => Promise<TUploadItem[]>;

export type DetachedDictationAsk = {
  agentUserId: string;
  isDirect?: boolean;
  canSend: (sentTo?: Room) => boolean;
  onSendingChange?: (sending: boolean) => void;
  onLocalEcho?: (eventId: string, room: Room) => void;
};

export type StartDetachedDictationSendInput = {
  store: JotaiStore;
  mx: MatrixClient;
  ownerKey: string;
  draftKey: string;
  roomName: string;
  sendContext: RoomInputSendContext;
  composerContext: ComposerContext;
  session: DictationSession;
  modelChange?: NonNullable<ReturnType<typeof getPendingThreadModelChange>> & {
    threadId: string | undefined;
    pendingMessage: string;
    onUnconfirmed: () => boolean;
  };
  docSnapshot: Descendant[];
  recovery?: UploadDraftRecovery;
  savedSelection: BaseRange | null;
  pendingMarks: Record<string, unknown> | null;
  stagedSnapshot: TUploadItem[];
  tracksEnrollment: boolean;
  rootModel?: ThreadModelContent;
  midTurnMode: MidTurnMode;
  explicitMidTurnMode: boolean;
  isMarkdown: boolean;
  ownUserId: string | undefined;
  linkSchemes?: readonly string[];
  parseCommands: boolean;
  commandsSnapshot: Record<string, SlashCommand>;
  mindroomCommands: readonly AgentCommandItem[];
  ask?: DetachedDictationAsk;
  forkFrom?: ThreadForkRef;
  attachments: RoomInputAttachmentAccess;
  sessions: {
    startSendSession: (options?: StartRoomInputSendSessionOptions) => Promise<void>;
    restoreText: (context: ComposerContext, fragment: Descendant[]) => void;
  };
  restoreReplyDraft: (replyDraft: IReplyDraft) => void;
  restoreRootModelDraft?: (room: Room, content: ThreadModelContent) => void;
  dismissLostNotices?: () => void;
  /** Prepares/encrypts a fallback voice message File for `targetRoom`. */
  createVoiceUploadItems?: CreateVoiceUploadItems;
  /** Uploads a staged attachment right before send when deferred (Home) or voice fallback. */
  uploadItem?: (item: TUploadItem) => Promise<string>;
  /** The destination-picker draft defers all attachments, not just ones that need encryption. */
  deferredDraft?: boolean;
  /** Prepares/encrypts staged attachments for `room` right before uploading them. */
  prepareAttachmentsForSend?: (
    room: Room,
    items: TUploadItem[],
    options?: DeferredPreparation
  ) => Promise<TUploadItem[]>;
};

export type HandoffComposerDictationInput = Omit<
  StartDetachedDictationSendInput,
  | 'docSnapshot'
  | 'savedSelection'
  | 'pendingMarks'
  | 'stagedSnapshot'
  | 'tracksEnrollment'
  | 'rootModel'
  | 'sendContext'
  | 'commandsSnapshot'
> & {
  editor: Editor;
  room: Room;
  roomId: string;
  threadId?: string;
  replyDraft?: IReplyDraft;
  threadingEnabled: boolean;
  savedSelection: BaseRange | null;
  commands: Record<string, SlashCommand>;
  preExistingContent?: IContent;
  takeRootModelDraft: (room: Room) => ThreadModelContent | undefined;
  createVoiceUploadItems: CreateVoiceUploadItems;
  uploadItem: (item: TUploadItem) => Promise<string>;
  clearReplyDraft: (ctx: { roomId: string; replyDraft?: IReplyDraft }) => void;
  resetComposer: () => void;
  stopTyping: () => void;
};

/** Snapshots composer state, enrolls/starts staged uploads, resets composer, and starts handoff. */
export const handoffComposerDictationSend = (
  params: HandoffComposerDictationInput
): DetachedDictationSend => {
  const { editor, room, roomId, threadId, replyDraft, threadingEnabled, ask, attachments, store } =
    params;
  const docSnapshot = structuredClone(editor.children);
  const pendingMarks = editor.marks ? { ...editor.marks } : null;
  const savedSelection =
    params.savedSelection ?? (editor.selection ? structuredClone(editor.selection) : null);
  const stagedSnapshot = attachments.snapshot().staged.filter(isUploadItemReady);
  const rootModel =
    !ask &&
    !params.forkFrom &&
    threadingEnabled &&
    !threadId &&
    !replyDraft &&
    !skipsRootModel(params.preExistingContent)
      ? params.takeRootModelDraft(room)
      : undefined;
  if (stagedSnapshot.length > 0) {
    attachments.enroll(stagedSnapshot);
    // Deferred composers (Home) wait until Send commits to encrypt and upload for the target room.
    if (!params.deferredDraft && !ask) {
      stagedSnapshot.forEach((item) => {
        if (needsUploadEncryption(room, item)) return;
        if (store.get(roomUploadAtomFamily(item.file)).status === UploadStatus.Idle) {
          void params.uploadItem(item).catch(() => undefined);
        }
      });
    }
  }
  const tracksEnrollment =
    stagedSnapshot.length > 0 &&
    attachments.snapshot(roomId).enrolled.some((entry) => entry.file === stagedSnapshot[0]!.file);
  let recovery = params.recovery;
  const reply = recovery?.reply;
  if (
    recovery?.adopted &&
    reply &&
    reply.value === replyDraft &&
    store.get(reply.atom) === reply.value
  ) {
    // The view can move to a different thread while this attempt owns its reply.
    store.set(reply.atom, undefined);
    recovery = { ...recovery, replyTaken: true };
  } else if (replyDraft && !params.modelChange && !recovery?.adopted) {
    params.clearReplyDraft({ roomId, replyDraft });
  }
  params.resetComposer();
  params.stopTyping();
  ask?.onSendingChange?.(true);
  return startDetachedDictationSend({
    ...params,
    recovery,
    sendContext: {
      roomId,
      room,
      threadId,
      replyDraft,
      threadingEnabled,
      signalBridgedRoom: isSignalBridgeRoom(room),
    },
    docSnapshot,
    savedSelection,
    pendingMarks,
    stagedSnapshot,
    tracksEnrollment,
    rootModel,
    commandsSnapshot: { ...params.commands },
  });
};

/** Hands a recording/paused dictation session off to finish and send in the background. */
export const startDetachedDictationSend = (
  input: StartDetachedDictationSendInput
): DetachedDictationSend => {
  const { store, mx, ownerKey, sendContext, composerContext, session, ask, attachments } = input;
  const { modelChange } = input;
  const { roomId, replyDraft } = sendContext;
  const sameAccount = captureAccountGuard(store);
  const { sessionId, deviceId } = getActiveSession() ?? {};
  const destinationAtom =
    parseSpaceThreadsDraftKey(ownerKey) === undefined
      ? undefined
      : spaceThreadsDestinationAtomFamily(ownerKey);
  const isDeferredSend = Boolean(ask || input.deferredDraft);
  let currentStaged = input.stagedSnapshot;
  const enrolledFileRefs = new Set(currentStaged.map((item) => item.file));
  const sentCompanionFiles = new Set<TUploadContent>();
  let createdThreadId: string | undefined;
  let aborted = false;
  let discarded = false;
  let sendCommitted = false;
  let accountRestored = false;
  let sendSessionOwnsDraft = false;
  const journalId = session.getJournalId();
  let currentEntry!: DetachedDictationSend;
  const isLive = () => !aborted && !discarded && sameAccount();
  const settleJournal = (targetJournalId = journalId, delivered = false) => {
    if (!targetJournalId) return;
    const remove = () => deleteCapture(targetJournalId).catch(() => undefined);
    if (isLive()) void trackCaptureDiscard(store, remove);
    else if (delivered) void remove();
    else releaseCapture(targetJournalId);
  };
  const isUnsentCompanion = (item: TUploadItem): boolean =>
    !sentCompanionFiles.has(item.file) && !sentCompanionFiles.has(item.originalFile);
  const hasUnsentStaged = (
    stillStaged: readonly TUploadItem[],
    readyOrigs?: ReadonlySet<TUploadContent>,
    captured = currentStaged
  ): boolean => {
    const stillStagedOrigs = new Set(stillStaged.map((entry) => entry.originalFile));
    return captured.some(
      (item) =>
        isUnsentCompanion(item) &&
        stillStagedOrigs.has(item.originalFile) &&
        !readyOrigs?.has(item.originalFile)
    );
  };

  // A file dropped by late encryption prep must not disappear while its original is still staged.
  const hasUnpreparedRetainedCompanion = (room: Room, activeStaged: readonly TUploadItem[]) =>
    !isDeferredSend &&
    hasUnsentStaged(
      attachments.snapshot(roomId).staged,
      new Set(activeStaged.map((item) => item.originalFile)),
      input.stagedSnapshot.filter((item) => needsUploadEncryption(room, item))
    );

  const getActiveStaged = (): TUploadItem[] => {
    if (currentStaged.length === 0) return [];
    if (!input.tracksEnrollment) {
      return currentStaged.filter((item) => isUploadItemReady(item) && isUnsentCompanion(item));
    }
    const snap = attachments.snapshot(roomId);
    const enrolledByFile = new Map(snap.enrolled.map((i) => [i.file, i]));
    const stagedByFile = isDeferredSend ? new Map(snap.staged.map((i) => [i.file, i])) : undefined;
    return currentStaged
      .map((item) => enrolledByFile.get(item.file) ?? stagedByFile?.get(item.file))
      .filter(
        (item): item is TUploadItem =>
          item !== undefined && isUploadItemReady(item) && isUnsentCompanion(item)
      );
  };

  const clearEnrollments = () => {
    if (enrolledFileRefs.size === 0) return;
    const files = [...enrolledFileRefs];
    // A later continuation must not release a new send's claim on these files.
    enrolledFileRefs.clear();
    attachments.clearEnrollment(files);
  };

  const clearMatchingError = () => {
    if (sameAccount() && store.get(detachedDictationErrorAtom)?.ownerKey === ownerKey) {
      store.set(detachedDictationErrorAtom, undefined);
    }
  };

  const removeEntry = () => {
    const current = store.get(detachedDictationSendsAtom);
    if (current.get(ownerKey) !== currentEntry) return;
    const next = new Map(current);
    next.delete(ownerKey);
    store.set(detachedDictationSendsAtom, next);
  };

  const releaseEmptyDraftDestination = () => {
    // An unmounted composer doesn't get onRoomMessageSent after its last file is consumed.
    if (
      destinationAtom &&
      isLive() &&
      store.get(destinationAtom) === roomId &&
      !store.get(spaceThreadsHasDraftAtom(ownerKey))
    ) {
      store.set(destinationAtom, undefined);
    }
  };

  const restoreAdopted = (fragment: Descendant[], stop: 'restore' | 'dispose') =>
    settleUploadDraft({ fragment, recovery: input.recovery }, stop, {
      origin: attachments,
      files: getActiveStaged().map(({ file }) => file),
    });

  const restoreDocOnAccountSwitch = (lateCaption?: Descendant[]) => {
    if (discarded || accountRestored || sendSessionOwnsDraft || !input.ownUserId) return;
    const eligibility = draftRecoveryEligibility(input.ownUserId, sessionId, deviceId);
    if (!eligibility) return;
    const fragment = (eligibility === 'sole-owner' && lateCaption) || input.docSnapshot;
    if (!hasDocContent(fragment)) return;
    accountRestored = true;
    if (destinationAtom) store.set(destinationAtom, roomId);
    if (input.recovery) restoreAdopted(fragment, 'dispose');
    else restoreTextToDraft(store, input.draftKey, fragment);
  };

  const restoreTextFragment = (fragment: Descendant[]) => {
    if (destinationAtom) store.set(destinationAtom, roomId);
    const owner = getMountedOwner(store, ownerKey);
    if (input.recovery) restoreAdopted(fragment, 'restore');
    else if (owner) owner.restoreText(fragment);
    else input.sessions.restoreText(composerContext, fragment);
  };

  const restoreDraftAndCleanup = (fragment: Descendant[]) => {
    try {
      if (hasDocContent(fragment)) restoreTextFragment(fragment);
      const owner = getMountedOwner(store, ownerKey);
      if (replyDraft && !modelChange && !input.recovery?.adopted) {
        if (owner) owner.restoreReplyDraft(replyDraft);
        else input.restoreReplyDraft(replyDraft);
      }
      if (input.rootModel) {
        input.restoreRootModelDraft?.(mx.getRoom(roomId) ?? sendContext.room, input.rootModel);
      }
      const activeStaged = getActiveStaged();
      if (!input.recovery && activeStaged.length > 0 && owner) {
        if (destinationAtom) store.set(destinationAtom, roomId);
        owner.restoreAttachments(roomId, activeStaged);
      }
      clearEnrollments();
    } finally {
      removeEntry();
      clearMatchingError();
      ask?.onSendingChange?.(false);
    }
  };

  const restoreAndSettle = (fragment: Descendant[]) => {
    restoreDraftAndCleanup(fragment);
    settleJournal();
  };

  const describeVoiceFallbackError = (error: unknown): string => {
    const message = error instanceof Error ? error.message.trim() : '';
    if (
      !message ||
      message === LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR ||
      message === LIFECYCLE_COMPLETE_UNFINISHED_ERROR
    ) {
      return VOICE_SEND_FALLBACK_ERROR;
    }
    return message;
  };

  const abortDetachedSend = () => {
    session.reset();
    restoreDocOnAccountSwitch();
    clearEnrollments();
    removeEntry();
  };

  const setEntryStatus = (
    status: 'sending' | 'failed',
    errorMessage?: string
  ): DetachedDictationSend => {
    currentEntry = {
      ownerKey,
      roomId,
      roomName: input.roomName,
      status,
      elapsedMs,
      canCancel: !sendCommitted,
      ...(modelChange && { warnBeforeUnload: true }),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      session,
      retryAndSend,
      sendAsVoice,
      insertPartial,
      discard,
      abort,
    };
    if (sameAccount()) {
      const next = new Map(store.get(detachedDictationSendsAtom));
      next.set(ownerKey, currentEntry);
      store.set(detachedDictationSendsAtom, next);
    }
    return currentEntry;
  };

  const showError = (kind: DetachedDictationError['kind']) => {
    store.set(detachedDictationErrorAtom, {
      ownerKey,
      roomName: input.roomName,
      kind,
      target: resolveErrorTarget({
        mx,
        ownerKey,
        roomId,
        threadId: sendContext.threadId,
        forkFrom: input.forkFrom,
        isHomeAsk: ask !== undefined,
      }),
    });
  };

  const reportUnconfirmedModelChange = () => {
    if (modelChange && !modelChange.onUnconfirmed()) showError('modelChangeNotConfirmed');
  };

  const markFailed = (errorMessage?: string) => {
    setEntryStatus('failed', errorMessage);
    if (!getMountedOwner(store, ownerKey)) showError('failed');
  };

  const detectBlockedSlashCommand = (
    children: Descendant[]
  ): { kind: 'unknown'; command: string } | { kind: 'acting' } | undefined => {
    if (ask) return undefined;
    const unknownCommand = readUnknownCommand(
      children,
      input.commandsSnapshot,
      input.mindroomCommands
    );
    if (unknownCommand !== undefined) return { kind: 'unknown', command: unknownCommand };
    if (readActingCommand(children, input.commandsSnapshot)) return { kind: 'acting' };
    return undefined;
  };

  const composeDetachedTextContent = (scratch: Editor): IContent | undefined => {
    const rawContent = composeTextMessage(
      scratch,
      input.isMarkdown,
      input.ownUserId,
      input.linkSchemes,
      input.parseCommands
    );
    return rawContent
      ? {
          ...(ask ? withMention(rawContent, ask.agentUserId) : rawContent),
          [MID_TURN_MODE_KEY]: input.midTurnMode,
        }
      : undefined;
  };

  const buildSendSessionBase = (liveRoom: Room, textContent: IContent | undefined) => ({
    textContent,
    midTurnMode: input.midTurnMode,
    explicitMidTurnMode: input.explicitMidTurnMode,
    context: {
      ...sendContext,
      threadId: createdThreadId ?? sendContext.threadId,
      room: liveRoom,
      signalBridgedRoom: isSignalBridgeRoom(liveRoom),
    },
    composerContext,
    composerAlreadyReset: true,
    beforeSend: (sentTo: Room) => isLive() && (!ask || ask.canSend(sentTo)),
    onLocalEchoCreated: ask?.onLocalEcho
      ? (eventId: string, sentRoom: Room) => {
          if (sameAccount()) ask.onLocalEcho?.(eventId, sentRoom);
        }
      : undefined,
  });

  const prepareCompanionStaged = async (
    liveRoom: Room,
    activeStaged: TUploadItem[],
    textContent: IContent | undefined,
    requireAllStaged = false
  ): Promise<
    | { status: 'aborted' }
    | { status: 'missingPaste' }
    | { status: 'failedUpload' }
    | { status: 'ready'; items: TUploadItem[] }
  > => {
    const { prepareAttachmentsForSend } = input;
    if (!prepareAttachmentsForSend) {
      return { status: 'ready', items: activeStaged };
    }
    const preparation: DeferredPreparation = {
      isAborted: () => !isLive(),
      onReplace: (prev, next) => {
        currentStaged = currentStaged.map((item) => (item.file === prev.file ? next : item));
        enrolledFileRefs.delete(prev.file);
        enrolledFileRefs.add(next.file);
      },
    };
    if (!isDeferredSend) {
      const toPrepare = activeStaged.filter((item) => needsUploadEncryption(liveRoom, item));
      if (toPrepare.length > 0) {
        const prepared = await prepareAttachmentsForSend(liveRoom, toPrepare, preparation);
        if (!isLive()) return { status: 'aborted' };
        const originals = new Set(toPrepare.map((item) => item.originalFile));
        const preparedFiles = new Set(prepared.map((item) => item.file));
        const staged = attachments.snapshot(roomId).staged;
        if (
          staged.some((item) => originals.has(item.originalFile) && !preparedFiles.has(item.file))
        ) {
          return { status: 'failedUpload' };
        }
        // Start the replacements' uploads but let the ordinary send controller await them.
        for (const item of staged) {
          if (
            preparedFiles.has(item.file) &&
            store.get(roomUploadAtomFamily(item.file)).status === UploadStatus.Idle
          ) {
            void input.uploadItem?.(item).catch(() => undefined);
          }
        }
      }
      const items = getActiveStaged();
      return hasMissingPasteAttachmentForText(textContent, input.stagedSnapshot, items)
        ? { status: 'missingPaste' }
        : { status: 'ready', items };
    }
    if (activeStaged.length > 0) {
      let failedUpload = false;
      const stillStagedLive = (item: TUploadItem) =>
        isLive() && attachments.snapshot(roomId).staged.some((entry) => entry.file === item.file);
      const prepResult = await prepareAndUploadDeferredAttachments({
        room: liveRoom,
        items: activeStaged,
        batchItems: activeStaged,
        textContent,
        prepareForSend: (targetRoom, items) =>
          prepareAttachmentsForSend(targetRoom, items ?? activeStaged, preparation),
        uploadItem: input.uploadItem
          ? (item) =>
              input.uploadItem!(item).then(
                () => (stillStagedLive(item) ? item : undefined),
                () => {
                  if (stillStagedLive(item)) failedUpload = true;
                  return undefined;
                }
              )
          : undefined,
        onPrepared: (prepared) => {
          if (!isLive()) return;
          // Merge replacements by originalFile while keeping still-staged unprepared items so
          // retrying Send as voice never silently drops an oversized/failed Home attachment.
          const liveStaged = attachments.snapshot(roomId).staged;
          const liveByOrig = new Map(liveStaged.map((entry) => [entry.originalFile, entry]));
          const preparedByOrig = new Map(prepared.map((item) => [item.originalFile, item]));
          const merged = currentStaged
            .map(
              (prev) => preparedByOrig.get(prev.originalFile) ?? liveByOrig.get(prev.originalFile)
            )
            .filter((item): item is TUploadItem => item !== undefined);
          const seenOrig = new Set(merged.map((item) => item.originalFile));
          for (const item of prepared) {
            if (!seenOrig.has(item.originalFile)) merged.push(item);
          }
          currentStaged = merged;
          prepared.forEach((item) => enrolledFileRefs.add(item.file));
        },
        isAborted: preparation.isAborted,
      }).catch((error: unknown) => {
        if (isLive()) throw error;
        return undefined;
      });
      if (!prepResult || prepResult.aborted || !isLive()) return { status: 'aborted' };
      if (prepResult.missingPasteMarker) return { status: 'missingPaste' };
      if (requireAllStaged) {
        const stillStaged = attachments.snapshot(roomId).staged;
        const stillStagedFiles = new Set(stillStaged.map((entry) => entry.file));
        const uploadedOrigs = new Set(prepResult.uploadedItems.map((entry) => entry.originalFile));
        if (
          failedUpload ||
          prepResult.prepared.some(
            (item) => Boolean(item.prepError) && stillStagedFiles.has(item.file)
          ) ||
          hasUnsentStaged(stillStaged, uploadedOrigs)
        ) {
          return { status: 'failedUpload' };
        }
      }
      const sendSet = new Set(prepResult.uploadedItems.map((item) => item.file));
      const dropped = [...enrolledFileRefs].filter((file) => !sendSet.has(file));
      if (dropped.length > 0) attachments.clearEnrollment(dropped);
      return { status: 'ready', items: prepResult.uploadedItems };
    }
    const stillStaged = attachments.snapshot(roomId).staged;
    if (hasMissingPasteAttachmentForText(textContent, stillStaged, [])) {
      return { status: 'missingPaste' };
    }
    if (requireAllStaged && hasUnsentStaged(stillStaged)) {
      return { status: 'failedUpload' };
    }
    return { status: 'ready', items: activeStaged };
  };

  const handleFinishResult = async (result: DictationFinishResult): Promise<void> => {
    if (discarded) return;
    if (!isLive()) {
      if (result.status === 'completed' && journalId) releaseCapture(journalId);
      abortDetachedSend();
      return;
    }
    if (result.status === 'cancelled') {
      restoreDraftAndCleanup(input.docSnapshot);
      return;
    }
    if (result.status === 'failed') {
      markFailed();
      return;
    }

    const scratch = mergeDictatedDoc(
      input.docSnapshot,
      result.text,
      input.savedSelection,
      input.pendingMarks
    );
    const mergedFallback = structuredClone(scratch.children);
    const blockedCommand = detectBlockedSlashCommand(scratch.children);
    if (blockedCommand) {
      restoreAndSettle(mergedFallback);
      if (blockedCommand.kind === 'unknown') {
        getMountedOwner(store, ownerKey)?.onCommandProblem(
          blockedCommand.command,
          input.explicitMidTurnMode ? input.midTurnMode : undefined
        );
      }
      return;
    }

    const textContent = composeDetachedTextContent(scratch);
    const activeStaged = getActiveStaged();
    if (!textContent && activeStaged.length === 0) {
      restoreAndSettle(input.docSnapshot);
      const mountedOwner = getMountedOwner(store, ownerKey);
      if (mountedOwner) {
        mountedOwner.onNoSpeech();
      } else {
        showError('noSpeech');
      }
      return;
    }

    // Unlike live media, dictation can finish at the press and hold only its captured text for
    // delivery. No later draft, recording, or picker command belongs to this handoff.
    if (modelChange) {
      await modelChange.settled;
      if (discarded) return;
      if (!isLive()) {
        settleJournal();
        abortDetachedSend();
        return;
      }
      if (!modelChange.isApplied()) {
        restoreAndSettle(mergedFallback);
        reportUnconfirmedModelChange();
        return;
      }
    }

    const liveRoom = mx.getRoom(roomId);
    if (!liveRoom || (ask && !ask.canSend(liveRoom))) {
      restoreAndSettle(mergedFallback);
      return;
    }

    const preparedStaged = await prepareCompanionStaged(liveRoom, activeStaged, textContent);
    if (preparedStaged.status === 'aborted' || !isLive()) {
      clearEnrollments();
      if (discarded) return;
      if (journalId) releaseCapture(journalId);
      restoreDocOnAccountSwitch();
      removeEntry();
      return;
    }
    if (preparedStaged.status !== 'ready' || (!textContent && preparedStaged.items.length === 0)) {
      restoreAndSettle(preparedStaged.status === 'ready' ? input.docSnapshot : mergedFallback);
      return;
    }
    const sendStaged = preparedStaged.items;

    const effectiveRootModel =
      skipsRootModel(textContent) && sendStaged.length === 0 ? undefined : input.rootModel;
    if (input.rootModel && !effectiveRootModel) {
      input.restoreRootModelDraft?.(liveRoom, input.rootModel);
    }
    // All Threads needs the entry's room pin until the send controller reports the message.
    if (!destinationAtom) removeEntry();
    clearMatchingError();
    if (textContent) input.dismissLostNotices?.();

    let refusedForModel = false;
    let textOutcome: 'consumed' | 'restored' | undefined;
    const onTextConsumed = (restoredDraft?: Descendant[], stop?: 'dispose') => {
      if (textOutcome) return;
      textOutcome =
        !stop && restoredDraft && hasDocContent(restoredDraft) ? 'restored' : 'consumed';
      if (stop) {
        sendSessionOwnsDraft = false;
        if (!input.recovery) restoreDocOnAccountSwitch();
        if (journalId) releaseCapture(journalId);
        return;
      }
      if (destinationAtom) {
        // A live editor may not have saved the restored text to its draft atom yet.
        if (
          textOutcome === 'restored' &&
          isLive() &&
          store.get(detachedDictationSendsAtom).get(ownerKey) === currentEntry
        ) {
          store.set(destinationAtom, roomId);
        }
        removeEntry();
        if (textOutcome === 'consumed') releaseEmptyDraftDestination();
      }
      settleJournal(journalId, Boolean(textContent) && textOutcome === 'consumed');
      if (restoredDraft && refusedForModel && isLive()) reportUnconfirmedModelChange();
    };
    // After handoff the send controller, not account-switch cleanup, owns draft restoration.
    sendSessionOwnsDraft = true;
    try {
      if (destinationAtom) {
        sendCommitted = true;
        setEntryStatus('sending');
      }
      const base = buildSendSessionBase(liveRoom, textContent);
      await input.sessions.startSendSession({
        ...base,
        beforeSend: modelChange
          ? (sentTo, actualThread) => {
              refusedForModel =
                !modelChange.isApplied() ||
                sentTo.roomId !== roomId ||
                actualThread !== modelChange.threadId;
              return !refusedForModel && base.beforeSend(sentTo);
            }
          : base.beforeSend,
        rootModel: effectiveRootModel ?? null,
        batch: { fileItems: sendStaged },
        completeWithinCall:
          isDeferredSend && Boolean(input.prepareAttachmentsForSend && sendStaged.length),
        capturedDraft: {
          fragment: mergedFallback,
          fragmentOnDispose: input.recovery && journalId ? input.docSnapshot : undefined,
          recovery: input.recovery,
        },
        onUploadSent: (file) => {
          const paste = sendStaged.find((item) => item.file === file)?.metadata
            .mindroomPasteAttachment;
          if (paste) forgetDeliveredPaste(input.docSnapshot, paste.fileName);
        },
        onTextConsumed,
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('[dictation-send] could not send dictated message', error);
      const fallback = !textOutcome && isLive() ? mergedFallback : undefined;
      if (fallback) restoreDraftAndCleanup(fallback);
      onTextConsumed(fallback, isLive() ? undefined : 'dispose');
    } finally {
      if (textOutcome !== 'restored') releaseEmptyDraftDestination();
      if (sameAccount()) ask?.onSendingChange?.(false);
    }
  };

  function retryAndSend() {
    if (!isLive() || currentEntry.status !== 'failed') return;
    if (rebindRepairedCompanions()) {
      const liveRoom = mx.getRoom(roomId);
      if (liveRoom && hasUnpreparedRetainedCompanion(liveRoom, getActiveStaged()))
        return markFailed('Could not upload attachment.');
    }
    clearMatchingError();
    setEntryStatus('sending');
    void session
      .retryFailed()
      .then(handleFinishResult, () => handleFinishResult({ status: 'cancelled' }));
  }

  const cleanupInterruptedVoiceSend = () => {
    if (discarded) clearEnrollments();
    else abortDetachedSend();
  };

  const runSendAsVoice = async (): Promise<void> => {
    const { createVoiceUploadItems, uploadItem } = input;
    if (!createVoiceUploadItems || !uploadItem) {
      return markFailed(VOICE_SEND_FALLBACK_ERROR);
    }

    const voiceAudio = await session.buildVoiceAudio();
    if (!isLive()) return cleanupInterruptedVoiceSend();
    if (!voiceAudio) return markFailed(VOICE_SEND_FALLBACK_ERROR);

    const liveRoom = mx.getRoom(roomId);
    if (!liveRoom || (ask && !ask.canSend(liveRoom))) {
      return markFailed(VOICE_SEND_FALLBACK_ERROR);
    }

    const scratch = mergeDictatedDoc(
      input.docSnapshot,
      voiceAudio.missingAudioPartialText ?? '',
      input.savedSelection,
      input.pendingMarks
    );
    const mergedFallback = structuredClone(scratch.children);
    const blockedCommand = detectBlockedSlashCommand(scratch.children);
    if (blockedCommand) {
      // This draft is still detached; the live editor may contain unrelated text.
      if (blockedCommand.kind === 'unknown') {
        return markFailed(
          `Unknown command "/${blockedCommand.command}". Discard to edit the draft.`
        );
      }
      return markFailed(
        'Slash commands cannot be sent with a voice message. Discard to edit the draft.'
      );
    }
    const textContent = composeDetachedTextContent(scratch);

    let sendStaged: TUploadItem[] | undefined;
    const activeStaged = getActiveStaged();
    if (hasUnpreparedRetainedCompanion(liveRoom, activeStaged)) {
      return markFailed('Could not upload attachment.');
    }
    if (isDeferredSend || activeStaged.some((item) => needsUploadEncryption(liveRoom, item))) {
      // Prepare companions that need it before the WAV so a preparation failure doesn't
      // re-upload the recording on every retry.
      const preparedStaged = await prepareCompanionStaged(
        liveRoom,
        activeStaged,
        textContent,
        true
      );
      if (preparedStaged.status === 'aborted' || !isLive()) return cleanupInterruptedVoiceSend();
      if (preparedStaged.status !== 'ready') {
        return markFailed(
          preparedStaged.status === 'missingPaste'
            ? 'Could not upload pasted attachment.'
            : 'Could not upload attachment.'
        );
      }
      sendStaged = preparedStaged.items;
    }

    const holdPinForCaption = Boolean(destinationAtom && isDeferredSend && textContent);
    let voiceItem: TUploadItem | undefined;
    let voiceCommitted = false;
    try {
      try {
        const [first] = await createVoiceUploadItems(
          voiceAudio.file,
          voiceAudio.duration,
          voiceAudio.waveform,
          liveRoom
        );
        if (!first || first.prepError) {
          throw first?.prepError ?? new Error('Could not prepare voice message.');
        }
        voiceItem = first;
        if (!isLive()) return cleanupInterruptedVoiceSend();
        await uploadItem(voiceItem);
      } catch (error) {
        if (!isLive()) return cleanupInterruptedVoiceSend();
        return markFailed(describeVoiceFallbackError(error));
      }
      if (!isLive()) return cleanupInterruptedVoiceSend();

      const readyVoiceItem = voiceItem;
      const commitVoice = () => {
        if (voiceCommitted) return;
        voiceCommitted = true;
        if (!holdPinForCaption) removeEntry();
        clearMatchingError();
        if (textContent) input.dismissLostNotices?.();
        settleJournal(session.completeVoiceFallback().journalId ?? journalId, isDeferredSend);
      };

      if (!isDeferredSend) {
        if (isClientDeactivated(mx)) {
          aborted = true;
          restoreDraftAndCleanup(input.docSnapshot);
          restoreDictationCapture(store, session);
          return;
        }
        // Normal rooms hand readyVoiceItem to the composer board + real send controller so it
        // natively handles companion uploads, retries, thread-root continuity, and queuing.
        // Settle the dictation journal on handoff (matching Attach as voice) so removing a
        // failed voice card or leaving the room never resurrects a ghost dictation on reload.
        sendStaged = getActiveStaged();
        if (hasMissingPasteAttachmentForText(textContent, input.stagedSnapshot, sendStaged)) {
          return markFailed('Could not upload pasted attachment.');
        }
        if (input.recovery?.adopted) adoptedCaptionOf.set(readyVoiceItem, input.recovery.adopted);
        attachments.append(roomId, [readyVoiceItem]);
        commitVoice();
      } else if (sendStaged && sendStaged.length > 0) {
        const currentStagedFiles = new Set(
          attachments.snapshot(roomId).staged.map((item) => item.file)
        );
        const withdrawn = sendStaged.filter((item) => !currentStagedFiles.has(item.file));
        if (withdrawn.length > 0) {
          attachments.clearEnrollment(withdrawn.map((item) => item.file));
          sendStaged = sendStaged.filter((item) => currentStagedFiles.has(item.file));
        }
      }

      let keepFailedOnError = false;
      let restoredCaption = false;
      try {
        if (isDeferredSend) {
          // Let the handoff settle in-flight deliveries before restoring the typed draft on exit.
          sendSessionOwnsDraft = true;
          sendCommitted = true;
          setEntryStatus('sending');
        }
        await input.sessions.startSendSession({
          ...buildSendSessionBase(liveRoom, textContent),
          rootModel: createdThreadId ? null : (input.rootModel ?? null),
          batch: { fileItems: [...(sendStaged ?? []), readyVoiceItem] },
          completeWithinCall: isDeferredSend,
          capturedDraft: {
            fragment: isDeferredSend ? [] : mergedFallback,
            recovery: input.recovery,
            externalVoice: isDeferredSend ? readyVoiceItem.originalFile : undefined,
          },
          onTextConsumed: isDeferredSend
            ? (unsent, stop) => {
                // On exit the empty fallback still distinguishes an unsent caption from a sent one.
                if (stop !== 'dispose' || unsent === undefined) return;
                sendSessionOwnsDraft = false;
                // Once the WAV is delivered, the caption is the only copy of those missing words.
                restoreDocOnAccountSwitch(voiceCommitted ? mergedFallback : undefined);
              }
            : undefined,
          onUploadSent: isDeferredSend
            ? (sentFile: TUploadContent, rootEventId?: string) => {
                if (rootEventId && !sendContext.threadId && !createdThreadId) {
                  createdThreadId = rootEventId;
                }
                if (sentFile === readyVoiceItem.file) {
                  commitVoice();
                } else {
                  sentCompanionFiles.add(sentFile);
                  const match = currentStaged.find((item) => item.file === sentFile);
                  if (match) sentCompanionFiles.add(match.originalFile);
                  const paste = match?.metadata.mindroomPasteAttachment;
                  if (paste) {
                    forgetDeliveredPaste(input.docSnapshot, paste.fileName);
                    forgetDeliveredPaste(mergedFallback, paste.fileName);
                  }
                }
              }
            : undefined,
        });
        if (isDeferredSend && !voiceCommitted) {
          throw new Error(VOICE_SEND_FALLBACK_ERROR);
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn('[dictation-send] could not send dictation as voice message', error);
        if (isDeferredSend && !voiceCommitted) {
          sendSessionOwnsDraft = false;
          if (isLive()) {
            keepFailedOnError = true;
            sendCommitted = false;
            markFailed(describeVoiceFallbackError(error));
          } else {
            cleanupInterruptedVoiceSend();
          }
        } else if (textContent && isLive()) {
          restoredCaption = true;
          restoreTextFragment(mergedFallback);
        }
      } finally {
        if (holdPinForCaption && voiceCommitted) removeEntry();
        if (!restoredCaption) releaseEmptyDraftDestination();
        if (sameAccount() && !keepFailedOnError) ask?.onSendingChange?.(false);
      }
    } finally {
      if (voiceItem && (isDeferredSend || !voiceCommitted)) {
        roomUploadAtomFamily.remove(voiceItem.file);
      }
    }
  };

  function rebindRepairedCompanions(): boolean {
    if (isDeferredSend || !input.tracksEnrollment || !currentStaged.some((item) => item.prepError))
      return false;
    const { staged } = attachments.snapshot(roomId, true);
    currentStaged = currentStaged.map((item) => {
      if (!item.prepError || item.encInfo || !isUnsentCompanion(item)) return item;
      // Card Retry replaces the failed row's File but preserves its original and metadata.
      const replacement = staged.find(
        (candidate) =>
          candidate.originalFile === item.originalFile &&
          candidate.metadata === item.metadata &&
          candidate.file !== item.file &&
          candidate.encInfo &&
          isUnsentCompanion(candidate) &&
          isUploadItemReady(candidate)
      );
      if (!replacement) return item;
      enrolledFileRefs.delete(item.file);
      enrolledFileRefs.add(replacement.file);
      attachments.enroll([replacement]);
      return replacement;
    });
    return true;
  }

  function sendAsVoice() {
    if (!isLive() || currentEntry.status !== 'failed') return;
    // Voice fallback is a fresh media press, not part of the held text delivery.
    if (modelChange && getPendingThreadModelChange(mx, roomId, modelChange.threadId))
      return markFailed(modelChange.pendingMessage);
    rebindRepairedCompanions();
    clearMatchingError();
    setEntryStatus('sending');
    void runSendAsVoice().catch((error: unknown) => {
      if (!isLive()) return cleanupInterruptedVoiceSend();
      markFailed(describeVoiceFallbackError(error));
    });
  }

  function insertPartial() {
    if (!isLive() || currentEntry.status !== 'failed') return;
    const { text } = session.takePartialText();
    const scratch = mergeDictatedDoc(
      input.docSnapshot,
      text,
      input.savedSelection,
      input.pendingMarks
    );
    restoreAndSettle(structuredClone(scratch.children));
  }

  async function discard(): Promise<void> {
    if (!isLive() || sendCommitted) return;
    if (store.get(detachedDictationSendsAtom).get(ownerKey) !== currentEntry) return;
    discarded = true;
    try {
      restoreDraftAndCleanup(input.docSnapshot);
    } finally {
      const sessionJournalId = session.getJournalId();
      await session.discard();
      // Finish may already have taken the journal while attachments are still preparing.
      if (journalId && sessionJournalId !== journalId) {
        await deleteCapture(journalId).catch(() => undefined);
      }
    }
  }

  function abort() {
    if (aborted || discarded) return;
    aborted = true;
    session.reset();
    restoreDocOnAccountSwitch();
    clearEnrollments();
  }

  if (destinationAtom && sameAccount()) {
    // The entry pins a detached send. Keep a separate destination only for a text/file draft.
    store.set(
      destinationAtom,
      store.get(spaceThreadsHasContentDraftAtom(ownerKey)) ? roomId : undefined
    );
  }
  const finishPromise = session.finish();
  // Finish publishes the final duration synchronously, then resets on success.
  const { elapsedMs } = session.getSnapshot();
  const entry = setEntryStatus('sending');
  void finishPromise.then(handleFinishResult, () => handleFinishResult({ status: 'cancelled' }));
  return entry;
};
