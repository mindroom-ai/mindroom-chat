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
import { isUploadItemReady, UploadStatus, type TUploadItem } from '../../matrix/state/upload';
import { needsUploadEncryption } from '../../matrix/send/roomInputUploadPreparation';
import {
  getPendingThreadModelChange,
  isConfirmedModelSendTarget,
  type PendingThreadModelChange,
} from '../../models/modelController';
import type { MidTurnMode } from '../../preferences/midTurnModes';
import type { SlashCommand } from '../commands/useCommands';
import { composeTextMessage, withMention } from '../composeTextMessage';
import {
  hasMissingPasteAttachmentForText,
  transferAttachmentBatch,
  type AttachmentBatch,
  type DeferredPreparation,
  type RoomInputAttachmentAccess,
} from '../roomInputAttachmentAccess';
import {
  detachedDictationErrorAtom,
  detachedDictationSendsAtom,
  draftRecoveryEligibility,
  parseSpaceThreadsDraftKey,
  restoreTextToDraft,
  spaceThreadsDestinationAtomFamily,
  spaceThreadsHasContentDraftAtom,
  spaceThreadsHasDraftAtom,
  type DetachedDictationError,
  type DetachedDictationSend,
  type IReplyDraft,
} from '../roomInputDrafts';
import { roomUploadAtomFamily } from '../roomInputAttachmentState';
import { projectDraft, settleUploadDraft, type UploadDraftRecovery } from '../recoverUploadDraft';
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
  readonly attachments?: RoomInputAttachmentAccess;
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
  modelChange?: PendingThreadModelChange & {
    threadId: string | undefined;
    pendingMessage: string;
    onUnconfirmed: () => boolean;
  };
  docSnapshot: Descendant[];
  recovery?: UploadDraftRecovery;
  savedSelection: BaseRange | null;
  pendingMarks: Record<string, unknown> | null;
  batch: AttachmentBatch;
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
  | 'batch'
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

/** Captures composer state and starts its detached handoff. */
export const handoffComposerDictationSend = (
  params: HandoffComposerDictationInput
): DetachedDictationSend => {
  const { editor, room, roomId, threadId, replyDraft, threadingEnabled, ask, attachments, store } =
    params;
  const docSnapshot = structuredClone(editor.children);
  const pendingMarks = editor.marks ? { ...editor.marks } : null;
  const savedSelection =
    params.savedSelection ?? (editor.selection ? structuredClone(editor.selection) : null);
  const batch = attachments.claim({ captionKey: params.recovery?.key });
  const rootModel =
    !ask &&
    !params.forkFrom &&
    threadingEnabled &&
    !threadId &&
    !replyDraft &&
    !skipsRootModel(params.preExistingContent)
      ? params.takeRootModelDraft(room)
      : undefined;
  if (!params.deferredDraft && !ask) {
    batch.sendItems.forEach((item) => {
      if (
        !needsUploadEncryption(room, item) &&
        store.get(roomUploadAtomFamily(item.file)).status === UploadStatus.Idle
      )
        void params.uploadItem(item).catch(() => undefined);
    });
  }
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
    recovery = { ...recovery, reply: { ...reply, taken: true } };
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
    batch,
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
  let batch = input.batch;
  const mergeWithDraft = (text: string) => {
    const scratch = mergeDictatedDoc(
      input.docSnapshot,
      text,
      input.savedSelection,
      input.pendingMarks
    );
    batch.pruneWithdrawnPastes(scratch.children);
    return scratch;
  };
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
    settleUploadDraft({ fragment, recovery: input.recovery }, stop, attachments, batch);

  const restoreDocOnAccountSwitch = (lateCaption?: Descendant[]) => {
    if (accountRestored || sendSessionOwnsDraft) return;
    const eligibility =
      input.ownUserId && draftRecoveryEligibility(input.ownUserId, sessionId, deviceId);
    if (!discarded && eligibility) {
      accountRestored = true;
      const fragment = (eligibility === 'sole-owner' && lateCaption) || input.docSnapshot;
      if (input.recovery) return void restoreAdopted(fragment, 'dispose');
      const caption = projectDraft(fragment, batch);
      if (caption) {
        if (destinationAtom) store.set(destinationAtom, roomId);
        restoreTextToDraft(store, input.draftKey, caption);
      }
    }
    batch.settle();
  };

  const restoreTextFragment = (fragment: Descendant[]) => {
    const caption = projectDraft(fragment, batch);
    if (!caption) return;
    if (destinationAtom) store.set(destinationAtom, roomId);
    const owner = getMountedOwner(store, ownerKey);
    if (owner) owner.restoreText(caption);
    else input.sessions.restoreText(composerContext, caption);
  };

  const restoreDraftAndCleanup = (fragment: Descendant[]) => {
    try {
      if (input.recovery) restoreAdopted(fragment, 'restore');
      else restoreTextFragment(fragment);
      const owner = getMountedOwner(store, ownerKey);
      if (replyDraft && !modelChange && !input.recovery?.adopted) {
        if (owner) owner.restoreReplyDraft(replyDraft);
        else input.restoreReplyDraft(replyDraft);
      }
      if (input.rootModel) {
        input.restoreRootModelDraft?.(mx.getRoom(roomId) ?? sendContext.room, input.rootModel);
      }
      if (!input.recovery && owner?.attachments && batch.sendItems.some(isUploadItemReady)) {
        if (destinationAtom) store.set(destinationAtom, roomId);
        transferAttachmentBatch(batch, owner.attachments, roomId, isUploadItemReady);
      }
    } finally {
      if (!input.recovery) batch.settle();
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

  const prepareCompanions = async (
    liveRoom: Room,
    textContent: IContent | undefined,
    requireAll = false
  ) => {
    const { prepareAttachmentsForSend, uploadItem } = input;
    const candidates = batch.sendItems;
    if (!isDeferredSend && candidates.some((item) => item.prepError))
      return { status: 'failedUpload' } as const;
    const toPrepare = isDeferredSend
      ? candidates
      : candidates.filter((item) => needsUploadEncryption(liveRoom, item));
    let ready = candidates.filter(isUploadItemReady);
    if (prepareAttachmentsForSend && toPrepare.length) {
      const prepared = await prepareAttachmentsForSend(liveRoom, toPrepare, {
        batch,
        isAborted: () => !isLive(),
      });
      if (!isLive()) return { status: 'aborted' } as const;
      if (isDeferredSend && uploadItem) {
        const results = await Promise.allSettled(prepared.map((item) => uploadItem(item)));
        ready = prepared.filter((_, index) => results[index]?.status === 'fulfilled');
      } else if (isDeferredSend) {
        ready = prepared;
      } else {
        const changed = new Set(toPrepare.map(({ originalFile }) => originalFile));
        const preparedFiles = new Set(prepared.map(({ file }) => file));
        const current = batch.sendItems;
        if (
          current.some(
            ({ originalFile, file }) => changed.has(originalFile) && !preparedFiles.has(file)
          )
        )
          return { status: 'failedUpload' } as const;
        for (const item of current) {
          if (
            preparedFiles.has(item.file) &&
            store.get(roomUploadAtomFamily(item.file)).status === UploadStatus.Idle
          )
            void uploadItem?.(item).catch(() => undefined);
        }
        ready = current.filter(isUploadItemReady);
      }
    }
    if (!isLive()) return { status: 'aborted' } as const;
    const files = new Set(ready.map(({ file }) => file));
    const items = batch.sendItems.filter(({ file }) => files.has(file));
    if (hasMissingPasteAttachmentForText(textContent, batch.pastes, items))
      return { status: 'missingPaste' } as const;
    if (requireAll && items.length !== batch.sendItems.length)
      return { status: 'failedUpload' } as const;
    return { status: 'ready', items } as const;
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

    const scratch = mergeWithDraft(result.text);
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
    if (!textContent && batch.sendItems.length === 0) {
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

    const preparedStaged = await prepareCompanions(liveRoom, textContent);
    if (preparedStaged.status === 'aborted' || !isLive()) {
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
    if (isDeferredSend) batch.retainPrepared(new Set(preparedStaged.items.map(({ file }) => file)));

    const effectiveRootModel =
      skipsRootModel(textContent) && preparedStaged.items.length === 0
        ? undefined
        : input.rootModel;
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
              refusedForModel = !isConfirmedModelSendTarget(
                modelChange,
                { roomId, threadId: modelChange.threadId },
                { roomId: sentTo.roomId, threadId: actualThread }
              );
              return !refusedForModel && base.beforeSend(sentTo);
            }
          : base.beforeSend,
        rootModel: effectiveRootModel ?? null,
        batch,
        completeWithinCall:
          isDeferredSend && Boolean(input.prepareAttachmentsForSend && preparedStaged.items.length),
        capturedDraft: {
          fragment: mergedFallback,
          fragmentOnDispose: input.recovery && journalId ? input.docSnapshot : undefined,
          recovery: input.recovery,
        },
        onUploadSent: (item) => {
          const paste = item.metadata.mindroomPasteAttachment;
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
    if (!isDeferredSend && batch.sendItems.some((item) => item.prepError))
      return markFailed('Could not upload attachment.');
    clearMatchingError();
    setEntryStatus('sending');
    void session
      .retryFailed()
      .then(handleFinishResult, () => handleFinishResult({ status: 'cancelled' }));
  }

  const cleanupInterruptedVoiceSend = () => {
    if (!discarded) abortDetachedSend();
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

    const scratch = mergeWithDraft(voiceAudio.missingAudioPartialText ?? '');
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

    // Prepare companions before the WAV so a failure does not re-upload the recording.
    const prepared = await prepareCompanions(liveRoom, textContent, true);
    if (prepared.status === 'aborted') return cleanupInterruptedVoiceSend();
    if (prepared.status !== 'ready') {
      return markFailed(
        prepared.status === 'missingPaste'
          ? 'Could not upload pasted attachment.'
          : 'Could not upload attachment.'
      );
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

      if (
        hasMissingPasteAttachmentForText(
          textContent,
          batch.pastes,
          batch.sendItems.filter(isUploadItemReady)
        )
      )
        return markFailed('Could not upload pasted attachment.');
      if (!isDeferredSend) {
        if (isClientDeactivated(mx)) {
          aborted = true;
          restoreDraftAndCleanup(input.docSnapshot);
          restoreDictationCapture(store, session);
          return;
        }
        // The ordinary board handles failed voice cards after this handoff, not the journal.
        attachments.append(
          roomId,
          [readyVoiceItem],
          input.recovery?.adopted ? { draftKey: input.recovery.key } : undefined
        );
        commitVoice();
      }
      batch.update([...batch.items, readyVoiceItem]);

      let keepFailedOnError = false;
      let restoredCaption = false;
      try {
        if (isDeferredSend) {
          // Let the handoff settle in-flight deliveries before restoring the typed draft on exit.
          sendSessionOwnsDraft = true;
          sendCommitted = true;
          setEntryStatus('sending');
        }
        const capturedDraft = {
          fragment: isDeferredSend ? [] : mergedFallback,
          recovery: input.recovery,
        };
        await input.sessions.startSendSession({
          ...buildSendSessionBase(liveRoom, textContent),
          rootModel: createdThreadId ? null : (input.rootModel ?? null),
          batch,
          completeWithinCall: isDeferredSend,
          capturedDraft,
          onTextConsumed: isDeferredSend
            ? (caption, stop) => {
                if (!caption) return;
                if (stop) {
                  sendSessionOwnsDraft = false;
                  restoreDocOnAccountSwitch(voiceCommitted ? caption : undefined);
                } else if (destinationAtom && hasDocContent(caption) && isLive()) {
                  restoredCaption = true;
                  store.set(destinationAtom, roomId);
                }
              }
            : undefined,
          onUploadSent: isDeferredSend
            ? (item, rootEventId) => {
                if (rootEventId && !sendContext.threadId && !createdThreadId) {
                  createdThreadId = rootEventId;
                }
                if (item.file === readyVoiceItem.file) {
                  // The journal no longer owns any of the words missing from the WAV.
                  capturedDraft.fragment = mergedFallback;
                  commitVoice();
                } else {
                  const paste = item.metadata.mindroomPasteAttachment;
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
            const retry = batch.reclaim(readyVoiceItem.file);
            batch.settle();
            batch = retry;
            keepFailedOnError = true;
            sendCommitted = false;
            markFailed(describeVoiceFallbackError(error));
          } else {
            cleanupInterruptedVoiceSend();
          }
        } else if (!isDeferredSend && textContent && isLive() && !input.recovery?.adopted) {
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

  function sendAsVoice() {
    if (!isLive() || currentEntry.status !== 'failed') return;
    // Voice fallback is a fresh media press, not part of the held text delivery.
    if (modelChange && getPendingThreadModelChange(mx, roomId, modelChange.threadId))
      return markFailed(modelChange.pendingMessage);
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
    const scratch = mergeWithDraft(text);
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
